// Portions adapted from n8n-io/nod (Copyright 2026 n8n GmbH, Apache-2.0).
// Modified for Vizzard Browser (SQLite / Electron WebContentsView runtime). See NOTICE.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { VizzardDatabasePort } from "../ports/storage";

export const VAULT_KEY_BYTES = 32;
export const VAULT_NONCE_BYTES = 12;
export const VAULT_AUTH_TAG_BYTES = 16;
export const VAULT_AAD_PREFIX = "aad1:";
export const VAULT_AAD_V2_PREFIX = "aad2:";
export const VAULT_MASTER_KEY_META_PREFIX = "vault_master_key_v1:";

const KEY_CHECK_PLAINTEXT = "vizzard-vault-key-check-v1";
const KEY_CHECK_FIELD = "key-check";
const KEY_CHECK_ENTRY = "master";

export class VaultIntegrityError extends Error {
  readonly statusCode = 500;
  readonly code = "vault_integrity_error";

  constructor(message = "Encrypted vault record failed authentication check.") {
    super(message);
    this.name = "VaultIntegrityError";
  }
}

export interface VaultKeyProtector {
  isAvailable(): boolean;
  wrap(plainBase64: string): string;
  unwrap(wrappedBlob: string): string;
}

function assertMasterKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
    throw new Error(`Vault master key must be exactly ${VAULT_KEY_BYTES} bytes.`);
  }
}

export function generateMasterVaultKey(): Buffer {
  return randomBytes(VAULT_KEY_BYTES);
}

/**
 * Encrypts a UTF-8 string with AES-256-GCM bound to Additional Authenticated Data
 * (`JSON.stringify(binding)`). Layout: base64(12-byte nonce || 16-byte tag || ciphertext).
 */
