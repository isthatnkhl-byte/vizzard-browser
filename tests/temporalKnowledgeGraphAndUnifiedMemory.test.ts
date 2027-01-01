import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import {
  extractTriplesFromMemoryEntry,
  TemporalKnowledgeGraph,
} from "../electron/main/memory/knowledgeGraph";
import { foldCompletedStepTurns } from "../electron/main/agent/taskJournal";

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

describe("Part C: Temporal SQLite Knowledge Graph & Unified A+B+C Memory Architecture", () => {
  it("enforces temporal edge superseding (valid_to), refuses secrets, and runs 2-hop recursive CTE walks", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const kg = new TemporalKnowledgeGraph({ database: db });

      // Secret refusal
      expect(
        kg.upsertTriple({
          srcName: "Owner",
          rel: "uses",
          dstName: "sk-proj-1234567890abcdefghijklmnop1234567890",
        }),
      ).toBeNull();

      // 2-hop chain: Owner -> builds -> Vizzard -> uses_runtime -> Electron 44
      kg.upsertTriple({
        srcName: "Owner",
        srcType: "owner",
        rel: "builds",
        dstName: "Vizzard",
        dstType: "project",
        sourceEntryId: "entry-1",
      });
      kg.upsertTriple({
        srcName: "Vizzard",
        srcType: "project",
        rel: "uses_runtime",
        dstName: "Electron 44",
        dstType: "tool",
        sourceEntryId: "entry-2-old",
      });

      // Temporal update: Vizzard upgrades to Electron 45 -> supersedes Electron 44 cleanly!
      const updated = kg.upsertTriple({
        srcName: "Vizzard",
        srcType: "project",
        rel: "uses_runtime",
        dstName: "Electron 45",
        dstType: "tool",
        sourceEntryId: "entry-2-new",
      });
      expect(updated?.supersededCount).toBe(1);

      const activeEdges = kg.listActiveEdges();
      expect(activeEdges.some((e) => e.dst === "Electron 45")).toBe(true);
      expect(activeEdges.some((e) => e.dst === "Electron 44")).toBe(false);

      // 2-hop recursive SQLite CTE traversal from "my" ("owner" anchor) -> Vizzard -> Electron 45
      // Notice the query NEVER mentions "Vizzard" or "Electron"!
      const sub = kg.querySubgraph("What engine is my app running on?", { maxHops: 2 });
      expect(sub.facts.some((f) => f.srcName === "Owner" && f.dstName === "Vizzard" && f.hop === 1)).toBe(true);
      expect(
        sub.facts.some((f) => f.srcName === "Vizzard" && f.dstName === "Electron 45" && f.hop === 2),
      ).toBe(true);
      expect(sub.sourceEntryIds).toContain("entry-1");
      expect(sub.sourceEntryIds).toContain("entry-2-new");
      expect(sub.sourceEntryIds).not.toContain("entry-2-old");
    } finally {
      db.close();
    }
  });

  it("extracts triples deterministically from owner memory notes and closes edges when notes are archived", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const kg = new TemporalKnowledgeGraph({ database: db });
      const now = new Date().toISOString();
      const entryA = {
        id: "mem-1",
        area: "about" as const,
        slug: "vizzard-project",
        title: "Vizzard",
        text: "I am building Vizzard.",
        status: "stated" as const,
        origin: "stated" as const,
        sources: ["owner-manual"],
        createdAt: now,
        updatedAt: now,
      };
      const entryB = {
        id: "mem-2",
        area: "about" as const,
        slug: "vizzard-blocker",
        title: "Vizzard Blocker",
        text: "Vizzard is blocked by WebAuthn passkey prompt.",
        status: "stated" as const,
        origin: "stated" as const,
        sources: ["owner-manual"],
        createdAt: now,
        updatedAt: now,
      };

      expect(extractTriplesFromMemoryEntry(entryA).some((t) => t.rel === "builds" && t.dstName === "Vizzard")).toBe(true);
      expect(extractTriplesFromMemoryEntry(entryB).some((t) => t.rel === "blocked_by")).toBe(true);

      const sync1 = kg.syncFromMemoryEntries([entryA, entryB]);
      expect(sync1.upserted).toBeGreaterThanOrEqual(2);
      expect(kg.listActiveEdges().some((e) => e.rel === "blocked_by")).toBe(true);

      // Archive entryB -> its edge is temporally closed
      const sync2 = kg.syncFromMemoryEntries([entryA]);
      expect(sync2.closed).toBeGreaterThanOrEqual(1);
      expect(kg.listActiveEdges().some((e) => e.rel === "blocked_by")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("connects Parts A (Journal DAG + Folding), B (Int8 Vectors + Session RAG), and C (Temporal Graph) live in createVizzardApplication", async () => {
    const dataDir = makeTempDir("vizzard-unified-abc-");
    const app = createVizzardApplication({ dataDir });
    try {
      await app.boot();

      // 1. Add owner memories -> automatically syncs Int8 Vectors (Part B) + Temporal Graph (Part C)
      app.memoryService.addManual({
        area: "about",
        slug: "my-browser",
        title: "Vizzard",
        text: "I am building Vizzard.",
      });
      app.memoryService.addManual({
        area: "about",
        slug: "vizzard-runtime",
        title: "Vizzard Runtime",
        text: "Vizzard uses Electron 45.",
      });
      app.memoryService.addManual({
        area: "preferences",
        slug: "editor",
        title: "Editor",
        text: "I use Neovim daily.",
      });
      // Ensure async vector sync finishes before querying
      await app.memoryVectorStore.syncEntries(app.memoryService.getTree().entries);

      // 2. 3-Way Hybrid Recall (Lexical + Int8 Vector + 2-Hop Temporal Graph RRF):
      // Multi-hop query without mentioning "Vizzard" or "Electron" recalls Electron 45 via Graph CTE!
      const graphBrief = await app.memoryRecall.recall({
        prompt: "What runtime does my browser project use?",
      });
      expect(graphBrief).toBeDefined();
      expect(graphBrief!.facts.some((f) => f.text.includes("Electron 45"))).toBe(true);

      // Paraphrase query without mentioning "Neovim" recalls Neovim via Int8 Vector RRF!
      const vecBrief = await app.memoryRecall.recall({
        prompt: "Which coding IDE do I prefer?",
      });
      expect(vecBrief).toBeDefined();
      expect(vecBrief!.facts.some((f) => f.text.includes("Neovim"))).toBe(true);

      // 3. Part A (Task Journal DAG + Step-Boundary Context Folding) + Part B (Ephemeral Session RAG)
      const sessionId = "sess-unified-1";
      const run = app.taskJournal.createPlan({
        sessionId,
        goal: "Inspect competitor docs and summarize pricing",
        steps: [
          { id: "ingest", title: "Read competitor pricing doc" },
          { id: "compare", title: "Compare tiers", dependsOn: ["ingest"] },
        ],
      });
      const step1 = app.taskJournal.startStep(
        run.id,
        "ingest",
        "Reading the competitor pricing documentation now.",
      );
      expect(step1.announcement).toBe("Reading the competitor pricing documentation now.");

      const hugePage =
        "Filler text about company history and team bios. ".repeat(200) +
        "\n\n## Pro Plan Pricing\nThe Pro Plan is $29/month with unlimited workflows and local SQLite sync.\n\n" +
        "More footer links and legal disclaimers. ".repeat(100);
      const ingested = app.sessionRag.ingest({
        sessionId,
        source: "tab_read",
        text: hugePage,
      });
      const ragHits = app.sessionRag.search(sessionId, "How much is the Pro Plan?", {
        docId: ingested.docId,
        topK: 2,
      });
      expect(ragHits[0]?.text).toContain("$29/month");

      app.taskJournal.completeStep(run.id, "ingest", {
        summary: "Pro Plan is $29/month with unlimited workflows.",
      });
      const folded = foldCompletedStepTurns(
        [
          {
            role: "assistant",
            text: "",
            journalStepId: step1.step.stepId,
            toolCalls: [{ id: "tc1", name: "tab_read", input: { tabId: "t1" } }],
          },
          {
            role: "user",
            text: "Tool output",
            journalStepId: step1.step.stepId,
            toolResults: [{ id: "tc1", name: "tab_read", output: hugePage }],
          },
        ],
        app.taskJournal.getFoldedStepMap(app.taskJournal.getRun(run.id)!),
      );
      expect(folded.charsSaved).toBeGreaterThan(10_000);
    } finally {
      await app.shutdown();
    }
  });
});
