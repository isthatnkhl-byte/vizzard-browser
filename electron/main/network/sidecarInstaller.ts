import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { extractZipBuffer } from "../browser/extensionManager";

export type SidecarKind = "wireproxy" | "tor";

export interface SidecarSpec {
  kind: SidecarKind;
  version: string;
  url: string;
  sha256: string;
  archiveType: "tar.gz" | "zip";
  executableRelativePaths: string[];
}

interface BinaryAttestationRecord {
  version: string;
  archiveSha256: string;
  files: Record<string, string>; // relative path -> sha256 hex
  installedAt: number;
}

const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 250 * 1024 * 1024;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

export const SIDECAR_MANIFEST: Partial<Record<`${NodeJS.Platform}-${string}:${SidecarKind}`, SidecarSpec>> = {
  "win32-x64:wireproxy": {
    kind: "wireproxy",
    version: "1.1.3",
    url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_windows_amd64.tar.gz",
    sha256: "bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f",
    archiveType: "tar.gz",
    executableRelativePaths: ["wireproxy.exe"],
  },
  "linux-x64:wireproxy": {
    kind: "wireproxy",
    version: "1.1.3",
    url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_amd64.tar.gz",
    sha256: "e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c",
    archiveType: "tar.gz",
    executableRelativePaths: ["wireproxy"],
  },
  "darwin-arm64:wireproxy": {
    kind: "wireproxy",
    version: "1.1.3",
    url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_darwin_arm64.tar.gz",
    sha256: "28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5",
    archiveType: "tar.gz",
    executableRelativePaths: ["wireproxy"],
  },
  "win32-x64:tor": {
    kind: "tor",
    version: "16.0.3",
    url: "https://dist.torproject.org/torbrowser/16.0.3/tor-expert-bundle-windows-x86_64-16.0.3.tar.gz",
    sha256: "b70cabe2b93b5b1fd144466e42afaabe7a1a470228912657b3b5776e9cb7a9f1",
    archiveType: "tar.gz",
    executableRelativePaths: ["tor/tor.exe", "tor.exe"],
  },
};

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
}

export function verifySha256(buf: Buffer, expectedHex: string): boolean {
  const actual = sha256Hex(buf);
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected) || actual.length !== normalizedExpected.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(normalizedExpected, "utf8"));
}

function assertSafeRelativeEntryPath(entryPathRaw: string, resolvedDest: string): string {
  const cleanRel = entryPathRaw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!cleanRel || cleanRel.startsWith("/") || /^[A-Za-z]:/.test(cleanRel) || /[\x00-\x1f\x7f]/.test(cleanRel)) {
    throw new Error(`Unsafe TAR entry path blocked: ${entryPathRaw}`);
  }
  const segments = cleanRel.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new Error(`Unsafe TAR path segment blocked: ${entryPathRaw}`);
    }
  }

  const outPath = path.resolve(resolvedDest, cleanRel);
  const destPrefix = resolvedDest.endsWith(path.sep) ? resolvedDest : `${resolvedDest}${path.sep}`;
  const outCmp = process.platform === "win32" ? outPath.toLowerCase() : outPath;
  const prefixCmp = process.platform === "win32" ? destPrefix.toLowerCase() : destPrefix;
  if (!outCmp.startsWith(prefixCmp)) {
    throw new Error(`Path traversal attempt blocked in TAR entry: ${entryPathRaw}`);
  }
  return outPath;
}

/**
 * Pure-Node USTAR `.tar.gz` extractor enforcing strict path-traversal, symlink/hardlink,
 * device-node, reserved DOS filename, and bomb size checks.
 */
