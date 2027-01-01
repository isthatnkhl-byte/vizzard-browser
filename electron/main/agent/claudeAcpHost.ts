import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AiEffortLevel, CliAgentProviderKind } from "../../../shared/types";
import type { AgentToolDefinition, ModelStreamEvent, ModelStreamUsage } from "../ports";
import { toModelRequestError } from "./failureTaxonomy";
import { AGENT_TOOL_DEFINITIONS } from "./toolExecutor";
import { AgyAcpClient, type AgyAcpPromptBlock } from "./agyAcpClient";

const CLI_STREAM_SILENCE_MS = 2 * 60_000;
const PERSISTENT_CLI_IDLE_TTL_MS = 5 * 60_000;
const PERSISTENT_CLI_MAX_SESSIONS = 4;

interface PersistentAcpSession {
  key: string;
  signature: string;
  client: AgyAcpClient;
  prefixHashes: string[];
  lastDynamicSuffixHash: string;
  busy: boolean;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const PERSISTENT_ACP_SESSIONS = new Map<string, PersistentAcpSession>();

function disposeAcpSession(session: PersistentAcpSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  if (PERSISTENT_ACP_SESSIONS.get(session.key) === session) {
    PERSISTENT_ACP_SESSIONS.delete(session.key);
  }
  session.client.close();
}

function armAcpSessionIdleTimer(session: PersistentAcpSession): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    if (!session.busy) disposeAcpSession(session);
  }, PERSISTENT_CLI_IDLE_TTL_MS);
  session.idleTimer.unref?.();
}

export interface PersistentCliTurnOptions {
  sessionKey: string;
  systemSignature: string;
  dynamicSuffix?: string;
  serializedTurns: Array<{
    role: string;
    text: string;
    images?: Array<{ data: string; mimeType: string }>;
  }>;
}

export interface ClaudeAcpMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ClaudeAcpRunOptions {
  agentProvider?: CliAgentProviderKind | string;
  executablePath?: string;
  model?: string;
  effort?: AiEffortLevel;
  prompt: string;
  images?: Array<{ data: string; mimeType: string }>;
  apiKey?: string;
  signal?: AbortSignal;
  tools?: AgentToolDefinition[];
  mcpServer?: ClaudeAcpMcpServerConfig;
  mcpConfigPath?: string;
  streamEvents?: boolean;
  silenceTimeoutMs?: number;
  persistent?: PersistentCliTurnOptions;
  onDelta?: (textDelta: string) => void;
  onUsage?: (usage: ModelStreamUsage) => void;
}

export interface CliAgentPreset {
  readonly id: CliAgentProviderKind;
  readonly label: string;
  readonly defaultExecutable: string;
  readonly defaultModel: string;
  readonly apiKeyEnvVar?: string;
  readonly supportsPersistentStreamJson?: boolean;
  buildArgs(opts: ClaudeAcpRunOptions): string[];
  formatStdinInput?(prompt: string, opts: ClaudeAcpRunOptions): string;
}

