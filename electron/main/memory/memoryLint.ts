import { foldQuote } from "./memoryOps";
import {
  MEMORY_AREAS,
  MEMORY_MAX_SOURCES,
  archiveTreeEntry,
  cloneMemoryTree,
  entryPath,
  type MemoryTree,
  type MemoryTreeEntry,
} from "./memoryTree";

export const STALE_INFERRED_MS = 60 * 86_400_000;

export interface MemoryLintReport {
  expiredCount: number;
  staleCount: number;
  duplicateCount: number;
  totalChanges: number;
  archivedIds: string[];
}

function originRank(entry: MemoryTreeEntry): number {
  if (entry.origin === "edited") return 3;
  if (entry.origin === "stated") return 2;
  return 1;
}

function comparePrecedence(a: MemoryTreeEntry, b: MemoryTreeEntry): number {
  return (
    originRank(a) - originRank(b) ||
    a.sources.length - b.sources.length ||
    a.updatedAt.localeCompare(b.updatedAt)
  );
}

/**
 * Cleans expired entries, single-source inferred notes older than 60 days (`stale`),
 * and per-area duplicates normalized via `foldQuote()`, preserving highest-authority entries.
 */
export function repairMemoryTree(
  sourceTree: MemoryTree,
  now = new Date(),
): { tree: MemoryTree; report: MemoryLintReport } {
  const tree = cloneMemoryTree(sourceTree);
  const iso = now.toISOString();
  const today = iso.slice(0, 10);
  let expiredCount = 0;
  let staleCount = 0;
  let duplicateCount = 0;
  const archivedIds: string[] = [];

  for (const entry of [...tree.entries]) {
    if (entry.expires && entry.expires < today) {
      archiveTreeEntry(tree, entry, "expired", iso);
      expiredCount += 1;
      archivedIds.push(entry.id);
      continue;
    }
    const ageMs = now.getTime() - Date.parse(entry.updatedAt);
    const isVolatileInferred =
      entry.origin === "inferred" &&
      (!entry.fact || entry.fact.kind === "plan") &&
      entry.sources.length < 2 &&
      Number.isFinite(ageMs) &&
      ageMs > STALE_INFERRED_MS;
    if (isVolatileInferred) {
      archiveTreeEntry(tree, entry, "stale", iso);
      staleCount += 1;
      archivedIds.push(entry.id);
    }
  }

  for (const area of MEMORY_AREAS) {
    const group = tree.entries.filter((e) => e.area === area);
    for (let i = 0; i < group.length; i += 1) {
      const first = group[i]!;
      if (!tree.entries.some((e) => e.id === first.id)) continue;
      const keyFirst = foldQuote(first.text);
      for (let j = i + 1; j < group.length; j += 1) {
        const second = group[j]!;
        if (!tree.entries.some((e) => e.id === second.id)) continue;
        if (!keyFirst || keyFirst !== foldQuote(second.text)) continue;

        const [keep, drop] = comparePrecedence(first, second) >= 0 ? [first, second] : [second, first];
        keep.sources = [...new Set([...keep.sources, ...drop.sources])].slice(-MEMORY_MAX_SOURCES);
        keep.quote ??= drop.quote;
        keep.expires =
          keep.expires && drop.expires
            ? [keep.expires, drop.expires].sort().at(-1)
            : keep.expires ?? drop.expires;
        archiveTreeEntry(tree, drop, "duplicate", iso, entryPath(keep));
        duplicateCount += 1;
        archivedIds.push(drop.id);
        if (drop.id === first.id) break;
      }
    }
  }

  return {
    tree,
    report: {
      expiredCount,
      staleCount,
      duplicateCount,
      totalChanges: expiredCount + staleCount + duplicateCount,
      archivedIds,
    },
  };
}
