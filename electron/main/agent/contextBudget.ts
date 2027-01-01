import { createHmac, randomBytes } from "node:crypto";
import type { ConversationTurn } from "./models";

export const KEPT_IMAGES = 4;
export const IMAGE_STEP = 8;
export const KEPT_RESULT_CHARACTERS = 2000;
export const WARM_CACHE_MS = 5 * 60_000;
export const LONG_CACHE_MS = 55 * 60_000;
export const REMOVED_IMAGE_NOTICE =
  "An earlier image was removed from context. Take a new screenshot or read the file again if you need it.";

const promptCacheSecret = randomBytes(32);

export interface ModelContextBudget {
  model: {
    provider: string;
    id: string;
    contextWindow: number;
    maxTokens: number;
  };
  compact: boolean;
  margin: number;
  compaction: {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
  };
  toolOutput: {
    maxBytes: number;
    maxTokens: number;
    previewCharacters: number;
  };
}

/**
 * Computes context window caps, compaction reserves, margin,
 * and parallel-tool-call-divided output budgets (`window / 2` and `window / 8`).
 */
export function modelContext<
  T extends { provider: string; id: string; contextWindow: number; maxTokens: number },
>(
  model: T,
  companion?: Pick<T, "contextWindow" | "maxTokens">,
  parallelToolCount = 1,
  remainingRoomTokens?: number,
): { model: T } & Omit<ModelContextBudget, "model"> {
  const routed =
    model.provider === "openrouter" &&
    ["openrouter/free", "openrouter/auto"].includes(model.id);
  const window = Math.min(
    model.contextWindow,
    companion?.contextWindow ?? Infinity,
    routed ? 8192 : Infinity,
  );
  const compact = window < 65_536;
  const calls = Math.max(1, Math.floor(parallelToolCount));
  const perCallTokens = Math.floor(Math.floor(window / 8) / calls);

  return {
    model: {
      ...model,
      contextWindow: window,
      maxTokens: Math.min(
        model.maxTokens,
        companion?.maxTokens ?? Infinity,
        model.provider === "openrouter" || model.provider === "hostinger" ? 32_768 : Infinity,
        Math.floor(window / (compact ? 4 : 2)),
      ),
    },
    compact,
    margin: Math.min(2048, Math.max(128, Math.floor(window / 16))),
    compaction: {
      enabled: true,
      reserveTokens: compact ? Math.floor(window / 2) : Math.max(16_384, window - 256_000),
      keepRecentTokens: compact
        ? Math.floor(window / 8)
        : Math.max(0, Math.round(Math.min(256_000, window - 16_384) / 3)),
    },
    toolOutput: {
      maxBytes: Math.floor(Math.floor(window / 2) / calls),
      maxTokens:
        remainingRoomTokens !== undefined
          ? Math.max(128, Math.min(perCallTokens, Math.floor(remainingRoomTokens / calls)))
          : perCallTokens,
      previewCharacters: 1000,
    },
  };
}

/**
 * Detects near-margin incomplete turns requiring compaction (`tokens >= contextWindow - margin`).
 */
export function isContextExhausted(opts: {
  contextWindow: number;
  margin: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  stopReason?: string;
  overflow?: boolean;
}): boolean {
  if (opts.overflow) return true;
  const normalizedReason = opts.stopReason?.trim().toLowerCase();
  if (
    normalizedReason !== "incomplete" &&
    normalizedReason !== "length" &&
    normalizedReason !== "max_tokens"
  ) {
    return false;
  }
  if (!opts.usage) return false;
  const total =
    opts.usage.inputTokens +
    (opts.usage.cacheReadTokens ?? 0) +
    (opts.usage.cacheWriteTokens ?? 0) +
    opts.usage.outputTokens;
  return total >= opts.contextWindow - opts.margin;
}

/**
 * Generates an ephemeral-secret HMAC-SHA256 `prompt_cache_key` bound to `threadId`
 * for OpenAI/provider KV routing without exposing thread IDs.
 */
export function threadPromptCacheKey(threadId: string): string {
  return createHmac("sha256", promptCacheSecret).update(threadId).digest("base64url");
}

export function cacheRetentionForIdle(lastActivityAt: number, now = Date.now()): "short" | "long" {
  return now - lastActivityAt < LONG_CACHE_MS ? "long" : "short";
}

export interface CachedContentBlock {
  type: string;
  text?: string;
  cache_control?: unknown;
  [key: string]: unknown;
}

export interface CachedProviderRequest {
  system?: CachedContentBlock[] | string;
  tools?: Array<Record<string, unknown>>;
  messages?: Array<{ role: string; content: string | CachedContentBlock[] }>;
  prompt_cache_key?: string;
}

/**
 * Splices volatile owner message before reusable `stable` JSON prefix blocks (`moveOwnerFirst`)
 * and places incremental `cache_control` breakpoints (`ttl: '1h'` on long retention).
 */
