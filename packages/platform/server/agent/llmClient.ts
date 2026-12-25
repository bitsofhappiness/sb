import { GoogleAuth } from 'google-auth-library';
import { redactText } from '../redact';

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

/**
 * Production Vertex AI / Gemini client using GoogleAuth (ADC on Cloud Run) with optional
 * GEMINI_API_KEY fallback for local testing. Never receives Git tokens or secrets.
 */
export class VertexLlmClient implements ILlmClient {
  private readonly projectId: string | undefined;
  private readonly location: string;
  private readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly auth: GoogleAuth;

  constructor(options?: {
    projectId?: string;
    region?: string;
    location?: string;
    model?: string;
    apiKey?: string;
  }) {
    this.projectId = options?.projectId ?? process.env.GOOGLE_CLOUD_PROJECT;
    this.location =
      options?.location ??
      process.env.VERTEX_AI_LOCATION ??
      options?.region ??
      'global';
    this.model = options?.model ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
    this.apiKey = options?.apiKey ?? process.env.GEMINI_API_KEY;
    this.auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
  }

  private isConfigured(): boolean {
    return Boolean(this.projectId || this.apiKey);
  }

  private async callEndpoint(body: Record<string, unknown>): Promise<GeminiResponse> {
    let endpoint: string;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.projectId) {
      const host =
        this.location === 'global'
          ? 'aiplatform.googleapis.com'
          : `${this.location}-aiplatform.googleapis.com`;
      endpoint = `https://${host}/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${this.model}:generateContent`;
      const client = await this.auth.getClient();
      const tokenResp = await client.getAccessToken();
      const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
      if (!token) {
        throw new Error('VERTEX_AI_AUTH_ERROR: Unable to acquire access token from ADC.');
      }
      headers.Authorization = `Bearer ${token}`;
    } else if (this.apiKey) {
      endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    } else {
      throw new Error('LLM_NOT_CONFIGURED: Set GOOGLE_CLOUD_PROJECT or GEMINI_API_KEY.');
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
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

    if (!this.isConfigured()) {
      const lastUser = [...sanitized].reverse().find((m) => m.role === 'user')?.content ?? '';
      return [
        `I've noted your requirements: "${lastUser.slice(0, 240)}".`,
        'When you are ready to lock in the plan, say "generate brief" or describe any extra pages, APIs, or cloud databases you need.',
      ].join(' ');
    }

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
    if (!this.isConfigured()) {
      return {
        text: 'LLM not configured (set GOOGLE_CLOUD_PROJECT or GEMINI_API_KEY). Running verification suite only.',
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
