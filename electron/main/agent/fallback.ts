import type { AiProviderConfig } from "../../../shared/types";
import type { ModelStreamEvent } from "../ports";
import {
  isContextOverflowMessage,
  isRetryableModelFailure,
  ModelCooldownTracker,
  modelFailure,
  redactSecretText,
} from "./failureTaxonomy";
import { resolveCandidateConfigs, type CatalogModelSpec } from "./modelCatalog";

export interface FallbackCandidate {
  index: number;
  config: AiProviderConfig;
  spec: CatalogModelSpec;
}

export interface FallbackAttemptRecord {
  index: number;
  provider: string;
  model: string;
  skippedReason?: string;
  error?: string;
  failureKind?: string;
  succeeded: boolean;
}

export interface FallbackRunMetadata {
  selectedIndex: number;
  provider: string;
  model: string;
  attempts: FallbackAttemptRecord[];
}

export type StreamCandidateFn = (
  candidate: FallbackCandidate,
  attemptSignal?: AbortSignal,
) => AsyncIterable<ModelStreamEvent>;

/**
 * Checks whether a model candidate can handle the prompt size (< 90% of contextWindow)
 * and image requirements before candidate failover.
 */
export function candidateFitsRequest(
  spec: Pick<CatalogModelSpec, "images" | "contextWindow">,
  needsImages: boolean,
  estimatedTokens: number,
): boolean {
  if (needsImages && !spec.images) {
    return false;
  }
  if (spec.contextWindow > 0 && estimatedTokens >= spec.contextWindow * 0.9) {
    return false;
  }
  return true;
}

/**
 * Executes a candidate chain with 6-gate pre-answer failover rules,
 * buffering `start` until real payload arrives so backup switches never leak duplicate starts.
 */
export async function* streamWithFallback(opts: {
  ai: AiProviderConfig;
  needsImages: boolean;
  estimatedTokens: number;
  cooldowns: ModelCooldownTracker;
  signal?: AbortSignal;
  isRetrying?: () => boolean;
  now?: () => number;
  streamCandidate: StreamCandidateFn;
  onMetadata?: (meta: FallbackRunMetadata) => void;
}): AsyncGenerator<ModelStreamEvent> {
  const allCandidates = resolveCandidateConfigs(opts.ai);
  const nowFn = opts.now ?? (() => Date.now());
  const retryingFn = opts.isRetrying ?? (() => false);
  const attempts: FallbackAttemptRecord[] = [];

  // Primary candidate at index 0 always enters even if cooldowns exist on backups;
  // backup candidates failing capability/size/cooldown checks are filtered with explicit reasons.
  const runnable: FallbackCandidate[] = [];
  for (const candidate of allCandidates) {
    if (candidate.index > 0) {
      if (!candidateFitsRequest(candidate.spec, opts.needsImages, opts.estimatedTokens)) {
        attempts.push({
          index: candidate.index,
          provider: candidate.config.provider,
          model: candidate.spec.id,
          skippedReason: !candidate.spec.images && opts.needsImages
            ? "missing_image_capability"
            : "context_window_threshold_exceeded",
          succeeded: false,
        });
        continue;
      }
      if (opts.cooldowns.isCoolingDown(candidate.config.provider, candidate.spec.id, nowFn())) {
        attempts.push({
          index: candidate.index,
          provider: candidate.config.provider,
          model: candidate.spec.id,
          skippedReason: "cooldown_active",
          succeeded: false,
        });
        continue;
      }
    }
    runnable.push(candidate);
  }

  const queue = runnable.length > 0 ? runnable : [allCandidates[0]];

  for (let i = 0; i < queue.length; i++) {
    const candidate = queue[i]!;
    let sent = false;
    let heldStart: ModelStreamEvent | undefined;
    let failedEvent: ModelStreamEvent | undefined;
    let thrownError: unknown;

    try {
      for await (const event of opts.streamCandidate(candidate, opts.signal)) {
        if (event.type === "start") {
          if (!sent) {
            heldStart = event;
          }
          continue;
        }

        if (
          event.type === "text_delta" ||
          event.type === "thinking_delta" ||
          event.type === "tool_call"
        ) {
          if (!sent) {
            sent = true;
            if (heldStart) {
              yield heldStart;
              heldStart = undefined;
            }
          }
          yield event;
          continue;
        }

        if (event.type === "error") {
          failedEvent = event;
          break;
        }

        if (event.type === "done") {
          if (!sent && heldStart) {
            sent = true;
            yield heldStart;
            heldStart = undefined;
          }
          opts.cooldowns.recordSuccess(candidate.config.provider, candidate.spec.id, nowFn());
          attempts.push({
            index: candidate.index,
            provider: candidate.config.provider,
            model: candidate.spec.id,
            succeeded: true,
          });
          opts.onMetadata?.({
            selectedIndex: candidate.index,
            provider: candidate.config.provider,
            model: candidate.spec.id,
            attempts,
          });
          yield event;
          return;
        }

        yield event;
      }
    } catch (err) {
      thrownError = err;
    }

    const errObj =
      thrownError ??
      failedEvent?.error ??
      new Error("Model stream ended unexpectedly before completion.");
    const rawErrMsg = errObj instanceof Error ? errObj.message : String(errObj);
    const errMsg = redactSecretText(rawErrMsg);
    const overflow = isContextOverflowMessage(errMsg);
    const failure = modelFailure(errMsg, overflow);

    attempts.push({
      index: candidate.index,
      provider: candidate.config.provider,
      model: candidate.spec.id,
      error: errMsg,
      failureKind: failure.kind,
      succeeded: false,
    });

    const isLast = i >= queue.length - 1;
    const aborted = Boolean(opts.signal?.aborted);
    const failedBeforeAnswer = Boolean(failedEvent || thrownError) && !sent;
    const retryable = isRetryableModelFailure(failure);

    // 6-gate pre-answer failover invariant:
    // 1) !sent (no text/thinking/tool_call emitted yet)
    // 2) !last (remaining backup candidates exist)
    // 3) !aborted (caller has not cancelled the turn)
    // 4) failedBeforeAnswer (failure occurred before producing output)
    // 5) (candidate.index > 0 || !overflow) (primary context overflow must trigger compaction, not backup swap)
    // 6) !retrying() (no overlapping retry state)
    const canSwitch =
      !sent &&
      !isLast &&
      !aborted &&
      failedBeforeAnswer &&
      (candidate.index > 0 || !overflow) &&
      !retryingFn() &&
      retryable;

    if (!aborted) {
      opts.cooldowns.recordFailure(candidate.config.provider, candidate.spec.id, errMsg, nowFn());
    }

    if (canSwitch) {
      continue;
    }

    opts.onMetadata?.({
      selectedIndex: candidate.index,
      provider: candidate.config.provider,
      model: candidate.spec.id,
      attempts,
    });

    if (failedEvent) {
      yield failedEvent;
      return;
    }
    throw errObj;
  }
}
