import { describe, expect, it, vi } from "vitest";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { WorkflowScriptsStore } from "../electron/main/agent/workflowScripts";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { BrowserSettings, ToolCallLog } from "../shared/types";
import {
  collectOpenedWebsiteFavicons,
  formatGroupTitle,
  groupToolCallsChronologically,
  mergeConsecutiveAssistantMessages,
  summarizePerformedTasks,
} from "../src/components/AgentTracePrimitives";
import {
  deriveSubagentCompanionActivity,
  pickSubagentCompanionVariant,
} from "../src/three/companionActivity";

function makeMinimalSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "vizzard://home",
    theme: "dark",
    ai: {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "test-key",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

describe("Post-completion Trace Collapse, Learned Scripts, Horizontal Scroll & Subagents", () => {
  it("reports only performed subtask labels and opened website favicons cleanly", () => {
    const searchOnly: ToolCallLog[] = [
      { id: "1", name: "web_search", input: { query: "test" }, status: "complete", startedAt: 1 },
    ];
    expect(summarizePerformedTasks(searchOnly)).toEqual(["searched web"]);
    expect(collectOpenedWebsiteFavicons(searchOnly)).toEqual([]);

    const mixed: ToolCallLog[] = [
      { id: "1", name: "web_search", input: { query: "linear mcp" }, status: "complete", startedAt: 1 },
      { id: "2", name: "tab_open", input: { url: "https://linear.app/docs" }, status: "complete", startedAt: 2 },
      { id: "3", name: "fetch_content", input: { url: "https://notion.so/mcp" }, status: "complete", startedAt: 3 },
      { id: "4", name: "tab_click", input: { tabId: "t1", elementId: "@e3" }, status: "complete", startedAt: 4 },
    ];
    expect(summarizePerformedTasks(mixed)).toEqual([
      "searched web",
      "opened tabs",
      "opened websites",
      "used tab",
    ]);
    const favicons = collectOpenedWebsiteFavicons(mixed);
    expect(favicons.map((f) => f.host)).toEqual(["linear.app", "notion.so"]);
  });

  it("persists reusable quiz/workflow scripts in SQLite learned_skills and tracks outcome stats", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const store = new WorkflowScriptsStore({ database: db });
      const saved = store.saveScript({
        name: "Attempt Quiz Loop",
        domain: "https://quiz.example.com/practice",
        description: "Reads question options A/B/C/D and advances cleanly.",
        code: "await page.click('@e2'); return await page.snapshot();",
      });
      expect(saved.slug).toBe("attempt_quiz_loop");
      expect(saved.domain).toBe("quiz.example.com");
      expect(saved.version).toBe(1);

      const forQuiz = store.listScripts("https://quiz.example.com/level-2");
      expect(forQuiz).toHaveLength(1);
      expect(store.listScripts("https://unrelated.org")).toHaveLength(0);

      store.recordOutcome(saved.slug, true);
      const updated = store.getScript("attempt_quiz_loop");
      expect(updated?.runCount).toBe(1);
      expect(store.forPromptContext("https://quiz.example.com")[0]?.name).toContain("attempt_quiz_loop");

      const worked = store.markScriptOutcome(saved.slug, "worked");
      expect(worked.status).toBe("active");
      expect(worked.runCount).toBe(2);

      const stale = store.markScriptOutcome(saved.slug, "stale", "Button selector moved after redesign");
      expect(stale.status).toBe("stale");
      expect(store.getScript(saved.slug)).toBeUndefined();
      expect(store.listScripts("https://quiz.example.com")).toHaveLength(0);
      expect(store.forPromptContext("https://quiz.example.com")).toHaveLength(0);

      // Re-saving an updated script reactivates it cleanly.
      const reactivated = store.saveScript({
        name: "Attempt Quiz Loop",
        domain: "https://quiz.example.com/practice",
        description: "Updated for new layout.",
        code: "await page.click({ role: 'button', name: 'Next' });",
      });
      expect(reactivated.version).toBe(2);
      expect(store.listScripts("https://quiz.example.com")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("supports horizontal left/right scrolling, text editing actions, and parallel subagent delegation in ToolExecutor", async () => {
    const rateLimiter = new AgentRateLimiter({
      pushRateAlert: () => {},
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
    } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const scrollCalls: Array<{ dy: number; dx: number }> = [];
    const editCalls: Array<{ action: string; text?: string }> = [];

    const mockTab = {
      id: "tab-1",
      currentUrl: "https://quiz.example.com/q1",
      pageControl: { kind: "agent", agentId: "s1" },
      driveForAgent: () => true,
      isInternalPage: () => false,
      getSnapshot: () => ({
        id: "tab-1",
        url: "https://quiz.example.com/q1",
        title: "Quiz",
        effectiveMode: "agent",
      }),
      agentDOM: {
        scrollSmooth: async (dy: number, opts?: { deltaX?: number }) => {
          scrollCalls.push({ dy, dx: opts?.deltaX ?? 0 });
          return { success: true, message: `Scrolled (${opts?.deltaX ?? 0}, ${dy})` };
        },
        editText: async (action: string, opts?: { text?: string }) => {
          editCalls.push({ action, text: opts?.text });
          return { success: true, message: `Edited ${action}`, text: opts?.text };
        },
      },
    };
    const tabPool = {
      listTabs: () => [mockTab],
      getActiveTabId: () => "tab-1",
      getTab: (id: string) => (id === "tab-1" ? mockTab : undefined),
    } as unknown as TabPoolManager;

    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: makeMinimalSettings,
      confirmCommitStep: async () => ({ approved: true }),
    });

    const runSubagentsMock = vi.fn(async (req) => {
      req.onUpdate?.([
        {
          id: "sub-1",
          role: "Worker 1",
          objective: req.tasks[0]!.goal,
          introText: `I'll start a subagent "${req.tasks[0]!.goal}"`,
          status: "complete",
          stepsUsed: 2,
          maxSteps: 8,
          resultSummary: "Done",
          startedAt: Date.now(),
          finishedAt: Date.now(),
        },
      ]);
      return req.tasks.map((t: { role: string }) => ({
        role: t.role,
        ok: true,
        result: `${t.role} complete`,
        stepsUsed: 2,
      }));
    });
    executor.configureRuntimeAdapters({ runSubagents: runSubagentsMock });

    const scrollLeftRes = await executor.execute({
      toolCallId: "tc-scroll-l",
      sessionId: "s1",
      name: "tab_scroll",
      input: { tabId: "tab-1", direction: "left", amount: 320 },
    });
    expect(scrollLeftRes.isError).not.toBe(true);
    expect(scrollCalls[0]).toEqual({ dy: 0, dx: -320 });

    const pasteRes = await executor.execute({
      toolCallId: "tc-paste",
      sessionId: "s1",
      name: "tab_edit_text",
      input: { tabId: "tab-1", action: "paste", text: "Answer B" },
    });
    expect(pasteRes.isError).not.toBe(true);
    expect(editCalls[0]).toEqual({ action: "paste", text: "Answer B" });

    const branchUpdates: number[] = [];
    const subRes = await executor.execute({
      toolCallId: "tc-sub",
      sessionId: "s1",
      name: "delegate_subagents",
      input: {
        mode: "parallel",
        subagents: [
          { role: "Inbox Reader", goal: "Summarize 5 unread emails", readOnly: true },
          { role: "Flight Searcher", goal: "Find cheapest Delhi to Chennai flight", readOnly: true },
        ],
      },
      onSubagentsUpdated: (branches) => branchUpdates.push(branches.length),
    });
    expect(subRes.isError).not.toBe(true);
    expect(runSubagentsMock).toHaveBeenCalledOnce();
    expect(branchUpdates[0]).toBe(1);
    expect(subRes.output).toContain("Flight Searcher complete");
  });

  it("isolates sibling subagent tabs, allows delegated parent tab handoff, captures tab_screenshot, and rejects duplicate parallel tabIds", async () => {
    const rateLimiter = new AgentRateLimiter({
      pushRateAlert: () => {},
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
    } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});

    type ControlState =
      | { kind: "available" }
      | { kind: "agent"; agentId: string };
    const tabControls = new Map<string, ControlState>([
      ["tab-parent", { kind: "agent", agentId: "chat-1" }],
      ["tab-sub-b", { kind: "agent", agentId: "chat-1::subagent:sub-b" }],
    ]);

    const focusArgs: boolean[] = [];
    const closedTabs: string[] = [];

    const makeTab = (id: string, url: string) => ({
      id,
      currentUrl: url,
      get pageControl() {
        return tabControls.get(id) ?? { kind: "available" };
      },
      driveForAgent: (_driver: string, agentId: string) => {
        const cur = tabControls.get(id);
        if (cur?.kind === "agent" && cur.agentId !== agentId) return false;
        tabControls.set(id, { kind: "agent", agentId });
        return true;
      },
      releaseAgentDrive: () => {
        tabControls.set(id, { kind: "available" });
      },
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      getSnapshot: () => ({
        id,
        url,
        title: `Title ${id}`,
        effectiveMode: tabControls.get(id)?.kind === "agent" ? "agent" : "human",
      }),
      agentDOM: {
        resetDiffState: () => {},
        captureScreenshotWithHiddenFallback: async () => ({
          base64: Buffer.from(`shot-${id}`).toString("base64"),
          width: 1280,
          height: 800,
        }),
        readPage: async () => ({
          url,
          title: `Title ${id}`,
          viewport: { width: 1280, height: 800 },
          elements: [],
          formattedSnapshot: "[button \"Next\" @e1]",
          summaryLines: ["[button \"Next\" @e1]"],
          textSnippet: "Sample content",
          screenshotBase64: Buffer.from(`shot-${id}`).toString("base64"),
        }),
      },
    });

    const tabsMap = new Map([
      ["tab-parent", makeTab("tab-parent", "https://example.com/parent")],
      ["tab-sub-b", makeTab("tab-sub-b", "https://example.com/worker-b")],
    ]);

    const tabPool = {
      listTabs: () => [...tabsMap.values()],
      getActiveTabId: () => "tab-parent",
      getTab: (id: string) => tabsMap.get(id),
      createTab: (opts: {
        url: string;
        focus?: boolean;
        controlledByAgent?: { sessionId: string; agentId: string };
      }) => {
        focusArgs.push(Boolean(opts.focus));
        const newId = `tab-${tabsMap.size + 1}`;
        if (opts.controlledByAgent) {
          tabControls.set(newId, { kind: "agent", agentId: opts.controlledByAgent.agentId });
        }
        const created = makeTab(newId, opts.url);
        tabsMap.set(newId, created);
        return created;
      },
      closeTab: async (id: string) => {
        closedTabs.push(id);
        tabsMap.delete(id);
        return true;
      },
    } as unknown as TabPoolManager;

    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: makeMinimalSettings,
      confirmCommitStep: async () => ({ approved: true }),
      dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    // Subagent A cannot read or close Subagent B's isolated tab
    const siblingRead = await executor.execute({
      toolCallId: "tc-sib-read",
      sessionId: "chat-1::subagent:sub-a",
      name: "tab_read",
      input: { tabId: "tab-sub-b" },
    });
    expect(siblingRead.isError).toBe(true);
    expect(siblingRead.output).toContain("isolated to another active subagent");

    const siblingClose = await executor.execute({
      toolCallId: "tc-sib-close",
      sessionId: "chat-1::subagent:sub-a",
      name: "tab_close",
      input: { tabId: "tab-sub-b" },
    });
    expect(siblingClose.isError).toBe(true);
    expect(closedTabs).toHaveLength(0);

    // Subagent tab_open defaults to background (focus=false) and captures screenshot via tab_screenshot
    const opened = await executor.execute({
      toolCallId: "tc-open-a",
      sessionId: "chat-1::subagent:sub-a",
      name: "tab_open",
      input: { url: "https://example.com/a" },
    });
    expect(opened.isError ? opened.output : "OK").toBe("OK");
    expect(focusArgs[0]).toBe(false);
    expect(opened.output).toContain("Opened tab tab-3");

    const shot = await executor.execute({
      toolCallId: "tc-shot-a",
      sessionId: "chat-1::subagent:sub-a",
      name: "tab_screenshot",
      input: { tabId: "tab-3" },
    });
    expect(shot.isError).not.toBe(true);
    expect(shot.screenshotBase64).toBeTruthy();

    // Parent-owned tab requires explicit delegation lease for subagent access
    const deniedParent = await executor.execute({
      toolCallId: "tc-par-denied",
      sessionId: "chat-1::subagent:sub-a",
      name: "tab_read",
      input: { tabId: "tab-parent" },
    });
    expect(deniedParent.isError).toBe(true);

    executor.setSubagentTabDelegation("tab-parent", "chat-1::subagent:sub-a");
    const allowedParent = await executor.execute({
      toolCallId: "tc-par-allowed",
      sessionId: "chat-1::subagent:sub-a",
      name: "tab_screenshot",
      input: { tabId: "tab-parent" },
    });
    expect(allowedParent.isError).not.toBe(true);
    expect(allowedParent.screenshotBase64).toBeTruthy();

    // Parallel workers cannot claim identical tabId
    executor.configureRuntimeAdapters({
      runSubagents: async () => [],
    });
    const dupTabIdRes = await executor.execute({
      toolCallId: "tc-dup",
      sessionId: "chat-1",
      name: "delegate_subagents",
      input: {
        mode: "parallel",
        subagents: [
          { role: "W1", goal: "Task 1", tabId: "tab-parent" },
          { role: "W2", goal: "Task 2", tabId: "tab-parent" },
        ],
      },
    });
    expect(dupTabIdRes.isError).toBe(true);
    expect(dupTabIdRes.output).toContain("cannot share the same tabId");

    // Collapsed summary and favicons include subagent tools and workingTabs
    const subSummary = summarizePerformedTasks([], [
      {
        id: "sub-1",
        role: "Researcher",
        objective: "Check Stripe pricing",
        introText: "I'll start a subagent",
        status: "complete",
        stepsUsed: 2,
        maxSteps: 14,
        tabId: "tab-3",
        tabUrl: "https://stripe.com/pricing",
        workingTabs: [{ tabId: "tab-3", url: "https://stripe.com/pricing" }],
        toolCalls: [
          {
            id: "s-t1",
            name: "tab_open",
            input: { url: "https://stripe.com/pricing" },
            status: "complete",
            startedAt: 1,
          },
          {
            id: "s-t2",
            name: "tab_screenshot",
            input: { tabId: "tab-3" },
            status: "complete",
            startedAt: 2,
          },
        ],
        startedAt: 1,
      },
    ]);
    expect(subSummary).toContain("opened tabs");
    expect(subSummary).toContain("used tab");
    expect(subSummary).toContain("ran subagents");
    const subFavicons = collectOpenedWebsiteFavicons([], undefined, [
      {
        id: "sub-1",
        role: "Researcher",
        objective: "Check Stripe",
        introText: "I'll start a subagent",
        status: "complete",
        stepsUsed: 1,
        maxSteps: 14,
        workingTabs: [{ tabId: "tab-3", url: "https://stripe.com/pricing" }],
        startedAt: 1,
      },
    ]);
    expect(subFavicons.map((f) => f.host)).toEqual(["stripe.com"]);

    // Active subagent companion resolves cleanly to Koda while legacy alternates are scraped out
    const sub1Variant = pickSubagentCompanionVariant("koda", 0);
    const sub2Variant = pickSubagentCompanionVariant("koda", 1);
    expect(sub1Variant).toBe("koda");
    expect(sub2Variant).toBe("koda");

    expect(
      deriveSubagentCompanionActivity({
        id: "s1",
        role: "Search",
        objective: "Search prices",
        introText: "I'll start a subagent",
        status: "running",
        stepsUsed: 1,
        maxSteps: 14,
        toolCalls: [{ id: "1", name: "web_search", input: {}, status: "running", startedAt: 1 }],
        startedAt: 1,
      }),
    ).toBe("searching");
    expect(
      deriveSubagentCompanionActivity({
        id: "s2",
        role: "Form",
        objective: "Fill form",
        introText: "I'll start a subagent",
        status: "running",
        stepsUsed: 1,
        maxSteps: 14,
        toolCalls: [{ id: "1", name: "tab_type", input: {}, status: "running", startedAt: 1 }],
        startedAt: 1,
      }),
    ).toBe("typing");

    // Chronological contiguous grouping:
    // Adjacent same-category calls combine ("Opened tabs", "Searched the web"),
    // whereas an intervening action splits them into separate collapsible runs!
    const mergedFeed = mergeConsecutiveAssistantMessages([
      {
        id: "m1",
        role: "assistant",
        text: "",
        toolCalls: [{ id: "w1", name: "web_search", input: { query: "q1" }, status: "complete", startedAt: 1 }],
        timestamp: 1,
      },
      {
        id: "m2",
        role: "assistant",
        text: "",
        toolCalls: [{ id: "w2", name: "web_search", input: { query: "q2" }, status: "complete", startedAt: 2 }],
        timestamp: 2,
      },
      {
        id: "m3",
        role: "assistant",
        text: "Found results.",
        toolCalls: [{ id: "sm", name: "send_message", input: { text: "Found results.", intent: "final" }, status: "complete", startedAt: 3 }],
        timestamp: 3,
      },
    ]);
    expect(mergedFeed).toHaveLength(1);
    const searchRun = groupToolCallsChronologically(mergedFeed[0]!.toolCalls!);
    expect(searchRun).toHaveLength(1);
    expect(formatGroupTitle(searchRun[0]!)).toBe("Searched the web");
    expect(searchRun[0]!.items).toHaveLength(2);

    // Consecutive tab opens followed by use_tab -> ["Opened tabs", "Used a tab"]
    const groupedAdjacent = groupToolCallsChronologically([
      { id: "a1", name: "tab_open", input: { url: "https://a.com" }, status: "complete", startedAt: 1 },
      { id: "a2", name: "tab_open", input: { url: "https://b.com" }, status: "complete", startedAt: 2 },
      { id: "a3", name: "tab_read", input: { tabId: "t1" }, status: "complete", startedAt: 3 },
    ]);
    expect(groupedAdjacent.map((r) => formatGroupTitle(r))).toEqual(["Opened tabs", "Used a tab"]);
    expect(groupedAdjacent[0]!.items).toHaveLength(2);

    // Interrupted by "used a tab" in between -> stays 3 separate runs!
    const splitByMiddleAction = groupToolCallsChronologically([
      { id: "b1", name: "tab_open", input: { url: "https://a.com" }, status: "complete", startedAt: 1 },
      { id: "b2", name: "tab_read", input: { tabId: "t1" }, status: "complete", startedAt: 2 },
      { id: "b3", name: "tab_open", input: { url: "https://b.com" }, status: "complete", startedAt: 3 },
    ]);
    expect(splitByMiddleAction.map((r) => formatGroupTitle(r))).toEqual([
      "Opened a tab",
      "Used a tab",
      "Opened a tab",
    ]);

    // Adding a new web_search item to an active search group keeps the exact same run.key so expand state never resets
    const firstBatch = groupToolCallsChronologically([
      { id: "ws-1", name: "web_search", input: { query: "q1" }, status: "complete", startedAt: 10 },
    ]);
    const expandedBatch = groupToolCallsChronologically([
      { id: "ws-1", name: "web_search", input: { query: "q1" }, status: "complete", startedAt: 10 },
      { id: "ws-2", name: "web_search", input: { query: "q2" }, status: "running", startedAt: 11 },
    ]);
    expect(expandedBatch).toHaveLength(1);
    expect(expandedBatch[0]!.key).toBe(firstBatch[0]!.key);
  });
});
