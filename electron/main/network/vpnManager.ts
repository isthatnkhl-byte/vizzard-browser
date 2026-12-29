import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Session } from "electron";
import {
  isIncognitoWorkspace,
  type TorBridgeMode,
  type VpnBackendKind,
  type VpnConnectionPhase,
  type VpnLeakCheckResult,
  type VpnProfile,
  type VpnStateSnapshot,
  type VpnWorkspaceStatus,
  type WorkspaceNetworkConfig,
} from "../../../shared/types";
import {
  buildTunnelProxyConfig,
  flushSessionNetworkState,
  KillSwitchRegistry,
  LoopbackProxyAuthRegistry,
  shouldUseStrictWebRtc,
} from "./leakGuard";
import {
  buildFingerprintShieldScript,
  FingerprintShieldRegistry,
  shouldEnableFingerprintShield,
  type FingerprintProfile,
} from "./fingerprintShield";
import { SidecarInstaller } from "./sidecarInstaller";
import {
  findBundledLyrebirdPath,
  normalizeExitCountry,
  parseTorBootstrapLine,
  renderTorrc,
  sendTorControlCommand,
} from "./torController";
import { VpnKeyStore } from "./vpnKeyStore";
import { registerAnonymousWarpProfile } from "./warpRegistrar";
import { renderWireproxyConfig } from "./wireguardParser";

interface ActiveTunnelRuntime {
  workspaceId: string;
  session: Session;
  backend: Exclude<VpnBackendKind, "off">;
  profileId?: string;
  exitLabel: string;
  exitCountry?: string;
  socksPort: number;
  controlPort?: number;
  socksUsername: string;
  socksPassword: string;
  socksAuthEnforced?: boolean;
  runtimeDir: string;
  cookieFile?: string;
  child: ChildProcess | null;
  intentionallyStopped: boolean;
  killSwitch: boolean;
  webrtcStrict: boolean;
  phase: VpnConnectionPhase;
  bootstrapProgress: number;
  circuitEpoch: number;
  error?: string;
  lastLeakCheck?: VpnLeakCheckResult;
  healthTimer: ReturnType<typeof setInterval> | null;
}

export interface VpnManagerOptions {
  dataDir: string;
  tunnelsDir?: string;
  resolveSession: (workspaceId: string) => Session;
  getActiveWorkspaceId: () => string;
  getNetworkConfig: (workspaceId: string) => WorkspaceNetworkConfig | undefined;
  updateNetworkConfig: (workspaceId: string, patch: Partial<WorkspaceNetworkConfig>) => void;
  applySessionNetwork: (workspaceId: string, config?: WorkspaceNetworkConfig) => Promise<void>;
  applyWebRtcStrictForWorkspace: (workspaceId: string, strict: boolean) => void;
  getAutoTorInIncognito: () => boolean;
  getAntiFingerprintEnabled?: () => boolean;
  getHttpsOnlyMode?: () => boolean;
  getAutoOnionRedirect?: () => boolean;
  onStateChanged: (snapshot: VpnStateSnapshot) => void;
  fetchFn?: typeof fetch;
  spawnFn?: typeof spawn;
  torBootstrapTimeoutMs?: number;
}

export async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to bind loopback port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export async function probeLoopbackTcpPort(port: number, timeoutMs = 1500): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.on("connect", () => {
      clearTimeout(timer);
      done(true);
    });
    sock.on("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

export function parseCloudflareTrace(rawText: string): {
  ip?: string;
  loc?: string;
  warp?: string;
} {
  const out: { ip?: string; loc?: string; warp?: string } = {};
  for (const line of rawText.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k === "ip") out.ip = v;
    else if (k === "loc") out.loc = v;
    else if (k === "warp") out.warp = v;
  }
  return out;
}

/**
 * Overwrites a temporary config file with zeros before unlinking so decrypted
 * WireGuard private keys do not linger on disk or unallocated temp blocks.
 */
