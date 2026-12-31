import * as dns from "node:dns";
import { lookup } from "node:dns/promises";
import { createServer, request, type OutgoingHttpHeaders } from "node:http";
import { connect, isIP, type LookupFunction, type Socket } from "node:net";

export type AddressResolver = (
  host: string,
) => Promise<Array<{ address: string; family: number }>>;

export function isPublicIpv4Address(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  const [a, b, c] = octets;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/**
 * Verifies an IPv4 or IPv6 literal is globally routable public internet space,
 * blocking loopback, RFC1918 LAN, CGNAT, link-local, metadata, ULA, 6to4, Teredo,
 * IPv6 NAT64 private embedded IPv4, and IPv4-mapped IPv6 addresses.
 */
export function isPublicAddress(address: string): boolean {
  const trimmed = address.trim().replace(/^\[|\]$/g, "");
  if (isIP(trimmed) === 4) return isPublicIpv4Address(trimmed);
  if (isIP(trimmed) !== 6) return false;
  let normal: string;
  try {
    normal = new URL(`http://[${trimmed}]`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return false;
  }
  const nat64 = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normal);
  if (nat64) {
    const [high, low] = [parseInt(nat64[1]!, 16), parseInt(nat64[2]!, 16)];
    return isPublicIpv4Address([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normal);
  if (v4Mapped) {
    const [high, low] = [parseInt(v4Mapped[1]!, 16), parseInt(v4Mapped[2]!, 16)];
    return isPublicIpv4Address([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  return (
    /^[23][0-9a-f]{3}:/.test(normal) &&
    !/^2002:/.test(normal) &&
    !/^2001:(?::|0:|db8:|2:|10:|20:)/.test(normal) &&
    !/^3fff:[0-9a-f]{0,3}:/.test(normal)
  );
}

const systemResolver: AddressResolver = (host) => lookup(host, { all: true, verbatim: true });

export async function resolvePublicHostAddress(
  hostname: string,
  resolver: AddressResolver = systemResolver,
): Promise<string> {
  const host = hostname.replace(/^\[|\]$/g, "").trim();
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host);
  if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new Error("Private or internal network destinations are blocked.");
  }
  return addresses[0]!.address;
}

const connectResolver: AddressResolver = (host) =>
  new Promise((resolve, reject) =>
    dns.lookup(host, { all: true, verbatim: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    ),
  );

/**
 * Node socket `lookup` wrapper pinning resolved public IPs at socket connect time
 * so 0-TTL DNS rebinding against internal endpoints fails deterministically.
 */
export function publicLookup(resolver: AddressResolver = connectResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolver(hostname).then(
      (answers) => {
        const addresses = answers.filter(
          (item) => !options.family || item.family === options.family,
        );
        if (!addresses.length || answers.some((item) => !isPublicAddress(item.address))) {
          return callback(new Error("Private or internal network destinations are blocked."), "");
        }
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
      (error) => callback(error as NodeJS.ErrnoException, ""),
    );
  };
}

export async function publicUrl(
  value: string,
  resolver: AddressResolver = systemResolver,
  options: { allowCustomPorts?: boolean } = {},
): Promise<{ url: URL; address: string }> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid public HTTP or HTTPS URL is required.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (!options.allowCustomPorts && url.port && !["80", "443"].includes(url.port))
  ) {
    throw new Error(
      options.allowCustomPorts
        ? "Public destinations must use HTTP or HTTPS without embedded credentials."
        : "Only public HTTP and HTTPS destinations on ports 80 or 443 are permitted.",
    );
  }
  return { url, address: await resolvePublicHostAddress(url.hostname, resolver) };
}

export function browserUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid HTTP or HTTPS URL is required.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Website addresses must use HTTP or HTTPS without embedded credentials.");
  }
  return url;
}

/**
 * Fast synchronous check for agent requests & Electron `webRequest.onBeforeRequest`:
 * blocks embedded credentials, localhost/local/internal domains, and non-public IP literals.
 */
export function isLiteralPrivateOrLocalUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (
    url.protocol !== "http:" &&
    url.protocol !== "https:" &&
    url.protocol !== "ws:" &&
    url.protocol !== "wss:"
  ) {
    return false;
  }
  if (url.username || url.password) {
    return true;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|traefik\.me)$/.test(host)
  ) {
    return true;
  }
  if (isIP(host)) {
    return !isPublicAddress(host);
  }
  return false;
}

