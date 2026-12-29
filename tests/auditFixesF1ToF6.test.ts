import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_RUN_MAX_OUTPUT_CHARS,
  BROWSER_RUN_PAGE_METHODS,
  runBrowserScript,
} from "../electron/main/agent/browserRun";
import { buildWaitProbeScript } from "../electron/main/agent/browserWatch";
import { createContextOutput } from "../electron/main/agent/contextOutput";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import {
  AGENT_TOOL_DEFINITIONS,
  EXTERNAL_MCP_TOOL_DEFINITIONS,
  ToolExecutor,
} from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { redactBrowserUrl } from "../electron/main/browser/cdpSession";
import { createPageDiffer, sameDocument } from "../electron/main/browser/pageDiff";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import {
  DIVERGENT_TOOL_ALIASES,
  MCP_TO_INTERNAL_TOOL_MAP,
  MCP_TOOL_NAMES,
  resolveInternalToolName,
  resolveMcpToolName,
} from "../shared/browserToolContracts";
import type { BrowserSettings } from "../shared/types";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "vizzard://home",
    theme: "dark",
    adblockEnabled: true,
    httpsOnlyMode: false,
    privacyMode: "standard",
    restoreSessionOnStartup: false,
    downloadsDir: "",
    activeWorkspaceId: "ws-default",
    ai: {
      provider: "gemini",
      apiKey: "",
      model: "gemini-2.5-flash",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

describe("Audit Fixes F1-F6 Regression & Contract Suite", () => {
  it("F1: redactBrowserUrl scrubs sensitive query parameters and fragment tokens while keeping benign params", () => {
    const raw =
      "https://app.example.com/oauth/callback?page=2&api_key=ak_123&access_token=at_456&refresh_token=rt_789&id_token=id_111&client_secret=cs_222&code=oauth_code_333&state=st_444&X-Amz-Signature=sig_555&sig=short_666#token=hash_777";
    const redacted = redactBrowserUrl(raw, []);
    expect(redacted).toContain("page=2");
    for (const secretVal of [
      "ak_123",
      "at_456",
      "rt_789",
      "id_111",
      "cs_222",
      "oauth_code_333",
      "st_444",
      "sig_555",
      "short_666",
      "hash_777",
    ]) {
      expect(redacted, `Leaked ${secretVal}`).not.toContain(secretVal);
    }
    expect(redacted).toContain("api_key=[redacted]");
    expect(redacted).toContain("access_token=[redacted]");
    expect(redacted).toContain("X-Amz-Signature=[redacted]");
    expect(redacted).toContain("#[redacted]");
    expect(redacted).not.toContain("%5Bredacted%5D");
  });

  it("F2: buildWaitProbeScript ignores opacity:0 decoys, respects display:contents, and walks same-origin iframes", () => {
    const hiddenDecoy = {
      nodeType: 1,
      parentElement: null,
      checkVisibility: () => false,
    };
    const displayContentsWrapper = {
      nodeType: 1,
      parentElement: {
        nodeType: 1,
        parentElement: null,
        checkVisibility: () => true,
      },
      checkVisibility: () => false,
    };
    const makeDoc = (opts: {
      innerText: string;
      textNodes: Array<{ textContent: string; parentElement: unknown }>;
      iframes?: unknown[];
      selectors?: Record<string, unknown>;
    }) => {
      let idx = 0;
      return {
        body: { innerText: opts.innerText },
        documentElement: { children: opts.iframes ?? [] },
        createTreeWalker: () => ({
          nextNode: () => (idx < opts.textNodes.length ? opts.textNodes[idx++] : null),
        }),
        querySelectorAll: () => [],
        querySelector: (sel: string) => opts.selectors?.[sel] ?? null,
      };
    };

    const docWithDecoy = makeDoc({
      innerText: "Running... Accepted",
      textNodes: [
        { textContent: "Running...", parentElement: displayContentsWrapper.parentElement },
        { textContent: "Accepted", parentElement: hiddenDecoy },
      ],
    });
    const fakeComputedStyle = (el: unknown) => ({
      display: el === displayContentsWrapper ? "contents" : "block",
    });

    // Opacity:0 decoy "Accepted" must NOT satisfy wait
    expect(
      vm.runInNewContext(buildWaitProbeScript("Accepted"), {
        document: docWithDecoy,
        NodeFilter: { SHOW_TEXT: 4 },
        getComputedStyle: fakeComputedStyle,
        WeakMap,
      }),
    ).toBe(false);

    // Visible text inside display:contents wrapper DOES satisfy wait
    const docDisplayContents = makeDoc({
      innerText: "Accepted",
      textNodes: [{ textContent: "Accepted", parentElement: displayContentsWrapper }],
    });
    expect(
      vm.runInNewContext(buildWaitProbeScript("Accepted"), {
        document: docDisplayContents,
        NodeFilter: { SHOW_TEXT: 4 },
        getComputedStyle: fakeComputedStyle,
        WeakMap,
      }),
    ).toBe(true);

    // Same-origin iframe contentDocument text & selector match; cross-origin throws safely
    const innerFrameDoc = makeDoc({
      innerText: "Frame Ready",
      textNodes: [{ textContent: "Frame Ready", parentElement: displayContentsWrapper.parentElement }],
      selectors: { "#inner-ok": { id: "inner-ok" } },
    });
    const sameOriginIframe = {
      tagName: "IFRAME",
      contentDocument: innerFrameDoc,
      children: [],
    };
    const crossOriginIframe = {
      tagName: "IFRAME",
      get contentDocument() {
        throw new Error("SecurityError: blocked cross-origin frame");
      },
      children: [],
    };
    const parentDoc = makeDoc({
      innerText: "Outer shell",
      textNodes: [{ textContent: "Outer shell", parentElement: displayContentsWrapper.parentElement }],
      iframes: [crossOriginIframe, sameOriginIframe],
    });
    expect(
      vm.runInNewContext(buildWaitProbeScript("Frame Ready", "#inner-ok"), {
        document: parentDoc,
        NodeFilter: { SHOW_TEXT: 4 },
        getComputedStyle: fakeComputedStyle,
        WeakMap,
      }),
    ).toBe(true);
  });

  it("F3: sameDocument treats HashRouter #/... and #!... routes as distinct views while ignoring plain #anchors", () => {
    expect(
      sameDocument("https://app.example.com/page#section-1", "https://app.example.com/page#section-2"),
    ).toBe(true);
    expect(
      sameDocument("https://app.example.com/#/inbox", "https://app.example.com/#/settings"),
    ).toBe(false);
    expect(
      sameDocument("https://app.example.com/#!/items/1", "https://app.example.com/#!/items/2"),
    ).toBe(false);
    expect(
      sameDocument("https://app.example.com/#/inbox", "https://app.example.com/#/inbox"),
    ).toBe(true);

    const differ = createPageDiffer();
    const first = differ.formatDetailed("https://app.example.com/#/inbox", "Inbox View");
    const second = differ.formatDetailed("https://app.example.com/#/settings", "Settings View");
    expect(first.kind).toBe("full");
    expect(second.kind).toBe("full");
    expect(second.reason).toBe("url_changed");
  });

  it("F4: exposes page.scrollUntil inside BROWSER_RUN_PAGE_METHODS and executes it cleanly inside tab_run sandbox", async () => {
    expect(BROWSER_RUN_PAGE_METHODS).toContain("scrollUntil");
    expect(BROWSER_RUN_PAGE_METHODS.length).toBe(23);

    const seenSteps: Array<Record<string, unknown>> = [];
    const out = await runBrowserScript(
      `const r = await page.scrollUntil({ matchText: "#112", maxScrolls: 12, startPercent: 25 }); return r;`,
      {
        signal: new AbortController().signal,
        act: async (step) => {
          seenSteps.push(step as unknown as Record<string, unknown>);
          return { page: { url: "https://example.com/problems", text: "Found #112" } };
        },
        format: (page) => page.text,
        screenshot: async () => undefined,
      },
    );
    expect(typeof out).toBe("string");
    expect(String(out)).toContain("Found #112");
    expect(seenSteps[0]).toMatchObject({
      action: "scrollUntil",
      matchText: "#112",
      maxScrolls: 12,
      toPercent: 25,
    });
  });

  it("F5: reconciles shared/browserToolContracts.ts against browserControlServer.ts, toolExecutor.ts, and docs/browser-mcp.md", () => {
    const repoRoot = process.cwd();
    const serverSrc = fs.readFileSync(
      path.join(repoRoot, "electron/main/mcp/browserControlServer.ts"),
      "utf8",
    );
    const doc = fs.readFileSync(path.join(repoRoot, "docs/browser-mcp.md"), "utf8");
    const registered = [...serverSrc.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)].map((m) => m[1]!);
    const agentToolNames = new Set([
      ...AGENT_TOOL_DEFINITIONS.map((t) => t.name),
      ...EXTERNAL_MCP_TOOL_DEFINITIONS.map((t) => t.name),
    ]);

    expect(registered.length).toBe(43);
    expect(MCP_TOOL_NAMES.length).toBe(43);
    expect(new Set(registered)).toEqual(new Set(MCP_TOOL_NAMES));

    for (const [mcpName, internalName] of Object.entries(MCP_TO_INTERNAL_TOOL_MAP)) {
      expect(agentToolNames.has(internalName), `Missing internal tool ${internalName}`).toBe(true);
      expect(resolveInternalToolName(mcpName)).toBe(internalName);
      expect(resolveMcpToolName(internalName)).toBe(mcpName);
      expect(doc, `Missing ${mcpName} in docs/browser-mcp.md`).toContain(`\`${mcpName}\``);
    }

    expect(DIVERGENT_TOOL_ALIASES.browser_tabs).toBe("tab_list");
    expect(DIVERGENT_TOOL_ALIASES.browser_find).toBe("tab_find_by_text");
    expect(doc).toContain(`(${BROWSER_RUN_PAGE_METHODS.length} Methods)`);
    expect(doc).toContain("`scrollUntil`");
  });

  it("F6: spills oversized tab_run results (> 40,000 chars) losslessly to disk with head+tail preview", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-f6-spill-"));
    tempDirs.push(dataDir);

    const hugeText = "ROW_HEAD_" + "x".repeat(BROWSER_RUN_MAX_OUTPUT_CHARS + 5_000) + "_ROW_TAIL_125";
    const mockTab = {
      id: "tab-1",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/directory",
      isInternalPage: () => false,
      pageControl: { kind: "agent" as const, agentId: "sess-1" },
      driveForAgent: () => true,
      view: {
        webContents: { isDestroyed: () => false },
      },
      agentDOM: {
        evaluateScript: vi.fn(async () => ({
          text: hugeText,
        })),
        readPage: vi.fn(async () => ({
          url: "https://example.com/directory",
          title: "Directory",
          summaryLines: ["Directory"],
          formattedSnapshot: "Directory",
          elements: [],
        })),
        resetDiffState: () => {},
      },
    };
    const mockTabPool = {
      findTabById: (id: string) => (id === "tab-1" ? mockTab : undefined),
      getTab: (id: string) => (id === "tab-1" ? mockTab : undefined),
      getActiveTab: () => mockTab,
      listTabs: () => [mockTab],
      getAllTabs: () => [mockTab],
    } as unknown as TabPoolManager;

    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const executor = new ToolExecutor({
      tabPool: mockTabPool,
      getSettings: makeSettings,
      rateLimiter,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
    });
    executor.configureRuntimeAdapters({
      contextOutput: createContextOutput(path.join(dataDir, "outputs")),
    });

    const res = await executor.execute({
      toolCallId: "tc-f6",
      sessionId: "sess-1",
      name: "tab_run",
      input: {
        tabId: "tab-1",
        code: `return await page.evaluate("(() => 'ok')()");`,
      },
    });
    expect(res.isError).toBeFalsy();
    expect(res.output).toContain("outputFile");
    expect(res.output).toContain("ROW_HEAD_");
    expect(res.output).toContain("_ROW_TAIL_125");
    expect(res.output).not.toContain("... (truncated)");

    const match = res.output.match(/"outputFile":"([^"]+)"/);
    expect(match?.[1]).toBeTruthy();
    const diskText = fs.readFileSync(match![1]!.replace(/\\\\/g, "\\"), "utf8");
    expect(diskText.length).toBeGreaterThan(BROWSER_RUN_MAX_OUTPUT_CHARS + 4_000);
    expect(diskText).toContain("_ROW_TAIL_125");
  }, 15_000);
});
