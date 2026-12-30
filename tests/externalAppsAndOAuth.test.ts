import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { createServer } from "node:http";
import {
  EXTERNAL_APPS_CATALOG,
  EXTERNAL_APP_CATEGORIES,
  getConnectionFaviconUrl,
  getExternalAppFaviconUrl,
  matchCatalogAppForConnection,
} from "../shared/externalApps";
import {
  applyAtMention,
  detectAtMention,
} from "../src/components/AppMentionComposerPopup";
import {
  resolveHubSectionForTab,
  saveHubSectionForTab,
} from "../src/components/InternalPages";
import { beginMcpOAuth } from "../electron/main/mcp/oauthDiscovery";
import { McpManager } from "../electron/main/mcp/mcpManager";
import {
  extractOAuthUrlsFromStdioOutput,
  findExternalSystemBrowser,
  launchSystemBrowserOAuth,
  validateExternalOAuthUrl,
} from "../electron/main/mcp/systemBrowserOAuth";
import type { StoredMcpConnection, VaultPort } from "../electron/main/ports/vault";

function makeMemoryVault(): VaultPort {
  const rows = new Map<string, StoredMcpConnection>();
  return {
    isEncryptionAvailable: () => true,
    listEntries: () => [],
    upsertEntry: () => ({ id: "v-1", workspaceId: "ws-default", origin: "", username: "", updatedAt: Date.now() }),
    getCredentials: () => null,
    deleteEntry: () => false,
    clearWorkspace: () => {},
    setTotpSecret: () => false,
    getTotpCode: () => null,
    listMcpConnections: () => [...rows.values()],
    saveMcpConnection: (conn) => {
      rows.set(conn.id, conn);
    },
    deleteMcpConnection: (id) => rows.delete(id),
  };
}

