import crypto from "node:crypto";
import type { MemoryArea, MemoryStatus } from "../ports/memory";
import {
  MEMORY_ABSTRACT_MAX_CHARS,
  MEMORY_MAX_QUOTE_CHARS,
  MEMORY_MAX_SOURCES,
  MEMORY_NOTE_MAX_CHARS,
  MemoryBudgetError,
  archiveTreeEntry,
  cloneMemoryTree,
  detectSensitiveTopics,
  enforceMemoryBudget,
  entryPath,
  toSlug,
  unsafeMemoryText,
  type MemoryFact,
  type MemoryOrigin,
  type MemoryTree,
  type MemoryTreeEntry,
} from "./memoryTree";

export type MemoryOp =
  | {
      kind: "archive";
      path: string;
      reason?: "expired" | "stale" | "duplicate" | "replaced" | "forgotten" | "manual";
      sourceMessageId?: string;
    }
  | {
      kind: "add";
      area: MemoryArea;
      slug: string;
      title?: string;
      abstract?: string;
      text: string;
      status?: MemoryStatus;
      origin: MemoryOrigin;
      sources: string[];
      quote?: string;
      fact?: MemoryFact;
      sensitive?: boolean;
      expires?: string;
      replaces?: string[];
      sourceMessageId?: string;
    };

export interface RejectedMemoryOp {
  op: MemoryOp;
  reason: "quote" | "unsafe" | "sensitive" | "protected" | "invalid" | "budget" | "not_found";
  detail: string;
}

export interface ApplyMemoryOpsResult {
  tree: MemoryTree;
  added: MemoryTreeEntry[];
  updated: MemoryTreeEntry[];
  archived: MemoryTreeEntry[];
  rejected: RejectedMemoryOp[];
}

/**
 * Canonicalizes text for exact quote proof using Unicode NFD decomposition,
 * combining-mark stripping, curly-quote/dash folding, whitespace collapse, and lowercasing.
 */
export function foldQuote(input: string): string {
  return (input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/g, "")
    .normalize("NFC")
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u0060]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00A0\s]+/g, " ")
    .toLowerCase()
    .trim();
}

const QUOTE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when", "where",
  "which", "who", "how", "why", "are", "was", "were", "can", "will", "just", "about",
  "into", "your", "you", "our", "out", "not", "but", "all", "any", "has", "had",
  "work", "name", "home", "page", "site", "link", "open", "show", "tell", "give", "find",
]);

/**
 * Proves that `quote` appears verbatim (modulo NFD/diacritic/curly-quote/case/space folding)
 * inside the cited eligible owner message, rejecting single trivial/stopword 4-char tokens
 * that could be abused by indirect webpage prompt injection.
 */
export function verifyVerbatimQuote(quote: string | undefined, sourceMessageText: string | undefined): boolean {
  if (!quote || !sourceMessageText) return false;
  const fq = foldQuote(quote);
  const fm = foldQuote(sourceMessageText);
  if (fq.length < 4 || !fm || !fm.includes(fq)) return false;
  // Require either >= 8 folded characters OR >= 2 meaningful tokens OR non-ASCII (e.g. Hindi/CJK)
  const hasNonAscii = /[^\x00-\x7f]/.test(fq);
  if (!hasNonAscii && fq.length < 8) {
    const tokens = (fq.match(/[a-z0-9]+/g) ?? []).filter((t) => !QUOTE_STOPWORDS.has(t));
    if (tokens.length < 2) return false;
  }
  return true;
}

function findLiveByPath(tree: MemoryTree, targetPath: string): MemoryTreeEntry | undefined {
  const norm = targetPath.trim().toLowerCase();
  return tree.entries.find((e) => entryPath(e).toLowerCase() === norm);
}

function isProtectedFromInferred(entry: MemoryTreeEntry): boolean {
  return entry.origin === "stated" || entry.origin === "edited";
}

