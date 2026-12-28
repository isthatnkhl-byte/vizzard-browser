import { describe, expect, it, vi } from "vitest";
import { ActionLocatorCacheStore } from "../../electron/main/agent/actionCache";
import { AgentRateLimiter } from "../../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../../electron/main/agent/userRequests";
import {
  FAST_INSERT_CHUNK_SIZE,
  SPECIAL_VALUE_INPUT_TYPES,
  splitTextIntoSafeChunks,
} from "../../electron/main/browser/cdpSession";
import type { TabPoolManager } from "../../electron/main/browser/tabManager";
import type { BrowserSettings } from "../../shared/types";
import { estimateTokens } from "./fixtures/telemetry";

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

describe("Curriculum Phase 2 (T06-T10): Precision Input, Hit-Testing, Forms & Editors", () => {
  it("Unchanged tab_diff skips wrapUntrusted boilerplate and drops under <= 40 tokens", async () => {
    const mockTab = {
      id: "tab-diff-tiny",
      workspaceId: "ws-A",
      currentUrl: "https://example.com/dashboard?token=supersecret",
      isInternalPage: () => false,
      pageControl: { kind: "agent" as const, agentId: "sess-p2" },
      driveForAgent: () => true,
      getSnapshot: () => ({ id: "tab-diff-tiny", workspaceId: "ws-A", url: "https://example.com/dashboard", errorInfo: null }),
      agentDOM: {
        readPage: vi.fn(async () => ({
          url: "https://example.com/dashboard?token=supersecret",
          title: "Ops Dashboard",
          loaderId: "L1",
          summaryLines: ['[button "Refresh" @e1]'],
          formattedSnapshot: '[button "Refresh" @e1]',
          elements: [],
          textSnippet: "All systems operational.",
          focusedElement: null,
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        })),
        resetDiffState: () => {},
      },
      view: { webContents: { isDestroyed: () => false } },
    };
    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab, listTabs: () => [mockTab], getActiveTabId: () => mockTab.id } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });

    await executor.execute({ toolCallId: "d0", sessionId: "sess-p2", name: "tab_read", input: { tabId: mockTab.id } });
    const diffRes = await executor.execute({ toolCallId: "d1", sessionId: "sess-p2", name: "tab_diff", input: { tabId: mockTab.id } });
    expect(diffRes.output).toBe("URL: https://example.com/dashboard\n(page unchanged)");
    expect(diffRes.output).not.toContain("untrusted_page_diff");
    expect(diffRes.output).not.toContain("supersecret");
    expect(estimateTokens(diffRes.output)).toBeLessThanOrEqual(20);
  });

  it("T07: never caches sensitive password inputs in actionCache even when targeted via CSS selector", async () => {
    const cache = new ActionLocatorCacheStore();
    const mockTab = {
      id: "tab-pw",
      workspaceId: "ws-A",
      currentUrl: "https://example.com/login",
      isInternalPage: () => false,
      pageControl: { kind: "agent" as const, agentId: "sess-p2" },
      driveForAgent: () => true,
      agentDOM: {
        getRef: () => undefined,
        locateLiveTarget: vi.fn(async () => ({ found: true, x: 100, y: 100, selector: "#pw", label: "Password" })),
        typeText: vi.fn(async () => ({
          success: true,
          message: "Typed 13 chars",
          isSensitive: true,
        })),
      },
      getSnapshot: () => ({ id: "tab-pw", workspaceId: "ws-A", url: "https://example.com/login", errorInfo: null }),
      view: { webContents: { isDestroyed: () => false } },
    };
    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab, listTabs: () => [mockTab], getActiveTabId: () => mockTab.id } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });
    executor.configureRuntimeAdapters({ actionCache: cache });

    const res = await executor.execute({
      toolCallId: "pw-1",
      sessionId: "sess-p2",
      name: "tab_type",
      input: { tabId: "tab-pw", selector: "#pw", text: "S3cr3t!Canary", intent: "login_pw" },
    });
    expect(res.isError, res.output).toBeFalsy();
    expect(cache.get("https://example.com/login", "login_pw", "type")).toBeNull();
  });

  it("T09: lists all native special-value input types handled by React-safe prototype setter", () => {
    for (const t of ["date", "datetime-local", "time", "month", "week", "color", "range"]) {
      expect(SPECIAL_VALUE_INPUT_TYPES.has(t)).toBe(true);
    }
  });

  it("T10 (F8): splitTextIntoSafeChunks keeps emoji surrogate pairs intact right across UTF-16 index 511-512", () => {
    const prefix = "a".repeat(FAST_INSERT_CHUNK_SIZE - 1); // len 511
    const emoji = String.fromCodePoint(0x1f680); // 2 UTF-16 code units at indices 511..512
    const suffix = "b".repeat(80);
    const full = `${prefix}${emoji}${suffix}`;

    const chunks = splitTextIntoSafeChunks(full, FAST_INSERT_CHUNK_SIZE);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]!.length).toBe(FAST_INSERT_CHUNK_SIZE - 1);
    expect(chunks[1]!.startsWith(emoji)).toBe(true);
    const joined = chunks.join("");
    expect(joined).toBe(full);
    expect(joined.includes("\uFFFD")).toBe(false);
    // No chunk ends with a lone high surrogate or starts with a lone low surrogate
    for (const c of chunks) {
      const last = c.charCodeAt(c.length - 1);
      const first = c.charCodeAt(0);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    }
  });
});
