import { z } from "zod";
import type { VizzardDatabasePort } from "../ports/storage";
import {
  buildFtsMatchQuery,
  getMessagesAround,
  searchMessagesFts,
  type MessageWindowItem,
} from "../storage/fts";
import { unsafeMemoryText } from "./memoryTree";

export const HISTORY_SEARCH_PAGE_SIZE = 20;
export const HISTORY_SNIPPET_MAX_CHARS = 1200;

const historySearchInputSchema = z
  .object({
    query: z.string().trim().min(1).max(4000).optional(),
    cursor: z.string().trim().min(1).max(128).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    around: z.string().trim().min(1).max(128).optional(),
    role: z.enum(["user", "assistant"]).optional(),
    order: z.enum(["relevance", "newest"]).default("relevance"),
    limit: z.number().int().min(1).max(50).default(HISTORY_SEARCH_PAGE_SIZE),
  })
  .refine((v) => Boolean(v.query || v.around || v.from || v.to), {
    message: "Provide a query, date range (from/to), or around message id.",
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    message: "Start date must not follow end date.",
  });

export type HistorySearchInput = z.input<typeof historySearchInputSchema>;

export interface HistorySearchMessage {
  id: string;
  role: string;
  text: string;
  shortened: boolean;
  createdAt: string;
  match: boolean;
  turnId?: string | null;
}

export interface HistorySearchResult {
  messages: HistorySearchMessage[];
  totalMatches: number;
  complete: boolean;
  nextCursor: string | null;
}

/**
 * Extracts a query-centered excerpt bounded to `maxChars` when a message exceeds the limit.
 */
