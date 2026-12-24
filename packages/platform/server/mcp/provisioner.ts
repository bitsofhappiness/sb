import { GoogleAuth } from 'google-auth-library';
import type { BuildBriefCostAction } from '../types';
import type { CostApprovalLog } from '../agent/costApprovalLog';
import { redactText } from '../redact';

export interface ProvisionResult {
  resourceKind: string;
  spec: string;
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

/**
 * Authenticated MCP Streamable HTTP JSON-RPC 2.0 client for provisioning Google Cloud resources.
 * Enforces signed approval verification in .ai/cost-approvals.jsonl before executing any cost action.
 */
export class McpProvisioner {
  private readonly auth: GoogleAuth;
  private sessionId: string | null = null;
  private initialized = false;
  private cachedTools: McpToolInfo[] | null = null;

  constructor(private readonly approvalLog: CostApprovalLog) {
    this.auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
  }

  private async getAuthHeaders(endpoint: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };

    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const staticToken = process.env.MCP_AUTH_TOKEN;
    if (staticToken) {
      headers.Authorization = `Bearer ${staticToken}`;
      return headers;
    }

    if (process.env.GOOGLE_CLOUD_PROJECT || endpoint.includes('.googleapis.com') || endpoint.includes('.run.app')) {
      try {
        const client = await this.auth.getClient();
        const tokenResp = await client.getAccessToken();
        const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      } catch {
        // Proceed without token if ADC is unavailable (e.g. local unsecured MCP server).
      }
    }

    return headers;
  }

  private async sendRpc(
    endpoint: string,
    payload: Record<string, unknown>,
    expectResponse = true
  ): Promise<JsonRpcResponse | null> {
    const headers = await this.getAuthHeaders(endpoint);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    const sid = response.headers.get('mcp-session-id');
    if (sid) {
      this.sessionId = sid;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`MCP_HTTP_ERROR (${response.status}): ${redactText(body)}`);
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
        throw new Error('MCP_PROTOCOL_ERROR: Empty SSE response from MCP server.');
      }
      rpc = JSON.parse(dataLine.slice(5).trim()) as JsonRpcResponse;
    } else {
      rpc = (await response.json()) as JsonRpcResponse;
    }

    if (rpc.error) {
      throw new Error(`MCP_RPC_ERROR (${rpc.error.code}): ${redactText(rpc.error.message)}`);
    }

    return rpc;
  }

  private async ensureInitialized(endpoint: string): Promise<void> {
    if (this.initialized) return;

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

    this.initialized = true;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const endpoint = process.env.GCP_MCP_SERVER_URL;
    if (!endpoint) return [];
    if (this.cachedTools) return this.cachedTools;

    await this.ensureInitialized(endpoint);
    const rpc = await this.sendRpc(endpoint, {
      jsonrpc: '2.0',
      id: 'tools_list_1',
      method: 'tools/list',
      params: {},
    });

    const tools = (rpc?.result?.tools as McpToolInfo[] | undefined) ?? [];
    this.cachedTools = tools;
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

    const endpoint = process.env.GCP_MCP_SERVER_URL;
    if (!endpoint) {
      return {
        resourceKind: action.resourceKind,
        spec: action.spec,
        status: 'SIMULATED',
        details: `Verified approval ${action.approvalId}. Set GCP_MCP_SERVER_URL to dispatch live MCP JSON-RPC calls.`,
      };
    }

    await this.ensureInitialized(endpoint);
    const tools = await this.listTools();
    const expectedName = `provision_${action.resourceKind}`;
    const matchingTool = tools.find((t) => t.name === expectedName)?.name ?? expectedName;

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
      status: 'PROVISIONED',
      details: `Dispatched ${matchingTool} via MCP (approval ${action.approvalId}).`,
      rawResult: rpc?.result,
    };
  }
}
