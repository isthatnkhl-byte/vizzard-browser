import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  MAX_ARTIFACT_BYTES,
  objectKey,
  objectLimit,
  type ArtifactStorePort,
  type StoredArtifact,
} from "../ports/artifacts";
import type { VizzardDatabasePort } from "../ports/storage";

export const DEFAULT_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_FILENAME_UTF8_BYTES = 218;

export const DEFAULT_ALLOWED_ARTIFACT_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "text/csv",
  "text/markdown",
  "text/html",
  "text/plain",
  "application/json",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/mpeg",
]);

const VALID_ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export interface ArtifactStoreOptions {
  dataDir: string;
  database?: VizzardDatabasePort;
  ownerId?: string;
  maxBytes?: number;
  allowedMimeTypes?: Set<string>;
  now?: () => number;
}

export interface StoreArtifactOptions {
  id?: string;
  threadId?: string | null;
  title?: string;
  sourcePath?: string;
  artifactType?: string;
  expiresAt?: string | null;
  deduplicate?: boolean;
}

export interface ArtifactByteRangeResult {
  status: 200 | 206;
  start: number;
  end: number;
  totalSize: number;
  contentRange: string;
  headers: Record<string, string>;
  meta: StoredArtifact;
  bytes: Buffer;
}

export interface ArtifactSweepResult {
  removed: number;
  orphans: number;
  failed: number;
}

interface DiskArtifactMeta extends StoredArtifact {
  storedFileName: string;
  threadId?: string | null;
  title?: string;
  sourcePath?: string;
  artifactType?: string;
  expiresAt?: string | null;
  deletingAt?: string | null;
}

export class ArtifactRangeError extends Error {
  readonly statusCode = 416;
  constructor(message: string) {
    super(message);
    this.name = "ArtifactRangeError";
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function validateArtifactId(id: string): string {
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Artifact validation failed: invalid artifact identifier");
  }
  const normalized = id.startsWith("artifacts/")
    ? objectKey(id).slice("artifacts/".length)
    : id;
  if (!VALID_ARTIFACT_ID_RE.test(normalized) || normalized.includes("..")) {
    throw new Error("Artifact validation failed: invalid artifact identifier");
  }
  return normalized;
}

function truncateUtf8Filename(name: string, maxBytes = MAX_FILENAME_UTF8_BYTES): string {
  const encoder = new TextEncoder();
  if (encoder.encode(name).byteLength <= maxBytes) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  let budget = maxBytes - encoder.encode(ext).byteLength;
  let stem = "";
  for (const ch of name.slice(0, name.length - ext.length)) {
    const chLen = encoder.encode(ch).byteLength;
    if (budget - chLen < 0) break;
    budget -= chLen;
    stem += ch;
  }
  return `${stem || "artifact"}${ext}`;
}

export function validateArtifactName(name: string): string {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("Artifact validation failed: name must be a non-empty string");
  }
  if (
    CONTROL_CHAR_RE.test(name) ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes(":")
  ) {
    throw new Error(
      "Artifact validation failed: path traversal or forbidden character in artifact name",
    );
  }
  return truncateUtf8Filename(name.trim());
}

export function extractHtmlTitle(bytes: Uint8Array): string {
  const sample = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 8192))).toString(
    "utf8",
  );
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(sample);
  if (!match) return "";
  return match[1].replace(/\s+/g, " ").trim().slice(0, 200);
}

