import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

export interface MediaPreprocessRequest {
  filePath: string;
  maxTextChars?: number;
  maxImageBytes?: number;
}

export interface MediaPreprocessResult {
  kind: "pdf" | "image" | "unknown";
  mimeType: string;
  byteLength: number;
  width?: number;
  height?: number;
  pageCount?: number;
  textPreview?: string;
  truncated?: boolean;
  oversized?: boolean;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * Reads JPEG EXIF Orientation tag (0x0112) from APP1 segment if present.
 * Orientation values 5..8 represent 90/270-degree rotations (swapped width/height).
 */
function readJpegExifOrientation(buf: Buffer): number {
  let i = 2;
  while (i + 4 < buf.length && buf[i] === 0xff) {
    const marker = buf[i + 1]!;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) break;
    if (marker === 0xe1 && buf.subarray(i + 4, i + 10).toString("ascii") === "Exif\0\0") {
      const tiffStart = i + 10;
      if (tiffStart + 8 > buf.length) return 1;
      const little = buf.subarray(tiffStart, tiffStart + 2).toString("ascii") === "II";
      const read16 = (off: number) => (little ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
      const read32 = (off: number) => (little ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
      const ifdOffset = read32(tiffStart + 4);
      const ifdPos = tiffStart + ifdOffset;
      if (ifdPos + 2 > buf.length) return 1;
      const entries = read16(ifdPos);
      for (let e = 0; e < entries; e++) {
        const entryPos = ifdPos + 2 + e * 12;
        if (entryPos + 12 > buf.length) break;
        if (read16(entryPos) === 0x0112) {
          return read16(entryPos + 8);
        }
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

/**
 * Inspects image headers (PNG, JPEG + EXIF orientation, GIF, WebP) without decoding full pixel buffers.
 */
export function inspectImageHeader(buf: Buffer): {
  width?: number;
  height?: number;
  mimeType?: string;
  orientation?: number;
} {
  if (buf.length < 16) return {};
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      mimeType: "image/png",
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  // GIF87a / GIF89a
  if (buf.subarray(0, 3).toString("ascii") === "GIF" && buf.length >= 10) {
    return {
      mimeType: "image/gif",
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }
  // WebP (RIFF....WEBP)
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP" &&
    buf.length >= 30
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { mimeType: "image/webp", width: w, height: h };
    }
    return { mimeType: "image/webp" };
  }
  // JPEG SOF0/SOF2 marker scan + EXIF orientation swap
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const orientation = readJpegExifOrientation(buf);
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1]!;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
        const rawH = buf.readUInt16BE(i + 5);
        const rawW = buf.readUInt16BE(i + 7);
        const swapped = orientation >= 5 && orientation <= 8;
        return {
          mimeType: "image/jpeg",
          width: swapped ? rawH : rawW,
          height: swapped ? rawW : rawH,
          orientation,
        };
      }
      i += 2 + len;
    }
    return { mimeType: "image/jpeg", orientation };
  }
  return {};
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length < 2) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  // UTF-16BE BOM (FE FF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.alloc(bytes.length - 2);
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      swapped[i - 2] = bytes[i + 1]!;
      swapped[i - 1] = bytes[i]!;
    }
    return swapped.toString("utf16le");
  }
  return bytes.toString("latin1");
}

function unescapePdfLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function extractTextFromPdfStream(streamText: string): string {
  const parts: string[] = [];
  // Match Tj literal strings: (Hello World) Tj
  const tjRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = tjRe.exec(streamText)) !== null) {
    const cleaned = unescapePdfLiteral(m[1]!).trim();
    if (cleaned) parts.push(cleaned);
  }
  // Match Tj hex strings: <48656C6C6F> Tj
  const hexTjRe = /<([0-9a-fA-F\s]{2,2000})>\s*Tj/g;
  while ((m = hexTjRe.exec(streamText)) !== null) {
    const decoded = decodePdfHexString(m[1]!).trim();
    if (decoded) parts.push(decoded);
  }
  // Match TJ arrays: [(Hello) -20 (World)] TJ or [<48656C6C6F>] TJ
  const tjArrRe = /\[([^\]]{1,4000})\]\s*TJ/g;
  while ((m = tjArrRe.exec(streamText)) !== null) {
    const inner = m[1]!;
    const pieces: string[] = [];
    const tokenRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9a-fA-F\s]{2,2000})>/g;
    let s: RegExpExecArray | null;
    while ((s = tokenRe.exec(inner)) !== null) {
      if (s[1] !== undefined) pieces.push(unescapePdfLiteral(s[1]));
      else if (s[2] !== undefined) pieces.push(decodePdfHexString(s[2]));
    }
    const joined = pieces.join("").trim();
    if (joined) parts.push(joined);
  }
  return parts.join(" ");
}

const MAX_PDF_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_STREAMS = 200;

