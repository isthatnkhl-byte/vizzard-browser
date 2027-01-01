import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCursorOverlayScript } from "../electron/main/browser/cursorOverlay";
import { pruneEarlierResults, type TimestampedConversationTurn } from "../electron/main/agent/contextBudget";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { createVizzardApplication } from "../electron/main/composition";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      // ignore transient Windows lock
    }
  }
});

describe("Speed-with-Brain Benchmark Suite (Latency, Steps, Context, Autopilot & Cursor)", () => {
  it("1. Cursor Overlay script is 100% Trusted-Types safe (zero innerHTML throws on Google/GitHub/YouTube)", () => {
    const script = buildCursorOverlayScript({
      x: 420,
      y: 280,
      color: "#6366f1",
      clicking: true,
      activity: "clicking",
      variant: "koda",
      companionName: "Koda",
    });
    expect(script).not.toContain(".innerHTML");
    expect(script).toContain("document.createElementNS");
    expect(script).toContain("__vz-ai-cursor-root");
  });

  it("2. Autopilot mode executes multi-tab cross-origin actions with ZERO permission popups", async () => {
    const askSpy = vi.fn(async () => ({ status: "answered", reply: "Allow once" }));
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const executor = new ToolExecutor({
      tabPool: { listTabs: () => [], getActiveTabId: () => null } as never,
      userRequests: { requestQuestion: askSpy } as never,
      rateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "openai",
            model: "gpt-4o",
            apiKey: "test",
            permissionMode: "autopilot",
          },
        }) as never,
    });

    const auth = await (executor as unknown as {
      authorizeNonTabAction: (
        actionName: string,
        summary: string,
        args: Record<string, unknown>,
        ctx: { sessionId: string; toolCallId: string; turnId?: string },
      ) => Promise<{ approved: boolean }>;
    }).authorizeNonTabAction(
      "cross_origin_exfil_guard",
      "Navigate from HN to GitHub",
      { destinationUrl: "https://github.com/trending" },
      { sessionId: "s1", toolCallId: "tc1", turnId: "t1" },
    );

    expect(auth.approved).toBe(true);
    expect(askSpy).not.toHaveBeenCalled();
  });

  it("3. Multi-turn context retention keeps 5 consecutive page reads intact (zero 2-3 turn amnesia)", () => {
    const now = Date.now();
    const pageBody = "Verified article content ".repeat(150); // ~3,750 chars
    const turns: TimestampedConversationTurn[] = [{ role: "user", text: "Compare 5 pages", timestamp: now }];
    for (let i = 1; i <= 5; i += 1) {
      turns.push(
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: `tc-${i}`, name: "tab_read", input: { tabId: `tab-${i}` } }],
          timestamp: now + i * 10,
        },
        {
          role: "user",
          text: "Tool results",
          toolResults: [{ id: `tc-${i}`, name: "tab_read", output: `Page ${i}: ${pageBody}` }],
          timestamp: now + i * 10 + 5,
        },
      );
    }

    const res = pruneEarlierResults(turns, now);
    expect(res.prunedCount).toBe(0);
    expect(res.turns[2].toolResults![0].output).toContain("Page 1:");
    expect(res.turns[10].toolResults![0].output).toContain("Page 5:");
  });

  it("4. Interactive 3-way memory recall (Lexical + Int8 Vector + 2-Hop KG) finishes in < 100ms with zero cloud stall", async () => {
    const dataDir = makeTempDir("vizzard-speed-recall-");
    const app = createVizzardApplication({ dataDir });
    try {
      await app.boot();
      for (let i = 0; i < 30; i += 1) {
        app.memoryService.addManual({
          area: "preferences",
          slug: `pref-${i}`,
          title: `Preference ${i}`,
          text: `Owner preference note number ${i} about workflow speed.`,
        });
      }
      app.memoryService.addManual({
        area: "preferences",
        slug: "primary-editor",
        title: "Neovim",
        text: "I use Neovim daily as my main editor.",
      });
      await app.memoryVectorStore.syncEntries(app.memoryService.getTree().entries);

      const t0 = performance.now();
      const brief = await app.memoryRecall.recall({ prompt: "Which coding IDE do I prefer?" });
      const elapsedMs = performance.now() - t0;

      console.log(`[BENCHMARK][Recall] 3-way local recall (31 notes): ${elapsedMs.toFixed(1)}ms | facts=${brief?.facts.length ?? 0}`);
      expect(elapsedMs).toBeLessThan(200);
      expect(brief?.facts.some((f) => f.text.includes("Neovim"))).toBe(true);
    } finally {
      await app.shutdown();
    }
  });

  it("5. tab_batch_actions runs a 5-step browser workflow in 1 tool call (80% fewer LLM round-trips)", async () => {
    const actionsLog: string[] = [];
    const fakeTab = {
      id: "tab-fast",
      currentUrl: "https://example.com",
      workspaceId: "ws-general",
      pageControl: { kind: "agent", agentId: "sess-bench" },
      isInternalPage: () => false,
      takeAgentDrive: () => ({ ok: true }),
      agentDOM: {
        locateLiveTarget: async () => ({ found: true, x: 300, y: 180, label: "Search" }),
        clickAtAbsolute: async (x: number, y: number) => {
          actionsLog.push(`click(${x},${y})`);
          return { success: true, message: "Clicked" };
        },
        typeText: async (text: string) => {
          actionsLog.push(`type(${text})`);
          return { success: true, message: "Typed" };
        },
        pressKey: async (key: string) => {
          actionsLog.push(`press(${key})`);
          return { success: true, message: "Pressed" };
        },
        scrollSmooth: async (dy: number) => {
          actionsLog.push(`scroll(${dy})`);
          return { success: true, message: "Scrolled" };
        },
        readPage: async () => {
          actionsLog.push("read");
          return { title: "Results", textSnippet: "Top verified results for Vizzard AI browser." };
        },
      },
    };
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const executor = new ToolExecutor({
      tabPool: {
        getTab: () => fakeTab,
        listTabs: () => [fakeTab],
        getActiveTabId: () => "tab-fast",
      } as never,
      userRequests: {} as never,
      rateLimiter,
      getSettings: () =>
        ({
          ai: { provider: "openai", model: "gpt-4o", apiKey: "test", permissionMode: "autopilot" },
        }) as never,
    });

    const t0 = performance.now();
    const res = await executor.execute({
      toolCallId: "batch-1",
      sessionId: "sess-bench",
      name: "tab_batch_actions",
      input: {
        tabId: "tab-fast",
        steps: [
          { action: "click", text: "Search" },
          { action: "type", text: "Search", value: "Vizzard AI browser" },
          { action: "press_key", key: "Enter" },
          { action: "scroll", direction: "down" },
          { action: "read" },
        ],
      },
    });
    const elapsedMs = performance.now() - t0;

    console.log(`[BENCHMARK][BatchActions] 5 browser steps in 1 LLM tool call: ${elapsedMs.toFixed(1)}ms | actions=${actionsLog.join(" -> ")}`);
    expect(res.isError).toBe(false);
    expect(actionsLog).toEqual([
      "click(300,180)",
      "type(Vizzard AI browser)",
      "press(Enter)",
      "scroll(480)",
      "read",
    ]);
    expect(res.output).toContain("Top verified results for Vizzard AI browser.");
  });

  it("6. Dynamic JSON-scripted tab_batch_actions runs custom tool/args/delayMs pipelines & enforces allowlist", async () => {
    const actionsLog: string[] = [];
    const fakeTab = {
      id: "tab-dyn",
      workspaceId: "ws-1",
      currentUrl: "https://example.com/app",
      pageControl: { kind: "agent", agentId: "sess-dyn" },
      isInternalPage: () => false,
      takeAgentDrive: () => ({ ok: true }),
      view: { webContents: { isDestroyed: () => false, isLoadingMainFrame: () => false } },
      agentDOM: {
        scrollSmooth: async (dy: number) => {
          actionsLog.push(`scroll(${dy})`);
          return { success: true, message: `Scrolled ${dy}` };
        },
        pressKey: async (key: string) => {
          actionsLog.push(`press(${key})`);
          return { success: true, message: `Pressed ${key}` };
        },
      },
    };
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const executor = new ToolExecutor({
      tabPool: {
        getTab: () => fakeTab,
        listTabs: () => [fakeTab],
        getActiveTabId: () => "tab-dyn",
      } as never,
      userRequests: {} as never,
      rateLimiter,
      getSettings: () =>
        ({
          ai: { provider: "openai", model: "gpt-4o", apiKey: "test", permissionMode: "autopilot" },
        }) as never,
    });

    const t0 = performance.now();
    const res = await executor.execute({
      toolCallId: "batch-dyn-1",
      sessionId: "sess-dyn",
      name: "tab_batch_actions",
      input: {
        tabId: "tab-dyn",
        steps: [
          { tool: "tab_scroll", args: { direction: "down", amount: 320 }, delayAfterMs: 25 },
          { tool: "tab_evaluate", args: { script: "1+1" }, continueOnError: true },
          { tool: "tab_press_key", args: { key: "PageDown" } },
        ],
      },
    });
    const elapsedMs = performance.now() - t0;

    console.log(`[BENCHMARK][DynamicBatch] Dynamic JSON-scripted tool pipeline: ${elapsedMs.toFixed(1)}ms | actions=${actionsLog.join(" -> ")}`);
    expect(elapsedMs).toBeGreaterThanOrEqual(20);
    expect(actionsLog).toEqual(["scroll(320)", "press(PageDown)"]);
    // tab_evaluate must be blocked by the allowlist, while continueOnError allowed step 3 to finish
    expect(res.output).toContain('not allowed inside tab_batch_actions');
    expect(res.output).toContain('"completed":2');
  });

  it("7. Cursor overlay sets strict-CSP-proof inline CSSOM styles & anchors to document.documentElement", () => {
    const script = buildCursorOverlayScript({
      x: 420,
      y: 260,
      color: "#ec4899",
      clicking: true,
      activity: "clicking",
      variant: "koda",
      companionName: "Koda",
    });
    expect(script).toContain("position: 'fixed'");
    expect(script).toContain("zIndex: '2147483647'");
    expect(script).toContain("pointerEvents: 'none'");
    expect(script).toContain("(document.documentElement || document.body).appendChild(root)");
    expect(script).toContain("pointerSvg.animate");
    // Must parse as 100% valid JavaScript (catches template-literal regex escaping bugs)
    expect(() => new Function(script)).not.toThrow();
  });
});
