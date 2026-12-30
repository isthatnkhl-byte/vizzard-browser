import crypto from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import {
  getModelPresetsForProvider,
  isIncognitoWorkspace,
  type AiProviderConfig,
  type BrowserSettings,
  ChatAttachmentSummary,
  ChatLoopState,
  ChatMessageView,
  CreatedFileAttachment,
  GenerativePresentation,
  LiveTabPreview,
  LongTaskContinuePrompt,
  SubagentRunView,
  ToolCallLog,
} from "../../../shared/types";
import {
  BUILTIN_AGENT_SKILLS,
  expandAgentSkillPrompt,
  parseLeadingSlashCommand,
  type AgentSkillCategory,
  type AgentSkillItem,
} from "../../../shared/agentSkills";
import { formatAttachmentsForModel } from "./attachments";
import { redactSecretText } from "../security/redaction";
import type {
  AgentToolDefinition,
  VizzardDatabasePort,
  McpIntegrationPort,
  MemoryBrief,
  ModelTracesPort,
  TaskPort,
  TaskRecord,
} from "../ports";
import type { TabPoolManager } from "../browser/tabManager";
import { redactSensitiveUrlParams } from "../browser/urlUtils";
import {
  searchMessagesFtsPaginated,
  type MessageSearchPage,
} from "../storage/fts";
import { ensureSqliteThread } from "../storage/traces";
import { requeueReadOnlyTurnFenced } from "../core/locks";
import { AdmissionPausedError, StepAdmissions } from "./admissions";
import { TaskCoordinator } from "./tasks";
import { createToolProgress, type ToolBatchOutcome } from "./toolProgress";
import {
  closeInterruptedConversationTurns,
  SessionCheckpointStore,
  type CheckpointMessage,
} from "./checkpoint";
import {
  disposePersistentCliSession,
  isCliAgentProvider,
  resolveCliPreset,
} from "./claudeAcpHost";
import {
  cacheRetentionForIdle,
  collapseSupersededTabSnapshots,
  isContextExhausted,
  modelContext,
  pruneEarlierResults,
  pruneRecentImages,
  threadPromptCacheKey,
  WARM_CACHE_MS,
  type TimestampedConversationTurn,
} from "./contextBudget";
import { createContextOutput } from "./contextOutput";
import { modelFailure, ModelCooldownTracker } from "./failureTaxonomy";
import { streamWithFallback } from "./fallback";
import { lighterEffort, probeOllamaCapabilities, resolveModelSpec } from "./modelCatalog";
import {
  buildGeminiContents,
  collectStreamedTurn,
  estimateConversationTokens,
  parseGeminiCandidateParts,
  streamProviderTurn,
  type ConversationTurn,
  type GeminiCandidatePart,
  type ModelTurnResponse,
} from "./models";
import {
  compactOwnerContext,
  firstInstruction,
  localResultTimes,
  observerInstruction,
  ownerContext,
  requestParts,
  scheduledInstruction,
  systemPrompt,
  type PromptContextInput,
  type PromptTaskEntry,
} from "./prompt";
import {
  forgetSentMemory,
  prepareSentMemory,
  type SentMemoryMode,
  type SentMemoryStore,
} from "./sentMemory";
import type { AgentRateLimiter } from "./rateLimiter";
import type { KeepOutStore } from "../security/keepOutStore";
import {
  AGENT_TOOL_DEFINITIONS,
  EXTERNAL_MCP_TOOL_DEFINITIONS,
  type ToolExecutor,
  wrapUntrusted,
} from "./toolExecutor";
import {
  buildActiveTools,
  detectToolGroupsForPrompt,
  formatLoadedToolResult,
  getToolGroupForName,
  parseRequestedToolGroups,
  type LazyToolGroupId,
} from "./toolGroups";
import { ActionLocatorCacheStore } from "./actionCache";
import { WorkflowScriptsStore } from "./workflowScripts";
import {
  CoordinatorHandoffGuard,
  CoordinatorHandoffLockedError,
  type ThreadQueue,
} from "./threadQueue";
import { cancelTurnOperations, withTurnCancellation } from "./turnCancellation";

export type { ConversationTurn, GeminiCandidatePart };
export { buildGeminiContents, parseGeminiCandidateParts };

export const MUTATING_TAB_STEPS = new Set([
  "tab_navigate",
  "tab_click",
  "tab_type",
  "tab_edit_text",
  "tab_select",
  "tab_check",
  "tab_uncheck",
  "tab_drag",
  "tab_interact_element",
  "tab_mouse",
  "tab_press_key",
  "tab_press",
  "tab_back",
  "tab_forward",
  "tab_reload",
  "tab_run",
  "tab_webmcp_call",
  "run_workflow_script",
  "tab_accept_dialog",
  "tab_dismiss_dialog",
  "tab_upload",
]);

export function isTabLaneToolName(name: string): boolean {
  return name.startsWith("tab_") || name === "run_workflow_script";
}

export interface PlannedToolCallLanes {
  lanes: number[][];
  callLanes: string[];
  skipPreviewIndices: Set<number>;
}

/**
 * Partition a turn's tool calls into ordered execution lanes so same-tab UI actions
 * run strictly in emitted order while non-tab tools and distinct explicit tabs run in parallel.
 */
export function planToolCallExecutionLanes(
  toolCalls: ReadonlyArray<{ name: string; input?: Record<string, unknown> }>,
  focusTabId?: string | null,
): PlannedToolCallLanes {
  const hasDynamicFocusChange = toolCalls.some(
    (c) => c.name === "tab_open" || c.name === "tab_focus" || c.name === "tab_switch",
  );
  const callLanes = toolCalls.map((c, idx) => {
    if (!isTabLaneToolName(c.name)) return `parallel:${idx}`;
    const explicitTabId =
      typeof c.input?.tabId === "string" && c.input.tabId.trim()
        ? c.input.tabId.trim()
        : "";
    if (explicitTabId && c.name !== "tab_focus" && c.name !== "tab_switch") {
      return hasDynamicFocusChange ? "tab:__focus_seq__" : `tab:${explicitTabId}`;
    }
    return hasDynamicFocusChange ? "tab:__focus_seq__" : `tab:${focusTabId ?? "__focus__"}`;
  });

  const lastTabIdxByLane = new Map<string, number>();
  const laneBuckets = new Map<string, number[]>();
  callLanes.forEach((lane, idx) => {
    if (lane.startsWith("tab:")) lastTabIdxByLane.set(lane, idx);
    const bucket = laneBuckets.get(lane) ?? [];
    bucket.push(idx);
    laneBuckets.set(lane, bucket);
  });

  const skipPreviewIndices = new Set<number>();
  callLanes.forEach((lane, idx) => {
    if (lane.startsWith("tab:") && lastTabIdxByLane.get(lane) !== idx) {
      skipPreviewIndices.add(idx);
    }
  });

  return {
    lanes: Array.from(laneBuckets.values()),
    callLanes,
    skipPreviewIndices,
  };
}

export interface ModelToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  thoughtSignature?: string;
}

const MAX_AGENT_STEPS = 25;
export const LONG_TASK_CHECKIN_INTERVAL_MS = 5 * 60_000;

const ROUTINE_FOLLOWUP_TOOLS = new Set([
  "tab_read",
  "tab_diff",
  "tab_click",
  "tab_type",
  "tab_select",
  "tab_check",
  "tab_hover",
  "tab_scroll",
  "tab_press_key",
  "tab_wait",
]);

/**
 * Returns `ai.fastModel` only when compatible with the active provider. On CLI agent providers,
 * stale cross-provider values (e.g. `gemini-3.5-flash-lite` saved before switching to `antigravity-cli`)
 * are ignored so subprocesses never fail with an unavailable model error.
 */
export function resolveEffectiveFastModel(ai: AiProviderConfig): string | undefined {
  const fast = ai.fastModel?.trim();
  if (!fast) return undefined;
  if (isCliAgentProvider(ai.provider)) {
    const allowed = new Set(getModelPresetsForProvider(ai.provider).map((p) => p.id));
    if (!allowed.has(fast) && fast !== ai.model.trim()) {
      return undefined;
    }
  }
  return fast;
}

/**
 * Picks a lighter model/effort for fresh CLI/API background, compaction, or subagent workers
 * without disturbing the main chat's persistent CLI session signature.
 * On `antigravity-cli`, maps `-(medium|high|xhigh)` suffixes to `-low` or bare models to
 * `--effort low` (never `"none"`, which `gemini-4-hydrogen` rejects).
 */
export function resolveAdaptiveWorkerConfig(
  ai: AiProviderConfig,
  purpose: "background" | "delegate" | "compaction",
): AiProviderConfig {
  const explicitFast = resolveEffectiveFastModel(ai);
  if (explicitFast) {
    const fastSpec = resolveModelSpec({ ...ai, model: explicitFast });
    const rawEffort = lighterEffort(fastSpec.efforts, ai.effort ?? "medium", purpose);
    const effort =
      ai.provider === "antigravity-cli" && rawEffort === "off"
        ? "off"
        : ai.provider === "antigravity-cli"
          ? "low"
          : rawEffort;
    return { ...ai, model: explicitFast, effort };
  }
  if (ai.provider === "antigravity-cli") {
    const trimmed = ai.model.trim();
    if (/-(medium|high|xhigh)$/i.test(trimmed)) {
      return {
        ...ai,
        model: trimmed.replace(/-(medium|high|xhigh)$/i, "-low"),
        effort: "off",
      };
    }
    return {
      ...ai,
      effort: "low",
    };
  }
  const spec = resolveModelSpec({ ...ai, model: ai.model });
  return {
    ...ai,
    effort: lighterEffort(spec.efforts, ai.effort ?? "medium", purpose),
  };
}

/**
 * Tiered effort/model routing for routine error-free follow-up browser steps.
 * Preserves the primary `model` when `fastModel` is unset (and always for CLI providers)
 * so KV prefix caching stays warm and CLI subprocesses keep the user-selected model.
 */
export function selectStepModelConfig(
  ai: AiProviderConfig,
  supportedEfforts: Parameters<typeof lighterEffort>[0],
  opts: {
    step: number;
    casualTurn?: boolean;
    hasScheduleCache?: boolean;
    hasAttachments?: boolean;
    previousStepRoutineOk?: boolean;
    previousStepHadError?: boolean;
  },
): AiProviderConfig {
  if (opts.hasScheduleCache) return ai;
  if (isCliAgentProvider(ai.provider) && resolveCliPreset(ai.provider).supportsPersistentStreamJson) {
    return ai;
  }
  if (opts.step === 0) {
    if (!opts.hasAttachments && opts.casualTurn) {
      const nextEffort =
        ai.effort && ["high", "xhigh", "max"].includes(ai.effort) ? ai.effort : ("minimal" as const);
      return { ...ai, effort: nextEffort };
    }
    return ai;
  }
  if (!opts.previousStepRoutineOk || opts.previousStepHadError) {
    return ai;
  }
  if (ai.effort === "xhigh" || ai.effort === "max") {
    return ai;
  }
  const fastModel = isCliAgentProvider(ai.provider) ? undefined : resolveEffectiveFastModel(ai);
  const nextEffort = lighterEffort(supportedEfforts, ai.effort ?? "medium", "delegate");
  if (!fastModel && nextEffort === ai.effort) return ai;
  return {
    ...ai,
    ...(fastModel ? { model: fastModel } : {}),
    effort: nextEffort,
  };
}

const READ_ONLY_TURN_TOOLS = new Set([
  "tab_list",
  "tab_read",
  "tab_diff",
  "tab_screenshot",
  "tab_wait",
  "tab_read_markdown",
  "tab_find_by_text",
  "tab_webmcp_list",
  "web_search",
  "fetch_content",
  "external_mcp_servers",
  "external_mcp_tools",
  "load_tools",
  "task",
  "send_message",
]);

const SUBAGENT_ACCENT_COLORS = [
  "#60a5fa",
  "#34d399",
  "#f472b6",
  "#fbbf24",
  "#a78bfa",
  "#2dd4bf",
];

const SUBAGENT_SCREENSHOT_REFRESH_TOOLS = new Set([
  "tab_open",
  "tab_navigate",
  "tab_click",
  "tab_hover",
  "tab_type",
  "tab_edit_text",
  "tab_select",
  "tab_check",
  "tab_drag",
  "tab_interact_element",
  "tab_mouse",
  "tab_scroll",
  "tab_scroll_until",
  "tab_press_key",
  "tab_wait",
  "run_workflow_script",
]);

const SUBAGENT_TAB_TOOLS = new Set([
  "tab_open",
  "tab_navigate",
  "tab_read",
  "tab_diff",
  "tab_screenshot",
  "tab_read_markdown",
  "tab_find_by_text",
  "tab_click",
  "tab_hover",
  "tab_type",
  "tab_edit_text",
  "tab_select",
  "tab_check",
  "tab_drag",
  "tab_interact_element",
  "tab_mouse",
  "tab_scroll",
  "tab_scroll_until",
  "tab_press_key",
  "tab_wait",
  "tab_evaluate",
  "tab_run",
  "tab_focus",
  "run_workflow_script",
]);

function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Turn aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Turn aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const CASUAL_ACTION_RE =
  /\b(?:tab|tabs|page|pages|site|url|browser|screen|click|open|read|scroll|fill|search|find|check|summarize|summary|file|files|mcp|email|mail|form|login|download|book|run|code|extract|list|this|current|remember|memory|save|schedule|task|workspace|extension)\b|https?:\/\/|[a-z0-9-]+\.(?:com|org|net|io|dev|ai|co)\b/i;

function isCasualConversationPrompt(prompt: string): boolean {
  const clean = prompt.trim();
  if (!clean || clean.length > 42) return false;
  return !CASUAL_ACTION_RE.test(clean);
}

export interface SendMessageRunOptions {
  scheduleCache?: "short" | "long";
  observerSources?: string;
  memoryBrief?: MemoryBrief;
  proactivity?: PromptContextInput["proactivity"];
  retryDelayMs?: number;
  attachments?: ChatAttachmentSummary[];
}

/**
 * Agentic Cloud Loop + `ChatRequestBuilder` + Active-Tab Injector,
 * running locally against your chosen LLM provider (Anthropic, OpenAI, Gemini, Ollama, Claude ACP).
 */
function parseAgentReactionPrefix(raw: string): {
  reaction?: "thumbs_up" | "salute";
  text: string;
  pendingPrefix: boolean;
} {
  const match = /^\s*\[react:(thumbs_up|salute)\]\s*/i.exec(raw);
  if (match) {
    return {
      reaction: match[1].toLowerCase() as "thumbs_up" | "salute",
      text: raw.slice(match[0].length),
      pendingPrefix: false,
    };
  }
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith("[") && trimmedStart.length < 22 && !trimmedStart.includes("]")) {
    return { text: "", pendingPrefix: true };
  }
  return { text: raw, pendingPrefix: false };
}

function formatUiSafeAiError(raw: string): string {
  const cleaned = raw.trim();
  const phaseMatch = /\s*\[request phase: [^\]]+\]/i.exec(cleaned);
  const phaseSuffix = phaseMatch ? ` ${phaseMatch[0].trim()}` : "";
  const withoutPhase = phaseMatch ? cleaned.replace(phaseMatch[0], "").trim() : cleaned;

  const jsonStart = withoutPhase.indexOf("{");
  if (jsonStart >= 0) {
    const prefix = withoutPhase.slice(0, jsonStart).replace(/:\s*$/, "").trim();
    const candidateJson = withoutPhase.slice(jsonStart);
    try {
      const parsed = JSON.parse(candidateJson) as {
        error?: { code?: number; status?: string; message?: string } | string;
        message?: string;
      };
      const errObj =
        parsed.error && typeof parsed.error === "object"
          ? parsed.error
          : undefined;
      const errMsg =
        (errObj && typeof errObj.message === "string" && errObj.message) ||
        (typeof parsed.error === "string" ? parsed.error : undefined) ||
        (typeof parsed.message === "string" ? parsed.message : undefined);
      if (errMsg) {
        const singleLineMsg = errMsg.replace(/\s+/g, " ").trim();
        const clippedMsg =
          singleLineMsg.length > 260 ? `${singleLineMsg.slice(0, 257)}...` : singleLineMsg;
        const statusTag = errObj?.status ? ` (${errObj.status})` : "";
        const head = prefix ? `${prefix}: ` : "";
        return `${head}${clippedMsg}${statusTag}${phaseSuffix}`;
      }
    } catch {
      // Fall back to line-compacted clipping below
    }
  }

  const normalized = withoutPhase.replace(/\s+/g, " ").trim();
  const clipped = normalized.length > 320 ? `${normalized.slice(0, 317)}...` : normalized;
  return `${clipped}${phaseSuffix}`;
}

