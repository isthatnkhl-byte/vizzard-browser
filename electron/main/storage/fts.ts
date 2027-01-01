import type { HistoryRecord } from "../../../shared/types";
import type { DatabaseClientPort, SqlBindValue } from "../ports/storage";

export interface FtsQueryOptions {
  operator?: "OR" | "AND";
  prefixLastToken?: boolean;
  maxTokens?: number;
}

export interface MessageFtsHit {
  id: string;
  role: string;
  text: string;
  excerpt: string;
  shortened: boolean;
  threadId: string | null;
  createdAt: string;
  rank: number;
  idfScore?: number;
}

export interface MessageSearchPage {
  hits: MessageFtsHit[];
  totalMatches: number;
  complete: boolean;
  nextCursor: string | null;
  contextMessages?: MessageWindowItem[];
}

export interface MessageWindowItem {
  id: string;
  role: string;
  text: string;
  shortened: boolean;
  turnId: string | null;
  createdAt: string;
  match: boolean;
}

export interface MemoryFtsHit {
  id: string;
  area: string;
  slug: string;
  title: string;
  text: string;
  excerpt: string;
  rank: number;
}

/**
 * Sanitizes arbitrary user input into a safe SQLite FTS5 MATCH expression.
 * Neutralizes FTS5 reserved operators (`AND`, `OR`, `NOT`, `NEAR`), column filters (`col:`),
 * unbalanced quotes, and punctuation that would otherwise throw syntax errors.
 */
