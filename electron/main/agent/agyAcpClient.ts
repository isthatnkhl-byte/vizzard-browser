import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ModelStreamUsage } from "../ports";
import { resolveCliSpawnCommand } from "./claudeAcpHost";

export interface AgyAcpMcpHttpServer {
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AgyAcpPermissionOption {
  optionId?: string;
  name?: string;
  kind?: string;
}

export interface AgyAcpToolCallRequest {
  name?: string;
  toolCallId?: string;
  kind?: string;
  title?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
}

export interface AgyAcpPermissionDecision {
  allow: boolean;
  reason: string;
}

/**
 * Strict surgical permission policy for hosting `agy acp --stdio`:
 * Allows ONLY `call_mcp_tool` targeting Vizzard's own local MCP server name (default `"vizzard"`).
 * Denies shell commands, file writes/edits, browser tools, and all other MCP servers.
 */
export function decideAcpPermission(
  toolCall: AgyAcpToolCallRequest | undefined | null,
  allowedMcpServerName = "vizzard",
): AgyAcpPermissionDecision {
  if (!toolCall || typeof toolCall !== "object") {
    return { allow: false, reason: "Missing toolCall metadata." };
  }
  const toolName = String(toolCall.name || "").trim();
  if (toolName !== "call_mcp_tool") {
    return { allow: false, reason: `Blocked non-MCP tool "${toolName || "unknown"}".` };
  }
  const args = toolCall.args ?? toolCall.rawInput ?? {};
  const rawServerName =
    (args as Record<string, unknown>).ServerName ??
    (args as Record<string, unknown>).serverName;
  const serverName = typeof rawServerName === "string" ? rawServerName.trim() : "";
  if (!serverName || serverName !== allowedMcpServerName) {
    return {
      allow: false,
      reason: `Blocked MCP server "${serverName || "unknown"}" (only "${allowedMcpServerName}" is permitted).`,
    };
  }
  const rawToolName =
    (args as Record<string, unknown>).ToolName ??
    (args as Record<string, unknown>).toolName;
  const mcpToolName = typeof rawToolName === "string" ? rawToolName.trim() : "";
  if (!mcpToolName) {
    return {
      allow: false,
      reason: `Blocked call_mcp_tool on "${allowedMcpServerName}" with missing ToolName.`,
    };
  }
  return {
    allow: true,
    reason: `Allowed Vizzard MCP tool "${mcpToolName}".`,
  };
}

export interface AgyAcpPromptBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface AgyAcpSessionUpdate {
  type: "text_delta" | "tool_call" | "usage" | "other";
  textDelta?: string;
  toolName?: string;
  toolStatus?: string;
  usage?: ModelStreamUsage;
}

export interface AgyAcpPromptResult {
  text: string;
  stopReason: string;
  usage?: ModelStreamUsage;
  deniedTools: Array<{ name: string; reason: string }>;
  allowedTools: string[];
}

export interface AgyAcpClientOptions {
  executablePath?: string;
  cwd?: string;
  allowedMcpServerName?: string;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Minimal JSON-RPC client for `agy.exe acp --stdio`, enabling a native single-turn
 * MCP tool loop over Vizzard's HTTP MCP server with strict per-call permission gating
 * (no `--dangerously-skip-permissions`, no global `agy mcp add` mutation).
 */
export class AgyAcpClient {
  private readonly executablePath: string;
  private readonly cwd: string;
  private readonly allowedMcpServerName: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private decoder = new StringDecoder("utf8");
  private lineBuf = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private initialized = false;
  private activeSessionId: string | null = null;
  private availableModelIds: string[] = [];
  private activePromptHandlers: {
    onUpdate?: (update: AgyAcpSessionUpdate) => void;
    textAccum: string;
    usage?: ModelStreamUsage;
    deniedTools: Array<{ name: string; reason: string }>;
    allowedTools: string[];
  } | null = null;

