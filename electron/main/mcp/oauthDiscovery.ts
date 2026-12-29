import crypto from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  auth,
  refreshAuthorization,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createSafeRemoteFetch, isLoopbackHost, safeRemoteFetch } from "./safeRemoteFetch";

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 43124;
const CALLBACK_PATH = "/oauth/callback";
const AUTH_TIMEOUT_MS = 5 * 60_000;

export interface PersistedOAuthState {
  redirectUri: string;
  scope?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  expiresAt?: number;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
}

function safeAuthorizationUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The MCP authorization server returned an invalid sign-in URL.");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) || url.username || url.password) {
    throw new Error("The MCP authorization server returned an unsafe sign-in URL.");
  }
  return url;
}

function createProvider(
  state: PersistedOAuthState,
  csrfState: string,
  onAuthorizationUrl?: (url: URL) => void,
): OAuthClientProvider {
  const clientInfo = state.clientInformation;
  return {
    redirectUrl: state.redirectUri,
    clientMetadata: {
      client_name: "Vizzard",
      redirect_uris: [state.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: clientInfo && "client_secret" in clientInfo && clientInfo.client_secret ? "client_secret_post" : "none",
      ...(state.scope ? { scope: state.scope } : {}),
    },
    state: () => csrfState,
    clientInformation: () => state.clientInformation,
    saveClientInformation: (clientInformation) => {
      state.clientInformation = clientInformation;
    },
    tokens: () => state.tokens,
    saveTokens: (tokens) => {
      state.tokens = tokens;
      state.expiresAt = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
    },
    redirectToAuthorization: (url) => onAuthorizationUrl?.(safeAuthorizationUrl(url.href)),
    saveCodeVerifier: (verifier) => {
      state.verifier = verifier;
    },
    codeVerifier: () => {
      if (!state.verifier) throw new Error("The MCP authorization request expired. Connect again.");
      return state.verifier;
    },
    saveDiscoveryState: (discovery) => {
      state.discovery = discovery;
    },
    discoveryState: () => state.discovery,
    invalidateCredentials: (scope) => {
      if (scope === "all" || scope === "client") state.clientInformation = undefined;
      if (scope === "all" || scope === "tokens") {
        state.tokens = undefined;
        state.expiresAt = undefined;
      }
      if (scope === "all" || scope === "verifier") state.verifier = undefined;
      if (scope === "all" || scope === "discovery") state.discovery = undefined;
    },
    validateResourceURL: async (serverUrl, resource) => {
      if (!resource) return undefined;
      const server = new URL(serverUrl);
      const parsed = new URL(resource);
      const serverLocal =
        server.hostname === "127.0.0.1" || server.hostname === "localhost" || server.hostname === "[::1]";
      if (parsed.username || parsed.password) {
        throw new Error("The OAuth resource identifier must not contain embedded credentials.");
      }
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && serverLocal)) {
        throw new Error("The OAuth resource identifier uses an unsafe scheme.");
      }
      const sameOrigin = parsed.origin === server.origin;
      if (!sameOrigin) {
        throw new Error("The OAuth resource identifier does not match the connected MCP service.");
      }
      return parsed;
    },
  };
}

interface AuthorizationResult {
  code: string;
  state: string;
}

interface CallbackListener {
  port: number;
  redirectUri: string;
  waitForCode: () => Promise<AuthorizationResult>;
  close: () => Promise<void>;
}

