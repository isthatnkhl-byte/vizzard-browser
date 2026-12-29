import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { UpdateState } from "../../../shared/types";

export const UPDATE_REPO_OWNER = "isthatnkhl-byte";
export const UPDATE_REPO_NAME = "vizzard-browser";
export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;
export const LATEST_RELEASE_PAGE_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;

export interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

export interface GitHubReleasePayload {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^v/i, "")
    .split(/[-+]/)[0];
  const parts = cleaned.split(".");
  const major = Number.parseInt(parts[0] || "0", 10);
  const minor = Number.parseInt(parts[1] || "0", 10);
  const patch = Number.parseInt(parts[2] || "0", 10);
  return [
    Number.isFinite(major) && major >= 0 ? major : 0,
    Number.isFinite(minor) && minor >= 0 ? minor : 0,
    Number.isFinite(patch) && patch >= 0 ? patch : 0,
  ];
}

export function normalizeVersionLabel(raw: string): string {
  const [maj, min, pat] = parseSemverTuple(raw);
  return `${maj}.${min}.${pat}`;
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const [cMaj, cMin, cPat] = parseSemverTuple(candidate);
  const [curMaj, curMin, curPat] = parseSemverTuple(current);
  if (cMaj !== curMaj) return cMaj > curMaj;
  if (cMin !== curMin) return cMin > curMin;
  return cPat > curPat;
}

const SAFE_RELEASE_ASSET_RE = /^Vizzard[-A-Za-z0-9._]*\.(zip|exe)$/i;

export function sanitizeReleaseAssetName(rawName: string): string | null {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0") || trimmed.includes(":")) {
    return null;
  }
  const base = path.basename(trimmed);
  if (base !== trimmed || !SAFE_RELEASE_ASSET_RE.test(base)) {
    return null;
  }
  return base;
}

export function selectReleaseAsset(
  assets?: GitHubReleaseAsset[],
): { name: string; url: string; size?: number } | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const preferredZip = assets.find(
    (a) =>
      typeof a.name === "string" &&
      sanitizeReleaseAssetName(a.name)?.toLowerCase() === "vizzard-win32-x64.zip" &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (preferredZip) {
    return {
      name: sanitizeReleaseAssetName(preferredZip.name!)!,
      url: preferredZip.browser_download_url!,
      size: typeof preferredZip.size === "number" ? preferredZip.size : undefined,
    };
  }
  const anyZip = assets.find(
    (a) =>
      typeof a.name === "string" &&
      sanitizeReleaseAssetName(a.name)?.toLowerCase().endsWith(".zip") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (anyZip) {
    return {
      name: sanitizeReleaseAssetName(anyZip.name!)!,
      url: anyZip.browser_download_url!,
      size: typeof anyZip.size === "number" ? anyZip.size : undefined,
    };
  }
  const setupExe = assets.find(
    (a) =>
      typeof a.name === "string" &&
      sanitizeReleaseAssetName(a.name)?.toLowerCase().endsWith(".exe") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (setupExe) {
    return {
      name: sanitizeReleaseAssetName(setupExe.name!)!,
      url: setupExe.browser_download_url!,
      size: typeof setupExe.size === "number" ? setupExe.size : undefined,
    };
  }
  return null;
}

export function selectReleaseSetupAsset(
  assets?: GitHubReleaseAsset[],
): { name: string; url: string; size?: number } | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const setupExe = assets.find(
    (a) =>
      typeof a.name === "string" &&
      sanitizeReleaseAssetName(a.name)?.toLowerCase().endsWith(".exe") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (!setupExe) return null;
  return {
    name: sanitizeReleaseAssetName(setupExe.name!)!,
    url: setupExe.browser_download_url!,
    size: typeof setupExe.size === "number" ? setupExe.size : undefined,
  };
}

export function resolveExtractedAppRoot(extractDir: string): string | null {
  if (!fs.existsSync(extractDir)) return null;
  if (fs.existsSync(path.join(extractDir, "Vizzard.exe"))) {
    return extractDir;
  }
  try {
    for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const sub = path.join(extractDir, entry.name);
      if (fs.existsSync(path.join(sub, "Vizzard.exe"))) {
        return sub;
      }
    }
  } catch {
    // Ignore unreadable extraction directory
  }
  return null;
}

const TRUSTED_UPDATER_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "codeload.github.com",
]);