export function buildFtsMatchQuery(
  rawQuery: string,
  options: FtsQueryOptions = {},
): string | null {
  const tokens = rawQuery.normalize("NFC").match(/[\p{L}\p{M}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) {
    return null;
  }

  const limit = Math.max(1, Math.min(32, Math.floor(options.maxTokens ?? 16)));
  const bounded = tokens.slice(0, limit);
  const joiner = options.operator === "AND" ? " AND " : " OR ";

  return bounded
    .map((token, idx) => {
      const escaped = `"${token.replace(/"/g, "\"\"")}"`;
      const isLast = idx === bounded.length - 1;
      if (options.prefixLastToken && isLast && token.length >= 2) {
        return `${escaped}*`;
      }
      return escaped;
    })
    .join(joiner);
}

/**
 * Queries `browser_history_fts` with BM25 relevance ranking and recency tie-breaker.
 */
export function searchHistoryFts(
  client: DatabaseClientPort,
  workspaceId: string,
  rawQuery: string,
  limit = 25,
): HistoryRecord[] {
  const match = buildFtsMatchQuery(rawQuery, { operator: "OR", prefixLastToken: true });
  if (!match) return [];
  const capped = Math.max(1, Math.min(200, Math.floor(limit)));
  return client.all<HistoryRecord>(
    `SELECT h.id, h.url, h.title, h.visited_at AS visitedAt
     FROM browser_history_fts f
     JOIN browser_history h ON h.rowid = f.rowid
     WHERE browser_history_fts MATCH ? AND h.workspace_id = ?
     ORDER BY bm25(browser_history_fts), h.visited_at DESC
     LIMIT ?`,
    match,
    workspaceId,
    capped,
  );
}

/**
 * Queries `messages_fts` across visible messages with BM25 ranking and snippet extraction.
 */
export function searchMessagesFts(
  client: DatabaseClientPort,
  ownerId: string,
  rawQuery: string,
  opts: {
    limit?: number;
    operator?: "OR" | "AND";
    role?: string;
    fromIso?: string;
    toIso?: string;
    useIdfWeights?: boolean;
  } = {},
): MessageFtsHit[] {
  const match = buildFtsMatchQuery(rawQuery, { operator: opts.operator ?? "OR" });
  const capped = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)));

  const scopeClauses = ["m.owner_id = ?", "m.hidden_at IS NULL"];
  const scopeParams: SqlBindValue[] = [ownerId];
  if (opts.role) {
    scopeClauses.push("m.role = ?");
    scopeParams.push(opts.role);
  }
  if (opts.fromIso) {
    scopeClauses.push("m.created_at >= ?");
    scopeParams.push(opts.fromIso);
  }
  if (opts.toIso) {
    scopeClauses.push("m.created_at <= ?");
    scopeParams.push(opts.toIso);
  }

  let rows: Array<{
    id: string;
    role: string;
    text: string;
    excerpt: string;
    threadId: string | null;
    createdAt: string;
    rank: number;
  }> = [];

  if (match) {
    const clauses = ["messages_fts MATCH ?", ...scopeClauses];
    const params: SqlBindValue[] = [match, ...scopeParams, capped];
    rows = client.all<{
      id: string;
      role: string;
      text: string;
      excerpt: string;
      threadId: string | null;
      createdAt: string;
      rank: number;
    }>(
      `SELECT m.id, m.role, m.text,
              snippet(messages_fts, 0, '[', ']', ' ... ', 24) AS excerpt,
              m.thread_id AS threadId, m.created_at AS createdAt,
              bm25(messages_fts) AS rank
       FROM messages_fts f
       JOIN messages m ON m.rowid = f.rowid
       WHERE ${clauses.join(" AND ")}
       ORDER BY rank, m.created_at DESC, m.id DESC
       LIMIT ?`,
      ...params,
    );
  }

  // Fallback for unspaced CJK queries where SQLite unicode61 cannot tokenize substrings
  if (rows.length === 0 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(rawQuery)) {
    const cjkSegments = [
      ...new Set(
        (rawQuery.normalize("NFC").match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{1,8}/gu) ?? []),
      ),
    ].slice(0, 6);
    if (cjkSegments.length > 0) {
      const likeClauses = cjkSegments.map(() => "m.text LIKE ? ESCAPE '\\'");
      const likeParams = cjkSegments.map((seg) => `%${seg.replace(/[\\%_]/g, "\\$&")}%`);
      rows = client.all<{
        id: string;
        role: string;
        text: string;
        excerpt: string;
        threadId: string | null;
        createdAt: string;
        rank: number;
      }>(
        `SELECT m.id, m.role, m.text,
                substr(m.text, 1, 240) AS excerpt,
                m.thread_id AS threadId, m.created_at AS createdAt,
                0.0 AS rank
         FROM messages m
         WHERE (${likeClauses.join(" OR ")}) AND ${scopeClauses.join(" AND ")}
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
        ...likeParams,
        ...scopeParams,
        capped,
      );
    }
  }

  const distinctTerms = [
    ...new Set(
      (rawQuery.normalize("NFC").match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []).map((t) => t.toLowerCase()),
    ),
  ].slice(0, 16);

  if (opts.useIdfWeights !== false && distinctTerms.length > 1 && rows.length > 0) {
    const corpusRow = client.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM messages m WHERE ${scopeClauses.join(" AND ")}`,
      ...scopeParams,
    );
    const corpusSize = Math.max(1, Number(corpusRow?.n ?? rows.length));
    const termWeights: Array<{ term: string; idf: number }> = [];
    for (const term of distinctTerms) {
      const termMatch = `"${term.replace(/"/g, "\"\"")}"`;
      const dfRow = client.get<{ df: number }>(
        `SELECT COUNT(*) AS df
         FROM messages_fts f
         JOIN messages m ON m.rowid = f.rowid
         WHERE messages_fts MATCH ? AND ${scopeClauses.join(" AND ")}`,
        termMatch,
        ...scopeParams,
      );
      const df = Math.max(0, Number(dfRow?.df ?? 0));
      if (df > 0) {
        const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5));
        termWeights.push({ term, idf });
      }
    }

    const scored = rows.map((r) => {
      const lowerText = r.text.toLowerCase();
      let idfScore = 0;
      for (const { term, idf } of termWeights) {
        if (lowerText.includes(term)) {
          idfScore += idf;
        }
      }
      return {
        ...r,
        shortened: r.text.length > 1200,
        idfScore,
      };
    });

    scored.sort((a, b) => {
      if (Math.abs(b.idfScore - a.idfScore) > 1e-6) {
        return b.idfScore - a.idfScore;
      }
      if (a.rank !== b.rank) return a.rank - b.rank;
      return b.createdAt === a.createdAt
        ? b.id.localeCompare(a.id)
        : b.createdAt.localeCompare(a.createdAt);
    });
    return scored;
  }

  return rows.map((r) => ({
    ...r,
    shortened: r.text.length > 1200,
  }));
}

