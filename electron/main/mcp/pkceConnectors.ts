import crypto from "node:crypto";
import http from "node:http";
import { launchSystemBrowserOAuth, validateExternalOAuthUrl } from "./systemBrowserOAuth";

export type PkceConnectorId = "gmail" | "google_calendar" | "google_drive" | "slack";

export interface PkceConnectorPreset {
  id: PkceConnectorId;
  name: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  defaultScopes: string[];
  envClientIdKey: string;
  envClientSecretKey?: string;
  extraAuthParams?: Record<string, string>;
}

export interface StoredOAuthTokenBundle {
  connectorId: PkceConnectorId;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  scope?: string;
  expiresAt?: number;
  obtainedAt: number;
}

export interface PkceSecretVaultPort {
  saveSecret(key: string, value: string): Promise<void> | void;
  loadSecret(key: string): Promise<string | null> | string | null;
  deleteSecret(key: string): Promise<void> | void;
}

export const PKCE_CONNECTOR_PRESETS: Record<PkceConnectorId, PkceConnectorPreset> = {
  gmail: {
    id: "gmail",
    name: "Gmail",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    revocationEndpoint: "https://oauth2.googleapis.com/revoke",
    defaultScopes: [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
    ],
    envClientIdKey: "VIZZARD_GOOGLE_OAUTH_CLIENT_ID",
    envClientSecretKey: "VIZZARD_GOOGLE_OAUTH_CLIENT_SECRET",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
  },
  google_calendar: {
    id: "google_calendar",
    name: "Google Calendar",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    revocationEndpoint: "https://oauth2.googleapis.com/revoke",
    defaultScopes: [
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ],
    envClientIdKey: "VIZZARD_GOOGLE_OAUTH_CLIENT_ID",
    envClientSecretKey: "VIZZARD_GOOGLE_OAUTH_CLIENT_SECRET",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
  },
  google_drive: {
    id: "google_drive",
    name: "Google Drive",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    revocationEndpoint: "https://oauth2.googleapis.com/revoke",
    defaultScopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ],
    envClientIdKey: "VIZZARD_GOOGLE_OAUTH_CLIENT_ID",
    envClientSecretKey: "VIZZARD_GOOGLE_OAUTH_CLIENT_SECRET",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
  },
  slack: {
    id: "slack",
    name: "Slack",
    authorizationEndpoint: "https://slack.com/oauth/v2/authorize",
    tokenEndpoint: "https://slack.com/api/oauth.v2.access",
    revocationEndpoint: "https://slack.com/api/auth.revoke",
    defaultScopes: ["channels:read", "channels:history", "search:read", "chat:write"],
    envClientIdKey: "VIZZARD_SLACK_OAUTH_CLIENT_ID",
    envClientSecretKey: "VIZZARD_SLACK_OAUTH_CLIENT_SECRET",
  },
};

export function createPkceChallengePair(): {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
} {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  const state = crypto.randomBytes(20).toString("base64url");
  return { codeVerifier, codeChallenge, state };
}