const MAX_UPDATER_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function getSystemPowerShellPath(): string {
  if (process.platform !== "win32") return "powershell.exe";
  return path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function getMinimalPowerShellEnv(extraEnv?: Record<string, string>): Record<string, string | undefined> {
  return {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    ...(extraEnv ?? {}),
  };
}

export function assertTrustedUpdaterUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`Blocked insecure updater URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Blocked updater URL with embedded credentials.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`Blocked non-standard updater port: ${parsed.port}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!TRUSTED_UPDATER_HOSTS.has(host)) {
    throw new Error(`Blocked untrusted updater host: ${host}`);
  }
  return parsed;
}

function fetchJsonWithRedirects<T>(
  url: string,
  userAgent: string,
  maxRedirects = 5,
): Promise<T> {
  assertTrustedUpdaterUrl(url);
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": userAgent,
          Accept: "application/vnd.github+json",
          "Cache-Control": "no-cache, no-store",
          Pragma: "no-cache",
        },
        timeout: 15000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          location &&
          maxRedirects > 0
        ) {
          res.resume();
          let nextUrl: string;
          try {
            nextUrl = new URL(location, url).toString();
            assertTrustedUpdaterUrl(nextUrl);
          } catch (err) {
            reject(err);
            return;
          }
          resolve(fetchJsonWithRedirects<T>(nextUrl, userAgent, maxRedirects - 1));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`GitHub release check returned HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const MAX_JSON_BYTES = 2 * 1024 * 1024;
        res.on("data", (c: Buffer) => {
          totalBytes += c.length;
          if (totalBytes > MAX_JSON_BYTES) {
            res.destroy(new Error("GitHub release metadata exceeded 2 MiB limit."));
            reject(new Error("GitHub release metadata exceeded 2 MiB limit."));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            resolve(JSON.parse(raw) as T);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Update check timed out"));
    });
    req.on("error", reject);
  });
}

export function extractTagFromReleaseRedirectUrl(rawLocation: string): string | null {
  try {
    const parsed = new URL(rawLocation, LATEST_RELEASE_PAGE_URL);
    const match = parsed.pathname.match(/\/releases\/tag\/([^/?#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

export function buildFallbackReleasePayloadFromTag(tagName: string): GitHubReleasePayload {
  const cleanTag = tagName.trim();
  const baseDownload = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/download/${encodeURIComponent(cleanTag)}`;
  return {
    tag_name: cleanTag,
    name: `Vizzard ${cleanTag}`,
    html_url: `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/tag/${encodeURIComponent(cleanTag)}`,
    assets: [
      {
        name: "Vizzard-win32-x64.zip",
        browser_download_url: `${baseDownload}/Vizzard-win32-x64.zip`,
      },
      {
        name: "VizzardSetup.exe",
        browser_download_url: `${baseDownload}/VizzardSetup.exe`,
      },
    ],
  };
}

function fetchLatestReleaseFromWebRedirect(userAgent: string): Promise<GitHubReleasePayload> {
  assertTrustedUpdaterUrl(LATEST_RELEASE_PAGE_URL);
  return new Promise((resolve, reject) => {
    const req = https.get(
      LATEST_RELEASE_PAGE_URL,
      {
        headers: {
          "User-Agent": userAgent,
          "Cache-Control": "no-cache, no-store",
        },
        timeout: 15000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        res.resume();
        if (location) {
          const tag = extractTagFromReleaseRedirectUrl(location);
          if (tag) {
            resolve(buildFallbackReleasePayloadFromTag(tag));
            return;
          }
        }
        reject(new Error(`GitHub web release redirect returned HTTP ${status}`));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Web release redirect check timed out"));
    });
    req.on("error", reject);
  });
}

async function fetchLatestReleaseWithFallback(userAgent: string): Promise<GitHubReleasePayload> {
  try {
    return await fetchJsonWithRedirects<GitHubReleasePayload>(LATEST_RELEASE_API_URL, userAgent);
  } catch (apiErr) {
    try {
      return await fetchLatestReleaseFromWebRedirect(userAgent);
    } catch {
      throw apiErr;
    }
  }
}

