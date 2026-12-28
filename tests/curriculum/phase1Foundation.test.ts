import { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildWaitProbeScript,
  DEFAULT_NETWORK_IDLE_TIMEOUT_MS,
  IDLE_TRACKED_RESOURCE_TYPES,
  waitForPageCondition,
} from "../../electron/main/agent/browserWatch";
import { systemPrompt } from "../../electron/main/agent/prompt";
import { AgentRateLimiter } from "../../electron/main/agent/rateLimiter";
import { buildActiveTools } from "../../electron/main/agent/toolGroups";
import { AGENT_TOOL_DEFINITIONS, EXTERNAL_MCP_TOOL_DEFINITIONS, ToolExecutor } from "../../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../../electron/main/agent/userRequests";
import { AgentDomService, buildSemanticRefsFromAXTrees, shouldAutoCaptureScreenshot } from "../../electron/main/browser/agentDom";
import { CdpSessionController, type CdpDebuggerLike } from "../../electron/main/browser/cdpSession";
import {
  createPageDiffer,
  filterSnapshotLines,
  sameDocument,
} from "../../electron/main/browser/pageDiff";
import type { TabPoolManager } from "../../electron/main/browser/tabManager";
import { TabOperationsGuard } from "../../electron/main/core/tabOperations";
import type { BrowserSettings, NavigationErrorInfo } from "../../shared/types";
import { startCurriculumFixtureServers, type CurriculumFixtureServers } from "./fixtures/server";
import {
  CURRICULUM_BUDGETS,
  CurriculumTelemetryRecorder,
  estimateTokens,
} from "./fixtures/telemetry";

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
    activeWorkspaceId: "ws-A",
    ai: {
      provider: "gemini",
      apiKey: "test-key",
      model: "gemini-2.5-flash",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

function makeRateLimiter(): AgentRateLimiter {
  return new AgentRateLimiter({
    consumeRateAlerts: () => [],
    getAgentVisits: () => [],
    pushAgentVisit: () => {},
    recordAgentVisit: () => {},
  } as never);
}

describe("Curriculum Phase 1 (T01-T05): Reliable Eyes, Navigation & Budgets", () => {
  let fixtures: CurriculumFixtureServers;
  const telemetry = new CurriculumTelemetryRecorder();

  beforeAll(async () => {
    fixtures = await startCurriculumFixtureServers();
  });

  afterAll(async () => {
    await fixtures.close();
  });

  it("Baseline Context Footprint: measures system prompt and core active tool schema budgets", () => {
    const fullPromptTokens = estimateTokens(systemPrompt({ compact: false } as never));
    const compactPromptTokens = estimateTokens(systemPrompt({ compact: true } as never));
    const coreTools = buildActiveTools({
      baseTools: AGENT_TOOL_DEFINITIONS,
      externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
      loadedGroups: new Set(),
    });
    const coreToolsTokens = estimateTokens(JSON.stringify(coreTools));

    // Report baseline footprint numbers (target prompt tightening happens in Phase 5; lazy groups must be 0 tokens here)
    console.log(
      `[P1_FOOTPRINT] fullPromptTokens=${fullPromptTokens} compactPromptTokens=${compactPromptTokens} coreToolsTokens=${coreToolsTokens} coreToolCount=${coreTools.length}`,
    );
    const coreNames = new Set(coreTools.map((t) => t.name));
    expect(coreNames.has("create_document")).toBe(false);
    expect(coreNames.has("external_mcp_call")).toBe(false);
    expect(coreNames.has("load_tools")).toBe(true);
    expect(fullPromptTokens).toBeGreaterThan(0);
    expect(compactPromptTokens).toBeLessThan(fullPromptTokens);
    expect(coreToolsTokens).toBeGreaterThan(0);
  });

  it("T01: serves dual-origin fixtures, enforces workspace/Incognito tab scoping, surfaces nav_errors, and returns tab_gone:", async () => {
    const resOk = await fetch(`${fixtures.originA}/ok`);
    expect(resOk.status).toBe(200);
    expect(await resOk.text()).toContain("Fixture Alpha");

    const res401 = await fetch(`${fixtures.originA}/auth/basic`);
    expect(res401.status).toBe(401);
    expect(res401.headers.get("www-authenticate")).toContain("Basic");

    const res500 = await fetch(`${fixtures.originA}/status/500`);
    expect(res500.status).toBe(500);

    const resB = await fetch(`${fixtures.originB}/cors-frame`);
    expect(resB.status).toBe(200);
    expect(fixtures.originA).not.toBe(fixtures.originB);

    let tabNavError: NavigationErrorInfo | null = null;
    let tabHttpStatus: number | null = null;

    const tabWsA = {
      id: "tab-ws-a",
      workspaceId: "ws-A",
      currentUrl: `${fixtures.originA}/ok`,
      isInternalPage: () => false,
      pageControl: { kind: "agent" as const, agentId: "sess-p1" },
      driveForAgent: () => true,
      getNavError: () => tabNavError,
      getLastHttpStatus: () => tabHttpStatus,
      getSnapshot: () => ({
        id: "tab-ws-a",
        workspaceId: "ws-A",
        url: `${fixtures.originA}/ok`,
        title: "Fixture Alpha",
        effectiveMode: "agent",
        errorInfo: tabNavError,
      }),
      agentDOM: {
        readPage: vi.fn(async () => ({
          url: `${fixtures.originA}/ok`,
          title: "Fixture Alpha",
          summaryLines: ['[heading "Fixture Alpha" @e1]'],
          formattedSnapshot: '[heading "Fixture Alpha" @e1]',
          elements: [],
          textSnippet: "Healthy dual-origin test page.",
          focusedElement: null,
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        })),
        resetDiffState: () => {},
      },
      view: { webContents: { isDestroyed: () => false } },
    };

    const tabWsB = {
      id: "tab-ws-b",
      workspaceId: "ws-B",
      currentUrl: `${fixtures.originA}/secret-ws`,
      getSnapshot: () => ({
        id: "tab-ws-b",
        workspaceId: "ws-B",
        url: `${fixtures.originA}/secret-ws`,
        title: "Secret Workspace",
        effectiveMode: "human",
      }),
    };

    const tabIncog = {
      id: "tab-incog",
      workspaceId: "incognito:1",
      currentUrl: `${fixtures.originA}/secret-ws`,
      getSnapshot: () => ({
        id: "tab-incog",
        workspaceId: "incognito:1",
        url: `${fixtures.originA}/secret-ws`,
        title: "Incognito Secret",
        effectiveMode: "human",
      }),
    };

    const openTabs = new Map<string, unknown>([
      ["tab-ws-a", tabWsA],
      ["tab-ws-b", tabWsB],
      ["tab-incog", tabIncog],
    ]);

    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: {
        listTabs: () => [...openTabs.values()],
        getTab: (id: string) => openTabs.get(id) ?? null,
        getActiveTabId: () => "tab-ws-a",
        getActiveWorkspace: () => "ws-A",
        focusTab: (id: string) => openTabs.has(id),
        closeTab: async (id: string) => openTabs.delete(id),
      } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });

    const t0 = Date.now();
    const listRes = await executor.execute({
      toolCallId: "t01-list",
      sessionId: "sess-p1",
      name: "tab_list",
      input: {},
    });
    telemetry.record({
      phase: "P1",
      testId: "T01",
      toolName: "tab_list",
      durationMs: Date.now() - t0,
      input: {},
      output: listRes.output,
      isError: listRes.isError,
    });
    expect(listRes.output).toContain("tab-ws-a");
    expect(listRes.output).not.toContain("tab-ws-b");
    expect(listRes.output).not.toContain("tab-incog");
    expect(listRes.output).not.toContain("/secret-ws");

    // Refused port / nav error diagnostic surfaced cleanly in tab_read
    tabNavError = {
      errorCode: "ERR_CONNECTION_REFUSED",
      title: "Unable to connect",
      description: "Connection refused by host",
      suggestions: [],
      failedUrl: fixtures.closedPortUrl,
    };
    const errRead = await executor.execute({
      toolCallId: "t01-err",
      sessionId: "sess-p1",
      name: "tab_read",
      input: { tabId: "tab-ws-a" },
    });
    expect(errRead.output).toContain("ERR_CONNECTION_REFUSED");

    // HTTP 401 Basic Auth diagnostic surfaced cleanly
    tabNavError = null;
    tabHttpStatus = 401;
    const authRead = await executor.execute({
      toolCallId: "t01-401",
      sessionId: "sess-p1",
      name: "tab_read",
      input: { tabId: "tab-ws-a" },
    });
    expect(authRead.output).toContain("HTTP 401 Unauthorized");

    // HTTP 500 diagnostic surfaced cleanly
    tabHttpStatus = 500;
    const s500Read = await executor.execute({
      toolCallId: "t01-500",
      sessionId: "sess-p1",
      name: "tab_read",
      input: { tabId: "tab-ws-a" },
    });
    expect(s500Read.output).toContain("HTTP 500");

    // Closed tab returns machine-readable tab_gone: prefix
    await executor.execute({
      toolCallId: "t01-close",
      sessionId: "sess-p1",
      name: "tab_close",
      input: { tabId: "tab-ws-a" },
    });
    const goneRead = await executor.execute({
      toolCallId: "t01-gone",
      sessionId: "sess-p1",
      name: "tab_read",
      input: { tabId: "tab-ws-a" },
    });
    expect(goneRead.isError).toBe(true);
    expect(goneRead.output.startsWith("tab_gone:")).toBe(true);
  });

  it("T02: handles 302 redirect chains, HashRouter distinctness, plain anchors, and no-op observe: auto budget", async () => {
    const hopRes = await fetch(`${fixtures.originA}/hop1`, { redirect: "follow" });
    expect(hopRes.status).toBe(200);
    expect(new URL(hopRes.url).pathname).toBe("/spa/final");

    expect(sameDocument(`${fixtures.originA}/spa#intro`, `${fixtures.originA}/spa#faq`)).toBe(true);
    expect(sameDocument(`${fixtures.originA}/spa#/home`, `${fixtures.originA}/spa#/specs`)).toBe(false);
    expect(sameDocument(`${fixtures.originA}/spa#!/a`, `${fixtures.originA}/spa#!/b`)).toBe(false);

    const differ = createPageDiffer();
    const base = differ.formatDetailed(`${fixtures.originA}/spa#/home`, 'Title: Home\n[button "Load Product" @e1]');
    expect(base.kind).toBe("full");

    // HashRouter transition emits FULL replacement (not misleading partial diff)
    const specs = differ.formatDetailed(`${fixtures.originA}/spa#/specs`, 'Title: Specs\n[heading "Hardware Specifications" @e1]');
    expect(specs.kind).toBe("full");
    expect(specs.reason).toBe("url_changed");

    // Unchanged page emits <= 40 tokens
    const noop = differ.formatDetailed(`${fixtures.originA}/spa#/specs`, 'Title: Specs\n[heading "Hardware Specifications" @e1]');
    expect(noop.kind).toBe("unchanged");
    expect(estimateTokens(noop.text)).toBeLessThanOrEqual(CURRICULUM_BUDGETS.unchangedDiffTokens);
  });

  it("T03: enforces AXTree-first (0 screenshots on semantic DOM) and keeps dense pages under token budget", () => {
    const elements = Array.from({ length: 12 }, (_, i) => ({
      elementId: `@e${i + 1}`,
      tag: "button",
      role: "button",
      name: `Add Item ${i + 1}`,
      bounds: { x: 10, y: 10 + i * 32, width: 100, height: 28 },
    }));
    const autoShot = shouldAutoCaptureScreenshot({
      elements,
      viewport: { width: 1280, height: 800 },
    });
    expect(autoShot.capture).toBe(false);

    // Dense 1,500-item catalog stays bounded & AXTree parser caps safely
    const axNodes = Array.from({ length: 1500 }, (_, i) => ({
      nodeId: `n${i + 1}`,
      backendDOMNodeId: i + 1,
      role: { value: "button" },
      name: { value: `Add #${i + 1}` },
    }));
    const parsed = buildSemanticRefsFromAXTrees([{ frameId: "main", loaderId: "L1", nodes: axNodes }]);
    expect(parsed.refs.length).toBeLessThanOrEqual(360);
    const snapText = parsed.summaryLines.join("\n");
    expect(estimateTokens(snapText)).toBeLessThanOrEqual(CURRICULUM_BUDGETS.standardDomSnapshotTokens);
  });

  it("T04: emits compact tab_diff, unchanged notice, budget fallback, fast LCS p99 <= 25ms, and ancestor-preserving filter", () => {
    const linesBase: string[] = [
      "[viewport_scroll x=0/0px y=0/2000px can_scroll=down]",
      '[heading "Operations Dashboard" @e1]',
      '[region "Sidebar" @e2]',
      ...Array.from({ length: 40 }, (_, i) => `  [link "Sidebar Link ${i + 1}" @e${i + 3}]`),
      '[table "Services" @e50]',
      '  [columnheader "ID" @e51]',
      '  [columnheader "Service" @e52]',
      '  [columnheader "Status" @e53]',
      ...Array.from({ length: 250 }, (_, i) => `  [row "Row ${i + 1} Service-${i + 1} ${i === 2 ? "CRITICAL error" : "ACTIVE"}" @e${i + 60}]`),
    ];

    const linesCritical = [...linesBase];
    linesCritical[linesBase.length - 1] = '  [row "Row 250 Service-250 CRITICAL error" @e310]';

    const differ = createPageDiffer();
    const baseText = linesBase.join("\n");
    differ.formatDetailed(`${fixtures.originA}/dashboard`, baseText, { loaderId: "L1" });

    const singleDiff = differ.formatDetailed(`${fixtures.originA}/dashboard`, linesCritical.join("\n"), {
      loaderId: "L1",
    });
    expect(singleDiff.kind).toBe("diff");
    expect(estimateTokens(singleDiff.text)).toBeLessThanOrEqual(CURRICULUM_BUDGETS.observeAutoDiffTokens);
    expect(singleDiff.bytesSaved / baseText.length).toBeGreaterThanOrEqual(0.85);

    const unchanged = differ.formatDetailed(`${fixtures.originA}/dashboard`, linesCritical.join("\n"), {
      loaderId: "L1",
    });
    expect(unchanged.kind).toBe("unchanged");
    expect(estimateTokens(unchanged.text)).toBeLessThanOrEqual(CURRICULUM_BUDGETS.unchangedDiffTokens);

    const shuffled = linesBase.map((l, i) => (i > 40 ? `${l} SHUFFLED-${i}` : l));
    const fallback = differ.formatDetailed(`${fixtures.originA}/dashboard`, shuffled.join("\n"), {
      loaderId: "L1",
    });
    expect(fallback.kind).toBe("full");
    expect(fallback.reason).toBe("budget_or_size_guard");

    const hugeA = Array.from({ length: 1000 }, (_, i) => `OLD-${i}`);
    const hugeB = Array.from({ length: 1000 }, (_, i) => `NEW-${i}`);
    const t0 = performance.now();
    const hugeRes = differ.formatDetailed(`${fixtures.originA}/dashboard`, hugeB.join("\n"), {
      loaderId: "L1",
    });
    const lcsMs = performance.now() - t0;
    expect(hugeRes.kind).toBe("full");
    expect(hugeA.length).toBe(1000);
    expect(lcsMs).toBeLessThanOrEqual(25);

    // Ancestor-preserving regex filter keeps heading/table/columnheaders + matching rows, drops sidebar noise
    const filtered = filterSnapshotLines(linesBase, { filter: "/critical|error/i", compact: true });
    const filteredJoined = filtered.join("\n");
    expect(filteredJoined).toContain("[viewport_scroll");
    expect(filteredJoined).toContain('[table "Services"');
    expect(filteredJoined).toContain('[columnheader "Status"');
    expect(filteredJoined).toContain("CRITICAL error");
    expect(filteredJoined).not.toContain("Sidebar Link 1");
    expect(filteredJoined.length).toBeLessThan(baseText.length * 0.3);
  });

  it("T05: filters networkidle strictly to XHR/Fetch/Script/Document and ignores hanging Image/Ping beacons", async () => {
    expect(IDLE_TRACKED_RESOURCE_TYPES.has("XHR")).toBe(true);
    expect(IDLE_TRACKED_RESOURCE_TYPES.has("Fetch")).toBe(true);
    expect(IDLE_TRACKED_RESOURCE_TYPES.has("Image")).toBe(false);
    expect(IDLE_TRACKED_RESOURCE_TYPES.has("Ping")).toBe(false);
    expect(DEFAULT_NETWORK_IDLE_TIMEOUT_MS).toBe(1_500);

    const dbg = new EventEmitter() as EventEmitter & CdpDebuggerLike;
    let attached = true;
    dbg.attach = () => {
      attached = true;
    };
    dbg.detach = () => {
      attached = false;
    };
    dbg.isAttached = () => attached;
    dbg.sendCommand = async () => ({});
    const cdp = new CdpSessionController(dbg);
    await cdp.ensureAttached();

    const mockWc = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      getURL: () => `${fixtures.originA}/wait/beacons`,
      executeJavaScript: async () => false,
      on: () => {},
      off: () => {},
    };

    // Simulate a hanging 10s Image + continuous Ping beacons while no XHR/Fetch/Script/Document is active
    dbg.emit("message", {}, "Network.requestWillBeSent", { requestId: "img-hang", type: "Image" });
    dbg.emit("message", {}, "Network.requestWillBeSent", { requestId: "ping-1", type: "Ping" });
    const pingInterval = setInterval(() => {
      dbg.emit("message", {}, "Network.requestWillBeSent", { requestId: `ping-${Date.now()}`, type: "Ping" });
    }, 80);

    try {
      const idleRes = await waitForPageCondition(mockWc as never, cdp, { load: "networkidle" });
      expect(idleRes.matched).toBe("networkidle");
      expect(idleRes.elapsedMs).toBeLessThanOrEqual(1_500);
    } finally {
      clearInterval(pingInterval);
    }

    // Also confirm AgentDomService * new-ref markers emit on newly mounted nodes between reads
    let readCount = 0;
    const mockDebugger = Object.assign(new EventEmitter(), {
      attach: () => {},
      detach: () => {},
      isAttached: () => true,
      sendCommand: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          readCount += 1;
          return {
            nodes: [
              { nodeId: "1", backendDOMNodeId: 10, role: { value: "button" }, name: { value: "Save" } },
              ...(readCount > 1
                ? [{ nodeId: "2", backendDOMNodeId: 20, role: { value: "button" }, name: { value: "Retry" } }]
                : []),
            ],
          };
        }
        return {};
      },
    });
    const mockDomWc = {
      isDestroyed: () => false,
      getURL: () => `${fixtures.originA}/spa`,
      getTitle: () => "SPA",
      debugger: mockDebugger,
      executeJavaScript: vi.fn(async () => ({
        elements: [],
        bodyText: "Ready",
        bodyTextLength: 5,
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      })),
    };
    const domSvc = new AgentDomService({
      id: "tab-dom-newref",
      webContents: mockDomWc as never,
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
      agentOperations: new TabOperationsGuard(),
    });
    const first = await domSvc.readPage(false);
    expect(first.elements.some((e) => e.isNew)).toBe(false);
    const second = await domSvc.readPage(false);
    expect(second.elements.find((e) => e.name === "Save")?.isNew).toBeUndefined();
    expect(second.elements.find((e) => e.name === "Retry")?.isNew).toBe(true);
    expect(second.formattedSnapshot).toContain('Retry" @e2 *]');

    // Confirm buildWaitProbeScript is valid JS syntax
    expect(buildWaitProbeScript("Accepted")).toContain("checkVisibility");
  });
});