/**
 * Paginated message FTS search with cursor, date window, optional `+-1` neighbor expansion,
 * and total match count for history pagination semantics.
 */
export function searchMessagesFtsPaginated(
  client: DatabaseClientPort,
  ownerId: string,
  rawQuery: string,
  opts: {
    limit?: number;
    cursorId?: string;
    fromIso?: string;
    toIso?: string;
    order?: "relevance" | "newest";
    includeNeighbors?: boolean;
  } = {},
): MessageSearchPage {
  const match = buildFtsMatchQuery(rawQuery, { operator: "OR" });
  if (!match) {
    return { hits: [], totalMatches: 0, complete: true, nextCursor: null };
  }

  const allHits = searchMessagesFts(client, ownerId, rawQuery, {
    limit: 200,
    fromIso: opts.fromIso,
    toIso: opts.toIso,
  });

  const sorted =
    opts.order === "newest"
      ? [...allHits].sort((a, b) =>
          b.createdAt === a.createdAt
            ? b.id.localeCompare(a.id)
            : b.createdAt.localeCompare(a.createdAt),
        )
      : allHits;

  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
  let startIndex = 0;
  if (opts.cursorId) {
    const idx = sorted.findIndex((h) => h.id === opts.cursorId);
    if (idx < 0) {
      throw new Error("This history cursor does not match the search.");
    }
    startIndex = idx + 1;
  }

  const slice = sorted.slice(startIndex, startIndex + limit + 1);
  const picked = slice.slice(0, limit);
  const hasMore = slice.length > limit;

  let contextMessages: MessageWindowItem[] | undefined;
  if (opts.includeNeighbors && picked.length > 0) {
    const dedup = new Map<string, MessageWindowItem>();
    for (const hit of picked) {
      for (const item of getMessagesAround(client, ownerId, hit.id, 1)) {
        const existing = dedup.get(item.id);
        dedup.set(item.id, existing ? { ...existing, match: existing.match || item.match } : item);
      }
    }
    contextMessages = [...dedup.values()].sort((a, b) =>
      a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt),
    );
  }

  return {
    hits: picked,
    totalMatches: sorted.length,
    complete: !hasMore,
    nextCursor: hasMore && picked.length > 0 ? picked[picked.length - 1].id : null,
    ...(contextMessages ? { contextMessages } : {}),
  };
}

/**
 * Fetches +-radius visible context messages surrounding a target message or turn ID.
 */
