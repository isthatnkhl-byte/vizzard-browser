import type { ModelCooldownEntry, ModelFailure, ModelFailureKind, RequestPhase } from "../ports";
import { ModelRequestError } from "../ports";

export interface ModelFailureSummary {
  kind:
    | "credits_depleted"
    | "zero_quota"
    | "daily_quota"
    | "minute_quota"
    | "tpm_limit"
    | "rate_limit";
  title: string;
  guidance: string;
  model?: string;
  status?: string;
  details: string;
}

const minuteLimits: Record<string, string> = {
  inputtokens: "input tokens",
  outputtokens: "output tokens",
  tokens: "tokens",
  requests: "requests",
};

const toolsUnsupported =
  /\b(?:tools?|tool[_ -]?(?:use|calls?|calling|choice)|function[_ -]?call(?:s|ing)?)\b.{0,80}?\b(?:(?:not|n't) (?:supported|enabled|available)|unsupported|requires --enable-auto-tool-choice)|\b(?:not|n't) support\b.{0,40}?\b(?:tools?|tool[_ -]?(?:use|calls?|calling)|function[_ -]?calling)\b|\bno endpoints found that support tool/i;

const contextOverflowRegex =
  /\b(?:context[_\s-]?length[_\s-]?exceeded|maximum context length|prompt is too long|too many tokens|exceeds the maximum number of tokens|request too large|context window|input length.*exceeds|tokens.*exceed.*limit)\b/i;

const failureKinds: Record<string, ModelFailureKind> = {
  auth: "authentication",
  billing: "quota_exhausted",
  quota: "quota_exhausted",
  rate_limit: "rate_limited",
  provider_unavailable: "unavailable",
  model_config: "invalid_request",
};

/**
 * Exponential cooldown window: 2m -> 6m -> 18m -> 54m -> 162m -> 6h max.
 */
export function failureWindow(failures: number): number {
  return Math.min(120_000 * 3 ** Math.max(0, failures - 1), 6 * 3_600_000);
}

function formatRetryDelay(retryAfterMs?: number): string {
  const seconds = (retryAfterMs ?? 0) / 1000;
  if (!seconds) return "";
  const amount =
    seconds < 60
      ? Math.ceil(seconds)
      : seconds < 3600
        ? Math.ceil(seconds / 60)
        : seconds < 172800
          ? Math.ceil(seconds / 3600)
          : Math.ceil(seconds / 86400);
  const unit =
    seconds < 60 ? "second" : seconds < 3600 ? "minute" : seconds < 172800 ? "hour" : "day";
  return `about ${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

function minuteQuotaAdvice(quota: { limit: string; retryAfterMs?: number }): string {
  const wait = formatRetryDelay(quota.retryAfterMs);
  return `This connection reached its limit of ${quota.limit} per minute.${wait ? ` The provider's retry delay is ${wait}.` : ""} Wait and try again, shorten the conversation, or choose another model.`;
}

function readFailure(text: string): { start: number; end: number; reasons: string[] } {
  const start = text.indexOf("{");
  const reasons: string[] = [];
  const read = (value: unknown, depth = 0): void => {
    if (depth > 8) return;
    if (typeof value === "string") {
      if (!value.trim()) return;
      try {
        read(JSON.parse(value), depth + 1);
      } catch {
        reasons.push(value);
      }
    } else if (Array.isArray(value)) {
      for (const item of value.slice(0, 20)) read(item, depth + 1);
    } else if (value && typeof value === "object") {
      const data = value as Record<string, unknown>;
      for (const key of [
        "code",
        "type",
        "status",
        "quotaMetric",
        "quotaId",
        "quotaValue",
        "retryDelay",
      ]) {
        const field = data[key];
        if (typeof field !== "string" && typeof field !== "number") continue;
        reasons.push(
          key === "code" && /^[45]\d{2}$/.test(String(field))
            ? `HTTP ${field}`
            : `${key}: ${field}`,
        );
      }
      read(data.message, depth + 1);
      read(data.error, depth + 1);
      read(data.details, depth + 1);
      read(data.violations, depth + 1);
      const metadata = data.metadata as Record<string, unknown> | undefined;
      if (metadata && typeof metadata === "object") {
        for (const key of [
          "provider_name",
          "error_type",
          "provider_code",
          "limit_source",
          "reason",
          "remedy_hint",
        ]) {
          if (typeof metadata[key] === "string") reasons.push(`${key}: ${metadata[key]}`);
        }
        read(metadata.raw, depth + 1);
      }
    }
  };
  let end = start === -1 ? -1 : text.lastIndexOf("}");
  for (let tries = 0; end > start && tries < 50; tries++) {
    try {
      read(JSON.parse(text.slice(start, end + 1)));
      break;
    } catch {
      end = text.lastIndexOf("}", end - 1);
    }
  }
  return { start, end, reasons };
}

/**
 * Extracts concise human-readable reasons from nested JSON provider errors.
 */
export function modelFailureReason(text: string): string {
  const { start, end, reasons } = readFailure(text);
  if (start === -1 || end <= start) return text;
  const rest = reasons.reduce(
    (value, reason) => value.replace(` (${reason})`, ""),
    text.slice(end + 1),
  );
  const head = reasons.length
    ? `${text.slice(0, start)}${[...new Set(reasons)].join("; ")}`
    : text.slice(0, end + 1);
  return `${head}${modelFailureReason(rest)}`;
}

/**
 * Classifies provider quota sub-types (credits depleted, zero/daily/minute quota).
 */
export function modelQuotaFailure(text: string) {
  const normalized = text.replace(/["']/g, "").replace(/\\n/g, " ");
  if (/\bprepayment credits are depleted\b/i.test(normalized)) {
    return { kind: "credits_depleted" as const };
  }
  if (!/\b(?:429|quota|quotaValue|RESOURCE_EXHAUSTED)\b/i.test(normalized)) return undefined;
  const kind = /\b(?:quotaValue|limit):\s*0(?!\d|\.\d)/i.test(normalized)
    ? ("zero_quota" as const)
    : /\b(?:GenerateRequestsPerDay\w*|requests?\s*(?:\/|per\s+)day|daily (?:request )?(?:quota|limit))\b/i.test(
          normalized,
        )
      ? ("daily_quota" as const)
      : undefined;
  const minute = kind
    ? undefined
    : /\b(?:quotaId|quotaMetric):\s*[\w/.-]*?(InputTokens|OutputTokens|Tokens|Requests)\w*PerMinute/i.exec(
        normalized,
      )?.[1];
  const retry = /\bretryDelay:\s*(\d+(?:\.\d+)?)s\b/i.exec(normalized);
  const delay = retry ? Number(retry[1]) * 1000 : 0;
  const retryAfterMs = delay > 0 && delay <= 7 * 86400_000 ? Math.ceil(delay) : undefined;
  if (minute) {
    return {
      kind: "minute_quota" as const,
      limit: minuteLimits[minute.toLowerCase()] ?? "requests",
      retryAfterMs,
    };
  }
  if (!kind) return undefined;
  return { kind, retryAfterMs };
}

export function modelFailureAdvice(text: string): string {
  const quota = modelQuotaFailure(text);
  if (quota?.kind === "credits_depleted") {
    return "This account has no prepayment credits. Add credits with the provider or choose another connection.";
  }
  if (quota?.kind === "zero_quota") {
    return "This account has no quota for this model. Check its access or choose another model.";
  }
  const oversized = text.match(
    /\brequest too large\b.{0,250}?\btokens per minute\s*\(TPM\):\s*Limit\s+(\d{1,9}),\s*Requested\s+(\d{1,9})/is,
  );
  if (oversized && Number(oversized[1]) > 0 && Number(oversized[2]) > Number(oversized[1])) {
    return "Shorten the conversation or choose a model with a higher tokens-per-minute limit.";
  }
  if (quota?.kind === "minute_quota") return minuteQuotaAdvice(quota);
  if (quota?.kind !== "daily_quota") return "";
  const wait = formatRetryDelay(quota.retryAfterMs);
  if (!wait) return "Check this connection's daily limit or choose another model.";
  return `The provider's retry delay is ${wait}. Check its daily limit or choose another model.`;
}

function cleanFailureDetails(text: string): string {
  let details = modelFailureReason(text).trim();
  details = details
    .replace(/\n*\[Change the model or check its connection in [^\]]+\]\([^)]+\)\.?$/i, "")
    .trim();
  details = details
    .replace(/\s*Your [^.\n]+ connection is also set up: you can switch to it in [^.\n]+\.$/, "")
    .trim();
  details = details.replace(/^I couldn['’]t finish (?:this|“[^”]+”|"[^"]+")\.\s*/i, "").trim();
  const advice = modelFailureAdvice(details);
  if (advice && details.endsWith(advice)) details = details.slice(0, -advice.length).trim();
  return details;
}

export function describeModelFailure(text: string): ModelFailureSummary | undefined {
  if (!text.trim()) return undefined;
  const details = cleanFailureDetails(text);
  const normalized = details.replace(/["']/g, "").replace(/\\n/g, " ");
  const quota = modelQuotaFailure(details);
  const oversized = details.match(
    /\brequest too large\b.{0,250}?\btokens per minute\s*\(TPM\):\s*Limit\s+(\d{1,9}),\s*Requested\s+(\d{1,9})/is,
  );
  const isTpm = Boolean(
    oversized && Number(oversized[1]) > 0 && Number(oversized[2]) > Number(oversized[1]),
  );
  const isRateLimit =
    !quota &&
    !isTpm &&
    /\b(?:HTTP\s*429|RESOURCE_EXHAUSTED|rate[_\s-]?limit|too many requests|insufficient_quota|quota\s+(?:exceeded|exhausted)|(?:exceeded|exhausted)\s+(?:your\s+)?(?:current\s+)?quota)\b/i.test(
      normalized,
    );
  if (!quota && !isTpm && !isRateLimit) return undefined;

  const modelMatch = details.match(
    /(?:The model request failed:\s*)?([a-z0-9._-]+\s*\/\s*[a-z0-9._:@/-]+)\s*:/i,
  );
  const model = modelMatch?.[1]?.replace(/\s+/g, " ").trim();
  const statusMatch = details.match(/\bHTTP\s+429\b/i) ?? details.match(/\bRESOURCE_EXHAUSTED\b/i);
  const status = statusMatch?.[0]?.toUpperCase();

  if (quota?.kind === "credits_depleted") {
    return {
      kind: "credits_depleted",
      title: "Prepayment credits depleted",
      guidance:
        "This account has no prepayment credits. Add credits with the provider or choose another connection.",
      model,
      status,
      details,
    };
  }
  if (quota?.kind === "zero_quota") {
    return {
      kind: "zero_quota",
      title: "No quota for this model",
      guidance:
        "This account has no quota for this model. Check its access with the provider or choose another model.",
      model,
      status,
      details,
    };
  }
  if (quota?.kind === "daily_quota") {
    const wait = formatRetryDelay(quota.retryAfterMs);
    return {
      kind: "daily_quota",
      title: "Daily quota reached",
      guidance: wait
        ? `The provider's retry delay is ${wait}. Check its daily limit or choose another model.`
        : "Check this connection's daily limit or choose another model.",
      model,
      status,
      details,
    };
  }
  if (quota?.kind === "minute_quota") {
    return {
      kind: "minute_quota",
      title: "Per-minute quota reached",
      guidance: minuteQuotaAdvice(quota),
      model,
      status,
      details,
    };
  }
  if (isTpm) {
    return {
      kind: "tpm_limit",
      title: "Tokens-per-minute limit exceeded",
      guidance: "Shorten the conversation or choose a model with a higher tokens-per-minute limit.",
      model,
      status,
      details,
    };
  }
  return {
    kind: "rate_limit",
    title: "Rate limit reached",
    guidance:
      "The provider rejected this request due to rate or quota limits. Wait a moment and try again, or choose another model.",
    model,
    status,
    details,
  };
}

export function errorType(error: string, phase?: RequestPhase): string {
  const status =
    [...error.matchAll(/\bHTTP\s+([1-5]\d{2})\b/gi)].at(-1)?.[1] ??
    /^\s*([1-5]\d{2})\b/.exec(error)?.[1];
  if (status === "401") return "auth";
  if (status === "402") return "billing";
  if (status === "503") return "provider_unavailable";
  const quota = modelQuotaFailure(error);
  if (
    (phase === "prepare" || phase === "payload") &&
    /(?:model|pricing|cost|price|api key|connection).*(?:no cost|no price|unavailable|not configured|missing|unknown)|(?:no cost|no price|unknown price)/i.test(
      error,
    )
  ) {
    return "model_config";
  }
  if (
    /authentication_error|invalid_api_key|\bunauthori[sz]ed\b|(?:api[_ -]?key|(?:authentication|access|refresh)[_ -]token).*(?:invalid|not valid|expired)|(?:invalid|incorrect|expired).*(?:api[_ -]?key|(?:authentication|access|refresh)[_ -]token)/i.test(
      error,
    )
  ) {
    return "auth";
  }
  if (quota?.kind === "credits_depleted") return "billing";
  if (quota && quota.kind !== "minute_quota") return "quota";
  if (
    /positive balance|insufficient[_ -](?:credits?|funds|balance)|credits?\s+balance.*(?:low|exhausted|insufficient)|billing[_ -](?:hard[_ -]limit[_ -](?:reached|exceeded)|not[_ -]active)|billing (?:is )?(?:disabled|inactive)|payment required|requires more credits|(?:exhausted|insufficient|out of|not enough).*(?:credits?|funds)/i.test(
      error,
    )
  ) {
    return "billing";
  }
  if (
    /insufficient_quota/i.test(error) ||
    (/free[_ -]?tier|daily|per[_ -]?day/i.test(error) && /quota|limit|allowance/i.test(error))
  ) {
    return "quota";
  }
  if (/rate[_ -]?limit|too many requests|requests per minute|tokens per minute/i.test(error)) {
    return "rate_limit";
  }
  if (/usage[_ -]limit|subscription.*limit.*(?:reached|exceeded)/i.test(error)) return "quota";
  if (
    /high demand|overloaded_error|\b(?:model|service).*(?:overloaded|temporarily unavailable)|\bservice unavailable\b/i.test(
      error,
    )
  ) {
    return "provider_unavailable";
  }
  if (/quota.*(?:exceeded|exhausted)|(?:exceeded|exhausted).*quota/i.test(error)) return "quota";
  if (/\b429\b/.test(error)) return "rate_limit";
  const terminated =
    /^(?:(?:Type)?Error:\s*)?terminated(?:\s+\(HTTP [1-5]\d{2}\))?(?:\s+\(transport cause: [A-Z_]+\))?(?:\s+\[request phase: [a-z_]+\])?\s*$/i.test(
      error,
    ) ||
    /\b(?:stream|socket|connection)(?: (?:was|has been|is|unexpectedly))? terminated\b|\bterminated (?:response )?(?:stream|socket|connection)\b/i.test(
      error,
    );
  if (
    terminated ||
    /\b(?:ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_[A-Z_]+)\b|fetch failed|failed to fetch|network|connection (?:error|failed|refused|reset)|timed? ?out|timeout/i.test(
      error,
    )
  ) {
    return "connection";
  }
  return "unknown";
}

export function isContextOverflowMessage(error: string): boolean {
  return contextOverflowRegex.test(error);
}

/**
 * Classifies raw provider / HTTP / stream transport errors into normalized ModelFailureKinds.
 */
export function modelFailure(error: string, overflow = false): ModelFailure {
  const httpMatches = [
    ...error.matchAll(/\bHTTP\s+([1-5]\d{2})\b|\(HTTP ([1-5]\d{2})\)/gi),
  ];
  const lastHttp = httpMatches.at(-1);
  const status = Number(lastHttp?.[1] ?? lastHttp?.[2]) || undefined;
  const phase = /\[request phase: ([a-z_]+)\]\s*$/.exec(error)?.[1] as
    | RequestPhase
    | undefined;
  const detectedOverflow = overflow || isContextOverflowMessage(error);
  const type = errorType(error, phase);
  const kind: ModelFailureKind =
    detectedOverflow || status === 413
      ? "context_too_large"
      : toolsUnsupported.test(error)
        ? "tools_unsupported"
        : type === "connection"
          ? /timed? ?out|timeout|sent no response|stopped responding/i.test(error)
            ? "timeout"
            : "unavailable"
          : (failureKinds[type] ??
            (status === 403
              ? "permission"
              : status === 408 || status === 504
                ? "timeout"
                : status && status >= 500
                  ? "unavailable"
                  : status && status >= 400
                    ? "invalid_request"
                    : "unknown"));
  return {
    kind,
    ...(status ? { status } : {}),
    message: modelFailureReason(error),
    retryable:
      kind === "rate_limited" ||
      kind === "timeout" ||
      kind === "unavailable",
  };
}

/**
 * Returns whether a failed pre-answer attempt can cleanly trigger backup failover.
 */
export function isRetryableModelFailure(failure: ModelFailure): boolean {
  return (
    failure.kind === "rate_limited" ||
    failure.kind === "timeout" ||
    failure.kind === "unavailable" ||
    failure.kind === "quota_exhausted" ||
    failure.kind === "authentication" ||
    failure.kind === "permission" ||
    failure.kind === "tools_unsupported" ||
    failure.kind === "invalid_request"
  );
}

import { redactSecretText as redactMultiLayerSecretText } from "../security/redaction";

/**
 * Strips known secrets (API keys, query-param keys, bearer/basic tokens, PEM keys, JWTs, Luhn cards)
 * from error and log text.
 */
export function redactSecretText(text: string, secrets: readonly string[] = []): string {
  return redactMultiLayerSecretText(text, secrets, { minimumSecretLength: 4 });
}

export function toModelRequestError(
  error: unknown,
  overflow = false,
  secrets: readonly string[] = [],
): ModelRequestError {
  if (error instanceof ModelRequestError && error.failure) {
    const clean = redactSecretText(error.message, secrets);
    const rawCause = error.cause instanceof Error ? error.cause.message : error.cause !== undefined ? String(error.cause) : undefined;
    const cleanCause = rawCause !== undefined ? redactSecretText(rawCause, secrets) : undefined;
    if (clean === error.message && cleanCause === rawCause) return error;
    return new ModelRequestError(
      { ...error.failure, message: clean },
      cleanCause !== undefined ? { cause: new Error(cleanCause) } : undefined,
    );
  }
  const rawMsg = error instanceof Error ? error.message : String(error);
  const msg = redactSecretText(rawMsg, secrets);
  const failure = modelFailure(msg, overflow);
  return new ModelRequestError(
    { ...failure, message: msg },
    error instanceof Error ? { cause: new Error(msg) } : undefined,
  );
}

/**
 * Tracks per-model exponential cooldowns across turns using failureWindow(n).
 */
export class ModelCooldownTracker {
  private readonly entries = new Map<string, ModelCooldownEntry>();

  static keyFor(provider: string, model: string): string {
    return `${provider}:${model}`;
  }

  getCooldown(provider: string, model: string, now = Date.now()): ModelCooldownEntry | undefined {
    const key = ModelCooldownTracker.keyFor(provider, model);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.retryAt) return undefined;
    return entry;
  }

  isCoolingDown(provider: string, model: string, now = Date.now()): boolean {
    return Boolean(this.getCooldown(provider, model, now));
  }

  recordFailure(
    provider: string,
    model: string,
    reason?: string,
    now = Date.now(),
  ): ModelCooldownEntry {
    const key = ModelCooldownTracker.keyFor(provider, model);
    const previous = this.entries.get(key);
    const count =
      previous && now < previous.retryAt
        ? previous.failures
        : (previous?.failures ?? 0) + 1;
    const entry: ModelCooldownEntry = {
      modelKey: key,
      failures: count,
      retryAt: now + failureWindow(count),
      reason: reason
        ? redactSecretText(
            modelFailureReason(reason)
              .replace(/\s*\[request phase: [^\]]*\]\s*$/, "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 300),
          )
        : undefined,
    };
    this.entries.set(key, entry);
    return entry;
  }

  recordSuccess(provider: string, model: string, now = Date.now()): void {
    const key = ModelCooldownTracker.keyFor(provider, model);
    if (this.entries.delete(key)) {
      const permanentRe =
        /\b(?:invalid[_ ]api[_ ]key|credits?[_ ]depleted|zero[_ ]quota|daily[_ ]quota|insufficient(?:_|\s+)(?:quota|funds|balance|credit)|billing|unauthorized|forbidden|authentication|not found|model[_ ]not[_ ]found|401|402|403|404)\b/i;
      for (const entry of this.entries.values()) {
        if (entry.reason && permanentRe.test(entry.reason)) continue;
        entry.retryAt = Math.min(entry.retryAt, now);
      }
    }
  }

  snapshot(): ModelCooldownEntry[] {
    return [...this.entries.values()].map((e) => ({ ...e }));
  }

  clear(): void {
    this.entries.clear();
  }
}
