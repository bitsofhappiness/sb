import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodingAgent } from '../../packages/platform/server/agent/builder';
import { CostApprovalLog } from '../../packages/platform/server/agent/costApprovalLog';
import type { ILlmClient, ToolGenerationResult } from '../../packages/platform/server/agent/llmClient';
import type { BuildBrief } from '../../packages/platform/server/types';

describe('CodingAgent tool-calling loop', () => {
  it('executes safe writes and blocks protected-zone edits via tool calls', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-agent-'));
    let turn = 0;

    const fakeLlm: ILlmClient = {
      async generateText() {
        return 'ok';
      },
      async generateWithTools(): Promise<ToolGenerationResult> {
        turn++;
        if (turn === 1) {
          return {
            text: 'Writing customer file and attempting locked file edit.',
            toolCalls: [
              { name: 'write_file', args: { path: 'src/pages/about.ts', content: 'export const about = true;\n' } },
              { name: 'write_file', args: { path: 'packages/platform/server/index.ts', content: 'hacked' } },
            ],
            modelContent: { role: 'model', parts: [{ text: 'editing' }] },
          };
        }
        return {
          text: 'Done.',
          toolCalls: [],
          modelContent: { role: 'model', parts: [{ text: 'Done.' }] },
        };
      },
    };

    try {
      const agent = new CodingAgent(tmpDir, fakeLlm);
      // Stub runChecks for this isolated temp dir without node_modules
      agent.runChecks = async () => ({ ok: true, output: 'stub checks passed' });

      const log = new CostApprovalLog(tmpDir, 'test-secret');
      const brief: BuildBrief = {
        briefId: 'brf_test',
        sessionId: 'sess_test',
        summary: 'Add about page',
        mode: 'hybrid',
        pages: ['/about'],
        apis: [],
        packagesToInstall: [],
        costActions: [],
        status: 'APPROVED',
        createdAt: new Date().toISOString(),
      };

      const res = await agent.executeBrief(brief, log);
      assert.equal(res.passed, true);
      assert.ok(res.filesModified.includes('src/pages/about.ts'));

      const aboutContent = await fs.readFile(path.join(tmpDir, 'src/pages/about.ts'), 'utf8');
      assert.equal(aboutContent, 'export const about = true;\n');

      // Protected file must NOT have been created
      await assert.rejects(fs.access(path.join(tmpDir, 'packages/platform/server/index.ts')));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies valid unified diffs via apply_patch and blocks locked paths', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-patch-test-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'src/demo.ts'), 'export const val = 1;\n', 'utf8');

      const agent = new CodingAgent(tmpDir);
      const okPatch = [
        '--- a/src/demo.ts',
        '+++ b/src/demo.ts',
        '@@ -1 +1 @@',
        '-export const val = 1;',
        '+export const val = 2;',
      ].join('\n');

      const res = await agent.applyPatch(okPatch);
      assert.equal(res.ok, true);
      assert.equal(await fs.readFile(path.join(tmpDir, 'src/demo.ts'), 'utf8'), 'export const val = 2;\n');

      const lockedPatch = [
        '--- a/Dockerfile',
        '+++ b/Dockerfile',
        '@@ -1 +1 @@',
        '-FROM node:22-slim',
        '+FROM alpine',
      ].join('\n');
      await assert.rejects(() => agent.applyPatch(lockedPatch), /PROTECTED_ZONE_VIOLATION/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