async function bindCallbackListener(
  expectedState: string,
  allowEphemeralFallback: boolean,
  signal: AbortSignal,
  onCallbackCompleted?: (outcome: { ok: boolean }) => void,
): Promise<CallbackListener> {
  let server: Server | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;
  let settleResolve: ((res: AuthorizationResult) => void) | undefined;
  let settleReject: ((err: unknown) => void) | undefined;
  let settled = false;

  const finishClose = async () => {
    if (abortListener) {
      signal.removeEventListener("abort", abortListener);
      abortListener = undefined;
    }
    if (timeout) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  };

  const resultPromise = new Promise<AuthorizationResult>((resolve, reject) => {
    settleResolve = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
  });
  resultPromise.catch(() => {});

  const tryBind = (portToBind: number): Promise<number> =>
    new Promise<number>((resolvePort, rejectPort) => {
      let actualPort = portToBind;
      const listener = createServer((req, res) => {
        const host = req.headers.host;
        const peer = req.socket.remoteAddress?.replace(/^::ffff:/, "").toLowerCase();
        const validHost =
          host === `${CALLBACK_HOST}:${actualPort}` || host === `localhost:${actualPort}`;
        if (
          req.method !== "GET" ||
          req.url?.split("?", 1)[0] !== CALLBACK_PATH ||
          !validHost ||
          (peer !== "127.0.0.1" && peer !== "::1")
        ) {
          res.writeHead(404, { "Cache-Control": "no-store", Connection: "close" });
          res.end("Not found.");
          return;
        }
        const url = new URL(req.url, `http://${CALLBACK_HOST}:${actualPort}`);
        const receivedState = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code") ?? "";
        const providerError = url.searchParams.get("error");
        const providerDesc = (url.searchParams.get("error_description") ?? "")
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .trim()
          .slice(0, 160);
        const stateMatches =
          /^[A-Za-z0-9_-]{43}$/.test(receivedState) &&
          crypto.timingSafeEqual(Buffer.from(expectedState), Buffer.from(receivedState));
        if (!stateMatches) {
          res.writeHead(400, {
            "Cache-Control": "no-store",
            Connection: "close",
            "Content-Type": "text/plain; charset=utf-8",
          });
          res.end("Authorization state did not match. Return to Vizzard and try again.");
          return;
        }
        if (providerError) {
          res.writeHead(400, {
            "Cache-Control": "no-store",
            Connection: "close",
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end(
            `<!doctype html><html><head><meta charset="utf-8"><title>Authorization Declined — Vizzard</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111216;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif}.card{padding:28px 32px;border:1px solid #3f2830;border-radius:14px;background:#17191f;max-width:420px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#9ca3af;margin:0}</style></head><body><div class="card"><h1>Sign-in not completed</h1><p>You can close this tab and return to Vizzard.</p></div></body></html>`,
          );
          try {
            onCallbackCompleted?.({ ok: false });
          } catch {
            // Ignore focus-restore errors
          }
          const detail = providerDesc ? `: ${providerDesc}` : "";
          settleReject?.(new Error(`MCP authorization was declined (${providerError.slice(0, 80)}${detail}).`));
          return;
        }
        if (!code || code.length > 4096 || /[\u0000-\u001f\u007f]/.test(code)) {
          res.writeHead(400, {
            "Cache-Control": "no-store",
            Connection: "close",
            "Content-Type": "text/plain; charset=utf-8",
          });
          res.end("The MCP service returned an invalid authorization code.");
          try {
            onCallbackCompleted?.({ ok: false });
          } catch {
            // Ignore focus-restore errors
          }
          settleReject?.(new Error("The MCP service returned an invalid authorization code."));
          return;
        }
        res.writeHead(200, {
          "Cache-Control": "no-store",
          Connection: "close",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Connected to Vizzard</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111216;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif}.card{padding:28px 32px;border:1px solid #262932;border-radius:14px;background:#17191f;max-width:420px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#9ca3af;margin:0}</style></head><body><div class="card"><h1>Connected to Vizzard</h1><p>Sign-in succeeded. You can close this tab and return to Vizzard.</p></div><script>try{window.close()}catch{}</script></body></html>`,
        );
        try {
          onCallbackCompleted?.({ ok: true });
        } catch {
          // Ignore focus-restore errors
        }
        settleResolve?.({ code, state: receivedState });
      });
      listener.requestTimeout = 10_000;
      listener.headersTimeout = 5_000;
      listener.once("error", (err) => {
        if (server === listener) {
          settleReject?.(err);
        } else {
          listener.close(() => {});
          rejectPort(err);
        }
      });
      listener.listen(portToBind, CALLBACK_HOST, () => {
        const addr = listener.address();
        if (!addr || typeof addr === "string") {
          listener.close(() => {});
          rejectPort(new Error("Could not bind OAuth callback listener."));
          return;
        }
        actualPort = addr.port;
        server = listener;
        resolvePort(actualPort);
      });
    });

  let boundPort: number;
  try {
    boundPort = await tryBind(CALLBACK_PORT);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE" && allowEphemeralFallback) {
      boundPort = await tryBind(0);
    } else if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
      throw new Error(`OAuth callback port ${CALLBACK_PORT} is already in use by another sign-in flow.`);
    } else {
      throw err;
    }
  }

  abortListener = () => settleReject?.(signal.reason ?? new Error("MCP sign-in was cancelled."));
  if (signal.aborted) {
    abortListener();
  } else {
    signal.addEventListener("abort", abortListener, { once: true });
  }
  timeout = setTimeout(
    () => settleReject?.(new Error("MCP sign-in timed out. Start the connection again.")),
    AUTH_TIMEOUT_MS,
  );
  timeout.unref();

  return {
    port: boundPort,
    redirectUri: `http://${CALLBACK_HOST}:${boundPort}${CALLBACK_PATH}`,
    waitForCode: async () => {
      try {
        return await resultPromise;
      } finally {
        await finishClose();
      }
    },
    close: finishClose,
  };
}

function normalizeOAuthFailure(error: unknown, hadClientId: boolean): Error {
  const message = error instanceof Error ? error.message : String(error ?? "OAuth authorization failed.");
  if (
    !hadClientId &&
    /does not support dynamic client registration|registration_endpoint|invalid_client|registration_not_supported|client_id.*required/i.test(
      message,
    )
  ) {
    return new Error(
      "CLIENT_ID_REQUIRED: This service does not support automatic OAuth registration. Enter an OAuth Client ID (or switch to API token) to connect.",
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function beginMcpOAuth(
  endpoint: string,
  options: {
    scope?: string;
    clientId?: string;
    clientSecret?: string;
    signal?: AbortSignal;
    openAuthorizationUrl: (url: string, signal?: AbortSignal) => Promise<void>;
    onCallbackCompleted?: (outcome: { ok: boolean }) => void;
    fetchFn?: FetchLike;
  },
): Promise<PersistedOAuthState> {
  const csrfState = crypto.randomBytes(32).toString("base64url");
  const callbackController = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => {
    callbackController.abort(externalSignal?.reason ?? new Error("MCP sign-in was cancelled."));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw externalSignal.reason instanceof Error
        ? externalSignal.reason
        : new Error("MCP sign-in was cancelled.");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const listener = await bindCallbackListener(
    csrfState,
    !options.clientId?.trim(),
    callbackController.signal,
    options.onCallbackCompleted,
  );

  try {
    const hadClientId = Boolean(options.clientId?.trim());
    const state: PersistedOAuthState = {
      redirectUri: listener.redirectUri,
      ...(options.scope?.trim() ? { scope: options.scope.trim() } : {}),
      ...(options.clientId?.trim()
        ? {
            clientInformation: {
              client_id: options.clientId.trim(),
              ...(options.clientSecret ? { client_secret: options.clientSecret } : {}),
            } as OAuthClientInformationMixed,
          }
        : {}),
    };
    const serverIsLoopback = (() => {
      try {
        return isLoopbackHost(new URL(endpoint).hostname);
      } catch {
        return false;
      }
    })();
    const fetchFn =
      options.fetchFn ??
      (serverIsLoopback ? safeRemoteFetch : createSafeRemoteFetch({ allowLoopback: false, requireHttps: true }));
    let authorizationUrl: URL | undefined;
    const provider = createProvider(state, csrfState, (url) => {
      authorizationUrl = url;
    });
    let result: Awaited<ReturnType<typeof auth>>;
    try {
      result = await auth(provider, {
        serverUrl: endpoint,
        ...(state.scope ? { scope: state.scope } : {}),
        fetchFn,
      });
    } catch (err) {
      throw normalizeOAuthFailure(err, hadClientId);
    }
    if (result !== "REDIRECT" || !authorizationUrl) {
      throw new Error("The MCP service did not start an interactive OAuth sign-in.");
    }
    const pendingCode = listener.waitForCode();
    pendingCode.catch(() => {});
    try {
      await options.openAuthorizationUrl(authorizationUrl.href, callbackController.signal);
    } catch (openErr) {
      const msg = openErr instanceof Error && openErr.message ? openErr.message : "Vizzard could not open the MCP sign-in page.";
      callbackController.abort(new Error(msg));
      await pendingCode.catch(() => {});
      throw new Error(msg);
    }
    const callback = await pendingCode;
    if (callback.state !== csrfState) throw new Error("MCP OAuth state validation failed.");
    let completed: Awaited<ReturnType<typeof auth>>;
    try {
      completed = await auth(provider, {
        serverUrl: endpoint,
        authorizationCode: callback.code,
        ...(state.scope ? { scope: state.scope } : {}),
        fetchFn,
      });
    } catch (err) {
      throw normalizeOAuthFailure(err, hadClientId);
    }
    if (completed !== "AUTHORIZED" || !state.tokens?.access_token) {
      throw new Error("The MCP service did not complete OAuth sign-in.");
    }
    state.verifier = undefined;
    return state;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    await listener.close();
  }
}

export async function refreshMcpOAuth(
  endpoint: string,
  state: PersistedOAuthState,
  fetchFn?: FetchLike,
): Promise<PersistedOAuthState> {
  const refreshToken = state.tokens?.refresh_token;
  const clientInformation = state.clientInformation;
  const discovery = state.discovery;
  if (!refreshToken || !clientInformation || !discovery) {
    throw new Error("MCP sign-in expired. Reconnect this service.");
  }
  let endpointLocal = false;
  try {
    const ep = new URL(endpoint);
    const h = ep.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    endpointLocal = h === "localhost" || h === "127.0.0.1" || h === "::1";
  } catch {
    endpointLocal = false;
  }
  const effectiveFetch: FetchLike =
    fetchFn ??
    createSafeRemoteFetch({
      allowLoopback: endpointLocal,
      requireHttps: !endpointLocal,
    });
  const refreshed = await refreshAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.authorizationServerMetadata as OAuthMetadata | undefined,
    clientInformation,
    refreshToken,
    resource: discovery.resourceMetadata?.resource as URL | undefined,
    fetchFn: effectiveFetch,
  });
  state.tokens = {
    ...state.tokens,
    ...refreshed,
    refresh_token: refreshed.refresh_token || state.tokens?.refresh_token,
  };
  state.expiresAt = refreshed.expires_in === undefined ? undefined : Date.now() + refreshed.expires_in * 1000;
  return state;
}