export function buildArtifactResponseHeaders(
  meta: Pick<StoredArtifact, "name" | "mimeType" | "size">,
): Record<string, string> {
  const inline =
    /^(image\/(png|jpeg|webp)|audio\/(mpeg|wav|ogg|flac)|application\/pdf)$/.test(
      meta.mimeType,
    );
  return {
    "Content-Type": meta.mimeType,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
}

export function resolveContainedPath(rootDir: string, ...segments: string[]): string {
  for (const seg of segments) {
    if (
      seg.includes("\0") ||
      seg.includes("..") ||
      seg.includes("/") ||
      seg.includes("\\") ||
      path.isAbsolute(seg)
    ) {
      throw new Error(
        "Artifact validation failed: path traversal detected in storage path",
      );
    }
  }
  const normalizedRoot = normalizePathForCompare(rootDir);
  const candidate = path.resolve(rootDir, ...segments);
  const normalizedCandidate = normalizePathForCompare(candidate);
  const prefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  if (!normalizedCandidate.startsWith(prefix)) {
    throw new Error("Artifact validation failed: resolved path escaped artifact root");
  }
  return candidate;
}

function startsWithBytes(buf: Uint8Array, sig: number[], offset = 0): boolean {
  if (buf.byteLength < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function isDangerousBinaryExecutable(buf: Uint8Array): boolean {
  // Windows PE ("MZ")
  if (startsWithBytes(buf, [0x4d, 0x5a])) return true;
  // ELF
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return true;
  // Mach-O 32/64 & fat binary
  if (
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWithBytes(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xcf, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return true;
  }
  return false;
}

function detectBinaryMagicMime(bytes: Uint8Array): string | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  // WEBP: RIFF....WEBP
  if (
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46], 0) &&
    startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  // WAV: RIFF....WAVE
  if (
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46], 0) &&
    startsWithBytes(bytes, [0x57, 0x41, 0x56, 0x45], 8)
  ) {
    return "audio/wav";
  }
  // OGG: OggS
  if (startsWithBytes(bytes, [0x4f, 0x67, 0x67, 0x53])) {
    return "audio/ogg";
  }
  // FLAC: fLaC
  if (startsWithBytes(bytes, [0x66, 0x4c, 0x61, 0x43])) {
    return "audio/flac";
  }
  // MP3: ID3 tag or MPEG sync frame
  if (
    startsWithBytes(bytes, [0x49, 0x44, 0x33]) ||
    (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return "audio/mpeg";
  }
  // PDF: %PDF-
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return "application/pdf";
  }
  return null;
}

function looksLikeText(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i];
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      return false;
    }
  }
  return true;
}

function detectTextSubMime(bytes: Uint8Array, fileName?: string): string | null {
  if (!looksLikeText(bytes)) return null;
  const sample = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 4096)))
    .toString("utf8")
    .trimStart();
  const lowerSample = sample.toLowerCase();
  const ext = fileName ? path.extname(fileName).toLowerCase() : "";

  if (
    lowerSample.startsWith("<!doctype html") ||
    lowerSample.startsWith("<html") ||
    lowerSample.startsWith("<head") ||
    lowerSample.startsWith("<body") ||
    ext === ".html" ||
    ext === ".htm"
  ) {
    return "text/html";
  }
  if (ext === ".csv") {
    return "text/csv";
  }
  if (ext === ".md" || ext === ".markdown") {
    return "text/markdown";
  }
  if (ext === ".json" || sample.startsWith("{") || sample.startsWith("[")) {
    try {
      JSON.parse(Buffer.from(bytes).toString("utf8"));
      return "application/json";
    } catch {
      // Fall through if full buffer is not valid JSON
    }
  }
  if (/^#{1,6}\s+\S/m.test(sample) || /```/.test(sample)) {
    return "text/markdown";
  }
  if (sample.includes(",") && sample.includes("\n")) {
    const lines = sample.split(/\r?\n/).slice(0, 3).filter(Boolean);
    if (lines.length >= 2) {
      const counts = lines.map((line) => line.split(",").length);
      if (counts[0] >= 2 && counts.every((c) => c === counts[0])) {
        return "text/csv";
      }
    }
  }
  return "text/plain";
}

const STRICT_BINARY_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/mpeg",
]);

/**
 * Validates and resolves artifact MIME type using magic-byte inspection
 * to block binary spoofing and executable uploads.
 */
