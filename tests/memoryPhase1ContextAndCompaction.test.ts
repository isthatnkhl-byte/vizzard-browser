import { describe, expect, it } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import {
  collapseSupersededTabSnapshots,
  pruneEarlierResults,
  type TimestampedConversationTurn,
} from "../electron/main/agent/contextBudget";
import {
  foldCompletedStepTurns,
  TaskJournalService,
} from "../electron/main/agent/taskJournal";
import { SessionRagStore, SESSION_RAG_MAX_SESSIONS } from "../electron/main/agent/sessionRag";

function assertValidProviderTurnSequence(
  turns: ReadonlyArray<{ role: "user" | "assistant"; toolCalls?: Array<{ id: string }>; toolResults?: Array<{ id: string }> }>,
): void {
  for (let i = 0; i < turns.length; i += 1) {
    const cur = turns[i]!;
    const prev = i > 0 ? turns[i - 1] : undefined;
    // Strict alternation: no consecutive assistant or consecutive user turns
    if (prev) {
      expect(cur.role).not.toBe(prev.role);
    }
    // Every assistant(toolCalls) must be immediately followed by user(toolResults)
    if (cur.role === "assistant" && cur.toolCalls?.length) {
      const next = turns[i + 1];
      expect(next?.role).toBe("user");
      expect(next?.toolResults?.length).toBeGreaterThan(0);
    }
    // Every user(toolResults) must be immediately preceded by assistant(toolCalls)
    if (cur.role === "user" && cur.toolResults?.length) {
      expect(prev?.role).toBe("assistant");
      expect(prev?.toolCalls?.length).toBeGreaterThan(0);
    }
  }
}