export function secureWipeFile(filePath: string): void {
  try {
    if (!fs.existsSync(filePath)) return;
    const size = fs.statSync(filePath).size;
    if (size > 0 && size <= 1024 * 1024) {
      fs.writeFileSync(filePath, Buffer.alloc(size, 0));
    }
    fs.unlinkSync(filePath);
  } catch {
    // Ignore best-effort wipe errors on locked descriptors
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function sweepStaleVpnRuntimeDirs(baseTmpDir = os.tmpdir()): number {
  let swept = 0;
  try {
    for (const entry of fs.readdirSync(baseTmpDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const m = entry.name.match(/^vizzard-vpn-(\d+)-/);
      if (!m) continue;
      const ownerPid = Number(m[1]);
      if (isProcessAlive(ownerPid)) continue;
      const dirPath = path.join(baseTmpDir, entry.name);
      secureWipeFile(path.join(dirPath, "wireproxy.conf"));
      secureWipeFile(path.join(dirPath, "torrc"));
      secureWipeFile(path.join(dirPath, "tor-data", "control_auth_cookie"));
      try {
        fs.rmSync(dirPath, { recursive: true, force: true });
        swept += 1;
      } catch {
        // Ignore still-locked temp folders
      }
    }
  } catch {
    // Ignore tmpdir scan failures
  }
  return swept;
}

export class VpnManager {
  readonly keyStore: VpnKeyStore;
  readonly installer: SidecarInstaller;
  readonly killSwitch = new KillSwitchRegistry();
  readonly proxyAuth = new LoopbackProxyAuthRegistry();
  readonly fingerprintShield = new FingerprintShieldRegistry();

  private readonly opts: VpnManagerOptions;
  private readonly spawnImpl: typeof spawn;
  private readonly activeTunnels = new Map<string, ActiveTunnelRuntime>();
  private readonly lastStatusByWs = new Map<string, VpnWorkspaceStatus>();
  private inflightWarpRegistration: Promise<VpnProfile> | null = null;

  constructor(opts: VpnManagerOptions) {
    this.opts = opts;
    this.spawnImpl = opts.spawnFn ?? spawn;
    this.keyStore = new VpnKeyStore(opts.dataDir);
    this.installer = new SidecarInstaller({
      tunnelsDir: opts.tunnelsDir ?? path.join(opts.dataDir, "tunnels"),
      fetchFn: opts.fetchFn,
    });
    sweepStaleVpnRuntimeDirs();
  }

  getVpnModeForSession(targetSession: Session): VpnBackendKind {
    for (const tunnel of this.activeTunnels.values()) {
      if (tunnel.session === targetSession) {
        return tunnel.backend;
      }
    }
    return "off";
  }

  getFingerprintProfileForSession(
    targetSession: Session,
    workspaceIdHint?: string,
  ): FingerprintProfile {
    let circuitEpoch = 0;
    let backend: VpnBackendKind = "off";
    let matchedWsId = workspaceIdHint || "";
    for (const tunnel of this.activeTunnels.values()) {
      if (tunnel.session === targetSession) {
        backend = tunnel.backend;
        circuitEpoch = tunnel.circuitEpoch;
        matchedWsId = tunnel.workspaceId;
        break;
      }
    }
    const enabled = shouldEnableFingerprintShield({
      isIncognito: isIncognitoWorkspace(matchedWsId),
      vpnMode: backend,
      antiFingerprintEnabled: this.opts.getAntiFingerprintEnabled?.() ?? true,
    });
    return this.fingerprintShield.getProfileForSession(targetSession, {
      enabled,
      circuitEpoch,
    });
  }

  getFingerprintScriptForSession(
    targetSession: Session,
    workspaceIdHint?: string,
  ): string {
    return buildFingerprintShieldScript(
      this.getFingerprintProfileForSession(targetSession, workspaceIdHint),
    );
  }

  hasAnyActiveTunnel(): boolean {
    return this.activeTunnels.size > 0;
  }

  isWorkspaceConnected(workspaceId: string): boolean {
    const tunnel = this.activeTunnels.get(workspaceId);
    return Boolean(tunnel && tunnel.phase === "connected");
  }

  getWorkspaceStatus(workspaceId: string): VpnWorkspaceStatus {
    const tunnel = this.activeTunnels.get(workspaceId);
    if (tunnel) {
      return {
        workspaceId,
        backend: tunnel.backend,
        phase: tunnel.phase,
        profileId: tunnel.profileId,
        exitLabel: tunnel.exitLabel,
        exitCountry: tunnel.exitCountry,
        bootstrapProgress: tunnel.bootstrapProgress,
        localSocksPort: tunnel.socksPort,
        latencyMs: tunnel.lastLeakCheck?.latencyMs,
        killSwitchActive: this.killSwitch.isEngaged(tunnel.session),
        killSwitchBlockedCount: this.killSwitch.getBlockedCount(tunnel.session),
        webrtcStrict: tunnel.webrtcStrict,
        antiFingerprintActive: shouldEnableFingerprintShield({
          isIncognito: isIncognitoWorkspace(workspaceId),
          vpnMode: tunnel.backend,
          antiFingerprintEnabled: this.opts.getAntiFingerprintEnabled?.() ?? true,
        }),
        circuitEpoch: tunnel.circuitEpoch,
        error: tunnel.error,
        lastLeakCheck: tunnel.lastLeakCheck,
      };
    }

    const cached = this.lastStatusByWs.get(workspaceId);
    if (cached) return cached;

    const netCfg = this.opts.getNetworkConfig(workspaceId);
    const ses = this.safeResolveSession(workspaceId);
    return {
      workspaceId,
      backend: "off",
      phase: ses && this.killSwitch.isEngaged(ses) ? "kill-switch-blocked" : "disconnected",
      killSwitchActive: ses ? this.killSwitch.isEngaged(ses) : false,
      killSwitchBlockedCount: ses ? this.killSwitch.getBlockedCount(ses) : 0,
      webrtcStrict: shouldUseStrictWebRtc(workspaceId, netCfg),
      antiFingerprintActive: shouldEnableFingerprintShield({
        isIncognito: isIncognitoWorkspace(workspaceId),
        vpnMode: "off",
        antiFingerprintEnabled: this.opts.getAntiFingerprintEnabled?.() ?? true,
      }),
      circuitEpoch: 0,
    };
  }

  getStateSnapshot(): VpnStateSnapshot {
    const workspaces: Record<string, VpnWorkspaceStatus> = {};
    const activeWs = this.opts.getActiveWorkspaceId();
    workspaces[activeWs] = this.getWorkspaceStatus(activeWs);
    for (const wsId of this.activeTunnels.keys()) {
      workspaces[wsId] = this.getWorkspaceStatus(wsId);
    }
    for (const [wsId, st] of this.lastStatusByWs.entries()) {
      if (!workspaces[wsId]) workspaces[wsId] = st;
    }

    return {
      activeWorkspaceId: activeWs,
      workspaces,
      profiles: this.keyStore.listProfiles(),
      autoTorInIncognito: this.opts.getAutoTorInIncognito(),
      antiFingerprintEnabled: this.opts.getAntiFingerprintEnabled?.() ?? true,
      httpsOnlyMode: this.opts.getHttpsOnlyMode?.() ?? true,
      autoOnionRedirect: this.opts.getAutoOnionRedirect?.() ?? false,
      engines: {
        wireproxyInstalled: (() => {
          try {
            return Boolean(this.installer.findInstalledBinary("wireproxy"));
          } catch {
            return false;
          }
        })(),
        torInstalled: (() => {
          try {
            return Boolean(this.installer.findInstalledBinary("tor"));
          } catch {
            return false;
          }
        })(),
        encryptionAvailable: this.keyStore.isEncryptionAvailable(),
      },
    };
  }

  private emitState(): void {
    this.opts.onStateChanged(this.getStateSnapshot());
  }

  private safeResolveSession(workspaceId: string): Session | null {
    try {
      return this.opts.resolveSession(workspaceId);
    } catch {
      return null;
    }
  }

  async registerWarp(): Promise<VpnProfile> {
    if (this.inflightWarpRegistration) {
      return await this.inflightWarpRegistration;
    }
    this.inflightWarpRegistration = (async () => {
      const reg = await registerAnonymousWarpProfile({ fetchFn: this.opts.fetchFn });
      const saved = this.keyStore.saveProfile({
        name: "Cloudflare WARP (Free)",
        backend: "warp",
        rawConfig: reg.rawWireGuardConfig,
        exitLabel: reg.exitLabel,
      });
      this.emitState();
      return saved.profile;
    })().finally(() => {
      this.inflightWarpRegistration = null;
    });
    return await this.inflightWarpRegistration;
  }

  importWireGuardProfile(rawConfig: string, name?: string): {
    profile: VpnProfile;
    strippedDirectives: string[];
  } {
    const res = this.keyStore.saveProfile({
      name: name?.trim() || "Custom WireGuard",
      backend: "wireguard",
      rawConfig,
    });
    this.emitState();
    return res;
  }

  deleteProfile(profileId: string): boolean {
    const removed = this.keyStore.deleteProfile(profileId);
    if (removed) {
      this.emitState();
    }
    return removed;
  }

  /**
   * Connects a workspace session to one of the zero-cost privacy backends (`warp`, `wireguard`, or `tor`).
   * Arms the fail-closed Kill Switch during startup so no request can slip out direct.
   */
  async connectWorkspace(
    workspaceId: string,
    opts: {
      mode: VpnBackendKind;
      profileId?: string;
      exitCountry?: string;
      killSwitch?: boolean;
      webrtcStrict?: boolean;
      torBridgeMode?: TorBridgeMode;
    },
  ): Promise<VpnWorkspaceStatus> {
    if (opts.mode === "off") {
      return await this.disconnectWorkspace(workspaceId);
    }

    const targetSession = this.opts.resolveSession(workspaceId);
    const killSwitchEnabled = opts.killSwitch ?? true;
    const webrtcStrict = isIncognitoWorkspace(workspaceId) ? true : (opts.webrtcStrict ?? true);

    await this.teardownTunnel(workspaceId, false);

    // Validate / register profile BEFORE locking Kill Switch so pre-tunnel errors never leave Kill Switch stuck
    let profileId = opts.profileId;
    if (opts.mode === "warp") {
      let existingWarp = this.keyStore.getWarpProfile();
      if (!existingWarp) {
        existingWarp = await this.registerWarp();
      }
      profileId = existingWarp.id;
    }

    if (opts.mode === "wireguard" && !profileId) {
      const firstWg = this.keyStore.listProfiles().find((p) => p.backend === "wireguard");
      if (!firstWg) {
        throw new Error("No WireGuard profile imported yet. Import a .conf file first.");
      }
      profileId = firstWg.id;
    }

    // Arm fail-closed Kill Switch immediately before allocating tunnel / bootstrapping daemon
    this.killSwitch.setEngaged(targetSession, killSwitchEnabled, () => {
      this.emitState();
    });
    this.opts.applyWebRtcStrictForWorkspace(workspaceId, webrtcStrict);

    const socksPort = await allocateLoopbackPort();
    const controlPort = opts.mode === "tor" ? await allocateLoopbackPort() : undefined;
    const socksUsername = `vz_${crypto.randomBytes(6).toString("hex")}`;
    const socksPassword = crypto.randomBytes(16).toString("hex");
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), `vizzard-vpn-${process.pid}-`));

    this.proxyAuth.register({
      port: socksPort,
      username: socksUsername,
      password: socksPassword,
      session: targetSession,
    });

    const profileMeta = profileId
      ? this.keyStore.listProfiles().find((p) => p.id === profileId)
      : undefined;
    const exitCountry = opts.mode === "tor" ? normalizeExitCountry(opts.exitCountry) : undefined;
    const exitLabel =
      opts.mode === "tor"
        ? exitCountry
          ? `Tor Onion (${exitCountry.toUpperCase()})`
          : "Tor Onion (3-Hop)"
        : profileMeta?.exitLabel || (opts.mode === "warp" ? "Cloudflare WARP" : "WireGuard");

    const runtime: ActiveTunnelRuntime = {
      workspaceId,
      session: targetSession,
      backend: opts.mode,
      profileId,
      exitLabel,
      exitCountry,
      socksPort,
      controlPort,
      socksUsername,
      socksPassword,
      runtimeDir,
      child: null,
      intentionallyStopped: false,
      killSwitch: killSwitchEnabled,
      webrtcStrict,
      phase: "downloading-engine",
      bootstrapProgress: 0,
      circuitEpoch: 1,
      healthTimer: null,
    };

    this.activeTunnels.set(workspaceId, runtime);
    this.opts.updateNetworkConfig(workspaceId, {
      vpnMode: opts.mode,
      vpnProfileId: profileId,
      vpnKillSwitch: killSwitchEnabled,
      vpnWebRtcStrict: webrtcStrict,
      vpnExitCountry: exitCountry,
      torBridgeMode: opts.torBridgeMode ?? "none",
    });
    this.emitState();

    try {
      const proxyCfg = buildTunnelProxyConfig(socksPort);
      await targetSession.setProxy(proxyCfg);
      await this.opts.applySessionNetwork(workspaceId, this.opts.getNetworkConfig(workspaceId));
      await flushSessionNetworkState(targetSession, { clearAuthCache: true });

      if (opts.mode === "tor") {
        await this.startTorProcess(runtime, opts.torBridgeMode ?? "none");
      } else {
        await this.startWireproxyProcess(runtime);
      }

      runtime.phase = "connected";
      runtime.bootstrapProgress = 100;
      runtime.error = undefined;
      // Tunnel is verified ready — disarm transition kill-switch block (runtime crash protection stays active)
      this.killSwitch.setEngaged(targetSession, false);
      this.startHealthWatchdog(runtime);
      this.lastStatusByWs.set(workspaceId, this.getWorkspaceStatus(workspaceId));
      this.emitState();
      return this.getWorkspaceStatus(workspaceId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      runtime.error = msg;
      runtime.phase = killSwitchEnabled ? "kill-switch-blocked" : "error";
      this.killSwitch.setEngaged(targetSession, killSwitchEnabled);
      this.lastStatusByWs.set(workspaceId, this.getWorkspaceStatus(workspaceId));
      this.emitState();
      throw err;
    }
  }

  private async startWireproxyProcess(runtime: ActiveTunnelRuntime): Promise<void> {
    if (!runtime.profileId) {
      throw new Error("Missing profile ID for WireGuard/WARP tunnel.");
    }
    const parsed = this.keyStore.getDecryptedParsedConfig(runtime.profileId);
    if (!parsed) {
      throw new Error("Unable to decrypt stored WireGuard configuration.");
    }

    const binPath = await this.installer.ensureBinary("wireproxy");
    if (runtime.intentionallyStopped) return;

    runtime.phase = "bootstrapping";
    runtime.bootstrapProgress = 35;
    this.emitState();

    const confPath = path.join(runtime.runtimeDir, "wireproxy.conf");
    // Chromium's SOCKS5 client only negotiates No-Auth (0x00) cleanly; bind strictly to
    // ephemeral 127.0.0.1:<port> so external machines cannot reach the socket.
    const rendered = renderWireproxyConfig(parsed, {
      socksPort: runtime.socksPort,
    });
    fs.writeFileSync(confPath, rendered, { encoding: "utf8", mode: 0o600 });

    const child = this.spawnImpl(binPath, ["-c", confPath], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    runtime.child = child;
    this.attachChildLifecycleHandlers(runtime, child);

    // Wait for wireproxy's authenticated 127.0.0.1 SOCKS5 port to begin listening,
    // then zero-fill and unlink the temporary config file immediately from disk.
    const deadline = Date.now() + 12000;
    try {
      while (Date.now() < deadline) {
        if (runtime.intentionallyStopped) {
          throw new Error("Tunnel start cancelled.");
        }
        if (child.exitCode !== null) {
          throw new Error(`wireproxy exited prematurely with code ${child.exitCode}.`);
        }
        if (await probeLoopbackTcpPort(runtime.socksPort, 400)) {
          return;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error("Timed out waiting for wireproxy local SOCKS5 listener.");
    } finally {
      secureWipeFile(confPath);
    }
  }

  private async startTorProcess(
    runtime: ActiveTunnelRuntime,
    bridgeMode: TorBridgeMode,
  ): Promise<void> {
    const binPath = await this.installer.ensureBinary("tor");
    if (runtime.intentionallyStopped) return;

    runtime.phase = "bootstrapping";
    runtime.bootstrapProgress = 5;
    this.emitState();

    const torDataDir = path.join(runtime.runtimeDir, "tor-data");
    fs.mkdirSync(torDataDir, { recursive: true, mode: 0o700 });
    const cookieFile = path.join(torDataDir, "control_auth_cookie");
    runtime.cookieFile = cookieFile;

    const torrcPath = path.join(runtime.runtimeDir, "torrc");
    const lyrebirdPath = bridgeMode === "snowflake" ? findBundledLyrebirdPath(binPath) : null;
    fs.writeFileSync(
      torrcPath,
      renderTorrc({
        socksPort: runtime.socksPort,
        socksUsername: runtime.socksUsername,
        socksPassword: runtime.socksPassword,
        controlPort: runtime.controlPort!,
        dataDir: torDataDir,
        cookieAuthFile: cookieFile,
        exitCountry: runtime.exitCountry,
        bridgeMode,
        lyrebirdPath,
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const child = this.spawnImpl(binPath, ["-f", torrcPath], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    runtime.child = child;

    let bootstrapResolved = false;
    const bootstrapTimeoutMs = Math.max(500, this.opts.torBootstrapTimeoutMs ?? 45000);
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanupListeners = () => {
          child.stdout?.off("data", handleOutput);
          child.stderr?.off("data", handleOutput);
        };

        const timeout = setTimeout(() => {
          if (!bootstrapResolved) {
            cleanupListeners();
            reject(new Error(`Tor bootstrap timed out after ${Math.round(bootstrapTimeoutMs / 1000)}s.`));
          }
        }, bootstrapTimeoutMs);

        const handleOutput = (buf: Buffer) => {
          const text = buf.toString("utf8");
          for (const line of text.split(/\r?\n/)) {
            const pct = parseTorBootstrapLine(line);
            if (pct !== null) {
              runtime.bootstrapProgress = pct;
              this.emitState();
              if (pct >= 100 && !bootstrapResolved) {
                bootstrapResolved = true;
                clearTimeout(timeout);
                cleanupListeners();
                resolve();
              }
            }
          }
        };

        child.stdout?.on("data", handleOutput);
        child.stderr?.on("data", handleOutput);
        child.once("error", (err) => {
          if (!bootstrapResolved) {
            clearTimeout(timeout);
            cleanupListeners();
            reject(err);
          }
        });
        child.once("exit", (code) => {
          if (!bootstrapResolved) {
            clearTimeout(timeout);
            cleanupListeners();
            reject(new Error(`Tor exited during bootstrap (code ${code ?? "unknown"}).`));
          }
        });
      });
    } catch (err) {
      // Kill orphan bootstrapping Tor child so no stale process lingers behind Kill Switch
      if (child.exitCode === null) {
        try {
          child.kill("SIGTERM");
          await new Promise((r) => setTimeout(r, 150));
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {
          // Ignore exit race
        }
      }
      runtime.child = null;
      secureWipeFile(torrcPath);
      throw err;
    }

    this.attachChildLifecycleHandlers(runtime, child);
  }

  private attachChildLifecycleHandlers(runtime: ActiveTunnelRuntime, child: ChildProcess): void {
    child.on("exit", (code) => {
      if (runtime.intentionallyStopped) return;
      runtime.child = null;
      if (runtime.healthTimer) {
        clearInterval(runtime.healthTimer);
        runtime.healthTimer = null;
      }
      // FAIL-CLOSED: Keep proxy locked onto dead port AND engage Kill Switch immediately!
      runtime.phase = runtime.killSwitch ? "kill-switch-blocked" : "error";
      runtime.error = `Tunnel process exited unexpectedly (code ${code ?? "unknown"}).`;
      if (runtime.killSwitch) {
        this.killSwitch.setEngaged(runtime.session, true, () => this.emitState());
        void flushSessionNetworkState(runtime.session);
      }
      this.lastStatusByWs.set(runtime.workspaceId, this.getWorkspaceStatus(runtime.workspaceId));
      this.emitState();
    });
  }

  private startHealthWatchdog(runtime: ActiveTunnelRuntime): void {
    if (runtime.healthTimer) clearInterval(runtime.healthTimer);
    runtime.healthTimer = setInterval(() => {
      if (runtime.intentionallyStopped || runtime.phase !== "connected") return;
      void probeLoopbackTcpPort(runtime.socksPort, 1000).then((alive) => {
        if (runtime.intentionallyStopped || alive) return;
        if (runtime.killSwitch) {
          runtime.phase = "kill-switch-blocked";
          runtime.error = "Tunnel health check failed; fail-closed Kill Switch engaged.";
          this.killSwitch.setEngaged(runtime.session, true, () => this.emitState());
          void flushSessionNetworkState(runtime.session);
          this.lastStatusByWs.set(runtime.workspaceId, this.getWorkspaceStatus(runtime.workspaceId));
          this.emitState();
        }
      });
    }, 10000);
  }

  async rotateIdentity(workspaceId: string): Promise<VpnWorkspaceStatus> {
    const runtime = this.activeTunnels.get(workspaceId);
    if (!runtime) {
      throw new Error("No active VPN tunnel on this workspace.");
    }
    if (runtime.backend === "tor") {
      if (!runtime.controlPort || !runtime.cookieFile) {
        throw new Error("Tor ControlPort is not active.");
      }
      await sendTorControlCommand({
        controlPort: runtime.controlPort,
        cookieFile: runtime.cookieFile,
        command: "SIGNAL NEWNYM",
      });
      await flushSessionNetworkState(runtime.session);
      runtime.circuitEpoch += 1;
      this.emitState();
      return this.getWorkspaceStatus(workspaceId);
    }

    // For WireGuard/WARP: reconnect cleanly under Kill Switch hold to refresh session key/socket
    const netCfg = this.opts.getNetworkConfig(workspaceId);
    return await this.connectWorkspace(workspaceId, {
      mode: runtime.backend,
      profileId: runtime.profileId,
      exitCountry: runtime.exitCountry,
      killSwitch: runtime.killSwitch,
      webrtcStrict: runtime.webrtcStrict,
      torBridgeMode: netCfg?.torBridgeMode,
    });
  }

  async checkWorkspaceLeaks(workspaceId: string): Promise<VpnLeakCheckResult> {
    const runtime = this.activeTunnels.get(workspaceId);
    const targetSession = this.safeResolveSession(workspaceId);
    const netCfg = this.opts.getNetworkConfig(workspaceId);
    const warnings: string[] = [];

    let resolvedProxy = "";
    let localBypassLeaked = false;
    if (targetSession && typeof targetSession.resolveProxy === "function") {
      try {
        resolvedProxy = await targetSession.resolveProxy("https://cloudflare.com/");
        const localResolved = await targetSession.resolveProxy("http://127.0.0.1/");
        if (runtime && localResolved.trim().toUpperCase().startsWith("DIRECT")) {
          localBypassLeaked = true;
        }
      } catch {
        resolvedProxy = "";
      }
    }

    const proxyActive = Boolean(
      runtime &&
        runtime.phase === "connected" &&
        !localBypassLeaked &&
        resolvedProxy.includes(`127.0.0.1:${runtime.socksPort}`),
    );
    if (runtime && localBypassLeaked) {
      warnings.push("Localhost proxy bypass detected; local network probes could escape tunnel.");
    } else if (runtime && !proxyActive) {
      warnings.push("Session proxy does not resolve to the active loopback SOCKS5 port.");
    }

    // Only report loopbackAuthActive when the spawned daemon itself enforces RFC 1929 auth
    // (Chromium's SOCKS5 client uses No-Auth 0x00, so wireproxy/tor rely on 127.0.0.1 binding).
    const loopbackAuthActive = Boolean(runtime && runtime.socksAuthEnforced === true);

    // Inside Incognito, networkConfig isn't persisted to disk, so active tunnel runtime state determines isolation.
    const dnsIsolated = Boolean(
      runtime
        ? runtime.phase === "connected" || Boolean(netCfg?.vpnMode && netCfg.vpnMode !== "off")
        : Boolean(netCfg?.dohPreset && netCfg.dohPreset !== "system"),
    );
    const webrtcStrict = isIncognitoWorkspace(workspaceId) || (runtime ? runtime.webrtcStrict : false);
    const killSwitchArmed = Boolean(runtime?.killSwitch);

    let exitIp: string | undefined;
    let country: string | undefined;
    let org: string | undefined;
    let latencyMs: number | undefined;
    let isTorVerified: boolean | undefined;

    const sessionFetch = (targetSession as unknown as { fetch?: typeof fetch } | null)?.fetch;
    if (typeof sessionFetch === "function") {
      const tProbeStart = performance.now();
      let probeHandled = false;

      if (runtime?.backend === "tor") {
        try {
          const torRes = await sessionFetch.call(
            targetSession,
            "https://check.torproject.org/api/ip",
            { signal: AbortSignal.timeout(8000) },
          );
          if (torRes.ok) {
            const torJson = (await torRes.json()) as { IsTor?: boolean; IP?: string };
            latencyMs = Math.max(1, Math.round(performance.now() - tProbeStart));
            if (typeof torJson.IP === "string" && net.isIP(torJson.IP) !== 0) {
              exitIp = torJson.IP;
            }
            if (torJson.IsTor === true) {
              isTorVerified = true;
              org = "Tor Exit Consensus";
              probeHandled = true;
            } else if (torJson.IsTor === false) {
              isTorVerified = false;
              warnings.push("Tor consensus check reported exit IP is not routed via Tor.");
              probeHandled = true;
            }
          }
        } catch {
          // Fall back to Cloudflare trace inside the same tunnel session
        }
      }

      if (!probeHandled) {
        for (const traceUrl of ["https://1.1.1.1/cdn-cgi/trace", "https://cloudflare.com/cdn-cgi/trace"]) {
          try {
            const res = await sessionFetch.call(
              targetSession,
              traceUrl,
              { signal: AbortSignal.timeout(8000) },
            );
            if (res.ok) {
              latencyMs = Math.max(1, Math.round(performance.now() - tProbeStart));
              const trace = parseCloudflareTrace(await res.text());
              if (trace.ip && net.isIP(trace.ip) !== 0) {
                exitIp = trace.ip;
              }
              country = trace.loc;
              if (trace.warp && trace.warp !== "off") {
                org = `Cloudflare WARP (${trace.warp})`;
              } else if (runtime?.backend === "warp" && trace.warp === "off") {
                warnings.push("Cloudflare trace reports warp=off; traffic is not traversing WARP edge.");
              }
              probeHandled = true;
              break;
            }
          } catch {
            // Try fallback trace host
          }
        }
        if (!probeHandled) {
          try {
            const ipRes = await sessionFetch.call(
              targetSession,
              "https://api.ipify.org?format=json",
              { signal: AbortSignal.timeout(6000) },
            );
            if (ipRes.ok) {
              latencyMs = Math.max(1, Math.round(performance.now() - tProbeStart));
              const ipData = (await ipRes.json()) as { ip?: string };
              if (typeof ipData.ip === "string" && net.isIP(ipData.ip) !== 0) {
                exitIp = ipData.ip;
                probeHandled = true;
              }
            }
          } catch {
            // Fall through cleanly
          }
        }
        if (!probeHandled) {
          warnings.push(
            runtime
              ? "Exit IP probe failed (offline or blocked by kill switch)."
              : "Could not reach IP check server (check internet connection).",
          );
        }
      }
    }

    if (!webrtcStrict && runtime) {
      warnings.push("Strict WebRTC protection is disabled; UDP STUN leaks may be possible.");
    }

    const result: VpnLeakCheckResult = {
      exitIp,
      country,
      org,
      latencyMs,
      isTorVerified,
      proxyActive,
      proxyRule: resolvedProxy || undefined,
      dnsIsolated,
      webrtcStrict,
      killSwitchArmed,
      loopbackAuthActive,
      passed: proxyActive && dnsIsolated && webrtcStrict && killSwitchArmed && warnings.length === 0,
      checkedAt: Date.now(),
      warnings,
    };

    if (runtime) {
      runtime.lastLeakCheck = result;
      this.emitState();
    }
    return result;
  }

  async disconnectWorkspace(workspaceId: string): Promise<VpnWorkspaceStatus> {
    await this.teardownTunnel(workspaceId, true);
    const netCfg = this.opts.getNetworkConfig(workspaceId);
    this.opts.updateNetworkConfig(workspaceId, { vpnMode: "off" });
    await this.opts.applySessionNetwork(workspaceId, {
      ...(netCfg ?? { proxyMode: "direct", dohPreset: "system" }),
      vpnMode: "off",
    });
    await flushSessionNetworkState(this.safeResolveSession(workspaceId), { clearAuthCache: true });
    this.opts.applyWebRtcStrictForWorkspace(
      workspaceId,
      shouldUseStrictWebRtc(workspaceId, {
        ...(netCfg ?? { proxyMode: "direct", dohPreset: "system" }),
        vpnMode: "off",
      }),
    );
    const status = this.getWorkspaceStatus(workspaceId);
    this.lastStatusByWs.set(workspaceId, status);
    this.emitState();
    return status;
  }

  private async teardownTunnel(workspaceId: string, clearKillSwitch: boolean): Promise<void> {
    this.lastStatusByWs.delete(workspaceId);
    const existing = this.activeTunnels.get(workspaceId);
    if (!existing) {
      if (clearKillSwitch) {
        const ses = this.safeResolveSession(workspaceId);
        if (ses) this.killSwitch.setEngaged(ses, false);
      }
      return;
    }

    existing.intentionallyStopped = true;
    if (existing.healthTimer) {
      clearInterval(existing.healthTimer);
      existing.healthTimer = null;
    }
    this.proxyAuth.unregister(existing.socksPort);
    this.activeTunnels.delete(workspaceId);
    if (clearKillSwitch) {
      this.killSwitch.setEngaged(existing.session, false);
    }

    const child = existing.child;
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 250));
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {
        // Ignore process already gone
      }
    }

    secureWipeFile(path.join(existing.runtimeDir, "wireproxy.conf"));
    secureWipeFile(path.join(existing.runtimeDir, "torrc"));
    secureWipeFile(path.join(existing.runtimeDir, "tor-data", "control_auth_cookie"));
    try {
      fs.rmSync(existing.runtimeDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on Windows
    }
  }

  async shutdownAll(): Promise<void> {
    const ids = Array.from(this.activeTunnels.keys());
    await Promise.allSettled(ids.map((id) => this.teardownTunnel(id, true)));
  }
}
