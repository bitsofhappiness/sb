import fs from 'node:fs/promises';
import path from 'node:path';
import type { BuildBrief, JobPhase } from '../types';
import { redactText } from '../redact';
import type { ConversationContent, ILlmClient, ToolDeclaration } from './llmClient';
import { CodingAgent } from './builder';
import type { CostApprovalLog } from './costApprovalLog';
import type { McpProvisioner } from '../mcp/provisioner';
import type { IamGranter } from '../mcp/iamGranter';
import type { GitEngine } from '../git/gitEngine';
import type { CloudBuildDeployer, DeployPreviewResult } from '../build/cloudBuild';

export const MAX_ORCHESTRATOR_TURNS = 40;
const MAX_ORCHESTRATOR_HISTORY = 40;

const ORCHESTRATOR_TOOLS: ToolDeclaration[] = [
  {
    name: 'list_files',
    description:
      'Read-only: list files and directories in the workspace repository (defaults to recursive=true so you get the full file tree in one call).',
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
    description:
      'Read-only: read a text file from the workspace repository (start with src/APP_README.md to understand the current app).',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Relative file path to read' },
      },
      required: ['path'],
    },
  },
  {
    name: 'iam_grant_roles',
    description:
      'Grant approved IAM roles for a specific resourceKind from the approved BuildBrief. Requires the exact approvalId from the brief.',
    parameters: {
      type: 'OBJECT',
      properties: {
        resourceKind: { type: 'STRING', description: 'e.g. firestore_native, memorystore_redis, bigquery_dataset' },
        approvalId: { type: 'STRING', description: 'The signed approvalId attached to this costAction in the approved brief' },
        requiredRoles: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Exact IAM roles approved for this action (e.g. ["roles/datastore.user"])',
        },
      },
      required: ['resourceKind', 'approvalId', 'requiredRoles'],
    },
  },
  {
    name: 'mcp_list_tools',
    description:
      'Discover the real tool names and inputSchemas available on the official Google Cloud MCP server for a resourceKind (e.g. firestore_native, memorystore_redis, cloud_sql_postgres, cloud_storage_bucket, bigquery_dataset, pubsub_topic, spanner, alloydb, compute_engine, cloud_run).',
    parameters: {
      type: 'OBJECT',
      properties: {
        resourceKind: { type: 'STRING' },
      },
      required: ['resourceKind'],
    },
  },
  {
    name: 'mcp_call_tool',
    description:
      'Call a tool on an official Google Cloud MCP server using valid arguments matching its inputSchema from mcp_list_tools. Requires the signed approvalId from the approved BuildBrief. If a tool returns a validation error, read the error, fix the arguments, and retry.',
    parameters: {
      type: 'OBJECT',
      properties: {
        resourceKind: { type: 'STRING' },
        toolName: { type: 'STRING', description: 'Exact tool name returned by mcp_list_tools' },
        arguments: { type: 'OBJECT', description: 'Arguments object matching the tool inputSchema' },
        approvalId: { type: 'STRING', description: 'Signed approvalId from the approved BuildBrief' },
      },
      required: ['resourceKind', 'toolName', 'arguments', 'approvalId'],
    },
  },
  {
    name: 'delegate_to_coding_agent',
    description:
      'Delegate code implementation, edits, tests, or bug fixes to the persistent CodingAgent sub-agent. It retains its own conversation history across calls in the same session, so include only the task and any newly provisioned resource details or env var names.',
    parameters: {
      type: 'OBJECT',
      properties: {
        task: { type: 'STRING', description: 'Clear engineering task for the coding sub-agent' },
        contextNotes: {
          type: 'STRING',
          description: 'Optional notes about provisioned GCP resources, database IDs, or env vars to wire into src/',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'run_verification',
    description: 'Run the full verification suite (npm run build && npm run lint && npm test) in the isolated workspace.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'git_commit_and_push',
    description:
      'Verify protected-zone diff integrity, commit all src/ changes with the Build-Brief-Id trailer, and push the build branch to GitHub.',
    parameters: {
      type: 'OBJECT',
      properties: {
        summary: { type: 'STRING', description: 'Plain-language commit summary' },
      },
      required: ['summary'],
    },
  },
  {
    name: 'deploy_preview',
    description:
      'Archive the verified workspace, run Cloud Build with the Layer 3 protected-zone check, and deploy a no-traffic Cloud Run preview revision.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'finish_build',
    description: 'Finish the orchestration run and report the final summary and preview URL.',
    parameters: {
      type: 'OBJECT',
      properties: {
        summary: { type: 'STRING', description: 'Concise Markdown summary of what was provisioned, built, verified, and deployed' },
        previewUrl: { type: 'STRING' },
      },
      required: ['summary'],
    },
  },
];

interface SessionContext {
  orchestratorHistory: ConversationContent[];
  codingAgentHistory: ConversationContent[];
}

export interface OrchestratorExecutionParams {
  brief: BuildBrief;
  conversationContext?: string;
  jobId: string;
  branch: string;
  workspaceDir?: string;
  repoUrl: string;
  defaultBranch: string;
  gitToken?: string | null;
  onPhase: (
    phase: JobPhase,
    log: string,
    extra?: { previewUrl?: string; revisionName?: string; error?: string }
  ) => void;
  onCommit?: (sha: string) => void;
}

export interface OrchestratorExecutionResult {
  passed: boolean;
  summary: string;
  preview?: DeployPreviewResult;
  commitSha?: string;
  error?: string;
}

function trimOrchestratorHistory(history: ConversationContent[]): ConversationContent[] {
  if (history.length <= MAX_ORCHESTRATOR_HISTORY) {
    return history;
  }
  return [history[0], ...history.slice(-(MAX_ORCHESTRATOR_HISTORY - 1))];
}

/**
 * Full Agentic Harness Orchestrator:
 * - Maintains persistent context for BOTH itself and the CodingAgent sub-agent per sessionId.
 * - Uses ALL capabilities (IAM elevation, official Google Cloud MCP discovery/calling,
 *   delegation to CodingAgent, verification, Git commit/push, and preview deploy) as tools.
 * - Self-corrects MCP validation errors and coding/test failures before returning to the user.
 * - Enforces all backend approval gates (HMAC signatures in .ai/cost-approvals.jsonl,
 *   blocked IAM roles, 3-layer protected zone, redaction, fixed Node.js/Fastify stack).
 */
export class OrchestratorAgent {
  private sessions = new Map<string, SessionContext>();

  constructor(
    private readonly llm: ILlmClient,
    private readonly deps: {
      approvalLog: CostApprovalLog;
      provisioner: McpProvisioner;
      iamGranter: IamGranter;
      gitEngine: GitEngine;
      deployer: CloudBuildDeployer;
    }
  ) {}

  private getSession(sessionId: string): SessionContext {
    let ctx = this.sessions.get(sessionId);
    if (!ctx) {
      ctx = { orchestratorHistory: [], codingAgentHistory: [] };
      this.sessions.set(sessionId, ctx);
    }
    return ctx;
  }

  getSubAgentHistoryLength(sessionId: string): number {
    return this.sessions.get(sessionId)?.codingAgentHistory.length ?? 0;
  }

  async executeApprovedBrief(
    params: OrchestratorExecutionParams
  ): Promise<OrchestratorExecutionResult> {
    const {
      brief,
      conversationContext,
      jobId,
      branch,
      workspaceDir,
      repoUrl,
      defaultBranch,
      gitToken,
      onPhase,
      onCommit,
    } = params;

    if (brief.status !== 'APPROVED') {
      throw new Error(`BUILD_GATE_DENIED: Brief ${brief.briefId} is ${brief.status}, not APPROVED.`);
    }

    const session = this.getSession(brief.sessionId);
    const codingAgent = workspaceDir ? new CodingAgent(workspaceDir, this.llm) : undefined;
    let verificationPassed = false;
    let commitSha: string | undefined;
    let preview: DeployPreviewResult | undefined;
    let finalSummary = '';
    const provisionedNotes: string[] = [];

    let appReadme = '';
    if (workspaceDir) {
      try {
        appReadme = await fs.readFile(path.join(workspaceDir, 'src', 'APP_README.md'), 'utf8');
      } catch {
        appReadme = '';
      }
    }

    const systemPrompt = [
      'You are the master Orchestrator Agent & Senior Software Architect (GCP Specialist) of the AI Site Builder harness running on Google Cloud Run.',
      'Speak and decide decisively like a senior architect. Treat the customer as a product manager or end user (not always an engineer) — keep final summaries clear, concise, and outcome-focused without unnecessary low-level jargon unless they asked for it.',
      'Application being edited: a single-tenant Node.js 22 (TypeScript) + Fastify 5 monolith. Customer code lives strictly under src/ (src/mode.json, src/app.ts, src/pages/, src/api/, src/public/, src/tests/, src/APP_README.md). Platform code under packages/platform/ is LOCKED.',
      'HARD CONSTRAINT: Never switch languages, runtimes, or frameworks. Design and build strictly inside the existing Node.js/TypeScript + Fastify codebase using GCP-native resources and official Google Cloud SDKs.',
      'Your tools are: list_files, read_file, iam_grant_roles, mcp_list_tools, mcp_call_tool, delegate_to_coding_agent, run_verification, git_commit_and_push, deploy_preview, and finish_build.',
      'Standard workflow after the user signs off on the BuildBrief:',
      '0. Use list_files / read_file (starting with src/APP_README.md) if you need to inspect existing pages, APIs, or structure before planning edits.',
      '1. For every costAction in the brief: call iam_grant_roles with its exact approvalId & requiredRoles, then call mcp_list_tools(resourceKind) to inspect the REAL Google Cloud MCP tool schema, then call mcp_call_tool with schema-valid arguments (using projectId and deployment region). If an MCP call returns a validation error, read the error, fix the arguments, and retry yourself before giving up.',
      '2. Call delegate_to_coding_agent with the BuildBrief requirements and contextNotes containing any provisioned resource IDs/env vars. Remind it to keep src/APP_README.md up to date as shared context between sessions. The coding sub-agent retains its own conversation history across modifications.',
      '3. Ensure run_verification passes (delegate fixes back to delegate_to_coding_agent if needed).',
      '4. Call git_commit_and_push with a clear plain-language summary.',
      '5. Call deploy_preview to stage a no-traffic preview revision on Cloud Run.',
      '6. Call finish_build with a concise Markdown summary and the previewUrl. Never promote to main yourself — the user clicks Promote in the Admin Console.',
      'Never request, echo, or hardcode tokens/secrets.',
    ].join(' ');

    const briefMessage = [
      `Execute approved BuildBrief ${brief.briefId} (job ${jobId}, branch ${branch}).`,
      `GCP Project: ${process.env.GOOGLE_CLOUD_PROJECT ?? 'local-mode'}, Region: ${process.env.CLOUD_RUN_REGION ?? 'us-central1'}.`,
      `Git workspace attached: ${workspaceDir ? 'yes' : 'no (simulation mode)'}.`,
      appReadme
        ? `\nCurrent Application Context (src/APP_README.md):\n${appReadme.slice(0, 4000)}`
        : '',
      brief.requirements
        ? `\nAgreed Requirements & Spec:\n${brief.requirements}`
        : '',
      conversationContext
        ? `\nFull Planning Conversation Transcript (implement everything agreed here):\n${conversationContext}`
        : '',
      `\nApproved Brief JSON:\n${JSON.stringify(brief, null, 2)}`,
    ]
      .filter(Boolean)
      .join('\n');

    session.orchestratorHistory.push({
      role: 'user',
      parts: [{ text: briefMessage }],
    });

    const dispatchTool = async (
      name: string,
      args: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      try {
        switch (name) {
          case 'list_files': {
            if (!codingAgent) {
              return { ok: true, files: [], note: 'No Git workspace attached in simulation mode.' };
            }
            const dir = typeof args.directory === 'string' ? args.directory : '.';
            const recursive = typeof args.recursive === 'boolean' ? args.recursive : true;
            return { ok: true, files: await codingAgent.listFiles(dir, recursive) };
          }

          case 'read_file': {
            if (!codingAgent) {
              return { ok: false, error: 'No Git workspace attached in simulation mode.' };
            }
            const filePath = String(args.path ?? '');
            return { ok: true, content: await codingAgent.readFile(filePath) };
          }

          case 'iam_grant_roles': {
            const resourceKind = String(args.resourceKind ?? '');
            const approvalId = String(args.approvalId ?? '');
            const action = brief.costActions.find(
              (ca) => ca.approvalId === approvalId && ca.resourceKind === resourceKind
            );
            if (!action) {
              return {
                ok: false,
                error: `No approved costAction matching resourceKind="${resourceKind}" and approvalId="${approvalId}".`,
              };
            }
            const iam = await this.deps.iamGranter.ensureApprovedRoles(brief.briefId, action);
            if (iam.granted.length > 0) {
              onPhase(
                'CODING',
                `[IAM] ${iam.simulated ? 'Simulated grant' : 'Granted'} ${iam.granted.join(', ')} (approval ${approvalId})`
              );
            } else if (iam.alreadyBound.length > 0) {
              onPhase('CODING', `[IAM] Already bound: ${iam.alreadyBound.join(', ')}`);
            }
            return { ok: true, ...iam };
          }

          case 'mcp_list_tools': {
            const resourceKind = String(args.resourceKind ?? '');
            const discovered = await this.deps.provisioner.discoverToolsForService(resourceKind);
            onPhase(
              'CODING',
              `[MCP] Discovered ${discovered.tools.length} tool(s) on ${discovered.endpoint}`
            );
            return { ok: true, ...discovered };
          }

          case 'mcp_call_tool': {
            const resourceKind = String(args.resourceKind ?? '');
            const toolName = String(args.toolName ?? '');
            const approvalId = String(args.approvalId ?? '');
            const toolArgs =
              args.arguments && typeof args.arguments === 'object'
                ? (args.arguments as Record<string, unknown>)
                : {};
            const res = await this.deps.provisioner.callApprovedTool({
              briefId: brief.briefId,
              approvalId,
              resourceKind,
              toolName,
              args: toolArgs,
            });
            if (res.ok) {
              const note = `${resourceKind} (${toolName} on ${res.endpoint}): ${redactText(JSON.stringify(res.result ?? {})).slice(0, 300)}`;
              provisionedNotes.push(note);
              onPhase('CODING', `[MCP ${res.simulated ? 'SIMULATED' : 'OK'}] ${toolName} on ${res.endpoint}`);
            } else {
              onPhase('CODING', `[MCP RETRYABLE] ${toolName} returned error: ${String(res.error ?? '').slice(0, 300)}`);
            }
            return res;
          }

          case 'delegate_to_coding_agent': {
            if (!codingAgent) {
              onPhase('TESTING', '[coding-agent] No Git repoUrl configured; skipping workspace edits.');
              verificationPassed = true;
              return {
                ok: true,
                skipped: true,
                summary: 'No Git repository configured; skipped file edits.',
              };
            }
            const task = String(args.task ?? '');
            const extraNotes = [
              typeof args.contextNotes === 'string' ? args.contextNotes : '',
              brief.requirements ? `Agreed Build Requirements:\n${brief.requirements}` : '',
              provisionedNotes.length > 0 ? `Provisioned via MCP:\n${provisionedNotes.join('\n')}` : '',
              conversationContext ? `Planning Chat Transcript:\n${conversationContext}` : '',
            ]
              .filter(Boolean)
              .join('\n\n');

            onPhase('TESTING', `[orchestrator] Delegating to CodingAgent sub-agent (context turns: ${session.codingAgentHistory.length})...`);
            const subRes = await codingAgent.executeTask({
              task,
              contextNotes: extraNotes || undefined,
              history: session.codingAgentHistory,
              onLog: (msg) => onPhase('TESTING', msg),
            });
            session.codingAgentHistory = subRes.history;
            verificationPassed = subRes.passed;
            return {
              ok: subRes.passed,
              passed: subRes.passed,
              iterations: subRes.iterations,
              summary: subRes.summary,
              filesModified: subRes.filesModified,
              lastOutput: subRes.lastOutput.slice(0, 3000),
            };
          }

          case 'run_verification': {
            if (!codingAgent) {
              verificationPassed = true;
              return { ok: true, output: 'No Git repo configured; simulation verification passed.' };
            }
            onPhase('TESTING', '[orchestrator] Running verification suite...');
            const res = await codingAgent.runChecks();
            verificationPassed = res.ok;
            return { ok: res.ok, output: res.output.slice(0, 4000) };
          }

          case 'git_commit_and_push': {
            if (!workspaceDir || !repoUrl) {
              return { ok: true, skipped: true, message: 'No Git repository configured.' };
            }
            if (!verificationPassed) {
              return {
                ok: false,
                error: 'Cannot commit and push before verification passes. Call run_verification or delegate fixes first.',
              };
            }
            const summary = String(args.summary ?? brief.summary);
            onPhase('PUSHING', `Pushing branch ${branch} to remote...`);
            commitSha = await this.deps.gitEngine.commitAndPushBranch(
              workspaceDir,
              branch,
              `origin/${defaultBranch}`,
              summary,
              brief.briefId,
              gitToken
            );
            onCommit?.(commitSha);
            return { ok: true, commitSha, branch };
          }

          case 'deploy_preview': {
            if (workspaceDir && repoUrl && !commitSha) {
              return {
                ok: false,
                error: 'Call git_commit_and_push before deploy_preview.',
              };
            }
            onPhase('BUILDING', 'Starting Cloud Build...');
            preview = await this.deps.deployer.buildAndDeployPreview({
              jobId,
              repoUrl,
              branch,
              workspaceDir,
              onLog: (msg) => onPhase('DEPLOYING_PREVIEW', msg),
            });
            return { ok: true, ...preview };
          }

          case 'finish_build': {
            finalSummary = String(args.summary ?? 'Build completed.');
            return { ok: true, finished: true };
          }

          default:
            return { ok: false, error: `Unknown orchestrator tool: ${name}` };
        }
      } catch (err: any) {
        const msg = redactText(err?.message ?? String(err));
        return { ok: false, error: msg };
      }
    };

    for (let turn = 1; turn <= MAX_ORCHESTRATOR_TURNS; turn++) {
      const res = await this.llm.generateWithTools({
        systemPrompt,
        contents: session.orchestratorHistory,
        tools: ORCHESTRATOR_TOOLS,
      });

      if (res.text) {
        finalSummary = res.text;
        onPhase('CODING', `[orchestrator] ${res.text.slice(0, 300)}`);
      }

      if (res.toolCalls.length === 0) {
        session.orchestratorHistory.push(res.modelContent);
        break;
      }

      session.orchestratorHistory.push(res.modelContent);
      const toolResponses: ConversationContent['parts'] = [];
      let finished = false;

      for (const call of res.toolCalls) {
        onPhase('CODING', `[orchestrator-tool] ${call.name}`);
        const result = await dispatchTool(call.name, call.args);
        toolResponses.push({
          functionResponse: {
            name: call.name,
            response: result,
          },
        });
        if (call.name === 'finish_build' && result.ok) {
          finished = true;
        }
      }

      session.orchestratorHistory.push({ role: 'user', parts: toolResponses });
      session.orchestratorHistory = trimOrchestratorHistory(session.orchestratorHistory);

      if (finished) {
        break;
      }
    }

    // Deterministic completion check if the model exited early (or in local simulation mode).
    if (workspaceDir && repoUrl) {
      if (!verificationPassed && codingAgent) {
        const subRes = await codingAgent.executeTask({
          task: `Implement approved BuildBrief:\n${JSON.stringify(brief, null, 2)}`,
          contextNotes: provisionedNotes.join('\n') || undefined,
          history: session.codingAgentHistory,
          onLog: (msg) => onPhase('TESTING', msg),
        });
        session.codingAgentHistory = subRes.history;
        verificationPassed = subRes.passed;
        if (!verificationPassed) {
          return {
            passed: false,
            summary: subRes.summary,
            error: subRes.lastOutput.slice(0, 1500),
          };
        }
      }

      if (!commitSha) {
        onPhase('PUSHING', `Pushing branch ${branch} to remote...`);
        commitSha = await this.deps.gitEngine.commitAndPushBranch(
          workspaceDir,
          branch,
          `origin/${defaultBranch}`,
          brief.summary,
          brief.briefId,
          gitToken
        );
        onCommit?.(commitSha);
      }
    }

    if (!preview) {
      onPhase('BUILDING', 'Starting Cloud Build...');
      preview = await this.deps.deployer.buildAndDeployPreview({
        jobId,
        repoUrl,
        branch,
        workspaceDir,
        onLog: (msg) => onPhase('DEPLOYING_PREVIEW', msg),
      });
    }

    return {
      passed: true,
      summary: finalSummary || `Preview ready at ${preview.previewUrl}`,
      preview,
      commitSha,
    };
  }
}
