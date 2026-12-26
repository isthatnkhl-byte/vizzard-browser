import crypto from "node:crypto";
import type { VizzardDatabasePort } from "../ports";

export type CachedActionKind = "click" | "type";

export interface CachedActionLocator {
  id: string;
  origin: string;
  pathPattern: string;
  intentKey: string;
  actionKind: CachedActionKind;
  role?: string;
  name?: string;
  selector?: string;
  frameId?: string;
  hits: number;
  misses: number;
  consecutiveFailures: number;
  lastUsedAt?: string;
  updatedAt: string;
}

const MAX_CONSECUTIVE_FAILURES = 3;

export function normalizeIntentKey(raw: string): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

/**
 * Extracts origin and generalizes dynamic URL path segments (IDs, UUIDs, long hex tokens)
 * so repeated flows across records (e.g. /issues/42 and /issues/99) share one cache key.
 * Query strings, hashes, and credentials are always stripped.
 */
export function normalizeActionCacheUrl(
  rawUrl: string,
): { origin: string; pathPattern: string } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const segments = parsed.pathname.split("/").map((seg) => {
      if (!seg) return "";
      if (/^\d+$/.test(seg)) return "*";
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return "*";
      if (/^[0-9a-f]{16,}$/i.test(seg)) return "*";
      return seg.toLowerCase().slice(0, 64);
    });
    const pathPattern = segments.join("/") || "/";
    return { origin: parsed.origin.toLowerCase(), pathPattern };
  } catch {
    return null;
  }
}

function makeMemoryKey(
  origin: string,
  pathPattern: string,
  intentKey: string,
  actionKind: CachedActionKind,
): string {
  return `${origin}|${pathPattern}|${actionKind}|${intentKey}`;
}

export class ActionLocatorCacheStore {
  private readonly database?: VizzardDatabasePort;
  private readonly ownerId: string;
  private readonly memoryFallback = new Map<string, CachedActionLocator>();

  constructor(opts: { database?: VizzardDatabasePort; ownerId?: string } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-default";
  }

  private hasDb(): boolean {
    return Boolean(this.database && !this.database.isClosed());
  }