export function downloadBinaryWithProgress(
  url: string,
  destPath: string,
  userAgent: string,
  onProgress: (downloaded: number, total?: number) => void,
  maxRedirects = 6,
  opts?: { idleTimeoutMs?: number; httpsGet?: typeof https.get },
): Promise<void> {
  assertTrustedUpdaterUrl(url);
  const idleMs = opts?.idleTimeoutMs ?? 20000;
  const httpGet = opts?.httpsGet ?? https.get;

  return new Promise((resolve, reject) => {
    let settled = false;
    let outStream: fs.WriteStream | null = null;
    let chunkWatchdog: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (chunkWatchdog) {
        clearTimeout(chunkWatchdog);
        chunkWatchdog = null;
      }
    };

    const fail = (err: Error, reqRef?: ReturnType<typeof https.get>) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        reqRef?.destroy();
      } catch {
        // Ignore request destroy error
      }
      const finishReject = () => {
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {
          // Ignore partial unlink failure
        }
        reject(err);
      };
      if (outStream) {
        try {
          outStream.close(finishReject);
        } catch {
          finishReject();
        }
      } else {
        finishReject();
      }
    };

    const req = httpGet(
      url,
      {
        headers: {
          "User-Agent": userAgent,
          Accept: "application/octet-stream",
        },
      },
      (res) => {
        const armWatchdog = () => {
          if (chunkWatchdog) clearTimeout(chunkWatchdog);
          chunkWatchdog = setTimeout(() => {
            fail(
              new Error(`Update download stalled (no data received for ${Math.round(idleMs / 1000)}s)`),
              req,
            );
          }, idleMs);
        };
        armWatchdog();

        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          location &&
          maxRedirects > 0
        ) {
          cleanup();
          settled = true;
          res.resume();
          try {
            const nextUrl = new URL(location, url).toString();
            assertTrustedUpdaterUrl(nextUrl);
            resolve(
              downloadBinaryWithProgress(nextUrl, destPath, userAgent, onProgress, maxRedirects - 1, opts),
            );
          } catch (redirErr) {
            reject(redirErr instanceof Error ? redirErr : new Error(String(redirErr)));
          }
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new Error(`Download failed with HTTP ${status}`), req);
          return;
        }

        const totalHeader = Number(res.headers["content-length"] || "0");
        const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;
        if (total && total > MAX_UPDATER_DOWNLOAD_BYTES) {
          res.resume();
          fail(new Error("Update download exceeds maximum allowed size."), req);
          return;
        }
        try {
          if (fs.existsSync(destPath) && fs.lstatSync(destPath).isSymbolicLink()) {
            res.resume();
            fail(new Error("Refusing to write update download through a symbolic link."), req);
            return;
          }
        } catch {
          // Proceed if path does not exist yet
        }
        let downloaded = 0;
        const out = fs.createWriteStream(destPath);
        outStream = out;

        res.on("data", (chunk: Buffer) => {
          armWatchdog();
          downloaded += chunk.length;
          if (downloaded > MAX_UPDATER_DOWNLOAD_BYTES) {
            fail(new Error("Update download exceeded maximum allowed size."), req);
            return;
          }
          onProgress(downloaded, total);
        });
        res.on("aborted", () => {
          fail(new Error(`Download stream aborted prematurely at ${downloaded} bytes.`), req);
        });
        res.on("error", (err) => {
          fail(err instanceof Error ? err : new Error(String(err)), req);
        });
        res.on("close", () => {
          if (!res.complete && !settled) {
            fail(new Error(`Download connection closed prematurely (${downloaded} bytes received).`), req);
          }
        });

        res.pipe(out);
        out.on("finish", () => {
          if (settled) return;
          cleanup();
          if (total && downloaded < total) {
            fail(new Error(`Incomplete update download (${downloaded} / ${total} bytes).`), req);
            return;
          }
          settled = true;
          out.close(() => resolve());
        });
        out.on("error", (err) => {
          fail(err instanceof Error ? err : new Error(String(err)), req);
        });
      },
    );

    chunkWatchdog = setTimeout(() => {
      fail(new Error("Update download timed out connecting to server."), req);
    }, idleMs);
    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)), req);
    });
  });
}

function sha256FileHex(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest("hex");
}

