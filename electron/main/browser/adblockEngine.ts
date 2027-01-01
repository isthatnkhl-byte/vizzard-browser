import fs from "node:fs";
import path from "node:path";
import {
  ENGINE_VERSION,
  FiltersEngine,
  Request,
  type RequestType,
} from "@ghostery/adblocker";
import type { Session, WebContents } from "electron";
import type { AdblockStats, BlockedRequestLogEntry, ExtensionInfo } from "../../../shared/types";
import { readResponseTextBounded, safePublicFetchResolved } from "../mcp/safeRemoteFetch";
import { extractOnionLocationFromHeaders } from "../network/httpsOnlyGuard";
import { assertPublicAgentUrl, isLiteralPrivateOrLocalUrl } from "../network/ssrfGuard";
import { isAuthOrIdentityFlowUrl, isGoogleAuthCompanionUrl } from "./authUrlMatchers";
import { compileAdblockRulesInWorker, type CompiledAdblockRuleIndex } from "./adblockWorker";

/**
 * Known adblock extensions detected for hand-off awareness.
 */
export const KNOWN_ADBLOCK_EXTENSIONS = new Map<string, string>([
  ["gighmmpiobklfepjocnamgkkbiglidom", "AdBlock"],
  ["cfhdojbkjhnklbpkdaibdccddilifddb", "Adblock Plus"],
  ["ddkjiahejlhfcafbddmgiahcphecmpfh", "uBlock Origin Lite"],
  ["bgnkhhnnamicmpeenaelnjfhikgbkllg", "AdGuard"],
  ["apjcbfpjihpedihablmalmbbhjpklbdf", "AdGuard Beta"],
  ["cmedhionkhpnakcndndgjdbohmhepckk", "Adblock for YouTube"],
  ["lgblnfidahcdcjddiepkckcfdhpknnjh", "Stands AdBlocker"],
  ["mlomiejdfkolichcflejclcbmpeaniij", "Ghostery"],
  ["ohahllgiabjaoigichmmfljhkcfikeof", "AdBlocker Ultimate"],
  ["bkkbcggnhapdmkeljlodobbkopceiche", "Poper Blocker"],
  ["epcnnfbjfcgphgdmggkamkmgojdagdnn", "uBlock"],
  ["gekdekpbfehejjiecgonmgmepbdnaggp", "Total Adblock"],
  ["cjpalhdlnbpafiamejdnhcphjbkeiagm", "uBlock Origin"],
]);

/**
 * Extracts registrable domain ONLY for http(s) sites.
 */
