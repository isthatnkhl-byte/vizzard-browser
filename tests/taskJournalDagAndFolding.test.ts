import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import {
  detectMultiPhaseTask,
  foldCompletedStepTurns,
  TaskJournalService,
} from "../electron/main/agent/taskJournal";
import {
  classifyStepCategory,
  mergeConsecutiveAssistantMessages,
} from "../src/components/AgentTracePrimitives";
import type { ChatMessageView } from "../shared/types";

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

describe("Part A: Execution Journal + Task DAG + Context Folding", () => {
  it("validates DAG cycles, enforces dependency order, and retries only the exact failed step", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const journal = new TaskJournalService({ database: db });

      // Reject circular DAG
      expect(() =>
        journal.createPlan({
          sessionId: "sess-cycle",
          goal: "Cycle test",
          steps: [
            { id: "a", title: "Step A", dependsOn: ["b"] },
            { id: "b", title: "Step B", dependsOn: ["a"] },
          ],
        }),
      ).toThrow(/circular dependency/i);

      // Reject secrets in plan
      expect(() =>
        journal.createPlan({
          sessionId: "sess-secret",
          goal: "Use key sk-proj-1234567890abcdefghijklmnop1234567890",
          steps: [{ title: "Deploy" }],
        }),
      ).toThrow(/secret/i);

      // Build diamond/branching DAG:
      // s1 (research HN) -> s3 (compare HN + GH)
      // s2 (research GH, independent of s1)
      const run = journal.createPlan({
        sessionId: "sess-dag",
        goal: "Compare HN and GitHub Trending",
        steps: [
          { id: "s1", title: "Scan Hacker News top stories", maxRetries: 2 },
          { id: "s2", title: "Scan GitHub Trending repos", maxRetries: 2 },
          { id: "s3", title: "Synthesize comparison table", dependsOn: ["s1"] },
        ],
      });
      expect(run.steps).toHaveLength(3);

      // Cannot start s3 before s1 is done
      expect(() => journal.startStep(run.id, "s3")).toThrow(/unmet dependencies/i);

      // Start s1 with dynamic agent-authored update -> no hardcoded template prefix
      const started1 = journal.startStep(
        run.id,
        "s1",
        "Checking Hacker News for the top technical story right now.",
      );
      expect(started1.announcement).toBe(
        "Checking Hacker News for the top technical story right now.",
      );
      expect(started1.step.attempts).toBe(1);
      expect(started1.step.status).toBe("running");

      // Exact-step retry on s1 (attempt 1 -> attempt 2, canRetry = true)
      const retry1 = journal.recordStepFailure(run.id, "s1", "Transient 503 timeout");
      expect(retry1.canRetry).toBe(true);
      expect(retry1.step.attempts).toBe(2);
      expect(retry1.announcement).toContain("attempt 2/2");

      // Exhaust retries on s1 -> s1 becomes unfinished, s3 becomes blocked, s2 stays pending & runnable!
      const retry2 = journal.recordStepFailure(run.id, "s1", "Still 503");
      expect(retry2.canRetry).toBe(false);
      expect(retry2.step.status).toBe("unfinished");
      const refreshed = journal.getRun(run.id)!;
      expect(refreshed.steps.find((s) => s.id.endsWith("_s3"))?.status).toBe("blocked");
      expect(refreshed.steps.find((s) => s.id.endsWith("_s2"))?.status).toBe("pending");

      // Independent branch s2 still runs and completes cleanly!
      const started2 = journal.startStep(run.id, "s2");
      expect(started2.step.status).toBe("running");
      const done2 = journal.completeStep(run.id, "s2", {
        summary: "Collected top 3 GitHub Trending repos with star counts.",
      });
      expect(done2.step.status).toBe("done");
      expect(done2.run.status).toBe("partial");
    } finally {
      db.close();
    }
  });

  it("folds raw multi-turn DOM/tool payloads of completed steps while preserving active-step turns", () => {
    const hugeDom = "x".repeat(15_000);
    const turns = [
      { role: "user" as const, text: "Compare 3 competitors" },
      {
        role: "assistant" as const,
        text: "",
        journalStepId: "step-1",
        toolCalls: [{ id: "tc1", name: "tab_read", input: { tabId: "t1" } }],
      },
      {
        role: "user" as const,
        text: "Tool execution results attached.",
        journalStepId: "step-1",
        toolResults: [{ id: "tc1", name: "tab_read", output: hugeDom }],
      },
      {
        role: "assistant" as const,
        text: "",
        journalStepId: "step-2",
        toolCalls: [{ id: "tc2", name: "tab_read", input: { tabId: "t2" } }],
      },
      {
        role: "user" as const,
        text: "Tool execution results attached.",
        journalStepId: "step-2",
        toolResults: [{ id: "tc2", name: "tab_read", output: "Active step live DOM" }],
      },
    ];

    const foldedMap = new Map([
      [
        "step-1",
        {
          seq: 1,
          title: "Inspect Competitor A",
          status: "done" as const,
          summary: "Pro tier is $20/mo with unlimited tabs.",
        },
      ],
    ]);

    const res = foldCompletedStepTurns(turns, foldedMap);
    expect(res.foldedTurnCount).toBe(2);
    expect(res.charsSaved).toBeGreaterThan(14_000);
    // Step 1 collapsed to 1 concise assistant summary turn + user bridge before Step 2 assistant turn
    expect(res.turns).toHaveLength(5);
    expect(res.turns[1].text).toContain("Journal Step 1 (done): Inspect Competitor A");
    expect(res.turns[1].text).toContain("$20/mo");
    expect(res.turns[2].role).toBe("user");
    // Active Step 2 turns remain completely intact
    expect(res.turns[4].toolResults?.[0].output).toBe("Active step live DOM");
  });

  it("groups same-step tool calls under one step bubble and separates distinct steps in chat UI", () => {
    expect(classifyStepCategory("task_journal")).toBeNull();

    const step1View = {
      runId: "jrn_1",
      stepId: "jrn_1_s1",
      seq: 1,
      totalSteps: 2,
      title: "Scan Hacker News",
      status: "done" as const,
      attempts: 1,
      maxRetries: 3,
      summary: "Pulled top 3 HN stories.",
    };
    const step2View = {
      runId: "jrn_1",
      stepId: "jrn_1_s2",
      seq: 2,
      totalSteps: 2,
      title: "Scan GitHub Trending",
      status: "running" as const,
      attempts: 1,
      maxRetries: 3,
    };

    const rawMessages: ChatMessageView[] = [
      {
        id: "m1",
        role: "assistant",
        text: "Now I'll work on scan Hacker News.",
        journalStep: { ...step1View, status: "running" },
        toolCalls: [],
        timestamp: 1000,
      },
      {
        id: "m2",
        role: "assistant",
        text: "",
        journalStep: step1View,
        toolCalls: [
          { id: "t1", name: "tab_open", input: { url: "https://news.ycombinator.com" }, status: "complete", startedAt: 1010 },
        ],
        timestamp: 1010,
      },
      {
        id: "m3",
        role: "assistant",
        text: "Now I'll work on scan GitHub Trending.",
        journalStep: step2View,
        toolCalls: [
          { id: "t2", name: "tab_open", input: { url: "https://github.com/trending" }, status: "running", startedAt: 1020 },
        ],
        timestamp: 1020,
      },
    ];

    const merged = mergeConsecutiveAssistantMessages(rawMessages);
    expect(merged).toHaveLength(2);
    expect(merged[0].text).toBe("Now I'll work on scan Hacker News.");
    expect(merged[0].journalStep?.status).toBe("done");
    expect(merged[0].toolCalls?.map((t) => t.id)).toEqual(["t1"]);
    expect(merged[1].text).toBe("Now I'll work on scan GitHub Trending.");
    expect(merged[1].journalStep?.stepId).toBe("jrn_1_s2");
    expect(merged[1].toolCalls?.map((t) => t.id)).toEqual(["t2"]);
  });

  it("wires taskJournal live inside createVizzardApplication and formats compact prompt ledger", async () => {
    const dataDir = makeTempDir("vizzard-journal-wiring-");
    const app = createVizzardApplication({ dataDir });
    try {
      await app.boot();
      const run = app.taskJournal.createPlan({
        sessionId: "sess-live",
        goal: "Audit competitor pricing",
        steps: [
          { id: "collect", title: "Collect pricing pages" },
          { id: "table", title: "Build comparison table", dependsOn: ["collect"] },
        ],
      });
      app.taskJournal.startStep(run.id, "collect");
      const ledger = app.taskJournal.formatCompactLedger("sess-live");
      expect(ledger).toContain("<task_journal");
      expect(ledger).toContain("[ACTIVE attempt 1/3]");
      expect(ledger).toContain("Collect pricing pages");

      // Multi-phase task detector triggers on 3+ numbered phases & skips simple lookups
      expect(detectMultiPhaseTask("What is the weather in Tokyo?")).toBe(false);
      expect(detectMultiPhaseTask("/summarize this page")).toBe(false);
      expect(
        detectMultiPhaseTask(
          "Do a 4-phase live research task:\n1. Open HN\n2. Open GitHub\n3. Verify #1\n4. Summarize",
        ),
      ).toBe(true);
    } finally {
      await app.shutdown();
    }
  });
});
