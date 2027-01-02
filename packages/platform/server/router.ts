import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { registerBasicAuth } from './auth/basicAuth';
import { ISecretStore, SECRET_NAMES } from './secrets/secretStore';
import { GitEngine } from './git/gitEngine';
import { JobTracker } from './build/jobTracker';
import { CloudBuildDeployer } from './build/cloudBuild';
import { VertexLlmClient } from './agent/llmClient';
import { Planner } from './agent/planner';
import { OrchestratorAgent } from './agent/orchestrator';
import { CostApprovalLog } from './agent/costApprovalLog';
import { McpProvisioner } from './mcp/provisioner';
import { IamGranter } from './mcp/iamGranter';
import { registerPlatformApiRoutes } from './routes/platformApi';

export interface BuildServerOptions {
  secretStore: ISecretStore;
  repoRoot?: string;
  adminUiDistPath?: string;
  registerAppRoutes?: (app: FastifyInstance) => Promise<void> | void;
}

export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const adminUiDistPath =
    options.adminUiDistPath ?? path.join(repoRoot, 'packages', 'platform', 'admin-ui', 'dist');

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: [
        'req.headers.authorization',
        'req.body.gitToken',
        'req.body.newPassword',
      ],
    },
    bodyLimit: 10 * 1024 * 1024,
  });

  let signingSecret = await options.secretStore.getLatest(SECRET_NAMES.COST_SIGNING_SECRET);
  if (!signingSecret) {
    signingSecret = process.env.COST_APPROVAL_SIGNING_SECRET ?? crypto.randomBytes(32).toString('hex');
    await options.secretStore.putNewVersion(SECRET_NAMES.COST_SIGNING_SECRET, signingSecret);
  }

  const resolveLlmConfig = async () => {
    const [raw, apiKey] = await Promise.all([
      options.secretStore.getLatest(SECRET_NAMES.REPO_CONFIG),
      options.secretStore.getLatest(SECRET_NAMES.GEMINI_API_KEY),
    ]);
    if (!raw) return { apiKey: apiKey ?? undefined };
    try {
      const parsed = JSON.parse(raw) as {
        llmProvider?: 'vertex' | 'api-key';
        geminiModel?: string;
        vertexLocation?: string;
        generationConfig?: {
          temperature?: number;
          topP?: number;
          topK?: number;
          frequencyPenalty?: number;
          presencePenalty?: number;
          maxOutputTokens?: number;
        };
      };
      return {
        provider: parsed.llmProvider,
        apiKey: apiKey ?? undefined,
        model: parsed.geminiModel,
        location: parsed.vertexLocation,
        generationConfig: parsed.generationConfig,
      };
    } catch {
      return { apiKey: apiKey ?? undefined };
    }
  };

  const llmClient = new VertexLlmClient({ resolveConfig: resolveLlmConfig });
  const gitEngine = new GitEngine();
  const jobTracker = new JobTracker(options.secretStore);
  const deployer = new CloudBuildDeployer();
  const planner = new Planner(llmClient);
  const approvalLog = new CostApprovalLog(repoRoot, signingSecret);
  const provisioner = new McpProvisioner(approvalLog);
  const iamGranter = new IamGranter(approvalLog);
  const orchestrator = new OrchestratorAgent(llmClient, {
    approvalLog,
    provisioner,
    iamGranter,
    gitEngine,
    deployer,
  });

  // Unauthenticated platform liveness/readiness probe for Cloud Run
  app.get('/__healthz', async () => {
    return {
      status: 'ok',
      mode: process.env.GOOGLE_CLOUD_PROJECT ? 'gcp' : 'local',
      service: process.env.SERVICE_NAME ?? 'ai-site-builder',
    };
  });

  // Protected Platform REST & SSE API
  await app.register(
    async (adminApi) => {
      adminApi.addHook('onRequest', registerBasicAuth(options.secretStore));
      await registerPlatformApiRoutes(adminApi, {
        repoRoot,
        secretStore: options.secretStore,
        gitEngine,
        jobTracker,
        deployer,
        planner,
        orchestrator,
        approvalLog,
        provisioner,
        iamGranter,
      });
    },
    { prefix: '/__api/platform' }
  );

  // Protected Admin Console SPA
  await app.register(
    async (adminUi) => {
      adminUi.addHook('onRequest', registerBasicAuth(options.secretStore));
      await adminUi.register(fastifyStatic, {
        root: adminUiDistPath,
        prefix: '/',
        decorateReply: false,
        index: ['index.html'],
      });
      const serveAdminIndex = async (_req: unknown, reply: import('fastify').FastifyReply) => {
        const html = await fs.readFile(path.join(adminUiDistPath, 'index.html'), 'utf8');
        return reply
          .header('Cache-Control', 'no-store')
          .type('text/html; charset=utf-8')
          .send(html);
      };
      adminUi.get('/', serveAdminIndex);
    },
    { prefix: '/__admin' }
  );

  // Defensive Customer App Registration — failures never bring down /__admin or /__api/platform
  if (options.registerAppRoutes) {
    try {
      await options.registerAppRoutes(app);
    } catch (err) {
      app.log.error(
        { err },
        'Customer application error during route registration; core platform preserved.'
      );
    }
  }

  return app;
}