export function inspectArtifactMime(
  bytes: Uint8Array,
  declaredMime: string,
  fileName?: string,
  allowedMimeTypes: Set<string> = DEFAULT_ALLOWED_ARTIFACT_MIMES,
): string {
  const normalizedDeclared = declaredMime.split(";")[0].trim().toLowerCase();

  if (isDangerousBinaryExecutable(bytes)) {
    throw new Error(
      "MIME validation failed: executable binary signatures are not permitted",
    );
  }

  const binaryDetected = detectBinaryMagicMime(bytes);
  if (binaryDetected) {
    if (
      normalizedDeclared &&
      normalizedDeclared !== "application/octet-stream" &&
      normalizedDeclared !== binaryDetected
    ) {
      throw new Error(
        `MIME validation failed: declared ${normalizedDeclared} mismatches detected ${binaryDetected}`,
      );
    }
    if (!allowedMimeTypes.has(binaryDetected)) {
      throw new Error(`MIME validation failed: unsupported type ${binaryDetected}`);
    }
    return binaryDetected;
  }

  if (STRICT_BINARY_MIMES.has(normalizedDeclared)) {
    throw new Error(
      `MIME validation failed: bytes do not match declared ${normalizedDeclared} magic signature`,
    );
  }

  if (!looksLikeText(bytes)) {
    throw new Error(
      "MIME validation failed: unrecognized binary payload is not permitted",
    );
  }

  const textDetected = detectTextSubMime(bytes, fileName) ?? "text/plain";
  const resolved =
    !normalizedDeclared || normalizedDeclared === "application/octet-stream"
      ? textDetected
      : normalizedDeclared;

  if (!allowedMimeTypes.has(resolved)) {
    throw new Error(`MIME validation failed: unsupported MIME type ${resolved}`);
  }
  return resolved;
}

function parseByteRangeHeader(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    throw new ArtifactRangeError("Malformed Range header");
  }
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    throw new ArtifactRangeError("Empty Range bounds");
  }
  if (totalSize === 0) {
    throw new ArtifactRangeError("Cannot satisfy byte range on empty artifact");
  }

  if (!rawStart) {
    const suffixLen = Number(rawEnd);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
      throw new ArtifactRangeError("Invalid suffix Range length");
    }
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    throw new ArtifactRangeError("Requested Range not satisfiable");
  }
  return { start, end };
}

