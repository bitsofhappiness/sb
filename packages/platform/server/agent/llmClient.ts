import { GoogleAuth } from 'google-auth-library';
import type { GenerationConfig, LlmProvider } from '../types';
import { redactText, registerSecretForRedaction } from '../redact';

export interface LlmMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ConversationPart {
  text?: string;
  functionCall?: ToolCall;
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

export interface ConversationContent {
  role: 'user' | 'model';
  parts: ConversationPart[];
}

export interface ToolGenerationResult {
  text: string;
  toolCalls: ToolCall[];
  modelContent: ConversationContent;
}

export interface ILlmClient {
  generateText(messages: LlmMessage[]): Promise<string>;
  generateWithTools(params: {
    systemPrompt: string;
    contents: ConversationContent[];
    tools: ToolDeclaration[];
  }): Promise<ToolGenerationResult>;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: ConversationPart[];
    };
  }>;
}

export interface LlmRuntimeConfig {
  provider?: LlmProvider;
  apiKey?: string;
  model?: string;
  location?: string;
  generationConfig?: GenerationConfig;
}

function buildGenerationConfigPayload(cfg?: GenerationConfig): Record<string, number> | undefined {
  if (!cfg) return undefined;
  const out: Record<string, number> = {};
  if (typeof cfg.temperature === 'number' && Number.isFinite(cfg.temperature)) {
    out.temperature = cfg.temperature;
  }
  if (typeof cfg.topP === 'number' && Number.isFinite(cfg.topP)) {
    out.topP = cfg.topP;
  }
  if (typeof cfg.topK === 'number' && Number.isFinite(cfg.topK)) {
    out.topK = Math.round(cfg.topK);
  }
  if (typeof cfg.frequencyPenalty === 'number' && Number.isFinite(cfg.frequencyPenalty)) {
    out.frequencyPenalty = cfg.frequencyPenalty;
  }
  if (typeof cfg.presencePenalty === 'number' && Number.isFinite(cfg.presencePenalty)) {
    out.presencePenalty = cfg.presencePenalty;
  }
  if (typeof cfg.maxOutputTokens === 'number' && Number.isFinite(cfg.maxOutputTokens)) {
    out.maxOutputTokens = Math.round(cfg.maxOutputTokens);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Production Vertex AI / Gemini API client supporting runtime provider switching
 * ('vertex' vs 'api-key'), shared region/location, model ID, and generation hyperparameters.
 */
export class VertexLlmClient implements ILlmClient {
  private readonly projectId: string | undefined;
  private readonly defaultLocation: string;
  private readonly defaultModel: string;
  private readonly defaultApiKey: string | undefined;
  private readonly resolveConfig?: () => Promise<LlmRuntimeConfig>;
  private readonly auth: GoogleAuth;

  constructor(options?: {
    projectId?: string;
    region?: string;
    location?: string;
    model?: string;
    apiKey?: string;
    resolveConfig?: () => Promise<LlmRuntimeConfig>;
  }) {
    this.projectId = options?.projectId ?? process.env.GOOGLE_CLOUD_PROJECT;
    this.defaultLocation =
      options?.location ??
      process.env.VERTEX_AI_LOCATION ??
      options?.region ??
      'global';
    this.defaultModel = options?.model ?? process.env.GEMINI_MODEL ?? 'gemini-3-flash-preview';
    this.defaultApiKey = options?.apiKey ?? process.env.GEMINI_API_KEY;
    this.resolveConfig = options?.resolveConfig;
    this.auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
  }

  private async getTarget(): Promise<{
    provider: LlmProvider;
    apiKey: string | undefined;
    location: string;
    model: string;
    generationConfig: Record<string, number> | undefined;
  }> {
    const runtime = this.resolveConfig ? await this.resolveConfig() : undefined;
    const apiKey = runtime?.apiKey?.trim() || this.defaultApiKey;
    if (apiKey) {
      registerSecretForRedaction(apiKey);
    }
    const provider: LlmProvider =
      runtime?.provider ?? (apiKey ? 'api-key' : 'vertex');
    return {
      provider,
      apiKey,
      location: runtime?.location?.trim() || this.defaultLocation,
      model: runtime?.model?.trim() || this.defaultModel,
      generationConfig: buildGenerationConfigPayload(runtime?.generationConfig),
    };
  }

  private async callEndpoint(body: Record<string, unknown>): Promise<GeminiResponse | null> {
    const target = await this.getTarget();

    if (target.provider === 'api-key') {
      if (!target.apiKey && !this.projectId) {
        return null;
      }
      if (!target.apiKey) {
        throw new Error(
          'GEMINI_API_KEY_MISSING: Switch provider to Vertex AI or add your Gemini API key in Settings.'
        );
      }
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${target.model}:generateContent?key=${encodeURIComponent(target.apiKey)}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          ...(target.generationConfig ? { generationConfig: target.generationConfig } : {}),
        }),
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`GEMINI_API_ERROR (${response.status}): ${redactText(errBody)}`);
      }
      return (await response.json()) as GeminiResponse;
    }

    if (!this.projectId) {
      return null;
    }

    const host =
      target.location === 'global'
        ? 'aiplatform.googleapis.com'
        : `${target.location}-aiplatform.googleapis.com`;
    const endpoint = `https://${host}/v1/projects/${this.projectId}/locations/${target.location}/publishers/google/models/${target.model}:generateContent`;
    const client = await this.auth.getClient();
    const tokenResp = await client.getAccessToken();
    const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
    if (!token) {
      throw new Error('VERTEX_AI_AUTH_ERROR: Unable to acquire access token from ADC.');
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...body,
        ...(target.generationConfig ? { generationConfig: target.generationConfig } : {}),
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`VERTEX_AI_ERROR (${response.status}): ${redactText(errBody)}`);
    }

    return (await response.json()) as GeminiResponse;
  }

  async generateText(messages: LlmMessage[]): Promise<string> {
    const sanitized = messages.map((m) => ({
      role: m.role,
      content: redactText(m.content),
    }));

    const systemParts = sanitized
      .filter((m) => m.role === 'system')
      .map((m) => ({ text: m.content }));

    const contents = sanitized
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    const data = await this.callEndpoint({
      contents,
      systemInstruction: systemParts.length ? { parts: systemParts } : undefined,
    });

    if (!data) {
      const lastUser = [...sanitized].reverse().find((m) => m.role === 'user')?.content ?? '';
      return [
        `I've noted your requirements: "${lastUser.slice(0, 240)}".`,
        'When you are ready to lock in the plan, say "generate brief" or describe any extra pages, APIs, or cloud databases you need.',
      ].join(' ');
    }

    return (
      data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? '')
        .join('')
        .trim() ?? ''
    );
  }

  async generateWithTools(params: {
    systemPrompt: string;
    contents: ConversationContent[];
    tools: ToolDeclaration[];
  }): Promise<ToolGenerationResult> {
    const sanitizedContents: ConversationContent[] = params.contents.map((c) => ({
      role: c.role,
      parts: c.parts.map((p) => {
        if (p.text !== undefined) {
          return { text: redactText(p.text) };
        }
        return p;
      }),
    }));

    const data = await this.callEndpoint({
      systemInstruction: {
        parts: [{ text: redactText(params.systemPrompt) }],
      },
      contents: sanitizedContents,
      tools: [
        {
          functionDeclarations: params.tools,
        },
      ],
    });

    if (!data) {
      return {
        text: 'LLM not configured (set GOOGLE_CLOUD_PROJECT or add a Gemini API key in Settings). Running verification suite only.',
        toolCalls: [],
        modelContent: {
          role: 'model',
          parts: [
            {
              text: 'LLM not configured. Running verification suite only.',
            },
          ],
        },
      };
    }

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((p) => p.text ?? '')
      .join('')
      .trim();
    const toolCalls: ToolCall[] = [];
    for (const part of parts) {
      if (part.functionCall?.name) {
        toolCalls.push({
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
        });
      }
    }

    return {
      text,
      toolCalls,
      modelContent: {
        role: 'model',
        parts,
      },
    };
  }
}