export class AiAgentLoop {
  private readonly tabPool: TabPoolManager;
  private readonly toolExecutor: ToolExecutor;
  private readonly rateLimiter: AgentRateLimiter;
  private readonly getSettings: () => BrowserSettings;
  private readonly onStateChanged: (state: ChatLoopState) => void;
  private readonly onStreamDelta?: (delta: {
    sessionId: string;
    messageId: string;
    text: string;
    thinkingText?: string;
  }) => void;
  private readonly threadQueue?: ThreadQueue;
  private readonly traces?: ModelTracesPort;
  private readonly database?: VizzardDatabasePort;
  private readonly tasks?: TaskPort;
  private readonly integrations?: McpIntegrationPort;
  private readonly keepOutStore?: KeepOutStore;
  private readonly workflowScripts: WorkflowScriptsStore;
  private readonly actionCache: ActionLocatorCacheStore;
  private readonly loadedToolGroups = new Set<LazyToolGroupId>();
  private readonly inFlightPreviews = new Map<string, Promise<void>>();
  private readonly hydratedMcpServers = new Set<string>();
  private readonly failedMcpHydrateAt = new Map<string, number>();
  private turnMcpSnapshotCache: {
    key: string;
    value: {
      turnTools: AgentToolDefinition[];
      hasExternalMcp: boolean;
      externalServerNames: string[];
      mcpServers?: PromptContextInput["mcpServers"];
      connectedApps?: PromptContextInput["connectedApps"];
    };
  } | null = null;
  private readonly recallMemory?: (
    query: string,
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<MemoryBrief | null>;
  private readonly coordinatorGuard = new CoordinatorHandoffGuard();
  private readonly cooldowns = new ModelCooldownTracker();
  private readonly ollamaContextCache = new Map<string, number>();
  private readonly sentMemory: SentMemoryStore = new Map();
  private readonly contextOutput: ReturnType<typeof createContextOutput>;
  private readonly checkpoints: SessionCheckpointStore;
  private readonly chatSessions = new Map<
    string,
    {
      id: string;
      title: string;
      createdAt: number;
      updatedAt: number;
      messages: ChatMessageView[];
      liveTabPreview?: LiveTabPreview;
      error?: string;
      status: ChatLoopState["status"];
    }
  >();

  private sessionId = `chat-${crypto.randomUUID().slice(0, 8)}`;
  private messages: ChatMessageView[] = [];
  private liveTabPreview: LiveTabPreview | undefined;
  private status: ChatLoopState["status"] = "idle";
  private error: string | undefined;
  private retryCountdownSec = 0;
  private retryTotalSec = 0;
  private retryReason: string | undefined;
  private activeAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private readonly subagentAborts = new Map<string, AbortController>();
  private subagentColorSeq = 0;
  private readonly longTaskCheckInMs: number;
  private readonly collectLiveSecrets?: () => Iterable<string>;
  private continuePrompt: LongTaskContinuePrompt | null = null;
  private continueWaiter: ((continueRunning: boolean) => void) | null = null;
  private continueCheckInTimer: ReturnType<typeof setTimeout> | null = null;
  private onContinueResolvedHook?: (continueRunning: boolean) => void;
  private pendingSteer: string | null = null;
  private requestStartedAt = Date.now();
  private lastActivityAt = 0;
  private lastContextUsedTokens = 0;
  private lastCachedProvider: string | undefined;
  private lastCachedModel: string | undefined;

  constructor(opts: {
    tabPool: TabPoolManager;
    toolExecutor: ToolExecutor;
    rateLimiter: AgentRateLimiter;
    getSettings: () => BrowserSettings;
    onStateChanged: (state: ChatLoopState) => void;
    onStreamDelta?: (delta: {
      sessionId: string;
      messageId: string;
      text: string;
      thinkingText?: string;
    }) => void;
    threadQueue?: ThreadQueue;
    traces?: ModelTracesPort;
    tasks?: TaskPort;
    integrations?: McpIntegrationPort;
    keepOutStore?: KeepOutStore;
    database?: VizzardDatabasePort;
    dataDir?: string;
    longTaskCheckInMs?: number;
    getSecrets?: () => Iterable<string>;
    recallMemory?: (
      query: string,
      sessionId: string,
      signal?: AbortSignal,
    ) => Promise<MemoryBrief | null>;
  }) {
    this.tabPool = opts.tabPool;
    this.toolExecutor = opts.toolExecutor;
    this.rateLimiter = opts.rateLimiter;
    this.getSettings = opts.getSettings;
    this.onStateChanged = opts.onStateChanged;
    this.onStreamDelta = opts.onStreamDelta;
    this.threadQueue = opts.threadQueue;
    this.traces = opts.traces;
    this.database = opts.database;
    this.integrations = opts.integrations;
    this.keepOutStore = opts.keepOutStore;
    this.recallMemory = opts.recallMemory;
    this.longTaskCheckInMs =
      typeof opts.longTaskCheckInMs === "number" && opts.longTaskCheckInMs > 0
        ? opts.longTaskCheckInMs
        : LONG_TASK_CHECKIN_INTERVAL_MS;
    const baseDataDir = opts.dataDir || join(os.tmpdir(), "vizzard-agent");
    this.tasks =
      opts.tasks ??
      (opts.database
        ? new TaskCoordinator({
            database: opts.database,
            taskFilesRoot: baseDataDir,
            keepOutStore: opts.keepOutStore,
          })
        : undefined);
    this.collectLiveSecrets = opts.getSecrets;
    this.contextOutput = createContextOutput(
      join(baseDataDir, "outputs"),
      undefined,
      () => {
        const out: string[] = [];
        if (opts.getSecrets) {
          for (const s of opts.getSecrets()) {
            if (s) out.push(s);
          }
        }
        const ai = this.getSettings?.()?.ai;
        if (ai?.apiKey) out.push(ai.apiKey);
        for (const b of ai?.backups ?? []) {
          if (b?.apiKey) out.push(b.apiKey);
        }
        return out;
      },
    );
    this.checkpoints = new SessionCheckpointStore(join(baseDataDir, "sessions"));
    this.workflowScripts = new WorkflowScriptsStore({ database: opts.database });
    this.actionCache = new ActionLocatorCacheStore({ database: opts.database });
    this.toolExecutor.configureRuntimeAdapters?.({
      workflowScripts: this.workflowScripts,
      actionCache: this.actionCache,
      contextOutput: this.contextOutput,
      runSubagents: (req) => this.runDelegatedSubagents(req),
    });
  }

  getTasks(): TaskPort | undefined {
    return this.tasks;
  }

  /**
   * Executes a queued background task turn in an isolated scratch conversation
   * under the turn's fenced lease signal, enforcing StepAdmissions & 5x toolProgress.
   */
  async runBackgroundTaskTurn(ctx: {
    task: TaskRecord;
    turnId: string;
    threadId: string;
    sessionId: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<{ result: string; finishMessageId?: string }> {
    const settings = this.getSettings();
    const ai = settings.ai;

    const scratch: TimestampedConversationTurn[] = [
      { role: "user", text: ctx.prompt || ctx.task.doneWhen, timestamp: Date.now() },
    ];
    const progress = createToolProgress(5);
    const taskLoadedGroups = new Set(this.loadedToolGroups);
    const taskCtxPrompt = await this.buildPromptContext(null, ctx.signal, ai, {
      prompt: ctx.prompt || ctx.task.doneWhen,
      step: 0,
      threadId: ctx.threadId,
      taskContext: {
        id: ctx.task.id,
        title: ctx.task.title,
        doneWhen: ctx.task.doneWhen,
        revision: ctx.task.revision,
      },
      background: true,
    });
    const taskHeader = `<task_context id="${ctx.task.id}" revision="${ctx.task.revision}" doneWhen="${ctx.task.doneWhen}">\nTitle: ${ctx.task.title}\n</task_context>`;
    const firstTurnDynamicSuffix = [taskHeader, taskCtxPrompt.dynamicSystemSuffix]
      .filter(Boolean)
      .join("\n");

    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
      ctx.signal.throwIfAborted();
      const stepTaskTools = buildActiveTools({
        baseTools: AGENT_TOOL_DEFINITIONS,
        externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
        loadedGroups: taskLoadedGroups,
        hasExternalMcp: taskCtxPrompt.hasExternalMcp,
        includeLoadTool: true,
      });
      const { turns: pruned } = pruneRecentImages(closeInterruptedConversationTurns(scratch));
      const reply = await this.callProvider(
        ai,
        taskCtxPrompt.systemText,
        taskCtxPrompt.ownerContextText,
        step === 0 ? firstTurnDynamicSuffix : undefined,
        pruned,
        ctx.signal,
        {
          tools: stepTaskTools,
          stableCache: taskCtxPrompt.stableCache,
          moveOwnerFirst: taskCtxPrompt.moveOwnerFirst,
        },
      );
      if (step === 0) taskCtxPrompt.commitMemory?.();

      if (reply.toolCalls.length === 0) {
        const finalText = reply.text.trim() || `Completed task "${ctx.task.title}".`;
        const msgId = crypto.randomUUID();
        this.persistSqlMessage({
          id: msgId,
          role: "assistant",
          text: finalText,
          turnId: ctx.turnId,
          threadId: ctx.threadId,
          source: "task",
          createdAt: Date.now(),
        });
        return { result: finalText, finishMessageId: msgId };
      }

      scratch.push({
        role: "assistant",
        text: reply.text,
        provider: reply.provider,
        model: reply.model,
        toolCalls: reply.toolCalls,
        rawGeminiParts: reply.rawGeminiParts,
        timestamp: Date.now(),
      });

      const stepAdmissions = new StepAdmissions(ctx.signal);
      const batchOutcomes: ToolBatchOutcome[] = [];
      const results: Array<{ id: string; name: string; output: string; isError?: boolean }> = [];

      const calls = await Promise.all(
        reply.toolCalls.map(async (tc) => {
          let out: { output: string; isError?: boolean };
          try {
            if (tc.name === "load_tools") {
              const requested = parseRequestedToolGroups(tc.input);
              const res = formatLoadedToolResult(requested, {
                allTools: [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS],
                hasExternalMcp: taskCtxPrompt.hasExternalMcp,
              });
              for (const g of res.loaded) taskLoadedGroups.add(g);
              out = { output: res.output };
            } else {
              const lazyGroup = getToolGroupForName(tc.name);
              if (lazyGroup) taskLoadedGroups.add(lazyGroup);
              out = await stepAdmissions.run((sig) =>
                this.toolExecutor.execute({
                  toolCallId: tc.id,
                  sessionId: ctx.sessionId,
                  name: tc.name,
                  input: tc.input,
                  turnId: ctx.turnId,
                  threadId: ctx.threadId,
                  flattenPresentationOnRetry: progress.rejected(tc.name),
                  signal: sig,
                }),
              );
            }
          } catch (err) {
            out = {
              output: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
          batchOutcomes.push({ name: tc.name, ...(out.isError ? { error: out.output } : {}) });
          return { id: tc.id, name: tc.name, output: out.output, isError: out.isError };
        }),
      );
      results.push(...calls);

      if (progress.stopped(batchOutcomes)) {
        const breakerErr = progress.failure(redactSensitiveUrlParams);
        if (breakerErr) throw breakerErr;
      }

      scratch.push({
        role: "user",
        text: "Tool execution results attached.",
        toolResults: results,
        timestamp: Date.now(),
      });
    }

    return { result: `Reached max steps (${MAX_AGENT_STEPS}) for "${ctx.task.title}".` };
  }

  preparePromptMemory(brief: MemoryBrief, mode: SentMemoryMode = "reuse") {
    return prepareSentMemory(this.sessionId, brief, mode, this.sentMemory);
  }

  getCheckpoints(): SessionCheckpointStore {
    return this.checkpoints;
  }

  /**
   * Resumes a persisted session from disk, running crash recovery (`completeAssistantMessage`,
   * `dropFailedInput`, `closeInterruptedCalls`) and restoring safe message state.
   */
  resumeSession(threadId: string): { recoveredCount: number; rebased: boolean } {
    this.stop();
    const { messages, rebased } = this.checkpoints.loadRecovered(threadId);
    this.sessionId = threadId;
    this.messages = messages.flatMap((m): ChatMessageView[] => {
      if (m.role !== "user" && m.role !== "assistant") return [];
      const text =
        typeof m.content === "string"
          ? m.content
          : m.content
              .filter((p) => p.type === "text" && typeof p.text === "string")
              .map((p) => p.text!)
              .join("\n");
      return [{ id: m.id, role: m.role, text, timestamp: m.timestamp }];
    });
    this.publish();
    return { recoveredCount: this.messages.length, rebased };
  }

  /**
   * Searches persisted chat history via SQLite FTS5 (`messages_fts`) with cursor pagination,
   * falling back to in-memory message matching when no database is attached.
   */
  searchChatHistory(
    rawQuery: string,
    opts: {
      limit?: number;
      cursorId?: string;
      fromIso?: string;
      toIso?: string;
      order?: "relevance" | "newest";
    } = {},
  ): MessageSearchPage {
    if (this.database && !this.database.isClosed()) {
      return searchMessagesFtsPaginated(
        this.database.primary,
        "owner-local",
        rawQuery,
        opts,
      );
    }
    const q = rawQuery.trim().toLowerCase();
    if (!q) return { hits: [], totalMatches: 0, complete: true, nextCursor: null };
    const matched = this.messages
      .filter((m) => m.text.toLowerCase().includes(q))
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        excerpt: m.text.slice(0, 240),
        shortened: m.text.length > 1200,
        threadId: this.sessionId,
        createdAt: new Date(m.timestamp).toISOString(),
        rank: 0,
      }));
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
    const picked = matched.slice(0, limit);
    return {
      hits: picked,
      totalMatches: matched.length,
      complete: picked.length >= matched.length,
      nextCursor: picked.length < matched.length ? picked[picked.length - 1]!.id : null,
    };
  }

  private isActiveIncognito(): boolean {
    try {
      const pool = this.tabPool as unknown as {
        getActiveWorkspace?: () => string;
        getTab?: (id: string) => { workspaceId?: string } | undefined;
      };
      const ws = pool.getActiveWorkspace?.();
      if (ws && isIncognitoWorkspace(ws)) return true;
      const curTabId = this.getState().activeTabId;
      if (curTabId) {
        const tab = pool.getTab?.(curTabId);
        if (tab?.workspaceId && isIncognitoWorkspace(tab.workspaceId)) return true;
      }
    } catch {
      // Ignore inspection errors
    }
    return this.sessionId.startsWith("incognito:");
  }

  private persistSqlMessage(entry: {
    id: string;
    role: "user" | "assistant" | "system";
    text: string;
    turnId?: string;
    threadId?: string;
    source?: "user" | "chat" | "task";
    createdAt?: number;
  }): void {
    if (!this.database || this.database.isClosed() || !entry.text || this.isActiveIncognito()) return;
    try {
      const targetThreadId = entry.threadId || this.sessionId;
      const iso = new Date(entry.createdAt ?? Date.now()).toISOString();
      const turnSource = entry.source ?? (entry.role === "user" ? "user" : "chat");
      ensureSqliteThread(this.database, "owner-local", targetThreadId, iso);
      if (entry.turnId) {
        const turnPrompt = entry.role === "user" ? entry.text : "";
        this.database.primary.run(
          `INSERT OR IGNORE INTO turns(id, owner_id, thread_id, source, prompt, status, created_at)
           VALUES (?, 'owner-local', ?, ?, ?, 'running', ?)`,
          entry.turnId,
          targetThreadId,
          turnSource,
          turnPrompt,
          iso,
        );
      }
      this.database.primary.run(
        `INSERT OR IGNORE INTO messages(id, owner_id, role, text, thread_id, turn_id, created_at)
         VALUES (?, 'owner-local', ?, ?, ?, ?, ?)`,
        entry.id,
        entry.role,
        entry.text,
        targetThreadId,
        entry.turnId ?? null,
        iso,
      );
      if (entry.turnId && entry.role === "user" && turnSource === "user") {
        this.database.primary.run(
          `UPDATE turns
           SET source = 'user',
               prompt = CASE WHEN prompt = '' THEN ? ELSE prompt END,
               message_id = COALESCE(message_id, ?)
           WHERE id = ? AND owner_id = 'owner-local'`,
          entry.text,
          entry.id,
          entry.turnId,
        );
      }
    } catch {
      // Persistence failure must never interrupt a live conversation step
    }
  }

  private persistConversationCheckpoint(turns: TimestampedConversationTurn[]): void {
    if (this.isActiveIncognito()) return;
    try {
      const checkpointMsgs: CheckpointMessage[] = turns.flatMap((t, idx): CheckpointMessage[] => {
        if (t.role === "assistant") {
          const content = [
            ...(t.text ? [{ type: "text" as const, text: t.text }] : []),
            ...(t.toolCalls ?? []).map((tc) => ({
              type: "toolCall" as const,
              id: tc.id,
              name: tc.name,
              arguments: tc.input,
            })),
          ];
          return [
            {
              id: `ckpt-a-${idx}`,
              role: "assistant" as const,
              content,
              stopReason: t.toolCalls?.length ? ("toolUse" as const) : ("stop" as const),
              timestamp: t.timestamp ?? Date.now(),
            },
          ];
        }
        if (t.toolResults?.length) {
          return t.toolResults.map((tr, rIdx) => ({
            id: `ckpt-r-${idx}-${rIdx}`,
            role: "toolResult" as const,
            toolCallId: tr.id,
            toolName: tr.name,
            content: [
              { type: "text" as const, text: tr.output },
              ...(rIdx === 0 && t.screenshotBase64
                ? [{ type: "image" as const, data: t.screenshotBase64, mimeType: "image/jpeg" }]
                : []),
            ],
            isError: Boolean(tr.isError),
            timestamp: t.timestamp ?? Date.now(),
          }));
        }
        return [
          {
            id: `ckpt-u-${idx}`,
            role: "user" as const,
            content: t.text,
            timestamp: t.timestamp ?? Date.now(),
          },
        ];
      });
      this.checkpoints.saveMessages(this.sessionId, checkpointMsgs);
    } catch {
      // Checkpoint write failure must never block live agent step
    }
  }

  private syncCurrentSessionSnapshot(statusOverride?: ChatLoopState["status"]): void {
    const now = Date.now();
    const existing = this.chatSessions.get(this.sessionId);
    const firstUser = this.messages.find((m) => m.role === "user")?.text.trim();
    const derivedTitle =
      existing && existing.title !== "New Chat"
        ? existing.title
        : firstUser
          ? firstUser.replace(/\s+/g, " ").slice(0, 44) + (firstUser.length > 44 ? "..." : "")
          : "New Chat";
    this.chatSessions.set(this.sessionId, {
      id: this.sessionId,
      title: derivedTitle,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      messages: this.messages,
      ...(this.liveTabPreview ? { liveTabPreview: this.liveTabPreview } : {}),
      error: this.error,
      status: statusOverride ?? this.status,
    });
  }

  getState(): ChatLoopState {
    this.syncCurrentSessionSnapshot();
    const sessions = [...this.chatSessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => {
        const lastMsg = s.messages[s.messages.length - 1];
        return {
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messageCount: s.messages.length,
          ...(lastMsg?.text ? { preview: lastMsg.text.slice(0, 80) } : {}),
          status: s.id === this.sessionId ? this.status : s.status,
        };
      });
    return {
      sessionId: this.sessionId,
      status: this.status,
      error: this.error,
      ...(this.retryCountdownSec > 0 ? { retryCountdownSec: this.retryCountdownSec } : {}),
      ...(this.retryCountdownSec > 0 && this.retryTotalSec > 0 ? { retryTotalSec: this.retryTotalSec } : {}),
      ...(this.retryCountdownSec > 0 && this.retryReason ? { retryReason: this.retryReason } : {}),
      activeTabId: this.tabPool.getActiveTabId(),
      messages: this.messages,
      sessions,
      ...(this.liveTabPreview ? { liveTabPreview: this.liveTabPreview } : {}),
      continuePrompt: this.continuePrompt,
      rateNotices: [],
    };
  }

  private resolveTabSafely(tabId?: string | null) {
    if (tabId) {
      const byId = this.tabPool.getTab?.(tabId);
      if (byId) return byId;
    }
    const activeId = this.tabPool.getActiveTabId?.();
    if (activeId) {
      const active = this.tabPool.getTab?.(activeId);
      if (active) return active;
    }
    return this.tabPool.getActiveTab?.() ?? this.tabPool.listTabs?.()?.[0];
  }

  listAgentSkills(domain?: string): AgentSkillItem[] {
    const activeUrl = domain ?? this.resolveTabSafely()?.currentUrl;
    return this.workflowScripts.listAllSkillsCatalog(activeUrl);
  }

  saveAgentSkill(input: {
    name: string;
    command?: string;
    description?: string;
    promptTemplate: string;
    category?: AgentSkillCategory;
    modeHint?: "converse" | "research" | "automate";
    domain?: string;
  }) {
    return this.workflowScripts.savePromptSkill(input);
  }

  deleteAgentSkill(idOrSlug: string): boolean {
    return this.workflowScripts.deleteSkillOrScript(idOrSlug);
  }

  private formatTabPreviewActionLabel(toolName: string): string {
    switch (toolName) {
      case "tab_open":
        return "Opening tab...";
      case "tab_navigate":
        return "Loading webpage...";
      case "tab_read":
      case "tab_diff":
      case "tab_read_markdown":
      case "tab_find_by_text":
        return "Reading a background tab";
      case "tab_screenshot":
        return "Capturing tab preview";
      case "tab_click":
      case "tab_hover":
      case "tab_mouse":
      case "tab_interact_element":
        return "Clicking on page";
      case "tab_type":
      case "tab_edit_text":
      case "tab_select":
      case "tab_check":
        return "Interacting with form";
      case "tab_scroll":
      case "tab_scroll_until":
        return "Scrolling page";
      case "tab_run":
      case "tab_webmcp_call":
      case "run_workflow_script":
        return "Running page actions";
      default:
        return "Working on tab";
    }
  }

  private updateMessageTabPreviewState(
    msg: ChatMessageView | undefined,
    tab: ReturnType<TabPoolManager["getTab"]> | undefined,
    opts?: {
      url?: string;
      title?: string;
      faviconUrl?: string;
      statusText?: string;
      screenshotBase64?: string;
      clearScreenshot?: boolean;
    },
  ): void {
    const snap = tab?.getSnapshot();
    const rawUrl = snap?.url || opts?.url;
    const safeUrl = rawUrl ? redactSensitiveUrlParams(rawUrl) : undefined;
    if (safeUrl && (safeUrl.startsWith("vizzard://") || this.keepOutStore?.isBlocked(safeUrl))) {
      return;
    }
    const resolvedTabId = tab?.id;
    const resolvedTitle = snap?.title || opts?.title;
    const resolvedFavicon = snap?.faviconUrl || opts?.faviconUrl;
    const existingList = msg?.tabPreviews ? [...msg.tabPreviews] : [];
    const matchIdx = existingList.findIndex(
      (entry) =>
        (resolvedTabId && entry.tabId === resolvedTabId) ||
        (!resolvedTabId && safeUrl && entry.url === safeUrl),
    );
    const prevEntry = matchIdx >= 0 ? existingList[matchIdx] : undefined;
    const fallbackPrevShot =
      prevEntry?.screenshotDataUrl ??
      (resolvedTabId && msg?.tabPreview?.tabId === resolvedTabId ? msg.tabPreview.screenshotDataUrl : undefined);
    const screenshotDataUrl = opts?.screenshotBase64
      ? `data:image/jpeg;base64,${opts.screenshotBase64}`
      : opts?.clearScreenshot
        ? undefined
        : fallbackPrevShot;

    const nextEntry: LiveTabPreview = {
      ...(resolvedTabId || prevEntry?.tabId ? { tabId: resolvedTabId ?? prevEntry?.tabId } : {}),
      ...(safeUrl || prevEntry?.url ? { url: safeUrl ?? prevEntry?.url } : {}),
      ...(resolvedTitle || prevEntry?.title ? { title: resolvedTitle ?? prevEntry?.title } : {}),
      ...(resolvedFavicon || prevEntry?.faviconUrl
        ? { faviconUrl: resolvedFavicon ?? prevEntry?.faviconUrl }
        : {}),
      ...(opts?.statusText !== undefined ? { statusText: opts.statusText } : {}),
      ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
      updatedAt: Date.now(),
    };

    if (msg) {
      if (matchIdx >= 0) {
        existingList[matchIdx] = nextEntry;
      } else if (nextEntry.tabId || nextEntry.url || nextEntry.screenshotDataUrl) {
        existingList.push(nextEntry);
      }
      if (existingList.length > 0) {
        msg.tabPreviews = existingList;
      }
      msg.tabPreview = nextEntry;
    }

    if (screenshotDataUrl) {
      this.liveTabPreview = nextEntry;
    }
  }

  private recordCreatedFileFromToolOutput(
    msg: ChatMessageView | undefined,
    toolName: string,
    rawOutput: string,
  ): void {
    if (!msg) return;
    if (
      toolName !== "create_file" &&
      toolName !== "create_document" &&
      toolName !== "create_presentation" &&
      toolName !== "create_spreadsheet"
    ) {
      return;
    }
    try {
      const parsed = JSON.parse(rawOutput) as {
        created?: boolean;
        filePath?: string;
        fileName?: string;
        sizeBytes?: number;
        previewUrl?: string;
        slideCount?: number;
        sheetCount?: number;
      };
      if (!parsed?.created || !parsed.filePath || !parsed.previewUrl) return;
      const extMatch = /\.([a-z0-9]+)$/i.exec(parsed.fileName || parsed.filePath);
      const ext = (extMatch?.[1] || "").toLowerCase();
      let kind: CreatedFileAttachment["kind"] = "file";
      if (toolName === "create_document" || ext === "docx") kind = "docx";
      else if (toolName === "create_presentation" || ext === "pptx") kind = "pptx";
      else if (toolName === "create_spreadsheet" || ext === "xlsx" || ext === "csv") kind = "sheet";
      else if (ext === "md" || ext === "markdown") kind = "markdown";
      else if (ext === "pdf") kind = "pdf";

      const item: CreatedFileAttachment = {
        filePath: parsed.filePath,
        fileName: parsed.fileName || parsed.filePath.split(/[\\/]/).pop() || "document",
        ...(typeof parsed.sizeBytes === "number" ? { sizeBytes: parsed.sizeBytes } : {}),
        previewUrl: parsed.previewUrl,
        kind,
        ...(typeof parsed.slideCount === "number" ? { slideCount: parsed.slideCount } : {}),
        ...(typeof parsed.sheetCount === "number" ? { sheetCount: parsed.sheetCount } : {}),
      };
      const existing = msg.createdFiles ? [...msg.createdFiles] : [];
      const idx = existing.findIndex((f) => f.filePath === item.filePath);
      if (idx >= 0) existing[idx] = item;
      else existing.push(item);
      msg.createdFiles = existing;
    } catch {
      // Ignore malformed JSON outputs from tool calls
    }
  }

  private updateLiveTabPreview(
    tab: ReturnType<TabPoolManager["getTab"]> | undefined,
    screenshotBase64: string,
    msg?: ChatMessageView,
  ): void {
    if (!screenshotBase64) return;
    this.updateMessageTabPreviewState(msg, tab, { screenshotBase64 });
  }

  /**
   * Fires a non-blocking, per-tab coalesced preview screenshot update so intermediate
   * tool calls never stall the next LLM step waiting on `capturePage()`.
   */
  private scheduleLiveTabPreviewAsync(
    tabId: string | undefined,
    expectedSessionId: string,
    signal?: AbortSignal,
    msg?: ChatMessageView,
    statusText?: string,
  ): void {
    if (!tabId || signal?.aborted || this.inFlightPreviews.has(tabId)) return;
    const task = this.refreshLiveTabPreviewAsync(
      tabId,
      expectedSessionId,
      signal,
      msg,
      statusText,
    )
      .catch(() => {})
      .finally(() => {
        if (this.inFlightPreviews.get(tabId) === task) {
          this.inFlightPreviews.delete(tabId);
        }
      });
    this.inFlightPreviews.set(tabId, task);
  }

  private async refreshLiveTabPreviewAsync(
    tabId: string | undefined,
    expectedSessionId: string,
    signal?: AbortSignal,
    msg?: ChatMessageView,
    statusText?: string,
  ): Promise<void> {
    if (signal?.aborted) return;
    const tab = this.resolveTabSafely(tabId);
    if (!tab || tab.isInternalPage()) return;
    if (this.keepOutStore?.isBlocked(tab.currentUrl)) return;
    const shot = await tab.agentDOM.captureScreenshotWithHiddenFallback?.(signal).catch(() => null);
    if (!shot?.base64 || signal?.aborted || this.sessionId !== expectedSessionId) return;
    this.updateMessageTabPreviewState(msg, tab, {
      screenshotBase64: shot.base64,
      ...(statusText !== undefined ? { statusText } : {}),
    });
    this.publish();
  }

  newChat(): ChatLoopState {
    const prevId = this.sessionId;
    const prevEmpty = this.messages.length === 0;
    this.stop();
    if (prevEmpty) {
      this.chatSessions.delete(prevId);
    } else {
      this.syncCurrentSessionSnapshot("idle");
    }
    forgetSentMemory(prevId, this.sentMemory);
    this.sessionId = `chat-${crypto.randomUUID().slice(0, 8)}`;
    this.messages = [];
    this.liveTabPreview = undefined;
    this.error = undefined;
    this.status = "idle";
    this.requestStartedAt = Date.now();
    this.lastActivityAt = 0;
    this.lastContextUsedTokens = 0;
    this.lastCachedProvider = undefined;
    this.lastCachedModel = undefined;
    this.coordinatorGuard.markReplied();
    this.loadedToolGroups.clear();
    this.turnMcpSnapshotCache = null;
    this.toolExecutor.clearCache();
    this.syncCurrentSessionSnapshot("idle");
    this.publish();
    return this.getState();
  }

  selectChat(sessionId: string): boolean {
    const target = this.chatSessions.get(sessionId);
    if (!target) return false;
    if (this.sessionId === sessionId) {
      this.publish();
      return true;
    }
    const prevId = this.sessionId;
    const prevEmpty = this.messages.length === 0;
    this.stop();
    if (prevEmpty) {
      this.chatSessions.delete(prevId);
    } else {
      this.syncCurrentSessionSnapshot("idle");
    }
    this.sessionId = target.id;
    this.messages = target.messages;
    this.liveTabPreview = target.liveTabPreview;
    this.error = target.error;
    this.status = "idle";
    this.requestStartedAt = Date.now();
    this.lastActivityAt = 0;
    this.lastContextUsedTokens = 0;
    this.lastCachedProvider = undefined;
    this.lastCachedModel = undefined;
    this.coordinatorGuard.markReplied();
    this.loadedToolGroups.clear();
    this.turnMcpSnapshotCache = null;
    this.toolExecutor.clearCache();
    this.syncCurrentSessionSnapshot("idle");
    this.publish();
    return true;
  }

  deleteChat(sessionId: string): void {
    disposePersistentCliSession(threadPromptCacheKey(sessionId));
    this.chatSessions.delete(sessionId);
    if (this.sessionId === sessionId) {
      const remaining = [...this.chatSessions.values()].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      if (remaining[0]) {
        this.sessionId = remaining[0].id;
        this.messages = remaining[0].messages;
        this.liveTabPreview = remaining[0].liveTabPreview;
        this.error = remaining[0].error;
        this.status = "idle";
        this.requestStartedAt = Date.now();
        this.lastActivityAt = 0;
        this.lastContextUsedTokens = 0;
        this.lastCachedProvider = undefined;
        this.lastCachedModel = undefined;
        this.publish();
        return;
      }
      this.newChat();
      return;
    }
    this.publish();
  }

  clearSession(): void {
    const prevSessionId = this.sessionId;
    this.stop({ skipQueueStop: true });
    disposePersistentCliSession(threadPromptCacheKey(prevSessionId));
    if (this.threadQueue) {
      void this.threadQueue.clearChat("web", undefined, prevSessionId).catch(() => {});
    }
    forgetSentMemory(prevSessionId, this.sentMemory);
    this.chatSessions.delete(prevSessionId);
    this.sessionId = `chat-${crypto.randomUUID().slice(0, 8)}`;
    this.messages = [];
    this.liveTabPreview = undefined;
    this.error = undefined;
    this.requestStartedAt = Date.now();
    this.lastActivityAt = 0;
    this.lastContextUsedTokens = 0;
    this.lastCachedProvider = undefined;
    this.lastCachedModel = undefined;
    this.coordinatorGuard.markReplied();
    this.loadedToolGroups.clear();
    this.turnMcpSnapshotCache = null;
    this.toolExecutor.clearCache();
    this.publish();
  }

  steer(instruction: string): void {
    const clean = instruction.trim();
    if (!clean) return;
    this.pendingSteer = clean;
    this.coordinatorGuard.incrementRevision();
    this.messages.push({
      id: crypto.randomUUID(),
      role: "user",
      text: `[Steer] ${this.pendingSteer}`,
      timestamp: Date.now(),
    });
    this.publish();
  }

  private clearLongTaskCheckIn(): void {
    if (this.continueCheckInTimer) {
      clearTimeout(this.continueCheckInTimer);
      this.continueCheckInTimer = null;
    }
    this.continuePrompt = null;
    this.continueWaiter = null;
    this.onContinueResolvedHook = undefined;
  }

  resolveContinuePrompt(promptId: string, continueRunning: boolean): boolean {
    if (!this.continuePrompt || this.continuePrompt.promptId !== promptId) {
      return false;
    }
    const waiter = this.continueWaiter;
    const onResolved = this.onContinueResolvedHook;
    this.continuePrompt = null;
    this.continueWaiter = null;
    this.onContinueResolvedHook = undefined;
    if (waiter) {
      if (continueRunning) {
        this.status = "running";
      }
      waiter(continueRunning);
      this.publish();
      return true;
    }
    if (!continueRunning) {
      this.stop();
    } else {
      onResolved?.(true);
      this.publish();
    }
    return true;
  }

  stop(opts: { skipQueueStop?: boolean } = {}): void {
    if (this.activeTurnId) {
      cancelTurnOperations([this.activeTurnId]);
    }
    if (this.continueCheckInTimer) {
      clearTimeout(this.continueCheckInTimer);
      this.continueCheckInTimer = null;
    }
    const waiter = this.continueWaiter;
    this.continuePrompt = null;
    this.continueWaiter = null;
    this.onContinueResolvedHook = undefined;
    waiter?.(false);
    for (const ac of this.subagentAborts.values()) {
      ac.abort(new DOMException("Stopped by user", "AbortError"));
    }
    this.subagentAborts.clear();
    if (this.activeAbort) {
      this.activeAbort.abort(new DOMException("Stopped by user", "AbortError"));
      this.activeAbort = null;
    }
    if (this.threadQueue && !opts.skipQueueStop) {
      void this.threadQueue.stopAll(this.sessionId, this.sessionId).catch(() => {});
    }
    this.status = "idle";
    for (const tab of this.tabPool.listTabs()) {
      if (tab.pageControl.kind === "agent" && tab.pageControl.agentId === this.sessionId) {
        tab.releaseAgentDrive();
      }
    }
    this.publish();
  }

  stopSubagent(subagentId: string): boolean {
    const cleanId = String(subagentId ?? "").trim();
    if (!cleanId) return false;
    const ac = this.subagentAborts.get(cleanId);
    if (!ac) return false;
    ac.abort(new DOMException("Subagent stopped by user", "AbortError"));
    return true;
  }

  async sendUserMessage(
    prompt: string,
    explicitTabId?: string | null,
    runOpts?: SendMessageRunOptions,
  ): Promise<void> {
    const attachments = runOpts?.attachments?.length ? runOpts.attachments : undefined;
    const rawTrimmed = prompt.trim();
    const trimmed =
      rawTrimmed ||
      (attachments ? `Inspect the attached ${attachments.length === 1 ? "item" : "items"}.` : "");
    if (!trimmed) return;
    const cmd = trimmed.toLowerCase();
    if (cmd === "/stop") {
      this.stop();
      return;
    }
    if (cmd === "/clear") {
      this.clearSession();
      return;
    }
    if (cmd === "/tasks" || cmd === "/status") {
      if (cmd === "/tasks" && this.tasks?.read && !this.threadQueue) {
        const list = await this.tasks.read(this.sessionId);
        this.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: `Open tasks: ${list.length}${list.length ? ` (${list.map((t) => t.title).join(", ")})` : ""}`,
          timestamp: Date.now(),
        });
        this.publish();
        return;
      }
      if (this.threadQueue) {
        const res = await this.threadQueue.submitInput({ text: trimmed, threadId: this.sessionId });
        if (res.kind === "slash") {
          const summary =
            res.command === "/tasks"
              ? `Open/recent tasks: ${res.tasks?.length ?? 0}`
              : `Active turns: ${res.activeTurnCount ?? 0}, Queued turns: ${res.queuedTurnCount ?? 0}`;
          this.messages.push({
            id: crypto.randomUUID(),
            role: "system",
            text: summary,
            timestamp: Date.now(),
          });
          this.publish();
        }
      }
      return;
    }

