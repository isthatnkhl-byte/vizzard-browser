import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeStorage } from "electron";
import type { VaultEntryView } from "../../../shared/types";
import type { VizzardDatabasePort } from "../ports/storage";
import type { StoredMcpConnection } from "../ports/vault";
import { openVizzardDatabase } from "./database";
import { isIncognitoWorkspace } from "../../../shared/types";
import { normalizeExactOrigin } from "../browser/devtoolsPrivate";
import {
  VaultIntegrityError,
  isAadEnvelope,
  isOriginAadEnvelope,
  loadOrInitVaultKey,
  openBoundField,
  openOriginBoundField,
  sealOriginBoundField,
  type VaultKeyProtector,
} from "../vault/vaultCrypto";
import {
  auditVaultPasswords,
  decryptVaultBackup,
  encryptVaultBackup,
  generateTotpCode,
  parseTotpInput,
} from "./vaultSecurity";

export { VaultIntegrityError };

interface StoredVaultEntry {
  id: string;
  workspaceId: string;
  origin: string;
  username: string;
  encryptedPassword: string;
  encryptedTotp?: string;
  updatedAt: number;
}

interface VaultEntryRow {
  id: string;
  workspace_id: string;
  origin: string;
  username_hint: string;
  ciphertext: string;
  totp_ciphertext: string | null;
  updated_at: string;
}

const DEFAULT_OWNER_ID = "owner-local";

export interface VaultCipherAdapter {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(blob: string): string;
}

export class VaultStore {
  private readonly dataDir: string;
  private readonly legacyJsonPath: string;
  private readonly legacyBackupPath: string;
  private readonly injectedDatabase?: VizzardDatabasePort;
  private readonly ownerId: string;
  private readonly cipher?: VaultCipherAdapter;
  private masterKey: Buffer | undefined;
  private entries: StoredVaultEntry[] = [];
  private migratedLegacyJson = false;

  constructor(
    dataDir: string,
    opts?: {
      database?: VizzardDatabasePort;
      ownerId?: string;
      cipher?: VaultCipherAdapter;
    },
  ) {
    this.dataDir = dataDir;
    this.injectedDatabase = opts?.database;
    this.ownerId = opts?.ownerId ?? DEFAULT_OWNER_ID;
    this.cipher = opts?.cipher;
    fs.mkdirSync(dataDir, { recursive: true });
    this.legacyJsonPath = path.join(dataDir, "vizzard-vault.json");
    this.legacyBackupPath = path.join(dataDir, "vizzard-vault.json.migrated.bak");
    this.loadOrMigrate();
    this.reencryptLegacyEntriesWhenAvailable();
  }

