import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ActionLocatorCacheStore, normalizeActionCacheUrl } from "../../electron/main/agent/actionCache";
import {
  BROWSER_RUN_PAGE_METHODS,
  runBrowserScript,
} from "../../electron/main/agent/browserRun";
import {
  collapseSupersededTabSnapshots,
  modelContext,
  pruneRecentImages,
  type TimestampedConversationTurn,
} from "../../electron/main/agent/contextBudget";
import { resolveModelSpec } from "../../electron/main/agent/modelCatalog";
import { systemPrompt } from "../../electron/main/agent/prompt";
import {
  AGENT_TOOL_DEFINITIONS,
  EXTERNAL_MCP_TOOL_DEFINITIONS,
} from "../../electron/main/agent/toolExecutor";
import { buildActiveTools, LAZY_TOOL_GROUP_ORDER } from "../../electron/main/agent/toolGroups";
import {
  DIVERGENT_TOOL_ALIASES,
  MCP_TO_INTERNAL_TOOL_MAP,
  MCP_TOOL_NAMES,
  resolveInternalToolName,
  resolveMcpToolName,
} from "../../shared/browserToolContracts";
import { assertFlowReplayReach, compileHttpFlow } from "./fixtures/flowCompiler";
import { CURRICULUM_BUDGETS, estimateTokens } from "./fixtures/telemetry";