    const slashCmd = parseLeadingSlashCommand(trimmed);
    const activeTabUrl = this.resolveTabSafely(explicitTabId)?.currentUrl;

    if (slashCmd?.command === "skills") {
      const catalog = this.workflowScripts.listAllSkillsCatalog(activeTabUrl);
      const formatted = catalog
        .map((sk) => `/${sk.command} — ${sk.name}: ${sk.description}`)
        .join("\n");
      this.messages.push({
        id: crypto.randomUUID(),
        role: "system",
        text: `Available / commands & agent skills (${catalog.length}):\n${formatted}`,
        timestamp: Date.now(),
      });
      this.publish();
      return;
    }

    let modelPrompt = trimmed;
    if (slashCmd) {
      const customSkill = this.workflowScripts.getPromptSkill(slashCmd.command, activeTabUrl);
      const savedScript = customSkill
        ? undefined
        : this.workflowScripts.getScript(slashCmd.command, activeTabUrl);
      const builtinSkill =
        customSkill || savedScript
          ? undefined
          : BUILTIN_AGENT_SKILLS.find((s) => s.command === slashCmd.command);

      if (customSkill) {
        modelPrompt = expandAgentSkillPrompt(
          {
            command: customSkill.command,
            name: customSkill.name,
            promptTemplate: customSkill.promptTemplate,
            kind: "skill",
            domain: customSkill.domain,
          },
          slashCmd.args,
        );
      } else if (savedScript) {
        modelPrompt = expandAgentSkillPrompt(
          {
            command: savedScript.slug,
            name: savedScript.name,
            promptTemplate: "",
            kind: "script",
            domain: savedScript.domain,
          },
          slashCmd.args,
        );
      } else if (builtinSkill && builtinSkill.promptTemplate) {
        modelPrompt = expandAgentSkillPrompt(builtinSkill, slashCmd.args);
      }
    }

