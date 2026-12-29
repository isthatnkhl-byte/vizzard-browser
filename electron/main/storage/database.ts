import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { logFailure } from "../ports/failureLog";
import type {
  VizzardDatabasePort,
  DatabaseClientPort,
  DatabaseStats,
  MigrationReport,
  SqlBindValue,
  SqlRow,
  SqlRunResult,
  TransactionMode,
  TransactionOptions,
} from "../ports/storage";
import { LATEST_SCHEMA_VERSION, runDatabaseMigrations } from "./migrations";
import {
  acquireWriteLockKey,
  bindClientWriteLockKey,
  disposeWriteLockKey,
  registerBusyRetryObserver,
  runSavepoint,
  runSavepointSync,
  runTransaction,
  runTransactionSync,
  runWithBusyRetrySync,
} from "./transaction";

export interface VizzardDatabaseOptions {
  dataDir?: string;
  dbPath?: string;
  inMemory?: boolean;
  busyTimeoutMs?: number;
  autoMigrate?: boolean;
}

const MAX_STMT_CACHE = 256;
const DDL_PATTERN = /\b(?:CREATE|ALTER|DROP|ATTACH|DETACH|VACUUM)\b/i;

function wrapSqliteConnection(db: DatabaseSync): {
  client: DatabaseClientPort;
  markClosed: () => void;
  stmtCacheSize: () => number;
} {
  let closed = false;
  const stmtCache = new Map<string, StatementSync>();

  const assertOpen = () => {
    if (closed) {
      throw new Error("Database connection is closed.");
    }
  };

  const prepareCached = (sql: string): StatementSync => {
    const existing = stmtCache.get(sql);
    if (existing) {
      // Refresh LRU position cleanly
      stmtCache.delete(sql);
      stmtCache.set(sql, existing);
      return existing;
    }
    const compiled = db.prepare(sql);
    if (stmtCache.size >= MAX_STMT_CACHE) {
      const oldestKey = stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        stmtCache.delete(oldestKey);
      }
    }
    stmtCache.set(sql, compiled);
    return compiled;
  };

  const client: DatabaseClientPort = {
    exec(sql: string): void {
      assertOpen();
      runWithBusyRetrySync(() => {
        db.exec(sql);
        if (DDL_PATTERN.test(sql)) {
          stmtCache.clear();
        }
      }, client);
    },
    run(sql: string, ...params: SqlBindValue[]): SqlRunResult {
      assertOpen();
      return runWithBusyRetrySync(() => {
        const stmt = prepareCached(sql);
        const res = stmt.run(...(params as SQLInputValue[]));
        return {
          changes: res.changes,
          lastInsertRowid: res.lastInsertRowid,
        };
      }, client);
    },
    get<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T | undefined {
      assertOpen();
      return runWithBusyRetrySync(() => {
        const stmt = prepareCached(sql);
        return stmt.get(...(params as SQLInputValue[])) as T | undefined;
      }, client);
    },
    all<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T[] {
      assertOpen();
      return runWithBusyRetrySync(() => {
        const stmt = prepareCached(sql);
        return stmt.all(...(params as SQLInputValue[])) as T[];
      }, client);
    },
    isClosed(): boolean {
      return closed;
    },
  };

  return {
    client,
    stmtCacheSize: () => stmtCache.size,
    markClosed: () => {
      closed = true;
      stmtCache.clear();
    },
  };
}

function resolveDatabasePath(options: VizzardDatabaseOptions): {
  dbPath: string;
  inMemory: boolean;
} {
  if (options.inMemory || options.dbPath === ":memory:") {
    return { dbPath: ":memory:", inMemory: true };
  }
  const target = options.dbPath
    ? path.resolve(options.dbPath)
    : path.join(path.resolve(options.dataDir || process.cwd()), "vizzard.db");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return { dbPath: target, inMemory: false };
}

/**
 * Dual-connection embedded SQLite WAL + FTS5 runtime (`primary` + `controlDb`).
 * Adds LRU prepared-statement caching, non-blocking priority write coordination (`control` > `normal`),
 * WAL size telemetry, and structured failure-log error reporting over baseline connections.
 */