  constructor(opts: AgyAcpClientOptions = {}) {
    this.executablePath = opts.executablePath?.trim() || "agy";
    this.cwd = opts.cwd?.trim() || process.cwd();
    this.allowedMcpServerName = opts.allowedMcpServerName?.trim() || "vizzard";
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const cmd = resolveCliSpawnCommand(this.executablePath, ["acp", "--stdio"]);
    const env: NodeJS.ProcessEnv = {};
    for (const k of [
      "PATH",
      "Path",
      "PATHEXT",
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "LANG",
      "TERM",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
    ]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    const child = spawn(cmd.file, cmd.args, {
      env,
      shell: false,
      ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.decoder = new StringDecoder("utf8");
    this.lineBuf = "";

    child.stdout.on("data", (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
      this.lineBuf += str;
      const lines = this.lineBuf.split(/\r?\n/);
      this.lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.handleMessageLine(line);
      }
    });

    child.stderr.resume();

    child.on("close", (code) => {
      const err = new Error(`agy acp exited with code ${code ?? "null"}`);
      for (const [id, rpc] of this.pending.entries()) {
        this.pending.delete(id);
        rpc.reject(err);
      }
      this.initialized = false;
      this.activeSessionId = null;
      this.child = null;
    });

    child.on("error", (err) => {
      for (const [id, rpc] of this.pending.entries()) {
        this.pending.delete(id);
        rpc.reject(err);
      }
      this.initialized = false;
      this.activeSessionId = null;
      this.child = null;
    });

    return child;
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const child = this.ensureChild();
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`agy acp RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleMessageLine(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && !msg.method && this.pending.has(msg.id)) {
      const rpc = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: string };
        rpc.reject(new Error(errObj.message || JSON.stringify(msg.error)));
      } else {
        rpc.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "session/request_permission" && typeof msg.id !== "undefined") {
      const params = (msg.params ?? {}) as {
        toolCall?: AgyAcpToolCallRequest;
        options?: AgyAcpPermissionOption[];
      };
      const decision = decideAcpPermission(params.toolCall, this.allowedMcpServerName);
      if (this.activePromptHandlers) {
        const tName = String(
          params.toolCall?.args?.ToolName ??
            params.toolCall?.rawInput?.ToolName ??
            params.toolCall?.name ??
            "unknown",
        );
        if (decision.allow) {
          this.activePromptHandlers.allowedTools.push(tName);
        } else {
          this.activePromptHandlers.deniedTools.push({ name: tName, reason: decision.reason });
        }
      }
      const options = Array.isArray(params.options) ? params.options : [];
      const chosen = decision.allow
        ? options.find((o) => {
            const label = `${o.kind || ""} ${o.optionId || ""}`;
            return (
              !/allow_always|always_allow|allow_session|session_allow|\balways\b/i.test(label) &&
              /\ballow_once\b|\ballow\b/i.test(label)
            );
          })
        : options.find((o) => /reject_once|reject|deny/i.test(`${o.kind || ""} ${o.optionId || ""}`));
      if (this.child && this.child.exitCode === null && !this.child.killed) {
        const denyOption = options.find((o) =>
          /reject_once|reject|deny/i.test(`${o.kind || ""} ${o.optionId || ""}`),
        );
        const outcomeOptionId = decision.allow
          ? chosen?.optionId ?? denyOption?.optionId ?? "deny"
          : chosen?.optionId ?? "deny";
        this.child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              outcome: {
                outcome: "selected",
                optionId: outcomeOptionId,
              },
            },
          })}\n`,
        );
      }
      return;
    }

    if (msg.method === "session/update" && this.activePromptHandlers) {
      const params = (msg.params ?? {}) as {
        update?: {
          sessionUpdate?: string;
          content?: { type?: string; text?: string };
          name?: string;
          status?: string;
          _meta?: {
            antigravity?: {
              turnUsage?: {
                inputTokens?: number;
                outputTokens?: number;
                cachedReadTokens?: number;
                totalTokens?: number;
              };
            };
          };
        };
      };
      const u = params.update;
      if (!u) return;
      if (u.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") {
        this.activePromptHandlers.textAccum += u.content.text;
        this.activePromptHandlers.onUpdate?.({ type: "text_delta", textDelta: u.content.text });
      } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        this.activePromptHandlers.onUpdate?.({
          type: "tool_call",
          toolName: u.name,
          toolStatus: u.status,
        });
      } else if (u.sessionUpdate === "usage_update") {
        const tu = u._meta?.antigravity?.turnUsage;
        if (tu) {
          const usage: ModelStreamUsage = {
            inputTokens: Number(tu.inputTokens ?? 0) || 0,
            outputTokens: Number(tu.outputTokens ?? 0) || 0,
            ...(typeof tu.cachedReadTokens === "number" ? { cacheReadTokens: tu.cachedReadTokens } : {}),
            ...(typeof tu.totalTokens === "number" ? { totalTokens: tu.totalTokens } : {}),
          };
          this.activePromptHandlers.usage = usage;
          this.activePromptHandlers.onUpdate?.({ type: "usage", usage });
        }
      }
    }
  }

