import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertPublicAgentUrl, type AddressResolver } from "../network/ssrfGuard";
import {
  parseCsvText,
  parseDocxBuffer,
  parsePptxBuffer,
  parseXlsxBuffer,
  type ParsedDocxBlock,
  type ParsedSheetTabView,
  type ParsedSlideView,
} from "./officeFormats";

export type ReaderDocKind =
  | "markdown"
  | "docx"
  | "pptx"
  | "sheet"
  | "json"
  | "text";

export interface ReaderDocumentPayload {
  source: string;
  fileName: string;
  ext: string;
  kind: ReaderDocKind;
  sizeBytes: number;
  isLocalWritable: boolean;
  resolvedLocalPath?: string;
  textContent?: string;
  slides?: ParsedSlideView[];
  docxBlocks?: ParsedDocxBlock[];
  sheets?: ParsedSheetTabView[];
}

export interface ReaderRecentEntry {
  source: string;
  fileName: string;
  kind: ReaderDocKind;
  lastOpenedAt: number;
}

export const ALL_READER_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".docx",
  ".pptx",
  ".xlsx",
  ".csv",
  ".tsv",
  ".json",
  ".txt",
  ".log",
  ".yaml",
  ".yml",
]);

export const AUTO_OPEN_READER_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".docx",
  ".pptx",
  ".xlsx",
  ".csv",
]);

const MAX_READER_BYTES = 50 * 1024 * 1024;