export function applyStableRequestCache<T extends CachedProviderRequest>(
  request: T,
  cached: { owner?: string; stable?: string[] },
  retention: "short" | "long",
  moveOwnerFirst = false,
): T {
  if (!request?.system || !Array.isArray(request.messages)) return request;
  if (Array.isArray(request.system) && request.system.filter((b) => b.cache_control).length > 1) {
    return request;
  }

  const durable =
    retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  const short = { type: "ephemeral" };
  const prefixes = [...new Set(cached.stable ?? [])].sort((a, b) => a.length - b.length);
  const longest = prefixes.at(-1);
  const ordered = [...request.messages];

  if (moveOwnerFirst && cached.owner && longest) {
    const ownerAt = ordered.findIndex(
      (message) =>
        Array.isArray(message.content) &&
        message.content.length === 1 &&
        message.content[0]?.type === "text" &&
        message.content[0].text === cached.owner,
    );
    const stableAt = ordered.findIndex(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some(
          (block) =>
            block.type === "text" &&
            typeof block.text === "string" &&
            block.text.startsWith(longest),
        ),
    );
    if (
      stableAt >= 0 &&
      ownerAt === stableAt + 1 &&
      ordered[stableAt]?.role === "user" &&
      ordered[ownerAt]?.role === "user"
    ) {
      const [owner] = ordered.splice(ownerAt, 1);
      ordered.splice(stableAt, 0, owner!);
    }
  }

  const blocks = ordered.flatMap((message, at) =>
    Array.isArray(message.content)
      ? message.content.map((block, index) => ({ block, at, index }))
      : [],
  );
  const lastText = (match: (text: string) => boolean) =>
    blocks.findLast(({ block }) => block.type === "text" && match(block.text ?? ""));

  const stable = longest
    ? lastText((text) => text.length > longest.length && text.startsWith(longest))
    : undefined;
  const found = cached.owner ? lastText((text) => text === cached.owner) : undefined;
  const owner =
    found &&
    stable &&
    (found.at < stable.at || (found.at === stable.at && found.index < stable.index))
      ? found
      : undefined;

  const messages = ordered.map((message, at) =>
    Array.isArray(message.content)
      ? {
          ...message,
          content: message.content.flatMap((block, index): CachedContentBlock[] => {
            const rolling = block.cache_control ? { cache_control: short } : {};
            if (owner?.at === at && owner.index === index) {
              return [{ ...block, cache_control: durable }];
            }
            if (stable?.at === at && stable.index === index) {
              return [
                ...prefixes.map((prefix, step) => ({
                  type: "text",
                  text: prefix.slice(step ? prefixes[step - 1]!.length : 0),
                  cache_control: durable,
                })),
                {
                  ...block,
                  text: block.text!.slice(longest!.length),
                  ...(moveOwnerFirst ? { cache_control: short } : rolling),
                },
              ];
            }
            return [{ ...block, ...rolling }];
          }),
        }
      : message,
  );

  return {
    ...request,
    ...(owner && Array.isArray(request.system)
      ? {
          system: request.system.map((block) => {
            const copy = { ...block };
            delete copy.cache_control;
            return copy;
          }),
        }
      : {}),
    ...(request.tools
      ? {
          tools: request.tools.map((tool) => {
            const copy = { ...tool };
            delete copy.cache_control;
            return copy;
          }),
        }
      : {}),
    messages,
  };
}

/**
 * Quantized screenshot eviction hysteresis (`keptImages = 4`, `imageStep = 8`):
 * preserves up to `12` (`4 + 8`) tool screenshots untouched so prompt prefixes remain cache-warm;
 * at `13+`, replaces the oldest `floor((total - 4) / 8) * 8` screenshots with `REMOVED_IMAGE_NOTICE`.
 */
export function pruneRecentImages(
  turns: ConversationTurn[],
  kept = KEPT_IMAGES,
  step = IMAGE_STEP,
): { turns: ConversationTurn[]; removedCount: number } {
  const total = turns.reduce(
    (count, turn) =>
      turn.role === "user" && turn.toolResults?.length && turn.screenshotBase64
        ? count + 1
        : count,
    0,
  );
  if (total <= kept + step) {
    return { turns, removedCount: 0 };
  }
  const cut = Math.floor((total - kept) / step) * step;
  let seen = 0;
  let removedCount = 0;
  const pruned = turns.map((turn) => {
    if (turn.role === "user" && turn.toolResults?.length && turn.screenshotBase64) {
      if (seen++ < cut) {
        removedCount++;
        const suffix = turn.text.includes(REMOVED_IMAGE_NOTICE)
          ? turn.text
          : `${turn.text}\n${REMOVED_IMAGE_NOTICE}`.trim();
        return {
          ...turn,
          screenshotBase64: undefined,
          text: suffix,
        };
      }
    }
    return turn;
  });
  return { turns: pruned, removedCount };
}

