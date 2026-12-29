import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { isPublicAddress, isPublicIpv4Address, type AddressResolver } from "../network/ssrfGuard";

const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const family = isIP(host);
  if (family === 4) {
    return host.startsWith("127.");
  }
  if (family === 6) {
    try {
      const normal = new URL(`http://[${host}]`).hostname.slice(1, -1).toLowerCase();
      if (normal === "::1") return true;
      const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normal);
      if (v4Mapped) {
        const high = parseInt(v4Mapped[1]!, 16);
        return (high >> 8) === 127;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
  onChunk?: (byteLength: number) => void,
): Promise<string> {
  const rawContentLen = res.headers.get("content-length");
  if (rawContentLen) {
    const parsedLen = Number(rawContentLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Response exceeded the ${maxBytes}-byte limit.`);
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        signal.throwIfAborted();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded the ${maxBytes}-byte limit.`);
      }
      if (onChunk) {
        try {
          onChunk(value.byteLength);
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        }
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return merged.toString("utf8");
}

async function resolvePinnedAddress(
  url: URL,
  allowLoopback = true,
  resolver?: AddressResolver,
): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isLoopbackHost(host)) {
    if (!allowLoopback) {
      throw new Error("Private or loopback network destinations are blocked.");
    }
    if (isIP(host) === 4 || isIP(host) === 6) return host;
    return "127.0.0.1";
  }
  const resolveHost = resolver ?? ((h: string) => lookup(h, { all: true, verbatim: true }));
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await resolveHost(host);
  if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new Error("The remote service resolves to a private or reserved network address.");
  }
  // Prefer IPv4 when both families are returned to avoid IPv6 blackhole stalls on Windows networks.
  const ipv4 = addresses.find((item) => isIP(item.address) === 4);
  return (ipv4 ?? addresses[0]!).address;
}

export { isPublicIpv4Address, isPublicAddress };

function validateUrl(value: string, allowLoopback = true, requireHttps = false): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Enter a valid service URL.");
  }
  if (url.hash) {
    throw new Error("Endpoints must use HTTPS, or HTTP on localhost, without embedded credentials or fragments.");
  }
  url.hash = "";
  if (!(["https:", "http:"].includes(url.protocol)) || url.username || url.password) {
    throw new Error("Endpoints must use HTTPS, or HTTP on localhost, without embedded credentials or fragments.");
  }
  if (url.protocol === "http:" && (requireHttps || (allowLoopback && !isLoopbackHost(url.hostname)))) {
    throw new Error("Remote MCP endpoints must use HTTPS.");
  }
  if (!allowLoopback && isLoopbackHost(url.hostname)) {
    throw new Error("Loopback destinations are blocked.");
  }
  return url;
}

