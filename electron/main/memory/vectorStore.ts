import crypto from "node:crypto";
import type { BrowserSettings } from "../../../shared/types";
import type { VizzardDatabasePort } from "../ports/storage";
import { unsafeMemoryText, type MemoryTreeEntry } from "./memoryTree";

export const LOCAL_EMBED_DIMS = 256;
export const RRF_K = 60;
export const EMBED_REMOTE_TIMEOUT_MS = 1_200;

export interface EmbeddingResult {
  provider: string;
  vector: Float32Array;
}

export interface EmbeddingProvider {
  embed(text: string, signal?: AbortSignal): Promise<EmbeddingResult>;
}

export interface VectorSearchHit {
  id: string;
  score: number;
}

/**
 * Compact semantic concept clusters for zero-dependency offline embeddings.
 * Maps common paraphrases to shared concept tokens so local vector search
 * bridges phrasing gaps (e.g., "coding tool" <-> "editor" <-> "ide") with 0 MB RAM.
 */
const CONCEPT_ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["concept:editor", ["editor", "ide", "neovim", "nvim", "vim", "vscode", "cursor", "emacs", "coding", "code"]],
  ["concept:location", ["city", "live", "living", "home", "address", "location", "based", "town", "bengaluru", "bangalore"]],
  ["concept:identity", ["name", "called", "identity", "who", "student", "developer", "engineer", "founder"]],
  ["concept:language", ["language", "speak", "hindi", "english", "spanish", "reply", "tone", "style"]],
  ["concept:schedule", ["meeting", "calendar", "morning", "daily", "weekly", "brief", "schedule", "routine", "reminder"]],
  ["concept:browser", ["browser", "vizzard", "electron", "chromium", "tab", "tabs", "extension", "sidebar"]],
  ["concept:finance", ["price", "pricing", "cost", "budget", "dollar", "usd", "inr", "invoice", "billing", "subscription"]],
  ["concept:health", ["dentist", "doctor", "clinic", "appointment", "gym", "workout", "diet", "allergy"]],
  ["concept:travel", ["flight", "hotel", "trip", "travel", "airport", "train", "booking", "itinerary"]],
  ["concept:project", ["project", "repo", "repository", "github", "startup", "launch", "roadmap", "build", "app"]],
];

const WORD_TO_CONCEPTS = new Map<string, string[]>();
for (const [concept, words] of CONCEPT_ALIASES) {
  for (const w of words) {
    const arr = WORD_TO_CONCEPTS.get(w) ?? [];
    arr.push(concept);
    WORD_TO_CONCEPTS.set(w, arr);
  }
}

function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function normalizeL2(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    normSq += vec[i]! * vec[i]!;
  }
  if (normSq <= 1e-12) return vec;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = vec[i]! * inv;
  }
  return vec;
}

/**
 * Deterministic, zero-dependency local hybrid feature-hashing embedder.
 * Combines normalized words (2.0x), concept-cluster bridges (2.4x), word bigrams (1.4x),
 * and Unicode character trigrams (0.7x) into a unit-norm Float32 vector in <0.3ms.
 */
export function computeLocalHybridEmbedding(
  text: string,
  dims = LOCAL_EMBED_DIMS,
): Float32Array {
  const vec = new Float32Array(dims);
  const clean = (text || "").normalize("NFKC").toLowerCase().trim();
  if (!clean) return vec;

  const addFeature = (feat: string, weight: number) => {
    const h1 = fnv1a32(feat, 0x811c9dc5);
    const h2 = fnv1a32(feat, 0x9e3779b9);
    const idx = h1 % dims;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] = vec[idx]! + sign * weight;
  };

  const words = clean.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (w.length === 1 && /^[a-z0-9]$/.test(w)) continue;
    addFeature(`w:${w}`, 2.0);
    // Light stem prefix for morphological matching
    if (w.length >= 5) {
      addFeature(`p:${w.slice(0, 4)}`, 1.0);
    }
    const concepts = WORD_TO_CONCEPTS.get(w);
    if (concepts) {
      for (const c of concepts) addFeature(c, 2.4);
    }
    if (i + 1 < words.length) {
      addFeature(`bg:${w}_${words[i + 1]}`, 1.4);
    }
    // Character trigrams for typos, compound terms, and CJK character bigrams
    const hasCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u.test(w);
    if (hasCjk) {
      const chars = [...w];
      for (let j = 0; j < chars.length; j += 1) {
        addFeature(`cjk1:${chars[j]}`, 1.2);
        if (j + 1 < chars.length) {
          addFeature(`cjk2:${chars[j]}${chars[j + 1]}`, 2.0);
        }
      }
    } else {
      const padded = `^${w}$`;
      for (let j = 0; j + 3 <= padded.length; j += 1) {
        addFeature(`tg:${padded.slice(j, j + 3)}`, 0.7);
      }
    }
  }

  return normalizeL2(vec);
}

