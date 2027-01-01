import type {
  AiProviderConfig,
  ChatAttachmentSummary,
  ChatLoopState,
  UserRequestAnswer,
  UserRequestView,
} from "../../../shared/types";
import type { AgentSkillCategory, AgentSkillItem } from "../../../shared/agentSkills";
import type { TaskRecord } from "./tasks";

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolExecutionOutput {
  output: string;
  isError?: boolean;
  screenshotBase64?: string;
}

export type ModelFailureKind =
  | "authentication"
  | "permission"
  | "rate_limited"
  | "timeout"
  | "unavailable"
  | "invalid_request"
  | "unknown"
  | "tools_unsupported"
  | "quota_exhausted"
  | "context_too_large"
  | "output_limit"
  | "invalid_tool_calls";

export interface ModelFailure {
  kind: ModelFailureKind;
  status?: number;
  message?: string;
  retryable?: boolean;
}

export const messageFailures = [
  "invalid_presentation",
  "invalid_arguments",
  "empty_message",
  "pick_with_final",
  "delivery",
] as const;

export type MessageFailure = (typeof messageFailures)[number];

export class ModelRequestError extends Error {
  readonly failure?: ModelFailure;
  constructor(messageOrFailure: string | ModelFailure, options?: ErrorOptions) {
    const msg =
      typeof messageOrFailure === "string"
        ? messageOrFailure
        : messageOrFailure.message ?? `Model request failed (${messageOrFailure.kind}).`;
    super(msg, options);
    this.name = "ModelRequestError";
    if (typeof messageOrFailure !== "string") {
      this.failure = messageOrFailure;
    }
  }
}

export class ContextLimitError extends ModelRequestError {
  constructor(message = "The model context window was exceeded.", options?: ErrorOptions) {
    super({ kind: "context_too_large", message }, options);
    this.name = "ContextLimitError";
  }
}

export class OutputLimitError extends Error {
  constructor(message = "The model output limit was exceeded.", options?: ErrorOptions) {
    super(message, options);
    this.name = "OutputLimitError";
  }
}

export class ToolFailureError extends Error {
  readonly toolName?: string;
  constructor(messageOrToolName: string, detail?: string, options?: ErrorOptions) {
    super(detail ?? messageOrToolName, options);
    this.name = "ToolFailureError";
    if (detail !== undefined) {
      this.toolName = messageOrToolName;
    }
  }
}

export class InvalidToolCallsError extends ToolFailureError {
  constructor(toolNameOrMessage: string, detail?: string, options?: ErrorOptions) {
    super(toolNameOrMessage, detail, options);
    this.name = "InvalidToolCallsError";
  }
}

export class MessageRejectedError extends Error {
  readonly reason: MessageFailure;
  constructor(reason: MessageFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MessageRejectedError";
    this.reason = reason;
  }
}

export function modelOutputFailure(error: unknown): ModelFailureKind | undefined {
  if (error instanceof OutputLimitError) return "output_limit";
  if (error instanceof InvalidToolCallsError) return "invalid_tool_calls";
  return undefined;
}

export interface AgentToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
  details?: Record<string, unknown>;
}

export interface AgentAudio {
  id: string;
  mimeType: string;
}

export interface AgentAudioInput {
  files: AgentAudio[];
  fallback: string;
}

export interface ModelUsageObservation {
  type: "model_usage";
  status?: "succeeded" | "failed" | "cancelled";
  id: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
  totalTokens: number;
  costUsd: number | null;
  estimateUsd?: number | null;
  costSource: "sdk_estimate" | "unavailable";
  createdAt: string;
}

export type RuntimeObservation =
  | { type: "tool_start"; id: string; name: string; input: unknown; startedAt: string }
  | {
      type: "tool_end";
      id: string;
      name: string;
      status: "succeeded" | "failed" | "cancelled";
      output?: unknown;
      error?: string;
      failure?: MessageFailure;
      finishedAt: string;
      durationMs: number;
    };

