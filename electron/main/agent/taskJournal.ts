import crypto from "node:crypto";
import type { JournalStepStatus, JournalStepView } from "../../../shared/types";
import type { VizzardDatabasePort } from "../ports/storage";
import { unsafeMemoryText } from "../memory/memoryTree";
import type { ConversationTurn } from "./models";

export const JOURNAL_MAX_STEPS = 20;
export const JOURNAL_DEFAULT_MAX_RETRIES = 3;
export const JOURNAL_SUMMARY_MAX_CHARS = 600;
export const JOURNAL_ERROR_MAX_CHARS = 400;

/**
 * Deterministically detects genuinely long, non-repetitive multi-phase user prompts (4+ phases)
 * that benefit from backend Task Journal DAG orchestration — leaving 1–3 step tasks fast and direct.
 */
export function detectMultiPhaseTask(prompt: string): boolean {
  const text = (prompt || "").trim();
  if (text.length < 70 || text.startsWith("/")) return false;
  const numberedMatches = text.match(/(?:^|\n)\s*\d+[.)]\s+\S/g);
  if (numberedMatches && numberedMatches.length >= 4) return true;
  const bulletMatches = text.match(/(?:^|\n)\s*[-*]\s+\S/g);
  if (bulletMatches && bulletMatches.length >= 4 && text.length >= 160) return true;
  if (
    text.length >= 100 &&
    /\b(?:[4-9][- ]?(?:phase|step|part)s?|task\s+(?:list|journal|plan)|step[- ]by[- ]step\s+(?:plan|workflow|research))\b/i.test(
      text,
    )
  ) {
    return true;
  }
  return false;
}

export interface JournalStepInput {
  id?: string;
  title: string;
  description?: string;
  dependsOn?: string[];
  maxRetries?: number;
}

