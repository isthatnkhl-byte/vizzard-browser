import crypto from "node:crypto";
import type { MemoryArea, MemoryBrief, MemoryCuratorPort, MemoryStatus } from "../ports/memory";
import type { VizzardDatabasePort } from "../ports/storage";
import { runReflectBatch, runRememberFromOwnerMessage, type LearningRunResult } from "./memoryLearning";
import { repairMemoryTree, type MemoryLintReport } from "./memoryLint";
import { applyMemoryOps, foldQuote, type MemoryOp } from "./memoryOps";
import {
  MEMORY_MAX_BYTES,
  MEMORY_MAX_QUOTE_CHARS,
  MEMORY_NOTE_MAX_CHARS,
  archiveTreeEntry,
  cloneMemoryTree,
  createEmptyMemoryTree,
  enforceMemoryBudget,
  liveEntriesByteSize,
  loadMemoryTreeFromDb,
  parseMemoryMarkdown,
  persistMemoryTreeToDb,
  renderMemoryMarkdown,
  toMemoryNote,
  toSlug,
  treeByteSize,
  unsafeMemoryText,
  writeMemoryMarkdownFile,
  type MemoryTree,
  type MemoryTreeEntry,
} from "./memoryTree";

export interface MemorySkillView {
  name: string;
  description: string;
  source: "builtin" | "workflow";
}

export interface MemoryStatePayload {
  entries: MemoryTreeEntry[];
  archive: MemoryTreeEntry[];
  byteSize: number;
  liveByteSize: number;
  maxBytes: number;
  curatorConfigured: boolean;
  lastLintReport?: MemoryLintReport;
}

const DEFAULT_OWNER_ID = "owner-local";

function tokenizeQuery(query: string): string[] {
  const words = foldQuote(query)
    .split(/[^a-z0-9]+/i)
    .filter((w) => w.length > 1);
  return [...new Set(words)].slice(0, 12);
}

export class MemoryService {
  private readonly database?: VizzardDatabasePort;
  private readonly dataDir: string;
  private readonly ownerId: string;
  private readonly ephemeral: boolean;
  private readonly curator?: MemoryCuratorPort;
  private readonly onChanged?: (state: MemoryStatePayload) => void;
  private tree: MemoryTree;
  private reflectTimer: ReturnType<typeof setInterval> | null = null;
  private lastReflectHourKey = "";
  private lastLintReport?: MemoryLintReport;

  constructor(opts: {
    dataDir: string;
    database?: VizzardDatabasePort;
    ownerId?: string;
    ephemeral?: boolean;
    curator?: MemoryCuratorPort;
    onChanged?: (state: MemoryStatePayload) => void;
  }) {
    this.dataDir = opts.dataDir;
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? DEFAULT_OWNER_ID;
    this.ephemeral = Boolean(opts.ephemeral);
    this.curator = opts.curator;
    this.onChanged = opts.onChanged;
    this.tree =
      this.database && !this.ephemeral
        ? loadMemoryTreeFromDb(this.database, this.ownerId)
        : createEmptyMemoryTree();
  }

  private commit(nextTree: MemoryTree): void {
    enforceMemoryBudget(nextTree);
    if (this.database && !this.ephemeral) {
      persistMemoryTreeToDb(this.database, this.ownerId, nextTree);
      try {
        writeMemoryMarkdownFile(this.dataDir, nextTree);
      } catch {
        // Non-fatal markdown sync failure; SQLite remains authoritative.
      }
    }
    this.tree = nextTree;
    this.onChanged?.(this.getState());
  }

  getState(): MemoryStatePayload {
    return {
      entries: this.tree.entries.map((e) => ({ ...e, sources: [...e.sources] })),
      archive: this.tree.archive.map((e) => ({ ...e, sources: [...e.sources] })),
      byteSize: treeByteSize(this.tree),
      liveByteSize: liveEntriesByteSize(this.tree),
      maxBytes: MEMORY_MAX_BYTES,
      curatorConfigured: Boolean(this.curator?.configured),
      ...(this.lastLintReport ? { lastLintReport: { ...this.lastLintReport } } : {}),
    };
  }

  addManual(input: {
    area: MemoryArea;
    slug?: string;
    title?: string;
    abstract?: string;
    text: string;
    status?: MemoryStatus;
    expires?: string;
    quote?: string;
  }): { entry?: MemoryTreeEntry; error?: string } {
    if (this.ephemeral) return { error: "Memory cannot be modified in Incognito." };
    const cleanText = (input.text || "").trim().slice(0, MEMORY_NOTE_MAX_CHARS);
    const slug = toSlug(input.slug || input.title || cleanText.slice(0, 32), "note");
    if (!cleanText) return { error: "Memory text cannot be empty." };
    if (unsafeMemoryText(cleanText, input.title, input.abstract, input.quote)) {
      return { error: "Refused to store potential secret, token, credential, or card number in memory." };
    }
    const op: MemoryOp = {
      kind: "add",
      area: input.area,
      slug,
      title: (input.title?.trim() || slug).slice(0, 120),
      ...(input.abstract?.trim() ? { abstract: input.abstract.trim().slice(0, 120) } : {}),
      text: cleanText,
      status: input.status ?? "stated",
      origin: "stated",
      sources: ["owner-manual"],
      ...(input.quote?.trim() ? { quote: input.quote.trim().slice(0, MEMORY_MAX_QUOTE_CHARS) } : {}),
      ...(input.expires && /^\d{4}-\d{2}-\d{2}$/.test(input.expires) ? { expires: input.expires } : {}),
    };
    const res = applyMemoryOps(this.tree, [op], {
      messageTextById: new Map(),
      explicitOwnerRequest: true,
    });
    if (res.rejected.length > 0) {
      return { error: res.rejected[0]!.detail };
    }
    this.commit(res.tree);
    return { entry: res.added[0] ?? res.updated[0] };
  }