describe("Memory Phase 1: Context Safety, Compaction & Zero-400 Turn Integrity", () => {
  it("never orphans tool_use/tool_result pairs or emits consecutive assistant turns when folding steps", () => {
    const hugeDom = "D".repeat(12_000);
    const turns = [
      { role: "user" as const, text: "Research 2 sites" },
      // Simulate step-start turn where assistant had undefined journalStepId and user(toolResults) got step-1
      {
        role: "assistant" as const,
        text: "",
        toolCalls: [{ id: "tc_start", name: "task_journal", input: { action: "start" } }],
      },
      {
        role: "user" as const,
        text: "Tool results",
        journalStepId: "step-1",
        toolResults: [{ id: "tc_start", name: "task_journal", output: '{"ok":true}' }],
      },
      {
        role: "assistant" as const,
        text: "",
        journalStepId: "step-1",
        toolCalls: [{ id: "tc_read1", name: "tab_read", input: { tabId: "t1" } }],
      },
      {
        role: "user" as const,
        text: "Tool results",
        journalStepId: "step-1",
        toolResults: [{ id: "tc_read1", name: "tab_read", output: hugeDom }],
      },
      // Active step-2 turns immediately following
      {
        role: "assistant" as const,
        text: "",
        journalStepId: "step-2",
        toolCalls: [{ id: "tc_read2", name: "tab_read", input: { tabId: "t2" } }],
      },
      {
        role: "user" as const,
        text: "Tool results",
        journalStepId: "step-2",
        toolResults: [{ id: "tc_read2", name: "tab_read", output: "Active step-2 live DOM" }],
      },
    ];

    const foldedMap = new Map([
      [
        "step-1",
        {
          seq: 1,
          title: "Scan Site 1",
          status: "done" as const,
          summary: "Extracted #1 story link.",
        },
      ],
    ]);

    const res = foldCompletedStepTurns(turns, foldedMap);
    expect(res.foldedTurnCount).toBe(4);
    expect(res.charsSaved).toBeGreaterThan(11_000);
    // Must pass strict Anthropic / OpenAI / Gemini pairing & alternation invariants!
    assertValidProviderTurnSequence(res.turns);
  });

  it("enforces TaskJournal active-step exclusivity and retry dependency guards", () => {
    const journal = new TaskJournalService({ ephemeral: true });
    const run = journal.createPlan({
      sessionId: "sess-guards",
      goal: "Guard test",
      steps: [
        { id: "s1", title: "First step" },
        { id: "s2", title: "Second step" },
        { id: "s3", title: "Dependent step", dependsOn: ["s1"] },
      ],
    });

    journal.startStep(run.id, "s1");
    // Starting s2 while s1 is still running auto-closes s1 so no step is orphaned as "running"
    journal.startStep(run.id, "s2");
    const afterSwitch = journal.getRun(run.id)!;
    const runningSteps = afterSwitch.steps.filter((s) => s.status === "running");
    expect(runningSteps).toHaveLength(1);
    expect(runningSteps[0].id).toContain("_s2");

    // Retrying s3 when its dependency s1 is NOT done must throw
    expect(() => journal.recordStepFailure(run.id, "s3", "cannot retry")).toThrow(/unmet dependencies/i);
  });

  it("prunes stale tool results within long runs and collapses default-active tab_read snapshots", () => {
    const now = Date.now();
    const big = "X".repeat(5_000);
    const turns: TimestampedConversationTurn[] = [
      { role: "user", text: "Go", timestamp: now },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "r1", name: "tab_read", input: {} }], // omitted tabId -> active tab
        timestamp: now + 10,
      },
      {
        role: "user",
        text: "res1",
        toolResults: [{ id: "r1", name: "tab_read", output: big }],
        timestamp: now + 20,
      },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "r2", name: "tab_read", input: {} }],
        timestamp: now + 30,
      },
      {
        role: "user",
        text: "res2",
        toolResults: [{ id: "r2", name: "tab_read", output: big }],
        timestamp: now + 40,
      },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "r3", name: "web_search", input: { query: "q" } }],
        timestamp: now + 50,
      },
      {
        role: "user",
        text: "res3",
        toolResults: [{ id: "r3", name: "web_search", output: big }],
        timestamp: now + 60,
      },
    ];

    const collapsed = collapseSupersededTabSnapshots(turns);
    expect(collapsed.collapsedCount).toBe(1);
    expect(collapsed.turns[2].toolResults![0].output).toContain("superseded");

    const pruned = pruneEarlierResults(turns, now, 2000, 2);
    expect(pruned.prunedCount).toBe(1);
    // Oldest tool turn pruned; latest 2 tool turns preserved
    expect(pruned.turns[2].toolResults![0].output).toContain("earlier step");
    expect(pruned.turns[4].toolResults![0].output).toBe(big);
    expect(pruned.turns[6].toolResults![0].output).toBe(big);
  });

  it("enforces full-content SHA-256 docIds and true LRU session eviction in SessionRagStore", () => {
    const rag = new SessionRagStore();
    const sharedHeader = "H".repeat(600);
    const d1 = rag.ingest({ sessionId: "s-hot", source: "tab_read", text: `${sharedHeader} ALPHA` });
    const d2 = rag.ingest({ sessionId: "s-hot", source: "tab_read", text: `${sharedHeader} BETA!` });
    expect(d1.docId).not.toBe(d2.docId);

    // Fill MAX_SESSIONS more sessions, touching s-hot via search() so LRU keeps s-hot alive
    for (let i = 0; i < SESSION_RAG_MAX_SESSIONS; i += 1) {
      if (i === 5) {
        rag.search("s-hot", "ALPHA");
      }
      rag.ingest({ sessionId: `s-extra-${i}`, source: "tab_read", text: `Doc ${i} content` });
    }
    expect(rag.hasSessionDocs("s-hot")).toBe(true);
    expect(rag.hasSessionDocs("s-extra-0")).toBe(false);
  });

  it("wires shared taskJournal and sessionRag into toolExecutor.configureRuntimeAdapters (no daemon split-brain)", () => {
    let configured: Record<string, unknown> | undefined;
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    new AiAgentLoop({
      tabPool: { listTabs: () => [], getActiveTabId: () => null } as never,
      toolExecutor: {
        configureRuntimeAdapters: (opts: Record<string, unknown>) => {
          configured = opts;
        },
      } as never,
      rateLimiter,
      getSettings: () => ({ ai: { provider: "openai", model: "gpt-4o", apiKey: "" } }) as never,
      onStateChanged: () => {},
    });
    expect(configured?.taskJournal).toBeDefined();
    expect(configured?.sessionRag).toBeDefined();
  });
});