export interface JournalStepRecord {
  id: string;
  runId: string;
  seq: number;
  title: string;
  description?: string;
  dependsOn: string[];
  status: JournalStepStatus;
  attempts: number;
  maxRetries: number;
  foldedSummary?: string;
  lastError?: string;
  artifactIds: string[];
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface JournalRunRecord {
  id: string;
  ownerId: string;
  sessionId: string;
  goal: string;
  status: "active" | "done" | "partial" | "cancelled";
  activeStepId?: string;
  steps: JournalStepRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface JournalStepAnnouncement {
  step: JournalStepView;
  announcement: string;
}

function normalizeStepKey(raw: string | undefined, fallbackSeq: number): string {
  const clean = (raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || `step-${fallbackSeq}`;
}

function buildStepAnnouncement(
  title: string,
  attempts: number,
  maxRetries: number,
  customUpdate?: string,
): string {
  const custom = (customUpdate || "").trim().slice(0, 180);
  if (custom) return custom;
  const clean = title.trim().replace(/[.]+$/, "");
  if (attempts > 1) {
    return `Trying a different approach for ${clean} (attempt ${attempts}/${maxRetries}).`;
  }
  return `${clean}.`;
}

/**
 * Validates that the planned step graph is a valid Directed Acyclic Graph (DAG)
 * with no missing references or cycles.
 */
function validateDagSteps(steps: Array<{ id: string; dependsOn: string[] }>): void {
  const byId = new Map<string, string[]>();
  for (const s of steps) {
    if (byId.has(s.id)) {
      throw new Error(`Duplicate journal step id "${s.id}".`);
    }
    byId.set(s.id, s.dependsOn);
  }
  for (const s of steps) {
    for (const dep of s.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(`Journal step "${s.id}" depends on unknown step "${dep}".`);
      }
      if (dep === s.id) {
        throw new Error(`Journal step "${s.id}" cannot depend on itself.`);
      }
    }
  }
  const visitState = new Map<string, "visiting" | "done">();
  function dfs(id: string, trail: string[]): void {
    const st = visitState.get(id);
    if (st === "visiting") {
      throw new Error(`Circular dependency in task journal DAG: ${[...trail, id].join(" -> ")}.`);
    }
    if (st === "done") return;
    visitState.set(id, "visiting");
    for (const dep of byId.get(id) ?? []) {
      dfs(dep, [...trail, id]);
    }
    visitState.set(id, "done");
  }
  for (const s of steps) {
    dfs(s.id, []);
  }
}

export function toJournalStepView(
  step: JournalStepRecord,
  totalSteps: number,
): JournalStepView {
  return {
    runId: step.runId,
    stepId: step.id,
    seq: step.seq,
    totalSteps,
    title: step.title,
    status: step.status,
    attempts: step.attempts,
    maxRetries: step.maxRetries,
    ...(step.foldedSummary ? { summary: step.foldedSummary } : {}),
    ...(step.lastError ? { lastError: step.lastError } : {}),
  };
}

/**
 * Step-Boundary Context Folding (Memory Phase 1 — Zero-400 Pairing & Alternation Safe).
 * Groups turns into atomic `[assistant(toolCalls), user(toolResults)]` units so folding
 * NEVER orphans a `tool_use`/`tool_result` pair across Anthropic, OpenAI, or Gemini,
 * and emits balanced `[assistant, user]` summary pairs whenever needed to guarantee
 * strict role alternation (zero consecutive `assistant` or `user` turns).
 */
export function foldCompletedStepTurns(
  turns: readonly (ConversationTurn & { journalStepId?: string })[],
  foldedSteps: ReadonlyMap<string, { seq: number; title: string; status: JournalStepStatus; summary: string }>,
): {
  turns: (ConversationTurn & { journalStepId?: string })[];
  foldedTurnCount: number;
  charsSaved: number;
} {
  if (foldedSteps.size === 0 || turns.length === 0) {
    return { turns: [...turns], foldedTurnCount: 0, charsSaved: 0 };
  }

  type TaggedTurn = ConversationTurn & { journalStepId?: string };
  type AtomicUnit = {
    turns: TaggedTurn[];
    foldableStepId?: string;
  };

  // 1. Group into atomic units: an assistant(toolCalls) + its following user(toolResults) are indivisible
  const units: AtomicUnit[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const cur = turns[i]!;
    const next = turns[i + 1];
    if (
      cur.role === "assistant" &&
      Boolean(cur.toolCalls?.length) &&
      next &&
      next.role === "user" &&
      Boolean(next.toolResults?.length)
    ) {
      const stepA = cur.journalStepId;
      const stepB = next.journalStepId;
      // Only fold the atomic pair if both halves belong to the same completed step
      // (or if assistant was untagged only because it started that exact completed step).
      const candidateStep =
        stepA && stepB && stepA === stepB
          ? stepA
          : !stepA && stepB
            ? stepB
            : undefined;
      const foldableStepId =
        candidateStep && foldedSteps.has(candidateStep) ? candidateStep : undefined;
      units.push({ turns: [cur, next], foldableStepId });
      i += 1;
      continue;
    }

    // Never fold an orphaned toolCalls or toolResults turn on its own
    const hasTools = Boolean(cur.toolCalls?.length || cur.toolResults?.length);
    const foldableStepId =
      !hasTools && cur.journalStepId && foldedSteps.has(cur.journalStepId)
        ? cur.journalStepId
        : undefined;
    units.push({ turns: [cur], foldableStepId });
  }

  const out: TaggedTurn[] = [];
  const emittedStepSummary = new Set<string>();
  let foldedTurnCount = 0;
  let originalChars = 0;
  let summaryChars = 0;

  const measureTurnChars = (t: TaggedTurn): number => {
    let n = t.text?.length ?? 0;
    if (t.toolResults) {
      for (const r of t.toolResults) n += r.output.length;
    }
    if (t.toolCalls) {
      for (const tc of t.toolCalls) n += JSON.stringify(tc.input ?? {}).length;
    }
    return n;
  };

  for (let u = 0; u < units.length; u += 1) {
    const unit = units[u]!;
    if (!unit.foldableStepId) {
      for (const t of unit.turns) {
        // Guard against consecutive same-role text turns if a folded summary preceded an assistant turn
        const prev = out[out.length - 1];
        if (
          prev &&
          prev.role === "assistant" &&
          t.role === "assistant" &&
          !prev.toolCalls?.length &&
          !t.toolCalls?.length
        ) {
          out[out.length - 1] = {
            ...prev,
            text: `${prev.text}\n${t.text}`.trim(),
          };
        } else if (prev && prev.role === "assistant" && t.role === "assistant" && !prev.toolCalls?.length) {
          // Insert lightweight user bridge so Gemini/Anthropic never see assistant -> assistant(toolCalls)
          out.push({ role: "user", text: "Continue." });
          out.push(t);
        } else {
          out.push(t);
        }
      }
      continue;
    }

    const stepId = unit.foldableStepId;
    for (const t of unit.turns) {
      foldedTurnCount += 1;
      originalChars += measureTurnChars(t);
    }

    if (!emittedStepSummary.has(stepId)) {
      emittedStepSummary.add(stepId);
      const info = foldedSteps.get(stepId)!;
      const summaryLine = `[Journal Step ${info.seq} (${info.status}): ${info.title}] ${info.summary}`;
      summaryChars += summaryLine.length;

      const prev = out[out.length - 1];
      if (prev && prev.role === "assistant" && !prev.toolCalls?.length) {
        out[out.length - 1] = {
          ...prev,
          text: `${prev.text}\n${summaryLine}`.trim(),
        };
      } else {
        if (prev && prev.role === "assistant") {
          out.push({ role: "user", text: "Continue." });
        }
        out.push({
          role: "assistant",
          text: summaryLine,
          journalStepId: stepId,
        });
      }
    }
  }

  return {
    turns: out,
    foldedTurnCount,
    charsSaved: Math.max(0, originalChars - summaryChars),
  };
}

/**
 * Part A — Backend Execution Journal + Task DAG Engine.
 * Persists structured multi-step task plans in SQLite (`journal_runs`, `journal_steps`),
 * enforces DAG dependency readiness, provides exact-step retry loops without restarting
 * completed steps, and formats ultra-compact prompt ledgers for long-running tasks.
 */
export class TaskJournalService {
  private readonly database?: VizzardDatabasePort | null;
  private readonly ownerId: string;
  private readonly ephemeral: boolean;
  private readonly memoryRuns = new Map<string, JournalRunRecord>();

  constructor(opts: {
    database?: VizzardDatabasePort | null;
    ownerId?: string;
    ephemeral?: boolean;
  } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
    this.ephemeral = Boolean(opts.ephemeral);
  }

  private hasDb(sessionId?: string): boolean {
    if (this.ephemeral) return false;
    if (sessionId && sessionId.startsWith("incognito:")) return false;
    return Boolean(this.database && !this.database.isClosed());
  }

  private loadRun(runId: string): JournalRunRecord | null {
    const mem = this.memoryRuns.get(runId);
    if (mem) {
      return {
        ...mem,
        steps: mem.steps.map((s) => ({
          ...s,
          dependsOn: [...s.dependsOn],
          artifactIds: [...s.artifactIds],
        })),
      };
    }
    if (!this.hasDb()) {
      return null;
    }
    const db = this.database!.primary;
    const runRow = db.get<{
      id: string;
      owner_id: string;
      session_id: string;
      goal: string;
      status: "active" | "done" | "partial" | "cancelled";
      active_step_id: string | null;
      created_at: string;
      updated_at: string;
    }>(`SELECT * FROM journal_runs WHERE id = ? AND owner_id = ? LIMIT 1`, runId, this.ownerId);
    if (!runRow) return null;

    const stepRows = db.all<{
      id: string;
      run_id: string;
      seq: number;
      title: string;
      description: string | null;
      depends_on_json: string;
      status: JournalStepStatus;
      attempts: number;
      max_retries: number;
      folded_summary: string | null;
      last_error: string | null;
      artifact_ids_json: string;
      started_at: string | null;
      completed_at: string | null;
      updated_at: string;
    }>(`SELECT * FROM journal_steps WHERE run_id = ? ORDER BY seq ASC`, runId);

    return {
      id: runRow.id,
      ownerId: runRow.owner_id,
      sessionId: runRow.session_id,
      goal: runRow.goal,
      status: runRow.status,
      ...(runRow.active_step_id ? { activeStepId: runRow.active_step_id } : {}),
      steps: stepRows.map((r) => ({
        id: r.id,
        runId: r.run_id,
        seq: r.seq,
        title: r.title,
        ...(r.description ? { description: r.description } : {}),
        dependsOn: safeJsonStringArray(r.depends_on_json),
        status: r.status,
        attempts: r.attempts,
        maxRetries: r.max_retries,
        ...(r.folded_summary ? { foldedSummary: r.folded_summary } : {}),
        ...(r.last_error ? { lastError: r.last_error } : {}),
        artifactIds: safeJsonStringArray(r.artifact_ids_json),
        ...(r.started_at ? { startedAt: r.started_at } : {}),
        ...(r.completed_at ? { completedAt: r.completed_at } : {}),
        updatedAt: r.updated_at,
      })),
      createdAt: runRow.created_at,
      updatedAt: runRow.updated_at,
    };
  }

  private saveRun(run: JournalRunRecord): void {
    if (!this.hasDb(run.sessionId)) {
      this.memoryRuns.set(run.id, {
        ...run,
        steps: run.steps.map((s) => ({ ...s, dependsOn: [...s.dependsOn], artifactIds: [...s.artifactIds] })),
      });
      return;
    }
    this.database!.transactionSync((tx) => {
      tx.run(
        `INSERT INTO journal_runs (id, owner_id, session_id, goal, status, active_step_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           goal = excluded.goal,
           status = excluded.status,
           active_step_id = excluded.active_step_id,
           updated_at = excluded.updated_at`,
        run.id,
        run.ownerId,
        run.sessionId,
        run.goal,
        run.status,
        run.activeStepId ?? null,
        run.createdAt,
        run.updatedAt,
      );
      for (const s of run.steps) {
        tx.run(
          `INSERT INTO journal_steps (
             id, run_id, seq, title, description, depends_on_json, status,
             attempts, max_retries, folded_summary, last_error, artifact_ids_json,
             started_at, completed_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             depends_on_json = excluded.depends_on_json,
             status = excluded.status,
             attempts = excluded.attempts,
             max_retries = excluded.max_retries,
             folded_summary = excluded.folded_summary,
             last_error = excluded.last_error,
             artifact_ids_json = excluded.artifact_ids_json,
             started_at = excluded.started_at,
             completed_at = excluded.completed_at,
             updated_at = excluded.updated_at`,
          s.id,
          s.runId,
          s.seq,
          s.title,
          s.description ?? null,
          JSON.stringify(s.dependsOn),
          s.status,
          s.attempts,
          s.maxRetries,
          s.foldedSummary ?? null,
          s.lastError ?? null,
          JSON.stringify(s.artifactIds),
          s.startedAt ?? null,
          s.completedAt ?? null,
          s.updatedAt,
        );
      }
    });
  }

  createPlan(input: {
    sessionId: string;
    goal: string;
    steps: JournalStepInput[];
  }): JournalRunRecord {
    const goal = input.goal.trim().slice(0, 300);
    if (!goal) throw new Error("Task journal goal is required.");
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      throw new Error("Task journal requires at least 1 step.");
    }
    if (input.steps.length > JOURNAL_MAX_STEPS) {
      throw new Error(`Task journal cannot exceed ${JOURNAL_MAX_STEPS} steps.`);
    }
    if (unsafeMemoryText(goal)) {
      throw new Error("Task journal goal contains a potential secret and was refused.");
    }

    const now = new Date().toISOString();
    const runId = `jrn_${crypto.randomUUID().slice(0, 12)}`;

    // Normalize caller-provided IDs so explicit IDs always win over positional `seq` keys
    const callerKeyToStepId = new Map<string, string>();
    const rawNormalized = input.steps.map((s, idx) => {
      const seq = idx + 1;
      const title = String(s.title ?? "").trim().slice(0, 140);
      if (!title) throw new Error(`Journal step ${seq} requires a non-empty title.`);
      const description =
        typeof s.description === "string" && s.description.trim()
          ? s.description.trim().slice(0, 400)
          : undefined;
      if (unsafeMemoryText(title, description)) {
        throw new Error(`Journal step ${seq} contains a potential secret and was refused.`);
      }
      const key = normalizeStepKey(s.id, seq);
      const stepId = `${runId}_${key}`;
      callerKeyToStepId.set(String(seq), stepId);
      return {
        stepId,
        key,
        explicitId: s.id?.trim(),
        seq,
        title,
        description,
        rawDeps: Array.isArray(s.dependsOn) ? s.dependsOn : [],
        maxRetries:
          typeof s.maxRetries === "number" && Number.isFinite(s.maxRetries)
            ? Math.max(1, Math.min(5, Math.floor(s.maxRetries)))
            : JOURNAL_DEFAULT_MAX_RETRIES,
      };
    });
    for (const item of rawNormalized) {
      callerKeyToStepId.set(item.key, item.stepId);
      if (item.explicitId) callerKeyToStepId.set(item.explicitId, item.stepId);
    }

    const steps: JournalStepRecord[] = rawNormalized.map((item) => {
      const dependsOn = item.rawDeps.map((dep) => {
        const mapped = callerKeyToStepId.get(String(dep).trim());
        if (!mapped) {
          throw new Error(`Journal step "${item.title}" depends on unknown step "${dep}".`);
        }
        return mapped;
      });
      return {
        id: item.stepId,
        runId,
        seq: item.seq,
        title: item.title,
        ...(item.description ? { description: item.description } : {}),
        dependsOn: [...new Set(dependsOn)],
        status: "pending",
        attempts: 0,
        maxRetries: item.maxRetries,
        artifactIds: [],
        updatedAt: now,
      };
    });

    validateDagSteps(steps);

    // Mark any prior active run for this session as cancelled so only one active run exists per session
    const prior = this.getActiveRun(input.sessionId);
    if (prior) {
      prior.status = "cancelled";
      prior.activeStepId = undefined;
      prior.updatedAt = now;
      this.saveRun(prior);
    }

    const run: JournalRunRecord = {
      id: runId,
      ownerId: this.ownerId,
      sessionId: input.sessionId,
      goal,
      status: "active",
      steps,
      createdAt: now,
      updatedAt: now,
    };
    this.saveRun(run);
    return run;
  }

  getActiveRun(sessionId: string): JournalRunRecord | null {
    if (!this.hasDb(sessionId)) {
      let latest: JournalRunRecord | null = null;
      for (const run of this.memoryRuns.values()) {
        if (run.sessionId !== sessionId || run.status !== "active") continue;
        if (!latest || run.updatedAt > latest.updatedAt) latest = run;
      }
      return latest ? this.loadRun(latest.id) : null;
    }
    const row = this.database!.primary.get<{ id: string }>(
      `SELECT id FROM journal_runs
       WHERE owner_id = ? AND session_id = ? AND status = 'active'
       ORDER BY updated_at DESC LIMIT 1`,
      this.ownerId,
      sessionId,
    );
    return row ? this.loadRun(row.id) : null;
  }

  /**
   * Returns the latest non-cancelled run (`active`, `done`, or `partial`) for context folding
   * so completing the final step never un-folds prior completed steps during final synthesis.
   */
  getLatestRunForFolding(sessionId: string): JournalRunRecord | null {
    if (!this.hasDb(sessionId)) {
      let latest: JournalRunRecord | null = null;
      for (const run of this.memoryRuns.values()) {
        if (run.sessionId !== sessionId || run.status === "cancelled") continue;
        if (!latest || run.updatedAt > latest.updatedAt) latest = run;
      }
      return latest ? this.loadRun(latest.id) : null;
    }
    const row = this.database!.primary.get<{ id: string }>(
      `SELECT id FROM journal_runs
       WHERE owner_id = ? AND session_id = ? AND status IN ('active', 'done', 'partial')
       ORDER BY updated_at DESC LIMIT 1`,
      this.ownerId,
      sessionId,
    );
    return row ? this.loadRun(row.id) : null;
  }

  getRun(runId: string): JournalRunRecord | null {
    return this.loadRun(runId);
  }

  getReadySteps(run: JournalRunRecord): JournalStepRecord[] {
    const doneIds = new Set(run.steps.filter((s) => s.status === "done").map((s) => s.id));
    return run.steps.filter(
      (s) => s.status === "pending" && s.dependsOn.every((dep) => doneIds.has(dep)),
    );
  }

  startStep(
    runId: string,
    requestedStepId?: string,
    customUpdate?: string,
  ): JournalStepAnnouncement {
    const run = this.loadRun(runId);
    if (!run) throw new Error(`Task journal run "${runId}" not found.`);
    if (run.status !== "active") {
      throw new Error(`Task journal run "${runId}" is already ${run.status}.`);
    }

    const ready = this.getReadySteps(run);
    let target: JournalStepRecord | undefined;

    if (requestedStepId) {
      target = run.steps.find(
        (s) =>
          s.id === requestedStepId ||
          s.id.endsWith(`_${requestedStepId}`) ||
          String(s.seq) === String(requestedStepId),
      );
      if (!target) throw new Error(`Journal step "${requestedStepId}" not found.`);
      if (target.status === "running") {
        const view = toJournalStepView(target, run.steps.length);
        return {
          step: view,
          announcement: buildStepAnnouncement(
            target.title,
            target.attempts,
            target.maxRetries,
            customUpdate,
          ),
        };
      }
      if (target.status !== "pending") {
        throw new Error(`Journal step "${target.title}" is "${target.status}" and cannot be started.`);
      }
      const doneIds = new Set(run.steps.filter((s) => s.status === "done").map((s) => s.id));
      const unmet = target.dependsOn.filter((dep) => !doneIds.has(dep));
      if (unmet.length > 0) {
        throw new Error(
          `Journal step "${target.title}" is waiting on unmet dependencies: ${unmet.join(", ")}.`,
        );
      }
    } else {
      target = ready[0];
      if (!target) {
        throw new Error("No ready steps remain in the task journal.");
      }
    }

    const now = new Date().toISOString();
    // Prevent orphaning a previously active running step if caller switches directly to another step
    for (const other of run.steps) {
      if (other.id !== target.id && other.status === "running") {
        other.status = "unfinished";
        other.foldedSummary = other.foldedSummary || "Superseded when another step started.";
        other.completedAt = now;
        other.updatedAt = now;
      }
    }
    target.status = "running";
    target.attempts += 1;
    target.startedAt = target.startedAt ?? now;
    target.updatedAt = now;
    run.activeStepId = target.id;
    run.updatedAt = now;
    this.saveRun(run);

    const view = toJournalStepView(target, run.steps.length);
    return {
      step: view,
      announcement: buildStepAnnouncement(
        target.title,
        target.attempts,
        target.maxRetries,
        customUpdate,
      ),
    };
  }

  completeStep(
    runId: string,
    stepId: string | undefined,
    opts: { summary: string; outcome?: "done" | "unfinished"; artifactIds?: string[] },
  ): { run: JournalRunRecord; step: JournalStepView } {
    const run = this.loadRun(runId);
    if (!run) throw new Error(`Task journal run "${runId}" not found.`);

    const targetId = stepId || run.activeStepId;
    const target = run.steps.find(
      (s) =>
        s.id === targetId ||
        (targetId && s.id.endsWith(`_${targetId}`)) ||
        (targetId && String(s.seq) === String(targetId)),
    );
    if (!target) throw new Error("No active or matching journal step to complete.");

    const summary = opts.summary.trim().slice(0, JOURNAL_SUMMARY_MAX_CHARS);
    if (!summary) throw new Error("A concise summary is required when completing a journal step.");
    if (unsafeMemoryText(summary)) {
      throw new Error("Journal step summary contains a potential secret and was refused.");
    }

    const now = new Date().toISOString();
    const outcome = opts.outcome === "unfinished" ? "unfinished" : "done";
    target.status = outcome;
    target.foldedSummary = summary;
    if (Array.isArray(opts.artifactIds)) {
      target.artifactIds = [...new Set([...target.artifactIds, ...opts.artifactIds.map(String)])];
    }
    target.completedAt = now;
    target.updatedAt = now;
    if (run.activeStepId === target.id) {
      run.activeStepId = undefined;
    }

    if (outcome === "unfinished") {
      this.cascadeBlockedDependents(run, target.id, now);
    }
    this.refreshRunStatus(run, now);
    this.saveRun(run);

    return {
      run,
      step: toJournalStepView(target, run.steps.length),
    };
  }

  recordStepFailure(
    runId: string,
    stepId: string | undefined,
    errorText: string,
    customUpdate?: string,
  ): {
    run: JournalRunRecord;
    step: JournalStepView;
    canRetry: boolean;
    announcement?: string;
  } {
    const run = this.loadRun(runId);
    if (!run) throw new Error(`Task journal run "${runId}" not found.`);

    const targetId = stepId || run.activeStepId;
    const target = run.steps.find(
      (s) =>
        s.id === targetId ||
        (targetId && s.id.endsWith(`_${targetId}`)) ||
        (targetId && String(s.seq) === String(targetId)),
    );
    if (!target) throw new Error("No active or matching journal step to retry.");
    if (target.status !== "running") {
      if (target.status !== "pending") {
        throw new Error(`Journal step "${target.title}" is "${target.status}" and cannot be retried.`);
      }
      const doneIds = new Set(run.steps.filter((s) => s.status === "done").map((s) => s.id));
      const unmet = target.dependsOn.filter((dep) => !doneIds.has(dep));
      if (unmet.length > 0) {
        throw new Error(
          `Journal step "${target.title}" cannot retry with unmet dependencies: ${unmet.join(", ")}.`,
        );
      }
    }

    const cleanErr = errorText.trim().slice(0, JOURNAL_ERROR_MAX_CHARS) || "Step failed.";
    const now = new Date().toISOString();
    target.lastError = cleanErr;
    target.updatedAt = now;

    if (target.attempts < target.maxRetries) {
      // Exact-step retry loop: immediately increment attempt and keep this exact step running
      target.attempts += 1;
      target.status = "running";
      run.activeStepId = target.id;
      run.updatedAt = now;
      this.saveRun(run);
      const view = toJournalStepView(target, run.steps.length);
      return {
        run,
        step: view,
        canRetry: true,
        announcement: buildStepAnnouncement(
          target.title,
          target.attempts,
          target.maxRetries,
          customUpdate,
        ),
      };
    }

    // Exhausted retries -> mark unfinished and block only dependent DAG steps
    target.status = "unfinished";
    target.foldedSummary = `Unfinished after ${target.attempts} attempts: ${cleanErr}`;
    target.completedAt = now;
    if (run.activeStepId === target.id) {
      run.activeStepId = undefined;
    }
    this.cascadeBlockedDependents(run, target.id, now);
    this.refreshRunStatus(run, now);
    this.saveRun(run);

    return {
      run,
      step: toJournalStepView(target, run.steps.length),
      canRetry: false,
    };
  }

  /**
   * Cleanly transitions any active `"running"` step for `sessionId` to `"unfinished"`
   * when the user stops the chat or a fatal turn error occurs, preventing dangling pulsing steps.
   */
  abortActiveStep(
    sessionId: string,
    reason = "Stopped before step completed.",
  ): JournalStepView | null {
    const run = this.getActiveRun(sessionId);
    if (!run) return null;
    const running =
      (run.activeStepId ? run.steps.find((s) => s.id === run.activeStepId) : undefined) ??
      run.steps.find((s) => s.status === "running");
    if (!running || running.status !== "running") return null;
    const now = new Date().toISOString();
    running.status = "unfinished";
    running.lastError = reason.trim().slice(0, JOURNAL_ERROR_MAX_CHARS);
    running.foldedSummary = running.foldedSummary || running.lastError;
    running.completedAt = now;
    running.updatedAt = now;
    run.activeStepId = undefined;
    // Close the aborted run as partial (if any step completed) or cancelled so it
    // stops leaking <task_journal> into unrelated future prompts while still allowing folding.
    const anyCompleted = run.steps.some((s) => s.status === "done");
    run.status = anyCompleted ? "partial" : "cancelled";
    run.updatedAt = now;
    this.saveRun(run);
    return toJournalStepView(running, run.steps.length);
  }

  private cascadeBlockedDependents(
    run: JournalRunRecord,
    failedStepId: string,
    now: string,
  ): void {
    const blockedSet = new Set<string>([failedStepId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of run.steps) {
        if (s.status !== "pending") continue;
        if (s.dependsOn.some((dep) => blockedSet.has(dep))) {
          s.status = "blocked";
          s.foldedSummary = "Blocked because an upstream step did not finish.";
          s.updatedAt = now;
          blockedSet.add(s.id);
          changed = true;
        }
      }
    }
  }

  private refreshRunStatus(run: JournalRunRecord, now: string): void {
    const hasOpen = run.steps.some((s) => s.status === "pending" || s.status === "running");
    if (hasOpen) {
      run.status = "active";
    } else {
      const allDone = run.steps.every((s) => s.status === "done");
      run.status = allDone ? "done" : "partial";
    }
    run.updatedAt = now;
  }

  getFoldedStepMap(
    run: JournalRunRecord,
  ): Map<string, { seq: number; title: string; status: JournalStepStatus; summary: string }> {
    const map = new Map<
      string,
      { seq: number; title: string; status: JournalStepStatus; summary: string }
    >();
    for (const s of run.steps) {
      if (s.status === "done" || s.status === "unfinished" || s.status === "blocked") {
        map.set(s.id, {
          seq: s.seq,
          title: s.title,
          status: s.status,
          summary: s.foldedSummary || s.lastError || s.status,
        });
      }
    }
    return map;
  }

  /**
   * Formats a compact (<250 token) backend ledger for the active LLM prompt so the model
   * always knows completed summaries, current step, and next ready DAG step without
   * carrying raw earlier DOM/tool payloads.
   */
  formatCompactLedger(sessionId: string): string | null {
    const run = this.getActiveRun(sessionId);
    if (!run) return null;
    const lines: string[] = [
      `<task_journal run_id="${run.id}" goal="${run.goal.replace(/"/g, "'")}">`,
    ];
    for (const s of run.steps) {
      if (s.status === "done" || s.status === "unfinished" || s.status === "blocked") {
        lines.push(`- [${s.status}] #${s.seq} (${s.id}) ${s.title}: ${s.foldedSummary ?? ""}`);
      } else if (s.status === "running") {
        const retryNote = s.lastError ? ` | previous error: ${s.lastError}` : "";
        lines.push(
          `- [ACTIVE attempt ${s.attempts}/${s.maxRetries}] #${s.seq} (${s.id}) ${s.title}${s.description ? ` — ${s.description}` : ""}${retryNote}`,
        );
      } else {
        const deps = s.dependsOn.length > 0 ? ` (after ${s.dependsOn.length} dep)` : "";
        lines.push(`- [pending] #${s.seq} (${s.id}) ${s.title}${deps}`);
      }
    }
    const ready = this.getReadySteps(run);
    if (!run.activeStepId && ready.length > 0) {
      lines.push(`Next ready step: #${ready[0].seq} (${ready[0].id}) "${ready[0].title}" — call task_journal({ action: "start", stepId: "${ready[0].id}" }).`);
    }
    lines.push("</task_journal>");
    return lines.join("\n");
  }
}

function safeJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}