  async initialize(): Promise<Record<string, unknown>> {
    if (this.initialized) return {};
    const res = await this.request<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "vizzard", version: "1.5.8" },
    });
    this.initialized = true;
    return res;
  }

  isAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && this.activeSessionId);
  }

  async startSession(
    mcpServers: AgyAcpMcpHttpServer[] = [],
    opts: { model?: string; effort?: string } = {},
  ): Promise<string> {
    await this.initialize();
    const res = await this.request<{
      sessionId?: string;
      models?: { availableModels?: Array<{ modelId?: string }> };
    }>("session/new", {
      cwd: this.cwd,
      mcpServers: mcpServers.map((s) => ({
        type: "http",
        name: s.name,
        url: s.url,
        headers: s.headers ?? [],
      })),
    });
    if (!res?.sessionId) {
      throw new Error("agy acp session/new did not return a sessionId.");
    }
    this.activeSessionId = res.sessionId;
    this.availableModelIds = (res.models?.availableModels ?? [])
      .map((m) => String(m.modelId || "").trim())
      .filter(Boolean);
    if (opts.model) {
      await this.setModel(opts.model, opts.effort);
    }
    return res.sessionId;
  }

  async setModel(modelId: string, effort?: string): Promise<void> {
    if (!this.activeSessionId || !modelId.trim()) return;
    const raw = modelId.trim();
    const eff = effort && effort !== "off" && effort !== "minimal" ? effort : "low";
    let targetModelId = raw;
    if (this.availableModelIds.length > 0 && !this.availableModelIds.includes(raw)) {
      const withEffort = `${raw}-${eff}`;
      if (this.availableModelIds.includes(withEffort)) {
        targetModelId = withEffort;
      } else {
        const prefixMatch =
          this.availableModelIds.find((id) => id.startsWith(`${raw}-low`)) ??
          this.availableModelIds.find((id) => id.startsWith(`${raw}-medium`)) ??
          this.availableModelIds.find((id) => id.startsWith(`${raw}-`));
        if (prefixMatch) targetModelId = prefixMatch;
      }
    }
    try {
      await this.request("session/set_model", {
        sessionId: this.activeSessionId,
        modelId: targetModelId,
      });
    } catch {
      const baseModel = raw.replace(/-(?:low|medium|high|xhigh|max)$/i, "");
      await this.request("session/set_config_option", {
        sessionId: this.activeSessionId,
        configId: "model",
        value: baseModel,
      }).catch(() => {});
    }
  }

  async prompt(
    blocks: AgyAcpPromptBlock[],
    opts: { onUpdate?: (update: AgyAcpSessionUpdate) => void; signal?: AbortSignal } = {},
  ): Promise<AgyAcpPromptResult> {
    if (!this.activeSessionId) {
      throw new Error("Call startSession() before prompt().");
    }
    const state = {
      onUpdate: opts.onUpdate,
      textAccum: "",
      usage: undefined as ModelStreamUsage | undefined,
      deniedTools: [] as Array<{ name: string; reason: string }>,
      allowedTools: [] as string[],
    };
    this.activePromptHandlers = state;

    const onAbort = () => {
      try {
        if (this.child && this.child.exitCode === null && !this.child.killed) {
          this.child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: this.activeSessionId },
            })}\n`,
          );
        }
      } catch {
        // Ignore
      }
      this.close();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await this.request<{
        stopReason?: string;
        usage?: {
          inputTokens?: number;
          outputTokens?: number;
          cachedReadTokens?: number;
          totalTokens?: number;
        };
      }>(
        "session/prompt",
        {
          sessionId: this.activeSessionId,
          prompt: blocks,
        },
        90_000,
      );
      const finalUsage: ModelStreamUsage | undefined = res?.usage
        ? {
            inputTokens: Number(res.usage.inputTokens ?? 0) || 0,
            outputTokens: Number(res.usage.outputTokens ?? 0) || 0,
            ...(typeof res.usage.cachedReadTokens === "number"
              ? { cacheReadTokens: res.usage.cachedReadTokens }
              : {}),
            ...(typeof res.usage.totalTokens === "number" ? { totalTokens: res.usage.totalTokens } : {}),
          }
        : state.usage;
      return {
        text: state.textAccum,
        stopReason: String(res?.stopReason || "end_turn"),
        ...(finalUsage ? { usage: finalUsage } : {}),
        deniedTools: state.deniedTools,
        allowedTools: state.allowedTools,
      };
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      if (this.activePromptHandlers === state) {
        this.activePromptHandlers = null;
      }
    }
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.activeSessionId = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Ignore
    }
    try {
      child.kill();
    } catch {
      // Ignore
    }
  }
}