  updateEntry(
    id: string,
    patch: { title?: string; abstract?: string; text?: string; area?: MemoryArea; expires?: string | null },
  ): { entry?: MemoryTreeEntry; error?: string } {
    if (this.ephemeral) return { error: "Memory cannot be modified in Incognito." };
    const next = cloneMemoryTree(this.tree);
    const found = next.entries.find((e) => e.id === id);
    if (!found) return { error: "Memory entry not found." };
    const nextText = patch.text !== undefined ? patch.text.trim().slice(0, MEMORY_NOTE_MAX_CHARS) : found.text;
    const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 120) : found.title;
    const nextAbstract =
      patch.abstract !== undefined ? patch.abstract.trim().slice(0, 120) || undefined : found.abstract;
    if (!nextText) return { error: "Memory text cannot be empty." };
    if (unsafeMemoryText(nextText, nextTitle, nextAbstract)) {
      return { error: "Refused to store potential secret, token, credential, or card number in memory." };
    }
    const nowIso = new Date().toISOString();
    found.text = nextText;
    found.title = nextTitle || found.slug;
    if (nextAbstract) found.abstract = nextAbstract;
    else delete found.abstract;
    if (patch.area) found.area = patch.area;
    if (patch.expires === null) delete found.expires;
    else if (patch.expires && /^\d{4}-\d{2}-\d{2}$/.test(patch.expires)) found.expires = patch.expires;
    found.origin = "edited";
    found.status = "stated";
    found.editedAt = nowIso;
    found.updatedAt = nowIso;
    this.commit(next);
    return { entry: found };
  }

  confirmEntry(id: string): { entry?: MemoryTreeEntry; error?: string } {
    if (this.ephemeral) return { error: "Memory cannot be modified in Incognito." };
    const next = cloneMemoryTree(this.tree);
    const found = next.entries.find((e) => e.id === id);
    if (!found) return { error: "Memory entry not found." };
    const nowIso = new Date().toISOString();
    found.status = "stated";
    found.origin = "stated";
    found.updatedAt = nowIso;
    this.commit(next);
    return { entry: found };
  }

  archiveEntry(id: string, reason: "manual" | "forgotten" = "manual"): boolean {
    if (this.ephemeral) return false;
    const next = cloneMemoryTree(this.tree);
    const found = next.entries.find((e) => e.id === id);
    if (!found) return false;
    archiveTreeEntry(next, found, reason, new Date().toISOString());
    this.commit(next);
    return true;
  }

  restoreEntry(id: string): boolean {
    if (this.ephemeral) return false;
    const next = cloneMemoryTree(this.tree);
    const found = next.archive.find((e) => e.id === id);
    if (!found) return false;
    if (unsafeMemoryText(found.text, found.title, found.abstract, found.quote)) return false;
    next.archive = next.archive.filter((e) => e.id !== id);
    let slug = found.slug;
    if (next.entries.some((e) => e.area === found.area && e.slug === slug)) {
      let suffix = 2;
      while (next.entries.some((e) => e.area === found.area && e.slug === `${found.slug.slice(0, 42)}-${suffix}`)) {
        suffix += 1;
      }
      slug = `${found.slug.slice(0, 42)}-${suffix}`;
    }
    const restored: MemoryTreeEntry = {
      ...found,
      slug,
      updatedAt: new Date().toISOString(),
    };
    delete restored.archivedAt;
    delete restored.archiveReason;
    delete restored.supersededBy;
    next.entries.push(restored);
    this.commit(next);
    return true;
  }

  deleteEntry(id: string): boolean {
    if (this.ephemeral) return false;
    const next = cloneMemoryTree(this.tree);
    const prevLen = next.entries.length + next.archive.length;
    next.entries = next.entries.filter((e) => e.id !== id);
    next.archive = next.archive.filter((e) => e.id !== id);
    if (next.entries.length + next.archive.length === prevLen) return false;
    this.commit(next);
    return true;
  }

  runLint(now = new Date()): MemoryLintReport {
    if (this.ephemeral) {
      return { expiredCount: 0, staleCount: 0, duplicateCount: 0, totalChanges: 0, archivedIds: [] };
    }
    const { tree: repaired, report } = repairMemoryTree(this.tree, now);
    this.lastLintReport = report;
    if (report.totalChanges > 0) {
      this.commit(repaired);
    } else {
      this.onChanged?.(this.getState());
    }
    return report;
  }

  exportMarkdown(): string {
    if (this.ephemeral) return "# Vizzard Memory\n\n_(disabled in Incognito)_\n";
    return renderMemoryMarkdown(this.tree);
  }

  importMarkdown(markdown: string): { added: number; skipped: number } {
    if (this.ephemeral) {
      throw new Error("Memory cannot be imported in Incognito.");
    }
    const parsed = parseMemoryMarkdown(markdown);
    const next = cloneMemoryTree(this.tree);
    let added = 0;
    let skipped = 0;
    for (const item of parsed) {
      const exists = next.entries.some((e) => e.area === item.area && e.slug === item.slug);
      if (exists) {
        skipped += 1;
        continue;
      }
      next.entries.push({ ...item, id: `mem-${crypto.randomUUID().slice(0, 12)}` });
      added += 1;
    }
    if (added > 0) this.commit(next);
    return { added, skipped };
  }

  async reflectNow(signal?: AbortSignal): Promise<LearningRunResult> {
    if (this.ephemeral || !this.database) {
      return {
        processedMessages: 0,
        tree: this.tree,
        added: [],
        updated: [],
        archived: [],
        rejected: [],
        skippedReason: this.ephemeral ? "incognito" : "no_database",
      };
    }
    const res = await runReflectBatch({
      db: this.database,
      ownerId: this.ownerId,
      tree: this.tree,
      curator: this.curator,
      signal,
    });
    if (res.added.length > 0 || res.updated.length > 0 || res.archived.length > 0) {
      this.commit(res.tree);
    }
    return res;
  }

  async rememberFromOwnerMessage(
    messageId: string,
    messageText: string,
    signal?: AbortSignal,
  ): Promise<LearningRunResult> {
    if (this.ephemeral || !this.database) {
      return {
        processedMessages: 0,
        tree: this.tree,
        added: [],
        updated: [],
        archived: [],
        rejected: [],
        skippedReason: this.ephemeral ? "incognito" : "no_database",
      };
    }
    const res = await runRememberFromOwnerMessage({
      db: this.database,
      ownerId: this.ownerId,
      tree: this.tree,
      curator: this.curator,
      messageId,
      messageText,
      signal,
    });
    if (res.added.length > 0 || res.updated.length > 0 || res.archived.length > 0) {
      this.commit(res.tree);
    }
    return res;
  }

  /**
   * Lightweight Phase 19 deterministic recall (`+3` slug, `+2` abstract/title, `+1` body).
   * Phase 20 layers the 1s LLM planner, FTS5 Robertson-Walker IDF history search, and reranker on top.
   */
  recallSimple(prompt: string, limit = 10): MemoryBrief | null {
    if (this.ephemeral || this.tree.entries.length === 0) return null;
    const today = new Date().toISOString().slice(0, 10);
    const active = this.tree.entries.filter(
      (e) => (!e.expires || e.expires >= today) && !unsafeMemoryText(e.text, e.title, e.abstract),
    );
    if (active.length === 0) return null;
    const tokens = tokenizeQuery(prompt);
    const scored = active.map((entry) => {
      if (tokens.length === 0) {
        return { entry, score: entry.origin === "stated" || entry.origin === "edited" ? 1 : 0 };
      }
      const slugFold = foldQuote(entry.slug);
      const absFold = foldQuote(`${entry.title} ${entry.abstract ?? ""}`);
      const bodyFold = foldQuote(entry.text);
      let score = 0;
      for (const tok of tokens) {
        if (slugFold.includes(tok)) score += 3;
        if (absFold.includes(tok)) score += 2;
        if (bodyFold.includes(tok)) score += 1;
      }
      return { entry, score };
    });

    const hits = scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt))
      .slice(0, limit)
      .map((s) => toMemoryNote(s.entry));

    if (hits.length === 0) return null;
    return {
      mode: "personalize",
      facts: hits,
      messages: [],
      searches: [],
    };
  }

  /**
   * Starts the hourly UTC `'7 * * * *'` check timer for background `reflect()` and lint.
   */
  startReflectSchedule(): void {
    if (this.ephemeral || this.reflectTimer) return;
    this.reflectTimer = setInterval(() => {
      const now = new Date();
      if (now.getUTCMinutes() !== 7) return;
      const hourKey = now.toISOString().slice(0, 13);
      if (hourKey === this.lastReflectHourKey) return;
      this.lastReflectHourKey = hourKey;
      try {
        this.runLint(now);
      } catch {
        // Non-fatal scheduled lint failure
      }
      if (this.curator?.configured) {
        void this.reflectNow().catch(() => {});
      }
    }, 30_000);
    this.reflectTimer.unref?.();
  }

  stopReflectSchedule(): void {
    if (this.reflectTimer) {
      clearInterval(this.reflectTimer);
      this.reflectTimer = null;
    }
  }
}
