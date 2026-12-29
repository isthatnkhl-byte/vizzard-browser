import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpIntegrationPort } from "../ports/integrations";
import type { StoredMcpConnection, VaultPort } from "../ports/vault";
import { beginMcpOAuth, refreshMcpOAuth, type PersistedOAuthState } from "./oauthDiscovery";
import { createSafeRemoteFetch, isLoopbackHost, safeRemoteFetch, validateMcpEndpoint } from "./safeRemoteFetch";
import { extractOAuthUrlsFromStdioOutput } from "./systemBrowserOAuth";

const MAX_TOOLS_PER_CONNECTION = 1_000;
const MAX_SCHEMA_CHARS = 256_000;
const MAX_ARGUMENT_BYTES = 256_000;
const CONNECT_TIMEOUT_MS = 20_000;
const STDIO_CONNECT_TIMEOUT_MS = 25_000;
const STDIO_AUTH_STALL_MS = 10_000;
const TOOL_TIMEOUT_MS = 35_000;
const TOKEN_REFRESH_SKEW_MS = 60_000;
const STDIO_FATAL_STDERR_RE =
  /oauth keys file not found|invalid oauth keys file|error loading credentials|enoent.*(?:gcp-oauth|credentials|token)|invalid_grant|unauthorized_client/i;
const STDIO_AUTH_STALL_RE =
  /accounts\.google\.com|oauth|authorize this app|please visit this url|credentials|token\.json|enoent/i;

export interface McpConnectionSummary {
  id: string;
  name: string;
  endpoint: string;
  transport: "http" | "stdio";
  authType: "none" | "bearer" | "oauth";
  status: string;
  toolCount: number;
  error?: string;
}

export interface PersistedStdioConfig {
  kind: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

const BLOCKED_STDIO_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "OPENSSL_CONF",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "RUBYOPT",
  "PERL5OPT",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "COMSPEC",
  "PATH",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "HOME",
  "USERPROFILE",
  "BASH_ENV",
  "ENV",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NPM_CONFIG_REGISTRY",
  "PIP_INDEX_URL",
  "UV_INDEX_URL",
  "JAVA_TOOL_OPTIONS",
  "BUN_OPTIONS",
  "DOTNET_STARTUP_HOOKS",
  "CORECLR_PROFILER",
  "VIZZARD_DAEMON_TOKEN",
]);

const BLOCKED_STDIO_COMMAND_RE =
  /^(?:cmd|powershell|pwsh|bash|sh|zsh|fish|dash|wscript|cscript|mshta|rundll32|regsvr32|certutil|curl|wget|wt|forfiles|msiexec)(?:\.(?:exe|com|bat|cmd|ps1))?$/i;

export function splitCommandLineArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) args.push(current);
  return args;
}

function validateStdioConfig(input: {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}): PersistedStdioConfig {
  const command = (input.command ?? "").trim();
  if (!command || command.length > 512 || /[\u0000-\u001f\u007f&|<>^;%!()"]/.test(command)) {
    throw new Error("Enter a valid local MCP command without shell metacharacters.");
  }
  const cmdBase = path.win32.basename(command);
  if (/[. ]$/.test(cmdBase) || /~\d+(?:\.|$)/i.test(cmdBase)) {
    throw new Error("Enter a valid canonical local MCP command without trailing dots or 8.3 aliases.");
  }
  if (BLOCKED_STDIO_COMMAND_RE.test(cmdBase) || BLOCKED_STDIO_COMMAND_RE.test(path.basename(command))) {
    throw new Error(`Direct shell or system interpreter command "${cmdBase}" is not allowed for local MCP servers.`);
  }
  const rawArgs = Array.isArray(input.args) ? input.args : [];
  if (rawArgs.length > 64) {
    throw new Error("Local MCP command arguments cannot exceed 64 items.");
  }
  const args = rawArgs.map((item) => {
    if (typeof item !== "string" || item.length > 2_048 || /[\u0000-\u001f\u007f]/.test(item)) {
      throw new Error("Local MCP command arguments contain invalid control characters or exceed length limits.");
    }
    return item;
  });

  let env: Record<string, string> | undefined;
  if (input.env && typeof input.env === "object") {
    const entries = Object.entries(input.env);
    if (entries.length > 64) {
      throw new Error("Local MCP environment cannot exceed 64 variables.");
    }
    const cleaned: Record<string, string> = {};
    for (const [key, val] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || BLOCKED_STDIO_ENV_KEYS.has(key.toUpperCase())) {
        throw new Error(`Environment variable "${key.slice(0, 40)}" is blocked or invalid.`);
      }
      if (typeof val !== "string" || val.length > 8_192 || /[\u0000-\u001f\u007f]/.test(val)) {
        throw new Error(`Environment value for "${key}" contains invalid characters or exceeds 8 KiB.`);
      }
      cleaned[key] = val;
    }
    if (Object.keys(cleaned).length > 0) env = cleaned;
  }

  let cwd: string | undefined;
  const trimmedCwd = input.cwd?.trim();
  if (trimmedCwd) {
    if (trimmedCwd.length > 1_024 || /[\u0000-\u001f\u007f]/.test(trimmedCwd)) {
      throw new Error("Working directory path is invalid.");
    }
    let stats: fs.Stats;
    try {
      stats = fs.statSync(trimmedCwd);
    } catch {
      throw new Error("Working directory does not exist.");
    }
    if (!stats.isDirectory()) {
      throw new Error("Working directory must be a valid folder.");
    }
    cwd = trimmedCwd;
  }

  return { kind: "stdio", command, args, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) };
}

