import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  ChatAttachmentSummary,
  ChatLoopState,
  IPCStateSnapshotMap,
  IPCStateTopic,
  UserRequestAnswer,
  UserRequestView,
  Workspace,
} from "../../../shared/types";
import { AiAgentLoop } from "../agent/aiLoop";
import { AgentRateLimiter } from "../agent/rateLimiter";
import { ToolExecutor } from "../agent/toolExecutor";
import { UserRequestsManager } from "../agent/userRequests";
import type { TabPoolManager } from "../browser/tabManager";
import { BrowserControlMcpServer, type BrowserMcpStatus } from "../mcp/browserControlServer";
import { VizzardSpeechProvider } from "../providers/speechProvider";
import { createKeepOutStore } from "../security/keepOutStore";
import { assertPublicAgentUrl, isLiteralPrivateOrLocalUrl } from "../network/ssrfGuard";
import { redactSecretText } from "../security/redaction";
import {
  assertNoDangerousObjectKeys,
  buildSafeSettingsPatch,
  sanitizeSettingsForClient,
} from "../security/settingsSecurity";
import { AppStore } from "../storage/appStore";
import { openVizzardDatabase } from "../storage/database";
import { createSqliteModelTraces } from "../storage/traces";
import { createApprovals, createFailClosedBaselineReview, createTrustGate } from "../trust/trust";
import {
  ExtensionTabPoolAdapter,
  type ChromeTabInfoPayload,
} from "./extensionTabPool";
import type { ExtensionBridgeTransport } from "./remoteDebugger";

const DEFAULT_DAEMON_PORT = 43125;
const DEFAULT_MCP_PORT = 43123;
const CHROME_WORKSPACE_ID = "ws-chrome";

interface WsLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
}

interface WebSocketServerLike {
  handleUpgrade(
    request: IncomingMessage,
    socket: unknown,
    head: Buffer,
    callback: (ws: WsLike) => void,
  ): void;
  close(): void;
}

const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const EXTENSION_ORIGIN_RE = /^(?:chrome|edge)-extension:\/\/([a-p]{32})$/i;
const LOCAL_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

function createWsServer(): WebSocketServerLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const wsMod = require("ws") as {
    WebSocketServer: new (opts: { noServer: boolean; maxPayload?: number }) => WebSocketServerLike;
  };
  return new wsMod.WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
}

function resolveDefaultDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "VizzardExtension", "vizzard-data");
}

function parseAllowedExtensionIds(raw?: string[]): Set<string> {
  const source =
    raw ??
    (process.env.VIZZARD_ALLOWED_EXTENSION_IDS
      ? process.env.VIZZARD_ALLOWED_EXTENSION_IDS.split(",")
      : []);
  const out = new Set<string>();
  for (const item of source) {
    const clean = item.trim().toLowerCase();
    if (/^[a-p]{32}$/.test(clean)) out.add(clean);
  }
  return out;
}

function isAllowedExtensionOrigin(
  origin: string | undefined,
  allowedExtensionIds: Set<string>,
): boolean {
  if (!origin) return false;
  const match = EXTENSION_ORIGIN_RE.exec(origin.trim());
  if (!match) return false;
  const extId = match[1]!.toLowerCase();
  if (allowedExtensionIds.size > 0 && !allowedExtensionIds.has(extId)) {
    return false;
  }
  return true;
}

function isAllowedHostHeader(hostHeader: string | string[] | undefined): boolean {
  if (typeof hostHeader !== "string") return false;
  const match = LOCAL_HOST_HEADER_RE.exec(hostHeader.trim());
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function safeTokenEquals(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match?.[1];
}

function rejectUpgrade(socket: { write?: (data: string) => void; destroy: () => void }, status: number, label: string): void {
  try {
    socket.write?.(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // Ignore write failure on already-closed socket
  }
  socket.destroy();
}

function writeCorsJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  allowedExtensionIds: Set<string>,
): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (origin && isAllowedExtensionOrigin(origin, allowedExtensionIds)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Vary"] = "Origin";
  }
  const json = JSON.stringify(body);
  headers["Content-Length"] = Buffer.byteLength(json);
  res.writeHead(status, headers);
  res.end(json);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 12 * 1024 * 1024) {
      throw Object.assign(new Error("Request body too large."), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Request body must be a JSON object."), { statusCode: 400 });
  }
  return parsed as Record<string, unknown>;
}

