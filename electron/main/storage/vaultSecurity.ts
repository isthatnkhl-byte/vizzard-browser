import crypto from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const COMMON_WEAK_PATTERNS = [
  "password",
  "pass123",
  "123456",
  "qwerty",
  "admin123",
  "letmein",
  "welcome",
  "iloveyou",
  "monkey",
  "dragon",
  "football",
  "abc123",
];

export type VaultHealthStatus = "strong" | "weak" | "reused" | "old";

/**
 * Extracts and validates a Base32 TOTP secret from either a raw secret string
 * or an `otpauth://totp/...` provisioning URI.
 */
export function parseTotpInput(raw: string): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "otpauth:" || parsed.hostname.toLowerCase() !== "totp") {
        return null;
      }
      candidate = parsed.searchParams.get("secret") || "";
    } catch {
      return null;
    }
  }

  const normalized = candidate.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase();
  if (normalized.length < 8) return null;
  if (!/^[A-Z2-7]+$/.test(normalized)) return null;
  return normalized;
}

export function decodeBase32(secret: string): Buffer {
  const clean = secret.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Generates an RFC 6238 HMAC-SHA1 TOTP code and remaining seconds in the current window.
 */
export function generateTotpCode(
  secretOrUri: string,
  nowMs = Date.now(),
  periodSec = 30,
  digits = 6,
): { code: string; remainingSec: number } | null {
  const secret = parseTotpInput(secretOrUri);
  if (!secret) return null;
  if (!Number.isInteger(periodSec) || periodSec < 10 || periodSec > 120) return null;
  if (digits !== 6 && digits !== 8) return null;
  const key = decodeBase32(secret);
  if (key.length === 0) return null;

  try {
    const epochSec = Math.floor(nowMs / 1000);
    const counter = Math.floor(epochSec / periodSec);
    const remainingSec = periodSec - (epochSec % periodSec);

    const counterBuf = Buffer.alloc(8);
    const high = Math.floor(counter / 0x100000000);
    const low = counter >>> 0;
    counterBuf.writeUInt32BE(high, 0);
    counterBuf.writeUInt32BE(low, 4);

    const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);

    const mod = Math.pow(10, digits);
    const code = String(binary % mod).padStart(digits, "0");
    return { code, remainingSec };
  } finally {
    key.fill(0);
  }
}

export function auditVaultPasswords(
  items: Array<{ id: string; password: string; updatedAt: number }>,
  nowMs = Date.now(),
): Map<string, { status: VaultHealthStatus; reasons: string[] }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item.password) continue;
    counts.set(item.password, (counts.get(item.password) ?? 0) + 1);
  }

  const results = new Map<string, { status: VaultHealthStatus; reasons: string[] }>();
  const oldCutoffMs = 180 * 24 * 60 * 60 * 1000;

  for (const item of items) {
    const pw = item.password || "";
    const reasons: string[] = [];

    const hasLower = /[a-z]/.test(pw);
    const hasUpper = /[A-Z]/.test(pw);
    const hasDigit = /\d/.test(pw);
    const hasSymbol = /[^A-Za-z0-9]/.test(pw);
    const variety = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;
    const lowerPw = pw.toLowerCase();

    const isWeak =
      pw.length < 10 ||
      variety < 3 ||
      COMMON_WEAK_PATTERNS.some((pat) => lowerPw.includes(pat));
    const isReused = Boolean(pw && (counts.get(pw) ?? 0) > 1);
    const isOld = item.updatedAt > 0 && nowMs - item.updatedAt > oldCutoffMs;

    if (isWeak) reasons.push("Short or low-complexity password");
    if (isReused) reasons.push("Reused across multiple sites");
    if (isOld) reasons.push("Older than 180 days");

    let status: VaultHealthStatus = "strong";
    if (isWeak) status = "weak";
    else if (isReused) status = "reused";
    else if (isOld) status = "old";

    results.set(item.id, { status, reasons });
  }

  return results;
}

const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const VAULT_BACKUP_V2_SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

interface EncryptedVaultEnvelopeV1 {
  format: "vizzard-vault-v1";
  saltB64: string;
  ivB64: string;
  tagB64: string;
  cipherB64: string;
}

interface EncryptedVaultEnvelopeV2 {
  format: "vizzard-vault-v2";
  kdf: {
    alg: "scrypt";
    N: number;
    r: number;
    p: number;
  };
  saltB64: string;
  ivB64: string;
  tagB64: string;
  cipherB64: string;
}

