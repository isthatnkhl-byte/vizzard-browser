import crypto from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import type { WorkAdmissionPort } from "../ports/locks";
import type {
  VizzardDatabasePort,
  DatabaseClientPort,
} from "../ports/storage";
import type {
  TaskPort,
  TaskRecord,
  TaskState,
  TaskStatus,
  TaskTimelineEvent,
  TaskWakeCheck,
} from "../ports/tasks";
import { logFailure } from "../ports/failureLog";
import { lockKey, startTurnLease } from "../core/locks";
import { readResponseTextBounded, safePublicFetchResolved } from "../mcp/safeRemoteFetch";
import { isPublicAddress } from "../network/ssrfGuard";
import type { KeepOutStore } from "../security/keepOutStore";
import { afterCommit } from "../storage/transaction";
import { ensureSqliteThread } from "../storage/traces";
import { abortTurns, cancelTurnsInTx, withTurnCancellation } from "./turnCancellation";
import {
  laterSupersedingTurnSql,
  taskMessageSql,
  waitingTurnSql,
} from "./turnChain";

export interface TaskWaitingFor {
  who: string;
  via: string;
}

export interface QuietHoursConfig {
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  timeZone: string | null;
  proactivePaused?: boolean;
}

export interface WakeCheckOutcome {
  changed: boolean;
  baseline?: string;
  etag?: string;
  lastModified?: string;
  summary?: string;
}

export interface BackgroundTurnExecutionContext {
  task: TaskRecord;
  turnId: string;
  threadId: string;
  sessionId: string;
  prompt: string;
  signal: AbortSignal;
}

export type BackgroundTaskWorker = (
  ctx: BackgroundTurnExecutionContext,
) => Promise<{ result: string; finishMessageId?: string }>;

export type EvaluateWakeCheckFn = (
  threadId: string,
  taskId: string,
  check: TaskWakeCheck,
  signal?: AbortSignal,
) => Promise<WakeCheckOutcome>;

const CREDENTIAL_URL_RE = /(?<![\w/])(?:[a-z][a-z\d+.-]*:)?\/\/[^/\s?#<>]*@/iu;

function validationError(message: string): Error {
  return Object.assign(
    new Error(`Validation failed for tool task: ${message}`),
    { statusCode: 400 },
  );
}

// ---------- Quiet Hours Time Calculations ----------

let cachedClock: { timeZone: string; fmt: Intl.DateTimeFormat } | undefined;

function getClockFormatter(timeZone: string): Intl.DateTimeFormat {
  if (cachedClock?.timeZone !== timeZone) {
    cachedClock = {
      timeZone,
      fmt: new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    };
  }
  return cachedClock.fmt;
}

/**
 * Returns true if `now` falls within the configured `[quietStart, quietEnd)` window
 * in `preferences.timeZone`. Handles wrap-around windows (e.g. `22:00` to `08:00`).
 */
export function isQuietTime(
  preferences: Pick<QuietHoursConfig, "quietHoursEnabled" | "quietStart" | "quietEnd" | "timeZone">,
  now = new Date(),
): boolean {
  if (!preferences.quietHoursEnabled) return false;
  let current: string;
  try {
    current = getClockFormatter(preferences.timeZone || "UTC").format(now);
  } catch {
    current = getClockFormatter("UTC").format(now);
  }
  const { quietStart, quietEnd } = preferences;
  if (quietStart === quietEnd) return false;
  return quietStart < quietEnd
    ? current >= quietStart && current < quietEnd
    : current >= quietStart || current < quietEnd;
}

/**
 * Computes the next timestamp at or after `nowMs` when quiet hours end.
 */
export function deliveryTime(
  preferences: Pick<QuietHoursConfig, "quietHoursEnabled" | "quietStart" | "quietEnd" | "timeZone">,
  nowMs = Date.now(),
): Date | null {
  const minute = 60_000;
  for (let t = nowMs - (nowMs % minute); t < nowMs + 2880 * minute; t += minute) {
    if (!isQuietTime(preferences, new Date(t))) {
      return new Date(Math.max(t, nowMs));
    }
  }
  return null;
}

// ---------- Task Acknowledgement Heuristic ----------

function ackWords(value: string): Set<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}

function overlapScore(
  text: string,
  start: string,
  shorterMin: number,
  longerMin: number,
  minShared: number,
): boolean {
  const a = text.toLocaleLowerCase().replace(/\s+/gu, " ").trim();
  const b = start.toLocaleLowerCase().replace(/\s+/gu, " ").trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const first = ackWords(a);
  const second = ackWords(b);
  const shortest = Math.min(first.size, second.size);
  const shared = [...first].filter((w) => second.has(w)).length;
  return (
    shortest >= 3 &&
    shared >= Math.min(minShared, shortest) &&
    shared / shortest >= shorterMin &&
    shared / Math.max(first.size, second.size) >= longerMin
  );
}

function nearDuplicate(text: string, start: string): boolean {
  const norm = (v: string) => v.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const bigrams = (v: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < v.length - 1; i++) {
      const pair = v.slice(i, i + 2);
      map.set(pair, (map.get(pair) ?? 0) + 1);
    }
    return map;
  };
  const first = bigrams(norm(text));
  const second = bigrams(norm(start));
  const total =
    [...first.values()].reduce((s, n) => s + n, 0) +
    [...second.values()].reduce((s, n) => s + n, 0);
  if (!total) return false;
  const shared = [...first.entries()].reduce(
    (s, [k, n]) => s + Math.min(n, second.get(k) ?? 0),
    0,
  );
  return (2 * shared) / total >= 0.84 && overlapScore(text, start, 0.6, 0.55, 4);
}

const NEGATION_WORDS = new Set([
  "no",
  "not",
  "never",
  "nothing",
  "without",
  "cannot",
  "cant",
  "wont",
  "dont",
  "doesnt",
  "didnt",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "shouldnt",
  "wouldnt",
  "couldnt",
  "mustnt",
]);

function polaritySignature(text: string): string {
  return (
    text
      .toLocaleLowerCase()
      .replace(/[’']/gu, "")
      .match(/[\p{L}]+/gu) ?? []
  )
    .filter((w) => NEGATION_WORDS.has(w))
    .sort()
    .join("|");
}

function hasConflictingPolarity(text: string, start: string): boolean {
  const clauses = (v: string) => v.split(/[.!?\n]+/u).filter((c) => c.trim());
  const candidates = clauses(start).map((c) => ({ clause: c, terms: ackWords(c) }));
  return clauses(text).some((answer) => {
    const terms = ackWords(answer);
    let best: { clause: string; score: number } | undefined;
    for (const c of candidates) {
      const shared = [...terms].filter((w) => c.terms.has(w)).length;
      const score = shared / Math.max(terms.size, c.terms.size);
      if (
        (shared >= 2 || (shared === 1 && terms.size === 1 && c.terms.size === 1)) &&
        score >= 0.5 &&
        (!best || score > best.score)
      ) {
        best = { clause: c.clause, score };
      }
    }
    return best ? polaritySignature(answer) !== polaritySignature(best.clause) : false;
  });
}

/**
 * Determines whether a brief coordinator message already acts as a clean handoff acknowledgement
 * matching `start`, avoiding duplicate "On it" chat clutter when a background task begins.
 */
export function resemblesTaskAcknowledgement(
  text: string,
  start: string,
  handoff = false,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const statusPrefix =
    /^(?:(?:sure|ok(?:ay)?|got it|alright|right)[,.!\s]+)?(?:on it\b|i(?:['’]ll| will)\b|i(?:['’]m| am)\s+(?:going|working|starting|looking|checking|on|pulling|gathering|digging|searching|drafting|setting)\b|i(?:['’]ve| have)\s+started\b|let me\s+(?!know\b|hear\b)|looking\b|checking\b|starting\b|working\b|pulling\b|gathering\b|searching\b)/iu.test(
      trimmed,
    );
  const shortLine = trimmed.length <= 160 && !/[?\n]|https?:\/\//iu.test(trimmed);
  const hasMoney = /[€$£]/u.test(trimmed);
  const asksQuestion =
    /\b(?:let me know|tell me|send me|share|please|could you|can you|need (?:you|your))\b/iu.test(
      trimmed,
    );
  const startNumbers = new Set(start.match(/\p{N}+/gu) ?? []);
  const hasNewNumbers = (trimmed.match(/\p{N}+/gu) ?? []).some((n) => !startNumbers.has(n));
  return (
    !hasMoney &&
    !asksQuestion &&
    !hasNewNumbers &&
    !/\n|https?:\/\//iu.test(trimmed) &&
    !hasConflictingPolarity(trimmed, start) &&
    (statusPrefix
      ? overlapScore(trimmed, start, 0.45, 0.4, 3) ||
        (shortLine && overlapScore(trimmed, start, 0.3, 0.2, 2))
      : handoff
        ? nearDuplicate(trimmed, start) ||
          (shortLine && overlapScore(trimmed, start, 0.4, 0.3, 2))
        : false)
  );
}

// ---------- Validation & Status Derivation ----------

function parseWaitingFor(raw: unknown): TaskWaitingFor[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw validationError("waitingFor must be an array of { who, via }.");
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw validationError("waitingFor entry must be an object.");
    }
    const who = typeof (item as { who?: unknown }).who === "string" ? (item as { who: string }).who.trim() : "";
    const via = typeof (item as { via?: unknown }).via === "string" ? (item as { via: string }).via.trim() : "";
    if (!who || !via) {
      throw validationError("waitingFor entry requires non-empty 'who' and 'via'.");
    }
    return { who, via };
  });
}

function parseSteps(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw validationError("steps must be an array of strings.");
  }
  return raw.map((s) => {
    if (typeof s !== "string" || !s.trim()) {
      throw validationError("each step must be a non-empty string.");
    }
    return s.trim();
  });
}