export function getMessagesAround(
  client: DatabaseClientPort,
  ownerId: string,
  targetId: string,
  radius = 5,
): MessageWindowItem[] {
  const hit = client.get<{
    id: string;
    thread_id: string | null;
    created_at: string;
  }>(
    `SELECT m.id, m.thread_id, m.created_at
     FROM messages m
     WHERE m.id = ? AND m.owner_id = ? AND m.hidden_at IS NULL
     UNION ALL
     SELECT m.id, m.thread_id, m.created_at
     FROM messages m
     WHERE m.turn_id = ? AND m.owner_id = ? AND m.hidden_at IS NULL
     ORDER BY created_at ASC, id ASC
     LIMIT 1`,
    targetId,
    ownerId,
    targetId,
    ownerId,
  );

  if (!hit) {
    throw new Error("This history result is unavailable.");
  }

  const cap = Math.max(0, Math.min(20, Math.floor(radius)));
  const threadFilter = hit.thread_id ? "thread_id = ?" : "thread_id IS NULL";
  const threadParams: SqlBindValue[] = hit.thread_id ? [hit.thread_id] : [];

  const before =
    cap > 0
      ? client.all<{
          id: string;
          role: string;
          text: string;
          turnId: string | null;
          createdAt: string;
        }>(
          `SELECT id, role, substr(text, 1, 6000) AS text, turn_id AS turnId, created_at AS createdAt
           FROM messages
           WHERE owner_id = ? AND ${threadFilter} AND hidden_at IS NULL
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
          ownerId,
          ...threadParams,
          hit.created_at,
          hit.created_at,
          hit.id,
          cap,
        ).reverse()
      : [];

  const target = client.get<{
    id: string;
    role: string;
    text: string;
    turnId: string | null;
    createdAt: string;
  }>(
    `SELECT id, role, text, turn_id AS turnId, created_at AS createdAt
     FROM messages WHERE id = ?`,
    hit.id,
  );

  const after =
    cap > 0
      ? client.all<{
          id: string;
          role: string;
          text: string;
          turnId: string | null;
          createdAt: string;
        }>(
          `SELECT id, role, substr(text, 1, 6000) AS text, turn_id AS turnId, created_at AS createdAt
           FROM messages
           WHERE owner_id = ? AND ${threadFilter} AND hidden_at IS NULL
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC
           LIMIT ?`,
          ownerId,
          ...threadParams,
          hit.created_at,
          hit.created_at,
          hit.id,
          cap,
        )
      : [];

  const rows: MessageWindowItem[] = [];
  for (const row of before) {
    rows.push({ ...row, shortened: row.text.length >= 6000, match: false });
  }
  if (target) {
    rows.push({ ...target, shortened: false, match: true });
  }
  for (const row of after) {
    rows.push({ ...row, shortened: row.text.length >= 6000, match: false });
  }
  return rows;
}

/**
 * Queries `memory_fts` across non-archived owner memory notes with title/body BM25 weighting and snippet preview.
 */
export function searchMemoryFts(
  client: DatabaseClientPort,
  ownerId: string,
  rawQuery: string,
  opts: { area?: string; limit?: number; operator?: "OR" | "AND"; prefixLastToken?: boolean } = {},
): MemoryFtsHit[] {
  const match = buildFtsMatchQuery(rawQuery, {
    operator: opts.operator ?? "OR",
    prefixLastToken: opts.prefixLastToken,
  });
  if (!match) return [];
  const capped = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
  if (opts.area) {
    return client.all<MemoryFtsHit>(
      `SELECT me.id, me.area, me.slug, me.title, me.text,
              snippet(memory_fts, 1, '[', ']', ' ... ', 20) AS excerpt,
              bm25(memory_fts, 2.0, 1.0) AS rank
       FROM memory_fts f
       JOIN memory_entries me ON me.rowid = f.rowid
       WHERE memory_fts MATCH ? AND me.owner_id = ? AND me.archived_at IS NULL AND me.area = ?
       ORDER BY rank, me.updated_at DESC
       LIMIT ?`,
      match,
      ownerId,
      opts.area,
      capped,
    );
  }
  return client.all<MemoryFtsHit>(
    `SELECT me.id, me.area, me.slug, me.title, me.text,
            snippet(memory_fts, 1, '[', ']', ' ... ', 20) AS excerpt,
            bm25(memory_fts, 2.0, 1.0) AS rank
     FROM memory_fts f
     JOIN memory_entries me ON me.rowid = f.rowid
     WHERE memory_fts MATCH ? AND me.owner_id = ? AND me.archived_at IS NULL
     ORDER BY rank, me.updated_at DESC
     LIMIT ?`,
    match,
    ownerId,
    capped,
  );
}
