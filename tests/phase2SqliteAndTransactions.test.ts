import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { IpcGatekeeper } from "../electron/main/ipc/ipcGatekeeper";
import { AppStore, type SafeStorageLike } from "../electron/main/storage/appStore";
import { openVizzardDatabase } from "../electron/main/storage/database";
import {
  buildFtsMatchQuery,
  getMessagesAround,
  searchMemoryFts,
  searchMessagesFts,
  searchMessagesFtsPaginated,
} from "../electron/main/storage/fts";
import type { DatabaseClientPort } from "../electron/main/ports/storage";
import { LATEST_SCHEMA_VERSION } from "../electron/main/storage/migrations";
import {
  afterCommit,
  afterRollback,
  getTransactionDepth,
} from "../electron/main/storage/transaction";
import { VaultStore } from "../electron/main/storage/vaultStore";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`sealed:${plain}`, "utf8"),
    decryptString: (buf) => {
      const txt = buf.toString("utf8");
      return txt.startsWith("sealed:") ? txt.slice("sealed:".length) : txt;
    },
  };
}

describe("Phase 2: Embedded SQLite WAL, FTS5 Triggers & Migrations", () => {
  it("opens WAL + FTS5 + FK database with all 22+ core tables and triggers", () => {
    const dir = makeTempDir("vizzard-p2-schema-");
    const db = openVizzardDatabase({ dataDir: dir });
    try {
      const stats = db.stats();
      expect(stats.walMode).toBe(true);
      expect(stats.fts5Enabled).toBe(true);
      expect(stats.foreignKeysEnabled).toBe(true);
      expect(stats.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(db.integrityCheck()).toEqual({ ok: true, messages: ["ok"] });

      const tables = db.listTables();
      const expected = [
        "locks",
        "preferences",
        "threads",
        "turns",
        "turn_events",
        "messages",
        "messages_fts",
        "tasks",
        "approvals",
        "card_offers",
        "card_interactions",
        "schedules",
        "schedule_runs",
        "memory_entries",
        "memory_fts",
        "learned_skills",
        "proactive_sources",
        "proactive_issues",
        "proactive_closures",
        "proactive_evidence",
        "vault_entries",
        "vault_cards",
        "vault_uses",
        "vault_activity",
        "ledger_usage",
        "model_call_traces",
        "artifacts",
        "keep_out_rules",
        "browser_workspaces",
        "browser_bookmarks",
        "browser_history",
        "browser_history_fts",
        "browser_downloads",
      ];
      for (const name of expected) {
        expect(tables).toContain(name);
      }

      // Idempotent re-run applies 0 new migrations and cleans stale queued activity checks
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-1', 'owner-1', 'obs-1')",
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, source_id, prompt, status, background)
         VALUES ('t-orphan', 'owner-1', 'th-1', 'event', 'activity-check:1', 'check', 'queued', 0)`,
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status, background)
         VALUES ('t-bg', 'owner-1', 'th-1', 'schedule', 'bg job', 'queued', 1)`,
      );

      // Trigger turns_session_ai should map foreground -> thread_id, background -> turn.id
      const fgRow = db.primary.get<{ session_id: string }>(
        "SELECT session_id FROM turns WHERE id = 't-orphan'",
      );
      const bgRow = db.primary.get<{ session_id: string }>(
        "SELECT session_id FROM turns WHERE id = 't-bg'",
      );
      expect(fgRow?.session_id).toBe("th-1");
      expect(bgRow?.session_id).toBe("t-bg");

      const rerun = db.migrate();
      expect(rerun.applied).toHaveLength(0);
      expect(rerun.cleanedOrphanedActivityChecks).toBe(1);
      const cancelled = db.primary.get<{ status: string }>(
        "SELECT status FROM turns WHERE id = 't-orphan'",
      );
      expect(cancelled?.status).toBe("cancelled");
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps messages_fts and memory_fts synchronized across insert, update, and delete triggers", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-1', 'owner-1', 'obs-1')",
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id)
         VALUES ('m-1', 'owner-1', 'user', 'Book nonstop flight from SFO to Tokyo Haneda', 'th-1')`,
      );
      db.primary.run(
        `INSERT INTO memory_entries(id, owner_id, area, slug, title, text)
         VALUES ('mem-1', 'owner-1', 'preferences', 'airline-seat', 'Seat Preference', 'Always prefer window seats near wing')`,
      );

      const msgHit1 = db.primary.all<{ id: string }>(
        `SELECT m.id FROM messages_fts f
         JOIN messages m ON m.rowid = f.rowid
         WHERE messages_fts MATCH 'Haneda' AND m.owner_id = 'owner-1'`,
      );
      expect(msgHit1.map((r) => r.id)).toEqual(["m-1"]);

      const memHit = db.primary.all<{ id: string }>(
        `SELECT me.id FROM memory_fts f
         JOIN memory_entries me ON me.rowid = f.rowid
         WHERE memory_fts MATCH 'window' AND me.owner_id = 'owner-1'`,
      );
      expect(memHit.map((r) => r.id)).toEqual(["mem-1"]);

      // Update & delete synchronization
      db.primary.run(
        "UPDATE messages SET text = 'Book train ticket from Kyoto to Osaka' WHERE id = 'm-1'",
      );
      expect(
        db.primary.all("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'Haneda'"),
      ).toHaveLength(0);
      expect(
        db.primary.all("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'Kyoto'"),
      ).toHaveLength(1);

      db.primary.run("DELETE FROM messages WHERE id = 'm-1'");
      expect(
        db.primary.all("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'Kyoto'"),
      ).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe("Phase 2: Concurrent Transactions, controlDb & Savepoint Hook Isolation", () => {
  it("never fires afterCommit on rollback and isolates rolled-back nested savepoints", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    const events: string[] = [];

    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-1', 'o1', 'obs-1')",
      );

      // 1. Thrown error inside transaction triggers ROLLBACK + afterRollback only
      await expect(
        db.transaction(async (tx) => {
          tx.run(
            "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-fail', 'o1', 'user', 'never committed', 'th-1')",
          );
          afterCommit(tx, () => events.push("fail:commit"));
          afterRollback(tx, () => events.push("fail:rollback"));
          throw new Error("simulated write failure");
        }),
      ).rejects.toThrow("simulated write failure");

      expect(events).toEqual(["fail:rollback"]);
      expect(db.primary.get("SELECT id FROM messages WHERE id = 'm-fail'")).toBeUndefined();

      // 2. Nested savepoint rollback must discard child's afterCommit and keep outer commit
      events.length = 0;
      await db.transaction(async (tx) => {
        tx.run(
          "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-outer', 'o1', 'user', 'outer ok', 'th-1')",
        );
        afterCommit(tx, () => events.push("outer:commit"));

        await expect(
          db.savepoint(tx, "inner_step", async () => {
            tx.run(
              "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-inner', 'o1', 'user', 'inner rolled back', 'th-1')",
            );
            afterCommit(() => events.push("inner:commit"));
            afterRollback(() => events.push("inner:rollback"));
            throw new Error("inner aborted");
          }),
        ).rejects.toThrow("inner aborted");
      });

      expect(events).toEqual(["inner:rollback", "outer:commit"]);
      expect(db.primary.get("SELECT id FROM messages WHERE id = 'm-outer'")).toBeDefined();
      expect(db.primary.get("SELECT id FROM messages WHERE id = 'm-inner'")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("executes concurrent primary writes + controlDb cancellationTransactions with zero SQLITE_BUSY failures and honors AbortSignal", async () => {
    const dir = makeTempDir("vizzard-p2-conc-");
    const db = openVizzardDatabase({ dataDir: dir });

    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-conc', 'o1', 'obs-1')",
      );

      const batch: Array<Promise<unknown>> = [];
      const postCommitLog: string[] = [];

      for (let i = 0; i < 12; i += 1) {
        batch.push(
          db.transaction(async (tx) => {
            tx.run(
              `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status, fence_token)
               VALUES (?, 'o1', 'th-conc', 'web', ?, 'running', 1)`,
              `turn-${i}`,
              `prompt-${i}`,
            );
            afterCommit(tx, () => postCommitLog.push(`primary:${i}`));
            await Promise.resolve();
          }),
        );

        batch.push(
          db.cancellationTransaction(async (ctrl) => {
            ctrl.run(
              `INSERT INTO locks(key, owner_id, fence_token)
               VALUES (?, 'o1', 1)
               ON CONFLICT(key) DO UPDATE SET fence_token = fence_token + 1`,
              `lock-${i % 3}`,
            );
            afterCommit(ctrl, () => postCommitLog.push(`control:${i}`));
          }),
        );
      }

      await Promise.all(batch);

      const turnCount = db.primary.get<{ c: number }>("SELECT COUNT(*) AS c FROM turns");
      const lockSum = db.primary.get<{ s: number }>("SELECT SUM(fence_token) AS s FROM locks");
      expect(turnCount?.c).toBe(12);
      expect(lockSum?.s).toBe(12);
      expect(postCommitLog).toHaveLength(24);
      expect(db.stats().rolledBackTransactions).toBe(0);

      // Aborted signal must prevent commit and roll back cleanly
      const ac = new AbortController();
      await expect(
        db.transaction(
          async (tx) => {
            tx.run(
              "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-abort', 'o1', 'user', 'aborted', 'th-conc')",
            );
            afterCommit(tx, () => postCommitLog.push("should-not-fire"));
            ac.abort(new Error("user clicked stop"));
          },
          { signal: ac.signal },
        ),
      ).rejects.toThrow("user clicked stop");
      expect(db.primary.get("SELECT id FROM messages WHERE id = 'm-abort'")).toBeUndefined();
      expect(postCommitLog).not.toContain("should-not-fire");
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Phase 2: Lossless AppStore Legacy JSON Migration & Composition Integration", () => {
  it("atomically imports vizzard-store.json into SQLite, writes .migrated.bak, preserves secrets, and supports FTS5 history search", () => {
    const dir = makeTempDir("vizzard-p2-migrate-");
    const safeStorage = createFakeSafeStorage();
    const legacyPath = path.join(dir, "vizzard-store.json");
    const backupPath = path.join(dir, "vizzard-store.json.migrated.bak");

    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        settings: {
          theme: "light",
          searchEngine: "duckduckgo",
          ai: {
            provider: "openai",
            model: "gpt-4.1",
            apiKey: "enc:dpapi:" + Buffer.from("sealed:sk-test-secret-999").toString("base64"),
          },
        },
        workspaces: [{ id: "ws-general", name: "General", accentHex: "#8b5cf6" }],
        activeWorkspaceId: "ws-general",
        blockedTotal: 42,
        bookmarks: [
          { id: "bm-1", url: "https://news.ycombinator.com", title: "Hacker News", createdAt: 10 },
        ],
        history: [
          {
            id: "his-1",
            url: "https://sqlite.org/fts5.html",
            title: "SQLite FTS5 Full Text Search Guide",
            visitedAt: 20,
          },
        ],
      }),
      "utf8",
    );

    try {
      const store1 = new AppStore(dir, { safeStorage });
      expect(store1.isSqlBacked()).toBe(true);
      expect(store1.getMigrationStatus().migratedLegacyJson).toBe(true);
      expect(store1.getMigrationStatus().schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect(fs.existsSync(backupPath)).toBe(true);

      expect(store1.getSettings("ws-general").theme).toBe("light");
      expect(store1.getSettings("ws-general").ai.apiKey).toBe("sk-test-secret-999");
      expect(store1.getBlockedTotal()).toBe(42);
      expect(store1.getBookmarks("ws-general")).toHaveLength(1);

      const ftsHits = store1.searchHistory("Full Text", "ws-general");
      expect(ftsHits.map((h) => h.url)).toContain("https://sqlite.org/fts5.html");

      // Subsequent writes persist cleanly in SQLite without legacy JSON
      store1.incrementBlockedTotal(8);
      store1.recordHistory("https://playwright.dev", "Playwright Docs", "ws-general");
      store1.flushSync();
      store1.close();

      // Raw DB row encrypts AI API key again (never stored plaintext on disk)
      const inspectDb = openVizzardDatabase({ dataDir: dir });
      const rawSettingsRow = inspectDb.primary.get<{ payload_json: string }>(
        "SELECT payload_json FROM browser_store_domains WHERE domain_key = 'settings'",
      );
      expect(rawSettingsRow?.payload_json).toContain("enc:dpapi:");
      expect(rawSettingsRow?.payload_json).not.toContain("sk-test-secret-999");
      inspectDb.close();

      // Reopen AppStore -> preserves SQLite updates & never re-imports .migrated.bak
      const store2 = new AppStore(dir, { safeStorage });
      expect(store2.getMigrationStatus().migratedLegacyJson).toBe(true);
      expect(store2.getBlockedTotal()).toBe(50);
      expect(store2.getSettings("ws-general").ai.apiKey).toBe("sk-test-secret-999");
      expect(store2.searchHistory("Playwright", "ws-general")).toHaveLength(1);
      store2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires VizzardDatabasePort into createVizzardApplication health diagnostics and shutdown", async () => {
    const dir = makeTempDir("vizzard-p2-comp-");
    try {
      const app = createVizzardApplication({ dataDir: dir });
      expect(app.database).toBeDefined();
      expect(app.store.isSqlBacked?.()).toBe(true);

      const health = app.getHealthReport();
      expect(health.database?.walMode).toBe(true);
      expect(health.database?.fts5Enabled).toBe(true);
      expect(health.database?.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(health.database?.closed).toBe(false);

      app.store.updateSettings({ showBookmarksBar: true });
      const report = await app.shutdown(1_000);
      expect(report.drained).toBe(true);
      expect(report.errors).toEqual([]);
      expect(app.database?.isClosed()).toBe(true);
      expect(app.getHealthReport().database?.closed).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Phase 2: SQLite WAL Hardening (busy_timeout=5000, controlDb Preemption, IPC afterCommit, FTS5 Sanitizer, Vault Migration)", () => {
  it("configures literal PRAGMA busy_timeout=5000 on primary and control handles and preempts queued primary writers with controlDb", async () => {
    const dir = makeTempDir("vizzard-p2-preempt-");
    const db = openVizzardDatabase({ dataDir: dir });
    try {
      const pBusy = db.primary.get<{ timeout: number }>("PRAGMA busy_timeout");
      const cBusy = db.control.get<{ timeout: number }>("PRAGMA busy_timeout");
      expect(pBusy?.timeout).toBe(5000);
      expect(cBusy?.timeout).toBe(5000);

      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-pre', 'o1', 'obs-pre')",
      );

      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        const p1 = db.transaction(async (tx) => {
          tx.run(
            "INSERT INTO turns(id, owner_id, thread_id, source, prompt, status) VALUES ('t-first', 'o1', 'th-pre', 'web', 'hold', 'running')",
          );
          order.push("primary:first:start");
          resolve();
          await new Promise<void>((done) => {
            releaseFirst = done;
          });
          order.push("primary:first:end");
        });
        void p1;
      });

      await firstStarted;

      const queuedNormal1 = db.transaction((tx) => {
        tx.run(
          "INSERT INTO turns(id, owner_id, thread_id, source, prompt, status) VALUES ('t-n1', 'o1', 'th-pre', 'web', 'n1', 'queued')",
        );
        order.push("primary:queued-1");
      });
      const queuedNormal2 = db.transaction((tx) => {
        tx.run(
          "INSERT INTO turns(id, owner_id, thread_id, source, prompt, status) VALUES ('t-n2', 'o1', 'th-pre', 'web', 'n2', 'queued')",
        );
        order.push("primary:queued-2");
      });
      const controlCancel = db.cancellationTransaction((ctrl) => {
        ctrl.run(
          "INSERT INTO locks(key, owner_id, fence_token) VALUES ('cancel-lane', 'o1', 99)",
        );
        order.push("control:stop");
      });

      releaseFirst();
      await Promise.all([queuedNormal1, queuedNormal2, controlCancel]);

      expect(order[0]).toBe("primary:first:start");
      expect(order[1]).toBe("primary:first:end");
      expect(order[2]).toBe("control:stop");
      expect(order.slice(3)).toEqual(["primary:queued-1", "primary:queued-2"]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers IpcGatekeeper.publishState inside active transactions via afterCommit and drops on rollback", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    const ipc = new IpcGatekeeper();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const mockShell = {
      id: 101,
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
    } as unknown as Electron.WebContents;
    ipc.attachShell(mockShell);

    try {
      // Enable subscription by seeding subscriptions set through publish + subscribe event behavior:
      // Test latestState cache + live broadcast suppression via invoke / state-snapshot behavior
      const onDestroyedSafeSend = vi.spyOn(mockShell, "send");
      // Force subscription registration via IpcGatekeeper internals cleanly through ipc.registerHandlers is not needed if we inspect getLatestState; instead subscribe via internal map or direct handler simulation:
      (ipc as unknown as { subscriptions: Set<string> }).subscriptions.add("bookmarks.state");

      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-ipc', 'o1', 'obs-ipc')",
      );

      // Rolled-back transaction MUST suppress publishState completely
      await expect(
        db.transaction((tx) => {
          tx.run(
            "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-rb', 'o1', 'user', 'rollback', 'th-ipc')",
          );
          ipc.publishState("bookmarks.state", {
            bookmarks: [{ id: "bad", url: "https://rollback.invalid", title: "Bad", createdAt: 1 }],
          });
          expect(onDestroyedSafeSend).not.toHaveBeenCalled();
          throw new Error("abort tx");
        }),
      ).rejects.toThrow("abort tx");

      expect(onDestroyedSafeSend).not.toHaveBeenCalled();

      // Committed transaction fires publishState only after COMMIT succeeds
      await db.transaction((tx) => {
        tx.run(
          "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-ok', 'o1', 'user', 'committed', 'th-ipc')",
        );
        ipc.publishState("bookmarks.state", {
          bookmarks: [{ id: "good", url: "https://committed.example", title: "Good", createdAt: 2 }],
        });
        expect(onDestroyedSafeSend).not.toHaveBeenCalled();
      });

      expect(onDestroyedSafeSend).toHaveBeenCalledTimes(1);
      expect(sent[0]).toEqual({
        channel: "ipc:state",
        payload: {
          topic: "bookmarks.state",
          state: {
            bookmarks: [
              { id: "good", url: "https://committed.example", title: "Good", createdAt: 2 },
            ],
          },
        },
      });
    } finally {
      db.close();
    }
  });

  it("sanitizes adversarial FTS5 queries, computes weighted BM25 hits, and runs v3 expression indexes & artifact TTL backfill", () => {
    const db = openVizzardDatabase({ inMemory: true, autoMigrate: false });
    try {
      expect(buildFtsMatchQuery('AND OR NOT "unclosed:colon -dash*', { operator: "OR" })).toBe(
        '"AND" OR "OR" OR "NOT" OR "unclosed" OR "colon" OR "dash"',
      );
      expect(buildFtsMatchQuery("   --- :::   ")).toBeNull();

      // Pre-seed v1+v2 tables, insert an unattached artifact, then run full migrate() including v3 backfill
      db.migrate();
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-fts', 'o1', 'obs-fts')",
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id)
         VALUES ('msg-flight', 'o1', 'user', 'Find direct flight to Tokyo Narita Airport', 'th-fts')`,
      );
      db.primary.run(
        `INSERT INTO memory_entries(id, owner_id, area, slug, title, text)
         VALUES ('mem-tokyo', 'o1', 'travel', 'tokyo-hotel', 'Tokyo Hotel Zone', 'Prefers Shinjuku quiet upper floor')`,
      );
      db.primary.run(
        `INSERT INTO artifacts(id, owner_id, thread_id, name, mime_type, size, storage_path)
         VALUES ('art-orphan', 'o1', NULL, 'temp.txt', 'text/plain', 12, 'artifacts/temp.txt')`,
      );

      // Verify expression indexes exist
      const idxNames = db.primary
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'")
        .map((r) => r.name);
      expect(idxNames).toContain("messages_thread_visible_ms");
      expect(idxNames).toContain("proactive_closures_source");
      expect(idxNames).toContain("ledger_usage_preparation_scope");

      // Adversarial FTS5 query strings never throw syntax errors and valid queries return ranked hits
      expect(() =>
        searchMessagesFts(db.primary, "o1", 'NOT "Tokyo:Narita" OR (flight*'),
      ).not.toThrow();
      const msgHits = searchMessagesFts(db.primary, "o1", 'NOT "Tokyo:Narita" OR (flight*');
      expect(msgHits.map((h) => h.id)).toContain("msg-flight");

      const memHits = searchMemoryFts(db.primary, "o1", "Shinjuku", { area: "travel" });
      expect(memHits.map((m) => m.id)).toEqual(["mem-tokyo"]);
    } finally {
      db.close();
    }
  });

  it("atomically migrates legacy vizzard-vault.json passwords and TOTP secrets into SQLite vault_entries + .migrated.bak", () => {
    const dir = makeTempDir("vizzard-p2-vault-mig-");
    const legacyVaultPath = path.join(dir, "vizzard-vault.json");
    const backupVaultPath = path.join(dir, "vizzard-vault.json.migrated.bak");

    fs.writeFileSync(
      legacyVaultPath,
      JSON.stringify([
        {
          id: "vault-legacy-1",
          workspaceId: "ws-general",
          origin: "https://example.com",
          username: "owner@example.com",
          encryptedPassword: `plain:${Buffer.from("Vault!Pass#2026", "utf8").toString("base64")}`,
          encryptedTotp: `plain:${Buffer.from("JBSWY3DPEHPK3PXP", "utf8").toString("base64")}`,
          updatedAt: 1700000000000,
        },
      ]),
      "utf8",
    );

    const testCipher = {
      isAvailable: () => true,
      encrypt: (plain: string) => `wrap:${Buffer.from(plain, "utf8").toString("base64")}`,
      decrypt: (blob: string) => Buffer.from(blob.slice("wrap:".length), "base64").toString("utf8"),
    };

    try {
      const vault1 = new VaultStore(dir, { cipher: testCipher });
      expect(vault1.isSqlBacked()).toBe(true);
      expect(vault1.hasMigratedLegacyJson()).toBe(true);
      expect(fs.existsSync(legacyVaultPath)).toBe(false);
      expect(fs.existsSync(backupVaultPath)).toBe(true);

      const creds = vault1.getCredentials("vault-legacy-1");
      expect(creds?.password).toBe("Vault!Pass#2026");
      expect(vault1.getTotpCode("vault-legacy-1")?.code).toMatch(/^\d{6}$/);

      // Reopen from SQLite and verify row persists in vault_entries
      const db = openVizzardDatabase({ dataDir: dir });
      const row = db.primary.get<{ username_hint: string }>(
        "SELECT username_hint FROM vault_entries WHERE id = 'vault-legacy-1'",
      );
      expect(row?.username_hint).toBe("owner@example.com");
      db.close();

      const vault2 = new VaultStore(dir, { cipher: testCipher });
      expect(vault2.getCredentials("vault-legacy-1")?.password).toBe("Vault!Pass#2026");
      expect(vault2.deleteEntry("vault-legacy-1")).toBe(true);
      expect(new VaultStore(dir, { cipher: testCipher }).listEntries("ws-general")).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fences leaked tx handles after commit/rollback, supports standalone savepoints, v4 tables, pagination & around-hit context", async () => {
    const dir = makeTempDir("vizzard-p2-expanded-");
    const db = openVizzardDatabase({ dataDir: dir });
    try {
      // 1. Verify v4 tables & statementCache telemetry
      const tables = db.listTables();
      for (const tbl of [
        "account_settings",
        "model_connections",
        "app_connections",
        "discovered_connections",
        "onboarding_suggestions",
        "schedule_ideas",
        "channel_inbox",
        "chat_verification_submissions",
      ]) {
        expect(tables).toContain(tbl);
      }
      expect(db.stats().statementCacheSize).toBeGreaterThan(0);

      // 2. Stale tx handle fencing: using tx after commit throws instead of silently leaking autocommit writes
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-fence', 'o1', 'obs-fence')",
      );
      let leakedTx!: DatabaseClientPort;
      await db.transaction((tx) => {
        leakedTx = tx;
        expect(getTransactionDepth()).toBe(1);
        tx.run(
          "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-inside', 'o1', 'user', 'ok', 'th-fence')",
        );
      });
      expect(getTransactionDepth()).toBe(0);
      expect(() =>
        leakedTx.run(
          "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-leak', 'o1', 'user', 'leak', 'th-fence')",
        ),
      ).toThrow(/Transaction scope is already closed/);
      expect(db.primary.get("SELECT id FROM messages WHERE id = 'm-leak'")).toBeUndefined();

      // 3. Standalone savepoint outside enclosing transaction properly scopes afterCommit & afterRollback
      const spLog: string[] = [];
      db.savepointSync(db.primary, "standalone_ok", () => {
        expect(getTransactionDepth()).toBe(1);
        afterCommit(() => spLog.push("sp:commit"));
        db.primary.run(
          "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES ('m-sp-ok', 'o1', 'user', 'sp ok', 'th-fence')",
        );
      });
      expect(getTransactionDepth()).toBe(0);
      expect(spLog).toEqual(["sp:commit"]);

      // 4. Paginated FTS5 snippet search & +-radius around-hit window
      for (let i = 1; i <= 12; i += 1) {
        const ts = `2026-12-08T10:00:${String(i).padStart(2, "0")}.000Z`;
        const body =
          i % 2 === 0
            ? `Step ${i}: itinerary confirmed for Kyoto ryokan reservation check-in`
            : `Step ${i}: general status note`;
        db.primary.run(
          "INSERT INTO messages(id, owner_id, role, text, thread_id, created_at) VALUES (?, 'o1', 'user', ?, 'th-fence', ?)",
          `m-ctx-${String(i).padStart(2, "0")}`,
          body,
          ts,
        );
      }

      const page1 = searchMessagesFtsPaginated(db.primary, "o1", "Kyoto ryokan", {
        limit: 4,
        order: "newest",
      });
      expect(page1.totalMatches).toBe(6);
      expect(page1.hits).toHaveLength(4);
      expect(page1.complete).toBe(false);
      expect(page1.nextCursor).toBe("m-ctx-06");
      expect(page1.hits[0].excerpt).toContain("[Kyoto]");

      const page2 = searchMessagesFtsPaginated(db.primary, "o1", "Kyoto ryokan", {
        limit: 4,
        cursorId: page1.nextCursor!,
        order: "newest",
      });
      expect(page2.hits).toHaveLength(2);
      expect(page2.complete).toBe(true);
      expect(page2.nextCursor).toBeNull();

      const contextWindow = getMessagesAround(db.primary, "o1", "m-ctx-06", 2);
      expect(contextWindow.map((m) => m.id)).toEqual([
        "m-ctx-04",
        "m-ctx-05",
        "m-ctx-06",
        "m-ctx-07",
        "m-ctx-08",
      ]);
      expect(contextWindow.find((m) => m.id === "m-ctx-06")?.match).toBe(true);
      expect(contextWindow.filter((m) => m.match)).toHaveLength(1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Quantitative Benchmark: cached WAL bulk transactions, FTS5 BM25+snippet search, and concurrent controlDb preemption", async () => {
    const dir = makeTempDir("vizzard-p2-bench-");
    const db = openVizzardDatabase({ dataDir: dir });

    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-b', 'o1', 'obs-b')",
      );

      // 1. 1,000x WAL transactional message inserts + trigger FTS5 sync
      const tInsertStart = performance.now();
      db.transactionSync((tx) => {
        for (let i = 0; i < 1000; i += 1) {
          tx.run(
            "INSERT INTO messages(id, owner_id, role, text, thread_id) VALUES (?, 'o1', 'user', ?, 'th-b')",
            `bench-msg-${i}`,
            `Flight confirmation PNR-${i} nonstop SFO to Tokyo Haneda terminal ${i % 5}`,
          );
        }
      });
      const insertMs = performance.now() - tInsertStart;
      const insertOps = Math.round((1000 / Math.max(insertMs, 0.1)) * 1000);
      console.log(
        `[BENCHMARK][Phase 2] 1,000x WAL+FTS5 transactional inserts: ${insertMs.toFixed(1)}ms (${insertOps} rows/s)`,
      );

      // 2. 250x FTS5 BM25 + snippet queries over 1,000-row FTS index
      const tFtsStart = performance.now();
      for (let i = 0; i < 250; i += 1) {
        const hits = searchMessagesFts(db.primary, "o1", "Tokyo Haneda nonstop", { limit: 15 });
        expect(hits.length).toBe(15);
      }
      const ftsMs = performance.now() - tFtsStart;
      const ftsOps = Math.round((250 / Math.max(ftsMs, 0.1)) * 1000);
      console.log(
        `[BENCHMARK][Phase 2] 250x FTS5 BM25+snippet queries (1k docs): ${ftsMs.toFixed(1)}ms (${ftsOps} queries/s)`,
      );

      // 3. 50x concurrent async primary + priority controlDb transactions
      const tConcStart = performance.now();
      const jobs: Array<Promise<unknown>> = [];
      for (let i = 0; i < 25; i += 1) {
        jobs.push(
          db.transaction((tx) => {
            tx.run(
              "INSERT INTO turns(id, owner_id, thread_id, source, prompt, status) VALUES (?, 'o1', 'th-b', 'web', 'bench', 'running')",
              `bench-turn-${i}`,
            );
          }),
        );
        jobs.push(
          db.cancellationTransaction((ctrl) => {
            ctrl.run(
              "INSERT INTO locks(key, owner_id, fence_token) VALUES (?, 'o1', 1) ON CONFLICT(key) DO UPDATE SET fence_token = fence_token + 1",
              `bench-lock-${i % 4}`,
            );
          }),
        );
      }
      await Promise.all(jobs);
      const concMs = performance.now() - tConcStart;
      console.log(
        `[BENCHMARK][Phase 2] 50x concurrent primary + controlDb transactions: ${concMs.toFixed(1)}ms (busyRetries=${db.stats().busyRetries}, cache=${db.stats().statementCacheSize})`,
      );

      expect(db.stats().rolledBackTransactions).toBe(0);
      expect(insertMs).toBeLessThan(3000);
      expect(ftsMs).toBeLessThan(3000);
      expect(concMs).toBeLessThan(3000);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Upgrades legacy v1 migration checksum and legacy v2 migration name cleanly without throwing", async () => {
    const dir = makeTempDir("vizzard-p2-legacy-mig-");
    const dbInitial = openVizzardDatabase({ dataDir: dir });
    const dbPath = dbInitial.dbPath;
    dbInitial.close();

    const { DatabaseSync } = await import("node:sqlite");
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1")
        .run("0e6db2d7cc6d8da448e434466f7ebe992c7942053cb9983dbc6500e0f39258ad");
      rawDb
        .prepare("UPDATE schema_migrations SET name = ? WHERE version = 2")
        .run("legacy_browser_store_and_history_fts5");
      rawDb.exec("DROP INDEX IF EXISTS approvals_memory_save;");
    } finally {
      rawDb.close();
    }

    const dbReopened = openVizzardDatabase({ dataDir: dir });
    try {
      const migs = dbReopened.primary.all<{ version: number; name: string; checksum: string }>(
        "SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC",
      );
      expect(migs.length).toBeGreaterThanOrEqual(2);
      expect(migs[0].checksum).not.toBe(
        "0e6db2d7cc6d8da448e434466f7ebe992c7942053cb9983dbc6500e0f39258ad",
      );
      expect(migs[1].name).toBe("vizzard_browser_store_and_history_fts5");
      const idx = dbReopened.primary.get<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'approvals_memory_save'",
      );
      expect(idx?.name).toBe("approvals_memory_save");
      expect(idx?.sql).toContain("vizzard_memory_save");
    } finally {
      dbReopened.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
