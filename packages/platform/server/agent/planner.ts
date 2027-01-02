import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BuildBrief,
  BuildBriefCostAction,
  ChatSession,
} from '../types';
import { redactText } from '../redact';
import type { ILlmClient } from './llmClient';

const COST_KEYWORDS: Array<{
  regex: RegExp;
  resourceKind: string;
  spec: string;
  estimatedMonthlyUsd: number;
  requiredRoles: string[];
}> = [
  {
    regex: /\b(postgres|postgresql|cloud\s*sql|mysql|sql\s*database)\b/i,
    resourceKind: 'cloud_sql_postgres',
    spec: 'db-f1-micro, us-central1',
    estimatedMonthlyUsd: 10,
    requiredRoles: ['roles/cloudsql.admin'],
  },
  {
    regex: /\b(redis|memorystore|cache)\b/i,
    resourceKind: 'memorystore_redis',
    spec: 'Basic 1GB, us-central1',
    estimatedMonthlyUsd: 35,
    requiredRoles: ['roles/redis.admin'],
  },
  {
    regex: /\b(firestore|nosql|document\s*db)\b/i,
    resourceKind: 'firestore_native',
    spec: 'nam5 multi-region (usage-based)',
    estimatedMonthlyUsd: 5,
    requiredRoles: ['roles/datastore.user'],
  },
  {
    regex: /\b(storage\s*bucket|gcs|file\s*upload|image\s*upload|cloud\s*storage)\b/i,
    resourceKind: 'cloud_storage_bucket',
    spec: 'Standard regional bucket',
    estimatedMonthlyUsd: 2,
    requiredRoles: ['roles/storage.admin'],
  },
  {
    regex: /\b(bigquery|data\s*warehouse|analytics\s*warehouse)\b/i,
    resourceKind: 'bigquery_dataset',
    spec: 'Multi-region US dataset (usage-based)',
    estimatedMonthlyUsd: 5,
    requiredRoles: ['roles/bigquery.admin'],
  },
  {
    regex: /\b(pub\/?sub|message\s*queue|event\s*bus)\b/i,
    resourceKind: 'pubsub_topic',
    spec: 'Topic + pull subscription (usage-based)',
    estimatedMonthlyUsd: 1,
    requiredRoles: ['roles/pubsub.admin'],
  },
  {
    regex: /\b(cloud\s*tasks|task\s*queue|background\s*jobs?)\b/i,
    resourceKind: 'cloud_tasks_queue',
    spec: 'Regional queue (usage-based)',
    estimatedMonthlyUsd: 1,
    requiredRoles: ['roles/cloudtasks.admin'],
  },
  {
    regex: /\b(spanner)\b/i,
    resourceKind: 'spanner',
    spec: '100 processing units, regional',
    estimatedMonthlyUsd: 65,
    requiredRoles: ['roles/spanner.admin'],
  },
  {
    regex: /\b(alloy\s*db)\b/i,
    resourceKind: 'alloydb',
    spec: 'Primary cluster, us-central1',
    estimatedMonthlyUsd: 120,
    requiredRoles: ['roles/alloydb.admin'],
  },
  {
    regex: /\b(compute\s*engine|virtual\s*machine|\bvm\b|gce)\b/i,
    resourceKind: 'compute_engine',
    spec: 'e2-micro, us-central1',
    estimatedMonthlyUsd: 7,
    requiredRoles: ['roles/compute.instanceAdmin.v1'],
  },
];

export class Planner {
  private sessions = new Map<string, ChatSession>();
  private briefs = new Map<string, BuildBrief>();

  constructor(private readonly llm: ILlmClient) {}