export function buildPkceAuthorizationUrl(opts: {
  preset: PkceConnectorPreset;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes?: string[];
}): string {
  const url = validateExternalOAuthUrl(opts.preset.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", opts.state);
  const scopes = opts.scopes?.length ? opts.scopes : opts.preset.defaultScopes;
  if (scopes.length > 0) {
    url.searchParams.set(
      "scope",
      opts.preset.id === "slack" ? scopes.join(",") : scopes.join(" "),
    );
  }
  for (const [k, v] of Object.entries(opts.preset.extraAuthParams ?? {})) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

export function vaultKeyForConnector(connectorId: PkceConnectorId): string {
  return `vizzard:oauth:pkce:${connectorId}`;
}

export async function startLoopbackOAuthCallbackServer(opts: {
  expectedState: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  redirectUri: string;
  waitForCode: Promise<{ code: string; state: string }>;
  close: () => void;
}> {
  const timeoutMs = Math.max(5_000, Math.min(300_000, opts.timeoutMs ?? 120_000));
  let resolveCode!: (val: { code: string; state: string }) => void;
  let rejectCode!: (err: Error) => void;
  let settled = false;

  const waitForCode = new Promise<{ code: string; state: string }>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const securityHeaders = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
  const constantTimeEqual = (a: string, b: string): boolean => {
    const ba = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ba.length !== bb.length || ba.length === 0) return false;
    return crypto.timingSafeEqual(ba, bb);
  };

  const server = http.createServer((req, res) => {
    try {
      // Anti-DNS-rebinding & method guard
      const host = String(req.headers.host || "").toLowerCase();
      if (req.method !== "GET" || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)) {
        res.writeHead(403, { ...securityHeaders, "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      if (parsed.pathname !== "/oauth/callback") {
        res.writeHead(404, { ...securityHeaders, "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const errParam = parsed.searchParams.get("error");
      const state = parsed.searchParams.get("state") ?? "";
      const code = parsed.searchParams.get("code") ?? "";

      if (errParam) {
        res.writeHead(400, { ...securityHeaders, "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h3>Sign-in was cancelled or denied.</h3><p>You may close this tab.</p></body></html>");
        if (!settled) {
          settled = true;
          rejectCode(new Error(`OAuth authorization failed: ${errParam}`));
        }
        server.close();
        return;
      }
      if (!code || !constantTimeEqual(state, opts.expectedState)) {
        res.writeHead(400, { ...securityHeaders, "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h3>Invalid OAuth callback state.</h3></body></html>");
        if (!settled) {
          settled = true;
          rejectCode(new Error("OAuth callback state mismatch or missing authorization code."));
        }
        server.close();
        return;
      }

      res.writeHead(200, { ...securityHeaders, "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body style='font-family:sans-serif;padding:24px'><h3>Connected to Vizzard</h3><p>You can close this tab and return to Vizzard.</p></body></html>");
      if (!settled) {
        settled = true;
        resolveCode({ code, state });
      }
      server.close();
    } catch (err) {
      res.writeHead(500, { ...securityHeaders, "Content-Type": "text/plain" });
      res.end("Callback error");
      if (!settled) {
        settled = true;
        rejectCode(err instanceof Error ? err : new Error(String(err)));
      }
      server.close();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;

  const close = () => {
    try {
      server.close();
    } catch {}
  };

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      close();
      rejectCode(new Error("Timed out waiting for OAuth callback."));
    }
  }, timeoutMs);

  const onAbort = () => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      close();
      rejectCode(new Error("OAuth sign-in cancelled."));
    }
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  waitForCode.finally(() => {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }).catch(() => {});

  return { redirectUri, waitForCode, close };
}

export async function exchangePkceAuthorizationCode(opts: {
  preset: PkceConnectorPreset;
  clientId: string;
  clientSecret?: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<StoredOAuthTokenBundle> {
  const fetcher = opts.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: opts.clientId,
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
  });
  if (opts.clientSecret) {
    body.set("client_secret", opts.clientSecret);
  }

  const resp = await fetcher(opts.preset.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });
  if (!resp.ok) {
    throw new Error(`Token exchange failed (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as Record<string, unknown>;
  const accessToken =
    typeof data.access_token === "string"
      ? data.access_token
      : typeof (data.authed_user as Record<string, unknown> | undefined)?.access_token === "string"
        ? String((data.authed_user as Record<string, unknown>).access_token)
        : "";
  if (!accessToken) {
    throw new Error("OAuth token endpoint did not return an access_token.");
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : undefined;
  return {
    connectorId: opts.preset.id,
    accessToken,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    tokenType: typeof data.token_type === "string" ? data.token_type : "Bearer",
    scope: typeof data.scope === "string" ? data.scope : undefined,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined,
    obtainedAt: Date.now(),
  };
}

export async function runPkceConnectorFlow(opts: {
  connectorId: PkceConnectorId;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  vault: PkceSecretVaultPort;
  openExternal: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StoredOAuthTokenBundle> {
  const preset = PKCE_CONNECTOR_PRESETS[opts.connectorId];
  const clientId = (opts.clientId || process.env[preset.envClientIdKey] || "").trim();
  if (!clientId) {
    throw new Error(
      `${preset.name} PKCE sign-in requires a client ID (${preset.envClientIdKey} or custom OAuth client ID).`,
    );
  }
  const clientSecret =
    opts.clientSecret ||
    (preset.envClientSecretKey ? process.env[preset.envClientSecretKey] : undefined);

  const { codeVerifier, codeChallenge, state } = createPkceChallengePair();
  const callback = await startLoopbackOAuthCallbackServer({
    expectedState: state,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });

  try {
    const authUrl = buildPkceAuthorizationUrl({
      preset,
      clientId,
      redirectUri: callback.redirectUri,
      codeChallenge,
      state,
      scopes: opts.scopes,
    });
    await launchSystemBrowserOAuth(authUrl, {
      openExternal: opts.openExternal,
      signal: opts.signal,
    });
    const { code } = await callback.waitForCode;
    const bundle = await exchangePkceAuthorizationCode({
      preset,
      clientId,
      clientSecret,
      code,
      codeVerifier,
      redirectUri: callback.redirectUri,
      fetchImpl: opts.fetchImpl,
    });
    await opts.vault.saveSecret(vaultKeyForConnector(preset.id), JSON.stringify(bundle));
    return bundle;
  } finally {
    callback.close();
  }
}

export async function loadConnectorTokenBundle(
  connectorId: PkceConnectorId,
  vault: PkceSecretVaultPort,
): Promise<StoredOAuthTokenBundle | null> {
  const raw = await vault.loadSecret(vaultKeyForConnector(connectorId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredOAuthTokenBundle;
    return parsed?.accessToken ? parsed : null;
  } catch {
    return null;
  }
}

const inFlightRefreshes = new Map<PkceConnectorId, Promise<StoredOAuthTokenBundle>>();

/**
 * Refreshes an expired PKCE OAuth access token using the stored `refreshToken`
 * and persists the rotated token bundle atomically back into Vault.
 */
export async function refreshPkceToken(opts: {
  connectorId: PkceConnectorId;
  bundle: StoredOAuthTokenBundle;
  clientId?: string;
  clientSecret?: string;
  vault: PkceSecretVaultPort;
  fetchImpl?: typeof fetch;
}): Promise<StoredOAuthTokenBundle> {
  if (!opts.bundle.refreshToken) {
    throw new Error(`No refresh token stored for ${opts.connectorId}; re-authorization required.`);
  }
  const preset = PKCE_CONNECTOR_PRESETS[opts.connectorId];
  const clientId = (opts.clientId || process.env[preset.envClientIdKey] || "").trim();
  if (!clientId) {
    throw new Error(`Missing OAuth clientId (${preset.envClientIdKey}) to refresh ${preset.name}.`);
  }
  const clientSecret =
    opts.clientSecret ||
    (preset.envClientSecretKey ? process.env[preset.envClientSecretKey] : undefined);
  const fetcher = opts.fetchImpl ?? fetch;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: opts.bundle.refreshToken,
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const resp = await fetcher(preset.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });
  if (!resp.ok) {
    throw new Error(`Token refresh failed for ${preset.name} (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as Record<string, unknown>;
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (!accessToken) {
    throw new Error(`Refresh response for ${preset.name} did not contain an access_token.`);
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : undefined;
  const rotated: StoredOAuthTokenBundle = {
    connectorId: opts.connectorId,
    accessToken,
    refreshToken:
      typeof data.refresh_token === "string" && data.refresh_token
        ? data.refresh_token
        : opts.bundle.refreshToken,
    tokenType: typeof data.token_type === "string" ? data.token_type : opts.bundle.tokenType,
    scope: typeof data.scope === "string" ? data.scope : opts.bundle.scope,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : opts.bundle.expiresAt,
    obtainedAt: Date.now(),
  };
  await opts.vault.saveSecret(vaultKeyForConnector(opts.connectorId), JSON.stringify(rotated));
  return rotated;
}

/**
 * Returns a valid access token for `connectorId`, automatically refreshing with
 * single-flight deduplication whenever the stored token is within 60s of expiry.
 */
export async function getValidConnectorAccessToken(opts: {
  connectorId: PkceConnectorId;
  vault: PkceSecretVaultPort;
  clientId?: string;
  clientSecret?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<string | null> {
  const bundle = await loadConnectorTokenBundle(opts.connectorId, opts.vault);
  if (!bundle) return null;
  const now = opts.nowMs ?? Date.now();
  const needsRefresh = Boolean(bundle.expiresAt && bundle.expiresAt - now <= 60_000);
  if (!needsRefresh) return bundle.accessToken;

  let pending = inFlightRefreshes.get(opts.connectorId);
  if (!pending) {
    pending = refreshPkceToken({
      connectorId: opts.connectorId,
      bundle,
      clientId: opts.clientId,
      clientSecret: opts.clientSecret,
      vault: opts.vault,
      fetchImpl: opts.fetchImpl,
    }).finally(() => {
      inFlightRefreshes.delete(opts.connectorId);
    });
    inFlightRefreshes.set(opts.connectorId, pending);
  }
  const refreshed = await pending;
  return refreshed.accessToken;
}

/**
 * Disconnects a PKCE connector cleanly: best-effort revokes the token at the upstream
 * provider (`oauth2.googleapis.com/revoke` or `slack.com/api/auth.revoke`) and ALWAYS
 * removes the local Vault entry even if offline.
 */
export async function revokePkceConnector(opts: {
  connectorId: PkceConnectorId;
  vault: PkceSecretVaultPort;
  fetchImpl?: typeof fetch;
}): Promise<{ revokedUpstream: boolean; deletedLocally: boolean }> {
  const preset = PKCE_CONNECTOR_PRESETS[opts.connectorId];
  const bundle = await loadConnectorTokenBundle(opts.connectorId, opts.vault);
  let revokedUpstream = false;

  if (bundle && preset.revocationEndpoint) {
    const fetcher = opts.fetchImpl ?? fetch;
    try {
      const tokenToRevoke = bundle.refreshToken || bundle.accessToken;
      if (opts.connectorId === "slack") {
        const resp = await fetcher(preset.revocationEndpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${bundle.accessToken}` },
        });
        revokedUpstream = resp.ok;
      } else {
        const body = new URLSearchParams({ token: tokenToRevoke });
        const resp = await fetcher(preset.revocationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
        revokedUpstream = resp.ok;
      }
    } catch {
      revokedUpstream = false;
    }
  }

  await opts.vault.deleteSecret(vaultKeyForConnector(opts.connectorId));
  return { revokedUpstream, deletedLocally: true };
}