const VALID_CLI_EFFORT: Record<string, string | undefined> = {
  off: undefined,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * Parameterized registry of supported local CLI agent bots,
 * invoked non-interactively with prompts piped over stdin.
 */
export const CLI_AGENT_PRESETS: Record<CliAgentProviderKind, CliAgentPreset> = {
  "antigravity-cli": {
    id: "antigravity-cli",
    label: "Antigravity CLI (agy)",
    defaultExecutable: "agy",
    defaultModel: "gemini-2.5-pro",
    apiKeyEnvVar: "GEMINI_API_KEY",
    supportsPersistentStreamJson: true,
    buildArgs(opts) {
      const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
      const modelId = opts.model?.trim();
      if (modelId) {
        args.push("--model", modelId);
      }
      const hasSuffixEffort = Boolean(modelId && /-(low|medium|high|xhigh)$/i.test(modelId));
      const mappedEffort =
        !hasSuffixEffort && opts.effort ? VALID_CLI_EFFORT[opts.effort] : undefined;
      if (mappedEffort) {
        args.push("--effort", mappedEffort);
      }
      if (opts.mcpConfigPath?.trim()) {
        args.push("--settings", opts.mcpConfigPath.trim());
      }
      args.push("--disable-slash-commands");
      args.push("-p=");
      return args;
    },
    formatStdinInput(prompt) {
      return `${JSON.stringify({
        event: "user",
        message: { role: "user", content: prompt },
      })}\n`;
    },
  },
  "claude-acp": {
    id: "claude-acp",
    label: "Claude Code CLI (claude)",
    defaultExecutable: "claude",
    defaultModel: "claude-sonnet-4-5",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    buildArgs(opts) {
      const tools = opts.tools ?? AGENT_TOOL_DEFINITIONS;
      const args: string[] = [];
      if (opts.streamEvents) {
        args.push("--output-format", "stream-json", "--verbose");
      } else {
        args.push("--output-format", "text");
      }
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      if (opts.mcpConfigPath?.trim()) {
        args.push("--mcp-config", opts.mcpConfigPath.trim());
      } else if (opts.mcpServer) {
        args.push(
          "--mcp-config",
          JSON.stringify({
            mcpServers: {
              vizzard: opts.mcpServer,
            },
          }),
        );
      }
      if (tools.length > 0 && (opts.mcpServer || opts.mcpConfigPath)) {
        args.push(
          "--allowedTools",
          tools.map((t) => `mcp__vizzard__${t.name}`).join(","),
        );
      }
      args.push("-p");
      return args;
    },
  },
  "codex-cli": {
    id: "codex-cli",
    label: "OpenAI Codex CLI (codex)",
    defaultExecutable: "codex",
    defaultModel: "gpt-5",
    apiKeyEnvVar: "OPENAI_API_KEY",
    buildArgs(opts) {
      const args = ["exec", "-s", "read-only", "-a", "never", "--skip-git-repo-check"];
      if (opts.streamEvents) {
        args.push("--json");
      }
      if (opts.model?.trim()) {
        args.push("-c", `model=${JSON.stringify(opts.model.trim())}`);
      }
      args.push("-");
      return args;
    },
  },
  "gemini-cli": {
    id: "gemini-cli",
    label: "Google Gemini CLI (gemini)",
    defaultExecutable: "gemini",
    defaultModel: "gemini-2.5-pro",
    apiKeyEnvVar: "GEMINI_API_KEY",
    buildArgs(opts) {
      const args: string[] = [];
      if (opts.streamEvents) {
        args.push("--output-format", "stream-json");
      }
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      args.push("-p=");
      return args;
    },
  },
  "opencode-cli": {
    id: "opencode-cli",
    label: "OpenCode CLI (opencode)",
    defaultExecutable: "opencode",
    defaultModel: "anthropic/claude-sonnet-4-5",
    buildArgs(opts) {
      const args = ["run"];
      if (opts.streamEvents) {
        args.push("--format", "json");
      }
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      return args;
    },
  },
  "custom-cli": {
    id: "custom-cli",
    label: "Custom Local CLI Bot",
    defaultExecutable: "",
    defaultModel: "default",
    buildArgs(opts) {
      return opts.model?.trim() && opts.model.trim() !== "default"
        ? ["--model", opts.model.trim()]
        : [];
    },
  },
};

export function isCliAgentProvider(provider: string): provider is CliAgentProviderKind {
  return Object.prototype.hasOwnProperty.call(CLI_AGENT_PRESETS, provider);
}

export function resolveCliPreset(provider?: string): CliAgentPreset {
  if (provider && isCliAgentProvider(provider)) {
    return CLI_AGENT_PRESETS[provider];
  }
  return CLI_AGENT_PRESETS["claude-acp"];
}

/**
 * Formats Vizzard's browser control tool list as an MCP tool policy & system appendix
 * so local CLI subprocesses receive explicit MCP tool schemas cleanly without shell injection.
 */
export function formatVizzardMcpToolAppendix(
  tools: readonly AgentToolDefinition[] = AGENT_TOOL_DEFINITIONS,
  serverName = "vizzard",
): string {
  const names = tools.map((t) => `mcp__${serverName}__${t.name}`).join(", ");
  return [
    `<vizzard_mcp_tools server="${serverName}">`,
    `Allowed browser tools: ${names}`,
    JSON.stringify(
      tools.map((t) => ({
        name: `mcp__${serverName}__${t.name}`,
        description: t.description,
        input_schema: t.parameters,
      })),
    ),
    `</vizzard_mcp_tools>`,
  ].join("\n");
}

/**
 * Formats Vizzard's browser control tool schemas cleanly for local CLI agent bots
 * so they invoke real Vizzard tab/browser/task tools across multi-step turns via
 * structured `vizzard_tool_call` blocks instead of claiming they lack tab access.
 */
export function formatVizzardCliToolsSection(
  tools: readonly AgentToolDefinition[] = [],
  opts?: { supportsImages?: boolean },
): string {
  if (!tools || tools.length === 0) return "";
  const compactTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  const visionRule = opts?.supportsImages
    ? "4. MULTIMODAL VISION ENABLED: You CAN see webpage screenshots natively as attached image blocks! Whenever a task or question depends on visual content (photos, people, quizzes, charts, diagrams, layouts, or unlabeled icons), call `tab_screenshot({ tabId, annotate: true })` (or inspect the auto-attached screenshot) and identify what you actually see — NEVER guess visually."
    : "4. TEXT-ONLY SCREENSHOT LIMIT: Headless CLI mode cannot view screenshot pixels (`tab_screenshot` output is stripped to a text placeholder). Do NOT waste turns calling `tab_screenshot` expecting to read images; use `tab_read`, `tab_find_by_text`, `tab_scroll_until`, `tab_scroll`, `tab_read({ selector })`, or `tab_run` instead.";
  return [
    "<vizzard_cli_tools>",
    "IMPORTANT: You are connected directly to Vizzard (a live desktop Chromium browser) and HAVE FULL LIVE CONTROL over browser tabs, pages, PDFs, DOM elements, clicks, dragging, typing, scrolling, and background tasks via ONLY the Vizzard tools listed below.",
    "RULES:",
    "1. NEVER claim you do not have browser-tab tools or cannot inspect/open/control live tabs. You DO have them here.",
    "2. STRICTLY FORBIDDEN: NEVER invoke any of your own built-in IDE/CLI/assistant tools (such as `run_command`, `view_file`, `list_dir`, `grep_search`, `find_by_name`, `write_to_file`, `read_url_content`, `search_web`, `open_browser_url`, `read_browser_page`, `browser_*`, `call_mcp_tool`, or `invoke_subagent`). Headless CLI mode auto-denies built-in tools and aborts with empty output.",
    "3. Whenever a task requires inspecting or acting on any open webpage, PDF, document, Telegram/chat message, click, drag, type, scroll, wait, or background web task, ALWAYS invoke Vizzard tools below.",
    visionRule,
    "5. FEWER TURNS & LONG PAGES: `tab_open` and `tab_navigate` return the initial snapshot automatically (`observe` defaults to `true`, pass `false` to skip), and `tab_click` defaults to `observe: \"auto\"` (brief settle wait + compact `page_diff` on navigation/DOM change). Also pass `observe: true` on `tab_type` or `tab_scroll` whenever you need to inspect immediately afterward — skip separate `tab_read` turns! Batch predictable action pairs in one `vizzard_tool_call` JSON array (e.g. `tab_type` with `humanLike: false` for fast chunked code-editor insertion + `tab_click` Submit). After Submit or SPA actions, ALWAYS pass event conditions to `tab_wait` (`text`, `selector`, or `url`, e.g. `text: \"Accepted\"`) instead of blind `waitMs` delays. Prefer `tab_read({ selector })` or `tab_read({ full: false })` when you only need a heading, form, or result banner. On long/paginated pages, prefer `tab_scroll_until({ matchText })` or a single `tab_run` loop (`page.evaluate(\"<expr>\" | () => ...)` with no VM closures and `page.click(\"<selector>\" | { role, name, text, elementId })`; never bare `document`/`window`/`fetch` globals) instead of repeating `Load More` + `tab_find_by_text`.",
    "6. To invoke one or more Vizzard tools, output a fenced block with tag `vizzard_tool_call` containing valid JSON `{ \"name\": \"<tool_name>\", \"input\": { ... } }` (or a JSON array of calls), and then STOP your message immediately so Vizzard executes them and returns `<vizzard_tool_result>` on the next turn:",
    "```vizzard_tool_call",
    '{"name": "tab_open", "input": {"url": "https://www.google.com"}}',
    "```",
    "7. Only write your final user-facing answer once no further Vizzard tool calls are needed.",
    "",
    "AVAILABLE VIZZARD TOOLS:",
    JSON.stringify(compactTools),
    "</vizzard_cli_tools>",
  ].join("\n");
}

export interface ParsedCliToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/**
 * Extracts structured Vizzard tool calls emitted by CLI agents (`vizzard_tool_call`
 * code fences, `<vizzard_tool_call>` XML blocks, or `json` blocks referencing known tools)
 * and strips those tool-call blocks cleanly from visible assistant prose.
 */
export function parseCliToolCallsFromText(
  rawText: string,
  allowedToolNames?: ReadonlySet<string>,
): { cleanText: string; toolCalls: ParsedCliToolCall[] } {
  const toolCalls: ParsedCliToolCall[] = [];
  if (!rawText) return { cleanText: "", toolCalls };

  const normalizeCallItem = (item: unknown): ParsedCliToolCall | null => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!rawName) return null;
    const isDynamicMcpTool =
      rawName.startsWith("mcp__") && Boolean(allowedToolNames?.has("external_mcp_call"));
    if (
      allowedToolNames &&
      allowedToolNames.size > 0 &&
      !allowedToolNames.has(rawName) &&
      !isDynamicMcpTool
    ) {
      return null;
    }
    const rawInput =
      obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)
        ? (obj.input as Record<string, unknown>)
        : obj.arguments && typeof obj.arguments === "object" && !Array.isArray(obj.arguments)
          ? (obj.arguments as Record<string, unknown>)
          : {};
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : `cli-tc-${crypto.randomUUID().slice(0, 8)}`;
    return { id, name: rawName, input: rawInput };
  };

  const tryParseJsonCalls = (body: string): ParsedCliToolCall[] => {
    const trimmed = body.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map(normalizeCallItem).filter((c): c is ParsedCliToolCall => Boolean(c));
      }
      const single = normalizeCallItem(parsed);
      return single ? [single] : [];
    } catch {
      const multi: ParsedCliToolCall[] = [];
      for (const line of trimmed.split(/\r?\n/)) {
        const l = line.trim();
        if (!l.startsWith("{")) continue;
        try {
          const single = normalizeCallItem(JSON.parse(l));
          if (single) multi.push(single);
        } catch {
          // Ignore malformed partial line
        }
      }
      return multi;
    }
  };

  let cleaned = rawText.replace(
    /```(?:vizzard_tool_call|vizzard-tool-call)\s*\r?\n([\s\S]*?)```/gi,
    (full, body: string) => {
      const calls = tryParseJsonCalls(body);
      if (calls.length > 0) {
        toolCalls.push(...calls);
        return "";
      }
      return full;
    },
  );

  // Fallback for an unclosed trailing ```vizzard_tool_call fence when the model stops right after `]` / `}`
  cleaned = cleaned.replace(
    /```(?:vizzard_tool_call|vizzard-tool-call)\s*\r?\n([\s\S]+)$/i,
    (full, body: string) => {
      const calls = tryParseJsonCalls(body);
      if (calls.length > 0) {
        toolCalls.push(...calls);
        return "";
      }
      return full;
    },
  );

  cleaned = cleaned.replace(
    /<vizzard_tool_call>([\s\S]*?)<\/vizzard_tool_call>/gi,
    (full, body: string) => {
      const calls = tryParseJsonCalls(body);
      if (calls.length > 0) {
        toolCalls.push(...calls);
        return "";
      }
      return full;
    },
  );

  // Never parse generic ```json fences as tool calls (untrusted webpage snippets often contain JSON).
  return {
    cleanText: cleaned.replace(/\n{3,}/g, "\n\n").trim(),
    toolCalls,
  };
}

/**
 * Normalizes NDJSON/JSONL output lines across Antigravity (`agy`), Claude Code,
 * Codex CLI, Gemini CLI, and OpenCode CLI into incremental text deltas or final results.
 */
