import type { FastifyInstance } from 'fastify';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../auth/basicAuth';
import { ISecretStore, SECRET_NAMES } from '../secrets/secretStore';
import { GitEngine } from '../git/gitEngine';
import { JobTracker } from '../build/jobTracker';
import { CloudBuildDeployer } from '../build/cloudBuild';
import { Planner } from '../agent/planner';
import { CodingAgent } from '../agent/builder';
import { VertexLlmClient } from '../agent/llmClient';
import { CostApprovalLog } from '../agent/costApprovalLog';
import { McpProvisioner } from '../mcp/provisioner';
import { IamGranter } from '../mcp/iamGranter';
import { redactText } from '../redact';
import type { CostApprovalEntry, GenerationConfig, LlmProvider, RepoConfig } from '../types';

export interface PlatformDependencies {
  repoRoot: string;
  secretStore: ISecretStore;
  gitEngine: GitEngine;
  jobTracker: JobTracker;
  deployer: CloudBuildDeployer;
  planner: Planner;
  approvalLog: CostApprovalLog;
  provisioner: McpProvisioner;
  iamGranter: IamGranter;
}

const DEFAULT_REPO_CONFIG: RepoConfig = {
  repoUrl: '',
  defaultBranch: 'main',
};

async function getRepoConfig(secretStore: ISecretStore): Promise<RepoConfig> {
  const raw = await secretStore.getLatest(SECRET_NAMES.REPO_CONFIG);
  if (!raw) return { ...DEFAULT_REPO_CONFIG };
  try {
    return { ...DEFAULT_REPO_CONFIG, ...(JSON.parse(raw) as Partial<RepoConfig>) };
  } catch {
    return { ...DEFAULT_REPO_CONFIG };
  }
}

function sanitizeGenerationConfig(input: unknown): GenerationConfig | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Record<string, unknown>;
  const parseOpt = (v: unknown, min: number, max: number): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    return Math.min(max, Math.max(min, n));
  };
  const cfg: GenerationConfig = {};
  const temp = parseOpt(raw.temperature, 0, 2);
  if (temp !== undefined) cfg.temperature = temp;
  const topP = parseOpt(raw.topP, 0, 1);
  if (topP !== undefined) cfg.topP = topP;
  const topK = parseOpt(raw.topK, 1, 1000);
  if (topK !== undefined) cfg.topK = Math.round(topK);
  const freq = parseOpt(raw.frequencyPenalty, -2, 2);
  if (freq !== undefined) cfg.frequencyPenalty = freq;
  const pres = parseOpt(raw.presencePenalty, -2, 2);
  if (pres !== undefined) cfg.presencePenalty = pres;
  const maxOut = parseOpt(raw.maxOutputTokens, 1, 65536);
  if (maxOut !== undefined) cfg.maxOutputTokens = Math.round(maxOut);
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

