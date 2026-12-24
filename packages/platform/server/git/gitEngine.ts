import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertDiffOutsideProtectedZone } from '../agent/pathGuard';
import { redactText, registerSecretForRedaction } from '../redact';
import type { HistoryEntry } from '../types';
import { RepoMutex } from './repoMutex';

const execFileAsync = promisify(execFile);

export class GitEngine {
  readonly mutex = new RepoMutex();

  private async withAskPass<T>(
    token: string | null | undefined,
    fn: (env: NodeJS.ProcessEnv) => Promise<T>
  ): Promise<T> {
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    };

    if (!token) {
      return fn(baseEnv);
    }

    registerSecretForRedaction(token);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-askpass-'));
    const scriptPath = path.join(dir, 'askpass.sh');
    const script = [
      '#!/usr/bin/env sh',
      'case "$1" in',
      '  *Username*) printf "%s" "x-access-token" ;;',
      '  *Password*) printf "%s" "$SB_GIT_TOKEN" ;;',
      '  *) printf "%s" "" ;;',
      'esac',
      '',
    ].join('\n');

    await fs.writeFile(scriptPath, script, { mode: 0o700 });
    try {
      return await fn({
        ...baseEnv,
        GIT_ASKPASS: scriptPath,
        SB_GIT_TOKEN: token,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async git(
    cwd: string,
    args: string[],
    token?: string | null
  ): Promise<{ stdout: string; stderr: string }> {
    try {
      return await this.withAskPass(token, async (env) => {
        const res = await execFileAsync('git', args, {
          cwd,
          env,
          maxBuffer: 10 * 1024 * 1024,
        });
        return {
          stdout: redactText(res.stdout),
          stderr: redactText(res.stderr),
        };
      });
    } catch (err: any) {
      const msg = redactText(
        [err?.message, err?.stdout, err?.stderr].filter(Boolean).join('\n')
      );
      throw new Error(`GIT_ERROR (${args[0]}): ${msg}`);
    }
  }

  async cloneRepo(
    repoUrl: string,
    targetDir: string,
    branch: string,
    token?: string | null
  ): Promise<void> {
    await this.mutex.runExclusive(async () => {
      await fs.mkdir(path.dirname(targetDir), { recursive: true });
      await fs.rm(targetDir, { recursive: true, force: true });
      await this.git(
        path.dirname(targetDir),
        ['clone', '--branch', branch, '--single-branch', repoUrl, targetDir],
        token
      );
    });
  }

  async createBranch(repoDir: string, branchName: string): Promise<void> {
    await this.mutex.runExclusive(async () => {
      await this.git(repoDir, ['checkout', '-B', branchName]);
    });
  }

  async getChangedFilesAgainst(repoDir: string, baseRef: string): Promise<string[]> {
    const { stdout } = await this.git(repoDir, ['diff', '--name-only', baseRef]);
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async assertProtectedZoneClean(repoDir: string, baseRef: string): Promise<string[]> {
    const changed = await this.getChangedFilesAgainst(repoDir, baseRef);
    assertDiffOutsideProtectedZone(changed);
    return changed;
  }

  async commitAndPushBranch(
    repoDir: string,
    branchName: string,
    baseRef: string,
    summary: string,
    briefId: string,
    token?: string | null
  ): Promise<string> {
    return this.mutex.runExclusive(async () => {
      await this.git(repoDir, ['add', '-A']);

      // Layer 2: Pre-commit protected-zone verification
      const staged = await this.git(repoDir, ['diff', '--cached', '--name-only']);
      const stagedFiles = staged.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      assertDiffOutsideProtectedZone(stagedFiles);

      if (stagedFiles.length === 0) {
        const { stdout: sha } = await this.git(repoDir, ['rev-parse', 'HEAD']);
        return sha.trim();
      }

      const message = `${summary}\n\nBuild-Brief-Id: ${briefId}`;
      await this.git(repoDir, [
        '-c',
        'user.name=AI Site Builder',
        '-c',
        'user.email=ai-site-builder@localhost',
        'commit',
        '-m',
        message,
      ]);

      // Pre-push diff check against base ref
      await this.assertProtectedZoneClean(repoDir, baseRef);

      await this.git(repoDir, ['push', '-u', 'origin', branchName], token);
      const { stdout: sha } = await this.git(repoDir, ['rev-parse', 'HEAD']);
      return sha.trim();
    });
  }

  async mergeBranchToMain(
    repoDir: string,
    branchName: string,
    mainBranch: string = 'main',
    token?: string | null
  ): Promise<string> {
    return this.mutex.runExclusive(async () => {
      await this.git(repoDir, ['fetch', 'origin', mainBranch], token);
      await this.git(repoDir, ['checkout', mainBranch]);
      await this.git(repoDir, ['merge', '--no-ff', branchName, '-m', `Promote ${branchName}`]);
      await this.git(repoDir, ['push', 'origin', mainBranch], token);
      const { stdout: sha } = await this.git(repoDir, ['rev-parse', 'HEAD']);
      return sha.trim();
    });
  }

  async promoteRollback(
    repoDir: string,
    targetSha: string,
    mainBranch: string = 'main',
    token?: string | null
  ): Promise<string> {
    return this.mutex.runExclusive(async () => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archiveBranch = `archive/pre-rollback-${timestamp}`;

      await this.git(repoDir, ['fetch', 'origin', mainBranch], token);
      const { stdout: currentTip } = await this.git(repoDir, [
        'rev-parse',
        `origin/${mainBranch}`,
      ]);

      await this.git(repoDir, ['branch', archiveBranch, currentTip.trim()]);
      await this.git(repoDir, ['push', 'origin', archiveBranch], token);

      await this.git(
        repoDir,
        ['push', '--force-with-lease', 'origin', `${targetSha}:refs/heads/${mainBranch}`],
        token
      );

      return archiveBranch;
    });
  }

  async getHistory(repoDir: string, limit: number = 30): Promise<HistoryEntry[]> {
    const { stdout } = await this.git(repoDir, [
      'log',
      `-n`,
      String(limit),
      '--pretty=format:%H%x1f%aI%x1f%s',
    ]);
    if (!stdout.trim()) {
      return [];
    }
    return stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, timestamp, summary] = line.split('\x1f');
        return {
          sha,
          timestamp,
          summary,
          revisionName: `rev-${sha.slice(0, 7)}`,
        };
      });
  }