export function extractCliStreamEvent(line: string): {
  delta?: string;
  finalResult?: string;
  error?: string;
  deniedActions?: string[];
  toolError?: { toolName?: string; message?: string };
  usage?: ModelStreamUsage;
} {
  const trimmed = line.trim();
  if (!trimmed) return {};
  try {
    const ev = JSON.parse(trimmed) as {
      type?: string;
      role?: string;
      name?: unknown;
      input?: unknown;
      arguments?: unknown;
      content?: unknown;
      text?: unknown;
      delta?: unknown;
      result?: unknown;
      event?: string | { delta?: { type?: string; text?: string } };
      step_update?: {
        step_type?: string;
        state?: string;
        tool_name?: string;
        text_delta?: unknown;
        tool_info?: {
          name?: string;
          error?: { type?: string; message?: string };
        };
      };
      item?: { type?: string; text?: unknown; content?: Array<{ text?: string }> };
      part?: { type?: string; text?: unknown };
    };

    // -1) Preserve single-line JSON tool-call payloads inside ```vizzard_tool_call blocks
    if (
      typeof ev.name === "string" &&
      ev.name.trim().length > 0 &&
      (ev.input !== undefined || ev.arguments !== undefined) &&
      !ev.event &&
      !ev.type
    ) {
      return { delta: `${line}\n` };
    }

    // 0) Antigravity CLI (`agy --output-format stream-json`) envelope
    if (typeof ev.event === "string") {
      if (ev.event === "step_update") {
        if (
          ev.step_update?.step_type === "agent_response" &&
          typeof ev.step_update.text_delta === "string" &&
          ev.step_update.text_delta.length > 0
        ) {
          return { delta: ev.step_update.text_delta };
        }
        const rawUpdate = ev.step_update as
          | { step_type?: string; text?: unknown; content?: unknown }
          | undefined;
        if (rawUpdate?.step_type === "agent_response") {
          const full =
            typeof rawUpdate.text === "string"
              ? rawUpdate.text
              : typeof rawUpdate.content === "string"
                ? rawUpdate.content
                : "";
          if (full) return { finalResult: full };
        }
        if (
          ev.step_update?.step_type === "tool" &&
          (ev.step_update.state === "ERROR" || ev.step_update.tool_info?.error)
        ) {
          const toolName =
            typeof ev.step_update.tool_name === "string" && ev.step_update.tool_name
              ? ev.step_update.tool_name
              : typeof ev.step_update.tool_info?.name === "string"
                ? ev.step_update.tool_info.name
                : undefined;
          const message =
            typeof ev.step_update.tool_info?.error?.message === "string"
              ? ev.step_update.tool_info.error.message
              : undefined;
          if (toolName || message) {
            return { toolError: { toolName, message } };
          }
        }
        return {};
      }
      if (ev.event === "result" && ev.result && typeof ev.result === "object") {
        const resObj = ev.result as {
          status?: string;
          response?: unknown;
          error?: unknown;
          denied_actions?: Array<{ action?: unknown; display_name?: unknown }>;
          usage?: {
            input_tokens?: unknown;
            output_tokens?: unknown;
            cache_read_tokens?: unknown;
            total_tokens?: unknown;
          };
        };
        const usage =
          resObj.usage && typeof resObj.usage === "object"
            ? {
                inputTokens: Number(resObj.usage.input_tokens ?? 0) || 0,
                outputTokens: Number(resObj.usage.output_tokens ?? 0) || 0,
                ...(typeof resObj.usage.cache_read_tokens === "number"
                  ? { cacheReadTokens: resObj.usage.cache_read_tokens }
                  : {}),
                ...(typeof resObj.usage.total_tokens === "number"
                  ? { totalTokens: resObj.usage.total_tokens }
                  : {}),
              }
            : undefined;
        const deniedActions = Array.isArray(resObj.denied_actions)
          ? resObj.denied_actions
              .map((d) =>
                typeof d?.display_name === "string" && d.display_name.trim()
                  ? d.display_name.trim()
                  : typeof d?.action === "string" && d.action.trim()
                    ? d.action.trim()
                    : "",
              )
              .filter(Boolean)
          : [];
        if (resObj.status === "ERROR" && typeof resObj.error === "string" && resObj.error) {
          return {
            error: resObj.error,
            ...(usage ? { usage } : {}),
            ...(deniedActions.length > 0 ? { deniedActions } : {}),
          };
        }
        if (typeof resObj.response === "string") {
          return {
            finalResult: resObj.response,
            ...(usage ? { usage } : {}),
            ...(deniedActions.length > 0 ? { deniedActions } : {}),
          };
        }
        return {
          ...(usage ? { usage } : {}),
          ...(deniedActions.length > 0 ? { deniedActions } : {}),
        };
      }
      if (ev.event === "init") {
        return {};
      }
    }

    // 1) Claude CLI / nested Anthropic-style delta
    if (
      ev.event &&
      typeof ev.event === "object" &&
      ev.event.delta?.type === "text_delta" &&
      typeof ev.event.delta.text === "string"
    ) {
      return { delta: ev.event.delta.text };
    }
    if (typeof ev.delta === "string" && ev.delta) {
      return { delta: ev.delta };
    }

    // 2) Gemini CLI / Antigravity `type: "message"`
    if (ev.type === "message" && ev.role === "assistant" && typeof ev.content === "string") {
      return { delta: ev.content };
    }

    // 3) Codex CLI `item.completed` / `item.updated`
    if (
      (ev.type === "item.completed" || ev.type === "item.updated") &&
      ev.item &&
      typeof ev.item.text === "string"
    ) {
      return { finalResult: ev.item.text };
    }

    // 4) OpenCode CLI `type: "text"`
    if (ev.type === "text" && ev.part && typeof ev.part.text === "string") {
      return { delta: ev.part.text };
    }
    if (typeof ev.text === "string" && ev.text && ev.type !== "user") {
      return { delta: ev.text };
    }

    // 5) Final result envelope
    if (ev.type === "result" && typeof ev.result === "string") {
      return { finalResult: ev.result };
    }

    return {};
  } catch {
    // Plain-text streaming line (e.g. custom CLI bots without JSONL mode)
    return { delta: `${line}\n` };
  }
}

type AttemptOutcome =
  | { kind: "ok"; text: string; usage?: ModelStreamUsage }
  | { kind: "retry_effort"; reason: string }
  | { kind: "retry_denied"; reason: string; deniedList: string }
  | { kind: "error"; error: Error; emittedAnyDelta?: boolean };

interface PersistentTurnState {
  streamEvents: boolean;
  onDelta?: (delta: string) => void;
  onUsage?: (usage: ModelStreamUsage) => void;
  streamedText: string;
  finalResultText: string;
  streamResultError: string;
  deniedTools: Set<string>;
  lastToolError: string;
  lastUsage?: ModelStreamUsage;
  silenceTimedOut: boolean;
  silenceTimer?: ReturnType<typeof setTimeout>;
  timeoutMs: number;
  allowEffortRetry: boolean;
  allowDeniedRetry: boolean;
  effort?: AiEffortLevel;
  secrets: string[];
  presetLabel: string;
  presetId: CliAgentProviderKind;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (outcome: AttemptOutcome) => void;
  reject: (err: unknown) => void;
  settled: boolean;
  nextPrefixHashes: string[];
  nextDynamicSuffixHash: string;
  emittedAnyDelta: boolean;
}

const MAX_CLI_STDERR_CHARS = 64 * 1024;
const MAX_CLI_STDOUT_CHARS = 2 * 1024 * 1024;
const MAX_CLI_LINE_BUF_CHARS = 4 * 1024 * 1024;

function appendBoundedTail(current: string, chunk: string, maxChars: number): string {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
}

interface PersistentCliSession {
  key: string;
  configSignature: string;
  signature: string;
  child: ChildProcessWithoutNullStreams;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  lineBuf: string;
  stderr: string;
  alive: boolean;
  busy: boolean;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  prefixHashes: string[];
  lastDynamicSuffixHash: string;
  pending: PersistentTurnState | null;
}

const PERSISTENT_CLI_SESSIONS = new Map<string, PersistentCliSession>();
let STANDBY_CLI_SESSION: PersistentCliSession | null = null;
const STANDBY_CLI_SESSION_KEY = "__vz_standby__";

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function computePersistentConfigSignature(
  preset: CliAgentPreset,
  exe: string,
  opts: Omit<ClaudeAcpRunOptions, "prompt">,
): string {
  return sha256Hex(
    JSON.stringify([
      preset.id,
      exe,
      opts.model?.trim() || "",
      opts.effort || "off",
      opts.apiKey?.trim() ? sha256Hex(opts.apiKey.trim()) : "",
      opts.mcpConfigPath?.trim() || "",
      opts.mcpServer ? JSON.stringify(opts.mcpServer) : "",
    ]),
  );
}

function computePersistentSignature(
  configSignature: string,
  opts: ClaudeAcpRunOptions,
): string {
  const toolNames = (opts.tools ?? []).map((t) => t.name).sort().join(",");
  return sha256Hex(
    JSON.stringify([
      configSignature,
      toolNames,
      opts.persistent?.systemSignature || "",
    ]),
  );
}

