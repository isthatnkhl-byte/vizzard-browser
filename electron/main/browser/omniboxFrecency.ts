import type { DatabaseSync } from "node:sqlite";
import type { DatabaseClientPort, SqlBindValue, SqlRow } from "../ports/storage";

export type SelectionDbInput = DatabaseClientPort | DatabaseSync | null | undefined;

interface NormalizedSelectionDb {
  exec(sql: string): void;
  run(sql: string, ...params: SqlBindValue[]): void;
  all<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T[];
}

function normalizeSelectionDb(input: SelectionDbInput): NormalizedSelectionDb | null {
  if (!input) return null;
  if ("all" in input && typeof input.all === "function" && "run" in input && typeof input.run === "function") {
    const client = input as DatabaseClientPort;
    return {
      exec: (sql) => client.exec(sql),
      run: (sql, ...params) => { client.run(sql, ...params); },
      all: <T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]) =>
        client.all<T>(sql, ...params),
    };
  }
  const raw = input as DatabaseSync;
  return {
    exec: (sql) => raw.exec(sql),
    run: (sql, ...params) => { raw.prepare(sql).run(...(params as never[])); },
    all: <T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]) =>
      raw.prepare(sql).all(...(params as never[])) as T[],
  };
}

export interface AddressBarSelectionRecord {
  queryPrefix: string;
  selectedUrl: string;
  selectCount: number;
  lastSelectedAt: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Mozilla-style recency decay bucket weight:
 * <4d = 100, <14d = 70, <31d = 50, <90d = 30, older = 10.
 */
export function computeRecencyBucketWeight(visitedAtMs: number, nowMs = Date.now()): number {
  const ageDays = Math.max(0, (nowMs - visitedAtMs) / DAY_MS);
  if (ageDays <= 4) return 100;
  if (ageDays <= 14) return 70;
  if (ageDays <= 31) return 50;
  if (ageDays <= 90) return 30;
  return 10;
}

/**
 * Computes weighted Frecency score combining visit count, recency decay bucket,
 * bookmark bonus, and adaptive selection bonus.
 */
export function computeWeightedFrecency(opts: {
  visitCount: number;
  lastVisitedAt: number;
  isBookmarked?: boolean;
  adaptiveSelections?: number;
  nowMs?: number;
}): number {
  const visits = Math.max(1, Math.min(500, opts.visitCount));
  const recencyWeight = computeRecencyBucketWeight(opts.lastVisitedAt, opts.nowMs);
  const base = Math.round(Math.log2(visits + 1) * recencyWeight);
  const bookmarkBonus = opts.isBookmarked ? 75 : 0;
  const adaptiveBonus = Math.min(240, Math.max(0, opts.adaptiveSelections ?? 0) * 48);
  return base + bookmarkBonus + adaptiveBonus;
}

/**
 * Bounded Damerau-Levenshtein edit distance (early-exits if distance > maxDist).
 * Powers typo-tolerant omnibox matching (e.g. "githbu" -> "github.com").
 */
export function boundedDamerauLevenshtein(a: string, b: string, maxDist = 2): number {
  const s1 = a.toLowerCase();
  const s2 = b.toLowerCase();
  const m = s1.length;
  const n = s2.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (s1 === s2) return 0;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        s1[i - 1] === s2[j - 2] &&
        s1[i - 2] === s2[j - 1]
      ) {
        val = Math.min(val, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[m]![n]!;
}

/**
 * Adaptive omnibox selection store (`address_bar_selections` SQLite table or in-memory fallback)
 * that remembers which URL the owner chose for a typed prefix so future lookups jump to #1.
 */
export class AddressBarSelectionStore {
  private readonly db: NormalizedSelectionDb | null;
  private readonly memory = new Map<string, AddressBarSelectionRecord>();

  constructor(db?: SelectionDbInput) {
    this.db = normalizeSelectionDb(db);
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS address_bar_selections (
          query_prefix TEXT NOT NULL,
          selected_url TEXT NOT NULL,
          select_count INTEGER NOT NULL DEFAULT 1,
          last_selected_at INTEGER NOT NULL,
          PRIMARY KEY (query_prefix, selected_url)
        );
        CREATE INDEX IF NOT EXISTS idx_abs_prefix ON address_bar_selections(query_prefix, select_count DESC);
      `);
    }
  }

  recordSelection(query: string, selectedUrl: string, nowMs = Date.now()): void {
    const prefix = query.trim().toLowerCase().slice(0, 64);
    const url = selectedUrl.trim();
    if (!prefix || !url) return;

    if (this.db) {
      this.db.run(
        `INSERT INTO address_bar_selections (query_prefix, selected_url, select_count, last_selected_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(query_prefix, selected_url) DO UPDATE SET
           select_count = select_count + 1,
           last_selected_at = excluded.last_selected_at`,
        prefix,
        url,
        nowMs,
      );
      return;
    }

    const key = `${prefix}\0${url}`;
    const prev = this.memory.get(key);
    this.memory.set(key, {
      queryPrefix: prefix,
      selectedUrl: url,
      selectCount: (prev?.selectCount ?? 0) + 1,
      lastSelectedAt: nowMs,
    });
  }

  /**
   * Bidirectional prefix matching + 30-day recency decay:
   * matches both shorter learned prefixes (e.g. learned "git", typing "gith")
   * and longer learned prefixes (e.g. learned "github", typing "git") so adaptive
   * boosts remain rock-steady across every keystroke.
   */
  getBoostMapForQuery(query: string, limit = 10, nowMs = Date.now()): Record<string, number> {
    const q = query.trim().toLowerCase().slice(0, 64);
    if (!q) return {};
    const out: Record<string, number> = {};
    const decay = (count: number, lastSelectedAt: number): number => {
      const ageDays = Math.max(0, (nowMs - lastSelectedAt) / DAY_MS);
      const factor = Math.exp(-ageDays / 30);
      return Number(Math.max(0.25, count * factor).toFixed(3));
    };

    if (this.db) {
      const rows = this.db.all<{
        selected_url?: string;
        select_count?: number;
        last_selected_at?: number;
      }>(
        `SELECT selected_url, select_count, last_selected_at
         FROM address_bar_selections
         WHERE query_prefix LIKE ?
            OR (length(query_prefix) >= 2 AND ? LIKE query_prefix || '%')
         ORDER BY select_count DESC, last_selected_at DESC
         LIMIT ?`,
        `${q}%`,
        q,
        limit * 3,
      );
      for (const r of rows) {
        if (r.selected_url && typeof r.select_count === "number") {
          const score = decay(r.select_count, Number(r.last_selected_at ?? nowMs));
          out[r.selected_url] = Number(((out[r.selected_url] ?? 0) + score).toFixed(3));
        }
      }
      const sorted = Object.entries(out)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit);
      return Object.fromEntries(sorted);
    }

    for (const rec of this.memory.values()) {
      const matchesForward = rec.queryPrefix.startsWith(q);
      const matchesBackward = rec.queryPrefix.length >= 2 && q.startsWith(rec.queryPrefix);
      if (matchesForward || matchesBackward) {
        const score = decay(rec.selectCount, rec.lastSelectedAt);
        out[rec.selectedUrl] = Number(((out[rec.selectedUrl] ?? 0) + score).toFixed(3));
      }
    }
    return Object.fromEntries(
      Object.entries(out)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit),
    );
  }
}

/**
 * Optional SQLite `fts5vocab` fuzzy vocabulary expansion helper:
 * given a mistyped token, returns up to `limit` matching indexed terms within edit distance <= 2.
 */
export function expandFuzzyTermsFromFtsVocab(
  db: DatabaseSync,
  vocabTableName: string,
  rawToken: string,
  limit = 5,
): string[] {
  const tok = rawToken.trim().toLowerCase();
  if (tok.length < 3 || !/^[a-z0-9_]+$/.test(vocabTableName)) return [];
  try {
    const prefix = tok.slice(0, 1);
    const rows = db
      .prepare(
        `SELECT term FROM ${vocabTableName}
         WHERE term LIKE ? AND length(term) BETWEEN ? AND ?
         LIMIT 400`,
      )
      .all(`${prefix}%`, Math.max(2, tok.length - 2), tok.length + 2) as Array<{ term?: string }>;
    const scored: Array<{ term: string; dist: number }> = [];
    for (const r of rows) {
      const term = r.term ?? "";
      if (!term) continue;
      const dist = boundedDamerauLevenshtein(tok, term, 2);
      if (dist <= 2) scored.push({ term, dist });
    }
    scored.sort((a, b) => a.dist - b.dist || a.term.localeCompare(b.term));
    return scored.slice(0, limit).map((s) => s.term);
  } catch {
    return [];
  }
}