/**
 * Pre-navigation URL & DNS SSRF check for agent browser actions (`tab_open`, `tab_navigate`).
 * Skips direct host DNS resolution when a workspace VPN/Onion proxy tunnel handles DNS upstream,
 * while still enforcing literal private-IP, loopback, credential, and Keep-Out restrictions.
 */
export async function assertPublicAgentUrl(
  rawUrl: string,
  options: {
    vpnActive?: boolean;
    resolver?: AddressResolver;
    isKeepOutBlocked?: (url: string) => { blocked: boolean; pattern?: string };
  } = {},
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  let parsed: URL;
  try {
    parsed = browserUrl(rawUrl);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Invalid URL." };
  }

  const keepOutMatch = options.isKeepOutBlocked?.(parsed.href);
  if (keepOutMatch?.blocked) {
    return {
      ok: false,
      reason: `Blocked by owner Keep-Out rule (${keepOutMatch.pattern ?? parsed.hostname}).`,
    };
  }

  if (isLiteralPrivateOrLocalUrl(parsed.href)) {
    return {
      ok: false,
      reason: "Private, loopback, link-local, or credentialed URLs are blocked for agent navigation.",
    };
  }

  if (!options.vpnActive) {
    try {
      await resolvePublicHostAddress(parsed.hostname, options.resolver);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : "Private or internal network destinations are blocked.",
      };
    }
  }

  return { ok: true, url: parsed };
}

/**
 * Localhost HTTP/CONNECT/WebSocket filtering proxy resolving destination hostnames
 * immediately before opening the upstream socket so 0-TTL DNS rebinding is impossible.
 */
