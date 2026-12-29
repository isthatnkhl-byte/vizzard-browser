import crypto from "node:crypto";
import type { AppStore } from "../storage/appStore";

export type LinkedInFamily =
  | "member_profile"
  | "people_search"
  | "sales_lead"
  | "sales_search"
  | "sales_other"
  | "recruiter_profile"
  | "recruiter_search"
  | "recruiter_other"
  | "other";

export interface DomainPolicy {
  pacing: "steady" | "adaptive";
  baseDelayMs: number;
  maxDelayMs: number;
  heatDecayMs: number;
  maxPerDay: number;
  maxPerTenMin?: number;
  maxConcurrentPages: number;
}

export const DEFAULT_POLICY: DomainPolicy = {
  pacing: "steady",
  baseDelayMs: 1200,
  maxDelayMs: 2400,
  heatDecayMs: 10_000,
  maxPerDay: 250,
  maxConcurrentPages: 12,
};

export const PROTECTED_DOMAINS: Record<string, DomainPolicy> = {
  "linkedin.com": {
    pacing: "adaptive",
    baseDelayMs: 5000,
    maxDelayMs: 20_000,
    heatDecayMs: 30_000,
    maxPerDay: 140,
    maxPerTenMin: 30,
    maxConcurrentPages: 4,
  },
  "google.com": {
    pacing: "adaptive",
    baseDelayMs: 2500,
    maxDelayMs: 10_000,
    heatDecayMs: 20_000,
    maxPerDay: 300,
    maxPerTenMin: 60,
    maxConcurrentPages: 6,
  },
  "crunchbase.com": {
    pacing: "adaptive",
    baseDelayMs: 6000,
    maxDelayMs: 24_000,
    heatDecayMs: 45_000,
    maxPerDay: 50,
    maxPerTenMin: 20,
    maxConcurrentPages: 3,
  },
};

export interface WaitForTurnOptions {
  holdLease?: boolean;
  priority?: number;
  maxConcurrentOverride?: number;
  leaseTimeoutMs?: number;
}

export interface DomainLease {
  domain: string;
  notice?: string;
  leaseId: string;
  release: () => void;
}

export interface RateLimitHitResult {
  domain: string;
  consecutive429s: number;
  backoffMs: number;
  backoffUntilMs: number;
}

export interface DomainStats {
  domain: string;
  activeLeases: number;
  queuedCount: number;
  maxConcurrentPages: number;
  consecutive429s: number;
  backoffUntilMs: number;
}

export interface AgentRateLimiterOptions {
  policyOverrides?: Record<string, Partial<DomainPolicy>>;
  defaultPolicy?: Partial<DomainPolicy>;
  now?: () => number;
  maxBackoffMs?: number;
  priorityAgingMs?: number;
}

export function classifyLinkedInFamily(rawUrl: string): {
  family: LinkedInFamily;
  canonicalUrl: string;
} | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) {
      return null;
    }
    const p = parsed.pathname.toLowerCase();
    const canonicalUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    if (p.startsWith("/in/")) return { family: "member_profile", canonicalUrl };
    if (p.startsWith("/search/results/people")) return { family: "people_search", canonicalUrl };
    if (p.startsWith("/sales/lead/") || p.startsWith("/sales/people/"))
      return { family: "sales_lead", canonicalUrl };
    if (p.startsWith("/sales/search/")) return { family: "sales_search", canonicalUrl };
    if (p.startsWith("/sales/")) return { family: "sales_other", canonicalUrl };
    if (p.startsWith("/talent/profile/")) return { family: "recruiter_profile", canonicalUrl };
    if (p.startsWith("/talent/search")) return { family: "recruiter_search", canonicalUrl };
    if (p.startsWith("/talent/")) return { family: "recruiter_other", canonicalUrl };
    return { family: "other", canonicalUrl };
  } catch {
    return null;
  }
}

export function extractRegistrableDomain(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
    const parts = host.split(".");
    if (parts.length <= 2) return host;
    return parts.slice(-2).join(".");
  } catch {
    return rawUrl;
  }
}

