import { GoogleAuth } from 'google-auth-library';
import type { BuildBriefCostAction } from '../types';
import type { CostApprovalLog } from '../agent/costApprovalLog';
import { redactText } from '../redact';

export const OFFICIAL_GCP_MCP_ENDPOINTS: Readonly<Record<string, string>> = {
  // Compute
  cloud_run: 'https://run.googleapis.com/mcp',
  compute_engine: 'https://compute.googleapis.com/mcp',
  // Databases
  cloud_sql_postgres: 'https://sqladmin.googleapis.com/mcp',
  cloud_sql_mysql: 'https://sqladmin.googleapis.com/mcp',
  alloydb: 'https://alloydb.googleapis.com/mcp',
  firestore_native: 'https://firestore.googleapis.com/mcp',
  spanner: 'https://spanner.googleapis.com/mcp',
  // Caching
  memorystore_redis: 'https://redis.googleapis.com/mcp',
  // Storage & Analytics
  cloud_storage_bucket: 'https://storage.googleapis.com/mcp',
  bigquery_dataset: 'https://bigquery.googleapis.com/mcp',
  // Messaging
  pubsub_topic: 'https://pubsub.googleapis.com/mcp',
};

const MCP_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);
const MCP_MAX_RETRIES = 4;
const MCP_BASE_BACKOFF_MS = 15_000;
const MCP_MAX_BACKOFF_MS = 30_000;
const DEFAULT_MIN_MCP_GAP_MS = 15_000;

let lastMcpCallAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getMcpRetryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MCP_MAX_BACKOFF_MS, Math.round(seconds * 1000));
    }
  }
  const exp = Math.min(MCP_MAX_BACKOFF_MS, MCP_BASE_BACKOFF_MS * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * 400);
  return Math.min(MCP_MAX_BACKOFF_MS, exp + jitter);
}

export interface ProvisionResult {
  resourceKind: string;
  spec: string;
  endpoint: string;
  status: 'PROVISIONED' | 'SIMULATED' | 'NEEDS_MANUAL_CONFIG';
  details: string;
  rawResult?: unknown;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface EndpointSession {
  sessionId: string | null;
  initialized: boolean;
  tools: McpToolInfo[] | null;
}

/**
 * Resolves the official Google Cloud managed remote MCP endpoint for a resource kind.
 * Uses GCP_MCP_SERVER_URL as an override only when explicitly configured.
 */
export function resolveGcpMcpEndpoint(resourceKind: string): string | null {
  if (process.env.GCP_MCP_SERVER_URL) {
    return process.env.GCP_MCP_SERVER_URL;
  }
  return OFFICIAL_GCP_MCP_ENDPOINTS[resourceKind] ?? null;
}

export function deriveResourceName(prefix: string, specOrPurpose: string): string {
  const cleanPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'site-db';
  const slug = specOrPurpose
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  const combined = (slug ? `${cleanPrefix}-${slug}` : `${cleanPrefix}-main`)
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
  return combined.length >= 4 ? combined : 'site-db-main';
}

/**
 * Builds only arguments accepted by the discovered MCP tool inputSchema so we never
 * send unknown custom fields (like approvalId/briefId) to official Google MCP servers.
 */
export function buildToolArguments(
  tool: McpToolInfo | undefined,
  resourceKind: string,
  spec: string,
  projectId: string | undefined,
  region: string
): Record<string, unknown> {
  const props = tool?.inputSchema?.properties ?? {};
  const args: Record<string, unknown> = {};
  if ('parent' in props && projectId) {
    args.parent =
      resourceKind === 'firestore_native'
        ? `projects/${projectId}`
        : `projects/${projectId}/locations/${region}`;
  }
  if ('project' in props && projectId) {
    args.project = projectId;
  }
  if ('projectId' in props && projectId) {
    args.projectId = projectId;
  }
  if ('location' in props) {
    args.location = region;
  }
  if ('region' in props) {
    args.region = region;
  }

  // Firestore create_database defaults using the current deployment region
  if (resourceKind === 'firestore_native') {
    if ('databaseId' in props) {
      args.databaseId = deriveResourceName('site-db', spec);
    }
    if ('database' in props) {
      args.database = {
        type: 'FIRESTORE_NATIVE',
        locationId: region,
      };
    }
  }

  return args;
}

/**
 * Authenticated MCP Streamable HTTP JSON-RPC 2.0 client targeting Google Cloud's official
 * managed remote MCP servers (https://<service>.googleapis.com/mcp).
 * Enforces signed approval verification in .ai/cost-approvals.jsonl before executing any cost action,
 * plus 15s rate limiting and exponential backoff retries on transient failures.
 */
export class McpProvisioner {
  private readonly auth: GoogleAuth;
  private readonly minCallGapMs: number;
  private sessions = new Map<string, EndpointSession>();

