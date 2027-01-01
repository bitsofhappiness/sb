export type AppMode = 'mpa' | 'api-only' | 'hybrid';

export interface BuildBriefApi {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  path: string;
  description: string;
}

export interface BuildBriefCostAction {
  id: string;
  resourceKind: string;
  spec: string;
  estimatedMonthlyUsd: number;
  requiredRoles?: string[];
  approvalId?: string;
}

export interface BuildBrief {
  briefId: string;
  sessionId: string;
  summary: string;
  requirements?: string;
  mode: AppMode;
  pages: string[];
  apis: BuildBriefApi[];
  packagesToInstall: string[];
  costActions: BuildBriefCostAction[];
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'CONSUMED';
  createdAt: string;
}

export interface CostApprovalEntry {
  approvalId: string;
  briefId: string;
  resourceKind: string;
  spec: string;
  estimatedMonthlyUsd: number;
  requiredRoles?: string[];
  approvedAt: string;
  sha256: string;
}

export type JobPhase =
  | 'QUEUED'
  | 'CODING'
  | 'TESTING'
  | 'PUSHING'
  | 'BUILDING'
  | 'DEPLOYING_PREVIEW'
  | 'READY_FOR_PREVIEW'
  | 'FAILED'
  | 'INTERRUPTED';

export interface JobLogEvent {
  timestamp: string;
  phase: JobPhase;
  log: string;
  previewUrl?: string;
  revisionName?: string;
  branch?: string;
  error?: string;
}

export interface BuildJob {
  jobId: string;
  briefId: string;
  branch: string;
  phase: JobPhase;
  heartbeatAt: number;
  createdAt: string;
  updatedAt: string;
  previewUrl?: string;
  revisionName?: string;
  commitSha?: string;
  summary?: string;
  error?: string;
  events: JobLogEvent[];
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  briefId?: string;
}

export interface ChatSession {
  sessionId: string;
  title: string;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

export type LlmProvider = 'vertex' | 'api-key';

export interface GenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  maxOutputTokens?: number;
}

export interface RepoConfig {
  repoUrl: string;
  defaultBranch: string;
  upstreamUrl?: string;
  llmProvider?: LlmProvider;
  geminiModel?: string;
  vertexLocation?: string;
  generationConfig?: GenerationConfig;
}

export interface LastCommitState {
  sha: string;
  revisionName: string;
  updatedAt: string;
}

export interface HistoryEntry {
  sha: string;
  timestamp: string;
  summary: string;
  revisionName: string;
}
