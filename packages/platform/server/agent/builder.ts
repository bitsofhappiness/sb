import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BuildBrief } from '../types';
import { redactText } from '../redact';
import { assertWritablePath, isProtectedPath } from './pathGuard';
import { CostApprovalLog } from './costApprovalLog';
import type { ConversationContent, ILlmClient, ToolDeclaration } from './llmClient';

const execFileAsync = promisify(execFile);

export const MAX_AGENT_ITERATIONS = 10;
export const MAX_TOOL_TURNS = 100;
export const MAX_SUBAGENT_HISTORY = 30;

export interface BuilderToolResult {
  ok: boolean;
  output: string;
}

export interface SubAgentResult {
  passed: boolean;
  iterations: number;
  summary: string;
  lastOutput: string;
  filesModified: string[];
  history: ConversationContent[];
}

function trimHistory(history: ConversationContent[]): ConversationContent[] {
  if (history.length <= MAX_SUBAGENT_HISTORY) {
    return history;
  }
  return [history[0], ...history.slice(-(MAX_SUBAGENT_HISTORY - 1))];
}

const AGENT_TOOLS: ToolDeclaration[] = [
  {
    name: 'list_files',
    description:
      'List files and directories inside the workspace repository. Defaults to recursive=true so you get the entire file tree in one call.',
    parameters: {
      type: 'OBJECT',
      properties: {
        directory: { type: 'STRING', description: 'Relative directory path (default ".")' },
        recursive: { type: 'BOOLEAN', description: 'Recursively list nested files (default true)' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file from the workspace repository.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Relative file path to read' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description:
      'Create or overwrite a file in the customer code zone (src/ etc). Protected platform paths are rejected.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Relative file path to write' },
        content: { type: 'STRING', description: 'Complete file content' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'replace_in_file',
    description:
      'Make a targeted exact-string replacement inside an existing file in the customer code zone (preferred for small single-line fixes instead of rewriting the whole file).',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Relative file path to edit' },
        target: { type: 'STRING', description: 'Exact existing text to replace' },
        replacement: { type: 'STRING', description: 'New replacement text' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'apply_patch',
    description:
      'Apply a standard unified diff patch (git diff format with --- a/path, +++ b/path, and @@ hunks) to modify one or more existing files in the customer code zone without rewriting whole files. Protected platform paths are rejected.',
    parameters: {
      type: 'OBJECT',
      properties: {
        patch: {
          type: 'STRING',
          description: 'Unified diff string using a/ and b/ prefixes',
        },
      },
      required: ['patch'],
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file in the customer code zone. Protected platform paths are rejected.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Relative file path to delete' },
      },
      required: ['path'],
    },
  },
  {
    name: 'install_package',
    description: 'Install an npm package and update package-lock.json.',
    parameters: {
      type: 'OBJECT',
      properties: {
        packageName: { type: 'STRING', description: 'Valid npm package name' },
      },
      required: ['packageName'],
    },
  },
  {
    name: 'run_checks',
    description: 'Run verification suite: TypeScript typecheck, ESLint, and Node tests.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
];

export class CodingAgent {
  constructor(
    private readonly workspaceRoot: string,
    private readonly llm?: ILlmClient
  ) { }

  async readFile(relativePath: string): Promise<string> {
    const resolved = path.resolve(this.workspaceRoot, relativePath);
    if (!resolved.startsWith(`${path.resolve(this.workspaceRoot)}${path.sep}`)) {
      throw new Error(`SECURITY_VIOLATION: Path escapes workspace: ${relativePath}`);
    }
    return fs.readFile(resolved, 'utf8');
  }

  async listFiles(directory: string = '.', recursive: boolean = true): Promise<string[]> {
    const ignored = new Set(['node_modules', '.git', 'dist']);
    const results: string[] = [];
    const maxEntries = 300;
    const baseRoot = path.resolve(this.workspaceRoot);

    const walk = async (relDir: string): Promise<void> => {
      if (results.length >= maxEntries) return;
      const target = path.resolve(baseRoot, relDir);
      if (target !== baseRoot && !target.startsWith(`${baseRoot}${path.sep}`)) {
        throw new Error(`SECURITY_VIOLATION: Path escapes workspace: ${relDir}`);
      }
      const entries = await fs.readdir(target, { withFileTypes: true });
      for (const entry of entries) {
        if (results.length >= maxEntries) return;
        if (ignored.has(entry.name)) continue;
        const rel = relDir === '.' ? entry.name : path.posix.join(relDir, entry.name);
        if (entry.isDirectory()) {
          if (recursive) {
            await walk(rel);
          } else {
            results.push(isProtectedPath(rel) ? `${rel}/ [LOCKED]` : `${rel}/`);
          }
        } else {
          results.push(isProtectedPath(rel) ? `${rel} [LOCKED]` : rel);
        }
      }
    };

    await walk(directory);
    if (results.length >= maxEntries) {
      results.push(`... (truncated at ${maxEntries} entries)`);
    }
    return results.sort();
  }

  async writeFile(relativePath: string, content: string): Promise<BuilderToolResult> {
    const target = assertWritablePath(this.workspaceRoot, relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
    return { ok: true, output: `Wrote ${relativePath}` };
  }

  async replaceInFile(
    relativePath: string,
    targetText: string,
    replacement: string
  ): Promise<BuilderToolResult> {
    const targetPath = assertWritablePath(this.workspaceRoot, relativePath);
    const existing = await fs.readFile(targetPath, 'utf8');
    if (!existing.includes(targetText)) {
      return {
        ok: false,
        output: `TARGET_NOT_FOUND in ${relativePath}. Call read_file("${relativePath}") to copy the exact existing text.`,
      };
    }
    const updated = existing.replace(targetText, () => replacement);
    await fs.writeFile(targetPath, updated, 'utf8');
    return { ok: true, output: `Updated ${relativePath}` };
  }

  private extractPatchPaths(patch: string): string[] {
    const paths = new Set<string>();
    for (const line of patch.split('\n')) {
      const diffMatch = /^diff --git a\/(.+?) b\/(.+?)$/.exec(line);
      if (diffMatch) {
        paths.add(diffMatch[1].trim());
        paths.add(diffMatch[2].trim());
        continue;
      }
      const fileMatch = /^(?:---|\+\+\+) [ab]\/(.+?)(?:\t.*)?$/.exec(line);
      if (fileMatch) {
        const candidate = fileMatch[1].trim();
        if (candidate !== '/dev/null') {
          paths.add(candidate);
        }
      }
    }
    return Array.from(paths);
  }

  async applyPatch(patch: string): Promise<{ ok: boolean; output: string; files: string[] }> {
    const normalizedPatch = patch.endsWith('\n') ? patch : `${patch}\n`;
    const targetPaths = this.extractPatchPaths(normalizedPatch);
    if (targetPaths.length === 0) {
      return {
        ok: false,
        output: 'INVALID_PATCH: No file headers (--- a/... / +++ b/...) found in patch.',
        files: [],
      };
    }

    // Layer 1 guard: validate EVERY touched path before invoking git apply.
    for (const relPath of targetPaths) {
      assertWritablePath(this.workspaceRoot, relPath);
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-patch-'));
    const patchFile = path.join(tmpDir, 'change.patch');
    await fs.writeFile(patchFile, normalizedPatch, 'utf8');
    try {
      await execFileAsync(
        'git',
        ['apply', '--whitespace=nowarn', '--unidiff-zero', '--check', patchFile],
        { cwd: this.workspaceRoot }
      );
      await execFileAsync(
        'git',
        ['apply', '--whitespace=nowarn', '--unidiff-zero', patchFile],
        { cwd: this.workspaceRoot }
      );
      return {
        ok: true,
        output: `Applied patch to: ${targetPaths.join(', ')}`,
        files: targetPaths,
      };
    } catch (err: any) {
      const msg = redactText(
        [err?.message, err?.stdout, err?.stderr].filter(Boolean).join('\n')
      );
      return {
        ok: false,
        output: `PATCH_FAILED: ${msg}\nCall read_file and use replace_in_file if line context drifted.`,
        files: [],
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async extractTsErrorSnippets(combined: string): Promise<string> {
    const matches = Array.from(
      combined.matchAll(/([^\s():]+\.tsx?)\((\d+),(\d+)\):\s*error TS\d+:/g)
    ).slice(0, 5);
    if (matches.length === 0) return '';

    const snippets: string[] = [];
    for (const m of matches) {
      const relFile = m[1];
      const errLine = Number(m[2]);
      const errCol = Number(m[3]);
      try {
        const fullPath = path.resolve(this.workspaceRoot, relFile);
        if (!fullPath.startsWith(`${path.resolve(this.workspaceRoot)}${path.sep}`)) {
          continue;
        }
        const lines = (await fs.readFile(fullPath, 'utf8')).split('\n');
        const start = Math.max(0, errLine - 4);
        const end = Math.min(lines.length, errLine + 3);
        const formatted = lines
          .slice(start, end)
          .map((text, idx) => {
            const lineNum = start + idx + 1;
            const marker = lineNum === errLine ? '>' : ' ';
            return `${marker} ${String(lineNum).padStart(4)} | ${text}`;
          })
          .join('\n');
        snippets.push(`Code context for ${relFile}:${errLine}:${errCol}:\n${formatted}`);
      } catch {
        // Ignore unreadable files.
      }
    }
    return snippets.join('\n\n');
  }

  async deleteFile(relativePath: string): Promise<BuilderToolResult> {
    const target = assertWritablePath(this.workspaceRoot, relativePath);
    await fs.rm(target, { force: true });
    return { ok: true, output: `Deleted ${relativePath}` };
  }

  async installPackage(packageName: string): Promise<BuilderToolResult> {
    if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(packageName)) {
      throw new Error(`INVALID_PACKAGE_NAME: ${packageName}`);
    }
    const { stdout, stderr } = await execFileAsync('npm', ['install', packageName, '--save'], {
      cwd: this.workspaceRoot,
      env: { ...process.env, NODE_ENV: 'development' },
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, output: redactText(`${stdout}\n${stderr}`.trim()) };
  }

  private async ensureDependencies(): Promise<void> {
    const tscBin = path.join(this.workspaceRoot, 'node_modules', '.bin', 'tsc');
    try {
      await fs.access(tscBin);
      return;
    } catch {
      // Install both dependencies and devDependencies (tsc, eslint) even when container runs NODE_ENV=production.
      await execFileAsync(
        'sh',
        ['-c', 'npm ci --include=dev || npm install --include=dev'],
        {
          cwd: this.workspaceRoot,
          env: { ...process.env, NODE_ENV: 'development' },
          maxBuffer: 10 * 1024 * 1024,
        }
      );
    }
  }

  async runChecks(): Promise<BuilderToolResult> {
    try {
      await this.ensureDependencies();
      const cleanTestEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'development',
        LLM_MIN_GAP_MS: '0',
        MCP_MIN_GAP_MS: '0',
      };
      // Prevent unit tests inside Cloud Run from calling live GCP APIs
      delete cleanTestEnv.GOOGLE_CLOUD_PROJECT;
      delete cleanTestEnv.GEMINI_API_KEY;
      delete cleanTestEnv.MCP_AUTH_TOKEN;
      delete cleanTestEnv.GCP_MCP_SERVER_URL;

      const { stdout, stderr } = await execFileAsync(
        'sh',
        ['-c', 'npm run build && npm run lint && npm test'],
        {
          cwd: this.workspaceRoot,
          env: cleanTestEnv,
          maxBuffer: 10 * 1024 * 1024,
        }
      );
      return { ok: true, output: redactText(`${stdout}\n${stderr}`.trim()) };
    } catch (err: any) {
      const combined = redactText(
        [err?.message, err?.stdout, err?.stderr].filter(Boolean).join('\n')
      );
      const failureLines = combined
        .split('\n')
        .filter((line) => /not ok |✖|Error:|AssertionError|error TS|error\s+@|tests |pass |fail /i.test(line));
      const tsSnippets = await this.extractTsErrorSnippets(combined);
      const summaryParts = [
        failureLines.length > 0 ? failureLines.slice(-40).join('\n') : '',
        tsSnippets,
        combined.slice(-2000),
      ].filter(Boolean);
      return {
        ok: false,
        output: summaryParts.join('\n---\n'),
      };
    }
  }

  async assertBriefCostApprovals(brief: BuildBrief, approvalLog: CostApprovalLog): Promise<void> {
    for (const action of brief.costActions) {
      if (!action.approvalId) {
        throw new Error(
          `COST_APPROVAL_REQUIRED: Cost action ${action.id} (${action.resourceKind}) has no approvalId.`
        );
      }
      const valid = await approvalLog.hasValidApproval(brief.briefId, action.approvalId);
      if (!valid) {
        throw new Error(
          `COST_APPROVAL_INVALID: Missing or invalid HMAC signature for ${action.approvalId}`
        );
      }
    }
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
    filesModified: Set<string>
  ): Promise<Record<string, unknown>> {
    try {
      switch (name) {
        case 'list_files': {
          const dir = typeof args.directory === 'string' ? args.directory : '.';
          const recursive = typeof args.recursive === 'boolean' ? args.recursive : true;
          return { ok: true, files: await this.listFiles(dir, recursive) };
        }
        case 'read_file': {
          const filePath = String(args.path ?? '');
          return { ok: true, content: await this.readFile(filePath) };
        }
        case 'write_file': {
          const filePath = String(args.path ?? '');
          const content = String(args.content ?? '');
          const res = await this.writeFile(filePath, content);
          filesModified.add(filePath);
          return { ok: res.ok, output: res.output };
        }
        case 'replace_in_file': {
          const filePath = String(args.path ?? '');
          const target = String(args.target ?? '');
          const replacement = String(args.replacement ?? '');
          const res = await this.replaceInFile(filePath, target, replacement);
          if (res.ok) filesModified.add(filePath);
          return { ok: res.ok, output: res.output };
        }
        case 'apply_patch': {
          const patch = String(args.patch ?? '');
          const res = await this.applyPatch(patch);
          for (const f of res.files) filesModified.add(f);
          return { ok: res.ok, output: res.output };
        }
        case 'delete_file': {
          const filePath = String(args.path ?? '');
          const res = await this.deleteFile(filePath);
          filesModified.add(filePath);
          return { ok: res.ok, output: res.output };
        }
        case 'install_package': {
          const pkg = String(args.packageName ?? '');
          const res = await this.installPackage(pkg);
          return { ok: res.ok, output: res.output };
        }
        case 'run_checks': {
          const res = await this.runChecks();
          const trimmed =
            res.output.length > 6000 ? res.output.slice(-6000) : res.output;
          return { ok: res.ok, output: trimmed };
        }
        default:
          return { ok: false, error: `Unknown tool: ${name}` };
      }
    } catch (err: any) {
      return { ok: false, error: redactText(err?.message ?? String(err)) };
    }
  }

  /**
   * Executes a delegated coding task while preserving and returning the sub-agent's
   * conversation history so follow-up modifications retain full repository context.
   */
  async executeTask(params: {
    task: string;
    contextNotes?: string;
    history?: ConversationContent[];
    onLog?: (msg: string) => void;
  }): Promise<SubAgentResult> {
    const filesModified = new Set<string>();
    const history: ConversationContent[] = params.history ? [...params.history] : [];
    let lastOutput = '';
    let summary = '';
    let checkFailures = 0;
    let lastCheckPassed = false;

    if (this.llm) {
      const systemPrompt = [
        'You are the autonomous AI Site Builder coding sub-agent and a specialist Google Cloud Platform (GCP) engineer.',
        'You work under the Orchestrator agent and maintain your own conversation history across modifications.',
        'HARD CONSTRAINT: This repository is a fixed Node.js (TypeScript) + Fastify monolith. Never switch languages, runtimes, or frameworks (do not propose or scaffold Python, Go, Next.js, or separate frontend apps); build strictly inside the existing src/ structure.',
        'Design and implement solutions primarily using GCP-native resources and official Google Cloud SDKs (Cloud Run, Firestore, Cloud SQL, AlloyDB, Spanner, Memorystore/Redis, Cloud Storage, BigQuery, Pub/Sub, Cloud Tasks, Secret Manager, and Vertex AI) rather than third-party SaaS alternatives.',
        'Use environment variables for service config and rely on Application Default Credentials (ADC) on Cloud Run — never hardcode secrets or tokens.',
        'Edit files ONLY inside src/ (never modify protected platform files, Dockerfile, app.json, deploy.sh, .agentignore, .github/workflows/, or .ai/cost-approvals.jsonl). Prefer replace_in_file or apply_patch for targeted edits instead of rewriting entire files.',
        'Use list_files and read_file first when you need fresh context (start with src/APP_README.md).',
        'IMPORTANT: Always update src/APP_README.md whenever you add, modify, or remove pages, APIs, data models, GCP resources, or env vars — it serves as shared context across sessions.',
        'When adding or changing pages, APIs, or behavior, add or update matching tests under src/tests/ (without weakening protected platform security assertions).',
        'After making edits, call run_checks() to verify build, lint, and tests.',
        'If run_checks() fails, inspect the error output, fix the code, and re-run run_checks() until it passes. give 1 line summary of every error and your approach to fix it',
      ].join(' ');

      const promptParts = [params.task];
      if (params.contextNotes) {
        promptParts.push(
          `\nContext from Orchestrator (provisioned resources, env vars, notes):\n${params.contextNotes}`
        );
      }

      history.push({
        role: 'user',
        parts: [{ text: promptParts.join('\n') }],
      });

      for (let turn = 1; turn <= MAX_TOOL_TURNS; turn++) {
        const res = await this.llm.generateWithTools({
          systemPrompt,
          contents: history,
          tools: AGENT_TOOLS,
        });

        if (res.text) {
          summary = res.text;
          params.onLog?.(`[coding-agent] ${res.text.slice(0, 300)}`);
        }

        if (res.toolCalls.length === 0) {
          history.push(res.modelContent);
          break;
        }

        history.push(res.modelContent);
        const toolResponses: ConversationContent['parts'] = [];

        for (const call of res.toolCalls) {
          params.onLog?.(`[coding-tool] ${call.name}(${JSON.stringify(call.args).slice(0, 120)})`);
          const result = await this.dispatchTool(call.name, call.args, filesModified);
          if (call.name === 'run_checks') {
            lastOutput = String(result.output ?? result.error ?? '');
            lastCheckPassed = Boolean(result.ok);
            if (!lastCheckPassed) {
              checkFailures++;
              params.onLog?.(
                `Checks failed (${checkFailures}/${MAX_AGENT_ITERATIONS}):\n${lastOutput.slice(0, 1800)}`
              );
            } else {
              params.onLog?.('All checks (build, lint, test) passed.');
            }
          }
          toolResponses.push({
            functionResponse: {
              name: call.name,
              response: result,
            },
          });
        }

        history.push({ role: 'user', parts: toolResponses });

        if (checkFailures >= MAX_AGENT_ITERATIONS) {
          return {
            passed: false,
            iterations: checkFailures,
            summary: summary || 'Coding sub-agent hit max verification retries.',
            lastOutput,
            filesModified: Array.from(filesModified),
            history: trimHistory(history),
          };
        }
      }
    }

    if (lastCheckPassed) {
      return {
        passed: true,
        iterations: Math.max(1, checkFailures),
        summary: summary || 'Implementation completed and all checks passed.',
        lastOutput,
        filesModified: Array.from(filesModified),
        history: trimHistory(history),
      };
    }

    // Final verification pass
    for (let iteration = checkFailures + 1; iteration <= MAX_AGENT_ITERATIONS; iteration++) {
      params.onLog?.(`Verification iteration ${iteration}/${MAX_AGENT_ITERATIONS}...`);
      const result = await this.runChecks();
      lastOutput = result.output;
      if (result.ok) {
        params.onLog?.('All checks (build, lint, test) passed.');
        return {
          passed: true,
          iterations: iteration,
          summary: summary || 'Verification passed.',
          lastOutput,
          filesModified: Array.from(filesModified),
          history: trimHistory(history),
        };
      }
      params.onLog?.(`Checks failed on iteration ${iteration}:\n${result.output.slice(0, 1800)}`);
    }

    return {
      passed: false,
      iterations: MAX_AGENT_ITERATIONS,
      summary: summary || 'Verification suite failed after max retries.',
      lastOutput,
      filesModified: Array.from(filesModified),
      history: trimHistory(history),
    };
  }

  /**
   * Executes the autonomous Gemini tool-calling coding loop with bounded verification retries
   * against an approved BuildBrief.
   */
  async executeBrief(
    brief: BuildBrief,
    approvalLog: CostApprovalLog,
    onLog?: (msg: string) => void
  ): Promise<{ passed: boolean; iterations: number; lastOutput: string; filesModified: string[] }> {
    if (brief.status !== 'APPROVED') {
      throw new Error(`BUILD_GATE_DENIED: Brief ${brief.briefId} is ${brief.status}, not APPROVED.`);
    }

    await this.assertBriefCostApprovals(brief, approvalLog);

    for (const pkg of brief.packagesToInstall) {
      onLog?.(`Installing package ${pkg} (syncing package-lock.json)...`);
      await this.installPackage(pkg);
    }

    const res = await this.executeTask({
      task: `Implement this approved BuildBrief:\n${JSON.stringify(brief, null, 2)}`,
      onLog,
    });

    return {
      passed: res.passed,
      iterations: res.iterations,
      lastOutput: res.lastOutput,
      filesModified: res.filesModified,
    };
  }
}
