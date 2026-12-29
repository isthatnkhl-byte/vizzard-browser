import crypto from "node:crypto";
import {
  assertTurnFence,
  FencedTurnLockError,
  lockKey,
  startTurnLease,
} from "../core/locks";
import {
  BURST_COALESCE_MS,
  HANDED_OFF_TOOLS,
  TURN_HEARTBEAT_MS,
  TURN_LEASE_MS,
  TURN_MAX_WALL_CLOCK_MS,
  type CoalescedTurnBatch,
  type TurnLeaseHandle,
} from "../ports/locks";
import type { VizzardDatabasePort, DatabaseClientPort } from "../ports/storage";
import { afterCommit } from "../storage/transaction";
import {
  abortTurns,
  cancelTurnsInTx,
  registerTurnController,
  stopThreadUrgently,
} from "./turnCancellation";
import { laterSupersedingTurnSql, waitingTurnSql } from "./turnChain";

export const CHAT_CLEARED_MESSAGE =
  "Started a fresh chat. Your tasks, files, accounts and memory are still here. Previous messages are available in search.";

export class CoordinatorHandoffLockedError extends Error {
  readonly code = "COORDINATOR_HANDED_OFF";

  constructor() {
    super(
      "Not run: this request is already handed to a task, which does this work. Do not repeat it in chat. Start a task for any other request, or end the turn.",
    );
    this.name = "CoordinatorHandoffLockedError";
  }
}

/**
 * Enforces the coordinator handoff invariant:
 * once `task start` or `task reply` executes in the current `requestRevision`, non-control tools
 * are locked until a new owner instruction increments `requestRevision`.
 */
export class CoordinatorHandoffGuard {
  private requestRevision = 0;
  private taskStartRevision = -1;
  private unreadRefusedRevision = -1;
  private owedRefused = false;
  private readonly owedMessageIds = new Set<string>();

  getRequestRevision(): number {
    return this.requestRevision;
  }

  getTaskStartRevision(): number {
    return this.taskStartRevision;
  }

  incrementRevision(newMessageIds: string[] = []): number {
    this.requestRevision += 1;
    this.owedRefused = false;
    for (const id of newMessageIds) {
      if (id) this.owedMessageIds.add(id);
    }
    return this.requestRevision;
  }

  markTaskStarted(revision = this.requestRevision): void {
    this.taskStartRevision = revision;
  }

  markReplied(messageIds?: string[]): void {
    if (!messageIds) {
      this.owedMessageIds.clear();
      return;
    }
    for (const id of messageIds) {
      this.owedMessageIds.delete(id);
    }
  }

  isLocked(): boolean {
    return (
      this.taskStartRevision === this.requestRevision &&
      this.owedMessageIds.size === 0
    );
  }

  /**
   * Suppresses duplicate coordinator text once a task
   * has taken over the current `requestRevision` and no owner messages remain owed.
   */
  shouldSuppressOutput(): boolean {
    return this.isLocked();
  }

  /**
   * Prevents silent or premature turn exit / pause when unread owner messages are queued
   * or an owner question remains unanswered.
   */
  checkTurnCompletion(opts: { hasUnreadQueued: boolean }):
    | { action: "allow" }
    | { action: "suppress_text" }
    | { action: "continue_unread"; message: string }
    | { action: "continue_unanswered"; message: string } {
    if (opts.hasUnreadQueued && this.unreadRefusedRevision !== this.requestRevision) {
      this.unreadRefusedRevision = this.requestRevision;
      return {
        action: "continue_unread",
        message:
          "Not run, and no question was asked: the owner sent new messages you have not read yet. They follow this result; read them, then ask only if you still need to.",
      };
    }
    if (this.owedMessageIds.size > 0 && !this.owedRefused) {
      this.owedRefused = true;
      return {
        action: "continue_unanswered",
        message:
          "Not run, and no question was asked: the owner's latest messages have no answer yet. Answer them in text now, then call this again.",
      };
    }
    if (this.isLocked()) {
      return { action: "suppress_text" };
    }
    return { action: "allow" };
  }

  assertToolAllowed(toolName: string, options?: { nested?: boolean }): void {
    if (options?.nested) return;
    if (this.isLocked() && !HANDED_OFF_TOOLS.has(toolName)) {
      throw new CoordinatorHandoffLockedError();
    }
  }
}

/**
 * Resolves which owner message ID a reply/attachment targets when multiple steer or burst
 * messages arrive mid-turn.
 */