function parseSha256FromChecksumText(text: string, assetName: string): string | null {
  const lowerAsset = assetName.toLowerCase();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Require an explicit filename column so a bare hash cannot match arbitrary assets.
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    if (path.basename(match[2].trim()).toLowerCase() === lowerAsset) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

function verifyAuthenticodeValid(filePath: string): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  const pinnedThumbprint = (process.env.VIZZARD_UPDATE_CERT_THUMBPRINT || "").replace(/\s+/g, "").toUpperCase();
  return new Promise((resolve) => {
    const child = spawn(
      getSystemPowerShellPath(),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$sig = Get-AuthenticodeSignature -LiteralPath $env:VIZZARD_VERIFY_PATH; if ($sig.Status -ne 'Valid') { exit 1 }; if ($env:VIZZARD_PIN_THUMB -and ($sig.SignerCertificate.Thumbprint.ToUpperInvariant() -ne $env:VIZZARD_PIN_THUMB)) { exit 1 }; exit 0",
      ],
      {
        windowsHide: true,
        stdio: "ignore",
        env: getMinimalPowerShellEnv({
          VIZZARD_VERIFY_PATH: filePath,
          ...(pinnedThumbprint ? { VIZZARD_PIN_THUMB: pinnedThumbprint } : {}),
        }),
      },
    );
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

function verifyDetachedEd25519(filePath: string, sigBytes: Buffer, publicKeyPem: string): boolean {
  try {
    const fileData = fs.readFileSync(filePath);
    return crypto.verify(null, fileData, publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}

function runPowerShell(args: string[], extraEnv?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(getSystemPowerShellPath(), ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
      windowsHide: true,
      env: getMinimalPowerShellEnv(extraEnv),
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8").slice(0, 4096);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `PowerShell exited with code ${code}`));
    });
  });
}

export class AppUpdater {
  private state: UpdateState;
  private onChange: (state: UpdateState) => void;
  private isPackaged: boolean;
  private execPath: string;
  private logFilePath?: string;
  private trustedPublicKeyPem?: string;
  private requireSignature: boolean;
  private onQuitForInstall: () => void;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private activePromise: Promise<UpdateState> | null = null;

  constructor(options: {
    currentVersion: string;
    isPackaged: boolean;
    execPath: string;
    logFilePath?: string;
    trustedPublicKeyPem?: string;
    requireSignature?: boolean;
    onChange: (state: UpdateState) => void;
    onQuitForInstall: () => void;
  }) {
    this.isPackaged = options.isPackaged;
    this.execPath = options.execPath;
    this.logFilePath = options.logFilePath;
    this.trustedPublicKeyPem =
      options.trustedPublicKeyPem?.trim() || process.env.VIZZARD_UPDATE_PUBLIC_KEY_PEM?.trim() || undefined;
    this.requireSignature =
      options.requireSignature ?? process.env.VIZZARD_REQUIRE_SIGNED_UPDATES === "1";
    this.onChange = options.onChange;
    this.onQuitForInstall = options.onQuitForInstall;
    this.state = {
      currentVersion: normalizeVersionLabel(options.currentVersion),
      status: "idle",
      releaseUrl: LATEST_RELEASE_PAGE_URL,
    };
  }

  private log(line: string): void {
    if (!this.logFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      const cleanLine = line.replace(/(?:Bearer|Token)\s+\S+/gi, "[redacted]").slice(0, 1024);
      fs.appendFileSync(this.logFilePath, `[${new Date().toISOString()}] ${cleanLine}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Non-fatal updater diagnostic log failure
    }
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private setState(patch: Partial<UpdateState>): UpdateState {
    this.state = { ...this.state, ...patch };
    this.onChange(this.getState());
    return this.getState();
  }

  startAutoChecks(): void {
    this.stopAutoChecks();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.checkForUpdates();
    }, 6000);
    this.initialTimer.unref();

    // Check every 4 hours while browser stays open
    this.intervalTimer = setInterval(() => {
      void this.checkForUpdates();
    }, 4 * 60 * 60 * 1000);
    this.intervalTimer.unref();
  }

  stopAutoChecks(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  dismissVersion(version: string): UpdateState {
    return this.setState({ dismissedVersion: normalizeVersionLabel(version) });
  }

  async checkForUpdates(manual = false): Promise<UpdateState> {
    if (this.state.status === "downloading" || this.state.status === "installing") {
      return this.getState();
    }
    if (this.activePromise) {
      return this.activePromise;
    }

    this.activePromise = (async () => {
      this.setState({ status: "checking", error: undefined });
      try {
        const release = await fetchLatestReleaseWithFallback(
          `Vizzard/${this.state.currentVersion}`,
        );
        if (!release || release.draft || !release.tag_name) {
          return this.setState({
            status: "up-to-date",
            lastCheckedAt: Date.now(),
            latestVersion: this.state.currentVersion,
          });
        }
        const latestVersion = normalizeVersionLabel(release.tag_name);
        const asset = selectReleaseAsset(release.assets);
        const hasNewer = isNewerSemver(latestVersion, this.state.currentVersion);
        this.log(`checkForUpdates(manual=${manual}): current=${this.state.currentVersion} latest=${latestVersion} newer=${hasNewer}`);
        const releaseUrl =
          typeof release.html_url === "string" && release.html_url.startsWith("https://")
            ? release.html_url
            : LATEST_RELEASE_PAGE_URL;

        return this.setState({
          status: hasNewer ? "available" : "up-to-date",
          latestVersion,
          releaseName: release.name || `Vizzard v${latestVersion}`,
          releaseNotes: typeof release.body === "string" ? release.body.slice(0, 1200) : undefined,
          releaseUrl,
          publishedAt: release.published_at,
          assetUrl: asset?.url,
          assetName: asset?.name,
          assetSize: asset?.size,
          lastCheckedAt: Date.now(),
          error: undefined,
          ...(manual ? { dismissedVersion: undefined } : {}),
        });
      } catch (err) {
        return this.setState({
          status: manual ? "error" : "idle",
          error: manual ? (err instanceof Error ? err.message : String(err)) : undefined,
          lastCheckedAt: Date.now(),
        });
      } finally {
        this.activePromise = null;
      }
    })();

    return this.activePromise;
  }

  async downloadAndInstall(): Promise<{ ok: boolean; error?: string }> {
    if (this.state.status === "downloading" || this.state.status === "installing") {
      return { ok: true };
    }
    if (!this.isPackaged) {
      const msg =
        "Running Vizzard in development mode from source. Download the packaged release from GitHub to install binaries.";
      this.setState({ status: "error", error: msg });
      return { ok: false, error: msg };
    }

    if (!this.state.assetUrl) {
      await this.checkForUpdates(true);
    }
    const assetUrl = this.state.assetUrl;
    const assetName = sanitizeReleaseAssetName(this.state.assetName || "Vizzard-win32-x64.zip");
    if (!assetUrl || !assetName) {
      const msg = "No valid, safe downloadable release package was found for the latest version.";
      this.setState({ status: "error", error: msg });
      return { ok: false, error: msg };
    }
    if (
      this.state.latestVersion &&
      !isNewerSemver(this.state.latestVersion, this.state.currentVersion)
    ) {
      const msg = "Refusing to install an older or identical release version.";
      this.setState({ status: "error", error: msg });
      return { ok: false, error: msg };
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-update-"));
    try {
      fs.chmodSync(workDir, 0o700);
    } catch {
      // Best-effort owner-only permissions
    }
    const downloadPath = path.resolve(workDir, assetName);
    if (!downloadPath.startsWith(path.resolve(workDir) + path.sep)) {
      fs.rmSync(workDir, { recursive: true, force: true });
      const msg = "Blocked unsafe release asset filename.";
      this.setState({ status: "error", error: msg });
      return { ok: false, error: msg };
    }

    try {
      let lastReportAt = 0;
      let latestAssets: GitHubReleaseAsset[] = [];
      this.setState({
        status: "downloading",
        downloadedBytes: 0,
        progressPercent: 0,
        error: undefined,
      });

      const expectedVersion = this.state.latestVersion
        ? normalizeVersionLabel(this.state.latestVersion)
        : undefined;
      const releaseMeta = await fetchLatestReleaseWithFallback(
        `Vizzard/${this.state.currentVersion}`,
      ).catch(() => null);
      if (
        releaseMeta?.tag_name &&
        releaseMeta.assets &&
        (!expectedVersion || normalizeVersionLabel(releaseMeta.tag_name) === expectedVersion) &&
        isNewerSemver(normalizeVersionLabel(releaseMeta.tag_name), this.state.currentVersion)
      ) {
        latestAssets = releaseMeta.assets;
      }

      let currentAssetUrl = assetUrl;
      let lastDownloadErr: Error | null = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await downloadBinaryWithProgress(
            currentAssetUrl,
            downloadPath,
            `Vizzard/${this.state.currentVersion}`,
            (downloaded, total) => {
              const expectedTotal = total ?? this.state.assetSize;
              const now = Date.now();
              if (now - lastReportAt < 140 && (!expectedTotal || downloaded < expectedTotal)) return;
              lastReportAt = now;
              const pct =
                expectedTotal && expectedTotal > 0
                  ? Math.min(99, Math.round((downloaded / expectedTotal) * 100))
                  : undefined;
              this.setState({
                status: "downloading",
                downloadedBytes: downloaded,
                assetSize: expectedTotal ?? this.state.assetSize,
                progressPercent: pct,
              });
            },
          );
          lastDownloadErr = null;
          break;
        } catch (dlErr) {
          lastDownloadErr = dlErr instanceof Error ? dlErr : new Error(String(dlErr));
          this.log(`Download attempt ${attempt}/3 failed: ${lastDownloadErr.message}`);
          try {
            if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
          } catch {
            // Ignore cleanup failure
          }
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 800 * attempt));
            const refreshed = await fetchLatestReleaseWithFallback(
              `Vizzard/${this.state.currentVersion}`,
            ).catch(() => null);
            const refreshedVersion = refreshed?.tag_name
              ? normalizeVersionLabel(refreshed.tag_name)
              : undefined;
            if (
              refreshedVersion &&
              (!expectedVersion || refreshedVersion === expectedVersion) &&
              isNewerSemver(refreshedVersion, this.state.currentVersion) &&
              refreshed?.assets
            ) {
              latestAssets = refreshed.assets;
              const nextAsset = selectReleaseAsset(refreshed.assets);
              if (nextAsset?.url && nextAsset.name === assetName) {
                currentAssetUrl = nextAsset.url;
              }
            }
          }
        }
      }
      if (lastDownloadErr) {
        throw lastDownloadErr;
      }

      // Require published SHA-256 manifest in packaged builds (fail closed).
      const checksumAsset = latestAssets.find(
        (a) =>
          typeof a.name === "string" &&
          typeof a.browser_download_url === "string" &&
          a.browser_download_url.startsWith("https://") &&
          (a.name.toLowerCase() === "sha256sums" ||
            a.name.toLowerCase() === "sha256sums.txt" ||
            a.name.toLowerCase() === `${assetName.toLowerCase()}.sha256`),
      );
      if (checksumAsset?.browser_download_url) {
        const sumPath = path.join(workDir, "checksums.txt");
        await downloadBinaryWithProgress(
          checksumAsset.browser_download_url,
          sumPath,
          `Vizzard/${this.state.currentVersion}`,
          () => {},
        );
        const expectedSha = parseSha256FromChecksumText(fs.readFileSync(sumPath, "utf8"), assetName);
        if (!expectedSha) {
          throw new Error(`Release checksum manifest did not contain an entry for ${assetName}.`);
        }
        const actualSha = sha256FileHex(downloadPath);
        if (actualSha !== expectedSha) {
          throw new Error("Downloaded update failed SHA-256 integrity verification.");
        }
      } else if (this.isPackaged) {
        throw new Error("Release SHA-256 checksum manifest missing; refusing unverified update package.");
      }

      // Verify detached Ed25519 signature when a pinned public key is configured or required (fail closed).
      if (this.requireSignature && !this.trustedPublicKeyPem) {
        throw new Error("Signed updates are required, but no pinned Ed25519 release public key is configured.");
      }
      let cryptographicallyVerified = false;
      if (this.trustedPublicKeyPem) {
        const sigAsset = latestAssets.find(
          (a) =>
            typeof a.name === "string" &&
            typeof a.browser_download_url === "string" &&
            a.browser_download_url.startsWith("https://") &&
            a.name.toLowerCase() === `${assetName.toLowerCase()}.sig`,
        );
        if (!sigAsset?.browser_download_url) {
          throw new Error("Update signature (.sig) missing; refusing unverified release.");
        }
        const sigPath = path.join(workDir, "update.sig");
        await downloadBinaryWithProgress(
          sigAsset.browser_download_url,
          sigPath,
          `Vizzard/${this.state.currentVersion}`,
          () => {},
        );
        if (!verifyDetachedEd25519(downloadPath, fs.readFileSync(sigPath), this.trustedPublicKeyPem)) {
          throw new Error("Downloaded update failed Ed25519 signature verification.");
        }
        cryptographicallyVerified = true;
      }

      // Basic format validation (ZIP = "PK", EXE = "MZ")
      const fd = fs.openSync(downloadPath, "r");
      const header = Buffer.alloc(2);
      const bytesRead = fs.readSync(fd, header, 0, 2, 0);
      fs.closeSync(fd);
      const magic = bytesRead === 2 ? header.toString("ascii") : "";

      if (assetName.toLowerCase().endsWith(".exe")) {
        if (magic !== "MZ") {
          throw new Error("Downloaded installer file is invalid or incomplete.");
        }
        if (!cryptographicallyVerified && !(await verifyAuthenticodeValid(downloadPath))) {
          throw new Error(
            "Refusing to execute unsigned update installer (.exe). Download manually from the official GitHub release or configure a pinned Ed25519 key.",
          );
        }
        this.setState({ status: "installing", progressPercent: 100 });
        const child = spawn(downloadPath, [], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
        setTimeout(() => this.onQuitForInstall(), 350);
        return { ok: true };
      }

      if (magic !== "PK") {
        throw new Error("Downloaded update archive is invalid or incomplete.");
      }

      this.setState({ status: "installing", progressPercent: 100 });
      const installDir = path.dirname(this.execPath);
      const nextVersion = this.state.latestVersion || "";
      this.log(`ZIP verified (${magic}). Preparing update into ${installDir}`);

      // Never download and execute an unverified remote VizzardUpdater.exe helper.
      // Only reuse the already-installed local VizzardUninstall.exe if present.
      let updaterExePath = "";
      const localUninst = path.join(installDir, "VizzardUninstall.exe");
      if (fs.existsSync(localUninst)) {
        const copiedHelper = path.join(workDir, "VizzardUpdater.exe");
        try {
          const stat = fs.lstatSync(localUninst);
          if (stat.isFile() && !stat.isSymbolicLink()) {
            fs.copyFileSync(localUninst, copiedHelper);
            updaterExePath = copiedHelper;
          }
        } catch {
          // Fall through to env-var-isolated PowerShell fallback below
        }
      }

      if (updaterExePath && fs.existsSync(updaterExePath)) {
        const args = [
          "--apply-update",
          `--pid=${process.pid}`,
          `--zip=${downloadPath}`,
          `--install-dir=${installDir}`,
          `--exe=${this.execPath}`,
          `--version=${nextVersion}`,
          ...(this.logFilePath ? [`--log=${this.logFilePath}`] : []),
        ];
        this.log(`Spawning local native updater: ${updaterExePath}`);
        const helper = spawn(updaterExePath, args, {
          cwd: workDir,
          detached: true,
          stdio: "ignore",
        });
        helper.unref();
        setTimeout(() => this.onQuitForInstall(), 250);
        return { ok: true };
      }

      // Fallback PowerShell updater passing ALL dynamic paths strictly via environment variables
      // so no single-quote or Unicode-quote injection is possible.
      const extractDir = path.join(workDir, "extracted");
      fs.mkdirSync(extractDir, { recursive: true });
      // Extract ZIP with strict zip-slip, symlink, entry-count, and uncompressed byte caps (no Expand-Archive).
      await runPowerShell(
        [
          "-Command",
          [
            "Add-Type -AssemblyName System.IO.Compression.FileSystem",
            "$destRoot = [System.IO.Path]::GetFullPath($env:VIZZARD_UPDATE_EXTRACT)",
            "if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $destRoot += [System.IO.Path]::DirectorySeparatorChar }",
            "$maxEntries = 12000",
            "$maxTotal = [int64]1610612736",
            "$maxEntry = [int64]536870912",
            "$zip = [System.IO.Compression.ZipFile]::OpenRead($env:VIZZARD_UPDATE_ZIP)",
            "try {",
            "  if ($zip.Entries.Count -gt $maxEntries) { throw 'Update ZIP exceeded max entry count.' }",
            "  $total = [int64]0",
            "  foreach ($entry in $zip.Entries) {",
            "    $rel = $entry.FullName -replace '/', '\\'",
            "    if ([System.IO.Path]::IsPathRooted($rel) -or $rel -match '(^|\\\\)\\.\\.(\\\\|$)' -or $rel -match ':') { throw 'Blocked unsafe path in update ZIP.' }",
            "    $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $rel))",
            "    if (-not $target.StartsWith($destRoot, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Blocked zip-slip entry in update ZIP.' }",
            "    if (($entry.ExternalAttributes -band 0xA0000000) -eq 0xA0000000) { throw 'Blocked symlink entry in update ZIP.' }",
            "    if ([string]::IsNullOrEmpty($entry.Name)) { [System.IO.Directory]::CreateDirectory($target) | Out-Null; continue }",
            "    if ($entry.Length -gt $maxEntry) { throw 'Update ZIP entry exceeded size limit.' }",
            "    $parent = [System.IO.Path]::GetDirectoryName($target)",
            "    if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }",
            "    $in = $entry.Open()",
            "    $out = [System.IO.File]::Create($target)",
            "    try {",
            "      $buf = New-Object byte[] 81920",
            "      while (($read = $in.Read($buf, 0, $buf.Length)) -gt 0) {",
            "        $total += $read",
            "        if ($total -gt $maxTotal) { throw 'Update ZIP exceeded max uncompressed size.' }",
            "        $out.Write($buf, 0, $read)",
            "      }",
            "    } finally { $out.Dispose(); $in.Dispose() }",
            "  }",
            "} finally { $zip.Dispose() }",
          ].join("; "),
        ],
        {
          VIZZARD_UPDATE_ZIP: downloadPath,
          VIZZARD_UPDATE_EXTRACT: extractDir,
        },
      );
      const sourceDir = resolveExtractedAppRoot(extractDir);
      if (!sourceDir) {
        throw new Error("Update archive did not contain Vizzard.exe.");
      }

      const psScriptPath = path.join(workDir, "apply-update.ps1");
      const scriptContent = [
        `$targetPid = [int]$env:VIZZARD_UPDATE_PID`,
        `$sourceDir = $env:VIZZARD_UPDATE_SRC`,
        `$installDir = $env:VIZZARD_UPDATE_DEST`,
        `$exePath = $env:VIZZARD_UPDATE_EXE`,
        `$workDir = $env:VIZZARD_UPDATE_WORKDIR`,
        `$nextVersion = $env:VIZZARD_UPDATE_VERSION`,
        `for ($i = 0; $i -lt 40; $i++) {`,
        `  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }`,
        `  Start-Sleep -Milliseconds 200`,
        `}`,
        `Start-Sleep -Milliseconds 300`,
        `Get-Process -Name Vizzard -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -eq $exePath } catch { $false } } | Stop-Process -Force -ErrorAction SilentlyContinue`,
        `for ($j = 0; $j -lt 32; $j++) {`,
        `  try {`,
        `    $fs = [System.IO.File]::Open($exePath, 'Open', 'ReadWrite', 'None')`,
        `    $fs.Close()`,
        `    break`,
        `  } catch {`,
        `    Start-Sleep -Milliseconds 250`,
        `  }`,
        `}`,
        `robocopy $sourceDir $installDir /E /XJ /IS /IT /R:10 /W:1 | Out-Null`,
        `if ($nextVersion -and (Test-Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Vizzard')) {`,
        `  Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Vizzard' -Name 'DisplayVersion' -Value $nextVersion -ErrorAction SilentlyContinue`,
        `}`,
        `if (Test-Path $exePath) { Start-Process -FilePath $exePath }`,
        `try { Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}`,
      ].join("\r\n");
      if (fs.existsSync(psScriptPath) && fs.lstatSync(psScriptPath).isSymbolicLink()) {
        throw new Error("Refusing to write update script through a symbolic link.");
      }
      fs.writeFileSync(psScriptPath, scriptContent, { encoding: "utf8", mode: 0o600 });

      const updater = spawn(
        getSystemPowerShellPath(),
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", psScriptPath],
        {
          cwd: workDir,
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: getMinimalPowerShellEnv({
            VIZZARD_UPDATE_PID: String(process.pid),
            VIZZARD_UPDATE_SRC: sourceDir,
            VIZZARD_UPDATE_DEST: installDir,
            VIZZARD_UPDATE_EXE: this.execPath,
            VIZZARD_UPDATE_WORKDIR: workDir,
            VIZZARD_UPDATE_VERSION: nextVersion,
          }),
        },
      );
      updater.unref();
      setTimeout(() => this.onQuitForInstall(), 300);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`downloadAndInstall ERROR: ${msg}`);
      this.setState({ status: "error", error: msg });
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures
      }
      return { ok: false, error: msg };
    }
  }
}
