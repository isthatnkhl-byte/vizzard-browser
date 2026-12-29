import crypto from "node:crypto";
import type { VizzardDatabasePort } from "../ports/storage";

export const MAX_KEEP_OUT_RULES = 100;

export type KeepOutRuleKind = "host" | "origin" | "prefix";
export type KeepOutScope = "domain" | "local" | "computer";

export interface KeepOutRule {
  id: string;
  pattern: string;
  kind: KeepOutRuleKind;
  note: string;
  strict: boolean;
  createdAt: string;
}

export interface KeepOutScopeHint {
  id: string;
  scope: Exclude<KeepOutScope, "domain">;
  entry: string;
  note: string;
  createdAt: string;
}

export class KeepOutBlockedError extends Error {
  readonly pattern: string;
  constructor(pattern: string, url?: string) {
    let targetLabel = "";
    try {
      if (url) targetLabel = new URL(url).hostname;
    } catch {
      targetLabel = "";
    }
    super(
      `Access blocked by owner Keep-Out rule "${pattern}"${targetLabel ? ` (${targetLabel})` : ""}.`,
    );
    this.name = "KeepOutBlockedError";
    this.pattern = pattern;
  }
}

function normalizeKeepOutHost(rawHost: string): string {
  let host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host.includes(":")) {
    try {
      host = new URL(`http://[${host}]`).hostname.slice(1, -1).toLowerCase();
    } catch {
      // Leave invalid literal for caller rejection
    }
  }
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (v4MappedHex) {
    const high = parseInt(v4MappedHex[1]!, 16);
    const low = parseInt(v4MappedHex[2]!, 16);
    host = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  } else {
    const v4MappedDot = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (v4MappedDot) host = v4MappedDot[1]!;
  }
  return host;
}

function normalizeKeepOutOrigin(parsed: URL): string {
  const protocol = parsed.protocol.toLowerCase();
  const host = normalizeKeepOutHost(parsed.hostname);
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  const isDefaultPort =
    (protocol === "https:" && parsed.port === "443") ||
    (protocol === "http:" && parsed.port === "80");
  const portPart = parsed.port && !isDefaultPort ? `:${parsed.port}` : "";
  return `${protocol}//${formattedHost}${portPart}`;
}

function splitHostPort(raw: string): { host: string; port?: string } | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const host = normalizeKeepOutHost(trimmed.slice(1, closeIdx));
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { host };
    if (!/^:\d+$/.test(rest)) return null;
    const portNum = Number(rest.slice(1));
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return { host, port: String(portNum) };
  }
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount > 1) {
    // Bare IPv6 address without brackets (e.g. 2001:db8::1 or ::1)
    const host = normalizeKeepOutHost(trimmed);
    return /^[0-9a-f:.]+$/.test(host) ? { host } : null;
  }
  if (colonCount === 1) {
    const idx = trimmed.indexOf(":");
    const host = normalizeKeepOutHost(trimmed.slice(0, idx));
    const portStr = trimmed.slice(idx + 1);
    if (!host || !/^\d+$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return { host, port: String(portNum) };
  }
  const host = normalizeKeepOutHost(trimmed);
  return host && /^[a-z0-9.-]+$/.test(host) ? { host } : null;
}

function normalizePathname(rawPathname: string): string | null {
  let decoded = rawPathname;
  try {
    for (let pass = 0; pass < 3; pass += 1) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return null;
  }
  const collapsed = decoded.replace(/\\+/g, "/").replace(/\/+/g, "/");
  const segments: string[] = [];
  for (const part of collapsed.split("/")) {
    const cleanPart = part.split(";")[0]!;
    if (!cleanPart || cleanPart === ".") continue;
    if (cleanPart === "..") segments.pop();
    else segments.push(cleanPart);
  }
  const joined = `/${segments.filter(Boolean).join("/")}`.toLowerCase();
  return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
}

