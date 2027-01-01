import crypto from "node:crypto";
import {
  computeLocalHybridEmbedding,
  cosineWithInt8Blob,
  LOCAL_EMBED_DIMS,
  quantizeInt8,
  reciprocalRankFusion,
} from "../memory/vectorStore";
import { redactSecretText } from "../security/redaction";

export const SESSION_RAG_CHUNK_CHARS = 900;
export const SESSION_RAG_OVERLAP_CHARS = 120;
export const SESSION_RAG_MAX_CHUNKS_PER_SESSION = 240;
export const SESSION_RAG_MAX_SESSIONS = 16;

export interface SessionRagChunk {
  id: string;
  docId: string;
  source: string;
  url?: string;
  heading?: string;
  chunkIndex: number;
  text: string;
  tokens: Set<string>;
  vecBytes: Uint8Array;
  vecScale: number;
}

export interface SessionRagSearchHit {
  docId: string;
  source: string;
  url?: string;
  heading?: string;
  chunkIndex: number;
  score: number;
  text: string;
}

function tokenizeForLexical(text: string): string[] {
  const clean = (text || "").normalize("NFKC").toLowerCase();
  const matches = clean.match(/[\p{L}\p{M}\p{N}_]{2,}/gu);
  return matches ?? [];
}

/**
 * Splits large webpages, PDFs, or spilled tool outputs into overlapping paragraph/heading
 * chunks (~900 chars, 120-char overlap) without cutting mid-word.
 */