/**
 * Scalar Int8 quantization: compresses Float32 vectors by 4x (e.g., 256 dims = 256 bytes)
 * with negligible cosine similarity loss (<0.5%).
 */
export function quantizeInt8(vec: Float32Array): { bytes: Uint8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const a = Math.abs(vec[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 1e-12 ? maxAbs / 127 : 1;
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    const q = Math.round(vec[i]! / scale);
    out[i] = Math.max(-127, Math.min(127, q));
  }
  return {
    bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength),
    scale,
  };
}

/**
 * Computes cosine similarity directly between a unit-norm Float32 query vector
 * and a quantized Int8 SQLite BLOB without allocating intermediate arrays.
 */
export function cosineWithInt8Blob(
  queryUnitVec: Float32Array,
  blobBytes: Uint8Array,
  scale: number,
): number {
  const len = Math.min(queryUnitVec.length, blobBytes.byteLength);
  if (len === 0) return 0;
  const int8 = new Int8Array(blobBytes.buffer, blobBytes.byteOffset, len);
  let dot = 0;
  let normSqB = 0;
  for (let i = 0; i < len; i += 1) {
    const b = int8[i]! * scale;
    dot += queryUnitVec[i]! * b;
    normSqB += b * b;
  }
  if (normSqB <= 1e-12) return 0;
  return dot / Math.sqrt(normSqB);
}

/**
 * Reciprocal Rank Fusion (RRF): fuses multiple ranked ID lists (e.g., FTS5 BM25 + Vector Cosine)
 * into a single scale-invariant ranking: score(d) = sum(1 / (k + rank(d))).
 */
export function reciprocalRankFusion(
  rankedLists: ReadonlyArray<readonly string[]>,
  k = RRF_K,
): Array<{ id: string; score: number }> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    const seenInList = new Set<string>();
    let rank = 0;
    for (const id of list) {
      if (!id || seenInList.has(id)) continue;
      seenInList.add(id);
      rank += 1;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank));
    }
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Optional neural embedding provider using the user's already-configured provider
 * (OpenAI, Gemini, or local Ollama), with strict timeout and instant offline fallback
 * to `computeLocalHybridEmbedding`.
 */
