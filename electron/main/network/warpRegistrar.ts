import crypto from "node:crypto";
import net from "node:net";
import {
  isValidWireGuardKey,
  parseWireGuardConfig,
  parseWireGuardEndpoint,
  validateCidr,
} from "./wireguardParser";
import { isPublicAddress } from "./ssrfGuard";

export interface WarpRegistrationResult {
  deviceId: string;
  rawWireGuardConfig: string;
  endpointHost: string;
  exitLabel: string;
  v4Address: string;
  v6Address: string;
}

const DEFAULT_WARP_REG_URL = "https://api.cloudflareclient.com/v0a2158/reg";

/**
 * Generates an X25519 WireGuard keypair natively via Node `crypto` JWK export
 * (exact 32-byte scalar + public key encoded as 44-char standard Base64).
 */
export function generateWireGuardKeyPair(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const jwkPriv = privateKey.export({ format: "jwk" }) as { d?: string };
  const jwkPub = publicKey.export({ format: "jwk" }) as { x?: string };
  if (!jwkPriv.d || !jwkPub.x) {
    throw new Error("Failed to export X25519 keypair.");
  }
  const privB64 = Buffer.from(jwkPriv.d, "base64url").toString("base64");
  const pubB64 = Buffer.from(jwkPub.x, "base64url").toString("base64");
  if (!isValidWireGuardKey(privB64) || !isValidWireGuardKey(pubB64)) {
    throw new Error("Generated X25519 keypair failed WireGuard format validation.");
  }
  return { privateKey: privB64, publicKey: pubB64 };
}

/**
 * Blocks loopback / link-local / private peer endpoints returned in untrusted WARP API payloads.
 */
export function isPrivateOrLoopbackPeerHost(rawHost: string): boolean {
  const host = (rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "::" ||
    host === "0.0.0.0"
  ) {
    return true;
  }
  if (net.isIP(host) !== 0 && !isPublicAddress(host)) {
    return true;
  }
  return false;
}

function normalizeWarpEndpoint(
  rawV4?: string,
  rawHost?: string,
  ports?: number[],
): string {
  const fallback = "engage.cloudflareclient.com:2408";
  const preferredPort =
    Array.isArray(ports)
      ? ports.find((p) => Number.isInteger(p) && p >= 1 && p <= 65535) ?? 2408
      : 2408;

  const candidate = (rawV4 || rawHost || fallback).trim();
  if (!candidate) return fallback;

  let withPort = candidate;
  if (candidate.endsWith(":0")) {
    withPort = `${candidate.slice(0, -2)}:${preferredPort}`;
  } else if (candidate.startsWith("[") && candidate.endsWith("]")) {
    withPort = `${candidate}:${preferredPort}`;
  } else if (!candidate.includes(":")) {
    withPort = `${candidate}:${preferredPort}`;
  }

  const parsed = parseWireGuardEndpoint(withPort);
  if (isPrivateOrLoopbackPeerHost(parsed.host)) {
    throw new Error(`Refusing private/loopback WARP endpoint returned by API: ${parsed.host}`);
  }
  return net.isIPv6(parsed.host) ? `[${parsed.host}]:${parsed.port}` : `${parsed.host}:${parsed.port}`;
}

/**
 * Anonymously registers a zero-account Cloudflare WARP WireGuard profile and
 * returns a validated, sanitized `.conf` string ready for encrypted local storage.
 */
