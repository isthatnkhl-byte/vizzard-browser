import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DatabaseClientPort, SqlBindValue, SqlRow } from "../ports/storage";
import { redactSecretText } from "../security/redaction";

export type ActivityDbInput = DatabaseClientPort | DatabaseSync;

interface NormalizedActivityDb {
  exec(sql: string): void;
  run(sql: string, ...params: SqlBindValue[]): { changes: number };
  all<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T[];
}

function normalizeActivityDb(input: ActivityDbInput): NormalizedActivityDb {
  if ("all" in input && typeof input.all === "function" && "run" in input && typeof input.run === "function") {
    const client = input as DatabaseClientPort;
    return {
      exec: (sql) => client.exec(sql),
      run: (sql, ...params) => {
        const res = client.run(sql, ...params);
        return { changes: Number(res.changes ?? 0) };
      },
      all: <T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]) =>
        client.all<T>(sql, ...params),
    };
  }
  const raw = input as DatabaseSync;
  return {
    exec: (sql) => raw.exec(sql),
    run: (sql, ...params) => {
      const res = raw.prepare(sql).run(...(params as never[]));
      return { changes: Number(res.changes ?? 0) };
    },
    all: <T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]) =>
      raw.prepare(sql).all(...(params as never[])) as T[],
  };
}

export interface ActivityVisitInput {
  url: string;
  title: string;
  summary?: string;
  keywords?: string[];
  workspaceId?: string;
  dwellMs?: number;
  visitedAt?: number;
  isIncognito?: boolean;
  isKeepOut?: boolean;
}

export interface ActivitySourceCard {
  cardId: string;
  url: string;
  origin: string;
  title: string;
  summary: string;
  keywords: string;
  workspaceId: string;
  visitedAt: number;
  dwellMs: number;
  score?: number;
}

const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_SOURCE_CARDS = 5_000;
const MIN_DWELL_MS_FOR_CARD = 5_000;

const BLOCKED_ACTIVITY_HOST_RE =
  /^(?:accounts\.google\.|login\.microsoftonline\.|appleid\.apple\.|auth0\.|okta\.|1password\.|bitwarden\.|localhost$|127\.0\.0\.1$)/i;

const TRACKING_QUERY_PARAM_RE =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_hsenc|_hsmi|igshid|si|ref|ref_src|spm)$/i;

const SENSITIVE_QUERY_PARAM_RE =
  /(?:token|secret|password|passwd|apikey|api_key|auth|session|sig|signature|code|key|jwt|bearer)/i;

/**
 * Canonicalizes a visited URL by stripping marketing/tracking parameters, sensitive
 * auth/token query params, and `#fragment` so repeated visits coalesce cleanly into
 * one source card without leaking URL tokens into SQLite.
 */
export function canonicalizeActivityUrl(rawUrl: string): { ok: boolean; canonicalUrl: string; origin: string } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { ok: false, canonicalUrl: "", origin: "" };
    }
    if (BLOCKED_ACTIVITY_HOST_RE.test(parsed.hostname)) {
      return { ok: false, canonicalUrl: "", origin: "" };
    }
    parsed.hash = "";
    const kept: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (TRACKING_QUERY_PARAM_RE.test(k) || SENSITIVE_QUERY_PARAM_RE.test(k)) continue;
      kept.push([k, v]);
    }
    parsed.search = "";
    for (const [k, v] of kept) parsed.searchParams.append(k, v);
    return { ok: true, canonicalUrl: parsed.toString(), origin: parsed.origin };
  } catch {
    return { ok: false, canonicalUrl: "", origin: "" };
  }
}

const TEMPORAL_STOPWORDS = new Set([
  "what", "was", "that", "the", "page", "site", "article", "doc", "docs", "read", "saw",
  "viewed", "visited", "opened", "about", "did", "earlier", "today", "yesterday", "morning",
  "last", "week", "past", "days", "ago", "from", "with", "this", "where", "find",
]);

/**
 * Extracts a relative time window from natural queries like "yesterday", "today",
 * "last week", or "past 3 days", returning both the timestamp range and cleaned topic query.
 */