async function requestOnce(
  url: URL,
  init: RequestInit,
  redirectsLeft: number,
  options: {
    allowLoopback?: boolean;
    pinnedAddress?: string;
    resolver?: AddressResolver;
    maxResponseBytes?: number;
  } = {},
): Promise<Response> {
  const allowLoopback = options.allowLoopback !== false;
  const maxResponseBytes =
    typeof options.maxResponseBytes === "number" && options.maxResponseBytes > 0
      ? Math.min(options.maxResponseBytes, MAX_RESPONSE_BYTES * 2)
      : MAX_RESPONSE_BYTES;
  const address =
    !allowLoopback && options.pinnedAddress && isPublicAddress(options.pinnedAddress)
      ? options.pinnedAddress
      : await resolvePinnedAddress(url, allowLoopback, options.resolver);
  let requestBody: Buffer = Buffer.alloc(0);
  if (init.body) {
    if (typeof init.body === "string") {
      if (Buffer.byteLength(init.body, "utf8") > MAX_REQUEST_BYTES) {
        throw new Error("The MCP request body is too large.");
      }
      requestBody = Buffer.from(init.body, "utf8");
    } else if (Buffer.isBuffer(init.body) || ArrayBuffer.isView(init.body)) {
      if (init.body.byteLength > MAX_REQUEST_BYTES) {
        throw new Error("The MCP request body is too large.");
      }
      requestBody = Buffer.from(init.body.buffer as ArrayBuffer, init.body.byteOffset, init.body.byteLength);
    } else if (init.body instanceof ArrayBuffer) {
      if (init.body.byteLength > MAX_REQUEST_BYTES) {
        throw new Error("The MCP request body is too large.");
      }
      requestBody = Buffer.from(init.body);
    } else {
      const reader = new Response(init.body as BodyInit).body?.getReader();
      if (reader) {
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > MAX_REQUEST_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error("The MCP request body is too large.");
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        requestBody = Buffer.concat(chunks, total);
      }
    }
  }
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", "Vizzard-MCP/1.0");
  const signal = init.signal ?? undefined;
  signal?.throwIfAborted();

  return await new Promise<Response>((resolve, reject) => {
    let incoming: IncomingMessage | undefined;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      fn();
    };
    const onAbort = () => {
      const reason = signal?.reason ?? new Error("The MCP request was cancelled.");
      incoming?.destroy(reason);
      outgoing.destroy(reason);
      finish(() => reject(reason));
    };
    const timer = setTimeout(() => {
      const reason = new Error("The MCP request exceeded its 60-second timeout.");
      incoming?.destroy(reason);
      outgoing.destroy(reason);
      finish(() => reject(reason));
    }, REQUEST_TIMEOUT_MS);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = request(
      url,
      {
        method: init.method ?? "GET",
        headers: Object.fromEntries(headers.entries()),
        maxHeaderSize: 16_384,
        signal,
        lookup: (_hostname, lookupOpts, callback) => {
          if (lookupOpts.all) callback(null, [{ address, family: isIP(address) }]);
          else callback(null, address, isIP(address));
        },
      },
      (response) => {
        incoming = response;
        const status = response.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          const location = response.headers.location;
          const redirectHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (!allowLoopback && name.toLowerCase() === "set-cookie") continue;
            if (typeof value === "string") redirectHeaders.set(name, value);
            else if (Array.isArray(value)) for (const item of value) redirectHeaders.append(name, item);
          }
          response.destroy();
          if (init.redirect === "manual") {
            finish(() => resolve(new Response(null, { status, headers: redirectHeaders })));
            return;
          }
          if (!location || redirectsLeft <= 0 || init.redirect === "error") {
            finish(() => reject(new Error("The MCP endpoint redirected; configure its final HTTPS URL directly.")));
            return;
          }
          let next: URL;
          try {
            next = new URL(location, url);
            validateUrl(next.href, allowLoopback);
          } catch {
            finish(() => reject(new Error("The remote endpoint redirected to an invalid address.")));
            return;
          }
          if (url.protocol === "https:" && next.protocol !== "https:") {
            finish(() => reject(new Error("HTTPS-to-HTTP redirect downgrade was blocked.")));
            return;
          }
          if (!isLoopbackHost(url.hostname) && isLoopbackHost(next.hostname)) {
            finish(() => reject(new Error("Remote-to-loopback redirect was blocked.")));
            return;
          }
          const nextHeaders = new Headers(headers);
          let nextMethod = init.method ?? "GET";
          let nextBody: RequestInit["body"] = init.body;
          if (status === 301 || status === 302 || status === 303) {
            if (!["GET", "HEAD"].includes(nextMethod.toUpperCase())) {
              nextMethod = "GET";
              nextBody = undefined;
              nextHeaders.delete("content-length");
              nextHeaders.delete("content-type");
            }
          }
          if (next.origin !== url.origin) {
            for (const sensitiveHeader of [
              "authorization",
              "cookie",
              "proxy-authorization",
              "x-api-key",
              "x-auth-token",
              "x-access-token",
              "x-goog-api-key",
              "x-csrf-token",
              "x-xsrf-token",
              "private-token",
              "api-key",
              "x-amz-security-token",
              "mcp-session-id",
            ]) {
              nextHeaders.delete(sensitiveHeader);
            }
            if ((status === 307 || status === 308) && requestBody.byteLength > 0) {
              finish(() => reject(new Error("Cross-origin body redirect was blocked.")));
              return;
            }
          }
          finish(() => {
            void requestOnce(
              next,
              { ...init, method: nextMethod, body: nextBody, headers: nextHeaders },
              redirectsLeft - 1,
              { allowLoopback, resolver: options.resolver, maxResponseBytes },
            ).then(resolve, reject);
          });
          return;
        }
        const outputHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (!allowLoopback && name.toLowerCase() === "set-cookie") continue;
          if (typeof value === "string") outputHeaders.set(name, value);
          else if (Array.isArray(value)) for (const item of value) outputHeaders.append(name, item);
        }
        const contentLenHeader = outputHeaders.get("content-length");
        if (contentLenHeader) {
          const declaredLen = Number(contentLenHeader);
          if (Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
            const reason = new Error(`The remote service response exceeded the ${maxResponseBytes}-byte limit.`);
            response.destroy(reason);
            finish(() => reject(reason));
            return;
          }
        }
        let size = 0;
        const limiter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            size += chunk.byteLength;
            if (size > maxResponseBytes) {
              const overflowErr = new Error(`The remote service response exceeded the ${maxResponseBytes}-byte limit.`);
              response.destroy(overflowErr);
              cb(overflowErr);
              return;
            }
            cb(null, chunk);
          },
        });
        response.once("error", (error) => limiter.destroy(error));
        limiter.once("error", () => response.destroy());
        const bodyStream = [204, 205, 304].includes(status)
          ? (response.resume(), null)
          : (Readable.toWeb(response.pipe(limiter)) as ReadableStream);
        finish(() => resolve(new Response(bodyStream, { status, headers: outputHeaders })));
      },
    );
    outgoing.once("error", (error) => finish(() => reject(error)));
    outgoing.end(requestBody);
  });
}

