/**
 * Pure, zero-Electron URL classifiers for YouTube playback, Google Sign-In,
 * BotGuard companion endpoints, and generic OAuth/OIDC/SAML identity flows.
 * Kept in a standalone module so pure services and unit tests (e.g., `webMcp.ts`,
 * `toolExecutor.ts`, `adblockEngine.ts`) never pull in `electron` at import time.
 */

export function isYouTubePlaybackUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "accounts.youtube.com" || host.endsWith(".accounts.youtube.com")) {
      return false;
    }
    return (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be" ||
      host.endsWith(".youtu.be") ||
      host === "youtube-nocookie.com" ||
      host.endsWith(".youtube-nocookie.com") ||
      host === "googlevideo.com" ||
      host.endsWith(".googlevideo.com") ||
      host === "ytimg.com" ||
      host.endsWith(".ytimg.com")
    );
  } catch {
    return false;
  }
}

const GOOGLE_ACCOUNTS_HOST_RE =
  /^(?:[a-z0-9-]+\.)?accounts\.google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_IDENTITY_HOST_RE =
  /^(?:myaccount|gds|ogs|apis)\.google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_RECAPTCHA_HOST_RE =
  /^(?:www\.)?(?:google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})|recaptcha\.net)$/i;

export function isGoogleAuthSignInUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      GOOGLE_ACCOUNTS_HOST_RE.test(host) ||
      host === "accounts.youtube.com" ||
      host.endsWith(".accounts.youtube.com") ||
      host === "myaccount.google.com" ||
      host === "gds.google.com"
    ) {
      return true;
    }
    if (
      GOOGLE_RECAPTCHA_HOST_RE.test(host) &&
      /^\/recaptcha(?:\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isGoogleIdentityOrAuthUrl(rawUrl: string): boolean {
  if (isGoogleAuthSignInUrl(rawUrl)) return true;
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      GOOGLE_IDENTITY_HOST_RE.test(host) ||
      host === "clients6.google.com" ||
      host.endsWith(".clients6.google.com") ||
      host === "oauth2.googleapis.com" ||
      host === "identitytoolkit.googleapis.com" ||
      host === "securetoken.googleapis.com"
    );
  } catch {
    return false;
  }
}

const GOOGLE_ROOT_HOST_RE = /^(?:www\.)?google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;

/**
 * Matches BotGuard attestation, telemetry, static script, and challenge companion
 * endpoints hit during Google Sign-In page load and identifier ("Next") submission.
 * Kept separate from `isGoogleAuthSignInUrl` so unrelated Google pages are never
 * switched into Firefox UA mode, while keeping `Sec-CH-UA`, preload injection, and
 * adblock exemptions consistent throughout the sign-in + BotGuard flow.
 */
export function isGoogleAuthCompanionUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "jnn-pa.googleapis.com" ||
      host === "waa-pa.clients6.google.com" ||
      host === "signaler-pa.clients6.google.com" ||
      host === "people-pa.clients6.google.com" ||
      host === "ogads-pa.clients6.google.com" ||
      host === "identity.googleapis.com" ||
      host === "iamcredentials.googleapis.com" ||
      host === "ssl.gstatic.com" ||
      host === "www.gstatic.com" ||
      host === "csp.withgoogle.com" ||
      host === "content.googleapis.com"
    ) {
      return true;
    }
    if (host === "play.google.com" && /^\/log(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    if (GOOGLE_ROOT_HOST_RE.test(host) && /^\/(?:js\/bg|gsi)(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const PROTECTED_IDENTITY_HOST_SUFFIXES = [
  "accounts.google.com",
  "accounts.youtube.com",
  "myaccount.google.com",
  "gds.google.com",
  "ogs.google.com",
  "www.recaptcha.net",
  "oauth2.googleapis.com",
  "identitytoolkit.googleapis.com",
  "securetoken.googleapis.com",
  "clients6.google.com",
  "apis.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "auth0.com",
  "okta.com",
  "oktapreview.com",
  "onelogin.com",
  "duosecurity.com",
  "b2clogin.com",
  "clerk.accounts.dev",
  "challenges.cloudflare.com",
  "js.stripe.com",
  "checkout.stripe.com",
] as const;

const AUTH_SUBDOMAIN_PREFIX_RE = /^(?:accounts?|auth|login|signin|sign-in|sso|id|oauth2?|identity)\./i;
const AUTH_PATH_SEGMENT_RE =
  /\/(?:oauth2?|auth|signin|sign-in|login|logout|sso|saml|oidc|authorize|consent|challenge|checkpoint|mfa|2fa|webauthn|gsi|recaptcha|__\/auth)(?:[/?#._-]|$)/i;
const AUTH_QUERY_PARAM_RE =
  /^(?:client_id|redirect_uri|response_type|code_challenge|samlrequest|samlresponse|id_token|oauth_token|connection|flowname|flowentry)$/i;

/**
 * Globally detects OAuth, OIDC, SAML, identity-provider, and anti-abuse challenge flows
 * from URL semantics (subdomains, paths, standard protocol query params, and identity hosts)
 * without hardcoding individual consumer websites.
 */
export function isAuthOrIdentityFlowUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  if (isGoogleIdentityOrAuthUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      PROTECTED_IDENTITY_HOST_SUFFIXES.some(
        (candidate) => host === candidate || host.endsWith(`.${candidate}`),
      )
    ) {
      return true;
    }
    if (AUTH_SUBDOMAIN_PREFIX_RE.test(host)) {
      return true;
    }
    if (AUTH_PATH_SEGMENT_RE.test(parsed.pathname)) {
      return true;
    }
    for (const key of parsed.searchParams.keys()) {
      if (AUTH_QUERY_PARAM_RE.test(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isProtectedIdentityHost(rawUrl: string): boolean {
  return isAuthOrIdentityFlowUrl(rawUrl);
}
