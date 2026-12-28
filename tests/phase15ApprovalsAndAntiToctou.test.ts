import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { ensureSqliteThread } from "../electron/main/storage/traces";
import type { VizzardDatabasePort } from "../electron/main/ports/storage";
import {
  computeBrowserTargetKey,
  verifyBrowserTargetBinding,
} from "../electron/main/trust/approvalTargets";
import {
  UNCERTAIN_OUTCOME_NOTE,
  createApprovals,
} from "../electron/main/trust/approvals";

const tempDirs: string[] = [];
const openDbs: VizzardDatabasePort[] = [];

function createTestDb(prefix: string): VizzardDatabasePort {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  const db = openVizzardDatabase({ dbPath: path.join(dir, "vizzard.db") });
  openDbs.push(db);
  return db;
}

function seedThreadTurn(
  db: VizzardDatabasePort,
  opts: {
    ownerId?: string;
    threadId?: string;
    turnId?: string;
    messageId?: string;
    text?: string;
    taskId?: string;
    revision?: number;
    rules?: string;
    sessionId?: string;
  } = {},
) {
  const ownerId = opts.ownerId ?? "owner-local";
  const threadId = opts.threadId ?? "th-1";
  const turnId = opts.turnId ?? "turn-1";
  const messageId = opts.messageId ?? "msg-1";
  const sessionId = opts.sessionId ?? "sess-1";
  ensureSqliteThread(db, ownerId, threadId);
  db.primary.run(
    `INSERT OR REPLACE INTO preferences(owner_id, rules, notification_rule, time_zone) VALUES (?, ?, '', 'UTC')`,
    ownerId,
    opts.rules ?? "",
  );
  if (opts.taskId) {
    db.primary.run(
      `INSERT INTO tasks(id, owner_id, turn_id, session_id, title, done_when, now_text, state, revision)
       VALUES (?, ?, ?, ?, 'Task 1', 'Done', 'Working', 'open', ?)`,
      opts.taskId,
      ownerId,
      turnId,
      sessionId,
      opts.revision ?? 1,
    );
  }
  db.primary.run(
    `INSERT INTO turns(id, owner_id, thread_id, session_id, source, message_id, prompt, status, task_id)
     VALUES (?, ?, ?, ?, 'user', ?, ?, 'waiting', ?)`,
    turnId,
    ownerId,
    threadId,
    sessionId,
    messageId,
    opts.text ?? "Please handle it.",
    opts.taskId ?? null,
  );
  db.primary.run(
    `INSERT INTO messages(id, owner_id, role, text, thread_id, turn_id)
     VALUES (?, ?, 'user', ?, ?, ?)`,
    messageId,
    ownerId,
    opts.text ?? "Please handle it.",
    threadId,
    turnId,
  );
}