  get(
    url: string,
    intent: string,
    actionKind: CachedActionKind,
  ): CachedActionLocator | null {
    const loc = normalizeActionCacheUrl(url);
    const intentKey = normalizeIntentKey(intent);
    if (!loc || !intentKey) return null;

    if (!this.hasDb()) {
      const entry = this.memoryFallback.get(
        makeMemoryKey(loc.origin, loc.pathPattern, intentKey, actionKind),
      );
      if (!entry || entry.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return null;
      return { ...entry };
    }

    const row = this.database!.primary.get<{
      id: string;
      origin: string;
      path_pattern: string;
      intent_key: string;
      action_kind: CachedActionKind;
      role: string | null;
      name: string | null;
      selector: string | null;
      frame_id: string | null;
      hits: number;
      misses: number;
      consecutive_failures: number;
      last_used_at: string | null;
      updated_at: string;
    }>(
      `SELECT id, origin, path_pattern, intent_key, action_kind, role, name, selector, frame_id,
              hits, misses, consecutive_failures, last_used_at, updated_at
         FROM action_locator_cache
        WHERE owner_id = ? AND origin = ? AND path_pattern = ? AND intent_key = ? AND action_kind = ?
          AND consecutive_failures < ?
        LIMIT 1`,
      this.ownerId,
      loc.origin,
      loc.pathPattern,
      intentKey,
      actionKind,
      MAX_CONSECUTIVE_FAILURES,
    );
    if (!row) return null;
    return {
      id: row.id,
      origin: row.origin,
      pathPattern: row.path_pattern,
      intentKey: row.intent_key,
      actionKind: row.action_kind,
      ...(row.role ? { role: row.role } : {}),
      ...(row.name ? { name: row.name } : {}),
      ...(row.selector ? { selector: row.selector } : {}),
      ...(row.frame_id ? { frameId: row.frame_id } : {}),
      hits: row.hits,
      misses: row.misses,
      consecutiveFailures: row.consecutive_failures,
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
      updatedAt: row.updated_at,
    };
  }

  save(input: {
    url: string;
    intent: string;
    actionKind: CachedActionKind;
    role?: string;
    name?: string;
    selector?: string;
    frameId?: string;
  }): CachedActionLocator | null {
    const loc = normalizeActionCacheUrl(input.url);
    const intentKey = normalizeIntentKey(input.intent);
    const role = input.role?.trim().slice(0, 80) || undefined;
    const name = input.name?.replace(/\s+/g, " ").trim().slice(0, 160) || undefined;
    const selector = input.selector?.trim().slice(0, 300) || undefined;
    const frameId = input.frameId?.trim().slice(0, 128) || undefined;
    if (!loc || !intentKey || (!selector && !(role || name))) return null;

    const nowIso = new Date().toISOString();

    if (!this.hasDb()) {
      const key = makeMemoryKey(loc.origin, loc.pathPattern, intentKey, input.actionKind);
      const prev = this.memoryFallback.get(key);
      const next: CachedActionLocator = {
        id: prev?.id ?? crypto.randomUUID(),
        origin: loc.origin,
        pathPattern: loc.pathPattern,
        intentKey,
        actionKind: input.actionKind,
        ...(role ? { role } : {}),
        ...(name ? { name } : {}),
        ...(selector ? { selector } : {}),
        ...(frameId ? { frameId } : {}),
        hits: prev?.hits ?? 0,
        misses: prev?.misses ?? 0,
        consecutiveFailures: 0,
        lastUsedAt: nowIso,
        updatedAt: nowIso,
      };
      this.memoryFallback.set(key, next);
      return { ...next };
    }

    const id = crypto.randomUUID();
    this.database!.transactionSync((tx) => {
      tx.run(
        `INSERT INTO action_locator_cache (
           id, owner_id, origin, path_pattern, intent_key, action_kind,
           role, name, selector, frame_id, hits, misses, consecutive_failures, last_used_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
         ON CONFLICT(owner_id, origin, path_pattern, intent_key, action_kind) DO UPDATE SET
           role = excluded.role,
           name = excluded.name,
           selector = excluded.selector,
           frame_id = excluded.frame_id,
           consecutive_failures = 0,
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
        id,
        this.ownerId,
        loc.origin,
        loc.pathPattern,
        intentKey,
        input.actionKind,
        role ?? null,
        name ?? null,
        selector ?? null,
        frameId ?? null,
        nowIso,
        nowIso,
      );
    });

    return this.get(input.url, intentKey, input.actionKind);
  }

  recordOutcome(id: string, ok: boolean): void {
    if (!id) return;
    const nowIso = new Date().toISOString();
    if (!this.hasDb()) {
      for (const entry of this.memoryFallback.values()) {
        if (entry.id !== id) continue;
        if (ok) {
          entry.hits += 1;
          entry.consecutiveFailures = 0;
        } else {
          entry.misses += 1;
          entry.consecutiveFailures += 1;
        }
        entry.lastUsedAt = nowIso;
        entry.updatedAt = nowIso;
        return;
      }
      return;
    }

    this.database!.transactionSync((tx) => {
      if (ok) {
        tx.run(
          `UPDATE action_locator_cache
              SET hits = hits + 1,
                  consecutive_failures = 0,
                  last_used_at = ?,
                  updated_at = ?
            WHERE owner_id = ? AND id = ?`,
          nowIso,
          nowIso,
          this.ownerId,
          id,
        );
      } else {
        tx.run(
          `UPDATE action_locator_cache
              SET misses = misses + 1,
                  consecutive_failures = consecutive_failures + 1,
                  updated_at = ?
            WHERE owner_id = ? AND id = ?`,
          nowIso,
          this.ownerId,
          id,
        );
      }
    });
  }

  list(urlOrOrigin?: string, limit = 50): CachedActionLocator[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)));
    let originFilter: string | null = null;
    if (urlOrOrigin?.trim()) {
      const parsed = normalizeActionCacheUrl(
        /^[a-z]+:\/\//i.test(urlOrOrigin.trim())
          ? urlOrOrigin.trim()
          : `https://${urlOrOrigin.trim()}`,
      );
      originFilter = parsed?.origin ?? null;
    }

    if (!this.hasDb()) {
      const all = [...this.memoryFallback.values()].filter(
        (e) => !originFilter || e.origin === originFilter,
      );
      all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return all.slice(0, cap).map((e) => ({ ...e }));
    }

    const rows = originFilter
      ? this.database!.primary.all<{
          id: string;
          origin: string;
          path_pattern: string;
          intent_key: string;
          action_kind: CachedActionKind;
          role: string | null;
          name: string | null;
          selector: string | null;
          frame_id: string | null;
          hits: number;
          misses: number;
          consecutive_failures: number;
          last_used_at: string | null;
          updated_at: string;
        }>(
          `SELECT id, origin, path_pattern, intent_key, action_kind, role, name, selector, frame_id,
                  hits, misses, consecutive_failures, last_used_at, updated_at
             FROM action_locator_cache
            WHERE owner_id = ? AND origin = ?
            ORDER BY updated_at DESC
            LIMIT ?`,
          this.ownerId,
          originFilter,
          cap,
        )
      : this.database!.primary.all<{
          id: string;
          origin: string;
          path_pattern: string;
          intent_key: string;
          action_kind: CachedActionKind;
          role: string | null;
          name: string | null;
          selector: string | null;
          frame_id: string | null;
          hits: number;
          misses: number;
          consecutive_failures: number;
          last_used_at: string | null;
          updated_at: string;
        }>(
          `SELECT id, origin, path_pattern, intent_key, action_kind, role, name, selector, frame_id,
                  hits, misses, consecutive_failures, last_used_at, updated_at
             FROM action_locator_cache
            WHERE owner_id = ?
            ORDER BY updated_at DESC
            LIMIT ?`,
          this.ownerId,
          cap,
        );

    return rows.map((row) => ({
      id: row.id,
      origin: row.origin,
      pathPattern: row.path_pattern,
      intentKey: row.intent_key,
      actionKind: row.action_kind,
      ...(row.role ? { role: row.role } : {}),
      ...(row.name ? { name: row.name } : {}),
      ...(row.selector ? { selector: row.selector } : {}),
      ...(row.frame_id ? { frameId: row.frame_id } : {}),
      hits: row.hits,
      misses: row.misses,
      consecutiveFailures: row.consecutive_failures,
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
      updatedAt: row.updated_at,
    }));
  }
}