export function extractTarGzBuffer(tarGzBuf: Buffer, destDir: string): void {
  const tarBuf = zlib.gunzipSync(tarGzBuf, { maxOutputLength: MAX_EXTRACTED_BYTES });
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  let offset = 0;
  let totalExtracted = 0;
  let totalEntries = 0;
  let nextLongName: string | null = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    if (header.every((b) => b === 0)) break;

    totalEntries += 1;
    if (totalEntries > 10000) {
      throw new Error("TAR archive exceeds maximum safe entry count.");
    }

    const rawName = readTarString(header.subarray(0, 100));
    const rawPrefix = readTarString(header.subarray(345, 500));
    const sizeOctal = readTarString(header.subarray(124, 136)).trim();
    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] || 0);

    if (!Number.isFinite(size) || size < 0 || offset + size > tarBuf.length) {
      throw new Error("Corrupt TAR archive entry.");
    }

    const paddedBlocks = Math.ceil(size / 512) * 512;
    const payload = tarBuf.subarray(offset, offset + size);
    offset += paddedBlocks;

    // Reject symlinks ('2'), hardlinks ('1'), char/block devs ('3'/'4'), FIFOs ('6')
    if (typeFlag === "1" || typeFlag === "2" || typeFlag === "3" || typeFlag === "4" || typeFlag === "6") {
      throw new Error(`Forbidden TAR entry type '${typeFlag}' blocked for security: ${rawName}`);
    }

    if (typeFlag === "L") {
      nextLongName = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const entryPathRaw = nextLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextLongName = null;

    if (!entryPathRaw || typeFlag === "g" || typeFlag === "x") continue;

    if (typeFlag === "5" || entryPathRaw.endsWith("/")) {
      const dirOut = assertSafeRelativeEntryPath(entryPathRaw, resolvedDest);
      fs.mkdirSync(dirOut, { recursive: true });
      continue;
    }

    if (typeFlag === "0" || typeFlag === "\0") {
      const outPath = assertSafeRelativeEntryPath(entryPathRaw, resolvedDest);
      totalExtracted += size;
      if (totalExtracted > MAX_EXTRACTED_BYTES) {
        throw new Error("TAR archive exceeds maximum uncompressed size limit.");
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, payload, { mode: 0o755 });
    }
  }
}

function readTarString(buf: Buffer): string {
  const zeroIdx = buf.indexOf(0);
  const slice = zeroIdx >= 0 ? buf.subarray(0, zeroIdx) : buf;
  return slice.toString("utf8");
}

export class SidecarInstaller {
  private readonly tunnelsDir: string;
  private readonly fetchFn: typeof fetch;
  private readonly platformArchKey: `${NodeJS.Platform}-${string}`;
  private readonly inflightInstalls = new Map<SidecarKind, Promise<string>>();

  constructor(opts: {
    tunnelsDir: string;
    fetchFn?: typeof fetch;
    platformArchKey?: `${NodeJS.Platform}-${string}`;
  }) {
    this.tunnelsDir = opts.tunnelsDir;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.platformArchKey = opts.platformArchKey ?? `${process.platform}-${process.arch}`;
  }

  getSpec(kind: SidecarKind): SidecarSpec | null {
    return SIDECAR_MANIFEST[`${this.platformArchKey}:${kind}`] ?? null;
  }

  private getAttestationPath(engineRoot: string): string {
    return path.join(engineRoot, "vizzard-attestation.json");
  }