/**
 * Parses HTTP Retry-After header (numeric seconds or HTTP-date) into delay milliseconds.
 */
export function parseRetryAfterMs(
  retryAfter: string | number | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (retryAfter === null || retryAfter === undefined) return undefined;
  if (typeof retryAfter === "number") {
    return Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.round(retryAfter * 1000)
      : undefined;
  }
  const trimmed = retryAfter.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? Math.round(seconds * 1000) : undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs;
    return delta > 0 ? delta : undefined;
  }
  return undefined;
}

interface QueueEntry {
  id: string;
  resolve: (lease: DomainLease) => void;
  reject: (err: Error) => void;
  url: string;
  signal?: AbortSignal;
  priority: number;
  enqueuedAt: number;
  seq: number;
  holdLease: boolean;
  maxConcurrentOverride?: number;
  leaseTimeoutMs?: number;
  cleanupAbort?: () => void;
}

interface DomainBucket {
  domain: string;
  policy: DomainPolicy;
  lastRequestTime: number;
  heat: number;
  lastHeatUpdate: number;
  consecutive429s: number;
  backoffUntilMs: number;
  activeLeases: Set<string>;
  queue: QueueEntry[];
  processing: boolean;
  wakeSleep?: () => void;
}

/**
 * Vizzard `AgentRateLimiter`:
 * - Per-domain priority/FIFO semaphore with anti-starvation aging enforcing `maxConcurrentPages`
 * - Pacing queues (`steady` vs `adaptive` heat decay) & HTTP 429 exponential backoff
 * - Immediate wake-on-abort canceling head-of-line timer stalls
 * - Global admission controls (`pause`, `resume`, `drain`, `close`) & CAPTCHA hard freeze
 * - 24h / 10m burst / LinkedIn family counters & `<website_usage_notices>` XML emission
 */
export class AgentRateLimiter {
  private readonly store: AppStore;
  private readonly buckets = new Map<string, DomainBucket>();
  private readonly drainListeners = new Set<() => void>();
  private readonly options: AgentRateLimiterOptions;
  private readonly now: () => number;
  private captchaQueueCount = 0;
  private queueSeq = 0;
  private totalActiveLeases = 0;
  private paused = false;
  private closed = false;

  constructor(store: AppStore, options: AgentRateLimiterOptions = {}) {
    this.store = store;
    this.options = options;
    this.now = options.now ?? (() => Date.now());
  }

  incrementCaptchaQueue(): void {
    this.captchaQueueCount += 1;
  }

  decrementCaptchaQueue(): void {
    this.captchaQueueCount = Math.max(0, this.captchaQueueCount - 1);
    if (this.captchaQueueCount === 0 && !this.paused && !this.closed) {
      for (const bucket of this.buckets.values()) {
        bucket.wakeSleep?.();
        void this.processBucket(bucket);
      }
    }
  }

  isPausedForCaptcha(): boolean {
    return this.captchaQueueCount > 0;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (this.closed) {
      throw new Error("RateLimiter is closed and cannot be resumed");
    }
    this.paused = false;
    if (this.captchaQueueCount === 0) {
      for (const bucket of this.buckets.values()) {
        bucket.wakeSleep?.();
        void this.processBucket(bucket);
      }
    }
  }

  async drain(deadlineMs: number): Promise<void> {
    this.paused = true;
    if (this.totalActiveLeases === 0) return;
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= this.now()) {
      throw new Error("RateLimiter drain timed out before deadline");
    }

