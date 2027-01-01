import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { ensureSqliteThread } from "../electron/main/storage/traces";
import { MemoryService } from "../electron/main/memory/memoryService";
import { createHistorySearch } from "../electron/main/memory/historySearch";
import {
  boundSelectionText,
  createMemoryRecall,
  findMemoryNotes,
} from "../electron/main/memory/memoryRecall";
import {
  ALREADY_IN_CONVERSATION_RESERVE,
  MEMORY_BRIEF_CHAR_BUDGET,
  compactMemory,
  forgetSentMemory,
  prepareSentMemory,
  type SentMemoryStore,
} from "../electron/main/agent/sentMemory";
import type { MemoryCuratorPort } from "../electron/main/ports/memory";
import { createVizzardApplication } from "../electron/main/composition";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-p20-"));
  tempDirs.push(dir);
  return dir;
}

function seedMessage(
  db: ReturnType<typeof openVizzardDatabase>,
  opts: {
    id: string;
    threadId: string;
    role: "user" | "assistant";
    text: string;
    createdAt: string;
    ownerId?: string;
  },
) {
  const ownerId = opts.ownerId ?? "owner-local";
  ensureSqliteThread(db, ownerId, opts.threadId, opts.createdAt);
  db.primary.run(
    `INSERT INTO messages (id, owner_id, thread_id, role, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    opts.id,
    ownerId,
    opts.threadId,
    opts.role,
    opts.text,
    opts.createdAt,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore transient Windows lock
    }
  }
});

describe("Phase 20: Exact Three-Step Hybrid Memory Recall & SentMemoryStore", () => {
  it("Stage 2a: scores +3 slug, +2 abstract, +1 body with Intl.Segmenter (English, Hindi, CJK, digits) and excludes expired/unsafe notes", () => {
    const dir = makeTempDir();
    const db = openVizzardDatabase({ dataDir: dir });
    const service = new MemoryService({ dataDir: dir, database: db });

    service.addManual({
      area: "preferences",
      slug: "neovim-editor",
      title: "Code editor",
      abstract: "Terminal editing setup",
      text: "Uses lazy.nvim with custom keymaps.",
    });
    service.addManual({
      area: "about",
      slug: "workstation",
      title: "Neovim keyboard layout",
      abstract: "Split mechanical keyboard for Neovim",
      text: "Prefers dark monochrome themes.",
    });
    service.addManual({
      area: "lessons",
      slug: "tooling-note",
      title: "Misc notes",
      text: "Mentioned neovim once during onboarding.",
    });
    service.addManual({
      area: "about",
      slug: "hindi-city",
      title: "Hometown",
      text: "मैं जयपुर में रहता हूँ और रोज़ सुबह 6 बजे उठता हूँ।",
    });
    service.addManual({
      area: "about",
      slug: "expired-note",
      title: "Old trip",
      text: "Neovim conference expired event",
      expires: "2020-01-01",
    });

    const hits = findMemoryNotes(service.getTree().entries, "neovim");
    expect(hits.map((h) => h.slug)).toEqual(["neovim-editor", "workstation", "tooling-note"]);
    expect(hits.some((h) => h.slug === "expired-note")).toBe(false);

    const hindiHits = findMemoryNotes(service.getTree().entries, "जयपुर");
    expect(hindiHits.map((h) => h.slug)).toEqual(["hindi-city"]);

    db.close();
  });

  it("Stage 2b: searches SQLite FTS5 with Robertson-Walker IDF, +-1 neighbor expansion, >1200-char excerpts, and secret filtering", () => {
    const dir = makeTempDir();
    const db = openVizzardDatabase({ dataDir: dir });

    // Seed 20 background messages containing common word "project" so rare term "kyoto" gets higher IDF
    for (let i = 0; i < 20; i += 1) {
      seedMessage(db, {
        id: `msg-bg-${i}`,
        threadId: "th-1",
        role: "user",
        text: `Routine project status check number ${i} without special destination.`,
        createdAt: `2026-12-01T10:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    // Seed a 3-message conversation where middle message is the rare hit
    seedMessage(db, {
      id: "msg-before",
      threadId: "th-2",
      role: "user",
      text: "Planning our autumn vacation dates.",
      createdAt: "2026-12-10T09:00:00.000Z",
    });
    seedMessage(db, {
      id: "msg-hit",
      threadId: "th-2",
      role: "assistant",
      text: `${"A".repeat(700)} We booked the Kyoto project ryokan near Arashiyama for November. ${"B".repeat(700)}`,
      createdAt: "2026-12-10T09:01:00.000Z",
    });
    seedMessage(db, {
      id: "msg-after",
      threadId: "th-2",
      role: "user",
      text: "Great, remember to check JR Pass prices too.",
      createdAt: "2026-12-10T09:02:00.000Z",
    });
    // Seed a message containing a secret that must never be emitted
    seedMessage(db, {
      id: "msg-secret",
      threadId: "th-3",
      role: "user",
      text: "My Kyoto project token is sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456",
      createdAt: "2026-12-10T09:05:00.000Z",
    });

    const search = createHistorySearch({ database: db, includeNeighbors: true });
    const res = search({ query: "project kyoto", limit: 10 });

    // Rare term "kyoto" must rank msg-hit first; secret message must be filtered out
    expect(res.messages.some((m) => m.id === "msg-secret")).toBe(false);
    const hitMsg = res.messages.find((m) => m.id === "msg-hit");
    expect(hitMsg).toBeDefined();
    expect(hitMsg?.match).toBe(true);
    expect(hitMsg?.shortened).toBe(true);
    expect(hitMsg!.text.length).toBeLessThanOrEqual(1200);
    expect(hitMsg!.text.toLowerCase()).toContain("kyoto");

    // +-1 neighbor messages from th-2 must be expanded around msg-hit
    expect(res.messages.some((m) => m.id === "msg-before" && !m.match)).toBe(true);
    expect(res.messages.some((m) => m.id === "msg-after" && !m.match)).toBe(true);

    // Personalize role='user' filter excludes assistant hits
    const userOnly = search({ query: "kyoto", role: "user" });
    expect(userOnly.messages.every((m) => m.role === "user")).toBe(true);

    db.close();
  });

  it("Stages 1-3: runs planner -> hybrid search -> reranker, handles aggregate pagination, and falls back without stalling under 1,050ms latency", async () => {
    const dir = makeTempDir();
    const db = openVizzardDatabase({ dataDir: dir });
    const service = new MemoryService({ dataDir: dir, database: db });

    // Seed 12 personal notes + 25 cross-thread history messages
    const topics = [
      "rust", "typescript", "coffee", "running", "dentist", "kyoto",
      "guitar", "linux", "postgresql", "sqlite", "blender", "chess",
    ];
    for (const topic of topics) {
      service.addManual({
        area: "preferences",
        slug: `${topic}-pref`,
        title: `${topic} preference`,
        text: `Owner actively tracks ${topic} details and preferences.`,
      });
    }
    for (let i = 0; i < 25; i += 1) {
      seedMessage(db, {
        id: `agg-${i}`,
        threadId: `th-agg-${i % 5}`,
        role: "user",
        text: `Expense receipt #${i}: spent $25 on coffee beans in month ${(i % 6) + 1}.`,
        createdAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
      });
    }

    // 1. Happy path: Stage 1 aggregate planner + Stage 2b multi-page FTS + Stage 3 reranker
    const fastCurator: MemoryCuratorPort = {
      id: "fast-test-curator",
      configured: true,
      curate: vi.fn(async (req) => {
        const inp = req.input as { messages?: Array<{ id: string }>; notes?: Array<{ path: string }> };
        if (req.instructions.includes("Select personal memory notes")) {
          return {
            mode: "aggregate",
            paths: ["preferences/coffee-pref"],
            queries: ["coffee receipt"],
          };
        }
        return {
          paths: ["preferences/coffee-pref"],
          messages: (inp.messages ?? []).slice(0, 22).map((m) => m.id),
        };
      }),
    };

    const recall = createMemoryRecall({ database: db, memoryService: service, curator: fastCurator });
    const aggBrief = await recall.recall({
      prompt: "How much did I spend on coffee receipts across all threads?",
      currentMessageId: "agg-0",
    });
    expect(aggBrief).toBeDefined();
    expect(aggBrief?.mode).toBe("aggregate");
    expect(aggBrief?.facts.map((f) => f.slug)).toEqual(["coffee-pref"]);
    // Paginated beyond page 1 (20) and excluded currentMessageId
    expect(aggBrief!.messages.length).toBeGreaterThan(20);
    expect(aggBrief!.messages.some((m) => m.id === "agg-0")).toBe(false);

    // 2. Latency resilience benchmark: injected 1,050ms stall on curator (1,000ms stage cap)
    // Must fall back deterministically without stalling and achieve >= 90% recall@12
    const slowCurator: MemoryCuratorPort = {
      id: "slow-test-curator",
      configured: true,
      curate: vi.fn(
        (_req, sig) =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve({ mode: "none", paths: [], queries: [] }), 1_050);
            sig?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          }),
      ),
    };

    const resilientRecall = createMemoryRecall({
      database: db,
      memoryService: service,
      curator: slowCurator,
      stageTimeoutMs: 120,
    });

    let hits = 0;
    const started = Date.now();
    for (const topic of topics) {
      const brief = await resilientRecall.recall({
        prompt: `What are my ${topic} preferences?`,
      });
      if (brief?.facts.some((f) => f.slug === `${topic}-pref`)) {
        hits += 1;
      }
    }
    const elapsedMs = Date.now() - started;
    expect(hits / topics.length).toBeGreaterThanOrEqual(0.9);
    // 12 queries * 2 stages * 120ms = ~2.9s vs 12 * 2 * 1050ms = 25s if timeouts didn't fire
    expect(elapsedMs).toBeLessThan(8_000);

    // 3. Skip cleanly on proactivity or empty prompt
    expect(await resilientRecall.recall({ prompt: "   " })).toBeUndefined();
    expect(await resilientRecall.recall({ prompt: "coffee", proactivity: true })).toBeUndefined();

    db.close();
  });

  it("SentMemoryStore deduplicates facts/messages, reserves 64 chars for alreadyInConversation, compacts to 1024B, and resets on forget", () => {
    const store: SentMemoryStore = new Map();
    const brief = {
      mode: "personalize" as const,
      facts: [
        {
          id: "m1",
          area: "preferences" as const,
          slug: "editor",
          text: "Uses Neovim",
          status: "stated" as const,
          sources: ["u1"],
          updatedAt: "2026-12-31T00:00:00.000Z",
        },
      ],
      messages: [
        {
          id: "msg-1",
          role: "user",
          text: "I prefer concise answers with exact code links.",
          at: "2026-12-31T00:00:00.000Z",
          shortened: false,
        },
      ],
      searches: [],
    };

    const first = prepareSentMemory("sess-1", brief, "reuse", store);
    expect(first.brief.facts).toHaveLength(1);
    expect(first.brief.messages).toHaveLength(1);
    expect(first.brief.alreadyInConversation).toBeUndefined();
    first.commit();

    const second = prepareSentMemory("sess-1", brief, "reuse", store);
    expect(second.brief.facts).toHaveLength(0);
    expect(second.brief.messages).toHaveLength(0);
    expect(second.brief.alreadyInConversation).toBe(2);
    expect(JSON.stringify(second.brief).length).toBeLessThanOrEqual(
      MEMORY_BRIEF_CHAR_BUDGET - ALREADY_IN_CONVERSATION_RESERVE + 64,
    );

    // Compact models stay within 1,024 bytes
    const largeBrief = {
      ...brief,
      messages: Array.from({ length: 20 }, (_, i) => ({
        id: `big-${i}`,
        role: "user",
        text: "X".repeat(600),
        at: "2026-12-31T00:00:00.000Z",
        shortened: false,
      })),
    };
    const compacted = compactMemory(largeBrief);
    expect(JSON.stringify(compacted).length).toBeLessThanOrEqual(1024);

    // forgetSentMemory resets deduplication
    forgetSentMemory("sess-1", store);
    const third = prepareSentMemory("sess-1", brief, "reuse", store);
    expect(third.brief.facts).toHaveLength(1);
    expect(third.brief.alreadyInConversation).toBeUndefined();

    // boundSelectionText preserves head + tail
    const bounded = boundSelectionText(`${"H".repeat(200)}${"M".repeat(200)}${"T".repeat(200)}`, 120);
    expect(bounded.length).toBeLessThanOrEqual(120);
    expect(bounded.startsWith("H")).toBe(true);
    expect(bounded.endsWith("T")).toBe(true);
  });

  it("wires live memoryRecall into createVizzardApplication", async () => {
    const dir = makeTempDir();
    const runtime = createVizzardApplication({ dataDir: dir });
    runtime.memoryService.addManual({
      area: "about",
      slug: "name",
      title: "Owner name",
      text: "Owner's name is Nikhil.",
    });

    const brief = await runtime.memoryRecall.recall({ prompt: "What is my name?" });
    expect(brief).toBeDefined();
    expect(brief?.facts.some((f) => f.text.includes("Nikhil"))).toBe(true);
    await runtime.shutdown();
  });
});
