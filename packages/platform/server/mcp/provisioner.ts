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

export interface ProvisionResult {
  resourceKind: string;
  spec: string;
  endpoint: string;
  status: 'PROVISIONED' | 'SIMULATED';
  details: string;
  rawResult?: unknown;
}

export interface McpToolInfo {
  name: string;
  description?: string;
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

/**
 * Authenticated MCP Streamable HTTP JSON-RPC 2.0 client targeting Google Cloud's official
 * managed remote MCP servers (https://<service>.googleapis.com/mcp).
 * Enforces signed approval verification in .ai/cost-approvals.jsonl before executing any cost action.
 */
export class McpProvisioner {
  private readonly auth: GoogleAuth;
  private sessions = new Map<string, EndpointSession>();

  constructor(private readonly approvalLog: CostApprovalLog) {
    this.auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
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
      throw new Error(`MCP_HTTP_ERROR (${response.status}) [${endpoint}]: ${redactText(body)}`);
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

    await this.ensureInitialized(endpoint);
    const tools = await this.listTools(endpoint);
    const expectedName = `provision_${action.resourceKind}`;
    const matchingTool =
      tools.find((t) => t.name === expectedName)?.name ??
      tools.find((t) => /create|provision/i.test(t.name))?.name ??
      expectedName;

    const rpc = await this.sendRpc(endpoint, {
      jsonrpc: '2.0',
      id: action.approvalId,
      method: 'tools/call',
      params: {
        name: matchingTool,
        arguments: {
          spec: action.spec,
          approvalId: action.approvalId,
          briefId,
          projectId: process.env.GOOGLE_CLOUD_PROJECT,
          region: process.env.CLOUD_RUN_REGION ?? 'us-central1',
        },
      },
    });

    return {
      resourceKind: action.resourceKind,
      spec: action.spec,
      endpoint,
      status: 'PROVISIONED',
      details: `Dispatched ${matchingTool} to ${endpoint} (approval ${action.approvalId}).`,
      rawResult: rpc?.result,
    };
  }
}