export async function registerAnonymousWarpProfile(opts?: {
  fetchFn?: typeof fetch;
  regUrl?: string;
  maxRetries?: number;
}): Promise<WarpRegistrationResult> {
  const fetchImpl = opts?.fetchFn ?? fetch;
  const regUrl = opts?.regUrl ?? DEFAULT_WARP_REG_URL;

  let parsedRegUrl: URL;
  try {
    parsedRegUrl = new URL(regUrl);
  } catch {
    throw new Error("Invalid WARP registration URL.");
  }
  if (parsedRegUrl.protocol !== "https:") {
    throw new Error(`Refusing insecure non-HTTPS WARP registration endpoint: ${regUrl}`);
  }

  const keys = generateWireGuardKeyPair();
  const installId = crypto.randomBytes(11).toString("hex");
  const tos = new Date().toISOString().replace(/\.\d{3}Z$/, ".000Z");
  const maxAttempts = Math.min(3, Math.max(1, (opts?.maxRetries ?? 1) + 1));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetchImpl(regUrl, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "CF-Client-Version": "a-6.11-2223",
          "User-Agent": "okhttp/3.12.1",
        },
        body: JSON.stringify({
          key: keys.publicKey,
          install_id: installId,
          fcm_token: "",
          tos,
          type: "Android",
          locale: "en_US",
        }),
      });

      if (!res.ok) {
        const retryAfterSec = Number(res.headers.get("retry-after") || "0");
        const canRetryTransient =
          attempt < maxAttempts &&
          ((res.status === 429 && retryAfterSec > 0 && retryAfterSec <= 2) ||
            res.status === 502 ||
            res.status === 503);
        if (canRetryTransient) {
          const waitMs =
            res.status === 429 && retryAfterSec > 0 ? retryAfterSec * 1000 : 120 * attempt;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        if (res.status === 429) {
          throw new Error(
            "Cloudflare WARP rate-limited anonymous registration. Try importing a WireGuard .conf or retrying shortly.",
          );
        }
        throw new Error(`WARP registration failed (${res.status} ${res.statusText}).`);
      }

      const maxBytes = 256 * 1024;
      const contentLen = Number(res.headers.get("content-length") || "0");
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new Error("WARP registration response exceeded 256 KiB limit.");
      }
      let rawText: string;
      const reader = res.body?.getReader();
      if (reader) {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {});
              throw new Error("WARP registration response exceeded 256 KiB limit.");
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
      } else {
        rawText = await res.text();
        if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
          throw new Error("WARP registration response exceeded 256 KiB limit.");
        }
      }
      const data = JSON.parse(rawText) as {
        id?: string;
        config?: {
          interface?: { addresses?: { v4?: string; v6?: string } };
          peers?: Array<{
            public_key?: string;
            endpoint?: { v4?: string; v6?: string; host?: string; ports?: number[] };
          }>;
        };
      };

      const peer = data?.config?.peers?.[0];
      const peerPubKey = (peer?.public_key || "").trim();
      if (!isValidWireGuardKey(peerPubKey) || peerPubKey === keys.publicKey) {
        throw new Error("WARP response omitted a valid peer public key.");
      }

      const endpointNormalized = normalizeWarpEndpoint(
        peer?.endpoint?.v4,
        peer?.endpoint?.host,
        peer?.endpoint?.ports,
      );
      const rawV4 = (data?.config?.interface?.addresses?.v4 || "172.16.0.2").trim();
      const rawV6 = (data?.config?.interface?.addresses?.v6 || "").trim();

      const validV4 = validateCidr(rawV4);
      const validV6 = rawV6 ? validateCidr(rawV6) : "";
      const addresses = validV6 ? [validV4, validV6] : [validV4];

      const rawWireGuardConfig = [
        "[Interface]",
        `PrivateKey = ${keys.privateKey}`,
        `Address = ${addresses.join(", ")}`,
        "DNS = 1.1.1.1",
        "MTU = 1280",
        "",
        "[Peer]",
        `PublicKey = ${peerPubKey}`,
        `Endpoint = ${endpointNormalized}`,
        "AllowedIPs = 0.0.0.0/0, ::/0",
        "PersistentKeepalive = 25",
        "",
      ].join("\n");

      // Self-verify synthesized config passes strict WireGuard parser checks
      const validated = parseWireGuardConfig(rawWireGuardConfig);

      return {
        deviceId: data?.id || installId,
        rawWireGuardConfig,
        endpointHost: validated.endpointHost,
        exitLabel: "Cloudflare WARP (Nearest PoP)",
        v4Address: validV4.split("/")[0],
        v6Address: validV6 ? validV6.split("/")[0] : "",
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  throw new Error("WARP registration exhausted retries.");
}