export function resolveCliSpawnCommand(
  exe: string,
  args: string[],
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform !== "win32") {
    return { file: exe, args };
  }
  const trimmed = exe.trim();
  const hasSep = /[\\/]/.test(trimmed);
  let resolved = trimmed;
  if (!hasSep) {
    const extList = path.extname(trimmed) ? [""] : [".exe", ".com", ".cmd", ".bat"];
    const dirs = (process.env.PATH || process.env.Path || "")
      .split(path.delimiter)
      .map((d) => d.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
    if (trimmed.toLowerCase() === "agy" && process.env.LOCALAPPDATA) {
      dirs.unshift(path.join(process.env.LOCALAPPDATA, "agy", "bin"));
    }
    outer: for (const dir of dirs) {
      for (const ext of extList) {
        const candidate = path.join(dir, `${trimmed}${ext}`);
        try {
          if (fs.statSync(candidate).isFile()) {
            resolved = candidate;
            break outer;
          }
        } catch {
          // Continue searching PATH
        }
      }
    }
  }
  const lower = resolved.toLowerCase();
  const cmdName = path.win32.basename(resolved);
  const withoutAds = lower.replace(/^[a-z]:/, "").split(":")[0]!.replace(/[. ]+$/, "");
  if (withoutAds.endsWith(".cmd") || withoutAds.endsWith(".bat")) {
    if (/[. ]$/.test(cmdName) || resolved.replace(/^[A-Za-z]:/, "").includes(":")) {
      throw new Error("Blocked trailing-dot or ADS path in Windows .cmd/.bat CLI executable.");
    }
    for (const part of [resolved, ...args]) {
      if (/["&|<>^()%!\r\n\0]/.test(part)) {
        throw new Error("Blocked unsafe metacharacter in Windows .cmd/.bat CLI argument.");
      }
    }
    const quoteCmd = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = [quoteCmd(resolved), ...args.map(quoteCmd)].join(" ");
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { file: resolved, args };
}

function buildMinimalCliEnv(apiKeyEnvVar?: string, apiKey?: string): NodeJS.ProcessEnv {
  const allow = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "LANG",
    "LC_ALL",
    "TERM",
    "NO_COLOR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of allow) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  if (apiKey?.trim() && apiKeyEnvVar) {
    env[apiKeyEnvVar] = apiKey.trim();
  }
  return env;
}
function killCliProcess(child: ChildProcessWithoutNullStreams, graceful: boolean): void {
  const safeDirectKill = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // Ignore kill error on already exited child
      }
    }
  };
  if (graceful) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin.end();
    } catch {
      // Ignore already closed stdin
    }
    const forceTimer = setTimeout(() => {
      killCliProcess(child, false);
    }, 1_200);
    child.once("exit", () => clearTimeout(forceTimer));
    forceTimer.unref?.();
    return;
  }
  try {
    child.stdin.destroy();
  } catch {
    // Ignore
  }
  if (
    process.platform === "win32" &&
    typeof child.pid === "number" &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    try {
      // Wait for taskkill /T to walk the process tree before falling back to direct child.kill().
      execFile("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true }, () => {
        safeDirectKill();
      });
      return;
    } catch {
      // Fallback to direct kill below if taskkill fails to launch
    }
  }
  safeDirectKill();
}

function clearPersistentTurnTimers(turn: PersistentTurnState): void {
  if (turn.silenceTimer) {
    clearTimeout(turn.silenceTimer);
    turn.silenceTimer = undefined;
  }
  if (turn.onAbort) {
    turn.signal?.removeEventListener("abort", turn.onAbort);
    turn.onAbort = undefined;
  }
}

function disposeSessionRecord(session: PersistentCliSession, graceful = true): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  if (PERSISTENT_CLI_SESSIONS.get(session.key) === session) {
    PERSISTENT_CLI_SESSIONS.delete(session.key);
  }
  if (STANDBY_CLI_SESSION === session) {
    STANDBY_CLI_SESSION = null;
  }
  if (!session.alive) return;
  session.alive = false;
  if (session.pending && !session.pending.settled) {
    const turn = session.pending;
    session.pending = null;
    turn.settled = true;
    clearPersistentTurnTimers(turn);
    turn.resolve({
      kind: "error",
      emittedAnyDelta: turn.emittedAnyDelta,
      error: toModelRequestError(
        `${turn.presetLabel} session was closed before completing the turn.`,
        false,
        turn.secrets,
      ),
    });
  }
  killCliProcess(session.child, graceful);
}

function armSessionIdleTimer(session: PersistentCliSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  if (!session.alive || session.busy) return;
  session.idleTimer = setTimeout(() => {
    disposeSessionRecord(session, true);
  }, PERSISTENT_CLI_IDLE_TTL_MS);
  session.idleTimer.unref?.();
}

function evictOverflowSessions(): void {
  while (PERSISTENT_CLI_SESSIONS.size >= PERSISTENT_CLI_MAX_SESSIONS) {
    let oldest: PersistentCliSession | null = null;
    for (const s of PERSISTENT_CLI_SESSIONS.values()) {
      if (s.busy) continue;
      if (!oldest || s.lastUsedAt < oldest.lastUsedAt) oldest = s;
    }
    if (!oldest) break;
    disposeSessionRecord(oldest, true);
  }
}

export function disposePersistentCliSession(sessionKey: string): void {
  if (!sessionKey) return;
  const session = PERSISTENT_CLI_SESSIONS.get(sessionKey);
  if (session) disposeSessionRecord(session, true);
}

export function disposeStandbyCliSession(): void {
  if (STANDBY_CLI_SESSION) {
    disposeSessionRecord(STANDBY_CLI_SESSION, false);
  }
}

export function disposeAllPersistentCliSessions(): void {
  disposeStandbyCliSession();
  for (const session of [...PERSISTENT_CLI_SESSIONS.values()]) {
    disposeSessionRecord(session, false);
  }
}

export function getPersistentCliSessionCount(): number {
  return PERSISTENT_CLI_SESSIONS.size;
}

export function hasStandbyCliSession(): boolean {
  return Boolean(STANDBY_CLI_SESSION?.alive && !STANDBY_CLI_SESSION.busy);
}

/**
 * Pre-spawns a single standby CLI subprocess (e.g. `agy.exe --input-format stream-json`)
 * so its ~6s init completes before the user submits Turn 1 of a new chat.
 * Note: `agy.exe --server` rejects headless `stream-json` mode, so standby pre-warming
 * is the supported way to eliminate Turn 1 cold startup.
 */
export function prewarmPersistentCliSession(
  opts: Omit<ClaudeAcpRunOptions, "prompt" | "persistent">,
): boolean {
  const preset = resolveCliPreset(opts.agentProvider);
  if (!preset.supportsPersistentStreamJson || !preset.formatStdinInput) {
    disposeStandbyCliSession();
    return false;
  }
  const host = new ClaudeAcpHost();
  let exe: string;
  try {
    exe = host.resolveExecutable({ ...opts, prompt: "" });
  } catch {
    return false;
  }
  const configSignature = computePersistentConfigSignature(preset, exe, opts);
  if (
    STANDBY_CLI_SESSION &&
    STANDBY_CLI_SESSION.alive &&
    !STANDBY_CLI_SESSION.busy &&
    STANDBY_CLI_SESSION.configSignature === configSignature
  ) {
    armSessionIdleTimer(STANDBY_CLI_SESSION);
    return false;
  }
  disposeStandbyCliSession();
  const standby = host.spawnPersistentSessionRecord(
    preset,
    exe,
    { ...opts, prompt: "" },
    STANDBY_CLI_SESSION_KEY,
    configSignature,
    configSignature,
    true,
  );
  STANDBY_CLI_SESSION = standby;
  armSessionIdleTimer(standby);
  return true;
}

function buildOutcomeFromTurn(
  turn: PersistentTurnState,
  stderrText: string,
  exitCode: number | null,
): AttemptOutcome {
  if (turn.silenceTimedOut) {
    return {
      kind: "error",
      emittedAnyDelta: turn.emittedAnyDelta,
      error: toModelRequestError(
        `${turn.presetLabel} stopped responding for ${turn.timeoutMs / 1000} seconds, so the request timed out. [request phase: stream]`,
        false,
        turn.secrets,
      ),
    };
  }
  const rawErr = turn.streamResultError || stderrText.trim();
  const isCleanTurn = exitCode === null ? !turn.streamResultError : exitCode === 0 && !turn.streamResultError;
  if (isCleanTurn) {
    const text =
      turn.finalResultText && turn.finalResultText.length > turn.streamedText.length
        ? turn.finalResultText
        : turn.streamedText || turn.finalResultText;
    if (text.trim()) {
      return { kind: "ok", text, ...(turn.lastUsage ? { usage: turn.lastUsage } : {}) };
    }
    if (turn.allowDeniedRetry && turn.deniedTools.size > 0) {
      return {
        kind: "retry_denied",
        reason: turn.lastToolError || "Built-in CLI tools were auto-denied in headless mode.",
        deniedList: [...turn.deniedTools].join(", "),
      };
    }
    const deniedNote =
      turn.deniedTools.size > 0
        ? ` Headless mode auto-denied built-in CLI tool(s): ${[...turn.deniedTools].join(", ")}.`
        : "";
    const toolErrNote = turn.lastToolError ? ` Detail: ${turn.lastToolError}` : "";
    const stderrDetail = stderrText.trim() ? ` Stderr: ${stderrText.trim().slice(0, 240)}` : "";
    const message = deniedNote
      ? `${turn.presetLabel} returned an empty response.${deniedNote}${toolErrNote}`
      : `${turn.presetLabel} returned an empty response.${stderrDetail}`;
    return {
      kind: "error",
      emittedAnyDelta: turn.emittedAnyDelta,
      error: toModelRequestError(message, false, turn.secrets),
    };
  }
  if (
    turn.allowEffortRetry &&
    turn.presetId === "antigravity-cli" &&
    turn.effort &&
    turn.effort !== "off" &&
    /--effort is not supported|invalid model selection.*--effort/i.test(rawErr)
  ) {
    return { kind: "retry_effort", reason: rawErr };
  }
  return {
    kind: "error",
    emittedAnyDelta: turn.emittedAnyDelta,
    error: toModelRequestError(
      rawErr || `${turn.presetLabel} exited with code ${exitCode}`,
      false,
      turn.secrets,
    ),
  };
}