  private withDatabase<T>(fn: (db: VizzardDatabasePort) => T): T {
    if (this.injectedDatabase) {
      return fn(this.injectedDatabase);
    }
    const db = openVizzardDatabase({ dataDir: this.dataDir });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  isSqlBacked(): boolean {
    return true;
  }

  hasMigratedLegacyJson(): boolean {
    return this.migratedLegacyJson;
  }

  isEncryptionAvailable(): boolean {
    if (this.cipher) {
      try {
        return this.cipher.isAvailable();
      } catch {
        return false;
      }
    }
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private archiveLegacyJson(): void {
    try {
      let srcStat: fs.Stats;
      try {
        srcStat = fs.lstatSync(this.legacyJsonPath);
      } catch {
        return;
      }
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) return;
      try {
        const dstStat = fs.lstatSync(this.legacyBackupPath);
        if (dstStat.isSymbolicLink() || dstStat.isFile()) {
          fs.unlinkSync(this.legacyJsonPath);
          return;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return;
      }
      fs.renameSync(this.legacyJsonPath, this.legacyBackupPath);
    } catch {
      try {
        const srcStat = fs.lstatSync(this.legacyJsonPath);
        if (!srcStat.isSymbolicLink() && srcStat.isFile() && !fs.existsSync(this.legacyBackupPath)) {
          fs.copyFileSync(this.legacyJsonPath, this.legacyBackupPath);
          fs.unlinkSync(this.legacyJsonPath);
        }
      } catch {
        // Non-fatal backup move failure; DB meta marker still prevents double import
      }
    }
  }

  private parseLegacyJsonFile(): StoredVaultEntry[] {
    try {
      const stat = fs.lstatSync(this.legacyJsonPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 8 * 1024 * 1024) {
        return [];
      }
      const parsed = JSON.parse(fs.readFileSync(this.legacyJsonPath, "utf8")) as StoredVaultEntry[];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .slice(0, 5000)
        .filter(
          (e) =>
            e &&
            typeof e.id === "string" &&
            typeof e.workspaceId === "string" &&
            !isIncognitoWorkspace(e.workspaceId) &&
            typeof e.origin === "string" &&
            typeof e.username === "string" &&
            typeof e.encryptedPassword === "string",
        );
    } catch {
      return [];
    }
  }

  private mapRowToEntry(row: VaultEntryRow): StoredVaultEntry {
    const parsedTime = Number(row.updated_at);
    const updatedAt = Number.isFinite(parsedTime)
      ? parsedTime
      : Date.parse(row.updated_at) || Date.now();
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      origin: row.origin,
      username: row.username_hint,
      encryptedPassword: row.ciphertext,
      ...(row.totp_ciphertext ? { encryptedTotp: row.totp_ciphertext } : {}),
      updatedAt,
    };
  }

  private loadOrMigrate(): void {
    this.withDatabase((db) => {
      const migratedRow = db.primary.get<{ value: string }>(
        "SELECT value FROM browser_store_meta WHERE key = 'legacy_vault_json_migrated_at'",
      );

      const existingRows = db.primary.all<VaultEntryRow>(
        `SELECT id, workspace_id, origin, username_hint, ciphertext, totp_ciphertext, updated_at
         FROM vault_entries
         WHERE owner_id = ?
         ORDER BY CAST(updated_at AS INTEGER) DESC`,
        this.ownerId,
      );

      if (existingRows.length > 0) {
        this.entries = existingRows.map((r) => this.mapRowToEntry(r));
        this.migratedLegacyJson = Boolean(migratedRow);
        return;
      }

      if (!migratedRow && fs.existsSync(this.legacyJsonPath)) {
        const legacyEntries = this.parseLegacyJsonFile();
        const nowIso = new Date().toISOString();
        db.transactionSync((tx) => {
          for (const e of legacyEntries) {
            tx.run(
              `INSERT INTO vault_entries(
                 id, owner_id, workspace_id, label, origin, username_hint,
                 ciphertext, totp_ciphertext, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 workspace_id = excluded.workspace_id,
                 label = excluded.label,
                 origin = excluded.origin,
                 username_hint = excluded.username_hint,
                 ciphertext = excluded.ciphertext,
                 totp_ciphertext = excluded.totp_ciphertext,
                 updated_at = excluded.updated_at`,
              e.id,
              this.ownerId,
              e.workspaceId,
              e.origin,
              e.origin,
              e.username,
              e.encryptedPassword,
              e.encryptedTotp ?? null,
              String(e.updatedAt || Date.now()),
            );
          }
          tx.run(
            `INSERT INTO browser_store_meta(key, value, updated_at)
             VALUES ('legacy_vault_json_migrated_at', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            nowIso,
            nowIso,
          );
        }, "immediate");

        this.archiveLegacyJson();
        this.migratedLegacyJson = true;
        this.entries = legacyEntries;
        return;
      }

      this.migratedLegacyJson = Boolean(migratedRow);
      this.entries = [];
    });
  }

  private upsertEntryRow(entry: StoredVaultEntry): void {
    if (this.injectedDatabase?.isClosed()) return;
    this.withDatabase((db) => {
      db.primary.run(
        `INSERT INTO vault_entries(
           id, owner_id, workspace_id, label, origin, username_hint,
           ciphertext, totp_ciphertext, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           label = excluded.label,
           origin = excluded.origin,
           username_hint = excluded.username_hint,
           ciphertext = excluded.ciphertext,
           totp_ciphertext = excluded.totp_ciphertext,
           updated_at = excluded.updated_at
         WHERE vault_entries.owner_id = excluded.owner_id`,
        entry.id,
        this.ownerId,
        entry.workspaceId,
        entry.origin,
        entry.origin,
        entry.username,
        entry.encryptedPassword,
        entry.encryptedTotp ?? null,
        String(entry.updatedAt),
      );
    });
  }

  private deleteEntryRow(entryId: string): void {
    if (this.injectedDatabase?.isClosed()) return;
    this.withDatabase((db) => {
      db.primary.run(
        "DELETE FROM vault_entries WHERE owner_id = ? AND id = ?",
        this.ownerId,
        entryId,
      );
    });
  }

  private flushAllEntries(): void {
    if (this.injectedDatabase?.isClosed()) return;
    this.withDatabase((db) => {
      db.transactionSync((tx) => {
        tx.run("DELETE FROM vault_entries WHERE owner_id = ?", this.ownerId);
        for (const e of this.entries) {
          tx.run(
            `INSERT INTO vault_entries(
               id, owner_id, workspace_id, label, origin, username_hint,
               ciphertext, totp_ciphertext, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            e.id,
            this.ownerId,
            e.workspaceId,
            e.origin,
            e.origin,
            e.username,
            e.encryptedPassword,
            e.encryptedTotp ?? null,
            String(e.updatedAt),
          );
        }
      }, "immediate");
    });
  }

  private getKeyProtector(): VaultKeyProtector {
    return {
      isAvailable: () => this.isEncryptionAvailable(),
      wrap: (plainBase64: string) => {
        if (this.cipher) return this.cipher.encrypt(plainBase64);
        return safeStorage.encryptString(plainBase64).toString("base64");
      },
      unwrap: (wrappedBlob: string) => {
        if (this.cipher) return this.cipher.decrypt(wrappedBlob);
        return safeStorage.decryptString(Buffer.from(wrappedBlob, "base64"));
      },
    };
  }

  private ensureMasterKey(): Buffer {
    if (this.masterKey) return this.masterKey;
    const loaded = this.withDatabase((db) =>
      loadOrInitVaultKey(db, this.ownerId, this.getKeyProtector()),
    );
    this.masterKey = loaded;
    return loaded;
  }

  private encryptField(
    entryId: string,
    fieldName: "password" | "totp" | "mcp_secret",
    origin: string,
    plain: string,
  ): string {
    if (!this.isEncryptionAvailable()) {
      throw new Error("OS encryption is unavailable. Vizzard did not save the password or 2FA secret.");
    }
    const key = this.ensureMasterKey();
    return sealOriginBoundField(key, this.ownerId, entryId, fieldName, origin, plain);
  }

  private decryptLegacy(blob: string, opts?: { allowPlainMigration?: boolean }): string {
    if (blob.startsWith("plain:")) {
      if (!opts?.allowPlainMigration) {
        throw new VaultIntegrityError("Unencrypted legacy vault record rejected at runtime.");
      }
      return Buffer.from(blob.slice("plain:".length), "base64").toString("utf8");
    }
    if (!this.isEncryptionAvailable()) {
      return "";
    }
    try {
      if (this.cipher) {
        return this.cipher.decrypt(blob);
      }
      const buf = Buffer.from(blob, "base64");
      return safeStorage.decryptString(buf);
    } catch {
      return "";
    }
  }

  private decryptField(
    entryId: string,
    fieldName: "password" | "totp" | "mcp_secret",
    origin: string,
    blob: string,
  ): string {
    if (isOriginAadEnvelope(blob)) {
      if (!this.isEncryptionAvailable()) {
        throw new VaultIntegrityError("OS encryption is unavailable to unlock vault records.");
      }
      const key = this.ensureMasterKey();
      return openOriginBoundField(key, this.ownerId, entryId, fieldName, origin, blob);
    }
    if (isAadEnvelope(blob)) {
      if (!this.isEncryptionAvailable()) {
        throw new VaultIntegrityError("OS encryption is unavailable to unlock vault records.");
      }
      const key = this.ensureMasterKey();
      return openBoundField(key, this.ownerId, entryId, fieldName, blob);
    }
    if (typeof blob === "string" && blob.startsWith("plain:")) {
      throw new VaultIntegrityError("Unencrypted legacy vault record rejected at runtime.");
    }
    return this.decryptLegacy(blob);
  }

  private reencryptLegacyEntriesWhenAvailable(): void {
    if (!this.isEncryptionAvailable()) return;
    if (this.injectedDatabase?.isClosed()) return;
    let changed = false;
    for (const entry of this.entries) {
      if (!isOriginAadEnvelope(entry.encryptedPassword)) {
        try {
          const plain = isAadEnvelope(entry.encryptedPassword)
            ? this.decryptField(entry.id, "password", entry.origin, entry.encryptedPassword)
            : this.decryptLegacy(entry.encryptedPassword, { allowPlainMigration: true });
          if (plain) {
            entry.encryptedPassword = this.encryptField(entry.id, "password", entry.origin, plain);
            changed = true;
          }
        } catch {
          // Leave tampered aad1 rows untouched so reads fail closed with VaultIntegrityError.
        }
      }
      if (entry.encryptedTotp && !isOriginAadEnvelope(entry.encryptedTotp)) {
        try {
          const plain = isAadEnvelope(entry.encryptedTotp)
            ? this.decryptField(entry.id, "totp", entry.origin, entry.encryptedTotp)
            : this.decryptLegacy(entry.encryptedTotp, { allowPlainMigration: true });
          if (plain) {
            entry.encryptedTotp = this.encryptField(entry.id, "totp", entry.origin, plain);
            changed = true;
          }
        } catch {
          // Leave tampered aad1 rows untouched so reads fail closed with VaultIntegrityError.
        }
      }
    }
    if (changed) this.flushAllEntries();

    try {
      this.withDatabase((db) => {
        const rows = db.primary.all<{ id: string; endpoint: string; credentials_ciphertext: string }>(
          "SELECT id, endpoint, credentials_ciphertext FROM mcp_connections WHERE owner_id = ?",
          this.ownerId,
        );
        for (const row of rows) {
          if (isOriginAadEnvelope(row.credentials_ciphertext)) continue;
          try {
            const plain = isAadEnvelope(row.credentials_ciphertext)
              ? this.decryptField(row.id, "mcp_secret", row.endpoint, row.credentials_ciphertext)
              : this.decryptLegacy(row.credentials_ciphertext, { allowPlainMigration: true });
            if (!plain) continue;
            const resealed = this.encryptField(row.id, "mcp_secret", row.endpoint, plain);
            db.primary.run(
              "UPDATE mcp_connections SET credentials_ciphertext = ? WHERE owner_id = ? AND id = ?",
              resealed,
              this.ownerId,
              row.id,
            );
          } catch {
            // Leave tampered connector rows untouched so listMcpConnections omits them.
          }
        }
      });
    } catch {
      // Non-fatal MCP upgrade failure; existing rows remain intact.
    }
  }

  listMcpConnections(): StoredMcpConnection[] {
    return this.withDatabase((db) => {
      const rows = db.primary.all<{
        id: string;
        name: string;
        endpoint: string;
        auth_type: string;
        credentials_ciphertext: string;
        updated_at: number;
      }>(
        `SELECT id,name,endpoint,auth_type,credentials_ciphertext,updated_at
         FROM mcp_connections WHERE owner_id=? ORDER BY updated_at DESC`,
        this.ownerId,
      );
      const result: StoredMcpConnection[] = [];
      for (const row of rows) {
        if (row.auth_type !== "none" && row.auth_type !== "bearer" && row.auth_type !== "oauth") continue;
        let plain = "";
        try {
          plain = this.decryptField(row.id, "mcp_secret", row.endpoint, row.credentials_ciphertext);
        } catch {
          // Tampered or AAD-mismatched connector secrets are omitted and must be reconnected.
          continue;
        }
        try {
          const value = JSON.parse(plain) as { ownerId?: string; connectionId?: string; secret?: string };
          if (
            value.ownerId !== this.ownerId ||
            value.connectionId !== row.id ||
            typeof value.secret !== "string"
          ) continue;
          result.push({
            id: row.id,
            name: row.name,
            endpoint: row.endpoint,
            authType: row.auth_type,
            secret: value.secret,
            updatedAt: Number(row.updated_at) || 0,
          });
        } catch {
          // Corrupt or undecryptable connector secrets are omitted and must be reconnected.
        }
      }
      return result;
    });
  }

  saveMcpConnection(connection: StoredMcpConnection): void {
    if (!this.isEncryptionAvailable()) {
      throw new Error("OS encryption is unavailable. Vizzard cannot store MCP credentials securely.");
    }
    const timestamp = Date.now();
    const ciphertext = this.encryptField(
      connection.id,
      "mcp_secret",
      connection.endpoint,
      JSON.stringify({
        ownerId: this.ownerId,
        connectionId: connection.id,
        secret: connection.secret,
      }),
    );
    this.withDatabase((db) => {
      db.primary.run(
        `INSERT INTO mcp_connections(id,owner_id,name,endpoint,auth_type,credentials_ciphertext,updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,endpoint=excluded.endpoint,
           auth_type=excluded.auth_type,credentials_ciphertext=excluded.credentials_ciphertext,
           updated_at=excluded.updated_at
         WHERE mcp_connections.owner_id=excluded.owner_id`,
        connection.id,
        this.ownerId,
        connection.name,
        connection.endpoint,
        connection.authType,
        ciphertext,
        timestamp,
      );
    });
  }

  deleteMcpConnection(id: string): boolean {
    return this.withDatabase((db) => {
      const result = db.primary.run(
        "DELETE FROM mcp_connections WHERE owner_id=? AND id=?",
        this.ownerId,
        id,
      );
      return result.changes > 0;
    });
  }

  listEntries(workspaceId?: string): VaultEntryView[] {
    const filtered = this.entries
      .filter((e) => !workspaceId || e.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const integrityFailures = new Set<string>();
    const auditInputs: Array<{ id: string; password: string; updatedAt: number }> = [];
    for (const e of filtered) {
      try {
        auditInputs.push({
          id: e.id,
          password: this.decryptField(e.id, "password", e.origin, e.encryptedPassword),
          updatedAt: e.updatedAt,
        });
      } catch {
        integrityFailures.add(e.id);
        auditInputs.push({ id: e.id, password: "", updatedAt: e.updatedAt });
      }
    }
    const healthMap = auditVaultPasswords(auditInputs);

    return filtered.map((e) => {
      let secret = "";
      if (e.encryptedTotp) {
        try {
          secret = this.decryptField(e.id, "totp", e.origin, e.encryptedTotp);
        } catch {
          integrityFailures.add(e.id);
        }
      }
      const totp = secret ? generateTotpCode(secret) : null;
      const health = healthMap.get(e.id);
      const compromised = integrityFailures.has(e.id);
      return {
        id: e.id,
        workspaceId: e.workspaceId,
        origin: e.origin,
        username: e.username,
        updatedAt: e.updatedAt,
        hasTotp: Boolean(secret),
        ...(totp ? { totpCode: totp.code, totpRemainingSec: totp.remainingSec } : {}),
        ...(compromised
          ? { health: "weak" as const, healthReasons: ["Encrypted entry failed integrity check"] }
          : health
            ? { health: health.status, healthReasons: health.reasons }
            : {}),
      };
    });
  }

  setTotpSecret(entryId: string, rawSecretOrUri: string): boolean {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found || isIncognitoWorkspace(found.workspaceId)) return false;
    const prevTotp = found.encryptedTotp;
    const prevUpdatedAt = found.updatedAt;
    const trimmed = (rawSecretOrUri || "").trim();
    if (!trimmed) {
      delete found.encryptedTotp;
      found.updatedAt = Date.now();
      try {
        this.upsertEntryRow(found);
      } catch (err) {
        if (prevTotp !== undefined) found.encryptedTotp = prevTotp;
        found.updatedAt = prevUpdatedAt;
        throw err;
      }
      return true;
    }
    const parsed = parseTotpInput(trimmed);
    if (!parsed) return false;
    found.encryptedTotp = this.encryptField(found.id, "totp", found.origin, parsed);
    found.updatedAt = Date.now();
    try {
      this.upsertEntryRow(found);
    } catch (err) {
      if (prevTotp !== undefined) found.encryptedTotp = prevTotp;
      else delete found.encryptedTotp;
      found.updatedAt = prevUpdatedAt;
      throw err;
    }
    return true;
  }

  getTotpCode(entryId: string): { code: string; remainingSec: number } | null {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found?.encryptedTotp) return null;
    const secret = this.decryptField(found.id, "totp", found.origin, found.encryptedTotp);
    if (!secret) return null;
    return generateTotpCode(secret);
  }

  exportEncryptedBackup(passphrase: string, workspaceId?: string): string {
    if (workspaceId && isIncognitoWorkspace(workspaceId)) {
      throw new Error("Incognito workspaces cannot be exported to a vault backup.");
    }
    const targetEntries = this.entries
      .filter((e) => !isIncognitoWorkspace(e.workspaceId) && (!workspaceId || e.workspaceId === workspaceId))
      .map((e) => ({
        workspaceId: e.workspaceId,
        origin: e.origin,
        username: e.username,
        password: this.decryptField(e.id, "password", e.origin, e.encryptedPassword),
        totpSecret: e.encryptedTotp
          ? this.decryptField(e.id, "totp", e.origin, e.encryptedTotp)
          : undefined,
        updatedAt: e.updatedAt,
      }));
    return encryptVaultBackup(
      JSON.stringify({
        exportedAt: Date.now(),
        entries: targetEntries,
      }),
      passphrase,
    );
  }

  importEncryptedBackup(
    serialized: string,
    passphrase: string,
    fallbackWorkspaceId = "ws-default",
  ): { added: number; updated: number } {
    if (isIncognitoWorkspace(fallbackWorkspaceId)) {
      throw new Error("Vault backups cannot be imported into an Incognito workspace.");
    }
    const plainJson = decryptVaultBackup(serialized, passphrase);
    const parsed = JSON.parse(plainJson) as {
      entries?: Array<{
        workspaceId?: string;
        origin?: string;
        username?: string;
        password?: string;
        totpSecret?: string;
        updatedAt?: number;
      }>;
    };
    const rawItems = Array.isArray(parsed.entries) ? parsed.entries : [];
    if (rawItems.length > 5000) {
      throw new Error("Vault backup contains too many entries (max 5000).");
    }
    const snapshot = this.entries.map((e) => ({ ...e }));
    let added = 0;
    let updated = 0;
    for (const item of rawItems) {
      if (!item || typeof item.origin !== "string" || typeof item.password !== "string" || !item.password) {
        continue;
      }
      if (item.password.length > 4096) continue;
      try {
        const rawOriginUrl = new URL(item.origin.trim());
        if (rawOriginUrl.username || rawOriginUrl.password) continue;
      } catch {
        continue;
      }
      const cleanOrigin = normalizeExactOrigin(item.origin);
      if (!cleanOrigin) continue;
      const candidateWs = typeof item.workspaceId === "string" && item.workspaceId.trim()
        ? item.workspaceId.trim().slice(0, 128)
        : fallbackWorkspaceId;
      const wsId = isIncognitoWorkspace(candidateWs) ? fallbackWorkspaceId : candidateWs;
      const cleanUser = (typeof item.username === "string" ? item.username : "Account").trim().slice(0, 512) || "Account";
      const existing = this.entries.find(
        (e) => e.workspaceId === wsId && e.origin === cleanOrigin && e.username === cleanUser,
      );
      if (existing) {
        existing.encryptedPassword = this.encryptField(
          existing.id,
          "password",
          cleanOrigin,
          item.password,
        );
        if (typeof item.totpSecret === "string" && item.totpSecret) {
          const valid = parseTotpInput(item.totpSecret);
          if (valid) {
            existing.encryptedTotp = this.encryptField(existing.id, "totp", cleanOrigin, valid);
          }
        }
        existing.updatedAt =
          typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
            ? item.updatedAt
            : Date.now();
        updated += 1;
      } else {
        const entryId = `vault-${crypto.randomUUID().slice(0, 8)}`;
        const validTotp = typeof item.totpSecret === "string" && item.totpSecret
          ? parseTotpInput(item.totpSecret)
          : null;
        const encryptedTotp = validTotp
          ? this.encryptField(entryId, "totp", cleanOrigin, validTotp)
          : undefined;
        this.entries.unshift({
          id: entryId,
          workspaceId: wsId,
          origin: cleanOrigin,
          username: cleanUser,
          encryptedPassword: this.encryptField(entryId, "password", cleanOrigin, item.password),
          ...(encryptedTotp ? { encryptedTotp } : {}),
          updatedAt:
            typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
              ? item.updatedAt
              : Date.now(),
        });
        added += 1;
      }
    }
    if (added > 0 || updated > 0) {
      try {
        this.flushAllEntries();
      } catch (err) {
        this.entries = snapshot;
        throw err;
      }
    }
    return { added, updated };
  }

  upsertEntry(workspaceId: string, origin: string, username: string, password: string): VaultEntryView {
    if (isIncognitoWorkspace(workspaceId)) {
      throw new Error("Passwords cannot be saved in an Incognito workspace.");
    }
    const cleanOrigin = origin.trim();
    const cleanUser = username.trim().slice(0, 512);
    const now = Date.now();
    const existing = this.entries.find(
      (e) => e.workspaceId === workspaceId && e.origin === cleanOrigin && e.username === cleanUser,
    );
    if (existing) {
      const prevPw = existing.encryptedPassword;
      const prevUpdated = existing.updatedAt;
      existing.encryptedPassword = this.encryptField(existing.id, "password", cleanOrigin, password);
      existing.updatedAt = now;
      try {
        this.upsertEntryRow(existing);
      } catch (err) {
        existing.encryptedPassword = prevPw;
        existing.updatedAt = prevUpdated;
        throw err;
      }
      return {
        id: existing.id,
        workspaceId: existing.workspaceId,
        origin: existing.origin,
        username: existing.username,
        updatedAt: existing.updatedAt,
      };
    }
    const entryId = `vault-${crypto.randomUUID().slice(0, 8)}`;
    const encryptedPassword = this.encryptField(entryId, "password", cleanOrigin, password);
    const created: StoredVaultEntry = {
      id: entryId,
      workspaceId,
      origin: cleanOrigin,
      username: cleanUser,
      encryptedPassword,
      updatedAt: now,
    };
    this.entries.unshift(created);
    try {
      this.upsertEntryRow(created);
    } catch (err) {
      this.entries = this.entries.filter((e) => e.id !== entryId);
      throw err;
    }
    return {
      id: created.id,
      workspaceId: created.workspaceId,
      origin: created.origin,
      username: created.username,
      updatedAt: created.updatedAt,
    };
  }

  getEntryMeta(entryId: string): { workspaceId: string; origin: string } | null {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found) return null;
    return { workspaceId: found.workspaceId, origin: found.origin };
  }

  getCredentials(entryId: string): { workspaceId: string; origin: string; username: string; password: string } | null {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found) return null;
    return {
      workspaceId: found.workspaceId,
      origin: found.origin,
      username: found.username,
      password: this.decryptField(found.id, "password", found.origin, found.encryptedPassword),
    };
  }