export function resolveOwnerRequestMessage(opts: {
  requestedId?: unknown;
  sourceMessageId: string | null;
  ownerMessageIds: string[];
  burstIds?: string[];
}): string | null {
  const burst = opts.burstIds ?? [];
  const merged = (id: string): string =>
    burst.includes(id) && burst.length > 0 ? burst[burst.length - 1] : id;

  if (opts.requestedId !== undefined) {
    if (
      typeof opts.requestedId !== "string" ||
      !opts.ownerMessageIds.includes(opts.requestedId)
    ) {
      throw new Error(
        "request must be currentMessageId or the messageId of an owner message sent while you worked.",
      );
    }
    return merged(opts.requestedId);
  }

  if (new Set(opts.ownerMessageIds.map(merged)).size > 1) {
    throw new Error(
      "The owner sent several messages during this turn. Set request to the messageId of the one this work serves.",
    );
  }
  return opts.sourceMessageId;
}

export interface SteeredBatchMessage {
  id: string;
  text: string;
  taskId?: string | null;
  taskRevision?: number;
}

/**
 * Formats mid-turn steered owner messages with structured batch indexing (`batch: { index, total }`).
 */
export function formatSteeredInstruction(
  message: { id: string; text: string; replyToMessageId?: string | null },
  batch: { index: number; total: number } = { index: 0, total: 1 },
): string {
  const guide =
    "If it adds to, changes or replaces the work in progress, apply it and continue. If it is a separate request you can answer without the earlier work, answer it in text in your next message, before or alongside your next tool call, then continue the earlier work; do not hold the answer for your final reply. For each separate request that needs web, browser or app lookups, call task start in parallel right away instead of juggling it in chat.";
  const lead =
    batch.total <= 1
      ? `The owner sent this while you were working. ${guide}`
      : batch.index < batch.total - 1
        ? `The owner sent ${batch.total} messages together while you were working. This is message ${batch.index + 1}; read them all before you answer.`
        : `This is the last of the ${batch.total} messages the owner sent together while you were working. Take them as one update: a later message can correct an earlier one. ${guide} Answer them together in one short message, without replyToMessageId, and state only what changed or what you need; do not confirm each detail separately or restate what earlier replies said.`;

  return `${lead}\nRequest data (JSON):\n${JSON.stringify({
    messageId: message.id,
    replyTo: message.replyToMessageId ?? null,
    currentInstruction: message.text,
  })}`;
}

export interface ThreadQueueOptions {
  database: VizzardDatabasePort;
  ownerId?: string;
  burstCoalesceMs?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  maxWallClockMs?: number;
  onBatchReady?: (batch: CoalescedTurnBatch, lease: TurnLeaseHandle) => Promise<void> | void;
  onOrphanReleased?: (info: { turnId: string; sessionId: string; threadId: string }) => void;
  onRefresh?: () => void;
}

export type ThreadSubmissionResult =
  | {
      kind: "slash";
      command: "/stop" | "/clear" | "/tasks" | "/status";
      threadId: string;
      message?: string;
      cancelledTurnIds?: string[];
      cancelledTaskIds?: string[];
      tasks?: Array<{ id: string; title: string; state: string; revision: number }>;
      activeTurnCount?: number;
      queuedTurnCount?: number;
    }
  | {
      kind: "enqueued";
      threadId: string;
      sessionId: string;
      turnId: string;
      messageId: string;
      coalesced: boolean;
      steeredRunningTurnId?: string;
      startAfterIso: string | null;
      taskRevision: number;
    };

export class ThreadQueue {
  private readonly db: VizzardDatabasePort;
  private readonly ownerId: string;
  private readonly burstCoalesceMs: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly maxWallClockMs: number;
  private readonly onBatchReady?: (
    batch: CoalescedTurnBatch,
    lease: TurnLeaseHandle,
  ) => Promise<void> | void;
  private readonly onOrphanReleased?: (info: {
    turnId: string;
    sessionId: string;
    threadId: string;
  }) => void;
  private readonly onRefresh?: () => void;

  private readonly delayedDrains = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeLeases = new Map<string, TurnLeaseHandle>();
  private readonly activeHandlers = new Set<Promise<unknown>>();
  private chatStopController = new AbortController();
  private stopping = false;

  constructor(options: ThreadQueueOptions) {
    this.db = options.database;
    this.ownerId = options.ownerId ?? "owner-local";
    this.burstCoalesceMs =
      options.burstCoalesceMs !== undefined
        ? Math.max(0, Math.min(5_000, Math.floor(options.burstCoalesceMs)))
        : BURST_COALESCE_MS;
    this.leaseMs = Math.max(50, Math.floor(options.leaseMs ?? TURN_LEASE_MS));
    this.heartbeatMs = Math.max(15, Math.floor(options.heartbeatMs ?? TURN_HEARTBEAT_MS));
    this.maxWallClockMs = Math.max(
      100,
      Math.floor(options.maxWallClockMs ?? TURN_MAX_WALL_CLOCK_MS),
    );
    this.onBatchReady = options.onBatchReady;
    this.onOrphanReleased = options.onOrphanReleased;
    this.onRefresh = options.onRefresh;
  }

