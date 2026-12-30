import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { BROWSER_RUN_PAGE_METHODS } from "../electron/main/agent/browserRun";
import { sanitizeGeminiParametersSchema } from "../electron/main/agent/models";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import {
  AGENT_TOOL_DEFINITIONS,
  EXTERNAL_MCP_TOOL_DEFINITIONS,
  ToolExecutor,
} from "../electron/main/agent/toolExecutor";
import {
  LAZY_TOOL_GROUP_META,
  LAZY_TOOL_GROUP_ORDER,
  LOAD_TOOLS_DEFINITION,
  buildActiveTools,
  detectToolGroupsForPrompt,
  formatLoadedToolResult,
  getToolGroupForName,
} from "../electron/main/agent/toolGroups";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { BrowserControlMcpServer } from "../electron/main/mcp/browserControlServer";
import {
  captureOffscreenUrl,
  normalizeOffscreenDimensions,
} from "../electron/main/browser/offscreenCapture";
import type { ToolExecutorPort } from "../electron/main/ports/agent";
import type { BrowserSettings } from "../shared/types";
import {
  extractInteractiveSnapshot,
  parseCliArgs,
  parseMcpHttpResponse,
  parseRectFlag,
  pickTabIdFromTabsOutput,
  resolveTarget,
  runCli,
} from "../scripts/vizzard-cli.mjs";

const servers: BrowserControlMcpServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function makeSettings(): BrowserSettings {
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
      provider: "openai",
      apiKey: "test-key",
      model: "gpt-4o-mini",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    },
  } as unknown as BrowserSettings;
}

describe("Tool-Schema Diet / Lazy Loading", () => {
  it("partitions all 51 tools cleanly and cuts idle browsing schema size substantially", () => {
    const allTools = [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS];
    const lazyNames = LAZY_TOOL_GROUP_ORDER.flatMap((g) => LAZY_TOOL_GROUP_META[g].tools);
    expect(new Set(lazyNames).size).toBe(lazyNames.length);
    for (const name of lazyNames) {
      expect(allTools.some((t) => t.name === name)).toBe(true);
      expect(getToolGroupForName(name)).toBeDefined();
    }
    expect(getToolGroupForName("mcp__github__list_issues")).toBe("external_mcp");

    const idleTools = buildActiveTools({
      baseTools: AGENT_TOOL_DEFINITIONS,
      externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
      loadedGroups: new Set(),
      hasExternalMcp: true,
      includeLoadTool: true,
    });
    const fullBytes = JSON.stringify(allTools).length;
    const idleBytes = JSON.stringify(idleTools).length;

    expect(idleTools.some((t) => t.name === "load_tools")).toBe(true);
    expect(idleTools.some((t) => t.name === "tab_read")).toBe(true);
    expect(idleTools.some((t) => t.name === "tab_click")).toBe(true);
    expect(idleTools.some((t) => t.name === "tab_scroll_until")).toBe(true);
    expect(idleTools.some((t) => t.name === "create_document")).toBe(false);
    expect(idleTools.some((t) => t.name === "save_workflow_script")).toBe(false);
    expect(idleTools.some((t) => t.name === "delegate_subagents")).toBe(false);
    expect(idleTools.some((t) => t.name === "tab_mouse")).toBe(false);
    expect(idleTools.some((t) => t.name === "external_mcp_call")).toBe(false);
    expect(idleBytes).toBeLessThan(fullBytes * 0.7);

    const sanitized = sanitizeGeminiParametersSchema(LOAD_TOOLS_DEFINITION.parameters);
    expect(sanitized.type).toBe("object");
    expect((sanitized.properties as Record<string, unknown>).groups).toBeDefined();
  });

  it("detects lazy groups accurately from user intent without over-loading normal browsing", () => {
    expect(detectToolGroupsForPrompt("Open example.com and read the heading")).toEqual([]);
    expect(detectToolGroupsForPrompt("Create a PowerPoint slide deck in q4.pptx")).toContain(
      "documents",
    );
    expect(detectToolGroupsForPrompt("Save this reusable workflow script for later")).toContain(
      "workflows",
    );
    expect(detectToolGroupsForPrompt("Compare these 3 sites in parallel using subagents")).toContain(
      "delegation",
    );
    expect(detectToolGroupsForPrompt("Drag the PDF scrollbar thumb down and upload report.pdf")).toContain(
      "advanced_browser",
    );
    expect(
      detectToolGroupsForPrompt("Find my flight confirmation in Notion", {
        hasExternalMcp: true,
        externalServerNames: ["Notion"],
      }),
    ).toContain("external_mcp");
    expect(
      detectToolGroupsForPrompt("Find my flight confirmation in Notion", {
        hasExternalMcp: false,
        externalServerNames: [],
      }),
    ).not.toContain("external_mcp");
  });

  it("loads deferred tool groups on demand inside AiAgentLoop", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const toolExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: makeSettings,
    });
    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: makeSettings,
      onStateChanged: () => {},
    });

    const seenTools: string[][] = [];
    let step = 0;
    vi.spyOn(
      loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> },
      "callProvider",
    ).mockImplementation(async (_ai, _sys, _owner, _dyn, _turns, _sig, callbacks) => {
      step += 1;
      const cb = callbacks as { tools?: Array<{ name: string }> } | undefined;
      seenTools.push((cb?.tools ?? []).map((t) => t.name));
      if (step === 1) {
        return {
          text: "",
          toolCalls: [
            {
              id: "lt-1",
              name: "load_tools",
              input: { groups: ["documents", "external_mcp"] },
            },
          ],
        };
      }
      return { text: "Loaded.", toolCalls: [] };
    });

    await loop.sendUserMessage("Hello there");

    expect(step).toBe(2);
    expect(seenTools[0]).toContain("load_tools");
    expect(seenTools[0]).not.toContain("create_document");
    expect(seenTools[1]).toContain("create_document");
    expect(seenTools[1]).toContain("create_spreadsheet");
    expect(seenTools[1]).not.toContain("external_mcp_call");

    const skipped = formatLoadedToolResult(["external_mcp"], {
      allTools: [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS],
      hasExternalMcp: false,
    });
    expect(skipped.skipped).toEqual(["external_mcp"]);
    expect(skipped.output).toContain("no external MCP servers are connected");
  });
});