/**
 * Local CLI Agent Host (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Custom CLI):
 * Pipes prompts safely over stdin instead of CLI args so untrusted web content can never
 * trigger Windows cmd.exe metacharacter injection, and normalizes all CLI output streams.
 * Supports persistent multi-turn `stream-json` sessions for CLIs that opt in (e.g. `agy`).
 */
export class ClaudeAcpHost {
  buildCliArgs(opts: ClaudeAcpRunOptions): string[] {
    return resolveCliPreset(opts.agentProvider).buildArgs(opts);
  }

  resolveExecutable(opts: ClaudeAcpRunOptions): string {
    const preset = resolveCliPreset(opts.agentProvider);
    const exe = (opts.executablePath || "").trim() || preset.defaultExecutable;
    if (!exe) {
      throw new Error(
        `No CLI executable path configured for "${preset.label}". Set it in Settings.`,
      );
    }
    if (/[&|<>^;\r\n\0]/.test(exe)) {
      throw new Error(
        preset.id === "claude-acp"
          ? "Invalid Claude CLI executable path."
          : `Invalid CLI executable path for ${preset.label}.`,
      );
    }
    return exe;
  }

  spawnPersistentSessionRecord(
    preset: CliAgentPreset,
    exe: string,
    opts: ClaudeAcpRunOptions,
    key: string,
    configSignature: string,
    signature: string,
    isStandby = false,
  ): PersistentCliSession {
    if (!isStandby) {
      evictOverflowSessions();
    }
    const args = this.buildCliArgs(opts);
    const env = buildMinimalCliEnv(preset.apiKeyEnvVar, opts.apiKey);
    const cmd = resolveCliSpawnCommand(exe, args);
    const child = spawn(cmd.file, cmd.args, {
      env,
      shell: false,
      ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const session: PersistentCliSession = {
      key,
      configSignature,
      signature,
      child,
      stdoutDecoder: new StringDecoder("utf8"),
      stderrDecoder: new StringDecoder("utf8"),
      lineBuf: "",
      stderr: "",
      alive: true,
      busy: false,
      lastUsedAt: Date.now(),
      prefixHashes: [],
      lastDynamicSuffixHash: "",
      pending: null,
    };

    const armTurnSilence = (turn: PersistentTurnState) => {
      if (turn.silenceTimer) clearTimeout(turn.silenceTimer);
      turn.silenceTimer = setTimeout(() => {
        turn.silenceTimedOut = true;
        disposeSessionRecord(session, false);
      }, turn.timeoutMs);
      turn.silenceTimer.unref?.();
    };

    const handleLine = (line: string) => {
      const turn = session.pending;
      if (!turn || turn.settled || !line.trim()) return;
      const parsed = extractCliStreamEvent(line);
      if (parsed.error) turn.streamResultError = parsed.error;
      if (parsed.usage) {
        turn.lastUsage = parsed.usage;
        turn.onUsage?.(parsed.usage);
      }
      if (parsed.deniedActions) {
        for (const a of parsed.deniedActions) turn.deniedTools.add(a);
      }
      if (parsed.toolError) {
        if (parsed.toolError.toolName) turn.deniedTools.add(parsed.toolError.toolName);
        if (parsed.toolError.message) turn.lastToolError = parsed.toolError.message;
      }
      if (parsed.delta) {
        turn.streamedText += parsed.delta;
        turn.emittedAnyDelta = true;
        if (turn.streamEvents) turn.onDelta?.(parsed.delta);
      } else if (parsed.finalResult) {
        turn.finalResultText = parsed.finalResult;
        if (turn.streamEvents && parsed.finalResult.length > turn.streamedText.length) {
          if (!turn.streamedText) {
            turn.streamedText = parsed.finalResult;
            turn.emittedAnyDelta = true;
            turn.onDelta?.(parsed.finalResult);
          } else if (parsed.finalResult.startsWith(turn.streamedText)) {
            const tail = parsed.finalResult.slice(turn.streamedText.length);
            turn.streamedText = parsed.finalResult;
            if (tail) {
              turn.emittedAnyDelta = true;
              turn.onDelta?.(tail);
            }
          }
        }
      }
      let turnCompleted = false;
      try {
        const rawEv = JSON.parse(line) as { event?: unknown; result?: unknown };
        turnCompleted = rawEv?.event === "result" && Boolean(rawEv?.result && typeof rawEv.result === "object");
      } catch {
        turnCompleted = false;
      }
      if (turnCompleted) {
        session.pending = null;
        session.busy = false;
        session.lastUsedAt = Date.now();
        turn.settled = true;
        clearPersistentTurnTimers(turn);
        const outcome = buildOutcomeFromTurn(turn, session.stderr, null);
        session.stderr = "";
        if (outcome.kind === "ok") {
          session.prefixHashes = turn.nextPrefixHashes;
          session.lastDynamicSuffixHash = turn.nextDynamicSuffixHash;
          armSessionIdleTimer(session);
        } else {
          disposeSessionRecord(session, true);
        }
        turn.resolve(outcome);
      }
    };

    child.stdout.on("data", (d: Buffer | string) => {
      if (session.pending && !session.pending.settled) {
        armTurnSilence(session.pending);
      }
      const chunk = typeof d === "string" ? d : session.stdoutDecoder.write(d);
      session.lineBuf += chunk;
      const lines = session.lineBuf.split(/\r?\n/);
      session.lineBuf = lines.pop() ?? "";
      if (session.lineBuf.length > MAX_CLI_LINE_BUF_CHARS) {
        session.lineBuf = session.lineBuf.slice(session.lineBuf.length - MAX_CLI_LINE_BUF_CHARS);
      }
      for (const line of lines) {
        handleLine(line);
      }
    });

    child.stderr.on("data", (d: Buffer | string) => {
      if (session.pending && !session.pending.settled) {
        armTurnSilence(session.pending);
      }
      const chunk = typeof d === "string" ? d : session.stderrDecoder.write(d);
      session.stderr = appendBoundedTail(session.stderr, chunk, MAX_CLI_STDERR_CHARS);
    });

    child.on("error", (err) => {
      session.alive = false;
      if (PERSISTENT_CLI_SESSIONS.get(session.key) === session) {
        PERSISTENT_CLI_SESSIONS.delete(session.key);
      }
      if (STANDBY_CLI_SESSION === session) {
        STANDBY_CLI_SESSION = null;
      }
      const turn = session.pending;
      if (turn && !turn.settled) {
        session.pending = null;
        session.busy = false;
        turn.settled = true;
        clearPersistentTurnTimers(turn);
        turn.resolve({
          kind: "error",
          emittedAnyDelta: turn.emittedAnyDelta,
          error: toModelRequestError(
            `Could not launch ${preset.label} (${exe}): ${err.message}. Verify executable path in Settings.`,
            false,
            turn.secrets,
          ),
        });
      }
    });

    child.on("close", (code) => {
      const stdoutTail = session.stdoutDecoder.end();
      const stderrTail = session.stderrDecoder.end();
      if (stdoutTail) {
        session.lineBuf = appendBoundedTail(session.lineBuf, stdoutTail, MAX_CLI_LINE_BUF_CHARS);
      }
      if (stderrTail) {
        session.stderr = appendBoundedTail(session.stderr, stderrTail, MAX_CLI_STDERR_CHARS);
      }
      if (session.lineBuf.trim()) {
        handleLine(session.lineBuf);
        session.lineBuf = "";
      }
      session.alive = false;
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      if (PERSISTENT_CLI_SESSIONS.get(session.key) === session) {
        PERSISTENT_CLI_SESSIONS.delete(session.key);
      }
      if (STANDBY_CLI_SESSION === session) {
        STANDBY_CLI_SESSION = null;
      }
      const turn = session.pending;
      if (turn && !turn.settled) {
        session.pending = null;
        session.busy = false;
        turn.settled = true;
        clearPersistentTurnTimers(turn);
        turn.resolve(buildOutcomeFromTurn(turn, session.stderr, code));
      }
    });

    if (!isStandby) {
      PERSISTENT_CLI_SESSIONS.set(session.key, session);
    }
    return session;
  }

  private async runAgyAcpTurn(
    preset: CliAgentPreset,
    exe: string,
    opts: ClaudeAcpRunOptions,
    fullPrompt: string,
  ): Promise<AttemptOutcome> {
    if (opts.signal?.aborted) {
      throw new DOMException(`${preset.label} run aborted`, "AbortError");
    }
    const secrets = opts.apiKey ? [opts.apiKey] : [];
    const persistent = opts.persistent;
    const sessionKey = persistent?.sessionKey || `acp-oneshot-${crypto.randomUUID()}`;
    const configSignature = computePersistentConfigSignature(preset, exe, opts);
    const signature = persistent
      ? computePersistentSignature(configSignature, opts)
      : configSignature;
    const turnHashes = persistent
      ? persistent.serializedTurns.map((t) =>
          sha256Hex(`${t.role}:${t.text}:${t.images?.length ?? 0}`),
        )
      : [];
    const dynamicSuffix = (persistent?.dynamicSuffix || "").trim();
    const dynamicSuffixHash = sha256Hex(dynamicSuffix);

    const existing = persistent ? PERSISTENT_ACP_SESSIONS.get(sessionKey) : undefined;
    let canReuse = false;
    let deltaText = "";
    let deltaImages: Array<{ data: string; mimeType: string }> = [];

    if (
      existing &&
      existing.client.isAlive() &&
      !existing.busy &&
      existing.signature === signature &&
      turnHashes.length > existing.prefixHashes.length &&
      existing.prefixHashes.every((h, idx) => turnHashes[idx] === h)
    ) {
      const freshTurns = persistent!.serializedTurns
        .slice(existing.prefixHashes.length)
        .filter((t) => t.role !== "assistant" && (t.text.trim().length > 0 || (t.images?.length ?? 0) > 0));
      if (freshTurns.length > 0) {
        canReuse = true;
        const parts: string[] = [];
        if (dynamicSuffix && dynamicSuffixHash !== existing.lastDynamicSuffixHash) {
          parts.push(`[Updated browser context]\n${dynamicSuffix}`);
        }
        for (const ft of freshTurns) {
          if (ft.text.trim()) parts.push(ft.text);
          if (ft.images?.length) deltaImages.push(...ft.images);
        }
        deltaText = parts.join("\n\n");
      }
    }

    let session: PersistentAcpSession;
    if (canReuse && existing) {
      session = existing;
    } else {
      if (existing) disposeAcpSession(existing);
      while (PERSISTENT_ACP_SESSIONS.size >= PERSISTENT_CLI_MAX_SESSIONS) {
        let oldest: PersistentAcpSession | null = null;
        for (const s of PERSISTENT_ACP_SESSIONS.values()) {
          if (!s.busy && (!oldest || s.lastUsedAt < oldest.lastUsedAt)) oldest = s;
        }
        if (!oldest) break;
        disposeAcpSession(oldest);
      }
      const client = new AgyAcpClient({ executablePath: exe });
      await client.startSession([], { model: opts.model, effort: opts.effort });
      session = {
        key: sessionKey,
        signature,
        client,
        prefixHashes: [],
        lastDynamicSuffixHash: "",
        busy: false,
        lastUsedAt: Date.now(),
      };
      if (persistent) {
        PERSISTENT_ACP_SESSIONS.set(sessionKey, session);
      }
    }

    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    session.busy = true;
    session.lastUsedAt = Date.now();

    const blocks: AgyAcpPromptBlock[] = [];
    const textBody = canReuse ? deltaText : fullPrompt;
    blocks.push({ type: "text", text: textBody });
    const imagesToSend = canReuse ? deltaImages : (opts.images ?? []);
    for (const img of imagesToSend.slice(-2)) {
      if (img.data) {
        blocks.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType || "image/jpeg",
        });
      }
    }

    let emittedAnyDelta = false;
    try {
      const res = await session.client.prompt(blocks, {
        signal: opts.signal,
        onUpdate: (u) => {
          if (u.type === "text_delta" && u.textDelta) {
            emittedAnyDelta = true;
            opts.onDelta?.(u.textDelta);
          } else if (u.type === "usage" && u.usage) {
            opts.onUsage?.(u.usage);
          }
        },
      });
      if (res.usage) {
        opts.onUsage?.(res.usage);
      }
      session.busy = false;
      session.lastUsedAt = Date.now();
      if (persistent) {
        session.prefixHashes = turnHashes;
        session.lastDynamicSuffixHash = dynamicSuffixHash;
        armAcpSessionIdleTimer(session);
      } else {
        disposeAcpSession(session);
      }
      return { kind: "ok", text: res.text };
    } catch (err) {
      session.busy = false;
      disposeAcpSession(session);
      if (opts.signal?.aborted) {
        throw new DOMException(`${preset.label} run aborted`, "AbortError");
      }
      if (canReuse && !emittedAnyDelta) {
        // Warm ACP session dropped before emitting output; retry cleanly once on a fresh cold session
        return this.runAgyAcpTurn(preset, exe, opts, fullPrompt);
      }
      return {
        kind: "error",
        emittedAnyDelta,
        error: toModelRequestError(
          err instanceof Error ? err.message : String(err),
          false,
          secrets,
        ),
      };
    }
  }