describe("External Apps Catalog & Streamlined OAuth MCP Workflow", () => {
  it("exposes valid curated categories, unique app IDs, and connection matching", () => {
    const ids = new Set<string>();
    const categoryIds = new Set(EXTERNAL_APP_CATEGORIES.map((c) => c.id));
    expect(EXTERNAL_APPS_CATALOG.length).toBeGreaterThanOrEqual(20);

    for (const app of EXTERNAL_APPS_CATALOG) {
      expect(ids.has(app.id)).toBe(false);
      ids.add(app.id);
      expect(categoryIds.has(app.category)).toBe(true);
      expect(app.prompts.length).toBeGreaterThanOrEqual(2);
      if (app.transport === "http" && app.endpoint) {
        expect(() => new URL(app.endpoint!)).not.toThrow();
      }
      if (app.transport === "stdio") {
        expect(app.stdioPreset?.command).toBeTruthy();
        expect(app.stdioPreset?.args.length).toBeGreaterThan(0);
      }
    }

    expect(
      matchCatalogAppForConnection({
        name: "My Linear Workspace",
        endpoint: "https://mcp.linear.app/mcp/",
      })?.id,
    ).toBe("linear");

    expect(
      matchCatalogAppForConnection({
        name: "Slack Workspace",
        endpoint: "stdio://npx -y @modelcontextprotocol/server-slack",
      })?.id,
    ).toBe("slack");

    // Ambient Google S2 favicon fetches are disabled to avoid leaking connected MCP domains outside workspace VPN/Tor.
    const linear = EXTERNAL_APPS_CATALOG.find((a) => a.id === "linear")!;
    expect(getExternalAppFaviconUrl(linear.domain)).toBe("");
    expect(
      getConnectionFaviconUrl({
        name: "My Custom Team",
        endpoint: "https://mcp.figma.com/mcp",
      }),
    ).toBeUndefined();

    const gmail = EXTERNAL_APPS_CATALOG.find((a) => a.id === "gmail")!;
    expect(gmail.stdioPreset?.envFields[0]?.isJsonFile).toBe(true);
  });

  it("detects and applies @app mentions in chat without false-triggering on email addresses", () => {
    expect(detectAtMention("hello@", 6)).toBeNull();
    expect(detectAtMention("email user@gmail.com", 20)).toBeNull();

    const startMatch = detectAtMention("@", 1);
    expect(startMatch).toEqual({ start: 0, end: 1, query: "" });

    const midMatch = detectAtMention("Summarize unread via @Gm", 24);
    expect(midMatch).toEqual({ start: 21, end: 24, query: "Gm" });

    const applied = applyAtMention("Summarize unread via @Gm right now", midMatch!, "Gmail");
    expect(applied.nextValue).toBe("Summarize unread via @Gmail right now");
    expect(applied.nextCursor).toBe(28);
  });

  it("persists Settings Hub section per tab across tab switches instead of resetting to Google Profile", () => {
    expect(resolveHubSectionForTab("vizzard://profile", "tab-hub-1")).toBe("profile");

    // User switches section inside Settings Hub to AI Engine
    saveHubSectionForTab("tab-hub-1", "vizzard://profile", "ai");
    // Switching to another tab and coming back to tab-hub-1 retains 'ai'
    expect(resolveHubSectionForTab("vizzard://profile", "tab-hub-1")).toBe("ai");

    // Explicit URL section navigation overrides when URL changes
    expect(resolveHubSectionForTab("vizzard://settings?section=passwords", "tab-hub-1")).toBe("passwords");
    saveHubSectionForTab("tab-hub-1", "vizzard://settings?section=passwords", "external-apps");
    expect(resolveHubSectionForTab("vizzard://settings?section=passwords", "tab-hub-1")).toBe("external-apps");
  });

  it("completes 1-click OAuth PKCE + DCR end-to-end including safe redirect & resource checks", async () => {
    let seenCodeChallenge = "";
    let seenRedirectUri = "";
    let seenState = "";
    let authPort = 0;

    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${authPort}`);
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            resource: `http://127.0.0.1:${authPort}/mcp`,
            authorization_servers: [`http://127.0.0.1:${authPort}`],
          }),
        );
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(302, { Location: "/oauth-meta" });
        res.end();
        return;
      }
      if (url.pathname === "/oauth-meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${authPort}`,
            authorization_endpoint: `http://127.0.0.1:${authPort}/authorize`,
            token_endpoint: `http://127.0.0.1:${authPort}/token`,
            registration_endpoint: `http://127.0.0.1:${authPort}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (url.pathname === "/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "dyn-client-123",
            redirect_uris: [seenRedirectUri || "http://127.0.0.1:43124/oauth/callback"],
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const verifier = params.get("code_verifier") ?? "";
          const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
          expect(challenge).toBe(seenCodeChallenge);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "acc-live-token",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "ref-live-token",
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Server bind failed");
    authPort = addr.port;

    try {
      const oauthState = await beginMcpOAuth(`http://127.0.0.1:${authPort}/mcp`, {
        fetchFn: (input, init) => fetch(input, init),
        openAuthorizationUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          seenCodeChallenge = parsed.searchParams.get("code_challenge") ?? "";
          seenRedirectUri = parsed.searchParams.get("redirect_uri") ?? "";
          seenState = parsed.searchParams.get("state") ?? "";
          // Simulate browser redirect back to local callback listener
          const cb = new URL(seenRedirectUri);
          cb.searchParams.set("code", "auth-code-999");
          cb.searchParams.set("state", seenState);
          const cbRes = await fetch(cb.href);
          expect(cbRes.status).toBe(200);
        },
      });

      expect(oauthState.tokens?.access_token).toBe("acc-live-token");
      expect(oauthState.tokens?.refresh_token).toBe("ref-live-token");
      expect(oauthState.clientInformation?.client_id).toBe("dyn-client-123");
      expect(oauthState.verifier).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("aborts pending OAuth immediately when AbortSignal fires and classifies missing DCR cleanly", async () => {
    let port = 0;
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${port}`,
            authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
            token_endpoint: `http://127.0.0.1:${port}/token`,
            response_types_supported: ["code"],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Server bind failed");
    port = addr.port;

    try {
      await expect(
        beginMcpOAuth(`http://127.0.0.1:${port}/mcp`, {
          fetchFn: (input, init) => fetch(input, init),
          openAuthorizationUrl: async () => {},
        }),
      ).rejects.toThrow(/CLIENT_ID_REQUIRED/i);

      const abortController = new AbortController();
      const pending = beginMcpOAuth(`http://127.0.0.1:${port}/mcp`, {
        clientId: "static-id",
        signal: abortController.signal,
        fetchFn: (input, init) => fetch(input, init),
        openAuthorizationUrl: async () => {
          setTimeout(() => abortController.abort(new Error("MCP sign-in was cancelled.")), 30);
        },
      });
      await expect(pending).rejects.toThrow(/cancelled/i);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("McpManager probes local n8n availability and cancels pending OAuth on demand", async () => {
    let n8nPort = 0;
    const n8nMock = createServer((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource/mcp-server/http") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ resource: `http://127.0.0.1:${n8nPort}/mcp-server/http` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => n8nMock.listen(0, "127.0.0.1", () => resolve()));

    const vault = makeMemoryVault();
    const onStateChanged = vi.fn();
    const mgr = new McpManager({
      getVault: () => vault,
      openAuthorizationUrl: async () => {},
      onStateChanged,
    });

    try {
      const probe = await mgr.probeLocalN8n();
      expect(typeof probe.found).toBe("boolean");
      expect(probe.endpoint).toBe("http://127.0.0.1:5678/mcp-server/http");
      expect(mgr.cancelPendingOAuth()).toBe(0);
    } finally {
      await mgr.close();
      await new Promise<void>((resolve) => n8nMock.close(() => resolve()));
    }
  });

  it("validates and launches system-browser OAuth cleanly and extracts stdio Google OAuth links", async () => {
    const opened: string[] = [];
    await launchSystemBrowserOAuth("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz", {
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    expect(opened).toEqual([
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz",
    ]);

    expect(() => validateExternalOAuthUrl("http://accounts.google.com/o/oauth2/v2/auth")).toThrow(/HTTPS/);
    expect(() => validateExternalOAuthUrl("https://user:pass@accounts.google.com/auth")).toThrow(/credentials/);
    expect(() => validateExternalOAuthUrl("javascript:alert(1)")).toThrow(/HTTPS/);
    expect(validateExternalOAuthUrl("http://127.0.0.1:43124/authorize").hostname).toBe("127.0.0.1");

    const aborted = new AbortController();
    aborted.abort(new Error("User cancelled"));
    await expect(
      launchSystemBrowserOAuth("https://accounts.google.com/o/oauth2/v2/auth", {
        openExternal: async () => {},
        signal: aborted.signal,
      }),
    ).rejects.toThrow(/cancelled/i);

    const stdioStderr = [
      "Checking local credentials...",
      "Authorize this app by visiting this url: https://accounts.google.com/o/oauth2/v2/auth?client_id=123&redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Foauth2callback,",
      "Docs at https://github.com/modelcontextprotocol/servers (ignore non-OAuth links).",
    ].join("\n");
    expect(extractOAuthUrlsFromStdioOutput(stdioStderr)).toEqual([
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Foauth2callback",
    ]);

    // When Vizzard is registered as the OS default browser, launch a real external browser directly.
    const detectedEdge = findExternalSystemBrowser({
      platform: "win32",
      env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p.toLowerCase().endsWith("msedge.exe") && p.includes("Program Files (x86)"),
    });
    expect(detectedEdge?.name).toBe("Microsoft Edge");

    const spawned: Array<{ url: string; exe: string }> = [];
    const fallbackOpened: string[] = [];
    await launchSystemBrowserOAuth("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc", {
      openExternal: async (url) => {
        fallbackOpened.push(url);
      },
      isAppDefaultBrowser: () => true,
      findExternalBrowser: () => detectedEdge,
      spawnBrowser: async (url, exe) => {
        spawned.push({ url, exe });
      },
    });
    expect(fallbackOpened).toEqual([]);
    expect(spawned).toEqual([
      {
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc",
        exe: detectedEdge!.executablePath,
      },
    ]);

    await expect(
      launchSystemBrowserOAuth("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc", {
        openExternal: async () => {},
        isAppDefaultBrowser: () => true,
        findExternalBrowser: () => null,
      }),
    ).rejects.toThrow(/default browser/i);
  });

  it("handles browser favicon probes, Connection: close, error_description, and focus callback on loopback OAuth", async () => {
    let port = 0;
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${port}`,
            authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
            token_endpoint: `http://127.0.0.1:${port}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "ok-tok", token_type: "Bearer", expires_in: 3600 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Bind failed");
    port = addr.port;

    try {
      const callbackEvents: Array<{ ok: boolean }> = [];
      const resState = await beginMcpOAuth(`http://127.0.0.1:${port}/mcp`, {
        clientId: "static-client",
        fetchFn: (input, init) => fetch(input, init),
        onCallbackCompleted: (outcome) => callbackEvents.push(outcome),
        openAuthorizationUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          const cbBase = new URL(parsed.searchParams.get("redirect_uri")!);
          // Real browsers always fetch /favicon.ico when hitting the callback URL
          const fav = await fetch(`${cbBase.origin}/favicon.ico`);
          expect(fav.status).toBe(404);
          cbBase.searchParams.set("code", "sys-browser-code");
          cbBase.searchParams.set("state", parsed.searchParams.get("state")!);
          const cb = await fetch(cbBase.href);
          expect(cb.status).toBe(200);
          expect(cb.headers.get("connection")?.toLowerCase()).toBe("close");
        },
      });
      expect(resState.tokens?.access_token).toBe("ok-tok");
      expect(callbackEvents).toEqual([{ ok: true }]);

      const declinedEvents: Array<{ ok: boolean }> = [];
      await expect(
        beginMcpOAuth(`http://127.0.0.1:${port}/mcp`, {
          clientId: "static-client",
          fetchFn: (input, init) => fetch(input, init),
          onCallbackCompleted: (outcome) => declinedEvents.push(outcome),
          openAuthorizationUrl: async (authUrl) => {
            const parsed = new URL(authUrl);
            const cbBase = new URL(parsed.searchParams.get("redirect_uri")!);
            cbBase.searchParams.set("error", "access_denied");
            cbBase.searchParams.set("error_description", "User declined Google access");
            cbBase.searchParams.set("state", parsed.searchParams.get("state")!);
            const cb = await fetch(cbBase.href);
            expect(cb.status).toBe(400);
          },
        }),
      ).rejects.toThrow(/User declined Google access/);
      expect(declinedEvents).toEqual([{ ok: false }]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
