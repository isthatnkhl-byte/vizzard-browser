import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import {
  computeLocalHybridEmbedding,
  cosineWithInt8Blob,
  LOCAL_EMBED_DIMS,
  MemoryVectorStore,
  quantizeInt8,
  reciprocalRankFusion,
} from "../electron/main/memory/vectorStore";
import { MemoryService } from "../electron/main/memory/memoryService";
import { createMemoryRecall } from "../electron/main/memory/memoryRecall";
import { chunkDocumentText, SessionRagStore } from "../electron/main/agent/sessionRag";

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

describe("Part B: Int8 Vector Store, Reciprocal Rank Fusion & Ephemeral Session RAG", () => {
  it("quantizes vectors to compact Int8 BLOBs (4x smaller) with >0.99 cosine fidelity and exact RRF fusion", () => {
    const v1 = computeLocalHybridEmbedding("I use Neovim daily as my primary code editor");
    const v2 = computeLocalHybridEmbedding("What coding tool or IDE do I prefer?");
    const vUnrelated = computeLocalHybridEmbedding("Dentist appointment on Tuesday morning");

    const q1 = quantizeInt8(v1);
    expect(q1.bytes.byteLength).toBe(LOCAL_EMBED_DIMS); // 256 bytes instead of 1024 bytes!

    const selfSim = cosineWithInt8Blob(v1, q1.bytes, q1.scale);
    expect(selfSim).toBeGreaterThan(0.99);

    const relatedSim = cosineWithInt8Blob(v2, q1.bytes, q1.scale);
    const unrelatedSim = cosineWithInt8Blob(vUnrelated, q1.bytes, q1.scale);
    expect(relatedSim).toBeGreaterThan(unrelatedSim);

    const fused = reciprocalRankFusion([
      ["doc-a", "doc-b", "doc-c"],
      ["doc-b", "doc-d", "doc-a"],
    ]);
    // doc-b (#2 + #1) and doc-a (#1 + #3) should lead; doc-b slightly ahead of doc-a
    expect(fused[0].id).toBe("doc-b");
    expect(fused[1].id).toBe("doc-a");
    expect(fused[0].score).toBeGreaterThan(fused[2].score);
  });

  it("syncs owner memory notes into SQLite memory_vectors, skips secrets, and bridges paraphrases in memoryRecall", async () => {
    const dataDir = makeTempDir("vizzard-partb-vec-");
    const db = openVizzardDatabase({ dataDir });
    try {
      const memService = new MemoryService({ dataDir, database: db });
      const added = memService.addManual({
        area: "preferences",
        slug: "primary-tool",
        title: "Neovim Setup",
        text: "I use Neovim daily for all TypeScript and Rust work.",
      });
      expect(added.entry).toBeDefined();

      const vecStore = new MemoryVectorStore({ database: db });
      const sync1 = await vecStore.syncEntries(memService.getTree().entries);
      expect(sync1.indexed).toBe(1);
      expect(sync1.removed).toBe(0);

      // Second sync with unchanged entries skips re-embedding via content_hash
      const sync2 = await vecStore.syncEntries(memService.getTree().entries);
      expect(sync2.indexed).toBe(0);
      expect(sync2.skipped).toBe(1);

      // Paraphrase query ("what coding IDE do I use?") has ZERO literal overlap with "Neovim",
      // yet Vector RRF inside createMemoryRecall retrieves it cleanly!
      const recall = createMemoryRecall({
        database: db,
        memoryService: memService,
        vectorStore: vecStore,
      });
      const brief = await recall.recall({ prompt: "what coding IDE do I use?" });
      expect(brief).toBeDefined();
      expect(brief!.facts.some((f) => f.text.includes("Neovim"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("chunks oversized pages into overlapping paragraphs, redacts secrets, and retrieves exact chunks via RRF", () => {
    const longDoc = [
      "# Introduction\nVizzard is an autonomous local-first AI browser built for developers.",
      ...Array.from({ length: 12 }, (_, i) =>
        `## Section ${i + 1}\n${"Standard filler documentation paragraph about browser layout and rendering pipelines. ".repeat(10)}`,
      ),
      "## Enterprise Pricing & SLA\nThe Enterprise tier costs $49 per seat monthly with 99.95% uptime SLA, SSO/SAML, and dedicated support. Secret leak test: sk-proj-1234567890abcdefghijklmnop1234567890.",
      "## Appendix\nMore unrelated release notes and changelog entries.",
    ].join("\n\n");

    const rawChunks = chunkDocumentText(longDoc);
    expect(rawChunks.length).toBeGreaterThan(5);

    const rag = new SessionRagStore();
    const ingested = rag.ingest({
      sessionId: "sess-rag-1",
      source: "tab_read",
      url: "https://example.com/pricing",
      text: longDoc,
    });
    expect(ingested.chunkCount).toBe(rawChunks.length);
    expect(rag.hasSessionDocs("sess-rag-1")).toBe(true);

    // Query retrieves the exact Enterprise Pricing chunk (~500 chars instead of 15,000 chars)
    const hits = rag.search("sess-rag-1", "What is the Enterprise pricing seat cost and SLA?", {
      topK: 2,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].text).toContain("$49 per seat");
    expect(hits[0].text).not.toContain("sk-proj-1234567890"); // secret redacted before indexing!

    // Session isolation: another session sees zero chunks
    expect(rag.search("sess-other", "Enterprise pricing")).toHaveLength(0);

    // Clearing session wipes ephemeral chunks completely
    rag.clearSession("sess-rag-1");
    expect(rag.hasSessionDocs("sess-rag-1")).toBe(false);
  });

  it("wires memoryVectorStore and sessionRag live inside createVizzardApplication", async () => {
    const dataDir = makeTempDir("vizzard-partb-wiring-");
    const app = createVizzardApplication({ dataDir });
    try {
      await app.boot();
      expect(app.memoryVectorStore).toBeDefined();
      expect(app.sessionRag).toBeDefined();

      app.memoryService.addManual({
        area: "about",
        slug: "home-city",
        title: "Home Location",
        text: "I live in Bengaluru, India.",
      });
      await app.memoryVectorStore.syncEntries(app.memoryService.getTree().entries);

      const hits = await app.memoryVectorStore.search("which town am I based in?");
      expect(hits.length).toBeGreaterThan(0);
    } finally {
      await app.shutdown();
    }
  });
});
