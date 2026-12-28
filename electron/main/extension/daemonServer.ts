import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  AiProviderConfig,
  BrowserSettings,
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

function createWsServer(): WebSocketServerLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const wsMod = require("ws") as {
    WebSocketServer: new (opts: { noServer: boolean }) => WebSocketServerLike;
  };
  return new wsMod.WebSocketServer({ noServer: true });
}

function resolveDefaultDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "VizzardExtension", "vizzard-data");
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (/^chrome-extension:\/\/[a-z0-9_-]+$/i.test(origin)) return true;
  if (/^edge-extension:\/\/[a-z0-9_-]+$/i.test(origin)) return true;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return true;
  return false;
}

function writeCorsJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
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
      throw new Error("Request body too large.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export interface ExtensionDaemonHandle {
  daemonPort: number;
  daemonUrl: string;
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
  fs.mkdirSync(dataDir, { recursive: true });

  const database = openVizzardDatabase({ dataDir });
  const store = new AppStore(dataDir, { database, safeStorage: null });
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
    return out;
  };
  const traces = createSqliteModelTraces({ database, getSecrets: collectSettingsSecrets });
  const keepOutStore = createKeepOutStore({ database });
  const trustGate = createTrustGate({
    database,
    review: createFailClosedBaselineReview(),
  });
  const approvals = createApprovals({ database });

  // Seed provider key from environment if configured and store has no key yet
  const curSettings = store.getSettings();
  if (!curSettings.ai.apiKey) {
    const envOpenAi = process.env.OPENAI_API_KEY?.trim();
    const envGemini = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim();
    const envAnthropic = process.env.ANTHROPIC_API_KEY?.trim();
    if (envGemini) {
      store.updateSettings({
        ai: { ...curSettings.ai, provider: "gemini", model: "gemini-2.5-flash", apiKey: envGemini },
      });
    } else if (envOpenAi) {
      store.updateSettings({
        ai: { ...curSettings.ai, provider: "openai", model: "gpt-4o-mini", apiKey: envOpenAi },
      });
    } else if (envAnthropic) {
      store.updateSettings({
        ai: {
          ...curSettings.ai,
          provider: "anthropic",
          model: "claude-sonnet-4-20250514",
          apiKey: envAnthropic,
        },
      });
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
        sock.send(JSON.stringify({ kind: "rpc:req", reqId, type, payload }));
      });
    },
  };

  const publishState = <T extends IPCStateTopic>(topic: T, state: IPCStateSnapshotMap[T]): void => {
    const msg = JSON.stringify({ topic, state });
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
      publishState("chat.delta", delta);
    },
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
      mcpStatus = await fallbackMcp.start({ allowActions: true });
    }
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
        const s = store.getSettings();
        return {
          ...s,
          ai: {
            ...s.ai,
            apiKey: s.ai.apiKey ? "********" : "",
          },
        };
      }
      case "mcp.state":
        return mcpStatus;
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
      case "userRequests:answer":
        return userRequests.answerWithResult(
          String(payload.requestId || ""),
          payload.answer as UserRequestAnswer,
        );
      case "tabs:create": {
        const tab = await tabPool.createTabAsync({
          url: typeof payload.url === "string" ? payload.url : "about:blank",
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
      case "tabs:navigate":
        tabPool.navigateTab(String(payload.tabId || ""), String(payload.input || ""));
        return { ok: true };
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
        const rawPatch = payload as Partial<BrowserSettings>;
        const aiPatch = rawPatch.ai as Partial<AiProviderConfig> | undefined;
        const nextPatch: Partial<BrowserSettings> = {
          ...rawPatch,
          ...(aiPatch
            ? {
                ai: {
                  ...prev.ai,
                  ...aiPatch,
                  apiKey:
                    aiPatch.apiKey && aiPatch.apiKey !== "********"
                      ? aiPatch.apiKey
                      : prev.ai.apiKey,
                },
              }
            : {}),
        };
        const updated = store.updateSettings(nextPatch);
        const safeSettings = getStateSnapshot("settings.state") as BrowserSettings;
        publishState("settings.state", safeSettings);
        return { ...updated, ai: safeSettings.ai };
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
        return mcpStatus;
      case "mcp:connections-list":
        return [];
      case "companion:set-active":
      case "companion:set-frames":
        return { ok: true };
      default:
        return { ok: true };
    }
  };

  const httpServer = http.createServer(async (req, res) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin && !isAllowedOrigin(origin)) {
      writeCorsJson(req, res, 403, { ok: false, error: "Origin not permitted." });
      return;
    }
    if (req.method === "OPTIONS") {
      writeCorsJson(req, res, 200, { ok: true });
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${daemonPort}`);
    try {
      if (req.method === "GET" && reqUrl.pathname === "/api/health") {
        writeCorsJson(req, res, 200, {
          ok: true,
          daemonPort,
          bridgeConnected: bridgeTransport.isConnected(),
          tabCount: tabPool.listTabs().length,
          activeTabId: tabPool.getActiveTabId(),
          mcpStatus,
          hasAiKey: Boolean(store.getSettings().ai.apiKey),
          provider: store.getSettings().ai.provider,
          model: store.getSettings().ai.model,
        });
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/state") {
        const topic = (reqUrl.searchParams.get("topic") || "chat.state") as IPCStateTopic;
        writeCorsJson(req, res, 200, { ok: true, state: getStateSnapshot(topic) });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/invoke") {
        const body = await readJsonBody(req);
        const channel = String(body.channel || "");
        const payload =
          body.payload && typeof body.payload === "object"
            ? (body.payload as Record<string, unknown>)
            : {};
        const result = await handleInvoke(channel, payload);
        writeCorsJson(req, res, 200, { ok: true, result });
        return;
      }

      writeCorsJson(req, res, 404, { ok: false, error: "Not found." });
    } catch (err) {
      writeCorsJson(req, res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const bridgeWss = createWsServer();
  const stateWss = createWsServer();

  httpServer.on("upgrade", (req, socket, head) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin && !isAllowedOrigin(origin)) {
      socket.destroy();
      return;
    }
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${daemonPort}`);
    if (reqUrl.pathname === "/ws/bridge") {
      bridgeWss.handleUpgrade(req, socket, head, (ws) => {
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
        stateClients.add(ws);
        ws.on("close", () => stateClients.delete(ws));
      });
      return;
    }

    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => reject(err);
    httpServer.once("error", onErr);
    httpServer.listen(daemonPort, "127.0.0.1", () => {
      httpServer.off("error", onErr);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : daemonPort;

  return {
    daemonPort: actualPort,
    daemonUrl: `http://127.0.0.1:${actualPort}`,
    mcpStatus,
    tabPool,
    toolExecutor,
    aiLoop,
    mcpServer,
    isExtensionConnected: () => bridgeTransport.isConnected(),
    close: async () => {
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
      await mcpServer.stop().catch(() => {});
      speechProvider.dispose();
      database.close();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}

if (require.main === module) {
  void startExtensionDaemon()
    .then((handle) => {
      console.log(`[Vizzard Daemon] Listening at ${handle.daemonUrl}`);
      console.log(
        `[Vizzard MCP] ${handle.mcpStatus.enabled ? `${handle.mcpStatus.endpoint} (token=${handle.mcpStatus.token})` : "disabled"}`,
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