function readRegularFileExact(
  filePath: string,
  expectedSize?: number,
  range?: { start: number; end: number },
): Buffer {
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error("Artifact read failed: target is not a regular file");
  }

  const flags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("Artifact read failed: file descriptor is not a regular file");
    }
    if (expectedSize !== undefined && stat.size !== expectedSize) {
      throw new Error("Artifact integrity check failed: file size mismatch");
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : stat.size - 1;
    if (stat.size === 0 && !range) {
      return Buffer.alloc(0);
    }
    const length = Math.max(0, end - start + 1);
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = fs.readSync(fd, buf, offset, length - offset, start + offset);
      if (bytesRead <= 0) {
        throw new Error("Artifact read failed: unexpected EOF");
      }
      offset += bytesRead;
    }
    if (!range && fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, stat.size) > 0) {
      throw new Error("Artifact integrity check failed: concurrent trailing write detected");
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

export interface ArtifactService extends ArtifactStorePort {
  store(
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    options?: StoreArtifactOptions,
  ): Promise<StoredArtifact>;
  storeVersion(
    id: string,
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    options?: Omit<StoreArtifactOptions, "id">,
  ): Promise<StoredArtifact>;
  storeUpload(
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    ttlMs?: number,
  ): Promise<StoredArtifact>;
  renewUploads(ids: string[], ttlMs?: number): Promise<StoredArtifact[]>;
  retainArtifacts(ids: string[]): Promise<number>;
  sweep(options?: { nowMs?: number; orphanMaxAgeMs?: number }): Promise<ArtifactSweepResult>;
  listVersions(id: string): Promise<StoredArtifact[]>;
  readRange(
    id: string,
    options?: {
      version?: number;
      start?: number;
      end?: number;
      rangeHeader?: string;
    },
  ): Promise<ArtifactByteRangeResult | null>;
}

export function createArtifactService(options: ArtifactStoreOptions): ArtifactService {
  const maxBytes = objectLimit(options.maxBytes ?? MAX_ARTIFACT_BYTES);
  const allowedMimes = options.allowedMimeTypes ?? DEFAULT_ALLOWED_ARTIFACT_MIMES;
  const ownerId = options.ownerId ?? "owner-local";
  const now = options.now ?? (() => Date.now());
  const artifactsRoot = path.resolve(options.dataDir, "artifacts");
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });

  const resolveExistingVersionNumbers = (id: string): number[] => {
    const itemDir = resolveContainedPath(artifactsRoot, id);
    if (!fs.existsSync(itemDir)) return [];
    const entries = fs.readdirSync(itemDir, { withFileTypes: true });
    const versions: number[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const m = /^v(\d+)$/.exec(entry.name);
      if (m) {
        versions.push(Number(m[1]));
      }
    }
    versions.sort((a, b) => a - b);
    return versions;
  };

  const readVersionMeta = (id: string, version: number): DiskArtifactMeta | null => {
    const versionDir = resolveContainedPath(artifactsRoot, id, `v${version}`);
    const metaPath = resolveContainedPath(versionDir, "meta.json");
    if (!fs.existsSync(metaPath)) return null;
    try {
      const raw = readRegularFileExact(metaPath).toString("utf8");
      return JSON.parse(raw) as DiskArtifactMeta;
    } catch {
      return null;
    }
  };

  const writeVersionMeta = (meta: DiskArtifactMeta): void => {
    const versionDir = resolveContainedPath(artifactsRoot, meta.id, `v${meta.version}`);
    const metaPath = resolveContainedPath(versionDir, "meta.json");
    const tmpMetaPath = `${metaPath}.tmp.${process.pid}.${now()}`;
    fs.writeFileSync(tmpMetaPath, JSON.stringify(meta, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpMetaPath, metaPath);
  };

  const isExpiredOrDeleting = (meta: DiskArtifactMeta, referenceMs = now()): boolean => {
    if (meta.deletingAt) return true;
    if (meta.expiresAt) {
      const expMs = Date.parse(meta.expiresAt);
      if (Number.isFinite(expMs) && expMs <= referenceMs) return true;
    }
    return false;
  };

  const persistSqliteRecord = (
    meta: DiskArtifactMeta,
    payloadPath: string,
  ): void => {
    if (!options.database) return;
    const rowId = meta.version === 1 ? meta.id : `${meta.id}:v${meta.version}`;
    options.database.primary.run(
      `INSERT OR REPLACE INTO artifacts (
        id, owner_id, thread_id, name, mime_type, size, storage_path,
        expires_at, deleting_at, artifact_group_id, artifact_version, artifact_title,
        source_path, artifact_type, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rowId,
      ownerId,
      meta.threadId ?? null,
      meta.name,
      meta.mimeType,
      meta.size,
      payloadPath,
      meta.expiresAt ?? null,
      meta.deletingAt ?? null,
      meta.id,
      meta.version,
      meta.title ?? meta.name,
      meta.sourcePath ?? null,
      meta.artifactType ?? "file",
      meta.createdAt,
    );
  };

  const toPublicMeta = (meta: DiskArtifactMeta): StoredArtifact => ({
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    size: meta.size,
    version: meta.version,
    sha256: meta.sha256,
    createdAt: meta.createdAt,
  });

  const store = async (
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    storeOpts?: StoreArtifactOptions,
  ): Promise<StoredArtifact> => {
    const safeName = validateArtifactName(name);
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("Artifact validation failed: payload must be a Uint8Array");
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `Artifact validation failed: payload size ${bytes.byteLength} exceeds max ${maxBytes} bytes`,
      );
    }

    const resolvedMime = inspectArtifactMime(bytes, mimeType, safeName, allowedMimes);
    const id = storeOpts?.id ? validateArtifactId(storeOpts.id) : crypto.randomUUID();
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");

    const existingVersions = resolveExistingVersionNumbers(id);
    if (existingVersions.length > 0 && storeOpts?.deduplicate !== false) {
      const latestVersionNum = existingVersions[existingVersions.length - 1];
      const latestMeta = readVersionMeta(id, latestVersionNum);
      if (
        latestMeta &&
        !isExpiredOrDeleting(latestMeta) &&
        latestMeta.size === buf.byteLength &&
        latestMeta.sha256 === sha256 &&
        latestMeta.mimeType === resolvedMime
      ) {
        return toPublicMeta(latestMeta);
      }
    }

    const nextVersion =
      existingVersions.length > 0
        ? existingVersions[existingVersions.length - 1] + 1
        : 1;

    const itemDir = resolveContainedPath(artifactsRoot, id);
    const versionDir = resolveContainedPath(itemDir, `v${nextVersion}`);
    fs.mkdirSync(versionDir, { recursive: true, mode: 0o700 });

    const realRoot = fs.realpathSync(artifactsRoot);
    const realVersionDir = fs.realpathSync(versionDir);
    if (
      !normalizePathForCompare(realVersionDir).startsWith(
        normalizePathForCompare(realRoot) + path.sep,
      )
    ) {
      throw new Error("Artifact validation failed: realpath symlink escape detected");
    }

    const storedFileName = "payload";
    const payloadPath = resolveContainedPath(versionDir, storedFileName);
    const derivedTitle =
      storeOpts?.title ??
      ((resolvedMime === "text/html" ? extractHtmlTitle(buf) : "") || safeName);

    const diskMeta: DiskArtifactMeta = {
      id,
      name: safeName,
      mimeType: resolvedMime,
      size: buf.byteLength,
      version: nextVersion,
      sha256,
      createdAt: new Date(now()).toISOString(),
      storedFileName,
      threadId: storeOpts?.threadId ?? null,
      title: derivedTitle,
      sourcePath: storeOpts?.sourcePath,
      artifactType: storeOpts?.artifactType,
      expiresAt: storeOpts?.expiresAt ?? null,
      deletingAt: null,
    };

    const tmpPayloadPath = `${payloadPath}.tmp.${process.pid}.${now()}`;
    fs.writeFileSync(tmpPayloadPath, buf, { mode: 0o600 });
    fs.renameSync(tmpPayloadPath, payloadPath);
    writeVersionMeta(diskMeta);

    persistSqliteRecord(diskMeta, payloadPath);
    return toPublicMeta(diskMeta);
  };

  const storeVersion = async (
    id: string,
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    storeOpts?: Omit<StoreArtifactOptions, "id">,
  ): Promise<StoredArtifact> => {
    return await store(name, mimeType, bytes, { ...storeOpts, id });
  };

  const storeUpload = async (
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    ttlMs = DEFAULT_UPLOAD_TTL_MS,
  ): Promise<StoredArtifact> => {
    const expiresAt = new Date(now() + Math.max(1, ttlMs)).toISOString();
    return await store(name, mimeType, bytes, { expiresAt, artifactType: "upload" });
  };

  const resolveVersionForRead = (
    id: string,
    version?: number,
    allowExpired = false,
  ): { meta: DiskArtifactMeta; payloadPath: string } | null => {
    const safeId = validateArtifactId(id);
    const versions = resolveExistingVersionNumbers(safeId);
    if (versions.length === 0) return null;
    const targetVersion =
      version !== undefined ? version : versions[versions.length - 1];
    if (!Number.isInteger(targetVersion) || targetVersion < 1) {
      return null;
    }
    const meta = readVersionMeta(safeId, targetVersion);
    if (!meta) return null;
    if (!allowExpired && isExpiredOrDeleting(meta)) return null;
    const versionDir = resolveContainedPath(artifactsRoot, safeId, `v${targetVersion}`);
    const payloadPath = resolveContainedPath(versionDir, meta.storedFileName);
    if (!fs.existsSync(payloadPath)) return null;
    return { meta, payloadPath };
  };

  const read = async (
    id: string,
    version?: number,
  ): Promise<{ meta: StoredArtifact; bytes: Buffer } | null> => {
    const found = resolveVersionForRead(id, version);
    if (!found) return null;

    const bytes = readRegularFileExact(found.payloadPath, found.meta.size);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (digest !== found.meta.sha256) {
      throw new Error("Artifact integrity check failed: SHA-256 checksum mismatch");
    }
    return {
      meta: toPublicMeta(found.meta),
      bytes,
    };
  };

  const readRange = async (
    id: string,
    rangeOpts?: {
      version?: number;
      start?: number;
      end?: number;
      rangeHeader?: string;
    },
  ): Promise<ArtifactByteRangeResult | null> => {
    const found = resolveVersionForRead(id, rangeOpts?.version);
    if (!found) return null;

    const totalSize = found.meta.size;
    let start = 0;
    let end = Math.max(0, totalSize - 1);
    let isPartial = false;

    if (rangeOpts?.rangeHeader) {
      const parsed = parseByteRangeHeader(rangeOpts.rangeHeader, totalSize);
      start = parsed.start;
      end = parsed.end;
      isPartial = true;
    } else if (rangeOpts?.start !== undefined || rangeOpts?.end !== undefined) {
      if (totalSize === 0) {
        throw new ArtifactRangeError("Cannot satisfy byte range on empty artifact");
      }
      start = rangeOpts.start ?? 0;
      end = Math.min(totalSize - 1, rangeOpts.end ?? totalSize - 1);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= totalSize ||
        end < start
      ) {
        throw new ArtifactRangeError("Requested Range not satisfiable");
      }
      isPartial = true;
    }

    const bytes =
      totalSize === 0
        ? Buffer.alloc(0)
        : readRegularFileExact(found.payloadPath, totalSize, { start, end });

    const publicMeta = toPublicMeta(found.meta);
    const contentRange =
      totalSize === 0 ? "bytes */0" : `bytes ${start}-${end}/${totalSize}`;
    const baseHeaders = buildArtifactResponseHeaders(publicMeta);

    return {
      status: isPartial ? 206 : 200,
      start,
      end,
      totalSize,
      contentRange,
      headers: {
        ...baseHeaders,
        ...(isPartial ? { "Content-Range": contentRange } : {}),
        "Content-Length": String(bytes.byteLength),
      },
      meta: publicMeta,
      bytes,
    };
  };

  const renewUploads = async (
    ids: string[],
    ttlMs = DEFAULT_UPLOAD_TTL_MS,
  ): Promise<StoredArtifact[]> => {
    const unique = [...new Set(ids.slice(0, 100))];
    const renewed: StoredArtifact[] = [];
    const nextExpiry = new Date(now() + Math.max(1, ttlMs)).toISOString();

    for (const rawId of unique) {
      let verified: { meta: StoredArtifact; bytes: Buffer } | null;
      try {
        verified = await read(rawId);
      } catch {
        continue;
      }
      if (!verified) continue;
      const diskMeta = readVersionMeta(verified.meta.id, verified.meta.version);
      if (!diskMeta || !diskMeta.expiresAt || diskMeta.deletingAt) continue;
      diskMeta.expiresAt = nextExpiry;
      writeVersionMeta(diskMeta);
      const versionDir = resolveContainedPath(artifactsRoot, diskMeta.id, `v${diskMeta.version}`);
      persistSqliteRecord(diskMeta, resolveContainedPath(versionDir, diskMeta.storedFileName));
      renewed.push(toPublicMeta(diskMeta));
    }
    return renewed;
  };

  const retainArtifacts = async (ids: string[]): Promise<number> => {
    const unique = [...new Set(ids)];
    let retainedCount = 0;
    for (const rawId of unique) {
      const found = resolveVersionForRead(rawId);
      if (!found) continue;
      if (found.meta.expiresAt !== null) {
        found.meta.expiresAt = null;
        writeVersionMeta(found.meta);
        persistSqliteRecord(found.meta, found.payloadPath);
      }
      retainedCount += 1;
    }
    return retainedCount;
  };

  const listVersions = async (id: string): Promise<StoredArtifact[]> => {
    const safeId = validateArtifactId(id);
    const versions = resolveExistingVersionNumbers(safeId);
    const out: StoredArtifact[] = [];
    for (const v of versions) {
      const meta = readVersionMeta(safeId, v);
      if (meta && !isExpiredOrDeleting(meta)) {
        out.push(toPublicMeta(meta));
      }
    }
    return out;
  };

  const list = async (
    listOpts?: { limit?: number; before?: string },
  ): Promise<StoredArtifact[]> => {
    if (!fs.existsSync(artifactsRoot)) return [];
    const entries = fs.readdirSync(artifactsRoot, { withFileTypes: true });
    const latestItems: StoredArtifact[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const safeId = validateArtifactId(entry.name);
        const versions = resolveExistingVersionNumbers(safeId);
        for (let idx = versions.length - 1; idx >= 0; idx -= 1) {
          const meta = readVersionMeta(safeId, versions[idx]);
          if (meta && !isExpiredOrDeleting(meta)) {
            latestItems.push(toPublicMeta(meta));
            break;
          }
        }
      } catch {
        // Ignore stray invalid directories
      }
    }

    latestItems.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const filtered = listOpts?.before
      ? latestItems.filter((item) => item.createdAt < listOpts.before!)
      : latestItems;
    const limit = listOpts?.limit ?? 100;
    return filtered.slice(0, Math.max(0, limit));
  };

  const del = async (id: string): Promise<boolean> => {
    const safeId = validateArtifactId(id);
    const itemDir = resolveContainedPath(artifactsRoot, safeId);
    if (!fs.existsSync(itemDir)) return false;

    const deletingAt = new Date(now()).toISOString();
    if (options.database) {
      options.database.primary.run(
        `UPDATE artifacts SET deleting_at = ? WHERE owner_id = ? AND (id = ? OR artifact_group_id = ?) AND deleting_at IS NULL`,
        deletingAt,
        ownerId,
        safeId,
        safeId,
      );
    }

    fs.rmSync(itemDir, { recursive: true, force: true });

    if (options.database) {
      options.database.primary.run(
        `DELETE FROM artifacts WHERE owner_id = ? AND (id = ? OR artifact_group_id = ?)`,
        ownerId,
        safeId,
        safeId,
      );
    }
    return true;
  };

  const sweep = async (
    sweepOpts?: { nowMs?: number; orphanMaxAgeMs?: number },
  ): Promise<ArtifactSweepResult> => {
    const counts: ArtifactSweepResult = { removed: 0, orphans: 0, failed: 0 };
    if (!fs.existsSync(artifactsRoot)) return counts;

    const referenceNow = sweepOpts?.nowMs ?? now();
    const orphanAge = sweepOpts?.orphanMaxAgeMs ?? DEFAULT_UPLOAD_TTL_MS;
    const entries = fs.readdirSync(artifactsRoot, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const safeId = validateArtifactId(entry.name);
        const versions = resolveExistingVersionNumbers(safeId);
        if (versions.length === 0) {
          const itemDir = resolveContainedPath(artifactsRoot, safeId);
          const stat = fs.lstatSync(itemDir);
          if (stat.mtimeMs <= referenceNow - orphanAge) {
            fs.rmSync(itemDir, { recursive: true, force: true });
            counts.orphans += 1;
          }
          continue;
        }
        const allExpired = versions.every((v) => {
          const meta = readVersionMeta(safeId, v);
          return !meta || isExpiredOrDeleting(meta, referenceNow);
        });
        if (allExpired) {
          if (await del(safeId)) {
            counts.removed += 1;
          }
        }
      } catch {
        counts.failed += 1;
      }
    }
    return counts;
  };

  return {
    store,
    storeVersion,
    storeUpload,
    renewUploads,
    retainArtifacts,
    sweep,
    read,
    readRange,
    list,
    listVersions,
    delete: del,
    close() {
      // Filesystem + database lifecycle owned externally
    },
  };
}