export interface ExtensionDaemonHandle {
  daemonPort: number;
  daemonUrl: string;
  authToken: string;
  authTokenPath: string;
  mcpStatus: BrowserMcpStatus;
  tabPool: ExtensionTabPoolAdapter;
  toolExecutor: ToolExecutor;
  aiLoop: AiAgentLoop;
  mcpServer: BrowserControlMcpServer;
  isExtensionConnected(): boolean;
  close(): Promise<void>;
}

export interface ExtensionDaemonOptions {
  port?: number;
  mcpPort?: number;
  dataDir?: string;
  autoStartMcp?: boolean;
  longTaskCheckInMs?: number;
  authToken?: string;
  allowedExtensionIds?: string[];
  allowMissingOrigin?: boolean;
  /** Must be explicitly true to allow daemon clients to submit reply/take-over answers to UserRequests. */
  allowRemoteApprovals?: boolean;
  /** Must be explicitly true to allow daemon clients to open/navigate loopback or private-IP tabs. */
  allowLocalTabs?: boolean;
}

/**
 * Starts Vizzard's standalone Node runtime daemon:
 * - Bridges Chrome tabs + `chrome.debugger` CDP commands over WS `/ws/bridge`
 * - Runs `AgentDomService`, `ToolExecutor`, `AiAgentLoop`, `SpeechProvider`, `AppStore`
 * - Exposes `BrowserControlMcpServer` over HTTP/SSE `/mcp`
 * - Exposes `PreloadBridgeAPI` (`POST /api/invoke`, `GET /api/state`, `WS /ws/state`) for Side Panel & New Tab
 */
