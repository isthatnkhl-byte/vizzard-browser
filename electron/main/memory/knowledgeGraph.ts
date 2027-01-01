import crypto from "node:crypto";
import type { VizzardDatabasePort } from "../ports/storage";
import { unsafeMemoryText, type MemoryTreeEntry } from "./memoryTree";

export type KgEntityType = "owner" | "person" | "project" | "tool" | "place" | "concept";

export interface KgTripleInput {
  srcName: string;
  srcType?: KgEntityType;
  rel: string;
  dstName: string;
  dstType?: KgEntityType;
  confidence?: number;
  sourceEntryId?: string;
}

export interface KgGraphFact {
  edgeId: string;
  srcName: string;
  rel: string;
  dstName: string;
  hop: number;
  validFrom: string;
  sourceEntryId?: string;
}

/**
 * Functional relations where a newer active fact supersedes an older active fact
 * for the same `(src, rel)` by closing the older edge's `valid_to` timestamp.
 */
const FUNCTIONAL_RELATIONS = new Set([
  "lives_in",
  "named",
  "works_at",
  "primary_editor",
  "uses_runtime",
]);

export function canonicalEntityKey(raw: string): string {
  return (raw || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['"`]/g, "")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

function normalizeRel(raw: string): string {
  return (raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "related_to";
}

function cleanEntityName(raw: string): string {
  return (raw || "")
    .trim()
    .replace(/^["'`(\[]+|["'`)\],.;:!?]+$/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 80);
}

/**
 * Deterministically extracts clean `(src, rel, dst)` knowledge triples from a
 * Phase 19 owner memory note without requiring any foreground LLM call.
 */
export function extractTriplesFromMemoryEntry(entry: MemoryTreeEntry): KgTripleInput[] {
  const text = (entry.text || "").trim();
  const title = (entry.title || "").trim();
  if (!text || unsafeMemoryText(text, title, entry.abstract)) return [];

  const triples: KgTripleInput[] = [];
  const push = (
    srcName: string,
    srcType: KgEntityType,
    rel: string,
    dstName: string,
    dstType: KgEntityType,
  ) => {
    const s = cleanEntityName(srcName);
    const d = cleanEntityName(dstName);
    const r = normalizeRel(rel);
    if (!s || !d || canonicalEntityKey(s) === canonicalEntityKey(d)) return;
    if (unsafeMemoryText(s, d, r)) return;
    triples.push({
      srcName: s,
      srcType,
      rel: r,
      dstName: d,
      dstType,
      confidence: 0.92,
      sourceEntryId: entry.id,
    });
  };

  // Owner identity & location patterns
  const nameMatch = /\b(?:my\s+name\s+is|i\s+am\s+called|call\s+me)\s+([A-Z][\p{L}]+(?:\s+[A-Z][\p{L}]+)?)/u.exec(text);
  if (nameMatch?.[1]) push("Owner", "owner", "named", nameMatch[1], "person");

  const liveMatch = /\b(?:i\s+live\s+in|i\s+am\s+(?:based|living)\s+in|my\s+city\s+is)\s+([^.,;\n]{2,50})/i.exec(text);
  if (liveMatch?.[1]) push("Owner", "owner", "lives_in", liveMatch[1], "place");

  const buildMatch = /\b(?:i\s+(?:am\s+)?(?:building|developing|creating|working\s+on))\s+([A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+){0,3})/i.exec(text);
  if (buildMatch?.[1]) push("Owner", "owner", "builds", buildMatch[1], "project");

  const useOwnerMatch = /\b(?:i\s+(?:use|prefer|run))\s+([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+){0,2})/i.exec(text);
  if (useOwnerMatch?.[1]) {
    const tool = useOwnerMatch[1];
    const rel = /\b(?:editor|ide|neovim|vim|vscode|cursor|emacs)\b/i.test(text)
      ? "primary_editor"
      : "uses";
    push("Owner", "owner", rel, tool, "tool");
  }

  // Subject -> Verb -> Object relational patterns (e.g., "Vizzard uses Electron 45", "Vizzard is blocked by Issue 42")
  const subjUsesMatch = /^([A-Z][A-Za-z0-9_-]{1,30})\s+(?:uses|runs\s+on|is\s+built\s+(?:with|on))\s+([^.,;\n]{2,50})/i.exec(text);
  if (subjUsesMatch?.[1] && subjUsesMatch?.[2]) {
    const subj = subjUsesMatch[1];
    if (!/^(?:I|My|We|The|This|That|It)$/i.test(subj)) {
      const rel = /\b(?:electron|chromium|node|python|rust|runtime)\b/i.test(subjUsesMatch[2])
        ? "uses_runtime"
        : "uses";
      push(subj, "project", rel, subjUsesMatch[2], "tool");
    }
  }

  const blockedMatch = /^([A-Z][A-Za-z0-9_-]{1,30})\s+(?:is\s+)?blocked\s+by\s+([^.,;\n]{2,60})/i.exec(text);
  if (blockedMatch?.[1] && blockedMatch?.[2]) {
    if (!/^(?:I|My|We|The|This|That|It)$/i.test(blockedMatch[1])) {
      push(blockedMatch[1], "project", "blocked_by", blockedMatch[2], "concept");
    }
  }

  // Fallback structural link from area/title so every project/person/preference note is reachable
  if (triples.length === 0 && title) {
    const relByArea: Record<string, string> = {
      about: "about",
      preferences: "prefers",
      people: "knows",
      routines: "routine",
      lessons: "learned",
    };
    const rel = relByArea[entry.area] ?? "notes";
    push("Owner", "owner", rel, title, entry.area === "people" ? "person" : "concept");
  }

  return triples;
}

/**
 * Part C — Lightweight Temporal SQLite Knowledge Graph (`kg_entities` + `kg_edges`).
 * Zero external graph DB, zero idle RAM. Supports temporal edge versioning
 * (`valid_from` / `valid_to`) and 1-hop / 2-hop recursive SQLite CTE traversal.
 */
export class TemporalKnowledgeGraph {
  private readonly database?: VizzardDatabasePort | null;
  private readonly ownerId: string;
  private readonly ephemeral: boolean;

  constructor(opts: {
    database?: VizzardDatabasePort | null;
    ownerId?: string;
    ephemeral?: boolean;
  } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
    this.ephemeral = Boolean(opts.ephemeral);
  }

  private hasDb(): boolean {
    return !this.ephemeral && Boolean(this.database && !this.database.isClosed());
  }

  upsertTriple(input: KgTripleInput): { edgeId: string; supersededCount: number } | null {
    if (!this.hasDb()) return null;
    const srcName = cleanEntityName(input.srcName);
    const dstName = cleanEntityName(input.dstName);
    const rel = normalizeRel(input.rel);
    const srcKey = canonicalEntityKey(srcName);
    const dstKey = canonicalEntityKey(dstName);
    if (!srcKey || !dstKey || srcKey === dstKey) return null;
    if (unsafeMemoryText(srcName, dstName, rel)) return null;

    const now = new Date().toISOString();
    let resultEdgeId = "";
    let supersededCount = 0;

    this.database!.transactionSync((tx) => {
      const ensureEntity = (key: string, name: string, type: KgEntityType): string => {
        const existing = tx.get<{ id: string }>(
          `SELECT id FROM kg_entities WHERE owner_id = ? AND canonical_key = ? LIMIT 1`,
          this.ownerId,
          key,
        );
        if (existing) {
          tx.run(
            `UPDATE kg_entities SET name = ?, updated_at = ? WHERE id = ?`,
            name,
            now,
            existing.id,
          );
          return existing.id;
        }
        const id = `kge_${crypto.randomUUID().slice(0, 12)}`;
        tx.run(
          `INSERT INTO kg_entities (id, owner_id, canonical_key, type, name, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          id,
          this.ownerId,
          key,
          type,
          name,
          now,
        );
        return id;
      };

      const srcId = ensureEntity(srcKey, srcName, input.srcType ?? "concept");
      const dstId = ensureEntity(dstKey, dstName, input.dstType ?? "concept");

      // Check if an identical active edge already exists and merge multi-source provenance
      const identical = tx.get<{ id: string; source_entry_ids_json: string | null }>(
        `SELECT id, source_entry_ids_json FROM kg_edges
         WHERE owner_id = ? AND src_id = ? AND rel = ? AND dst_id = ? AND valid_to IS NULL
         LIMIT 1`,
        this.ownerId,
        srcId,
        rel,
        dstId,
      );
      if (identical) {
        let existingSources: string[] = [];
        try {
          const parsed = JSON.parse(identical.source_entry_ids_json || "[]");
          if (Array.isArray(parsed)) existingSources = parsed.map(String).filter(Boolean);
        } catch {
          existingSources = [];
        }
        if (input.sourceEntryId && !existingSources.includes(input.sourceEntryId)) {
          existingSources.push(input.sourceEntryId);
        }
        tx.run(
          `UPDATE kg_edges
           SET source_entry_id = COALESCE(?, source_entry_id),
               source_entry_ids_json = ?,
               updated_at = ?
           WHERE id = ?`,
          input.sourceEntryId ?? null,
          JSON.stringify(existingSources),
          now,
          identical.id,
        );
        resultEdgeId = identical.id;
        return;
      }

      // Temporal truth: close conflicting active edges for functional relations
      if (FUNCTIONAL_RELATIONS.has(rel)) {
        const oldEdges = tx.all<{ id: string }>(
          `SELECT id FROM kg_edges
           WHERE owner_id = ? AND src_id = ? AND rel = ? AND dst_id != ? AND valid_to IS NULL`,
          this.ownerId,
          srcId,
          rel,
          dstId,
        );
        for (const old of oldEdges) {
          tx.run(`UPDATE kg_edges SET valid_to = ?, updated_at = ? WHERE id = ?`, now, now, old.id);
          supersededCount += 1;
        }
      }

      resultEdgeId = `kgr_${crypto.randomUUID().slice(0, 12)}`;
      const initialSources = input.sourceEntryId ? [input.sourceEntryId] : [];
      tx.run(
        `INSERT INTO kg_edges (
           id, owner_id, src_id, rel, dst_id, confidence, valid_from, valid_to,
           source_entry_id, source_entry_ids_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        resultEdgeId,
        this.ownerId,
        srcId,
        rel,
        dstId,
        input.confidence ?? 0.9,
        now,
        input.sourceEntryId ?? null,
        JSON.stringify(initialSources),
        now,
      );
    });

    return { edgeId: resultEdgeId, supersededCount };
  }

  /**
   * Synchronizes the knowledge graph with the current live Phase 19 memory tree:
   * extracts triples from all live entries and temporally closes edges from archived/deleted entries.
   */
  syncFromMemoryEntries(entries: readonly MemoryTreeEntry[]): {
    upserted: number;
    closed: number;
  } {
    if (!this.hasDb()) return { upserted: 0, closed: 0 };

    const expectedSourcesByTriple = new Map<string, Set<string>>();
    let upserted = 0;

    for (const entry of entries) {
      if (unsafeMemoryText(entry.text, entry.title, entry.abstract)) continue;
      const triples = extractTriplesFromMemoryEntry(entry);
      for (const t of triples) {
        const tripleKey = `${canonicalEntityKey(t.srcName)}|${normalizeRel(t.rel)}|${canonicalEntityKey(t.dstName)}`;
        let set = expectedSourcesByTriple.get(tripleKey);
        if (!set) {
          set = new Set<string>();
          expectedSourcesByTriple.set(tripleKey, set);
        }
        set.add(entry.id);
        if (this.upsertTriple(t)) upserted += 1;
      }
    }

    // Reconcile active sourced edges:
    // - If an entry was archived OR edited so it no longer supports a triple, remove that entryId.
    // - Close (`valid_to = now`) ONLY when ZERO live entries still support the triple (fixes both
    //   ghost edges on edit AND premature closure of shared triples!).
    const now = new Date().toISOString();
    let closed = 0;
    const activeEdges = this.database!.primary.all<{
      id: string;
      src_key: string;
      rel: string;
      dst_key: string;
      source_entry_id: string | null;
      source_entry_ids_json: string | null;
    }>(
      `SELECT e.id, s.canonical_key AS src_key, e.rel, d.canonical_key AS dst_key,
              e.source_entry_id, e.source_entry_ids_json
       FROM kg_edges e
       JOIN kg_entities s ON s.id = e.src_id
       JOIN kg_entities d ON d.id = e.dst_id
       WHERE e.owner_id = ? AND e.valid_to IS NULL`,
      this.ownerId,
    );

    const updates: Array<{ id: string; nextSources: string[]; close: boolean }> = [];
    for (const row of activeEdges) {
      let existingSources: string[] = [];
      try {
        const parsed = JSON.parse(row.source_entry_ids_json || "[]");
        if (Array.isArray(parsed)) existingSources = parsed.map(String).filter(Boolean);
      } catch {
        existingSources = [];
      }
      if (existingSources.length === 0 && row.source_entry_id) {
        existingSources = [row.source_entry_id];
      }
      // Leave manually-inserted unsourced edges untouched
      if (existingSources.length === 0) continue;

      const tripleKey = `${row.src_key}|${row.rel}|${row.dst_key}`;
      const expectedSet = expectedSourcesByTriple.get(tripleKey);
      const surviving = expectedSet ? [...expectedSet] : [];
      if (surviving.length === 0) {
        updates.push({ id: row.id, nextSources: [], close: true });
      } else if (
        surviving.length !== existingSources.length ||
        surviving.some((id) => !existingSources.includes(id))
      ) {
        updates.push({ id: row.id, nextSources: surviving, close: false });
      }
    }

    if (updates.length > 0) {
      this.database!.transactionSync((tx) => {
        for (const u of updates) {
          if (u.close) {
            tx.run(
              `UPDATE kg_edges SET valid_to = ?, source_entry_ids_json = '[]', updated_at = ? WHERE id = ?`,
              now,
              now,
              u.id,
            );
            closed += 1;
          } else {
            tx.run(
              `UPDATE kg_edges SET source_entry_id = ?, source_entry_ids_json = ?, updated_at = ? WHERE id = ?`,
              u.nextSources[0] ?? null,
              JSON.stringify(u.nextSources),
              now,
              u.id,
            );
          }
        }
      });
    }

    return { upserted, closed };
  }

  /**
   * 1-hop / 2-hop recursive SQLite CTE traversal over active (`valid_to IS NULL`) graph edges.
   * Returns compact relational facts + linked `sourceEntryIds` for RRF fusion in `memoryRecall.ts`.
   */
  querySubgraph(
    query: string,
    opts: { maxHops?: number; limit?: number } = {},
  ): { facts: KgGraphFact[]; sourceEntryIds: string[] } {
    if (!this.hasDb() || !query.trim()) return { facts: [], sourceEntryIds: [] };

    const maxHops = Math.max(1, Math.min(3, opts.maxHops ?? 2));
    const limit = Math.max(1, Math.min(25, opts.limit ?? 10));
    const db = this.database!.primary;

    // 1. Find specific non-owner seed entities first to prevent "owner" hub flooding
    const rawTokens = (query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [])
      .map((t) => canonicalEntityKey(t))
      .filter(Boolean);
    const tokenSet = new Set(rawTokens);

    const allEntities = db.all<{ id: string; canonical_key: string; name: string }>(
      `SELECT id, canonical_key, name FROM kg_entities WHERE owner_id = ?`,
      this.ownerId,
    );
    const specificSeedIds: string[] = [];
    let ownerEntityId: string | null = null;
    for (const ent of allEntities) {
      if (ent.canonical_key === "owner") {
        ownerEntityId = ent.id;
        continue;
      }
      const entWords = ent.canonical_key.split("_").filter(Boolean);
      const matched =
        tokenSet.has(ent.canonical_key) ||
        entWords.some((w) => w.length >= 3 && tokenSet.has(w));
      if (matched) specificSeedIds.push(ent.id);
    }

    // Only fall back to the "owner" hub when no specific entity matched AND query asks an owner-anchored question
    const seedIds =
      specificSeedIds.length > 0
        ? specificSeedIds
        : ownerEntityId && /\b(?:i|my|me|mine|i'm|am\s+i)\b/i.test(query)
          ? [ownerEntityId]
          : [];
    if (seedIds.length === 0) return { facts: [], sourceEntryIds: [] };

    // 2. Recursive SQLite CTE walk up to `maxHops` over active (`valid_to IS NULL`) edges.
    // When specific entities matched (i.e. not an owner-seeded query), never expand *through*
    // the "owner" hub at hop 2, preventing unrelated Owner notes from flooding specific queries.
    const blockOwnerExpansion = specificSeedIds.length > 0 && Boolean(ownerEntityId);
    const placeholders = seedIds.map(() => "?").join(", ");
    const rows = db.all<{
      edge_id: string;
      src_name: string;
      rel: string;
      dst_name: string;
      hop: number;
      valid_from: string;
      source_entry_id: string | null;
      source_entry_ids_json: string | null;
    }>(
      `WITH RECURSIVE walk(entity_id, depth) AS (
         SELECT id, 0 FROM kg_entities WHERE owner_id = ? AND id IN (${placeholders})
         UNION
         SELECT CASE WHEN e.src_id = w.entity_id THEN e.dst_id ELSE e.src_id END, w.depth + 1
         FROM walk w
         JOIN kg_edges e
           ON e.owner_id = ? AND e.valid_to IS NULL
          AND (e.src_id = w.entity_id OR e.dst_id = w.entity_id)
         WHERE w.depth < ?
           ${blockOwnerExpansion ? "AND w.entity_id != ?" : ""}
       ),
       reached(entity_id, min_depth) AS (
         SELECT entity_id, MIN(depth) FROM walk GROUP BY entity_id
       )
       SELECT DISTINCT
         e.id AS edge_id,
         s.name AS src_name,
         e.rel AS rel,
         d.name AS dst_name,
         MIN(rs.min_depth, rd.min_depth) + 1 AS hop,
         e.valid_from AS valid_from,
         e.source_entry_id AS source_entry_id,
         e.source_entry_ids_json AS source_entry_ids_json
       FROM kg_edges e
       JOIN kg_entities s ON s.id = e.src_id
       JOIN kg_entities d ON d.id = e.dst_id
       JOIN reached rs ON rs.entity_id = e.src_id
       JOIN reached rd ON rd.entity_id = e.dst_id
       WHERE e.owner_id = ? AND e.valid_to IS NULL
         AND MIN(rs.min_depth, rd.min_depth) < ?
         ${blockOwnerExpansion ? "AND NOT (e.src_id = ? AND rd.min_depth > 0) AND NOT (e.dst_id = ? AND rs.min_depth > 0)" : ""}
       ORDER BY hop ASC, e.updated_at DESC
       LIMIT ?`,
      this.ownerId,
      ...seedIds,
      this.ownerId,
      maxHops,
      ...(blockOwnerExpansion ? [ownerEntityId!] : []),
      this.ownerId,
      maxHops,
      ...(blockOwnerExpansion ? [ownerEntityId!, ownerEntityId!] : []),
      limit,
    );

    const facts: KgGraphFact[] = [];
    const entryIds = new Set<string>();
    for (const r of rows) {
      if (unsafeMemoryText(r.src_name, r.rel, r.dst_name)) continue;
      facts.push({
        edgeId: r.edge_id,
        srcName: r.src_name,
        rel: r.rel,
        dstName: r.dst_name,
        hop: r.hop,
        validFrom: r.valid_from,
        ...(r.source_entry_id ? { sourceEntryId: r.source_entry_id } : {}),
      });
      if (r.source_entry_id) entryIds.add(r.source_entry_id);
      if (r.source_entry_ids_json) {
        try {
          const parsed = JSON.parse(r.source_entry_ids_json);
          if (Array.isArray(parsed)) {
            for (const id of parsed) {
              if (typeof id === "string" && id.trim()) entryIds.add(id.trim());
            }
          }
        } catch {
          // ignore malformed provenance JSON
        }
      }
    }

    return { facts, sourceEntryIds: [...entryIds] };
  }

  /**
   * Lists all active edges for diagnostics/testing.
   */
  listActiveEdges(): Array<{ src: string; rel: string; dst: string; validFrom: string; sourceEntryId?: string }> {
    if (!this.hasDb()) return [];
    const rows = this.database!.primary.all<{
      src: string;
      rel: string;
      dst: string;
      valid_from: string;
      source_entry_id: string | null;
    }>(
      `SELECT s.name AS src, e.rel AS rel, d.name AS dst, e.valid_from, e.source_entry_id
       FROM kg_edges e
       JOIN kg_entities s ON s.id = e.src_id
       JOIN kg_entities d ON d.id = e.dst_id
       WHERE e.owner_id = ? AND e.valid_to IS NULL
       ORDER BY e.updated_at DESC`,
      this.ownerId,
    );
    return rows.map((r) => ({
      src: r.src,
      rel: r.rel,
      dst: r.dst,
      validFrom: r.valid_from,
      ...(r.source_entry_id ? { sourceEntryId: r.source_entry_id } : {}),
    }));
  }
}
