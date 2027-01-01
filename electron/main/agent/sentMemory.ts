import { createHash } from "node:crypto";
import type { MemoryBrief } from "../ports";

export const SENT_MEMORY_LIMIT = 256;
export const ALREADY_IN_CONVERSATION_RESERVE = 64;
export const MEMORY_BRIEF_CHAR_BUDGET = 32_000;

export type SentMemoryStore = Map<string, Set<string>>;
export type SentMemoryMode = "reuse" | "record" | "skip";

const defaultSentMemory: SentMemoryStore = new Map();

/**
 * Truncates and shapes a MemoryBrief so its serialized JSON fits inside `budget` characters.
 */
export function memoryForPrompt(brief: MemoryBrief, budget: number): MemoryBrief {
  if (JSON.stringify(brief).length <= budget) return brief;
  const result: MemoryBrief = {
    mode: brief.mode,
    truncated: true,
    facts: [],
    messages: [],
    searches: [],
    ...(brief.graphFacts?.length ? { graphFacts: [] } : {}),
    ...(brief.activityCards?.length ? { activityCards: [] } : {}),
  };
  const keep = <T>(target: T[], item: T) => {
    target.push(item);
    if (JSON.stringify(result).length > budget) target.pop();
  };
  if (brief.graphFacts?.length && result.graphFacts) {
    for (const gf of brief.graphFacts) {
      keep(result.graphFacts, gf.slice(0, 220));
    }
  }
  if (brief.activityCards?.length && result.activityCards) {
    for (const card of brief.activityCards) {
      keep(result.activityCards, {
        ...card,
        summary: card.summary.slice(0, 320),
      });
    }
  }
  for (const note of brief.facts) {
    keep(result.facts, {
      id: note.id,
      area: note.area,
      slug: note.slug,
      text: note.text,
      ...(note.abstract ? { abstract: note.abstract } : {}),
      status: note.status,
      sources: note.sources,
      updatedAt: note.updatedAt,
    });
  }
  for (const message of brief.messages) {
    keep(result.messages, {
      ...message,
      text: message.text.slice(0, 400),
      shortened: message.shortened || message.text.length > 400,
    });
  }
  for (const search of brief.searches) {
    keep(result.searches, search);
  }
  return result;
}

export function compactMemory(brief: MemoryBrief): MemoryBrief {
  return memoryForPrompt(brief, 1024);
}

/**
 * Clears tracked memory hashes for a session (e.g. on session clear or compaction).
 */
export function forgetSentMemory(
  sessionId: string,
  store: SentMemoryStore = defaultSentMemory,
): void {
  store.delete(sessionId);
}

/**
 * Filters previously injected facts and messages out of `brief` within `32,000` chars
 * (reserving `64` chars when `alreadyInConversation` count is attached), returning a lazy
 * `commit()` handle so callers only record memory hashes once the prompt is delivered.
 */
export function prepareSentMemory(
  sessionId: string,
  brief: MemoryBrief,
  mode: SentMemoryMode,
  store: SentMemoryStore = defaultSentMemory,
): { brief: MemoryBrief & { alreadyInConversation?: number }; commit: () => void } {
  if (mode === "skip") {
    store.delete(sessionId);
    return {
      brief: memoryForPrompt(brief, MEMORY_BRIEF_CHAR_BUDGET),
      commit: () => {},
    };
  }

  const previous = mode === "reuse" ? store.get(sessionId) : undefined;
  const seen = new Set(previous);
  const factKey = (note: object) =>
    `f|${createHash("sha256").update(JSON.stringify(note)).digest("base64url")}`;

  const facts = brief.facts.filter((note) => !seen.has(factKey(note)));
  const messages = brief.messages.filter((message) => !seen.has(`m|${message.id}`));
  const omitted = brief.facts.length - facts.length + brief.messages.length - messages.length;

  const result = memoryForPrompt(
    { ...brief, facts, messages },
    omitted ? MEMORY_BRIEF_CHAR_BUDGET - ALREADY_IN_CONVERSATION_RESERVE : MEMORY_BRIEF_CHAR_BUDGET,
  );

  const added: string[] = [];
  for (const note of result.facts) {
    const original = facts.find(
      (f) => f.id === note.id || (f.area === note.area && f.slug === note.slug),
    );
    if (original) added.push(factKey(original));
  }
  for (const message of result.messages) {
    added.push(`m|${message.id}`);
  }

  return {
    brief: omitted ? { ...result, alreadyInConversation: omitted } : result,
    commit: () => {
      const next = previous ? new Set(previous) : new Set<string>();
      for (const key of added) next.add(key);
      store.delete(sessionId);
      store.set(sessionId, next);
      if (store.size > SENT_MEMORY_LIMIT) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
    },
  };
}

/**
 * Convenience wrapper that deduplicates `brief` against `store` and commits immediately.
 */
export function unsentMemory(
  sessionId: string,
  brief: MemoryBrief,
  mode: SentMemoryMode,
  store: SentMemoryStore = defaultSentMemory,
): MemoryBrief & { alreadyInConversation?: number } {
  const prepared = prepareSentMemory(sessionId, brief, mode, store);
  prepared.commit();
  return prepared.brief;
}
