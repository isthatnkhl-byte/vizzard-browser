import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  buildWaitProbeScript,
  DEFAULT_TEXT_WAIT_TIMEOUT_MS,
  waitForPageCondition,
} from "../electron/main/agent/browserWatch";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { AGENT_TOOL_DEFINITIONS, ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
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
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

describe("tab_wait text timeout, Monaco/whitespace normalization, and empty querySelectorAll hint", () => {
  it("exports DEFAULT_TEXT_WAIT_TIMEOUT_MS = 12_000 and documents it in tab_wait", () => {
    expect(DEFAULT_TEXT_WAIT_TIMEOUT_MS).toBe(12_000);
    const waitDef = AGENT_TOOL_DEFINITIONS.find((t) => t.name === "tab_wait");
    expect(waitDef?.description).toContain("12s");
    expect(waitDef?.description).toContain("Monaco");
  });

  it("matches normalized whitespace and split Monaco/CodeMirror/Ace tokens and open shadow DOM", () => {
    const monacoNode = { textContent: "class\u00a0  Solution\n{\npublic:\n};" };
    const shadowHost = {
      children: [],
      shadowRoot: {
        textContent: "AI Judge: Accepted (4 / 4)",
        querySelector: (sel: string) => (sel === "#shadow-status" ? { id: "shadow-status" } : null),
        querySelectorAll: () => [],
      },
    };
    const doc = {
      body: { innerText: "Loading editor..." },
      documentElement: { children: [shadowHost] },
      querySelectorAll: (sel: string) => (sel.includes(".monaco-editor") ? [monacoNode] : []),
      querySelector: () => null,
    };

    // Raw body.innerText does NOT contain "class Solution", but Monaco view-lines with nbsp does
    expect(vm.runInNewContext(buildWaitProbeScript("class Solution"), { document: doc })).toBe(true);
    // Open shadow DOM matches both text and selector
    expect(
      vm.runInNewContext(buildWaitProbeScript("Accepted (4 / 4)", "#shadow-status"), {
        document: doc,
      }),
    ).toBe(true);
    // Missing text still returns false
    expect(vm.runInNewContext(buildWaitProbeScript("Wrong Answer"), { document: doc })).toBe(false);
    // Missing selector still returns false
    expect(
      vm.runInNewContext(buildWaitProbeScript("Accepted", "#missing"), { document: doc }),
    ).toBe(false);
  });

  it("uses 12s default timeout for text waits and resolves immediately once text appears", async () => {
    let calls = 0;
    const mockWc = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      getURL: () => "https://dsavizco.vercel.app/problem/test",
      executeJavaScript: vi.fn(async () => {
        calls += 1;
        return calls >= 3;
      }),
      on: () => {},
      off: () => {},
    };

    const res = await waitForPageCondition(mockWc as never, undefined, { text: "Accepted" });
    expect(res.matched).toBe("text");
    expect(res.unmet).toBeUndefined();
    expect(calls).toBe(3);

    // Explicit fake-timer check that omitted waitMs uses 12s (not 5s) for text conditions
    vi.useFakeTimers();
    try {
      const neverWc = {
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        getURL: () => "https://dsavizco.vercel.app/problem/test",
        executeJavaScript: vi.fn(async () => false),
        on: () => {},
        off: () => {},
      };
      const pending = waitForPageCondition(neverWc as never, undefined, { text: "Accepted" });
      await vi.advanceTimersByTimeAsync(12_200);
      const timeoutRes = await pending;
      expect(timeoutRes.matched).toBe("timeout");
      expect(timeoutRes.unmet).toBe(true);
      expect(timeoutRes.elapsedMs).toBeGreaterThanOrEqual(12_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("appends a non-breaking hint when tab_run querySelectorAll returns []", async () => {
    const fakeTab = {
      id: "tab-eval-hint",
      workspaceId: "ws-default",
      currentUrl: "https://dsavizco.vercel.app/problems",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-hint" },
      driveForAgent: () => true,
      view: {
        webContents: {
          isDestroyed: () => false,
          getURL: () => "https://dsavizco.vercel.app/problems",
          getTitle: () => "Problems",
        },
      },
      agentDOM: {
        evaluateScript: vi.fn(async () => ({ text: "[]" })),
        readPage: vi.fn(async () => ({
          url: "https://dsavizco.vercel.app/problems",
          title: "Problems",
          summaryLines: [],
          formattedSnapshot: "",
          elements: [],
          textSnippet: "",
          focusedElement: null,
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        })),
        resetDiffState: () => {},
      },
    };
    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const executor = new ToolExecutor({
      tabPool: {
        getTab: (id: string) => (id === "tab-eval-hint" ? fakeTab : null),
        listTabs: () => [fakeTab],
        getActiveTabId: () => "tab-eval-hint",
        setCompanionActivity: () => {},
      } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });

    const res = await executor.execute({
      toolCallId: "tc-empty-qsa",
      sessionId: "sess-hint",
      name: "tab_run",
      input: {
        tabId: "tab-eval-hint",
        code: `return await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/problems/"]')));`,
      },
    });
    expect(res.isError).toBeFalsy();
    expect(res.output).toContain("Result:\n[]");
    expect(res.output).toContain("Hint: querySelectorAll returned 0 matches");
  });
});
