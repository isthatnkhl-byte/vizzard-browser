import { describe, expect, it, vi } from "vitest";
import { runBrowserScript } from "../electron/main/agent/browserRun";
import { formatVizzardCliToolsSection } from "../electron/main/agent/claudeAcpHost";
import { resolveModelSpec } from "../electron/main/agent/modelCatalog";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { AGENT_TOOL_DEFINITIONS, ToolExecutor } from "../electron/main/agent/toolExecutor";
import {
  buildActiveTools,
  LAZY_TOOL_GROUP_META,
} from "../electron/main/agent/toolGroups";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { AgentDomService } from "../electron/main/browser/agentDom";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import type { BrowserSettings } from "../shared/types";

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
    ai: {
      provider: "antigravity-cli",
      apiKey: "",
      model: "gemini-4-hydrogen",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    },
  } as unknown as BrowserSettings;
}

function makeHost(executeJavaScript: (script: string, userGesture?: boolean) => Promise<unknown>) {
  const wc = {
    isDestroyed: () => false,
    getURL: () => "https://dsavizco.vercel.app/problems",
    getTitle: () => "Problems",
    executeJavaScript,
    debugger: {
      attach: () => {},
      detach: () => {},
      isAttached: () => false,
      sendCommand: async () => ({}),
      on: () => {},
      removeListener: () => {},
    },
  };
  return {
    id: "tab-test",
    webContents: wc as never,
    agentOperations: new TabOperationsGuard(),
    isControlActiveForAgent: () => true,
    setAgentCursor: () => {},
    getViewportBounds: () => ({ width: 1280, height: 800 }),
  };
}