export function getReaderExtension(target: string): string {
  const clean = (target || "").trim();
  if (!clean) return "";
  try {
    if (/^(https?|file):/i.test(clean)) {
      const parsed = new URL(clean);
      return path.extname(decodeURIComponent(parsed.pathname)).toLowerCase();
    }
  } catch {
    // Fallback
  }
  return path.extname(clean.split(/[?#]/)[0]).toLowerCase();
}

export function isReaderSupportedDocument(
  target: string,
  opts?: { remoteOnlyRich?: boolean },
): boolean {
  const clean = (target || "").trim();
  if (!clean || clean.toLowerCase().startsWith("vizzard://")) return false;
  const ext = getReaderExtension(clean);
  if (!ext) return false;
  if (opts?.remoteOnlyRich && /^https?:/i.test(clean)) {
    return AUTO_OPEN_READER_EXTENSIONS.has(ext);
  }
  return ALL_READER_EXTENSIONS.has(ext);
}

export function buildReaderUrl(target: string): string {
  return `vizzard://reader?file=${encodeURIComponent(target)}`;
}

export function extractReaderFileFromUrl(readerUrl: string): string | null {
  try {
    const qIdx = readerUrl.indexOf("?");
    if (qIdx === -1) return null;
    const params = new URLSearchParams(readerUrl.slice(qIdx + 1));
    const file = params.get("file");
    return file && file.trim() ? file.trim() : null;
  } catch {
    return null;
  }
}

export function detectReaderKind(ext: string): ReaderDocKind {
  switch (ext.toLowerCase()) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return "markdown";
    case ".docx":
      return "docx";
    case ".pptx":
      return "pptx";
    case ".xlsx":
    case ".csv":
    case ".tsv":
      return "sheet";
    case ".json":
      return "json";
    default:
      return "text";
  }
}

function resolveLocalPath(rawSource: string): string {
  if (rawSource.replace(/\\/g, "/").startsWith("//")) {
    throw new Error("Network UNC/SMB paths are blocked in File Reader.");
  }
  if (/^file:\/\//i.test(rawSource)) {
    const u = new URL(rawSource);
    if (u.hostname && u.hostname.toLowerCase() !== "localhost") {
      throw new Error("Remote file:// hosts (UNC/SMB) are blocked in File Reader.");
    }
    u.search = "";
    u.hash = "";
    const resolved = fileURLToPath(u.href);
    if (resolved.replace(/\\/g, "/").startsWith("//")) {
      throw new Error("Network UNC/SMB paths are blocked in File Reader.");
    }
    return resolved;
  }
  const resolved = path.resolve(rawSource);
  if (resolved.replace(/\\/g, "/").startsWith("//")) {
    throw new Error("Network UNC/SMB paths are blocked in File Reader.");
  }
  return resolved;
}

async function readReaderStreamBounded(res: Response, maxBytes: number): Promise<Buffer> {
  const declaredLen = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error("File exceeds 50 MB Reader limit.");
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) throw new Error("File exceeds 50 MB Reader limit.");
    return Buffer.from(arr);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("File exceeds 50 MB Reader limit.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function loadReaderDocument(
  sourceInput: string,
  opts?: { sessionFetch?: typeof fetch; vpnActive?: boolean; resolver?: AddressResolver },
): Promise<ReaderDocumentPayload> {
  const rawSource = (sourceInput || "").trim();
  if (!rawSource) {
    throw new Error("No file path or URL provided.");
  }

  let buf: Buffer;
  let fileName: string;
  let ext: string;
  let resolvedLocalPath: string | undefined;

  if (/^https?:\/\//i.test(rawSource)) {
    const fetcher = opts?.sessionFetch ?? fetch;
    let currentUrl = rawSource;
    let res: Response | null = null;
    for (let hop = 0; hop <= 5; hop += 1) {
      const guard = await assertPublicAgentUrl(currentUrl, {
        vpnActive: opts?.vpnActive,
        resolver: opts?.resolver,
      });
      if (!guard.ok) {
        throw new Error(`Blocked unsafe Reader URL: ${guard.reason}`);
      }
      const candidate = await fetcher(guard.url.href, {
        redirect: "manual",
        credentials: opts?.sessionFetch && hop === 0 ? "include" : "omit",
        signal: AbortSignal.timeout(30_000),
      } as RequestInit);
      if (candidate.status >= 300 && candidate.status < 400) {
        const loc = candidate.headers.get("location");
        await candidate.body?.cancel().catch(() => {});
        if (!loc || hop === 5) {
          throw new Error(!loc ? "File redirect missing Location header." : "File exceeded 5 redirect hops.");
        }
        currentUrl = new URL(loc, guard.url.href).href;
        continue;
      }
      res = candidate;
      break;
    }
    if (!res || !res.ok) {
      await res?.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch file (HTTP ${res?.status ?? 0}).`);
    }
    buf = await readReaderStreamBounded(res, MAX_READER_BYTES);
    const parsedUrl = new URL(currentUrl);
    fileName = path.basename(decodeURIComponent(parsedUrl.pathname)) || "document";
    ext = path.extname(fileName).toLowerCase();
    if (!ext) {
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("spreadsheetml")) ext = ".xlsx";
      else if (ct.includes("presentationml")) ext = ".pptx";
      else if (ct.includes("wordprocessingml")) ext = ".docx";
      else if (ct.includes("markdown")) ext = ".md";
      else if (ct.includes("csv")) ext = ".csv";
      else if (ct.includes("json")) ext = ".json";
      else ext = ".txt";
    }
  } else {
    const localPath = resolveLocalPath(rawSource);
    let realTarget: string;
    try {
      const stat = fs.lstatSync(localPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Target must be a regular non-symlink file: ${localPath}`);
      }
      realTarget = fs.realpathSync(localPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`File not found: ${localPath}`);
      }
      throw err;
    }
    const cmpA = process.platform === "win32" ? path.resolve(localPath).toLowerCase() : path.resolve(localPath);
    const cmpB = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    if (cmpA !== cmpB) {
      throw new Error(`Refusing to open file through a symlinked or junction directory: ${localPath}`);
    }
    const stat = fs.lstatSync(realTarget);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Target must be a regular non-symlink file: ${localPath}`);
    }
    if (stat.size > MAX_READER_BYTES) {
      throw new Error("File exceeds 50 MB Reader limit.");
    }
    buf = fs.readFileSync(realTarget);
    fileName = path.basename(realTarget);
    ext = path.extname(realTarget).toLowerCase();
    resolvedLocalPath = realTarget;
  }

  const kind = detectReaderKind(ext);
  const base: ReaderDocumentPayload = {
    source: rawSource,
    fileName,
    ext,
    kind,
    sizeBytes: buf.length,
    isLocalWritable:
      Boolean(resolvedLocalPath) &&
      (kind === "markdown" ||
        kind === "text" ||
        kind === "json" ||
        kind === "docx" ||
        kind === "pptx" ||
        kind === "sheet"),
    ...(resolvedLocalPath ? { resolvedLocalPath } : {}),
  };

  if (kind === "pptx") {
    const parsed = parsePptxBuffer(buf);
    return { ...base, slides: parsed.slides, textContent: parsed.textContent };
  }
  if (kind === "docx") {
    const parsed = parseDocxBuffer(buf);
    return { ...base, docxBlocks: parsed.blocks, textContent: parsed.textContent };
  }
  if (kind === "sheet") {
    if (ext === ".xlsx") {
      const parsed = parseXlsxBuffer(buf);
      return { ...base, sheets: parsed.sheets, textContent: parsed.textContent };
    }
    const textContent = buf.toString("utf8");
    const delim: "," | "\t" = ext === ".tsv" ? "\t" : ",";
    const rows = parseCsvText(textContent, delim);
    return {
      ...base,
      textContent,
      sheets: [{ name: fileName, rows }],
    };
  }

  return {
    ...base,
    textContent: buf.toString("utf8"),
  };
}

export class FileReaderRecentStore {
  private readonly filePath: string;
  private records = new Map<string, ReaderRecentEntry>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "file-reader-recent.json");
    this.load();
  }

  private normalizeKey(source: string): string {
    return (source || "").trim().toLowerCase();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as ReaderRecentEntry[];
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (item?.source) this.records.set(this.normalizeKey(item.source), item);
        }
      }
    } catch {
      // Ignore corrupt recent index
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const list = [...this.records.values()]
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
        .slice(0, 40);
      fs.writeFileSync(this.filePath, JSON.stringify(list, null, 2), "utf8");
    } catch {
      // Non-fatal
    }
  }

  touch(entry: ReaderRecentEntry): void {
    this.records.set(this.normalizeKey(entry.source), entry);
    this.save();
  }

  listRecent(limit = 18): ReaderRecentEntry[] {
    return [...this.records.values()]
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, limit);
  }
}