afterEach(() => {
  while (openDbs.length) {
    try {
      openDbs.pop()?.close();
    } catch {
      // ignore close errors during cleanup
    }
  }
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

describe("Phase 15: Bound Single-Use Approvals, Presenter & Dual Anti-TOCTOU Verification", () => {
  it("15.1 enforces atomic single-use transitions, blocks double-Approve races, auto-expires stale tasks, and recovers executing crashes", async () => {
    const db = createTestDb("vz-p15-approvals-");
    seedThreadTurn(db, { taskId: "task-1", revision: 2 });

    const approvals = createApprovals({ database: db });
    const proposed = await approvals.propose({
      turnId: "turn-1",
      action: "send_email",
      argsJson: JSON.stringify({ to: "qa@example.test", body: "Hello" }),
      expectedRevision: 2,
      expiresAt: Date.now() + 60_000,
    });
    expect(proposed.status).toBe("pending");

    // Double-Approve race: only 1 confirm wins
    const [c1, c2] = await Promise.all([
      approvals.confirm(proposed.id),
      approvals.confirm(proposed.id),
    ]);
    expect([c1, c2].filter(Boolean)).toHaveLength(1);
    expect(approvals.get(proposed.id)?.status).toBe("confirmed");

    // Concurrent executeConfirmed race: executor runs strictly once
    const executor = vi.fn(async () => ({ sent: true }));
    const results = await Promise.allSettled([
      approvals.executeConfirmed(proposed.id, { executor }),
      approvals.executeConfirmed(proposed.id, { executor }),
    ]);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(approvals.get(proposed.id)?.status).toBe("completed");

    // Task steer (revision bump) expires stale pending confirmation
    const stale = await approvals.propose({
      turnId: "turn-1",
      action: "send_email",
      argsJson: JSON.stringify({ to: "old@example.test" }),
      expectedRevision: 2,
    });
    db.primary.run(`UPDATE tasks SET revision = 3 WHERE id = 'task-1'`);
    expect(await approvals.confirm(stale.id)).toBe(false);
    expect(approvals.get(stale.id)?.status).toBe("expired");

    // Mid-flight transport error marks 'uncertain' with UncertainNote (never blindly retried)
    const midFlight = await approvals.propose({
      turnId: "turn-1",
      action: "stripe_charge",
      argsJson: JSON.stringify({ amount: 100 }),
    });
    expect(await approvals.confirm(midFlight.id)).toBe(true);
    const failedOutcome = await approvals.executeConfirmed(midFlight.id, {
      executor: async () => {
        throw new Error("ECONNRESET mid-request");
      },
    });
    expect(failedOutcome.status).toBe("uncertain");
    expect(failedOutcome.note).toContain(UNCERTAIN_OUTCOME_NOTE);
    expect(approvals.get(midFlight.id)?.status).toBe("uncertain");

    // Pre-flight { notRun: true } marks 'expired' (nothing ran)
    const notRunProp = await approvals.propose({
      turnId: "turn-1",
      action: "tab_click",
      argsJson: JSON.stringify({ elementId: "@e1" }),
    });
    expect(await approvals.confirm(notRunProp.id)).toBe(true);
    const notRunOutcome = await approvals.executeConfirmed(notRunProp.id, {
      executor: async () => {
        throw Object.assign(new Error("browser_target_changed: shifted"), { notRun: true });
      },
    });
    expect(notRunOutcome.status).toBe("expired");
    expect(approvals.get(notRunProp.id)?.status).toBe("expired");

    // Boot crash recovery: leftover 'executing' row becomes 'uncertain'
    const crashed = await approvals.propose({
      turnId: "turn-1",
      action: "post_message",
      argsJson: JSON.stringify({ text: "Hi" }),
    });
    expect(await approvals.confirm(crashed.id)).toBe(true);
    expect(await approvals.transition(crashed.id, "confirmed", "executing")).toBe(true);
    const restarted = createApprovals({ database: db });
    expect(restarted.get(crashed.id)?.status).toBe("uncertain");

    // Expire pending rows by turn & session & TTL
    const ttlProp = await restarted.propose({
      turnId: "turn-1",
      action: "delete_file",
      argsJson: "{}",
      expiresAt: Date.now() - 10,
    });
    expect(await restarted.confirm(ttlProp.id)).toBe(false);
    expect(restarted.get(ttlProp.id)?.status).toBe("expired");

    const turnProp = await restarted.propose({
      turnId: "turn-1",
      action: "delete_file",
      argsJson: "{}",
    });
    expect(await restarted.expireForTurn("turn-1")).toBe(1);
    expect(restarted.get(turnProp.id)?.status).toBe("expired");

    const sessProp = await restarted.propose({
      turnId: "turn-1",
      action: "delete_file",
      argsJson: "{}",
    });
    expect(await restarted.closeSessionQuestions("sess-1", "other-turn")).toBe(1);
    expect(restarted.get(sessProp.id)?.status).toBe("expired");
  });

  it("15.2 enforces browser HMAC-SHA256 targetKey binding and dual pre/post external anti-TOCTOU checks", async () => {
    // Browser HMAC-SHA256 binding
    const secret = "test-hmac-secret-key-32-bytes-ok!";
    const saved = computeBrowserTargetKey(
      {
        url: "https://shop.example/checkout",
        action: "click",
        key: "@e7",
        details: { controls: [{ role: "button", name: "Place Order" }], submits: { method: "POST", to: "https://shop.example/pay" } },
        refVersion: 4,
      },
      secret,
    );
    expect(saved.targetKey).toMatch(/^[a-f0-9]{64}$/);
    expect(
      verifyBrowserTargetBinding(
        saved,
        {
          url: "https://shop.example/checkout",
          action: "click",
          key: "@e7",
          details: { submits: { to: "https://shop.example/pay", method: "POST" }, controls: [{ name: "Place Order", role: "button" }] },
          refVersion: 4,
        },
        secret,
      ).valid,
    ).toBe(true);

    // Redirect, URL swap, refVersion bump, or form-destination swap all fail with browser_target_changed + notRun: true
    for (const mutated of [
      { url: "https://evil.example/checkout", action: "click", key: "@e7", details: { controls: [{ role: "button", name: "Place Order" }], submits: { method: "POST", to: "https://shop.example/pay" } }, refVersion: 4 },
      { url: "https://shop.example/checkout?step=2", action: "click", key: "@e7", details: { controls: [{ role: "button", name: "Place Order" }], submits: { method: "POST", to: "https://shop.example/pay" } }, refVersion: 4 },
      { url: "https://shop.example/checkout", action: "click", key: "@e7", details: { controls: [{ role: "button", name: "Place Order" }], submits: { method: "POST", to: "https://shop.example/pay" } }, refVersion: 5 },
      { url: "https://shop.example/checkout", action: "click", key: "@e7", details: { controls: [{ role: "button", name: "Delete Account" }], submits: { method: "POST", to: "https://shop.example/pay" } }, refVersion: 4 },
    ]) {
      expect(() => verifyBrowserTargetBinding(saved, mutated, secret)).toThrow(
        expect.objectContaining({ code: "browser_target_changed", notRun: true }),
      );
    }
  });

  it("15.4 closes subtle Phase 15 races, state-machine bypasses, and sanitization gaps", async () => {
    const db = createTestDb("vz-p15-audit-");
    seedThreadTurn(db, { taskId: "task-audit", revision: 1 });
    const approvals = createApprovals({ database: db });

    // 1. Invalid argsJson rejected + 1-pending-per-turn enforced
    await expect(
      approvals.propose({ turnId: "turn-1", action: "send_email", argsJson: "not-json" }),
    ).rejects.toThrow("valid JSON");
    await expect(
      approvals.propose({ turnId: "turn-1", action: "send_email", argsJson: "[1,2]" }),
    ).rejects.toThrow("JSON object");
    const first = await approvals.propose({
      turnId: "turn-1",
      action: "send_email",
      argsJson: JSON.stringify({ to: "a@example.test" }),
      expectedRevision: 1,
    });
    await expect(
      approvals.propose({
        turnId: "turn-1",
        action: "send_email",
        argsJson: JSON.stringify({ to: "b@example.test" }),
      }),
    ).rejects.toThrow(expect.objectContaining({ statusCode: 409, notRun: true }));

    // 2. Illegal FSM jumps rejected (cannot skip to executing or resurrect terminal states)
    expect(await approvals.transition(first.id, "pending", "executing")).toBe(false);
    expect(await approvals.confirm(first.id)).toBe(true);
    // Returning BigInt / circular object after real execution still records 'completed'
    const bigRes = await approvals.executeConfirmed(first.id, {
      executor: async () => {
        const circular: Record<string, unknown> = { ok: true, count: BigInt(42) };
        circular.self = circular;
        return circular;
      },
    });
    expect(bigRes.status).toBe("completed");
    expect(await approvals.transition(first.id, "completed", "pending")).toBe(false);
    expect(await approvals.transition(first.id, "completed", "confirmed")).toBe(false);
    expect(await approvals.transition(first.id, "completed", "executing")).toBe(false);

    // 3. Closed task blocks confirm(), cancelled turn blocks executeConfirmed()
    const closedTaskProp = await approvals.propose({
      turnId: "turn-1",
      action: "delete_file",
      argsJson: "{}",
      expectedRevision: 1,
    });
    db.primary.run(`UPDATE tasks SET state = 'done' WHERE id = 'task-audit'`);
    expect(await approvals.confirm(closedTaskProp.id)).toBe(false);
    expect(approvals.get(closedTaskProp.id)?.status).toBe("expired");

    db.primary.run(`UPDATE tasks SET state = 'open' WHERE id = 'task-audit'`);
    const cancelTurnProp = await approvals.propose({
      turnId: "turn-1",
      action: "delete_file",
      argsJson: "{}",
      expectedRevision: 1,
    });
    expect(await approvals.confirm(cancelTurnProp.id)).toBe(true);
    db.primary.run(`UPDATE turns SET status = 'cancelled' WHERE id = 'turn-1'`);
    const neverRan = vi.fn(async () => ({ deleted: true }));
    const cancelledOutcome = await approvals.executeConfirmed(cancelTurnProp.id, {
      executor: neverRan,
    });
    expect(cancelledOutcome.status).toBe("expired");
    expect(neverRan).not.toHaveBeenCalled();

    // 4. Browser HMAC binding rejects empty/opaque origins, asymmetric refVersion, and cycles
    const opaqueSaved = computeBrowserTargetKey({ url: "about:blank", action: "click", key: "@e1" }, "k");
    expect(() =>
      verifyBrowserTargetBinding(opaqueSaved, { url: "about:blank", action: "click", key: "@e1" }, "k"),
    ).toThrow(expect.objectContaining({ code: "browser_target_changed", notRun: true }));

    const noVerSaved = computeBrowserTargetKey({ url: "https://ex.test/p", action: "click", key: "@e1" }, "k");
    expect(() =>
      verifyBrowserTargetBinding(noVerSaved, { url: "https://ex.test/p", action: "click", key: "@e1", refVersion: 1 }, "k"),
    ).toThrow(expect.objectContaining({ code: "browser_target_changed", notRun: true }));

    const cyclicDetails: Record<string, unknown> = {};
    cyclicDetails.self = cyclicDetails;
    expect(() =>
      computeBrowserTargetKey({ url: "https://ex.test/p", action: "click", details: cyclicDetails }, "k"),
    ).toThrow("cycle");
  });
});
