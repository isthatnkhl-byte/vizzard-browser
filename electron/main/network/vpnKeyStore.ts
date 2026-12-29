import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";
import type { VpnProfile } from "../../../shared/types";
import {
  parseWireGuardConfig,
  serializeSanitizedWireGuardConfig,
  type ParsedWireGuardConfig,
} from "./wireguardParser";

interface StoredVpnProfile {
  id: string;
  name: string;
  backend: "warp" | "wireguard";
  endpointHost: string;
  exitLabel: string;
  hasPresharedKey: boolean;
  createdAt: number;
  configSha256?: string;
  encryptedRawConfig: string; // base64 of safeStorage buffer or "plain:" + base64
}

/**
 * Encrypted-at-rest profile store for WireGuard and Cloudflare WARP configurations.
 * - Sanitizes imported configs via `serializeSanitizedWireGuardConfig` BEFORE persisting
 * - Verifies SHA-256 integrity upon decryption (timing-safe) to detect disk tampering
 * - Never leaks `PrivateKey` or `PresharedKey` over IPC (`listProfiles()`)
 */
export class VpnKeyStore {
  private readonly filePath: string;
  private profiles: StoredVpnProfile[] = [];

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "vizzard-vpn-profiles.json");
    this.load();
  }

  isEncryptionAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private encrypt(plain: string): string {
    if (this.isEncryptionAvailable()) {
      return safeStorage.encryptString(plain).toString("base64");
    }
    if (process.env.VIZZARD_ALLOW_PLAINTEXT_VPN_KEYS === "1") {
      return `plain:${Buffer.from(plain, "utf8").toString("base64")}`;
    }
    throw new Error("OS credential encryption is unavailable; refusing to persist plaintext VPN private keys.");
  }

  private decrypt(blob: string): string {
    if (blob.startsWith("plain:")) {
      if (process.env.VIZZARD_ALLOW_PLAINTEXT_VPN_KEYS !== "1") {
        return "";
      }
      return Buffer.from(blob.slice("plain:".length), "base64").toString("utf8");
    }
    if (!this.isEncryptionAvailable()) {
      return "";
    }
    try {
      return safeStorage.decryptString(Buffer.from(blob, "base64"));
    } catch {
      return "";
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.profiles = [];
        return;
      }
      const stat = fs.lstatSync(this.filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        this.profiles = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as StoredVpnProfile[];
      if (Array.isArray(parsed)) {
        this.profiles = parsed.filter(
          (p) =>
            p &&
            typeof p.id === "string" &&
            typeof p.name === "string" &&
            (p.backend === "warp" || p.backend === "wireguard") &&
            typeof p.encryptedRawConfig === "string",
        );
      }
    } catch {
      try {
        const corruptBackup = `${this.filePath}.corrupt-${Date.now()}`;
        if (fs.existsSync(this.filePath)) fs.copyFileSync(this.filePath, corruptBackup);
      } catch {
        // Ignore backup errors
      }
      this.profiles = [];
    }
  }

  private flush(): void {
    const tmp = `${this.filePath}.tmp`;
    try {
      const st = fs.lstatSync(tmp);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("Refusing to write VPN keystore through symlink temp file.");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    fs.writeFileSync(tmp, JSON.stringify(this.profiles, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  private toPublicView(p: StoredVpnProfile): VpnProfile {
    return {
      id: p.id,
      name: p.name,
      backend: p.backend,
      endpointHost: p.endpointHost,
      exitLabel: p.exitLabel,
      hasPresharedKey: p.hasPresharedKey,
      createdAt: p.createdAt,
    };
  }

  listProfiles(): VpnProfile[] {
    return this.profiles.map((p) => this.toPublicView(p));
  }

  getWarpProfile(): VpnProfile | null {
    const found = this.profiles.find((p) => p.backend === "warp");
    return found ? this.toPublicView(found) : null;
  }

  saveProfile(opts: {
    id?: string;
    name: string;
    backend: "warp" | "wireguard";
    rawConfig: string;
    exitLabel?: string;
  }): { profile: VpnProfile; strippedDirectives: string[] } {
    const parsed = parseWireGuardConfig(opts.rawConfig);
    const sanitizedRaw = serializeSanitizedWireGuardConfig(parsed);
    const configSha256 = crypto.createHash("sha256").update(sanitizedRaw, "utf8").digest("hex");
    const id = opts.id || `${opts.backend}-${crypto.randomUUID().slice(0, 8)}`;

    const record: StoredVpnProfile = {
      id,
      name: (opts.name || parsed.endpointHost || "WireGuard Tunnel").trim().slice(0, 64),
      backend: opts.backend,
      endpointHost: parsed.endpointHost,
      exitLabel: (opts.exitLabel || parsed.endpointHost).trim().slice(0, 64),
      hasPresharedKey: Boolean(parsed.presharedKey),
      createdAt: Date.now(),
      configSha256,
      encryptedRawConfig: this.encrypt(sanitizedRaw),
    };

    const prevProfiles = this.profiles;
    const nextProfiles =
      opts.backend === "warp"
        ? prevProfiles.filter((p) => p.backend !== "warp")
        : prevProfiles.filter((p) => p.id !== id);
    this.profiles = [record, ...nextProfiles];
    try {
      this.flush();
    } catch (err) {
      this.profiles = prevProfiles;
      throw err;
    }

    return {
      profile: this.toPublicView(record),
      strippedDirectives: parsed.strippedDangerousDirectives,
    };
  }

  getDecryptedParsedConfig(profileId: string): ParsedWireGuardConfig | null {
    const found = this.profiles.find((p) => p.id === profileId);
    if (!found) return null;
    const raw = this.decrypt(found.encryptedRawConfig);
    if (!raw) return null;

    if (!found.configSha256 || typeof found.configSha256 !== "string") {
      // P1-26: Fail closed when SHA-256 integrity digest is missing (prevent downgrade stripping).
      return null;
    }
    const actualSha = crypto.createHash("sha256").update(raw, "utf8").digest("hex");
    if (actualSha.length !== found.configSha256.length) return null;
    if (
      !crypto.timingSafeEqual(
        Buffer.from(actualSha, "utf8"),
        Buffer.from(found.configSha256, "utf8"),
      )
    ) {
      return null;
    }

    try {
      return parseWireGuardConfig(raw);
    } catch {
      return null;
    }
  }

  deleteProfile(profileId: string): boolean {
    const idx = this.profiles.findIndex((p) => p.id === profileId);
    if (idx < 0) return false;
    const prevProfiles = this.profiles;
    const removed = prevProfiles[idx]!;
    const prevEncrypted = removed.encryptedRawConfig;
    this.profiles = prevProfiles.filter((p) => p.id !== profileId);
    try {
      this.flush();
    } catch (err) {
      removed.encryptedRawConfig = prevEncrypted;
      this.profiles = prevProfiles;
      throw err;
    }
    removed.encryptedRawConfig = "";
    return true;
  }
}