export function extractSiteExceptionKey(rawUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return undefined;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  // Handle common 2-part public suffixes cleanly (co.uk, com.au, etc.)
  const sld = parts[parts.length - 2];
  const tld = parts[parts.length - 1];
  if (tld.length === 2 && ["co", "com", "org", "net", "edu", "gov"].includes(sld) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

/**
 * Sorted immutable site exception list helper.
 */
export function updateExceptedSitesList(
  current: string[],
  site: string,
  excepted: boolean,
): string[] {
  const next = new Set(current);
  if (excepted) next.add(site);
  else next.delete(site);
  return [...next].sort();
}

export interface CompiledNetworkRule {
  raw: string;
  isException: boolean;
  domainAnchor: string | null;
  substring: string;
  thirdPartyOnly: boolean;
  firstPartyOnly: boolean;
  resourceTypes: Set<string> | null;
  includeDomains: string[];
  excludeDomains: string[];
}

export interface CompiledCosmeticRule {
  domains: string[]; // empty => generic across all sites
  excludeDomains: string[];
  selector: string;
}

const BUNDLED_ABP_RULES = [
  "||doubleclick.net^",
  "||googlesyndication.com^",
  "||googleadservices.com^",
  "||googletagmanager.com^",
  "||google-analytics.com^",
  "||analytics.google.com^",
  "||adservice.google.com^",
  "||pagead2.googlesyndication.com^",
  "||connect.facebook.net^$third-party",
  "||pixel.facebook.com^",
  "||ads.facebook.com^",
  "||an.facebook.com^",
  "||ads-twitter.com^",
  "||analytics.twitter.com^",
  "||static.ads-twitter.com^",
  "||ads.linkedin.com^",
  "||px.ads.linkedin.com^",
  "||bat.bing.com^",
  "||hotjar.com^",
  "||mixpanel.com^",
  "||segment.io^",
  "||clarity.ms^",
  "||sentry.io^$third-party",
  "/pagead/$script,xhr,subdocument",
  "/gampad/ads",
  "/pixel.gif$image",
  "@@||accounts.google.com^",
  "@@||accounts.google.co.in^",
  "@@||accounts.google.co.uk^",
  "@@||accounts.google.de^",
  "@@||accounts.google.fr^",
  "@@||accounts.google.ca^",
  "@@||accounts.google.com.au^",
  "@@||accounts.google.com.br^",
  "@@||accounts.google.co.jp^",
  "@@||accounts.google.com.mx^",
  "@@||accounts.google.com.sg^",
  "@@||accounts.google.com.tr^",
  "@@||accounts.google.es^",
  "@@||accounts.google.it^",
  "@@||accounts.google.nl^",
  "@@||accounts.google.pl^",
  "@@||accounts.google.co.za^",
  "@@||accounts.google.co.nz^",
  "@@||accounts.google.com.ar^",
  "@@||accounts.google.co.kr^",
  "@@||accounts.youtube.com^",
  "@@||myaccount.google.com^",
  "@@||gds.google.com^",
  "@@||apis.google.com^",
  "@@||content.googleapis.com^",
  "@@||oauth2.googleapis.com^",
  "@@||identitytoolkit.googleapis.com^",
  "@@||securetoken.googleapis.com^",
  "@@||identity.googleapis.com^",
  "@@||iamcredentials.googleapis.com^",
  "@@||www.google.com/recaptcha/",
  "@@||www.google.com/js/bg/",
  "@@||www.google.com/gsi/",
  "@@||www.recaptcha.net^",
  "@@||ssl.gstatic.com^",
  "@@||www.gstatic.com^",
  "@@||waa-pa.clients6.google.com^",
  "@@||signaler-pa.clients6.google.com^",
  "@@||people-pa.clients6.google.com^",
  "@@||ogads-pa.clients6.google.com^",
  "@@||jnn-pa.googleapis.com^",
  "@@||csp.withgoogle.com^",
  "@@||ogs.google.com^",
  "@@||play.google.com/log",
  "@@||hcaptcha.com^",
  "@@||accounts.spotify.com^",
  "@@||open.spotify.com^",
  "@@||spotify.com^",
  "@@||*.spotify.com^",
  "@@||*.scdn.co^",
  "@@||*.spotifycdn.com^",
  "@@||clienttoken.spotify.com^",
  "@@||api.spotify.com^",
  "@@||xpui.app.spotify.com^",
  "@@||login5.spotify.com^",
  "@@||challenges.cloudflare.com^",
  "@@||js.stripe.com^",
  "@@||checkout.stripe.com^",
  "@@||login.microsoftonline.com^",
  "@@||login.live.com^",
  "@@||appleid.apple.com^",
  "@@||scdn.co/audio/$media",
  "@@||audio-fa.scdn.co^",
  "@@||audio4-fa.scdn.co^",
  "@@||audio-ak.scdn.co^",
  "@@||i.scdn.co^",
  "@@||spotifycdn.com/audio/$media",
  "@@||audio-gm-off.spotifycdn.com^",
  "@@||audio-fa.spotifycdn.com^",
  "@@||open.spotifycdn.com^",
  "@@||akamaized.net/audio/$media",
  "@@||audio-ak-spotify-com.akamaized.net^",
  "@@||audio4-ak-spotify-com.akamaized.net^",
  "@@||spclient.wg.spotify.com^",
  "@@||gew1-spclient.spotify.com^",
  "@@||guc3-spclient.spotify.com^",
  "@@||gce1-spclient.spotify.com^",
  "@@||apresolve.spotify.com^",
  "@@||dealer.spotify.com^",
  "@@||discord.media^",
  "@@||*.discord.media^",
  "@@||latency.discord.media^",
  "@@||gateway.discord.gg^",
  "@@||discord.gg^",
  "@@||discordapp.com^",
  "@@||discordapp.net^",
  "@@||discord.com/api/*/science^",
  "##ins.adsbygoogle",
  "##div[id^=\"google_ads_iframe_\"]",
  "##div[id^=\"div-gpt-ad\"]",
  "##[data-ad-slot]",
  "##.ad-banner",
  "##.sponsored-content",
];

const EXTRA_FILTER_LIST_URLS = [
  "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt",
  "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/pro.plus.txt",
  "https://filters.adtidy.org/extension/ublock/filters/3.txt",
  "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext",
];

function loadCompatRulesText(): string {
  const candidates = [
    path.resolve(__dirname, "../../../../assets/compat-rules.txt"),
    path.resolve(process.cwd(), "assets", "compat-rules.txt"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  return "";
}

export function parseFilterLines(lines: string[]): {
  networkRules: CompiledNetworkRule[];
  cosmeticRules: CompiledCosmeticRule[];
} {
  const networkRules: CompiledNetworkRule[] = [];
  const cosmeticRules: CompiledCosmeticRule[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("!") || line.startsWith("[Adblock")) continue;

    // Cosmetic element hiding rule: [domains]##selector
    const cosIdx = line.indexOf("##");
    if (cosIdx >= 0 && !line.startsWith("#@#")) {
      const domainPart = line.slice(0, cosIdx).trim();
      const selector = line.slice(cosIdx + 2).trim();
      if (!selector) continue;
      const domains: string[] = [];
      const excludeDomains: string[] = [];
      if (domainPart) {
        for (const d of domainPart.split(",")) {
          const dt = d.trim().toLowerCase();
          if (!dt) continue;
          if (dt.startsWith("~")) excludeDomains.push(dt.slice(1));
          else domains.push(dt);
        }
      }
      cosmeticRules.push({ domains, excludeDomains, selector });
      continue;
    }

    let body = line;
    let isException = false;
    if (body.startsWith("@@")) {
      isException = true;
      body = body.slice(2);
    }

    let thirdPartyOnly = false;
    let firstPartyOnly = false;
    let resourceTypes: Set<string> | null = null;
    const includeDomains: string[] = [];
    const excludeDomains: string[] = [];

    const optIdx = body.lastIndexOf("$");
    if (optIdx > 0 && !body.endsWith("/")) {
      const optsRaw = body.slice(optIdx + 1);
      body = body.slice(0, optIdx);
      for (const opt of optsRaw.split(",")) {
        const o = opt.trim().toLowerCase();
        if (!o) continue;
        if (o === "third-party" || o === "3p") thirdPartyOnly = true;
        else if (o === "~third-party" || o === "first-party" || o === "1p") firstPartyOnly = true;
        else if (o.startsWith("domain=")) {
          for (const d of o.slice(7).split("|")) {
            if (d.startsWith("~")) excludeDomains.push(d.slice(1));
            else if (d) includeDomains.push(d);
          }
        } else if (["script", "image", "stylesheet", "xhr", "xmlhttprequest", "subdocument"].includes(o)) {
          resourceTypes ??= new Set();
          resourceTypes.add(o === "xmlhttprequest" ? "xhr" : o);
        }
      }
    }

    let domainAnchor: string | null = null;
    if (body.startsWith("||")) {
      const rest = body.slice(2);
      const endAnchor = rest.search(/[\^/*]/);
      domainAnchor = (endAnchor >= 0 ? rest.slice(0, endAnchor) : rest).toLowerCase();
    }

    const cleanSub = body
      .replace(/^\|\|/, "")
      .replace(/\^$/g, "")
      .replace(/\*/g, "")
      .toLowerCase();

    networkRules.push({
      raw: line,
      isException,
      domainAnchor,
      substring: cleanSub,
      thirdPartyOnly,
      firstPartyOnly,
      resourceTypes,
      includeDomains,
      excludeDomains,
    });
  }

  return { networkRules, cosmeticRules };
}

/**
 * Built-in anti-blocker & tracker scriptlets (`abort-on-property-read`, `prevent-bab`, `href-sanitizer`, `alert-buster`)
 * plus site compatibility fixes.
 */
const VIZZARD_SHIELD_SCRIPTLET = `(() => {
  if (window.__vizzardShieldInstalled) return;
  window.__vizzardShieldInstalled = true;

  // 1. Neutralize common anti-adblock bait checks (abort-on-property-read / set-constant style)
  const safeDefineConst = (obj, prop, val) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, prop);
      if (desc && !desc.configurable) return;
      Object.defineProperty(obj, prop, { configurable: true, get: () => val, set: () => {} });
    } catch {}
  };
  safeDefineConst(window, 'canRunAds', true);
  safeDefineConst(window, 'isAdBlockActive', false);
  safeDefineConst(window, 'adBlockDetected', () => {});
  safeDefineConst(window, 'google_ad_status', 1);

  // 2. href-sanitizer: strip common click-tracking query params on outbound links
  const TRACKING_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'mc_cid', 'mc_eid'];
  document.addEventListener('click', (ev) => {
    const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    try {
      const u = new URL(a.href, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      let changed = false;
      for (const p of TRACKING_PARAMS) {
        if (u.searchParams.has(p)) {
          u.searchParams.delete(p);
          changed = true;
        }
      }
      if (changed) a.href = u.toString();
    } catch {}
  }, { capture: true, passive: true });

  // 3. Site-specific UX fixes from siteFixesPreload.js (e.g. app.slack.com background sync)
  if (location.origin === 'https://app.slack.com' && document.body) {
    const scheme = getComputedStyle(document.body).colorScheme;
    document.body.style.backgroundColor = scheme === 'dark' ? '#0d0f0e' : '#f6f6f5';
  }
})();`;

const MAX_CACHED_ENGINE_BYTES = 64 * 1024 * 1024;

interface EngineMeta {
  engineVersion: number;
  networkCount: number;
  cosmeticCount: number;
  scriptletsCount: number;
  updatedAt: string;
}

let cachedBundledEngineBytes: Uint8Array | null | undefined;
let cachedBundledEngineMeta: EngineMeta | null | undefined;

function resolveBundledAssetPaths(): { binPath: string; metaPath: string } | null {
  const candidates = [
    path.resolve(__dirname, "../../../../assets/adblock-engine.bin"),
    path.resolve(process.cwd(), "assets", "adblock-engine.bin"),
  ];
  for (const binPath of candidates) {
    if (fs.existsSync(binPath)) {
      return {
        binPath,
        metaPath: path.join(path.dirname(binPath), "adblock-engine.meta.json"),
      };
    }
  }
  return null;
}

const UNSAFE_CSS_EXFIL_RE = /@import\b|\burl\s*\(|\bimage-set\s*\(|\bexpression\s*\(/i;

function normalizeCssForFilter(line: string): string {
  return line
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\\\r?\n/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\\([^\r\n0-9a-fA-F])/g, "$1");
}

function sanitizeCosmeticCssForUntrustedEngine(css: string): string {
  if (!css) return "";
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\\\r?\n/g, "");
  return stripped
    .split(/\r?\n/)
    .filter((line) => !UNSAFE_CSS_EXFIL_RE.test(normalizeCssForFilter(line)))
    .join("\n");
}

function readMetaIfValid(metaPath: string): EngineMeta | null {
  try {
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<EngineMeta>;
    if (
      raw.engineVersion === ENGINE_VERSION &&
      typeof raw.networkCount === "number" &&
      typeof raw.cosmeticCount === "number"
    ) {
      return {
        engineVersion: raw.engineVersion,
        networkCount: raw.networkCount,
        cosmeticCount: raw.cosmeticCount,
        scriptletsCount: typeof raw.scriptletsCount === "number" ? raw.scriptletsCount : 4,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString().slice(0, 10),
      };
    }
  } catch {
    // Ignore malformed metadata
  }
  return null;
}

function normalizeResourceType(resourceType: string): RequestType {
  const lower = resourceType.trim();
  if (lower === "xmlhttprequest" || lower === "xhr") return "xhr";
  if (lower === "subdocument" || lower === "sub_frame") return "subFrame";
  if (lower === "main_frame") return "mainFrame";
  if (lower === "csp_report") return "cspReport";
  if (lower === "websocket") return "webSocket";
  return (lower || "other") as RequestType;
}

/**
 * Vizzard Shield Engine powered by full compiled EasyList, EasyPrivacy,
 * uBlock Origin Filters, AdGuard DNS Filter, HaGeZi Pro Plus, and Peter Lowe lists:
 * - Hash-indexed O(1) network rule & exception matching via `@ghostery/adblocker`
 * - Enforces per-site exceptions (`exceptedSites` by registrable domain)
 * - Injects dynamic + static cosmetic CSS hiding & uBO/Vizzard scriptlets into non-excepted tabs
 * - Tracks per-tab blocked request counts & hostnames
 * - Supports live remote filter list updates (`adblock:update-lists`)
 */
export class AdblockEngine {
  private enabled: boolean;
  private statusKind: AdblockStats["statusKind"] = "active";
  private blockedTotal: number;
  private exceptedSites: string[];
  private lastUpdated: string;

  private filtersEngine!: FiltersEngine;
  private readonly compatEngine: FiltersEngine;
  private networkRuleCount = 0;
  private cosmeticRulesCount = 0;
  private scriptletCount = 4;
  private workerBlockedDomains = new Set<string>();
  private workerAllowDomains = new Set<string>();
  private workerUrlSubstrings: string[] = [];
  private workerRuleCount = 0;

  private readonly blockedCountByWcId = new Map<number, number>();
  private readonly blockedHostsByWcId = new Map<number, Set<string>>();
  private readonly blockedLogsByWcId = new Map<number, BlockedRequestLogEntry[]>();
  private allowedHosts = new Set<string>();
  private readonly tabPageUrlByWcId = new Map<number, string>();
  private readonly attachedSessions = new WeakSet<Session>();
  private readonly agentControlledWcIds = new Set<number>();
  private readonly recentMatchCache = new Map<
    string,
    { blocked: boolean; rule?: string; redirectDataUrl?: string }
  >();
  private readonly cosmeticHostCache = new Map<string, { styles: string; script: string }>();
  private cachedBaseCosmeticCss: string | null = null;
  private statsEmitTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingStatsWcId: number | null = null;
  private pendingStatsUrl = "";
  private readonly engineFilePath: string;
  private readonly metaFilePath: string;
  private readonly onChanged: (stats: AdblockStats) => void;
  private detectedExtensions: Array<{ id: string; name: string }> = [];
  private scriptletsTrusted = true;
  private bundledResources: FiltersEngine["resources"] | null = null;
  private heavyHydrationPromise: Promise<void> | null = null;
  private killSwitchGuard:
    | ((session: Session, details: { url: string; resourceType?: string; webContentsId?: number }) => boolean)
    | null = null;
  private agentNetworkGuard:
    | ((
        session: Session,
        details: { url: string; resourceType?: string; webContentsId?: number },
      ) => boolean | Promise<boolean>)
    | null = null;
  private strictNetworkGuard:
    | ((session: Session, details: { url: string; resourceType?: string; webContentsId?: number }) => boolean)
    | null = null;
  private agentResolvedIpGuard:
    | ((
        session: Session,
        details: { url: string; ip?: string; resourceType?: string; webContentsId?: number },
      ) => void)
    | null = null;
  private onionLocationListener:
    | ((wcId: number, onionUrl: string, pageUrl: string) => void)
    | null = null;
  private mainFrameStatusListener:
    | ((wcId: number, statusCode: number, url: string) => void)
    | null = null;

  private updateEpoch = 0;

  setKillSwitchGuard(
    guard:
      | ((session: Session, details: { url: string; resourceType?: string; webContentsId?: number }) => boolean)
      | null,
  ): void {
    this.killSwitchGuard = guard;
  }

  setAgentNetworkGuard(
    guard:
      | ((
          session: Session,
          details: { url: string; resourceType?: string; webContentsId?: number },
        ) => boolean | Promise<boolean>)
      | null,
  ): void {
    this.agentNetworkGuard = guard;
  }

  setStrictNetworkGuard(
    guard:
      | ((session: Session, details: { url: string; resourceType?: string; webContentsId?: number }) => boolean)
      | null,
  ): void {
    this.strictNetworkGuard = guard;
  }

  setAgentResolvedIpGuard(
    guard:
      | ((
          session: Session,
          details: { url: string; ip?: string; resourceType?: string; webContentsId?: number },
        ) => void)
      | null,
  ): void {
    this.agentResolvedIpGuard = guard;
  }

  setOnionLocationListener(
    listener: ((wcId: number, onionUrl: string, pageUrl: string) => void) | null,
  ): void {
    this.onionLocationListener = listener;
  }

  setMainFrameStatusListener(
    listener: ((wcId: number, statusCode: number, url: string) => void) | null,
  ): void {
    this.mainFrameStatusListener = listener;
  }

  private scheduleStatsNotification(wcId: number | null, pageUrl: string): void {
    this.pendingStatsWcId = wcId;
    this.pendingStatsUrl = pageUrl;
    if (this.statsEmitTimer) return;
    this.statsEmitTimer = setTimeout(() => {
      this.statsEmitTimer = null;
      this.onChanged(this.getStats(this.pendingStatsWcId, this.pendingStatsUrl));
    }, 220);
  }

  constructor(opts: {
    enabled: boolean;
    initialBlockedTotal: number;
    exceptedSites: string[];
    dataDir: string;
    deferHeavyLoad?: boolean;
    onChanged: (stats: AdblockStats) => void;
  }) {
    this.enabled = opts.enabled;
    this.statusKind = opts.enabled ? "active" : "disabled";
    this.blockedTotal = opts.initialBlockedTotal;
    this.exceptedSites = [...opts.exceptedSites];
    this.engineFilePath = path.join(opts.dataDir, "adblock-engine.bin");
    this.metaFilePath = path.join(opts.dataDir, "adblock-engine.meta.json");
    this.onChanged = opts.onChanged;
    this.lastUpdated = new Date().toISOString().slice(0, 10);

    const compatExceptionMatchers = [
      ...BUNDLED_ABP_RULES,
      ...loadCompatRulesText().split(/\r?\n/),
    ]
      .map((line) => line.trim())
      .filter((line) => line.startsWith("@@"))
      .map((line) => line.slice(2));
    this.compatEngine = FiltersEngine.parse(compatExceptionMatchers.join("\n"));

    if (opts.deferHeavyLoad) {
      // Instant <2ms boot with core + compat rules so BrowserWindow paints immediately
      this.filtersEngine = FiltersEngine.parse(
        [...BUNDLED_ABP_RULES, loadCompatRulesText()].filter(Boolean).join("\n"),
      );
      const { networkFilters, cosmeticFilters } = this.filtersEngine.getFilters();
      this.networkRuleCount = networkFilters.length;
      this.cosmeticRulesCount = cosmeticFilters.length;
      if (this.enabled) {
        this.statusKind = "updating";
      }
    } else {
      this.loadInitialEngine();
    }
  }

  /**
   * Asynchronously reads & hydrates the full ~850k-rule binary engine after first paint
   * so startup UI responsiveness stays immediate.
   */
  async hydrateAsync(): Promise<void> {
    if (this.heavyHydrationPromise) return this.heavyHydrationPromise;
    const epochAtStart = this.updateEpoch;
    this.heavyHydrationPromise = (async () => {
      try {
        const assetPaths = resolveBundledAssetPaths();
        if (cachedBundledEngineMeta === undefined) {
          cachedBundledEngineMeta = assetPaths ? readMetaIfValid(assetPaths.metaPath) : null;
        }
        const userMeta = readMetaIfValid(this.metaFilePath);
        const userIsAtLeastBundled =
          !cachedBundledEngineMeta ||
          (userMeta !== null &&
            userMeta.networkCount >= cachedBundledEngineMeta.networkCount &&
            userMeta.updatedAt >= cachedBundledEngineMeta.updatedAt);

        if (userMeta && userIsAtLeastBundled && fs.existsSync(this.engineFilePath)) {
          const stat = await fs.promises.lstat(this.engineFilePath);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_CACHED_ENGINE_BYTES) {
            const bytes = await fs.promises.readFile(this.engineFilePath);
            await new Promise<void>((r) => setImmediate(r));
            if (this.updateEpoch !== epochAtStart) return;
            this.scriptletsTrusted = false;
            this.applyDeserializedEngine(FiltersEngine.deserialize(bytes), userMeta);
            return;
          }
        }

        if (!cachedBundledEngineBytes && assetPaths) {
          cachedBundledEngineBytes = await fs.promises.readFile(assetPaths.binPath);
        }
        if (cachedBundledEngineBytes) {
          await new Promise<void>((r) => setImmediate(r));
          if (this.updateEpoch !== epochAtStart) return;
          const bundled = FiltersEngine.deserialize(cachedBundledEngineBytes);
          this.bundledResources = bundled.resources;
          this.scriptletsTrusted = true;
          this.applyDeserializedEngine(bundled, cachedBundledEngineMeta ?? null);
          return;
        }
      } catch {
        // Keep compact rules active if heavy binary fails
      } finally {
        if (this.statusKind !== "updating" && this.statusKind !== "stale") {
          this.statusKind = this.enabled ? "active" : "disabled";
        }
        this.onChanged(this.getStats(null, ""));
        // Pre-warm generic cosmetic CSS off-critical-path so the first OAuth/page navigation doesn't pay ~1s cost
        setTimeout(() => {
          try {
            this.ensureBaseCosmeticCss();
          } catch {
            // Non-fatal
          }
        }, 60);
      }
    })();
    return this.heavyHydrationPromise;
  }

  private applyDeserializedEngine(engine: FiltersEngine, meta: EngineMeta | null): void {
    this.filtersEngine = engine;
    this.recentMatchCache.clear();
    this.cosmeticHostCache.clear();
    this.cachedBaseCosmeticCss = null;
    if (meta) {
      this.networkRuleCount = meta.networkCount;
      this.cosmeticRulesCount = meta.cosmeticCount;
      this.scriptletCount = meta.scriptletsCount;
      this.lastUpdated = meta.updatedAt;
    } else {
      const { networkFilters, cosmeticFilters } = engine.getFilters();
      this.networkRuleCount = networkFilters.length;
      this.cosmeticRulesCount = cosmeticFilters.length;
    }
    this.statusKind = this.enabled ? "active" : "disabled";
  }

  private loadInitialEngine(): void {
    // Resolve bundled metadata/bytes first so newer/larger bundled builds override older caches
    if (cachedBundledEngineBytes === undefined) {
      const paths = resolveBundledAssetPaths();
      if (paths) {
        cachedBundledEngineBytes = fs.readFileSync(paths.binPath);
        cachedBundledEngineMeta = readMetaIfValid(paths.metaPath);
      } else {
        cachedBundledEngineBytes = null;
        cachedBundledEngineMeta = null;
      }
    }

    // 1. Prefer userData updated binary cache only if compatible and at least as fresh/complete as bundled
    try {
      const userMeta = readMetaIfValid(this.metaFilePath);
      const userIsAtLeastBundled =
        !cachedBundledEngineMeta ||
        (userMeta !== null &&
          userMeta.networkCount >= cachedBundledEngineMeta.networkCount &&
          userMeta.updatedAt >= cachedBundledEngineMeta.updatedAt);
      if (userMeta && userIsAtLeastBundled && fs.existsSync(this.engineFilePath)) {
        const stat = fs.lstatSync(this.engineFilePath);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_CACHED_ENGINE_BYTES) {
          const bytes = fs.readFileSync(this.engineFilePath);
          this.filtersEngine = FiltersEngine.deserialize(bytes);
          this.scriptletsTrusted = false;
          this.networkRuleCount = userMeta.networkCount;
          this.cosmeticRulesCount = userMeta.cosmeticCount;
          this.scriptletCount = userMeta.scriptletsCount;
          this.lastUpdated = userMeta.updatedAt;
          return;
        }
      }
    } catch {
      // Fall through to bundled prebuilt binary
    }

    // 2. Load bundled prebuilt binary engine (~31ms deserialize, cached in memory)
    try {
      if (cachedBundledEngineBytes) {
        const bundled = FiltersEngine.deserialize(cachedBundledEngineBytes);
        this.filtersEngine = bundled;
        this.bundledResources = bundled.resources;
        this.scriptletsTrusted = true;
        if (cachedBundledEngineMeta) {
          this.networkRuleCount = cachedBundledEngineMeta.networkCount;
          this.cosmeticRulesCount = cachedBundledEngineMeta.cosmeticCount;
          this.scriptletCount = cachedBundledEngineMeta.scriptletsCount;
          this.lastUpdated = cachedBundledEngineMeta.updatedAt;
        } else {
          const { networkFilters, cosmeticFilters } = this.filtersEngine.getFilters();
          this.networkRuleCount = networkFilters.length;
          this.cosmeticRulesCount = cosmeticFilters.length;
        }
        return;
      }
    } catch {
      // Fall through to compact rule parse
    }

    // 3. Offline minimal fallback if no binary asset is present
    this.filtersEngine = FiltersEngine.parse(BUNDLED_ABP_RULES.join("\n"));
    const { networkFilters, cosmeticFilters } = this.filtersEngine.getFilters();
    this.networkRuleCount = networkFilters.length;
    this.cosmeticRulesCount = cosmeticFilters.length;
  }

  attachToSession(session: Session, uiShellWcId?: number): void {
    if (this.attachedSessions.has(session)) return;
    this.attachedSessions.add(session);
    session.webRequest.onBeforeRequest((details, callback) => {
      // Fail-closed VPN Kill Switch executes first across ALL resource types
      // including mainFrame navigations even when adblock is disabled.
      if (this.killSwitchGuard?.(session, details)) {
        callback({ cancel: true });
        return;
      }

      // Owner opt-in strict Keep-Out rules apply to manual tabs too
      if (this.strictNetworkGuard?.(session, details)) {
        callback({ cancel: true });
        return;
      }

      const continueAfterAgentGuard = () => {
        if (!this.enabled || details.resourceType === "mainFrame") {
          callback({ cancel: false });
          return;
        }

        const wcId = details.webContentsId;
        const detailsInitiator = (details as { initiator?: string }).initiator;
        const pageUrl =
          details.referrer ||
          detailsInitiator ||
          (typeof wcId === "number" ? this.tabPageUrlByWcId.get(wcId) : undefined) ||
          "";

        const match = this.matchNetworkRule(details.url, pageUrl, details.resourceType);
        if (match.blocked) {
          this.blockedTotal += 1;
          if (typeof wcId === "number") {
            this.blockedCountByWcId.set(wcId, (this.blockedCountByWcId.get(wcId) ?? 0) + 1);
            try {
              const host = new URL(details.url).hostname;
              let set = this.blockedHostsByWcId.get(wcId);
              if (!set) {
                set = new Set();
                this.blockedHostsByWcId.set(wcId, set);
              }
              if (set.size < 25) set.add(host);

              let logs = this.blockedLogsByWcId.get(wcId);
              if (!logs) {
                logs = [];
                this.blockedLogsByWcId.set(wcId, logs);
              }
              logs.unshift({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                url: details.url,
                host,
                resourceType: details.resourceType || "other",
                rule: match.rule || "matched-filter",
                timestamp: Date.now(),
              });
              if (logs.length > 60) logs.length = 60;
            } catch {
              // Ignore malformed URL
            }
          }
          this.scheduleStatsNotification(wcId ?? null, pageUrl);
          // Always cancel blocked requests directly rather than redirecting XHR/fetch/CORS chains
          // to data: URLs via webRequest.onBeforeRequest (which triggers a native Chromium
          // ProxyingURLLoaderFactory EXCEPTION_ACCESS_VIOLATION crash on YouTube follow_on/ad redirects).
          callback({ cancel: true });
          return;
        }
        callback({ cancel: false });
      };

      if (
        typeof details.webContentsId === "number" &&
        this.agentControlledWcIds.has(details.webContentsId) &&
        this.agentNetworkGuard
      ) {
        let verdict: boolean | Promise<boolean>;
        try {
          verdict = this.agentNetworkGuard(session, details);
        } catch {
          callback({ cancel: true });
          return;
        }
        if (typeof verdict === "boolean") {
          if (verdict) {
            callback({ cancel: true });
            return;
          }
          continueAfterAgentGuard();
          return;
        }
        void Promise.resolve(verdict)
          .then((blocked) => {
            if (blocked) {
              callback({ cancel: true });
              return;
            }
            continueAfterAgentGuard();
          })
          .catch(() => {
            callback({ cancel: true });
          });
        return;
      }

      continueAfterAgentGuard();
    });

    session.webRequest.onResponseStarted?.((details) => {
      if (
        typeof details.webContentsId === "number" &&
        this.agentControlledWcIds.has(details.webContentsId) &&
        this.agentResolvedIpGuard
      ) {
        this.agentResolvedIpGuard(session, details as {
          url: string;
          ip?: string;
          resourceType?: string;
          webContentsId?: number;
        });
      }
    });

    // Allow UI shell chrome to display cross-origin website favicons blocked by CORP: same-origin,
    // inspect mainFrame Onion-Location headers, plus CSP relaxation for AI-controlled code pages
    session.webRequest.onHeadersReceived((details, callback) => {
      const wcId = details.webContentsId;
      if (
        this.mainFrameStatusListener &&
        typeof wcId === "number" &&
        details.resourceType === "mainFrame" &&
        typeof details.statusCode === "number"
      ) {
        this.mainFrameStatusListener(wcId, details.statusCode, details.url);
      }
      if (
        this.onionLocationListener &&
        typeof wcId === "number" &&
        details.resourceType === "mainFrame" &&
        details.responseHeaders
      ) {
        const onionUrl = extractOnionLocationFromHeaders(details.responseHeaders, details.url);
        if (onionUrl) {
          this.onionLocationListener(wcId, onionUrl, details.url);
        }
      }
      if (
        typeof uiShellWcId === "number" &&
        wcId === uiShellWcId &&
        details.resourceType === "image" &&
        details.responseHeaders
      ) {
        const headers = { ...details.responseHeaders };
        let stripped = false;
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "cross-origin-resource-policy") {
            delete headers[key];
            stripped = true;
          }
        }
        if (stripped) {
          callback({ responseHeaders: headers });
          return;
        }
      }
      callback({ cancel: false });
    });
  }

  private ensureBaseCosmeticCss(): string {
    if (this.cachedBaseCosmeticCss === null) {
      const baseOnly = this.filtersEngine.getCosmeticsFilters({
        url: "https://a.invalid/",
        hostname: "a.invalid",
        domain: "a.invalid",
        getBaseRules: true,
        getInjectionRules: false,
        getRulesFromHostname: false,
        getRulesFromDOM: false,
      });
      this.cachedBaseCosmeticCss = baseOnly.styles || "";
    }
    return this.cachedBaseCosmeticCss;
  }

  /**
   * Injects full EasyList/uBO cosmetic CSS filters & anti-blocker scriptlets
   * directly into non-excepted http(s) web tabs upon navigation / DOM ready.
   */
  async applyPageProtections(wc: WebContents, pageUrl: string): Promise<void> {
    if (wc.isDestroyed()) return;
    this.tabPageUrlByWcId.set(wc.id, pageUrl);
    if (!this.enabled) return;
    const site = extractSiteExceptionKey(pageUrl);
    if (!site || this.exceptedSites.includes(site)) return;

    const hostname = (() => {
      try {
        return new URL(pageUrl).hostname.toLowerCase();
      } catch {
        return "";
      }
    })();

    // Skip heavy generic CSS / DOM scriptlet injection on Auth, SSO, OAuth, Captcha, and Checkout flows
    // globally so multi-hop OAuth redirects and anti-abuse challenges stay completely untouched.
    if (
      !hostname ||
      isAuthOrIdentityFlowUrl(pageUrl) ||
      hostname === "open.spotify.com" ||
      hostname.endsWith(".spotify.com") ||
      hostname.endsWith(".scdn.co")
    ) {
      return;
    }

    // 1. Reuse pre-warmed base CSS and cache host-specific CSS + scriptlets (~185x faster)
    const baseCss = this.ensureBaseCosmeticCss();

    let hostEntry = this.cosmeticHostCache.get(hostname);
    if (!hostEntry) {
      const hostOnly = this.filtersEngine.getCosmeticsFilters({
        url: pageUrl,
        hostname,
        domain: site,
        getBaseRules: false,
        // Never execute scriptlets from unsigned remote filter updates in the page MAIN world.
        getInjectionRules: this.scriptletsTrusted,
        getRulesFromHostname: true,
        getRulesFromDOM: false,
      });
      hostEntry = {
        styles: hostOnly.styles || "",
        script: [
          ...(this.scriptletsTrusted
            ? hostOnly.scripts.filter(Boolean).map((s) => `try { ${s} } catch {}`)
            : []),
          VIZZARD_SHIELD_SCRIPTLET,
        ].join("\n"),
      };
      if (this.cosmeticHostCache.size > 256) {
        this.cosmeticHostCache.clear();
      }
      this.cosmeticHostCache.set(hostname, hostEntry);
    }

    const rawCombinedCss = hostEntry.styles
      ? `${baseCss}\n${hostEntry.styles}`
      : baseCss;
    const combinedCss = this.scriptletsTrusted
      ? rawCombinedCss
      : sanitizeCosmeticCssForUntrustedEngine(rawCombinedCss);
    if (combinedCss) {
      await wc.insertCSS(combinedCss, { cssOrigin: "user" }).catch(() => {});
    }

    await wc.executeJavaScript(hostEntry.script, false).catch(() => {});

    // 2. Non-blocking deferred lightweight DOM scan for class/id-triggered cosmetic rules
    setTimeout(() => {
      if (wc.isDestroyed() || !this.enabled) return;
      const liveUrl = wc.getURL();
      const liveSite = extractSiteExceptionKey(liveUrl);
      if (
        !liveSite ||
        liveSite !== site ||
        this.exceptedSites.includes(liveSite) ||
        isAuthOrIdentityFlowUrl(liveUrl) ||
        isGoogleAuthCompanionUrl(liveUrl)
      ) {
        return;
      }
      void wc
        .executeJavaScript(
          `(() => { try { const ids = new Set(), classes = new Set(); const els = document.querySelectorAll('[id],[class]'); const max = Math.min(els.length, 600); for (let i = 0; i < max; i += 1) { const el = els[i]; if (el.id) ids.add(el.id); if (typeof el.className === 'string' && el.className) { for (const c of el.className.split(/\\s+/)) if (c) classes.add(c); } } return { ids: [...ids], classes: [...classes] }; } catch { return null; } })();`,
          false,
        )
        .then((domFeatures: { ids: string[]; classes: string[] } | null) => {
          if (!domFeatures || wc.isDestroyed()) return;
          const postUrl = wc.getURL();
          if (
            extractSiteExceptionKey(postUrl) !== site ||
            this.exceptedSites.includes(site) ||
            isAuthOrIdentityFlowUrl(postUrl) ||
            isGoogleAuthCompanionUrl(postUrl)
          ) {
            return;
          }
          const domCosmetics = this.filtersEngine.getCosmeticsFilters({
            url: postUrl,
            hostname,
            domain: site,
            ids: domFeatures.ids,
            classes: domFeatures.classes,
            getBaseRules: false,
            getInjectionRules: false,
            getRulesFromHostname: false,
            getRulesFromDOM: true,
          });
          const domStyles = this.scriptletsTrusted
            ? domCosmetics.styles
            : sanitizeCosmeticCssForUntrustedEngine(domCosmetics.styles || "");
          if (domStyles) {
            void wc.insertCSS(domStyles, { cssOrigin: "user" }).catch(() => {});
          }
        })
        .catch(() => {});
    }, 120);
  }

  matchNetworkRule(
    requestUrl: string,
    pageUrl: string,
    resourceType: string,
  ): { blocked: boolean; rule?: string; redirectDataUrl?: string } {
    let reqParsed: URL;
    try {
      reqParsed = new URL(requestUrl);
    } catch {
      return { blocked: false };
    }
    if (
      reqParsed.protocol !== "http:" &&
      reqParsed.protocol !== "https:" &&
      reqParsed.protocol !== "ws:" &&
      reqParsed.protocol !== "wss:"
    ) {
      return { blocked: false };
    }

    const pageSite = pageUrl ? extractSiteExceptionKey(pageUrl) : undefined;
    if (pageSite && this.exceptedSites.includes(pageSite)) {
      return { blocked: false };
    }
    const cleanReqHost = reqParsed.hostname.toLowerCase();
    if (this.allowedHosts.has(cleanReqHost)) {
      return { blocked: false };
    }
    if (
      (pageUrl && isAuthOrIdentityFlowUrl(pageUrl)) ||
      isAuthOrIdentityFlowUrl(requestUrl) ||
      isGoogleAuthCompanionUrl(requestUrl)
    ) {
      return { blocked: false };
    }

    const normalizedType = normalizeResourceType(resourceType);
    const cacheKey = `${pageSite || ""}|${normalizedType}|${requestUrl}`;
    const cached = this.recentMatchCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const req = Request.fromRawDetails({
      url: requestUrl,
      sourceUrl: pageUrl || undefined,
      type: normalizedType,
    });
    const compatRes = this.compatEngine.match(req);
    if (compatRes.match) {
      const allowedOutcome = { blocked: false };
      if (this.recentMatchCache.size > 4096) {
        this.recentMatchCache.clear();
      }
      this.recentMatchCache.set(cacheKey, allowedOutcome);
      return allowedOutcome;
    }

    const res = this.filtersEngine.match(req);
    let outcome: { blocked: boolean; rule?: string; redirectDataUrl?: string } = !res.match
      ? { blocked: false }
      : {
          blocked: true,
          rule: res.filter?.rawLine || res.filter?.hostname || "matched-filter",
          redirectDataUrl: res.redirect?.dataUrl,
        };
    if (!outcome.blocked && this.workerRuleCount > 0) {
      const workerMatch = this.matchWorkerCompiledIndex(cleanReqHost, requestUrl);
      if (workerMatch) {
        outcome = { blocked: true, rule: workerMatch };
      }
    }
    if (this.recentMatchCache.size > 4096) {
      this.recentMatchCache.clear();
    }
    this.recentMatchCache.set(cacheKey, outcome);
    return outcome;
  }

  /**
   * Compiles supplemental ABP/EasyList/hosts filter lists off the Electron main thread
   * via `adblockWorker` and swaps the normalized O(1) lookup index atomically.
   */
  async loadSupplementalFilterLists(rawLists: readonly string[]): Promise<CompiledAdblockRuleIndex> {
    const compiled = await compileAdblockRulesInWorker(rawLists);
    this.workerBlockedDomains = new Set(compiled.blockedDomains);
    this.workerAllowDomains = new Set(compiled.allowDomains);
    this.workerUrlSubstrings = compiled.urlSubstrings;
    this.workerRuleCount = compiled.ruleCount;
    this.recentMatchCache.clear();
    this.onChanged(this.getStats(null, ""));
    return compiled;
  }

  private matchWorkerCompiledIndex(reqHost: string, rawUrl: string): string | null {
    const hostParts = reqHost.split(".");
    for (let i = 0; i < hostParts.length - 1; i++) {
      const suffix = hostParts.slice(i).join(".");
      if (this.workerAllowDomains.has(suffix)) return null;
    }
    for (let i = 0; i < hostParts.length - 1; i++) {
      const suffix = hostParts.slice(i).join(".");
      if (this.workerBlockedDomains.has(suffix)) return `worker:||${suffix}^`;
    }
    const lowerUrl = rawUrl.toLowerCase();
    for (const sub of this.workerUrlSubstrings) {
      if (lowerUrl.includes(sub)) return `worker:${sub}`;
    }
    return null;
  }

  async updateLists(): Promise<{ success: boolean; message: string; ruleCount: number }> {
    if (!this.enabled) {
      return {
        success: false,
        message: "Turn on Vizzard Shield to update filter lists.",
        ruleCount: this.getTotalRulesCount(),
      };
    }
    this.statusKind = "updating";
    this.onChanged(this.getStats(null, ""));
    try {
      const MAX_FILTER_LIST_BYTES = 24 * 1024 * 1024;
      const MAX_TOTAL_FILTER_BYTES = 64 * 1024 * 1024;
      const MAX_FILTER_REDIRECTS = 4;
      let totalBytesDownloaded = 0;
      let budgetExceeded = false;
      const updateAbort = new AbortController();
      const chargeBytes = (delta: number) => {
        totalBytesDownloaded += delta;
        if (totalBytesDownloaded > MAX_TOTAL_FILTER_BYTES) {
          budgetExceeded = true;
          updateAbort.abort(new Error("Filter list update exceeded total size limit."));
          throw new Error("Filter list update exceeded total size limit.");
        }
      };

      const guardedFilterFetch: typeof fetch = async (input, init = {}) => {
        if (budgetExceeded || updateAbort.signal.aborted) {
          return new Response("", { status: 413, statusText: "Filter list budget exceeded" });
        }
        let currentUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const timeoutSignal = AbortSignal.timeout(25_000);
        const callerSignal =
          init.signal ?? (input instanceof globalThis.Request ? input.signal : undefined);
        const combined = new AbortController();
        const relay = () => combined.abort();
        const sigs = [updateAbort.signal, timeoutSignal, ...(callerSignal ? [callerSignal] : [])];
        for (const s of sigs) {
          if (s.aborted) {
            combined.abort(s.reason);
            break;
          }
          s.addEventListener("abort", relay, { once: true });
        }
        const reqSignal = combined.signal;
        try {
          for (let depth = 0; depth <= MAX_FILTER_REDIRECTS; depth += 1) {
            if (budgetExceeded || reqSignal.aborted) {
              return new Response("", { status: 413, statusText: "Aborted" });
            }
            const parsed = new URL(currentUrl);
            if (
              parsed.protocol !== "https:" ||
              parsed.username ||
              parsed.password ||
              isLiteralPrivateOrLocalUrl(parsed.href)
            ) {
              return new Response("", { status: 403, statusText: "Blocked URL" });
            }
            const ssrfCheck = await assertPublicAgentUrl(parsed.href);
            if (!ssrfCheck.ok) {
              return new Response("", { status: 403, statusText: "Blocked URL" });
            }
            const res = await safePublicFetchResolved(
              parsed.href,
              {
                method: "GET",
                headers: { "User-Agent": "Vizzard/1.1" },
                redirect: "manual",
                signal: reqSignal,
              },
              { maxResponseBytes: MAX_FILTER_LIST_BYTES },
            );
            if (res.status >= 300 && res.status < 400) {
              const loc = res.headers.get("location");
              await res.body?.cancel().catch(() => {});
              if (!loc || depth >= MAX_FILTER_REDIRECTS) {
                return new Response("", { status: 508, statusText: "Too many redirects" });
              }
              currentUrl = new URL(loc, parsed).href;
              continue;
            }
            if (!res.ok) {
              await res.body?.cancel().catch(() => {});
              return new Response("", { status: res.status, statusText: res.statusText });
            }
            const text = await readResponseTextBounded(
              res,
              MAX_FILTER_LIST_BYTES,
              reqSignal,
              chargeBytes,
            );
            return new Response(text, {
              status: res.status,
              statusText: res.statusText,
              headers: {
                "content-type": res.headers.get("content-type") || "text/plain; charset=utf-8",
              },
            });
          }
          return new Response("", { status: 508, statusText: "Too many redirects" });
        } finally {
          for (const s of sigs) s.removeEventListener("abort", relay);
        }
      };

      const fetchHttpsText = async (url: string): Promise<string> => {
        try {
          const res = await guardedFilterFetch(url);
          if (!res.ok) return "";
          return await res.text();
        } catch {
          return "";
        }
      };

      const prebuiltFull = await FiltersEngine.fromPrebuiltFull(guardedFilterFetch);
      // Strip remotely downloaded scriptlet implementations; never persist/run unsigned remote JS.
      if (this.bundledResources) {
        prebuiltFull.resources = this.bundledResources;
      } else {
        prebuiltFull.resources = FiltersEngine.parse("", { loadCosmeticFilters: false }).resources;
      }
      const extraTexts: string[] = [];
      let failedExtras = 0;
      for (const u of EXTRA_FILTER_LIST_URLS) {
        const txt = await fetchHttpsText(u);
        if (!txt) failedExtras += 1;
        else extraTexts.push(txt);
      }

      const combinedExtra = [...extraTexts, loadCompatRulesText()]
        .filter(Boolean)
        .join("\n");
      const extraEngine = FiltersEngine.parse(combinedExtra, {
        loadCosmeticFilters: false,
      });
      extraEngine.resources = prebuiltFull.resources;
      const merged = FiltersEngine.merge([prebuiltFull, extraEngine]);

      const { networkFilters, cosmeticFilters } = merged.getFilters();
      if (
        failedExtras > 0 &&
        this.networkRuleCount > 0 &&
        networkFilters.length < Math.floor(this.networkRuleCount * 0.5)
      ) {
        throw new Error("Updated filter lists degraded sharply; keeping existing cached rules.");
      }
      const updatedAt = new Date().toISOString().slice(0, 10);
      const meta: EngineMeta = {
        engineVersion: ENGINE_VERSION,
        networkCount: networkFilters.length,
        cosmeticCount: cosmeticFilters.length,
        scriptletsCount: 0,
        updatedAt,
      };

      const serialized = merged.serialize();
      if (serialized.byteLength > MAX_CACHED_ENGINE_BYTES) {
        throw new Error("Serialized filter engine exceeds maximum allowed size.");
      }
      fs.mkdirSync(path.dirname(this.engineFilePath), { recursive: true });
      const tmpBin = `${this.engineFilePath}.${process.pid}.${Date.now()}.tmp`;
      const tmpMeta = `${this.metaFilePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpBin, serialized, { mode: 0o600 });
      fs.renameSync(tmpBin, this.engineFilePath);
      fs.writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), { mode: 0o600 });
      fs.renameSync(tmpMeta, this.metaFilePath);

      this.updateEpoch += 1;
      this.filtersEngine = merged;
      this.scriptletsTrusted = false;
      this.recentMatchCache.clear();
      this.cosmeticHostCache.clear();
      this.cachedBaseCosmeticCss = null;
      this.networkRuleCount = meta.networkCount;
      this.cosmeticRulesCount = meta.cosmeticCount;
      this.scriptletCount = meta.scriptletsCount;
      this.lastUpdated = updatedAt;
      this.statusKind = "active";
      this.onChanged(this.getStats(null, ""));
      return {
        success: true,
        message: `Synced ${this.getTotalRulesCount().toLocaleString()} filter rules (EasyList, Privacy, uBO, AdGuard DNS, HaGeZi).`,
        ruleCount: this.getTotalRulesCount(),
      };
    } catch {
      this.statusKind = "stale";
      this.onChanged(this.getStats(null, ""));
      return {
        success: false,
        message: "Offline or mirror unreachable — using bundled filter lists.",
        ruleCount: this.getTotalRulesCount(),
      };
    }
  }

  setWebContentsAgentControlled(wc: WebContents, isAgent: boolean): void {
    if (wc.isDestroyed()) return;
    if (isAgent) this.agentControlledWcIds.add(wc.id);
    else this.agentControlledWcIds.delete(wc.id);
  }

  refreshDetectedExtensions(extensions: ExtensionInfo[]): void {
    this.detectedExtensions = extensions
      .filter((e) => e.isAdblocker || KNOWN_ADBLOCK_EXTENSIONS.has(e.id))
      .map((e) => ({ id: e.id, name: KNOWN_ADBLOCK_EXTENSIONS.get(e.id) || e.name }));
  }

  resetTabCounter(wcId: number, pageUrl = ""): void {
    this.blockedCountByWcId.set(wcId, 0);
    this.blockedHostsByWcId.set(wcId, new Set());
    this.blockedLogsByWcId.set(wcId, []);
    if (pageUrl) this.tabPageUrlByWcId.set(wcId, pageUrl);
  }

  clearTabLogs(wcId: number | null): void {
    if (wcId === null) return;
    this.blockedLogsByWcId.set(wcId, []);
  }

  setAllowedHosts(hosts: string[]): void {
    this.allowedHosts = new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
    this.recentMatchCache.clear();
  }

  toggleAllowedHost(host: string, allow = true): string[] {
    const clean = (host || "").trim().toLowerCase();
    if (clean) {
      if (allow) this.allowedHosts.add(clean);
      else this.allowedHosts.delete(clean);
      this.recentMatchCache.clear();
    }
    return [...this.allowedHosts].sort();
  }

  setEnabled(enabled: boolean): AdblockStats {
    this.enabled = enabled;
    this.recentMatchCache.clear();
    this.statusKind = enabled ? "active" : "disabled";
    const stats = this.getStats(null, "");
    this.onChanged(stats);
    return stats;
  }

  applyWorkspaceConfig(enabled: boolean, exceptedSites: string[], allowedHosts: string[] = []): void {
    this.enabled = enabled;
    this.statusKind = enabled ? "active" : "disabled";
    this.exceptedSites = [...exceptedSites];
    this.allowedHosts = new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
    this.recentMatchCache.clear();
  }

  setSiteExcepted(rawUrl: string, excepted: boolean): string[] | null {
    const site = extractSiteExceptionKey(rawUrl);
    if (!site) return null;
    this.exceptedSites = updateExceptedSitesList(this.exceptedSites, site, excepted);
    this.recentMatchCache.clear();
    this.onChanged(this.getStats(null, rawUrl));
    return this.exceptedSites;
  }

  getExceptedSites(): string[] {
    return [...this.exceptedSites];
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getBlockedTotal(): number {
    return this.blockedTotal;
  }

  getTotalRulesCount(): number {
    return this.networkRuleCount + this.cosmeticRulesCount + this.scriptletCount;
  }

  getStats(activeWcId: number | null, activeUrl = ""): AdblockStats {
    const site = activeUrl ? extractSiteExceptionKey(activeUrl) : undefined;
    return {
      enabled: this.enabled,
      statusKind: this.enabled ? this.statusKind : "disabled",
      blockedTotal: this.blockedTotal,
      blockedOnActiveTab:
        activeWcId !== null ? this.blockedCountByWcId.get(activeWcId) ?? 0 : 0,
      blockedHostsOnActiveTab:
        activeWcId !== null ? [...(this.blockedHostsByWcId.get(activeWcId) ?? [])] : [],
      blockedLogsOnActiveTab:
        activeWcId !== null ? (this.blockedLogsByWcId.get(activeWcId) ?? []).slice(0, 35) : [],
      exceptedSites: [...this.exceptedSites],
      isActiveTabExcepted: Boolean(site && this.exceptedSites.includes(site)),
      ruleCount: this.getTotalRulesCount(),
      cosmeticRulesCount: this.cosmeticRulesCount,
      scriptletsCount: this.scriptletCount,
      detectedAdblockExtensions: [...this.detectedExtensions],
      lastUpdated: this.lastUpdated,
    };
  }
}

let sharedProbeEngine: AdblockEngine | null = null;

function inferProbeResourceType(rawUrl: string): string {
  const pathPart = rawUrl.split("?")[0]?.toLowerCase() ?? "";
  if (/\.(gif|png|jpe?g|webp|svg|ico)$/.test(pathPart)) return "image";
  if (pathPart.endsWith(".css")) return "stylesheet";
  return "script";
}

// Preserve named convenience helper for unit tests & external callers
export function shouldBlockRequestUrl(
  rawUrl: string,
  resourceType?: string,
  pageUrl = "https://example.com/",
): boolean {
  sharedProbeEngine ??= new AdblockEngine({
    enabled: true,
    initialBlockedTotal: 0,
    exceptedSites: [],
    dataDir: path.join(process.cwd(), ".tmp-adblock-probe"),
    onChanged: () => {},
  });
  const effectiveType = resourceType ?? inferProbeResourceType(rawUrl);
  return sharedProbeEngine.matchNetworkRule(rawUrl, pageUrl, effectiveType).blocked;
}
