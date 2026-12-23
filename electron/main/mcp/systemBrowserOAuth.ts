/**
 * Validated external-system-browser OAuth launcher for Vizzard.
 *
 * Google and modern SSO providers explicitly block embedded Electron webviews
 * (`BrowserWindow` / `<webview>`) via Botguard and WebView detection. Launching
 * interactive OAuth URLs in the OS default browser via `shell.openExternal` and
 * receiving the authorization code on an ephemeral `127.0.0.1` loopback listener
 * complies with RFC 8252 and avoids embedded-browser sign-in blocks.
 */

const OAUTH_AUTHORIZE_URL_RE = /https:\/\/[^\s"'<>`]+/gi;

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
    signal?: AbortSignal;
  },
): Promise<void> {
  if (deps.signal?.aborted) {
    throw deps.signal.reason instanceof Error
      ? deps.signal.reason
      : new Error("Sign-in was cancelled.");
  }
  const parsed = validateExternalOAuthUrl(authUrl);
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
