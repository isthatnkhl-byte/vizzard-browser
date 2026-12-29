import { spawn } from "node:child_process";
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
import { INCOGNITO_WORKSPACE_ID, type WorkspaceNetworkConfig } from "../shared/types";
import { VpnManager } from "../electron/main/network/vpnManager";
import {
  generateWireGuardKeyPair,
  isPrivateOrLoopbackPeerHost,
  registerAnonymousWarpProfile,
} from "../electron/main/network/warpRegistrar";
import { parseWireGuardConfig } from "../electron/main/network/wireguardParser";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-p3-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 3 Deep Audit & Benchmarks (Cloudflare WARP & Zero False-Green Leak Verification)", () => {
  it("blocks insecure registration URLs, spoofed private/loopback endpoints, reflected keys, and minimizes telemetry", async () => {
    const serverKeys = generateWireGuardKeyPair();

    await expect(
      registerAnonymousWarpProfile({ regUrl: "http://api.cloudflareclient.com/v0a2158/reg" }),
    ).rejects.toThrow(/non-HTTPS/i);

    for (const evilHost of [
      "127.0.0.1:2408",
      "10.0.0.1:2408",
      "169.254.169.254:2408",
      "192.168.1.50:2408",
      "172.16.5.5:2408",
      "[::1]:2408",
      "[fd00::1]:2408",
      "localhost:2408",
    ]) {
      const evilFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "dev",
            config: {
              interface: { addresses: { v4: "172.16.0.2" } },
              peers: [{ public_key: serverKeys.publicKey, endpoint: { v4: evilHost } }],
            },
          }),
          { status: 200 },
        ),
      );
      await expect(
        registerAnonymousWarpProfile({ fetchFn: evilFetch as unknown as typeof fetch }),
        `Expected rejection for endpoint ${evilHost}`,
      ).rejects.toThrow(/private\/loopback|Invalid/i);
    }

    // Verify self-reflected key rejection (Peer PublicKey === sent client key)
    const reflectFetch = vi.fn(async (_u: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body || "{}"));
      expect(sent.fcm_token).toBe("");
      return new Response(
        JSON.stringify({
          id: "dev-reflect",
          config: {
            interface: { addresses: { v4: "172.16.0.2" } },
            peers: [{ public_key: sent.key, endpoint: { v4: "162.159.193.1:2408" } }],
          },
        }),
        { status: 200 },
      );
    });
    await expect(
      registerAnonymousWarpProfile({ fetchFn: reflectFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/omitted a valid peer public key/i);

    // Verify real Cloudflare response shape with `:0` port & `ports: [2408, 500]`
    const zeroPortFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "warp-zero-port",
          config: {
            interface: { addresses: { v4: "172.16.0.2", v6: "2606:4700:110::2" } },
            peers: [
              {
                public_key: serverKeys.publicKey,
                endpoint: {
                  v4: "162.159.192.5:0",
                  v6: "[2606:4700:d0::a29f:c005]:0",
                  host: "engage.cloudflareclient.com:2408",
                  ports: [2408, 500, 1701, 4500],
                },
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );
    const zeroPortRes = await registerAnonymousWarpProfile({
      fetchFn: zeroPortFetch as unknown as typeof fetch,
    });
    expect(parseWireGuardConfig(zeroPortRes.rawWireGuardConfig).endpoint).toBe("162.159.192.5:2408");

    // Transient HTTP 503 retries gracefully and succeeds on second attempt
    let attempts = 0;
    const retryFetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) return new Response("unavailable", { status: 503 });
      return new Response(
        JSON.stringify({
          id: "warp-retry-ok",
          config: {
            interface: { addresses: { v4: "172.16.0.88" } },
            peers: [{ public_key: serverKeys.publicKey, endpoint: { v4: "162.159.193.1:2408" } }],
          },
        }),
        { status: 200 },
      );
    });
    const okRes = await registerAnonymousWarpProfile({
      fetchFn: retryFetch as unknown as typeof fetch,
      maxRetries: 1,
    });
    expect(attempts).toBe(2);
    expect(okRes.deviceId).toBe("warp-retry-ok");
    expect(parseWireGuardConfig(okRes.rawWireGuardConfig).endpoint).toBe("162.159.193.1:2408");
    expect(isPrivateOrLoopbackPeerHost("162.159.193.1")).toBe(false);
  });

  it("coalesces concurrent WARP registrations and catches false-green WARP, Tor-consensus, Incognito DNS & localhost bypass leaks", async () => {
    const dir = makeTempDir();
    const tunnelsDir = path.join(dir, "tunnels");
    fs.mkdirSync(path.join(tunnelsDir, "wireproxy"), { recursive: true });
    fs.mkdirSync(path.join(tunnelsDir, "tor"), { recursive: true });
    const wpName = process.platform === "win32" ? "wireproxy.exe" : "wireproxy";
    const torName = process.platform === "win32" ? "tor.exe" : "tor";
    fs.writeFileSync(path.join(tunnelsDir, "wireproxy", wpName), "placeholder");
    fs.writeFileSync(path.join(tunnelsDir, "tor", torName), "placeholder");

    const fakeDaemon = path.join(dir, "fake-daemon.cjs");
    fs.writeFileSync(
      fakeDaemon,
      [
        'const fs = require("fs");',
        'const net = require("net");',
        'const argv = process.argv;',
        'if (argv.includes("-c")) {',
        '  const conf = fs.readFileSync(argv[argv.indexOf("-c") + 1], "utf8");',
        '  const port = Number(conf.match(/BindAddress\\s*=\\s*127\\.0\\.0\\.1:(\\d+)/)[1]);',
        '  net.createServer((s) => s.end()).listen(port, "127.0.0.1");',
        '} else if (argv.includes("-f")) {',
        '  const torrc = fs.readFileSync(argv[argv.indexOf("-f") + 1], "utf8");',
        '  const sPort = Number(torrc.match(/SocksPort 127\\.0\\.0\\.1:(\\d+)/)[1]);',
        '  const cPort = Number(torrc.match(/ControlPort 127\\.0\\.0\\.1:(\\d+)/)[1]);',
        '  net.createServer((s) => s.end()).listen(sPort, "127.0.0.1");',
        '  net.createServer((s) => s.end()).listen(cPort, "127.0.0.1", () => console.log("Bootstrapped 100% (done)"));',
        '}',
        'setInterval(() => {}, 1000);',
      ].join("\n"),
    );

    const peerKeys = generateWireGuardKeyPair();
    let regCalls = 0;
    const warpApiFetch = vi.fn(async () => {
      regCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return new Response(
        JSON.stringify({
          id: "warp-shared-1",
          config: {
            interface: { addresses: { v4: "172.16.0.77" } },
            peers: [{ public_key: peerKeys.publicKey, endpoint: { v4: "162.159.193.1:2408" } }],
          },
        }),
        { status: 200 },
      );
    });

    let activeProxyRule = "";
    let forceLocalBypass = false;
    let traceMode: "warp-on" | "warp-off" = "warp-on";
    let torApiIsTor = true;

    const makeSes = () => ({
      setProxy: vi.fn(async (cfg: { mode?: string; proxyRules?: string }) => {
        activeProxyRule = cfg.mode === "fixed_servers" && cfg.proxyRules
          ? cfg.proxyRules.replace("socks5://", "SOCKS5 ")
          : "DIRECT";
      }),
      resolveProxy: vi.fn(async (target: string) => {
        if (forceLocalBypass && target.includes("127.0.0.1")) return "DIRECT";
        return activeProxyRule || "DIRECT";
      }),
      closeAllConnections: vi.fn(async () => {}),
      clearHostResolverCache: vi.fn(async () => {}),
      clearAuthCache: vi.fn(async () => {}),
      fetch: vi.fn(async (url: string) => {
        if (url.includes("check.torproject.org")) {
          return {
            ok: true,
            json: async () => ({ IsTor: torApiIsTor, IP: "185.220.101.4" }),
          };
        }
        return {
          ok: true,
          text: async () =>
            traceMode === "warp-on"
              ? "ip=104.28.10.5\nloc=SG\nwarp=on\n"
              : "ip=203.0.113.2\nloc=IN\nwarp=off\n",
        };
      }),
    });

    const sesWarp = makeSes();
    const sesIncog = makeSes();
    const configs: Record<string, WorkspaceNetworkConfig> = {};

    const vpn = new VpnManager({
      dataDir: dir,
      tunnelsDir,
      resolveSession: (wsId) =>
        wsId === INCOGNITO_WORKSPACE_ID
          ? (sesIncog as unknown as Session)
          : (sesWarp as unknown as Session),
      getActiveWorkspaceId: () => "ws-main",
      getNetworkConfig: (wsId) => configs[wsId],
      // Deliberately skip persisting networkConfig for Incognito to reproduce Incognito state!
      updateNetworkConfig: (wsId, patch) => {
        if (wsId === INCOGNITO_WORKSPACE_ID) return;
        configs[wsId] = { ...(configs[wsId] ?? { proxyMode: "direct", dohPreset: "system" }), ...patch };
      },
      applySessionNetwork: vi.fn(async () => {}),
      applyWebRtcStrictForWorkspace: vi.fn(),
      getAutoTorInIncognito: () => true,
      onStateChanged: vi.fn(),
      fetchFn: warpApiFetch as unknown as typeof fetch,
      spawnFn: ((_b: string, args: string[], o: Record<string, unknown>) =>
        spawn(process.execPath, [fakeDaemon, ...args], o as never)) as unknown as typeof spawn,
    });

    const prevAllowUnattested = process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS;
    process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS = "1";
    try {
      // 0. Pre-tunnel failure (e.g. missing WireGuard profile) must NOT leave Kill Switch orphaned!
      await expect(vpn.connectWorkspace("ws-main", { mode: "wireguard" })).rejects.toThrow(
        /No WireGuard profile/i,
      );
      expect(vpn.killSwitch.isEngaged(sesWarp as unknown as Session)).toBe(false);

      // 1. Concurrent WARP calls coalesce to 1 API request
      const regResults = await Promise.all([
        vpn.registerWarp(),
        vpn.registerWarp(),
        vpn.registerWarp(),
        vpn.registerWarp(),
        vpn.registerWarp(),
        vpn.registerWarp(),
      ]);
      expect(regCalls).toBe(1);
      expect(new Set(regResults.map((p) => p.id)).size).toBe(1);

      // 2. Connect WARP -> verify valid WARP leak report
      await vpn.connectWorkspace("ws-main", { mode: "warp", killSwitch: true, webrtcStrict: true });
      const warpPass = await vpn.checkWorkspaceLeaks("ws-main");
      expect(warpPass.passed).toBe(true);
      expect(warpPass.org).toBe("Cloudflare WARP (on)");
      expect(warpPass.exitIp).toBe("104.28.10.5");
      expect(warpPass.latencyMs).toBeGreaterThanOrEqual(1);

      // 3. Zero false-green: if Cloudflare trace reports warp=off, leak check MUST fail
      traceMode = "warp-off";
      const warpLeaked = await vpn.checkWorkspaceLeaks("ws-main");
      expect(warpLeaked.passed).toBe(false);
      expect(warpLeaked.warnings.some((w) => w.includes("warp=off"))).toBe(true);
      traceMode = "warp-on";

      // 4. Zero false-green: if localhost bypass leaks DIRECT, leak check MUST fail
      forceLocalBypass = true;
      const localBypass = await vpn.checkWorkspaceLeaks("ws-main");
      expect(localBypass.passed).toBe(false);
      expect(localBypass.warnings.some((w) => w.includes("Localhost proxy bypass"))).toBe(true);
      forceLocalBypass = false;

      // 5. Incognito Tor mode (no persisted networkConfig!): DNS isolated MUST still be true & Tor consensus checked
      await vpn.connectWorkspace(INCOGNITO_WORKSPACE_ID, { mode: "tor", killSwitch: true, webrtcStrict: true });
      const torOk = await vpn.checkWorkspaceLeaks(INCOGNITO_WORKSPACE_ID);
      expect(torOk.passed).toBe(true);
      expect(torOk.dnsIsolated).toBe(true);
      expect(torOk.isTorVerified).toBe(true);
      expect(torOk.org).toBe("Tor Exit Consensus");
      expect(torOk.exitIp).toBe("185.220.101.4");

      // If check.torproject.org says IsTor=false -> MUST fail cleanly!
      torApiIsTor = false;
      const torFail = await vpn.checkWorkspaceLeaks(INCOGNITO_WORKSPACE_ID);
      expect(torFail.passed).toBe(false);
      expect(torFail.isTorVerified).toBe(false);
      expect(torFail.warnings.some((w) => w.includes("not routed via Tor"))).toBe(true);
    } finally {
      if (prevAllowUnattested === undefined) delete process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS;
      else process.env.VIZZARD_ALLOW_UNATTESTED_SIDECARS = prevAllowUnattested;
      await vpn.shutdownAll();
    }
  });

  it("Quantitative Benchmark: X25519 keygen, peer-host filtering & anonymous WARP registration throughput", async () => {
    const tKeyStart = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      const kp = generateWireGuardKeyPair();
      if (i === 0) expect(kp.privateKey).not.toBe(kp.publicKey);
      expect(isPrivateOrLoopbackPeerHost("162.159.193.1")).toBe(false);
    }
    const keyMs = performance.now() - tKeyStart;
    console.info(`[BENCHMARK] 1000x X25519 keypair gen + peer-IP screen: ${keyMs.toFixed(1)}ms (${((1000 / keyMs) * 1000).toFixed(0)} ops/s)`);
    expect(keyMs).toBeLessThan(2000);

    const peerKeys = generateWireGuardKeyPair();
    const fastMockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "bench-dev",
          config: {
            interface: { addresses: { v4: "172.16.0.2" } },
            peers: [{ public_key: peerKeys.publicKey, endpoint: { v4: "162.159.193.1:2408" } }],
          },
        }),
        { status: 200 },
      ),
    );
    const tRegStart = performance.now();
    for (let i = 0; i < 200; i += 1) {
      await registerAnonymousWarpProfile({ fetchFn: fastMockFetch as unknown as typeof fetch });
    }
    const regMs = performance.now() - tRegStart;
    console.info(`[BENCHMARK] 200x WARP full registration+parse validation: ${regMs.toFixed(1)}ms (${((200 / regMs) * 1000).toFixed(0)} ops/s)`);
    expect(regMs).toBeLessThan(2000);
    expect(net.isIP("162.159.193.1")).toBe(4);
  });
});