  private runPersistentTurn(
    preset: CliAgentPreset,
    exe: string,
    opts: ClaudeAcpRunOptions,
    fullPrompt: string,
    allowEffortRetry: boolean,
    allowDeniedRetry: boolean,
  ): Promise<AttemptOutcome> {
    if (opts.signal?.aborted) {
      return Promise.reject(new DOMException(`${preset.label} run aborted`, "AbortError"));
    }
    const persistent = opts.persistent!;
    const configSignature = computePersistentConfigSignature(preset, exe, opts);
    const signature = computePersistentSignature(configSignature, opts);
    const turnHashes = persistent.serializedTurns.map((t) => sha256Hex(`${t.role}:${t.text}`));
    const dynamicSuffix = (persistent.dynamicSuffix || "").trim();
    const dynamicSuffixHash = sha256Hex(dynamicSuffix);
    const secrets = opts.apiKey ? [opts.apiKey] : [];

    const existing = PERSISTENT_CLI_SESSIONS.get(persistent.sessionKey);
    let canReuse = false;
    let deltaPayload = "";
    if (
      existing &&
      existing.alive &&
      !existing.busy &&
      existing.signature === signature &&
      turnHashes.length > existing.prefixHashes.length &&
      existing.prefixHashes.every((h, idx) => turnHashes[idx] === h)
    ) {
      const newUserTurns = persistent.serializedTurns
        .slice(existing.prefixHashes.length)
        .filter((t) => t.role !== "assistant" && t.text.trim().length > 0)
        .map((t) => t.text);
      if (newUserTurns.length > 0) {
        canReuse = true;
        const parts: string[] = [];
        if (dynamicSuffix && dynamicSuffixHash !== existing.lastDynamicSuffixHash) {
          parts.push(`[Updated browser context]\n${dynamicSuffix}`);
        }
        parts.push(...newUserTurns);
        deltaPayload = parts.join("\n\n");
      }
    }

    let activeSession: PersistentCliSession;
    let claimedStandby = false;
    if (canReuse && existing) {
      activeSession = existing;
    } else {
      if (existing) disposeSessionRecord(existing, true);
      if (
        STANDBY_CLI_SESSION &&
        STANDBY_CLI_SESSION.alive &&
        !STANDBY_CLI_SESSION.busy &&
        STANDBY_CLI_SESSION.configSignature === configSignature
      ) {
        activeSession = STANDBY_CLI_SESSION;
        STANDBY_CLI_SESSION = null;
        if (activeSession.idleTimer) {
          clearTimeout(activeSession.idleTimer);
          activeSession.idleTimer = undefined;
        }
        evictOverflowSessions();
        activeSession.key = persistent.sessionKey;
        activeSession.signature = signature;
        activeSession.prefixHashes = [];
        activeSession.lastDynamicSuffixHash = "";
        PERSISTENT_CLI_SESSIONS.set(persistent.sessionKey, activeSession);
        claimedStandby = true;
      } else {
        activeSession = this.spawnPersistentSessionRecord(
          preset,
          exe,
          opts,
          persistent.sessionKey,
          configSignature,
          signature,
          false,
        );
      }
    }

    if (activeSession.idleTimer) {
      clearTimeout(activeSession.idleTimer);
      activeSession.idleTimer = undefined;
    }
    activeSession.busy = true;
    activeSession.lastUsedAt = Date.now();
    activeSession.stderr = "";

    const promptToSend = canReuse ? deltaPayload : fullPrompt;

    return new Promise<AttemptOutcome>((resolve, reject) => {
      const turn: PersistentTurnState = {
        streamEvents: Boolean(opts.streamEvents),
        onDelta: opts.onDelta,
        onUsage: opts.onUsage,
        streamedText: "",
        finalResultText: "",
        streamResultError: "",
        deniedTools: new Set<string>(),
        lastToolError: "",
        silenceTimedOut: false,
        timeoutMs: opts.silenceTimeoutMs ?? CLI_STREAM_SILENCE_MS,
        allowEffortRetry,
        allowDeniedRetry,
        effort: opts.effort,
        secrets,
        presetLabel: preset.label,
        presetId: preset.id,
        signal: opts.signal,
        resolve,
        reject,
        settled: false,
        nextPrefixHashes: turnHashes,
        nextDynamicSuffixHash: dynamicSuffixHash,
        emittedAnyDelta: false,
      };

      if (opts.signal?.aborted) {
        activeSession.busy = false;
        armSessionIdleTimer(activeSession);
        return reject(new DOMException(`${preset.label} run aborted`, "AbortError"));
      }
      const onAbort = () => {
        if (turn.settled) return;
        turn.settled = true;
        activeSession.pending = null;
        activeSession.busy = false;
        clearPersistentTurnTimers(turn);
        disposeSessionRecord(activeSession, false);
        reject(new DOMException(`${preset.label} run aborted`, "AbortError"));
      };
      turn.onAbort = onAbort;
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      turn.silenceTimer = setTimeout(() => {
        turn.silenceTimedOut = true;
        disposeSessionRecord(activeSession, false);
      }, turn.timeoutMs);
      turn.silenceTimer.unref?.();

      activeSession.pending = turn;

      try {
        const stdinPayload = preset.formatStdinInput
          ? preset.formatStdinInput(promptToSend, opts)
          : `${promptToSend}\n`;
        activeSession.child.stdin.write(stdinPayload);
      } catch (err) {
        if (!turn.settled) {
          turn.settled = true;
          activeSession.pending = null;
          activeSession.busy = false;
          clearPersistentTurnTimers(turn);
          disposeSessionRecord(activeSession, false);
          resolve({
            kind: "error",
            emittedAnyDelta: false,
            error: toModelRequestError(
              err instanceof Error ? err.message : String(err),
              false,
              secrets,
            ),
          });
        }
      }
    }).then((outcome) => {
      if (
        (canReuse || claimedStandby) &&
        outcome.kind === "error" &&
        !outcome.emittedAnyDelta &&
        !opts.signal?.aborted
      ) {
        // Warm/standby session dropped before emitting output; retry cleanly once on a fresh cold spawn
        return this.runPersistentTurn(preset, exe, opts, fullPrompt, allowEffortRetry, allowDeniedRetry);
      }
      return outcome;
    });
  }