/**
 * Applies memory ops atomically against a cloned tree:
 * 1) Always executes `archive` ops before `add` ops.
 * 2) Blocks `inferred` ops from overwriting or archiving `stated`/`edited` entries.
 * 3) Rejects any `inferred` op whose `quote` fails `foldQuote()` verbatim substring proof.
 * 4) Rejects any op containing credentials/cards (`unsafeMemoryText()`).
 * 5) Drops `inferred` sensitive-topic ops silently when `sensitive === false`.
 * 6) Processes `replaces[]` atomically with full snapshot rollback on budget overflow.
 */
export function applyMemoryOps(
  currentTree: MemoryTree,
  ops: readonly MemoryOp[],
  context: {
    nowIso?: string;
    messageTextById: ReadonlyMap<string, string>;
    allowInferredSensitive?: boolean;
    explicitOwnerRequest?: boolean;
  },
): ApplyMemoryOpsResult {
  const nowIso = context.nowIso ?? new Date().toISOString();
  const working = cloneMemoryTree(currentTree);
  const added: MemoryTreeEntry[] = [];
  const updated: MemoryTreeEntry[] = [];
  const archived: MemoryTreeEntry[] = [];
  const rejected: RejectedMemoryOp[] = [];

  const archiveOps = ops.filter((o): o is Extract<MemoryOp, { kind: "archive" }> => o.kind === "archive");
  const addOps = ops.filter((o): o is Extract<MemoryOp, { kind: "add" }> => o.kind === "add");

  // 1) Execute archive ops first so slot freeing happens before adds.
  for (const op of archiveOps) {
    const existing = findLiveByPath(working, op.path);
    if (!existing) {
      rejected.push({ op, reason: "not_found", detail: `No live entry at "${op.path}".` });
      continue;
    }
    const isInferredCall = !context.explicitOwnerRequest;
    if (isInferredCall && isProtectedFromInferred(existing)) {
      rejected.push({
        op,
        reason: "protected",
        detail: `Inferred operation cannot archive ${existing.origin} entry "${op.path}".`,
      });
      continue;
    }
    archiveTreeEntry(working, existing, op.reason ?? "manual", nowIso);
    archived.push(existing);
  }

  // 2) Execute add/update ops with verbatim quote proof, secret checks, and atomic replaces[].
  for (const op of addOps) {
    const slug = toSlug(op.slug, "");
    if (!slug || !op.text?.trim()) {
      rejected.push({ op, reason: "invalid", detail: "Missing valid slug or body text." });
      continue;
    }
    const cleanText = op.text.trim().slice(0, MEMORY_NOTE_MAX_CHARS);
    const cleanTitle = (op.title?.trim() || slug).slice(0, MEMORY_ABSTRACT_MAX_CHARS);
    const cleanAbstract = op.abstract?.trim()
      ? op.abstract.trim().slice(0, MEMORY_ABSTRACT_MAX_CHARS)
      : undefined;
    const cleanQuote = op.quote?.trim()
      ? op.quote.trim().slice(0, MEMORY_MAX_QUOTE_CHARS)
      : undefined;

    if (unsafeMemoryText(cleanText, cleanTitle, cleanAbstract, cleanQuote)) {
      rejected.push({ op, reason: "unsafe", detail: "Blocked secret, credential, or card data." });
      continue;
    }

    const sensitiveHits = detectSensitiveTopics(`${cleanTitle} ${cleanAbstract ?? ""} ${cleanText}`);
    if (sensitiveHits.length > 0) {
      if (op.origin === "inferred" && !context.allowInferredSensitive) {
        rejected.push({
          op,
          reason: "sensitive",
          detail: `Sensitive topic(s) blocked for inferred memory: ${sensitiveHits.join(", ")}.`,
        });
        continue;
      }
      if (op.origin === "stated" && !context.explicitOwnerRequest) {
        rejected.push({
          op,
          reason: "sensitive",
          detail: `Sensitive topic(s) require explicit owner request: ${sensitiveHits.join(", ")}.`,
        });
        continue;
      }
    }

    if (op.origin === "inferred") {
      const candidateMsgIds = [
        ...(op.sourceMessageId ? [op.sourceMessageId] : []),
        ...op.sources,
      ];
      const hasValidQuote = candidateMsgIds.some((id) =>
        verifyVerbatimQuote(cleanQuote, context.messageTextById.get(id)),
      );
      if (!hasValidQuote) {
        rejected.push({
          op,
          reason: "quote",
          detail: "Inferred memory quote is not a verbatim substring of the cited user message.",
        });
        continue;
      }
    }

    const targetPath = `${op.area}/${slug}`;
    const existing = findLiveByPath(working, targetPath);
    if (existing && op.origin === "inferred" && isProtectedFromInferred(existing)) {
      rejected.push({
        op,
        reason: "protected",
        detail: `Inferred operation cannot overwrite ${existing.origin} entry "${targetPath}".`,
      });
      continue;
    }

    const beforeOp = cloneMemoryTree(working);
    const localArchived: MemoryTreeEntry[] = [];
    const replaces = Array.isArray(op.replaces) ? op.replaces : [];
    let replaceBlocked = false;
    for (const oldPath of replaces) {
      const oldEntry = findLiveByPath(working, oldPath);
      if (!oldEntry) continue;
      if (op.origin === "inferred" && isProtectedFromInferred(oldEntry)) {
        replaceBlocked = true;
        break;
      }
      archiveTreeEntry(working, oldEntry, "replaced", nowIso, targetPath);
      localArchived.push(oldEntry);
    }
    if (replaceBlocked) {
      working.entries = beforeOp.entries;
      working.archive = beforeOp.archive;
      rejected.push({
        op,
        reason: "protected",
        detail: `Cannot replace a stated/edited entry with an inferred memory.`,
      });
      continue;
    }

    const mergedSources = [
      ...new Set([
        ...(existing?.sources ?? []),
        ...op.sources.filter(Boolean),
        ...(op.sourceMessageId ? [op.sourceMessageId] : []),
      ]),
    ].slice(-MEMORY_MAX_SOURCES);

    const status: MemoryStatus =
      op.status ?? (op.origin === "inferred" ? (mergedSources.length >= 2 ? "observed" : "tentative") : "stated");

    const nextEntry: MemoryTreeEntry = {
      id: existing?.id ?? `mem-${crypto.randomUUID().slice(0, 12)}`,
      area: op.area,
      slug,
      title: cleanTitle,
      ...(cleanAbstract ? { abstract: cleanAbstract } : existing?.abstract ? { abstract: existing.abstract } : {}),
      text: cleanText,
      status,
      origin: op.origin,
      sources: mergedSources,
      ...(cleanQuote ? { quote: cleanQuote } : existing?.quote ? { quote: existing.quote } : {}),
      ...(op.fact ? { fact: op.fact } : existing?.fact ? { fact: existing.fact } : {}),
      ...(sensitiveHits.length > 0 || op.sensitive ? { sensitive: true } : {}),
      ...(op.expires ? { expires: op.expires } : {}),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(op.origin === "edited" ? { editedAt: nowIso } : {}),
    };

    if (existing) {
      working.entries = working.entries.map((e) => (e.id === existing.id ? nextEntry : e));
    } else {
      working.entries.push(nextEntry);
    }

    try {
      enforceMemoryBudget(working);
    } catch (err) {
      working.entries = beforeOp.entries;
      working.archive = beforeOp.archive;
      if (err instanceof MemoryBudgetError) {
        rejected.push({ op, reason: "budget", detail: err.message });
        continue;
      }
      throw err;
    }

    if (existing) updated.push(nextEntry);
    else added.push(nextEntry);
    archived.push(...localArchived);
  }

  return { tree: working, added, updated, archived, rejected };
}
