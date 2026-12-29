import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BrowserControlMcpServer } from "../electron/main/mcp/browserControlServer";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { ToolExecutorPort } from "../electron/main/ports/agent";
import type { McpIntegrationPort } from "../electron/main/ports/integrations";

const runningServers: BrowserControlMcpServer[] = [];

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((server) => server.stop()));
});

describe("Vizzard inbound MCP server", () => {
  it("supports independent Streamable HTTP client sessions and rejects browser origins", async () => {
    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => [],
        getActiveTabId: () => null,
      } as unknown as TabPoolManager,
      toolExecutor: { execute: async () => ({ output: "ok" }) } as unknown as ToolExecutorPort,
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
    });
    runningServers.push(server);
    const status = await server.start({ allowActions: false });
    expect(status.enabled).toBe(true);
    expect(status.localEndpoint).toBe(status.endpoint);

    const url = new URL(status.localEndpoint!);
    const noToken = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(noToken.status).toBe(401);

    const browserOrigin = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${status.token}`,
        Origin: "http://127.0.0.1:5173",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(browserOrigin.status).toBe(403);

    const makeClient = async () => {
      const client = new Client({ name: "test-agent", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${status.token}` } },
      });
      await client.connect(transport);
      return client;
    };
    const [first, second] = await Promise.all([makeClient(), makeClient()]);
    try {
      const [firstTools, secondTools] = await Promise.all([first.listTools(), second.listTools()]);
      expect(firstTools.tools.some((tool) => tool.name === "browser_tabs")).toBe(true);
      expect(secondTools.tools.some((tool) => tool.name === "browser_read")).toBe(true);
      const tabs = await first.callTool({ name: "browser_tabs", arguments: {} });
      expect(JSON.stringify(tabs)).toContain("0 web tab(s)");
      await first.close();
      const secondStillWorks = await second.callTool({ name: "browser_tabs", arguments: {} });
      expect(JSON.stringify(secondStillWorks)).toContain("0 web tab(s)");
    } finally {
      await Promise.all([first.close().catch(() => {}), second.close().catch(() => {})]);
    }
  }, 15_000);

  it("exposes drive action tools and gates mutating external_mcp_call via confirmExternalTool", async () => {
    const executedCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const externalServerId = "11111111-1111-4111-8111-111111111111";
    const remoteCalls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
    let allowWrite = false;

    const integrations: McpIntegrationPort = {
      listConnectedServers: async () => [{ slug: externalServerId, name: "GitHub", status: "connected" }],
      listConnections: async () => [
        {
          id: externalServerId,
          name: "GitHub",
          endpoint: "https://mcp.example.test/mcp",
          authType: "oauth",
          status: "connected",
          toolCount: 2,
        },
      ],
      listTools: async () => [
        { name: "list_issues", description: "Read issues", inputSchema: {}, readOnly: true },
        { name: "create_issue", description: "Write issue", inputSchema: {}, readOnly: false },
      ],
      refreshTools: async () => [
        { name: "list_issues", description: "Read issues", inputSchema: {}, readOnly: true },
        { name: "create_issue", description: "Write issue", inputSchema: {}, readOnly: false },
      ],
      callTool: async (serverId, toolName, args) => {
        remoteCalls.push({ serverId, toolName, args });
        return { ok: true, toolName };
      },
      close: async () => {},
    };

    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => [],
        getActiveTabId: () => null,
      } as unknown as TabPoolManager,
      toolExecutor: {
        execute: async (opts: { name: string; input: Record<string, unknown> }) => {
          executedCalls.push({ name: opts.name, input: opts.input });
          return { output: `ran:${opts.name}` };
        },
      } as unknown as ToolExecutorPort,
      integrations,
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
      confirmExternalTool: async () => allowWrite,
    });
    runningServers.push(server);
    const status = await server.start({ allowActions: true, allowExternalActions: true });

    const client = new Client({ name: "action-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(status.localEndpoint!), {
        requestInit: { headers: { Authorization: `Bearer ${status.token}` } },
      }),
    );
    try {
      const toolList = await client.listTools();
      const names = toolList.tools.map((t) => t.name);
      const runTool = toolList.tools.find((t) => t.name === "browser_run");
      expect(runTool?.description).toContain("snapshot");
      expect(runTool?.description).toContain("screenshot");
      expect(runTool?.description).toContain("acceptDialog");
      expect(names).toEqual(
        expect.arrayContaining([
          "browser_tabs",
          "browser_read",
          "browser_screenshot",
          "browser_diff",
          "browser_read_markdown",
          "browser_find",
          "browser_wait",
          "browser_webmcp_list",
          "web_search",
          "fetch_content",
          "list_workflow_scripts",
          "browser_open",
          "browser_navigate",
          "browser_focus",
          "browser_close",
          "browser_click",
          "browser_hover",
          "browser_mouse",
          "browser_type",
          "browser_edit_text",
          "browser_select",
          "browser_check",
          "browser_scroll",
          "browser_scroll_until",
          "browser_interact_element",
          "browser_press_key",
          "browser_evaluate",
          "browser_run",
          "browser_drag",
          "browser_accept_dialog",
          "browser_dismiss_dialog",
          "browser_download",
          "browser_upload",
          "browser_request_takeover",
          "browser_request_sign_in",
          "browser_request_payment",
          "browser_webmcp_call",
          "save_workflow_script",
          "run_workflow_script",
          "save_agent_skill",
          "external_mcp_servers",
          "external_mcp_tools",
          "external_mcp_call",
        ]),
      );

      // Verify browser_mouse / browser_interact_element / browser_scroll_until / browser_evaluate / browser_run forward cleanly
      const mouseRes = await client.callTool({
        name: "browser_mouse",
        arguments: { tabId: "tab-1", action: "wheel", x: 100, y: 200, deltaY: 300 },
      });
      expect(mouseRes.isError).toBe(true);
      expect(executedCalls.some((c) => c.name === "tab_mouse")).toBe(false);

      const searchRes = await client.callTool({
        name: "web_search",
        arguments: { query: "vizzard browser", maxResults: 3 },
      });
      expect(JSON.stringify(searchRes)).toContain("ran:web_search");
      expect(executedCalls.some((c) => c.name === "web_search")).toBe(true);

      const listWf = await client.callTool({
        name: "list_workflow_scripts",
        arguments: {},
      });
      expect(JSON.stringify(listWf)).toContain("ran:list_workflow_scripts");

      const opened = await client.callTool({
        name: "browser_open",
        arguments: { url: "https://example.com" },
      });
      expect(JSON.stringify(opened)).toContain("ran:tab_open");
      expect(executedCalls.some((c) => c.name === "tab_open")).toBe(true);

      // Remote read-only hints are untrusted and must still be confirmed
      const deniedReadRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "list_issues", arguments: {} },
      });
      expect(deniedReadRes.isError).toBe(true);
      expect(JSON.stringify(deniedReadRes)).toContain("declined");
      expect(remoteCalls).toHaveLength(0);

      // Write external call is blocked when confirmExternalTool rejects
      const deniedRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "create_issue", arguments: { title: "Bug" } },
      });
      expect(deniedRes.isError).toBe(true);
      expect(JSON.stringify(deniedRes)).toContain("declined");
      expect(remoteCalls).toHaveLength(0);

      // Approved external read & write succeed cleanly
      allowWrite = true;
      const readRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "list_issues", arguments: {} },
      });
      expect(JSON.stringify(readRes)).toContain("list_issues");
      expect(remoteCalls).toHaveLength(1);

      // Approved external write succeeds cleanly
      allowWrite = true;
      const allowedRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "create_issue", arguments: { title: "Bug" } },
      });
      expect(allowedRes.isError).not.toBe(true);
      expect(remoteCalls).toHaveLength(2);
    } finally {
      await client.close().catch(() => {});
    }
  }, 15_000);

  it("forwards full browser-drive tools and returns image/jpeg MIME for JPEG screenshots", async () => {
    const executedCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const fakeTab = {
      id: "tab-scoped",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      pageControl: { kind: "available" as const },
      isInternalPage: () => false,
      getSnapshot: () => ({ title: "Example", url: "https://example.com/" }),
      releaseAgentDrive: () => {},
    };
    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => [fakeTab],
        getTab: (id: string) => (id === "tab-scoped" ? fakeTab : undefined),
        getActiveTabId: () => "tab-scoped",
      } as unknown as TabPoolManager,
      toolExecutor: {
        execute: async (opts: { name: string; input: Record<string, unknown> }) => {
          executedCalls.push({ name: opts.name, input: opts.input });
          if (opts.name === "tab_screenshot") {
            return { output: "shot", screenshotBase64: "/9j/4AAQSkZJRg==" };
          }
          return { output: `ran:${opts.name}` };
        },
      } as unknown as ToolExecutorPort,
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
    });
    runningServers.push(server);
    const status = await server.start({ allowActions: true });

    const client = new Client({ name: "full-drive-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(status.localEndpoint!), {
        requestInit: { headers: { Authorization: `Bearer ${status.token}` } },
      }),
    );
    try {
      const shot = await client.callTool({
        name: "browser_screenshot",
        arguments: { tabId: "tab-scoped" },
      });
      const content = shot.content as Array<{ type: string; mimeType?: string }>;
      expect(content.some((c) => c.type === "image" && c.mimeType === "image/jpeg")).toBe(true);

      await client.callTool({
        name: "browser_click",
        arguments: { tabId: "tab-scoped", text: "More information", button: "left", observe: true },
      });
      await client.callTool({
        name: "browser_mouse",
        arguments: { tabId: "tab-scoped", action: "drag", x: 10, y: 20, toX: 100, toY: 120 },
      });
      await client.callTool({
        name: "browser_interact_element",
        arguments: { tabId: "tab-scoped", gesture: "double_click_and_drag", targetKind: "scrollbar", toPercent: 50 },
      });
      await client.callTool({
        name: "browser_scroll_until",
        arguments: { tabId: "tab-scoped", matchText: "Q10", extractUntilText: "Q20" },
      });
      await client.callTool({
        name: "browser_evaluate",
        arguments: { tabId: "tab-scoped", script: "document.title" },
      });
      await client.callTool({
        name: "browser_run",
        arguments: { tabId: "tab-scoped", code: "return await page.read();" },
      });
      expect(executedCalls.map((c) => c.name)).toEqual([
        "tab_screenshot",
        "tab_click",
        "tab_mouse",
        "tab_interact_element",
        "tab_scroll_until",
        "tab_evaluate",
        "tab_run",
      ]);
      expect(executedCalls[1].input.observe).toBe(true);
      expect(executedCalls[1].input.text).toBe("More information");
    } finally {
      await client.close().catch(() => {});
    }
  }, 15_000);
});