const SENSITIVE_CLI_FLAG_RE =
  /^(?:--?(?:token|api[-_]?key|apikey|secret|password|passwd|auth|bearer|key|credential|cookie|client[-_]?secret|access[-_]?token|refresh[-_]?token|pat|jwt|dsn|db[-_]?password|header)|-h)$/i;
const SENSITIVE_CLI_VALUE_RE =
  /^(?:sk-|sk_live_|rk_live_|gh[pousr]_|github_pat_|ntn_|AIza|xox[abprs]-|xapp-|secret_|lin_api_|dop_v1_|hf_|npm_|pypi-|SG\.|shpat_|glpat_|(?:AKIA|ASIA)[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]+\.|ya29\.)/i;
const SENSITIVE_KV_KEY_RE =
  /(?:token|api[-_]?key|apikey|secret|password|passwd|auth|bearer|credential|cookie|pat|jwt|dsn)/i;

function redactStdioDisplayEndpoint(endpoint: string): string {
  if (!endpoint.startsWith("stdio://")) return endpoint;
  const raw = endpoint.slice("stdio://".length);
  const parts = splitCommandLineArgs(raw);
  const redacted: string[] = [];
  let redactNext = false;
  for (const part of parts) {
    if (redactNext) {
      redacted.push("[redacted]");
      redactNext = false;
      continue;
    }
    if (/:\/\/[^/\s]+:[^/\s]+@/.test(part)) {
      redacted.push(part.replace(/(:\/\/)[^/\s]+:[^/\s]+@/, "$1[redacted]@"));
      continue;
    }
    const eqIdx = part.indexOf("=");
    if (eqIdx > 0) {
      const flag = part.slice(0, eqIdx);
      if (SENSITIVE_CLI_FLAG_RE.test(flag) || SENSITIVE_KV_KEY_RE.test(flag)) {
        redacted.push(`${flag}=[redacted]`);
        continue;
      }
    }
    if (SENSITIVE_CLI_FLAG_RE.test(part)) {
      redacted.push(part);
      redactNext = true;
      continue;
    }
    if (SENSITIVE_CLI_VALUE_RE.test(part)) {
      redacted.push("[redacted]");
      continue;
    }
    redacted.push(part);
  }
  return `stdio://${redacted.join(" ").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240)}`;
}

function stdioFromSecret(secret: string): PersistedStdioConfig {
  try {
    const parsed = JSON.parse(secret) as PersistedStdioConfig;
    if (!parsed || parsed.kind !== "stdio" || typeof parsed.command !== "string") {
      throw new Error();
    }
    return validateStdioConfig(parsed);
  } catch (err) {
    if (err instanceof Error && err.message) throw err;
    throw new Error("Saved local MCP command configuration is corrupted. Reconnect this service.");
  }
}

export interface McpToolSummary {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

interface RuntimeConnection {
  client: Client;
  tools: McpToolSummary[];
  toolsDirty: boolean;
  secrets: string[];
  busy: Promise<void>;
  transportKind: "streamable-http" | "sse" | "stdio";
  stdioPid?: number;
  oauth?: PersistedOAuthState;
  getStderrTail?: () => string;
}

export interface McpManagerOptions {
  getVault: () => VaultPort;
  openAuthorizationUrl: (url: string, signal?: AbortSignal) => Promise<void>;
  onOAuthCallbackCompleted?: (outcome: { ok: boolean }) => void;
  fetchFn?: FetchLike;
  oauthFetchFn?: FetchLike;
  onStateChanged?: () => void;
}

function isUnauthorizedMcpError(error: unknown): boolean {
  const code = Number((error as { code?: unknown })?.code);
  if (code === 401) return true;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /\b401\b|unauthorized|invalid_token|token expired/i.test(msg);
}

function isSessionClosedMcpError(error: unknown): boolean {
  const code = Number((error as { code?: unknown })?.code);
  if (code === 404) return true;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /session not found|unknown session|invalid session|session expired|not connected|transport is closed|connection closed|mcp-session-id/i.test(
    msg,
  );
}

function sanitizedError(error: unknown, secrets: string[] = []): string {
  let message =
    error instanceof Error
      ? error.message
      : typeof error === "string" && error.trim()
        ? error
        : "The MCP service request failed.";
  for (const secret of secrets) {
    if (secret.length >= 4) message = message.split(secret).join("[redacted]");
  }
  return message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 500);
}

function cleanJsonSchema(value: unknown, depth = 0, counter = { chars: 0 }): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 16) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (["__proto__", "prototype", "constructor", "$ref", "$schema", "pattern", "patternProperties"].includes(key)) continue;
    counter.chars += key.length;
    if (counter.chars > MAX_SCHEMA_CHARS) return { type: "object", properties: {}, additionalProperties: true };
    if (child && typeof child === "object") {
      if (Array.isArray(child)) {
        result[key] = child.slice(0, 128).map((item) => {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            return cleanJsonSchema(item, depth + 1, counter);
          }
          return typeof item === "string" ? item.slice(0, 2_000) : item;
        });
      } else {
        result[key] = cleanJsonSchema(child, depth + 1, counter);
      }
    } else if (typeof child === "string") {
      counter.chars += child.length;
      if (counter.chars > MAX_SCHEMA_CHARS) return { type: "object", properties: {}, additionalProperties: true };
      result[key] = child.slice(0, 8_000);
    } else if (typeof child === "number" || typeof child === "boolean" || child === null) {
      result[key] = child;
    }
  }
  return result;
}

