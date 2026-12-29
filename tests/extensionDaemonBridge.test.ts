import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startExtensionDaemon, type ExtensionDaemonHandle } from "../electron/main/extension/daemonServer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { WebSocket } = require("ws") as {
  WebSocket: new (url: string) => {
    readyState: number;
    send(data: string): void;
    close(): void;
    on(event: string, cb: (...args: unknown[]) => void): void;
  };
};

const activeHandles: ExtensionDaemonHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeHandles.length > 0) {
    const h = activeHandles.pop()!;
    await h.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Vizzard Chrome Extension Daemon & chrome.debugger AgentDOM Bridge", () => {
  it("bridges tabs, chrome.debugger CDP commands, settings API, and MCP server", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-ext-test-"));
    tempDirs.push(dataDir);

    const daemon = await startExtensionDaemon({
      port: 0,
      mcpPort: 0,
      dataDir,
      autoStartMcp: true,
    });
    activeHandles.push(daemon);

    expect(daemon.daemonPort).toBeGreaterThan(0);
    expect(daemon.mcpStatus.enabled).toBe(true);
    expect(daemon.mcpStatus.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(daemon.mcpStatus.token).toBeTruthy();

    const cdpCalls: Array<{ type: string; method?: string; chromeTabId?: number }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.daemonPort}/ws/bridge?token=${encodeURIComponent(daemon.authToken)}`);

    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", (err) => reject(err));
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        kind?: string;
        reqId?: string;
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (msg.kind !== "rpc:req" || !msg.reqId || !msg.type) return;
      const payload = msg.payload ?? {};
      cdpCalls.push({
        type: msg.type,
        method: typeof payload.method === "string" ? payload.method : undefined,
        chromeTabId: typeof payload.chromeTabId === "number" ? payload.chromeTabId : undefined,
      });

      let result: unknown = { ok: true };
      if (msg.type === "cdp:attach") {
        result = { attached: true };
      } else if (msg.type === "cdp:send") {
        const method = String(payload.method || "");
        if (method === "Page.getFrameTree") {
          result = {
            frameTree: {
              frame: {
                id: "frame-root",
                loaderId: "loader-1",
                url: "https://example.com/",
                securityOrigin: "https://example.com",
              },
              childFrames: [],
            },
          };
        } else if (method === "Accessibility.getFullAXTree") {
          result = {
            nodes: [
              {
                nodeId: "ax-1",
                role: { type: "role", value: "RootWebArea" },
                name: { type: "computedString", value: "Example" },
                childIds: ["ax-2"],
                backendDOMNodeId: 1,
                frameId: "frame-root",
              },
              {
                nodeId: "ax-2",
                role: { type: "role", value: "button" },
                name: { type: "computedString", value: "Sign in" },
                backendDOMNodeId: 42,
                frameId: "frame-root",
                parentId: "ax-1",
              },
            ],
          };
        } else if (method === "Runtime.evaluate") {
          result = {
            result: {
              value: {
                url: "https://example.com/",
                title: "Example Domain",
                bodyText: "Sign in to continue",
                scroll: { x: 0, y: 0, maxX: 0, maxY: 200 },
                viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
              },
            },
          };
        } else if (method === "DOM.getBoxModel") {
          result = { model: { content: [100, 100, 200, 100, 200, 140, 100, 140] } };
        }
      }

      ws.send(JSON.stringify({ kind: "rpc:res", reqId: msg.reqId, ok: true, result }));
    });

    // Push a simulated Chrome tab snapshot
    ws.send(
      JSON.stringify({
        kind: "tabs:sync",
        activeTabId: 101,
        tabs: [
          {
            id: 101,
            windowId: 1,
            url: "https://example.com/",
            title: "Example Domain",
            active: true,
            status: "complete",
            width: 1280,
            height: 800,
          },
        ],
      }),
    );

    await new Promise((r) => setTimeout(r, 80));

    const healthRes = await fetch(`${daemon.daemonUrl}/api/health`, {
      headers: { Authorization: `Bearer ${daemon.authToken}` },
    });
    const health = (await healthRes.json()) as {
      ok: boolean;
      bridgeConnected: boolean;
      tabCount: number;
      activeTabId: string;
    };
    expect(health.ok).toBe(true);
    expect(health.bridgeConnected).toBe(true);
    expect(health.tabCount).toBe(1);
    expect(health.activeTabId).toBe("tab-101");

    // Test AgentDOM readPage over RemoteDebuggerAdapter
    const tab = daemon.tabPool.getTab("tab-101")!;
    expect(tab).toBeDefined();
    tab.driveForAgent("test-session");
    const pageRead = await tab.agentDOM.readPage(true);
    expect(pageRead.title).toBe("Example Domain");
    expect(pageRead.formattedSnapshot).toContain("Sign in");
    expect(cdpCalls.some((c) => c.type === "cdp:attach" && c.chromeTabId === 101)).toBe(true);
    expect(cdpCalls.some((c) => c.type === "cdp:send" && c.method === "Accessibility.getFullAXTree")).toBe(true);
    tab.releaseAgentDrive("test-session");

    // Test settings:update & key masking
    const updRes = await fetch(`${daemon.daemonUrl}/api/invoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.authToken}`,
      },
      body: JSON.stringify({
        channel: "settings:update",
        payload: { ai: { provider: "openai", model: "gpt-4o-mini", apiKey: "sk-test-secret-123" } },
      }),
    });
    const updJson = (await updRes.json()) as { ok: boolean; result: { ai: { apiKey: string } } };
    expect(updJson.ok).toBe(true);
    expect(updJson.result.ai.apiKey).toBe("********");

    // Test MCP initialize against the live extension daemon
    const mcpRes = await fetch(daemon.mcpStatus.endpoint!, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.mcpStatus.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "Extension-Bridge-Test", version: "1.0.0" },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpBody = await mcpRes.text();
    expect(mcpBody).toContain("protocolVersion");

    ws.close();
  });
});