export function parseTemporalWindowFromQuery(
  rawQuery: string,
  nowMs = Date.now(),
): { minVisitedAt?: number; maxVisitedAt?: number; topicQuery: string } {
  const DAY = 24 * 60 * 60 * 1000;
  const q = rawQuery || "";
  let minVisitedAt: number | undefined;
  let maxVisitedAt: number | undefined;

  if (/\byesterday\b/i.test(q)) {
    const startOfToday = new Date(nowMs);
    startOfToday.setHours(0, 0, 0, 0);
    maxVisitedAt = startOfToday.getTime();
    minVisitedAt = maxVisitedAt - DAY;
  } else if (/\b(?:today|this\s+morning|earlier\s+today)\b/i.test(q)) {
    const startOfToday = new Date(nowMs);
    startOfToday.setHours(0, 0, 0, 0);
    minVisitedAt = startOfToday.getTime();
  } else if (/\blast\s+week\b/i.test(q)) {
    minVisitedAt = nowMs - 8 * DAY;
  } else {
    const m = /\b(?:past|last)\s+(\d{1,2})\s+days?\b/i.exec(q);
    if (m?.[1]) {
      const days = Math.max(1, Math.min(30, Number(m[1])));
      minVisitedAt = nowMs - days * DAY;
    }
  }

  const cleanedTokens = q
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !TEMPORAL_STOPWORDS.has(t));

  return {
    minVisitedAt,
    maxVisitedAt,
    topicQuery: cleanedTokens.join(" "),
  };
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = (raw || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !TEMPORAL_STOPWORDS.has(t))
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

/**
 * Lightweight Local Activity Source Cards (`activity_windows` + `source_cards` + FTS5).
 *
 * Privacy invariants:
 * - Strictly opt-in (`enabled` defaults to false until explicitly enabled by owner)
 * - Strictly Incognito-excluded and Keep-Out-excluded
 * - Automatically skips auth/login/localhost origins and scrubs secrets before writing
 * - Enforces a 30-day rolling retention window and 5,000-card cap
 */
export class ActivityMemoryStore {
  private readonly db: NormalizedActivityDb;
  private enabled: boolean;