  async runPrompt(opts: ClaudeAcpRunOptions): Promise<string> {
    const preset = resolveCliPreset(opts.agentProvider);
    const exe = this.resolveExecutable(opts);
    const secrets = opts.apiKey ? [opts.apiKey] : [];
    let basePrompt = opts.prompt;
    if (
      (opts.mcpServer || opts.mcpConfigPath) &&
      !basePrompt.includes("<vizzard_mcp_tools")
    ) {
      basePrompt = `${formatVizzardMcpToolAppendix(opts.tools)}\n\n${basePrompt}`;
    } else if (
      opts.tools &&
      opts.tools.length > 0 &&
      !basePrompt.includes("<vizzard_cli_tools>")
    ) {
      basePrompt = `${formatVizzardCliToolsSection(opts.tools, { supportsImages: preset.id === "antigravity-cli" })}\n\n${basePrompt}`;
    }

    const runAttempt = (
      attemptOpts: ClaudeAcpRunOptions,
      promptText: string,
      allowEffortRetry: boolean,
      allowDeniedRetry: boolean,
    ): Promise<AttemptOutcome> => {
      const isRealAgyBinary =
        !attemptOpts.executablePath || /^agy(?:\.exe)?$/i.test(path.basename(exe));
      if (preset.id === "antigravity-cli" && isRealAgyBinary) {
        return this.runAgyAcpTurn(preset, exe, attemptOpts, promptText);
      }
      if (
        attemptOpts.persistent?.sessionKey &&
        preset.supportsPersistentStreamJson &&
        preset.formatStdinInput &&
        promptText === basePrompt
      ) {
        return this.runPersistentTurn(
          preset,
          exe,
          attemptOpts,
          promptText,
          allowEffortRetry,
          allowDeniedRetry,
        );
      }
      return new Promise((resolve, reject) => {
        if (attemptOpts.signal?.aborted) {
          reject(new DOMException(`${preset.label} run aborted`, "AbortError"));
          return;
        }
        const args = this.buildCliArgs(attemptOpts);
        const env = buildMinimalCliEnv(preset.apiKeyEnvVar, attemptOpts.apiKey);
        const cmd = resolveCliSpawnCommand(exe, args);
        const child = spawn(cmd.file, cmd.args, {
          env,
          shell: false,
          ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          stdio: ["pipe", "pipe", "pipe"],
        });

        let stdout = "";
        let lineBuf = "";
        let streamedText = "";
        let finalResultText = "";
        let streamResultError = "";
        let stderr = "";
        const deniedTools = new Set<string>();
        let lastToolError = "";
        const parseNdjsonLines = Boolean(attemptOpts.streamEvents || preset.id === "antigravity-cli");
        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        let silenceTimedOut = false;
        let silenceTimer: ReturnType<typeof setTimeout> | undefined;
        const timeoutMs = attemptOpts.silenceTimeoutMs ?? CLI_STREAM_SILENCE_MS;

        const clearSilence = () => {
          if (silenceTimer) {
            clearTimeout(silenceTimer);
            silenceTimer = undefined;
          }
        };

        const armSilence = () => {
          clearSilence();
          silenceTimer = setTimeout(() => {
            silenceTimedOut = true;
            try {
              killCliProcess(child, false);
            } catch {
              // Ignore kill error on already exited child
            }
          }, timeoutMs);
          silenceTimer.unref?.();
        };

        const processNdjsonLine = (line: string) => {
          if (!line.trim()) return;
          const parsed = extractCliStreamEvent(line);
          if (parsed.error) {
            streamResultError = parsed.error;
          }
          if (parsed.deniedActions) {
            for (const action of parsed.deniedActions) {
              deniedTools.add(action);
            }
          }
          if (parsed.toolError) {
            if (parsed.toolError.toolName) deniedTools.add(parsed.toolError.toolName);
            if (parsed.toolError.message) lastToolError = parsed.toolError.message;
          }
          if (parsed.usage) {
            attemptOpts.onUsage?.(parsed.usage);
          }
          if (parsed.delta) {
            streamedText += parsed.delta;
            if (attemptOpts.streamEvents) attemptOpts.onDelta?.(parsed.delta);
          } else if (parsed.finalResult) {
            finalResultText = parsed.finalResult;
            if (attemptOpts.streamEvents && parsed.finalResult.length > streamedText.length) {
              if (!streamedText) {
                streamedText = parsed.finalResult;
                attemptOpts.onDelta?.(parsed.finalResult);
              } else if (parsed.finalResult.startsWith(streamedText)) {
                const tail = parsed.finalResult.slice(streamedText.length);
                streamedText = parsed.finalResult;
                if (tail) attemptOpts.onDelta?.(tail);
              }
            }
          }
        };

        armSilence();

        child.stdout.on("data", (d: Buffer | string) => {
          armSilence();
          const chunk = typeof d === "string" ? d : stdoutDecoder.write(d);
          stdout = appendBoundedTail(stdout, chunk, MAX_CLI_STDOUT_CHARS);
          if (!parseNdjsonLines) return;
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          if (lineBuf.length > MAX_CLI_LINE_BUF_CHARS) {
            lineBuf = lineBuf.slice(lineBuf.length - MAX_CLI_LINE_BUF_CHARS);
          }
          for (const line of lines) {
            processNdjsonLine(line);
          }
        });

        child.stderr.on("data", (d: Buffer | string) => {
          armSilence();
          const chunk = typeof d === "string" ? d : stderrDecoder.write(d);
          stderr = appendBoundedTail(stderr, chunk, MAX_CLI_STDERR_CHARS);
        });

        const onAbort = () => {
          clearSilence();
          killCliProcess(child, false);
          reject(new DOMException(`${preset.label} run aborted`, "AbortError"));
        };
        attemptOpts.signal?.addEventListener("abort", onAbort, { once: true });

        child.on("error", (err) => {
          clearSilence();
          attemptOpts.signal?.removeEventListener("abort", onAbort);
          resolve({
            kind: "error",
            error: toModelRequestError(
              `Could not launch ${preset.label} (${exe}): ${err.message}. Verify executable path in Settings.`,
              false,
              secrets,
            ),
          });
        });

        child.on("close", (code) => {
          clearSilence();
          attemptOpts.signal?.removeEventListener("abort", onAbort);
          const stdoutTail = stdoutDecoder.end();
          const stderrTail = stderrDecoder.end();
          if (stdoutTail) {
            stdout = appendBoundedTail(stdout, stdoutTail, MAX_CLI_STDOUT_CHARS);
            lineBuf = appendBoundedTail(lineBuf, stdoutTail, MAX_CLI_LINE_BUF_CHARS);
          }
          if (stderrTail) {
            stderr = appendBoundedTail(stderr, stderrTail, MAX_CLI_STDERR_CHARS);
          }
          if (lineBuf.trim() && parseNdjsonLines) {
            processNdjsonLine(lineBuf);
          }
          if (silenceTimedOut) {
            resolve({
              kind: "error",
              error: toModelRequestError(
                `${preset.label} stopped responding for ${timeoutMs / 1000} seconds, so the request timed out. [request phase: stream]`,
                false,
                secrets,
              ),
            });
            return;
          }

          const rawErr = streamResultError || stderr.trim();
          if (code === 0 && !streamResultError) {
            const preferred =
              finalResultText.length > streamedText.length ? finalResultText : streamedText;
            const finalText = (preferred || finalResultText || (parseNdjsonLines ? "" : stdout)).trim();
            const deniedByCli =
              deniedTools.size > 0 ||
              Boolean(lastToolError) ||
              /no output produced|permission.*headless mode/i.test(stderr);
            const hasVizzardToolBlock = /```(?:vizzard_tool_call|vizzard-tool-call)\b|<vizzard_tool_call>/i.test(
              finalText,
            );

            if (finalText && (!deniedByCli || hasVizzardToolBlock)) {
              resolve({ kind: "ok", text: finalText });
              return;
            }

            const deniedList = Array.from(deniedTools).join(", ");
            if (deniedByCli && allowDeniedRetry && streamedText.length === 0) {
              resolve({
                kind: "retry_denied",
                deniedList,
                reason: lastToolError || stderr.trim(),
              });
              return;
            }

            const stderrDetail = stderr.trim() ? ` (${stderr.trim()})` : "";
            const message = deniedByCli
              ? `${preset.label} produced no usable output because built-in CLI tool(s)${deniedList ? ` (${deniedList})` : ""} were denied in headless mode${stderrDetail}.`
              : `${preset.label} returned an empty response.${stderrDetail}`;
            resolve({
              kind: "error",
              error: toModelRequestError(message, false, secrets),
            });
            return;
          }

          if (
            allowEffortRetry &&
            preset.id === "antigravity-cli" &&
            attemptOpts.effort &&
            attemptOpts.effort !== "off" &&
            /--effort is not supported|invalid model selection.*--effort/i.test(rawErr)
          ) {
            resolve({ kind: "retry_effort", reason: rawErr });
            return;
          }

          resolve({
            kind: "error",
            error: toModelRequestError(
              rawErr || `${preset.label} exited with code ${code}`,
              false,
              secrets,
            ),
          });
        });

        try {
          const stdinPayload = preset.formatStdinInput
            ? preset.formatStdinInput(promptText, attemptOpts)
            : promptText;
          child.stdin.end(stdinPayload);
        } catch {
          // Ignore broken pipe; child close handler will report error
        }
      });
    };

    let currentOpts: ClaudeAcpRunOptions = opts;
    let currentPrompt = basePrompt;
    let allowEffortRetry = true;
    let allowDeniedRetry = true;

    while (true) {
      if (currentOpts.signal?.aborted) {
        throw new DOMException(`${preset.label} run aborted`, "AbortError");
      }
      const outcome = await runAttempt(currentOpts, currentPrompt, allowEffortRetry, allowDeniedRetry);
      if (outcome.kind === "ok") {
        return outcome.text;
      }
      if (outcome.kind === "retry_effort") {
        allowEffortRetry = false;
        currentOpts = { ...currentOpts, effort: "off" };
        continue;
      }
      if (outcome.kind === "retry_denied") {
        allowDeniedRetry = false;
        const toolsHint =
          opts.tools && opts.tools.length > 0
            ? "Output ONLY a ```vizzard_tool_call``` JSON block for the Vizzard tool needed (such as tab_read, dom_scroll, interact_drag, pdf_read, etc.), or answer in plain text."
            : "Answer directly in plain text without invoking tools.";
        currentPrompt = `${basePrompt}\n\n[HEADLESS TOOL RECOVERY]: Your previous attempt failed because you invoked built-in CLI tool(s)${outcome.deniedList ? ` (${outcome.deniedList})` : ""}, which are auto-denied in headless mode. NEVER call any built-in CLI/IDE/browser_* tools. ${toolsHint}`;
        continue;
      }
      throw outcome.error;
    }
  }

  async *streamPrompt(opts: ClaudeAcpRunOptions): AsyncGenerator<ModelStreamEvent> {
    const preset = resolveCliPreset(opts.agentProvider);
    const modelName = opts.model?.trim() || preset.defaultModel;
    const allowedTools = opts.tools?.length
      ? new Set(opts.tools.map((t) => t.name))
      : undefined;
    yield {
      type: "start",
      provider: preset.id,
      model: modelName,
    };

    const queue: Array<
      | ModelStreamEvent
      | { type: "__error__"; error: unknown }
      | { type: "__end__"; rawText: string }
    > = [];
    let notify: (() => void) | null = null;
    const wake = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };

    // Stream prose tokens live while suppressing raw ```vizzard_tool_call / <vizzard_tool_call> fences
    const openMarkers = [
      "```vizzard_tool_call",
      "```vizzard-tool-call",
      "```tool_call",
      "<vizzard_tool_call>",
    ];
    let rawAccum = "";
    let pending = "";
    let inFence = false;
    let fenceEnd = "```";
    let emittedTextLen = 0;

    const pushProseDelta = (chunk: string) => {
      if (!chunk) return;
      emittedTextLen += chunk.length;
      queue.push({ type: "text_delta", textDelta: chunk });
      opts.onDelta?.(chunk);
      wake();
    };

    const maxTrailingPrefixLen = (text: string): number => {
      const maxCheck = Math.min(text.length, 24);
      for (let len = maxCheck; len >= 1; len -= 1) {
        const suffix = text.slice(text.length - len);
        if (openMarkers.some((m) => m.startsWith(suffix))) {
          return len;
        }
      }
      return 0;
    };

    const flushStreamingFilter = (finalFlush = false) => {
      while (pending.length > 0) {
        if (!inFence) {
          let earliestIdx = -1;
          let matchedMarker = "";
          for (const marker of openMarkers) {
            const idx = pending.indexOf(marker);
            if (idx !== -1 && (earliestIdx === -1 || idx < earliestIdx)) {
              earliestIdx = idx;
              matchedMarker = marker;
            }
          }
          if (earliestIdx !== -1) {
            if (earliestIdx > 0) {
              pushProseDelta(pending.slice(0, earliestIdx));
            }
            inFence = true;
            fenceEnd = matchedMarker.startsWith("<") ? "</vizzard_tool_call>" : "```";
            pending = pending.slice(earliestIdx + matchedMarker.length);
            continue;
          }
          if (finalFlush) {
            pushProseDelta(pending);
            pending = "";
            break;
          }
          const holdLen = maxTrailingPrefixLen(pending);
          if (holdLen < pending.length) {
            pushProseDelta(pending.slice(0, pending.length - holdLen));
            pending = pending.slice(pending.length - holdLen);
          }
          break;
        } else {
          const endIdx = pending.indexOf(fenceEnd);
          if (endIdx !== -1) {
            pending = pending.slice(endIdx + fenceEnd.length);
            inFence = false;
            continue;
          }
          if (finalFlush) {
            pending = "";
          }
          break;
        }
      }
    };

    const streamAbort = new AbortController();
    const onOuterAbort = () => {
      streamAbort.abort(opts.signal?.reason ?? new DOMException("CLI stream aborted", "AbortError"));
    };
    if (opts.signal?.aborted) {
      onOuterAbort();
    } else {
      opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
    }
    let streamFinished = false;

    void this.runPrompt({
      ...opts,
      signal: streamAbort.signal,
      streamEvents: opts.streamEvents ?? true,
      onDelta: (delta) => {
        if (!delta) return;
        rawAccum += delta;
        pending += delta;
        flushStreamingFilter(false);
      },
      onUsage: (usage) => {
        queue.push({ type: "usage", usage });
        wake();
      },
    })
      .then((text) => {
        streamFinished = true;
        flushStreamingFilter(true);
        const preferredRaw = text && text.length > rawAccum.length ? text : rawAccum || text;
        queue.push({ type: "__end__", rawText: preferredRaw });
        wake();
      })
      .catch((error) => {
        streamFinished = true;
        queue.push({ type: "__error__", error });
        wake();
      });

    let parsedCalls: ParsedCliToolCall[] = [];

    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
        const next = queue.shift();
        if (!next) continue;
        if (next.type === "__error__") {
          throw next.error;
        }
        if (next.type === "__end__") {
          const parsed = parseCliToolCallsFromText(next.rawText, allowedTools);
          parsedCalls = parsed.toolCalls;
          if (parsed.cleanText) {
            if (emittedTextLen === 0) {
              yield { type: "text_delta", textDelta: parsed.cleanText };
            } else if (parsed.cleanText.length > rawAccum.length && parsed.cleanText.startsWith(rawAccum)) {
              yield { type: "text_delta", textDelta: parsed.cleanText.slice(rawAccum.length) };
            }
          }
          break;
        }
        yield next;
      }

      for (const tc of parsedCalls) {
        yield {
          type: "tool_call",
          toolCall: {
            id: tc.id,
            name: tc.name,
            input: tc.input,
          },
        };
      }
    } finally {
      opts.signal?.removeEventListener("abort", onOuterAbort);
      if (!streamFinished && !streamAbort.signal.aborted) {
        streamAbort.abort(new DOMException("CLI stream closed early", "AbortError"));
      }
    }

    yield {
      type: "done",
      stopReason: parsedCalls.length > 0 ? "tool_use" : "end_turn",
      provider: preset.id,
      model: modelName,
    };
  }
}
