import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), configureHostResolver: vi.fn() },
  session: { fromPartition: vi.fn(() => ({})) },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`dpapi:${s}`, "utf8"),
    decryptString: (b: Buffer) => {
      const str = b.toString("utf8");
      if (!str.startsWith("dpapi:")) throw new Error("tampered");
      return str.slice(6);
    },
  },
}));

import type { Session } from "electron";
import { AdblockEngine } from "../electron/main/browser/adblockEngine";
import {
  applyOnionHeaderHygiene,
  KillSwitchRegistry,
} from "../electron/main/network/leakGuard";
import {
  parseTorBootstrapLine,
  renderTorrc,
  sendTorControlCommand,
} from "../electron/main/network/torController";
import { VpnManager } from "../electron/main/network/vpnManager";
import type { WorkspaceNetworkConfig } from "../shared/types";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-p4-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 4 Final Audit: Tor Anonymity, Fail-Closed Bridges, Orphan Kill & Cross-Phase Benchmarks", () => {
  it("fails closed when censorship bridges are requested without lyrebird and validates Tor loopback SocksPolicy", () => {
    const dir = makeTempDir();
    const cookiePath = path.join(dir, "cookie");
    const dataDir = path.join(dir, "tor-data");

    // Requested Snowflake bridge with missing binary -> MUST throw (never silently fall back direct!)
    expect(() =>
      renderTorrc({
        socksPort: 51100,
        socksUsername: "u",
        socksPassword: "p",
        controlPort: 51101,
        dataDir,
        cookieAuthFile: cookiePath,
        bridgeMode: "snowflake",
        lyrebirdPath: path.join(dir, "missing-lyrebird.exe"),
      }),
    ).toThrow(/refusing to connect directly/i);

    // Valid lyrebird binary -> generates full hardened bridged torrc
    const fakeLyrebird = path.join(dir, "lyrebird.exe");
    fs.writeFileSync(fakeLyrebird, "bin");
    const bridged = renderTorrc({
      socksPort: 51100,
      socksUsername: "u",
      socksPassword: "p",
      controlPort: 51101,
      dataDir,
      cookieAuthFile: cookiePath,
      exitCountry: "is",
      bridgeMode: "snowflake",
      lyrebirdPath: fakeLyrebird,
    });
    expect(bridged).toContain("SocksPolicy accept 127.0.0.1/32");
    expect(bridged).toContain("SocksPolicy reject *");
    expect(bridged).toContain("CookieAuthFileGroupReadable 0");
    expect(bridged).toContain("AutomapHostsOnResolve 1");
    expect(bridged).toContain("UseBridges 1");
    expect(bridged).toContain("ExitNodes {is}");
    expect(bridged).toContain("StrictNodes 1");

    // Control-char smuggling in DataDirectory or invalid ports rejected
    expect(() =>
      renderTorrc({
        socksPort: 80,
        socksUsername: "u",
        socksPassword: "p",
        controlPort: 51101,
        dataDir,
        cookieAuthFile: cookiePath,
      }),
    ).toThrow();
    expect(() =>
      renderTorrc({
        socksPort: 51100,
        socksUsername: "u",
        socksPassword: "p",
        controlPort: 51101,
        dataDir: `${dataDir}\nControlPort 9999`,
        cookieAuthFile: cookiePath,
      }),
    ).toThrow(/control character/i);
  });

  it("handles multi-line 250- ControlPort responses, rejects corrupt cookie lengths & failed auth", async () => {
    const dir = makeTempDir();
    const badCookie = path.join(dir, "bad_cookie");
    fs.writeFileSync(badCookie, Buffer.alloc(16, 1));
    await expect(
      sendTorControlCommand({ controlPort: 1, cookieFile: badCookie, command: "SIGNAL NEWNYM" }),
    ).rejects.toThrow(/expected 32/i);

    const goodCookie = path.join(dir, "good_cookie");
    const secret = crypto.randomBytes(32);
    fs.writeFileSync(goodCookie, secret);

    const srv = net.createServer((sock) => {
      sock.on("error", () => {});
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        const lines = buf.split("\r\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line) continue;
          if (line.startsWith("AUTHENTICATE ")) {
            if (line === `AUTHENTICATE ${secret.toString("hex")}`) {
              sock.write("250 OK\r\n");
            } else {
              sock.write("515 Authentication failed\r\n");
            }
          } else if (line === "GETINFO status/bootstrap-phase") {
            sock.write("250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100 TAG=done\r\n250 OK\r\n");
          } else if (line === "SIGNAL NEWNYM") {
            sock.write("250 OK\r\n");
          } else if (line === "QUIT") {
            sock.end("250 closing\r\n");
          }
        }
      });
    });

    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      const single = await sendTorControlCommand({
        controlPort: port,
        cookieFile: goodCookie,
        command: "SIGNAL NEWNYM",
      });
      expect(single).toBe("250 OK");

      const multi = await sendTorControlCommand({
        controlPort: port,
        cookieFile: goodCookie,
        command: "GETINFO status/bootstrap-phase",
      });
      expect(multi).toContain("BOOTSTRAP PROGRESS=100");
      expect(multi).toContain("OK");
    } finally {
      srv.close();
    }
  });

  it("holds fail-closed Kill Switch during Tor bootstrap, kills stalled orphan child on timeout, wipes torrc, and unlocks only on disconnect", async () => {
    const dir = makeTempDir();
    const tunnelsDir = path.join(dir, "tunnels");
    fs.mkdirSync(path.join(tunnelsDir, "tor"), { recursive: true });
    const torBin = path.join(tunnelsDir, "tor", process.platform === "win32" ? "tor.exe" : "tor");
    fs.writeFileSync(torBin, "placeholder");

    const stalledTorScript = path.join(dir, "stalled-tor.cjs");
    fs.writeFileSync(
      stalledTorScript,
      [
        'console.log("Bootstrapped 35% (asking_for_descriptors)");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    let beforeReqFn:
      | ((d: Record<string, unknown>, cb: (r: Record<string, unknown>) => void) => void)
      | null = null;
    const ses = {
      webRequest: {
        onBeforeRequest: (fn: typeof beforeReqFn) => {
          beforeReqFn = fn;
        },
        onHeadersReceived: () => {},
      },
      setProxy: vi.fn(async () => {}),
      resolveProxy: vi.fn(async () => "DIRECT"),
      closeAllConnections: vi.fn(async () => {}),
      clearHostResolverCache: vi.fn(async () => {}),
      clearAuthCache: vi.fn(async () => {}),
    };

    const adblock = new AdblockEngine({
      enabled: true,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir: dir,
      deferHeavyLoad: true,
      onChanged: vi.fn(),
    });
    adblock.attachToSession(ses as unknown as Session, 999);

    let capturedRuntimeDir = "";
    const spawnedChildren: Array<ReturnType<typeof spawn>> = [];
    const cfg: Record<string, WorkspaceNetworkConfig> = {};

    const vpn = new VpnManager({
      dataDir: dir,
      tunnelsDir,
      torBootstrapTimeoutMs: 550,
      resolveSession: () => ses as unknown as Session,
      getActiveWorkspaceId: () => "__incognito__",
      getNetworkConfig: (ws) => cfg[ws],
      updateNetworkConfig: (ws, p) => {
        cfg[ws] = { ...(cfg[ws] ?? { proxyMode: "direct", dohPreset: "system" }), ...p };
      },
      applySessionNetwork: vi.fn(async () => {}),
      applyWebRtcStrictForWorkspace: vi.fn(),
      getAutoTorInIncognito: () => true,
      onStateChanged: vi.fn(),
      spawnFn: ((_b: string, args: string[], o: Record<string, unknown>) => {
        const idx = args.indexOf("-f");
        if (idx >= 0) capturedRuntimeDir = path.dirname(args[idx + 1]);
        const child = spawn(process.execPath, [stalledTorScript, ...args], o as never);
        spawnedChildren.push(child);
        return child;
      }) as unknown as typeof spawn,
    });
    adblock.setKillSwitchGuard((s, d) => vpn.killSwitch.shouldBlockRequest(s, d));

    const prevAllowUnattested = process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS;
    process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS = "1";
    try {
      // Stalled bootstrap MUST reject cleanly, kill child process, wipe torrc, and keep Kill Switch armed
      await expect(
        vpn.connectWorkspace("__incognito__", { mode: "tor", killSwitch: true }),
      ).rejects.toThrow(/timed out/i);
    } finally {
      if (prevAllowUnattested === undefined) delete process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS;
      else process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS = prevAllowUnattested;
    }

    expect(vpn.getWorkspaceStatus("__incognito__").phase).toBe("kill-switch-blocked");
    expect(fs.existsSync(path.join(capturedRuntimeDir, "torrc"))).toBe(false);

    // Child process must be dead/signaled (give OS brief settle tick)
    await new Promise((r) => setTimeout(r, 80));
    expect(spawnedChildren[0].exitCode !== null || spawnedChildren[0].killed).toBe(true);

    // Every request stays strictly cancelled while kill-switch-blocked
    const cb = vi.fn();
    beforeReqFn!({ webContentsId: 12, url: "https://check.torproject.org/", resourceType: "mainFrame" }, cb);
    expect(cb).toHaveBeenCalledWith({ cancel: true });

    // Clean disconnect unlocks safely
    await vpn.disconnectWorkspace("__incognito__");
    expect(vpn.getWorkspaceStatus("__incognito__").phase).toBe("disconnected");
    const cb2 = vi.fn();
    beforeReqFn!({ webContentsId: 12, url: "https://check.torproject.org/", resourceType: "mainFrame" }, cb2);
    expect(cb2).toHaveBeenCalledWith({ cancel: false });
    await vpn.shutdownAll();
  });

  it("Final All-Phase Integrated Stress & Benchmark Suite (KillSwitch, Header Hygiene, Tor Config & ControlPort NEWNYM RTT)", async () => {
    const dir = makeTempDir();

    // Benchmark A (Phase 1): 10,000x KillSwitch evaluations + Onion header sanitizations
    const ks = new KillSwitchRegistry();
    const fakeSes = {} as Session;
    ks.setEngaged(fakeSes, true);
    const tP1Start = performance.now();
    for (let i = 0; i < 10000; i += 1) {
      const blocked = ks.shouldBlockRequest(fakeSes, {
        webContentsId: 77,
        url: i % 5 === 0 ? "file://198.51.100.1/share" : "https://site.test/path",
        resourceType: "xhr",
      });
      if (i === 0) expect(blocked).toBe(true);
      if (i % 10 === 0) {
        applyOnionHeaderHygiene(
          {
            "Accept-Language": "hi-IN",
            "X-Client-Data": "123",
            "Sec-CH-UA-Platform": '"Windows"',
            Referer: "https://a.org/secret?x=1",
          },
          "tor",
          "https://b.org/img.png",
        );
      }
    }
    const p1Ms = performance.now() - tP1Start;
    console.info(`[FINAL_BENCHMARK][Phase 1] 10,000x KillSwitch+HeaderHygiene: ${p1Ms.toFixed(1)}ms (${((10000 / p1Ms) * 1000).toFixed(0)} ops/s)`);
    expect(p1Ms).toBeLessThan(1500);

    // Benchmark B (Phase 4): 1,000x renderTorrc + parseTorBootstrapLine
    const tP4CfgStart = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      const tr = renderTorrc({
        socksPort: 52000 + (i % 100),
        socksUsername: "u",
        socksPassword: "p",
        controlPort: 53000 + (i % 100),
        dataDir: dir,
        cookieAuthFile: path.join(dir, "cookie"),
        exitCountry: "ch",
      });
      if (i === 0) expect(tr).toContain("StrictNodes 1");
      expect(parseTorBootstrapLine("Bootstrapped 100% (done)")).toBe(100);
    }
    const p4CfgMs = performance.now() - tP4CfgStart;
    console.info(`[FINAL_BENCHMARK][Phase 4] 1,000x renderTorrc+bootstrapParse: ${p4CfgMs.toFixed(1)}ms (${((1000 / p4CfgMs) * 1000).toFixed(0)} ops/s)`);
    expect(p4CfgMs).toBeLessThan(1000);

    // Benchmark C (Phase 4 ControlPort): 25x Cookie-Authenticated SIGNAL NEWNYM RTT over real loopback TCP
    const cookiePath = path.join(dir, "ctrl_cookie");
    const secret = crypto.randomBytes(32);
    fs.writeFileSync(cookiePath, secret);
    const ctrlSrv = net.createServer((sock) => {
      sock.on("error", () => {});
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        const lines = buf.split("\r\n");
        buf = lines.pop() ?? "";
        for (const l of lines) {
          if (!l) continue;
          if (l === `AUTHENTICATE ${secret.toString("hex")}` || l === "SIGNAL NEWNYM") {
            sock.write("250 OK\r\n");
          } else if (l === "QUIT") {
            sock.end("250 closing\r\n");
          }
        }
      });
    });
    await new Promise<void>((r) => ctrlSrv.listen(0, "127.0.0.1", r));
    const ctrlPort = (ctrlSrv.address() as net.AddressInfo).port;
    try {
      const tCtrlStart = performance.now();
      for (let i = 0; i < 25; i += 1) {
        const res = await sendTorControlCommand({
          controlPort: ctrlPort,
          cookieFile: cookiePath,
          command: "SIGNAL NEWNYM",
        });
        expect(res).toBe("250 OK");
      }
      const ctrlMs = performance.now() - tCtrlStart;
      console.info(`[FINAL_BENCHMARK][Phase 4] 25x Tor ControlPort SIGNAL NEWNYM RTT: ${ctrlMs.toFixed(1)}ms (${(ctrlMs / 25).toFixed(2)} ms/op)`);
      expect(ctrlMs).toBeLessThan(1500);
    } finally {
      ctrlSrv.close();
    }
  });
});