export function chunkDocumentText(
  rawText: string,
  opts: { maxChars?: number; overlapChars?: number } = {},
): Array<{ heading?: string; text: string }> {
  const maxChars = Math.max(200, opts.maxChars ?? SESSION_RAG_CHUNK_CHARS);
  const overlap = Math.min(Math.floor(maxChars / 3), Math.max(0, opts.overlapChars ?? SESSION_RAG_OVERLAP_CHARS));
  const normalized = (rawText || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: Array<{ heading?: string; text: string }> = [];
  let currentHeading: string | undefined;
  let buffer = "";

  const flush = () => {
    const trimmed = buffer.trim();
    if (!trimmed) return;
    chunks.push({
      ...(currentHeading ? { heading: currentHeading } : {}),
      text: trimmed,
    });
    if (overlap > 0 && trimmed.length > overlap) {
      buffer = trimmed.slice(-overlap);
    } else {
      buffer = "";
    }
  };

  for (const para of paragraphs) {
    const headingMatch = /^(?:#{1,6}\s+(.+)|([A-Z][^\n]{2,80}):\s*)$/.exec(para);
    if (headingMatch && para.length <= 120 && !para.includes("\n")) {
      if (buffer.trim().length > 0) flush();
      currentHeading = (headingMatch[1] || headingMatch[2] || para).trim().slice(0, 100);
      buffer = para;
      continue;
    }

    if (para.length > maxChars) {
      if (buffer.trim().length > 0) flush();
      let pos = 0;
      while (pos < para.length) {
        let end = Math.min(para.length, pos + maxChars);
        if (end < para.length) {
          const lastBreak = Math.max(
            para.lastIndexOf(". ", end),
            para.lastIndexOf("\n", end),
            para.lastIndexOf(" ", end),
          );
          if (lastBreak > pos + Math.floor(maxChars * 0.55)) {
            end = lastBreak + 1;
          }
        }
        const slice = para.slice(pos, end).trim();
        if (slice) {
          chunks.push({
            ...(pos === 0 && currentHeading ? { heading: currentHeading } : {}),
            text: slice,
          });
        }
        if (end >= para.length) break;
        pos = Math.max(pos + 1, end - overlap);
      }
      buffer = "";
      continue;
    }

    if (buffer.length + para.length + 2 > maxChars && buffer.trim().length > overlap) {
      flush();
    }
    buffer = buffer ? `${buffer}\n\n${para}` : para;
  }

  if (buffer.trim().length > 0 && (chunks.length === 0 || buffer.trim().length > overlap)) {
    chunks.push({
      ...(currentHeading ? { heading: currentHeading } : {}),
      text: buffer.trim(),
    });
  }

  return chunks;
}

/**
 * Part B — Ephemeral Per-Session Page & Document RAG Store.
 * Strictly isolated from long-term owner memory (never persists untrusted web content to SQLite).
 * Indexes oversized tool outputs / webpages / PDFs into Int8-quantized + lexical chunks so the
 * agent retrieves only top-K relevant paragraphs (~500 tokens) instead of carrying 40k+ chars.
 */
export class SessionRagStore {
  private readonly sessions = new Map<string, SessionRagChunk[]>();
  private readonly getSecrets?: () => Iterable<string>;

  constructor(opts: { getSecrets?: () => Iterable<string> } = {}) {
    this.getSecrets = opts.getSecrets;
  }

  private evictOldSessionsIfNeeded(): void {
    while (this.sessions.size > SESSION_RAG_MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.sessions.delete(oldestKey);
    }
  }

  ingest(input: {
    sessionId: string;
    source: string;
    text: string;
    url?: string;
    docId?: string;
  }): { docId: string; chunkCount: number; storedChunkCount: number; totalSessionChunks: number } {
    const liveSecrets = this.getSecrets ? [...this.getSecrets()] : [];
    const safeText = redactSecretText(input.text || "", liveSecrets, {
      includeAssignments: true,
      includeQueryParams: true,
    });
    const rawChunks = chunkDocumentText(safeText);
    const docId =
      input.docId?.trim() ||
      `doc_${crypto.createHash("sha256").update(`${input.source}:${safeText}`).digest("hex").slice(0, 12)}`;

    let bucket = this.sessions.get(input.sessionId);
    if (!bucket) {
      bucket = [];
      this.sessions.set(input.sessionId, bucket);
      this.evictOldSessionsIfNeeded();
    } else {
      // Refresh LRU recency on active session
      this.sessions.delete(input.sessionId);
      this.sessions.set(input.sessionId, bucket);
      // Replace any prior chunks with the same docId
      for (let i = bucket.length - 1; i >= 0; i -= 1) {
        if (bucket[i]!.docId === docId) bucket.splice(i, 1);
      }
    }

    const cappedChunks =
      rawChunks.length > SESSION_RAG_MAX_CHUNKS_PER_SESSION
        ? rawChunks.slice(0, SESSION_RAG_MAX_CHUNKS_PER_SESSION)
        : rawChunks;

    for (let idx = 0; idx < cappedChunks.length; idx += 1) {
      const piece = cappedChunks[idx]!;
      const embedInput = piece.heading && !piece.text.startsWith("#") ? `${piece.heading}\n${piece.text}` : piece.text;
      const vec = computeLocalHybridEmbedding(embedInput, LOCAL_EMBED_DIMS);
      const q = quantizeInt8(vec);
      bucket.push({
        id: `${docId}#${idx}`,
        docId,
        source: input.source,
        ...(input.url ? { url: input.url } : {}),
        ...(piece.heading ? { heading: piece.heading } : {}),
        chunkIndex: idx,
        text: piece.text,
        tokens: new Set(tokenizeForLexical(piece.text)),
        vecBytes: q.bytes,
        vecScale: q.scale,
      });
    }

    // Keep per-session chunk count bounded (FIFO eviction of oldest prior docs/chunks)
    if (bucket.length > SESSION_RAG_MAX_CHUNKS_PER_SESSION) {
      bucket.splice(0, bucket.length - SESSION_RAG_MAX_CHUNKS_PER_SESSION);
    }

    const storedChunkCount = bucket.filter((c) => c.docId === docId).length;
    return {
      docId,
      chunkCount: rawChunks.length,
      storedChunkCount,
      totalSessionChunks: bucket.length,
    };
  }

  hasSessionDocs(sessionId: string): boolean {
    const bucket = this.sessions.get(sessionId);
    return Boolean(bucket && bucket.length > 0);
  }

  search(
    sessionId: string,
    query: string,
    opts: { topK?: number; docId?: string; source?: string } = {},
  ): SessionRagSearchHit[] {
    const bucket = this.sessions.get(sessionId);
    if (!bucket || bucket.length === 0 || !query.trim()) return [];
    // Refresh LRU recency on active session
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, bucket);
    const topK = Math.max(1, Math.min(12, opts.topK ?? 5));

    const candidates = bucket.filter(
      (c) =>
        (!opts.docId || c.docId === opts.docId) &&
        (!opts.source || c.source.toLowerCase() === opts.source.toLowerCase()),
    );
    if (candidates.length === 0) return [];

    // 1. Lexical IDF-weighted scoring
    const qTokens = [...new Set(tokenizeForLexical(query))];
    const docFreq = new Map<string, number>();
    for (const tok of qTokens) {
      let df = 0;
      for (const c of candidates) {
        if (c.tokens.has(tok)) df += 1;
      }
      docFreq.set(tok, df);
    }
    const totalN = candidates.length;
    const lexicalScored: Array<{ id: string; score: number }> = [];
    for (const c of candidates) {
      let score = 0;
      for (const tok of qTokens) {
        if (c.tokens.has(tok)) {
          const df = docFreq.get(tok) ?? 1;
          score += Math.log(1 + (totalN + 1) / (df + 0.5));
        }
      }
      if (score > 0) lexicalScored.push({ id: c.id, score });
    }
    lexicalScored.sort((a, b) => b.score - a.score);

    // 2. Vector Int8 cosine scoring
    const qVec = computeLocalHybridEmbedding(query, LOCAL_EMBED_DIMS);
    const vecScored: Array<{ id: string; score: number }> = [];
    for (const c of candidates) {
      const sim = cosineWithInt8Blob(qVec, c.vecBytes, c.vecScale);
      if (sim > 0.05) vecScored.push({ id: c.id, score: sim });
    }
    vecScored.sort((a, b) => b.score - a.score);

    // 3. Fuse via Reciprocal Rank Fusion (RRF)
    const fused = reciprocalRankFusion([
      lexicalScored.slice(0, 30).map((x) => x.id),
      vecScored.slice(0, 30).map((x) => x.id),
    ]);

    const byId = new Map(candidates.map((c) => [c.id, c]));
    return fused.slice(0, topK).map((f) => {
      const chunk = byId.get(f.id)!;
      return {
        docId: chunk.docId,
        source: chunk.source,
        ...(chunk.url ? { url: chunk.url } : {}),
        ...(chunk.heading ? { heading: chunk.heading } : {}),
        chunkIndex: chunk.chunkIndex,
        score: Number(f.score.toFixed(5)),
        text: chunk.text,
      };
    });
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clearAll(): void {
    this.sessions.clear();
  }
}