export function createSsrfProxyServer(
  options: {
    privateNetwork?: boolean;
    resolver?: AddressResolver;
    shouldAllowUrl?: (url: URL) => boolean;
  } = {},
) {
  const destination = async (url: URL): Promise<string> => {
    if (options.shouldAllowUrl && !options.shouldAllowUrl(url)) {
      throw new Error("Destination blocked by Keep-Out policy.");
    }
    return options.privateNetwork
      ? url.hostname.replace(/^\[|\]$/g, "")
      : resolvePublicHostAddress(url.hostname, options.resolver ?? systemResolver);
  };

  let server: ReturnType<typeof createServer> | undefined;
  let pending: Promise<string> | undefined;
  let disposed = false;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };

  function url(): Promise<string> {
    if (disposed) return Promise.reject(new Error("The SSRF proxy has stopped."));
    pending ??= new Promise((resolve, reject) => {
      server = createServer(async (incoming, outgoing) => {
        try {
          const target = browserUrl(incoming.url ?? "");
          if (target.protocol !== "http:") throw new Error("Invalid proxy request.");
          const headers: OutgoingHttpHeaders = { ...incoming.headers, host: target.host };
          delete headers["proxy-authorization"];
          delete headers["proxy-connection"];
          const upstream = request(
            {
              host: await destination(target),
              port: target.port || 80,
              method: incoming.method,
              path: target.pathname + target.search,
              headers,
            },
            (response) => {
              outgoing.writeHead(response.statusCode ?? 502, response.headers);
              response.pipe(outgoing);
            },
          );
          upstream.on("socket", track);
          upstream.on("error", () => {
            if (!outgoing.headersSent) outgoing.writeHead(502);
            outgoing.end();
          });
          incoming.pipe(upstream);
        } catch (err) {
          const code = err instanceof Error && err.message.includes("Keep-Out") ? 403 : 400;
          outgoing.writeHead(code);
          outgoing.end("Destination blocked.");
        }
      });

      server.on("connect", async (incoming, socket, head) => {
        try {
          const target = browserUrl(`https://${incoming.url}`);
          if (target.pathname !== "/" || target.search || target.hash) throw new Error();
          const upstream = connect({
            host: await destination(target),
            port: Number(target.port || 443),
          });
          track(upstream);
          upstream.on("close", () => {
            if (!upstream.readableEnded) socket.destroy();
          });
          upstream.on("connect", () => {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
          });
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.destroy());
          socket.on("close", () => upstream.destroy());
        } catch {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        }
      });

      server.on("connection", track);
      server.on("upgrade", async (incoming, socket, head) => {
        try {
          const target = browserUrl(incoming.url ?? "");
          if (target.protocol !== "http:") throw new Error();
          const headers: OutgoingHttpHeaders = { ...incoming.headers, host: target.host };
          delete headers["proxy-authorization"];
          delete headers["proxy-connection"];
          const upstream = request({
            host: await destination(target),
            port: target.port || 80,
            method: incoming.method,
            path: target.pathname + target.search,
            headers,
          });
          upstream.on("socket", track);
          upstream.on("error", () => socket.destroy());
          upstream.on("response", (response) => {
            socket.end(
              `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? "Bad Gateway"}\r\nConnection: close\r\n\r\n`,
            );
            response.resume();
          });
          upstream.on("upgrade", (response, remote, remoteHead) => {
            const rawHeaders = response.rawHeaders
              .flatMap((value, index, values) =>
                index % 2 === 0 ? [`${value}: ${values[index + 1]}\r\n`] : [],
              )
              .join("");
            socket.write(
              `HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? "Switching Protocols"}\r\n${rawHeaders}\r\n`,
            );
            if (remoteHead.length) socket.write(remoteHead);
            if (head.length) remote.write(head);
            remote.on("error", () => socket.destroy());
            socket.on("error", () => remote.destroy());
            socket.on("close", () => remote.destroy());
            remote.pipe(socket).pipe(remote);
          });
          upstream.end();
        } catch {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        }
      });

      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server!.address();
        if (!address || typeof address === "string") {
          return reject(new Error("SSRF proxy could not start."));
        }
        server!.unref();
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    return pending;
  }

  return {
    url,
    async dispose() {
      disposed = true;
      await pending?.catch(() => {});
      for (const socket of sockets) socket.destroy();
      if (server?.listening) {
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  };
}

/**
 * Suppresses WebAuthn / OS passkey prompts inside unattended agent-controlled contexts
 * (`withoutPasskeys` parity with agent-browser).
 */
export const WITHOUT_PASSKEYS_SCRIPT = `(() => {
  try {
    if (typeof location !== 'undefined' && location && location.hostname) {
      const h = String(location.hostname).toLowerCase();
      const p = String(location.pathname || '');
      if (
        /^(?:[a-z0-9-]+\\.)?accounts\\.google\\.(?:[a-z]{2,3}|co\\.[a-z]{2}|com\\.[a-z]{2})$/i.test(h) ||
        /^(?:myaccount|gds|ogs|apis)\\.google\\.(?:[a-z]{2,3}|co\\.[a-z]{2}|com\\.[a-z]{2})$/i.test(h) ||
        h === 'accounts.youtube.com' ||
        h.endsWith('.accounts.youtube.com') ||
        h === 'clients6.google.com' ||
        h.endsWith('.clients6.google.com') ||
        h === 'oauth2.googleapis.com' ||
        h === 'identitytoolkit.googleapis.com' ||
        h === 'securetoken.googleapis.com' ||
        h === 'identity.googleapis.com' ||
        h === 'iamcredentials.googleapis.com' ||
        h === 'jnn-pa.googleapis.com' ||
        h === 'challenges.cloudflare.com' ||
        h === 'hcaptcha.com' ||
        h.endsWith('.hcaptcha.com') ||
        (/^(?:www\\.)?(?:google\\.(?:[a-z]{2,3}|co\\.[a-z]{2}|com\\.[a-z]{2})|recaptcha\\.net)$/i.test(h) &&
          /^\\/(?:recaptcha|js\\/bg|gsi)(?:\\/|$)/i.test(p))
      ) {
        return;
      }
    }
  } catch {}
  if (window.__vzWithoutPasskeysApplied) return;
  Object.defineProperty(window, '__vzWithoutPasskeysApplied', { value: true, configurable: false });
  const container = window.CredentialsContainer && CredentialsContainer.prototype;
  if (container) {
    const unavailable = () =>
      Promise.reject(new DOMException('Passkeys are not available in automated agent mode.', 'NotAllowedError'));
    const { get, create } = container;
    container.get = function (options) {
      return options && options.publicKey ? unavailable() : get.call(this, options);
    };
    container.create = function (options) {
      return options && options.publicKey ? unavailable() : create.call(this, options);
    };
  }
  const key = window.PublicKeyCredential;
  if (!key) return;
  key.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(false);
  key.isConditionalMediationAvailable = () => Promise.resolve(false);
  const capabilities = key.getClientCapabilities;
  if (capabilities) {
    key.getClientCapabilities = () =>
      capabilities.call(key).then((all) => Object.fromEntries(Object.keys(all).map((name) => [name, false])));
  }
})();`;