describe("CLI scrolling, findByText, readPage notices, and tab_run ergonomics", () => {
  it("keeps tab_scroll_until in core always-active tools", () => {
    expect(LAZY_TOOL_GROUP_META.advanced_browser.tools).not.toContain("tab_scroll_until");
    const idle = buildActiveTools({
      baseTools: AGENT_TOOL_DEFINITIONS,
      loadedGroups: new Set(),
      includeLoadTool: true,
    });
    expect(idle.some((t) => t.name === "tab_scroll_until")).toBe(true);
  });

  it("matches split-node #112 without falsely matching #1127 and preserves scroll/pagination metadata", async () => {
    const dom = new AgentDomService(
      makeHost(async () => ({
        bodyText: "Medium | (1127) | Hard\n#1127\nOther\n#\n112\nMEDIUM\nPath Sum",
        cardTexts: ["# 112 MEDIUM Path Sum Visualize"],
        paginationHints: ["Load More (1491 remaining)", "Show all 1539"],
        scroll: { x: 0, y: 0, maxX: 0, maxY: 6326 },
      })),
    );
    const res = await dom.findByText("#112");
    expect(res.matches.length).toBeGreaterThanOrEqual(1);
    expect(res.matches.some((m) => m.context.includes("#1127"))).toBe(false);
    expect(res.matches.some((m) => m.context.includes("112"))).toBe(true);
    expect(res.scroll).toEqual({ x: 0, y: 0, maxX: 0, maxY: 6326 });
    expect(res.paginationHints).toEqual(["Load More (1491 remaining)", "Show all 1539"]);

    const spaceQuery = await dom.findByText("# 112");
    expect(spaceQuery.matches.length).toBeGreaterThanOrEqual(1);
    expect(spaceQuery.matches.some((m) => m.context.includes("#1127"))).toBe(false);

    // Backward-compatible with legacy plain-string mocks
    const legacyDom = new AgentDomService(makeHost(async () => "Alpha\n#\n112\nBeta"));
    const legacyRes = await legacyDom.findByText("#112");
    expect(legacyRes.matches).toHaveLength(1);
  });

  it("scrollUntil matches split-node #112 without stopping falsely on #1127", async () => {
    let call = 0;
    const dom = new AgentDomService(
      makeHost(async () => {
        call += 1;
        if (call === 1) {
          return { text: "Header\n#1127\nUnrelated", sy: 0, my: 1000 };
        }
        return { text: "Card\n#\n112\nPath Sum", sy: 520, my: 1000 };
      }),
    );
    vi.spyOn(dom, "scrollSmooth").mockResolvedValue({ success: true, message: "ok" } as never);
    vi.spyOn(dom, "locateLiveTarget").mockResolvedValue(null);

    const out = await dom.scrollUntil({ matchText: "#112", maxScrolls: 3 });
    expect(out.found).toBe(true);
    expect(out.stepsTaken).toBe(1);
  });

  it("readPage appends inline notices when DOM elements hit cap or body text is truncated", async () => {
    const dom = new AgentDomService(
      makeHost(async () => ({
        elements: [],
        domElementsTruncated: true,
        focused: null,
        bodyText: "short excerpt",
        bodyTextLength: 18500,
        scroll: { x: 0, y: 0, maxX: 0, maxY: 8000 },
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      })),
    );
    const read = await dom.readPage(false);
    expect(read.truncated).toBe(true);
    expect(read.formattedSnapshot).toContain("interactive elements hit cap");
    expect(read.formattedSnapshot).toContain("tab_scroll_until");
    expect(read.textSnippet).toContain("visible text truncated (showing excerpt of 18500 chars)");
  });

  it("tab_click falls back to locateLiveTarget when only name is provided, and tab_find_by_text gives pagination hints on zero matches", async () => {
    const locateLiveTarget = vi.fn(async () => ({
      found: true,
      x: 420,
      y: 260,
      width: 110,
      height: 36,
      label: "Show all 1539",
      matchCount: 1,
    }));
    const clickAtAbsolute = vi.fn(async () => ({ success: true, message: "Clicked (left x1) at (420, 260)" }));
    const findByText = vi.fn(async () => ({
      matches: [],
      scroll: { x: 0, y: 0, maxX: 0, maxY: 6326 },
      paginationHints: ["Load More (1491 remaining)", "Show all 1539"],
    }));

    const fakeTab = {
      id: "tab-1",
      workspaceId: "ws-default",
      currentUrl: "https://dsavizco.vercel.app/problems",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-1" },
      driveForAgent: () => true,
      view: { webContents: { isDestroyed: () => false, getURL: () => "https://dsavizco.vercel.app/problems" } },
      agentDOM: {
        locateLiveTarget,
        clickAtAbsolute,
        findByText,
      },
    };
    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      getTab: (id: string) => (id === "tab-1" ? fakeTab : null),
      listTabs: () => [fakeTab],
      getActiveTabId: () => "tab-1",
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => ({ ...makeSettings(), ai: { ...makeSettings().ai, permissionMode: "autopilot" } }),
    });

    const clickRes = await executor.execute({
      toolCallId: "tc-1",
      sessionId: "sess-1",
      name: "tab_click",
      input: { tabId: "tab-1", name: "Show all 1539" },
    });
    expect(clickRes.isError).toBeFalsy();
    expect(locateLiveTarget).toHaveBeenCalledWith({ text: "Show all 1539" }, undefined);
    expect(clickAtAbsolute).toHaveBeenCalledTimes(1);

    const findRes = await executor.execute({
      toolCallId: "tc-2",
      sessionId: "sess-1",
      name: "tab_find_by_text",
      input: { tabId: "tab-1", text: "#112" },
    });
    expect(findRes.isError).toBeFalsy();
    expect(findRes.output).toContain("y=0/6326px");
    expect(findRes.output).toContain("Load More (1491 remaining)");
    expect(findRes.output).toContain("tab_scroll_until");
  });

  it("documents text-only screenshot limit and page.* sandbox rules in CLI tools prompt", () => {
    const prompt = formatVizzardCliToolsSection(AGENT_TOOL_DEFINITIONS.slice(0, 2));
    expect(prompt).toContain("TEXT-ONLY SCREENSHOT LIMIT");
    expect(prompt).toContain("cannot view screenshot pixels");
    expect(prompt).toContain("tab_scroll_until");
    expect(prompt).toContain("page.evaluate");
    expect(prompt).toContain("observe: true");
    expect(prompt).toContain("JSON array");
    expect(prompt).toContain("event conditions");
    expect(prompt).toContain("page.evaluate(");
    expect(prompt).toContain("page.click(");
    expect(prompt).toContain("{ role, name, text, elementId }");
    const waitDef = AGENT_TOOL_DEFINITIONS.find((t) => t.name === "tab_wait");
    expect(waitDef?.description).toContain("Prefer event conditions");
  });

  it("skips control-popup pass-through IPC when clicks miss the popup rect and runs it when overlapping", async () => {
    const execJs = vi.fn(async (expr: string) => {
      if (expr.includes("innerWidth")) return [1280, 800];
      return true;
    });
    const baseHost = makeHost(execJs);
    const host = {
      ...baseHost,
      webContents: {
        ...(baseHost.webContents as unknown as Record<string, unknown>),
        sendInputEvent: () => {},
        getZoomFactor: () => 1,
      } as never,
      getControlPopupPos: () => ({ x: 500, y: 12 }),
    };
    const dom = new AgentDomService(host);

    // Click far away from popup rect -> zero popup hide/restore calls
    execJs.mockClear();
    await dom.clickAtAbsolute(120, 520);
    expect(execJs.mock.calls.some(([expr]) => String(expr).includes("__vz-control-popup-host"))).toBe(false);

    // Click inside popup rect -> runs hide + restore pass-through
    execJs.mockClear();
    await dom.clickAtAbsolute(640, 30);
    const popupCalls = execJs.mock.calls.filter(([expr]) => String(expr).includes("__vz-control-popup-host"));
    expect(popupCalls).toHaveLength(2);
  });

  it("tab_click with observe: true invokes waitForClickSettle before readPage", async () => {
    const callOrder: string[] = [];
    const fakeTab = {
      id: "tab-settle",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-settle" },
      driveForAgent: () => true,
      view: { webContents: { isDestroyed: () => false, getURL: () => "https://example.com/", getTitle: () => "Example" } },
      agentDOM: {
        locateLiveTarget: vi.fn(async () => ({ found: true, x: 100, y: 200, width: 80, height: 30, label: "Next", matchCount: 1 })),
        clickAtAbsolute: vi.fn(async () => ({ success: true, message: "Clicked at (100, 200)" })),
        waitForClickSettle: vi.fn(async () => {
          callOrder.push("settle");
        }),
        readPage: vi.fn(async () => {
          callOrder.push("read");
          return {
            url: "https://example.com/next",
            title: "Next",
            summaryLines: [],
            formattedSnapshot: "",
            elements: [],
            textSnippet: "Loaded",
            focusedElement: null,
            viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
          };
        }),
        resetDiffState: () => {},
      },
    };
    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      getTab: (id: string) => (id === "tab-settle" ? fakeTab : null),
      listTabs: () => [fakeTab],
      getActiveTabId: () => "tab-settle",
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => ({ ...makeSettings(), ai: { ...makeSettings().ai, permissionMode: "autopilot" } }),
    });
    const res = await executor.execute({
      toolCallId: "tc-settle",
      sessionId: "sess-settle",
      name: "tab_click",
      input: { tabId: "tab-settle", text: "Next", observe: true },
    });
    expect(res.isError, res.output).toBeFalsy();
    expect(callOrder).toEqual(["settle", "read"]);
  });

  it("tab_open and tab_navigate support observe: true to skip extra tab_read turns", async () => {
    const readPage = vi.fn(async () => ({
      url: "https://example.com/",
      title: "Example Domain",
      summaryLines: ['[heading "Example Domain" @e1]', '[link "Learn more" @e2]'],
      formattedSnapshot: '[heading "Example Domain" @e1]\n[link "Learn more" @e2]',
      elements: [
        { elementId: "@e1", refVersion: 1, tag: "heading", role: "heading", name: "Example Domain", bounds: { x: 10, y: 10, width: 200, height: 40 } },
      ],
      textSnippet: "Example Domain Learn more",
      focusedElement: null,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const fakeTab = {
      id: "tab-obs",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-obs" },
      driveForAgent: () => true,
      view: {
        webContents: {
          isDestroyed: () => false,
          isLoading: () => false,
          isLoadingMainFrame: () => false,
          getURL: () => "https://example.com/",
          getTitle: () => "Example Domain",
          once: () => {},
          removeListener: () => {},
        },
      },
      agentDOM: { readPage, resetDiffState: () => {} },
    };
    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      createTab: () => fakeTab,
      closeTab: async () => true,
      navigateTab: () => true,
      getTab: (id: string) => (id === "tab-obs" ? fakeTab : null),
      listTabs: () => [fakeTab],
      getActiveTabId: () => "tab-obs",
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => ({ ...makeSettings(), ai: { ...makeSettings().ai, permissionMode: "autopilot" } }),
      dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    const openRes = await executor.execute({
      toolCallId: "tc-open",
      sessionId: "sess-obs",
      name: "tab_open",
      input: { url: "https://example.com", observe: true },
    });
    expect(openRes.isError, openRes.output).toBeFalsy();
    expect(openRes.output).toContain("Opened tab tab-obs");
    expect(openRes.output).toContain("Example Domain");
    expect(openRes.output).toContain("@e1");

    const navRes = await executor.execute({
      toolCallId: "tc-nav",
      sessionId: "sess-obs",
      name: "tab_navigate",
      input: { tabId: "tab-obs", url: "https://example.com", observe: true },
    });
    expect(navRes.isError).toBeFalsy();
    expect(navRes.output).toContain("Navigated tab-obs");
    expect(navRes.output).toContain("@e1");
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it("appends helpful page.* / page.evaluate hint when tab_run references document directly", async () => {
    await expect(
      runBrowserScript("return document.title;", {
        signal: new AbortController().signal,
        format: (p) => p.text,
        screenshot: async () => undefined,
        act: async () => ({ page: { url: "https://example.com", text: "" } }),
      }),
    ).rejects.toThrow(/page\.evaluate/);
  });

  it("maps Gemini CLI models to 1M contextWindow and Claude CLI models to 200k instead of 128k fallback", () => {
    expect(
      resolveModelSpec({ provider: "antigravity-cli", model: "gemini-4-hydrogen" }).contextWindow,
    ).toBe(1_048_576);
    expect(
      resolveModelSpec({ provider: "gemini-cli", model: "gemini-2.5-pro" }).contextWindow,
    ).toBe(1_048_576);
    expect(
      resolveModelSpec({ provider: "claude-acp", model: "claude-sonnet-4-5" }).contextWindow,
    ).toBe(200_000);
    expect(
      resolveModelSpec({ provider: "custom-cli", model: "local-llama" }).contextWindow,
    ).toBe(128_000);
  });

  it("ranks exact and word-boundary matches before partial substrings for any text, button, or number", async () => {
    const dom = new AgentDomService(
      makeHost(async () => ({
        bodyText: "Medium (1127)\nUnsubmitted drafts\nSubmit Solution\n#112 Path Sum\n112",
        cardTexts: ["Submit"],
        paginationHints: [],
        scroll: { x: 0, y: 0, maxX: 0, maxY: 1200 },
      })),
    );
    const numRes = await dom.findByText("112");
    expect(numRes.matches[0]?.matchKind).toBe("exact");
    expect(numRes.matches[0]?.context).toContain("112");
    expect(numRes.matches[1]?.matchKind).toBe("boundary");
    expect(numRes.matches[1]?.context).toContain("#112");
    expect(numRes.matches.at(-1)?.matchKind).toBe("partial");
    expect(numRes.matches.at(-1)?.context).toContain("1127");

    const wordRes = await dom.findByText("Submit");
    expect(wordRes.matches[0]?.matchKind).toBe("exact");
    expect(wordRes.matches[1]?.matchKind).toBe("boundary");
    expect(wordRes.matches[1]?.context).toContain("Submit Solution");
    expect(wordRes.matches.at(-1)?.matchKind).toBe("partial");
    expect(wordRes.matches.at(-1)?.context).toContain("Unsubmitted");
  });

  it("scrollUntil prioritizes word-boundary matches over partial hits while falling back to partial if no boundary match exists", async () => {
    let call = 0;
    const dom = new AgentDomService(
      makeHost(async () => {
        call += 1;
        if (call === 1) return { text: "Unsubmitted items", sy: 0, my: 1000 };
        return { text: "Action: Submit Solution", sy: 520, my: 1000 };
      }),
    );
    vi.spyOn(dom, "scrollSmooth").mockResolvedValue({ success: true, message: "ok" } as never);
    vi.spyOn(dom, "locateLiveTarget").mockResolvedValue(null);
    const res = await dom.scrollUntil({ matchText: "Submit", maxScrolls: 3 });
    expect(res.found).toBe(true);
    expect(res.stepsTaken).toBe(1);
    expect(res.extractedText).toContain("Submit Solution");

    const partialDom = new AgentDomService(
      makeHost(async () => ({ text: "Only Unsubmitted here", sy: 0, my: 0 })),
    );
    vi.spyOn(partialDom, "scrollSmooth").mockResolvedValue({ success: true, message: "ok" } as never);
    vi.spyOn(partialDom, "locateLiveTarget").mockResolvedValue(null);
    const partialRes = await partialDom.scrollUntil({ matchText: "Submit", maxScrolls: 2 });
    expect(partialRes.found).toBe(true);
    expect(partialRes.message).toContain("partial match");
    expect(partialRes.extractedText).toContain("Unsubmitted");
  });

  it("trims element_locations to high-value targets by default and includes all named controls when includeLocations=true", async () => {
    const readPage = vi.fn(async () => ({
      url: "https://example.com/",
      title: "Example",
      summaryLines: ['[button "Save" @e1]', '[canvas @e2]'],
      formattedSnapshot: '[button "Save" @e1]\n[canvas @e2]',
      elements: [
        { elementId: "@e1", refVersion: 1, tag: "button", role: "button", name: "Save", bounds: { x: 10, y: 10, width: 80, height: 32 } },
        { elementId: "@e2", refVersion: 1, tag: "canvas", role: "canvas", name: "Game", bounds: { x: 0, y: 60, width: 400, height: 300 } },
      ],
      textSnippet: "Save",
      focusedElement: null,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const fakeTab = {
      id: "tab-loc",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-loc" },
      driveForAgent: () => true,
      view: { webContents: { isDestroyed: () => false, getURL: () => "https://example.com/", getTitle: () => "Example" } },
      agentDOM: { readPage, resetDiffState: () => {} },
    };
    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      getTab: (id: string) => (id === "tab-loc" ? fakeTab : null),
      listTabs: () => [fakeTab],
      getActiveTabId: () => "tab-loc",
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => ({ ...makeSettings(), ai: { ...makeSettings().ai, permissionMode: "autopilot" } }),
    });

    const slimRes = await executor.execute({
      toolCallId: "tc-slim",
      sessionId: "sess-loc",
      name: "tab_read",
      input: { tabId: "tab-loc" },
    });
    expect(slimRes.output).toContain("@e2 canvas");
    expect(slimRes.output).not.toContain("@e1 button \"Save\": center=");
    expect(slimRes.output).toContain("1 named @eN DOM controls omitted");

    const fullRes = await executor.execute({
      toolCallId: "tc-full",
      sessionId: "sess-loc",
      name: "tab_read",
      input: { tabId: "tab-loc", includeLocations: true },
    });
    expect(fullRes.output).toContain("@e1 button \"Save\": center=");
    expect(fullRes.output).toContain("@e2 canvas");
  });
});
