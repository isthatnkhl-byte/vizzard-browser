// Portions adapted from n8n-io/nod (Copyright 2026 n8n GmbH, Apache-2.0).
// Modified for Vizzard Browser (SQLite / Electron WebContentsView runtime). See NOTICE.

import { randomUUID } from "node:crypto";
import { lockKey } from "../core/locks";
import type { ApprovalPort, ApprovalRecord, ApprovalStatus } from "../ports/approvals";
import type { VizzardDatabasePort } from "../ports/storage";
import { untrustedBlock } from "../agent/prompt";
import { redactSecretText } from "../agent/failureTaxonomy";
import {
  turnOrigin,
  validateInstructionChange,
  type InstructionChange,
} from "./ownerInstructions";

export const UNCERTAIN_OUTCOME_NOTE =
  "The action the user confirmed failed or was interrupted and will not be retried. Its outcome is uncertain, so check the app before trying it again. Do not report it as done.";

const ALLOWED_TRANSITIONS: Record<ApprovalStatus, ReadonlySet<ApprovalStatus>> = {
  pending: new Set<ApprovalStatus>(["confirmed", "expired"]),
  confirmed: new Set<ApprovalStatus>(["executing", "expired"]),
  executing: new Set<ApprovalStatus>(["completed", "expired", "uncertain"]),
  completed: new Set<ApprovalStatus>(),
  expired: new Set<ApprovalStatus>(),
  uncertain: new Set<ApprovalStatus>(),
};

function assertValidArgsObject(argsJson: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch {
    throw new Error("The action arguments must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The action arguments must be a JSON object.");
  }
}

function safeSerializeResult(rawResult: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(rawResult ?? null));
  } catch {
    return { ok: true, unserializable: true };
  }
}

export interface ApprovalExecutionContext {
  threadId: string;
  turnId: string;
  sourceMessageId: string | null;
  signal?: AbortSignal;
  details?: Record<string, unknown>;
  expectedRevision?: number;
  instructionChange?: InstructionChange;
}

export interface ApprovalExecuteOutcome {
  status: "completed" | "expired" | "uncertain";
  result?: unknown;
  error?: string;
  note: string;
}

export interface ApprovalProposeInput extends Omit<ApprovalRecord, "id" | "status" | "createdAt"> {
  threadId?: string | null;
  expectedRevision?: number;
  instructionChange?: InstructionChange;
  details?: Record<string, unknown>;
  title?: string;
  decline?: string;
  cardQuestion?: string;
  sourceMessageId?: string | null;
  confirmationMessageId?: string | null;
}

export interface ConfirmedExecutionHandle {
  ok: true;
  finish: (result?: unknown) => Promise<void>;
  fail: (error: unknown, notRun?: boolean) => Promise<void>;
}

export interface RichApprovalService extends ApprovalPort {
  propose(record: ApprovalProposeInput): Promise<ApprovalRecord>;
  get(id: string): ApprovalRecord | undefined;
  confirm(id: string, opts?: { expectedRevision?: number; executionTurnId?: string }): Promise<boolean>;
  decline(id: string, reason?: string): Promise<boolean>;
  expireForTurn(turnId: string): Promise<number>;
  expireForTask(taskId: string, minRevision?: number): Promise<number>;
  closeSessionQuestions(sessionId: string, keepTurnId?: string): Promise<number>;
  beginConfirmedExecution(
    id: string,
    opts?: {
      signal?: AbortSignal;
      preflight?: (
        action: string,
        args: Record<string, unknown>,
        details: Record<string, unknown> | undefined,
        expectedRevision?: number,
      ) => Promise<void> | void;
    },
  ): Promise<ConfirmedExecutionHandle | ApprovalExecuteOutcome>;
  executeConfirmed(
    id: string,
    opts?: {
      signal?: AbortSignal;
      executor?: (
        action: string,
        args: Record<string, unknown>,
        context: ApprovalExecutionContext,
      ) => Promise<unknown>;
      preflight?: (
        action: string,
        args: Record<string, unknown>,
        details: Record<string, unknown> | undefined,
        expectedRevision?: number,
      ) => Promise<void> | void;
    },
  ): Promise<ApprovalExecuteOutcome>;
  stoppedOutcomes(turnId: string): string[];
}