export interface TimestampedConversationTurn extends ConversationTurn {
  timestamp?: number;
}

/**
 * Trims oversized (`> 2000` chars) `toolResults` from earlier requests (`timestamp < startedAt`)
 * OR earlier tool-result turns within a long multi-step run (sparing the last `keepRecentToolTurns`
 * tool-result turns so active working context stays intact while earlier steps stay lean).
 */
export function pruneEarlierResults(
  turns: TimestampedConversationTurn[],
  startedAt: number,
  keptChars = KEPT_RESULT_CHARACTERS,
  keepRecentToolTurns = 6,
): { turns: TimestampedConversationTurn[]; prunedCount: number } {
  if (!startedAt) return { turns, prunedCount: 0 };
  // Identify the indices of the last `keepRecentToolTurns` tool-result turns
  const toolTurnIndices: number[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i]!.role === "user" && turns[i]!.toolResults?.length) {
      toolTurnIndices.push(i);
    }
  }
  const protectedIndices = new Set(
    toolTurnIndices.slice(Math.max(0, toolTurnIndices.length - Math.max(0, keepRecentToolTurns))),
  );

  let prunedCount = 0;
  const pruned = turns.map((turn, idx) => {
    if (turn.role !== "user" || !turn.toolResults?.length) return turn;
    const ts = turn.timestamp ?? 0;
    const isEarlierRequest = ts < startedAt;
    const isStaleInLongRun = !protectedIndices.has(idx) && toolTurnIndices.length > keepRecentToolTurns;
    if (!isEarlierRequest && !isStaleInLongRun) return turn;
    const effectiveKeptChars = isEarlierRequest ? keptChars : Math.max(keptChars, 4_000);

    let changed = false;
    const nextResults = turn.toolResults.map((tr) => {
      if (tr.output.length <= effectiveKeptChars) return tr;
      changed = true;
      prunedCount++;
      return {
        ...tr,
        output: `This ${tr.name} result (${tr.output.length.toLocaleString("en-US")} characters) came from an earlier ${isEarlierRequest ? "request" : "step"} and is no longer in context. If you need its details, read the source again. Never repeat an action only to see its result.`,
      };
    });

    return changed ? { ...turn, toolResults: nextResults } : turn;
  });
  return { turns: pruned, prunedCount };
}

const SNAPSHOT_TOOL_NAMES = new Set(["tab_read", "tab_diff"]);
const SUPERSEDE_TRIGGER_NAMES = new Set(["tab_read", "tab_diff", "tab_navigate"]);
const COLLAPSE_MIN_CHARS = 400;

/**
 * Collapses superseded `tab_read` / `tab_diff` results on the same `tabId` once a later
 * `tab_navigate`, `tab_read`, or `tab_diff` executes on that tab. Leaves the newest snapshot
 * per tab and multi-tab comparisons intact while keeping stored conversation history untouched.
 */
export function collapseSupersededTabSnapshots<T extends TimestampedConversationTurn>(
  turns: T[],
  minChars = COLLAPSE_MIN_CHARS,
): { turns: T[]; collapsedCount: number } {
  const callTabById = new Map<string, string>();
  for (const turn of turns) {
    if (turn.role === "assistant" && turn.toolCalls?.length) {
      for (const tc of turn.toolCalls) {
        const rawTab = tc.input?.tabId;
        if (typeof rawTab === "string" && rawTab.trim()) {
          callTabById.set(tc.id, rawTab.trim());
        } else if (SUPERSEDE_TRIGGER_NAMES.has(tc.name)) {
          callTabById.set(tc.id, "__active__");
        }
      }
    }
  }

  const seenLaterTabs = new Set<string>();
  let collapsedCount = 0;
  const nextTurns = [...turns];

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turn.role !== "user" || !turn.toolResults?.length) continue;

    let changed = false;
    const nextResults = [...turn.toolResults];
    for (let j = turn.toolResults.length - 1; j >= 0; j -= 1) {
      const tr = turn.toolResults[j]!;
      const tabId = callTabById.get(tr.id);
      if (!tabId) continue;

      if (
        SNAPSHOT_TOOL_NAMES.has(tr.name) &&
        !tr.isError &&
        seenLaterTabs.has(tabId) &&
        tr.output.length > minChars
      ) {
        changed = true;
        collapsedCount += 1;
        nextResults[j] = {
          ...tr,
          output: `[Earlier ${tr.name} snapshot on ${tabId} (${tr.output.length} chars) superseded by a newer navigation or read on the same tab.]`,
        };
      }
      if (SUPERSEDE_TRIGGER_NAMES.has(tr.name) && !tr.isError) {
        seenLaterTabs.add(tabId);
      }
    }
    if (changed) {
      nextTurns[i] = { ...turn, toolResults: nextResults };
    }
  }

  return { turns: collapsedCount > 0 ? nextTurns : turns, collapsedCount };
}
