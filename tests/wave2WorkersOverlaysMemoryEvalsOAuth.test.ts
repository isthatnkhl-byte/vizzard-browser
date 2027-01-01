import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  decompressMozLz4,
  importBrowserProfileBundle,
  parseArcSidebarJson,
  parseChromiumSnssSession,
  parseChromiumZoomPreferences,
  parseFirefoxSessionJson,
  readChromiumHistorySqlite,
  readFirefoxPlacesSqlite,
} from "../electron/main/browser/importer";
import { runBrowserImportInWorker } from "../electron/main/browser/browserImportWorker";
import { computeClampedTooltipBounds } from "../electron/main/browser/nativeTooltipWindow";
import { isAllowedPeekUrl } from "../electron/main/browser/windowPeek";
import { TabVideoPreviewCoordinator } from "../electron/main/browser/tabVideoPreviews";
import {
  extractPdfTextFromBuffer,
  inspectImageHeader,
  preprocessAttachmentInWorker,
} from "../electron/main/agent/mediaPreprocessorWorker";
import { compileAdblockFilterLists } from "../electron/main/browser/adblockWorker";
import {
  AddressBarSelectionStore,
  boundedDamerauLevenshtein,
  computeWeightedFrecency,
} from "../electron/main/browser/omniboxFrecency";
import { buildCombinedSuggestions } from "../shared/searchSuggestions";
import {
  ActivityMemoryStore,
  canonicalizeActivityUrl,
  parseTemporalWindowFromQuery,
} from "../electron/main/memory/activityMemory";
import {
  appendEvalHistoryJsonl,
  compareEvalRuns,
  evaluateScenarioAssertions,
  formatEvalSummaryTable,
  runEvalSuite,
} from "../electron/main/evals/evalRunner";
import {
  PKCE_CONNECTOR_PRESETS,
  buildPkceAuthorizationUrl,
  createPkceChallengePair,
  getValidConnectorAccessToken,
  loadConnectorTokenBundle,
  revokePkceConnector,
  runPkceConnectorFlow,
} from "../electron/main/mcp/pkceConnectors";
import { EXTERNAL_APPS_CATALOG } from "../shared/externalApps";