  findForOrigin(
    workspaceId: string,
    origin: string,
  ): Array<{
    id: string;
    username: string;
    password: string;
    totpCode?: string;
    totpRemainingSec?: number;
  }> {
    return this.entries
      .filter((e) => e.workspaceId === workspaceId && e.origin === origin)
      .map((e) => {
        const secret = e.encryptedTotp
          ? this.decryptField(e.id, "totp", e.origin, e.encryptedTotp)
          : "";
        const totp = secret ? generateTotpCode(secret) : null;
        return {
          id: e.id,
          username: e.username,
          password: this.decryptField(e.id, "password", e.origin, e.encryptedPassword),
          ...(totp ? { totpCode: totp.code, totpRemainingSec: totp.remainingSec } : {}),
        };
      });
  }

  deleteEntry(entryId: string): boolean {
    const prev = this.entries;
    const next = prev.filter((e) => e.id !== entryId);
    if (next.length === prev.length) return false;
    this.entries = next;
    try {
      this.deleteEntryRow(entryId);
    } catch (err) {
      this.entries = prev;
      throw err;
    }
    return true;
  }

  clearWorkspace(workspaceId: string): void {
    const prev = this.entries;
    const next = prev.filter((e) => e.workspaceId !== workspaceId);
    if (next.length !== prev.length) {
      this.entries = next;
      try {
        this.flushAllEntries();
      } catch (err) {
        this.entries = prev;
        throw err;
      }
    }
  }
}