    if (this.activeAbort) {
      this.steer(modelPrompt);
      return;
    }

    this.error = undefined;
    this.status = "running";
    const userMsgId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const userTimestamp = Date.now();
    this.coordinatorGuard.incrementRevision([userMsgId]);
    const userMsg: ChatMessageView = {
      id: userMsgId,
      role: "user",
      text: trimmed,
      ...(attachments ? { attachments } : {}),
      timestamp: userTimestamp,
    };
    this.messages.push(userMsg);
    this.persistSqlMessage({
      id: userMsgId,
      role: "user",
      text: trimmed,
      turnId,
      createdAt: userTimestamp,
    });
    this.publish();

    const runSessionId = this.sessionId;
    const controller = new AbortController();
    let turnFailed = false;
    this.activeAbort = controller;
    this.activeTurnId = turnId;

    try {
      const settings = this.getSettings();
      const targetTabId = explicitTabId ?? this.tabPool.getActiveTabId();

      if (
        !settings.ai.apiKey.trim() &&
        settings.ai.provider !== "ollama" &&
        settings.ai.provider !== "compatible" &&
        !isCliAgentProvider(settings.ai.provider)
      ) {
        this.messages.push({
          id: crypto.randomUUID(),
          role: "assistant",
          text:
            `No API key configured for provider "${settings.ai.provider}". Open Settings (vizzard://settings) or click the key icon in the AI sidebar to add your API key — or switch to Ollama for local zero-key inference.\n\n` +
            `Tip: While configured without a key, you can still use all tabs, workspaces, adblocker, downloads, history, and Take Over / Hand Back controls.`,
          timestamp: Date.now(),
        });
        return;
      }

      await withTurnCancellation(
        turnId,
        (cancelSignal) => this.runToolLoop(settings.ai, targetTabId, cancelSignal, modelPrompt, runOpts),
        controller.signal,
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        this.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: "Agent turn stopped.",
          timestamp: Date.now(),
        });
      } else {
        turnFailed = true;
        const rawErr = err instanceof Error ? err.message : String(err);
        this.error = formatUiSafeAiError(rawErr);
        this.status = "error";
        this.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: `AI error: ${this.error}`,
          timestamp: Date.now(),
        });
      }
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
      if (this.activeTurnId === turnId) {
        this.activeTurnId = null;
      }
      if (
        this.database &&
        !this.database.isClosed() &&
        !this.threadQueue?.getActiveLease(turnId)
      ) {
        try {
          const finalTurnStatus = controller.signal.aborted
            ? "cancelled"
            : turnFailed
              ? "failed"
              : "succeeded";
          this.database.primary.run(
            `UPDATE turns
             SET status = ?, finished_at = COALESCE(finished_at, ?)
             WHERE id = ? AND thread_id = ? AND owner_id = 'owner-local' AND status = 'running'`,
            finalTurnStatus,
            new Date().toISOString(),
            turnId,
            runSessionId,
          );
        } catch {
          // Non-fatal turn status cleanup.
        }
      }
      if (this.sessionId === runSessionId && (this.activeTurnId === null || this.activeTurnId === turnId)) {
        if (this.status !== "error") {
          this.status = "idle";
        }
        this.tabPool.setCompanionActivity?.("idle");
        for (const tab of this.tabPool.listTabs()) {
          if (tab.pageControl?.kind === "agent" && tab.pageControl.agentId === runSessionId) {
            tab.releaseAgentDrive?.();
          }
        }
      }
      this.publish();
    }
  }

  private async runToolLoop(
    ai: AiProviderConfig,
    focusTabId: string | null,
    signal: AbortSignal,
    userPromptText?: string,
    runOpts?: SendMessageRunOptions,
  ): Promise<void> {
    const scratchConversation: TimestampedConversationTurn[] = [];
    const toolProgress = createToolProgress(5);
    let handedOffToTask = false;
    let deliveredFinalMessage = false;
    let hasCommittedSideEffect = false;
    let readOnlyRetries = 0;
    const now = Date.now();
    const spec = resolveModelSpec(ai);
    const coldTurnBoundary =
      now - this.lastActivityAt >= WARM_CACHE_MS ||
      this.lastCachedProvider !== ai.provider ||
      this.lastCachedModel !== spec.id;
    if (coldTurnBoundary) {
      this.requestStartedAt = now;
    }
    this.lastCachedProvider = ai.provider;
    this.lastCachedModel = spec.id;

    for (const msg of this.messages) {
      if (msg.role === "user" || msg.role === "assistant") {
        const attachmentXml =
          msg.role === "user" ? formatAttachmentsForModel(msg.attachments) : "";
        const images =
          msg.role === "user" && msg.attachments?.length
            ? msg.attachments
                .filter((att) => att.kind === "image" && Boolean(att.imageBase64))
                .map((att) => ({
                  mimeType: att.mimeType || "image/png",
                  data: att.imageBase64!,
                }))
            : undefined;
        scratchConversation.push({
          role: msg.role,
          text: attachmentXml ? `${msg.text}\n\n${attachmentXml}` : msg.text,
          ...(images && images.length > 0 ? { images } : {}),
          timestamp: msg.timestamp,
        });
      }
    }

    const latestInstruction =
      userPromptText ??
      ([...scratchConversation].reverse().find((m) => m.role === "user")?.text || "");

    const repetitionCounts = new Map<string, number>();
    let pendingRepetitionHint: string | undefined;
    let lastStepRanTabTool = false;
    let workedOnTabInTurn = false;
    const turnTabIds = new Set<string>();
    const turnAssistantMsgs: ChatMessageView[] = [];
    const turnStartedAt = Date.now();
    const turnTimeIso = `${new Date(turnStartedAt).toISOString().slice(0, 16)}:00Z`;
    const turnMcpCacheKey = `turn-${turnStartedAt}-${crypto.randomUUID().slice(0, 6)}`;
    this.turnMcpSnapshotCache = null;
    let previousStepRoutineOk = false;
    let previousStepHadError = false;
    let checkInElapsedSteps = 0;
    let nextCheckInAt = turnStartedAt + this.longTaskCheckInMs;

    const scheduleNextCheckInTimer = () => {
      if (this.continueCheckInTimer) {
        clearTimeout(this.continueCheckInTimer);
        this.continueCheckInTimer = null;
      }
      if (signal.aborted) return;
      const delayMs = Math.max(50, nextCheckInAt - Date.now());
      this.continueCheckInTimer = setTimeout(() => {
        if (signal.aborted || this.continuePrompt) return;
        const elapsedMs = Date.now() - turnStartedAt;
        this.continuePrompt = {
          promptId: `cont-${crypto.randomUUID().slice(0, 8)}`,
          startedAt: turnStartedAt,
          elapsedMs,
          stepCount: checkInElapsedSteps,
          message:
            "This task has been running for over 5 minutes. Continue running it, or stop to prevent stale processes and extra token usage?",
        };
        this.onContinueResolvedHook = (cont) => {
          if (cont) {
            nextCheckInAt = Date.now() + this.longTaskCheckInMs;
            scheduleNextCheckInTimer();
          }
        };
        this.publish();
      }, delayMs);
    };
    scheduleNextCheckInTimer();

    try {
    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
      if (signal.aborted) break;
      checkInElapsedSteps = step + 1;
      if (this.continuePrompt || Date.now() >= nextCheckInAt) {
        const promptObj =
          this.continuePrompt ??
          ({
            promptId: `cont-${crypto.randomUUID().slice(0, 8)}`,
            startedAt: turnStartedAt,
            elapsedMs: Date.now() - turnStartedAt,
            stepCount: checkInElapsedSteps,
            message:
              "This task has been running for over 5 minutes. Continue running it, or stop to prevent stale processes and extra token usage?",
          } satisfies LongTaskContinuePrompt);
        this.continuePrompt = promptObj;
        this.status = "waiting_user";
        this.publish();
        const shouldContinue = await new Promise<boolean>((resolve) => {
          if (signal.aborted) {
            resolve(false);
            return;
          }
          const onAbort = () => resolve(false);
          signal.addEventListener("abort", onAbort, { once: true });
          this.continueWaiter = (val) => {
            signal.removeEventListener("abort", onAbort);
            resolve(val);
          };
        });
        if (!shouldContinue || signal.aborted) {
          const activeMsg = [...this.messages]
            .reverse()
            .find((m) => m.role === "assistant" && m.streaming);
          if (activeMsg && !activeMsg.text.trim()) {
            activeMsg.text = "Paused and stopped after 5-minute check-in to save tokens.";
          } else if (!activeMsg) {
            this.messages.push({
              id: crypto.randomUUID(),
              role: "assistant",
              text: "Paused and stopped after 5-minute check-in to save tokens.",
              timestamp: Date.now(),
            });
          }
          break;
        }
        nextCheckInAt = Date.now() + this.longTaskCheckInMs;
        scheduleNextCheckInTimer();
      }
      const stepSpec = resolveModelSpec(ai);
      const activeAiForStep = selectStepModelConfig(ai, stepSpec.efforts, {
        step,
        casualTurn: isCasualConversationPrompt(latestInstruction),
        hasScheduleCache: Boolean(runOpts?.scheduleCache),
        hasAttachments: Boolean(runOpts?.attachments?.length),
        previousStepRoutineOk,
        previousStepHadError,
      });
      const ctx = await this.buildPromptContext(focusTabId, signal, activeAiForStep, {
        prompt: latestInstruction,
        step,
        turnTimeIso,
        mcpCacheKey: turnMcpCacheKey,
        skipTabPreRead: lastStepRanTabTool,
        repetitionHint: pendingRepetitionHint,
        scheduleCache: runOpts?.scheduleCache,
        observerSources: runOpts?.observerSources,
        memoryBrief: runOpts?.memoryBrief,
        proactivity: runOpts?.proactivity,
      });
      pendingRepetitionHint = undefined;
      if (ctx.activeScreenshotBase64 && scratchConversation.length > 0) {
        const lastUser = [...scratchConversation].reverse().find((m) => m.role === "user");
        if (lastUser && !lastUser.screenshotBase64) {
          lastUser.screenshotBase64 = ctx.activeScreenshotBase64;
        }
        const previewTab = this.resolveTabSafely(focusTabId);
        const latestTurnMsg = turnAssistantMsgs[turnAssistantMsgs.length - 1];
        this.updateLiveTabPreview(previewTab, ctx.activeScreenshotBase64, latestTurnMsg);
        this.publish();
      }

      if (this.pendingSteer) {
        scratchConversation.push({
          role: "user",
          text: `Live steering instruction from user: ${this.pendingSteer}`,
          timestamp: Date.now(),
        });
        this.pendingSteer = null;
      }

      const closedTurns = closeInterruptedConversationTurns(scratchConversation);
      const activeProvider = this.getSettings().ai.provider;
      const keepPersistentCliPrefix =
        isCliAgentProvider(activeProvider) &&
        Boolean(resolveCliPreset(activeProvider).supportsPersistentStreamJson);
      // Persistent CLI sessions keep history natively in-memory; mutating earlier turns breaks prefixHashes and forces a cold respawn.
      const prunedTurns = keepPersistentCliPrefix
        ? closedTurns
        : pruneRecentImages(
            collapseSupersededTabSnapshots(
              pruneEarlierResults(closedTurns, this.requestStartedAt).turns,
            ).turns,
          ).turns;
      this.lastActivityAt = Date.now();

      const prevTurnMsg = turnAssistantMsgs[turnAssistantMsgs.length - 1];
      const assistantMsg: ChatMessageView = {
        id: crypto.randomUUID(),
        role: "assistant",
        text: "",
        streaming: true,
        ...(prevTurnMsg?.tabPreview ? { tabPreview: prevTurnMsg.tabPreview } : {}),
        ...(prevTurnMsg?.tabPreviews ? { tabPreviews: [...prevTurnMsg.tabPreviews] } : {}),
        ...(prevTurnMsg?.createdFiles ? { createdFiles: [...prevTurnMsg.createdFiles] } : {}),
        timestamp: Date.now(),
      };
      if (prevTurnMsg) {
        delete prevTurnMsg.tabPreview;
        delete prevTurnMsg.tabPreviews;
        delete prevTurnMsg.createdFiles;
      }
      turnAssistantMsgs.push(assistantMsg);
      this.messages.push(assistantMsg);
      this.publish();
      this.tabPool.setCompanionActivity?.("thinking", focusTabId ?? undefined);

      let lastStreamPush = 0;
      let trailingStreamTimer: ReturnType<typeof setTimeout> | null = null;
      const emitLightweightStreamUpdate = (forceImmediate = false) => {
        const flushNow = () => {
          lastStreamPush = Date.now();
          if (this.onStreamDelta) {
            this.onStreamDelta({
              sessionId: this.sessionId,
              messageId: assistantMsg.id,
              text: assistantMsg.text,
              ...(assistantMsg.thinkingText ? { thinkingText: assistantMsg.thinkingText } : {}),
            });
          } else {
            this.publish();
          }
        };
        const now = Date.now();
        if (forceImmediate || lastStreamPush === 0 || now - lastStreamPush >= 32) {
          if (trailingStreamTimer) {
            clearTimeout(trailingStreamTimer);
            trailingStreamTimer = null;
          }
          flushNow();
        } else if (!trailingStreamTimer) {
          trailingStreamTimer = setTimeout(() => {
            trailingStreamTimer = null;
            flushNow();
          }, 32);
        }
      };

      let modelReply: ModelTurnResponse;
      try {
        modelReply = await this.callProvider(
          activeAiForStep,
          ctx.systemText,
          ctx.ownerContextText,
          ctx.dynamicSystemSuffix,
          prunedTurns,
          signal,
          {
            tools: ctx.turnTools,
            stableCache: ctx.stableCache,
            moveOwnerFirst: ctx.moveOwnerFirst,
            onTextDelta: (accumulated) => {
              if (step === 0) {
                const parsed = parseAgentReactionPrefix(accumulated);
                if (parsed.reaction) {
                  const latestUser = [...this.messages].reverse().find((m) => m.role === "user");
                  if (latestUser && !latestUser.reaction) {
                    latestUser.reaction = parsed.reaction;
                    this.publish();
                  }
                }
                if (parsed.pendingPrefix) return;
                assistantMsg.text = parsed.text;
              } else {
                assistantMsg.text = accumulated;
              }
              emitLightweightStreamUpdate(false);
            },
            onThinkingDelta: (accumulatedThinking) => {
              assistantMsg.thinkingText = accumulatedThinking;
              emitLightweightStreamUpdate(false);
            },
          },
        );
      } catch (err) {
        if (trailingStreamTimer) {
          clearTimeout(trailingStreamTimer);
          trailingStreamTimer = null;
        }
        const idx = this.messages.indexOf(assistantMsg);
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        const failure = modelFailure(rawErrMsg);
        const isRateOrQuota429 =
          failure.kind === "rate_limited" ||
          failure.kind === "quota_exhausted" ||
          /\b(?:429|RESOURCE_EXHAUSTED)\b/i.test(rawErrMsg);
        const isBillingHardStop =
          !isRateOrQuota429 &&
          /\b(?:HTTP\s*402|payment required|account suspended|credit balance is too low|insufficient funds|billing account (?:is )?(?:disabled|closed|inactive))\b/i.test(
            rawErrMsg,
          );
        const isPermanentFailure =
          failure.kind === "authentication" ||
          failure.kind === "permission" ||
          failure.kind === "tools_unsupported" ||
          failure.kind === "context_too_large" ||
          isBillingHardStop ||
          (failure.kind === "invalid_request" && !/\b(?:429|5\d{2}|RESOURCE_EXHAUSTED|timeout|overloaded)\b/i.test(rawErrMsg));
        const isSuddenDrop =
          /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|terminated|fetch failed|timed out|timeout|stream (?:closed|aborted|ended|reset)|overloaded|RESOURCE_EXHAUSTED|HTTP\s*(?:429|500|502|503|504|529))\b/i.test(
            rawErrMsg,
          );
        const shouldRetryCall =
          !signal.aborted &&
          !isPermanentFailure &&
          (isRateOrQuota429 ||
            failure.kind === "timeout" ||
            failure.kind === "unavailable" ||
            failure.kind === "unknown" ||
            isSuddenDrop);

        if (shouldRetryCall) {
          const activeTurnId = this.activeTurnId;
          const activeLease = activeTurnId ? this.threadQueue?.getActiveLease(activeTurnId) : undefined;
          const reasonLabel =
            failure.kind === "rate_limited" ||
            failure.kind === "quota_exhausted" ||
            /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(rawErrMsg)
              ? "Model quota exhausted"
              : failure.kind === "timeout"
                ? "Request timed out"
                : failure.kind === "unavailable"
                  ? "Provider unavailable"
                  : "Model stopped suddenly";

          if (readOnlyRetries < 5) {
            // Drop the incomplete assistant bubble from this failed provider call (zero tool calls ran for it).
            if (idx !== -1 && !assistantMsg.toolCalls?.length) {
              this.messages.splice(idx, 1);
            } else {
              assistantMsg.streaming = false;
            }
            readOnlyRetries += 1;
            // Progressive linear backoff: 5s, 10s, 15s, 20s, 25s across up to 5 retries
            const waitMs =
              runOpts?.retryDelayMs !== undefined
                ? runOpts.retryDelayMs
                : readOnlyRetries * 5_000;
            if (waitMs > 0) {
              if (waitMs >= 1000) {
                const totalSec = Math.ceil(waitMs / 1000);
                this.retryTotalSec = totalSec;
                this.retryReason = reasonLabel;
                try {
                  for (let rem = totalSec; rem >= 1; rem -= 1) {
                    if (signal.aborted) break;
                    this.retryCountdownSec = rem;
                    this.publish();
                    const stepMs = rem === 1 ? waitMs - (totalSec - 1) * 1000 : 1000;
                    await delayAbortable(Math.max(1, stepMs), signal);
                  }
                } finally {
                  this.retryCountdownSec = 0;
                  this.retryTotalSec = 0;
                  this.retryReason = undefined;
                  this.publish();
                }
              } else {
                await delayAbortable(waitMs, signal);
              }
            }
            if (signal.aborted) throw err;
            step -= 1;
            continue;
          }

          if (!hasCommittedSideEffect && this.database && !this.database.isClosed() && activeTurnId && activeLease) {
            if (idx !== -1 && !assistantMsg.text && !assistantMsg.toolCalls?.length) {
              this.messages.splice(idx, 1);
              this.publish();
            }
            const requeued = this.database.transactionSync((tx) =>
              requeueReadOnlyTurnFenced(tx, {
                turnId: activeTurnId,
                threadId: this.sessionId,
                fenceToken: activeLease.fenceToken,
              }),
            );
            if (requeued) {
              this.threadQueue?.reconcileQueuedTurns();
              return;
            }
          }
        }

        if (idx !== -1 && !assistantMsg.text && !assistantMsg.toolCalls?.length) {
          this.messages.splice(idx, 1);
          this.publish();
        } else {
          assistantMsg.streaming = false;
        }
        throw err;
      }

      // Reset per-step transient retry budget after a successful provider response
      readOnlyRetries = 0;

      if (trailingStreamTimer) {
        clearTimeout(trailingStreamTimer);
        trailingStreamTimer = null;
      }
      ctx.commitMemory?.();
      assistantMsg.streaming = false;
      assistantMsg.modelUsed = modelReply.model ?? ai.model;
      assistantMsg.thinkingText = modelReply.thinkingText || assistantMsg.thinkingText;

      let stepReaction: "thumbs_up" | "salute" | undefined;
      if (step === 0 && modelReply.text) {
        const parsedReply = parseAgentReactionPrefix(modelReply.text);
        if (parsedReply.reaction) {
          stepReaction = parsedReply.reaction;
          const latestUser = [...this.messages].reverse().find((m) => m.role === "user");
          if (latestUser) {
            latestUser.reaction = parsedReply.reaction;
          }
          modelReply = { ...modelReply, text: parsedReply.text };
        }
      }

      if (modelReply.text.trim().length > 0) {
        this.coordinatorGuard.markReplied();
      }

      if (modelReply.toolCalls.length === 0) {
        this.tabPool.setCompanionActivity?.("idle", focusTabId ?? undefined);
        const suppressDuplicateHandoff =
          handedOffToTask &&
          !deliveredFinalMessage &&
          this.coordinatorGuard.shouldSuppressOutput();
        if (suppressDuplicateHandoff) {
          const idx = this.messages.indexOf(assistantMsg);
          if (idx !== -1) {
            this.messages.splice(idx, 1);
          }
          this.publish();
          return;
        }
        assistantMsg.text = modelReply.text || "(Done)";
        if (workedOnTabInTurn || assistantMsg.tabPreview || (assistantMsg.tabPreviews?.length ?? 0) > 0) {
          if (focusTabId) turnTabIds.add(focusTabId);
          if (assistantMsg.tabPreview?.tabId) turnTabIds.add(assistantMsg.tabPreview.tabId);
          const refreshTargets = [...turnTabIds];
          if (refreshTargets.length > 0) {
            const pending = refreshTargets
              .map((tid) => this.inFlightPreviews.get(tid))
              .filter((p): p is Promise<void> => Boolean(p));
            await Promise.race([
              (async () => {
                if (pending.length > 0) {
                  await Promise.allSettled(pending);
                }
                await Promise.allSettled(
                  refreshTargets.map((tid) =>
                    this.refreshLiveTabPreviewAsync(tid, this.sessionId, signal, assistantMsg, undefined),
                  ),
                );
              })(),
              new Promise<void>((resolve) => setTimeout(resolve, 1200)),
            ]).catch(() => {});
          }
          if (assistantMsg.tabPreview) {
            assistantMsg.tabPreview = {
              ...assistantMsg.tabPreview,
              statusText: undefined,
            };
          }
          if (assistantMsg.tabPreviews && assistantMsg.tabPreviews.length > 0) {
            assistantMsg.tabPreviews = assistantMsg.tabPreviews.map((p) => ({
              ...p,
              statusText: undefined,
            }));
          }
        }
        this.coordinatorGuard.markReplied();
        if (this.activeTurnId && this.tasks instanceof TaskCoordinator) {
          this.tasks.settleTurn(this.activeTurnId, assistantMsg.text, assistantMsg.id);
        }
        this.persistSqlMessage({
          id: assistantMsg.id,
          role: "assistant",
          text: assistantMsg.text,
          turnId: this.activeTurnId ?? undefined,
          createdAt: assistantMsg.timestamp,
        });
        this.publish();
        return;
      }

      const toolLogs: ToolCallLog[] = modelReply.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        input: tc.input,
        status: "running",
        startedAt: Date.now(),
      }));

      const trimmedStepText = modelReply.text.trim();
      if (step === 0 && (stepReaction || trimmedStepText.length > 0) && trimmedStepText.length > 0 && trimmedStepText.length <= 180) {
        const msgIdx = this.messages.indexOf(assistantMsg);
        const ackMsg: ChatMessageView = {
          id: crypto.randomUUID(),
          role: "assistant",
          text: trimmedStepText,
          isAck: true,
          timestamp: Date.now(),
        };
        if (msgIdx !== -1) {
          this.messages.splice(msgIdx, 0, ackMsg);
        } else {
          this.messages.push(ackMsg);
        }
        assistantMsg.text = "";
      } else {
        assistantMsg.text = modelReply.text;
      }
      assistantMsg.toolCalls = toolLogs;
      this.publish();

      scratchConversation.push({
        role: "assistant",
        text: modelReply.text,
        provider: modelReply.provider,
        model: modelReply.model,
        toolCalls: modelReply.toolCalls,
        rawGeminiParts: modelReply.rawGeminiParts,
      });

      const resultsForModel: Array<{
        id: string;
        name: string;
        output: string;
        isError?: boolean;
      }> = [];
      let latestShot: string | undefined;

      const primarySpec = resolveModelSpec(ai);
      const baseBudget = modelContext(primarySpec);
      const remainingRoom =
        this.lastContextUsedTokens > 0
          ? Math.max(
              0,
              baseBudget.model.contextWindow - baseBudget.margin - this.lastContextUsedTokens,
            )
          : undefined;
      const parallelCalls = Math.max(1, modelReply.toolCalls.length);
      const parallelBudget = modelContext(
        primarySpec,
        undefined,
        parallelCalls,
        remainingRoom,
      );
      const previewBudget =
        remainingRoom !== undefined
          ? Math.max(
              120,
              Math.floor(
                Math.min(parallelBudget.toolOutput.previewCharacters, remainingRoom * 3) /
                  parallelCalls,
              ),
            )
          : Math.floor(parallelBudget.toolOutput.previewCharacters / parallelCalls);

      const stepAdmissions = new StepAdmissions(signal);
      const batchOutcomes: ToolBatchOutcome[] = [];
      const activeTurnId = this.activeTurnId ?? undefined;

      const executeSingleCall = async (i: number) => {
        if (signal.aborted) {
          return {
            id: modelReply.toolCalls[i]!.id,
            name: modelReply.toolCalls[i]!.name,
            output: "Tool call cancelled.",
            isError: true,
          };
        }
        const tc = modelReply.toolCalls[i]!;
        const isBrowserTabAction = [
          "tab_open",
          "tab_navigate",
          "tab_focus",
          "tab_read",
          "tab_diff",
          "tab_screenshot",
          "tab_read_markdown",
          "tab_find_by_text",
          "tab_click",
          "tab_hover",
          "tab_mouse",
          "tab_type",
          "tab_edit_text",
          "tab_select",
          "tab_check",
          "tab_drag",
          "tab_interact_element",
          "tab_scroll",
          "tab_scroll_until",
          "tab_press_key",
          "tab_run",
          "tab_webmcp_call",
          "run_workflow_script",
        ].includes(tc.name);
        if (isBrowserTabAction) {
          workedOnTabInTurn = true;
          const reqTabId =
            typeof tc.input?.tabId === "string" && tc.input.tabId.trim()
              ? tc.input.tabId.trim()
              : tc.name === "tab_open"
                ? undefined
                : focusTabId ?? undefined;
          const reqUrl = typeof tc.input?.url === "string" ? tc.input.url.trim() : undefined;
          const reqTab = this.resolveTabSafely(reqTabId);
          if (reqTab?.id) turnTabIds.add(reqTab.id);
          else if (reqTabId) turnTabIds.add(reqTabId);
          const cursorAct =
            tc.name === "web_search" || tc.name === "tab_search"
              ? "searching"
              : tc.name === "tab_type" || tc.name === "tab_edit_text"
                ? "typing"
                : tc.name === "tab_read" || tc.name === "tab_snapshot" || tc.name === "tab_screenshot" || tc.name === "fetch_content"
                  ? "reading"
                  : tc.name === "tab_click" || tc.name === "tab_mouse" || tc.name === "tab_interact_element" || tc.name === "tab_select" || tc.name === "tab_check"
                    ? "clicking"
                    : "idle";
          this.tabPool.setCompanionActivity?.(cursorAct, reqTabId);
          this.updateMessageTabPreviewState(assistantMsg, reqTab, {
            ...(reqUrl ? { url: reqUrl } : {}),
            statusText: this.formatTabPreviewActionLabel(tc.name),
            clearScreenshot: tc.name === "tab_open" || tc.name === "tab_navigate",
          });
          this.publish();
        }
        const isTakeoverTool =
          tc.name === "tab_request_takeover" ||
          tc.name === "tab_request_sign_in" ||
          tc.name === "tab_request_payment" ||
          tc.name === "ask_user";
        if (isTakeoverTool) {
          this.status = "waiting_user";
          toolLogs[i].status = "waiting_feedback";
          this.publish();
        }

        let out: { output: string; isError?: boolean; screenshotBase64?: string };
        if (!READ_ONLY_TURN_TOOLS.has(tc.name)) {
          hasCommittedSideEffect = true;
        }
        try {
          this.coordinatorGuard.assertToolAllowed(tc.name);
          if (tc.name === "load_tools") {
            const requested = parseRequestedToolGroups(tc.input);
            const loadedRes = formatLoadedToolResult(requested, {
              allTools: [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS],
              hasExternalMcp: ctx.hasExternalMcp,
            });
            for (const g of loadedRes.loaded) this.loadedToolGroups.add(g);
            out = { output: loadedRes.output };
          } else {
            const lazyGroup = getToolGroupForName(tc.name);
            if (lazyGroup) this.loadedToolGroups.add(lazyGroup);
            out = await stepAdmissions.run(async (admittedSignal) => {
              const res = await this.toolExecutor.execute({
              toolCallId: tc.id,
              sessionId: this.sessionId,
              name: tc.name,
              input: tc.input,
              turnId: activeTurnId,
              threadId: this.sessionId,
              priorText: modelReply.text,
              priorHandoff: handedOffToTask,
              flattenPresentationOnRetry: toolProgress.rejected(tc.name),
              onSubagentsUpdated: (branches) => {
                const batchId = branches[0]?.batchId || tc.id;
                const incoming = branches.map((b) => ({
                  ...b,
                  batchId: b.batchId ?? batchId,
                }));
                const prev = assistantMsg.subagents ?? [];
                const next: SubagentRunView[] = [];
                let inserted = false;
                for (const item of prev) {
                  if (item.batchId === batchId) {
                    if (!inserted) {
                      next.push(...incoming);
                      inserted = true;
                    }
                  } else {
                    next.push(item);
                  }
                }
                if (!inserted) {
                  next.push(...incoming);
                }
                assistantMsg.subagents = next;
                const workerPreviewTargets = incoming.filter((b) => b.screenshotDataUrl || b.tabId || b.tabUrl);
                if (workerPreviewTargets.length > 0) {
                  workedOnTabInTurn = true;
                  for (const worker of workerPreviewTargets) {
                    const wTab = worker.tabId
                      ? this.resolveTabSafely(worker.tabId)
                      : undefined;
                    const existingShot = worker.screenshotDataUrl?.replace(
                      /^data:image\/jpeg;base64,/,
                      "",
                    );
                    this.updateMessageTabPreviewState(assistantMsg, wTab, {
                      ...(worker.tabUrl ? { url: worker.tabUrl } : {}),
                      ...(worker.tabTitle ? { title: worker.tabTitle } : {}),
                      ...(worker.status === "running"
                        ? { statusText: worker.activeAction || "Working on background tab" }
                        : {}),
                      ...(existingShot ? { screenshotBase64: existingShot } : {}),
                    });
                  }
                }
                this.publish();
              },
              onDeliverMessage: (delivery) => {
                if (delivery.text) {
                  assistantMsg.text = delivery.text;
                  this.persistSqlMessage({
                    id: crypto.randomUUID(),
                    role: "assistant",
                    text: delivery.text,
                    turnId: activeTurnId,
                    createdAt: Date.now(),
                  });
                }
                if (delivery.presentation && typeof delivery.presentation === "object") {
                  assistantMsg.presentation = delivery.presentation as GenerativePresentation;
                }
                this.publish();
                if (delivery.intent === "final") {
                  deliveredFinalMessage = true;
                  this.coordinatorGuard.markReplied();
                } else if (delivery.intent === "update") {
                  this.coordinatorGuard.markReplied();
                }
              },
              signal: admittedSignal,
            });
            return res;
          });
          }
          if (
            tc.name === "task" &&
            !out.isError &&
            (tc.input?.action === "start" || tc.input?.action === "reply")
          ) {
            handedOffToTask = true;
            this.coordinatorGuard.markTaskStarted();
            this.coordinatorGuard.markReplied();
          }
        } catch (err) {
          if (err instanceof CoordinatorHandoffLockedError || err instanceof AdmissionPausedError) {
            out = { output: err.message, isError: true };
          } else {
            throw err;
          }
        }

        batchOutcomes.push({
          name: tc.name,
          ...(out.isError ? { error: out.output } : {}),
        });

        const safeToolOut = redactSecretText(out.output, this.collectLiveSecrets?.() ?? []);
        const spilled = this.isActiveIncognito()
          ? (() => {
              const limitChars = Math.min(parallelBudget.toolOutput.maxBytes, 16_000);
              return safeToolOut.length > limitChars
                ? {
                    text: `${safeToolOut.slice(0, limitChars)}\n[truncated in memory; Incognito skips disk spillover]`,
                    spilled: false,
                  }
                : { text: safeToolOut, spilled: false };
            })()
          : await this.contextOutput
              .spillIfOversized({
                toolName: tc.name,
                text: safeToolOut,
                maxBytes: parallelBudget.toolOutput.maxBytes,
                maxTokens: parallelBudget.toolOutput.maxTokens,
                previewCharacters: previewBudget,
                isError: out.isError,
                signal,
              })
              .catch(() => ({ text: safeToolOut, spilled: false }));

        this.status = "running";
        toolLogs[i].status = out.isError ? "error" : "complete";
        toolLogs[i].output = safeToolOut.slice(0, 600);
        toolLogs[i].finishedAt = Date.now();
        if (!out.isError) {
          this.recordCreatedFileFromToolOutput(assistantMsg, tc.name, out.output);
        }
        if (tc.name === "tab_open" && !out.isError) {
          const openedMatch = /^Opened tab ([^\s]+) at /i.exec(out.output);
          if (openedMatch?.[1]) {
            focusTabId = openedMatch[1];
            turnTabIds.add(openedMatch[1]);
            const openedTab = this.resolveTabSafely(openedMatch[1]);
            this.updateMessageTabPreviewState(assistantMsg, openedTab, {
              ...(typeof tc.input?.url === "string" ? { url: tc.input.url.trim() } : {}),
              statusText: "Reading a background tab",
            });
            this.scheduleLiveTabPreviewAsync(openedMatch[1], this.sessionId, signal, assistantMsg);
          }
        }
        if (out.screenshotBase64) {
          latestShot = out.screenshotBase64;
          const shotTabId =
            typeof tc.input?.tabId === "string" && tc.input.tabId.trim()
              ? tc.input.tabId.trim()
              : focusTabId;
          const shotTab = this.resolveTabSafely(shotTabId);
          this.updateLiveTabPreview(shotTab, out.screenshotBase64, assistantMsg);
        } else if (
          !out.isError &&
          !skipPreviewCalls.has(tc) &&
          [
            "tab_navigate",
            "tab_focus",
            "tab_click",
            "tab_hover",
            "tab_mouse",
            "tab_type",
            "tab_edit_text",
            "tab_select",
            "tab_check",
            "tab_uncheck",
            "tab_drag",
            "tab_interact_element",
            "tab_scroll",
            "tab_scroll_until",
            "tab_press_key",
            "tab_press",
            "tab_back",
            "tab_forward",
            "tab_reload",
            "tab_read",
            "tab_snapshot",
            "tab_diff",
            "tab_run",
            "tab_webmcp_call",
            "run_workflow_script",
          ].includes(tc.name)
        ) {
          const previewTabId =
            typeof tc.input?.tabId === "string" && tc.input.tabId.trim()
              ? tc.input.tabId.trim()
              : focusTabId ?? undefined;
          if (previewTabId) turnTabIds.add(previewTabId);
          this.scheduleLiveTabPreviewAsync(previewTabId, this.sessionId, signal, assistantMsg);
        }
        this.publish();

        const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const timeHint = localResultTimes([spilled.text], localTimeZone, true);
        const enrichedOutput = timeHint ? `${spilled.text}\n${timeHint}` : spilled.text;

        return {
          id: tc.id,
          name: tc.name,
          output: enrichedOutput,
          isError: out.isError,
        };
      };

      const hasCoordinatorTaskCall = modelReply.toolCalls.some((tc) => tc.name === "task");
      const lanePlan = planToolCallExecutionLanes(modelReply.toolCalls, focusTabId);
      const skipPreviewCalls = new WeakSet<(typeof modelReply.toolCalls)[number]>();
      for (const idx of lanePlan.skipPreviewIndices) {
        skipPreviewCalls.add(modelReply.toolCalls[idx]!);
      }

      const executeOrderedIndices = async (
        indices: number[],
        orderedResults: Array<(typeof resultsForModel)[number]>,
      ) => {
        const failedTabLanes = new Set<string>();
        for (const idx of indices) {
          const tc = modelReply.toolCalls[idx]!;
          const lane = lanePlan.callLanes[idx]!;
          if (lane.startsWith("tab:") && failedTabLanes.has(lane) && MUTATING_TAB_STEPS.has(tc.name)) {
            orderedResults[idx] = {
              id: tc.id,
              name: tc.name,
              output: "Skipped: preceding UI step on this tab failed.",
              isError: true,
            };
            continue;
          }
          const res = await executeSingleCall(idx);
          if (res.isError && lane.startsWith("tab:") && MUTATING_TAB_STEPS.has(tc.name)) {
            failedTabLanes.add(lane);
          }
          orderedResults[idx] = res;
        }
      };

      const orderedResults = new Array<(typeof resultsForModel)[number]>(
        modelReply.toolCalls.length,
      );
      if (hasCoordinatorTaskCall || modelReply.toolCalls.length === 1) {
        await executeOrderedIndices(
          modelReply.toolCalls.map((_tc, idx) => idx),
          orderedResults,
        );
      } else {
        await Promise.all(
          lanePlan.lanes.map((indices) => executeOrderedIndices(indices, orderedResults)),
        );
      }
      resultsForModel.push(...orderedResults);

      if (toolProgress.stopped(batchOutcomes)) {
        const breakerErr = toolProgress.failure(redactSensitiveUrlParams);
        if (breakerErr) {
          throw breakerErr;
        }
      }

      previousStepHadError = batchOutcomes.some((o) => Boolean(o.error));
      previousStepRoutineOk =
        !previousStepHadError &&
        modelReply.toolCalls.length > 0 &&
        modelReply.toolCalls.every((tc) => ROUTINE_FOLLOWUP_TOOLS.has(tc.name));
      lastStepRanTabTool = modelReply.toolCalls.some((tc) =>
        [
          "tab_read",
          "tab_diff",
          "tab_click",
          "tab_mouse",
          "tab_type",
          "tab_edit_text",
          "tab_select",
          "tab_scroll",
          "tab_scroll_until",
          "tab_interact_element",
          "tab_run",
          "tab_navigate",
          "tab_open",
          "run_workflow_script",
        ].includes(tc.name),
      );
      for (const tc of modelReply.toolCalls) {
        if (
          [
            "tab_click",
            "tab_type",
            "tab_select",
            "tab_edit_text",
            "tab_find_by_text",
            "tab_scroll",
          ].includes(tc.name)
        ) {
          const targetHost = (() => {
            const id = typeof tc.input?.tabId === "string" ? tc.input.tabId : focusTabId;
            const rawUrl = id ? this.tabPool.getTab(id)?.currentUrl : "";
            try {
              return rawUrl ? new URL(rawUrl).hostname : "page";
            } catch {
              return "page";
            }
          })();
          const key = `${targetHost}:${tc.name}`;
          const nextCount = (repetitionCounts.get(key) ?? 0) + 1;
          repetitionCounts.set(key, nextCount);
          if (
            nextCount >= 3 &&
            !modelReply.toolCalls.some(
              (x) =>
                x.name === "tab_run" ||
                x.name === "save_workflow_script" ||
                x.name === "tab_scroll_until",
            )
          ) {
            if (tc.name === "tab_find_by_text" || tc.name === "tab_scroll") {
              pendingRepetitionHint =
                `You have repeated "${tc.name}" ${nextCount} times on ${targetHost}. Switch to \`tab_scroll_until({ matchText })\`, \`tab_read({ selector })\`, or a single \`tab_run\` loop (using \`page.evaluate(...)\` to inspect or paginate all items at once) instead of repeating step-by-step search/scroll.`;
            } else {
              pendingRepetitionHint =
                `You have repeated "${tc.name}" ${nextCount} times on ${targetHost}. If you are clicking pagination ("Load More" / "Show all") or iterating rows, switch to \`tab_scroll_until({ matchText })\` or a single fast \`tab_run\` loop (and persist it with \`save_workflow_script\` + \`run_workflow_script\`).`;
            }
          }
        }
      }

      scratchConversation.push({
        role: "user",
        text: "Tool execution results attached.",
        toolResults: resultsForModel,
        screenshotBase64: latestShot,
        timestamp: Date.now(),
      });

      const compactionProvider = this.getSettings().ai.provider;
      const isPersistentCli =
        isCliAgentProvider(compactionProvider) &&
        Boolean(resolveCliPreset(compactionProvider).supportsPersistentStreamJson);
      const reserveThreshold = isPersistentCli
        ? Math.floor(baseBudget.model.contextWindow * 0.8)
        : Math.max(
            baseBudget.margin,
            baseBudget.model.contextWindow - baseBudget.compaction.reserveTokens,
          );
      const needsCompaction =
        isContextExhausted({
          contextWindow: baseBudget.model.contextWindow,
          margin: baseBudget.margin,
          usage: modelReply.usage,
          stopReason: modelReply.stopReason,
        }) || this.lastContextUsedTokens >= reserveThreshold;
      if (needsCompaction && scratchConversation.length > 4) {
        await this.compactScratchConversation(scratchConversation, signal);
      }

      this.persistConversationCheckpoint(scratchConversation);
    }
    } finally {
      this.clearLongTaskCheckIn();
      this.publish();
    }
    if (scratchConversation.length > 0) {
      this.persistConversationCheckpoint(scratchConversation);
    }
  }

  /**
   * 3-Layer Cache-Friendly Prompt Assembler + Active-Tab Injector.
   * Layer 1 (`systemText`) stays invariant per session/model; Layer 2 (`ownerContextText`)
   * gets its own incremental cache breakpoint; Layer 3 (`dynamicSystemSuffix`) holds
   * per-turn volatile browser state (`<browser_context>`, `<active_tab>`, rate notices).
   */
  private async collectMcpSnapshot(cacheKey?: string, promptHint?: string): Promise<{
    turnTools: AgentToolDefinition[];
    hasExternalMcp: boolean;
    externalServerNames: string[];
    mcpServers?: PromptContextInput["mcpServers"];
    connectedApps?: PromptContextInput["connectedApps"];
  }> {
    if (cacheKey && this.turnMcpSnapshotCache?.key === cacheKey) {
      return this.turnMcpSnapshotCache.value;
    }
    if (!this.integrations?.listConnections) {
      const empty = {
        turnTools: AGENT_TOOL_DEFINITIONS,
        hasExternalMcp: false,
        externalServerNames: [] as string[],
      };
      if (cacheKey) this.turnMcpSnapshotCache = { key: cacheKey, value: empty };
      return empty;
    }
    const connections = await this.integrations.listConnections().catch(() => []);
    if (!connections.length) {
      const empty = {
        turnTools: AGENT_TOOL_DEFINITIONS,
        hasExternalMcp: false,
        externalServerNames: [] as string[],
      };
      if (cacheKey) this.turnMcpSnapshotCache = { key: cacheKey, value: empty };
      return empty;
    }

    // Deduplicate identical (name, endpoint) rows during background startup hydration so duplicate OAuth entries aren't both opened.
    const primaryHydrateIds = new Set<string>();
    const bestByKey = new Map<string, (typeof connections)[number]>();
    for (const conn of connections) {
      const dedupKey = `${conn.name.trim().toLowerCase()}|${conn.endpoint}`;
      const prev = bestByKey.get(dedupKey);
      const score = (c: (typeof connections)[number]) =>
        (c.status === "connected" ? 100 : c.status === "connecting" ? 50 : c.status === "error" ? 0 : 20) +
        Math.min(50, c.toolCount ?? 0);
      if (!prev || score(conn) > score(prev)) bestByKey.set(dedupKey, conn);
    }
    for (const conn of bestByKey.values()) primaryHydrateIds.add(conn.id);

    const mentionMatches = [...(promptHint ?? "").matchAll(/@([a-z0-9_-]{2,40})/gi)].map((m) =>
      m[1]!.toLowerCase(),
    );
    const mentionedSet = new Set(mentionMatches);
    const promptLower = (promptHint ?? "").toLowerCase();
    const matchesMention = (name: string) => {
      const norm = name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      const compact = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
      for (const m of mentionedSet) {
        if (m === norm || m === compact || norm.includes(m) || m.includes(norm)) return true;
      }
      return false;
    };
    const isStdioConnection = (conn: (typeof connections)[number]) =>
      conn.endpoint.startsWith("stdio://");
    const shouldHydrateConn = (conn: (typeof connections)[number]): boolean => {
      if (!primaryHydrateIds.has(conn.id)) return false;
      if (mentionedSet.size > 0) return matchesMention(conn.name);
      // Avoid eagerly spawning heavy npx stdio subprocess trees unless mentioned by name in the prompt.
      if (isStdioConnection(conn)) {
        const lowerName = conn.name.toLowerCase();
        return promptLower.includes(lowerName) || promptLower.includes("external mcp") || promptLower.includes("mcp server");
      }
      return true;
    };

    const hydratedEntries = await Promise.all(
      connections.map(async (conn) => {
        let cached = this.integrations?.getCachedTools?.(conn.id) ?? [];
        const failedAt = this.failedMcpHydrateAt.get(conn.id) ?? 0;
        const retryCooldownActive = failedAt > 0 && Date.now() - failedAt < 30_000;
        if (cached.length > 0) {
          this.hydratedMcpServers.add(conn.id);
          this.failedMcpHydrateAt.delete(conn.id);
        } else if (conn.status === "connected") {
          this.hydratedMcpServers.add(conn.id);
        } else if (
          cached.length === 0 &&
          conn.status !== "error" &&
          !retryCooldownActive &&
          !this.hydratedMcpServers.has(conn.id) &&
          this.integrations?.listTools &&
          shouldHydrateConn(conn)
        ) {
          let hydrateTimer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          const hydrateAbort = new AbortController();
          const fetched = await Promise.race([
            this.integrations.listTools(conn.id, false, hydrateAbort.signal).catch(() => null),
            new Promise<null>((resolve) => {
              hydrateTimer = setTimeout(() => {
                timedOut = true;
                hydrateAbort.abort(new Error("MCP startup hydrate timed out."));
                resolve(null);
              }, 3_500);
            }),
          ]);
          if (hydrateTimer) clearTimeout(hydrateTimer);
          if (Array.isArray(fetched)) {
            this.hydratedMcpServers.add(conn.id);
            this.failedMcpHydrateAt.delete(conn.id);
            cached = fetched;
          } else if (!timedOut) {
            this.failedMcpHydrateAt.set(conn.id, Date.now());
          }
        }

        const ns = conn.name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
        const server = {
          name: conn.name,
          accountName: conn.id,
          tools: cached.map((t) => ({
            name: `mcp__${ns}__${t.name}`,
            description: t.description,
          })),
        };
        const hasWrite = cached.some((t) => !t.readOnly);
        const app = {
          slug: conn.id,
          name: conn.name,
          status: conn.status,
          access: hasWrite ? (["read", "write"] as Array<"read" | "write">) : (["read"] as Array<"read" | "write">),
        };
        return { server, app };
      }),
    );

    const mcpServers = hydratedEntries.map((entry) => entry.server);
    const connectedApps = hydratedEntries.map((entry) => entry.app);

    const snapshotValue = {
      turnTools: [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS],
      hasExternalMcp: true,
      externalServerNames: connections.map((c) => c.name),
      mcpServers,
      connectedApps,
    };
    if (cacheKey) this.turnMcpSnapshotCache = { key: cacheKey, value: snapshotValue };
    return snapshotValue;
  }

  private async buildPromptContext(
    tabId: string | null,
    signal?: AbortSignal,
    aiConfig?: AiProviderConfig,
    opts?: {
      prompt?: string;
      step?: number;
      turnTimeIso?: string;
      mcpCacheKey?: string;
      skipTabPreRead?: boolean;
      repetitionHint?: string;
      threadId?: string;
      taskContext?: PromptContextInput["taskContext"];
      background?: boolean;
      scheduleCache?: "short" | "long";
      observerSources?: string;
      memoryBrief?: MemoryBrief;
      proactivity?: PromptContextInput["proactivity"];
    },
  ): Promise<{
    systemText: string;
    ownerContextText: string;
    dynamicSystemSuffix: string;
    activeScreenshotBase64?: string;
    turnTools: AgentToolDefinition[];
    hasExternalMcp: boolean;
    stableCache?: { owner?: string; stable?: string[] };
    moveOwnerFirst?: boolean;
    commitMemory?: () => void;
  }> {
    const activeAi = aiConfig ?? this.getSettings().ai;
    const spec = resolveModelSpec(activeAi);
    const { compact } = modelContext(spec);
    const layer1System = systemPrompt({
      compact,
      task: opts?.taskContext,
      background: opts?.background,
    });

    const stepNum = opts?.step ?? 0;
    const rawPrompt = opts?.prompt ?? "";
    const skipScreenshotForCasualTurn =
      (stepNum === 0 && !opts?.scheduleCache && isCasualConversationPrompt(rawPrompt)) ||
      Boolean(opts?.skipTabPreRead);

    const activeTabForRead = (() => {
      if (skipScreenshotForCasualTurn || !tabId || !this.getSettings().ai.includeActiveTabScreenshot) {
        return null;
      }
      const candidate = this.tabPool.getTab(tabId);
      if (
        candidate &&
        !candidate.isInternalPage() &&
        candidate.pageControl.kind === "agent" &&
        !this.keepOutStore?.isBlocked(candidate.currentUrl)
      ) {
        return candidate;
      }
      return null;
    })();
    const activeTabUrl = tabId ? this.tabPool.getTab(tabId)?.currentUrl : undefined;

    const [taskRecords, recalledBrief, mcpSnap, activeRead] = await Promise.all([
      this.tasks?.read ? this.tasks.read().catch(() => []) : Promise.resolve([]),
      !opts?.memoryBrief &&
      this.recallMemory &&
      !this.isActiveIncognito() &&
      stepNum === 0 &&
      rawPrompt.trim() &&
      !skipScreenshotForCasualTurn
        ? this.recallMemory(rawPrompt, opts?.threadId || this.sessionId, signal).catch(() => null)
        : Promise.resolve(null),
      this.collectMcpSnapshot(opts?.mcpCacheKey, rawPrompt),
      activeTabForRead
        ? activeTabForRead.agentDOM.readPage("auto", signal, { promptHint: rawPrompt }).catch(() => null)
        : Promise.resolve(null),
    ]);

    const taskEntries: PromptTaskEntry[] = taskRecords.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      result: t.result,
      updatedAt: new Date().toISOString(),
      closedAt: t.state !== "open" ? new Date().toISOString() : null,
    }));

    const resolvedBrief = opts?.memoryBrief ?? recalledBrief ?? undefined;
    const preparedMemory = resolvedBrief
      ? this.preparePromptMemory(resolvedBrief, "reuse")
      : undefined;

    const isBg = Boolean(opts?.background);
    const activeThreadId = opts?.threadId || this.sessionId;
    const historyItems: PromptContextInput["history"] = isBg
      ? []
      : this.messages
          .slice(-16)
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => ({
            role: m.role,
            text: m.text,
            createdAt: new Date(m.timestamp).toISOString(),
          }));

    const promptInput: PromptContextInput = {
      prompt: rawPrompt,
      threadId: activeThreadId,
      taskContext: opts?.taskContext,
      background: opts?.background,
      scheduleCache: opts?.scheduleCache,
      channel: "desktop",
      runtimeHost: "desktop",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      tasks: taskEntries,
      memoryBrief: preparedMemory?.brief,
      mcpServers: mcpSnap.mcpServers,
      connectedApps: mcpSnap.connectedApps,
      learnedSkills: this.workflowScripts.forPromptContext(activeTabUrl),
      proactivity: opts?.proactivity,
      history: historyItems,
    };

    const layer2Owner = compact
      ? compactOwnerContext(promptInput)
      : ownerContext(promptInput);

    let stableCache: { owner?: string; stable?: string[] } | undefined;
    let moveOwnerFirst = false;
    let requestEnvelopeText = "";

    const nowIso = opts?.turnTimeIso || `${new Date().toISOString().slice(0, 16)}:00Z`;
    if (opts?.observerSources !== undefined || opts?.proactivity) {
      const obs = observerInstruction(promptInput, false, nowIso, opts?.observerSources);
      requestEnvelopeText = obs.text;
      stableCache = { owner: layer2Owner, stable: obs.stable };
      moveOwnerFirst = true;
    } else if (opts?.scheduleCache === "long" || opts?.background) {
      const sched = scheduledInstruction(promptInput, false, new Set(), nowIso);
      requestEnvelopeText = sched.text;
      stableCache = { owner: layer2Owner, stable: sched.stable };
      moveOwnerFirst = true;
    } else if (stepNum === 0 && (rawPrompt || taskEntries.length > 0 || preparedMemory)) {
      const parts = requestParts(promptInput, false);
      requestEnvelopeText = firstInstruction(promptInput, false);
      const stablePrefix = `${parts.preamble}${JSON.stringify(parts.stable).slice(0, -1)}`;
      stableCache = { owner: layer2Owner, stable: [stablePrefix] };
      moveOwnerFirst = Boolean(layer2Owner);
    }

    const tabs = this.tabPool
      .listTabs()
      .filter((t) => !this.keepOutStore?.isBlocked(t.getSnapshot().url))
      .map((t) => {
        const s = t.getSnapshot();
        return `- ${t.id}${t.id === tabId ? " [ACTIVE]" : ""}: "${s.title}" | ${redactSensitiveUrlParams(s.url)} | mode=${s.effectiveMode}`;
      });

    const dynamicParts = [
      ...(requestEnvelopeText ? [requestEnvelopeText] : []),
      ...(opts?.repetitionHint ? [`<efficiency_hint>${opts.repetitionHint}</efficiency_hint>`] : []),
      `<browser_context>`,
      `Open tabs:\n${tabs.join("\n")}`,
      `Current local time: ${nowIso}`,
      `</browser_context>`,
    ];

    const rateXml = this.rateLimiter.getPendingNoticesXml();
    if (rateXml) dynamicParts.push(rateXml);

    let activeScreenshotBase64: string | undefined;
    if (activeTabForRead && activeRead) {
      activeScreenshotBase64 = activeRead.screenshotBase64;
      dynamicParts.push(
        `<active_tab tabId="${activeTabForRead.id}" url="${redactSensitiveUrlParams(activeRead.url)}" viewport="${activeRead.viewport.width}x${activeRead.viewport.height}">\n` +
          wrapUntrusted("focused_element", JSON.stringify(activeRead.focusedElement ?? null)) +
          `\n</active_tab>`,
      );
    }

    if (stepNum === 0 && rawPrompt.trim()) {
      for (const group of detectToolGroupsForPrompt(rawPrompt, {
        hasExternalMcp: mcpSnap.hasExternalMcp,
        externalServerNames: mcpSnap.externalServerNames,
      })) {
        this.loadedToolGroups.add(group);
      }
    }
    const activeTurnTools = buildActiveTools({
      baseTools: AGENT_TOOL_DEFINITIONS,
      externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
      loadedGroups: this.loadedToolGroups,
      hasExternalMcp: mcpSnap.hasExternalMcp,
      includeLoadTool: true,
    });

    return {
      systemText: layer1System,
      ownerContextText: layer2Owner,
      dynamicSystemSuffix: dynamicParts.join("\n"),
      activeScreenshotBase64,
      turnTools: activeTurnTools,
      hasExternalMcp: mcpSnap.hasExternalMcp,
      stableCache,
      moveOwnerFirst,
      commitMemory: preparedMemory?.commit,
    };
  }

  /**
   * Compacts older turns in `scratchConversation` when token usage approaches
   * `contextWindow - compaction.reserveTokens` or hits `length`/`max_tokens`,
   * preserving the latest 4 turns and never splitting a tool call/result boundary.
   */
  private async compactScratchConversation(
    scratchConversation: TimestampedConversationTurn[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (scratchConversation.length <= 4) return false;
    let splitAt = scratchConversation.length - 4;
    // Keep any toolResults turn paired with its preceding assistant toolCall turn
    while (
      splitAt > 1 &&
      Boolean(scratchConversation[splitAt]?.toolResults?.length)
    ) {
      splitAt -= 1;
    }
    if (splitAt <= 0) return false;

    const head = scratchConversation.slice(0, splitAt);
    const tail = scratchConversation.slice(splitAt);
    const digestSource = head
      .map((t, i) => {
        const prefix = `${i + 1}. [${t.role}] `;
        if (t.toolResults?.length) {
          return (
            prefix +
            t.toolResults
              .map((r) => `${r.name}: ${r.output.slice(0, 240)}`)
              .join(" | ")
          );
        }
        return prefix + t.text.slice(0, 400);
      })
      .join("\n")
      .slice(0, 12_000);

    let summaryText = "";
    try {
      const compactReply = await this.runFastUtilityTurn({
        purpose: "compaction",
        systemText:
          "Summarize earlier agent browser steps concisely, keeping URLs, extracted facts, IDs, failures, and remaining user goals.",
        prompt: digestSource,
        signal,
      });
      summaryText = compactReply.text.trim();
    } catch {
      summaryText = "";
    }
    if (!summaryText) {
      summaryText = digestSource.slice(0, 1800);
    }

    const compactedTurn: TimestampedConversationTurn = {
      role: "user",
      text: `<compacted_history compactedTurns="${head.length}">\n${summaryText}\n</compacted_history>`,
      timestamp: head[0]?.timestamp ?? Date.now(),
    };
    scratchConversation.splice(0, scratchConversation.length, compactedTurn, ...tail);
    this.lastContextUsedTokens = Math.min(
      this.lastContextUsedTokens,
      estimateConversationTokens("", scratchConversation),
    );
    return true;
  }

  /**
   * Executes a lightweight background/delegate/compaction turn using `fastModel` (if set)
   * and `lighterEffort()` (clamping compaction explicitly to `'off'`).
   */
  async runFastUtilityTurn(opts: {
    prompt: string;
    systemText?: string;
    purpose?: "background" | "delegate" | "compaction";
    signal?: AbortSignal;
  }): Promise<ModelTurnResponse> {
    const ai = this.getSettings().ai;
    const workerAi = resolveAdaptiveWorkerConfig(ai, opts.purpose ?? "background");
    return this.callProvider(
      { ...workerAi, backups: [] },
      opts.systemText ?? "You are a fast utility assistant.",
      undefined,
      undefined,
      [{ role: "user", text: opts.prompt }],
      opts.signal ?? new AbortController().signal,
    );
  }

  private async callProvider(
    ai: AiProviderConfig,
    systemText: string,
    ownerContextText: string | undefined,
    dynamicSystemSuffix: string | undefined,
    turns: ConversationTurn[],
    signal: AbortSignal,
    callbacks?: {
      tools?: AgentToolDefinition[];
      onTextDelta?: (accumulatedText: string, delta: string) => void;
      onThinkingDelta?: (accumulatedThinking: string, delta: string) => void;
      stableCache?: { owner?: string; stable?: string[] };
      moveOwnerFirst?: boolean;
    },
  ): Promise<ModelTurnResponse> {
    const activeTools = callbacks?.tools ?? AGENT_TOOL_DEFINITIONS;
    const startedAt = new Date().toISOString();
    const needsImages = turns.some((t) => Boolean(t.screenshotBase64));
    const fullSystem = [systemText, ownerContextText, dynamicSystemSuffix].filter(Boolean).join("\n");
    const estimatedTokens = estimateConversationTokens(fullSystem, turns);

    const promptCacheKey = threadPromptCacheKey(this.sessionId);
    const cacheRetention = cacheRetentionForIdle(this.lastActivityAt);

    const stream = streamWithFallback({
      ai,
      needsImages,
      estimatedTokens,
      cooldowns: this.cooldowns,
      signal,
      streamCandidate: async function* (candidate, attemptSignal) {
        let effectiveSpec = candidate.spec;
        if (candidate.config.provider === "ollama") {
          const base = candidate.config.baseUrl || candidate.spec.baseUrl || "http://127.0.0.1:11434";
          const cacheKey = `${base}:${candidate.spec.id}`;
          let probedCtx = aiLoopOllamaContextCacheGet(cacheKey, ollamaCache);
          if (probedCtx === undefined) {
            const caps = await probeOllamaCapabilities(base, candidate.spec.id, attemptSignal);
            if (caps.contextWindow) {
              ollamaCache.set(cacheKey, caps.contextWindow);
              probedCtx = caps.contextWindow;
            }
            if (caps.images !== undefined) {
              effectiveSpec = { ...effectiveSpec, images: caps.images };
            }
            if (caps.thinkingLevelMap) {
              effectiveSpec = {
                ...effectiveSpec,
                compat: { ...effectiveSpec.compat, thinkingLevelMap: caps.thinkingLevelMap },
              };
            }
          }
          if (probedCtx) {
            effectiveSpec = { ...effectiveSpec, contextWindow: probedCtx };
          }
        }
        yield* streamProviderTurn({
          ai: candidate.config,
          spec: effectiveSpec,
          systemText,
          ownerContextText,
          systemDynamicSuffix: dynamicSystemSuffix,
          cacheRetention,
          promptCacheKey,
          stableCache: callbacks?.stableCache,
          moveOwnerFirst: callbacks?.moveOwnerFirst,
          turns,
          tools: activeTools,
          signal: attemptSignal,
        });
      },
    });

    const ollamaCache = this.ollamaContextCache;
    function aiLoopOllamaContextCacheGet(key: string, cache: Map<string, number>) {
      return cache.get(key);
    }

    try {
      const result = await collectStreamedTurn(stream, callbacks);
      if (result.usage) {
        this.lastContextUsedTokens =
          result.usage.totalTokens ??
          result.usage.inputTokens +
            (result.usage.cacheReadTokens ?? 0) +
            (result.usage.cacheWriteTokens ?? 0) +
            result.usage.outputTokens;
      }
      if (this.traces?.active() && !this.isActiveIncognito()) {
        this.traces.record({
          id: crypto.randomUUID(),
          name: "agent_turn",
          provider: result.provider ?? ai.provider,
          startedAt,
          endedAt: new Date().toISOString(),
          messages: turns,
          tools: activeTools.map((t) => t.name),
          output: { text: result.text, toolCalls: result.toolCalls },
          usage: {
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            totalTokens: result.usage?.totalTokens ?? 0,
            cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
            cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
            costUsd: null,
          },
          metadata: {
            model: result.model ?? ai.model,
            effort: ai.effort ?? "medium",
            sessionId: this.sessionId,
            ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
          },
        });
      }
      return result;
    } catch (err) {
      if (this.traces?.active() && !this.isActiveIncognito()) {
        this.traces.record({
          id: crypto.randomUUID(),
          name: "agent_turn",
          provider: ai.provider,
          startedAt,
          endedAt: new Date().toISOString(),
          messages: turns,
          tools: activeTools.map((t) => t.name),
          output: null,
          error: err instanceof Error ? err.message : String(err),
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: null,
          },
          metadata: {
            model: ai.model,
            effort: ai.effort ?? "medium",
            sessionId: this.sessionId,
            ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
          },
        });
      }
      throw err;
    }
  }

  private async runDelegatedSubagents(req: {
    sessionId: string;
    turnId?: string;
    threadId?: string;
    toolCallId?: string;
    tasks: Array<{
      role: string;
      goal: string;
      tabId?: string;
      readOnly?: boolean;
      maxSteps?: number;
    }>;
    mode: "parallel" | "sequential";
    closeTabsOnComplete?: boolean;
    onUpdate?: (branches: SubagentRunView[]) => void;
    signal?: AbortSignal;
  }): Promise<Array<{ role: string; ok: boolean; result: string; stepsUsed: number; tabIds?: string[] }>> {
    const batchId = req.toolCallId || `batch-${crypto.randomUUID().slice(0, 8)}`;
    const branches: SubagentRunView[] = req.tasks.map((task) => {
      const color = SUBAGENT_ACCENT_COLORS[this.subagentColorSeq % SUBAGENT_ACCENT_COLORS.length]!;
      this.subagentColorSeq += 1;
      const initialTab = task.tabId ? this.resolveTabSafely(task.tabId) : undefined;
      const initialSnap = initialTab?.getSnapshot();
      const initialSafeUrl = initialSnap?.url ? redactSensitiveUrlParams(initialSnap.url) : undefined;
      return {
        id: `sub-${crypto.randomUUID().slice(0, 8)}`,
        batchId,
        role: task.role,
        objective: task.goal,
        introText: `I'll start a subagent "${task.goal}"`,
        status: "running",
        stepsUsed: 0,
        maxSteps: Math.max(4, Math.min(20, task.maxSteps ?? 14)),
        activeAction: "Starting isolated worker...",
        toolCalls: [],
        color,
        ...(task.readOnly ? { readOnly: true } : {}),
        ...(task.tabId
          ? {
              tabId: task.tabId,
              ...(initialSafeUrl ? { tabUrl: initialSafeUrl } : {}),
              ...(initialSnap?.title ? { tabTitle: initialSnap.title } : {}),
              ...(initialSnap?.faviconUrl ? { tabFaviconUrl: initialSnap.faviconUrl } : {}),
              workingTabs: [
                {
                  tabId: task.tabId,
                  ...(initialSafeUrl ? { url: initialSafeUrl } : {}),
                  ...(initialSnap?.title ? { title: initialSnap.title } : {}),
                  ...(initialSnap?.faviconUrl ? { faviconUrl: initialSnap.faviconUrl } : {}),
                },
              ],
            }
          : {}),
        startedAt: Date.now(),
      };
    });

    const emitUpdate = () => {
      try {
        req.onUpdate?.(
          branches.map((b) => ({
            ...b,
            toolCalls: b.toolCalls ? b.toolCalls.map((tc) => ({ ...tc })) : undefined,
            workingTabs: b.workingTabs ? b.workingTabs.map((wt) => ({ ...wt })) : undefined,
          })),
        );
      } catch {
        // Ignore publish failures
      }
    };
    emitUpdate();

    const ai = this.getSettings().ai;
    const workerAi: AiProviderConfig = resolveAdaptiveWorkerConfig(ai, "delegate");
    const workerSessionPrefix = `${req.sessionId}::subagent`;
    const rootThreadId = req.threadId ?? req.sessionId;

    const recordWorkingTab = (branch: SubagentRunView, tabId: string | undefined) => {
      if (!tabId) return undefined;
      const tab = this.resolveTabSafely(tabId);
      const snap = tab?.getSnapshot();
      const rawUrl = snap?.url ?? tab?.currentUrl;
      if (rawUrl && this.keepOutStore?.isBlocked(rawUrl)) return undefined;
      const safeUrl = rawUrl ? redactSensitiveUrlParams(rawUrl) : undefined;
      branch.tabId = tabId;
      if (safeUrl) branch.tabUrl = safeUrl;
      if (snap?.title) branch.tabTitle = snap.title;
      if (snap?.faviconUrl) branch.tabFaviconUrl = snap.faviconUrl;
      const existing = branch.workingTabs ?? [];
      const nextEntry = {
        tabId,
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(snap?.title ? { title: snap.title } : {}),
        ...(snap?.faviconUrl ? { faviconUrl: snap.faviconUrl } : {}),
      };
      const idx = existing.findIndex((item) => item.tabId === tabId);
      if (idx >= 0) {
        const updated = [...existing];
        updated[idx] = { ...updated[idx], ...nextEntry };
        branch.workingTabs = updated;
      } else {
        branch.workingTabs = [...existing, nextEntry];
      }
      return tab;
    };

    const refreshWorkerScreenshot = async (
      branch: SubagentRunView,
      tabId: string | undefined,
      workerSignal: AbortSignal,
    ) => {
      if (!tabId || workerSignal.aborted) return;
      const tab = this.resolveTabSafely(tabId);
      if (!tab || tab.isInternalPage()) return;
      if (this.keepOutStore?.isBlocked(tab.currentUrl)) return;
      try {
        const shot = await Promise.race([
          tab.agentDOM.captureScreenshotWithHiddenFallback?.(workerSignal) ?? Promise.resolve(null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
        ]);
        if (!shot?.base64 || workerSignal.aborted) return;
        branch.screenshotDataUrl = `data:image/jpeg;base64,${shot.base64}`;
        branch.screenshotUpdatedAt = Date.now();
        recordWorkingTab(branch, tabId);
        emitUpdate();
      } catch {
        // Non-fatal background screenshot skip
      }
    };

    const runOne = async (
      idx: number,
    ): Promise<{ role: string; ok: boolean; result: string; stepsUsed: number; tabIds?: string[] }> => {
      const task = req.tasks[idx]!;
      const branch = branches[idx]!;
      const maxStepsPerWorker = branch.maxSteps;
      const workerSessionId = `${workerSessionPrefix}:${branch.id}`;
      const workerAbort = new AbortController();
      this.subagentAborts.set(branch.id, workerAbort);

      const onOuterAbort = () => {
        workerAbort.abort(req.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (req.signal?.aborted) {
        onOuterAbort();
      } else {
        req.signal?.addEventListener("abort", onOuterAbort, { once: true });
      }
      const workerSignal = workerAbort.signal;

      const openedTabIds = new Set<string>();
      const touchedTabIds = new Set<string>();
      let delegatedTabWasHeldByParent = false;
      if (task.tabId) {
        touchedTabIds.add(task.tabId);
        const existingTab = this.resolveTabSafely(task.tabId);
        if (existingTab?.pageControl.kind === "agent" && existingTab.pageControl.agentId === req.sessionId) {
          delegatedTabWasHeldByParent = true;
          this.toolExecutor.setSubagentTabDelegation?.(task.tabId, workerSessionId);
          existingTab.releaseAgentDrive?.();
          existingTab.driveForAgent?.(workerSessionId, workerSessionId);
        } else {
          this.toolExecutor.setSubagentTabDelegation?.(task.tabId, workerSessionId);
        }
        await refreshWorkerScreenshot(branch, task.tabId, workerSignal);
      }

      const mcpSnap = await this.collectMcpSnapshot().catch(() => ({
        turnTools: AGENT_TOOL_DEFINITIONS,
        hasExternalMcp: false,
        externalServerNames: [] as string[],
        mcpServers: undefined,
        connectedApps: undefined,
      }));
      const coordinatorExcluded = new Set(["delegate_subagents", "send_message", "task"]);
      const workerLoadedGroups = new Set<LazyToolGroupId>(
        detectToolGroupsForPrompt(task.goal, {
          hasExternalMcp: mcpSnap.hasExternalMcp,
          externalServerNames: mcpSnap.externalServerNames,
        }),
      );
      const readOnlyAllowedSet = new Set([
        "tab_list",
        "tab_read",
        "tab_diff",
        "tab_screenshot",
        "tab_read_markdown",
        "tab_find_by_text",
        "tab_scroll",
        "tab_wait",
        "web_search",
        "fetch_content",
        "external_mcp_servers",
        "external_mcp_tools",
        "list_workflow_scripts",
      ]);
      const getWorkerTools = () =>
        task.readOnly
          ? mcpSnap.turnTools.filter(
              (t) => !coordinatorExcluded.has(t.name) && readOnlyAllowedSet.has(t.name),
            )
          : buildActiveTools({
              baseTools: AGENT_TOOL_DEFINITIONS,
              externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
              loadedGroups: workerLoadedGroups,
              hasExternalMcp: mcpSnap.hasExternalMcp,
              includeLoadTool: true,
              excludeNames: coordinatorExcluded,
            });

      const workerSystem = [
        `You are an isolated Vizzard subagent assigned role "${task.role}" (worker session "${branch.id}").`,
        `Work strictly on your own isolated tabs or MCP tools. Never modify, click, or close tabs labeled [sibling-isolated] or [parent] in tab_list.`,
        task.tabId
          ? `Assigned tabId: ${task.tabId}. Start by reading or snapshotting it.`
          : task.readOnly
            ? `Use web_search, fetch_content, MCP tools, or read-only tab tools without mutating state.`
            : `If you need to browse a site, call tab_open (opens an isolated background tab without stealing focus), then use tab_read, tab_screenshot, tab_click, tab_type, tab_scroll, tab_wait, or tab_run on that tabId.`,
        `When done, respond cleanly with concise verified facts only.`,
        ...(mcpSnap.mcpServers?.length
          ? [
              `External MCP services available:\n${mcpSnap.mcpServers
                .map((s) => `- ${s.name}: ${s.tools.map((t) => t.name).slice(0, 12).join(", ")}`)
                .join("\n")}`,
            ]
          : []),
      ].join("\n\n");

      const turns: ConversationTurn[] = [
        {
          role: "user",
          text: `${task.goal}${task.tabId ? `\nFocus tabId: ${task.tabId}` : ""}`,
        },
      ];

      const workerProgress = createToolProgress(5);
      let stepsUsed = 0;

      try {
        for (let step = 0; step < maxStepsPerWorker; step += 1) {
          workerSignal.throwIfAborted();
          stepsUsed = step + 1;
          branch.stepsUsed = stepsUsed;
          branch.activeAction =
            step === 0 ? `Starting "${task.role}"` : `Thinking · Step ${stepsUsed}/${maxStepsPerWorker}`;
          emitUpdate();

          const reply = await this.callProvider(
            workerAi,
            workerSystem,
            undefined,
            undefined,
            turns,
            workerSignal,
            { tools: getWorkerTools() },
          );

          if (!reply.toolCalls.length) {
            const finalText = (reply.text || "(Completed with no extra text)").trim();
            branch.status = "complete";
            branch.activeAction = undefined;
            branch.resultSummary = finalText.slice(0, 800);
            branch.finishedAt = Date.now();
            emitUpdate();
            return {
              role: task.role,
              ok: true,
              result: finalText,
              stepsUsed,
              tabIds: [...touchedTabIds],
            };
          }

          turns.push({
            role: "assistant",
            text: reply.text,
            provider: reply.provider,
            model: reply.model,
            toolCalls: reply.toolCalls,
            rawGeminiParts: reply.rawGeminiParts,
          });

          const stepCalls: ToolCallLog[] = reply.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            input: tc.input,
            status: "running",
            startedAt: Date.now(),
          }));
          branch.toolCalls = [...(branch.toolCalls ?? []), ...stepCalls];
          branch.activeAction = reply.toolCalls.map((tc) => tc.name).join(", ");
          emitUpdate();

          const stepAdmissions = new StepAdmissions();
          let latestWorkerShot: string | undefined;
          const workerOutcomes: ToolBatchOutcome[] = [];
          const screenshotRefreshTabIds = new Set<string>();

          const toolResults = await Promise.all(
            reply.toolCalls.map(async (tc, cIdx) => {
              let out: { output: string; isError?: boolean; screenshotBase64?: string };
              try {
                if (!task.readOnly && tc.name === "load_tools") {
                  const requested = parseRequestedToolGroups(tc.input);
                  const loadedRes = formatLoadedToolResult(requested, {
                    allTools: [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS],
                    hasExternalMcp: mcpSnap.hasExternalMcp,
                    excludeNames: coordinatorExcluded,
                  });
                  for (const g of loadedRes.loaded) workerLoadedGroups.add(g);
                  out = { output: loadedRes.output };
                } else if (task.readOnly && !readOnlyAllowedSet.has(tc.name)) {
                  out = {
                    output: `Tool "${tc.name}" is not permitted in a read-only subagent.`,
                    isError: true,
                  };
                } else {
                  if (!task.readOnly) {
                    const lazyGroup = getToolGroupForName(tc.name);
                    if (lazyGroup) workerLoadedGroups.add(lazyGroup);
                  }
                  out = await stepAdmissions.run(async (admittedSignal) =>
                    this.toolExecutor.execute({
                      toolCallId: tc.id,
                      sessionId: workerSessionId,
                      name: tc.name,
                      input: tc.input,
                      turnId: req.turnId,
                      threadId: rootThreadId,
                      signal: admittedSignal,
                    }),
                  );
                }
              } catch (err) {
                if (err instanceof AdmissionPausedError) {
                  out = { output: err.message, isError: true };
                } else {
                  throw err;
                }
              }

              workerOutcomes.push({
                name: tc.name,
                ...(out.isError ? { error: out.output } : {}),
              });

              stepCalls[cIdx]!.status = out.isError ? "error" : "complete";
              stepCalls[cIdx]!.output = out.output.slice(0, 400);
              stepCalls[cIdx]!.finishedAt = Date.now();

              let detectedTabId =
                typeof tc.input?.tabId === "string" && tc.input.tabId.trim()
                  ? tc.input.tabId.trim()
                  : undefined;
              if (!detectedTabId && tc.name === "tab_open" && !out.isError) {
                const match = /^Opened tab ([^\s]+) at /i.exec(out.output);
                if (match?.[1]) {
                  detectedTabId = match[1];
                  openedTabIds.add(detectedTabId);
                }
              }
              if (detectedTabId && SUBAGENT_TAB_TOOLS.has(tc.name)) {
                touchedTabIds.add(detectedTabId);
                recordWorkingTab(branch, detectedTabId);
              }

              if (out.screenshotBase64) {
                latestWorkerShot = out.screenshotBase64;
                branch.screenshotDataUrl = `data:image/jpeg;base64,${out.screenshotBase64}`;
                branch.screenshotUpdatedAt = Date.now();
              } else if (!out.isError && detectedTabId && SUBAGENT_SCREENSHOT_REFRESH_TOOLS.has(tc.name)) {
                screenshotRefreshTabIds.add(detectedTabId);
              }

              emitUpdate();
              return {
                id: tc.id,
                name: tc.name,
                output: out.output.slice(0, 16_000),
                isError: out.isError,
              };
            }),
          );

          if (screenshotRefreshTabIds.size > 0 && !latestWorkerShot) {
            await Promise.all(
              [...screenshotRefreshTabIds].map((tid) => refreshWorkerScreenshot(branch, tid, workerSignal)),
            );
          }

          turns.push({
            role: "user",
            text: "Subagent tool results attached.",
            toolResults,
            ...(latestWorkerShot ? { screenshotBase64: latestWorkerShot } : {}),
          });

          if (workerProgress.stopped(workerOutcomes)) {
            const breakerErr = workerProgress.failure(redactSensitiveUrlParams);
            const haltSummary =
              breakerErr?.message || `Paused subagent after repeated tool failures.`;
            branch.status = "error";
            branch.activeAction = undefined;
            branch.resultSummary = haltSummary;
            branch.finishedAt = Date.now();
            emitUpdate();
            return {
              role: task.role,
              ok: false,
              result: haltSummary,
              stepsUsed,
              tabIds: [...touchedTabIds],
            };
          }
        }

        // Synthesize final findings without invoking additional tools when step limit is reached
        let synthText = `Reached ${maxStepsPerWorker}-step budget for "${task.role}".`;
        try {
          turns.push({
            role: "user",
            text: "Step budget reached. Summarize only the verified findings observed so far without calling further tools.",
          });
          const synthReply = await this.callProvider(
            workerAi,
            workerSystem,
            undefined,
            undefined,
            turns,
            workerSignal,
            { tools: [] },
          );
          if (synthReply.text.trim()) {
            synthText = synthReply.text.trim();
          }
        } catch {
          // Retain clean cap fallback if final synthesis fails
        }
        branch.status = "complete";
        branch.activeAction = undefined;
        branch.resultSummary = synthText.slice(0, 800);
        branch.finishedAt = Date.now();
        emitUpdate();
        return {
          role: task.role,
          ok: true,
          result: synthText,
          stepsUsed,
          tabIds: [...touchedTabIds],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "Subagent failed.");
        branch.status = "error";
        branch.activeAction = undefined;
        branch.resultSummary = msg;
        branch.finishedAt = Date.now();
        emitUpdate();
        return {
          role: task.role,
          ok: false,
          result: msg,
          stepsUsed,
          tabIds: [...touchedTabIds],
        };
      } finally {
        req.signal?.removeEventListener("abort", onOuterAbort);
        this.subagentAborts.delete(branch.id);
        if (task.tabId) {
          this.toolExecutor.setSubagentTabDelegation?.(task.tabId, null);
          const assignedTab = this.resolveTabSafely(task.tabId);
          if (assignedTab && !assignedTab.isInternalPage()) {
            const snapped = assignedTab.getSnapshot();
            if (snapped.effectiveMode !== "takeover") {
              if (delegatedTabWasHeldByParent && !req.signal?.aborted) {
                assignedTab.releaseAgentDrive?.();
                assignedTab.driveForAgent?.(req.sessionId, req.sessionId);
              } else if (assignedTab.pageControl.kind === "agent" && assignedTab.pageControl.agentId === workerSessionId) {
                assignedTab.releaseAgentDrive?.();
              }
            }
          }
        }
        for (const openedId of openedTabIds) {
          const openedTab = this.resolveTabSafely(openedId);
          if (!openedTab) continue;
          const shouldClose =
            req.closeTabsOnComplete === true || openedTab.currentUrl === "about:blank";
          if (shouldClose) {
            await this.tabPool.closeTab?.(openedId).catch(() => {});
          } else if (openedTab.pageControl.kind === "agent" && openedTab.pageControl.agentId === workerSessionId) {
            openedTab.releaseAgentDrive?.();
          }
        }
        emitUpdate();
      }
    };

    if (req.mode === "sequential") {
      const results: Array<{
        role: string;
        ok: boolean;
        result: string;
        stepsUsed: number;
        tabIds?: string[];
      }> = [];
      for (let i = 0; i < req.tasks.length; i += 1) {
        results.push(await runOne(i));
      }
      return results;
    }
    return await Promise.all(req.tasks.map((_t, i) => runOne(i)));
  }

  private publish(): void {
    this.onStateChanged(this.getState());
  }
}
