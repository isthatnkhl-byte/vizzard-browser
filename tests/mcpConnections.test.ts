import { afterEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { createServer, type Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { VaultPort, StoredMcpConnection } from "../electron/main/ports/vault";
import { McpManager, splitCommandLineArgs } from "../electron/main/mcp/mcpManager";
import { safeRemoteFetch, validateMcpEndpoint } from "../electron/main/mcp/safeRemoteFetch";
import { validateIpcPayload } from "../electron/main/ipc/ipcGatekeeper";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const servers: Array<{ http: Server; mcp: McpServer }> = [];
const plainHttpServers: Server[] = [];

async function mockService(options?: {
  requiredBearer?: string | (() => string);
  onRegisterTools?: (mcp: McpServer) => void;
}): Promise<{
  endpoint: string;
  receivedAuthorization: () => string | undefined;
  addToolDynamically: (name: string) => void;
}> {
  let authorization: string | undefined;
  const dynamicTools: string[] = [];
  const sessions = new Map<string, { mcp: McpServer; transport: StreamableHTTPServerTransport }>();

  const createSessionServer = async (): Promise<{
    mcp: McpServer;
    transport: StreamableHTTPServerTransport;
  }> => {
    const mcp = new McpServer({ name: "fixture", version: "1.0.0" });
    mcp.registerTool(
      "echo",
      {
        description: "Echo test input",
        inputSchema: { text: z.string() },
        annotations: { readOnlyHint: true },
      },
      async ({ text }) => ({ content: [{ type: "text", text }] }),
    );
    mcp.registerTool(
      "fail_detail",
      {
        description: "Returns a detailed remote error",
        inputSchema: { reason: z.string() },
        annotations: { readOnlyHint: true },
      },
      async ({ reason }) => ({
        isError: true,
        content: [{ type: "text", text: reason }],
      }),
    );
    for (const name of dynamicTools) {
      mcp.registerTool(
        name,
        {
          description: `Dynamic tool ${name}`,
          inputSchema: {},
          annotations: { readOnlyHint: true },
        },
        async () => ({ content: [{ type: "text", text: `ran:${name}` }] }),
      );
    }
    options?.onRegisterTools?.(mcp);
    let entry!: { mcp: McpServer; transport: StreamableHTTPServerTransport };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sid) => {
        sessions.set(sid, entry);
      },
    });
    entry = { mcp, transport };
    await mcp.connect(transport);
    servers.push({ http, mcp });
    return entry;
  };

  const http = createServer(async (req, res) => {
    authorization = req.headers.authorization;
    const expected =
      typeof options?.requiredBearer === "function"
        ? options.requiredBearer()
        : options?.requiredBearer;
    if (expected && authorization !== `Bearer ${expected}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const sidHeader = req.headers["mcp-session-id"];
    const sid = Array.isArray(sidHeader) ? sidHeader[0] : sidHeader;
    if (sid && sessions.has(sid)) {
      await sessions.get(sid)!.transport.handleRequest(req, res);
      return;
    }
    if (req.method === "POST" && !sid) {
      const created = await createSessionServer();
      await created.transport.handleRequest(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind.");
  return {
    endpoint: `http://127.0.0.1:${address.port}/mcp`,
    receivedAuthorization: () => authorization,
    addToolDynamically: (name: string) => {
      dynamicTools.push(name);
      for (const session of sessions.values()) {
        session.mcp.registerTool(
          name,
          {
            description: `Dynamic tool ${name}`,
            inputSchema: {},
            annotations: { readOnlyHint: true },
          },
          async () => ({ content: [{ type: "text", text: `ran:${name}` }] }),
        );
      }
    },
  };
}

function memoryVault(): VaultPort {
  let records: StoredMcpConnection[] = [];
  return {
    isEncryptionAvailable: () => true,
    listMcpConnections: () => records.map((record) => ({ ...record })),
    saveMcpConnection: (connection: StoredMcpConnection) => {
      records = [...records.filter((record) => record.id !== connection.id), { ...connection }];
    },
    deleteMcpConnection: (id: string) => {
      const before = records.length;
      records = records.filter((record) => record.id !== id);
      return records.length < before;
    },
  } as unknown as VaultPort;
}

afterEach(async () => {
  const closing = servers.splice(0);
  await Promise.all(closing.map(async ({ http, mcp }) => {
    await mcp.close().catch(() => {});
    if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
  }));
  const plainClosing = plainHttpServers.splice(0);
  await Promise.all(
    plainClosing.map(async (http) => {
      if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
    }),
  );
});

describe("MCP remote connection manager", () => {
  it("requires HTTPS for remote endpoints and blocks embedded credentials", () => {
    expect(validateMcpEndpoint("https://mcp.example.test/mcp")).toBe("https://mcp.example.test/mcp");
    expect(validateMcpEndpoint("http://127.0.0.1:43123/mcp")).toBe("http://127.0.0.1:43123/mcp");
    expect(() => validateMcpEndpoint("http://mcp.example.test/mcp")).toThrow(/HTTPS/);
    expect(() => validateMcpEndpoint("https://user:pass@mcp.example.test/mcp")).toThrow(/credentials/);
    expect(() => validateMcpEndpoint("https://mcp.example.test/mcp#token")).toThrow(/fragments/);
  });

  it("connects to Streamable HTTP, lists tools, calls them, and redacts bearer secrets", async () => {
    const fixture = await mockService();
    const vault = memoryVault();
    const manager = new McpManager({ getVault: () => vault, openAuthorizationUrl: async () => {} });
    const token = "test-secret-token-934";
    try {
      const connection = await manager.connectServer({
        name: "Fixture",
        endpoint: fixture.endpoint,
        authType: "bearer",
        secret: token,
      });
      expect(connection.status).toBe("connected");
      expect(connection.toolCount).toBe(2);
      expect(fixture.receivedAuthorization()).toBe(`Bearer ${token}`);

      const tools = await manager.listTools(connection.id);
      expect(tools.some((t) => t.name === "echo" && t.readOnly)).toBe(true);
      const result = await manager.callTool(connection.id, "echo", { text: token });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(result)).toContain("[redacted]");
      expect((await manager.listConnections())[0]).toMatchObject({
        id: connection.id,
        status: "connected",
        toolCount: 2,
      });
      await expect(
        manager.callTool(connection.id, "fail_detail", { reason: `missing field ${token}` }),
      ).rejects.toThrow(/missing field \[redacted\]/);

      fixture.addToolDynamically("ping_live");
      const refreshedTools = await manager.refreshTools(connection.id);
      expect(refreshedTools.some((t) => t.name === "ping_live")).toBe(true);

      expect(await manager.removeServer(connection.id)).toBe(true);
      expect(await manager.listConnections()).toEqual([]);
    } finally {
      await manager.close();
    }
  });

  it("honors redirect: 'error' in safeRemoteFetch while allowing SSRF-checked loopback redirects", async () => {
    const http = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/ok" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, "127.0.0.1", resolve);
    });
    plainHttpServers.push(http);
    const addr = http.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");
    const url = `http://127.0.0.1:${addr.port}/redirect`;

    const followed = await safeRemoteFetch(url);
    expect(followed.status).toBe(200);
    expect(await followed.text()).toBe("ok");

    await expect(safeRemoteFetch(url, { redirect: "error" })).rejects.toThrow(/redirected/i);
  });

  it("refreshes expired OAuth tokens proactively and on 401 before retrying callTool", async () => {
    let activeAccessToken = "access-v1-secret";
    const fixture = await mockService({ requiredBearer: () => activeAccessToken });
    const tokenEndpoint = "http://127.0.0.1:0/token";

    let refreshCount = 0;
    const authServer = createServer((req, res) => {
      if (req.url === "/token" && req.method === "POST") {
        refreshCount += 1;
        activeAccessToken = `access-v${refreshCount + 1}-secret`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: activeAccessToken,
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      authServer.once("error", reject);
      authServer.listen(0, "127.0.0.1", resolve);
    });
    plainHttpServers.push(authServer);
    const authAddr = authServer.address();
    if (!authAddr || typeof authAddr === "string") throw new Error("Failed to bind auth server");
    const tokenUrl = `http://127.0.0.1:${authAddr.port}/token`;
    void tokenEndpoint;

    const connId = crypto.randomUUID();
    const vault = memoryVault();
    vault.saveMcpConnection!({
      id: connId,
      name: "OAuth Fixture",
      endpoint: fixture.endpoint,
      authType: "oauth",
      updatedAt: Date.now(),
      secret: JSON.stringify({
        redirectUri: "http://127.0.0.1:43124/oauth/callback",
        clientInformation: { client_id: "vizzard-test" },
        tokens: {
          access_token: "access-v1-secret",
          refresh_token: "refresh-secret-token",
          token_type: "Bearer",
        },
        expiresAt: Date.now() + 3600_000,
        discovery: {
          authorizationServerUrl: `http://127.0.0.1:${authAddr.port}`,
          authorizationServerMetadata: {
            issuer: `http://127.0.0.1:${authAddr.port}`,
            authorization_endpoint: `http://127.0.0.1:${authAddr.port}/authorize`,
            token_endpoint: tokenUrl,
            response_types_supported: ["code"],
          },
        },
      }),
    });

    const manager = new McpManager({ getVault: () => vault, openAuthorizationUrl: async () => {} });
    try {
      const initial = await manager.callTool(connId, "echo", { text: "hello" });
      expect(JSON.stringify(initial)).toContain("hello");
      expect(refreshCount).toBe(0);

      // Simulate server invalidating access-v1-secret before client-side expiresAt elapses
      activeAccessToken = "access-v1-invalid";
      const recovered = await manager.callTool(connId, "echo", { text: "after-401" });
      expect(refreshCount).toBe(1);
      expect(JSON.stringify(recovered)).toContain("after-401");

      const persisted = JSON.parse(vault.listMcpConnections!()[0]!.secret) as {
        tokens: { access_token: string; refresh_token?: string };
      };
      expect(persisted.tokens.access_token).toBe("access-v2-secret");
      expect(persisted.tokens.refresh_token).toBe("refresh-secret-token");
    } finally {
      await manager.close();
    }
  });

  it("rejects oversized tool arguments before sending them to a remote service", async () => {
    const fixture = await mockService();
    const manager = new McpManager({ getVault: () => memoryVault(), openAuthorizationUrl: async () => {} });
    try {
      const connection = await manager.connectServer({ name: "Fixture", endpoint: fixture.endpoint, authType: "none" });
      await expect(manager.callTool(connection.id, "echo", { text: "x".repeat(300_000) })).rejects.toThrow(/256 KiB/);
    } finally {
      await manager.close();
    }
  });

  it("spawns and communicates with a real local stdio MCP server, redacts env secrets, and blocks unsafe commands/env", async () => {
    expect(splitCommandLineArgs('-y "@modelcontextprotocol/server-gmail" --port 3000')).toEqual([
      "-y",
      "@modelcontextprotocol/server-gmail",
      "--port",
      "3000",
    ]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-stdio-mcp-"));
    const scriptPath = path.join(tmpDir, "stdio-mcp-server.mjs");
    const sdkStdioServerPath = path.resolve(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js",
    );
    const sdkMcpServerPath = path.resolve(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js",
    );
    const zodPath = path.resolve(process.cwd(), "node_modules/zod/index.js");

    fs.writeFileSync(
      scriptPath,
      [
        `import { pathToFileURL } from "node:url";`,
        `const { McpServer } = await import(pathToFileURL(${JSON.stringify(sdkMcpServerPath)}).href);`,
        `const { StdioServerTransport } = await import(pathToFileURL(${JSON.stringify(sdkStdioServerPath)}).href);`,
        `const { z } = await import(pathToFileURL(${JSON.stringify(zodPath)}).href);`,
        `const server = new McpServer({ name: "local-stdio-fixture", version: "1.0.0" });`,
        `server.registerTool("local_ping", { description: "Ping local stdio MCP", inputSchema: { msg: z.string() }, annotations: { readOnlyHint: true } }, async ({ msg }) => ({`,
        `  content: [{ type: "text", text: "pong:" + msg + "|secret=" + (process.env.MCP_SECRET_TOKEN || "") }]`,
        `}));`,
        `const transport = new StdioServerTransport();`,
        `await server.connect(transport);`,
      ].join("\n"),
      "utf8",
    );

    const vault = memoryVault();
    const manager = new McpManager({ getVault: () => vault, openAuthorizationUrl: async () => {} });
    const secretVal = "stdio-secret-key-999";

    try {
      await expect(
        manager.connectServer({
          name: "Bad Command",
          transport: "stdio",
          authType: "none",
          command: "npx & calc.exe",
        }),
      ).rejects.toThrow(/shell metacharacters/i);

      await expect(
        manager.connectServer({
          name: "Bad Env",
          transport: "stdio",
          authType: "none",
          command: process.execPath,
          args: [scriptPath],
          env: { ELECTRON_RUN_AS_NODE: "1" },
        }),
      ).rejects.toThrow(/blocked or invalid/i);

      await expect(
        manager.connectServer({
          name: "Bad Cwd",
          transport: "stdio",
          authType: "none",
          command: process.execPath,
          args: [scriptPath],
          cwd: path.join(tmpDir, "missing-folder"),
        }),
      ).rejects.toThrow(/does not exist/i);

      expect(() =>
        validateIpcPayload("mcp:connections-add", {
          name: "Local Stdio",
          transport: "stdio",
          authType: "none",
          command: process.execPath,
          args: [scriptPath],
          env: { MCP_SECRET_TOKEN: secretVal },
          cwd: tmpDir,
        }),
      ).not.toThrow();

      expect(() =>
        validateIpcPayload("mcp:connections-add", {
          name: "Bad IPC Env",
          transport: "stdio",
          authType: "none",
          command: process.execPath,
          env: { "INVALID-KEY": "1" },
        }),
      ).toThrow(/invalid env key/i);

      const connected = await manager.connectServer({
        name: "Local Stdio",
        transport: "stdio",
        authType: "none",
        command: process.execPath,
        args: [scriptPath],
        env: { MCP_SECRET_TOKEN: secretVal },
        cwd: tmpDir,
      });

      expect(connected.transport).toBe("stdio");
      expect(connected.endpoint.startsWith("stdio://")).toBe(true);
      expect(connected.endpoint).not.toContain(secretVal);
      expect(connected.toolCount).toBe(1);

      const result = await manager.callTool(connected.id, "local_ping", { msg: "hi" });
      expect(JSON.stringify(result)).toContain("pong:hi");
      expect(JSON.stringify(result)).toContain("[redacted]");
      expect(JSON.stringify(result)).not.toContain(secretVal);

      const list = await manager.listConnections();
      expect(list[0]).toMatchObject({
        id: connected.id,
        transport: "stdio",
        authType: "none",
        status: "connected",
        toolCount: 1,
      });

      expect(await manager.removeServer(connected.id)).toBe(true);
    } finally {
      await manager.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("deduplicates reconnects for same name + endpoint instead of saving duplicates", async () => {
    const fixture = await mockService();
    const vault = memoryVault();
    const manager = new McpManager({ getVault: () => vault, openAuthorizationUrl: async () => {} });
    try {
      const first = await manager.connectServer({
        name: "Notion",
        endpoint: fixture.endpoint,
        authType: "bearer",
        secret: "tok-1",
      });
      const second = await manager.connectServer({
        name: "Notion",
        endpoint: fixture.endpoint,
        authType: "bearer",
        secret: "tok-2",
      });
      expect(second.id).toBe(first.id);
      expect(await manager.listConnections()).toHaveLength(1);
    } finally {
      await manager.close();
    }
  });

  it("refreshes OAuth on 401 during initial listTools and honors AbortSignal", async () => {
    let activeAccessToken = "fresh-v2";
    const fixture = await mockService({ requiredBearer: () => activeAccessToken });
    let refreshCount = 0;
    const authServer = createServer((req, res) => {
      if (req.url === "/token" && req.method === "POST") {
        refreshCount += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: activeAccessToken,
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      authServer.once("error", reject);
      authServer.listen(0, "127.0.0.1", resolve);
    });
    plainHttpServers.push(authServer);
    const addr = authServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");

    const connId = crypto.randomUUID();
    const vault = memoryVault();
    vault.saveMcpConnection!({
      id: connId,
      name: "Notion OAuth",
      endpoint: fixture.endpoint,
      authType: "oauth",
      updatedAt: Date.now(),
      secret: JSON.stringify({
        redirectUri: "http://127.0.0.1:43124/oauth/callback",
        clientInformation: { client_id: "test-client" },
        tokens: { access_token: "stale-v1", refresh_token: "rt-1", token_type: "Bearer" },
        expiresAt: Date.now() + 3600_000,
        discovery: {
          authorizationServerUrl: `http://127.0.0.1:${addr.port}`,
          authorizationServerMetadata: {
            issuer: `http://127.0.0.1:${addr.port}`,
            authorization_endpoint: `http://127.0.0.1:${addr.port}/authorize`,
            token_endpoint: `http://127.0.0.1:${addr.port}/token`,
            response_types_supported: ["code"],
          },
        },
      }),
    });

    const manager = new McpManager({ getVault: () => vault, openAuthorizationUrl: async () => {} });
    try {
      const tools = await manager.listTools(connId);
      expect(refreshCount).toBe(1);
      expect(tools.length).toBeGreaterThanOrEqual(2);

      const ac = new AbortController();
      ac.abort(new Error("cancelled by stop"));
      await expect(manager.refreshTools(connId, ac.signal)).rejects.toThrow(/cancelled by stop/i);
    } finally {
      await manager.close();
    }
  });

  it("fails fast on fatal stdio credential stderr instead of hanging until connect timeout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-stdio-failfast-"));
    const scriptPath = path.join(tmpDir, "missing-keys.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `console.error("Error: OAuth keys file not found. Please place gcp-oauth.keys.json in ~/.gmail-mcp");`,
        `setTimeout(() => {}, 30000);`,
      ].join("\n"),
      "utf8",
    );
    const manager = new McpManager({ getVault: () => memoryVault(), openAuthorizationUrl: async () => {} });
    const started = Date.now();
    try {
      await expect(
        manager.connectServer({
          name: "Gmail Broken",
          transport: "stdio",
          authType: "none",
          command: process.execPath,
          args: [scriptPath],
        }),
      ).rejects.toThrow(/OAuth keys file not found/i);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await manager.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 10_000);

  it("reconnects once when an HTTP MCP session expires (404 / Session not found)", async () => {
    const fixture = await mockService();
    const vault = memoryVault();
    let failOnce = true;
    const manager = new McpManager({
      getVault: () => vault,
      openAuthorizationUrl: async () => {},
      fetchFn: async (input, init) => {
        const bodyText = typeof init?.body === "string" ? init.body : "";
        if (failOnce && bodyText.includes('"tools/call"')) {
          failOnce = false;
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Session not found" } }),
            {
              status: 404,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return await fetch(input, init);
      },
    });
    try {
      const connection = await manager.connectServer({
        name: "SessionFixture",
        endpoint: fixture.endpoint,
        authType: "none",
      });
      const result = await manager.callTool(connection.id, "echo", { text: "after-reset" });
      expect(JSON.stringify(result)).toContain("after-reset");
      expect(failOnce).toBe(false);
    } finally {
      await manager.close();
    }
  });
});