function validateNextCheck(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw validationError("nextCheck must be an ISO-8601 timestamp string.");
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw validationError("nextCheck must be a valid ISO-8601 timestamp.");
  }
  return new Date(ms).toISOString();
}

export function validateWakeCheck(raw: unknown): TaskWakeCheck | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw validationError("wakeCheck must be an object or null.");
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (kind !== "url_change" && kind !== "file_exists") {
    throw validationError("wakeCheck.kind must be 'url_change' or 'file_exists'.");
  }
  const target = typeof obj.target === "string" ? obj.target.trim() : "";
  if (!target || target.length > 2000) {
    throw validationError("wakeCheck.target must be 1..2000 characters.");
  }
  if (kind === "url_change") {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw validationError("wakeCheck url_change requires a valid HTTPS URL.");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      CREDENTIAL_URL_RE.test(target)
    ) {
      throw validationError(
        "wakeCheck url_change requires a public HTTPS URL without embedded credentials.",
      );
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (parsed.port && parsed.port !== "443") {
      throw validationError("wakeCheck url_change only permits default HTTPS port 443.");
    }
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".localhost") ||
      (isIP(host) !== 0 && !isPublicAddress(host))
    ) {
      throw validationError("wakeCheck url_change must target a public host.");
    }
  } else {
    if (
      target.includes("\0") ||
      target.startsWith("/") ||
      target.startsWith("\\") ||
      /^[A-Za-z]:/.test(target) ||
      target.split(/[\\/]/).includes("..")
    ) {
      throw validationError("wakeCheck file_exists requires a relative path inside the task folder.");
    }
  }

  let intervalMinutes: number | undefined;
  if (obj.intervalMinutes !== undefined) {
    if (
      typeof obj.intervalMinutes !== "number" ||
      !Number.isInteger(obj.intervalMinutes) ||
      obj.intervalMinutes < 1 ||
      obj.intervalMinutes > 1440
    ) {
      throw validationError("wakeCheck.intervalMinutes must be an integer between 1 and 1440.");
    }
    intervalMinutes = obj.intervalMinutes;
  }

  let failures: number | undefined;
  if (obj.failures !== undefined) {
    if (
      typeof obj.failures !== "number" ||
      !Number.isInteger(obj.failures) ||
      obj.failures < 0 ||
      obj.failures > 10
    ) {
      throw validationError("wakeCheck.failures must be an integer between 0 and 10.");
    }
    failures = obj.failures;
  }

  let baseline: string | undefined;
  if (obj.baseline !== undefined) {
    if (typeof obj.baseline !== "string" || obj.baseline.length > 256) {
      throw validationError("wakeCheck.baseline must be <= 256 characters.");
    }
    baseline = obj.baseline;
  }

  let etag: string | undefined;
  if (obj.etag !== undefined) {
    if (typeof obj.etag !== "string" || obj.etag.length > 256) {
      throw validationError("wakeCheck.etag must be <= 256 characters.");
    }
    etag = obj.etag;
  }

  let lastModified: string | undefined;
  if (obj.lastModified !== undefined) {
    if (typeof obj.lastModified !== "string" || obj.lastModified.length > 128) {
      throw validationError("wakeCheck.lastModified must be <= 128 characters.");
    }
    lastModified = obj.lastModified;
  }

  let selector: string | undefined;
  if (obj.selector !== undefined) {
    if (typeof obj.selector !== "string" || obj.selector.length > 200) {
      throw validationError("wakeCheck.selector must be <= 200 characters.");
    }
    selector = obj.selector;
  }

  return {
    kind,
    target,
    ...(baseline !== undefined ? { baseline } : {}),
    ...(etag !== undefined ? { etag } : {}),
    ...(lastModified !== undefined ? { lastModified } : {}),
    ...(selector !== undefined ? { selector } : {}),
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(failures !== undefined ? { failures } : {}),
  };
}

interface RawTaskRow {
  id: string;
  turn_id: string | null;
  session_id: string | null;
  title: string;
  done_when: string;
  now_text: string;
  result: string;
  brief: string;
  steps_json: string;
  step_index: number;
  revision: number;
  applied_revision: number;
  state: TaskState;
  waiting_for_json: string;
  next_check: string | null;
  wake_check_json: string | null;
  turn_status: string | null;
  answered: number;
}

export function deriveTaskStatus(row: {
  state: TaskState;
  turnStatus: string | null;
  answered: boolean;
  waitingFor: TaskWaitingFor[];
  nextCheck: string | null;
}): TaskStatus {
  if (row.state !== "open") return row.state;
  if (row.turnStatus === "queued") return "queued";
  if (row.turnStatus === "running") return "working";
  if (row.turnStatus === "failed") return "failed";
  if (row.turnStatus === "waiting" && !row.answered) return "needs_you";
  if (row.waitingFor.length > 0) return "waiting";
  if (row.nextCheck) return "scheduled";
  return "needs_you";
}