type EncryptedVaultEnvelope = EncryptedVaultEnvelopeV1 | EncryptedVaultEnvelopeV2;

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function encryptVaultBackup(payloadJson: string, passphrase: string): string {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("Passphrase must be at least 8 characters.");
  }
  if (Buffer.byteLength(payloadJson, "utf8") > MAX_BACKUP_BYTES) {
    throw new Error("Vault backup payload exceeds 16 MiB limit.");
  }
  const salt = crypto.randomBytes(32);
  const key = crypto.scryptSync(passphrase, salt, 32, VAULT_BACKUP_V2_SCRYPT);
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from("vizzard-vault-v2", "utf8"));
    const encrypted = Buffer.concat([cipher.update(payloadJson, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope: EncryptedVaultEnvelopeV2 = {
      format: "vizzard-vault-v2",
      kdf: {
        alg: "scrypt",
        N: VAULT_BACKUP_V2_SCRYPT.N,
        r: VAULT_BACKUP_V2_SCRYPT.r,
        p: VAULT_BACKUP_V2_SCRYPT.p,
      },
      saltB64: salt.toString("base64"),
      ivB64: iv.toString("base64"),
      tagB64: tag.toString("base64"),
      cipherB64: encrypted.toString("base64"),
    };
    return JSON.stringify(envelope, null, 2);
  } finally {
    key.fill(0);
  }
}

export function decryptVaultBackup(serialized: string, passphrase: string): string {
  if (!passphrase) {
    throw new Error("Passphrase is required to decrypt vault backup.");
  }
  if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_BACKUP_BYTES) {
    throw new Error("Backup file exceeds 16 MiB limit.");
  }
  let parsed: Partial<EncryptedVaultEnvelope>;
  try {
    parsed = JSON.parse(serialized) as Partial<EncryptedVaultEnvelope>;
  } catch {
    throw new Error("Backup file is not valid JSON.");
  }
  if (
    (parsed.format !== "vizzard-vault-v1" && parsed.format !== "vizzard-vault-v2") ||
    typeof parsed.saltB64 !== "string" ||
    typeof parsed.ivB64 !== "string" ||
    typeof parsed.tagB64 !== "string" ||
    typeof parsed.cipherB64 !== "string" ||
    !parsed.saltB64 ||
    !parsed.ivB64 ||
    !parsed.tagB64 ||
    !parsed.cipherB64
  ) {
    throw new Error("Unrecognized Vizzard vault backup format.");
  }

  const salt = Buffer.from(parsed.saltB64, "base64");
  const iv = Buffer.from(parsed.ivB64, "base64");
  const tag = Buffer.from(parsed.tagB64, "base64");
  const ciphertext = Buffer.from(parsed.cipherB64, "base64");
  if (salt.length < 16 || salt.length > 64 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("Vault backup envelope has invalid cryptographic field lengths.");
  }

  let key: Buffer;
  if (parsed.format === "vizzard-vault-v2") {
    const kdf = parsed.kdf;
    if (
      !kdf ||
      kdf.alg !== "scrypt" ||
      !isPowerOfTwo(kdf.N) ||
      kdf.N < 16384 ||
      kdf.N > 262144 ||
      !Number.isInteger(kdf.r) ||
      kdf.r < 4 ||
      kdf.r > 16 ||
      !Number.isInteger(kdf.p) ||
      kdf.p < 1 ||
      kdf.p > 4
    ) {
      throw new Error("Vault backup KDF parameters are invalid or unsafe.");
    }
    const estMem = 128 * kdf.N * kdf.r * kdf.p;
    if (estMem > 256 * 1024 * 1024) {
      throw new Error("Vault backup KDF memory requirement exceeds safety cap.");
    }
    key = crypto.scryptSync(passphrase, salt, 32, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      maxmem: Math.max(128 * 1024 * 1024, estMem * 2),
    });
  } else {
    key = crypto.scryptSync(passphrase, salt, 32);
  }

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    if (parsed.format === "vizzard-vault-v2") {
      decipher.setAAD(Buffer.from("vizzard-vault-v2", "utf8"));
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Incorrect passphrase or corrupted vault backup.");
  } finally {
    key.fill(0);
  }
}
