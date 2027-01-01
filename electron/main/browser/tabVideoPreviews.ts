export interface TabPreviewLease {
  tabId: string;
  mediaSourceId: string;
  grantedAt: number;
  expiresAt: number;
}

export interface TabPreviewCandidate {
  tabId: string;
  url: string;
  isIncognito?: boolean;
  isKeepOut?: boolean;
  isVaultOrAuth?: boolean;
  isHibernated?: boolean;
  getMediaSourceId?: () => string | null | undefined;
}

export interface TabVideoPreviewOptions {
  maxConcurrent?: number;
  leaseTtlMs?: number;
  now?: () => number;
}

/**
 * Coordinates zero-copy live tab compositor preview leases (`getMediaSourceId`)
 * for AI sidebar active-tab cards and tab hover previews.
 *
 * Enforces hard security & resource invariants:
 * - Max 4 concurrent live preview leases (oldest LRU lease evicted automatically)
 * - 20-second lease TTL unless actively renewed
 * - Strictly refuses/revokes previews for Incognito, Keep-Out, Vault/Auth, or hibernated tabs
 */
export class TabVideoPreviewCoordinator {
  private readonly maxConcurrent: number;
  private readonly leaseTtlMs: number;
  private readonly now: () => number;
  private readonly leases = new Map<string, TabPreviewLease>();

  constructor(opts?: TabVideoPreviewOptions) {
    this.maxConcurrent = Math.max(1, Math.min(8, opts?.maxConcurrent ?? 4));
    this.leaseTtlMs = Math.max(2_000, Math.min(60_000, opts?.leaseTtlMs ?? 20_000));
    this.now = opts?.now ?? (() => Date.now());
  }

  private isSensitiveUrl(rawUrl: string): boolean {
    const u = (rawUrl || "").toLowerCase();
    if (!u || u.startsWith("vizzard://") || u.startsWith("about:")) return true;
    return /accounts\.google\.|login\.microsoftonline\.|appleid\.apple\.|auth0\.|okta\.|1password\.|bitwarden\.|lastpass\.|dashlane\.|vault|\/(?:signin|login|oauth|checkout|payment|billing)\b/i.test(
      u,
    );
  }

  /**
   * Immediately revokes an active preview lease if the tab navigates mid-stream
   * into an auth, vault, payment, Keep-Out, or Incognito context.
   */
  enforceNavigationSafety(
    tabId: string,
    newUrl: string,
    flags?: { isKeepOut?: boolean; isIncognito?: boolean },
  ): { revoked: boolean; reason?: string } {
    if (!this.leases.has(tabId)) return { revoked: false };
    if (flags?.isIncognito) {
      this.leases.delete(tabId);
      return { revoked: true, reason: "incognito" };
    }
    if (flags?.isKeepOut) {
      this.leases.delete(tabId);
      return { revoked: true, reason: "keep_out" };
    }
    if (this.isSensitiveUrl(newUrl)) {
      this.leases.delete(tabId);
      return { revoked: true, reason: "sensitive_url" };
    }
    return { revoked: false };
  }

  pruneExpired(): string[] {
    const t = this.now();
    const removed: string[] = [];
    for (const [tabId, lease] of this.leases.entries()) {
      if (lease.expiresAt <= t) {
        this.leases.delete(tabId);
        removed.push(tabId);
      }
    }
    return removed;
  }

  requestLease(candidate: TabPreviewCandidate): {
    ok: boolean;
    lease?: TabPreviewLease;
    reason?: string;
    evictedTabIds?: string[];
  } {
    this.pruneExpired();

    if (candidate.isIncognito) {
      this.revoke(candidate.tabId);
      return { ok: false, reason: "Preview disabled for Incognito tabs." };
    }
    if (candidate.isKeepOut) {
      this.revoke(candidate.tabId);
      return { ok: false, reason: "Preview disabled for Keep-Out protected sites." };
    }
    if (candidate.isVaultOrAuth || this.isSensitiveUrl(candidate.url)) {
      this.revoke(candidate.tabId);
      return { ok: false, reason: "Preview disabled for internal, auth, or Vault pages." };
    }
    if (candidate.isHibernated) {
      this.revoke(candidate.tabId);
      return { ok: false, reason: "Cannot preview a hibernated tab." };
    }

    const sourceId = candidate.getMediaSourceId?.() ?? "";
    if (!sourceId) {
      return { ok: false, reason: "Tab media source is unavailable." };
    }

    const t = this.now();
    const evictedTabIds: string[] = [];

    // Refresh existing lease in LRU order
    if (this.leases.has(candidate.tabId)) {
      this.leases.delete(candidate.tabId);
    }

    while (this.leases.size >= this.maxConcurrent) {
      const oldestKey = this.leases.keys().next().value;
      if (!oldestKey) break;
      this.leases.delete(oldestKey);
      evictedTabIds.push(oldestKey);
    }

    const lease: TabPreviewLease = {
      tabId: candidate.tabId,
      mediaSourceId: sourceId,
      grantedAt: t,
      expiresAt: t + this.leaseTtlMs,
    };
    this.leases.set(candidate.tabId, lease);
    return { ok: true, lease, evictedTabIds };
  }

  renew(tabId: string): TabPreviewLease | null {
    this.pruneExpired();
    const existing = this.leases.get(tabId);
    if (!existing) return null;
    const t = this.now();
    const updated: TabPreviewLease = {
      ...existing,
      expiresAt: t + this.leaseTtlMs,
    };
    this.leases.delete(tabId);
    this.leases.set(tabId, updated);
    return updated;
  }

  revoke(tabId: string): boolean {
    return this.leases.delete(tabId);
  }

  revokeAll(): void {
    this.leases.clear();
  }

  listActive(): TabPreviewLease[] {
    this.pruneExpired();
    return [...this.leases.values()];
  }
}