export function createSafeRemoteFetch(opts: {
  allowLoopback: boolean;
  requireHttps?: boolean;
}): typeof fetch {
  return async (input, init = {}) => {
    const request = new Request(input, init);
    const url = validateUrl(request.url, opts.allowLoopback, Boolean(opts.requireHttps));
    const requestedRedirect =
      init.redirect ?? (input instanceof Request ? input.redirect : undefined);
    return await requestOnce(url, {
      method: request.method,
      headers: request.headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      signal: request.signal,
      redirect:
        requestedRedirect === "error"
          ? "error"
          : requestedRedirect === "manual"
            ? "manual"
            : "follow",
    }, 5, { allowLoopback: opts.allowLoopback });
  };
}

export const safeRemoteFetch: typeof fetch = createSafeRemoteFetch({ allowLoopback: true });

/**
 * Cookie-free SSRF-hardened fetch exclusively for public internet requests (`publicWeb.ts`):
 * blocks all loopback/private IPs and strips cookies/credentials across hops.
 */
export async function safePublicFetchResolved(
  input: string | URL | Request,
  init: RequestInit = {},
  opts: { pinnedAddress?: string; resolver?: AddressResolver; maxResponseBytes?: number } = {},
): Promise<Response> {
  const request = new Request(input, init);
  const url = validateUrl(request.url, false);
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  const requestedRedirect =
    init.redirect ?? (input instanceof Request ? input.redirect : undefined);
  return await requestOnce(url, {
    method: request.method,
    headers,
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    signal: request.signal,
    redirect:
      requestedRedirect === "error"
        ? "error"
        : requestedRedirect === "manual"
          ? "manual"
          : "follow",
  }, 5, {
    allowLoopback: false,
    pinnedAddress: opts.pinnedAddress,
    resolver: opts.resolver,
    maxResponseBytes: opts.maxResponseBytes,
  });
}

export const safePublicFetch: typeof fetch = async (input, init = {}) => {
  return await safePublicFetchResolved(input, init);
};

export function validateMcpEndpoint(value: string): string {
  return validateUrl(value).href;
}