/**
 * Pure Node PDF text & page-count extractor supporting raw, FlateDecode (zip-bomb-capped
 * at 4 MB/stream), literal, hex, and UTF-16BE BOM strings inside a worker thread.
 */
export function extractPdfTextFromBuffer(
  buf: Buffer,
  maxChars = 20_000,
): { pageCount: number; text: string; truncated: boolean } {
  const latin = buf.toString("latin1");
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = Math.max(1, pageMatches?.length ?? 1);

  const chunks: string[] = [];
  let totalChars = 0;
  let cursor = 0;
  let streamsVisited = 0;

  while (cursor < buf.length && totalChars < maxChars && streamsVisited < MAX_PDF_STREAMS) {
    const streamIdx = buf.indexOf("stream", cursor, "latin1");
    if (streamIdx === -1) break;
    streamsVisited += 1;
    const dictStart = Math.max(0, streamIdx - 400);
    const dictHeader = latin.slice(dictStart, streamIdx);
    const isFlate = /\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(dictHeader);

    let dataStart = streamIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a) dataStart += 1;

    const endIdx = buf.indexOf("endstream", dataStart, "latin1");
    if (endIdx === -1) break;
    cursor = endIdx + 9;

    const rawSlice = buf.subarray(dataStart, endIdx);
    if (rawSlice.length === 0 || rawSlice.length > 2 * 1024 * 1024) continue;

    let decodedText = "";
    if (isFlate) {
      try {
        decodedText = zlib
          .inflateSync(rawSlice, { maxOutputLength: MAX_PDF_INFLATE_BYTES })
          .toString("latin1");
      } catch {
        continue;
      }
    } else {
      decodedText = rawSlice.toString("latin1");
    }

    if (decodedText.includes("Tj") || decodedText.includes("TJ")) {
      const extracted = extractTextFromPdfStream(decodedText);
      if (extracted) {
        chunks.push(extracted);
        totalChars += extracted.length;
      }
    }
  }

  const combined = chunks.join("\n").replace(/\s{2,}/g, " ").trim();
  const truncated = combined.length > maxChars;
  return {
    pageCount,
    text: truncated ? combined.slice(0, maxChars) : combined,
    truncated,
  };
}

export function preprocessMediaFileSync(req: MediaPreprocessRequest): MediaPreprocessResult {
  const maxTextChars = Math.max(500, Math.min(80_000, req.maxTextChars ?? 20_000));
  const maxImageBytes = Math.max(64 * 1024, Math.min(20 * 1024 * 1024, req.maxImageBytes ?? 8 * 1024 * 1024));
  const stat = fs.statSync(req.filePath);
  const ext = path.extname(req.filePath).toLowerCase();

  if (ext === ".pdf") {
    const buf = fs.readFileSync(req.filePath);
    const parsed = extractPdfTextFromBuffer(buf, maxTextChars);
    return {
      kind: "pdf",
      mimeType: "application/pdf",
      byteLength: stat.size,
      pageCount: parsed.pageCount,
      textPreview: parsed.text,
      truncated: parsed.truncated,
    };
  }

  const mime = IMAGE_MIME_BY_EXT[ext];
  if (mime) {
    const fd = fs.openSync(req.filePath, "r");
    try {
      const head = Buffer.alloc(Math.min(stat.size, 65_536));
      fs.readSync(fd, head, 0, head.length, 0);
      const dims = inspectImageHeader(head);
      return {
        kind: "image",
        mimeType: dims.mimeType || mime,
        byteLength: stat.size,
        width: dims.width,
        height: dims.height,
        oversized: stat.size > maxImageBytes,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  return {
    kind: "unknown",
    mimeType: "application/octet-stream",
    byteLength: stat.size,
  };
}

if (!isMainThread && parentPort) {
  try {
    const req = workerData as MediaPreprocessRequest;
    const result = preprocessMediaFileSync(req);
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function preprocessAttachmentInWorker(
  req: MediaPreprocessRequest,
  opts?: { timeoutMs?: number },
): Promise<MediaPreprocessResult> {
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts?.timeoutMs ?? 15_000));
  const compiledWorkerPath = path.join(__dirname, "mediaPreprocessorWorker.js");

  if (!fs.existsSync(compiledWorkerPath)) {
    return await Promise.resolve().then(() => preprocessMediaFileSync(req));
  }

  return await new Promise<MediaPreprocessResult>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(compiledWorkerPath, { workerData: req });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => {});
      reject(new Error(`Media preprocessor worker timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    worker.on("message", (msg: { ok?: boolean; result?: MediaPreprocessResult; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (msg?.ok && msg.result) resolve(msg.result);
      else reject(new Error(msg?.error || "Media preprocessor worker failed."));
    });
    worker.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Media preprocessor worker exited with code ${code}.`));
    });
  });
}