function normalizeTool(raw: unknown): McpToolSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.name !== "string" || item.name.length < 1 || item.name.length > 128) return null;
  if (/[\u0000-\u001f\u007f]/.test(item.name)) return null;
  const annotations = item.annotations && typeof item.annotations === "object"
    ? item.annotations as Record<string, unknown>
    : {};
  return {
    name: item.name,
    ...(typeof item.description === "string" ? { description: item.description.slice(0, 8_000) } : {}),
    inputSchema: cleanJsonSchema(item.inputSchema),
    readOnly: annotations.readOnlyHint === true,
  };
}

function oauthFromSecret(secret: string): PersistedOAuthState {
  try {
    const value = JSON.parse(secret) as PersistedOAuthState;
    if (!value || typeof value !== "object" || !value.tokens?.access_token) throw new Error();
    return value;
  } catch {
    throw new Error("Saved MCP OAuth credentials are unavailable. Reconnect this service.");
  }
}

function validateArguments(value: Record<string, unknown>): void {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > MAX_ARGUMENT_BYTES) throw new Error("MCP tool arguments exceed the 256 KiB limit.");
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > 10_000 || current.depth > 20) throw new Error("MCP tool arguments are too deeply nested.");
    if (current.value && typeof current.value === "object") {
      for (const [key, child] of Object.entries(current.value)) {
        if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("MCP tool arguments contain a blocked property.");
        stack.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
}

export class McpManager implements McpIntegrationPort {
  private readonly getVault: () => VaultPort;
  private readonly openAuthorizationUrl: (url: string, signal?: AbortSignal) => Promise<void>;
  private readonly onOAuthCallbackCompleted?: (outcome: { ok: boolean }) => void;
  private readonly fetchFn: FetchLike;
  private readonly oauthFetchFn: FetchLike;
  private readonly hasCustomOAuthFetch: boolean;
  private readonly onStateChanged?: () => void;
  private readonly runtime = new Map<string, RuntimeConnection>();
  private readonly connectionErrors = new Map<string, string>();
  private readonly connecting = new Map<string, Promise<RuntimeConnection>>();
  private readonly refreshing = new Map<string, Promise<RuntimeConnection>>();
  private readonly pendingOAuthAborts = new Set<AbortController>();
  private disposed = false;

  constructor(options: McpManagerOptions) {
    this.getVault = options.getVault;
    this.openAuthorizationUrl = options.openAuthorizationUrl;
    this.onOAuthCallbackCompleted = options.onOAuthCallbackCompleted;
    this.fetchFn =
      options.fetchFn ??
      ((input, init) => {
        const reqUrl = input instanceof Request ? input.url : String(input);
        const baseOrigin = (() => {
          try {
            return new URL(reqUrl).origin;
          } catch {
            return "";
          }
        })();
        return safeRemoteFetch(input, { ...init, redirect: "manual" }).then(async (res) => {
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            if (!loc || !baseOrigin) return res;
            const next = new URL(loc, reqUrl);
            if (next.origin !== baseOrigin) {
              throw new Error("The MCP endpoint redirected to a different origin; configure its final HTTPS URL directly.");
            }
          }
          return res;
        });
      });
    this.hasCustomOAuthFetch = Boolean(options.oauthFetchFn);
    this.oauthFetchFn =
      options.oauthFetchFn ??
      createSafeRemoteFetch({ allowLoopback: false, requireHttps: true });
    this.onStateChanged = options.onStateChanged;
  }

  private getOAuthFetchForEndpoint(endpoint: string): FetchLike {
    if (this.hasCustomOAuthFetch) return this.oauthFetchFn;
    let allowLoopback = false;
    try {
      allowLoopback = isLoopbackHost(new URL(endpoint).hostname);
    } catch {
      allowLoopback = false;
    }
    return createSafeRemoteFetch({ allowLoopback, requireHttps: !allowLoopback });
  }

  private emitStateChanged(): void {
    try {
      this.onStateChanged?.();
    } catch {
      // Non-fatal UI notification failure
    }
  }

  cancelPendingOAuth(): number {
    let count = 0;
    for (const controller of this.pendingOAuthAborts) {
      count += 1;
      controller.abort(new Error("MCP sign-in was cancelled."));
    }
    this.pendingOAuthAborts.clear();
    return count;
  }

  async probeLocalN8n(): Promise<{ found: boolean; endpoint: string }> {
    const endpoint = "http://127.0.0.1:5678/mcp-server/http";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    timer.unref();
    try {
      const localN8nFetch = this.hasCustomOAuthFetch
        ? this.oauthFetchFn
        : createSafeRemoteFetch({ allowLoopback: true });
      const prm = await localN8nFetch(
        "http://127.0.0.1:5678/.well-known/oauth-protected-resource/mcp-server/http",
        { method: "GET", signal: controller.signal },
      );
      if (prm.ok || prm.status === 401) {
        return { found: true, endpoint };
      }
      const health = await localN8nFetch("http://127.0.0.1:5678/healthz", {
        method: "GET",
        signal: controller.signal,
      });
      return { found: health.ok, endpoint };
    } catch {
      return { found: false, endpoint };
    } finally {
      clearTimeout(timer);
    }
  }

  private vault(): VaultPort & Required<Pick<VaultPort, "listMcpConnections" | "saveMcpConnection" | "deleteMcpConnection">> {
    const vault = this.getVault();
    if (!vault.listMcpConnections || !vault.saveMcpConnection || !vault.deleteMcpConnection) {
      throw new Error("Secure MCP connection storage is unavailable in this Vizzard instance.");
    }
    return vault as VaultPort & Required<Pick<VaultPort, "listMcpConnections" | "saveMcpConnection" | "deleteMcpConnection">>;
  }

  private savedConnections(): StoredMcpConnection[] {
    if (this.disposed) throw new Error("The MCP connection manager has stopped.");
    return this.vault().listMcpConnections();
  }

  async listConnections(): Promise<McpConnectionSummary[]> {
    return this.savedConnections().map((connection) => ({
      id: connection.id,
      name: connection.name,
      endpoint: redactStdioDisplayEndpoint(connection.endpoint),
      transport: connection.endpoint.startsWith("stdio://") ? "stdio" : "http",
      authType: connection.authType,
      status: this.runtime.has(connection.id)
        ? "connected"
        : this.connecting.has(connection.id) || this.refreshing.has(connection.id)
          ? "connecting"
          : this.connectionErrors.has(connection.id)
            ? "error"
            : "saved",
      toolCount: this.runtime.get(connection.id)?.tools.length ?? 0,
      ...(this.connectionErrors.has(connection.id) ? { error: this.connectionErrors.get(connection.id) } : {}),
    }));
  }

  async listConnectedServers(): Promise<Array<{ slug: string; name: string; status: string }>> {
    return (await this.listConnections()).map((connection) => ({
      slug: connection.id,
      name: connection.name,
      status: connection.status,
    }));
  }

  getCachedTools(serverSlug: string): McpToolSummary[] {
    const rt = this.runtime.get(serverSlug);
    if (!rt) return [];
    return rt.tools.map((tool) => ({ ...tool, inputSchema: structuredClone(tool.inputSchema) }));
  }

  private raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("MCP operation was cancelled."),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error("MCP operation was cancelled."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async listTools(
    serverSlug: string,
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<McpToolSummary[]> {
    const connection = this.findSaved(serverSlug);
    const runtime = await this.raceWithAbort(this.ensureFreshRuntime(connection), signal);
    if (forceRefresh || runtime.toolsDirty) {
      return await this.raceWithAbort(this.fetchAndCacheTools(connection.id, runtime), signal);
    }
    return runtime.tools.map((tool) => ({ ...tool, inputSchema: structuredClone(tool.inputSchema) }));
  }

  async refreshTools(serverSlug: string, signal?: AbortSignal): Promise<McpToolSummary[]> {
    const tools = await this.listTools(serverSlug, true, signal);
    this.emitStateChanged();
    return tools;
  }

  async connectServer(input: {
    id?: string;
    name: string;
    transport?: "http" | "stdio";
    endpoint?: string;
    authType: "none" | "bearer" | "oauth";
    secret?: string;
    scopes?: string;
    clientId?: string;
    clientSecret?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
  }): Promise<McpConnectionSummary> {
    if (this.disposed) throw new Error("The MCP connection manager has stopped.");
    const name = input.name.trim();
    if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error("Give this MCP connection a name between 1 and 80 characters.");
    }
    const transportKind: "http" | "stdio" = input.transport === "stdio" ? "stdio" : "http";
    const normalizedInputEndpoint =
      transportKind === "http" && input.endpoint?.trim()
        ? (() => {
            try {
              return validateMcpEndpoint(input.endpoint!);
            } catch {
              return "";
            }
          })()
        : "";
    const existingList = this.savedConnections();
    const matchedDuplicate =
      !input.id
        ? existingList.find((item) => {
            if (item.name.trim().toLowerCase() !== name.toLowerCase()) return false;
            if (transportKind === "http" && normalizedInputEndpoint) {
              return item.endpoint === normalizedInputEndpoint;
            }
            if (transportKind === "stdio") {
              return item.endpoint.startsWith("stdio://");
            }
            return false;
          })
        : undefined;
    const id = input.id || matchedDuplicate?.id || crypto.randomUUID();
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("The MCP connection identifier is invalid.");
    const existing = existingList.find((item) => item.id === id);
    if (existing) await this.closeRuntime(existing.id);

    let endpoint: string;
    let authType: "none" | "bearer" | "oauth" = input.authType;
    let secret = input.secret ?? "";

    if (transportKind === "stdio") {
      const stdioCfg = validateStdioConfig({
        command: input.command,
        args: input.args,
        env: input.env,
        cwd: input.cwd,
      });
      const displayCmd = [stdioCfg.command, ...stdioCfg.args]
        .join(" ")
        .replace(/[\u0000-\u001f\u007f]/g, " ");
      endpoint = redactStdioDisplayEndpoint(`stdio://${displayCmd}`);
      authType = "none";
      secret = JSON.stringify(stdioCfg);
    } else {
      if (!input.endpoint?.trim()) {
        throw new Error("Enter a valid MCP service URL.");
      }
      endpoint = validateMcpEndpoint(input.endpoint);
      if (input.authType !== "none" && input.authType !== "bearer" && input.authType !== "oauth") {
        throw new Error("Choose no authentication, bearer token, or OAuth.");
      }
      if (input.authType === "bearer" && (!input.secret || input.secret.length > 8_192)) {
        throw new Error("Enter a valid bearer token up to 8,192 characters.");
      }
      if (input.authType === "oauth") {
        // Cancel any lingering interactive OAuth attempts so the fixed callback listener port stays conflict-free.
        this.cancelPendingOAuth();
        const abortController = new AbortController();
        this.pendingOAuthAborts.add(abortController);
        try {
          const state = await beginMcpOAuth(endpoint, {
            scope: input.scopes,
            clientId: input.clientId,
            clientSecret: input.clientSecret,
            signal: abortController.signal,
            openAuthorizationUrl: this.openAuthorizationUrl,
            onCallbackCompleted: this.onOAuthCallbackCompleted,
            fetchFn: this.getOAuthFetchForEndpoint(endpoint),
          });
          secret = JSON.stringify(state);
        } finally {
          this.pendingOAuthAborts.delete(abortController);
        }
      } else if (input.authType === "none") {
        secret = "";
      }
    }

    const candidate: StoredMcpConnection = { id, name, endpoint, authType, secret, updatedAt: Date.now() };
    const runtime = await this.getRuntime(candidate, true);
    try {
      this.vault().saveMcpConnection(candidate);
    } catch (error) {
      await runtime.client.close().catch(() => {});
      this.runtime.delete(id);
      throw error;
    }
    this.connectionErrors.delete(id);
    this.emitStateChanged();
    return {
      id,
      name,
      endpoint,
      transport: transportKind,
      authType,
      status: "connected",
      toolCount: runtime.tools.length,
    };
  }

  async removeServer(id: string): Promise<boolean> {
    await this.closeRuntime(id);
    this.connectionErrors.delete(id);
    const removed = this.vault().deleteMcpConnection(id);
    this.emitStateChanged();
    return removed;
  }

  async callTool(
    serverSlug: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    validateArguments(args);
    const connection = this.findSaved(serverSlug);
    let runtime = await this.ensureFreshRuntime(connection);
    if (runtime.toolsDirty) {
      await this.fetchAndCacheTools(connection.id, runtime);
    }
    if (!runtime.tools.some((tool) => tool.name === toolName)) {
      throw new Error("That tool is not listed by this MCP connection. Refresh its tool list and try again.");
    }
    signal?.throwIfAborted();

    const invokeOnce = async (activeRuntime: RuntimeConnection): Promise<unknown> => {
      const operation = activeRuntime.busy.then(async () => {
        signal?.throwIfAborted();
        const callAbort = new AbortController();
        const onOuterAbort = () => callAbort.abort(signal?.reason);
        signal?.addEventListener("abort", onOuterAbort, { once: true });

        let timeoutId: NodeJS.Timeout | undefined;
        let authStallId: NodeJS.Timeout | undefined;
        let settled = false;
        try {
          const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timeoutId = setTimeout(() => {
              if (settled) return;
              const tail = activeRuntime.getStderrTail?.() ?? "";
              const cleanTail = tail ? ` — stderr: ${sanitizedError(tail, activeRuntime.secrets).slice(0, 260)}` : "";
              const err = new Error(
                `MCP tool "${toolName}" timed out after ${Math.round(TOOL_TIMEOUT_MS / 1000)}s${cleanTail}. Check credentials/sign-in in External Apps.`,
              );
              callAbort.abort(err);
              reject(err);
            }, TOOL_TIMEOUT_MS);
            timeoutId.unref();

            // Fail fast (10s) if a stdio server prints an interactive OAuth/credentials prompt and stalls.
            if (activeRuntime.transportKind === "stdio") {
              authStallId = setTimeout(() => {
                if (settled) return;
                const tail = activeRuntime.getStderrTail?.() ?? "";
                if (STDIO_AUTH_STALL_RE.test(tail)) {
                  const err = new Error(
                    `Local MCP tool "${toolName}" stalled waiting for OAuth/credentials (${sanitizedError(tail, activeRuntime.secrets).slice(0, 280)}). Re-check your credentials JSON in External Apps.`,
                  );
                  callAbort.abort(err);
                  reject(err);
                }
              }, STDIO_AUTH_STALL_MS);
              authStallId.unref();
            }
          });

          const callOptions = {
            signal: callAbort.signal,
            timeout: TOOL_TIMEOUT_MS,
            resetTimeoutOnProgress: false,
            maxTotalTimeout: TOOL_TIMEOUT_MS,
          };
          const result = await Promise.race([
            activeRuntime.client.callTool(
              { name: toolName, arguments: args },
              undefined,
              callOptions,
            ),
            timeoutPromise,
          ]);
          settled = true;
          if (result.isError) {
            const detail = this.extractToolErrorDetail(result.content, activeRuntime.secrets);
            throw new Error(detail ? `The remote MCP tool returned an error: ${detail}` : "The remote MCP tool returned an error.");
          }
          signal?.throwIfAborted();
          const serialized = this.redactSecrets(JSON.stringify(result ?? null), activeRuntime.secrets);
          if (serialized.length > 160_000) {
            return {
              truncated: true,
              excerpt: `${serialized.slice(0, 160_000)}\n[Remote MCP result truncated by Vizzard.]`,
            };
          }
          return JSON.parse(serialized) as unknown;
        } catch (err) {
          settled = true;
          const msg = err instanceof Error ? err.message : String(err ?? "");
          if (/timed out|stalled waiting/i.test(msg)) {
            void this.closeRuntime(connection.id);
          }
          throw err;
        } finally {
          settled = true;
          if (timeoutId) clearTimeout(timeoutId);
          if (authStallId) clearTimeout(authStallId);
          signal?.removeEventListener("abort", onOuterAbort);
        }
      });
      activeRuntime.busy = operation.then(() => undefined, () => undefined);
      return await operation;
    };

    try {
      return await invokeOnce(runtime);
    } catch (error) {
      const unauthorizedOAuth = connection.authType === "oauth" && isUnauthorizedMcpError(error);
      const staleSession = !unauthorizedOAuth && isSessionClosedMcpError(error);
      if (unauthorizedOAuth || staleSession) {
        try {
          if (staleSession) await this.closeRuntime(connection.id);
          const latest = this.findSaved(connection.id);
          runtime = await this.ensureFreshRuntime(latest, unauthorizedOAuth);
          return await invokeOnce(runtime);
        } catch (retryError) {
          const retryMsg = sanitizedError(retryError, runtime.secrets);
          this.connectionErrors.set(connection.id, retryMsg);
          this.emitStateChanged();
          throw new Error(`MCP service "${connection.name}" failed: ${retryMsg}`);
        }
      }
      const message = sanitizedError(error, runtime.secrets);
      this.connectionErrors.set(connection.id, message);
      this.emitStateChanged();
      throw new Error(`MCP service "${connection.name}" failed: ${message}`);
    }
  }

  private extractToolErrorDetail(content: unknown, secrets: string[]): string {
    if (!Array.isArray(content)) return "";
    const texts: string[] = [];
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const raw = (part as { text?: unknown }).text;
        if (typeof raw === "string" && raw.trim()) {
          texts.push(raw.trim());
        }
      }
    }
    if (!texts.length) return "";
    return sanitizedError(texts.join(" | "), secrets).slice(0, 1500);
  }

  private redactSecrets(text: string, secrets: string[]): string {
    let result = text;
    for (const secret of secrets) {
      if (secret.length >= 4) result = result.split(secret).join("[redacted]");
    }
    return result;
  }

  private findSaved(id: string): StoredMcpConnection {
    const connection = this.savedConnections().find((item) => item.id === id);
    if (!connection) throw new Error("That MCP connection is not available.");
    return connection;
  }

  private async ensureFreshRuntime(
    connection: StoredMcpConnection,
    forceOAuthRefresh = false,
  ): Promise<RuntimeConnection> {
    const present = this.runtime.get(connection.id);
    if (present) {
      const oauth = present.oauth;
      const needsRefresh =
        connection.authType === "oauth" &&
        (forceOAuthRefresh ||
          (oauth?.expiresAt !== undefined && oauth.expiresAt <= Date.now() + TOKEN_REFRESH_SKEW_MS));
      if (!needsRefresh) return present;

      const inflight = this.refreshing.get(connection.id);
      if (inflight) return inflight;

      const refreshPromise = (async () => {
        await this.closeRuntime(connection.id);
        return await this.getRuntime(connection, false, true);
      })();
      this.refreshing.set(connection.id, refreshPromise);
      try {
        return await refreshPromise;
      } finally {
        if (this.refreshing.get(connection.id) === refreshPromise) this.refreshing.delete(connection.id);
      }
    }
    return await this.getRuntime(connection, false, forceOAuthRefresh);
  }

  private async getRuntime(
    connection: StoredMcpConnection,
    candidate = false,
    forceOAuthRefresh = false,
  ): Promise<RuntimeConnection> {
    const present = this.runtime.get(connection.id);
    if (present) return present;
    const existing = this.connecting.get(connection.id);
    if (existing) return existing;
    const promise = this.openRuntime(connection, candidate, forceOAuthRefresh);
    this.connecting.set(connection.id, promise);
    this.emitStateChanged();
    try {
      return await promise;
    } finally {
      if (this.connecting.get(connection.id) === promise) this.connecting.delete(connection.id);
      this.emitStateChanged();
    }
  }

  private async fetchAllTools(client: Client, timeoutMs = TOOL_TIMEOUT_MS): Promise<McpToolSummary[]> {
    const tools: McpToolSummary[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const response = await client.listTools(cursor ? { cursor } : {}, { timeout: timeoutMs });
      for (const tool of response.tools) {
        const normalized = normalizeTool(tool);
        if (normalized) tools.push(normalized);
        if (tools.length >= MAX_TOOLS_PER_CONNECTION) break;
      }
      cursor = response.nextCursor;
      if (!cursor || tools.length >= MAX_TOOLS_PER_CONNECTION) break;
    }
    return tools;
  }

  private async fetchAndCacheTools(connectionId: string, runtime: RuntimeConnection): Promise<McpToolSummary[]> {
    const tools = await this.fetchAllTools(runtime.client);
    runtime.tools = tools;
    runtime.toolsDirty = false;
    this.connectionErrors.delete(connectionId);
    return tools.map((tool) => ({ ...tool, inputSchema: structuredClone(tool.inputSchema) }));
  }

  private async openRuntime(
    connection: StoredMcpConnection,
    candidate: boolean,
    forceOAuthRefresh = false,
  ): Promise<RuntimeConnection> {
    if (connection.endpoint.startsWith("stdio://")) {
      const stdioCfg = stdioFromSecret(connection.secret);
      const secrets = [
        connection.secret,
        ...Object.values(stdioCfg.env ?? {}).filter((v) => v.length >= 4),
        ...(stdioCfg.args ?? []).filter((a) => a.length >= 8 && (/(?:token|secret|key|pass|auth|bearer)/i.test(a) || a.startsWith("sk-") || a.startsWith("gh"))),
      ];
      const transport = new StdioClientTransport({
        command: stdioCfg.command,
        args: stdioCfg.args,
        ...(stdioCfg.env ? { env: stdioCfg.env } : {}),
        ...(stdioCfg.cwd ? { cwd: stdioCfg.cwd } : {}),
        stderr: "pipe",
        maxBufferSize: 10 * 1024 * 1024,
      });
      let stderrTail = "";
      let fatalStderrTimer: NodeJS.Timeout | undefined;
      let rejectEarly: ((err: Error) => void) | undefined;
      const earlyFailure = new Promise<never>((_resolve, reject) => {
        rejectEarly = reject;
      });
      earlyFailure.catch(() => {});
      const launchedStdioOAuthUrls = new Set<string>();
      const inspectStdioText = (text: string) => {
        for (const oauthUrl of extractOAuthUrlsFromStdioOutput(text)) {
          if (!launchedStdioOAuthUrls.has(oauthUrl)) {
            launchedStdioOAuthUrls.add(oauthUrl);
            void this.openAuthorizationUrl(oauthUrl).catch(() => {});
          }
        }
        if (STDIO_FATAL_STDERR_RE.test(stderrTail) && !fatalStderrTimer) {
          fatalStderrTimer = setTimeout(() => {
            rejectEarly?.(new Error(sanitizedError(stderrTail.trim(), secrets).slice(0, 320)));
          }, 250);
          fatalStderrTimer.unref();
        }
      };
      transport.stderr?.on("data", (chunk: Buffer | string) => {
        const text = chunk.toString();
        const safeChunk = sanitizedError(text, secrets);
        stderrTail = `${stderrTail}${safeChunk}`.slice(-1_500);
        inspectStdioText(text);
      });
      const authStallTimer = setTimeout(() => {
        if (STDIO_AUTH_STALL_RE.test(stderrTail)) {
          rejectEarly?.(
            new Error(
              `Local MCP server stalled waiting for OAuth/credentials (${sanitizedError(stderrTail.trim(), secrets).slice(0, 280)}). Check your credentials JSON in External Apps.`,
            ),
          );
        }
      }, STDIO_AUTH_STALL_MS);
      authStallTimer.unref();
      const client = new Client({ name: "Vizzard", version: "1.5.10" });
      try {
        await Promise.race([
          client.connect(transport, { timeout: STDIO_CONNECT_TIMEOUT_MS }),
          earlyFailure,
        ]);
      } catch (error) {
        if (fatalStderrTimer) clearTimeout(fatalStderrTimer);
        clearTimeout(authStallTimer);
        const pid = transport.pid ?? undefined;
        await client.close().catch(() => {});
        this.killStdioTree(pid);
        const base = sanitizedError(error, secrets);
        const tail = stderrTail.trim() ? ` (${sanitizedError(stderrTail.trim(), secrets).slice(0, 300)})` : "";
        const msg = tail && !base.includes(stderrTail.trim().slice(0, 40)) ? `${base}${tail}` : base;
        this.connectionErrors.set(connection.id, msg);
        throw new Error(`Could not start local MCP command: ${msg}`);
      }
      try {
        const tools = await Promise.race([
          this.fetchAllTools(client, STDIO_CONNECT_TIMEOUT_MS),
          earlyFailure,
        ]);
        if (fatalStderrTimer) clearTimeout(fatalStderrTimer);
        clearTimeout(authStallTimer);
        const runtime: RuntimeConnection = {
          client,
          tools,
          toolsDirty: false,
          secrets,
          busy: Promise.resolve(),
          transportKind: "stdio",
          stdioPid: transport.pid ?? undefined,
          getStderrTail: () => stderrTail,
        };
        try {
          client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
            runtime.toolsDirty = true;
          });
        } catch {
          // Ignore if transport does not support notification handlers
        }
        client.onclose = () => {
          if (this.runtime.get(connection.id) === runtime) {
            this.runtime.delete(connection.id);
            this.emitStateChanged();
          }
        };
        this.runtime.set(connection.id, runtime);
        this.connectionErrors.delete(connection.id);
        return runtime;
      } catch (error) {
        if (fatalStderrTimer) clearTimeout(fatalStderrTimer);
        clearTimeout(authStallTimer);
        const pid = transport.pid ?? undefined;
        await client.close().catch(() => {});
        this.killStdioTree(pid);
        const safe = sanitizedError(error, secrets);
        this.connectionErrors.set(connection.id, safe);
        throw new Error(`Could not read tools from local MCP command: ${safe}`);
      }
    }

    let secret = connection.secret;
    let authorization: string | undefined;
    let oauth: PersistedOAuthState | undefined;
    if (connection.authType === "bearer") {
      authorization = `Bearer ${secret}`;
    } else if (connection.authType === "oauth") {
      oauth = oauthFromSecret(secret);
      if (
        forceOAuthRefresh ||
        (oauth.expiresAt !== undefined && oauth.expiresAt <= Date.now() + TOKEN_REFRESH_SKEW_MS)
      ) {
        oauth = await refreshMcpOAuth(
          connection.endpoint,
          oauth,
          this.getOAuthFetchForEndpoint(connection.endpoint),
        );
        secret = JSON.stringify(oauth);
        connection = { ...connection, secret, updatedAt: Date.now() };
        if (!candidate) this.vault().saveMcpConnection(connection);
      }
      const accessToken = oauth.tokens?.access_token;
      if (!accessToken) throw new Error("MCP sign-in expired. Reconnect this service.");
      authorization = `Bearer ${accessToken}`;
    }
    const headers: Record<string, string> = authorization ? { Authorization: authorization } : {};
    const fetchFn = this.fetchFn as unknown as typeof fetch;
    const endpoint = new URL(connection.endpoint);
    let client = new Client({ name: "Vizzard", version: "1.5.8" });
    let transportKind: RuntimeConnection["transportKind"] = "streamable-http";
    try {
      await client.connect(
        new StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers },
          fetch: fetchFn,
        }),
        { timeout: CONNECT_TIMEOUT_MS },
      );
    } catch (error) {
      await client.close().catch(() => {});
      if (connection.authType === "oauth" && !forceOAuthRefresh && isUnauthorizedMcpError(error)) {
        return await this.openRuntime(connection, candidate, true);
      }
      const status = Number(Object(error).code);
      if (status < 400 || status >= 500 || status === 401 || status === 403) {
        const safe = sanitizedError(error, [secret]);
        this.connectionErrors.set(connection.id, safe);
        throw new Error(`Could not connect to MCP service: ${safe}`);
      }
      client = new Client({ name: "Vizzard", version: "1.5.8" });
      try {
        await client.connect(
          new SSEClientTransport(endpoint, {
            requestInit: { headers },
            fetch: fetchFn,
          }),
          { timeout: CONNECT_TIMEOUT_MS },
        );
        transportKind = "sse";
        client.onerror = (cause) => {
          if (cause instanceof SseError) {
            this.connectionErrors.set(connection.id, "The legacy MCP SSE connection closed.");
            this.emitStateChanged();
          }
        };
      } catch (fallbackError) {
        await client.close().catch(() => {});
        if (connection.authType === "oauth" && !forceOAuthRefresh && isUnauthorizedMcpError(fallbackError)) {
          return await this.openRuntime(connection, candidate, true);
        }
        const safe = sanitizedError(fallbackError, [secret]);
        this.connectionErrors.set(connection.id, safe);
        throw new Error(`Could not connect to MCP service: ${safe}`);
      }
    }
    try {
      const tools = await this.fetchAllTools(client, CONNECT_TIMEOUT_MS);
      const secrets = [secret];
      if (oauth?.tokens?.access_token) secrets.push(oauth.tokens.access_token);
      if (oauth?.tokens?.refresh_token) secrets.push(oauth.tokens.refresh_token);
      const runtime: RuntimeConnection = {
        client,
        tools,
        toolsDirty: false,
        secrets,
        busy: Promise.resolve(),
        transportKind,
        oauth,
      };
      try {
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          runtime.toolsDirty = true;
        });
      } catch {
        // Ignore if client transport does not support notification handler registration
      }
      client.onclose = () => {
        if (this.runtime.get(connection.id) === runtime) {
          this.runtime.delete(connection.id);
          this.emitStateChanged();
        }
      };
      this.runtime.set(connection.id, runtime);
      this.connectionErrors.delete(connection.id);
      if (oauth && !candidate && secret !== connection.secret) this.vault().saveMcpConnection(connection);
      return runtime;
    } catch (error) {
      await client.close().catch(() => {});
      if (connection.authType === "oauth" && !forceOAuthRefresh && isUnauthorizedMcpError(error)) {
        return await this.openRuntime(connection, candidate, true);
      }
      const safe = sanitizedError(error, [secret]);
      this.connectionErrors.set(connection.id, safe);
      throw new Error(`Could not read tools from MCP service: ${safe}`);
    }
  }

  private killStdioTree(pid?: number): void {
    if (!pid || pid <= 0 || process.platform !== "win32") return;
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    try {
      const child = execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 3_000 },
        () => {},
      );
      child.unref?.();
    } catch {
      // Process tree may already have exited cleanly
    }
  }

  private async closeRuntime(id: string): Promise<void> {
    const runtime = this.runtime.get(id);
    this.runtime.delete(id);
    if (runtime) {
      await runtime.client.close().catch(() => {});
      if (runtime.transportKind === "stdio") this.killStdioTree(runtime.stdioPid);
    }
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPendingOAuth();
    const runtimes = [...this.runtime.values()];
    this.runtime.clear();
    await Promise.allSettled(
      runtimes.map(async (runtime) => {
        await runtime.client.close().catch(() => {});
        if (runtime.transportKind === "stdio") this.killStdioTree(runtime.stdioPid);
      }),
    );
  }
}

