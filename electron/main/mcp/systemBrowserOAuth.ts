/**
 * Validated external-system-browser OAuth launcher for Vizzard.
 *
 * Google and modern SSO providers explicitly block embedded Electron webviews
 * (`BrowserWindow` / `<webview>`) via Botguard and WebView detection. Launching
 * interactive OAuth URLs in the OS default browser via `shell.openExternal` and
 * receiving the authorization code on an ephemeral `127.0.0.1` loopback listener
 * complies with RFC 8252 and avoids embedded-browser sign-in blocks.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const OAUTH_AUTHORIZE_URL_RE = /https:\/\/[^\s"'<>`]+/gi;

export interface ExternalBrowserCandidate {
  name: string;
  executablePath: string;
}

export function getExternalBrowserCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ExternalBrowserCandidate[] {
  if (platform === "win32") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || "";
    const roots = [programFiles, programFilesX86, localAppData].filter(Boolean);
    const rels: Array<{ name: string; rel: string }> = [
      { name: "Google Chrome", rel: path.join("Google", "Chrome", "Application", "chrome.exe") },
      { name: "Microsoft Edge", rel: path.join("Microsoft", "Edge", "Application", "msedge.exe") },
      { name: "Mozilla Firefox", rel: path.join("Mozilla Firefox", "firefox.exe") },
      { name: "Brave", rel: path.join("BraveSoftware", "Brave-Browser", "Application", "brave.exe") },
    ];
    const out: ExternalBrowserCandidate[] = [];
    for (const entry of rels) {
      for (const root of roots) {
        out.push({ name: entry.name, executablePath: path.join(root, entry.rel) });
      }
    }
    return out;
  }
  if (platform === "darwin") {
    return [
      { name: "Google Chrome", executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      { name: "Microsoft Edge", executablePath: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
      { name: "Mozilla Firefox", executablePath: "/Applications/Firefox.app/Contents/MacOS/Firefox" },
      { name: "Brave", executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
    ];
  }
  return [
    { name: "Google Chrome", executablePath: "/usr/bin/google-chrome" },
    { name: "Chromium", executablePath: "/usr/bin/chromium" },
    { name: "Chromium", executablePath: "/usr/bin/chromium-browser" },
    { name: "Mozilla Firefox", executablePath: "/usr/bin/firefox" },
    { name: "Microsoft Edge", executablePath: "/usr/bin/microsoft-edge" },
    { name: "Brave", executablePath: "/usr/bin/brave-browser" },
  ];
}

export function findExternalSystemBrowser(opts?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (filePath: string) => boolean;
}): ExternalBrowserCandidate | null {
  const exists = opts?.existsSync ?? fs.existsSync;
  for (const candidate of getExternalBrowserCandidates(opts?.platform, opts?.env)) {
    try {
      if (exists(candidate.executablePath)) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible candidate paths
    }
  }
  return null;
}

export async function spawnExternalBrowser(url: string, executablePath: string): Promise<void> {
  const parsed = validateExternalOAuthUrl(url);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawn(executablePath, [parsed.href], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

export function validateExternalOAuthUrl(authUrl: string): URL {
  const raw = String(authUrl || "").trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("The authorization server returned an invalid sign-in URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("The authorization server returned an invalid sign-in URL.");
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "[::1]";
  const isSafeProtocol =
    parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback);
  if (!isSafeProtocol || parsed.username || parsed.password) {
    throw new Error("The authorization URL must use HTTPS (or loopback HTTP) without embedded credentials.");
  }
  return parsed;
}

export async function launchSystemBrowserOAuth(
  authUrl: string,
  deps: {
    openExternal: (url: string) => Promise<void>;
    isAppDefaultBrowser?: () => boolean;
    findExternalBrowser?: () => ExternalBrowserCandidate | null;
    spawnBrowser?: (url: string, executablePath: string) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<void> {
  if (deps.signal?.aborted) {
    throw deps.signal.reason instanceof Error
      ? deps.signal.reason
      : new Error("Sign-in was cancelled.");
  }
  const parsed = validateExternalOAuthUrl(authUrl);
  const vizzardIsDefault = deps.isAppDefaultBrowser?.() ?? false;
  if (vizzardIsDefault) {
    const external = (deps.findExternalBrowser ?? findExternalSystemBrowser)();
    if (!external) {
      throw new Error(
        "Vizzard is set as your default browser and no external browser (Chrome, Edge, Firefox, or Brave) was found for sign-in.",
      );
    }
    try {
      await (deps.spawnBrowser ?? spawnExternalBrowser)(parsed.href, external.executablePath);
      return;
    } catch (err) {
      const detail = err instanceof Error && err.message ? `: ${err.message}` : "";
      throw new Error(
        `Vizzard could not launch ${external.name} for sign-in${detail}`,
      );
    }
  }
  try {
    await deps.openExternal(parsed.href);
  } catch (err) {
    const detail = err instanceof Error && err.message ? `: ${err.message}` : "";
    throw new Error(
      `Vizzard could not open your default browser for sign-in${detail}`,
    );
  }
}

export function extractOAuthUrlsFromStdioOutput(text: string): string[] {
  const matches = String(text || "").match(OAUTH_AUTHORIZE_URL_RE);
  if (!matches) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const rawCandidate of matches) {
    const trimmed = rawCandidate.replace(/[),.;]+$/, "");
    let parsed: URL;
    try {
      parsed = validateExternalOAuthUrl(trimmed);
    } catch {
      continue;
    }
    const href = parsed.href;
    const host = parsed.hostname.toLowerCase();
    const pathLower = parsed.pathname.toLowerCase();
    const looksLikeOAuth =
      (host === "accounts.google.com" && pathLower.includes("/oauth2")) ||
      pathLower.includes("/oauth/authorize") ||
      pathLower.includes("/oauth2/authorize") ||
      pathLower.includes("/oauth2/v2/auth") ||
      pathLower.includes("/login/oauth/authorize") ||
      (parsed.searchParams.has("client_id") && parsed.searchParams.has("redirect_uri"));
    if (looksLikeOAuth && !seen.has(href)) {
      seen.add(href);
      results.push(href);
    }
  }
  return results;
}
