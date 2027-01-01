import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OrchestratorAgent } from '../../packages/platform/server/agent/orchestrator';
import { CostApprovalLog } from '../../packages/platform/server/agent/costApprovalLog';
import { McpProvisioner } from '../../packages/platform/server/mcp/provisioner';
import { IamGranter } from '../../packages/platform/server/mcp/iamGranter';
import { GitEngine } from '../../packages/platform/server/git/gitEngine';
import { CloudBuildDeployer } from '../../packages/platform/server/build/cloudBuild';
import type { ILlmClient, ToolGenerationResult } from '../../packages/platform/server/agent/llmClient';
import type { BuildBrief } from '../../packages/platform/server/types';

describe('OrchestratorAgent harness', () => {
  it('orchestrates IAM grant, MCP discovery/call, deploy preview, and finish_build', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-orch-'));
    try {
      const approvalLog = new CostApprovalLog(tmpDir, 'orch-secret');
      const approvedEntry = await approvalLog.appendApproval({
        briefId: 'brf_orch_1',
        resourceKind: 'firestore_native',
        spec: 'storefront db',
        estimatedMonthlyUsd: 5,
        requiredRoles: ['roles/datastore.user'],
      });

      const phases: string[] = [];
      let turn = 0;

      const fakeLlm: ILlmClient = {
        async generateText() {
          return 'ok';
        },
        async generateWithTools(): Promise<ToolGenerationResult> {
          turn++;
          if (turn === 1) {
            return {
              text: 'Granting IAM and discovering MCP tools.',
              toolCalls: [
                {
                  name: 'iam_grant_roles',
                  args: {
                    resourceKind: 'firestore_native',
                    approvalId: approvedEntry.approvalId,
                    requiredRoles: ['roles/datastore.user'],
                  },
                },
                {
                  name: 'mcp_list_tools',
                  args: { resourceKind: 'firestore_native' },
                },
              ],
              modelContent: { role: 'model', parts: [{ text: 'step 1' }] },
            };
          }
          if (turn === 2) {
            return {
              text: 'Calling MCP create tool and deploying preview.',
              toolCalls: [
                {
                  name: 'mcp_call_tool',
                  args: {
                    resourceKind: 'firestore_native',
                    toolName: 'create_firestore_native',
                    approvalId: approvedEntry.approvalId,
                    arguments: { parent: 'projects/test' },
                  },
                },
                {
                  name: 'deploy_preview',
                  args: {},
                },
              ],
              modelContent: { role: 'model', parts: [{ text: 'step 2' }] },
            };
          }
          return {
            text: 'Finishing build.',
            toolCalls: [
              {
                name: 'finish_build',
                args: { summary: 'All done!' },
              },
            ],
            modelContent: { role: 'model', parts: [{ text: 'done' }] },
          };
        },
      };

      const orchestrator = new OrchestratorAgent(fakeLlm, {
        approvalLog,
        provisioner: new McpProvisioner(approvalLog, { minCallGapMs: 0 }),
        iamGranter: new IamGranter(approvalLog),
        gitEngine: new GitEngine(),
        deployer: new CloudBuildDeployer({ projectId: undefined }),
      });

      const brief: BuildBrief = {
        briefId: 'brf_orch_1',
        sessionId: 'sess_orch_1',
        summary: 'Storefront with Firestore',
        mode: 'hybrid',
        pages: ['/'],
        apis: [],
        packagesToInstall: [],
        costActions: [
          {
            id: 'cost_1',
            resourceKind: 'firestore_native',
            spec: 'storefront db',
            estimatedMonthlyUsd: 5,
            requiredRoles: ['roles/datastore.user'],
            approvalId: approvedEntry.approvalId,
          },
        ],
        status: 'APPROVED',
        createdAt: new Date().toISOString(),
      };

      const res = await orchestrator.executeApprovedBrief({
        brief,
        jobId: 'job_orch_1',
        branch: 'ai/build-job_orch_1',
        repoUrl: '',
        defaultBranch: 'main',
        onPhase: (_phase, log) => phases.push(log),
      });

      assert.equal(res.passed, true);
      assert.equal(res.summary, 'All done!');
      assert.ok(res.preview?.previewUrl);
      assert.ok(phases.some((p) => p.includes('[IAM]')));
      assert.ok(phases.some((p) => p.includes('[MCP] Discovered')));
      assert.ok(phases.some((p) => p.includes('create_firestore_native')));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