function safeJsonArray<T>(json: string | null | undefined, fallback: T[] = []): T[] {
  if (!json) return fallback;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

function safeWakeCheck(json: string | null | undefined): TaskWakeCheck | null {
  if (!json) return null;
  try {
    return validateWakeCheck(JSON.parse(json)) ?? null;
  } catch {
    return null;
  }
}

function toTaskRecord(row: RawTaskRow): TaskRecord {
  const steps = safeJsonArray<string>(row.steps_json);
  const waitingFor = row.state === "open" ? safeJsonArray<TaskWaitingFor>(row.waiting_for_json) : [];
  const wakeCheck = safeWakeCheck(row.wake_check_json);
  const status = deriveTaskStatus({
    state: row.state,
    turnStatus: row.turn_status,
    answered: Boolean(row.answered),
    waitingFor,
    nextCheck: row.next_check,
  });
  return {
    id: row.id,
    turnId: row.turn_id,
    sessionId: row.session_id ?? row.id,
    title: row.title,
    doneWhen: row.done_when,
    steps,
    stepIndex: row.step_index,
    revision: row.revision,
    appliedRevision: row.applied_revision,
    state: row.state,
    status,
    ...(row.result ? { result: row.result } : {}),
    ...(row.state === "open" && row.next_check ? { nextCheck: row.next_check } : {}),
    wakeCheck,
  };
}

// ---------- Persistent Background Task Coordinator ----------

export interface TaskCoordinatorOptions {
  database: VizzardDatabasePort;
  ownerId?: string;
  taskFilesRoot?: string;
  keepOutStore?: KeepOutStore;
  workAdmission?: WorkAdmissionPort;
  evaluateWakeCheck?: EvaluateWakeCheckFn;
  worker?: BackgroundTaskWorker;
  onTaskDone?: (taskId: string) => void;
  onClearSession?: (sessionId: string) => void | Promise<void>;
  onRefresh?: () => void;
}

/**
 * Persistent SQLite-backed coordinator managing background tasks, revision locks,
 * quiet-hours scheduling, conditional HTTP 304 / ETag `wake_check` resume loops,
 * `turn_events` telemetry, fenced background worker draining, and auto-settle.
 */
export class TaskCoordinator implements TaskPort {
  private readonly db: VizzardDatabasePort;
  private readonly ownerId: string;
  private readonly taskFilesRoot?: string;
  private readonly keepOutStore?: KeepOutStore;
  private readonly workAdmission?: WorkAdmissionPort;
  private readonly evaluateWakeCheckFn: EvaluateWakeCheckFn;
  private worker?: BackgroundTaskWorker;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private drainActive = false;
  private readonly onTaskDone?: (taskId: string) => void;
  private readonly onClearSession?: (sessionId: string) => void | Promise<void>;
  private readonly onRefresh: () => void;

  constructor(options: TaskCoordinatorOptions) {
    this.db = options.database;
    this.ownerId = options.ownerId ?? "owner-local";
    this.taskFilesRoot = options.taskFilesRoot;
    this.keepOutStore = options.keepOutStore;
    this.workAdmission = options.workAdmission;
    this.worker = options.worker;
    this.onTaskDone = options.onTaskDone;
    this.onClearSession = options.onClearSession;
    this.onRefresh = options.onRefresh ?? (() => {});
    this.evaluateWakeCheckFn =
      options.evaluateWakeCheck ??
      (async (_threadId, _taskId, check, signal) => this.defaultEvaluateWakeCheck(check, signal));
  }

  registerWorker(worker: BackgroundTaskWorker): void {
    this.worker = worker;
  }

  private recordEventTx(
    tx: DatabaseClientPort,
    opts: {
      turnId: string;
      sessionId: string;
      type: string;
      summary: string;
      detail?: string;
      site?: string;
    },
  ): void {
    try {
      tx.run(
        `INSERT INTO turn_events(id, turn_id, type, summary, session_id, detail, site, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        opts.turnId,
        opts.type,
        opts.summary,
        opts.sessionId,
        opts.detail ?? null,
        opts.site ?? null,
        new Date().toISOString(),
      );
    } catch {
      // Event telemetry must never block task state transitions
    }
  }

  getTimeline(taskId: string): TaskTimelineEvent[] {
    if (this.db.isClosed()) return [];
    return this.db.primary.all<TaskTimelineEvent>(
      `SELECT e.id, e.turn_id AS turnId, e.type, e.summary, e.detail, e.site, e.created_at AS createdAt
       FROM turn_events e
       JOIN turns u ON u.id = e.turn_id
       WHERE u.task_id = ? AND u.owner_id = ?
       ORDER BY e.created_at ASC, e.rowid ASC`,
      taskId,
      this.ownerId,
    );
  }

  private async defaultEvaluateWakeCheck(
    check: TaskWakeCheck,
    signal?: AbortSignal,
  ): Promise<WakeCheckOutcome> {
    if (check.kind === "file_exists") {
      const root = this.taskFilesRoot ?? process.cwd();
      const realRoot = fs.realpathSync(root);
      const targetPath = path.resolve(realRoot, check.target);
      const rel = path.relative(realRoot, targetPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("Target path escapes allowed task root.");
      }
      // Reject symlinked ancestor directories before stat'ing the leaf.
      const relParts = rel.split(path.sep).filter(Boolean);
      let walkPath = realRoot;
      for (let i = 0; i < relParts.length; i += 1) {
        walkPath = path.join(walkPath, relParts[i]!);
        let segmentStat: fs.Stats;
        try {
          segmentStat = fs.lstatSync(walkPath);
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code === "ENOENT") {
            return { changed: false, baseline: "missing" };
          }
          throw statErr;
        }
        if (segmentStat.isSymbolicLink()) {
          throw new Error("Symlink targets are blocked for file_exists wake checks.");
        }
      }
      const realTarget = fs.realpathSync(targetPath);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new Error("Resolved target path escapes allowed task root.");
      }
      const stat = fs.lstatSync(realTarget);
      const nextBaseline = `exists:${stat.size}:${Math.floor(stat.mtimeMs)}`;
      if (!check.baseline || check.baseline === "missing") {
        return {
          changed: true,
          baseline: nextBaseline,
          summary: `File "${check.target}" appeared (${stat.size} bytes).`,
        };
      }
      return check.baseline === nextBaseline
        ? { changed: false, baseline: nextBaseline }
        : {
            changed: true,
            baseline: nextBaseline,
            summary: `File "${check.target}" changed (${check.baseline} -> ${nextBaseline}).`,
          };
    }

    const validatedCheck = validateWakeCheck(check);
    if (!validatedCheck || validatedCheck.kind !== "url_change") {
      throw new Error("Invalid wake_check URL target.");
    }
    this.keepOutStore?.assertAllowed(validatedCheck.target);
    const reqHeaders: Record<string, string> = {};
    if (validatedCheck.etag) reqHeaders["If-None-Match"] = validatedCheck.etag;
    if (validatedCheck.lastModified) reqHeaders["If-Modified-Since"] = validatedCheck.lastModified;

    const MAX_WAKE_CHECK_BYTES = 1024 * 1024;
    const timeoutSignal = AbortSignal.timeout(15_000);
    let probeSignal: AbortSignal = timeoutSignal;
    let detachAbort: (() => void) | undefined;
    if (signal) {
      if (typeof AbortSignal.any === "function") {
        probeSignal = AbortSignal.any([signal, timeoutSignal]);
      } else {
        const combined = new AbortController();
        const relay = () => combined.abort();
        if (signal.aborted || timeoutSignal.aborted) combined.abort();
        else {
          signal.addEventListener("abort", relay, { once: true });
          timeoutSignal.addEventListener("abort", relay, { once: true });
          detachAbort = () => {
            signal.removeEventListener("abort", relay);
            timeoutSignal.removeEventListener("abort", relay);
          };
        }
        probeSignal = combined.signal;
      }
    }

    let res: Response;
    try {
      res = await safePublicFetchResolved(
        validatedCheck.target,
        {
          method: "GET",
          headers: reqHeaders,
          redirect: "error",
          signal: probeSignal,
        },
        { maxResponseBytes: MAX_WAKE_CHECK_BYTES },
      );
      const rawEtag = res.headers.get("etag") ?? validatedCheck.etag;
      const rawLastMod = res.headers.get("last-modified") ?? validatedCheck.lastModified;
      const nextEtag = rawEtag && rawEtag.length <= 256 ? rawEtag : undefined;
      const nextLastMod = rawLastMod && rawLastMod.length <= 128 ? rawLastMod : undefined;

      if (res.status === 304) {
        await res.body?.cancel().catch(() => {});
        return {
          changed: false,
          baseline: validatedCheck.baseline,
          ...(nextEtag ? { etag: nextEtag } : {}),
          ...(nextLastMod ? { lastModified: nextLastMod } : {}),
        };
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status} polling ${validatedCheck.target}`);
      }
      const rawText = await readResponseTextBounded(res, MAX_WAKE_CHECK_BYTES, probeSignal);
      // Strip transient script/style noise & collapse whitespace for clean diff hashing
      const normalized = rawText
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 64_000);
      const nextHash = crypto
        .createHash("sha256")
        .update(normalized)
        .digest("hex")
        .slice(0, 32);
      if (!check.baseline) {
        return {
          changed: false,
          baseline: nextHash,
          ...(nextEtag ? { etag: nextEtag } : {}),
          ...(nextLastMod ? { lastModified: nextLastMod } : {}),
        };
      }
      return check.baseline === nextHash
        ? {
            changed: false,
            baseline: nextHash,
            ...(nextEtag ? { etag: nextEtag } : {}),
            ...(nextLastMod ? { lastModified: nextLastMod } : {}),
          }
        : {
            changed: true,
            baseline: nextHash,
            ...(nextEtag ? { etag: nextEtag } : {}),
            ...(nextLastMod ? { lastModified: nextLastMod } : {}),
            summary: `Content digest at ${check.target} changed (${check.baseline.slice(0, 8)} -> ${nextHash.slice(0, 8)}).`,
          };
    } finally {
      detachAbort?.();
    }
  }

  private readQuietHoursTx(tx: DatabaseClientPort): QuietHoursConfig {
    const row = tx.get<{
      quiet_hours_enabled: number;
      quiet_start: string;
      quiet_end: string;
      time_zone: string | null;
      proactive_paused: number;
    }>(
      `SELECT quiet_hours_enabled, quiet_start, quiet_end, time_zone, proactive_paused
       FROM preferences WHERE owner_id = ?`,
      this.ownerId,
    );
    if (!row) {
      return {
        quietHoursEnabled: true,
        quietStart: "22:00",
        quietEnd: "08:00",
        timeZone: null,
        proactivePaused: false,
      };
    }
    return {
      quietHoursEnabled: row.quiet_hours_enabled !== 0,
      quietStart: row.quiet_start,
      quietEnd: row.quiet_end,
      timeZone: row.time_zone,
      proactivePaused: row.proactive_paused !== 0,
    };
  }

  private readRowsTx(
    client: DatabaseClientPort,
    filter: { id?: string; closed?: boolean; threadId?: string } = {},
  ): TaskRecord[] {
    const idParam = filter.id ?? null;
    const includeClosed = filter.closed ? 1 : 0;
    const threadParam = filter.threadId ?? null;
    const rows = client.all<RawTaskRow>(
      `SELECT t.id, t.turn_id, t.session_id, t.title, t.done_when, t.now_text, t.result, t.brief,
              t.steps_json, t.step_index, t.revision, t.applied_revision, t.state,
              t.waiting_for_json, t.next_check, t.wake_check_json,
              COALESCE(
                (SELECT r.status FROM turns r
                 WHERE r.owner_id = t.owner_id AND r.session_id = t.session_id AND r.status = 'running'
                 LIMIT 1),
                u.status
              ) AS turn_status,
              CASE WHEN u.id IS NOT NULL AND EXISTS (
                SELECT 1 FROM turns n
                WHERE n.owner_id = u.owner_id AND n.thread_id = u.thread_id
                  AND n.session_id = u.session_id AND n.parent_turn_id = u.id
              ) THEN 1 ELSE 0 END AS answered
       FROM tasks t
       LEFT JOIN turns u ON u.id = t.turn_id AND u.owner_id = t.owner_id
       WHERE t.owner_id = ?
         AND (? IS NULL OR t.id = ?)
         AND (? = 1 OR t.state = 'open')
         AND (? IS NULL OR u.thread_id = ?)
       ORDER BY (t.state = 'open') DESC, COALESCE(t.closed_at, t.updated_at) DESC, t.id ASC
       LIMIT 100`,
      this.ownerId,
      idParam,
      idParam,
      includeClosed,
      threadParam,
      threadParam,
    );
    return rows.map(toTaskRecord);
  }

  async read(threadId?: string): Promise<TaskRecord[]> {
    if (this.db.isClosed()) return [];
    return this.readRowsTx(this.db.primary, { threadId, closed: false });
  }

  readById(taskId: string, includeClosed = true): TaskRecord | undefined {
    if (this.db.isClosed()) return undefined;
    return this.readRowsTx(this.db.primary, { id: taskId, closed: includeClosed })[0];
  }

  /**
   * Matches incoming owner message against active/prior tasks so follow-up replies
   * bind directly to the task session and increment revision safely.
   */
  resolveReply(
    tx: DatabaseClientPort,
    threadId: string,
    messageId: string,
  ): { taskId: string; sessionId: string; record: (turnId: string) => void } | undefined {
    const row = tx.get<{ task_id: string; session_id: string }>(
      `SELECT t.id AS task_id, COALESCE(t.session_id, t.id) AS session_id
       FROM tasks t
       JOIN turns u ON u.id = t.turn_id AND u.owner_id = t.owner_id
       JOIN messages m ON m.owner_id = t.owner_id AND m.thread_id = u.thread_id
       LEFT JOIN turns mt ON mt.id = m.turn_id AND mt.owner_id = m.owner_id
       LEFT JOIN messages parent ON parent.id = m.reply_to_message_id AND parent.owner_id = m.owner_id AND parent.thread_id = m.thread_id
       LEFT JOIN turns pt ON pt.id = parent.turn_id AND pt.owner_id = parent.owner_id
       WHERE t.owner_id = ?
         AND u.thread_id = ?
         AND m.id = ?
         AND ${taskMessageSql}
       ORDER BY t.updated_at DESC
       LIMIT 1`,
      this.ownerId,
      threadId,
      messageId,
    );
    if (!row) return undefined;
    return {
      taskId: row.task_id,
      sessionId: row.session_id,
      record: (turnId: string) => this.recordInputTx(tx, row.task_id, turnId),
    };
  }

  /**
   * Bumps `tasks.revision`, links the new turn with `task_revision`, expires pending approvals,
   * supersedes open card interactions, and cancels prior waiting turns.
   */
  recordInputTx(tx: DatabaseClientPort, taskId: string, turnId: string): number {
    const nowIso = new Date().toISOString();
    const updated = tx.get<{ revision: number; session_id: string | null }>(
      `UPDATE tasks
       SET revision = revision + 1,
           state = 'open',
           closed_at = NULL,
           finish_message_id = NULL,
           turn_id = ?,
           updated_at = ?
       WHERE id = ? AND owner_id = ?
       RETURNING revision, session_id`,
      turnId,
      nowIso,
      taskId,
      this.ownerId,
    );
    if (!updated) {
      throw new Error(`Task ${taskId} not found while recording revision.`);
    }
    const sessionId = updated.session_id ?? taskId;

    tx.run(
      `UPDATE turns
       SET task_id = ?, task_revision = ?
       WHERE id = ? AND owner_id = ?`,
      taskId,
      updated.revision,
      turnId,
      this.ownerId,
    );

    tx.run(
      `UPDATE approvals
       SET status = 'expired'
       WHERE owner_id = ?
         AND status = 'pending'
         AND turn_id IN (
           SELECT u.id FROM turns u
           WHERE u.owner_id = ? AND u.session_id = ? AND u.id <> ?
             AND u.status IN ('waiting', 'cancelled')
         )`,
      this.ownerId,
      this.ownerId,
      sessionId,
      turnId,
    );

    tx.run(
      `UPDATE card_interactions
       SET status = 'superseded', updated_at = ?
       WHERE owner_id = ? AND session_id = ? AND status = 'open'
         AND (turn_id IS NULL OR turn_id <> ?)`,
      nowIso,
      this.ownerId,
      sessionId,
      turnId,
    );

    const priorWaiting = tx.all<{ id: string }>(
      `SELECT id FROM turns
       WHERE session_id = ? AND owner_id = ? AND status = 'waiting' AND id <> ?`,
      sessionId,
      this.ownerId,
      turnId,
    );
    if (priorWaiting.length > 0) {
      const waitIds = priorWaiting.map((r) => r.id);
      tx.run(
        `UPDATE turns
         SET status = 'cancelled', finished_at = ?
         WHERE session_id = ? AND owner_id = ? AND status = 'waiting' AND id <> ?`,
        nowIso,
        sessionId,
        this.ownerId,
        turnId,
      );
      afterCommit(tx, () => {
        abortTurns(waitIds);
      });
    }

    return updated.revision;
  }

  /**
   * Advances `tasks.applied_revision` to `turn.task_revision` once the task turn actually runs
   * or inherits its parent task link.
   */
  inheritTurn(turnId: string): void {
    if (this.db.isClosed()) return;
    this.db.transactionSync((tx) => {
      const turnRow = tx.get<{ session_id: string; task_id: string | null }>(
        `SELECT session_id, task_id FROM turns WHERE id = ? AND owner_id = ?`,
        turnId,
        this.ownerId,
      );
      if (!turnRow) return;

      if (!turnRow.task_id) {
        const parentTask = tx.get<{ id: string }>(
          `SELECT id FROM tasks WHERE session_id = ? AND owner_id = ? ORDER BY created_at DESC LIMIT 1`,
          turnRow.session_id,
          this.ownerId,
        );
        if (parentTask) {
          tx.run(
            `UPDATE turns SET task_id = ? WHERE id = ? AND owner_id = ?`,
            parentTask.id,
            turnId,
            this.ownerId,
          );
        }
      }

      const cancelPrev = tx.all<{ id: string }>(
        `SELECT p.id FROM turns p
         JOIN turns u ON u.id = ? AND u.owner_id = ?
         WHERE u.task_id IS NOT NULL
           AND u.source IN ('user', 'task')
           AND p.owner_id = u.owner_id
           AND p.session_id = u.session_id
           AND p.id <> u.id
           AND p.status = 'waiting'`,
        turnId,
        this.ownerId,
      );
      if (cancelPrev.length > 0) {
        const ids = cancelPrev.map((r) => r.id);
        const nowIso = new Date().toISOString();
        const placeholders = ids.map(() => "?").join(", ");
        tx.run(
          `UPDATE turns SET status = 'cancelled', finished_at = ?
           WHERE id IN (${placeholders}) AND owner_id = ?`,
          nowIso,
          ...ids,
          this.ownerId,
        );
        afterCommit(tx, () => abortTurns(ids));
      }

      const linked = tx.get<{ task_id: string; task_revision: number }>(
        `SELECT task_id, task_revision FROM turns WHERE id = ? AND owner_id = ?`,
        turnId,
        this.ownerId,
      );
      if (linked?.task_id) {
        tx.run(
          `UPDATE tasks
           SET applied_revision = MAX(applied_revision, ?)
           WHERE id = ? AND owner_id = ?`,
          linked.task_revision,
          linked.task_id,
          this.ownerId,
        );
      }
    });
    this.onRefresh();
  }

  /**
   * Auto-settles open tasks cleanly when a final response is delivered (`send_message { intent: 'final' }`
   * or final assistant text completion), preserving quiet/scheduled checks and unread revisions.
   */
  settleTurn(turnId: string, result: string, finishMessageId?: string): boolean {
    if (this.db.isClosed() || !result.trim()) return false;
    let settledDone = false;
    const nowIso = new Date().toISOString();

    this.db.transactionSync((tx) => {
      const u = tx.get<{ task_id: string | null; thread_id: string }>(
        `SELECT task_id, thread_id FROM turns WHERE id = ? AND owner_id = ?`,
        turnId,
        this.ownerId,
      );
      if (!u?.task_id) return;

      const updated = tx.get<{ id: string; session_id: string }>(
        `UPDATE tasks
         SET state = 'done',
             result = ?,
             finish_message_id = CASE
               WHEN ? IS NOT NULL AND ? IS NOT message_id THEN ?
               ELSE finish_message_id
             END,
             closed_at = ?,
             updated_at = ?
         WHERE id = ? AND owner_id = ?
           AND state = 'open'
           AND applied_revision = revision
           AND (waiting_for_json = '[]' OR session_id <> id)
           AND (next_check IS NULL OR next_check <= ?)
         RETURNING id, session_id`,
        result.trim(),
        finishMessageId ?? null,
        finishMessageId ?? null,
        finishMessageId ?? null,
        nowIso,
        nowIso,
        u.task_id,
        this.ownerId,
        nowIso,
      );

      if (updated) {
        settledDone = true;
        const doneId = updated.id;
        const sessionId = updated.session_id;
        afterCommit(tx, () => {
          this.onTaskDone?.(doneId);
          if (sessionId && sessionId !== u.thread_id) {
            void Promise.resolve(this.onClearSession?.(sessionId)).catch(() => {});
          }
          this.onRefresh();
        });
      }
    });

    return settledDone;
  }

  async execute(input: { action: string; [key: string]: unknown }): Promise<Record<string, unknown>> {
    const action = typeof input.action === "string" ? input.action : "";
    if (!action) {
      throw validationError("action is required.");
    }

    if (action === "list") {
      const threadId = typeof input.threadId === "string" ? input.threadId : undefined;
      const includeClosed = Boolean(input.includeClosed);
      const tasks = this.readRowsTx(this.db.primary, { threadId, closed: includeClosed });
      return { tasks };
    }

    if (action === "stop") {
      const taskId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
      const threadId = typeof input.threadId === "string" && input.threadId.trim()
        ? input.threadId.trim()
        : undefined;
      if (taskId) {
        await this.stop(taskId);
        return { task: this.readById(taskId, true) };
      }
      const res = this.stopAllOpen(threadId);
      return { stopped: res };
    }

    if (action === "start") {
      return this.executeStart(input);
    }

    if (action === "update") {
      return this.executeUpdate(input);
    }

    if (action === "finish") {
      return this.executeFinish(input);
    }

    if (action === "reply") {
      return this.executeReply(input);
    }

    throw validationError(`Unsupported task action "${action}".`);
  }

  private async executeStart(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    const doneWhen = typeof input.doneWhen === "string" ? input.doneWhen.trim() : "";
    if (!title) throw validationError("start requires non-empty 'title'.");
    if (!doneWhen) throw validationError("start requires non-empty 'doneWhen'.");

    const key = typeof input.key === "string" ? input.key.trim() : undefined;
    if (key && key.length > 200) throw validationError("start.key must be <= 200 chars.");
    const steps = parseSteps(input.steps) ?? [];
    const waitingFor = parseWaitingFor(input.waitingFor) ?? [];
    const nextCheck = validateNextCheck(input.nextCheck);
    const nowText =
      (typeof input.now === "string" && input.now.trim()) ||
      (typeof input.message === "string" && input.message.trim()) ||
      title;
    const brief =
      (typeof input.brief === "string" && input.brief.trim()) || doneWhen;
    const sourceMessageId =
      typeof input.sourceMessageId === "string" ? input.sourceMessageId : null;
    const turnId =
      typeof input.turnId === "string" && input.turnId.trim()
        ? input.turnId.trim()
        : crypto.randomUUID();
    const threadId =
      typeof input.threadId === "string" && input.threadId.trim()
        ? input.threadId.trim()
        : (typeof input.sessionId === "string" && input.sessionId.trim()
            ? input.sessionId.trim()
            : "thread-default");
    const proactive = Boolean(input.proactive);
    const priorText = typeof input.priorText === "string" ? input.priorText : "";
    const priorHandoff = Boolean(input.priorHandoff);
    const modelJson = input.model ? JSON.stringify(input.model) : null;

    const record = this.db.transactionSync((tx) => {
      const nowIso = new Date().toISOString();
      ensureSqliteThread(this.db, this.ownerId, threadId, nowIso);
      lockKey(tx, `thread:${threadId}`, this.ownerId);

      const callerTurn = tx.get<{ task_id: string | null }>(
        `SELECT task_id FROM turns WHERE id = ? AND owner_id = ?`,
        turnId,
        this.ownerId,
      );
      if (callerTurn?.task_id) {
        throw validationError("This session already has a task. Use update.");
      }

      // Proactive deduplication via activity_key + quiet-hours enforcement
      let startAfterIso: string | null = null;
      if (proactive) {
        if (!key) {
          throw validationError("Proactive task start requires a stable 'key'.");
        }
        const prefs = this.readQuietHoursTx(tx);
        if (prefs.proactivePaused) {
          throw validationError("Private preparation is paused.");
        }
        if (isQuietTime(prefs)) {
          startAfterIso = deliveryTime(prefs, Date.now())?.toISOString() ?? null;
        }
        const activityKey = `${threadId}:${key}`;
        const existing = tx.get<{ id: string }>(
          `SELECT id FROM tasks WHERE owner_id = ? AND activity_key = ?`,
          this.ownerId,
          activityKey,
        );
        if (existing) {
          return this.readRowsTx(tx, { id: existing.id, closed: true })[0]!;
        }
      }

      const id = crypto.randomUUID();
      const childTurnId = crypto.randomUUID();
      const sessionId = id;
      const activityKey = proactive && key ? `${threadId}:${key}` : null;

      // Ensure parent coordinator turn exists
      tx.run(
        `INSERT OR IGNORE INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, created_at)
         VALUES (?, ?, ?, ?, 'user', ?, 'running', ?)`,
        turnId,
        this.ownerId,
        threadId,
        threadId,
        title,
        nowIso,
      );

      // Enqueue independent task turn with optional quiet-hours deferral (`start_after`)
      tx.run(
        `INSERT INTO turns(
           id, owner_id, thread_id, session_id, task_id, task_revision,
           source, message_id, prompt, status, background, proactive, start_after, created_at
         ) VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?, 'queued', 1, 0, ?, ?)`,
        childTurnId,
        this.ownerId,
        threadId,
        sessionId,
        proactive ? "event" : "task",
        sourceMessageId,
        brief,
        startAfterIso,
        nowIso,
      );

      tx.run(
        `INSERT INTO tasks(
           id, owner_id, turn_id, session_id, source_message_id, title, done_when,
           brief, now_text, steps_json, waiting_for_json, next_check,
           revision, applied_revision, activity_key, model_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
        id,
        this.ownerId,
        childTurnId,
        sessionId,
        sourceMessageId,
        title,
        doneWhen,
        brief,
        nowText,
        JSON.stringify(steps),
        JSON.stringify(waitingFor),
        nextCheck ?? startAfterIso ?? null,
        activityKey,
        modelJson,
        nowIso,
        nowIso,
      );

      tx.run(
        `UPDATE turns SET task_id = ? WHERE id = ? AND owner_id = ?`,
        id,
        childTurnId,
        this.ownerId,
      );

      this.recordEventTx(tx, {
        turnId: childTurnId,
        sessionId,
        type: "task_started",
        summary: `Started task "${title}"`,
        detail: doneWhen,
      });

      return this.readRowsTx(tx, { id, closed: true })[0]!;
    });

    const reusedPriorAcknowledgement = Boolean(
      priorText && resemblesTaskAcknowledgement(priorText, nowText, priorHandoff),
    );
    this.onRefresh();
    return {
      task: record,
      reusedPriorAcknowledgement,
      message:
        "The task has started and its start message is visible. The task now does this work in its own session and reports its result. Text you write after this is suppressed unless answering a separate request via send_message.",
    };
  }

  private assertTaskOwnerTurnTx(tx: DatabaseClientPort, id: string, input: Record<string, unknown>): void {
    const turnId = typeof input.turnId === "string" && input.turnId.trim() ? input.turnId.trim() : undefined;
    if (!turnId) return;
    const callerTurn = tx.get<{ task_id: string | null }>(
      `SELECT task_id FROM turns WHERE id = ? AND owner_id = ?`,
      turnId,
      this.ownerId,
    );
    if (callerTurn?.task_id && callerTurn.task_id !== id) {
      throw validationError("Only the task session can change its progress or result.");
    }
  }

  private executeUpdate(input: Record<string, unknown>): Record<string, unknown> {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) throw validationError("update requires 'id'.");

    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : null;
    const nowText = typeof input.now === "string" && input.now.trim() ? input.now.trim() : null;
    const steps = parseSteps(input.steps);
    const stepIndex =
      input.stepIndex !== undefined
        ? Number.isInteger(input.stepIndex) && (input.stepIndex as number) >= 0
          ? (input.stepIndex as number)
          : (() => {
              throw validationError("stepIndex must be a non-negative integer.");
            })()
        : null;
    const waitingFor = parseWaitingFor(input.waitingFor);
    const nextCheck = validateNextCheck(input.nextCheck);
    const hasWakeCheck = input.wakeCheck !== undefined;
    const wakeCheck = validateWakeCheck(input.wakeCheck);
    const nowIso = new Date().toISOString();

    const record = this.db.transactionSync((tx) => {
      this.assertTaskOwnerTurnTx(tx, id, input);
      const updated = tx.run(
        `UPDATE tasks
         SET title = COALESCE(?, title),
             now_text = COALESCE(?, now_text),
             steps_json = COALESCE(?, steps_json),
             step_index = COALESCE(?, step_index),
             waiting_for_json = COALESCE(?, waiting_for_json),
             next_check = COALESCE(?, next_check),
             wake_check_json = CASE WHEN ? = 1 THEN ? ELSE wake_check_json END,
             updated_at = ?
         WHERE id = ? AND owner_id = ? AND state = 'open'
           AND COALESCE(?, step_index) < MAX(json_array_length(COALESCE(?, steps_json)), 1)`,
        title,
        nowText,
        steps ? JSON.stringify(steps) : null,
        stepIndex,
        waitingFor ? JSON.stringify(waitingFor) : null,
        nextCheck ?? null,
        hasWakeCheck ? 1 : 0,
        wakeCheck ? JSON.stringify(wakeCheck) : null,
        nowIso,
        id,
        this.ownerId,
        stepIndex,
        steps ? JSON.stringify(steps) : null,
      );
      if (Number(updated.changes) === 0) {
        throw new Error(
          "The task is closed, its step index is out of range, or it could not be updated.",
        );
      }
      const row = this.readRowsTx(tx, { id, closed: true })[0]!;
      if (row.turnId) {
        this.recordEventTx(tx, {
          turnId: row.turnId,
          sessionId: row.sessionId,
          type: "step",
          summary: nowText ?? title ?? `Updated task "${row.title}"`,
          detail: stepIndex !== null ? `stepIndex=${stepIndex}` : undefined,
        });
      }
      return row;
    });

    this.onRefresh();
    return { task: record };
  }

  private executeFinish(input: Record<string, unknown>): Record<string, unknown> {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    const status = input.status;
    const result = typeof input.result === "string" ? input.result.trim() : "";
    const verified = typeof input.verified === "string" && input.verified.trim()
      ? input.verified.trim().slice(0, 500)
      : null;

    if (!id) throw validationError("finish requires 'id'.");
    if (status !== "done" && status !== "cancelled") {
      throw validationError("finish.status must be 'done' or 'cancelled'.");
    }
    if (!result) throw validationError("finish requires non-empty 'result'.");

    const nowIso = new Date().toISOString();
    const record = this.db.transactionSync((tx) => {
      this.assertTaskOwnerTurnTx(tx, id, input);
      const updated = tx.run(
        `UPDATE tasks
         SET state = ?,
             result = ?,
             verified_note = COALESCE(?, verified_note),
             wake_check_json = NULL,
             closed_at = ?,
             updated_at = ?
         WHERE id = ? AND owner_id = ?
           AND state = 'open'
           AND applied_revision = revision`,
        status,
        result,
        verified,
        nowIso,
        nowIso,
        id,
        this.ownerId,
      );
      if (Number(updated.changes) === 0) {
        throw new Error(
          "The task is closed, its step index is out of range, or it has an owner update to read.",
        );
      }
      const row = this.readRowsTx(tx, { id, closed: true })[0]!;
      if (row.turnId) {
        this.recordEventTx(tx, {
          turnId: row.turnId,
          sessionId: row.sessionId,
          type: status === "done" ? "task_finished" : "cancelled",
          summary: result.slice(0, 240),
          detail: verified ?? undefined,
        });
      }
      afterCommit(tx, () => {
        if (status === "done") this.onTaskDone?.(id);
        if (row.sessionId) {
          void Promise.resolve(this.onClearSession?.(row.sessionId)).catch(() => {});
        }
        this.onRefresh();
      });
      return row;
    });

    return { task: record };
  }

  private executeReply(input: Record<string, unknown>): Record<string, unknown> {
    const idsRaw = input.ids;
    const ids = Array.isArray(idsRaw)
      ? [...new Set(idsRaw.filter((v): v is string => typeof v === "string" && v.trim().length > 0))]
      : [];
    if (ids.length === 0) {
      throw validationError("reply requires a non-empty 'ids' array.");
    }
    const retry = Boolean(input.retry);
    if (retry && ids.length !== 1) {
      throw validationError("A retry must name one task.");
    }
    const threadId = typeof input.threadId === "string" && input.threadId.trim()
      ? input.threadId.trim()
      : "thread-default";
    const delivered: Array<{ messageId: string; taskId: string; revision: number }> = [];

    this.db.transactionSync((tx) => {
      lockKey(tx, `thread:${threadId}`, this.ownerId);
      for (const targetId of ids) {
        const directTask = retry
          ? tx.get<{ id: string; state: TaskState; session_id: string | null; activity_key: string | null }>(
              `SELECT id, state, session_id, activity_key FROM tasks WHERE id = ? AND owner_id = ?`,
              targetId,
              this.ownerId,
            )
          : undefined;
        const matched = directTask
          ? {
              taskId: directTask.id,
              sessionId: directTask.session_id ?? directTask.id,
              state: directTask.state,
              activityKey: directTask.activity_key,
            }
          : (() => {
              const resolved = this.resolveReply(tx, threadId, targetId);
              if (!resolved) return undefined;
              const tRow = tx.get<{ state: TaskState; activity_key: string | null }>(
                `SELECT state, activity_key FROM tasks WHERE id = ? AND owner_id = ?`,
                resolved.taskId,
                this.ownerId,
              );
              return {
                taskId: resolved.taskId,
                sessionId: resolved.sessionId,
                state: tRow?.state ?? ("open" as TaskState),
                activityKey: tRow?.activity_key ?? null,
              };
            })();

        if (!matched) continue;
        if (matched.state !== "open" && !(retry && matched.state === "done" && matched.activityKey === null)) {
          throw validationError("That task is closed. To continue it, reply to one of its messages.");
        }

        const turnId = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        tx.run(
          `INSERT INTO turns(
             id, owner_id, thread_id, session_id, task_id, source, message_id, prompt, status, background, created_at
           ) VALUES (?, ?, ?, ?, ?, 'task', ?, '', 'queued', 1, ?)`,
          turnId,
          this.ownerId,
          threadId,
          matched.sessionId,
          matched.taskId,
          directTask ? null : targetId,
          nowIso,
        );
        const rev = this.recordInputTx(tx, matched.taskId, turnId);
        this.recordEventTx(tx, {
          turnId,
          sessionId: matched.sessionId,
          type: "steered",
          summary: retry ? `Resumed completed task (rev ${rev})` : `Received owner reply (rev ${rev})`,
        });
        delivered.push({ messageId: targetId, taskId: matched.taskId, revision: rev });
      }
    });

    this.onRefresh();
    return {
      delivered,
      message:
        "The task has the update and answers the owner itself. Do not confirm or repeat it in chat.",
    };
  }

  async stop(taskId: string): Promise<void> {
    if (this.db.isClosed()) return;
    const nowIso = new Date().toISOString();
    this.db.transactionSync((tx) => {
      const row = tx.get<{ id: string; session_id: string | null; turn_id: string | null }>(
        `SELECT id, session_id, turn_id FROM tasks WHERE id = ? AND owner_id = ?`,
        taskId,
        this.ownerId,
      );
      if (!row) return;
      const sessionId = row.session_id ?? row.id;
      const turn = row.turn_id
        ? tx.get<{ thread_id: string }>(
            `SELECT thread_id FROM turns WHERE id = ? AND owner_id = ?`,
            row.turn_id,
            this.ownerId,
          )
        : undefined;
      if (turn?.thread_id) {
        cancelTurnsInTx(tx, {
          threadId: turn.thread_id,
          ownerId: this.ownerId,
          sessionId,
        });
      }
      tx.run(
        `UPDATE card_interactions
         SET status = 'cancelled', updated_at = ?
         WHERE owner_id = ? AND session_id = ? AND status = 'open'`,
        nowIso,
        this.ownerId,
        sessionId,
      );
      tx.run(
        `UPDATE tasks
         SET state = 'cancelled',
             wake_check_json = NULL,
             closed_at = COALESCE(closed_at, ?),
             updated_at = ?
         WHERE id = ? AND owner_id = ? AND state = 'open'`,
        nowIso,
        nowIso,
        taskId,
        this.ownerId,
      );
      afterCommit(tx, () => {
        void Promise.resolve(this.onClearSession?.(sessionId)).catch(() => {});
      });
    });
    this.onRefresh();
  }

  stopAllOpen(threadId?: string): { cancelledTaskIds: string[]; cancelledTurnIds: string[] } {
    if (this.db.isClosed()) return { cancelledTaskIds: [], cancelledTurnIds: [] };
    const nowIso = new Date().toISOString();
    return this.db.transactionSync((tx) => {
      const openTasks = this.readRowsTx(tx, { threadId, closed: false });
      const cancelledTaskIds = openTasks.map((t) => t.id);
      const cancelledTurnIds: string[] = [];

      if (threadId) {
        const res = cancelTurnsInTx(tx, {
          threadId,
          ownerId: this.ownerId,
          backgroundOnly: true,
        });
        cancelledTurnIds.push(...res.ids);
      }

      if (cancelledTaskIds.length > 0) {
        const placeholders = cancelledTaskIds.map(() => "?").join(", ");
        tx.run(
          `UPDATE tasks
           SET state = 'cancelled',
               wake_check_json = NULL,
               closed_at = COALESCE(closed_at, ?),
               updated_at = ?
           WHERE id IN (${placeholders}) AND owner_id = ? AND state = 'open'`,
          nowIso,
          nowIso,
          ...cancelledTaskIds,
          this.ownerId,
        );
      }
      return { cancelledTaskIds, cancelledTurnIds };
    });
  }

  /**
   * Evaluates due scheduled tasks and conditional `wake_check` monitors OUTSIDE SQLite
   * write transactions:
   * - unchanged -> keeps task sleeping cleanly at next interval
   * - changed -> clears `wake_check`, resumes task turn with diff summary
   * - error -> retries with incremented `failures`; escalates to wake on 3rd strike
   */
  async resumeDue(threadId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.db.isClosed()) return false;
    const nowIso = new Date().toISOString();

    type DueTaskRow = {
      id: string;
      turn_id: string;
      next_check: string;
      wake_check_json: string | null;
      session_id: string;
    };

    const { immediate, prechecks } = this.db.transactionSync((tx) => {
      lockKey(tx, `thread:${threadId}`, this.ownerId);
      const rows = tx.all<DueTaskRow>(
        `SELECT t.id,
                COALESCE(
                  t.turn_id,
                  (SELECT u.id FROM turns u
                   WHERE u.owner_id = t.owner_id AND u.session_id = t.session_id
                   ORDER BY u.started_at DESC, u.created_at DESC, u.id DESC
                   LIMIT 1)
                ) AS turn_id,
                t.next_check,
                t.wake_check_json,
                COALESCE(t.session_id, t.id) AS session_id
         FROM tasks t
         WHERE t.owner_id = ?
           AND t.state = 'open'
           AND t.next_check IS NOT NULL
           AND t.next_check <= ?
           AND (
             t.activity_key IS NULL OR
             NOT EXISTS (
               SELECT 1 FROM preferences p
               WHERE p.owner_id = t.owner_id AND p.proactive_paused != 0
             )
           )
           AND EXISTS (
             SELECT 1 FROM turns u
             WHERE u.owner_id = t.owner_id AND u.session_id = COALESCE(t.session_id, t.id)
               AND u.thread_id = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM turns u
             WHERE u.owner_id = t.owner_id AND u.session_id = COALESCE(t.session_id, t.id)
               AND (u.status IN ('queued', 'running') OR (${waitingTurnSql("u")} AND NOT ${laterSupersedingTurnSql}))
           )`,
        this.ownerId,
        nowIso,
        threadId,
      );

      const plain: DueTaskRow[] = [];
      const withCheck: DueTaskRow[] = [];
      for (const row of rows) {
        if (row.wake_check_json && safeWakeCheck(row.wake_check_json)) {
          withCheck.push(row);
        } else {
          plain.push(row);
        }
      }

      if (plain.length > 0) {
        const plainIds = plain.map((r) => r.id);
        const placeholders = plainIds.map(() => "?").join(", ");
        tx.run(
          `UPDATE tasks SET next_check = NULL, updated_at = ?
           WHERE id IN (${placeholders}) AND owner_id = ?`,
          nowIso,
          ...plainIds,
          this.ownerId,
        );
        for (const row of plain) {
          this.enqueueWakeTurnTx(
            tx,
            threadId,
            row.session_id,
            row.id,
            `task-check:${row.id}:${row.next_check}`,
            "This task's planned check is due. Check what changed, then update or finish the task.",
          );
        }
      }

      return { immediate: plain.length > 0, prechecks: withCheck };
    });

    let resumed = immediate;

    // Evaluate all external wake_check probes outside SQLite locks
    for (const row of prechecks) {
      if (signal?.aborted) break;
      const parsed = safeWakeCheck(row.wake_check_json);
      if (!parsed) continue;

      let outcome: WakeCheckOutcome;
      try {
        outcome = await this.evaluateWakeCheckFn(threadId, row.id, parsed, signal);
      } catch (err) {
        logFailure("task_wake_check_failed", err, { threadId, taskId: row.id });
        const failures = (parsed.failures ?? 0) + 1;
        const msg = err instanceof Error ? err.message : String(err);
        if (failures >= 3) {
          outcome = {
            changed: true,
            summary: `Wake check failed ${failures} times in a row (${msg.slice(0, 200)}).`,
          };
        } else {
          const minutes = parsed.intervalMinutes ?? 15;
          const nextAtIso = new Date(Date.now() + minutes * 60_000).toISOString();
          const nextWake: TaskWakeCheck = { ...parsed, failures };
          this.db.transactionSync((tx) => {
            lockKey(tx, `thread:${threadId}`, this.ownerId);
            tx.run(
              `UPDATE tasks
               SET next_check = ?, wake_check_json = ?, updated_at = ?
               WHERE id = ? AND owner_id = ? AND state = 'open' AND next_check = ?`,
              nextAtIso,
              JSON.stringify(nextWake),
              new Date().toISOString(),
              row.id,
              this.ownerId,
              row.next_check,
            );
          });
          continue;
        }
      }

      if (!outcome.changed) {
        const minutes = parsed.intervalMinutes ?? 15;
        const nextAtIso = new Date(Date.now() + minutes * 60_000).toISOString();
        const { failures: _cleared, ...restCheck } = parsed;
        const nextWake: TaskWakeCheck = {
          ...restCheck,
          ...(outcome.baseline ? { baseline: outcome.baseline } : {}),
          ...(outcome.etag ? { etag: outcome.etag } : {}),
          ...(outcome.lastModified ? { lastModified: outcome.lastModified } : {}),
        };
        this.db.transactionSync((tx) => {
          lockKey(tx, `thread:${threadId}`, this.ownerId);
          tx.run(
            `UPDATE tasks
             SET next_check = ?, wake_check_json = ?, updated_at = ?
             WHERE id = ? AND owner_id = ? AND state = 'open' AND next_check = ?`,
            nextAtIso,
            JSON.stringify(nextWake),
            new Date().toISOString(),
            row.id,
            this.ownerId,
            row.next_check,
          );
        });
        continue;
      }

      const summary = outcome.summary ? ` Pre-check detected: ${outcome.summary}` : "";
      const woke = this.db.transactionSync((tx) => {
        lockKey(tx, `thread:${threadId}`, this.ownerId);
        const claimed = tx.run(
          `UPDATE tasks
           SET next_check = NULL, wake_check_json = NULL, updated_at = ?
           WHERE id = ? AND owner_id = ? AND state = 'open' AND next_check = ?`,
          new Date().toISOString(),
          row.id,
          this.ownerId,
          row.next_check,
        );
        if (Number(claimed.changes) === 0) return false;
        const wakeTurnId = this.enqueueWakeTurnTx(
          tx,
          threadId,
          row.session_id,
          row.id,
          `task-check:${row.id}:${row.next_check}`,
          `This task's planned check is due.${summary} Check what changed, then update or finish the task.`,
        );
        if (wakeTurnId) {
          this.recordEventTx(tx, {
            turnId: wakeTurnId,
            sessionId: row.session_id,
            type: "wake_check_triggered",
            summary: outcome.summary ?? "Wake check detected state change.",
            site: parsed.kind === "url_change" ? parsed.target : undefined,
          });
        }
        return true;
      });
      if (woke) resumed = true;
    }

    if (resumed) {
      this.onRefresh();
    }
    return resumed;
  }

  /**
   * Reconciles orphaned `'running'` task turns on boot after an unclean exit,
   * preserving queued & scheduled tasks cleanly.
   */
  reconcileOnBoot(): number {
    if (this.db.isClosed()) return 0;
    const nowIso = new Date().toISOString();
    const res = this.db.primary.run(
      `UPDATE turns
       SET status = 'failed',
           error = COALESCE(error, 'Interrupted by application restart.'),
           lease_expires_at = NULL,
           finished_at = COALESCE(finished_at, ?)
       WHERE owner_id = ? AND background != 0 AND status = 'running'`,
      nowIso,
      this.ownerId,
    );
    return Number(res.changes);
  }

  /**
   * Executes queued background task turns whose `start_after` window has elapsed,
   * using priority-lane admission (`background`), fenced leases, and auto-settle.
   */
  async drainQueuedTurns(threadId?: string, limit = 4): Promise<number> {
    if (this.db.isClosed() || !this.worker || this.drainActive) return 0;
    this.drainActive = true;
    let processed = 0;

    try {
      const nowIso = new Date().toISOString();
      const threadParam = threadId ?? null;
      const capped = Math.max(1, Math.min(20, Math.floor(limit)));
      const queued = this.db.primary.all<{
        id: string;
        thread_id: string;
        session_id: string;
        task_id: string;
        prompt: string;
      }>(
        `SELECT u.id, u.thread_id, u.session_id, u.task_id, u.prompt
         FROM turns u
         JOIN tasks t ON t.id = u.task_id AND t.owner_id = u.owner_id
         WHERE u.owner_id = ?
           AND u.background != 0
           AND u.status = 'queued'
           AND t.state = 'open'
           AND (u.start_after IS NULL OR u.start_after <= ?)
           AND (? IS NULL OR u.thread_id = ?)
           AND NOT EXISTS (
             SELECT 1 FROM turns running
             WHERE running.owner_id = u.owner_id
               AND running.session_id = u.session_id
               AND running.status = 'running'
           )
         ORDER BY u.created_at ASC, u.rowid ASC
         LIMIT ?`,
        this.ownerId,
        nowIso,
        threadParam,
        threadParam,
        capped,
      );

      for (const turn of queued) {
        const task = this.readById(turn.task_id, false);
        if (!task || !this.worker) continue;

        const runWithLease = async (admissionSignal: AbortSignal): Promise<boolean> => {
          let lease;
          try {
            lease = startTurnLease(this.db, {
              turnId: turn.id,
              ownerId: this.ownerId,
              signal: admissionSignal,
            });
          } catch {
            return false;
          }

          this.inheritTurn(turn.id);
          this.db.transactionSync((tx) => {
            this.recordEventTx(tx, {
              turnId: turn.id,
              sessionId: turn.session_id,
              type: "step",
              summary: `Started background execution: ${task.title}`,
            });
          });

          try {
            const output = await withTurnCancellation(
              turn.id,
              (cancelSig) =>
                this.worker!({
                  task,
                  turnId: turn.id,
                  threadId: turn.thread_id,
                  sessionId: turn.session_id,
                  prompt: turn.prompt || task.doneWhen,
                  signal: cancelSig,
                }),
              lease.signal,
            );
            if (lease.isLost()) {
              return false;
            }
            lease.release("succeeded");
            this.settleTurn(turn.id, output.result, output.finishMessageId);
            this.db.transactionSync((tx) => {
              this.recordEventTx(tx, {
                turnId: turn.id,
                sessionId: turn.session_id,
                type: "task_completed",
                summary: output.result.slice(0, 240),
              });
            });
            return true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const aborted =
              lease.signal.aborted ||
              (err instanceof DOMException && err.name === "AbortError");
            lease.release(aborted ? "cancelled" : "failed", aborted ? undefined : msg);
            this.db.transactionSync((tx) => {
              this.recordEventTx(tx, {
                turnId: turn.id,
                sessionId: turn.session_id,
                type: aborted ? "cancelled" : "tool_failed",
                summary: aborted ? "Background turn cancelled." : msg.slice(0, 240),
              });
            });
            return false;
          }
        };

        let ran: boolean | undefined;
        if (this.workAdmission) {
          ran = await this.workAdmission.run(
            (sig) => runWithLease(sig),
            { lane: "background" },
          );
        } else {
          ran = await runWithLease(new AbortController().signal);
        }
        if (ran) processed += 1;
      }
    } finally {
      this.drainActive = false;
    }

    if (processed > 0) {
      this.onRefresh();
    }
    return processed;
  }

  /**
   * Starts periodic reconciliation for due `wake_check` monitors and queued background turns.
   */
  startScheduler(pollMs = 15_000): void {
    this.stopScheduler();
    const interval = Math.max(250, pollMs);
    this.schedulerTimer = setInterval(() => {
      if (this.db.isClosed()) {
        this.stopScheduler();
        return;
      }
      const dueThreads = this.db.primary.all<{ thread_id: string }>(
        `SELECT DISTINCT u.thread_id
         FROM tasks t
         JOIN turns u ON u.owner_id = t.owner_id AND u.session_id = COALESCE(t.session_id, t.id)
         WHERE t.owner_id = ? AND t.state = 'open'
           AND t.next_check IS NOT NULL AND t.next_check <= ?
         LIMIT 20`,
        this.ownerId,
        new Date().toISOString(),
      );
      void (async () => {
        for (const row of dueThreads) {
          await this.resumeDue(row.thread_id).catch(() => {});
        }
        await this.drainQueuedTurns().catch(() => {});
      })();
    }, interval);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private enqueueWakeTurnTx(
    tx: DatabaseClientPort,
    threadId: string,
    sessionId: string,
    taskId: string,
    sourceId: string,
    prompt: string,
  ): string | undefined {
    const existing = tx.get<{ id: string }>(
      `SELECT id FROM turns WHERE owner_id = ? AND source_id = ?`,
      this.ownerId,
      sourceId,
    );
    if (existing) return undefined;

    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    tx.run(
      `INSERT INTO turns(
         id, owner_id, thread_id, session_id, task_id, source, source_id, prompt, status, background, created_at
       ) VALUES (?, ?, ?, ?, ?, 'task', ?, ?, 'queued', 1, ?)`,
      id,
      this.ownerId,
      threadId,
      sessionId,
      taskId,
      sourceId,
      prompt,
      nowIso,
    );
    return id;
  }
}
