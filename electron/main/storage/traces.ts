import crypto from "node:crypto";
import type { ModelTrace, ModelTracesPort } from "../ports/traces";
import type { VizzardDatabasePort } from "../ports/storage";
import { logFailure } from "../ports/failureLog";
import { createRedactor } from "../security/redaction";

const DEFAULT_RETENTION_DAYS = 14;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const QUEUE_LIMIT = 50;

export interface StoredTraceSummary {
  id: string;
  name: string;
  provider: string;
  startedAt: string;
  endedAt: string;
  error?: string;
}

/**
 * Ensures a `threads` parent row exists for FK references (`turns`, `messages`, `model_call_traces`).
 * Vizzard supports multiple concurrent desktop chat threads, so threads stay active (`archived_at = NULL`).
 */
export function ensureSqliteThread(
  database: VizzardDatabasePort,
  ownerId: string,
  threadId: string,
  nowIso = new Date().toISOString(),
): void {
  database.primary.run(
    `INSERT OR IGNORE INTO threads(id, owner_id, observer_session_id, updated_at, archived_at)
     VALUES (?, ?, ?, ?, NULL)`,
    threadId,
    ownerId,
    threadId,
    nowIso,
  );
}

/**
 * SQLite-backed ModelTracesPort:
 * stores model call traces inside `model_call_traces` with 14-day retention pruning
 * and atomic FK parent reconciliation without ever throwing on live LLM turns.
 */
export function createSqliteModelTraces(opts: {
  database: VizzardDatabasePort;
  ownerId?: string;
  retentionDays?: number;
  getSecrets?: () => string[];
}): ModelTracesPort & {
  readTrace(traceId: string): ModelTrace | undefined;
  listRecent(limit?: number): StoredTraceSummary[];
  pruneExpired(): number;
} {
  const { database } = opts;
  const ownerId = opts.ownerId ?? "owner-local";
  const retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const staticSecrets: string[] = [];
  const redactTrace = createRedactor(staticSecrets, {
    string: 16_000,
    payload: 160_000,
    minimumSecretLength: 4,
  });
  let lastPruneAt = 0;
  let queued = 0;

  const ensureTurnParent = (turnId: string, threadId: string) => {
    const nowIso = new Date().toISOString();
    ensureSqliteThread(database, ownerId, threadId, nowIso);
    database.primary.run(
      `INSERT OR IGNORE INTO turns(id, owner_id, thread_id, source, prompt, status, created_at)
       VALUES (?, ?, ?, 'chat', '', 'running', ?)`,
      turnId,
      ownerId,
      threadId,
      nowIso,
    );
  };

  const pruneExpired = (): number => {
    if (database.isClosed()) return 0;
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const res = database.primary.run(
      `DELETE FROM model_call_traces WHERE owner_id = ? AND created_at < ?`,
      ownerId,
      cutoff,
    );
    return Number(res.changes);
  };

  return {
    active(): boolean {
      return !database.isClosed();
    },

    record(trace: ModelTrace): void {
      if (database.isClosed() || queued >= QUEUE_LIMIT) return;
      if (
        (trace.metadata?.incognito as unknown) === true ||
        trace.metadata?.incognito === 1 ||
        trace.metadata?.incognito === "true" ||
        String(trace.metadata?.sessionId || "").startsWith("incognito:")
      ) {
        return;
      }
      queued++;
      try {
        const turnId =
          typeof trace.metadata?.turnId === "string" && trace.metadata.turnId
            ? trace.metadata.turnId
            : `trace-turn-${trace.id}`;
        const threadId =
          typeof trace.metadata?.sessionId === "string" && trace.metadata.sessionId
            ? String(trace.metadata.sessionId)
            : "trace-default-thread";
        ensureTurnParent(turnId, threadId);
        if (opts.getSecrets) {
          const live = opts.getSecrets();
          staticSecrets.splice(0, staticSecrets.length, ...live);
        }
        const safeTrace = redactTrace(trace);
        database.primary.run(
          `INSERT OR REPLACE INTO model_call_traces(id, owner_id, turn_id, call_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          trace.id || crypto.randomUUID(),
          ownerId,
          turnId,
          JSON.stringify(safeTrace),
          trace.endedAt || new Date().toISOString(),
        );
        if (Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) {
          lastPruneAt = Date.now();
          pruneExpired();
        }
      } catch (err) {
        logFailure("model_call_trace_store", err);
      } finally {
        queued = Math.max(0, queued - 1);
      }
    },

    readTrace(traceId: string): ModelTrace | undefined {
      if (database.isClosed()) return undefined;
      const row = database.primary.get<{ call_json: string }>(
        `SELECT call_json FROM model_call_traces WHERE id = ? AND owner_id = ?`,
        traceId,
        ownerId,
      );
      if (!row?.call_json) return undefined;
      try {
        return JSON.parse(row.call_json) as ModelTrace;
      } catch {
        return undefined;
      }
    },

    listRecent(limit = 40): StoredTraceSummary[] {
      if (database.isClosed()) return [];
      const rows = database.primary.all<{ call_json: string }>(
        `SELECT call_json FROM model_call_traces
         WHERE owner_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
        ownerId,
        Math.max(1, Math.min(200, limit)),
      );
      const out: StoredTraceSummary[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.call_json) as ModelTrace;
          out.push({
            id: parsed.id,
            name: parsed.name,
            provider: parsed.provider,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
            ...(parsed.error ? { error: parsed.error } : {}),
          });
        } catch {
          // Ignore corrupted JSON row
        }
      }
      return out;
    },

    pruneExpired,
  };
}
