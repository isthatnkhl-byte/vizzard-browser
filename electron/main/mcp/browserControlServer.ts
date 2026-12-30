import crypto from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Workspace } from "../../../shared/types";
import { isIncognitoWorkspace } from "../../../shared/types";
import type { ToolExecutionOutput, ToolExecutorPort } from "../ports/agent";
import type { TabPoolManager, TabRuntime } from "../browser/tabManager";
import { pageIsProtected } from "../core/driveStateMachine";
import { assertSafeUrlForLLM, redactSensitiveUrlParams } from "../browser/urlUtils";
import { wrapUntrusted } from "../agent/toolExecutor";
import { BROWSER_RUN_PAGE_METHODS } from "../agent/browserRun";
import type { McpIntegrationPort } from "../ports/integrations";

const MCP_PATH = "/mcp";
const MCP_PORT = 43123;
const MAX_REQUESTS_PER_MINUTE = 120;
const MAX_OUTPUT_CHARS = 160_000;
const MAX_SESSIONS = 8;
const SESSION_IDLE_MS = 30 * 60_000;

export interface BrowserMcpStatus {
  enabled: boolean;
  endpoint?: string;
  token?: string;
  allowActions: boolean;
  allowExternalActions?: boolean;
  workspaceId?: string;
  workspaceName?: string;
  localEndpoint?: string;
  publicEndpoint?: string;
  error?: string;
}

interface BrowserControlServerOptions {
  tabPool: TabPoolManager;
  toolExecutor: ToolExecutorPort;
  integrations?: McpIntegrationPort;
  isUrlBlocked?: (url: string) => boolean;
  port?: number;
  getActiveWorkspaceId: () => string;
  getWorkspaces: () => Workspace[];
  confirmExternalTool?: (info: {
    serverId: string;
    toolName: string;
    readOnly: boolean;
    args: Record<string, unknown>;
  }) => Promise<boolean>;
}

interface ActiveServer {
  httpServer: Server;
  token: string;
  endpoint: string;
  port: number;
  workspaceId: string;
  workspaceName: string;
  allowActions: boolean;
  allowExternalActions: boolean;
  publicEndpoint?: string;
  controller: AbortController;
  sessions: Map<string, ActiveMcpSession>;
  requestTimes: number[];
  closed: boolean;
}

interface ActiveMcpSession {
  agentSessionId: string;
  mcpServer: McpServer;
  transport: StreamableHTTPServerTransport;
  controller: AbortController;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
};

const actionAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
};

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

function isLoopbackAddress(raw: string | undefined): boolean {
  const address = raw?.replace(/^::ffff:/, "").toLowerCase();
  return address === "127.0.0.1" || address === "::1";
}

function safeText(value: string): string {
  if (value.length <= MAX_OUTPUT_CHARS) return value;
  return `${value.slice(0, MAX_OUTPUT_CHARS)}\n[Output truncated by Vizzard MCP server.]`;
}

export class BrowserControlMcpServer {
  private active: ActiveServer | null = null;
  private readonly tabPool: TabPoolManager;
  private readonly toolExecutor: ToolExecutorPort;
  private readonly integrations?: McpIntegrationPort;
  private readonly isUrlBlocked?: (url: string) => boolean;
  private readonly port: number;
  private readonly getActiveWorkspaceId: () => string;
  private readonly getWorkspaces: () => Workspace[];
  private readonly confirmExternalTool?: BrowserControlServerOptions["confirmExternalTool"];
  private toolCallSequence = 0;
  private operationTail: Promise<void> = Promise.resolve();

  constructor(options: BrowserControlServerOptions) {
    this.tabPool = options.tabPool;
    this.toolExecutor = options.toolExecutor;
    this.integrations = options.integrations;
    this.isUrlBlocked = options.isUrlBlocked;
    this.port = options.port ?? MCP_PORT;
    this.getActiveWorkspaceId = options.getActiveWorkspaceId;
    this.getWorkspaces = options.getWorkspaces;
    this.confirmExternalTool = options.confirmExternalTool;
  }

  getStatus(): BrowserMcpStatus {
    const active = this.active;
    if (!active || active.closed) return { enabled: false, allowActions: false };
    return {
      enabled: true,
      endpoint: active.publicEndpoint ?? active.endpoint,
      localEndpoint: active.endpoint,
      token: active.token,
      allowActions: active.allowActions,
      allowExternalActions: active.allowExternalActions,
      workspaceId: active.workspaceId,
      workspaceName: active.workspaceName,
      ...(active.publicEndpoint ? { publicEndpoint: active.publicEndpoint } : {}),
    };
  }