export function openVizzardDatabase(
  options: VizzardDatabaseOptions = {},
): VizzardDatabasePort {
  const { dbPath, inMemory } = resolveDatabasePath(options);
  const busyTimeoutMs = Math.max(250, Math.floor(options.busyTimeoutMs ?? 5_000));

  const primaryRaw = new DatabaseSync(dbPath);
  let controlRaw: DatabaseSync | null = null;
  let walMode = false;
  let lockKey = "";
  let acquiredLockKey = false;
  const closeQuietly = (handle: DatabaseSync | null) => {
    if (!handle || handle === primaryRaw) return;
    try {
      handle.close();
    } catch {
      // Ignore cleanup error
    }
  };

  let busyRetries = 0;
  let primaryTransactions = 0;
  let controlTransactions = 0;
  let rolledBackTransactions = 0;
  let controlQueueDepth = 0;
  let schemaVersion = 0;
  let fts5Enabled = false;
  let closed = false;
  let primaryWrap!: ReturnType<typeof wrapSqliteConnection>;
  let controlWrap!: ReturnType<typeof wrapSqliteConnection>;
  let readCurrentVersion!: () => number;
  let migrate!: () => MigrationReport;

  try {
    if (!inMemory) {
      primaryRaw.exec(`
        PRAGMA busy_timeout = ${busyTimeoutMs};
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16384;
      `);
      if (process.platform !== "win32") {
        for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
          try {
            if (fs.existsSync(p)) fs.chmodSync(p, 0o600);
          } catch {
            // Best-effort POSIX permission clamp
          }
        }
      }
      const jm = primaryRaw.prepare("PRAGMA journal_mode").get() as
        | { journal_mode?: string }
        | undefined;
      walMode = String(jm?.journal_mode ?? "").toLowerCase() === "wal";
    } else {
      primaryRaw.exec(`
        PRAGMA busy_timeout = ${busyTimeoutMs};
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
      `);
    }

    controlRaw = inMemory ? primaryRaw : new DatabaseSync(dbPath);
    if (!inMemory) {
      controlRaw.exec(`
        PRAGMA busy_timeout = ${busyTimeoutMs};
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
      `);
    }

    primaryWrap = wrapSqliteConnection(primaryRaw);
    controlWrap = inMemory ? primaryWrap : wrapSqliteConnection(controlRaw);
    const normalizedDbPath = process.platform === "win32" ? dbPath.toLowerCase() : dbPath;
    lockKey = inMemory
      ? `mem:${Date.now()}-${Math.random().toString(36).slice(2)}`
      : `file:${normalizedDbPath}`;
    acquireWriteLockKey(lockKey);
    acquiredLockKey = true;
    bindClientWriteLockKey(primaryWrap.client, lockKey);
    bindClientWriteLockKey(controlWrap.client, lockKey);

    registerBusyRetryObserver(primaryWrap.client, () => {
      busyRetries += 1;
    });
    if (!inMemory) {
      registerBusyRetryObserver(controlWrap.client, () => {
        busyRetries += 1;
      });
    }

    try {
      const ftsRow = primaryWrap.client.get<{ ok: number }>(
        "SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok",
      );
      fts5Enabled = Number(ftsRow?.ok ?? 0) === 1;
    } catch {
      fts5Enabled = false;
    }

    readCurrentVersion = (): number => {
      try {
        const hasTable = primaryWrap.client.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
        );
        if (!hasTable) return 0;
        const row = primaryWrap.client.get<{ v: number | null }>(
          "SELECT MAX(version) AS v FROM schema_migrations",
        );
        return Number(row?.v ?? 0);
      } catch {
        return 0;
      }
    };

    migrate = (): MigrationReport => {
      if (closed) throw new Error("Cannot migrate a closed database.");
      const report = runDatabaseMigrations(primaryWrap.client);
      schemaVersion = report.currentVersion || LATEST_SCHEMA_VERSION;
      return report;
    };

    if (options.autoMigrate !== false) {
      migrate();
    } else {
      schemaVersion = readCurrentVersion();
    }
  } catch (err) {
    if (acquiredLockKey && lockKey) {
      try {
        disposeWriteLockKey(lockKey);
      } catch {
        // Ignore cleanup error
      }
    }
    closeQuietly(controlRaw);
    try {
      primaryRaw.close();
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  const transaction = async <T>(
    fn: (tx: DatabaseClientPort) => T | Promise<T>,
    txOptions: TransactionOptions = {},
  ): Promise<T> => {
    if (closed) throw new Error("Database is closed.");
    primaryTransactions += 1;
    try {
      return await runTransaction(primaryWrap.client, fn, txOptions);
    } catch (error) {
      rolledBackTransactions += 1;
      throw error;
    }
  };

  const transactionSync = <T>(
    fn: (tx: DatabaseClientPort) => T,
    mode: TransactionMode = "immediate",
  ): T => {
    if (closed) throw new Error("Database is closed.");
    primaryTransactions += 1;
    try {
      return runTransactionSync(primaryWrap.client, fn, mode);
    } catch (error) {
      rolledBackTransactions += 1;
      throw error;
    }
  };

  const cancellationTransaction = async <T>(
    fn: (tx: DatabaseClientPort) => T | Promise<T>,
    txOptions: Omit<TransactionOptions, "mode"> = {},
  ): Promise<T> => {
    if (closed) throw new Error("Database is closed.");
    controlTransactions += 1;
    controlQueueDepth += 1;
    try {
      return await runTransaction(controlWrap.client, fn, {
        ...txOptions,
        mode: "immediate",
        lane: "control",
      });
    } catch (error) {
      rolledBackTransactions += 1;
      throw error;
    } finally {
      controlQueueDepth = Math.max(0, controlQueueDepth - 1);
    }
  };

  const listTables = (): string[] => {
    if (closed) return [];
    const rows = primaryWrap.client.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    );
    return rows.map((r) => r.name);
  };

  const checkpointWal = (
    mode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "PASSIVE",
  ): void => {
    if (closed || inMemory) return;
    try {
      primaryWrap.client.exec(`PRAGMA wal_checkpoint(${mode})`);
    } catch (err) {
      logFailure("database_wal_checkpoint_error", err, { mode });
      throw err;
    }
  };

  const integrityCheck = (): { ok: boolean; messages: string[] } => {
    if (closed) return { ok: false, messages: ["Database is closed."] };
    const rows = primaryWrap.client.all<{ integrity_check: string }>(
      "PRAGMA integrity_check",
    );
    const messages = rows.map((r) => String(r.integrity_check ?? ""));
    const ok = messages.length === 1 && messages[0].toLowerCase() === "ok";
    if (!ok) {
      logFailure("database_integrity_check_failed", new Error(messages.join("; ")));
    }
    return { ok, messages };
  };

  const readWalSizeBytes = (): number => {
    if (closed || inMemory) return 0;
    try {
      const walPath = `${dbPath}-wal`;
      return fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    } catch {
      return 0;
    }
  };

  const stats = (): DatabaseStats => {
    let fkEnabled = false;
    if (!closed) {
      try {
        const fk = primaryWrap.client.get<{ foreign_keys: number }>("PRAGMA foreign_keys");
        fkEnabled = Number(fk?.foreign_keys ?? 0) === 1;
      } catch {
        fkEnabled = false;
      }
    }
    return {
      dbPath,
      walMode,
      fts5Enabled,
      schemaVersion,
      tableCount: listTables().length,
      busyRetries,
      controlQueueDepth,
      closed,
      statementCacheSize:
        primaryWrap.stmtCacheSize() + (inMemory ? 0 : controlWrap.stmtCacheSize()),
      walSizeBytes: readWalSizeBytes(),
      busyTimeoutMs,
      foreignKeysEnabled: fkEnabled,
      primaryTransactions,
      controlTransactions,
      rolledBackTransactions,
    };
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    disposeWriteLockKey(lockKey);
    try {
      if (!inMemory) {
        primaryRaw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
    } catch (err) {
      logFailure("database_close_checkpoint_error", err);
    }
    if (!inMemory) {
      controlWrap.markClosed();
      try {
        controlRaw.close();
      } catch {
        // Already closed
      }
    }
    primaryWrap.markClosed();
    try {
      primaryRaw.close();
    } catch {
      // Already closed
    }
  };

  return {
    dbPath,
    primary: primaryWrap.client,
    control: controlWrap.client,
    get schemaVersion() {
      return schemaVersion;
    },
    migrate,
    transaction,
    transactionSync,
    cancellationTransaction,
    savepoint: runSavepoint,
    savepointSync: runSavepointSync,
    checkpointWal,
    integrityCheck,
    listTables,
    stats,
    isClosed: () => closed,
    close,
  };
}
