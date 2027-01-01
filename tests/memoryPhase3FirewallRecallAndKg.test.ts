import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { ensureSqliteThread } from "../electron/main/storage/traces";
import { verifyVerbatimQuote } from "../electron/main/memory/memoryOps";
import { MemoryService } from "../electron/main/memory/memoryService";
import { MemoryVectorStore, type EmbeddingProvider } from "../electron/main/memory/vectorStore";
import { TemporalKnowledgeGraph } from "../electron/main/memory/knowledgeGraph";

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

describe("Memory Phase 3: Unified ownerId, Hardened Firewall, Vector Switch & KG Provenance", () => {
  it("resolves Stage 2b historySearch on real owner-local messages inside createVizzardApplication", async () => {
    const dataDir = makeTempDir("vizzard-phase3-ownerid-");
    const app = createVizzardApplication({ dataDir });
    try {
      await app.boot();
      const now = new Date().toISOString();
      ensureSqliteThread(app.database!, "owner-local", "chat-hist-1", now);
      app.database!.primary.run(
        `INSERT INTO messages (id, owner_id, role, text, thread_id, created_at)
         VALUES (?, 'owner-local', 'user', ?, 'chat-hist-1', ?)`,
        "msg-hist-1",
        "We decided to launch the Vizzard beta on Friday with 50 testers.",
        now,
      );

      const brief = await app.memoryRecall.recall({
        prompt: "When did we decide to launch the Vizzard beta?",
      });
      expect(brief).toBeDefined();
      expect(brief!.messages.some((m) => m.id === "msg-hist-1")).toBe(true);
    } finally {
      await app.shutdown();
    }
  });

  it("blocks trivial 4-char indirect-injection quotes while allowing real owner quotes and Hindi quotes", () => {
    const prompt = "Open my work page and check my home schedule";
    expect(verifyVerbatimQuote("work", prompt)).toBe(false);
    expect(verifyVerbatimQuote("home", prompt)).toBe(false);
    expect(verifyVerbatimQuote("page", prompt)).toBe(false);

    // Real >= 8 char quote passes
    expect(verifyVerbatimQuote("work page", prompt)).toBe(true);
    expect(verifyVerbatimQuote("check my home schedule", prompt)).toBe(true);

    // Non-ASCII Hindi quote passes
    expect(verifyVerbatimQuote("बेंगलुरु", "मैं बेंगलुरु में रहता हूँ")).toBe(true);
  });

  it("handles updateEntry area-move slug collisions cleanly and blocks control chars in importMarkdown", () => {
    const dataDir = makeTempDir("vizzard-phase3-service-");
    const db = openVizzardDatabase({ dataDir });
    try {
      const service = new MemoryService({ dataDir, database: db });
      const e1 = service.addManual({
        area: "about",
        slug: "setup",
        title: "About Setup",
        text: "Primary desktop is Windows 11.",
      });
      const e2 = service.addManual({
        area: "preferences",
        slug: "setup",
        title: "Pref Setup",
        text: "Dark mode with matte paper chrome.",
      });
      expect(e1.entry).toBeDefined();
      expect(e2.entry).toBeDefined();

      // Moving e2 into 'about' where slug 'setup' already exists must NOT throw UNIQUE constraint error
      const moved = service.updateEntry(e2.entry!.id, { area: "about" });
      expect(moved.error).toBeUndefined();
      expect(moved.entry?.area).toBe("about");
      expect(moved.entry?.slug).not.toBe("setup");

      // importMarkdown rejects control characters while importing clean notes
      const imported = service.importMarkdown(
        [
          "# Vizzard Memory",
          "",
          "## about",
          "",
          "### bad-ctrl",
          "- title: Bad\u0007Title",
          "",
          "Some text with control char.",
          "",
          "### good-clean",
          "- title: Good Title",
          "",
          "Clean imported note text.",
          "",
        ].join("\n"),
      );
      expect(imported.added).toBe(1);
      expect(imported.skipped).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  it("re-embeds automatically when MemoryVectorStore switches embedding provider/dims", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      let currentProvider = "provider-a";
      let currentDims = 16;
      const dynamicEmbedder: EmbeddingProvider = {
        async embed() {
          const vec = new Float32Array(currentDims);
          vec[0] = 1;
          return { provider: currentProvider, vector: vec };
        },
      };
      const store = new MemoryVectorStore({ database: db, embedder: dynamicEmbedder });
      const now = new Date().toISOString();
      const entries = [
        {
          id: "e-1",
          area: "preferences" as const,
          slug: "theme",
          title: "Theme",
          text: "Prefers warm rose accent.",
          status: "stated" as const,
          origin: "stated" as const,
          sources: ["owner-manual"],
          createdAt: now,
          updatedAt: now,
        },
      ];

      const s1 = await store.syncEntries(entries);
      expect(s1.indexed).toBe(1);
      const s2 = await store.syncEntries(entries);
      expect(s2.indexed).toBe(0);

      // Switch embedder provider & dims -> syncEntries detects mismatch and re-embeds!
      currentProvider = "provider-b";
      currentDims = 32;
      const s3 = await store.syncEntries(entries);
      expect(s3.indexed).toBe(1);
      const hits = await store.search("theme");
      expect(hits).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("closes ghost KG edges on live edit and preserves shared triples until the last supporting entry is removed", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const kg = new TemporalKnowledgeGraph({ database: db });
      const now = new Date().toISOString();
      const entry1 = {
        id: "m1",
        area: "about" as const,
        slug: "proj-1",
        title: "Project 1",
        text: "I am building Vizzard.",
        status: "stated" as const,
        origin: "stated" as const,
        sources: ["owner-manual"],
        createdAt: now,
        updatedAt: now,
      };
      const entry2 = {
        id: "m2",
        area: "about" as const,
        slug: "proj-2",
        title: "Project 2",
        text: "I am building Vizzard.",
        status: "stated" as const,
        origin: "stated" as const,
        sources: ["owner-manual"],
        createdAt: now,
        updatedAt: now,
      };

      kg.syncFromMemoryEntries([entry1, entry2]);
      expect(kg.listActiveEdges().some((e) => e.rel === "builds" && e.dst === "Vizzard")).toBe(true);

      // Archive entry1 -> shared triple MUST remain alive because entry2 still supports it!
      kg.syncFromMemoryEntries([entry2]);
      expect(kg.listActiveEdges().some((e) => e.rel === "builds" && e.dst === "Vizzard")).toBe(true);

      // Edit entry2 in-place to "I am building Browzzer." -> old Vizzard ghost edge MUST close!
      const editedEntry2 = { ...entry2, text: "I am building Browzzer." };
      kg.syncFromMemoryEntries([editedEntry2]);
      const active = kg.listActiveEdges();
      expect(active.some((e) => e.rel === "builds" && e.dst === "Browzzer")).toBe(true);
      expect(active.some((e) => e.rel === "builds" && e.dst === "Vizzard")).toBe(false);
    } finally {
      db.close();
    }
  });
});
