import { describe, expect, it, vi } from "vitest";
import { systemPrompt } from "../electron/main/agent/prompt";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { AgentDomService } from "../electron/main/browser/agentDom";
import {
  CdpSessionController,
  FAST_INSERT_CHUNK_SIZE,
  splitTextIntoSafeChunks,
} from "../electron/main/browser/cdpSession";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import type { BrowserSettings } from "../shared/types";

function makeApiSettings(): BrowserSettings {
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
      provider: "gemini",
      apiKey: "test-key",
      model: "gemini-2.5-flash",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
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

describe("API-specific tweaks: observe defaults, observe: auto, and fast code-editor typing", () => {
  it("tab_open and tab_navigate default observe to true (with element_locations diet) and allow observe: false opt-out", async () => {
    const readPage = vi.fn(async () => ({
      url: "https://example.com/",
      title: "Example Domain",
      summaryLines: ['[heading "Example Domain" @e1]', '[button "Submit" @e2]'],
      formattedSnapshot: '[heading "Example Domain" @e1]\n[button "Submit" @e2]',
      elements: [
        {
          elementId: "@e1",
          refVersion: 1,
          tag: "button",
          role: "button",
          name: "Submit",
          bounds: { x: 100, y: 200, width: 80, height: 32 },
        },
        {
          elementId: "@e2",
          refVersion: 1,
          tag: "canvas",
          role: "canvas",
          name: "Game Board",
          bounds: { x: 10, y: 10, width: 400, height: 300 },
        },
      ],
      textSnippet: "Example Domain Submit",
      focusedElement: null,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const fakeTab = {
      id: "tab-api-obs",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-api" },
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
    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: {
        createTab: () => fakeTab,
        closeTab: async () => true,
        navigateTab: () => true,
        getTab: (id: string) => (id === "tab-api-obs" ? fakeTab : null),
        listTabs: () => [fakeTab],
        getActiveTabId: () => "tab-api-obs",
        setCompanionActivity: () => {},
      } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: () => ({ ...makeApiSettings(), ai: { ...makeApiSettings().ai, permissionMode: "autopilot" } }),
      dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    // Omitting observe on tab_open returns AX/DOM snapshot + trimmed element_locations (keeps canvas, trims named button)
    const openRes = await executor.execute({
      toolCallId: "tc-open-default",
      sessionId: "sess-api",
      name: "tab_open",
      input: { url: "https://example.com" },
    });
    expect(openRes.isError, openRes.output).toBeFalsy();
    expect(openRes.output).toContain("Example Domain");
    expect(openRes.output).toContain("@e1");
    expect(openRes.output).toContain("Game Board");
    expect(openRes.output).toContain("1 named @eN DOM controls omitted");
    expect(readPage).toHaveBeenCalledTimes(1);

    // Omitting observe on tab_navigate also auto-observes
    const navRes = await executor.execute({
      toolCallId: "tc-nav-default",
      sessionId: "sess-api",
      name: "tab_navigate",
      input: { tabId: "tab-api-obs", url: "https://example.com" },
    });
    expect(navRes.isError, navRes.output).toBeFalsy();
    expect(navRes.output).toContain("@e1");
    expect(readPage).toHaveBeenCalledTimes(2);

    // Passing observe: false skips readPage on both tab_open and tab_navigate
    const openSkip = await executor.execute({
      toolCallId: "tc-open-skip",
      sessionId: "sess-api",
      name: "tab_open",
      input: { url: "https://example.com", observe: false },
    });
    expect(openSkip.isError).toBeFalsy();
    expect(openSkip.output).not.toContain("Interactive elements");

    const navSkip = await executor.execute({
      toolCallId: "tc-nav-skip",
      sessionId: "sess-api",
      name: "tab_navigate",
      input: { tabId: "tab-api-obs", url: "https://example.com", observe: false },
    });
    expect(navSkip.isError).toBeFalsy();
    expect(navSkip.output).not.toContain("Interactive elements");
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it("tab_click defaults to observe: auto (returns diff on nav/mutation, skips read on no-op, honors diff and false)", async () => {
    let settleOutcome = { navigated: false, domMutated: false };
    let currentUrl = "https://example.com/";
    const waitForClickSettle = vi.fn(async () => settleOutcome);
    const readPage = vi.fn(async () => ({
      url: currentUrl,
      title: "Page",
      summaryLines: ['[button "Go" @e1]'],
      formattedSnapshot: `[button "Go" @e1] (${currentUrl})`,
      elements: [],
      textSnippet: "Body",
      focusedElement: null,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const fakeTab = {
      id: "tab-auto",
      workspaceId: "ws-default",
      get currentUrl() {
        return currentUrl;
      },
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-auto" },
      driveForAgent: () => true,
      view: {
        webContents: {
          isDestroyed: () => false,
          getURL: () => currentUrl,
          getTitle: () => "Page",
        },
      },
      agentDOM: {
        locateLiveTarget: vi.fn(async () => ({
          found: true,
          x: 100,
          y: 100,
          width: 60,
          height: 24,
          label: "Go",
          matchCount: 1,
        })),
        clickAtAbsolute: vi.fn(async () => ({ success: true, message: "Clicked at (100, 100)" })),
        waitForClickSettle,
        readPage,
        resetDiffState: () => {},
      },
    };
    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: {
        getTab: (id: string) => (id === "tab-auto" ? fakeTab : null),
        listTabs: () => [fakeTab],
        getActiveTabId: () => "tab-auto",
        setCompanionActivity: () => {},
      } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: () => ({ ...makeApiSettings(), ai: { ...makeApiSettings().ai, permissionMode: "autopilot" } }),
    });

    // 1. Default auto + no navigation/DOM mutation -> skips readPage
    const noopRes = await executor.execute({
      toolCallId: "tc-noop",
      sessionId: "sess-auto",
      name: "tab_click",
      input: { tabId: "tab-auto", text: "Go" },
    });
    expect(noopRes.isError).toBeFalsy();
    expect(noopRes.output).not.toContain("page_diff");
    expect(waitForClickSettle).toHaveBeenCalledTimes(1);
    expect(readPage).toHaveBeenCalledTimes(0);

    // 2. Default auto + same-page DOM mutation -> returns page_diff
    settleOutcome = { navigated: false, domMutated: true };
    const mutRes = await executor.execute({
      toolCallId: "tc-mut",
      sessionId: "sess-auto",
      name: "tab_click",
      input: { tabId: "tab-auto", text: "Go" },
    });
    expect(mutRes.isError).toBeFalsy();
    expect(mutRes.output).toContain("untrusted_page_diff");
    expect(readPage).toHaveBeenCalledTimes(1);

    // 3. Default auto + navigation -> returns fresh snapshot inside page_diff
    currentUrl = "https://example.com/problem/112";
    settleOutcome = { navigated: true, domMutated: true };
    const navRes = await executor.execute({
      toolCallId: "tc-nav-click",
      sessionId: "sess-auto",
      name: "tab_click",
      input: { tabId: "tab-auto", text: "Go" },
    });
    expect(navRes.isError).toBeFalsy();
    expect(navRes.output).toContain("untrusted_page_diff");
    expect(navRes.output).toContain("https://example.com/problem/112");
    expect(readPage).toHaveBeenCalledTimes(2);

    // 4. Explicit observe: "diff" forces readPage even on no-op click
    settleOutcome = { navigated: false, domMutated: false };
    const forcedRes = await executor.execute({
      toolCallId: "tc-forced",
      sessionId: "sess-auto",
      name: "tab_click",
      input: { tabId: "tab-auto", text: "Go", observe: "diff" },
    });
    expect(forcedRes.isError).toBeFalsy();
    expect(forcedRes.output).toContain("untrusted_page_diff");
    expect(readPage).toHaveBeenCalledTimes(3);

    // 5. Explicit observe: false skips settle and readPage
    const offRes = await executor.execute({
      toolCallId: "tc-off",
      sessionId: "sess-auto",
      name: "tab_click",
      input: { tabId: "tab-auto", text: "Go", observe: false },
    });
    expect(offRes.isError).toBeFalsy();
    expect(offRes.output).not.toContain("page_diff");
    expect(waitForClickSettle).toHaveBeenCalledTimes(4);
    expect(readPage).toHaveBeenCalledTimes(3);
  });

  it("splits text safely without breaking surrogate pairs and dispatches chunked Input.insertText", async () => {
    const boundary = "a".repeat(FAST_INSERT_CHUNK_SIZE - 1) + "\u{1F680}" + "b".repeat(20);
    const chunks = splitTextIntoSafeChunks(boundary);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.endsWith("\uD83D")).toBe(false);
    expect(chunks.join("")).toBe(boundary);

    const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const wc = {
      isDestroyed: () => false,
      debugger: {
        attach: () => {},
        detach: () => {},
        isAttached: () => true,
        sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          commands.push({ method, params });
          return {};
        }),
        on: () => {},
        removeListener: () => {},
      },
    };
    const cdp = new CdpSessionController(wc as never);
    await cdp.ensureAttached();

    // 273-char code buffer inserts in 1 single Input.insertText call (zero dispatchKeyEvent)
    const code273 = "class Solution { public: int solve(vector<int>& nums) { int ans = 0; for (int x : nums) ans += x; return ans; } };\n"
      .padEnd(273, "/");
    expect(code273.length).toBe(273);
    await cdp.typeHumanText(code273, { humanLike: false, chunkedInsert: true });
    expect(commands.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
    expect(commands.filter((c) => c.method === "Input.dispatchKeyEvent")).toHaveLength(0);

    // 1,200-char code buffer splits into 3 safe chunks
    commands.length = 0;
    const code1200 = "x".repeat(1200);
    await cdp.typeHumanText(code1200, { humanLike: false, chunkedInsert: true });
    const insertCalls = commands.filter((c) => c.method === "Input.insertText");
    expect(insertCalls).toHaveLength(3);
    expect(insertCalls.map((c) => String(c.params?.text)).join("")).toBe(code1200);

    // Password-safe path (chunkedInsert: false) sends 1 unchunked Input.insertText call
    commands.length = 0;
    const longPw = "p".repeat(600);
    await cdp.typeHumanText(longPw, { humanLike: false, chunkedInsert: false });
    expect(commands.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
  });

  it("AgentDomService.typeText disables chunked bulk path on password fields and auto-enables it on code editors", async () => {
    let probeResult = { isPassword: false, isCodeEditor: true };
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const wc = {
      isDestroyed: () => false,
      getURL: () => "https://dsavizco.vercel.app/problem/112",
      getTitle: () => "Problem",
      executeJavaScript: vi.fn(async (expr: string) => {
        if (expr.includes("isCodeEditor")) return probeResult;
        return null;
      }),
      sendInputEvent: () => {},
      insertText: async () => {},
      debugger: {
        attach: () => {},
        detach: () => {},
        isAttached: () => true,
        sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          sent.push({ method, params });
          return {};
        }),
        on: () => {},
        removeListener: () => {},
      },
    };
    const dom = new AgentDomService({
      id: "tab-editor",
      webContents: wc as never,
      agentOperations: new TabOperationsGuard(),
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
    });
    await (dom as unknown as { cdp: CdpSessionController }).cdp.ensureAttached();

    // CodeMirror/Monaco detected with autoFastCodeEditor -> fast Input.insertText (no char-by-char key events)
    await dom.typeText("int solve() { return 42; }", { humanLike: true, autoFastCodeEditor: true });
    expect(sent.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
    expect(sent.filter((c) => c.method === "Input.dispatchKeyEvent")).toHaveLength(0);

    // Password field with explicit humanLike: false -> excludes bulk chunking (single Input.insertText, never split)
    sent.length = 0;
    probeResult = { isPassword: true, isCodeEditor: false };
    const longPassword = "s".repeat(700);
    await dom.typeText(longPassword, { humanLike: false });
    expect(sent.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
    expect(sent.filter((c) => c.method === "Input.dispatchKeyEvent")).toHaveLength(0);

    // Non-password target with explicit humanLike: false -> uses chunked bulk Input.insertText
    sent.length = 0;
    probeResult = { isPassword: false, isCodeEditor: false };
    await dom.typeText("c".repeat(700), { humanLike: false });
    expect(sent.filter((c) => c.method === "Input.insertText")).toHaveLength(2);
  });

  it("documents default observe, observe: auto, and fast code-editor batching in system prompts", () => {
    const full = systemPrompt({ compact: false });
    const compact = systemPrompt({ compact: true });
    expect(full).toContain('observe: "auto"');
    expect(full).toContain("humanLike: false");
    expect(full).toContain("Input.insertText");
    expect(compact).toContain('observe: "auto"');
    expect(compact).toContain("humanLike: false");
  });
});