  listSessions(): ChatSession[] {
    return Array.from(this.sessions.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  getSession(sessionId: string): ChatSession | undefined {
    return this.sessions.get(sessionId);
  }

  getBrief(briefId: string): BuildBrief | undefined {
    return this.briefs.get(briefId);
  }

  listBriefs(): BuildBrief[] {
    return Array.from(this.briefs.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
  }

  approveBrief(briefId: string, approvedCostIds: string[]): BuildBrief {
    const brief = this.briefs.get(briefId);
    if (!brief) {
      throw new Error(`BRIEF_NOT_FOUND: ${briefId}`);
    }
    const missingCostIds = brief.costActions
      .filter((ca) => !approvedCostIds.includes(ca.id))
      .map((ca) => ca.id);
    if (missingCostIds.length > 0) {
      throw new Error(
        `COST_APPROVAL_REQUIRED: Explicit approval required for cost actions: ${missingCostIds.join(', ')}`
      );
    }
    brief.status = 'APPROVED';
    return brief;
  }

  markConsumed(briefId: string): void {
    const brief = this.briefs.get(briefId);
    if (brief) {
      brief.status = 'CONSUMED';
    }
  }

  async chat(
    sessionId: string,
    rawMessage: string
  ): Promise<{ reply: string; brief?: BuildBrief; session: ChatSession }> {
    const message = redactText(rawMessage.trim());
    const now = new Date().toISOString();

    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        title: message.slice(0, 48) || 'New Planning Session',
        messages: [],
        createdAt: now,
        updatedAt: now,
      };
      this.sessions.set(sessionId, session);
    }

    session.messages.push({ role: 'user', content: message, timestamp: now });
    session.updatedAt = now;

    const shouldCreateBrief =
      /\b(build|create|generate|confirm|ready|approve|brief|proceed|ship)\b/i.test(message);

    let brief: BuildBrief | undefined;
    if (shouldCreateBrief) {
      const fullConversation = session.messages.map((m) => m.content).join('\n');
      const transcript = session.messages
        .map((m) => `${m.role === 'user' ? 'USER' : 'ARCHITECT'}: ${m.content}`)
        .join('\n\n');

      const costActions: BuildBriefCostAction[] = [];
      for (const candidate of COST_KEYWORDS) {
        if (candidate.regex.test(fullConversation)) {
          costActions.push({
            id: `cost_${crypto.randomUUID().slice(0, 8)}`,
            resourceKind: candidate.resourceKind,
            spec: candidate.spec,
            estimatedMonthlyUsd: candidate.estimatedMonthlyUsd,
            requiredRoles: candidate.requiredRoles,
          });
        }
      }

      // Synthesize a real BuildBrief from the ENTIRE planning conversation (not hardcoded /about)
      let synthesized: Partial<BuildBrief> = {};
      try {
        const briefJsonRaw = await this.llm.generateText([
          {
            role: 'system',
            content: [
              'You synthesize a structured BuildBrief JSON from a planning conversation for a fixed Node.js (TypeScript) + Fastify monolith under src/.',
              'Respond with ONLY a valid JSON object (no markdown fences, no commentary) matching this exact shape:',
              '{"summary":"concise title of what is being built","requirements":"detailed markdown spec covering every page, feature, API endpoint, data model, UI/UX detail, GCP resource, and constraint agreed in the conversation","mode":"hybrid","pages":["/"],"apis":[{"method":"GET","path":"/api/health","description":"Health check"}],"packagesToInstall":[]}',
              'Do NOT invent generic /about pages unless the user actually asked for one. Capture every concrete detail discussed.',
            ].join(' '),
          },
          {
            role: 'user',
            content: `Synthesize the BuildBrief JSON from this full conversation:\n\n${transcript}`,
          },
        ]);

        const cleaned = briefJsonRaw
          .trim()
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();
        const jsonStart = cleaned.indexOf('{');
        const jsonEnd = cleaned.lastIndexOf('}');
        if (jsonStart >= 0 && jsonEnd > jsonStart) {
          synthesized = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1)) as Partial<BuildBrief>;
        }
      } catch {
        // Fallback below preserves full conversation transcript in requirements.
      }

      const fallbackSummary =
        session.messages.find((m) => m.role === 'user')?.content.slice(0, 140) ||
        message.slice(0, 140);

      brief = {
        briefId: `brf_${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        summary:
          typeof synthesized.summary === 'string' && synthesized.summary.trim().length > 0
            ? synthesized.summary.trim().slice(0, 200)
            : fallbackSummary,
        requirements:
          typeof synthesized.requirements === 'string' && synthesized.requirements.trim().length > 0
            ? synthesized.requirements.trim()
            : transcript,
        mode:
          synthesized.mode === 'mpa' ||
          synthesized.mode === 'api-only' ||
          synthesized.mode === 'hybrid'
            ? synthesized.mode
            : /\bapi[- ]only\b/i.test(fullConversation)
              ? 'api-only'
              : /\bmpa\b/i.test(fullConversation)
                ? 'mpa'
                : 'hybrid',
        pages:
          Array.isArray(synthesized.pages) && synthesized.pages.length > 0
            ? synthesized.pages.map((p) => String(p)).filter(Boolean)
            : ['/'],
        apis:
          Array.isArray(synthesized.apis) && synthesized.apis.length > 0
            ? synthesized.apis
            : [{ method: 'GET', path: '/api/health', description: 'Service health check' }],
        packagesToInstall: Array.isArray(synthesized.packagesToInstall)
          ? synthesized.packagesToInstall.map((p) => String(p)).filter(Boolean)
          : [],
        costActions,
        status: 'PENDING_APPROVAL',
        createdAt: now,
      };
      this.briefs.set(brief.briefId, brief);
    }

    let appReadme = '';
    try {
      appReadme = await fs.readFile(path.join(process.cwd(), 'src', 'APP_README.md'), 'utf8');
    } catch {
      appReadme = '';
    }

    const llmReply = await this.llm.generateText([
      {
        role: 'system',
        content: [
          'You are the AI Site Builder planning assistant and a specialist Google Cloud Platform (GCP) architect.',
          'Application being edited: a single-tenant Node.js 22 (TypeScript) + Fastify 5 monolith hosted on Google Cloud Run. Customer code lives strictly under src/ (src/mode.json, src/app.ts, src/pages/, src/api/, src/public/, src/tests/, src/APP_README.md).',
          'HARD CONSTRAINT: Do NOT ask the user if they want to change the language, runtime, or framework — always plan within the existing Node.js/TypeScript + Fastify codebase under src/.',
          'Design solutions primarily using GCP-native resources (Cloud Run, Firestore, Cloud SQL, AlloyDB, Spanner, Memorystore/Redis, Cloud Storage, BigQuery, Pub/Sub, Cloud Tasks, Secret Manager, and Vertex AI) instead of third-party alternatives.',
          'Discuss requirements freely with the user, NEVER edit files directly, and NEVER request or repeat credentials.',
          'All code changes and billable GCP resource provisioning occur only after the user explicitly approves a BuildBrief.',
          appReadme ? `\nCurrent Application Context (src/APP_README.md):\n${appReadme.slice(0, 3500)}` : '',
        ]
          .filter(Boolean)
          .join(' '),
      },
      ...session.messages.map((m) => ({ role: m.role, content: m.content })),
    ]);

    const reply = brief
      ? `${llmReply}\n\nI've prepared Build Brief \`${brief.briefId}\` for your review. No code changes or billable resources will run until you approve it below.`
      : llmReply;

    session.messages.push({
      role: 'assistant',
      content: redactText(reply),
      timestamp: new Date().toISOString(),
      briefId: brief?.briefId,
    });
    session.updatedAt = new Date().toISOString();

    return { reply: redactText(reply), brief, session };
  }
}