  constructor(
    private readonly approvalLog: CostApprovalLog,
    options?: { minCallGapMs?: number }
  ) {
    this.auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    const envGap = process.env.MCP_MIN_GAP_MS ? Number(process.env.MCP_MIN_GAP_MS) : undefined;
    this.minCallGapMs =
      options?.minCallGapMs ??
      (envGap !== undefined && Number.isFinite(envGap) && envGap >= 0
        ? envGap
        : DEFAULT_MIN_MCP_GAP_MS);
  }

  private async waitForCallGap(): Promise<void> {
    if (this.minCallGapMs <= 0) return;
    const elapsed = Date.now() - lastMcpCallAt;
    if (elapsed < this.minCallGapMs) {
      await sleep(this.minCallGapMs - elapsed);
    }
    lastMcpCallAt = Date.now();
  }

  private getSession(endpoint: string): EndpointSession {
    let session = this.sessions.get(endpoint);
    if (!session) {
      session = { sessionId: null, initialized: false, tools: null };
      this.sessions.set(endpoint, session);
    }
    return session;
  }

  private async getAuthHeaders(endpoint: string): Promise<Record<string, string>> {
    const session = this.getSession(endpoint);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };

    if (session.sessionId) {
      headers['Mcp-Session-Id'] = session.sessionId;
    }

    const staticToken = process.env.MCP_AUTH_TOKEN;
    if (staticToken) {
      headers.Authorization = `Bearer ${staticToken}`;
      return headers;
    }

    const client = await this.auth.getClient();
    const tokenResp = await client.getAccessToken();
    const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
    if (!token) {
      throw new Error(`MCP_AUTH_ERROR: Unable to acquire ADC access token for ${endpoint}`);
    }
    headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  private async sendRpc(
    endpoint: string,
    payload: Record<string, unknown>,
    expectResponse = true
  ): Promise<JsonRpcResponse | null> {
    const session = this.getSession(endpoint);
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= MCP_MAX_RETRIES; attempt++) {
      await this.waitForCallGap();
      const headers = await this.getAuthHeaders(endpoint);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      const sid = response.headers.get('mcp-session-id');
      if (sid) {
        session.sessionId = sid;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        const err = new Error(`MCP_HTTP_ERROR (${response.status}) [${endpoint}]: ${redactText(body)}`);
        lastError = err;
        if (!MCP_RETRYABLE_STATUSES.has(response.status) || attempt === MCP_MAX_RETRIES) {
          throw err;
        }
        await sleep(getMcpRetryDelayMs(attempt, response.headers.get('retry-after')));
        continue;
      }

      if (!expectResponse || response.status === 202) {
        return null;
      }

      const contentType = response.headers.get('content-type') ?? '';
      let rpc: JsonRpcResponse;
      if (contentType.includes('text/event-stream')) {
        const text = await response.text();
        const dataLine = text
          .split('\n')
          .find((line) => line.startsWith('data:'));
        if (!dataLine) {
          throw new Error(`MCP_PROTOCOL_ERROR [${endpoint}]: Empty SSE response from MCP server.`);
        }
        rpc = JSON.parse(dataLine.slice(5).trim()) as JsonRpcResponse;
      } else {
        rpc = (await response.json()) as JsonRpcResponse;
      }

      if (rpc.error) {
        throw new Error(
          `MCP_RPC_ERROR (${rpc.error.code}) [${endpoint}]: ${redactText(rpc.error.message)}`
        );
      }

      return rpc;
    }

    throw lastError ?? new Error(`MCP_ERROR [${endpoint}]: Request failed.`);
  }

  private async ensureInitialized(endpoint: string): Promise<void> {
    const session = this.getSession(endpoint);
    if (session.initialized) return;

    await this.sendRpc(endpoint, {
      jsonrpc: '2.0',
      id: 'init_1',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: {
          name: 'ai-site-builder',
          version: '2.0.0',
        },
      },
    });