function buildQueryExcerpt(text: string, query: string | undefined, maxChars = HISTORY_SNIPPET_MAX_CHARS): {
  text: string;
  shortened: boolean;
} {
  if (text.length <= maxChars) {
    return { text, shortened: false };
  }
  const tokens = (query ?? "")
    .normalize("NFC")
    .match(/[\p{L}\p{M}\p{N}_]{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)
    ?.map((t) => t.toLowerCase()) ?? [];

  const lower = text.toLowerCase();
  let bestPos = -1;
  for (const tok of tokens) {
    const idx = lower.indexOf(tok);
    if (idx >= 0 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos < 0) {
    return {
      text: `${text.slice(0, maxChars - 3).trimEnd()}...`,
      shortened: true,
    };
  }

  const lead = Math.floor(maxChars * 0.35);
  const start = Math.max(0, bestPos - lead);
  const end = Math.min(text.length, start + maxChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  const budget = Math.max(40, maxChars - prefix.length - suffix.length);
  return {
    text: `${prefix}${text.slice(start, start + budget)}${suffix}`,
    shortened: true,
  };
}

/**
 * Creates a Vizzard-native SQLite FTS5 Robertson-Walker IDF history search function.
 * Supports cursor pagination, optional `role` filtering (e.g., `user` in personalize mode),
 * `+-1` adjacent context expansion, date windows, and `unsafeMemoryText` secret filtering.
 */
export function createHistorySearch(options: {
  database: VizzardDatabasePort;
  ownerId?: string;
  includeNeighbors?: boolean;
}) {
  const ownerId = options.ownerId ?? "owner-local";
  const includeNeighbors = options.includeNeighbors !== false;

  return function searchHistory(raw: HistorySearchInput): HistorySearchResult {
    const parsed = historySearchInputSchema.parse(raw);
    if (options.database.isClosed()) {
      return { messages: [], totalMatches: 0, complete: true, nextCursor: null };
    }

    const client = options.database.primary;

    if (parsed.around) {
      const windowItems = getMessagesAround(client, ownerId, parsed.around, 5);
      const messages = windowItems
        .filter((item) => !unsafeMemoryText(item.text))
        .map((item) => {
          const snippet = buildQueryExcerpt(item.text, parsed.query);
          return {
            id: item.id,
            role: item.role,
            text: snippet.text,
            shortened: item.shortened || snippet.shortened,
            createdAt: item.createdAt,
            match: item.match,
            turnId: item.turnId,
          };
        });
      return {
        messages,
        totalMatches: messages.some((m) => m.match) ? 1 : 0,
        complete: true,
        nextCursor: null,
      };
    }

    const fromIso = parsed.from ? `${parsed.from}T00:00:00.000Z` : undefined;
    const toIso = parsed.to ? `${parsed.to}T23:59:59.999Z` : undefined;

    let rankedHits: Array<{
      id: string;
      role: string;
      text: string;
      createdAt: string;
      shortened: boolean;
    }> = [];

    if (parsed.query) {
      const match = buildFtsMatchQuery(parsed.query, { operator: "OR" });
      if (!match) {
        return { messages: [], totalMatches: 0, complete: true, nextCursor: null };
      }
      const ftsHits = searchMessagesFts(client, ownerId, parsed.query, {
        limit: 200,
        role: parsed.role,
        fromIso,
        toIso,
        useIdfWeights: true,
      });
      rankedHits = ftsHits.filter((h) => !unsafeMemoryText(h.text));
      if (parsed.order === "newest") {
        rankedHits.sort((a, b) =>
          b.createdAt === a.createdAt
            ? b.id.localeCompare(a.id)
            : b.createdAt.localeCompare(a.createdAt),
        );
      }
    } else {
      // Date-range browse without keyword query
      const clauses = ["owner_id = ?", "hidden_at IS NULL"];
      const params: Array<string | number> = [ownerId];
      if (parsed.role) {
        clauses.push("role = ?");
        params.push(parsed.role);
      }
      if (fromIso) {
        clauses.push("created_at >= ?");
        params.push(fromIso);
      }
      if (toIso) {
        clauses.push("created_at <= ?");
        params.push(toIso);
      }
      const rows = client.all<{
        id: string;
        role: string;
        text: string;
        createdAt: string;
      }>(
        `SELECT id, role, text, created_at AS createdAt
         FROM messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, id DESC
         LIMIT 200`,
        ...params,
      );
      rankedHits = rows
        .filter((r) => !unsafeMemoryText(r.text))
        .map((r) => ({ ...r, shortened: r.text.length > HISTORY_SNIPPET_MAX_CHARS }));
    }

    let startIdx = 0;
    if (parsed.cursor) {
      const idx = rankedHits.findIndex((h) => h.id === parsed.cursor);
      if (idx < 0) {
        return {
          messages: [],
          totalMatches: rankedHits.length,
          complete: true,
          nextCursor: null,
        };
      }
      startIdx = idx + 1;
    }

    const slice = rankedHits.slice(startIdx, startIdx + parsed.limit + 1);
    const picked = slice.slice(0, parsed.limit);
    const hasMore = slice.length > parsed.limit;
    const nextCursor = hasMore && picked.length > 0 ? picked[picked.length - 1]!.id : null;

    if (picked.length === 0) {
      return {
        messages: [],
        totalMatches: rankedHits.length,
        complete: true,
        nextCursor: null,
      };
    }

    // Expand +-1 adjacent neighbor messages per hit when searching with a query.
    const expandedById = new Map<string, HistorySearchMessage & { orderRank: number }>();
    const addCandidate = (
      item: {
        id: string;
        role: string;
        text: string;
        createdAt: string;
        shortened: boolean;
        match: boolean;
        turnId?: string | null;
      },
      orderRank: number,
    ) => {
      if (unsafeMemoryText(item.text)) return;
      if (parsed.role && item.role !== parsed.role) return;
      const snippet = buildQueryExcerpt(item.text, parsed.query);
      const prev = expandedById.get(item.id);
      if (prev) {
        prev.match = prev.match || item.match;
        prev.orderRank = Math.min(prev.orderRank, orderRank);
        return;
      }
      expandedById.set(item.id, {
        id: item.id,
        role: item.role,
        text: snippet.text,
        shortened: item.shortened || snippet.shortened,
        createdAt: item.createdAt,
        match: item.match,
        turnId: item.turnId,
        orderRank,
      });
    };

    for (let i = 0; i < picked.length; i += 1) {
      const hit = picked[i]!;
      if (includeNeighbors && parsed.query) {
        try {
          const neighbors: MessageWindowItem[] = getMessagesAround(client, ownerId, hit.id, 1);
          for (const n of neighbors) {
            addCandidate(
              {
                id: n.id,
                role: n.role,
                text: n.text,
                createdAt: n.createdAt,
                shortened: n.shortened,
                match: n.match || n.id === hit.id,
                turnId: n.turnId,
              },
              i,
            );
          }
          continue;
        } catch {
          // Fall back to the hit alone if neighbor lookup fails
        }
      }
      addCandidate(
        {
          id: hit.id,
          role: hit.role,
          text: hit.text,
          createdAt: hit.createdAt,
          shortened: hit.shortened,
          match: true,
        },
        i,
      );
    }

    const messages: HistorySearchMessage[] = [...expandedById.values()]
      .sort((a, b) => {
        if (a.orderRank !== b.orderRank) return a.orderRank - b.orderRank;
        return a.createdAt === b.createdAt
          ? a.id.localeCompare(b.id)
          : a.createdAt.localeCompare(b.createdAt);
      })
      .map(({ orderRank: _rank, ...rest }) => rest);

    return {
      messages,
      totalMatches: rankedHits.length,
      complete: !hasMore,
      nextCursor,
    };
  };
}