describe("Thin CLI wrapper & docs/browser-mcp.md", () => {
  it("parses flags, targets, rects, tab IDs, SSE responses, and interactive snapshots", () => {
    const parsed = parseCliArgs(["click", "@e1", "--double", "--tab", "tab-9", "--intent", "save"]);
    expect(parsed.positionals).toEqual(["click", "@e1"]);
    expect(parsed.flags).toMatchObject({ double: true, tab: "tab-9", intent: "save" });

    expect(resolveTarget("@E3")).toEqual({ elementId: "@e3" });
    expect(resolveTarget("120,340")).toEqual({ x: 120, y: 340 });
    expect(resolveTarget("mark:7")).toEqual({ mark: 7 });
    expect(resolveTarget("css:#submit")).toEqual({ selector: "#submit" });
    expect(resolveTarget("Sign in")).toEqual({ text: "Sign in" });
    expect(resolveTarget("Search", "type")).toEqual({ textTarget: "Search" });

    expect(parseRectFlag("10,20,300,200")).toEqual({ x: 10, y: 20, width: 300, height: 200 });
    expect(
      pickTabIdFromTabsOutput(
        "2 web tab(s):\n1. [tab-a] One -> https://a.test\n2. * [tab-b] Two -> https://b.test",
      ),
    ).toBe("tab-b");
    expect(
      parseMcpHttpResponse("text/event-stream", 'event: message\ndata: {"result":{"ok":true}}\n\n'),
    ).toEqual({ result: { ok: true } });

    const compact = extractInteractiveSnapshot(
      [
        "URL: https://example.com/",
        "Title: Example",
        "Long paragraph of unrelated prose...",
        "Interactive elements (2):",
        "- @e1 link 'More info'",
        "- @e2 button 'Submit'",
        "<untrusted_element_locations> @e1 center=(10,20) </untrusted_element_locations>",
        "Another prose footer",
      ].join("\n"),
    );
    expect(compact).toContain("@e1");
    expect(compact).toContain("@e2");
    expect(compact).toContain("<untrusted_element_locations>");
    expect(compact).not.toContain("Long paragraph of unrelated prose");
  });

  it("drives a real BrowserControlMcpServer end-to-end and saves screenshots", async () => {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const fakePngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => [
          {
            id: "tab-live",
            workspaceId: "ws-default",
            currentUrl: "https://example.com/",
            pageControl: { kind: "none" },
            isInternalPage: () => false,
            getSnapshot: () => ({ title: "Example", url: "https://example.com/" }),
          },
        ],
        getActiveTabId: () => "tab-live",
        getTab: (id: string) =>
          id === "tab-live"
            ? {
                id: "tab-live",
                workspaceId: "ws-default",
                currentUrl: "https://example.com/",
                pageControl: { kind: "none" },
                isInternalPage: () => false,
                getSnapshot: () => ({ title: "Example", url: "https://example.com/" }),
              }
            : undefined,
      } as unknown as TabPoolManager,
      toolExecutor: {
        execute: async (opts: { name: string; input: Record<string, unknown> }) => {
          calls.push({ name: opts.name, input: opts.input });
          if (opts.name === "tab_read") {
            return {
              output:
                "URL: https://example.com/\nInteractive elements (2):\n- @e1 button 'Save'\n- @e2 textbox 'Name'\nBody prose skipped",
            };
          }
          if (opts.name === "tab_screenshot") {
            return {
              output: "[Crop offset: x=0, y=0 (100x100 CSS px)]",
              screenshotBase64: fakePngBase64,
            };
          }
          return { output: `ok:${opts.name}` };
        },
      } as unknown as ToolExecutorPort,
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
    });
    servers.push(server);
    const status = await server.start({ allowActions: true });

    const outLines: string[] = [];
    const errLines: string[] = [];
    const env = { VIZZARD_MCP_URL: status.localEndpoint!, VIZZARD_MCP_TOKEN: status.token! };

    const missingCode = await runCli(["tabs"], {
      env: {},
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
    });
    expect(missingCode).toBe(1);
    expect(errLines.join("\n")).toContain("Missing bearer token");

    const snapCode = await runCli(["snapshot", "-i"], {
      env,
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
    });
    expect(snapCode).toBe(0);
    expect(outLines.join("\n")).toContain("@e1 button 'Save'");
    expect(outLines.join("\n")).not.toContain("Body prose skipped");

    const clickCode = await runCli(["click", "@e1"], {
      env,
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
    });
    expect(clickCode).toBe(0);

    const typeCode = await runCli(["type", "@e2", "hello", "world", "--submit"], {
      env,
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
    });
    expect(typeCode).toBe(0);

    const tmpShot = path.join(os.tmpdir(), `vizzard-cli-shot-${Date.now()}.png`);
    try {
      const shotCode = await runCli(["screenshot", "--annotate", "--out", tmpShot], {
        env,
        stdout: (l) => outLines.push(l),
        stderr: (l) => errLines.push(l),
      });
      expect(shotCode).toBe(0);
      const savedBytes = await fsp.readFile(tmpShot);
      expect(savedBytes.equals(Buffer.from(fakePngBase64, "base64"))).toBe(true);
    } finally {
      await fsp.unlink(tmpShot).catch(() => {});
    }

    expect(calls.find((c) => c.name === "tab_click")?.input).toMatchObject({
      tabId: "tab-live",
      elementId: "@e1",
    });
    expect(calls.find((c) => c.name === "tab_type")?.input).toMatchObject({
      tabId: "tab-live",
      elementId: "@e2",
      text: "hello world",
      submit: true,
    });
    expect(outLines.join("\n")).not.toContain(status.token!);
    expect(errLines.join("\n")).not.toContain(status.token!);
  });

  it("documents every registered MCP tool and all 23 BROWSER_RUN_PAGE_METHODS in docs/browser-mcp.md", () => {
    const repoRoot = process.cwd();
    const doc = fs.readFileSync(path.join(repoRoot, "docs/browser-mcp.md"), "utf8");
    const serverSrc = fs.readFileSync(
      path.join(repoRoot, "electron/main/mcp/browserControlServer.ts"),
      "utf8",
    );
    const registeredNames = [...serverSrc.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    expect(registeredNames.length).toBe(44);
    for (const toolName of registeredNames) {
      expect(doc, `Missing tool ${toolName} in docs/browser-mcp.md`).toContain(`\`${toolName}\``);
    }
    expect(BROWSER_RUN_PAGE_METHODS.length).toBe(23);
    expect(BROWSER_RUN_PAGE_METHODS).toContain("scrollUntil");
    for (const method of BROWSER_RUN_PAGE_METHODS) {
      expect(doc, `Missing page.${method} in docs/browser-mcp.md`).toContain(`\`${method}\``);
    }
  });

  it("clamps offscreen worker dimensions and blocks non-HTTP URLs", async () => {
    expect(
      normalizeOffscreenDimensions({ width: 100, height: 9999, frameRate: 120, quality: 5 }),
    ).toEqual({ width: 320, height: 1600, frameRate: 60, quality: 20 });
    await expect(captureOffscreenUrl({ url: "file:///C:/Windows/System32" })).rejects.toThrow();
  });
});