    await this.sendRpc(
      endpoint,
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      },
      false
    );

    session.initialized = true;
  }

  async listTools(endpoint: string): Promise<McpToolInfo[]> {
    const session = this.getSession(endpoint);
    if (session.tools) return session.tools;

    await this.ensureInitialized(endpoint);
    const rpc = await this.sendRpc(endpoint, {
      jsonrpc: '2.0',
      id: 'tools_list_1',
      method: 'tools/list',
      params: {},
    });

    const tools = (rpc?.result?.tools as McpToolInfo[] | undefined) ?? [];
    session.tools = tools;
    return tools;
  }

  /**
   * Lists official Google Cloud MCP tools and their inputSchemas for a given resourceKind/service.
   * Returns a simulated catalog in local mode (when GOOGLE_CLOUD_PROJECT & MCP_AUTH_TOKEN are unset).
   */
  async discoverToolsForService(resourceKind: string): Promise<{
    endpoint: string;
    simulated: boolean;
    tools: McpToolInfo[];
  }> {
    const endpoint = resolveGcpMcpEndpoint(resourceKind);
    if (!endpoint) {
      throw new Error(`MCP_UNKNOWN_SERVICE: No official Google MCP endpoint mapped for "${resourceKind}".`);
    }
    if (!process.env.GOOGLE_CLOUD_PROJECT && !process.env.MCP_AUTH_TOKEN) {
      return {
        endpoint,
        simulated: true,
        tools: [
          {
            name: `create_${resourceKind}`,
            description: `Simulated local discovery for ${resourceKind} on ${endpoint}`,
            inputSchema: {
              type: 'object',
              properties: { parent: { type: 'string' }, name: { type: 'string' } },
              required: ['parent'],
            },
          },
        ],
      };
    }
    const tools = await this.listTools(endpoint);
    return { endpoint, simulated: false, tools };
  }

  /**
   * Approval-gated dynamic MCP tool invocation used by the OrchestratorAgent.
   * Allows the AI to read the real tool schema from discoverToolsForService(), construct valid
   * arguments, and self-correct any validation errors without bypassing the HMAC approval gate.
   */
  async callApprovedTool(params: {
    briefId: string;
    approvalId: string;
    resourceKind: string;
    toolName: string;
    args: Record<string, unknown>;
  }): Promise<{
    ok: boolean;
    endpoint: string;
    simulated: boolean;
    isError?: boolean;
    result?: unknown;
    error?: string;
  }> {
    if (!params.approvalId) {
      throw new Error(
        `COST_APPROVAL_REQUIRED: Cannot call MCP tool "${params.toolName}" without an approvalId.`
      );
    }
    const valid = await this.approvalLog.hasValidApproval(params.briefId, params.approvalId);
    if (!valid) {
      throw new Error(
        `COST_APPROVAL_INVALID: Signature verification failed for ${params.approvalId}.`
      );
    }

    const endpoint = resolveGcpMcpEndpoint(params.resourceKind);
    if (!endpoint) {
      return {
        ok: false,
        endpoint: 'none',
        simulated: false,
        error: `No official Google MCP endpoint mapped for "${params.resourceKind}".`,
      };
    }

    if (!process.env.GOOGLE_CLOUD_PROJECT && !process.env.MCP_AUTH_TOKEN) {
      return {
        ok: true,
        endpoint,
        simulated: true,
        result: {
          message: `Local mode simulated call to ${params.toolName} on ${endpoint}`,
          arguments: params.args,
        },
      };
    }

    let rpc: JsonRpcResponse | null;
    try {
      rpc = await this.sendRpc(endpoint, {
        jsonrpc: '2.0',
        id: params.approvalId,
        method: 'tools/call',
        params: {
          name: params.toolName,
          arguments: params.args,
        },
      });
    } catch (err: any) {
      return {
        ok: false,
        endpoint,
        simulated: false,
        isError: true,
        error: redactText(err?.message ?? String(err)),
      };
    }

    if (rpc?.result?.isError) {
      const errText = redactText(JSON.stringify(rpc.result.content ?? rpc.result));
      if (/already exists|ALREADY_EXISTS/i.test(errText)) {
        return {
          ok: true,
          endpoint,
          simulated: false,
          result: { status: 'ALREADY_EXISTS', details: errText },
        };
      }
      return {
        ok: false,
        endpoint,
        simulated: false,
        isError: true,
        error: errText,
        result: rpc.result,
      };
    }

    return {
      ok: true,
      endpoint,
      simulated: false,
      result: rpc?.result,
    };
  }

  async provisionApprovedResource(
    briefId: string,
    action: BuildBriefCostAction
  ): Promise<ProvisionResult> {
    if (!action.approvalId) {
      throw new Error(
        `COST_APPROVAL_REQUIRED: Cannot provision ${action.resourceKind} without approval.`
      );
    }
    const valid = await this.approvalLog.hasValidApproval(briefId, action.approvalId);
    if (!valid) {
      throw new Error(
        `COST_APPROVAL_INVALID: Signature verification failed for ${action.approvalId}.`
      );
    }

    const endpoint = resolveGcpMcpEndpoint(action.resourceKind);
    if (!endpoint) {
      return {
        resourceKind: action.resourceKind,
        spec: action.spec,
        endpoint: 'none',
        status: 'SIMULATED',
        details: `No official Google MCP endpoint mapped for ${action.resourceKind} (approval ${action.approvalId}).`,
      };
    }

    if (!process.env.GOOGLE_CLOUD_PROJECT && !process.env.MCP_AUTH_TOKEN) {
      return {
        resourceKind: action.resourceKind,
        spec: action.spec,
        endpoint,
        status: 'SIMULATED',
        details: `Local mode: verified approval ${action.approvalId}. On Cloud Run this dispatches to ${endpoint}.`,
      };
    }

    const tools = await this.listTools(endpoint);
    const expectedName = `provision_${action.resourceKind}`;
    const matchedTool =
      tools.find((t) => t.name === expectedName) ??
      tools.find((t) => /create|provision/i.test(t.name));

    if (!matchedTool) {
      return {
        resourceKind: action.resourceKind,
        spec: action.spec,
        endpoint,
        status: 'NEEDS_MANUAL_CONFIG',
        details: `Connected to ${endpoint} (approval ${action.approvalId}), discovered tools: [${tools.map((t) => t.name).join(', ') || 'none'}]. Continuing build so code can wire env vars.`,
      };
    }

    const region = process.env.CLOUD_RUN_REGION ?? 'us-central1';
    const args = buildToolArguments(
      matchedTool,
      action.resourceKind,
      action.spec,
      process.env.GOOGLE_CLOUD_PROJECT,
      region
    );
    const required = matchedTool.inputSchema?.required ?? [];
    const missing = required.filter((key) => !(key in args));

    if (missing.length > 0) {
      return {
        resourceKind: action.resourceKind,
        spec: action.spec,
        endpoint,
        status: 'NEEDS_MANUAL_CONFIG',
        details: `Tool "${matchedTool.name}" on ${endpoint} requires fields [${missing.join(', ')}] not yet supplied automatically. Continuing build without failing.`,
      };
    }

    const rpc = await this.sendRpc(endpoint, {
      jsonrpc: '2.0',
      id: action.approvalId,
      method: 'tools/call',
      params: {
        name: matchedTool.name,
        arguments: args,
      },
    });

    if (rpc?.result?.isError) {
      const errText = redactText(JSON.stringify(rpc.result.content ?? rpc.result));
      if (/already exists|ALREADY_EXISTS/i.test(errText)) {
        return {
          resourceKind: action.resourceKind,
          spec: action.spec,
          endpoint,
          status: 'PROVISIONED',
          details: `Resource already exists via ${matchedTool.name} on ${endpoint} (${region}).`,
          rawResult: rpc.result,
        };
      }
      return {
        resourceKind: action.resourceKind,
        spec: action.spec,
        endpoint,
        status: 'NEEDS_MANUAL_CONFIG',
        details: `MCP tool "${matchedTool.name}" returned an error: ${errText}. Continuing build.`,
        rawResult: rpc.result,
      };
    }

    return {
      resourceKind: action.resourceKind,
      spec: action.spec,
      endpoint,
      status: 'PROVISIONED',
      details: `Dispatched ${matchedTool.name} to ${endpoint} (approval ${action.approvalId}).`,
      rawResult: rpc?.result,
    };
  }
}