type ApprovalDbRow = {
  id: string;
  owner_id: string;
  thread_id: string | null;
  turn_id: string | null;
  execution_turn_id: string | null;
  action: string;
  args_json: string;
  status: ApprovalStatus;
  expected_revision: number | null;
  instruction_change_json: string | null;
  details_json: string | null;
  title: string | null;
  decline: string | null;
  card_question: string | null;
  source_message_id: string | null;
  confirmation_message_id: string | null;
  result_json: string | null;
  created_at: string;
};

function isNotRunError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { notRun?: unknown }).notRun === true);
}

function parseDetails(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function rowToRecord(row: ApprovalDbRow): ApprovalRecord {
  const details = parseDetails(row.details_json);
  const createdMs = Date.parse(row.created_at);
  return {
    id: row.id,
    turnId: row.turn_id ?? "",
    action: row.action,
    argsJson: row.args_json,
    status: row.status,
    ...(typeof details?.targetDigest === "string" ? { targetDigest: details.targetDigest } : {}),
    ...(typeof details?.verifiedBinding === "string"
      ? { verifiedBinding: details.verifiedBinding }
      : {}),
    ...(typeof details?.verifiedRevision === "string"
      ? { verifiedRevision: details.verifiedRevision }
      : {}),
    createdAt: Number.isFinite(createdMs) ? createdMs : Date.now(),
    ...(typeof details?.expiresAt === "number" ? { expiresAt: details.expiresAt } : {}),
  };
}

export function confirmedOutcomeNote(
  action: string,
  outcome: { status: string; result?: unknown; error?: unknown },
  resumed = false,
): string {
  if (outcome.status === "completed") {
    const safeResult = redactSecretText(JSON.stringify(outcome.result ?? null));
    return `The exact action confirmed by the user was executed once by Vizzard. Do not repeat it.${resumed ? " Continue from its result." : ""}\n${untrustedBlock(`${action} result`, safeResult)}`;
  }
  const reason =
    outcome.error ??
    (outcome.result &&
    typeof outcome.result === "object" &&
    "error" in outcome.result &&
    typeof (outcome.result as { error?: unknown }).error === "string"
      ? (outcome.result as { error: string }).error
      : undefined);
  const failure =
    reason === undefined
      ? ""
      : `\n${untrustedBlock(`${action} error`, redactSecretText(reason instanceof Error ? reason.message : String(reason)))}`;
  if (outcome.status === "uncertain" || outcome.status === "executing") {
    return `${UNCERTAIN_OUTCOME_NOTE}${failure}`;
  }
  return `The action the user confirmed did not run, so nothing was done. Do not report it as done.${failure}`;
}

/**
 * Atomic single-use SQLite approval state machine:
 * `pending -> confirmed -> executing -> completed | expired | uncertain`.
 *
 * Crash recovery marks any leftover `'executing'` rows as `'uncertain'` on boot so
 * interrupted side effects are never silently replayed.
 */
export function createApprovals(options: {
  database: VizzardDatabasePort;
  ownerId?: string;
  execute?: (
    action: string,
    args: Record<string, unknown>,
    context: ApprovalExecutionContext,
  ) => Promise<unknown>;
  verifyTarget?: (
    record: ApprovalRecord,
    args: Record<string, unknown>,
    details: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ) => Promise<{ valid: boolean; reason?: string }>;
  secrets?: () => readonly string[];
}): RichApprovalService {
  const { database } = options;
  const ownerId = options.ownerId ?? "owner-local";

  const sanitizeError = (error: unknown): string => {
    const raw = (error instanceof Error ? error.message : String(error)) || "The action failed.";
    return redactSecretText(raw.replaceAll("\0", "\uFFFD"), options.secrets?.() ?? []).slice(0, 4000);
  };

  // Boot recovery: never leave an interrupted execution eligible for replay.
  database.primary.run(
    `UPDATE approvals SET status = 'uncertain' WHERE owner_id = ? AND status = 'executing'`,
    ownerId,
  );

  function loadRow(id: string): ApprovalDbRow | undefined {
    return database.primary.get<ApprovalDbRow>(
      `SELECT * FROM approvals WHERE id = ? AND owner_id = ?`,
      id,
      ownerId,
    );
  }

  function get(id: string): ApprovalRecord | undefined {
    const row = loadRow(id);
    return row ? rowToRecord(row) : undefined;
  }

  async function propose(
    input: Omit<ApprovalRecord, "id" | "status" | "createdAt"> & {
      threadId?: string | null;
      expectedRevision?: number;
      instructionChange?: InstructionChange;
      details?: Record<string, unknown>;
      title?: string;
      decline?: string;
      cardQuestion?: string;
      sourceMessageId?: string | null;
      confirmationMessageId?: string | null;
    },
  ): Promise<ApprovalRecord> {
    if (input.expiresAt !== undefined && !Number.isFinite(input.expiresAt)) {
      throw new Error("Approval expiry timestamp must be a finite number.");
    }
    assertValidArgsObject(input.argsJson);
    const id = randomUUID();
    const origin = input.turnId ? turnOrigin(database, ownerId, input.turnId) : undefined;
    const threadId = input.threadId ?? origin?.threadId ?? null;
    const detailsObj: Record<string, unknown> = {
      ...(input.details ?? {}),
      ...(input.targetDigest ? { targetDigest: input.targetDigest } : {}),
      ...(input.verifiedBinding ? { verifiedBinding: input.verifiedBinding } : {}),
      ...(input.verifiedRevision ? { verifiedRevision: input.verifiedRevision } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };
    const nowIso = new Date().toISOString();

    database.transactionSync((tx) => {
      let persistedTurnId: string | null = input.turnId || null;
      if (input.turnId) {
        lockKey(tx, `approval_turn:${input.turnId}`, ownerId);
        const turnExists = tx.get<{ id: string }>(
          `SELECT id FROM turns WHERE id = ? AND owner_id = ? LIMIT 1`,
          input.turnId,
          ownerId,
        );
        if (!turnExists) {
          // Non-persisted (e.g. Incognito) turn: avoid FK violation while preserving approval gate.
          persistedTurnId = null;
          detailsObj.ephemeralTurnId = input.turnId;
        }
        const existingPending = tx.get<{ id: string }>(
          persistedTurnId
            ? `SELECT id FROM approvals WHERE owner_id = ? AND turn_id = ? AND status = 'pending' LIMIT 1`
            : `SELECT id FROM approvals WHERE owner_id = ? AND json_extract(details_json, '$.ephemeralTurnId') = ? AND status = 'pending' LIMIT 1`,
          ownerId,
          input.turnId,
        );
        if (existingPending) {
          throw Object.assign(
            new Error("This turn is already waiting for an answer. Ask again after it."),
            { statusCode: 409, notRun: true },
          );
        }
      }
      tx.run(
        `INSERT INTO approvals (
          id, owner_id, thread_id, turn_id, action, args_json, status,
          expected_revision, instruction_change_json, details_json,
          title, decline, card_question, source_message_id, confirmation_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        ownerId,
        threadId,
        persistedTurnId,
        input.action,
        input.argsJson,
        input.expectedRevision ?? null,
        input.instructionChange ? JSON.stringify(input.instructionChange) : null,
        Object.keys(detailsObj).length ? JSON.stringify(detailsObj) : null,
        input.title ?? null,
        input.decline ?? null,
        input.cardQuestion ?? null,
        input.sourceMessageId ?? null,
        input.confirmationMessageId ?? null,
        nowIso,
      );
    }, "immediate");

    return get(id)!;
  }

  async function transition(
    id: string,
    from: ApprovalStatus,
    to: ApprovalStatus,
  ): Promise<boolean> {
    if (!ALLOWED_TRANSITIONS[from]?.has(to)) return false;
    const result = database.primary.run(
      `UPDATE approvals SET status = ? WHERE id = ? AND owner_id = ? AND status = ?`,
      to,
      id,
      ownerId,
      from,
    );
    return Number(result.changes ?? 0) === 1;
  }

  async function confirm(
    id: string,
    opts: { expectedRevision?: number; executionTurnId?: string } = {},
  ): Promise<boolean> {
    return database.transactionSync((tx) => {
      lockKey(tx, `approval:${id}`, ownerId);
      const row = tx.get<ApprovalDbRow>(
        `SELECT * FROM approvals WHERE id = ? AND owner_id = ?`,
        id,
        ownerId,
      );
      if (!row || row.status !== "pending") return false;

      const details = parseDetails(row.details_json);
      if (typeof details?.expiresAt === "number" && Date.now() >= details.expiresAt) {
        tx.run(`UPDATE approvals SET status = 'expired' WHERE id = ? AND owner_id = ? AND status = 'pending'`, id, ownerId);
        return false;
      }

      if (row.turn_id) {
        const turnRow = tx.get<{ status: string; task_id: string | null }>(
          `SELECT status, task_id FROM turns WHERE id = ? AND owner_id = ?`,
          row.turn_id,
          ownerId,
        );
        if (!turnRow || !["running", "waiting"].includes(turnRow.status)) {
          tx.run(`UPDATE approvals SET status = 'expired' WHERE id = ? AND owner_id = ? AND status = 'pending'`, id, ownerId);
          return false;
        }
        if (turnRow?.task_id) {
          const taskRow = tx.get<{ revision: number; state: string }>(
            `SELECT revision, state FROM tasks WHERE id = ? AND owner_id = ?`,
            turnRow.task_id,
            ownerId,
          );
          if (taskRow && taskRow.state !== "open") {
            tx.run(`UPDATE approvals SET status = 'expired' WHERE id = ? AND owner_id = ? AND status = 'pending'`, id, ownerId);
            return false;
          }
          const checkRevision = opts.expectedRevision ?? taskRow?.revision;
          if (row.expected_revision !== null && checkRevision !== undefined && checkRevision !== row.expected_revision) {
            tx.run(`UPDATE approvals SET status = 'expired' WHERE id = ? AND owner_id = ? AND status = 'pending'`, id, ownerId);
            return false;
          }
        } else if (row.expected_revision !== null && opts.expectedRevision !== undefined && opts.expectedRevision !== row.expected_revision) {
          tx.run(`UPDATE approvals SET status = 'expired' WHERE id = ? AND owner_id = ? AND status = 'pending'`, id, ownerId);
          return false;
        }
      }

      let persistedExecTurnId: string | null = opts.executionTurnId ?? null;
      if (persistedExecTurnId) {
        const execExists = tx.get<{ id: string }>(
          `SELECT id FROM turns WHERE id = ? AND owner_id = ? LIMIT 1`,
          persistedExecTurnId,
          ownerId,
        );
        if (!execExists) {
          // Non-persisted (e.g. Incognito) execution turn: avoid FK failure while keeping confirmed state.
          persistedExecTurnId = null;
        }
      }
      const updated = tx.run(
        `UPDATE approvals
         SET status = 'confirmed', execution_turn_id = COALESCE(?, execution_turn_id)
         WHERE id = ? AND owner_id = ? AND status = 'pending'`,
        persistedExecTurnId,
        id,
        ownerId,
      );
      return Number(updated.changes ?? 0) === 1;
    }, "immediate");
  }

  async function decline(id: string, reason?: string): Promise<boolean> {
    const result = database.primary.run(
      `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'pending'`,
      JSON.stringify({ declined: true, ...(reason ? { reason: sanitizeError(reason) } : {}) }),
      id,
      ownerId,
    );
    return Number(result.changes ?? 0) === 1;
  }

  async function expireForTurn(turnId: string): Promise<number> {
    const result = database.primary.run(
      `UPDATE approvals SET status = 'expired'
       WHERE owner_id = ?
         AND (turn_id = ? OR json_extract(details_json, '$.ephemeralTurnId') = ?)
         AND status = 'pending'`,
      ownerId,
      turnId,
      turnId,
    );
    return Number(result.changes ?? 0);
  }

  async function expireForTask(taskId: string, minRevision?: number): Promise<number> {
    const result =
      minRevision !== undefined
        ? database.primary.run(
            `UPDATE approvals
             SET status = 'expired'
             WHERE owner_id = ? AND status = 'pending'
               AND turn_id IN (SELECT id FROM turns WHERE owner_id = ? AND task_id = ?)
               AND (expected_revision IS NULL OR expected_revision < ?)`,
            ownerId,
            ownerId,
            taskId,
            minRevision,
          )
        : database.primary.run(
            `UPDATE approvals
             SET status = 'expired'
             WHERE owner_id = ? AND status = 'pending'
               AND turn_id IN (SELECT id FROM turns WHERE owner_id = ? AND task_id = ?)`,
            ownerId,
            ownerId,
            taskId,
          );
    return Number(result.changes ?? 0);
  }

  async function closeSessionQuestions(sessionId: string, keepTurnId?: string): Promise<number> {
    const result = database.primary.run(
      `UPDATE approvals
       SET status = 'expired'
       WHERE owner_id = ? AND status = 'pending'
         AND turn_id IN (
           SELECT id FROM turns
           WHERE owner_id = ? AND session_id = ? AND status IN ('waiting', 'cancelled')
             ${keepTurnId ? "AND id <> ?" : ""}
         )`,
      ...(keepTurnId ? [ownerId, ownerId, sessionId, keepTurnId] : [ownerId, ownerId, sessionId]),
    );
    return Number(result.changes ?? 0);
  }

  async function verifyTarget(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ valid: boolean; reason?: string }> {
    signal?.throwIfAborted();
    const row = loadRow(id);
    if (!row) return { valid: false, reason: "Approval record not found." };
    const details = parseDetails(row.details_json);
    if (typeof details?.expiresAt === "number" && Date.now() >= details.expiresAt) {
      return { valid: false, reason: "Approval expired." };
    }
    if (row.instruction_change_json) {
      try {
        const change = JSON.parse(row.instruction_change_json) as InstructionChange;
        validateInstructionChange(database, ownerId, change);
      } catch (error) {
        return { valid: false, reason: sanitizeError(error) };
      }
    }
    if (!options.verifyTarget) return { valid: true };
    const args = JSON.parse(row.args_json) as Record<string, unknown>;
    return options.verifyTarget(rowToRecord(row), args, details, signal);
  }

  async function beginConfirmedExecution(
    id: string,
    opts: {
      signal?: AbortSignal;
      preflight?: (
        action: string,
        args: Record<string, unknown>,
        details: Record<string, unknown> | undefined,
        expectedRevision?: number,
      ) => Promise<void> | void;
    } = {},
  ): Promise<ConfirmedExecutionHandle | ApprovalExecuteOutcome> {
    if (opts.signal?.aborted) {
      database.primary.run(
        `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
        JSON.stringify({ error: "Aborted before execution started." }),
        id,
        ownerId,
      );
      opts.signal.throwIfAborted();
    }

    // Atomic single-use claim (`confirmed -> executing`). Double clicks / retries fail here.
    const claimed = database.transactionSync((tx) => {
      lockKey(tx, `approval:${id}`, ownerId);
      const row = tx.get<ApprovalDbRow>(
        `SELECT * FROM approvals WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
        id,
        ownerId,
      );
      if (!row) return undefined;
      const details = parseDetails(row.details_json);
      if (typeof details?.expiresAt === "number" && Date.now() >= details.expiresAt) {
        tx.run(
          `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
          JSON.stringify({ error: "This confirmation expired before execution." }),
          id,
          ownerId,
        );
        return { expiredReason: "This confirmation expired before execution." as const };
      }
      if (row.turn_id) {
        const turnRow = tx.get<{ status: string; task_id: string | null }>(
          `SELECT status, task_id FROM turns WHERE id = ? AND owner_id = ?`,
          row.turn_id,
          ownerId,
        );
        if (!turnRow || !["running", "waiting"].includes(turnRow.status)) {
          const msg = `This turn is no longer active (${turnRow?.status ?? "missing"}); the approval expired.`;
          tx.run(
            `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
            JSON.stringify({ error: msg }),
            id,
            ownerId,
          );
          return { expiredReason: msg };
        }
        if (turnRow?.task_id) {
          const taskRow = tx.get<{ revision: number; state: string }>(
            `SELECT revision, state FROM tasks WHERE id = ? AND owner_id = ?`,
            turnRow.task_id,
            ownerId,
          );
          if (taskRow && taskRow.state !== "open") {
            const msg = "This task is no longer open; the stale approval expired.";
            tx.run(
              `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
              JSON.stringify({ error: msg }),
              id,
              ownerId,
            );
            return { expiredReason: msg };
          }
          if (
            row.expected_revision !== null &&
            taskRow &&
            taskRow.revision !== row.expected_revision
          ) {
            const msg = "The owner updated this task before execution; the stale approval expired.";
            tx.run(
              `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
              JSON.stringify({ error: msg }),
              id,
              ownerId,
            );
            return { expiredReason: msg };
          }
        }
      }
      if (row.execution_turn_id && row.execution_turn_id !== row.turn_id) {
        const execTurnRow = tx.get<{ status: string }>(
          `SELECT status FROM turns WHERE id = ? AND owner_id = ?`,
          row.execution_turn_id,
          ownerId,
        );
        if (!execTurnRow || !["running", "waiting"].includes(execTurnRow.status)) {
          const msg = `Execution turn is no longer active (${execTurnRow?.status ?? "missing"}); the approval expired.`;
          tx.run(
            `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
            JSON.stringify({ error: msg }),
            id,
            ownerId,
          );
          return { expiredReason: msg };
        }
      }
      const update = tx.run(
        `UPDATE approvals SET status = 'executing' WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
        id,
        ownerId,
      );
      if (Number(update.changes ?? 0) !== 1) return undefined;
      return { row, details };
    }, "immediate");

    if (!claimed) {
      throw Object.assign(
        new Error("This confirmation is expired, already executing, or already handled."),
        { statusCode: 409, notRun: true },
      );
    }

    if ("expiredReason" in claimed && claimed.expiredReason) {
      const outcome = { status: "expired" as const, error: claimed.expiredReason };
      return { ...outcome, note: confirmedOutcomeNote("approval", outcome, true) };
    }

    const row = claimed.row!;
    const details = claimed.details;
    const args = JSON.parse(row.args_json) as Record<string, unknown>;

    // Re-verify instruction revisions, custom preflight, and target binding BEFORE executing.
    try {
      if (row.instruction_change_json) {
        validateInstructionChange(
          database,
          ownerId,
          JSON.parse(row.instruction_change_json) as InstructionChange,
        );
      }
      await opts.preflight?.(row.action, args, details, row.expected_revision ?? undefined);
      if (options.verifyTarget) {
        const targetCheck = await options.verifyTarget(rowToRecord(row), args, details, opts.signal);
        if (!targetCheck.valid) {
          throw Object.assign(
            new Error(targetCheck.reason ?? "browser_target_changed: Target verification failed."),
            { notRun: true, code: "browser_target_changed" },
          );
        }
      }
      opts.signal?.throwIfAborted();
    } catch (error) {
      const errText = sanitizeError(error);
      database.primary.run(
        `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'executing'`,
        JSON.stringify({ error: errText }),
        id,
        ownerId,
      );
      const outcome = { status: "expired" as const, error: errText };
      return { ...outcome, note: confirmedOutcomeNote(row.action, outcome, true) };
    }

    let settled = false;
    return {
      ok: true,
      finish: async (rawResult?: unknown) => {
        if (settled) return;
        settled = true;
        const redactedJson = redactSecretText(JSON.stringify(safeSerializeResult(rawResult)));
        database.primary.run(
          `UPDATE approvals SET status = 'completed', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'executing'`,
          redactedJson,
          id,
          ownerId,
        );
      },
      fail: async (error: unknown, notRun = false) => {
        if (settled) return;
        settled = true;
        const status = notRun || isNotRunError(error) ? "expired" : "uncertain";
        database.primary.run(
          `UPDATE approvals SET status = ?, result_json = ? WHERE id = ? AND owner_id = ? AND status = 'executing'`,
          status,
          JSON.stringify({ error: sanitizeError(error) }),
          id,
          ownerId,
        );
      },
    };
  }

  async function executeConfirmed(
    id: string,
    opts: {
      signal?: AbortSignal;
      executor?: (
        action: string,
        args: Record<string, unknown>,
        context: ApprovalExecutionContext,
      ) => Promise<unknown>;
      preflight?: (
        action: string,
        args: Record<string, unknown>,
        details: Record<string, unknown> | undefined,
        expectedRevision?: number,
      ) => Promise<void> | void;
    } = {},
  ): Promise<ApprovalExecuteOutcome> {
    if (opts.signal?.aborted) {
      database.primary.run(
        `UPDATE approvals SET status = 'expired', result_json = ? WHERE id = ? AND owner_id = ? AND status = 'confirmed'`,
        JSON.stringify({ error: "Aborted before execution started." }),
        id,
        ownerId,
      );
      opts.signal.throwIfAborted();
    }
    const runner = opts.executor ?? options.execute;
    if (!runner) {
      const claimed = await beginConfirmedExecution(id, { signal: opts.signal, preflight: opts.preflight });
      if (!("ok" in claimed)) return claimed;
      await claimed.fail(new Error("No approval executor is configured."), true);
      const outcome = { status: "expired" as const, error: "No approval executor is configured." };
      return { ...outcome, note: confirmedOutcomeNote("approval", outcome, true) };
    }
    const begun = await beginConfirmedExecution(id, { signal: opts.signal, preflight: opts.preflight });
    if (!("ok" in begun)) return begun;
    const row = loadRow(id)!;
    const details = parseDetails(row.details_json);
    const args = JSON.parse(row.args_json) as Record<string, unknown>;
    let parsedInstructionChange: InstructionChange | undefined;
    if (row.instruction_change_json) {
      try {
        parsedInstructionChange = JSON.parse(row.instruction_change_json) as InstructionChange;
      } catch (err) {
        await begun.fail(err, true);
        const outcome = { status: "expired" as const, error: sanitizeError(err) };
        return { ...outcome, note: confirmedOutcomeNote(row.action, outcome, true) };
      }
    }
    try {
      const rawResult = await runner(row.action, args, {
        threadId: row.thread_id ?? "",
        turnId: row.execution_turn_id ?? row.turn_id ?? "",
        sourceMessageId: row.source_message_id,
        signal: opts.signal,
        ...(details ? { details } : {}),
        ...(row.expected_revision !== null ? { expectedRevision: row.expected_revision } : {}),
        ...(parsedInstructionChange ? { instructionChange: parsedInstructionChange } : {}),
      });
      const safe = safeSerializeResult(rawResult);
      await begun.finish(safe);
      const outcome = { status: "completed" as const, result: safe };
      return { ...outcome, note: confirmedOutcomeNote(row.action, outcome, true) };
    } catch (error) {
      const status = isNotRunError(error) ? ("expired" as const) : ("uncertain" as const);
      const errText = sanitizeError(error);
      await begun.fail(error, status === "expired");
      const outcome = { status, error: errText };
      return { ...outcome, note: confirmedOutcomeNote(row.action, outcome, true) };
    }
  }

  function stoppedOutcomes(turnId: string): string[] {
    const rows = database.primary.all<{
      action: string;
      status: string;
      result_json: string | null;
    }>(
      `SELECT a.action, a.status, a.result_json
       FROM approvals a
       WHERE a.owner_id = ?
         AND (a.turn_id = ? OR a.execution_turn_id = ? OR json_extract(a.details_json, '$.ephemeralTurnId') = ?)
         AND a.status IN ('executing', 'uncertain', 'expired', 'completed')
       ORDER BY a.created_at ASC, a.id ASC`,
      ownerId,
      turnId,
      turnId,
      turnId,
    );
    return rows.map((row) => {
      let parsed: unknown;
      if (row.result_json) {
        try {
          parsed = JSON.parse(row.result_json);
        } catch {
          parsed = { error: row.result_json };
        }
      }
      return confirmedOutcomeNote(
        row.action,
        row.status === "completed"
          ? { status: row.status, result: parsed }
          : {
              status: row.status,
              error:
                parsed && typeof parsed === "object" && "error" in parsed
                  ? (parsed as { error?: unknown }).error
                  : parsed,
            },
      );
    });
  }

  return {
    get,
    propose,
    transition,
    confirm,
    decline,
    verifyTarget,
    expireForTurn,
    expireForTask,
    closeSessionQuestions,
    beginConfirmedExecution,
    executeConfirmed,
    stoppedOutcomes,
  };
}
