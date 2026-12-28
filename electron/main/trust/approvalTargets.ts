// Portions adapted from n8n-io/nod (Copyright 2026 n8n GmbH, Apache-2.0).
// Modified for Vizzard Browser (SQLite / Electron WebContentsView runtime). See NOTICE.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface BrowserTargetBindingInput {
  url: string;
  dialog?: string | null;
  action: string;
  key?: string | null;
  details?: Record<string, unknown> | null;
  expectOrigin?: string;
  expectUrl?: string;
  refVersion?: number;
}

export interface BrowserTargetBindingProof {
  targetKey: string;
  expectOrigin: string;
  expectUrl: string;
  refVersion?: number;
}

const DEFAULT_HMAC_KEY = randomBytes(32);

function safeOriginOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function stableJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (seen.has(value)) throw new Error("browser_target_changed: Target binding contains a cycle.");
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((item) => stableJson(item, seen)).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v, seen)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Computes an HMAC-SHA256 `targetKey` digest over `{ url, dialog, action, key, details,
 * expectOrigin, expectUrl, refVersion }` for Vizzard browser anti-TOCTOU confirmation binding.
 */
export function computeBrowserTargetKey(
  input: BrowserTargetBindingInput,
  secret: Buffer | string = DEFAULT_HMAC_KEY,
): BrowserTargetBindingProof {
  const expectOrigin = input.expectOrigin ?? safeOriginOf(input.url);
  const expectUrl = input.expectUrl ?? input.url;
  const payload = stableJson({
    url: input.url,
    dialog: input.dialog ?? null,
    action: input.action,
    key: input.key ?? null,
    details: input.details ?? null,
    expectOrigin,
    expectUrl,
    refVersion: input.refVersion ?? null,
  });
  const targetKey = createHmac("sha256", secret).update(payload).digest("hex");
  return {
    targetKey,
    expectOrigin,
    expectUrl,
    ...(input.refVersion !== undefined ? { refVersion: input.refVersion } : {}),
  };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), "hex");
  const bufB = Buffer.from(b.toLowerCase(), "hex");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Verifies live browser state matches the saved HMAC-SHA256 `targetKey`, `expectOrigin`,
 * `expectUrl`, and monotonic `refVersion`. Throws `{ code: "browser_target_changed", notRun: true }`
 * on any redirect, DOM swap, dialog change, or stale ref version.
 */
export function verifyBrowserTargetBinding(
  saved: BrowserTargetBindingProof,
  current: BrowserTargetBindingInput,
  secret: Buffer | string = DEFAULT_HMAC_KEY,
): { valid: true } {
  const currentOrigin = current.expectOrigin ?? safeOriginOf(current.url);
  if (!saved.expectOrigin || saved.expectOrigin === "null") {
    throw Object.assign(
      new Error("browser_target_changed: Cannot verify an opaque or empty page origin."),
      { code: "browser_target_changed", notRun: true },
    );
  }
  if (currentOrigin !== saved.expectOrigin) {
    throw Object.assign(
      new Error(
        `browser_target_changed: Origin shifted from ${saved.expectOrigin} to ${currentOrigin}.`,
      ),
      { code: "browser_target_changed", notRun: true },
    );
  }
  if (current.url !== saved.expectUrl) {
    throw Object.assign(
      new Error("browser_target_changed: Page URL changed after approval was requested."),
      { code: "browser_target_changed", notRun: true },
    );
  }
  if (saved.refVersion !== current.refVersion) {
    throw Object.assign(
      new Error(
        `browser_target_changed: Target ref version changed (${saved.refVersion ?? "none"} -> ${current.refVersion ?? "none"}).`,
      ),
      { code: "browser_target_changed", notRun: true },
    );
  }
  const recomputed = computeBrowserTargetKey(
    {
      ...current,
      expectOrigin: saved.expectOrigin,
      expectUrl: saved.expectUrl,
    },
    secret,
  );
  if (!constantTimeHexEqual(saved.targetKey, recomputed.targetKey)) {
    throw Object.assign(
      new Error("browser_target_changed: Target HMAC digest no longer matches the approved action."),
      { code: "browser_target_changed", notRun: true },
    );
  }
  return { valid: true };
}
