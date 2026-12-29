import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { TorBridgeMode } from "../../../shared/types";

export interface TorrcOptions {
  socksPort: number;
  socksUsername: string;
  socksPassword: string;
  controlPort: number;
  dataDir: string;
  cookieAuthFile: string;
  exitCountry?: string;
  bridgeMode?: TorBridgeMode;
  lyrebirdPath?: string | null;
}

const VALID_COUNTRY_CODE = /^[a-z]{2}$/;

/**
 * Validates and normalizes an ISO 3166-1 alpha-2 exit country code (e.g. "us", "nl", "de").
 */
export function normalizeExitCountry(raw?: string): string | undefined {
  const clean = (raw || "").trim().toLowerCase();
  if (!clean) return undefined;
  return VALID_COUNTRY_CODE.test(clean) ? clean : undefined;
}

/**
 * Escapes Tor control quoted arguments safely.
 */
function sanitizeTorValue(val: string): string {
  if (/[\x00-\x1f\x7f]/.test(val)) {
    throw new Error("Invalid control character in Tor config value.");
  }
  return val;
}

/**
 * Builds a locked-down `torrc` file pinned strictly to 127.0.0.1 with per-auth &
 * per-destination circuit isolation, strict loopback SocksPolicy, and CookieAuthentication.
 * Refuses to fall back silently when censorship bridges are explicitly requested but missing.
 */
function quoteTorPath(rawPath: string): string {
  const cleaned = sanitizeTorValue(rawPath);
  const normalized = process.platform === "win32" ? cleaned.replace(/\\/g, "/") : cleaned;
  if (!/[\s"#;\\]/.test(normalized)) return normalized;
  return `"${normalized.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function renderTorrc(opts: TorrcOptions): string {
  if (!Number.isInteger(opts.socksPort) || opts.socksPort < 1024 || opts.socksPort > 65535) {
    throw new Error(`Invalid Tor SocksPort: ${opts.socksPort}`);
  }
  if (!Number.isInteger(opts.controlPort) || opts.controlPort < 1024 || opts.controlPort > 65535) {
    throw new Error(`Invalid Tor ControlPort: ${opts.controlPort}`);
  }

  const lines: string[] = [
    `SocksPort 127.0.0.1:${opts.socksPort} IsolateSOCKSAuth IsolateDestAddr IsolateDestPort`,
    "SocksPolicy accept 127.0.0.1/32",
    "SocksPolicy reject *",
    `ControlPort 127.0.0.1:${opts.controlPort}`,
    "CookieAuthentication 1",
    "CookieAuthFileGroupReadable 0",
    `CookieAuthFile ${quoteTorPath(opts.cookieAuthFile)}`,
    `DataDirectory ${quoteTorPath(opts.dataDir)}`,
    "ClientOnly 1",
    "DNSPort 0",
    "AutomapHostsOnResolve 1",
    "AvoidDiskWrites 1",
    "DisableDebuggerAttachment 1",
  ];

  const country = normalizeExitCountry(opts.exitCountry);
  if (country) {
    lines.push(`ExitNodes {${country}}`, "StrictNodes 1");
  }

  if (opts.bridgeMode && opts.bridgeMode !== "none") {
    if (!opts.lyrebirdPath || !fs.existsSync(opts.lyrebirdPath)) {
      throw new Error(
        `Requested ${opts.bridgeMode} censorship bridge transport (lyrebird) was not found; refusing to connect directly without bridges.`,
      );
    }
    if (opts.bridgeMode === "snowflake") {
      lines.push(
        "UseBridges 1",
        `ClientTransportPlugin snowflake exec ${quoteTorPath(opts.lyrebirdPath)}`,
        "Bridge snowflake 192.0.2.3:80 2B280B23E1107BB62ABFC40DDCC8824814F80A72 fingerprint=2B280B23E1107BB62ABFC40DDCC8824814F80A72 url=https://1098762253.rsc.cdn77.org/ fronts=www.cdn77.com,www.phpmyadmin.net ice=stun:stun.l.google.com:19302,stun:stun.antisip.com:3478,stun:stun.bluesip.net:3478,stun:stun.dus.net:3478,stun:stun.epygi.com:3478,stun:stun.sonetel.com:3478,stun:stun.uls.co.za:3478,stun:stun.voipgate.com:3478,stun:stun.voys.nl:3478 utls-imitate=hellorandomizedalpn",
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Extracts integer bootstrap percentage (0-100) from Tor stdout status lines.
 */
export function parseTorBootstrapLine(line: string): number | null {
  const match = line.match(/Bootstrapped\s+(\d{1,3})%/i);
  if (!match) return null;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return pct;
}

/**
 * Authenticates over Tor's loopback ControlPort using the binary `control_auth_cookie`
 * and executes a single-line or multi-line (`250-` ... `250 OK`) ControlPort command.
 */
export async function sendTorControlCommand(opts: {
  controlPort: number;
  cookieFile: string;
  command: string;
  timeoutMs?: number;
}): Promise<string> {
  if (!fs.existsSync(opts.cookieFile)) {
    throw new Error("Tor control auth cookie not ready yet.");
  }
  const cookieBuf = fs.readFileSync(opts.cookieFile);
  if (cookieBuf.length !== 32) {
    throw new Error(`Invalid Tor control auth cookie size (${cookieBuf.length} bytes; expected 32).`);
  }
  const cookieHex = cookieBuf.toString("hex");
  const cleanCmd = sanitizeTorValue(opts.command).trim();

  return await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: opts.controlPort });
    let buffer = "";
    let step: "auth" | "cmd" | "done" = "auth";
    const replyLines: string[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Tor ControlPort timed out."));
    }, opts.timeoutMs ?? 5000);

    const finishErr = (err: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.on("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));

    socket.on("connect", () => {
      socket.write(`AUTHENTICATE ${cookieHex}\r\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\r\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        if (!line.startsWith("250")) {
          finishErr(new Error(`Tor ControlPort rejected command: ${line}`));
          return;
        }
        // Multi-line intermediate reply ("250-...") -> accumulate until final "250 ..."
        const isFinal250 = line === "250" || line.startsWith("250 ");
        if (!isFinal250) {
          if (step === "cmd") {
            replyLines.push(line.slice(4));
          }
          continue;
        }
        if (step === "auth") {
          step = "cmd";
          socket.write(`${cleanCmd}\r\n`);
        } else if (step === "cmd") {
          step = "done";
          clearTimeout(timer);
          socket.write("QUIT\r\n");
          socket.end();
          if (replyLines.length === 0) {
            resolve(line);
          } else {
            if (line.length > 4) replyLines.push(line.slice(4));
            resolve(replyLines.join("\n"));
          }
          return;
        }
      }
    });
  });
}

/**
 * Locates the Tor binary's sibling pluggable transport executable (`lyrebird.exe`) if bundled.
 */
export function findBundledLyrebirdPath(torBinaryPath: string): string | null {
  const torDir = path.dirname(torBinaryPath);
  const candidates =
    process.platform === "win32"
      ? [
          path.join(torDir, "pluggable_transports", "lyrebird.exe"),
          path.join(torDir, "lyrebird.exe"),
        ]
      : [
          path.join(torDir, "pluggable_transports", "lyrebird"),
          path.join(torDir, "lyrebird"),
        ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}
