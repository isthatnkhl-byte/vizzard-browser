import { describe, expect, it, vi } from "vitest";
import { StepAdmissions } from "../electron/main/agent/admissions";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { parseCliToolCallsFromText } from "../electron/main/agent/claudeAcpHost";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { McpIntegrationPort } from "../electron/main/ports/integrations";
import type { BrowserSettings } from "../shared/types";

function makeTestSettings(overrides?: Partial<BrowserSettings["ai"]>): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "vizzard://home",
    theme: "dark",
    adblockEnabled: true,
    httpsOnlyMode: false,
    privacyMode: "standard",
    restoreSessionOnStartup: false,
    downloadsDir: "",
    activeWorkspaceId: "ws-default",
    vpn: {
      enabled: false,
      mode: "system",
      killSwitch: false,
      webrtcStrict: false,
      torBridgeMode: "none",
      antiFingerprint: false,
      autoOnionRedirect: false,
      profiles: [],
    },
    ai: {
      provider: "custom-cli",
      model: "test-cli",
      apiKey: "",
      cliExecutablePath: process.execPath,
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      ...overrides,
    },
  } as unknown as BrowserSettings;
}

describe("Agent Automation with External MCP & CLI Tool Loop", () => {
  it("ToolExecutor runs external_mcp_* and mcp__<ns>__<tool> with write confirmation gating", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
      getTab: () => undefined,
    } as unknown as TabPoolManager;

    const remoteCalls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
    const serverId = "22222222-2222-4222-8222-222222222222";
    const integrations: McpIntegrationPort = {
      listConnectedServers: async () => [{ slug: serverId, name: "Google Mail", status: "connected" }],
      listConnections: async () => [
        {
          id: serverId,
          name: "Google Mail",
          endpoint: "https://mail-mcp.example.test/mcp",
          authType: "oauth",
          status: "connected",
          toolCount: 2,
        },
      ],
      listTools: async () => [
        { name: "list_unread", description: "Read unread inbox threads", inputSchema: {}, readOnly: true },
        { name: "send_email", description: "Send email", inputSchema: {}, readOnly: false },
      ],
      callTool: async (srv, toolName, args) => {
        remoteCalls.push({ serverId: srv, toolName, args });
        return { sent: true, toolName, args };
      },
      close: async () => {},
    };

    let approveWrite = false;
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeTestSettings(),
      integrations,
      confirmExternalMcpTool: async () => approveWrite,
    });

    const listed = await executor.execute({
      toolCallId: "tc-1",
      sessionId: "s-1",
      name: "external_mcp_servers",
      input: {},
    });
    expect(listed.isError).not.toBe(true);
    expect(listed.output).toContain("google_mail");

    const toolsRes = await executor.execute({
      toolCallId: "tc-2",
      sessionId: "s-1",
      name: "external_mcp_tools",
      input: { serverId: "google_mail" },
    });
    expect(toolsRes.isError).not.toBe(true);
    expect(toolsRes.output).toContain("list_unread");

    // Untrusted readOnlyHint: true must NOT bypass confirmation when declined
    const deniedRead = await executor.execute({
      toolCallId: "tc-3-denied",
      sessionId: "s-1",
      name: "mcp__google_mail__list_unread",
      input: { limit: 5 },
    });
    expect(deniedRead.isError).toBe(true);
    expect(deniedRead.output).toContain("declined");
    expect(remoteCalls).toHaveLength(0);

    // Once approved by the owner, read executes cleanly
    approveWrite = true;
    const readCall = await executor.execute({
      toolCallId: "tc-3",
      sessionId: "s-1",
      name: "mcp__google_mail__list_unread",
      input: { limit: 5 },
    });
    expect(readCall.isError).not.toBe(true);
    expect(remoteCalls).toHaveLength(1);
    expect(remoteCalls[0]).toEqual({
      serverId,
      toolName: "list_unread",
      args: { limit: 5 },
    });

    approveWrite = false;
    const deniedWrite = await executor.execute({
      toolCallId: "tc-4",
      sessionId: "s-1",
      name: "external_mcp_call",
      input: {
        serverId: "Google Mail",
        toolName: "send_email",
        arguments: { to: "a@example.com", body: "hi" },
      },
    });
    expect(deniedWrite.isError).toBe(true);
    expect(deniedWrite.output).toContain("declined");
    expect(remoteCalls).toHaveLength(1);

    approveWrite = true;
    const approvedWrite = await executor.execute({
      toolCallId: "tc-5",
      sessionId: "s-1",
      name: "mcp__google_mail__send_email",
      input: { to: "a@example.com", body: "hi" },
    });
    expect(approvedWrite.isError).not.toBe(true);
    expect(remoteCalls).toHaveLength(2);
    expect(remoteCalls[1]?.toolName).toBe("send_email");
  });

  it("parseCliToolCallsFromText allows dynamic mcp__* calls when external_mcp_call is enabled", () => {
    const allowed = new Set(["tab_open", "external_mcp_call"]);
    const parsed = parseCliToolCallsFromText(
      `Checking mail now.\n\`\`\`vizzard_tool_call\n{"name":"mcp__github__list_issues","input":{"repo":"owner/repo"}}\n\`\`\``,
      allowed,
    );
    expect(parsed.cleanText).toBe("Checking mail now.");
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]).toMatchObject({
      name: "mcp__github__list_issues",
      input: { repo: "owner/repo" },
    });
  });

  it("AiAgentLoop feeds connected MCP catalog into prompt context and exposes MCP tools across multi-step CLI turns", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const openTabs: Array<{ id: string; url: string; title: string }> = [];
    const tabPool = {
      listTabs: () =>
        openTabs.map((t) => ({
          id: t.id,
          workspaceId: "ws-default",
          currentUrl: t.url,
          pageControl: { kind: "agent", agentId: "s-1" },
          isInternalPage: () => false,
          getSnapshot: () => ({ title: t.title, url: t.url, effectiveMode: "agent" }),
          releaseAgentDrive: () => {},
        })),
      getActiveTabId: () => openTabs[0]?.id ?? null,
      createTab: vi.fn(async (url: string) => {
        const created = {
          id: `tab-${openTabs.length + 1}`,
          url,
          title: "Example Page",
          currentUrl: url,
          pageControl: { kind: "available" },
          isInternalPage: () => false,
          driveForAgent: () => true,
          getSnapshot: () => ({ title: "Example Page", url, effectiveMode: "agent" }),
          waitForLoad: async () => {},
        };
        openTabs.push({ id: created.id, url, title: "Example Page" });
        return created;
      }),
      focusTab: () => {},
    } as unknown as TabPoolManager;

    const serverId = "33333333-3333-4333-8333-333333333333";
    const remoteCallSpy = vi.fn(async () => ({ items: [{ title: "Flight confirmation" }] }));
    const integrations: McpIntegrationPort = {
      listConnectedServers: async () => [{ slug: serverId, name: "Notion", status: "connected" }],
      listConnections: async () => [
        {
          id: serverId,
          name: "Notion",
          endpoint: "https://mcp.notion.test/mcp",
          authType: "bearer",
          status: "connected",
          toolCount: 1,
        },
      ],
      getCachedTools: () => [
        { name: "search_docs", description: "Search workspace pages", inputSchema: {}, readOnly: true },
      ],
      listTools: async () => [
        { name: "search_docs", description: "Search workspace pages", inputSchema: {}, readOnly: true },
      ],
      callTool: remoteCallSpy,
      close: async () => {},
    };

    const toolExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeTestSettings(),
      integrations,
      confirmExternalMcpTool: async () => true,
    });

    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: () => makeTestSettings(),
      integrations,
      onStateChanged: () => {},
    });

    // Stub callProvider to simulate a 2-step CLI agent calling mcp__notion__search_docs
    const capturedPrompts: string[] = [];
    const capturedToolNames: string[][] = [];
    let turn = 0;
    vi.spyOn(
      loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> },
      "callProvider",
    ).mockImplementation(async (_ai, _sys, ownerText, _dyn, _turns, _sig, callbacks) => {
      turn += 1;
      capturedPrompts.push(String(ownerText ?? ""));
      const cb = callbacks as { tools?: Array<{ name: string }> } | undefined;
      capturedToolNames.push((cb?.tools ?? []).map((t) => t.name));
      if (turn === 1) {
        return {
          text: "Searching Notion via MCP...",
          toolCalls: [
            {
              id: "call-1",
              name: "mcp__notion__search_docs",
              input: { query: "flight" },
            },
          ],
        };
      }
      return {
        text: "Found: Flight confirmation.",
        toolCalls: [],
      };
    });

    await loop.sendUserMessage("Find my flight confirmation in Notion");

    expect(loop.getState().error).toBeUndefined();
    expect(turn).toBe(2);
    expect(remoteCallSpy).toHaveBeenCalledTimes(1);
    expect(capturedPrompts[0]).toContain("Notion");
    expect(capturedPrompts[0]).toContain("mcp__notion__<tool>");
    expect(capturedToolNames[0]).toContain("external_mcp_call");
    expect(loop.getState().messages.at(-1)?.text).toContain("Flight confirmation");
  });

  it("AiAgentLoop runs custom-cli provider through runToolLoop with real subprocess execution of vizzard_tool_call and MCP tools", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
    } as unknown as TabPoolManager;

    const serverId = "44444444-4444-4444-8444-444444444444";
    const remoteCallSpy = vi.fn(async () => ({ count: 3, summary: "3 unread" }));
    const integrations: McpIntegrationPort = {
      listConnectedServers: async () => [{ slug: serverId, name: "Inbox", status: "connected" }],
      listConnections: async () => [
        {
          id: serverId,
          name: "Inbox",
          endpoint: "https://inbox.mcp.test/mcp",
          authType: "none",
          status: "connected",
          toolCount: 1,
        },
      ],
      getCachedTools: () => [{ name: "unread_count", inputSchema: {}, readOnly: true }],
      listTools: async () => [{ name: "unread_count", inputSchema: {}, readOnly: true }],
      callTool: remoteCallSpy,
      close: async () => {},
    };

    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const scriptPath = path.join(os.tmpdir(), `vz-cli-mcp-loop-${Date.now()}.cjs`);
    fs.writeFileSync(
      scriptPath,
      [
        "let data = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (c) => (data += c));",
        "process.stdin.on('end', () => {",
        "  if (data.includes('<vizzard_tool_result tool_call_id=')) {",
        "    process.stdout.write('You have 3 unread items.');",
        "  } else {",
        "    process.stdout.write('Checking inbox...\\n```vizzard_tool_call\\n{\"name\":\"mcp__inbox__unread_count\",\"input\":{}}\\n```\\n');",
        "  }",
        "});",
      ].join("\n"),
    );

    const cliSettings = makeTestSettings({
      provider: "custom-cli",
      model: "default",
      cliExecutablePath: `node ${scriptPath}`,
    });
    // Spawn node with script path cleanly via a temp .cmd wrapper on Windows or .sh elsewhere
    const wrapperPath =
      process.platform === "win32"
        ? path.join(os.tmpdir(), `vz-cli-mcp-loop-${Date.now()}.cmd`)
        : path.join(os.tmpdir(), `vz-cli-mcp-loop-${Date.now()}.sh`);
    if (process.platform === "win32") {
      fs.writeFileSync(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
      fs.chmodSync(wrapperPath, 0o755);
    }
    cliSettings.ai.cliExecutablePath = wrapperPath;

    const toolExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => cliSettings,
      integrations,
      confirmExternalMcpTool: async () => true,
    });
    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: () => cliSettings,
      integrations,
      onStateChanged: () => {},
    });

    try {
      await loop.sendUserMessage("How many unread messages do I have?");
      expect(loop.getState().error).toBeUndefined();
      expect(loop.getState().messages.at(-1)?.text).toContain("3 unread items");
      expect(remoteCallSpy).toHaveBeenCalledTimes(1);
    } finally {
      try {
        fs.unlinkSync(scriptPath);
      } catch {}
      try {
        fs.unlinkSync(wrapperPath);
      } catch {}
    }
  });

  it("StepAdmissions prevents re-entrant deadlock on mutating external_mcp_call, unwraps Gemini arguments._/argumentsJson, and filters large MCP catalogs", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
      getTab: () => undefined,
    } as unknown as TabPoolManager;

    const remoteCalls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    const serverId = "33333333-3333-4333-8333-333333333333";
    const bigCatalog = Array.from({ length: 30 }, (_, idx) => ({
      name: idx === 7 ? "notion-create-pages" : `notion-tool-${idx}`,
      description: idx === 7 ? "Create one or more Notion pages" : `Helper tool #${idx}`,
      inputSchema: { type: "object", properties: { pages: { type: "array" } } },
      readOnly: idx !== 7,
    }));
    const integrations: McpIntegrationPort = {
      listConnectedServers: async () => [{ slug: serverId, name: "Notion", status: "connected" }],
      listConnections: async () => [
        {
          id: serverId,
          name: "Notion",
          endpoint: "https://mcp.notion.com/mcp",
          authType: "oauth",
          status: "connected",
          toolCount: bigCatalog.length,
        },
      ],
      listTools: async () => bigCatalog,
      callTool: async (_srv, toolName, args) => {
        remoteCalls.push({ toolName, args });
        return { url: "https://www.notion.so/page-123" };
      },
      close: async () => {},
    };

    // 1) Under ask_necessary inside StepAdmissions.run (the exact path that previously deadlocked!)
    let confirmCount = 0;
    const askExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeTestSettings({ permissionMode: "ask_necessary" }),
      integrations,
      confirmExternalMcpTool: async () => {
        confirmCount += 1;
        return true;
      },
    });
    const admissions = new StepAdmissions();
    const resAsk = await admissions.run((signal) =>
      askExecutor.execute({
        toolCallId: "tc-deadlock-check",
        sessionId: "s-dl",
        name: "external_mcp_call",
        input: {
          serverId: "notion",
          toolName: "notion-create-pages",
          arguments: { _: JSON.stringify({ pages: [{ title: "GATE Plan" }] }) },
        },
        signal,
      }),
    );
    expect(resAsk.isError).not.toBe(true);
    expect(confirmCount).toBe(1);
    expect(remoteCalls[0]).toEqual({
      toolName: "notion-create-pages",
      args: { pages: [{ title: "GATE Plan" }] },
    });

    // 2) Under autopilot inside StepAdmissions.run: must NOT set paused=true, and accepts argumentsJson
    const autoExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeTestSettings({ permissionMode: "autopilot" }),
      integrations,
      confirmExternalMcpTool: async () => {
        throw new Error("Should not ask confirmation in autopilot");
      },
    });
    const autoAdmissions = new StepAdmissions();
    const resAuto = await autoAdmissions.run((signal) =>
      autoExecutor.execute({
        toolCallId: "tc-auto-json",
        sessionId: "s-dl",
        name: "external_mcp_call",
        input: {
          serverId: "notion",
          toolName: "notion-create-pages",
          argumentsJson: JSON.stringify({ pages: [{ title: "Auto GATE" }] }),
        },
        signal,
      }),
    );
    expect(resAuto.isError).not.toBe(true);
    expect(autoAdmissions.wasPaused()).toBe(false);
    expect(remoteCalls[1]).toEqual({
      toolName: "notion-create-pages",
      args: { pages: [{ title: "Auto GATE" }] },
    });

    // 3) Invalid JSON in arguments._ returns clear error instead of sending junk upstream
    const badJson = await autoExecutor.execute({
      toolCallId: "tc-bad-json",
      sessionId: "s-dl",
      name: "external_mcp_call",
      input: {
        serverId: "notion",
        toolName: "notion-create-pages",
        arguments: { _: "{not valid json" },
      },
    });
    expect(badJson.isError).toBe(true);
    expect(badJson.output).toContain("Invalid JSON in arguments._");
    expect(remoteCalls).toHaveLength(2);

    // 4) Large catalog returns compact summary unfiltered, and full schema when filtered via query
    const compact = await autoExecutor.execute({
      toolCallId: "tc-compact",
      sessionId: "s-dl",
      name: "external_mcp_tools",
      input: { serverId: "notion" },
    });
    expect(compact.isError).not.toBe(true);
    expect(compact.output).toContain("Compact catalog returned");

    const filtered = await autoExecutor.execute({
      toolCallId: "tc-filter",
      sessionId: "s-dl",
      name: "external_mcp_tools",
      input: { serverId: "notion", query: "create page" },
    });
    expect(filtered.isError).not.toBe(true);
    expect(filtered.output).toContain("notion-create-pages");
    expect(filtered.output).toContain("inputSchema");
  });
});
