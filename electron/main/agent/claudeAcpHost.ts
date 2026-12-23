import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AiEffortLevel, CliAgentProviderKind } from "../../../shared/types";
import type { AgentToolDefinition, ModelStreamEvent } from "../ports";
import { toModelRequestError } from "./failureTaxonomy";
import { AGENT_TOOL_DEFINITIONS } from "./toolExecutor";

const CLI_STREAM_SILENCE_MS = 10 * 60_000;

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
  apiKey?: string;
  signal?: AbortSignal;
  tools?: AgentToolDefinition[];
  mcpServer?: ClaudeAcpMcpServerConfig;
  mcpConfigPath?: string;
  streamEvents?: boolean;
  silenceTimeoutMs?: number;
  onDelta?: (textDelta: string) => void;
}

export interface CliAgentPreset {
  readonly id: CliAgentProviderKind;
  readonly label: string;
  readonly defaultExecutable: string;
  readonly defaultModel: string;
  readonly apiKeyEnvVar?: string;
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
    buildArgs(opts) {
      const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      const mappedEffort = opts.effort ? VALID_CLI_EFFORT[opts.effort] : undefined;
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
      const args = ["run", "--auto"];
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
): string {
  if (!tools || tools.length === 0) return "";
  const compactTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  return [
    "<vizzard_cli_tools>",
    "IMPORTANT: You are connected directly to Vizzard (a live desktop Chromium browser) and HAVE FULL LIVE CONTROL over browser tabs, pages, PDFs, DOM elements, clicks, dragging, typing, scrolling, screenshots, and background tasks via ONLY the Vizzard tools listed below.",
    "RULES:",
    "1. NEVER claim you do not have browser-tab tools or cannot inspect/open/control live tabs. You DO have them here.",
    "2. STRICTLY FORBIDDEN: NEVER invoke any of your own built-in IDE/CLI/assistant tools (such as `run_command`, `view_file`, `list_dir`, `grep_search`, `find_by_name`, `write_to_file`, `read_url_content`, `search_web`, `open_browser_url`, `read_browser_page`, `browser_*`, `call_mcp_tool`, or `invoke_subagent`). Headless CLI mode auto-denies built-in tools and aborts with empty output.",
    "3. Whenever a task requires inspecting or acting on any open webpage, PDF, document, Telegram/chat message, screenshot, click, drag, type, scroll, wait, or background web task, ALWAYS invoke Vizzard tools below.",
    "4. To invoke one or more Vizzard tools, output a fenced block with tag `vizzard_tool_call` containing valid JSON `{ \"name\": \"<tool_name>\", \"input\": { ... } }` (or a JSON array of calls), and then STOP your message immediately so Vizzard executes them and returns `<vizzard_tool_result>` on the next turn:",
    "```vizzard_tool_call",
    '{"name": "tab_open", "input": {"url": "https://www.google.com"}}',
    "```",
    "5. Only write your final user-facing answer once no further Vizzard tool calls are needed.",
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
    /```(?:vizzard_tool_call|vizzard-tool-call|tool_call)\s*\r?\n([\s\S]*?)```/gi,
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

  if (allowedToolNames && allowedToolNames.size > 0) {
    cleaned = cleaned.replace(
      /```json\s*\r?\n([\s\S]*?)```/gi,
      (full, body: string) => {
        const calls = tryParseJsonCalls(body);
        if (calls.length > 0) {
          toolCalls.push(...calls);
          return "";
        }
        return full;
      },
    );
  }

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
        };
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
          return deniedActions.length > 0
            ? { error: resObj.error, deniedActions }
            : { error: resObj.error };
        }
        if (typeof resObj.response === "string") {
          return deniedActions.length > 0
            ? { finalResult: resObj.response, deniedActions }
            : { finalResult: resObj.response };
        }
        return deniedActions.length > 0 ? { deniedActions } : {};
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

/**
 * Local CLI Agent Host (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Custom CLI):
 * Pipes prompts safely over stdin instead of CLI args so untrusted web content can never
 * trigger Windows cmd.exe metacharacter injection, and normalizes all CLI output streams.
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
      basePrompt = `${formatVizzardCliToolsSection(opts.tools)}\n\n${basePrompt}`;
    }

    type AttemptOutcome =
      | { kind: "ok"; text: string }
      | { kind: "retry_effort"; reason: string }
      | { kind: "retry_denied"; reason: string; deniedList: string }
      | { kind: "error"; error: Error };

    const runAttempt = (
      attemptOpts: ClaudeAcpRunOptions,
      promptText: string,
      allowEffortRetry: boolean,
      allowDeniedRetry: boolean,
    ): Promise<AttemptOutcome> =>
      new Promise((resolve, reject) => {
        const args = this.buildCliArgs(attemptOpts);
        const env: NodeJS.ProcessEnv = { ...process.env };
        if (attemptOpts.apiKey?.trim() && preset.apiKeyEnvVar) {
          env[preset.apiKeyEnvVar] = attemptOpts.apiKey.trim();
        }
        const spawnArgs =
          process.platform === "win32"
            ? args.map((arg) =>
                /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg,
              )
            : args;
        const child = spawn(exe, spawnArgs, {
          env,
          shell: process.platform === "win32",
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
              child.kill();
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
          stdout += chunk;
          if (!parseNdjsonLines) return;
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            processNdjsonLine(line);
          }
        });

        child.stderr.on("data", (d: Buffer | string) => {
          armSilence();
          stderr += typeof d === "string" ? d : stderrDecoder.write(d);
        });

        const onAbort = () => {
          clearSilence();
          child.kill();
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
            stdout += stdoutTail;
            lineBuf += stdoutTail;
          }
          if (stderrTail) {
            stderr += stderrTail;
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
            const hasVizzardToolBlock = /```(?:vizzard_tool_call|vizzard-tool-call|tool_call)\b|<vizzard_tool_call>/i.test(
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

    let currentOpts: ClaudeAcpRunOptions = opts;
    let currentPrompt = basePrompt;
    let allowEffortRetry = true;
    let allowDeniedRetry = true;

    while (true) {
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

    void this.runPrompt({
      ...opts,
      streamEvents: opts.streamEvents ?? true,
      onDelta: (delta) => {
        if (!delta) return;
        rawAccum += delta;
        pending += delta;
        flushStreamingFilter(false);
      },
    })
      .then((text) => {
        flushStreamingFilter(true);
        const preferredRaw = text && text.length > rawAccum.length ? text : rawAccum || text;
        queue.push({ type: "__end__", rawText: preferredRaw });
        wake();
      })
      .catch((error) => {
        queue.push({ type: "__error__", error });
        wake();
      });

    let parsedCalls: ParsedCliToolCall[] = [];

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

    yield {
      type: "done",
      stopReason: parsedCalls.length > 0 ? "tool_use" : "end_turn",
      provider: preset.id,
      model: modelName,
    };
  }
}