  async syncUpstream(
    repoDir: string,
    upstreamUrl: string,
    mainBranch: string = 'main',
    token?: string | null
  ): Promise<{ status: 'SUCCESS' | 'TEST_FAILURE'; logs: string; branch?: string }> {
    return this.mutex.runExclusive(async () => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const syncBranch = `upstream-sync/${timestamp}`;
      const logs: string[] = [];

      try {
        await this.git(repoDir, ['remote', 'set-url', 'upstream', upstreamUrl]).catch(async () => {
          await this.git(repoDir, ['remote', 'add', 'upstream', upstreamUrl]);
        });
        await this.git(repoDir, ['fetch', 'upstream', mainBranch]);
        await this.git(repoDir, ['checkout', '-B', syncBranch, `origin/${mainBranch}`]);
        logs.push(`Created integration branch ${syncBranch}`);

        const { stdout: commitsOut } = await this.git(repoDir, [
          'log',
          '--reverse',
          '--pretty=format:%H',
          `origin/${mainBranch}..upstream/${mainBranch}`,
          '--',
          'packages/platform/',
        ]);
        const commits = commitsOut.split('\n').map((c) => c.trim()).filter(Boolean);
        logs.push(`Found ${commits.length} upstream commit(s) touching packages/platform/`);

        for (const sha of commits) {
          await this.git(repoDir, ['cherry-pick', '-x', sha]);
          logs.push(`Cherry-picked ${sha}`);
        }

        const verifyCmd = await execFileAsync(
          'sh',
          ['-c', 'npm ci && npx tsc --noEmit && npm run lint && npm test'],
          { cwd: repoDir, maxBuffer: 10 * 1024 * 1024 }
        );
        logs.push(redactText(verifyCmd.stdout));

        await this.git(repoDir, ['checkout', mainBranch]);
        await this.git(repoDir, ['merge', '--no-ff', syncBranch, '-m', `Upstream sync ${timestamp}`]);
        await this.git(repoDir, ['push', 'origin', mainBranch], token);
        logs.push('Verification passed and merged into main.');

        return { status: 'SUCCESS', logs: logs.join('\n'), branch: syncBranch };
      } catch (err: any) {
        logs.push(redactText(err?.message ?? String(err)));
        await this.git(repoDir, ['cherry-pick', '--abort']).catch(() => {});
        await this.git(repoDir, ['checkout', mainBranch]).catch(() => {});
        await this.git(repoDir, ['branch', '-D', syncBranch]).catch(() => {});
        return { status: 'TEST_FAILURE', logs: logs.join('\n'), branch: syncBranch };
      }
    });
  }
}