  getChatIntakeSignal(): AbortSignal {
    return this.chatStopController.signal;
  }

  hasBatchConsumer(): boolean {
    return typeof this.onBatchReady === "function";
  }

  getActiveLease(turnId: string): TurnLeaseHandle | undefined {
    return this.activeLeases.get(turnId);
  }

  ensureActiveThreadTx(
    tx: DatabaseClientPort,
    threadId?: string,
  ): { id: string; chatClearedAt: string | null } {
    if (threadId && threadId.trim()) {
      const targetId = threadId.trim();
      const byId = tx.get<{ id: string; owner_id: string; archived_at: string | null; chat_cleared_at: string | null }>(
        `SELECT id, owner_id, archived_at, chat_cleared_at
         FROM threads
         WHERE id = ?`,
        targetId,
      );
      if (byId) {
        if (byId.owner_id !== this.ownerId) {
          throw new Error("Thread does not belong to the active owner.");
        }
        if (byId.archived_at !== null) {
          throw new Error("Cannot submit work to an archived thread.");
        }
        return { id: byId.id, chatClearedAt: byId.chat_cleared_at };
      }
      tx.run(
        `INSERT OR IGNORE INTO threads(id, owner_id, observer_session_id, archived_at)
         VALUES (?, ?, ?, NULL)`,
        targetId,
        this.ownerId,
        targetId,
      );
      return { id: targetId, chatClearedAt: null };
    }
    const existing = tx.get<{ id: string; chat_cleared_at: string | null }>(
      `SELECT id, chat_cleared_at
       FROM threads
       WHERE owner_id = ? AND archived_at IS NULL
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
      this.ownerId,
    );
    if (existing) {
      return { id: existing.id, chatClearedAt: existing.chat_cleared_at };
    }
    const id = crypto.randomUUID();
    const observerSessionId = crypto.randomUUID();
    tx.run(
      `INSERT INTO threads(id, owner_id, observer_session_id, archived_at)
       VALUES (?, ?, ?, NULL)`,
      id,
      this.ownerId,
      observerSessionId,
    );
    return { id, chatClearedAt: null };
  }

  ensureActiveThread(threadId?: string): { id: string; chatClearedAt: string | null } {
    return this.db.transactionSync((tx) => this.ensureActiveThreadTx(tx, threadId), "immediate");
  }

  private scheduleDelayedDrain(sessionId: string, delayMs: number): void {
    const existing = this.delayedDrains.get(sessionId);
    if (existing) {
      clearTimeout(existing);
    }
    if (this.stopping || this.db.isClosed()) return;
    const waitMs = Math.max(0, Math.floor(delayMs)) + 5;
    const timer = setTimeout(() => {
      if (this.delayedDrains.get(sessionId) === timer) {
        this.delayedDrains.delete(sessionId);
      }
      if (!this.stopping && !this.db.isClosed() && this.onBatchReady) {
        const p = this.drainAndDispatch(sessionId).catch(() => {});
        this.activeHandlers.add(p);
        void p.finally(() => this.activeHandlers.delete(p));
      }
    }, waitMs);
    timer.unref?.();
    this.delayedDrains.set(sessionId, timer);
  }

  /**
   * Submits user input, routing `/stop`, `/clear`, `/tasks`, `/status` immediately
   * and coalescing bursts inside `burstCoalesceMs` (`900ms`) or steering running turns.
   */
  async submitInput(input: {
    text: string;
    threadId?: string;
    channel?: string;
    replyToMessageId?: string | null;
    clientMessageId?: string;
    taskId?: string;
    sourceId?: string;
    immediate?: boolean;
  }): Promise<ThreadSubmissionResult> {
    const trimmed = input.text.trim();
    const cmd = trimmed.toLowerCase();

    if (cmd === "/stop") {
      const stopped = await this.stopAll(input.threadId, input.threadId);
      return {
        kind: "slash",
        command: "/stop",
        threadId: stopped.threadId,
        cancelledTurnIds: stopped.ids,
        cancelledTaskIds: stopped.cancelledTaskIds,
      };
    }

    if (cmd === "/clear") {
      return this.clearChat(input.channel ?? "web", input.clientMessageId, input.threadId);
    }

    if (cmd === "/tasks") {
      const thread = this.ensureActiveThread(input.threadId);
      const tasks = this.db.primary.all<{
        id: string;
        title: string;
        state: string;
        revision: number;
      }>(
        `SELECT id, title, state, revision
         FROM tasks
         WHERE owner_id = ?
         ORDER BY updated_at DESC
         LIMIT 25`,
        this.ownerId,
      );
      return {
        kind: "slash",
        command: "/tasks",
        threadId: thread.id,
        tasks,
      };
    }

    if (cmd === "/status") {
      const thread = this.ensureActiveThread(input.threadId);
      const counts = this.db.primary.get<{ active: number; queued: number }>(
        `SELECT
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
         FROM turns
         WHERE owner_id = ? AND thread_id = ?`,
        this.ownerId,
        thread.id,
      );
      return {
        kind: "slash",
        command: "/status",
        threadId: thread.id,
        activeTurnCount: Number(counts?.active ?? 0),
        queuedTurnCount: Number(counts?.queued ?? 0),
      };
    }

    const channel = input.channel ?? "web";
    const result = await this.db.transaction((tx) => {
      const thread = this.ensureActiveThreadTx(tx, input.threadId);
      lockKey(tx, `thread:${thread.id}`, this.ownerId);

      // Identify active waiting turn via waitingTurnSql and cancel obsolete waiting turns
      const waitingTurn = tx.get<{ id: string; session_id: string; message_id: string | null }>(
        `SELECT u.id, u.session_id, u.message_id
         FROM turns u
         WHERE u.owner_id = ?
           AND u.thread_id = ?
           AND ${waitingTurnSql("u")}
           AND NOT ${laterSupersedingTurnSql}
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT 1`,
        this.ownerId,
        thread.id,
      );

      const isDirectReplyToWaiting = Boolean(
        waitingTurn &&
          (!input.replyToMessageId ||
            waitingTurn.message_id === input.replyToMessageId),
      );
      const sessionId =
        isDirectReplyToWaiting && waitingTurn ? waitingTurn.session_id : thread.id;

      // Cancel any obsolete waiting turns on the target session (e.g. unanswered prompts superseded by new user instructions)
      const obsoleteWaitNow = new Date().toISOString();
      const cancelledWaiting = tx.all<{ id: string }>(
        `UPDATE turns
         SET status = 'cancelled',
             finished_at = COALESCE(finished_at, ?),
             lease_expires_at = NULL,
             fence_token = fence_token + 1
         WHERE id IN (
           SELECT u.id FROM turns u
           WHERE u.owner_id = ? AND u.thread_id = ? AND u.status = 'waiting'
             AND (? = 0 OR u.id <> ?)
         )
         RETURNING id`,
        obsoleteWaitNow,
        this.ownerId,
        thread.id,
        isDirectReplyToWaiting && waitingTurn ? 1 : 0,
        waitingTurn?.id ?? "",
      );
      if (cancelledWaiting.length > 0) {
        tx.run(
          `UPDATE card_interactions
           SET status = 'superseded', updated_at = ?
           WHERE owner_id = ? AND thread_id = ? AND session_id = ? AND status = 'open'`,
          obsoleteWaitNow,
          this.ownerId,
          thread.id,
          sessionId,
        );
      }

      // Check if an active turn is already running in this session
      const runningTurn = tx.get<{ id: string; task_id: string | null; task_revision: number }>(
        `SELECT id, task_id, task_revision
         FROM turns
         WHERE owner_id = ? AND session_id = ? AND status = 'running'
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        this.ownerId,
        sessionId,
      );

      // Increment task revision when steering an active running turn (`task_revision`)
      let taskRevision = 1;
      const effectiveTaskId = input.taskId ?? runningTurn?.task_id ?? null;
      if (effectiveTaskId) {
        if (runningTurn) {
          const revRow = tx.get<{ revision: number }>(
            `UPDATE tasks
             SET revision = revision + 1,
                 updated_at = ?
             WHERE id = ? AND owner_id = ?
             RETURNING revision`,
            new Date().toISOString(),
            effectiveTaskId,
            this.ownerId,
          );
          taskRevision = Number(revRow?.revision ?? runningTurn.task_revision + 1);
        } else {
          const existingTask = tx.get<{ revision: number }>(
            "SELECT revision FROM tasks WHERE id = ? AND owner_id = ?",
            effectiveTaskId,
            this.ownerId,
          );
          taskRevision = Number(existingTask?.revision ?? 1);
        }
      } else if (runningTurn) {
        taskRevision = runningTurn.task_revision + 1;
      }

      const coalesce =
        !input.immediate &&
        this.burstCoalesceMs > 0 &&
        !runningTurn &&
        !isDirectReplyToWaiting &&
        sessionId === thread.id &&
        !String(input.sourceId ?? "").startsWith("reaction-reply:");

      const startAfterIso = coalesce
        ? new Date(Date.now() + this.burstCoalesceMs).toISOString()
        : null;

      // Extend any currently pending queued turns in the same session so the burst drains atomically together
      if (coalesce && startAfterIso) {
        tx.run(
          `UPDATE turns
           SET start_after = ?
           WHERE owner_id = ? AND session_id = ? AND status = 'queued'`,
          startAfterIso,
          this.ownerId,
          sessionId,
        );
      }

      const messageId = input.clientMessageId ?? crypto.randomUUID();
      const turnId = crypto.randomUUID();
      const nowIso = new Date().toISOString();

      tx.run(
        `INSERT INTO turns(
           id, owner_id, thread_id, session_id, task_id, task_revision,
           source, source_id, message_id, prompt, channel, status,
           parent_turn_id, start_after, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'user', ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        turnId,
        this.ownerId,
        thread.id,
        sessionId,
        effectiveTaskId,
        taskRevision,
        input.sourceId ?? null,
        messageId,
        input.text,
        channel,
        waitingTurn?.id ?? null,
        startAfterIso,
        nowIso,
      );

      tx.run(
        `INSERT INTO messages(
           id, owner_id, role, text, thread_id, turn_id, reply_to_message_id, created_at
         ) VALUES (?, ?, 'user', ?, ?, ?, ?, ?)`,
        messageId,
        this.ownerId,
        input.text,
        thread.id,
        turnId,
        input.replyToMessageId ?? null,
        nowIso,
      );

      if (runningTurn) {
        tx.run(
          `INSERT INTO turn_events(id, turn_id, type, summary, detail, created_at)
           VALUES (?, ?, 'steered', ?, ?, ?)`,
          crypto.randomUUID(),
          runningTurn.id,
          trimmed.slice(0, 120),
          JSON.stringify({ messageId, steeredTurnId: turnId, taskRevision }),
          nowIso,
        );
      }

      afterCommit(tx, () => {
        if (!runningTurn && this.onBatchReady) {
          if (coalesce) {
            this.scheduleDelayedDrain(sessionId, this.burstCoalesceMs);
          } else {
            this.scheduleDelayedDrain(sessionId, 0);
          }
        }
        this.onRefresh?.();
      });

      return {
        kind: "enqueued" as const,
        threadId: thread.id,
        sessionId,
        turnId,
        messageId,
        coalesced: coalesce,
        ...(runningTurn ? { steeredRunningTurnId: runningTurn.id } : {}),
        startAfterIso,
        taskRevision,
      };
    });

    return result;
  }

  /**
   * Claims contiguous queued `'user'` / `'task'` turns on `sessionId` into a single
   * running leader turn with a fresh monotonic `fence_token` (`takeQueuedMessages` parity).
   */
  claimCoalescedBatch(
    sessionId: string,
    opts: { force?: boolean; channel?: string } = {},
  ): CoalescedTurnBatch | null {
    return this.db.transactionSync((tx) => {
      const running = tx.get<{ id: string }>(
        `SELECT id FROM turns
         WHERE owner_id = ? AND session_id = ? AND status = 'running'
         LIMIT 1`,
        this.ownerId,
        sessionId,
      );
      if (running) return null;

      const queued = tx.all<{
        id: string;
        thread_id: string;
        source: string;
        channel: string;
        message_id: string | null;
        prompt: string;
        start_after: string | null;
      }>(
        `SELECT id, thread_id, source, channel, message_id, prompt, start_after
         FROM turns
         WHERE owner_id = ? AND session_id = ? AND status = 'queued'
         ORDER BY created_at ASC, id ASC`,
        this.ownerId,
        sessionId,
      );
      if (queued.length === 0) return null;

      const nowIso = new Date().toISOString();
      if (!opts.force) {
        const delayed = queued.some((q) => q.start_after !== null && q.start_after > nowIso);
        if (delayed) return null;
      }

      const leader = queued[0];
      const expectedChannel = opts.channel ?? leader.channel;
      const taken: typeof queued = [];
      for (const row of queued) {
        if (taken.length === 0) {
          taken.push(row);
          continue;
        }
        if (
          (row.source === "user" || row.source === "task") &&
          row.channel === expectedChannel &&
          row.message_id
        ) {
          taken.push(row);
        } else {
          break;
        }
      }

      const leaderExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
      const claimed = tx.get<{ fence_token: number }>(
        `UPDATE turns
         SET status = 'running',
             fence_token = fence_token + 1,
             lease_expires_at = ?,
             started_at = COALESCE(started_at, ?)
         WHERE id = ? AND owner_id = ? AND status = 'queued'
         RETURNING fence_token`,
        leaderExpiresAt,
        nowIso,
        leader.id,
        this.ownerId,
      );
      if (!claimed) return null;

      const absorbedIds = taken.slice(1).map((t) => t.id);
      if (absorbedIds.length > 0) {
        const placeholders = absorbedIds.map(() => "?").join(", ");
        tx.run(
          `UPDATE messages SET turn_id = ? WHERE turn_id IN (${placeholders}) AND owner_id = ?`,
          leader.id,
          ...absorbedIds,
          this.ownerId,
        );
        tx.run(
          `UPDATE turns
           SET status = 'succeeded', finished_at = ?
           WHERE id IN (${placeholders}) AND owner_id = ?`,
          nowIso,
          ...absorbedIds,
          this.ownerId,
        );
      }

      const entries = taken.map((row, index) => ({
        turnId: row.id,
        messageId: row.message_id ?? row.id,
        text: row.prompt,
        index,
      }));
      const combinedPrompt = entries.map((e) => e.text).join("\n\n");

      return {
        leaderTurnId: leader.id,
        threadId: leader.thread_id,
        sessionId,
        fenceToken: Number(claimed.fence_token),
        combinedPrompt,
        messageIds: entries.map((e) => e.messageId),
        batch: {
          total: entries.length,
          entries,
        },
      };
    }, "immediate");
  }

  /**
   * Drains queued steer messages targeting an active running turn and returns
   * formatted `steeredInstruction` payloads plus merged message IDs (`batch.total > 1`).
   */
  takePendingSteers(
    runningTurnId: string,
    fenceToken: number,
  ): {
    steered: SteeredBatchMessage[];
    formattedInstructions: string[];
  } {
    return this.db.transactionSync((tx) => {
      assertTurnFence(tx, {
        turnId: runningTurnId,
        ownerId: this.ownerId,
        expectedFence: fenceToken,
      });

      const runRow = tx.get<{ session_id: string; channel: string }>(
        "SELECT session_id, channel FROM turns WHERE id = ? AND owner_id = ?",
        runningTurnId,
        this.ownerId,
      );
      if (!runRow) {
        throw new FencedTurnLockError("TURN_STOPPED");
      }

      const queued = tx.all<{
        id: string;
        source: string;
        channel: string;
        message_id: string | null;
        prompt: string;
        task_id: string | null;
        task_revision: number;
      }>(
        `SELECT id, source, channel, message_id, prompt, task_id, task_revision
         FROM turns
         WHERE owner_id = ? AND session_id = ? AND status = 'queued'
         ORDER BY created_at ASC, id ASC`,
        this.ownerId,
        runRow.session_id,
      );

      const taken: typeof queued = [];
      for (const row of queued) {
        if (
          (row.source === "user" || row.source === "task") &&
          row.channel === runRow.channel &&
          row.message_id
        ) {
          taken.push(row);
        } else {
          break;
        }
      }
      if (taken.length === 0) {
        return { steered: [], formattedInstructions: [] };
      }

      const ids = taken.map((t) => t.id);
      const placeholders = ids.map(() => "?").join(", ");
      const nowIso = new Date().toISOString();

      tx.run(
        `UPDATE messages SET turn_id = ? WHERE turn_id IN (${placeholders}) AND owner_id = ?`,
        runningTurnId,
        ...ids,
        this.ownerId,
      );
      tx.run(
        `UPDATE turns SET status = 'succeeded', finished_at = ? WHERE id IN (${placeholders}) AND owner_id = ?`,
        nowIso,
        ...ids,
        this.ownerId,
      );

      for (const row of taken) {
        if (row.task_id) {
          tx.run(
            `UPDATE tasks
             SET applied_revision = MAX(applied_revision, ?),
                 turn_id = CASE WHEN turn_id IN (${placeholders}) THEN ? ELSE turn_id END,
                 updated_at = ?
             WHERE id = ? AND owner_id = ?`,
            row.task_revision,
            ...ids,
            runningTurnId,
            nowIso,
            row.task_id,
            this.ownerId,
          );
        }
      }

      const total = taken.length;
      const steered = taken.map((row) => ({
        id: row.message_id ?? row.id,
        text: row.prompt,
        taskId: row.task_id,
        taskRevision: row.task_revision,
      }));
      const formattedInstructions = steered.map((msg, index) =>
        formatSteeredInstruction(msg, { index, total }),
      );
      return { steered, formattedInstructions };
    }, "immediate");
  }

  /**
   * Checks whether `sessionId` currently has unread queued user/task messages (`hasQueuedMessages` parity).
   */
  hasQueuedMessages(sessionId: string, channel = "web"): boolean {
    const next = this.db.primary.get<{
      source: string;
      channel: string;
      message_id: string | null;
    }>(
      `SELECT u.source, u.channel, u.message_id
       FROM turns u
       WHERE u.owner_id = ? AND u.session_id = ? AND u.status = 'queued'
       ORDER BY u.created_at ASC, u.id ASC
       LIMIT 1`,
      this.ownerId,
      sessionId,
    );
    return Boolean(
      next &&
        (next.source === "user" || next.source === "task") &&
        next.channel === channel &&
        next.message_id,
    );
  }

  /**
   * Drains the next ready batch for `sessionId` and executes `onBatchReady` inside a fenced lease.
   */
  async drainAndDispatch(sessionId: string, opts: { force?: boolean } = {}): Promise<boolean> {
    if (this.stopping || this.db.isClosed()) return false;
    const claimed = this.claimCoalescedBatch(sessionId, opts);
    if (!claimed) return false;

    const lease = this.attachExistingRunningLease(claimed.leaderTurnId, claimed.fenceToken);
    const unregisterCtrl = registerTurnController(
      claimed.leaderTurnId,
      new AbortController(),
    );
    this.activeLeases.set(claimed.leaderTurnId, lease);

    try {
      await this.onBatchReady?.(claimed, lease);
      if (!lease.isLost() && !lease.signal.aborted) {
        lease.release("succeeded");
      } else {
        lease.release();
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lease.release(lease.signal.aborted ? "cancelled" : "failed", msg);
      throw err;
    } finally {
      this.activeLeases.delete(claimed.leaderTurnId);
      unregisterCtrl();
      if (!this.stopping && !this.db.isClosed()) {
        this.reconcileQueuedTurns();
      }
    }
  }

  private attachExistingRunningLease(
    turnId: string,
    fenceToken: number,
  ): TurnLeaseHandle {
    return startTurnLease(this.db, {
      turnId,
      ownerId: this.ownerId,
      leaseMs: this.leaseMs,
      heartbeatMs: this.heartbeatMs,
      maxWallClockMs: this.maxWallClockMs,
      preClaimedFenceToken: fenceToken,
    });
  }

  /**
   * Cancels all active (`queued`, `running`, `waiting`) turns on the active thread urgently via `controlDb`.
   */
  async stopAll(
    sessionId?: string,
    threadId?: string,
  ): Promise<{
    threadId: string;
    ids: string[];
    cancelledTaskIds: string[];
  }> {
    const thread = this.ensureActiveThread(threadId ?? sessionId);
    const scopedKeys = new Set<string>([thread.id]);
    if (sessionId) scopedKeys.add(sessionId);
    for (const key of scopedKeys) {
      const timer = this.delayedDrains.get(key);
      if (timer) {
        clearTimeout(timer);
        this.delayedDrains.delete(key);
      }
    }
    const res = await stopThreadUrgently(this.db, {
      threadId: thread.id,
      ownerId: this.ownerId,
      sessionId: sessionId ?? null,
    });
    abortTurns(res.ids);
    for (const id of res.ids) {
      this.activeLeases.get(id)?.release("cancelled", "Stopped by user");
    }
    this.onRefresh?.();
    return {
      threadId: thread.id,
      ids: res.ids,
      cancelledTaskIds: res.cancelledTaskIds,
    };
  }

  /**
   * Executes `/clear` over `controlDb`, cancelling active turns in main session,
   * aborting in-flight chat intake, resetting `chat_cleared_at`, and recording assistant acknowledgment.
   */
  async clearChat(
    channel = "web",
    messageId: string = crypto.randomUUID(),
    threadId?: string,
  ): Promise<ThreadSubmissionResult> {
    return this.db.cancellationTransaction((ctrl) => {
      const thread = this.ensureActiveThreadTx(ctrl, threadId);
      const previous = this.chatStopController;
      afterCommit(ctrl, () => {
        const delayed = this.delayedDrains.get(thread.id);
        if (delayed) {
          clearTimeout(delayed);
          this.delayedDrains.delete(thread.id);
        }
        abortTurns(cancelled.ids);
        for (const id of cancelled.ids) {
          this.activeLeases.get(id)?.release("cancelled", "Chat cleared");
        }
        this.chatStopController = new AbortController();
        previous.abort(new DOMException("Chat cleared", "AbortError"));
        this.onRefresh?.();
      });

      const cancelled = cancelTurnsInTx(ctrl, {
        threadId: thread.id,
        ownerId: this.ownerId,
        sessionId: thread.id,
        withdrawRequest: false,
      });

      const nowIso = new Date().toISOString();
      const turnId = crypto.randomUUID();
      ctrl.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, source_id, message_id, prompt, channel, status, finished_at, created_at)
         VALUES (?, ?, ?, ?, 'user', ?, ?, '/clear', ?, 'succeeded', ?, ?)`,
        turnId,
        this.ownerId,
        thread.id,
        thread.id,
        `clear:${messageId}`,
        messageId,
        channel,
        nowIso,
        nowIso,
      );
      ctrl.run(
        `UPDATE threads SET chat_restarted_at = ?, chat_cleared_at = ?, updated_at = ?
         WHERE id = ? AND owner_id = ?`,
        nowIso,
        nowIso,
        nowIso,
        thread.id,
        this.ownerId,
      );
      ctrl.run(
        `INSERT INTO messages(id, owner_id, thread_id, turn_id, role, text, created_at)
         VALUES (?, ?, ?, ?, 'user', '/clear', ?)`,
        messageId,
        this.ownerId,
        thread.id,
        turnId,
        nowIso,
      );
      ctrl.run(
        `INSERT INTO messages(id, owner_id, thread_id, turn_id, role, text, created_at)
         VALUES (?, ?, ?, ?, 'assistant', ?, ?)`,
        crypto.randomUUID(),
        this.ownerId,
        thread.id,
        turnId,
        CHAT_CLEARED_MESSAGE,
        nowIso,
      );

      return {
        kind: "slash",
        command: "/clear",
        threadId: thread.id,
        message: CHAT_CLEARED_MESSAGE,
        cancelledTurnIds: cancelled.ids,
        cancelledTaskIds: cancelled.cancelledTaskIds,
      };
    });
  }

  /**
   * Reconciles orphaned `'running'` turns with expired leases across reboots/crashes (`sweepExpiredTurns` parity).
   * Renews healthy active local leases under `fence_token`, and fails + releases orphaned ones.
   */
  sweepExpiredTurns(): { swept: number; renewed: number; releasedTurnIds: string[] } {
    if (this.db.isClosed()) return { swept: 0, renewed: 0, releasedTurnIds: [] };
    const nowIso = new Date().toISOString();

    const expired = this.db.primary.all<{
      id: string;
      thread_id: string;
      session_id: string;
      fence_token: number;
    }>(
      `SELECT id, thread_id, session_id, fence_token
       FROM turns
       WHERE owner_id = ?
         AND status = 'running'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= ?`,
      this.ownerId,
      nowIso,
    );

    let swept = 0;
    let renewed = 0;
    const releasedTurnIds: string[] = [];

    for (const row of expired) {
      const activeLease = this.activeLeases.get(row.id);
      if (
        activeLease &&
        !this.stopping &&
        !activeLease.signal.aborted &&
        activeLease.fenceToken === row.fence_token &&
        activeLease.renew()
      ) {
        renewed += 1;
        continue;
      }

      const failed = this.db.transactionSync((tx) => {
        const res = tx.run(
          `UPDATE turns
           SET status = 'failed',
               error = COALESCE(error, 'Interrupted by restart or expired turn lease.'),
               finished_at = COALESCE(finished_at, ?),
               lease_expires_at = NULL,
               fence_token = fence_token + 1
           WHERE id = ?
             AND owner_id = ?
             AND status = 'running'
             AND fence_token = ?`,
          nowIso,
          row.id,
          this.ownerId,
          row.fence_token,
        );
        return Number(res.changes) > 0;
      }, "immediate");

      if (failed) {
        swept += 1;
        releasedTurnIds.push(row.id);
        abortTurns([row.id]);
        this.onOrphanReleased?.({
          turnId: row.id,
          sessionId: row.session_id,
          threadId: row.thread_id,
        });
      }
    }

    return { swept, renewed, releasedTurnIds };
  }

  /**
   * Lists sessions that have unblocked queued turns ready to drain (`reconcileQueuedTurns` parity).
   */
  reconcileQueuedTurns(): string[] {
    if (this.stopping || this.db.isClosed()) return [];
    const nowIso = new Date().toISOString();
    const rows = this.db.primary.all<{ session_id: string }>(
      `SELECT DISTINCT u.session_id
       FROM turns u
       JOIN threads th ON th.id = u.thread_id
       WHERE u.owner_id = ?
         AND th.archived_at IS NULL
         AND u.status = 'queued'
         AND (u.start_after IS NULL OR u.start_after <= ?)
         AND NOT EXISTS (
           SELECT 1 FROM turns r
           WHERE r.owner_id = ? AND r.session_id = u.session_id AND r.status = 'running'
         )
         AND NOT EXISTS (
           SELECT 1 FROM turns d
           WHERE d.owner_id = ? AND d.session_id = u.session_id
             AND d.status = 'queued' AND d.start_after > ?
         )`,
      this.ownerId,
      nowIso,
      this.ownerId,
      this.ownerId,
      nowIso,
    );
    const readySessions = rows.map((r) => r.session_id);
    for (const sid of readySessions) {
      if (this.onBatchReady) {
        this.scheduleDelayedDrain(sid, 0);
      }
    }
    return readySessions;
  }

  async close(): Promise<void> {
    this.stopping = true;
    for (const timer of this.delayedDrains.values()) {
      clearTimeout(timer);
    }
    this.delayedDrains.clear();
    const activeIds = [...this.activeLeases.keys()];
    for (const lease of this.activeLeases.values()) {
      lease.release("cancelled", "ThreadQueue closing");
    }
    abortTurns(activeIds);
    this.activeLeases.clear();
    await Promise.allSettled([...this.activeHandlers]);
  }
}
