import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import type { MemoryArea, MemoryNote, MemoryStatus } from "../ports/memory";
import type { VizzardDatabasePort } from "../ports/storage";
import { containsSecretOrCard } from "../security/redaction";

export const MEMORY_AREAS = ["about", "preferences", "people", "routines", "lessons"] as const;
export const MEMORY_STATUSES = ["tentative", "observed", "stated"] as const;
export const MEMORY_ORIGINS = ["inferred", "stated", "edited"] as const;

export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];
export type MemoryArchiveReason = "expired" | "stale" | "duplicate" | "replaced" | "forgotten" | "manual";

export const MEMORY_MAX_BYTES = 256 * 1024;
export const MEMORY_NOTE_MAX_CHARS = 4_000;
export const MEMORY_ABSTRACT_MAX_CHARS = 120;
export const MEMORY_SLUG_MAX_CHARS = 48;
export const MEMORY_MAX_SOURCES = 5;
export const MEMORY_MAX_QUOTE_CHARS = 400;
export const MEMORY_MAX_ARCHIVE_KEEP = 500;

export class MemoryBudgetError extends Error {
  readonly statusCode = 400;
  constructor(message = "Live memory entries exceed the 256 KiB budget.") {
    super(message);
    this.name = "MemoryBudgetError";
  }
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_SINGLE_RE = /\p{Cc}/u;
const CONTROL_CHAR_MULTI_RE = /[^\P{Cc}\t\n]/u;

export const memoryFactSchema = z
  .object({
    kind: z.enum(["identity", "preference", "relationship", "routine", "plan", "lesson"]),
    key: z.string().trim().min(1).max(64).optional(),
    value: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export type MemoryFact = z.infer<typeof memoryFactSchema>;

export const memoryAreaSchema = z.enum(MEMORY_AREAS);
export const memoryStatusSchema = z.enum(MEMORY_STATUSES);
export const memoryOriginSchema = z.enum(MEMORY_ORIGINS);
export const memorySlugSchema = z.string().trim().min(1).max(MEMORY_SLUG_MAX_CHARS).regex(SLUG_RE);

export const memoryLineSchema = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !CONTROL_CHAR_SINGLE_RE.test(v), "Control characters are not allowed.");

export const memoryBodySchema = (max = MEMORY_NOTE_MAX_CHARS) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !CONTROL_CHAR_MULTI_RE.test(v), "Control characters are not allowed.");

export interface MemoryTreeEntry {
  id: string;
  area: MemoryArea;
  slug: string;
  title: string;
  abstract?: string;
  text: string;
  status: MemoryStatus;
  origin: MemoryOrigin;
  sources: string[];
  quote?: string;
  fact?: MemoryFact;
  sensitive?: boolean;
  expires?: string;
  createdAt: string;
  updatedAt: string;
  editedAt?: string;
  archivedAt?: string;
  archiveReason?: MemoryArchiveReason;
  supersededBy?: string;
}

export interface MemoryTree {
  version: 2;
  entries: MemoryTreeEntry[];
  archive: MemoryTreeEntry[];
}

export const memoryEntrySchema = z.object({
  id: z.string().trim().min(1).max(128),
  area: memoryAreaSchema,
  slug: memorySlugSchema,
  title: memoryLineSchema(MEMORY_ABSTRACT_MAX_CHARS),
  abstract: memoryLineSchema(MEMORY_ABSTRACT_MAX_CHARS).optional(),
  text: memoryBodySchema(MEMORY_NOTE_MAX_CHARS),
  status: memoryStatusSchema,
  origin: memoryOriginSchema,
  sources: z.array(z.string().trim().min(1).max(128)).max(MEMORY_MAX_SOURCES),
  quote: memoryBodySchema(MEMORY_MAX_QUOTE_CHARS).optional(),
  fact: memoryFactSchema.optional(),
  sensitive: z.boolean().optional(),
  expires: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
  editedAt: z.string().min(1).max(64).optional(),
  archivedAt: z.string().min(1).max(64).optional(),
  archiveReason: z.enum(["expired", "stale", "duplicate", "replaced", "forgotten", "manual"]).optional(),
  supersededBy: z.string().min(1).max(160).optional(),
});

export function createEmptyMemoryTree(): MemoryTree {
  return { version: 2, entries: [], archive: [] };
}

export function entryPath(entry: Pick<MemoryTreeEntry, "area" | "slug">): string {
  return `${entry.area}/${entry.slug}`;
}

export function toSlug(raw: string, fallback = "note"): string {
  const cleaned = (raw || "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MEMORY_SLUG_MAX_CHARS)
    .replace(/-+$/g, "");
  return cleaned && SLUG_RE.test(cleaned) ? cleaned : fallback;
}

/**
 * Scans raw and line-break-unwrapped text for API keys, credentials, login URLs,
 * auth headers, or Luhn-valid payment card numbers so secrets never enter memory.
 */
export function unsafeMemoryText(...texts: Array<string | undefined>): boolean {
  for (const text of texts) {
    if (!text) continue;
    if (containsSecretOrCard(text)) return true;
    const unwrapped = text.replace(/[^\S\n]*\n\s*/g, "");
    if (unwrapped !== text && containsSecretOrCard(unwrapped)) return true;
  }
  return false;
}

const SENSITIVE_TOPIC_PATTERNS: ReadonlyArray<{ topic: string; re: RegExp }> = [
  { topic: "health", re: /\b(?:diagnos(?:is|ed)|disease|disorder|cancer|diabetes|medication|prescription|antidepressant|therapy|therapist|pregnant|pregnancy|medical condition|mental health|adhd|depression|anxiety disorder|asthma|allergy|surgery)\b/i },
  { topic: "religion", re: /\b(?:christian|muslim|islam|hindu|jewish|judaism|buddhist|sikh|catholic|atheist|agnostic|church|mosque|synagogue|temple|pray(?:er|ing)|religion|religious)\b/i },
  { topic: "politics", re: /\b(?:democrat|republican|conservative|liberal|socialist|communist|voted for|political party|election vote|trump|biden|modi|labour party|tory)\b/i },
  { topic: "sexuality", re: /\b(?:gay|lesbian|bisexual|queer|asexual|pansexual|sexual orientation|straight man|straight woman)\b/i },
  { topic: "gender_identity", re: /\b(?:transgender|non-binary|nonbinary|gender identity|transitioning|pronouns are)\b/i },
  { topic: "ethnicity", re: /\b(?:ethnicity|race is|racial|ancestry|indigenous|hispanic|latino|caucasian|asian-american|african-american|caste)\b/i },
  { topic: "immigration", re: /\b(?:immigration status|undocumented|green card|asylum|refugee|deportation|citizenship application|h-?1b|f-?1 visa)\b/i },
  { topic: "criminal_history", re: /\b(?:arrested|convicted|felony|misdemeanor|criminal record|prison|jail|probation|parole)\b/i },
];

export function detectSensitiveTopics(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const item of SENSITIVE_TOPIC_PATTERNS) {
    if (item.re.test(text)) hits.push(item.topic);
  }
  return hits;
}

export function treeByteSize(tree: MemoryTree): number {
  return Buffer.byteLength(JSON.stringify(tree), "utf8");
}

export function liveEntriesByteSize(tree: MemoryTree): number {
  return Buffer.byteLength(JSON.stringify({ version: 2, entries: tree.entries, archive: [] }), "utf8");
}

/**
 * Enforces the 256 KiB v2 tree budget: FIFO-trims oldest archive items first,
 * and throws `MemoryBudgetError` (HTTP 400) if live entries alone exceed 256 KiB.
 */
export function enforceMemoryBudget(tree: MemoryTree): number {
  let trimmed = 0;
  while (tree.archive.length > MEMORY_MAX_ARCHIVE_KEEP) {
    tree.archive.sort((a, b) => (a.archivedAt ?? a.updatedAt).localeCompare(b.archivedAt ?? b.updatedAt));
    tree.archive.shift();
    trimmed += 1;
  }
  if (liveEntriesByteSize(tree) > MEMORY_MAX_BYTES) {
    throw new MemoryBudgetError(
      `Active memory entries exceed the ${Math.round(MEMORY_MAX_BYTES / 1024)} KiB budget. Archive or shorten entries before saving.`,
    );
  }
  if (treeByteSize(tree) > MEMORY_MAX_BYTES) {
    tree.archive.sort((a, b) => (a.archivedAt ?? a.updatedAt).localeCompare(b.archivedAt ?? b.updatedAt));
    while (tree.archive.length > 0 && treeByteSize(tree) > MEMORY_MAX_BYTES) {
      tree.archive.shift();
      trimmed += 1;
    }
  }
  return trimmed;
}

export function toMemoryNote(entry: MemoryTreeEntry): MemoryNote {
  return {
    id: entry.id,
    area: entry.area,
    slug: entry.slug,
    text: entry.text,
    ...(entry.abstract ? { abstract: entry.abstract } : {}),
    status: entry.status,
    sources: entry.sources.slice(-MEMORY_MAX_SOURCES),
    ...(entry.quote ? { quote: entry.quote } : {}),
    updatedAt: entry.updatedAt,
    ...(entry.expires ? { expires: entry.expires } : {}),
  };
}

export function cloneMemoryTree(tree: MemoryTree): MemoryTree {
  return {
    version: 2,
    entries: tree.entries.map((e) => ({
      ...e,
      sources: [...e.sources],
      ...(e.fact ? { fact: { ...e.fact } } : {}),
    })),
    archive: tree.archive.map((e) => ({
      ...e,
      sources: [...e.sources],
      ...(e.fact ? { fact: { ...e.fact } } : {}),
    })),
  };
}

export function archiveTreeEntry(
  tree: MemoryTree,
  entry: MemoryTreeEntry,
  reason: MemoryArchiveReason,
  isoNow: string,
  supersededBy?: string,
): void {
  tree.entries = tree.entries.filter((e) => e.id !== entry.id);
  const archived: MemoryTreeEntry = {
    ...entry,
    sources: [...entry.sources],
    archivedAt: isoNow,
    archiveReason: reason,
    updatedAt: isoNow,
    ...(supersededBy ? { supersededBy } : {}),
  };
  tree.archive = tree.archive.filter((e) => e.id !== entry.id);
  tree.archive.push(archived);
}

interface MemoryRow {
  id: string;
  area: string;
  slug: string;
  title: string;
  abstract: string | null;
  text: string;
  confidence: string;
  origin: string | null;
  source_message_id: string | null;
  source_quote: string | null;
  sources_json: string | null;
  fact_json: string | null;
  expires_at: string | null;
  archived_at: string | null;
  archive_reason: string | null;
  superseded_by: string | null;
  edited_at: string | null;
  sensitive: number | null;
  created_at: string;
  updated_at: string;
}

function rowToEntry(row: MemoryRow): MemoryTreeEntry | null {
  const areaParsed = memoryAreaSchema.safeParse(row.area);
  const statusParsed = memoryStatusSchema.safeParse(row.confidence);
  const originParsed = memoryOriginSchema.safeParse(row.origin || (row.confidence === "stated" ? "stated" : "inferred"));
  if (!areaParsed.success || !statusParsed.success || !originParsed.success) return null;

  let sources: string[] = [];
  try {
    const raw = JSON.parse(row.sources_json || "[]") as unknown;
    if (Array.isArray(raw)) {
      sources = raw.filter((s): s is string => typeof s === "string" && s.length > 0).slice(-MEMORY_MAX_SOURCES);
    }
  } catch {
    sources = [];
  }
  if (sources.length === 0 && row.source_message_id) {
    sources = [row.source_message_id];
  }

  let fact: MemoryFact | undefined;
  if (row.fact_json) {
    try {
      const f = memoryFactSchema.safeParse(JSON.parse(row.fact_json));
      if (f.success) fact = f.data;
    } catch {
      fact = undefined;
    }
  }

  const rawSlug = row.archived_at ? row.slug.replace(/-arch-[a-z0-9-]+$/i, "") : row.slug;
  const slug = toSlug(rawSlug, "note");
  return {
    id: row.id,
    area: areaParsed.data,
    slug,
    title: row.title || slug,
    ...(row.abstract ? { abstract: row.abstract.slice(0, MEMORY_ABSTRACT_MAX_CHARS) } : {}),
    text: row.text,
    status: statusParsed.data,
    origin: originParsed.data,
    sources,
    ...(row.source_quote ? { quote: row.source_quote.slice(0, MEMORY_MAX_QUOTE_CHARS) } : {}),
    ...(fact ? { fact } : {}),
    ...(row.sensitive ? { sensitive: true } : {}),
    ...(row.expires_at ? { expires: row.expires_at.slice(0, 10) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.edited_at ? { editedAt: row.edited_at } : {}),
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    ...(row.archive_reason
      ? { archiveReason: row.archive_reason as MemoryArchiveReason }
      : {}),
    ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
  };
}

export function loadMemoryTreeFromDb(db: VizzardDatabasePort, ownerId: string): MemoryTree {
  const rows = db.primary.all<MemoryRow>(
    `SELECT id, area, slug, title, abstract, text, confidence, origin,
            source_message_id, source_quote, sources_json, fact_json,
            expires_at, archived_at, archive_reason, superseded_by,
            edited_at, sensitive, created_at, updated_at
     FROM memory_entries
     WHERE owner_id = ?
     ORDER BY updated_at DESC`,
    ownerId,
  );
  const tree = createEmptyMemoryTree();
  for (const row of rows) {
    const entry = rowToEntry(row);
    if (!entry) continue;
    if (entry.archivedAt) tree.archive.push(entry);
    else tree.entries.push(entry);
  }
  return tree;
}

export function persistMemoryTreeToDb(
  db: VizzardDatabasePort,
  ownerId: string,
  tree: MemoryTree,
): void {
  enforceMemoryBudget(tree);
  db.transactionSync((tx) => {
    const allEntries = [...tree.entries, ...tree.archive];
    const keepIds = new Set(allEntries.map((e) => e.id));
    const existing = tx.all<{ id: string }>(
      "SELECT id FROM memory_entries WHERE owner_id = ?",
      ownerId,
    );
    for (const row of existing) {
      if (!keepIds.has(row.id)) {
        tx.run("DELETE FROM memory_entries WHERE owner_id = ? AND id = ?", ownerId, row.id);
      }
    }
    // Keep UNIQUE(owner_id, area, slug) conflict-free when an entry is archived and replaced.
    // Write archived rows FIRST (disambiguating any slug claimed by a live entry) so inserting
    // a replacement live entry with the same (owner_id, area, slug) never hits UNIQUE constraint.
    const liveSlugKeys = new Set<string>();
    for (const entry of tree.entries) {
      liveSlugKeys.add(`${entry.area}:${entry.slug}`);
    }
    const usedArchiveSlugs = new Set<string>();
    const writeRow = (entry: MemoryTreeEntry, isArchived: boolean) => {
      let dbSlug = entry.slug;
      const key = `${entry.area}:${dbSlug}`;
      if (isArchived && (liveSlugKeys.has(key) || usedArchiveSlugs.has(key))) {
        dbSlug = `${entry.slug.slice(0, 34)}-arch-${entry.id.slice(0, 8)}`;
      }
      if (isArchived) usedArchiveSlugs.add(`${entry.area}:${dbSlug}`);
      tx.run(
        `INSERT INTO memory_entries(
           id, owner_id, area, slug, title, abstract, text, confidence, origin,
           source_message_id, source_quote, sources_json, fact_json,
           expires_at, archived_at, archive_reason, superseded_by, edited_at,
           sensitive, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           area = excluded.area,
           slug = excluded.slug,
           title = excluded.title,
           abstract = excluded.abstract,
           text = excluded.text,
           confidence = excluded.confidence,
           origin = excluded.origin,
           source_message_id = excluded.source_message_id,
           source_quote = excluded.source_quote,
           sources_json = excluded.sources_json,
           fact_json = excluded.fact_json,
           expires_at = excluded.expires_at,
           archived_at = excluded.archived_at,
           archive_reason = excluded.archive_reason,
           superseded_by = excluded.superseded_by,
           edited_at = excluded.edited_at,
           sensitive = excluded.sensitive,
           updated_at = excluded.updated_at
         WHERE memory_entries.owner_id = excluded.owner_id`,
        entry.id,
        ownerId,
        entry.area,
        dbSlug,
        entry.title,
        entry.abstract ?? null,
        entry.text,
        entry.status,
        entry.origin,
        entry.sources[entry.sources.length - 1] ?? null,
        entry.quote ?? null,
        JSON.stringify(entry.sources.slice(-MEMORY_MAX_SOURCES)),
        entry.fact ? JSON.stringify(entry.fact) : null,
        entry.expires ?? null,
        isArchived ? (entry.archivedAt ?? new Date().toISOString()) : null,
        isArchived ? (entry.archiveReason ?? "manual") : null,
        isArchived ? (entry.supersededBy ?? null) : null,
        entry.editedAt ?? null,
        entry.sensitive ? 1 : 0,
        entry.createdAt,
        entry.updatedAt,
      );
    };

    for (const entry of tree.archive) writeRow(entry, true);
    for (const entry of tree.entries) writeRow(entry, false);
  }, "immediate");
}

function escapeMdMeta(val: string): string {
  return val.replace(/[\r\n]+/g, " ").trim();
}

export function renderMemoryMarkdown(tree: MemoryTree): string {
  const lines: string[] = [
    "# Vizzard Memory",
    "",
    "<!-- vizzard-memory-v2 -->",
    "",
  ];
  for (const area of MEMORY_AREAS) {
    const group = tree.entries
      .filter((e) => e.area === area)
      .sort((a, b) => a.slug.localeCompare(b.slug));
    lines.push(`## ${area}`);
    lines.push("");
    if (group.length === 0) {
      lines.push("_(empty)_");
      lines.push("");
      continue;
    }
    for (const entry of group) {
      lines.push(`### ${entry.slug}`);
      lines.push(`- status: ${entry.status}`);
      lines.push(`- origin: ${entry.origin}`);
      if (entry.title && entry.title !== entry.slug) {
        lines.push(`- title: ${escapeMdMeta(entry.title)}`);
      }
      if (entry.abstract) {
        lines.push(`- abstract: ${escapeMdMeta(entry.abstract)}`);
      }
      if (entry.expires) {
        lines.push(`- expires: ${entry.expires}`);
      }
      if (entry.quote) {
        lines.push(`- quote: ${escapeMdMeta(entry.quote)}`);
      }
      if (entry.sources.length > 0) {
        lines.push(`- sources: ${entry.sources.join(", ")}`);
      }
      lines.push("");
      lines.push(entry.text.trim());
      lines.push("");
    }
  }
  return lines.join("\n");
}

export function parseMemoryMarkdown(markdown: string, nowIso = new Date().toISOString()): MemoryTreeEntry[] {
  if (!markdown || Buffer.byteLength(markdown, "utf8") > MEMORY_MAX_BYTES * 2) {
    throw new MemoryBudgetError("Imported MEMORY.md exceeds safe size limit.");
  }
  const results: MemoryTreeEntry[] = [];
  let currentArea: MemoryArea | null = null;
  let currentSlug: string | null = null;
  let meta: Record<string, string> = {};
  let bodyLines: string[] = [];

  const flush = () => {
    if (!currentArea || !currentSlug) return;
    const text = bodyLines.join("\n").trim();
    if (!text || text === "_(empty)_") {
      currentSlug = null;
      meta = {};
      bodyLines = [];
      return;
    }
    if (unsafeMemoryText(text, meta.title, meta.abstract, meta.quote)) {
      currentSlug = null;
      meta = {};
      bodyLines = [];
      return;
    }
    const statusParsed = memoryStatusSchema.safeParse(meta.status || "stated");
    const originParsed = memoryOriginSchema.safeParse(meta.origin || "stated");
    const slug = toSlug(currentSlug, "note");
    const title = (meta.title || slug).slice(0, MEMORY_ABSTRACT_MAX_CHARS);
    const abstract = meta.abstract ? meta.abstract.slice(0, MEMORY_ABSTRACT_MAX_CHARS) : undefined;
    const quote = meta.quote ? meta.quote.slice(0, MEMORY_MAX_QUOTE_CHARS) : undefined;
    const expires = meta.expires && /^\d{4}-\d{2}-\d{2}$/.test(meta.expires) ? meta.expires : undefined;
    const sources = meta.sources
      ? meta.sources.split(",").map((s) => s.trim()).filter(Boolean).slice(-MEMORY_MAX_SOURCES)
      : ["import"];

    results.push({
      id: `mem-${crypto.randomUUID().slice(0, 12)}`,
      area: currentArea,
      slug,
      title,
      ...(abstract ? { abstract } : {}),
      text: text.slice(0, MEMORY_NOTE_MAX_CHARS),
      status: statusParsed.success ? statusParsed.data : "stated",
      origin: originParsed.success ? originParsed.data : "stated",
      sources,
      ...(quote ? { quote } : {}),
      ...(expires ? { expires } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    currentSlug = null;
    meta = {};
    bodyLines = [];
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const areaMatch = /^##\s+([a-z]+)\s*$/i.exec(rawLine.trim());
    if (areaMatch) {
      flush();
      const candidate = areaMatch[1]!.toLowerCase();
      currentArea = MEMORY_AREAS.includes(candidate as MemoryArea) ? (candidate as MemoryArea) : null;
      continue;
    }
    const slugMatch = /^###\s+(.+)$/.exec(rawLine.trim());
    if (slugMatch && currentArea) {
      flush();
      currentSlug = slugMatch[1]!.trim();
      continue;
    }
    if (!currentArea || !currentSlug) continue;
    if (bodyLines.length === 0) {
      const metaMatch = /^-\s+(status|origin|title|abstract|expires|quote|sources):\s*(.*)$/.exec(rawLine);
      if (metaMatch) {
        meta[metaMatch[1]!] = metaMatch[2]!.trim();
        continue;
      }
      if (!rawLine.trim()) continue;
    }
    bodyLines.push(rawLine);
  }
  flush();
  return results;
}

export function writeMemoryMarkdownFile(dataDir: string, tree: MemoryTree): string {
  const memDir = path.join(dataDir, "memory");
  try {
    if (fs.lstatSync(memDir).isSymbolicLink()) {
      throw new Error("Refusing to write MEMORY.md inside a symbolic-link directory.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  fs.mkdirSync(memDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(memDir, "MEMORY.md");
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      throw new Error("Refusing to write MEMORY.md through a symbolic link.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, renderMemoryMarkdown(tree), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures
    }
    throw err;
  }
  return targetPath;
}
