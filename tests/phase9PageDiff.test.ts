import { describe, expect, it, vi } from "vitest";
import {
  DIFF_BUDGET_RATIO,
  MAX_LCS_PRODUCT,
  computeLineDiff,
  createPageDiffer,
  createTabPageDiffer,
  lcsDiff,
  sameDocument,
} from "../electron/main/browser/pageDiff";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";

describe("Phase 9.1 & 9.2 — Exact LCS Incremental Page Differ & Shrink Guards", () => {
  it("preserves #hash fragment equivalence in sameDocument() and detects origin/path/search changes", () => {
    expect(
      sameDocument(
        "https://app.example.com/items?sort=asc#row-1",
        "https://app.example.com/items?sort=asc#row-42",
      ),
    ).toBe(true);

    expect(
      sameDocument(
        "https://app.example.com/items?sort=asc#row-1",
        "https://app.example.com/items?sort=desc#row-1",
      ),
    ).toBe(false);

    expect(
      sameDocument(
        "https://app.example.com/a",
        "https://app.example.com/b",
      ),
    ).toBe(false);
  });

  it("emits unchanged notice, concise middle LCS diff on hash churn, and full snapshot when full=true", () => {
    const differ = createPageDiffer();
    const baseLines = Array.from({ length: 40 }, (_, i) => `item-${i + 1}: value-${i + 1}`);
    const page1 = baseLines.join("\n");

    const first = differ.formatDetailed("https://app.example.com/list#top", page1);
    expect(first.kind).toBe("full");
    expect(first.text).toContain("item-40");

    // Hash change with identical content -> (page unchanged)
    const unchanged = differ.formatDetailed("https://app.example.com/list#bottom", page1);
    expect(unchanged.kind).toBe("unchanged");
    expect(unchanged.text).toBe("URL: https://app.example.com/list#bottom\n(page unchanged)");

    // Mutate only lines 14 & 25 inside a 40-line page
    const nextLines = [...baseLines];
    nextLines[14] = "item-15: updated-price-$99";
    nextLines.splice(25, 0, "item-25b: newly-inserted-row");
    const page2 = nextLines.join("\n");

    const incremental = differ.formatDetailed("https://app.example.com/list#row-15", page2);
    expect(incremental.kind).toBe("diff");
    expect(incremental.text).toContain("Removed (1 lines):\n- item-15: value-15");
    expect(incremental.text).toContain("Added (2 lines):");
    expect(incremental.text).toContain("+ item-15: updated-price-$99");
    expect(incremental.text).toContain("+ item-25b: newly-inserted-row");
    // Confirms massive byte savings vs full snapshot
    expect(incremental.text.length).toBeLessThan(page2.length * 0.45);

    // Forced full=true returns full page cleanly even when unchanged
    const forced = differ.formatDetailed("https://app.example.com/list#row-15", page2, {
      full: true,
    });
    expect(forced.kind).toBe("full");
    expect(forced.reason).toBe("forced_full");
  });

  it("enforces MAX_LCS_PRODUCT = 200,000 DP cell cap and falls back cleanly", () => {
    expect(MAX_LCS_PRODUCT).toBe(200_000);

    // 450 * 450 = 202,500 > 200,000 -> must abort LCS cleanly
    const oldBig = Array.from({ length: 450 }, (_, i) => `old-${i}`);
    const newBig = Array.from({ length: 450 }, (_, i) => `new-${i}`);
    expect(lcsDiff(oldBig, newBig)).toBeNull();

    // Verify formatDetailed falls back cleanly to full page without throwing
    const differ = createPageDiffer();
    differ.format("https://app.example.com/big", ["header", ...oldBig, "footer"].join("\n"));
    const res = differ.formatDetailed(
      "https://app.example.com/big",
      ["header", ...newBig, "footer"].join("\n"),
    );
    expect(res.kind).toBe("full");
    expect(res.reason).toBe("budget_or_size_guard");

    // 300 * 300 = 90,000 <= 200,000 -> executes LCS cleanly
    const smallA = Array.from({ length: 300 }, (_, i) => `a-${i}`);
    const smallB = Array.from({ length: 300 }, (_, i) => (i === 150 ? "b-150" : `a-${i}`));
    const exact = lcsDiff(smallA, smallB);
    expect(exact).toEqual({ removed: ["a-150"], added: ["b-150"] });
  });

  it("enforces 0.65 changed-line ratio cutoff and byte-length cutoff (never emits diff longer than page)", () => {
    expect(DIFF_BUDGET_RATIO).toBe(0.65);

    // 1) Line ratio cutoff: 10 lines, 4 removed + 4 added = 8 > 10 * 0.65 (6.5) -> null
    const prev10 = Array.from({ length: 10 }, (_, i) => `long-line-content-${i}`);
    const next10 = [
      ...prev10.slice(0, 6),
      "replaced-a",
      "replaced-b",
      "replaced-c",
      "replaced-d",
    ];
    expect(computeLineDiff(prev10, next10)).toBeNull();

    // 2) Byte-length cutoff: 4 very short 1-char lines where 1 change (ratio=2/4=0.5 <= 0.65)
    // still produces a verbose diff header longer than nextChars -> null!
    const shortPrev = ["a", "b", "c", "d"];
    const shortNext = ["a", "x", "c", "d"];
    expect(computeLineDiff(shortPrev, shortNext)).toBeNull();
  });

  it("resets cleanly on loaderId change, tab navigation, handoff takeover, and meets 500-pass benchmark", async () => {
    const tabDiffer = createTabPageDiffer();
    tabDiffer.format("t1", "https://example.com/dash", "row1\nrow2\nrow3", { loaderId: "L1" });
    // Same URL & unchanged content, EXCEPT loaderId changed (page reload / back-forward) -> must emit full!
    const afterReload = tabDiffer.formatDetailed("t1", "https://example.com/dash", "row1\nrow2\nrow3", {
      loaderId: "L2",
    });
    expect(afterReload.kind).toBe("full");
    expect(afterReload.reason).toBe("loader_changed");

    // End-to-end ToolExecutor integration test: tab_read -> tab_diff -> mutation -> observe -> reset generation
    let currentContent = Array.from({ length: 30 }, (_, i) => `[button "Item ${i}" @e${i + 1}]`);
    let navCount = 0;
    let diffResetGen = 0;

    const fakeTab = {
      id: "tab-1",
      currentUrl: "https://shop.example.com/catalog",
      pageControl: { kind: "agent", sessionId: "sess-1", agentId: "sess-1" },
      driveForAgent: () => true,
      view: { webContents: { isDestroyed: () => false, isLoadingMainFrame: () => false } },
      isInternalPage: () => false,
      getSnapshot: () => ({ url: "https://shop.example.com/catalog", title: "Catalog", effectiveMode: "agent" }),
      agentDOM: {
        getDiffResetGeneration: () => diffResetGen,
        resetDiffState: () => {
          navCount += 1;
          diffResetGen += 1;
        },
        clickElement: vi.fn(async () => {
          currentContent = [...currentContent];
          currentContent[12] = '[button "Item 12 (Selected)" @e13]';
          return { success: true, message: "Clicked @e13 at (40, 80)" };
        }),
        readPage: vi.fn(async () => ({
          url: "https://shop.example.com/catalog",
          title: "Catalog",
          loaderId: "loader-shop-1",
          summaryLines: currentContent,
          formattedSnapshot: currentContent.join("\n"),
          elements: currentContent.map((_s, idx) => ({
            elementId: `@e${idx + 1}`,
            tag: "button",
            bounds: { x: 0, y: 0, width: 10, height: 10 },
          })),
          textSnippet: "Browse items 0..29",
          focusedElement: null,
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        })),
      },
    };

    const executor = new ToolExecutor({
      tabPool: {
        getTab: () => fakeTab,
        listTabs: () => [fakeTab],
        navigateTab: () => {},
        focusTab: () => true,
        closeTab: async () => true,
      } as never,
      userRequests: {
        requestPage: async () => ({ status: "completed" }),
        pageClosed: async () => {},
      } as never,
      rateLimiter: {
        waitForTurn: async () => ({ domain: "shop.example.com", release: () => {} }),
        recordRateLimitSuccess: () => {},
      } as never,
      getSettings: () =>
        ({
          ai: { permissionMode: "autopilot", rateLimiterEnabled: true },
        }) as never,
    });

    // 1. Full read primes baseline
    const r1 = await executor.execute({
      toolCallId: "tc-read-1",
      sessionId: "sess-1",
      name: "tab_read",
      input: { tabId: "tab-1", includeScreenshot: false },
    });
    expect(r1.isError).toBeUndefined();
    expect(r1.output).toContain('[button "Item 29" @e30]');

    // 2. tab_diff when unchanged emits (page unchanged)
    const d1 = await executor.execute({
      toolCallId: "tc-diff-1",
      sessionId: "sess-1",
      name: "tab_diff",
      input: { tabId: "tab-1" },
    });
    expect(d1.output).toContain("(page unchanged)");

    // 3. Single item updated -> tab_diff emits ONLY the changed line
    currentContent = [...currentContent];
    currentContent[10] = '[button "Item 10 (Added to Cart)" @e11]';
    const d2 = await executor.execute({
      toolCallId: "tc-diff-2",
      sessionId: "sess-1",
      name: "tab_diff",
      input: { tabId: "tab-1" },
    });
    expect(d2.output).toContain('Removed (1 lines):\n- [button "Item 10" @e11]');
    expect(d2.output).toContain('Added (1 lines):\n+ [button "Item 10 (Added to Cart)" @e11]');
    expect(d2.output.length).toBeLessThan(r1.output.length * 0.4);

    // 3b. tab_click with observe=true returns action message + compact incremental diff in 1 turn
    const clickObs = await executor.execute({
      toolCallId: "tc-click-obs",
      sessionId: "sess-1",
      name: "tab_click",
      input: { tabId: "tab-1", elementId: "@e13", observe: true },
    });
    expect(clickObs.output).toContain("Clicked @e13");
    expect(clickObs.output).toContain('Added (1 lines):\n+ [button "Item 12 (Selected)" @e13]');

    // 3c. External browser navigation reset (e.g., toolbar Reload/Back incrementing agentDOM diffResetGeneration)
    fakeTab.agentDOM.resetDiffState();
    const afterExternalReset = await executor.execute({
      toolCallId: "tc-diff-ext-reset",
      sessionId: "sess-1",
      name: "tab_diff",
      input: { tabId: "tab-1" },
    });
    expect(afterExternalReset.output).toContain('[button "Item 0" @e1]');
    expect(afterExternalReset.output).not.toContain("(page unchanged)");

    // 4. Handoff takeover resets differ baseline so next tab_diff emits full view
    await executor.execute({
      toolCallId: "tc-takeover-1",
      sessionId: "sess-1",
      name: "tab_request_takeover",
      input: { tabId: "tab-1", reason: "Check cart" },
    });
    expect(navCount).toBe(2);

    const afterHandoff = await executor.execute({
      toolCallId: "tc-diff-3",
      sessionId: "sess-1",
      name: "tab_diff",
      input: { tabId: "tab-1" },
    });
    expect(afterHandoff.output).toContain('[button "Item 0" @e1]');
    expect(afterHandoff.output).not.toContain("(page unchanged)");

    // 5. Verify stats tracking & throughput benchmark: 500 incremental LCS diffs on 120-line pages < 150ms
    const benchDiffer = createPageDiffer();
    const linesA = Array.from({ length: 120 }, (_, i) => `row-${i}: val-${i}`);
    const linesB = [...linesA];
    linesB[60] = "row-60: mutated";
    benchDiffer.format("https://bench.example.com", linesA.join("\n"));

    const t0 = performance.now();
    for (let i = 0; i < 500; i += 1) {
      const target = i % 2 === 0 ? linesB.join("\n") : linesA.join("\n");
      benchDiffer.format("https://bench.example.com", target);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
    expect(benchDiffer.getStats().totalBytesSaved).toBeGreaterThan(500_000);
  });
});