export function createAdaptiveEmbeddingProvider(opts: {
  getSettings?: () => BrowserSettings | undefined;
  fetchImpl?: typeof fetch;
  enableRemote?: boolean;
  timeoutMs?: number;
} = {}): EmbeddingProvider {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? EMBED_REMOTE_TIMEOUT_MS;

  return {
    async embed(text: string, signal?: AbortSignal): Promise<EmbeddingResult> {
      const clean = (text || "").trim().slice(0, 4_000);
      const localFallback = (): EmbeddingResult => ({
        provider: "local-hybrid-v1",
        vector: computeLocalHybridEmbedding(clean, LOCAL_EMBED_DIMS),
      });

      if (!clean || !opts.enableRemote || !opts.getSettings || typeof fetchFn !== "function") {
        return localFallback();
      }

      const ai = opts.getSettings()?.ai;
      if (!ai) return localFallback();

      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const combinedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

      try {
        if (ai.provider === "openai" && ai.apiKey?.trim()) {
          const base = (ai.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
          const res = await fetchFn(`${base}/embeddings`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${ai.apiKey.trim()}`,
            },
            body: JSON.stringify({ model: "text-embedding-3-small", input: clean }),
            signal: combinedSig,
          });
          if (res.ok) {
            const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
            const raw = json?.data?.[0]?.embedding;
            if (Array.isArray(raw) && raw.length >= 64) {
              return { provider: "openai:text-embedding-3-small", vector: normalizeL2(new Float32Array(raw)) };
            }
          }
        } else if (ai.provider === "gemini" && ai.apiKey?.trim()) {
          const res = await fetchFn(
            "https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": ai.apiKey.trim(),
              },
              body: JSON.stringify({
                content: { parts: [{ text: clean }] },
              }),
              signal: combinedSig,
            },
          );
          if (res.ok) {
            const json = (await res.json()) as { embedding?: { values?: number[] } };
            const raw = json?.embedding?.values;
            if (Array.isArray(raw) && raw.length >= 64) {
              return { provider: "gemini:text-embedding-004", vector: normalizeL2(new Float32Array(raw)) };
            }
          }
        } else if (ai.provider === "ollama") {
          const base = (ai.baseUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
          const res = await fetchFn(`${base}/api/embeddings`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "nomic-embed-text", prompt: clean }),
            signal: combinedSig,
          });
          if (res.ok) {
            const json = (await res.json()) as { embedding?: number[] };
            const raw = json?.embedding;
            if (Array.isArray(raw) && raw.length >= 64) {
              return { provider: "ollama:nomic-embed-text", vector: normalizeL2(new Float32Array(raw)) };
            }
          }
        }
      } catch {
        // Any timeout, network failure, or abort gracefully falls back to local hybrid embeddings
      }

      return localFallback();
    },
  };
}

interface MemoryVectorRow {
  entryId: string;
  provider: string;
  dims: number;
  scale: number;
  bytes: Uint8Array;
  contentHash: string;
}

/**
 * Part B — Persistent Int8 Vector Store for Owner Memory Notes (`memory_vectors`).
 * Enforces Phase 19's `unsafeMemoryText()` firewall before indexing any note, skips
 * unchanged entries via SHA-256 `content_hash`, and runs fast Int8 cosine search.
 */
export class MemoryVectorStore {
  private readonly database?: VizzardDatabasePort | null;
  private readonly ownerId: string;
  private readonly ephemeral: boolean;
  private readonly embedder: EmbeddingProvider;
  private readonly memoryFallback = new Map<string, MemoryVectorRow>();
  private syncQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    database?: VizzardDatabasePort | null;
    ownerId?: string;
    ephemeral?: boolean;
    embedder?: EmbeddingProvider;
  } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
    this.ephemeral = Boolean(opts.ephemeral);
    this.embedder = opts.embedder ?? createAdaptiveEmbeddingProvider();
  }

  private hasDb(): boolean {
    return !this.ephemeral && Boolean(this.database && !this.database.isClosed());
  }

  private entryTextForEmbed(entry: MemoryTreeEntry): string {
    return [entry.area, entry.slug.replace(/[-_/]+/g, " "), entry.title, entry.abstract ?? "", entry.text]
      .filter(Boolean)
      .join(" | ");
  }

  private hashContent(text: string): string {
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
  }

  private loadExistingMeta(): Map<string, { contentHash: string; provider: string; dims: number }> {
    const map = new Map<string, { contentHash: string; provider: string; dims: number }>();
    if (!this.hasDb()) {
      for (const [id, row] of this.memoryFallback.entries()) {
        map.set(id, { contentHash: row.contentHash, provider: row.provider, dims: row.dims });
      }
      return map;
    }
    const rows = this.database!.primary.all<{
      entry_id: string;
      content_hash: string;
      provider: string;
      dims: number;
    }>(
      `SELECT entry_id, content_hash, provider, dims FROM memory_vectors WHERE owner_id = ?`,
      this.ownerId,
    );
    for (const r of rows) {
      map.set(r.entry_id, { contentHash: r.content_hash, provider: r.provider, dims: r.dims });
    }
    return map;
  }

  async syncEntries(
    entries: readonly MemoryTreeEntry[],
    signal?: AbortSignal,
  ): Promise<{ indexed: number; removed: number; skipped: number }> {
    // Serialize concurrent syncEntries calls so overlapping async commits never write stale vectors
    const run = async (): Promise<{ indexed: number; removed: number; skipped: number }> => {
      if (this.ephemeral) return { indexed: 0, removed: 0, skipped: entries.length };

      const existingMeta = this.loadExistingMeta();
      // Probe active embedder provider/dims once if we have existing rows to detect provider switches
      let activeProvider: string | undefined;
      let activeDims: number | undefined;
      if (existingMeta.size > 0 && entries.length > 0) {
        const probe = await this.embedder.embed("probe", signal);
        activeProvider = probe.provider;
        activeDims = probe.vector.length;
      }

      const keepIds = new Set<string>();
      const toUpsert: MemoryVectorRow[] = [];
      let skipped = 0;

      for (const entry of entries) {
        if (unsafeMemoryText(entry.text, entry.title, entry.abstract)) {
          skipped += 1;
          continue;
        }
        keepIds.add(entry.id);
        const embedText = this.entryTextForEmbed(entry);
        const contentHash = this.hashContent(embedText);
        const prev = existingMeta.get(entry.id);
        if (
          prev &&
          prev.contentHash === contentHash &&
          (!activeProvider || (prev.provider === activeProvider && prev.dims === activeDims))
        ) {
          skipped += 1;
          continue;
        }
        signal?.throwIfAborted();
        const emb = await this.embedder.embed(embedText, signal);
        const q = quantizeInt8(emb.vector);
        toUpsert.push({
          entryId: entry.id,
          provider: emb.provider,
          dims: emb.vector.length,
          scale: q.scale,
          bytes: q.bytes,
          contentHash,
        });
      }

      const toDelete: string[] = [];
      for (const existingId of existingMeta.keys()) {
        if (!keepIds.has(existingId)) toDelete.push(existingId);
      }

      if (!this.hasDb()) {
        for (const id of toDelete) this.memoryFallback.delete(id);
        for (const row of toUpsert) this.memoryFallback.set(row.entryId, row);
        return { indexed: toUpsert.length, removed: toDelete.length, skipped };
      }

      if (toUpsert.length > 0 || toDelete.length > 0) {
        const now = new Date().toISOString();
        this.database!.transactionSync((tx) => {
          for (const id of toDelete) {
            tx.run(
              `DELETE FROM memory_vectors WHERE owner_id = ? AND entry_id = ?`,
              this.ownerId,
              id,
            );
          }
          for (const row of toUpsert) {
            tx.run(
              `INSERT INTO memory_vectors (
                 entry_id, owner_id, provider, dims, scale, vec_blob, content_hash, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(owner_id, entry_id) DO UPDATE SET
                 provider = excluded.provider,
                 dims = excluded.dims,
                 scale = excluded.scale,
                 vec_blob = excluded.vec_blob,
                 content_hash = excluded.content_hash,
                 updated_at = excluded.updated_at`,
              row.entryId,
              this.ownerId,
              row.provider,
              row.dims,
              row.scale,
              row.bytes,
              row.contentHash,
              now,
            );
          }
        });
      }

      return { indexed: toUpsert.length, removed: toDelete.length, skipped };
    };

    const nextPromise = this.syncQueue.then(run, run);
    this.syncQueue = nextPromise.catch(() => {});
    return nextPromise;
  }

  async search(
    query: string,
    opts: { topK?: number; minScore?: number; signal?: AbortSignal } = {},
  ): Promise<VectorSearchHit[]> {
    if (this.ephemeral || !query.trim()) return [];
    const topK = Math.max(1, Math.min(50, opts.topK ?? 12));
    const minScore = opts.minScore ?? 0.18;

    const queryEmb = await this.embedder.embed(query, opts.signal);
    const rows: Array<{ entryId: string; provider: string; dims: number; scale: number; bytes: Uint8Array }> = [];

    if (!this.hasDb()) {
      for (const r of this.memoryFallback.values()) {
        rows.push(r);
      }
    } else {
      const dbRows = this.database!.primary.all<{
        entry_id: string;
        provider: string;
        dims: number;
        scale: number;
        vec_blob: Uint8Array;
      }>(
        `SELECT entry_id, provider, dims, scale, vec_blob FROM memory_vectors WHERE owner_id = ?`,
        this.ownerId,
      );
      for (const r of dbRows) {
        if (!r.vec_blob) continue;
        rows.push({
          entryId: r.entry_id,
          provider: r.provider,
          dims: r.dims,
          scale: r.scale,
          bytes: r.vec_blob instanceof Uint8Array ? r.vec_blob : new Uint8Array(r.vec_blob),
        });
      }
    }

    const scored: VectorSearchHit[] = [];
    for (const row of rows) {
      if (row.dims !== queryEmb.vector.length || row.provider !== queryEmb.provider) continue;
      const sim = cosineWithInt8Blob(queryEmb.vector, row.bytes, row.scale);
      if (sim >= minScore) {
        scored.push({ id: row.entryId, score: sim });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}