export function sealVaultValue(key: Buffer, binding: readonly string[], value: string): string {
  assertMasterKey(key);
  const nonce = randomBytes(VAULT_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, {
    authTagLength: VAULT_AUTH_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(JSON.stringify(binding), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

/**
 * Decrypts and authenticates an AES-256-GCM payload produced by `sealVaultValue`.
 * Any modification to ciphertext, nonce, tag, or AAD binding fails closed.
 */
export function openVaultValue(key: Buffer, binding: readonly string[], ciphertext: string): string {
  assertMasterKey(key);
  if (typeof ciphertext !== "string" || !ciphertext) {
    throw new VaultIntegrityError("Encrypted vault payload is empty.");
  }
  if (ciphertext.length > 2 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) {
    throw new VaultIntegrityError("Encrypted vault payload is malformed.");
  }
  const bytes = Buffer.from(ciphertext, "base64");
  if (bytes.length < VAULT_NONCE_BYTES + VAULT_AUTH_TAG_BYTES) {
    throw new VaultIntegrityError("Encrypted vault payload is truncated.");
  }
  const nonce = bytes.subarray(0, VAULT_NONCE_BYTES);
  const tag = bytes.subarray(VAULT_NONCE_BYTES, VAULT_NONCE_BYTES + VAULT_AUTH_TAG_BYTES);
  const body = bytes.subarray(VAULT_NONCE_BYTES + VAULT_AUTH_TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, {
      authTagLength: VAULT_AUTH_TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(JSON.stringify(binding), "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    throw new VaultIntegrityError(
      "Encrypted vault record failed authentication or AAD binding check.",
    );
  }
}

export function fieldBinding(
  ownerId: string,
  entryId: string,
  fieldName: string,
): readonly [string, string, string] {
  return [ownerId, entryId, fieldName];
}

export function isAadEnvelope(blob: string | null | undefined): boolean {
  return typeof blob === "string" && blob.startsWith(VAULT_AAD_PREFIX);
}

export function isOriginAadEnvelope(blob: string | null | undefined): boolean {
  return typeof blob === "string" && blob.startsWith(VAULT_AAD_V2_PREFIX);
}

export function isAnyAadEnvelope(blob: string | null | undefined): boolean {
  return isOriginAadEnvelope(blob) || isAadEnvelope(blob);
}

export function recordBinding(
  ownerId: string,
  entryId: string,
  fieldName: string,
  origin: string,
): readonly [string, string, string, string, string] {
  return ["vz-vault-v2", ownerId, entryId, fieldName, origin];
}

/**
 * Seals a vault record field with `aad2:` bound to `[ownerId, entryId, fieldName, origin]`,
 * defeating owner swaps, row swaps, field swaps (password <-> totp), AND origin-column edits.
 */
export function sealOriginBoundField(
  key: Buffer,
  ownerId: string,
  entryId: string,
  fieldName: string,
  origin: string,
  value: string,
): string {
  return `${VAULT_AAD_V2_PREFIX}${sealVaultValue(
    key,
    recordBinding(ownerId, entryId, fieldName, origin),
    value,
  )}`;
}

/**
 * Opens an `aad2:` envelope bound strictly to `[ownerId, entryId, fieldName, origin]`.
 */
export function openOriginBoundField(
  key: Buffer,
  ownerId: string,
  entryId: string,
  fieldName: string,
  origin: string,
  envelope: string,
): string {
  if (!isOriginAadEnvelope(envelope)) {
    throw new VaultIntegrityError("Vault value is not an origin-bound aad2 envelope.");
  }
  return openVaultValue(
    key,
    recordBinding(ownerId, entryId, fieldName, origin),
    envelope.slice(VAULT_AAD_V2_PREFIX.length),
  );
}

/**
 * Checks whether any AAD-sealed rows already exist in SQLite for this owner so a missing
 * `vault_key_check` row cannot silently trigger generation of a replacement master key.
 */
export function sealedDataExistsForOwner(
  db: Pick<VizzardDatabasePort, "primary">,
  ownerId: string,
): boolean {
  const checks: Array<{ sql: string }> = [
    {
      sql: `SELECT 1 FROM vault_entries WHERE owner_id = ? AND (ciphertext LIKE 'aad1:%' OR ciphertext LIKE 'aad2:%' OR totp_ciphertext LIKE 'aad1:%' OR totp_ciphertext LIKE 'aad2:%') LIMIT 1`,
    },
    {
      sql: `SELECT 1 FROM vault_cards WHERE owner_id = ? AND (ciphertext LIKE 'aad1:%' OR ciphertext LIKE 'aad2:%') LIMIT 1`,
    },
    {
      sql: `SELECT 1 FROM mcp_connections WHERE owner_id = ? AND (credentials_ciphertext LIKE 'aad1:%' OR credentials_ciphertext LIKE 'aad2:%') LIMIT 1`,
    },
  ];
  for (const check of checks) {
    try {
      if (db.primary.get(check.sql, ownerId)) return true;
    } catch {
      // Optional table may not exist in minimal unit-test fixtures.
    }
  }
  return false;
}

/**
 * Seals a vault record field with the `aad1:` version prefix and strict
 * `[ownerId, entryId, fieldName]` AAD binding to defeat database row/field swaps.
 */
export function sealBoundField(
  key: Buffer,
  ownerId: string,
  entryId: string,
  fieldName: string,
  value: string,
): string {
  return `${VAULT_AAD_PREFIX}${sealVaultValue(key, fieldBinding(ownerId, entryId, fieldName), value)}`;
}

/**
 * Opens an `aad1:` envelope bound strictly to `[ownerId, entryId, fieldName]`.
 */
export function openBoundField(
  key: Buffer,
  ownerId: string,
  entryId: string,
  fieldName: string,
  envelope: string,
): string {
  if (!isAadEnvelope(envelope)) {
    throw new VaultIntegrityError("Vault value is not an AAD-sealed envelope.");
  }
  return openVaultValue(
    key,
    fieldBinding(ownerId, entryId, fieldName),
    envelope.slice(VAULT_AAD_PREFIX.length),
  );
}

export function createKeyCheckBlob(key: Buffer, ownerId: string): string {
  return sealBoundField(key, ownerId, KEY_CHECK_ENTRY, KEY_CHECK_FIELD, KEY_CHECK_PLAINTEXT);
}

export function verifyKeyCheckBlob(key: Buffer, ownerId: string, checkBlob: string): boolean {
  try {
    return (
      openBoundField(key, ownerId, KEY_CHECK_ENTRY, KEY_CHECK_FIELD, checkBlob) ===
      KEY_CHECK_PLAINTEXT
    );
  } catch {
    return false;
  }
}

/**
 * Loads or creates the per-owner 32-byte AES-256-GCM master key, wrapping it at rest via
 * the OS DPAPI/safeStorage protector (or injected test cipher) and verifying it against
 * `vault_key_check`.
 */
export function loadOrInitVaultKey(
  db: VizzardDatabasePort,
  ownerId: string,
  protector: VaultKeyProtector,
): Buffer {
  if (!protector.isAvailable()) {
    throw new Error(
      "OS encryption is unavailable. Vizzard did not save or unlock vault secrets.",
    );
  }
  const metaKey = `${VAULT_MASTER_KEY_META_PREFIX}${ownerId}`;
  return db.transactionSync((tx) => {
    const wrappedRow = tx.get<{ value: string }>(
      "SELECT value FROM browser_store_meta WHERE key = ?",
      metaKey,
    );
    const checkRow = tx.get<{ check_blob: string }>(
      "SELECT check_blob FROM vault_key_check WHERE owner_id = ?",
      ownerId,
    );

    if (wrappedRow?.value) {
      let decoded: Buffer;
      try {
        const unwrapped = protector.unwrap(wrappedRow.value);
        if (typeof unwrapped !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(unwrapped)) {
          throw new Error("Invalid base64 key material");
        }
        decoded = Buffer.from(unwrapped, "base64");
      } catch {
        throw new VaultIntegrityError("The Vault master key could not be unwrapped.");
      }
      if (decoded.length !== VAULT_KEY_BYTES) {
        decoded.fill(0);
        throw new VaultIntegrityError("The stored Vault master key has an invalid length.");
      }
      if (checkRow?.check_blob) {
        if (!verifyKeyCheckBlob(decoded, ownerId, checkRow.check_blob)) {
          decoded.fill(0);
          throw new VaultIntegrityError("The Vault master key does not match vault_key_check.");
        }
      } else if (sealedDataExistsForOwner({ primary: tx }, ownerId)) {
        decoded.fill(0);
        throw new VaultIntegrityError(
          "vault_key_check is missing while encrypted vault records already exist.",
        );
      } else {
        const nowIso = new Date().toISOString();
        tx.run(
          `INSERT INTO vault_key_check(owner_id, check_blob, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(owner_id) DO UPDATE SET check_blob = excluded.check_blob, updated_at = excluded.updated_at`,
          ownerId,
          createKeyCheckBlob(decoded, ownerId),
          nowIso,
        );
      }
      return decoded;
    }

    if (checkRow?.check_blob) {
      throw new VaultIntegrityError(
        "A vault_key_check record exists but the wrapped Vault master key is missing.",
      );
    }

    if (sealedDataExistsForOwner({ primary: tx }, ownerId)) {
      throw new VaultIntegrityError(
        "Encrypted vault records already exist but the wrapped Vault master key is missing.",
      );
    }

    const generated = generateMasterVaultKey();
    const wrapped = protector.wrap(generated.toString("base64"));
    const nowIso = new Date().toISOString();
    tx.run(
      `INSERT INTO browser_store_meta(key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      metaKey,
      wrapped,
      nowIso,
    );
    tx.run(
      `INSERT INTO vault_key_check(owner_id, check_blob, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET check_blob = excluded.check_blob, updated_at = excluded.updated_at`,
      ownerId,
      createKeyCheckBlob(generated, ownerId),
      nowIso,
    );
    return generated;
  }, "immediate");
}
