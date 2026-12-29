import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INCOGNITO_WORKSPACE_ID } from "../shared/types";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { VaultIntegrityError, VaultStore } from "../electron/main/storage/vaultStore";
import {
  decryptVaultBackup,
  encryptVaultBackup,
  generateTotpCode,
  parseTotpInput,
} from "../electron/main/storage/vaultSecurity";
import {
  generateMasterVaultKey,
  loadOrInitVaultKey,
  openVaultValue,
  sealOriginBoundField,
  sealVaultValue,
} from "../electron/main/vault/vaultCrypto";

const tempDirs: string[] = [];

function makeTempDir(prefix = "vz-vault-harden-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCipher() {
  return {
    isAvailable: () => true,
    encrypt: (plain: string) => `wrap:${Buffer.from(plain, "utf8").toString("base64")}`,
    decrypt: (blob: string) => {
      if (!blob.startsWith("wrap:")) throw new Error("Invalid wrapper");
      return Buffer.from(blob.slice(5), "base64").toString("utf8");
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Vault Hardening Sprint", () => {
  it("encryptVaultBackup emits vizzard-vault-v2 with scrypt KDF params and AAD binding; enforces >= 8 char passphrase", () => {
    expect(() => encryptVaultBackup("{}", "short")).toThrow(/8 characters/i);

    const serialized = encryptVaultBackup(JSON.stringify({ ok: true }), "correct-horse-battery");
    const env = JSON.parse(serialized) as {
      format: string;
      kdf: { alg: string; N: number; r: number; p: number };
      saltB64: string;
      ivB64: string;
      tagB64: string;
      cipherB64: string;
    };
    expect(env.format).toBe("vizzard-vault-v2");
    expect(env.kdf.alg).toBe("scrypt");
    expect(env.kdf.N).toBeGreaterThanOrEqual(32768);
    expect(Buffer.from(env.saltB64, "base64").length).toBe(32);
    expect(Buffer.from(env.ivB64, "base64").length).toBe(12);
    expect(Buffer.from(env.tagB64, "base64").length).toBe(16);

    expect(decryptVaultBackup(serialized, "correct-horse-battery")).toBe(JSON.stringify({ ok: true }));
    expect(() => decryptVaultBackup(serialized, "wrong-passphrase")).toThrow();

    // Reject forged high-cost KDF DoS parameters
    const dosEnv = { ...env, kdf: { alg: "scrypt", N: 1 << 22, r: 8, p: 4 } };
    expect(() => decryptVaultBackup(JSON.stringify(dosEnv), "correct-horse-battery")).toThrow(/unsafe/i);

    // Reject truncated GCM auth tag
    const shortTag = { ...env, tagB64: Buffer.alloc(12, 1).toString("base64") };
    expect(() => decryptVaultBackup(JSON.stringify(shortTag), "correct-horse-battery")).toThrow(/invalid/i);
  });

  it("decryptVaultBackup remains backwards-compatible with legacy vizzard-vault-v1 envelopes", () => {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync("legacy-passphrase-1", salt, 32);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update('{"legacy":1}', "utf8"), cipher.final()]);
    const v1 = JSON.stringify({
      format: "vizzard-vault-v1",
      saltB64: salt.toString("base64"),
      ivB64: iv.toString("base64"),
      tagB64: cipher.getAuthTag().toString("base64"),
      cipherB64: encrypted.toString("base64"),
    });
    expect(decryptVaultBackup(v1, "legacy-passphrase-1")).toBe('{"legacy":1}');
  });

  it("parseTotpInput rejects hotp URIs and generateTotpCode validates period/digits", () => {
    expect(parseTotpInput("otpauth://hotp/Test:alice?secret=JBSWY3DPEHPK3PXP")).toBeNull();
    expect(parseTotpInput("otpauth://totp/Test:alice?secret=JBSWY3DPEHPK3PXP")).toBe("JBSWY3DPEHPK3PXP");
    expect(generateTotpCode("JBSWY3DPEHPK3PXP", 1_700_000_000_000, 1, 6)).toBeNull();
    expect(generateTotpCode("JBSWY3DPEHPK3PXP", 1_700_000_000_000, 30, 4)).toBeNull();
    expect(generateTotpCode("JBSWY3DPEHPK3PXP", 1_700_000_000_000, 30, 6)?.code).toMatch(/^\d{6}$/);
  });

  it("openVaultValue rejects non-base64 junk and loadOrInitVaultKey fails closed if vault_key_check is deleted", () => {
    const key = generateMasterVaultKey();
    const sealed = sealVaultValue(key, ["owner", "id", "field"], "secret");
    expect(openVaultValue(key, ["owner", "id", "field"], sealed)).toBe("secret");
    expect(() => openVaultValue(key, ["owner", "id", "field"], "not!base64$$$")).toThrow(VaultIntegrityError);

    const dir = makeTempDir();
    const db = openVizzardDatabase({ dbPath: path.join(dir, "check.db") });
    try {
      const protector = {
        isAvailable: () => true,
        wrap: (s: string) => s,
        unwrap: (s: string) => s,
      };
      const k = loadOrInitVaultKey(db, "owner-local", protector);
      db.primary.run(
        `INSERT INTO vault_entries(id, owner_id, workspace_id, label, origin, username_hint, ciphertext, updated_at)
         VALUES ('v1', 'owner-local', 'ws-default', 'https://a.example', 'https://a.example', 'alice', ?, ?)`,
        sealOriginBoundField(k, "owner-local", "v1", "password", "https://a.example", "pw"),
        String(Date.now()),
      );
      // Simulate attacker deleting vault_key_check and swapping wrapped master key
      db.primary.run("DELETE FROM vault_key_check WHERE owner_id = 'owner-local'");
      db.primary.run(
        "UPDATE browser_store_meta SET value = ? WHERE key = 'vault_master_key_v1:owner-local'",
        generateMasterVaultKey().toString("base64"),
      );
      expect(() => loadOrInitVaultKey(db, "owner-local", protector)).toThrow(VaultIntegrityError);
    } finally {
      db.close();
    }
  });

  it("VaultStore rejects runtime plain: injection, blocks Incognito writes/exports, sanitizes backup imports, and rolls back on DB failure", () => {
    const dir = makeTempDir();
    const db = openVizzardDatabase({ dbPath: path.join(dir, "vault.db") });
    const cipher = makeCipher();
    try {
      const store = new VaultStore(dir, { database: db, cipher });
      expect(() =>
        store.upsertEntry(INCOGNITO_WORKSPACE_ID, "https://bank.example", "alice", "Secret!123"),
      ).toThrow(/Incognito/i);
      expect(() => store.exportEncryptedBackup("strong-pass-123", INCOGNITO_WORKSPACE_ID)).toThrow(/Incognito/i);

      const saved = store.upsertEntry("ws-default", "https://bank.example", "alice", "Secret!123");
      expect(saved.id).toBeTruthy();

      // Backup import strips javascript:/non-origin entries and blocks Incognito workspace target
      const crafted = encryptVaultBackup(
        JSON.stringify({
          entries: [
            { workspaceId: INCOGNITO_WORKSPACE_ID, origin: "https://good.example/login", username: "bob", password: "ValidPassword!1" },
            { workspaceId: "ws-default", origin: "javascript:alert(1)", username: "evil", password: "ValidPassword!2" },
            { workspaceId: "ws-default", origin: "https://user:pass@bad.example", username: "u", password: "ValidPassword!3" },
          ],
        }),
        "strong-pass-123",
      );
      const imported = store.importEncryptedBackup(crafted, "strong-pass-123", "ws-default");
      expect(imported.added).toBe(1);
      const all = store.listEntries("ws-default");
      expect(all.some((e) => e.origin === "https://good.example")).toBe(true);
      expect(all.some((e) => e.origin.startsWith("javascript:"))).toBe(false);
      expect(all.some((e) => e.origin.includes("bad.example"))).toBe(false);

      // Runtime plain: injection (not present at startup migration) fails closed
      const entries = (store as unknown as { entries: Array<{ id: string; encryptedPassword: string }> }).entries;
      const target = entries.find((e) => e.id === saved.id)!;
      target.encryptedPassword = `plain:${Buffer.from("Injected!9", "utf8").toString("base64")}`;
      expect(() => store.getCredentials(saved.id)).toThrow(VaultIntegrityError);

      // DB write failure rolls back in-memory deleteEntry
      const origRun = db.primary.run.bind(db.primary);
      db.primary.run = (() => {
        throw new Error("SQLITE_FULL");
      }) as typeof db.primary.run;
      try {
        expect(() => store.deleteEntry(saved.id)).toThrow("SQLITE_FULL");
      } finally {
        db.primary.run = origRun;
      }
      expect(store.getEntryMeta(saved.id)).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