  constructor(db: ActivityDbInput, opts?: { enabled?: boolean }) {
    this.db = normalizeActivityDb(db);
    this.enabled = opts?.enabled === true;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS activity_windows (
        window_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        origin TEXT NOT NULL,
        title TEXT NOT NULL,
        workspace_id TEXT NOT NULL DEFAULT 'general',
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        dwell_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_activity_windows_ended ON activity_windows(ended_at DESC);

      CREATE TABLE IF NOT EXISTS source_cards (
        card_id TEXT PRIMARY KEY,
        url TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        keywords TEXT NOT NULL DEFAULT '',
        workspace_id TEXT NOT NULL DEFAULT 'general',
        visited_at INTEGER NOT NULL,
        dwell_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_source_cards_visited ON source_cards(visited_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS source_cards_fts USING fts5(
        title,
        summary,
        keywords,
        origin,
        content='source_cards',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS trg_source_cards_ai AFTER INSERT ON source_cards BEGIN
        INSERT INTO source_cards_fts(rowid, title, summary, keywords, origin)
        VALUES (new.rowid, new.title, new.summary, new.keywords, new.origin);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_source_cards_ad AFTER DELETE ON source_cards BEGIN
        INSERT INTO source_cards_fts(source_cards_fts, rowid, title, summary, keywords, origin)
        VALUES ('delete', old.rowid, old.title, old.summary, old.keywords, old.origin);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_source_cards_au AFTER UPDATE ON source_cards BEGIN
        INSERT INTO source_cards_fts(source_cards_fts, rowid, title, summary, keywords, origin)
        VALUES ('delete', old.rowid, old.title, old.summary, old.keywords, old.origin);
        INSERT INTO source_cards_fts(rowid, title, summary, keywords, origin)
        VALUES (new.rowid, new.title, new.summary, new.keywords, new.origin);
      END;
    `);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled === true;
  }

  recordVisit(input: ActivityVisitInput): { recorded: boolean; cardId?: string; reason?: string } {
    if (!this.enabled) return { recorded: false, reason: "opt_in_disabled" };
    if (input.isIncognito) return { recorded: false, reason: "incognito_excluded" };
    if (input.isKeepOut) return { recorded: false, reason: "keep_out_excluded" };

    const check = canonicalizeActivityUrl(input.url);
    if (!check.ok) return { recorded: false, reason: "non_trackable_url" };

    const canonicalUrl = check.canonicalUrl;
    const now = input.visitedAt ?? Date.now();
    const dwellMs = Math.max(0, Math.floor(input.dwellMs ?? MIN_DWELL_MS_FOR_CARD));
    const workspaceId = (input.workspaceId || "general").trim().slice(0, 64);
    const safeTitle = redactSecretText((input.title || check.origin).trim()).slice(0, 200);
    const safeSummary = redactSecretText((input.summary || "").trim()).slice(0, 1_200);
    const safeKeywords = redactSecretText((input.keywords ?? []).join(" ").trim()).slice(0, 400);

    // Coalesce consecutive visits to the same canonical URL within 5 minutes into one dwell window
    const coalesceCutoff = now - 5 * 60_000;
    const existingWin = this.db.all<{ window_id: string }>(
      `SELECT window_id FROM activity_windows
       WHERE url = ? AND workspace_id = ? AND ended_at >= ?
       ORDER BY ended_at DESC LIMIT 1`,
      canonicalUrl,
      workspaceId,
      coalesceCutoff,
    )[0];

    if (existingWin?.window_id) {
      this.db.run(
        `UPDATE activity_windows
         SET title = ?, ended_at = MAX(ended_at, ?), dwell_ms = dwell_ms + ?
         WHERE window_id = ?`,
        safeTitle,
        now,
        dwellMs,
        existingWin.window_id,
      );
    } else {
      const windowId = `win-${crypto.randomBytes(6).toString("hex")}`;
      this.db.run(
        `INSERT INTO activity_windows (window_id, url, origin, title, workspace_id, started_at, ended_at, dwell_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        windowId,
        canonicalUrl,
        check.origin,
        safeTitle,
        workspaceId,
        Math.max(0, now - dwellMs),
        now,
        dwellMs,
      );
    }

    if (dwellMs < MIN_DWELL_MS_FOR_CARD && !safeSummary) {
      return { recorded: true };
    }

    const cardId = `card-${crypto.createHash("sha256").update(canonicalUrl).digest("hex").slice(0, 16)}`;
    this.db.run(
      `INSERT INTO source_cards (card_id, url, origin, title, summary, keywords, workspace_id, visited_at, dwell_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET
         title = excluded.title,
         summary = CASE WHEN length(excluded.summary) > 0 THEN excluded.summary ELSE source_cards.summary END,
         keywords = CASE WHEN length(excluded.keywords) > 0 THEN excluded.keywords ELSE source_cards.keywords END,
         workspace_id = excluded.workspace_id,
         visited_at = excluded.visited_at,
         dwell_ms = source_cards.dwell_ms + excluded.dwell_ms`,
      cardId,
      canonicalUrl,
      check.origin,
      safeTitle,
      safeSummary,
      safeKeywords,
      workspaceId,
      now,
      dwellMs,
    );

    return { recorded: true, cardId };
  }

  searchSourceCards(
    query: string,
    opts?: { workspaceId?: string; limit?: number; nowMs?: number },
  ): ActivitySourceCard[] {
    if (!this.enabled) return [];
    const limit = Math.max(1, Math.min(30, Math.floor(opts?.limit ?? 8)));
    const nowMs = opts?.nowMs ?? Date.now();
    const temporal = parseTemporalWindowFromQuery(query, nowMs);
    const ftsQuery = sanitizeFtsQuery(temporal.topicQuery || query);

    const timeClauses: string[] = [];
    const timeParams: SqlBindValue[] = [];
    if (temporal.minVisitedAt !== undefined) {
      timeClauses.push("sc.visited_at >= ?");
      timeParams.push(temporal.minVisitedAt);
    }
    if (temporal.maxVisitedAt !== undefined) {
      timeClauses.push("sc.visited_at < ?");
      timeParams.push(temporal.maxVisitedAt);
    }
    if (opts?.workspaceId) {
      timeClauses.push("sc.workspace_id = ?");
      timeParams.push(opts.workspaceId);
    }

    // Pure temporal browsing-timeline fallback ("what did I read yesterday?")
    if (!ftsQuery) {
      if (temporal.minVisitedAt === undefined && temporal.maxVisitedAt === undefined) {
        return [];
      }
      try {
        const whereSql = timeClauses.length ? `WHERE ${timeClauses.join(" AND ")}` : "";
        const rows = this.db.all<{
          card_id: string;
          url: string;
          origin: string;
          title: string;
          summary: string;
          keywords: string;
          workspace_id: string;
          visited_at: number;
          dwell_ms: number;
        }>(
          `SELECT sc.card_id, sc.url, sc.origin, sc.title, sc.summary, sc.keywords, sc.workspace_id, sc.visited_at, sc.dwell_ms
           FROM source_cards sc
           ${whereSql}
           ORDER BY sc.dwell_ms DESC, sc.visited_at DESC
           LIMIT ?`,
          ...timeParams,
          limit,
        );
        return rows.map((r) => ({
          cardId: r.card_id,
          url: r.url,
          origin: r.origin,
          title: r.title,
          summary: r.summary,
          keywords: r.keywords,
          workspaceId: r.workspace_id,
          visitedAt: r.visited_at,
          dwellMs: r.dwell_ms,
          score: Number(Math.log2(Math.max(2, r.dwell_ms / 1000)).toFixed(4)),
        }));
      } catch {
        return [];
      }
    }

    try {
      const extraWhere = timeClauses.length ? ` AND ${timeClauses.join(" AND ")}` : "";
      const sql = `SELECT sc.card_id, sc.url, sc.origin, sc.title, sc.summary, sc.keywords, sc.workspace_id, sc.visited_at, sc.dwell_ms,
                          bm25(source_cards_fts, 4.0, 2.0, 2.5, 1.5) AS rank
                   FROM source_cards_fts
                   JOIN source_cards sc ON sc.rowid = source_cards_fts.rowid
                   WHERE source_cards_fts MATCH ?${extraWhere}
                   ORDER BY rank ASC, sc.visited_at DESC
                   LIMIT ?`;

      const rows = this.db.all<{
        card_id: string;
        url: string;
        origin: string;
        title: string;
        summary: string;
        keywords: string;
        workspace_id: string;
        visited_at: number;
        dwell_ms: number;
        rank: number;
      }>(sql, ftsQuery, ...timeParams, limit);

      return rows.map((r) => {
        const ageDays = Math.max(0, (nowMs - r.visited_at) / (24 * 60 * 60 * 1000));
        const recencyFactor = 1 / (1 + ageDays / 14);
        const bm25Mag = Math.max(0.1, Math.abs(Number(r.rank ?? 1)));
        return {
          cardId: r.card_id,
          url: r.url,
          origin: r.origin,
          title: r.title,
          summary: r.summary,
          keywords: r.keywords,
          workspaceId: r.workspace_id,
          visitedAt: r.visited_at,
          dwellMs: r.dwell_ms,
          score: Number((bm25Mag * recencyFactor).toFixed(4)),
        };
      });
    } catch {
      return [];
    }
  }

  pruneExpired(nowMs = Date.now()): { deletedWindows: number; deletedCards: number } {
    const cutoff = nowMs - RETENTION_MS;
    const wRes = this.db.run("DELETE FROM activity_windows WHERE ended_at < ?", cutoff);
    const cRes = this.db.run("DELETE FROM source_cards WHERE visited_at < ?", cutoff);
    // Cap total cards at MAX_SOURCE_CARDS keeping the most recently visited
    const overflow = this.db.run(
      `DELETE FROM source_cards
       WHERE card_id NOT IN (
         SELECT card_id FROM source_cards ORDER BY visited_at DESC LIMIT ?
       )`,
      MAX_SOURCE_CARDS,
    );
    return {
      deletedWindows: Number(wRes.changes ?? 0),
      deletedCards: Number(cRes.changes ?? 0) + Number(overflow.changes ?? 0),
    };
  }

  clearAll(): void {
    this.db.exec("DELETE FROM activity_windows; DELETE FROM source_cards;");
  }
}