export type AgentEvent =
  | { type: "turn_start" }
  | { type: "message_start" }
  | {
      type: "message_end";
      status?: "succeeded" | "failed" | "cancelled" | "incomplete";
      contextExhausted?: boolean;
      beforeTool?: string;
    }
  | { type: "text_delta"; text: string }
  | { type: "thinking"; title: string }
  | { type: "retry"; model: string; attempt: number; attempts: number }
  | { type: "fallback"; from: string; to: string }
  | { type: "final"; text: string }
  | ModelUsageObservation
  | { type: "error"; message: string; contextExhausted?: boolean; failure?: ModelFailure };

export interface BrowserStep {
  action: string;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
}

export interface RuntimeAccount {
  preferredName: string | null;
  fullName: string | null;
  email: string | null;
}

export interface AgentTool {
  definition: AgentToolDefinition;
  eager?: boolean;
  parallel?: boolean;
  execute(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecutionOutput>;
}

export interface AgentLoopPort {
  getState(): ChatLoopState;
  sendUserMessage(
    prompt: string,
    explicitTabId?: string | null,
    runOpts?: { attachments?: ChatAttachmentSummary[] },
  ): Promise<void>;
  steer(instruction: string): void;
  stop(): void;
  stopSubagent?(subagentId: string): boolean;
  resolveContinuePrompt?(promptId: string, continueRunning: boolean): boolean;
  clearSession(): void;
  newChat?(): ChatLoopState;
  selectChat?(sessionId: string): boolean;
  deleteChat?(sessionId: string): void;
  setOnArtifactCreated?(
    cb?: (artifact: {
      filePath: string;
      fileName: string;
      previewUrl: string;
      sizeBytes?: number;
      sourceTool: string;
    }) => void,
  ): void;
  listAgentSkills?(domain?: string): AgentSkillItem[];
  saveAgentSkill?(input: {
    name: string;
    command?: string;
    description?: string;
    promptTemplate: string;
    category?: AgentSkillCategory;
    modeHint?: "converse" | "research" | "automate";
    domain?: string;
  }): unknown;
  deleteAgentSkill?(idOrSlug: string): boolean;
  runBackgroundTaskTurn?(ctx: {
    task: TaskRecord;
    turnId: string;
    threadId: string;
    sessionId: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<{ result: string; finishMessageId?: string }>;
}

export interface ToolExecutorPort {
  clearCache(): void;
  execute(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    turnId?: string;
    threadId?: string;
    ownerPromptText?: string;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput>;
}

export interface UserRequestsPort {
  listViews(): UserRequestView[];
  answer(requestId: string, answer: UserRequestAnswer): Promise<boolean>;
  answerForTab(tabId: string, action: "take-over" | "return"): Promise<boolean | undefined>;
  pageClosed(tabId: string): Promise<void>;
  requestPage?(opts: Record<string, unknown>): Promise<unknown>;
  requestQuestion?(opts: Record<string, unknown>): Promise<unknown>;
  requestCaptcha?(opts: Record<string, unknown>): Promise<unknown>;
}

export interface RateLimiterPort {
  incrementCaptchaQueue(): void;
  decrementCaptchaQueue(): void;
  isPausedForCaptcha(): boolean;
  pause?(): void;
  resume?(): void;
  drain?(deadlineMs: number): Promise<void>;
  waitForTurn(
    url: string,
    enabled: boolean,
    signal?: AbortSignal,
    options?: { holdLease?: boolean; maxConcurrentOverride?: number; priority?: number },
  ): Promise<{ domain: string; notice?: string; release?: () => void }>;
  recordRateLimitHit?(
    url: string,
    retryAfterMs?: number | string | null,
  ): { domain: string; consecutive429s: number; backoffMs: number; backoffUntilMs: number };
  recordRateLimitSuccess?(url: string): void;
  getPendingNoticesXml(): string | null;
  canRunAgent?(settings: AiProviderConfig): boolean;
}