export async function startExtensionDaemon(
  options: ExtensionDaemonOptions = {},
): Promise<ExtensionDaemonHandle> {
  const daemonPort = options.port ?? Number(process.env.VIZZARD_DAEMON_PORT || DEFAULT_DAEMON_PORT);
  const mcpPort = options.mcpPort ?? Number(process.env.VIZZARD_MCP_PORT || DEFAULT_MCP_PORT);
  const dataDir = options.dataDir ?? process.env.VIZZARD_EXT_DATA_DIR ?? resolveDefaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const allowedExtensionIds = parseAllowedExtensionIds(options.allowedExtensionIds);
  const configuredToken = (options.authToken ?? process.env.VIZZARD_DAEMON_TOKEN ?? "").trim();
  if (configuredToken && configuredToken.length < 32) {
    throw new Error("Vizzard daemon auth token must be at least 32 characters.");
  }
  const tokenGenerated = !configuredToken;
  const authToken = configuredToken || crypto.randomBytes(32).toString("base64url");
  const authTokenPath = path.join(dataDir, "daemon-auth.token");

  const database = openVizzardDatabase({ dataDir });
  const store = new AppStore(dataDir, { database, safeStorage: null });
  let mcpTokenRef = "";
  const collectSettingsSecrets = (): string[] => {
    const out: string[] = [];
    const push = (val: unknown) => {
      if (typeof val === "string" && val.trim().length >= 4) out.push(val.trim());
    };
    const s = store.getSettings();
    push(s.ai?.apiKey);
    if (Array.isArray(s.ai?.backups)) {
      for (const backup of s.ai.backups) push(backup?.apiKey);
    }
    push(authToken);
    push(mcpTokenRef);
    return out;
  };
  const traces = createSqliteModelTraces({ database, getSecrets: collectSettingsSecrets });
  const keepOutStore = createKeepOutStore({ database });
  const trustGate = createTrustGate({
    database,
    review: createFailClosedBaselineReview(),
  });
  const approvals = createApprovals({ database, secrets: collectSettingsSecrets });

  // Seed provider key from environment strictly in memory (never write env keys to plaintext SQLite).
  const allowPlaintextDaemonKeys = process.env.VIZZARD_ALLOW_PLAINTEXT_DAEMON_KEYS === "1";
  let warnedPlaintextDaemonKey = false;
  let hasInMemoryDaemonKey = false;
  const curSettings = store.getSettings();
  let envSeededApiKey = "";
  if (!curSettings.ai.apiKey) {
    const envOpenAi = process.env.OPENAI_API_KEY?.trim();
    const envGemini = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim();
    const envAnthropic = process.env.ANTHROPIC_API_KEY?.trim();
    if (envGemini) {
      envSeededApiKey = envGemini;
      store.updateSettings(
        {
          ai: { ...curSettings.ai, provider: "gemini", model: "gemini-2.5-flash", apiKey: envGemini },
        },
        undefined,
        { persist: false },
      );
    } else if (envOpenAi) {
      envSeededApiKey = envOpenAi;
      store.updateSettings(
        {
          ai: { ...curSettings.ai, provider: "openai", model: "gpt-4o-mini", apiKey: envOpenAi },
        },
        undefined,
        { persist: false },
      );
    } else if (envAnthropic) {
      envSeededApiKey = envAnthropic;
      store.updateSettings(
        {
          ai: {
            ...curSettings.ai,
            provider: "anthropic",
            model: "claude-sonnet-4-20250514",
            apiKey: envAnthropic,
          },
        },
        undefined,
        { persist: false },
      );
    }
  }

  let bridgeSocket: WsLike | null = null;
  const stateClients = new Set<WsLike>();
  const pendingRpc = new Map<
    string,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const bridgeTransport: ExtensionBridgeTransport = {
    isConnected: () => Boolean(bridgeSocket && bridgeSocket.readyState === 1),
    request<T = unknown>(
      type: string,
      payload: Record<string, unknown>,
      timeoutMs = 15_000,
    ): Promise<T> {
      const sock = bridgeSocket;
      if (!sock || sock.readyState !== 1) {
        return Promise.reject(new Error("Vizzard Chrome extension is not connected."));
      }
      const reqId = crypto.randomUUID();
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(reqId);
          reject(new Error(`Extension bridge RPC timed out: ${type}`));
        }, timeoutMs);
        pendingRpc.set(reqId, {
          resolve: (v) => resolve(v as T),
          reject,
          timer,
        });
        try {
          sock.send(JSON.stringify({ kind: "rpc:req", reqId, type, payload }));
        } catch (err) {
          pendingRpc.delete(reqId);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
  };

  const publishState = <T extends IPCStateTopic>(topic: T, state: IPCStateSnapshotMap[T]): void => {
    const safePayload =
      topic === "settings.state" && state && typeof state === "object"
        ? sanitizeSettingsForClient(state as IPCStateSnapshotMap["settings.state"])
        : state;
    const msg = JSON.stringify({ topic, state: safePayload });
    for (const client of [...stateClients]) {
      if (client.readyState !== 1) {
        stateClients.delete(client);
        continue;
      }
      try {
        client.send(msg);
      } catch {
        stateClients.delete(client);
      }
    }
  };

  const chromeWorkspace: Workspace = {
    id: CHROME_WORKSPACE_ID,
    name: "Chrome Browser",
    accentHex: "#38bdf8",
    isolatedSession: false,
  };

  const publishTabsState = () => {
    publishState("tabs.state", {
      tabs: tabPool.listTabs().map((t) => t.getSnapshot()),
      activeTabId: tabPool.getActiveTabId(),
      splitTabId: null,
      groupedTabIds: [],
      groupLayout: "auto",
      groupRatios: { col: 0.5, row: 0.5 },
      tabGroups: [],
      activeGroupId: null,
      workspaces: [chromeWorkspace],
      activeWorkspaceId: CHROME_WORKSPACE_ID,
    });
  };

  const tabPool = new ExtensionTabPoolAdapter(bridgeTransport, publishTabsState);
  const tabPoolAsMain = tabPool as unknown as TabPoolManager;
  const rateLimiter = new AgentRateLimiter(store);
  let latestUserRequests: UserRequestView[] = [];
  const userRequests = new UserRequestsManager(rateLimiter, (reqs) => {
    latestUserRequests = reqs;
    publishState("chat.userRequests", { requests: reqs });
  });

  const toolExecutor = new ToolExecutor({
    tabPool: tabPoolAsMain,
    userRequests,
    rateLimiter,
    getSettings: () => store.getSettings(),
    keepOutStore,
    trustGate,
    approvals,
    getSecrets: collectSettingsSecrets,
    downloadsDir: path.join(dataDir, "downloads"),
  });

  const aiLoop = new AiAgentLoop({
    tabPool: tabPoolAsMain,
    toolExecutor,
    rateLimiter,
    getSettings: () => store.getSettings(),
    onStateChanged: (state: ChatLoopState) => {
      publishState("chat.state", state);
    },
    onStreamDelta: (delta) => {
      const secrets = collectSettingsSecrets();
      publishState("chat.delta", {
        ...delta,
        text: redactSecretText(delta.text, secrets),
        ...(delta.thinkingText !== undefined
          ? { thinkingText: redactSecretText(delta.thinkingText, secrets) }
          : {}),
      });
    },
    getSecrets: collectSettingsSecrets,
    traces,
    keepOutStore,
    database,
    dataDir,
    longTaskCheckInMs: options.longTaskCheckInMs,
  });

  const speechProvider = new VizzardSpeechProvider(() => store.getSettings().ai);

  const mcpServer = new BrowserControlMcpServer({
    tabPool: tabPoolAsMain,
    toolExecutor,
    isUrlBlocked: (u) => keepOutStore.isBlocked(u),
    port: mcpPort,
    getActiveWorkspaceId: () => CHROME_WORKSPACE_ID,
    getWorkspaces: () => [chromeWorkspace],
  });

  let activeMcpServer: BrowserControlMcpServer = mcpServer;
  let mcpStatus: BrowserMcpStatus = { enabled: false, allowActions: false };
  if (options.autoStartMcp !== false) {
    try {
      mcpStatus = await mcpServer.start({ allowActions: true });
    } catch {
      // Fallback to ephemeral port if 43123 is occupied by Electron Vizzard
      const fallbackMcp = new BrowserControlMcpServer({
        tabPool: tabPoolAsMain,
        toolExecutor,
        isUrlBlocked: (u) => keepOutStore.isBlocked(u),
        port: 0,
        getActiveWorkspaceId: () => CHROME_WORKSPACE_ID,
        getWorkspaces: () => [chromeWorkspace],
      });
      try {
        mcpStatus = await fallbackMcp.start({ allowActions: true });
        activeMcpServer = fallbackMcp;
      } catch (fallbackErr) {
        await fallbackMcp.stop().catch(() => {});
        throw fallbackErr;
      }
    }
    mcpTokenRef = mcpStatus.token || "";
  }

  const getStateSnapshot = (topic: string): unknown => {
    switch (topic) {
      case "chat.state":
        return aiLoop.getState();
      case "chat.userRequests":
        return { requests: latestUserRequests };
      case "tabs.state":
        return {
          tabs: tabPool.listTabs().map((t) => t.getSnapshot()),
          activeTabId: tabPool.getActiveTabId(),
          splitTabId: null,
          groupedTabIds: [],
          groupLayout: "single",
          groupRatios: { col: 0.5, row: 0.5 },
          tabGroups: [],
          activeGroupId: null,
          workspaces: [chromeWorkspace],
          activeWorkspaceId: CHROME_WORKSPACE_ID,
        };
      case "settings.state": {
        return sanitizeSettingsForClient(store.getSettings());
      }
      case "mcp.state":
        return {
          ...mcpStatus,
          token: undefined,
          hasToken: Boolean(mcpStatus.token),
        };
      case "mcp.connections":
        return { connections: [], updatedAt: Date.now() };
      default:
        return {};
    }
  };

  const handleInvoke = async (
    channel: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> => {
    switch (channel) {
      case "chat:send":
        aiLoop.sendUserMessage(
          String(payload.prompt || ""),
          typeof payload.tabId === "string" ? payload.tabId : undefined,
          {
            attachments: Array.isArray(payload.attachments)
              ? (payload.attachments as ChatAttachmentSummary[])
              : undefined,
          },
        );
        return { started: true };
      case "chat:steer":
        aiLoop.steer(String(payload.instruction || ""));
        return { ok: true };
      case "chat:stop":
        aiLoop.stop();
        return { ok: true };
      case "chat:stop-subagent":
        aiLoop.stopSubagent?.(String(payload.subagentId || ""));
        return { ok: true };
      case "chat:continue-decision":
        aiLoop.resolveContinuePrompt?.(
          String(payload.promptId || ""),
          Boolean(payload.continueRunning),
        );
        return { ok: true };
      case "chat:clear":
        aiLoop.clearSession();
        return { ok: true };
      case "chat:new": {
        const state = aiLoop.newChat ? aiLoop.newChat() : (aiLoop.clearSession(), aiLoop.getState());
        return { sessionId: state.sessionId };
      }
      case "chat:select":
        return { ok: aiLoop.selectChat ? aiLoop.selectChat(String(payload.sessionId || "")) : false };
      case "chat:delete":
        aiLoop.deleteChat?.(String(payload.sessionId || ""));
        return { ok: true };
      case "skills:list":
        return aiLoop.listAgentSkills?.(
          typeof payload.domain === "string" ? payload.domain : undefined,
        ) ?? [];
      case "skills:save":
        return aiLoop.saveAgentSkill?.(payload as unknown as Parameters<NonNullable<AiAgentLoop["saveAgentSkill"]>>[0]) ?? null;
      case "skills:delete":
        return { ok: aiLoop.deleteAgentSkill?.(String(payload.idOrSlug || "")) ?? false };
      case "userRequests:answer": {
        const ans = payload.answer as UserRequestAnswer | undefined;
        // Without explicit opt-in, remote daemon clients may only cancel/skip/fail prompts.
        if (
          !options.allowRemoteApprovals &&
          (!ans || (ans.action !== "cancel" && ans.action !== "skip" && ans.action !== "failed"))
        ) {
          throw Object.assign(
            new Error("Remote daemon clients cannot approve, return, or take over user requests without explicit opt-in."),
            { statusCode: 403 },
          );
        }
        return userRequests.answerWithResult(String(payload.requestId || ""), ans as UserRequestAnswer);
      }
      case "tabs:create": {
        const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "about:blank";
        if (rawUrl !== "about:blank") {
          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            throw Object.assign(new Error("Invalid tab URL."), { statusCode: 400 });
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw Object.assign(new Error("Only HTTP(S) or about:blank URLs are permitted."), { statusCode: 400 });
          }
          if (!options.allowLocalTabs) {
            if (isLiteralPrivateOrLocalUrl(parsed.href)) {
              throw Object.assign(
                new Error("Private, loopback, link-local, or credentialed tab URLs are blocked via daemon API."),
                { statusCode: 400 },
              );
            }
            const dnsCheck = await assertPublicAgentUrl(parsed.href, {
              isKeepOutBlocked: (u) => {
                const m = keepOutStore.matchUrl(u);
                return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
              },
            });
            if (!dnsCheck.ok) {
              throw Object.assign(new Error(dnsCheck.reason), { statusCode: 400 });
            }
          }
          keepOutStore.assertAllowed(parsed.href);
        }
        const tab = await tabPool.createTabAsync({
          url: rawUrl,
          focus: payload.focus !== false,
        });
        return tab.getSnapshot();
      }
      case "tabs:close":
        await tabPool.closeTab(String(payload.tabId || ""));
        return { ok: true };
      case "tabs:focus":
        tabPool.focusTab(String(payload.tabId || ""));
        return { ok: true };
      case "tabs:navigate": {
        const navInput = String(payload.input || "").trim();
        if (navInput && navInput !== "about:blank") {
          let parsed: URL | null = null;
          try {
            parsed = new URL(navInput);
          } catch {
            parsed = null;
          }
          if (parsed && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw Object.assign(new Error("Only HTTP(S) navigation URLs are permitted."), { statusCode: 400 });
          }
          if (parsed) {
            if (!options.allowLocalTabs) {
              if (isLiteralPrivateOrLocalUrl(parsed.href)) {
                throw Object.assign(
                  new Error("Private, loopback, link-local, or credentialed tab URLs are blocked via daemon API."),
                  { statusCode: 400 },
                );
              }
              const dnsCheck = await assertPublicAgentUrl(parsed.href, {
                isKeepOutBlocked: (u) => {
                  const m = keepOutStore.matchUrl(u);
                  return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                },
              });
              if (!dnsCheck.ok) {
                throw Object.assign(new Error(dnsCheck.reason), { statusCode: 400 });
              }
            }
            keepOutStore.assertAllowed(parsed.href);
          } else {
            // Check schemeless hosts (including single-label intranet/metadata and decimal/hex IPs).
            const httpsCandidate = `https://${navInput}`;
            const httpCandidate = `http://${navInput}`;
            if (!options.allowLocalTabs) {
              if (isLiteralPrivateOrLocalUrl(httpsCandidate) || isLiteralPrivateOrLocalUrl(httpCandidate)) {
                throw Object.assign(
                  new Error("Private, loopback, link-local, or credentialed tab URLs are blocked via daemon API."),
                  { statusCode: 400 },
                );
              }
              const dnsCheck = await assertPublicAgentUrl(httpsCandidate, {
                isKeepOutBlocked: (u) => {
                  const m = keepOutStore.matchUrl(u);
                  return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                },
              });
              if (!dnsCheck.ok) {
                throw Object.assign(new Error(dnsCheck.reason), { statusCode: 400 });
              }
            }
            keepOutStore.assertAllowed(httpsCandidate);
            keepOutStore.assertAllowed(httpCandidate);
          }
        }
        tabPool.navigateTab(String(payload.tabId || ""), navInput);
        return { ok: true };
      }
      case "tabs:take-over": {
        const tab = tabPool.getTab(String(payload.tabId || ""));
        if (tab) await tab.pauseDriveForUserTakeover();
        return { ok: true };
      }
      case "tabs:hand-back": {
        const tab = tabPool.getTab(String(payload.tabId || ""));
        if (tab) tab.driveForAgent(aiLoop.getState().sessionId);
        return { ok: true };
      }
      case "settings:update": {
        const prev = store.getSettings();
        const nextPatch = buildSafeSettingsPatch(prev, payload, { isDaemon: true });
        const hasBackupKey = Boolean(
          nextPatch.ai &&
            Array.isArray(nextPatch.ai.backups) &&
            nextPatch.ai.backups.some((b) => Boolean(b.apiKey)),
        );
        const hasAnyPlaintextKey = Boolean(nextPatch.ai?.apiKey || hasBackupKey || prev.ai.apiKey || prev.ai.backups?.some((b) => Boolean(b.apiKey)));
        const keepEnvKeyInMemoryOnly = Boolean(
          envSeededApiKey && nextPatch.ai && nextPatch.ai.apiKey === envSeededApiKey,
        );
        if (nextPatch.ai && nextPatch.ai.apiKey && nextPatch.ai.apiKey !== envSeededApiKey) {
          envSeededApiKey = "";
        }
        if (hasAnyPlaintextKey && !allowPlaintextDaemonKeys) {
          hasInMemoryDaemonKey = true;
          if (!warnedPlaintextDaemonKey) {
            warnedPlaintextDaemonKey = true;
            console.warn(
              "[Vizzard Daemon] Keeping daemon API key in memory only (no OS keychain available). Set VIZZARD_ALLOW_PLAINTEXT_DAEMON_KEYS=1 to opt in to disk persistence.",
            );
          }
        } else if (!hasAnyPlaintextKey) {
          hasInMemoryDaemonKey = false;
        }
        const shouldPersist = !keepEnvKeyInMemoryOnly && (!hasInMemoryDaemonKey || allowPlaintextDaemonKeys);
        store.updateSettings(nextPatch, undefined, { persist: shouldPersist });
        const safeSettings = sanitizeSettingsForClient(store.getSettings());
        publishState("settings.state", safeSettings);
        return safeSettings;
      }
      case "speech:status":
        return speechProvider.getStatus();
      case "speech:synthesize":
        return speechProvider.synthesize(
          String(payload.text || ""),
          {
            voice: typeof payload.voice === "string" ? payload.voice : undefined,
            rate: typeof payload.rate === "number" ? payload.rate : undefined,
          },
        );
      case "speech:transcribe": {
        const rawB64 = String(payload.audioBase64 || "").trim();
        if (!rawB64) throw new Error("Empty audio payload.");
        return speechProvider.transcribe(
          Buffer.from(rawB64, "base64"),
          typeof payload.mimeType === "string" ? payload.mimeType : "audio/webm",
        );
      }
      case "mcp:browser-status":
        return {
          ...mcpStatus,
          token: undefined,
          hasToken: Boolean(mcpStatus.token),
        };
      case "mcp:connections-list":
        return [];
      case "companion:set-active":
      case "companion:set-frames":
        return { ok: true };
      default:
        throw Object.assign(new Error(`Unsupported daemon channel: ${channel}`), { statusCode: 400 });
    }
  };

  const httpServer = http.createServer(async (req, res) => {
    if (!isAllowedHostHeader(req.headers.host)) {
      writeCorsJson(req, res, 403, { ok: false, error: "Host not permitted." }, allowedExtensionIds);
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin) {
      if (!isAllowedExtensionOrigin(origin, allowedExtensionIds)) {
        writeCorsJson(req, res, 403, { ok: false, error: "Origin not permitted." }, allowedExtensionIds);
        return;
      }
    } else if (allowedExtensionIds.size > 0 && !options.allowMissingOrigin) {
      writeCorsJson(req, res, 403, { ok: false, error: "Origin required." }, allowedExtensionIds);
      return;
    }
    if (req.method === "OPTIONS") {
      if (!origin) {
        writeCorsJson(req, res, 403, { ok: false, error: "Origin required for preflight." }, allowedExtensionIds);
        return;
      }
      writeCorsJson(req, res, 200, { ok: true }, allowedExtensionIds);
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || "/", `http://127.0.0.1:${daemonPort}`);
    } catch {
      writeCorsJson(req, res, 400, { ok: false, error: "Malformed request URL." }, allowedExtensionIds);
      return;
    }
    const isAuthenticated = safeTokenEquals(extractBearerToken(req), authToken);
    try {
      if (req.method === "GET" && reqUrl.pathname === "/api/health") {
        if (!isAuthenticated) {
          writeCorsJson(req, res, 200, { ok: true }, allowedExtensionIds);
          return;
        }
        writeCorsJson(
          req,
          res,
          200,
          {
            ok: true,
            daemonPort,
            bridgeConnected: bridgeTransport.isConnected(),
            tabCount: tabPool.listTabs().length,
            activeTabId: tabPool.getActiveTabId(),
            mcpStatus: {
              ...mcpStatus,
              token: undefined,
              hasToken: Boolean(mcpStatus.token),
            },
            hasAiKey: Boolean(store.getSettings().ai.apiKey),
            provider: store.getSettings().ai.provider,
            model: store.getSettings().ai.model,
          },
          allowedExtensionIds,
        );
        return;
      }

      if (!isAuthenticated) {
        writeCorsJson(req, res, 401, { ok: false, error: "Unauthorized." }, allowedExtensionIds);
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/state") {
        const topic = (reqUrl.searchParams.get("topic") || "chat.state") as IPCStateTopic;
        writeCorsJson(req, res, 200, { ok: true, state: getStateSnapshot(topic) }, allowedExtensionIds);
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/invoke") {
        const body = await readJsonBody(req);
        const channel = String(body.channel || "");
        assertNoDangerousObjectKeys(body.payload);
        const payload =
          body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
            ? (body.payload as Record<string, unknown>)
            : {};
        const result = await handleInvoke(channel, payload);
        writeCorsJson(req, res, 200, { ok: true, result }, allowedExtensionIds);
        return;
      }

      writeCorsJson(req, res, 404, { ok: false, error: "Not found." }, allowedExtensionIds);
    } catch (err) {
      const status =
        err && typeof err === "object" && typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      writeCorsJson(
        req,
        res,
        status,
        {
          ok: false,
          error: redactSecretText(err instanceof Error ? err.message : String(err), collectSettingsSecrets()),
        },
        allowedExtensionIds,
      );
    }
  });

  const bridgeWss = createWsServer();
  const stateWss = createWsServer();

  httpServer.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {
      try {
        socket.destroy();
      } catch {
        // Ignore already-closed socket
      }
    });
    if (!isAllowedHostHeader(req.headers.host)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin) {
      if (!isAllowedExtensionOrigin(origin, allowedExtensionIds)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
    } else if (allowedExtensionIds.size > 0 && !options.allowMissingOrigin) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || "/", `http://127.0.0.1:${daemonPort}`);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const wsToken = extractBearerToken(req) ?? reqUrl.searchParams.get("token") ?? undefined;
    if (!safeTokenEquals(wsToken, authToken)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    if (reqUrl.pathname === "/ws/bridge") {
      bridgeWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {
          try {
            ws.close();
          } catch {
            // Ignore close error on broken socket
          }
        });
        if (bridgeSocket && bridgeSocket !== ws) {
          try {
            bridgeSocket.close();
          } catch {
            // Ignore
          }
        }
        bridgeSocket = ws;
        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(String(raw)) as {
              kind?: string;
              reqId?: string;
              ok?: boolean;
              result?: unknown;
              error?: string;
              tabs?: ChromeTabInfoPayload[];
              activeTabId?: number | null;
              chromeTabId?: number;
              method?: string;
              params?: Record<string, unknown>;
              sessionId?: string;
              reason?: string;
            };
            if (msg.kind === "rpc:res" && msg.reqId) {
              const entry = pendingRpc.get(msg.reqId);
              if (entry) {
                pendingRpc.delete(msg.reqId);
                clearTimeout(entry.timer);
                if (msg.ok) entry.resolve(msg.result);
                else entry.reject(new Error(msg.error || "Extension bridge error."));
              }
            } else if (msg.kind === "tabs:sync" && Array.isArray(msg.tabs)) {
              tabPool.syncChromeTabs(msg.tabs, msg.activeTabId);
            } else if (msg.kind === "cdp:event" && typeof msg.chromeTabId === "number" && msg.method) {
              tabPool.handleRemoteCdpEvent(
                msg.chromeTabId,
                msg.method,
                msg.params ?? {},
                msg.sessionId,
              );
            } else if (msg.kind === "cdp:detached" && typeof msg.chromeTabId === "number") {
              tabPool.handleRemoteCdpDetach(msg.chromeTabId, msg.reason || "detached");
            }
          } catch {
            // Ignore malformed bridge packet
          }
        });
        ws.on("close", () => {
          if (bridgeSocket === ws) {
            bridgeSocket = null;
            for (const [id, entry] of pendingRpc) {
              pendingRpc.delete(id);
              clearTimeout(entry.timer);
              entry.reject(new Error("Chrome extension bridge disconnected."));
            }
          }
        });
      });
      return;
    }

    if (reqUrl.pathname === "/ws/state") {
      stateWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {
          stateClients.delete(ws);
          try {
            ws.close();
          } catch {
            // Ignore
          }
        });
        stateClients.add(ws);
        ws.on("close", () => stateClients.delete(ws));
      });
      return;
    }

    socket.destroy();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => reject(err);
      httpServer.once("error", onErr);
      httpServer.listen(daemonPort, "127.0.0.1", () => {
        httpServer.off("error", onErr);
        resolve();
      });
    });
  } catch (listenErr) {
    bridgeWss.close();
    stateWss.close();
    await activeMcpServer.stop().catch(() => {});
    if (activeMcpServer !== mcpServer) {
      await mcpServer.stop().catch(() => {});
    }
    speechProvider.dispose();
    database.close();
    throw listenErr;
  }

  // Write auth token atomically ONLY after listening succeeds so EADDRINUSE never breaks a live daemon.
  let existingTokenStat: fs.Stats | null = null;
  try {
    existingTokenStat = fs.lstatSync(authTokenPath);
  } catch (statErr) {
    if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
      bridgeWss.close();
      stateWss.close();
      await activeMcpServer.stop().catch(() => {});
      if (activeMcpServer !== mcpServer) await mcpServer.stop().catch(() => {});
      speechProvider.dispose();
      database.close();
      httpServer.close();
      throw statErr;
    }
  }
  if (existingTokenStat?.isSymbolicLink()) {
    bridgeWss.close();
    stateWss.close();
    await activeMcpServer.stop().catch(() => {});
    if (activeMcpServer !== mcpServer) await mcpServer.stop().catch(() => {});
    speechProvider.dispose();
    database.close();
    httpServer.close();
    throw new Error("Refusing to write daemon auth token through a symbolic link.");
  }
  const tmpTokenPath = `${authTokenPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpTokenPath, authToken, { encoding: "utf8", mode: 0o600 });
  if (process.platform === "win32") {
    try {
      const user = os.userInfo().username;
      const domain = process.env.USERDOMAIN;
      const principal = domain ? `${domain}\\${user}` : user;
      if (principal) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
        const sysRoot = process.env.SystemRoot || "C:\\Windows";
        const icaclsExe = path.join(sysRoot, "System32", "icacls.exe");
        execFileSync(icaclsExe, [tmpTokenPath, "/inheritance:r", "/grant:r", `${principal}:(R,W)`], {
          windowsHide: true,
          stdio: "ignore",
        });
      }
    } catch {
      // Best-effort NTFS ACL hardening before atomic rename
    }
  } else {
    try {
      fs.chmodSync(tmpTokenPath, 0o600);
    } catch {
      // Best-effort POSIX permission clamp
    }
  }
  fs.renameSync(tmpTokenPath, authTokenPath);

  const addr = httpServer.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : daemonPort;

  return {
    daemonPort: actualPort,
    daemonUrl: `http://127.0.0.1:${actualPort}`,
    authToken,
    authTokenPath,
    mcpStatus,
    tabPool,
    toolExecutor,
    aiLoop,
    mcpServer: activeMcpServer,
    isExtensionConnected: () => bridgeTransport.isConnected(),
    close: async () => {
      try {
        aiLoop.stop({ all: true });
      } catch {
        // Ignore
      }
      for (const client of [...stateClients]) {
        try {
          client.close();
        } catch {
          // Ignore
        }
      }
      stateClients.clear();
      if (bridgeSocket) {
        try {
          bridgeSocket.close();
        } catch {
          // Ignore
        }
        bridgeSocket = null;
      }
      bridgeWss.close();
      stateWss.close();
      await activeMcpServer.stop().catch(() => {});
      if (activeMcpServer !== mcpServer) {
        await mcpServer.stop().catch(() => {});
      }
      speechProvider.dispose();
      database.close();
      if (tokenGenerated) {
        try {
          if (fs.existsSync(authTokenPath) && !fs.lstatSync(authTokenPath).isSymbolicLink()) {
            fs.unlinkSync(authTokenPath);
          }
        } catch {
          // Ignore cleanup error
        }
      }
      await new Promise<void>((resolve) => {
        (httpServer as { closeAllConnections?: () => void }).closeAllConnections?.();
        httpServer.close(() => resolve());
      });
    },
  };
}

if (require.main === module) {
  void startExtensionDaemon()
    .then((handle) => {
      console.log(`[Vizzard Daemon] Listening at ${handle.daemonUrl}`);
      console.log(`[Vizzard Daemon] Auth token saved to ${handle.authTokenPath}`);
      console.log(
        `[Vizzard MCP] ${handle.mcpStatus.enabled ? handle.mcpStatus.endpoint : "disabled"}`,
      );
      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[Vizzard Daemon] Failed to start:", err);
      process.exit(1);
    });
}
