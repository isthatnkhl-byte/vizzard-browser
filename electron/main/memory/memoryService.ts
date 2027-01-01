import crypto from "node:crypto";
import type { MemoryArea, MemoryBrief, MemoryCuratorPort, MemoryStatus } from "../ports/memory";
import type { VizzardDatabasePort } from "../ports/storage";
import { searchMemoryFts } from "../storage/fts";
import { runReflectBatch, runRememberFromOwnerMessage, type LearningRunResult } from "./memoryLearning";
import { repairMemoryTree, type MemoryLintReport } from "./memoryLint";
import { applyMemoryOps, foldQuote, verifyVerbatimQuote, type MemoryOp } from "./memoryOps";
import {
  MEMORY_AREAS,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_QUOTE_CHARS,
  MEMORY_NOTE_MAX_CHARS,
  archiveTreeEntry,
  cloneMemoryTree,
  createEmptyMemoryTree,
  enforceMemoryBudget,
  entryPath,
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

const MEMORY_QUERY_STOPWORDS = new Set([
  // English conversational / function words
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "doing", "done", "for", "from", "get",
  "got", "had", "has", "have", "having", "he", "her", "here", "hers", "hey",
  "hi", "hello", "him", "his", "how", "i", "if", "in", "into", "is", "it",
  "its", "just", "let", "me", "might", "more", "most", "must", "my", "myself",
  "no", "nor", "not", "now", "of", "off", "ok", "okay", "on", "once", "only",
  "or", "other", "our", "ours", "out", "over", "own", "please", "s", "same",
  "shall", "she", "should", "so", "some", "such", "t", "tell", "than", "thank",
  "thanks", "that", "the", "their", "theirs", "them", "then", "there", "these",
  "they", "this", "those", "through", "to", "today", "tomorrow", "too", "under",
  "until", "up", "us", "ve", "very", "was", "we", "were", "what", "when",
  "where", "which", "while", "who", "whom", "why", "will", "with", "would",
  "yesterday", "yet", "you", "your", "yours",
  // Hindi Devanagari conversational / function words
  "क्या", "है", "हैं", "हो", "था", "थी", "थे", "का", "की", "के", "को", "में",
  "से", "सा", "सी", "पर", "और", "या", "यह", "वह", "मैं", "हम", "तुम", "आप",
  "मेरा", "मेरी", "मेरे", "मुझे", "मुझको", "हमारा", "हमारी", "हमारे", "आपका",
  "आपकी", "आपके", "कौन", "कहाँ", "कहां", "कब", "कैसे", "कैसा", "कैसी", "क्यों",
  "कि", "तो", "भी", "ही", "ने", "कर", "रहा", "रही", "रहे", "बताओ", "बताइए",
  "नमस्ते", "नमस्कार", "जी",
]);

function extractUnicodeWords(text: string): string[] {
  const matches = foldQuote(text).match(/[\p{L}\p{M}\p{N}_]+/gu);
  return matches ? matches : [];
}

export function tokenizeMemoryQuery(query: string): string[] {
  const rawWords = extractUnicodeWords(query);
  const filtered = rawWords.filter((w) => {
    if (MEMORY_QUERY_STOPWORDS.has(w)) return false;
    const isAscii = /^[\x00-\x7f]+$/.test(w);
    return isAscii ? w.length >= 2 : [...w].length >= 1;
  });
  return [...new Set(filtered)].slice(0, 12);
}

function wordMatchesToken(word: string, token: string): boolean {
  if (word === token) return true;
  if (token.length >= 3 && word.startsWith(token)) return true;
  if (word.length >= 4 && token.startsWith(word)) return true;
  return false;
}

export class MemoryService {
  private readonly database?: VizzardDatabasePort;
  private readonly dataDir: string;
  private readonly ownerId: string;
  private readonly ephemeral: boolean;
  private readonly curator?: MemoryCuratorPort;
  private readonly onChanged?: (state: MemoryStatePayload) => void;
  private readonly subscribers = new Set<(state: MemoryStatePayload) => void>();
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
    const snap = this.getState();
    this.onChanged?.(snap);
    for (const sub of this.subscribers) {
      try {
        sub(snap);
      } catch {
        // Ignore subscriber callback errors
      }
    }
  }

  subscribe(listener: (state: MemoryStatePayload) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  isEphemeral(): boolean {
    return this.ephemeral;
  }

  getTree(): MemoryTree {
    return this.tree;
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
    if (patch.area && patch.area !== found.area) {
      found.area = patch.area;
      const slugTaken = next.entries.some(
        (e) => e.id !== found.id && e.area === found.area && e.slug === found.slug,
      );
      if (slugTaken) {
        found.slug = `${found.slug}-${found.id.slice(-4)}`;
      }
    }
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
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(`${item.title}${item.text}${item.abstract ?? ""}`)) {
        skipped += 1;
        continue;
      }
      if (unsafeMemoryText(item.text, item.title, item.abstract)) {
        skipped += 1;
        continue;
      }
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
      getTree: () => this.tree,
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
      getTree: () => this.tree,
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
   * Formats a compact live memory directory index for Layer 2 owner context.
   */
  formatOwnerContextIndex(maxChars = 2400): string {
    if (this.ephemeral || this.tree.entries.length === 0) return "";
    const today = new Date().toISOString().slice(0, 10);
    const active = this.tree.entries.filter(
      (e) => (!e.expires || e.expires >= today) && !unsafeMemoryText(e.text, e.title, e.abstract),
    );
    if (active.length === 0) return "";
    const lines: string[] = [];
    let used = 0;
    for (const entry of active) {
      const summary = (entry.abstract || entry.title || entry.slug).replace(/\s+/g, " ").trim().slice(0, 100);
      const line = `- ${entry.area}/${entry.slug} [${entry.status}]: ${summary}`;
      if (used + line.length + 1 > maxChars) {
        lines.push(`- ... (${active.length - lines.length} more saved notes; query with memory_search)`);
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join("\n");
  }

  /**
   * Searches non-archived owner memory notes using SQLite `memory_fts` BM25 plus
   * Unicode word/prefix boundary scoring (preventing substring false positives).
   */
  searchEntries(
    query: string,
    opts: { area?: MemoryArea; limit?: number } = {},
  ): Array<{ entry: MemoryTreeEntry; excerpt?: string; score: number }> {
    if (this.ephemeral || this.tree.entries.length === 0) return [];
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)));
    const today = new Date().toISOString().slice(0, 10);
    const active = this.tree.entries.filter(
      (e) =>
        (!opts.area || e.area === opts.area) &&
        (!e.expires || e.expires >= today) &&
        !unsafeMemoryText(e.text, e.title, e.abstract),
    );
    if (active.length === 0) return [];

    const tokens = tokenizeMemoryQuery(query);
    if (tokens.length === 0) return [];

    const ftsBonusById = new Map<string, { bonus: number; excerpt?: string }>();
    if (this.database && !this.database.isClosed()) {
      const ftsQuery = tokens.join(" ");
      try {
        const ftsHits = [
          ...searchMemoryFts(this.database.primary, this.ownerId, ftsQuery, {
            area: opts.area,
            limit: Math.max(limit * 2, 20),
            operator: "OR",
            prefixLastToken: true,
          }),
        ];
        ftsHits.forEach((hit, idx) => {
          const rankBonus = Math.max(2, 8 - Math.min(6, idx));
          ftsBonusById.set(hit.id, { bonus: rankBonus, excerpt: hit.excerpt });
        });
      } catch {
        // Fallback cleanly to in-memory Unicode word/prefix scoring if FTS query fails
      }
    }

    const scored = active.map((entry) => {
      const slugWords = extractUnicodeWords(entry.slug.replace(/-/g, " "));
      const absWords = extractUnicodeWords(`${entry.title} ${entry.abstract ?? ""}`);
      const bodyWords = extractUnicodeWords(entry.text);
      let score = ftsBonusById.get(entry.id)?.bonus ?? 0;
      for (const tok of tokens) {
        if (slugWords.some((w) => wordMatchesToken(w, tok))) score += 3;
        if (absWords.some((w) => wordMatchesToken(w, tok))) score += 2;
        if (bodyWords.some((w) => wordMatchesToken(w, tok))) score += 1;
      }
      return {
        entry,
        excerpt: ftsBonusById.get(entry.id)?.excerpt,
        score,
      };
    });

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt))
      .slice(0, limit);
  }

  /**
   * Saves an explicit owner-requested memory gated by `verifyVerbatimQuote` against the
   * current turn's owner message text (preventing indirect webpage prompt-injection saves).
   */
  saveFromVerifiedOwnerQuote(input: {
    area: MemoryArea;
    slug?: string;
    title?: string;
    abstract?: string;
    text: string;
    quote: string;
    ownerMessageText: string;
    sourceId?: string;
    expires?: string;
    replaces?: string[];
  }): { entry?: MemoryTreeEntry; error?: string } {
    if (this.ephemeral) return { error: "Memory cannot be modified in Incognito." };
    if (!MEMORY_AREAS.includes(input.area)) {
      return { error: `Invalid memory area. Expected one of: ${MEMORY_AREAS.join(", ")}.` };
    }
    const cleanText = (input.text || "").trim().slice(0, MEMORY_NOTE_MAX_CHARS);
    if (!cleanText) return { error: "Memory text cannot be empty." };
    const cleanQuote = (input.quote || "").trim().slice(0, MEMORY_MAX_QUOTE_CHARS);
    if (!cleanQuote) {
      return { error: "memory_save requires a verbatim `quote` from the owner's message." };
    }
    if (!verifyVerbatimQuote(cleanQuote, input.ownerMessageText)) {
      return {
        error:
          "Rejected memory_save: `quote` was not found verbatim in the owner's message. Only facts stated directly by the owner can be saved.",
      };
    }
    if (unsafeMemoryText(cleanText, input.title, input.abstract, cleanQuote)) {
      return { error: "Refused to store potential secret, token, credential, or card number in memory." };
    }
    const slug = toSlug(input.slug || input.title || cleanText.slice(0, 32), "note");
    const sourceId = input.sourceId?.trim() || "owner-turn";
    const op: MemoryOp = {
      kind: "add",
      area: input.area,
      slug,
      title: (input.title?.trim() || slug).slice(0, 120),
      ...(input.abstract?.trim() ? { abstract: input.abstract.trim().slice(0, 120) } : {}),
      text: cleanText,
      status: "stated",
      origin: "stated",
      sources: [sourceId],
      sourceMessageId: sourceId,
      quote: cleanQuote,
      ...(input.expires && /^\d{4}-\d{2}-\d{2}$/.test(input.expires) ? { expires: input.expires } : {}),
      ...(Array.isArray(input.replaces) && input.replaces.length > 0 ? { replaces: input.replaces } : {}),
    };
    const res = applyMemoryOps(this.tree, [op], {
      messageTextById: new Map([[sourceId, input.ownerMessageText]]),
      explicitOwnerRequest: true,
    });
    if (res.rejected.length > 0) {
      return { error: res.rejected[0]!.detail };
    }
    this.commit(res.tree);
    return { entry: res.added[0] ?? res.updated[0] };
  }

  /**
   * Archives a live memory entry by exact ID, `area/slug` path, or unambiguous `slug`.
   */
  forgetByPathOrId(targetRaw: string): { archived?: MemoryTreeEntry; error?: string } {
    if (this.ephemeral) return { error: "Memory cannot be modified in Incognito." };
    const target = (targetRaw || "").trim();
    if (!target) return { error: "Provide a memory `path` (area/slug) or `id` to forget." };
    const lower = target.toLowerCase();
    const byId = this.tree.entries.find((e) => e.id.toLowerCase() === lower);
    const byPath = this.tree.entries.find((e) => entryPath(e).toLowerCase() === lower);
    const bySlugMatches = this.tree.entries.filter((e) => e.slug.toLowerCase() === lower);
    const match =
      byId ??
      byPath ??
      (bySlugMatches.length === 1 ? bySlugMatches[0] : undefined);
    if (!match) {
      if (bySlugMatches.length > 1) {
        return {
          error: `Slug "${target}" exists in multiple areas (${bySlugMatches.map((e) => entryPath(e)).join(", ")}); specify full area/slug.`,
        };
      }
      return { error: `Memory entry "${target}" not found.` };
    }
    const next = cloneMemoryTree(this.tree);
    const found = next.entries.find((e) => e.id === match.id);
    if (!found) return { error: `Memory entry "${target}" not found.` };
    archiveTreeEntry(next, found, "forgotten", new Date().toISOString());
    this.commit(next);
    return { archived: found };
  }

  /**
   * Lightweight Phase 19 deterministic + FTS5 recall (`memory_fts` BM25 + word/prefix scoring).
   * Phase 20 layers the 1s LLM planner, FTS5 Robertson-Walker IDF history search, and reranker on top.
   */
  recallSimple(prompt: string, limit = 10): MemoryBrief | null {
    const results = this.searchEntries(prompt, { limit });
    if (results.length === 0) return null;
    return {
      mode: "personalize",
      facts: results.map((r) => toMemoryNote(r.entry)),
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