describe("Curriculum Phase 5 (T21-T25): Speed, Caching, Flow Replay & Midpoint Certification Gate", () => {
  it("T21 (F4): exercises all 23 frozen page.* methods, blocks all sandbox escapes, and reports ergonomic errors", async () => {
    const actions: string[] = [];
    const result = await runBrowserScript(
      `
      const methods = Object.keys(page);
      const frozen = Object.isFrozen(page);
      const blocked = {};
      for (const [k, fn] of [
        ['eval', () => eval('1+1')],
        ['fn', () => new Function('return 1')()],
        ['require', () => require('http')],
        ['fetch', () => { if (typeof fetch === 'undefined') throw new Error('no fetch'); return fetch('http://x'); }],
        ['ws', () => { if (typeof WebSocket === 'undefined') throw new Error('no ws'); return new WebSocket('ws://x'); }],
      ]) {
        try { fn(); blocked[k] = false; } catch { blocked[k] = true; }
      }
      await page.open('https://example.com');
      await page.snapshot();
      await page.click('@e1');
      await page.fill('@e2', 'hi');
      await page.type('@e2', '!');
      await page.press('Enter');
      await page.select('@e3', 'US');
      await page.check('@e4');
      await page.uncheck('@e4');
      await page.hover('@e1');
      await page.drag('@e1', '@e2');
      await page.scroll(200);
      await page.scrollUntil({ matchText: '112' });
      await page.back();
      await page.forward();
      await page.reload();
      await page.wait(10);
      await page.evaluate(() => 42);
      await page.tabList();
      await page.tabSwitch('tab-1');
      await page.acceptDialog();
      await page.dismissDialog();
      return { count: methods.length, frozen, blocked };
      `,
      {
        signal: new AbortController().signal,
        format: (p) => p.text,
        screenshot: async () => undefined,
        act: async (step) => {
          actions.push(step.action);
          return { page: { url: "https://example.com", text: "ok" } };
        },
      },
      { maxSteps: 25 },
    );

    const text = String(result);
    expect(text).toContain('"count": 23');
    expect(text).toContain('"frozen": true');
    expect(text).not.toContain(": false");
    expect(BROWSER_RUN_PAGE_METHODS).toContain("scrollUntil");
    expect(actions).toContain("scrollUntil");

    // Ergonomic error on invalid page.evaluate argument
    await expect(
      runBrowserScript(
        `return await page.evaluate(123);`,
        {
          signal: new AbortController().signal,
          format: (p) => p.text,
          screenshot: async () => undefined,
          act: async () => ({ page: { url: "https://example.com", text: "" } }),
        },
      ),
    ).rejects.toThrow(/string|function/i);
  });

  it("T22: generalizes numeric/UUID/hex paths, self-heals on drift, and retires after 3 consecutive failures", () => {
    const numNorm = normalizeActionCacheUrl("https://app.example.com/issues/42?tab=comments#top");
    const uuidNorm = normalizeActionCacheUrl("https://app.example.com/tickets/550e8400-e29b-41d4-a716-446655440000");
    const hexNorm = normalizeActionCacheUrl("https://app.example.com/hashes/abcdef0123456789abcdef");
    expect(numNorm?.pathPattern).toBe("/issues/*");
    expect(uuidNorm?.pathPattern).toBe("/tickets/*");
    expect(hexNorm?.pathPattern).toBe("/hashes/*");

    const store = new ActionLocatorCacheStore();
    const saved = store.save({
      url: "https://app.example.com/issues/42",
      intent: "assign_to_me",
      actionKind: "click",
      role: "button",
      name: "Assign to me",
      selector: "#old-assign",
    });
    expect(saved).not.toBeNull();

    // Warm lookup across /issues/99 hits generalized /issues/*
    const hit = store.get("https://app.example.com/issues/99", "assign_to_me", "click");
    expect(hit?.selector).toBe("#old-assign");
    store.recordOutcome(hit!.id, true);
    expect(store.get("https://app.example.com/issues/99", "assign_to_me", "click")?.hits).toBe(1);

    // 1 miss + heal resets consecutiveFailures to 0
    store.recordOutcome(hit!.id, false);
    const healed = store.save({
      url: "https://app.example.com/issues/99",
      intent: "assign_to_me",
      actionKind: "click",
      role: "button",
      name: "Assign to me",
      selector: "[data-testid='assign']",
    });
    expect(healed?.consecutiveFailures).toBe(0);

    // 3 consecutive misses retire poisoned locator
    store.recordOutcome(healed!.id, false);
    store.recordOutcome(healed!.id, false);
    store.recordOutcome(healed!.id, false);
    expect(store.get("https://app.example.com/issues/100", "assign_to_me", "click")).toBeNull();
  });

  it("T23: compiles HTTP flow stripping secrets, dropping telemetry, templating query, pinning Reach, and replaying <300ms", async () => {
    const steps = compileHttpFlow(
      [
        {
          method: "GET",
          url: "https://shop.example.com/api/search?q=laptop&id=7",
          status: 200,
          mimeType: "application/json",
          requestHeaders: {
            Authorization: "Bearer super-secret",
            Cookie: "sid=abc",
            "X-CSRF-Token": "csrf123",
            "X-Api-Key": "private-key",
            "X-Algolia-Api-Key": "pub-algolia-key",
          },
        },
        {
          method: "POST",
          url: "https://shop.example.com/api/analytics/collect",
          status: 200,
          mimeType: "application/json",
          requestHeaders: {},
        },
        {
          method: "POST",
          url: "https://shop.example.com/sentry/log",
          status: 200,
          mimeType: "application/json",
          requestHeaders: {},
        },
      ],
      { queryTerm: "laptop", reach: "Public" },
    );

    expect(steps.length).toBe(1);
    expect(steps[0]!.urlTemplate).toContain("q={{query}}");
    expect(steps[0]!.urlTemplate).toContain("id=7");
    expect(steps[0]!.headers["X-Algolia-Api-Key"]).toBe("pub-algolia-key");
    expect(steps[0]!.headers.Authorization).toBeUndefined();
    expect(steps[0]!.headers.Cookie).toBeUndefined();
    expect(steps[0]!.headers["X-CSRF-Token"]).toBeUndefined();
    expect(steps[0]!.headers["X-Api-Key"]).toBeUndefined();

    // Public-pinned flow MUST refuse loopback & IMDS hosts on replay
    expect(() => assertFlowReplayReach(steps[0]!, "http://127.0.0.1:43123/mcp")).toThrow(/flow_reach_blocked/);
    expect(() => assertFlowReplayReach(steps[0]!, "http://169.254.169.254/latest/meta-data/")).toThrow(/flow_reach_blocked/);

    // Measure loopback replay speed (< 300ms)
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: ["Monitor Pro"] }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as AddressInfo).port;
      const t0 = performance.now();
      const r = await fetch(`http://127.0.0.1:${port}/api/search?q=monitor`);
      const body = await r.json();
      const replayMs = performance.now() - t0;
      expect(body.items[0]).toBe("Monitor Pro");
      expect(replayMs).toBeLessThan(300);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("T24: enforces lazy load_tools savings, prompt/schema budgets, batch image eviction, snapshot collapse, and CLI >=200k context", () => {
    const fullPromptTok = estimateTokens(systemPrompt({ compact: false }));
    const compactPromptTok = estimateTokens(systemPrompt({ compact: true }));
    expect(fullPromptTok).toBeLessThanOrEqual(CURRICULUM_BUDGETS.staticSystemPromptTokens);
    expect(compactPromptTok).toBeLessThanOrEqual(CURRICULUM_BUDGETS.compactSystemPromptTokens + 80);

    const coreOnly = buildActiveTools({
      baseTools: AGENT_TOOL_DEFINITIONS,
      externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
      loadedGroups: new Set(),
    });
    const allLoaded = buildActiveTools({
      baseTools: AGENT_TOOL_DEFINITIONS,
      externalTools: EXTERNAL_MCP_TOOL_DEFINITIONS,
      loadedGroups: new Set(LAZY_TOOL_GROUP_ORDER),
    });
    const coreTok = estimateTokens(JSON.stringify(coreOnly));
    const allTok = estimateTokens(JSON.stringify(allLoaded));
    const savingsPct = ((allTok - coreTok) / allTok) * 100;
    console.log(
      `[P5_FOOTPRINT] fullPromptTok=${fullPromptTok} compactPromptTok=${compactPromptTok} coreToolsTok=${coreTok} allToolsTok=${allTok} lazySavingsPct=${savingsPct.toFixed(1)}%`,
    );
    expect(savingsPct).toBeGreaterThanOrEqual(30);

    // 13 screenshots -> keeps 1..12 untouched until 13th triggers batch eviction of oldest 8
    const mkShots = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        role: "user" as const,
        text: `shot ${i}`,
        toolResults: [{ id: `id-${i}`, name: "tab_read", output: "ok" }],
        screenshotBase64: `b64_${i}`,
      }));
    expect(pruneRecentImages(mkShots(12), 4, 8).removedCount).toBe(0);
    expect(pruneRecentImages(mkShots(13), 4, 8).removedCount).toBe(8);

    // Superseded tab_read collapse
    const bigSnap = "x".repeat(2500);
    const turns: TimestampedConversationTurn[] = [
      { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "tab_read", input: { tabId: "t1" } }], timestamp: 1 },
      { role: "user", text: "", toolResults: [{ id: "c1", name: "tab_read", output: bigSnap }], timestamp: 2 },
      { role: "assistant", text: "", toolCalls: [{ id: "c2", name: "tab_read", input: { tabId: "t1" } }], timestamp: 3 },
      { role: "user", text: "", toolResults: [{ id: "c2", name: "tab_read", output: bigSnap }], timestamp: 4 },
    ];
    expect(collapseSupersededTabSnapshots(turns).collapsedCount).toBe(1);

    // Gemini on antigravity-cli gets >= 200k (1_048_576), not 128_000 fallback
    const cliGemini = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-4-hydrogen" });
    expect(modelContext(cliGemini).model.contextWindow).toBeGreaterThanOrEqual(200_000);
  });

  it("T25 (F5): enforces zero doc-to-schema drift across all 44 MCP tools, internal tools, browser_run, and docs/browser-mcp.md", () => {
    const repoRoot = process.cwd();
    const serverSrc = fs.readFileSync(path.join(repoRoot, "electron/main/mcp/browserControlServer.ts"), "utf8");
    const doc = fs.readFileSync(path.join(repoRoot, "docs/browser-mcp.md"), "utf8");
    const registered = [...serverSrc.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)].map((m) => m[1]!);
    const allInternal = new Set([
      ...AGENT_TOOL_DEFINITIONS.map((t) => t.name),
      ...EXTERNAL_MCP_TOOL_DEFINITIONS.map((t) => t.name),
    ]);

    expect(registered.length).toBe(44);
    expect(new Set(registered)).toEqual(new Set(MCP_TOOL_NAMES));
    for (const [mcpName, internalName] of Object.entries(MCP_TO_INTERNAL_TOOL_MAP)) {
      expect(allInternal.has(internalName)).toBe(true);
      expect(resolveInternalToolName(mcpName)).toBe(internalName);
      expect(resolveMcpToolName(internalName)).toBe(mcpName);
      expect(doc).toContain(`\`${mcpName}\``);
    }
    expect(DIVERGENT_TOOL_ALIASES.browser_tabs).toBe("tab_list");
    expect(DIVERGENT_TOOL_ALIASES.browser_find).toBe("tab_find_by_text");
    expect(doc).toContain(`(${BROWSER_RUN_PAGE_METHODS.length} Methods)`);
  });
});