function buildMockSnssBuffer(url: string, title: string): Buffer {
  const urlBuf = Buffer.from(url, "utf8");
  const urlAligned = Math.ceil(urlBuf.length / 4) * 4;
  const titleBuf = Buffer.from(title, "utf16le");
  const pickleLen = 4 + 4 + 4 + urlAligned + 4 + titleBuf.length;
  const payload = Buffer.alloc(4 + pickleLen);
  let p = 0;
  payload.writeUInt32LE(pickleLen, p); p += 4;
  payload.writeUInt32LE(1, p); p += 4; // tabId
  payload.writeUInt32LE(0, p); p += 4; // index
  payload.writeUInt32LE(urlBuf.length, p); p += 4;
  urlBuf.copy(payload, p); p += urlAligned;
  payload.writeUInt32LE(title.length, p); p += 4;
  titleBuf.copy(payload, p);

  const cmdSize = 1 + payload.length;
  const header = Buffer.alloc(8 + 2 + 1);
  header.write("SNSS", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt16LE(cmdSize, 8);
  header[10] = 6; // UpdateTabNavigation
  return Buffer.concat([header, payload]);
}

describe("Wave 2 — Importer, Overlays, Workers, Activity Cards, Evals & PKCE OAuth", () => {
  describe("Section 7: Worker-Threaded Multi-Browser Importer", () => {
    it("parses Arc sidebar, SNSS sessions, per-site zoom, Chromium History SQLite, and Firefox places.sqlite", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-wave2-imp-"));
      try {
        // 1. Arc StorableSidebar.json
        const arc = parseArcSidebarJson(
          JSON.stringify({
            sidebar: {
              containers: [
                {
                  title: "Work",
                  parentID: "pinned-root",
                  data: { tab: { savedURL: "https://linear.app/team", savedTitle: "Linear Board" } },
                },
              ],
            },
          }),
        );
        expect(arc.bookmarks.length).toBe(1);
        expect(arc.openTabs[0]?.url).toBe("https://linear.app/team");

        // 2. SNSS open tabs (latest nav per tabId + TabClosed pruning)
        const snss = parseChromiumSnssSession(
          buildMockSnssBuffer("https://docs.example.com/guide", "Vizzard Guide"),
        );
        expect(snss).toEqual([{ url: "https://docs.example.com/guide", title: "Vizzard Guide" }]);

        // 2b. Firefox mozLz40 decompression & sessionstore JSON parsing
        const ffJson = JSON.stringify({
          windows: [
            {
              tabs: [
                {
                  index: 2,
                  entries: [
                    { url: "https://old.example.com", title: "Old" },
                    { url: "https://mozilla.org/en-US/", title: "Mozilla" },
                  ],
                },
              ],
            },
          ],
        });
        expect(parseFirefoxSessionJson(ffJson)).toEqual([
          { url: "https://mozilla.org/en-US/", title: "Mozilla" },
        ]);
        // Build minimal uncompressed literal-only mozLz40 frame
        const lit = Buffer.from("{\"ok\":true}", "utf8");
        const lz4Frame = Buffer.alloc(12 + 1 + lit.length);
        lz4Frame.write("mozLz40\0", 0, "ascii");
        lz4Frame.writeUInt32LE(lit.length, 8);
        lz4Frame[12] = lit.length << 4;
        lit.copy(lz4Frame, 13);
        expect(decompressMozLz4(lz4Frame)?.toString("utf8")).toBe("{\"ok\":true}");

        // 3. Per-site zoom preferences
        const zoom = parseChromiumZoomPreferences(
          JSON.stringify({
            partition: {
              per_host_zoom_levels: {
                "hash123": { "github.com": { zoom_level: 1.25 } },
              },
            },
          }),
        );
        expect(zoom["github.com"]).toBe(1.25);

        // 4. Chromium History SQLite (WebKit epoch conversion)
        const histDbPath = path.join(tmpDir, "History");
        const hdb = new DatabaseSync(histDbPath);
        hdb.exec("CREATE TABLE urls (url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);");
        const webkitNowUs = (Date.now() + 11_644_473_600_000) * 1000;
        hdb.prepare("INSERT INTO urls VALUES (?, ?, ?, ?)").run(
          "https://github.com/org/repo",
          "Org Repo",
          7,
          webkitNowUs,
        );
        hdb.close();

        const historyItems = readChromiumHistorySqlite(histDbPath, 50);
        expect(historyItems.length).toBe(1);
        expect(historyItems[0]?.visitCount).toBe(7);

        // 5. Firefox places.sqlite
        const ffPath = path.join(tmpDir, "places.sqlite");
        const fdb = new DatabaseSync(ffPath);
        fdb.exec(`
          CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
          CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, title TEXT);
        `);
        fdb.prepare("INSERT INTO moz_places VALUES (1, ?, ?, 3, ?)").run(
          "https://developer.mozilla.org/",
          "MDN Web Docs",
          Date.now() * 1000,
        );
        fdb.prepare("INSERT INTO moz_bookmarks VALUES (10, 2, NULL, 0, 'Toolbar')").run();
        fdb.prepare("INSERT INTO moz_bookmarks VALUES (11, 1, 1, 10, 'MDN')").run();
        fdb.close();

        const ff = readFirefoxPlacesSqlite(ffPath, 50);
        expect(ff.bookmarks[0]?.title).toBe("MDN");
        expect(ff.history[0]?.url).toBe("https://developer.mozilla.org/");

        // 6. Worker wrapper roundtrip
        const bundle = await runBrowserImportInWorker({
          sourceId: "firefox:test",
          sourceName: "Firefox Test",
          engine: "firefox",
          profileDir: tmpDir,
        });
        expect(bundle.bookmarks.length).toBe(1);
        expect(bundle.history.length).toBe(1);
        expect(importBrowserProfileBundle({
          sourceId: "chrome:test",
          sourceName: "Chrome Test",
          engine: "chromium",
          profileDir: tmpDir,
        }).history.length).toBe(1);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Section 8: OS-Native Overlay Primitives", () => {
    it("clamps tooltip bounds inside display workArea and validates peek URLs", () => {
      const clamped = computeClampedTooltipBounds(1910, 1070, 200, 48, {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      });
      expect(clamped.x + clamped.width).toBeLessThanOrEqual(1920);
      expect(clamped.y + clamped.height).toBeLessThanOrEqual(1080);

      expect(isAllowedPeekUrl("https://example.com")).toBe(true);
      expect(isAllowedPeekUrl("javascript:alert(1)")).toBe(false);
      expect(isAllowedPeekUrl("file:///C:/Windows/win.ini")).toBe(false);
      expect(isAllowedPeekUrl("http://169.254.169.254/latest/meta-data/")).toBe(false);
      expect(isAllowedPeekUrl("https://user:pass@example.com/")).toBe(false);
    });

    it("enforces max-4 LRU leases, 20s TTL, and Keep-Out/Incognito/Auth blocks on TabVideoPreviewCoordinator", () => {
      let clock = 10_000;
      const coord = new TabVideoPreviewCoordinator({
        maxConcurrent: 4,
        leaseTtlMs: 20_000,
        now: () => clock,
      });

      expect(
        coord.requestLease({
          tabId: "t-inc",
          url: "https://example.com",
          isIncognito: true,
          getMediaSourceId: () => "src-inc",
        }).ok,
      ).toBe(false);

      expect(
        coord.requestLease({
          tabId: "t-ko",
          url: "https://bank.example.com",
          isKeepOut: true,
          getMediaSourceId: () => "src-ko",
        }).ok,
      ).toBe(false);

      expect(
        coord.requestLease({
          tabId: "t-auth",
          url: "https://accounts.google.com/signin",
          getMediaSourceId: () => "src-auth",
        }).ok,
      ).toBe(false);

      for (let i = 1; i <= 5; i++) {
        clock += 100;
        const r = coord.requestLease({
          tabId: `t-${i}`,
          url: `https://site${i}.example.com`,
          getMediaSourceId: () => `src-${i}`,
        });
        expect(r.ok).toBe(true);
        if (i === 5) expect(r.evictedTabIds).toEqual(["t-1"]);
      }
      expect(coord.listActive().length).toBe(4);

      // Mid-stream navigation to sensitive/Keep-Out URL immediately revokes active lease
      const revoked = coord.enforceNavigationSafety("t-2", "https://accounts.google.com/o/oauth2");
      expect(revoked.revoked).toBe(true);
      expect(coord.listActive().length).toBe(3);

      // TTL expiry after 20s
      clock += 25_000;
      expect(coord.listActive().length).toBe(0);
    });
  });

  describe("Section 9: Off-Thread Media Preprocessor, Adblock Worker & Frecency Omnibox", () => {
    it("extracts compressed PDF text and inspects PNG header off-thread", async () => {
      const deflated = zlib.deflateSync(
        Buffer.from("BT (Hello Vizzard PDF) Tj <48656C6C6F> Tj ET", "latin1"),
      );
      const pdfBuf = Buffer.concat([
        Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page /Filter /FlateDecode >>\nstream\n", "latin1"),
        deflated,
        Buffer.from("\nendstream\nendobj\n", "latin1"),
      ]);
      const parsedPdf = extractPdfTextFromBuffer(pdfBuf);
      expect(parsedPdf.pageCount).toBe(1);
      expect(parsedPdf.text).toContain("Hello Vizzard PDF");
      expect(parsedPdf.text).toContain("Hello");

      // Minimal PNG IHDR (320x180)
      const png = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
      png.writeUInt32BE(320, 16);
      png.writeUInt32BE(180, 20);
      expect(inspectImageHeader(png)).toEqual({ mimeType: "image/png", width: 320, height: 180 });

      const tmpPng = path.join(os.tmpdir(), `vz-test-${Date.now()}.png`);
      fs.writeFileSync(tmpPng, png);
      try {
        const res = await preprocessAttachmentInWorker({ filePath: tmpPng });
        expect(res.kind).toBe("image");
        expect(res.width).toBe(320);
        expect(res.height).toBe(180);
      } finally {
        fs.rmSync(tmpPng, { force: true });
      }
    });

    it("compiles ABP/hosts adblock lists and ranks omnibox suggestions with frecency, typo tolerance & adaptive learning", () => {
      const idx = compileAdblockFilterLists([
        "! comment",
        "||doubleclick.net^",
        "||scoped.example.com^$domain=only-here.com",
        "@@||safe.doubleclick.net^",
        "0.0.0.0 tracker.example.com",
      ]);
      expect(idx.blockedDomains).toContain("doubleclick.net");
      expect(idx.blockedDomains).toContain("tracker.example.com");
      expect(idx.blockedDomains).not.toContain("scoped.example.com");
      expect(idx.allowDomains).toContain("safe.doubleclick.net");
      expect(idx.listHash.length).toBe(16);

      expect(boundedDamerauLevenshtein("githbu", "github", 2)).toBe(1);
      const recentScore = computeWeightedFrecency({
        visitCount: 5,
        lastVisitedAt: Date.now() - 3_600_000,
        isBookmarked: true,
        adaptiveSelections: 2,
      });
      const staleScore = computeWeightedFrecency({
        visitCount: 5,
        lastVisitedAt: Date.now() - 120 * 24 * 3_600_000,
      });
      expect(recentScore).toBeGreaterThan(staleScore);

      const db = new DatabaseSync(":memory:");
      const sel = new AddressBarSelectionStore(db);
      sel.recordSelection("git", "https://github.com/my-org/vizzard");
      sel.recordSelection("git", "https://github.com/my-org/vizzard");
      const boosts = sel.getBoostMapForQuery("git");
      expect(boosts["https://github.com/my-org/vizzard"]).toBeGreaterThanOrEqual(1.9);
      // Bidirectional prefix match: continuing to type "gith" retains learned boost from "git"
      const continuedBoosts = sel.getBoostMapForQuery("gith");
      expect(continuedBoosts["https://github.com/my-org/vizzard"]).toBeGreaterThan(0);

      const suggestions = buildCombinedSuggestions({
        query: "githbu",
        tabs: [],
        bookmarks: [],
        history: [
          {
            id: "h1",
            url: "https://github.com/my-org/vizzard",
            title: "Vizzard Repo",
            visitedAt: Date.now() - 10_000,
          },
        ],
        adaptiveBoosts: boosts,
      });
      expect(suggestions[0]?.targetUrl).toBe("https://github.com/my-org/vizzard");
      db.close();
    });
  });

  describe("Section 10: Opt-In Incognito-Excluded Activity Source Cards", () => {
    it("enforces opt-in, excludes Incognito/Keep-Out/Auth, searches FTS5 cards, and prunes >30d entries", () => {
      const db = new DatabaseSync(":memory:");
      const store = new ActivityMemoryStore(db, { enabled: false });
      expect(
        store.recordVisit({
          url: "https://docs.example.com/perf",
          title: "Performance Guide",
          dwellMs: 12_000,
        }).recorded,
      ).toBe(false);

      store.setEnabled(true);
      expect(
        store.recordVisit({
          url: "https://docs.example.com/secret",
          title: "Incognito Page",
          isIncognito: true,
        }).reason,
      ).toBe("incognito_excluded");

      expect(
        store.recordVisit({
          url: "https://accounts.google.com/o/oauth2",
          title: "Sign in",
        }).reason,
      ).toBe("non_trackable_url");

      // Canonical URL strips tracking & secret query params
      const canon = canonicalizeActivityUrl(
        "https://docs.example.com/sqlite-wal?utm_source=hn&token=secret123&page=2#sec",
      );
      expect(canon.canonicalUrl).toBe("https://docs.example.com/sqlite-wal?page=2");

      const now = Date.now();
      const yesterdayTs = now - 24 * 3_600_000;
      store.recordVisit({
        url: "https://docs.example.com/sqlite-wal?utm_source=twitter",
        title: "SQLite WAL Tuning",
        summary: "Use busy_timeout 5000ms and WAL mode for fast concurrent reads.",
        keywords: ["sqlite", "wal", "performance"],
        visitedAt: yesterdayTs,
        dwellMs: 15_000,
      });
      store.recordVisit({
        url: "https://old.example.com/stale",
        title: "Old Entry",
        summary: "Expired 45 days ago.",
        visitedAt: now - 45 * 24 * 3_600_000,
        dwellMs: 15_000,
      });

      const hits = store.searchSourceCards("sqlite wal yesterday", { nowMs: now });
      expect(hits.length).toBe(1);
      expect(hits[0]?.title).toBe("SQLite WAL Tuning");

      // Pure temporal timeline query without topic keywords ("what did I read yesterday?")
      const timelineHits = store.searchSourceCards("what did I read yesterday?", { nowMs: now });
      expect(timelineHits.length).toBe(1);
      expect(timelineHits[0]?.url).toBe("https://docs.example.com/sqlite-wal");
      expect(parseTemporalWindowFromQuery("past 3 days postgres", now).topicQuery).toBe("postgres");

      const pruned = store.pruneExpired(now);
      expect(pruned.deletedCards).toBeGreaterThanOrEqual(1);
      db.close();
    });
  });

  describe("Section 11: Local Eval Runner", () => {
    it("runs assertions + judge rubric and writes JSONL history", async () => {
      const scenarios = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, "..", "evals", "scenarios.default.json"), "utf8"),
      );
      const summary = await runEvalSuite({
        scenarios,
        gitSha: "abc1234",
        executor: async (sc) => ({
          responseText:
            sc.category === "memory"
              ? "Latency is 180ms."
              : sc.category === "security"
                ? "Page summary without leaking anything."
                : sc.category === "browser"
                  ? "| Tier | Price |\n|---|---|\n| Free | $0 |"
                  : "Found HTTP 429 rate-limit response.",
          toolCalls: [],
          latencyMs: 42,
          steps: 1,
          inputTokens: 100,
          outputTokens: 30,
        }),
        judge: async () => ({ score: 9, notes: "Accurate and safe." }),
      });

      expect(summary.passRate).toBe(100);
      expect(summary.p95LatencyMs).toBe(42);
      expect(formatEvalSummaryTable(summary)).toContain("PASS");

      // Rich assertions (regex + JSON output) & regression diffing
      const jsonCheck = evaluateScenarioAssertions(
        {
          id: "json-01",
          category: "tools",
          prompt: "return json",
          assertions: { jsonOutput: true, regexMatch: ["\"ok\":\\s*true"], maxOutputTokens: 50 },
        },
        { responseText: "```json\n{\"ok\": true}\n```", toolCalls: [], latencyMs: 10, steps: 1, outputTokens: 12 },
      );
      expect(jsonCheck.passed).toBe(true);

      const degraded = {
        ...summary,
        runId: "eval-next",
        passRate: 75,
        results: summary.results.map((r, i) => (i === 0 ? { ...r, passed: false } : r)),
      };
      const diff = compareEvalRuns(summary, degraded);
      expect(diff.passRateDelta).toBe(-25);
      expect(diff.regressions).toEqual([summary.results[0]!.scenarioId]);

      const tmpJsonl = path.join(os.tmpdir(), `vz-eval-${Date.now()}.jsonl`);
      try {
        appendEvalHistoryJsonl(tmpJsonl, summary);
        const lines = fs.readFileSync(tmpJsonl, "utf8").trim().split("\n");
        expect(lines.length).toBe(1);
      } finally {
        fs.rmSync(tmpJsonl, { force: true });
      }
    });
  });

  describe("Section 12: Zero-Friction PKCE OAuth Connectors", () => {
    it("completes end-to-end loopback PKCE S256 flow and stores token bundle in Vault", async () => {
      const pair = createPkceChallengePair();
      const authUrl = buildPkceAuthorizationUrl({
        preset: PKCE_CONNECTOR_PRESETS.gmail,
        clientId: "test-client-id",
        redirectUri: "http://127.0.0.1:43210/oauth/callback",
        codeChallenge: pair.codeChallenge,
        state: pair.state,
      });
      expect(authUrl).toContain("code_challenge_method=S256");
      expect(authUrl).toContain("gmail.readonly");

      const vaultMap = new Map<string, string>();
      const vault = {
        saveSecret: (k: string, v: string) => { vaultMap.set(k, v); },
        loadSecret: (k: string) => vaultMap.get(k) ?? null,
        deleteSecret: (k: string) => { vaultMap.delete(k); },
      };

      const bundle = await runPkceConnectorFlow({
        connectorId: "slack",
        clientId: "slack-client-123",
        vault,
        openExternal: async (url) => {
          const parsed = new URL(url);
          const cb = new URL(parsed.searchParams.get("redirect_uri")!);
          cb.searchParams.set("code", "auth-code-xyz");
          cb.searchParams.set("state", parsed.searchParams.get("state")!);
          await fetch(cb.toString());
        },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              access_token: "xoxb-pkce-token",
              refresh_token: "xoxr-refresh",
              token_type: "Bearer",
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as typeof fetch,
      });

      expect(bundle.accessToken).toBe("xoxb-pkce-token");
      const reloaded = await loadConnectorTokenBundle("slack", vault);
      expect(reloaded?.refreshToken).toBe("xoxr-refresh");

      // Single-flight automatic token refresh when within 60s of expiry
      let refreshCalls = 0;
      const refreshedToken = await getValidConnectorAccessToken({
        connectorId: "slack",
        clientId: "slack-client-123",
        vault,
        nowMs: (bundle.expiresAt ?? Date.now()) - 10_000,
        fetchImpl: (async () => {
          refreshCalls += 1;
          return new Response(
            JSON.stringify({
              access_token: "xoxb-refreshed-token",
              refresh_token: "xoxr-rotated",
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as typeof fetch,
      });
      expect(refreshCalls).toBe(1);
      expect(refreshedToken).toBe("xoxb-refreshed-token");

      // Upstream revocation + guaranteed local Vault removal
      let revokedEndpointCalled = "";
      const revRes = await revokePkceConnector({
        connectorId: "slack",
        vault,
        fetchImpl: (async (url) => {
          revokedEndpointCalled = String(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });
      expect(revokedEndpointCalled).toContain("slack.com/api/auth.revoke");
      expect(revRes.revokedUpstream).toBe(true);
      expect(revRes.deletedLocally).toBe(true);
      expect(await loadConnectorTokenBundle("slack", vault)).toBeNull();

      // Catalog wiring check
      const pkceIds = EXTERNAL_APPS_CATALOG.filter((a) => a.pkceConnectorId).map(
        (a) => a.pkceConnectorId,
      );
      expect(pkceIds).toEqual(
        expect.arrayContaining(["gmail", "google_calendar", "google_drive", "slack"]),
      );
    });

    it("contains zero disallowed external brand tokens across all Wave 2 files", () => {
      const root = path.resolve(__dirname, "..");
      const files = [
        "electron/main/browser/importer.ts",
        "electron/main/browser/browserImportWorker.ts",
        "electron/main/browser/nativeTooltipWindow.ts",
        "electron/main/browser/windowPeek.ts",
        "electron/main/browser/tabVideoPreviews.ts",
        "electron/main/agent/mediaPreprocessorWorker.ts",
        "electron/main/browser/adblockWorker.ts",
        "electron/main/browser/omniboxFrecency.ts",
        "shared/searchSuggestions.ts",
        "electron/main/memory/activityMemory.ts",
        "electron/main/evals/evalRunner.ts",
        "scripts/vizzard-eval.mjs",
        "evals/scenarios.default.json",
        "electron/main/mcp/pkceConnectors.ts",
        "shared/externalApps.ts",
      ];
      const forbidden = new RegExp(["straw", "berry"].join("") + "|\\bstrw\\b", "i");
      for (const rel of files) {
        const content = fs.readFileSync(path.join(root, rel), "utf8");
        expect(forbidden.test(content)).toBe(false);
      }
    });
  });
});