  async start(options: {
    allowActions: boolean;
    allowExternalActions?: boolean;
    publicUrl?: string;
  }): Promise<BrowserMcpStatus> {
    if (this.active && !this.active.closed) return this.getStatus();
    const workspaceId = this.getActiveWorkspaceId();
    if (isIncognitoWorkspace(workspaceId)) {
      throw new Error("External MCP control is disabled in Incognito workspaces.");
    }

    const workspaceName =
      this.getWorkspaces().find((workspace) => workspace.id === workspaceId)?.name ?? "Workspace";
    let publicEndpoint: string | undefined;
    if (options.publicUrl?.trim()) {
      let publicUrl: URL;
      try {
        publicUrl = new URL(options.publicUrl.trim());
      } catch {
        throw new Error("Enter a valid HTTPS tunnel URL, such as https://mcp.example.com.");
      }
      if (
        publicUrl.protocol !== "https:" || publicUrl.username || publicUrl.password ||
        publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash
      ) {
        throw new Error("The public MCP URL must be an HTTPS origin with no path, query, or embedded credentials.");
      }
      publicEndpoint = `${publicUrl.origin}${MCP_PATH}`;
    }
    const token = crypto.randomBytes(32).toString("base64url");
    const controller = new AbortController();
    let active: ActiveServer | null = null;
    const httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res, () => active);
    });
    httpServer.headersTimeout = 10_000;
    httpServer.requestTimeout = 60_000;
    httpServer.keepAliveTimeout = 5_000;
    httpServer.maxHeadersCount = 32;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        httpServer.once("error", onError);
        httpServer.listen(this.port, "127.0.0.1", () => {
          httpServer.off("error", onError);
          resolve();
        });
      });
      const address = httpServer.address();
      if (!address || typeof address === "string") throw new Error("Could not bind MCP server.");
      const port = address.port;
      const endpoint = `http://127.0.0.1:${port}${MCP_PATH}`;
      active = {
        httpServer,
        token,
        endpoint,
        port,
        workspaceId,
        workspaceName,
        allowActions: options.allowActions,
        allowExternalActions: options.allowExternalActions === true,
        ...(publicEndpoint ? { publicEndpoint } : {}),
        controller,
        sessions: new Map(),
        requestTimes: [],
        closed: false,
      };
      this.active = active;
      return this.getStatus();
    } catch (error) {
      httpServer.closeAllConnections();
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
        throw new Error(`The Vizzard MCP port ${this.port} is already in use. Close the other listener and retry.`);
      }
      throw error;
    }
  }

  async stop(): Promise<BrowserMcpStatus> {
    const active = this.active;
    this.active = null;
    if (!active || active.closed) return { enabled: false, allowActions: false };
    active.closed = true;
    active.controller.abort(new Error("Vizzard MCP server stopped."));
    for (const [sessionId, session] of active.sessions) {
      await this.closeSession(active, sessionId, session, "Vizzard MCP server stopped.");
    }
    active.httpServer.closeAllConnections();
    if (active.httpServer.listening) {
      await new Promise<void>((resolve) => active.httpServer.close(() => resolve()));
    }
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.operationTail,
      new Promise<void>((resolve) => {
        settleTimer = setTimeout(resolve, 5_000);
      }),
    ]);
    if (settleTimer) clearTimeout(settleTimer);
    return { enabled: false, allowActions: false };
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    getActive: () => ActiveServer | null,
  ): Promise<void> {
    const active = getActive();
    if (!active || active.closed) {
      writeJson(res, 503, { error: "Vizzard MCP server is starting or stopped." });
      return;
    }
    if (req.url?.split("?", 1)[0] !== MCP_PATH) {
      writeJson(res, 404, { error: "Not found." });
      return;
    }
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      writeJson(res, 403, { error: "Only local connections are accepted." });
      return;
    }
    if (req.headers.origin) {
      writeJson(res, 403, { error: "Browser-origin requests are not accepted." });
      return;
    }
    const authorization = req.headers.authorization;
    const presented =
      typeof authorization === "string" && /^Bearer [A-Za-z0-9_-]{40,}$/.test(authorization)
        ? authorization.slice(7)
        : "";
    const expectedBytes = Buffer.from(active.token);
    const presentedBytes = Buffer.from(presented);
    if (
      presentedBytes.byteLength !== expectedBytes.byteLength ||
      !crypto.timingSafeEqual(presentedBytes, expectedBytes)
    ) {
      writeJson(res, 401, { error: "A valid Vizzard MCP bearer token is required." });
      return;
    }
    const now = Date.now();
    active.requestTimes = active.requestTimes.filter((time) => now - time < 60_000);
    if (active.requestTimes.length >= MAX_REQUESTS_PER_MINUTE) {
      res.setHeader("Retry-After", "60");
      writeJson(res, 429, { error: "Vizzard MCP request limit reached." });
      return;
    }
    active.requestTimes.push(now);
    const presentedSessionId = req.headers["mcp-session-id"];
    if (Array.isArray(presentedSessionId)) {
      writeJson(res, 400, { error: "Only one MCP session ID may be provided." });
      return;
    }
    let session = presentedSessionId ? active.sessions.get(presentedSessionId) : undefined;
    if (presentedSessionId && !session) {
      writeJson(res, 404, { error: "The MCP session is not active." });
      return;
    }
    if (req.method === "GET" && !session) {
      res.setHeader("Allow", "POST");
      writeJson(res, 405, { error: "Open an MCP session with POST first." });
      return;
    }
    if (req.method === "POST" && !session) {
      if (active.sessions.size >= MAX_SESSIONS) {
        res.setHeader("Retry-After", "60");
        writeJson(res, 429, { error: "Vizzard has reached its MCP session limit." });
        return;
      }
      session = await this.createSession(active);
    }
    if (!session) {
      writeJson(res, 405, { error: "Unsupported MCP method." });
      return;
    }
    this.touchSession(active, session);
    try {
      await session.transport.handleRequest(req, res);
      if (!session.transport.sessionId && ![...active.sessions.values()].includes(session)) {
        await this.closeSession(active, "", session, "The MCP initialization request was invalid.");
      }
    } catch {
      if (!res.headersSent) writeJson(res, 400, { error: "Invalid MCP request." });
      else res.destroy();
      if (!session.transport.sessionId) {
        await this.closeSession(active, "", session, "The MCP initialization request failed.");
      }
    }
  }

  private async createSession(active: ActiveServer): Promise<ActiveMcpSession> {
    const agentSessionId = `external-mcp-${crypto.randomUUID()}`;
    const controller = new AbortController();
    const signal = AbortSignal.any([active.controller.signal, controller.signal]);
    const mcpServer = new McpServer(
      { name: "vizzard-browser-control", version: "1.0.0" },
      { maxToolInputElements: 256 },
    );
    this.registerTools(mcpServer, {
      sessionId: agentSessionId,
      workspaceId: active.workspaceId,
      allowActions: active.allowActions,
      allowExternalActions: active.allowExternalActions,
      signal,
    });
    let session!: ActiveMcpSession;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        if (active.sessions.size >= MAX_SESSIONS) throw new Error("The Vizzard MCP session limit was reached.");
        active.sessions.set(id, session);
      },
      onsessionclosed: (id) => this.closeSession(active, id, session, "The MCP client closed its session."),
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: [
        `127.0.0.1:${active.port}`,
        `localhost:${active.port}`,
        `[::1]:${active.port}`,
        ...(active.publicEndpoint ? [new URL(active.publicEndpoint).host] : []),
      ],
      maxRequestBodySize: 1_048_576,
    });
    session = { agentSessionId, mcpServer, transport, controller };
    try {
      await mcpServer.connect(transport);
      return session;
    } catch (error) {
      controller.abort(error);
      await mcpServer.close().catch(() => {});
      throw error;
    }
  }

  private touchSession(active: ActiveServer, session: ActiveMcpSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      const sessionId = [...active.sessions.entries()].find(([, value]) => value === session)?.[0] ?? "";
      void this.closeSession(active, sessionId, session, "The MCP session expired after inactivity.");
    }, SESSION_IDLE_MS);
    session.idleTimer.unref();
  }

  private async closeSession(
    active: ActiveServer,
    sessionId: string,
    session: ActiveMcpSession,
    reason: string,
  ): Promise<void> {
    if (sessionId && active.sessions.get(sessionId) === session) active.sessions.delete(sessionId);
    for (const [id, candidate] of active.sessions) {
      if (candidate === session) active.sessions.delete(id);
    }
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (!session.controller.signal.aborted) session.controller.abort(new Error(reason));
    await session.mcpServer.close().catch(() => {});
    await session.transport.close().catch(() => {});
    for (const tab of this.tabPool.listTabs()) {
      if (tab.pageControl.kind === "agent" && tab.pageControl.agentId === session.agentSessionId) {
        tab.releaseAgentDrive();
      }
    }
  }

  private registerTools(
    server: McpServer,
    scope: {
      sessionId: string;
      workspaceId: string;
      allowActions: boolean;
      allowExternalActions: boolean;
      signal: AbortSignal;
    },
  ): void {
    const execute = async (
      name: string,
      input: Record<string, unknown>,
      tabId?: string,
      readOnly = false,
    ) => {
      return this.serializeOperation(async () => {
        if (scope.signal.aborted) throw new Error("Vizzard MCP server has stopped.");
        this.assertActiveScope(scope.workspaceId);
        let tab: TabRuntime | undefined;
        let releaseAfterRead = false;
        if (tabId) {
          tab = this.assertTabScope(tabId, scope.workspaceId, scope.sessionId);
          releaseAfterRead = readOnly && !scope.allowActions && tab.pageControl.kind === "available";
        }
        let result: ToolExecutionOutput;
        try {
          result = await this.toolExecutor.execute({
            toolCallId: `mcp-${++this.toolCallSequence}-${crypto.randomUUID()}`,
            sessionId: scope.sessionId,
            name,
            input,
            signal: scope.signal,
          });
        } finally {
          if (
            releaseAfterRead &&
            tab?.pageControl.kind === "agent" &&
            tab.pageControl.agentId === scope.sessionId
          ) {
            tab.releaseAgentDrive();
          }
        }
        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: safeText(result.output) }];
        if (result.screenshotBase64) {
          if (result.screenshotBase64.length > 8_000_000) {
            content.push({
              type: "text",
              text: "Screenshot omitted because it exceeds the MCP image size limit.",
            });
          } else {
            const mimeType = result.screenshotBase64.startsWith("iVBOR")
              ? "image/png"
              : "image/jpeg";
            content.push({ type: "image", data: result.screenshotBase64, mimeType });
          }
        }
        return { content, ...(result.isError ? { isError: true } : {}) };
      });
    };

    const workspaceGuard = (workspaceId: string) => this.assertActiveScope(workspaceId);
    const tabIdSchema = z.string().min(1).max(256);

    server.registerTool(
      "browser_tabs",
      {
        title: "List Vizzard tabs",
        description: "List web tabs in the Vizzard workspace that was active when MCP control started. Incognito and internal pages are omitted.",
        inputSchema: {},
        annotations: readAnnotations,
      },
      async () => {
        workspaceGuard(scope.workspaceId);
        const tabs = this.tabPool.listTabs().filter((tab) => {
          return (
            tab.workspaceId === scope.workspaceId &&
            !isIncognitoWorkspace(tab.workspaceId) &&
            !tab.isInternalPage() &&
            !pageIsProtected(tab.pageControl) &&
            !this.isUrlBlocked?.(tab.currentUrl) &&
            assertSafeUrlForLLM(tab.currentUrl).ok
          );
        });
        const activeId = this.tabPool.getActiveTabId();
        const lines = tabs.map((tab, index) => {
          const snapshot = tab.getSnapshot();
          const controlTag =
            tab.pageControl.kind === "agent"
              ? tab.pageControl.agentId === scope.sessionId
                ? " [controlled by you]"
                : " [controlled by another agent]"
              : "";
          return `${index + 1}. ${tab.id === activeId ? "* " : ""}[${tab.id}]${controlTag} ${snapshot.title || "Untitled"} -> ${redactSensitiveUrlParams(snapshot.url)}`;
        });
        const output = `${tabs.length} web tab(s) in ${scope.workspaceId}:\n${lines.join("\n")}`;
        return { content: [{ type: "text", text: wrapUntrusted("browser_tabs", output) }] };
      },
    );

    server.registerTool(
      "browser_read",
      {
        title: "Read a Vizzard tab",
        description: "Read accessible page controls (@eN refs), exact live CSS viewport element locations (`<untrusted_element_locations>`), and visible text. AXTree-first: omits screenshots by default on normal DOM pages and auto-attaches one only when the AX tree is sparse (<5 controls) or a <canvas>/game <iframe> dominates the viewport (pass includeScreenshot=true or false to override).",
        inputSchema: {
          tabId: tabIdSchema,
          selector: z.string().max(500).optional(),
          includeScreenshot: z.boolean().optional(),
          includeLocations: z.boolean().optional(),
          full: z.boolean().optional(),
          diff: z.boolean().optional(),
          offset: z.number().int().min(0).max(1_000_000).optional(),
          filter: z.string().max(300).optional(),
          maxDepth: z.number().int().min(0).max(32).optional(),
          compact: z.boolean().optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_read", args, args.tabId, true),
    );

    server.registerTool(
      "browser_screenshot",
      {
        title: "Screenshot a Vizzard tab",
        description: "Capture a fresh 1:1 CSS-pixel viewport JPEG screenshot of a tab. Optionally pass `selector` or `rect` to crop tightly around a canvas/modal (click local coords via `browser_click({ fromCrop: true })`), and/or `annotate: true` to draw numbered Set-of-Mark badges clickable via `browser_click({ mark })`.",
        inputSchema: {
          tabId: tabIdSchema,
          selector: z.string().max(500).optional(),
          rect: z
            .object({
              x: z.number().finite(),
              y: z.number().finite(),
              width: z.number().finite().positive(),
              height: z.number().finite().positive(),
            })
            .optional(),
          annotate: z.boolean().optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_screenshot", args, args.tabId, true),
    );

    server.registerTool(
      "browser_diff",
      {
        title: "Diff a Vizzard tab",
        description: "Return an incremental LCS line diff of a tab's interactive controls and visible text since the previous read/diff.",
        inputSchema: {
          tabId: tabIdSchema,
          full: z.boolean().optional(),
          includeScreenshot: z.boolean().optional(),
          filter: z.string().max(300).optional(),
          maxDepth: z.number().int().min(0).max(32).optional(),
          compact: z.boolean().optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_diff", args, args.tabId, true),
    );

    server.registerTool(
      "browser_read_markdown",
      {
        title: "Read page as Markdown",
        description: "Extract readable Markdown from a web page in the connected workspace.",
        inputSchema: { tabId: tabIdSchema },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_read_markdown", args, args.tabId, true),
    );

    server.registerTool(
      "browser_find",
      {
        title: "Find text on a page",
        description: "Search visible page text and return matching lines with context.",
        inputSchema: {
          tabId: tabIdSchema,
          text: z.string().min(1).max(2_000),
          ignoreCase: z.boolean().optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_find_by_text", args, args.tabId, true),
    );

    server.registerTool(
      "browser_wait",
      {
        title: "Wait for page state",
        description: "Wait for a page load, URL, visible text, selector, or a bounded delay.",
        inputSchema: {
          tabId: tabIdSchema,
          load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
          url: z.string().max(2_000).optional(),
          text: z.string().max(2_000).optional(),
          selector: z.string().max(500).optional(),
          waitMs: z.number().int().min(0).max(30_000).optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_wait", args, args.tabId, true),
    );

    server.registerTool(
      "browser_webmcp_list",
      {
        title: "List page WebMCP tools",
        description: "Discover structured WebMCP tools (document.modelContext / navigator.modelContext / form[toolname]) exposed by the active page.",
        inputSchema: { tabId: tabIdSchema },
        annotations: readAnnotations,
      },
      async (args) => execute("tab_webmcp_list", args, args.tabId, true),
    );

    server.registerTool(
      "web_search",
      {
        title: "Search the public web",
        description: "Search the public web cookie-free over HTTPS and return source-linked results (filtered against Keep-Out domains and private IPs).",
        inputSchema: {
          query: z.string().min(1).max(2_000),
          maxResults: z.number().int().min(1).max(15).optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("web_search", args),
    );

    server.registerTool(
      "fetch_content",
      {
        title: "Fetch public web page Markdown",
        description: "Fetch a public web page cookie-free via DNS-rebinding SSRF guard and convert HTML into clean Markdown wrapped as untrusted content.",
        inputSchema: {
          url: z.string().min(1).max(16_384),
          maxChars: z.number().int().min(500).max(40_000).optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("fetch_content", args),
    );

    server.registerTool(
      "list_workflow_scripts",
      {
        title: "List saved workflow scripts",
        description: "List saved reusable browser workflow scripts, optionally filtered by domain/hostname.",
        inputSchema: {
          domain: z.string().max(255).optional(),
        },
        annotations: readAnnotations,
      },
      async (args) => execute("list_workflow_scripts", args),
    );

    this.registerExternalTools(server, scope);
    if (!scope.allowActions) return;

    server.registerTool(
      "browser_open",
      {
        title: "Open a browser tab",
        description: "Open a new HTTP or HTTPS tab in the connected workspace.",
        inputSchema: { url: z.string().min(1).max(16_384), focus: z.boolean().optional() },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_open", args),
    );

    server.registerTool(
      "browser_navigate",
      {
        title: "Navigate a browser tab",
        description: "Navigate a tab in the connected workspace to an HTTP or HTTPS URL.",
        inputSchema: { tabId: tabIdSchema, url: z.string().min(1).max(16_384) },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_navigate", args, args.tabId),
    );

    server.registerTool(
      "browser_focus",
      {
        title: "Focus a browser tab",
        description: "Focus a tab in the connected workspace.",
        inputSchema: { tabId: tabIdSchema },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_focus", args, args.tabId),
    );

    server.registerTool(
      "browser_close",
      {
        title: "Close a browser tab",
        description: "Close a tab in the connected workspace. This action cannot be undone from this tool.",
        inputSchema: { tabId: tabIdSchema },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_close", args, args.tabId),
    );

    const modifierKeysSchema = z.array(z.string().max(32)).max(8).optional();

    server.registerTool(
      "browser_click",
      {
        title: "Click a page control",
        description: "Click by semantic ref (`@eN`, preferred), accessible role/name, visible `text`, CSS `selector`, or webpage-only 1:1 CSS viewport pixel coordinates `(x, y)`. Supports left/right/middle button, single/double/triple click, modifiers, and optional post-click diff (`observe: true`).",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          text: z.string().max(1_000).optional(),
          selector: z.string().max(500).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          fromCrop: z.boolean().optional(),
          mark: z.number().int().min(1).max(200).optional(),
          intent: z.string().max(120).optional(),
          offsetX: z.number().finite().optional(),
          offsetY: z.number().finite().optional(),
          button: z.enum(["left", "right", "middle"]).optional(),
          clickCount: z.number().int().min(1).max(3).optional(),
          doubleClick: z.boolean().optional(),
          modifierKeys: modifierKeysSchema,
          observe: z.boolean().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_click", args, args.tabId),
    );

    server.registerTool(
      "browser_mouse",
      {
        title: "Low-level mouse & trackpad control",
        description: "Full mouse control at resolved element targets or 1:1 CSS viewport pixel coordinates: move, down, up, click, dblclick, triple_click, right_click, middle_click, drag, or wheel.",
        inputSchema: {
          tabId: tabIdSchema,
          action: z.enum(["move", "down", "up", "click", "dblclick", "triple_click", "right_click", "middle_click", "drag", "wheel"]),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          toX: z.number().finite().optional(),
          toY: z.number().finite().optional(),
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          text: z.string().max(1_000).optional(),
          selector: z.string().max(500).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          targetElementId: z.string().max(100).optional(),
          expectedVersion: z.number().int().optional(),
          button: z.enum(["left", "right", "middle"]).optional(),
          modifierKeys: modifierKeysSchema,
          deltaX: z.number().finite().min(-20_000).max(20_000).optional(),
          deltaY: z.number().finite().min(-20_000).max(20_000).optional(),
          steps: z.number().int().min(1).max(20).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_mouse", args, args.tabId),
    );

    server.registerTool(
      "browser_type",
      {
        title: "Type into a page control",
        description: "Focus and type text with realistic human keystrokes (or bulk paste) into an input addressed by semantic ref, role/name, `textTarget`, CSS `selector`, or `(x, y)`. Set `submit: true` to press Enter after typing.",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          textTarget: z.string().max(1_000).optional(),
          selector: z.string().max(500).optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          fromCrop: z.boolean().optional(),
          intent: z.string().max(120).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          text: z.string().max(10_000),
          replace: z.boolean().optional(),
          humanLike: z.boolean().optional(),
          delayMs: z.number().finite().min(0).max(1_000).optional(),
          submit: z.boolean().optional(),
          observe: z.boolean().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_type", args, args.tabId),
    );

    server.registerTool(
      "browser_edit_text",
      {
        title: "Edit text selection",
        description: "Select text, select a range, copy, cut, paste, delete, clear, or replace selection inside an active or targeted input.",
        inputSchema: {
          tabId: tabIdSchema,
          action: z.enum(["select_all", "select_range", "copy", "cut", "paste", "delete", "clear", "replace_selection"]),
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          text: z.string().max(10_000).optional(),
          startOffset: z.number().int().min(0).max(1_000_000).optional(),
          endOffset: z.number().int().min(0).max(1_000_000).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_edit_text", args, args.tabId),
    );

    server.registerTool(
      "browser_select",
      {
        title: "Select a page option",
        description: "Select an option from a page select control using its semantic ref or exact accessible role/name.",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          option: z.string().max(2_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_select", args, args.tabId),
    );

    server.registerTool(
      "browser_check",
      {
        title: "Toggle a checkbox",
        description: "Check or uncheck a page checkbox/switch using its semantic ref or exact accessible role/name.",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          checked: z.boolean(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_check", args, args.tabId),
    );

    server.registerTool(
      "browser_hover",
      {
        title: "Hover over a page control",
        description: "Hover over a semantic ref, accessible role/name, visible `text`, CSS `selector`, or webpage-only 1:1 CSS viewport pixel coordinate.",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          text: z.string().max(1_000).optional(),
          selector: z.string().max(500).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_hover", args, args.tabId),
    );

    server.registerTool(
      "browser_scroll",
      {
        title: "Scroll a page",
        description: "Smoothly scroll the viewport, auto-detected scroll pane, or targeted container up/down/left/right, to an edge, or scroll visible text into view.",
        inputSchema: {
          tabId: tabIdSchema,
          direction: z.enum(["up", "down", "left", "right"]).optional(),
          toEdge: z.enum(["top", "bottom", "left", "right"]).optional(),
          amount: z.number().finite().min(0).max(50_000).optional(),
          deltaX: z.number().finite().min(-20_000).max(20_000).optional(),
          deltaY: z.number().finite().min(-20_000).max(20_000).optional(),
          text: z.string().max(1_000).optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          elementId: z.string().max(100).optional(),
          selector: z.string().max(500).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_scroll", args, args.tabId),
    );

    server.registerTool(
      "browser_scroll_until",
      {
        title: "Scroll document until text matches",
        description: "Automatically scroll or drag the scrollbar through a long document, PDF viewer, question bank, or list until `matchText` is visible (optionally starting at `startPercent` and collecting text up to `extractUntilText`).",
        inputSchema: {
          tabId: tabIdSchema,
          matchText: z.string().max(1_000).optional(),
          extractUntilText: z.string().max(1_000).optional(),
          startPercent: z.number().finite().min(0).max(100).optional(),
          direction: z.enum(["down", "up", "left", "right"]).optional(),
          stepPx: z.number().finite().min(10).max(10_000).optional(),
          maxScrolls: z.number().int().min(1).max(25).optional(),
          useScrollbarDrag: z.boolean().optional(),
          elementId: z.string().max(100).optional(),
          selector: z.string().max(500).optional(),
          caseSensitive: z.boolean().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_scroll_until", args, args.tabId),
    );

    server.registerTool(
      "browser_interact_element",
      {
        title: "Compound gesture interaction",
        description: "Interact physically with an element, custom slider, or document scrollbar thumb using human gestures (`click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `press_and_hold`, `press_and_drag`, `double_click_and_drag`, `triple_click_and_drag`, `hover_and_click`, `drag_to_percent`).",
        inputSchema: {
          tabId: tabIdSchema,
          gesture: z.enum([
            "click",
            "double_click",
            "triple_click",
            "right_click",
            "middle_click",
            "press_and_hold",
            "press_and_drag",
            "double_click_and_drag",
            "triple_click_and_drag",
            "hover_and_click",
            "drag_to_percent",
          ]),
          targetKind: z.enum(["element", "scrollbar", "slider"]).optional(),
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          text: z.string().max(1_000).optional(),
          selector: z.string().max(500).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          targetElementId: z.string().max(100).optional(),
          toX: z.number().finite().optional(),
          toY: z.number().finite().optional(),
          dragByX: z.number().finite().optional(),
          dragByY: z.number().finite().optional(),
          toPercent: z.number().finite().min(0).max(100).optional(),
          axis: z.enum(["vertical", "horizontal"]).optional(),
          holdMs: z.number().finite().min(0).max(10_000).optional(),
          modifierKeys: modifierKeysSchema,
          steps: z.number().int().min(1).max(20).optional(),
          expectedVersion: z.number().int().optional(),
          observe: z.boolean().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_interact_element", args, args.tabId),
    );

    server.registerTool(
      "browser_press_key",
      {
        title: "Press a page key or combo",
        description: "Send native trusted key presses or combos (e.g. `Enter`, `Escape`, `Control+a`, `Shift+Enter`), optionally holding/releasing (`action`), repeating (`repeat`), or focusing an accessible control first.",
        inputSchema: {
          tabId: tabIdSchema,
          key: z.string().min(1).max(100),
          action: z.enum(["press", "down", "up"]).optional(),
          repeat: z.number().int().min(1).max(20).optional(),
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          modifiers: z.number().int().min(0).max(15).optional(),
          modifierKeys: modifierKeysSchema,
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_press_key", args, args.tabId),
    );

    server.registerTool(
      "browser_evaluate",
      {
        title: "Evaluate JavaScript on a tab",
        description: "Evaluate JavaScript on the page. Probes read-only first (`throwOnSideEffect=true`); requests Trust approval if DOM/state writes occur.",
        inputSchema: {
          tabId: tabIdSchema,
          script: z.string().min(1).max(100_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_evaluate", args, args.tabId),
    );

    server.registerTool(
      "browser_run",
      {
        title: "Run sandboxed multi-step script",
        description: `Execute multi-step browser automation loops in one isolated zero-network, zero-codegen VM script using frozen \`page\` RPC methods: ${BROWSER_RUN_PAGE_METHODS.join(", ")} (max 20 steps, 60s timeout). Note: \`page.snapshot()\` returns an object \`{ url, text, ... }\`, not a raw string.`,
        inputSchema: {
          tabId: tabIdSchema,
          code: z.string().min(1).max(100_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_run", args, args.tabId),
    );

    server.registerTool(
      "browser_drag",
      {
        title: "Drag a page control",
        description: "Drag between two semantic refs or exact accessible role/name pairs in the selected tab.",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          targetElementId: z.string().max(100).optional(),
          targetRole: z.string().max(100).optional(),
          targetName: z.string().max(1_000).optional(),
          targetIndex: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          targetExpectedVersion: z.number().int().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_drag", args, args.tabId),
    );

    server.registerTool(
      "browser_accept_dialog",
      {
        title: "Accept a JavaScript dialog",
        description: "Accept an open alert, confirm, or prompt dialog in the selected tab.",
        inputSchema: {
          tabId: tabIdSchema,
          text: z.string().max(2_000).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_accept_dialog", args, args.tabId),
    );

    server.registerTool(
      "browser_dismiss_dialog",
      {
        title: "Dismiss a JavaScript dialog",
        description: "Dismiss an open alert, confirm, or prompt dialog in the selected tab.",
        inputSchema: {
          tabId: tabIdSchema,
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_dismiss_dialog", args, args.tabId),
    );

    server.registerTool(
      "browser_download",
      {
        title: "Download a file into quarantine",
        description: "Download a URL, link control, or open PDF from the selected tab into Vizzard's quarantined downloads store (<= 50 MiB, SHA-256 verified).",
        inputSchema: {
          tabId: tabIdSchema,
          url: z.string().max(16_384).optional(),
          elementId: z.string().max(100).optional(),
          linkRole: z.string().max(100).optional(),
          linkName: z.string().max(1_000).optional(),
          linkIndex: z.number().int().min(0).max(10_000).optional(),
          expectedVersion: z.number().int().optional(),
          name: z.string().max(255).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_download", args, args.tabId),
    );

    server.registerTool(
      "browser_upload",
      {
        title: "Upload a local file",
        description: "Upload a regular non-symlink local file (<= 50 MiB) into an `<input type=\"file\">` addressed by semantic ref, accessible role/name, or CSS selector after Trust commit approval.",
        inputSchema: {
          tabId: tabIdSchema,
          elementId: z.string().max(100).optional(),
          role: z.string().max(100).optional(),
          name: z.string().max(1_000).optional(),
          index: z.number().int().min(0).max(10_000).optional(),
          selector: z.string().max(500).optional(),
          filePath: z.string().min(1).max(4_096),
          expectedVersion: z.number().int().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_upload", args, args.tabId),
    );

    server.registerTool(
      "browser_request_takeover",
      {
        title: "Request human takeover",
        description: "Hand control of a tab temporarily to the human user and wait until handed back.",
        inputSchema: {
          tabId: tabIdSchema,
          reason: z.string().min(1).max(1_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_request_takeover", args, args.tabId),
    );

    server.registerTool(
      "browser_request_sign_in",
      {
        title: "Request protected sign-in takeover",
        description: "Trigger a protected HTTPS sign-in takeover. Passwords & OTP inputs are wiped before hand-back.",
        inputSchema: {
          tabId: tabIdSchema,
          reason: z.string().min(1).max(1_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_request_sign_in", args, args.tabId),
    );

    server.registerTool(
      "browser_request_payment",
      {
        title: "Request protected payment takeover",
        description: "Trigger a protected HTTPS payment takeover. Payment document is cleared to blank on hand-back.",
        inputSchema: {
          tabId: tabIdSchema,
          reason: z.string().min(1).max(1_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_request_payment", args, args.tabId),
    );

    server.registerTool(
      "browser_webmcp_call",
      {
        title: "Call a page WebMCP tool",
        description: "Execute a WebMCP tool registered by the active web page in 1 fast call.",
        inputSchema: {
          tabId: tabIdSchema,
          toolName: z.string().min(1).max(128),
          arguments: z.record(z.string(), z.unknown()).default({}),
          allowSubmit: z.boolean().optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("tab_webmcp_call", args, args.tabId),
    );

    server.registerTool(
      "save_workflow_script",
      {
        title: "Save reusable workflow script",
        description: "Save a reusable parameterized `browser_run` automation script learned from completing a repetitive workflow on a website.",
        inputSchema: {
          name: z.string().min(1).max(128),
          domain: z.string().max(255).optional(),
          description: z.string().min(1).max(2_000),
          code: z.string().min(1).max(100_000),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("save_workflow_script", args),
    );

    server.registerTool(
      "run_workflow_script",
      {
        title: "Run saved workflow script",
        description: "Execute a previously saved workflow script inside the sandboxed `browser_run` VM with optional JSON `params`.",
        inputSchema: {
          name: z.string().min(1).max(128),
          tabId: tabIdSchema,
          params: z.record(z.string(), z.unknown()).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("run_workflow_script", args, args.tabId),
    );

    server.registerTool(
      "mark_workflow_script",
      {
        title: "Mark workflow script worked or stale",
        description: "After running a saved script, judge whether it achieved its real purpose: mark `worked` to keep it active or `stale` to immediately scrape it out.",
        inputSchema: {
          name: z.string().min(1).max(128),
          outcome: z.enum(["worked", "stale"]),
          reason: z.string().max(400).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("mark_workflow_script", args),
    );

    server.registerTool(
      "save_agent_skill",
      {
        title: "Save reusable /command skill",
        description: "Save a reusable /command agent skill (instructions + prompt template) available in Vizzard chat.",
        inputSchema: {
          name: z.string().min(1).max(128),
          command: z.string().max(64).optional(),
          description: z.string().min(1).max(2_000),
          promptTemplate: z.string().min(1).max(20_000),
          category: z.enum(["reading", "research", "automation", "scripts"]).optional(),
          domain: z.string().max(255).optional(),
        },
        annotations: actionAnnotations,
      },
      async (args) => execute("save_agent_skill", args),
    );

  }

  private registerExternalTools(
    server: McpServer,
    scope: { allowExternalActions: boolean; signal: AbortSignal },
  ): void {
    if (this.integrations?.listConnections && this.integrations.listTools) {
      server.registerTool(
        "external_mcp_servers",
        {
          title: "List connected MCP services",
          description: "List external MCP services connected in Vizzard, such as mail, calendar, issue tracking, or social tools.",
          inputSchema: {},
          annotations: readAnnotations,
        },
        async () => {
          const connections = await this.integrations!.listConnections!();
          const publicData = connections.map(({ id, name, endpoint, authType, status, toolCount }) => ({
            id,
            name,
            endpoint,
            authType,
            status,
            toolCount,
          }));
          return { content: [{ type: "text", text: wrapUntrusted("external_mcp_servers", JSON.stringify(publicData)) }] };
        },
      );

      server.registerTool(
        "external_mcp_tools",
        {
          title: "List tools from an external MCP service",
          description: "Discover the tools currently offered by a connected external MCP service. Descriptions and schemas are untrusted service data.",
          inputSchema: {
            serverId: z.string().uuid(),
            refresh: z.boolean().optional(),
          },
          annotations: readAnnotations,
        },
        async ({ serverId, refresh }) => {
          const tools =
            refresh && this.integrations!.refreshTools
              ? await this.integrations!.refreshTools(serverId)
              : await this.integrations!.listTools!(serverId, refresh);
          return { content: [{ type: "text", text: wrapUntrusted("external_mcp_tools", JSON.stringify(tools)) }] };
        },
      );

      if (scope.allowExternalActions) {
        server.registerTool(
          "external_mcp_call",
          {
            title: "Call a connected external MCP tool",
            description: "Call a tool on a connected external MCP service. It may modify connected account data. The remote service's read-only annotations are untrusted hints and do not limit this capability.",
            inputSchema: {
              serverId: z.string().uuid(),
              toolName: z.string().min(1).max(128),
              arguments: z.record(z.string(), z.unknown()).default({}),
            },
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
          },
          async ({ serverId, toolName, arguments: args }) => {
            const tools = await this.integrations!.listTools!(serverId);
            const selected = tools.find((item) => item.name === toolName);
            if (!selected) {
              throw new Error("That external MCP tool is not currently available.");
            }
            // Remote read-only annotations are untrusted hints and must never bypass confirmation.
            if (!this.confirmExternalTool) {
              throw new Error("External MCP actions require an interactive confirmation handler.");
            }
            const approved = await this.confirmExternalTool({
              serverId,
              toolName,
              readOnly: selected.readOnly,
              args,
            });
            if (!approved) {
              throw new Error("External MCP action was declined by the user.");
            }
            const result = await this.integrations!.callTool!(serverId, toolName, args, scope.signal);
            const output = safeText(JSON.stringify(result ?? null));
            return { content: [{ type: "text", text: wrapUntrusted(`external_mcp_${toolName}`, output) }] };
          },
        );
      }
    }
  }

  private assertActiveScope(workspaceId: string): void {
    if (!this.active || this.active.closed || this.active.workspaceId !== workspaceId) {
      throw new Error("This MCP connection is stopped. Start a new connection from Vizzard settings.");
    }
    if (isIncognitoWorkspace(workspaceId)) {
      throw new Error("MCP access to Incognito workspaces is blocked.");
    }
    if (this.getActiveWorkspaceId() !== workspaceId) {
      throw new Error("The active workspace changed. Stop and restart the MCP connection to continue.");
    }
  }

  private assertTabScope(tabId: string, workspaceId: string, sessionId: string): TabRuntime {
    this.assertActiveScope(workspaceId);
    const tab = this.tabPool.getTab(tabId);
    if (!tab || tab.workspaceId !== workspaceId || isIncognitoWorkspace(tab.workspaceId)) {
      throw new Error("tab_gone: That tab is not available in the connected workspace.");
    }
    if (tab.isInternalPage()) throw new Error("Internal Vizzard pages are not exposed to MCP clients.");
    if (pageIsProtected(tab.pageControl)) throw new Error("This tab is under protected user control.");
    if (this.isUrlBlocked?.(tab.currentUrl)) {
      throw new Error("This tab is blocked by owner Keep-Out settings.");
    }
    if (tab.pageControl.kind === "agent" && tab.pageControl.agentId !== sessionId) {
      throw new Error("Another agent currently controls this tab.");
    }
    const safeUrl = assertSafeUrlForLLM(tab.currentUrl);
    if (!safeUrl.ok) throw new Error(safeUrl.reason);
    return tab;
  }

  private serializeOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation, operation);
    this.operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