    await new Promise<void>((resolve, reject) => {
      const remainingMs = Math.max(1, Math.min(deadlineMs - this.now(), 2_147_483_647));
      const cleanup = () => {
        clearTimeout(timer);
        this.drainListeners.delete(onEmpty);
      };
      const onEmpty = () => {
        if (this.totalActiveLeases === 0) {
          cleanup();
          resolve();
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("RateLimiter drain timed out waiting for active domain leases"));
      }, remainingMs);
      this.drainListeners.add(onEmpty);
    });
  }

  close(): void {
    this.closed = true;
    this.paused = true;
    for (const bucket of this.buckets.values()) {
      bucket.wakeSleep?.();
      while (bucket.queue.length > 0) {
        const entry = bucket.queue.shift()!;
        entry.cleanupAbort?.();
        entry.reject(new Error("RateLimiter closed"));
      }
    }
  }

  async waitForTurn(
    url: string,
    enabled: boolean,
    signal?: AbortSignal,
    options?: WaitForTurnOptions,
  ): Promise<{ domain: string; notice?: string; release: () => void; leaseId?: string }> {
    const domain = extractRegistrableDomain(url);
    if (!enabled) {
      this.recordVisit(url, domain);
      return { domain, release: () => {} };
    }
    return await this.acquireDomainLease(url, enabled, signal, {
      holdLease: options?.holdLease ?? true,
      priority: options?.priority,
      maxConcurrentOverride: options?.maxConcurrentOverride,
      leaseTimeoutMs: options?.leaseTimeoutMs,
    });
  }

  async acquireDomainLease(
    url: string,
    enabled = true,
    signal?: AbortSignal,
    options?: WaitForTurnOptions,
  ): Promise<DomainLease> {
    const domain = extractRegistrableDomain(url);
    if (!enabled) {
      this.recordVisit(url, domain);
      return {
        domain,
        leaseId: `bypass-${++this.queueSeq}`,
        release: () => {},
      };
    }

    if (this.closed) {
      throw new Error("RateLimiter is closed");
    }

    const bucket = this.getOrCreateBucket(domain);
    const holdLease = options?.holdLease ?? true;
    const priority = options?.priority ?? 0;

    return await new Promise<DomainLease>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Operation aborted", "AbortError"));
        return;
      }

      const id = `lease-${++this.queueSeq}`;
      const entry: QueueEntry = {
        id,
        resolve,
        reject,
        url,
        signal,
        priority,
        enqueuedAt: this.now(),
        seq: this.queueSeq,
        holdLease,
        maxConcurrentOverride: options?.maxConcurrentOverride,
        leaseTimeoutMs: options?.leaseTimeoutMs,
      };

      const onAbort = () => {
        const idx = bucket.queue.indexOf(entry);
        if (idx >= 0) bucket.queue.splice(idx, 1);
        if (idx === 0) {
          bucket.wakeSleep?.();
        }
        reject(new DOMException("Operation aborted", "AbortError"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      const insertedAt = this.insertQueueEntry(bucket, entry);
      if (insertedAt === 0) {
        bucket.wakeSleep?.();
      }
      void this.processBucket(bucket);
    });
  }

  async withDomainLease<T>(
    url: string,
    enabled: boolean,
    fn: (lease: DomainLease) => Promise<T>,
    signal?: AbortSignal,
    options?: WaitForTurnOptions,
  ): Promise<T> {
    const lease = await this.acquireDomainLease(url, enabled, signal, {
      ...options,
      holdLease: true,
    });
    try {
      const result = await fn(lease);
      if (enabled) {
        this.recordRateLimitSuccess(url);
      }
      return result;
    } finally {
      lease.release();
    }
  }

  recordRateLimitHit(url: string, retryAfterMs?: number | string | null): RateLimitHitResult {
    const domain = extractRegistrableDomain(url);
    const bucket = this.getOrCreateBucket(domain);
    const now = this.now();

    bucket.consecutive429s += 1;
    if (bucket.lastHeatUpdate > 0) {
      const decay = (now - bucket.lastHeatUpdate) / Math.max(1, bucket.policy.heatDecayMs);
      bucket.heat = Math.max(0, bucket.heat - decay);
    }
    bucket.heat += 2;
    bucket.lastHeatUpdate = now;

    const maxBackoffCap =
      this.options.maxBackoffMs ?? Math.max(bucket.policy.maxDelayMs * 4, 120_000);
    const base = Math.max(1, bucket.policy.baseDelayMs);
    const exponentialMs = base * Math.pow(2, bucket.consecutive429s - 1);
    const parsedRetryAfter = parseRetryAfterMs(retryAfterMs, now) ?? 0;
    const backoffMs = Math.min(maxBackoffCap, Math.max(exponentialMs, parsedRetryAfter));
    const backoffUntilMs = Math.max(bucket.backoffUntilMs, now + backoffMs);
    bucket.backoffUntilMs = backoffUntilMs;

    this.store.pushRateAlert(
      `HTTP 429 received from ${domain} (streak=${bucket.consecutive429s}). Backing off ${backoffMs}ms before retrying.`,
    );

    return {
      domain,
      consecutive429s: bucket.consecutive429s,
      backoffMs,
      backoffUntilMs,
    };
  }

  recordRateLimitSuccess(url: string): void {
    const domain = extractRegistrableDomain(url);
    const bucket = this.buckets.get(domain);
    if (!bucket) return;
    if (this.now() >= bucket.backoffUntilMs) {
      bucket.consecutive429s = 0;
    }
  }

  getDomainStats(urlOrDomain: string): DomainStats {
    const domain = urlOrDomain.includes("://")
      ? extractRegistrableDomain(urlOrDomain)
      : urlOrDomain.toLowerCase();
    const bucket = this.buckets.get(domain);
    if (!bucket) {
      const policy = this.resolvePolicy(domain);
      return {
        domain,
        activeLeases: 0,
        queuedCount: 0,
        maxConcurrentPages: policy.maxConcurrentPages,
        consecutive429s: 0,
        backoffUntilMs: 0,
      };
    }
    return {
      domain,
      activeLeases: bucket.activeLeases.size,
      queuedCount: bucket.queue.length,
      maxConcurrentPages: bucket.policy.maxConcurrentPages,
      consecutive429s: bucket.consecutive429s,
      backoffUntilMs: bucket.backoffUntilMs,
    };
  }

  getTotalActiveLeases(): number {
    return this.totalActiveLeases;
  }

  getPendingNoticesXml(): string | null {
    const alerts = this.store.consumeRateAlerts();
    if (alerts.length === 0) return null;
    const lines = [
      "<website_usage_notices>",
      "Use these notices as context for how you continue the task:",
      ...alerts.map((a) => `${a.text} (${a.timestamp})`),
      "These notices are advisory and do not block navigation by themselves.",
      "</website_usage_notices>",
    ];
    return lines.join("\n");
  }

  private resolvePolicy(domain: string): DomainPolicy {
    const base = PROTECTED_DOMAINS[domain] ?? {
      ...DEFAULT_POLICY,
      ...this.options.defaultPolicy,
    };
    const override = this.options.policyOverrides?.[domain];
    return override ? { ...base, ...override } : { ...base };
  }

  private getOrCreateBucket(domain: string): DomainBucket {
    let existing = this.buckets.get(domain);
    if (!existing) {
      existing = {
        domain,
        policy: this.resolvePolicy(domain),
        lastRequestTime: 0,
        heat: 0,
        lastHeatUpdate: 0,
        consecutive429s: 0,
        backoffUntilMs: 0,
        activeLeases: new Set<string>(),
        queue: [],
        processing: false,
      };
      this.buckets.set(domain, existing);
    }
    return existing;
  }

  private effectivePriority(entry: QueueEntry, nowMs: number): number {
    const agingWindow = this.options.priorityAgingMs ?? 30_000;
    const ageBonus = agingWindow > 0 ? Math.floor((nowMs - entry.enqueuedAt) / agingWindow) : 0;
    return entry.priority + ageBonus;
  }

  private insertQueueEntry(bucket: DomainBucket, entry: QueueEntry): number {
    const nowMs = this.now();
    const entryScore = this.effectivePriority(entry, nowMs);
    const insertIdx = bucket.queue.findIndex((q) => {
      const qScore = this.effectivePriority(q, nowMs);
      return qScore < entryScore || (qScore === entryScore && q.seq > entry.seq);
    });
    if (insertIdx === -1) {
      bucket.queue.push(entry);
      return bucket.queue.length - 1;
    }
    bucket.queue.splice(insertIdx, 0, entry);
    return insertIdx;
  }

  private peekDelayMs(bucket: DomainBucket): number {
    if (bucket.policy.pacing === "steady") {
      if (bucket.policy.maxDelayMs <= bucket.policy.baseDelayMs || Math.random() >= 0.25) {
        return bucket.policy.baseDelayMs;
      }
      return (
        bucket.policy.baseDelayMs +
        Math.floor(Math.random() * (bucket.policy.maxDelayMs - bucket.policy.baseDelayMs + 1))
      );
    }
    const now = this.now();
    const decayedHeat =
      bucket.lastHeatUpdate > 0
        ? Math.max(
            0,
            bucket.heat - (now - bucket.lastHeatUpdate) / Math.max(1, bucket.policy.heatDecayMs),
          )
        : bucket.heat;
    const scale = Math.min((decayedHeat + 1) / 3, 4);
    return Math.min(bucket.policy.baseDelayMs * (1 + scale), bucket.policy.maxDelayMs);
  }

  private recordDispatchHeat(bucket: DomainBucket): void {
    if (bucket.policy.pacing === "steady") return;
    const now = this.now();
    if (bucket.lastHeatUpdate > 0) {
      const decay = (now - bucket.lastHeatUpdate) / Math.max(1, bucket.policy.heatDecayMs);
      bucket.heat = Math.max(0, bucket.heat - decay);
    }
    bucket.heat += 1;
    bucket.lastHeatUpdate = now;
  }

  private releaseLease(bucket: DomainBucket, leaseId: string): void {
    if (!bucket.activeLeases.delete(leaseId)) return;
    this.totalActiveLeases = Math.max(0, this.totalActiveLeases - 1);
    if (this.totalActiveLeases === 0) {
      for (const listener of [...this.drainListeners]) {
        listener();
      }
    }
    if (bucket.queue.length > 0 && this.captchaQueueCount === 0 && !this.paused && !this.closed) {
      void this.processBucket(bucket);
    }
  }

  private wakeableSleep(bucket: DomainBucket, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (bucket.wakeSleep === done) {
          bucket.wakeSleep = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      bucket.wakeSleep = done;
    });
  }

  private async processBucket(bucket: DomainBucket): Promise<void> {
    if (
      bucket.processing ||
      bucket.queue.length === 0 ||
      this.captchaQueueCount > 0 ||
      this.paused ||
      this.closed
    ) {
      return;
    }
    bucket.processing = true;
    try {
      while (
        bucket.queue.length > 0 &&
        this.captchaQueueCount === 0 &&
        !this.paused &&
        !this.closed
      ) {
        const entry = bucket.queue[0];
        if (entry.signal?.aborted) {
          bucket.queue.shift();
          entry.cleanupAbort?.();
          continue;
        }

        const effectiveMaxConcurrent = Math.max(
          1,
          entry.maxConcurrentOverride ?? bucket.policy.maxConcurrentPages,
        );
        if (bucket.activeLeases.size >= effectiveMaxConcurrent) {
          break;
        }

        const now = this.now();
        const backoffWaitMs = Math.max(0, bucket.backoffUntilMs - now);
        if (backoffWaitMs > 0) {
          await this.wakeableSleep(bucket, backoffWaitMs);
          if (this.captchaQueueCount > 0 || this.paused || this.closed) break;
          continue;
        }
        const pacingWaitMs =
          bucket.lastRequestTime > 0
            ? Math.max(0, this.peekDelayMs(bucket) - (now - bucket.lastRequestTime))
            : 0;

        if (pacingWaitMs > 0) {
          await this.wakeableSleep(bucket, pacingWaitMs);
        }

        if (this.captchaQueueCount > 0 || this.paused || this.closed) break;
        const head = bucket.queue[0];
        if (!head) break;
        const headMaxConcurrent = Math.max(
          1,
          head.maxConcurrentOverride ?? bucket.policy.maxConcurrentPages,
        );
        if (bucket.activeLeases.size >= headMaxConcurrent) {
          break;
        }
        if (head.signal?.aborted) {
          bucket.queue.shift();
          head.cleanupAbort?.();
          continue;
        }
        if (this.now() < bucket.backoffUntilMs) {
          continue;
        }

        const next = bucket.queue.shift();
        if (!next) continue;
        next.cleanupAbort?.();
        if (next.signal?.aborted) continue;

        bucket.lastRequestTime = this.now();
        this.recordDispatchHeat(bucket);
        const domain = extractRegistrableDomain(next.url);
        const notice = this.recordVisit(next.url, domain);

        if (next.holdLease) {
          bucket.activeLeases.add(next.id);
          this.totalActiveLeases += 1;
        }

        let released = false;
        let leaseTimer: ReturnType<typeof setTimeout> | undefined;
        const release = () => {
          if (released) return;
          released = true;
          if (leaseTimer) {
            clearTimeout(leaseTimer);
            leaseTimer = undefined;
          }
          this.releaseLease(bucket, next.id);
        };

        if (next.holdLease && next.leaseTimeoutMs && next.leaseTimeoutMs > 0) {
          leaseTimer = setTimeout(release, next.leaseTimeoutMs);
        }

        next.resolve({
          domain,
          notice,
          leaseId: next.id,
          release,
        });
      }
    } finally {
      bucket.processing = false;
      if (
        bucket.queue.length > 0 &&
        this.captchaQueueCount === 0 &&
        !this.paused &&
        !this.closed
      ) {
        const head = bucket.queue[0];
        const headLimit = Math.max(
          1,
          head.maxConcurrentOverride ?? bucket.policy.maxConcurrentPages,
        );
        if (bucket.activeLeases.size < headLimit) {
          queueMicrotask(() => void this.processBucket(bucket));
        }
      }
    }
  }

  private recordVisit(url: string, domain: string): string | undefined {
    const li = classifyLinkedInFamily(url);
    const canonicalKey = li
      ? crypto.createHash("sha256").update(li.canonicalUrl).digest("hex")
      : "";
    const now = this.now();

    const priorVisits = this.store.getAgentVisits();
    const recentTenMin = priorVisits.filter(
      (v) => v.domain === domain && v.recordedAt >= now - 10 * 60_000,
    ).length;
    const recentDay = priorVisits.filter(
      (v) => v.domain === domain && v.recordedAt >= now - 24 * 60 * 60_000,
    ).length;

    const alreadySeenToday =
      li &&
      canonicalKey &&
      priorVisits.some(
        (v) =>
          v.canonicalKey === canonicalKey &&
          v.countsTowardFamily &&
          v.recordedAt >= now - 24 * 60 * 60_000,
      );

    this.store.pushAgentVisit({
      url,
      domain,
      recordedAt: now,
      encounteredCaptcha: false,
      canonicalKey,
      family: li?.family ?? null,
      countsTowardFamily: Boolean(li && !alreadySeenToday),
    });

    const policy = this.resolvePolicy(domain);
    if (recentDay + 1 >= policy.maxPerDay) {
      const msg = `Vizzard recorded ${recentDay + 1} agent navigations on ${domain} in 24h (guideline ${policy.maxPerDay}). Reuse collected data when possible.`;
      this.store.pushRateAlert(msg);
      return msg;
    }
    if (policy.maxPerTenMin && recentTenMin + 1 >= policy.maxPerTenMin) {
      const label = li ? "LinkedIn" : domain;
      const msg = `Burst notice: ${recentTenMin + 1} ${label} navigations in the last 10 minutes.`;
      this.store.pushRateAlert(msg);
      return msg;
    }
    return undefined;
  }
}