  private verifyAttestedBinary(
    engineRoot: string,
    relPath: string,
    fullPath: string,
    spec: SidecarSpec,
  ): boolean {
    const attPath = this.getAttestationPath(engineRoot);
    try {
      const attStat = fs.lstatSync(attPath);
      if (!attStat.isFile() || attStat.isSymbolicLink()) return false;
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      const att = JSON.parse(fs.readFileSync(attPath, "utf8")) as BinaryAttestationRecord;
      if (att.version !== spec.version || att.archiveSha256 !== spec.sha256) return false;
      if (!att.files || Object.keys(att.files).length === 0) return false;
      const normKey = (p: string) => p.replace(/\\/g, "/");
      const normalizedFiles = new Map<string, string>();
      for (const [k, v] of Object.entries(att.files)) {
        normalizedFiles.set(normKey(k), v);
      }
      const expected = normalizedFiles.get(normKey(relPath));
      if (!expected) return false;
      const resolvedRoot = path.resolve(engineRoot);
      for (const [entryRel, entryHash] of normalizedFiles.entries()) {
        const entryFull = path.resolve(engineRoot, entryRel);
        if (!entryFull.startsWith(resolvedRoot + path.sep)) return false;
        const entryStat = fs.lstatSync(entryFull);
        if (!entryStat.isFile() || entryStat.isSymbolicLink()) return false;
        if (!verifySha256(fs.readFileSync(entryFull), entryHash)) return false;
      }
      // Reject any unlisted executable/DLL dropped into engineRoot (prevents DLL sideloading).
      const checkUnlisted = (dir: string): boolean => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) return false;
          if (entry.isDirectory()) {
            if (!checkUnlisted(full)) return false;
          } else if (entry.isFile() && /\.(?:exe|dll|so|dylib)$/i.test(entry.name)) {
            const rel = normKey(path.relative(engineRoot, full));
            const matches =
              process.platform === "win32"
                ? [...normalizedFiles.keys()].some((k) => k.toLowerCase() === rel.toLowerCase())
                : normalizedFiles.has(rel);
            if (!matches) return false;
          }
        }
        return true;
      };
      return checkUnlisted(engineRoot);
    } catch {
      return false;
    }
  }

  findInstalledBinary(kind: SidecarKind): string | null {
    const spec = this.getSpec(kind);
    const engineRoot = spec
      ? path.join(this.tunnelsDir, `${kind}-${spec.version}`)
      : path.join(this.tunnelsDir, kind);

    if (spec) {
      for (const rel of spec.executableRelativePaths) {
        const candidate = path.join(engineRoot, rel);
        if (fs.existsSync(candidate)) {
          if (!this.verifyAttestedBinary(engineRoot, rel, candidate, spec)) {
            throw new Error(
              `Tampered or corrupted ${kind} binary detected at ${candidate} (attestation mismatch).`,
            );
          }
          return candidate;
        }
      }
    }

    if (process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS === "1") {
      const exeName = process.platform === "win32" ? `${kind}.exe` : kind;
      const directCandidate = path.join(this.tunnelsDir, kind, exeName);
      if (fs.existsSync(directCandidate)) return directCandidate;

      const pathEnv = process.env.PATH || "";
      for (const dir of pathEnv.split(path.delimiter)) {
        if (!dir) continue;
        const p = path.join(dir, exeName);
        try {
          if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
        } catch {
          // Ignore inaccessible PATH entry
        }
      }
    }
    return null;
  }

  /**
   * Locates an attested sidecar binary or downloads + SHA-256 verifies + extracts it on demand.
   * Coalesces concurrent install calls to prevent staging races.
   */
  async ensureBinary(kind: SidecarKind): Promise<string> {
    const existing = this.findInstalledBinary(kind);
    if (existing) return existing;

    const inflight = this.inflightInstalls.get(kind);
    if (inflight) return await inflight;

    const promise = this.performInstall(kind).finally(() => {
      this.inflightInstalls.delete(kind);
    });
    this.inflightInstalls.set(kind, promise);
    return await promise;
  }

  private async performInstall(kind: SidecarKind): Promise<string> {
    const spec = this.getSpec(kind);
    if (!spec) {
      throw new Error(
        `Automatic ${kind} download is not configured for ${this.platformArchKey}. Place ${kind} in ${this.tunnelsDir} or install it on PATH.`,
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(spec.url);
    } catch {
      throw new Error(`Invalid sidecar URL for ${kind}.`);
    }
    if (parsedUrl.protocol !== "https:") {
      throw new Error(`Refusing insecure non-HTTPS sidecar download URL: ${spec.url}`);
    }

    let currentUrl = spec.url;
    let res: Response | null = null;
    for (let hop = 0; hop <= 5; hop += 1) {
      let hopUrl: URL;
      try {
        hopUrl = new URL(currentUrl);
      } catch {
        throw new Error(`Invalid sidecar URL for ${kind}.`);
      }
      if (hopUrl.protocol !== "https:") {
        throw new Error(`Refusing insecure non-HTTPS sidecar download URL: ${currentUrl}`);
      }
      const hopRes = await this.fetchFn(currentUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(60000),
      });
      if (hopRes.status >= 300 && hopRes.status < 400) {
        const loc = hopRes.headers.get("location");
        await hopRes.body?.cancel().catch(() => {});
        if (!loc || hop === 5) {
          throw new Error(`Sidecar download redirected too many times for ${kind}.`);
        }
        currentUrl = new URL(loc, hopUrl).href;
        continue;
      }
      res = hopRes;
      break;
    }
    if (!res || !res.ok) {
      throw new Error(`Failed to download ${kind} (${res?.status ?? 0} ${res?.statusText ?? ""}).`);
    }
    const contentLength = Number(res.headers.get("content-length") || "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Sidecar download exceeds safe maximum size (${contentLength} bytes).`);
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(`Sidecar download exceeds safe maximum size (${totalBytes} bytes).`);
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
    }
    const buf = Buffer.concat(chunks, totalBytes);
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Sidecar download exceeds safe maximum size (${buf.length} bytes).`);
    }
    if (!verifySha256(buf, spec.sha256)) {
      throw new Error(`SHA-256 checksum mismatch for ${kind} v${spec.version}; aborting installation.`);
    }

    const installDir = path.join(this.tunnelsDir, `${kind}-${spec.version}`);
    const stagingDir = `${installDir}.staging-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      if (spec.archiveType === "zip") {
        extractZipBuffer(buf, stagingDir);
      } else {
        extractTarGzBuffer(buf, stagingDir);
      }

      // Record SHA-256 attestation of extracted executables AND sibling DLLs/transports (e.g. lyrebird.exe)
      const normKey = (p: string) => p.replace(/\\/g, "/");
      const attestedFiles: Record<string, string> = {};
      for (const rel of spec.executableRelativePaths) {
        const stagedExe = path.join(stagingDir, rel);
        if (fs.existsSync(stagedExe)) {
          attestedFiles[normKey(rel)] = sha256Hex(fs.readFileSync(stagedExe));
        }
      }
      const walkAttest = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walkAttest(full);
          else if (entry.isFile() && /\.(?:exe|dll|so|dylib)$/i.test(entry.name)) {
            const rel = normKey(path.relative(stagingDir, full));
            if (!attestedFiles[rel]) {
              attestedFiles[rel] = sha256Hex(fs.readFileSync(full));
            }
          }
        }
      };
      walkAttest(stagingDir);
      if (Object.keys(attestedFiles).length === 0) {
        throw new Error(`${kind} binary not found after extracting verified archive.`);
      }
      const attestation: BinaryAttestationRecord = {
        version: spec.version,
        archiveSha256: spec.sha256,
        files: attestedFiles,
        installedAt: Date.now(),
      };
      fs.writeFileSync(
        this.getAttestationPath(stagingDir),
        JSON.stringify(attestation, null, 2),
        { encoding: "utf8", mode: 0o600 },
      );

      fs.mkdirSync(path.dirname(installDir), { recursive: true });
      const backupDir = `${installDir}.bak-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const hadExisting = fs.existsSync(installDir);
      if (hadExisting) fs.renameSync(installDir, backupDir);
      try {
        fs.renameSync(stagingDir, installDir);
        if (hadExisting) fs.rmSync(backupDir, { recursive: true, force: true });
      } catch (swapErr) {
        if (hadExisting && !fs.existsSync(installDir) && fs.existsSync(backupDir)) {
          fs.renameSync(backupDir, installDir);
        }
        throw swapErr;
      }
    } catch (err) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }

    const resolved = this.findInstalledBinary(kind);
    if (!resolved) {
      throw new Error(`${kind} binary not found after promoting verified install.`);
    }
    return resolved;
  }
}