export function normalizeKeepOutPattern(rawInput: string): {
  pattern: string;
  kind: KeepOutRuleKind;
} {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error("Enter a valid domain, origin, or URL prefix (1–200 characters, no spaces).");
  }

  // Origin / full URL form: https://mail.corp.internal[:8443][/prefix]
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid URL in Keep-Out rule.");
    }
    const normOrigin = normalizeKeepOutOrigin(parsed);
    if (!normalizeKeepOutHost(parsed.hostname)) {
      throw new Error("Keep-Out URL must include a hostname.");
    }
    const cleanPath = normalizePathname(parsed.pathname);
    if (cleanPath === null) {
      throw new Error("Invalid path encoding in Keep-Out URL.");
    }
    if (cleanPath && cleanPath !== "/") {
      return { pattern: `${normOrigin}${cleanPath}`, kind: "prefix" };
    }
    return { pattern: normOrigin, kind: "origin" };
  }

  // Bare wildcard host (*.internal.corp), [::1]/prefix, or host[:port]/prefix
  const withoutWildcard = trimmed.replace(/^\*\./, "");
  const slashIdx = withoutWildcard.indexOf("/");
  if (slashIdx > 0) {
    const rawHostPort = withoutWildcard.slice(0, slashIdx);
    const parsedHostPort = splitHostPort(rawHostPort);
    if (
      !parsedHostPort ||
      (!parsedHostPort.host.includes(".") &&
        !parsedHostPort.host.includes(":") &&
        parsedHostPort.host !== "localhost")
    ) {
      throw new Error("Invalid host/path Keep-Out pattern.");
    }
    const rawPathPart = withoutWildcard.slice(slashIdx).split(/[?#]/, 1)[0] ?? "/";
    const cleanPath = normalizePathname(rawPathPart);
    if (cleanPath === null) {
      throw new Error("Invalid path encoding in Keep-Out pattern.");
    }
    const fmtHost = parsedHostPort.host.includes(":")
      ? `[${parsedHostPort.host}]`
      : parsedHostPort.host;
    const hostPortStr = parsedHostPort.port ? `${fmtHost}:${parsedHostPort.port}` : fmtHost;
    return {
      pattern: cleanPath === "/" ? hostPortStr : `${hostPortStr}${cleanPath}`,
      kind: cleanPath === "/" ? "host" : "prefix",
    };
  }

  const parsedHostPort = splitHostPort(withoutWildcard);
  if (!parsedHostPort) {
    throw new Error("Invalid Keep-Out domain or host.");
  }
  const fmtHost = parsedHostPort.host.includes(":")
    ? `[${parsedHostPort.host}]`
    : parsedHostPort.host;
  const host = parsedHostPort.port ? `${fmtHost}:${parsedHostPort.port}` : fmtHost;
  return { pattern: host, kind: "host" };
}

function hostMatches(candidateHost: string, ruleHost: string): boolean {
  const host = normalizeKeepOutHost(candidateHost);
  const target = normalizeKeepOutHost(ruleHost);
  if (!host || !target) return false;
  return host === target || host.endsWith(`.${target}`);
}

function portMatches(parsed: URL, rulePort: string | undefined): boolean {
  if (!rulePort) return true;
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return effectivePort === rulePort;
}

export function matchesKeepOutRule(rawUrl: string, rule: Pick<KeepOutRule, "pattern" | "kind">): boolean {
  let candidate = (rawUrl || "").trim();
  for (let depth = 0; depth < 8; depth += 1) {
    candidate = candidate.trim();
    if (/^(?:view-source|blob|filesystem):/i.test(candidate)) {
      candidate = candidate.replace(/^(?:view-source|blob|filesystem):/i, "");
    } else {
      break;
    }
  }
  if (/^(?:view-source|blob|filesystem):/i.test(candidate.trim())) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  else if (parsed.protocol === "wss:") parsed.protocol = "https:";
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const candidateOrigin = normalizeKeepOutOrigin(parsed);

  if (rule.kind === "origin") {
    try {
      return candidateOrigin === normalizeKeepOutOrigin(new URL(rule.pattern));
    } catch {
      return candidateOrigin === rule.pattern.toLowerCase().replace(/\.+$/, "");
    }
  }

  if (rule.kind === "prefix") {
    const candidatePath = normalizePathname(parsed.pathname);
    // Fail closed if URL pathname has malformed percent-encoding.
    if (candidatePath === null) return true;
    if (/^https?:\/\//i.test(rule.pattern)) {
      let ruleUrl: URL;
      try {
        ruleUrl = new URL(rule.pattern);
      } catch {
        return false;
      }
      if (candidateOrigin !== normalizeKeepOutOrigin(ruleUrl)) {
        return false;
      }
      const rp = normalizePathname(ruleUrl.pathname);
      if (!rp || rp === "/") return true;
      return candidatePath === rp || candidatePath.startsWith(`${rp}/`);
    }
    const slashIdx = rule.pattern.indexOf("/");
    const parsedHostPort = splitHostPort(rule.pattern.slice(0, slashIdx));
    if (!parsedHostPort) return false;
    if (!hostMatches(parsed.hostname, parsedHostPort.host)) return false;
    if (!portMatches(parsed, parsedHostPort.port)) return false;
    const rulePath = normalizePathname(rule.pattern.slice(slashIdx).split(/[?#]/, 1)[0] ?? "/");
    if (!rulePath || rulePath === "/") return true;
    return candidatePath === rulePath || candidatePath.startsWith(`${rulePath}/`);
  }

  // kind === "host"
  const parsedHostPort = splitHostPort(rule.pattern);
  if (!parsedHostPort) return false;
  if (!portMatches(parsed, parsedHostPort.port)) {
    return false;
  }
  return hostMatches(parsed.hostname, parsedHostPort.host);
}

/**
 * Persistent Domain/Origin/Path Keep-Out Firewall (`keep_out_rules`),
 * enforcing owner-configured hard boundaries across agent tabs, screenshots,
 * `tab_list`, `web_search`, `fetch_content`, and network redirects.
 */
export class KeepOutStore {
  private readonly database?: VizzardDatabasePort;
  private readonly ownerId: string;
  private cache: KeepOutRule[] = [];

  constructor(opts: { database?: VizzardDatabasePort; ownerId?: string } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
    this.reload();
  }

  private reload(): void {
    if (!this.database || this.database.isClosed()) return;
    try {
      const rows = this.database.primary.all<{
        id: string;
        pattern: string;
        note: string;
        strict?: number;
        created_at: string;
      }>(
        `SELECT id, pattern, note, strict, created_at
         FROM keep_out_rules
         WHERE owner_id = ? AND kind = 'domain'
         ORDER BY created_at DESC`,
        this.ownerId,
      );
      this.cache = rows.map((r) => {
        let matchKind: KeepOutRuleKind = "host";
        try {
          matchKind = normalizeKeepOutPattern(r.pattern).kind;
        } catch {
          // Keep safe default host match
        }
        return {
          id: r.id,
          pattern: r.pattern,
          kind: matchKind,
          note: r.note ?? "",
          strict: Boolean(r.strict),
          createdAt: r.created_at,
        };
      });
    } catch {
      // Table may not exist yet before boot migration completes
    }
  }

  listRules(): KeepOutRule[] {
    return this.cache.map((r) => ({ ...r }));
  }

  addRule(rawPattern: string, note = "", options: { strict?: boolean } = {}): KeepOutRule[] {
    const { pattern, kind } = normalizeKeepOutPattern(rawPattern);
    const cleanNote = note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
    const strictFlag = options.strict === true;
    const existing = this.cache.find((r) => r.pattern === pattern);
    if (!existing && this.cache.length >= MAX_KEEP_OUT_RULES) {
      throw new Error(
        `The Keep-Out list already has ${MAX_KEEP_OUT_RULES} rules. Remove old rules in Settings first.`,
      );
    }

    const id = existing?.id ?? crypto.randomUUID();
    const createdAt = existing?.createdAt ?? new Date().toISOString();

    if (this.database && !this.database.isClosed()) {
      this.database.transactionSync((tx) => {
        tx.run(
          `INSERT INTO keep_out_rules(id, owner_id, kind, pattern, note, strict, created_at)
           VALUES(?, ?, 'domain', ?, ?, ?, ?)
           ON CONFLICT(owner_id, kind, pattern) DO UPDATE SET
             note = excluded.note,
             strict = excluded.strict`,
          id,
          this.ownerId,
          pattern,
          cleanNote,
          strictFlag ? 1 : 0,
          createdAt,
        );
      });
    }

    if (existing) {
      existing.kind = kind;
      existing.note = cleanNote;
      existing.strict = strictFlag;
    } else {
      this.cache.unshift({ id, pattern, kind, note: cleanNote, strict: strictFlag, createdAt });
    }
    return this.listRules();
  }

  removeRule(patternOrId: string): KeepOutRule[] {
    const target = patternOrId.trim();
    if (!target) return this.listRules();

    let normalizedPattern = target;
    try {
      normalizedPattern = normalizeKeepOutPattern(target).pattern;
    } catch {
      // May be a UUID id
    }

    if (this.database && !this.database.isClosed()) {
      this.database.transactionSync((tx) => {
        tx.run(
          `DELETE FROM keep_out_rules WHERE owner_id = ? AND kind = 'domain' AND (id = ? OR pattern = ? OR pattern = ?)`,
          this.ownerId,
          target,
          target,
          normalizedPattern,
        );
      });
    }

    this.cache = this.cache.filter(
      (r) => r.id !== target && r.pattern !== target && r.pattern !== normalizedPattern,
    );
    return this.listRules();
  }

  matchUrl(rawUrl: string): KeepOutRule | null {
    if (!rawUrl || this.cache.length === 0) return null;
    for (const rule of this.cache) {
      if (matchesKeepOutRule(rawUrl, rule)) {
        return { ...rule };
      }
    }
    return null;
  }

  isBlocked(rawUrl: string): boolean {
    return this.matchUrl(rawUrl) !== null;
  }

  /**
   * Matches only rules where the owner explicitly opted into strict blocking
   * (restricting manual user tabs too, while non-strict rules leave manual tabs open).
   */
  isStrictlyBlocked(rawUrl: string): boolean {
    if (!rawUrl || this.cache.length === 0) return false;
    for (const rule of this.cache) {
      if (rule.strict && matchesKeepOutRule(rawUrl, rule)) {
        return true;
      }
    }
    return false;
  }

  listScopeHints(scope: Exclude<KeepOutScope, "domain">): KeepOutScopeHint[] {
    if (!this.database || this.database.isClosed()) return [];
    const rows = this.database.primary.all<{
      id: string;
      pattern: string;
      note: string;
      created_at: string;
    }>(
      `SELECT id, pattern, note, created_at
       FROM keep_out_rules
       WHERE owner_id = ? AND kind = ?
       ORDER BY created_at DESC`,
      this.ownerId,
      scope,
    );
    return rows.map((r) => ({
      id: r.id,
      scope,
      entry: r.pattern,
      note: r.note ?? "",
      createdAt: r.created_at,
    }));
  }

  addScopeHint(
    scope: Exclude<KeepOutScope, "domain">,
    rawEntry: string,
    note = "",
  ): KeepOutScopeHint[] {
    const entry = rawEntry.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!entry || entry.length > 512) {
      throw new Error("Keep-Out entry must be between 1 and 512 characters.");
    }
    const cleanNote = note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
    if (this.database && !this.database.isClosed()) {
      const existing = this.listScopeHints(scope);
      const hit = existing.find((item) => item.entry === entry);
      if (!hit && existing.length >= MAX_KEEP_OUT_RULES) {
        const noun = scope === "local" ? "folders" : "apps";
        throw new Error(
          `The Keep-Out list already has ${MAX_KEEP_OUT_RULES} ${noun}. The owner can remove some in Settings.`,
        );
      }
      const id = hit?.id ?? crypto.randomUUID();
      const createdAt = hit?.createdAt ?? new Date().toISOString();
      this.database.transactionSync((tx) => {
        tx.run(
          `INSERT INTO keep_out_rules(id, owner_id, kind, pattern, note, strict, created_at)
           VALUES(?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(owner_id, kind, pattern) DO UPDATE SET note = excluded.note`,
          id,
          this.ownerId,
          scope,
          entry,
          cleanNote,
          createdAt,
        );
      });
    }
    return this.listScopeHints(scope);
  }

  removeScopeHint(
    scope: Exclude<KeepOutScope, "domain">,
    entryOrId: string,
  ): KeepOutScopeHint[] {
    const target = entryOrId.trim();
    if (target && this.database && !this.database.isClosed()) {
      this.database.transactionSync((tx) => {
        tx.run(
          `DELETE FROM keep_out_rules WHERE owner_id = ? AND kind = ? AND (id = ? OR pattern = ?)`,
          this.ownerId,
          scope,
          target,
          target,
        );
      });
    }
    return this.listScopeHints(scope);
  }

  assertAllowed(rawUrl: string): void {
    const hit = this.matchUrl(rawUrl);
    if (hit) {
      throw new KeepOutBlockedError(hit.pattern, rawUrl);
    }
  }
}

export function createKeepOutStore(opts: {
  database?: VizzardDatabasePort;
  ownerId?: string;
} = {}): KeepOutStore {
  return new KeepOutStore(opts);
}