export async function registerPlatformApiRoutes(
  app: FastifyInstance,
  deps: PlatformDependencies
): Promise<void> {
  const {
    secretStore,
    gitEngine,
    jobTracker,
    deployer,
    planner,
    approvalLog,
    provisioner,
    iamGranter,
  } = deps;

  app.get('/settings', async () => {
    const [config, gitToken, geminiApiKey, adminHash] = await Promise.all([
      getRepoConfig(secretStore),
      secretStore.getLatest(SECRET_NAMES.GIT_TOKEN),
      secretStore.getLatest(SECRET_NAMES.GEMINI_API_KEY),
      secretStore.getLatest(SECRET_NAMES.ADMIN_HASH),
    ]);
    const hasGeminiApiKey = Boolean(geminiApiKey || process.env.GEMINI_API_KEY);
    return {
      repoUrl: config.repoUrl,
      defaultBranch: config.defaultBranch,
      upstreamUrl: config.upstreamUrl ?? '',
      llmProvider: config.llmProvider ?? (process.env.GEMINI_API_KEY ? 'api-key' : 'vertex'),
      geminiModel: config.geminiModel || process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
      vertexLocation: config.vertexLocation || process.env.VERTEX_AI_LOCATION || 'global',
      generationConfig: config.generationConfig ?? {},
      hasGitToken: Boolean(gitToken),
      hasGeminiApiKey,
      mustRotatePassword: !adminHash,
    };
  });

  app.put<{
    Body: {
      repoUrl?: string;
      defaultBranch?: string;
      upstreamUrl?: string;
      gitToken?: string;
      llmProvider?: LlmProvider;
      geminiApiKey?: string;
      geminiModel?: string;
      vertexLocation?: string;
      generationConfig?: GenerationConfig;
    };
  }>('/settings', async (req) => {
    const body = req.body ?? {};
    const updatedKeys: string[] = [];

    if (
      body.repoUrl !== undefined ||
      body.defaultBranch !== undefined ||
      body.upstreamUrl !== undefined ||
      body.llmProvider !== undefined ||
      body.geminiModel !== undefined ||
      body.vertexLocation !== undefined ||
      body.generationConfig !== undefined
    ) {
      const current = await getRepoConfig(secretStore);
      const nextProvider: LlmProvider | undefined =
        body.llmProvider === 'api-key' || body.llmProvider === 'vertex'
          ? body.llmProvider
          : current.llmProvider;
      const next: RepoConfig = {
        repoUrl: body.repoUrl !== undefined ? body.repoUrl.trim() : current.repoUrl,
        defaultBranch:
          body.defaultBranch !== undefined
            ? body.defaultBranch.trim() || 'main'
            : current.defaultBranch,
        upstreamUrl:
          body.upstreamUrl !== undefined ? body.upstreamUrl.trim() : current.upstreamUrl,
        llmProvider: nextProvider,
        geminiModel:
          body.geminiModel !== undefined ? body.geminiModel.trim() : current.geminiModel,
        vertexLocation:
          body.vertexLocation !== undefined
            ? body.vertexLocation.trim()
            : current.vertexLocation,
        generationConfig:
          body.generationConfig !== undefined
            ? sanitizeGenerationConfig(body.generationConfig)
            : current.generationConfig,
      };
      await secretStore.putNewVersion(SECRET_NAMES.REPO_CONFIG, JSON.stringify(next));
      secretStore.evict(SECRET_NAMES.REPO_CONFIG);
      if (body.repoUrl !== undefined) updatedKeys.push('repoUrl');
      if (body.defaultBranch !== undefined) updatedKeys.push('defaultBranch');
      if (body.upstreamUrl !== undefined) updatedKeys.push('upstreamUrl');
      if (body.llmProvider !== undefined) updatedKeys.push('llmProvider');
      if (body.geminiModel !== undefined) updatedKeys.push('geminiModel');
      if (body.vertexLocation !== undefined) updatedKeys.push('vertexLocation');
      if (body.generationConfig !== undefined) updatedKeys.push('generationConfig');
    }

    if (body.gitToken !== undefined && body.gitToken.trim().length > 0) {
      await secretStore.putNewVersion(SECRET_NAMES.GIT_TOKEN, body.gitToken.trim());
      secretStore.evict(SECRET_NAMES.GIT_TOKEN);
      updatedKeys.push('gitToken');
    }

    if (body.geminiApiKey !== undefined && body.geminiApiKey.trim().length > 0) {
      await secretStore.putNewVersion(SECRET_NAMES.GEMINI_API_KEY, body.geminiApiKey.trim());
      secretStore.evict(SECRET_NAMES.GEMINI_API_KEY);
      updatedKeys.push('geminiApiKey');
    }

    return { success: true, updatedKeys };
  });

  app.put<{ Body: { newPassword?: string } }>('/settings/password', async (req, reply) => {
    const newPassword = req.body?.newPassword ?? '';
    if (newPassword.length < 10) {
      return reply.code(400).send({
        error: 'WEAK_PASSWORD',
        message: 'Password must be at least 10 characters long.',
      });
    }
    const newHash = await hashPassword(newPassword);
    await secretStore.putNewVersion(SECRET_NAMES.ADMIN_HASH, newHash);
    secretStore.evict(SECRET_NAMES.ADMIN_HASH);
    return { status: 'PASSWORD_ROTATED' };
  });

  app.get('/chat/sessions', async () => {
    return { sessions: planner.listSessions() };
  });

  app.get('/briefs', async () => {
    return { briefs: planner.listBriefs() };
  });

  app.post<{ Body: { sessionId?: string; message?: string } }>('/chat', async (req, reply) => {
    const sessionId = req.body?.sessionId?.trim();
    const message = req.body?.message?.trim();
    if (!sessionId || !message) {
      return reply.code(400).send({ error: 'MISSING_FIELDS', message: 'sessionId and message are required.' });
    }
    const result = await planner.chat(sessionId, message);
    return { reply: result.reply, brief: result.brief, session: result.session };
  });

  app.post<{ Params: { briefId: string }; Body: { costActionIds?: string[] } }>(
    '/briefs/:briefId/approve',
    async (req, reply) => {
      const { briefId } = req.params;
      const costActionIds = req.body?.costActionIds ?? [];
      const brief = planner.getBrief(briefId);
      if (!brief) {
        return reply.code(404).send({ error: 'BRIEF_NOT_FOUND' });
      }

      const missing = brief.costActions
        .filter((ca) => !costActionIds.includes(ca.id))
        .map((ca) => ca.id);
      if (missing.length > 0) {
        return reply.code(400).send({
          error: 'COST_APPROVAL_REQUIRED',
          message: `All cost actions must be explicitly approved: ${missing.join(', ')}`,
          missingCostActionIds: missing,
        });
      }

      const approvals: CostApprovalEntry[] = [];
      for (const action of brief.costActions) {
        const entry = await approvalLog.appendApproval({
          briefId: brief.briefId,
          resourceKind: action.resourceKind,
          spec: action.spec,
          estimatedMonthlyUsd: action.estimatedMonthlyUsd,
          requiredRoles: action.requiredRoles,
        });
        action.approvalId = entry.approvalId;
        approvals.push(entry);
      }

      planner.approveBrief(brief.briefId, costActionIds);
      return { status: 'APPROVED', approvals, brief };
    }
  );

  app.get('/jobs', async () => {
    return { jobs: jobTracker.listJobs() };
  });

  app.post<{ Body: { briefId?: string } }>('/builds', async (req, reply) => {
    const briefId = req.body?.briefId?.trim();
    if (!briefId) {
      return reply.code(400).send({ error: 'MISSING_BRIEF_ID' });
    }
    const brief = planner.getBrief(briefId);
    if (!brief) {
      return reply.code(404).send({ error: 'BRIEF_NOT_FOUND' });
    }
    if (brief.status !== 'APPROVED') {
      return reply.code(403).send({
        error: 'BUILD_GATE_DENIED',
        message: 'Brief must be explicitly approved before dispatching a build.',
      });
    }

    for (const action of brief.costActions) {
      if (!action.approvalId || !(await approvalLog.hasValidApproval(brief.briefId, action.approvalId))) {
        return reply.code(403).send({
          error: 'COST_APPROVAL_INVALID',
          message: `Missing valid approval signature for cost action ${action.id}.`,
        });
      }
    }

    const approvedBrief = {
      ...brief,
      costActions: brief.costActions.map((ca) => ({ ...ca })),
    };
    const job = jobTracker.createJob(approvedBrief.briefId, approvedBrief.summary);
    planner.markConsumed(approvedBrief.briefId);

    // Run build pipeline asynchronously with SSE progress updates
    void (async () => {
      try {
        const config = await getRepoConfig(secretStore);
        const token = await secretStore.getLatest(SECRET_NAMES.GIT_TOKEN);
        const workspaceDir = path.join(os.tmpdir(), 'workspaces', job.jobId);

        jobTracker.emit(job.jobId, 'CODING', `Preparing workspace for brief ${approvedBrief.briefId}...`);

        for (const action of approvedBrief.costActions) {
          const iam = await iamGranter.ensureApprovedRoles(approvedBrief.briefId, action);
          if (iam.granted.length > 0) {
            jobTracker.emit(
              job.jobId,
              'CODING',
              `[IAM] ${iam.simulated ? 'Simulated grant' : 'Granted'} ${iam.granted.join(', ')} (approval ${action.approvalId})`
            );
          } else if (iam.alreadyBound.length > 0) {
            jobTracker.emit(
              job.jobId,
              'CODING',
              `[IAM] Already bound: ${iam.alreadyBound.join(', ')}`
            );
          }
          const prov = await provisioner.provisionApprovedResource(approvedBrief.briefId, action);
          jobTracker.emit(job.jobId, 'CODING', `MCP (${prov.status}): ${prov.details}`);
        }

        let workspaceDirForBuild: string | undefined;
        if (config.repoUrl) {
          await gitEngine.cloneRepo(config.repoUrl, workspaceDir, config.defaultBranch, token);
          await gitEngine.createBranch(workspaceDir, job.branch);

          const agent = new CodingAgent(
            workspaceDir,
            new VertexLlmClient({
              resolveConfig: async () => {
                const [latest, apiKey] = await Promise.all([
                  getRepoConfig(secretStore),
                  secretStore.getLatest(SECRET_NAMES.GEMINI_API_KEY),
                ]);
                return {
                  provider: latest.llmProvider,
                  apiKey: apiKey ?? undefined,
                  model: latest.geminiModel,
                  location: latest.vertexLocation,
                  generationConfig: latest.generationConfig,
                };
              },
            })
          );
          jobTracker.emit(job.jobId, 'TESTING', 'Running autonomous coding & verification loop...');
          const res = await agent.executeBrief(approvedBrief, approvalLog, (msg) =>
            jobTracker.emit(job.jobId, 'TESTING', msg)
          );
          if (!res.passed) {
            jobTracker.emit(job.jobId, 'FAILED', 'Verification suite failed after max retries.', {
              error: res.lastOutput.slice(0, 1000),
            });
            return;
          }

          jobTracker.emit(job.jobId, 'PUSHING', `Pushing branch ${job.branch} to remote...`);
          const sha = await gitEngine.commitAndPushBranch(
            workspaceDir,
            job.branch,
            `origin/${config.defaultBranch}`,
            approvedBrief.summary,
            approvedBrief.briefId,
            token
          );
          jobTracker.markCommit(job.jobId, sha);
          workspaceDirForBuild = workspaceDir;
        } else {
          jobTracker.emit(
            job.jobId,
            'TESTING',
            'No Git repoUrl configured; skipping remote clone/push in preview simulation.'
          );
        }

        jobTracker.emit(job.jobId, 'BUILDING', 'Starting Cloud Build...');
        const preview = await deployer.buildAndDeployPreview({
          jobId: job.jobId,
          repoUrl: config.repoUrl,
          branch: job.branch,
          workspaceDir: workspaceDirForBuild,
          onLog: (msg) => jobTracker.emit(job.jobId, 'DEPLOYING_PREVIEW', msg),
        });

        jobTracker.emit(
          job.jobId,
          'READY_FOR_PREVIEW',
          `Preview ready at ${preview.previewUrl}`,
          { previewUrl: preview.previewUrl, revisionName: preview.revisionName }
        );
      } catch (err: any) {
        jobTracker.emit(job.jobId, 'FAILED', redactText(err?.message ?? String(err)), {
          error: redactText(err?.message ?? String(err)),
        });
      }
    })();

    return reply.code(202).send({
      jobId: job.jobId,
      branch: job.branch,
      status: 'QUEUED',
    });
  });

  app.get<{ Params: { jobId: string } }>('/jobs/:jobId/events', async (req, reply) => {
    const { jobId } = req.params;
    const job = jobTracker.getJob(jobId);
    if (!job) {
      return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    }

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    for (const event of job.events) {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    const unsubscribe = jobTracker.subscribe(jobId, (event) => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    req.raw.on('close', () => {
      unsubscribe();
    });
  });

  app.post<{ Params: { jobId: string } }>('/jobs/:jobId/retry', async (req, reply) => {
    const { jobId } = req.params;
    const resumed = jobTracker.resumeJob(jobId);
    if (!resumed) {
      return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    }
    return { jobId: resumed.jobId, status: 'RESUMED' };
  });

  app.get('/history', async () => {
    try {
      return await gitEngine.getHistory(deps.repoRoot, 30);
    } catch {
      return [];
    }
  });

  app.post<{ Body: { jobId?: string; revisionName?: string } }>('/promote', async (req, reply) => {
    const revisionName = req.body?.revisionName?.trim();
    const jobId = req.body?.jobId?.trim();
    if (!revisionName) {
      return reply.code(400).send({ error: 'MISSING_REVISION_NAME' });
    }

    const { liveUrl } = await deployer.promoteRevision(revisionName);
    if (jobId) {
      const job = jobTracker.getJob(jobId);
      if (job) {
        const config = await getRepoConfig(secretStore);
        const token = await secretStore.getLatest(SECRET_NAMES.GIT_TOKEN);
        if (config.repoUrl && job.branch) {
          const workspaceDir = path.join(os.tmpdir(), 'workspaces', job.jobId);
          const mergedSha = await gitEngine.mergeBranchToMain(
            workspaceDir,
            job.branch,
            config.defaultBranch,
            token
          );
          await jobTracker.recordLastCommit(mergedSha, revisionName);
          return { status: 'PROMOTED', liveUrl, mergedSha };
        }
        if (job.commitSha) {
          await jobTracker.recordLastCommit(job.commitSha, revisionName);
        }
      }
    }
    return { status: 'PROMOTED', liveUrl };
  });

  app.post<{ Body: { targetSha?: string } }>('/rollback/preview', async (req, reply) => {
    const targetSha = req.body?.targetSha?.trim();
    if (!targetSha) {
      return reply.code(400).send({ error: 'MISSING_TARGET_SHA' });
    }
    const config = await getRepoConfig(secretStore);
    const preview = await deployer.buildAndDeployPreview({
      jobId: `rb-${targetSha.slice(0, 8)}`,
      repoUrl: config.repoUrl,
      branch: targetSha,
    });
    return { previewUrl: preview.previewUrl, revisionName: preview.revisionName };
  });

  app.post<{ Body: { targetSha?: string; revisionName?: string } }>(
    '/rollback/promote',
    async (req, reply) => {
      const targetSha = req.body?.targetSha?.trim();
      const revisionName = req.body?.revisionName?.trim() ?? `rev-${targetSha?.slice(0, 7) ?? ''}`;
      if (!targetSha) {
        return reply.code(400).send({ error: 'MISSING_TARGET_SHA' });
      }
      const config = await getRepoConfig(secretStore);
      const token = await secretStore.getLatest(SECRET_NAMES.GIT_TOKEN);
      const archiveBranch = await gitEngine.promoteRollback(
        deps.repoRoot,
        targetSha,
        config.defaultBranch,
        token
      );
      await deployer.promoteRevision(revisionName);
      await jobTracker.recordLastCommit(targetSha, revisionName);
      return { archiveBranch, activeSha: targetSha };
    }
  );

  app.post('/upstream/sync', async (req, reply) => {
    const config = await getRepoConfig(secretStore);
    if (!config.upstreamUrl) {
      return reply.code(400).send({
        error: 'UPSTREAM_URL_NOT_CONFIGURED',
        message: 'Set upstreamUrl in Settings before running upstream sync.',
      });
    }
    const token = await secretStore.getLatest(SECRET_NAMES.GIT_TOKEN);
    const result = await gitEngine.syncUpstream(
      deps.repoRoot,
      config.upstreamUrl,
      config.defaultBranch,
      token
    );
    return { status: result.status, logs: result.logs };
  });
}
