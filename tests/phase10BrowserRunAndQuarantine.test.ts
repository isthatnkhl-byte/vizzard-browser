import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { CdpSessionController, type CdpDebuggerLike } from "../electron/main/browser/cdpSession";
import {
  BROWSER_RUN_PAGE_METHODS,
  BrowserLockedError,
  BrowserScriptWritesError,
  MAX_BROWSER_RUN_STEPS,
  runBrowserScript,
  stepCommitsState,
} from "../electron/main/agent/browserRun";
import {
  DownloadQuarantine,
  MAX_BROWSER_DOWNLOAD_BYTES,
  readMarkOfTheWeb,
  waitForPageCondition,
  waitForElectronDownloadItem,
} from "../electron/main/agent/browserWatch";
import { AgentDomService } from "../electron/main/browser/agentDom";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";

describe("Phase 10.1 & 10.2 — Zero-Network, Zero-Codegen tab_run VM Sandbox & Hard Budgets", () => {
  it("exposes exact 23 frozen page methods and blocks eval, new Function, require, process, fetch, and WebSocket", async () => {
    const prevSecret = process.env.VIZZARD_TEST_SECRET;
    process.env.VIZZARD_TEST_SECRET = "TOP_SECRET_SHOULD_NOT_LEAK";
    try {
      const result = await runBrowserScript(
        `
        const methodCount = Object.keys(page).length;
        const pageFrozen = Object.isFrozen(page);
        let evalErr = '';
        try { eval('1 + 1'); } catch (e) { evalErr = e.message || String(e); }

        let fnErr = '';
        try { new Function('return 42')(); } catch (e) { fnErr = e.message || String(e); }

        let reqErr = '';
        try { require('node:fs'); } catch (e) { reqErr = e.message || String(e); }

        let dynImportErr = '';
        try { await import('node:fs'); } catch (e) { dynImportErr = e.message || String(e); }

        await page.scroll('up', { amount: 250 });

        let procType = typeof process;
        let fetchType = typeof fetch;
        let wsType = typeof WebSocket;

        console.log('sandbox check ok');
        return {
          methodCount,
          methods: Object.keys(page),
          pageFrozen,
          evalBlocked: Boolean(evalErr),
          fnBlocked: Boolean(fnErr),
          reqBlocked: Boolean(reqErr),
          dynImportBlocked: Boolean(dynImportErr),
          procType,
          fetchType,
          wsType,
        };
        `,
        {
          signal: new AbortController().signal,
          format: (p) => p.text,
          screenshot: async () => undefined,
          act: async (step) => {
            if (step.action === "scroll") {
              expect(step.deltaY).toBe(-250);
            }
            return { page: { url: "https://example.com", text: "ok" } };
          },
        },
      );

      expect(typeof result).toBe("string");
      const text = result as string;
      expect(text).toContain("Console:\nsandbox check ok");
      expect(text).toContain('"methodCount": 23');
      expect(text).toContain('"pageFrozen": true');
      expect(text).toContain('"evalBlocked": true');
      expect(text).toContain('"fnBlocked": true');
      expect(text).toContain('"reqBlocked": true');
      expect(text).toContain('"dynImportBlocked": true');
      expect(text).toContain('"procType": "undefined"');
      expect(text).toContain('"fetchType": "undefined"');
      expect(text).toContain('"wsType": "undefined"');
      expect(text).not.toContain("TOP_SECRET_SHOULD_NOT_LEAK");
      expect(BROWSER_RUN_PAGE_METHODS.length).toBe(23);
      expect(BROWSER_RUN_PAGE_METHODS).toContain("scrollUntil");
    } finally {
      if (prevSecret === undefined) delete process.env.VIZZARD_TEST_SECRET;
      else process.env.VIZZARD_TEST_SECRET = prevSecret;
    }
  });

  it("enforces maxSteps = 20 overflow guard, auto-wait after commit, clean abort, and ApprovalPause recovery", async () => {
    // 1. Step #21 overflow guard
    await expect(
      runBrowserScript(
        `
        for (let i = 0; i < 21; i++) {
          await page.hover('@e1');
        }
        `,
        {
          signal: new AbortController().signal,
          format: (p) => p.text,
          screenshot: async () => undefined,
          act: async () => ({ page: { url: "https://example.com", text: "ok" } }),
        },
      ),
    ).rejects.toThrow(new RegExp(`${MAX_BROWSER_RUN_STEPS}-action limit`));

    // 2. AbortSignal cancels worker promptly
    const ac = new AbortController();
    const runPromise = runBrowserScript(
      `
      await page.snapshot();
      await page.wait({ waitMs: 10000 });
      `,
      {
        signal: ac.signal,
        format: (p) => p.text,
        screenshot: async () => undefined,
        act: async (step, _started, opts) => {
          if (step.action === "wait") {
            await new Promise((_res, rej) => {
              opts?.signal?.addEventListener("abort", () => rej(new Error("aborted-wait")), {
                once: true,
              });
            });
          }
          return { page: { url: "https://example.com", text: "snap" } };
        },
      },
    );
    setTimeout(() => ac.abort(new Error("User pressed stop")), 120);
    await expect(runPromise).rejects.toThrow(/User pressed stop|aborted/i);

    // 3. ApprovalPause stops immediately at step #2 without executing step #3 and summarizes progress
    const ranActions: string[] = [];
    const pausedRes = await runBrowserScript(
      `
      await page.snapshot();
      await page.click('@e2');
      await page.type('@e3', 'should-not-run');
      `,
      {
        signal: new AbortController().signal,
        format: (p) => p.text,
        screenshot: async () => undefined,
        act: async (step) => {
          ranActions.push(step.action);
          if (step.action === "click") {
            return { output: "Confirm clicking Submit Order?" };
          }
          return { page: { url: "https://example.com", text: "ok" } };
        },
      },
    );
    expect(ranActions).toEqual(["snapshot", "click"]);
    expect(pausedRes).toMatchObject({
      paused: true,
      steps: "Ran 1 action: snapshot.",
      stopped: "Action 2 (click) paused for confirmation and the code after it did not run.",
      result: "Confirm clicking Submit Order?",
    });

    // 4. Sealed document blocks tab_run immediately
    await expect(
      runBrowserScript(`await page.snapshot();`, {
        signal: new AbortController().signal,
        isSealed: () => true,
        format: (p) => p.text,
        screenshot: async () => undefined,
        act: async () => ({ page: { url: "https://example.com", text: "" } }),
      }),
    ).rejects.toBeInstanceOf(BrowserLockedError);

    // 5. Auto-wait domcontentloaded runs cleanly before final snapshot after committing action
    const sequence: Array<{ action: string; load?: string }> = [];
    const autoWaitRes = await runBrowserScript(`await page.click('@e1');`, {
      signal: new AbortController().signal,
      format: (p) => `FORMATTED(${p.text})`,
      screenshot: async () => undefined,
      act: async (step) => {
        sequence.push({ action: step.action, load: step.load });
        return {
          page: {
            url: "https://example.com/done",
            text: step.action === "snapshot" ? "final-tree" : "",
          },
        };
      },
    });
    expect(sequence).toEqual([
      { action: "click", load: undefined },
      { action: "wait", load: "domcontentloaded" },
      { action: "snapshot", load: undefined },
    ]);
    expect(String(autoWaitRes)).toContain("FORMATTED(final-tree)");
  });
});

describe("Phase 10.3 — commits(step) Classification & Read-Only Runtime.evaluate Probe", () => {
  it("classifies commits(step) accurately including newline-only tab_type submission", () => {
    expect(stepCommitsState({ action: "click" })).toBe(true);
    expect(stepCommitsState({ action: "press", key: "Enter" })).toBe(true);
    expect(stepCommitsState({ action: "select", option: "US" })).toBe(true);
    expect(stepCommitsState({ action: "check" })).toBe(true);
    expect(stepCommitsState({ action: "uncheck" })).toBe(true);
    expect(stepCommitsState({ action: "drag" })).toBe(true);
    expect(stepCommitsState({ action: "accept_dialog" })).toBe(true);

    // Type commits ONLY when Enter / \r / \n is present!
    expect(stepCommitsState({ action: "type", text: "hello world" })).toBe(false);
    expect(stepCommitsState({ action: "type", text: "hello\n" })).toBe(true);
    expect(stepCommitsState({ action: "type", text: "hello\r" })).toBe(true);

    expect(stepCommitsState({ action: "snapshot" })).toBe(false);
    expect(stepCommitsState({ action: "fill", text: "draft" })).toBe(false);
    expect(stepCommitsState({ action: "hover" })).toBe(false);
    expect(stepCommitsState({ action: "scroll", deltaY: 200 })).toBe(false);
    expect(stepCommitsState({ action: "wait", load: "load" })).toBe(false);
  });

  it("probes Runtime.evaluate with throwOnSideEffect=true first and escalates to Trust gate only on writes", async () => {
    const evalCalls: Array<{ throwOnSideEffect?: boolean; awaitPromise?: boolean; timeout?: number }> = [];
    const dbg = {
      attached: true,
      attach: () => {},
      detach: () => {},
      isAttached: () => true,
      on: () => {},
      async sendCommand(method: string, params: Record<string, unknown> = {}) {
        if (method === "Runtime.evaluate") {
          evalCalls.push({
            throwOnSideEffect: params.throwOnSideEffect as boolean | undefined,
            awaitPromise: params.awaitPromise as boolean | undefined,
            timeout: params.timeout as number | undefined,
          });
          if (params.throwOnSideEffect && String(params.expression).includes("document.title =")) {
            return {
              exceptionDetails: { text: "Possible side-effect in debug-evaluate" },
            };
          }
          return { result: { value: { count: 3 } } };
        }
        return {};
      },
    };

    const dom = new AgentDomService(
      {
        id: "tab-eval",
        webContents: { debugger: dbg, isDestroyed: () => false } as never,
        agentOperations: new TabOperationsGuard(),
        isControlActiveForAgent: () => true,
        setAgentCursor: () => {},
        getViewportBounds: () => ({ width: 1280, height: 800 }),
      },
      dbg,
    );

    const confirmCalls: Array<{ action: string; readOnlyFailed?: boolean }> = [];
    const executor = new ToolExecutor({
      tabPool: {
        getTab: () => ({
          id: "tab-eval",
          currentUrl: "https://app.example.com",
          pageControl: { kind: "agent", sessionId: "s1", agentId: "s1" },
          driveForAgent: () => true,
          agentDOM: dom,
        }),
      } as never,
      userRequests: {} as never,
      rateLimiter: {} as never,
      getSettings: () => ({ ai: { rateLimiterEnabled: true } }) as never,
      confirmCommitStep: async ({ step, readOnlyFailed }) => {
        confirmCalls.push({ action: step.action, readOnlyFailed });
        return { approved: false, pauseOutput: "Confirmed: page script writes blocked unless approved" };
      },
    });

    // 1. Pure read-only expression completes without triggering Trust confirmCommitStep
    const roRes = await executor.execute({
      toolCallId: "tc-ro",
      sessionId: "s1",
      name: "tab_evaluate",
      input: { tabId: "tab-eval", script: "document.querySelectorAll('li').length" },
    });
    expect(roRes.isError).toBeUndefined();
    expect(roRes.output).toContain('{"count":3}');
    expect(evalCalls[0]).toEqual({
      throwOnSideEffect: true,
      awaitPromise: false,
      timeout: 5_000,
    });
    expect(confirmCalls).toEqual([]);

    // 2. Side-effect expression fails probe -> throws BrowserScriptWritesError -> triggers Trust gate!
    await expect(
      dom.evaluateScript("document.title = 'mutated'", { readOnly: true }),
    ).rejects.toBeInstanceOf(BrowserScriptWritesError);

    const mutRes = await executor.execute({
      toolCallId: "tc-mut",
      sessionId: "s1",
      name: "tab_evaluate",
      input: { tabId: "tab-eval", script: "document.title = 'mutated'" },
    });
    expect(mutRes.isError).toBe(true);
    expect(mutRes.output).toContain("writes blocked");
    expect(confirmCalls).toEqual([{ action: "evaluate", readOnlyFailed: true }]);
  });
});

describe("Phase 10.4 — Event-Driven tab_wait & MOTW Download Quarantine", () => {
  it("waits deterministically on dom-ready/did-finish-load, URL/selector match, and Electron DownloadItem -> MOTW quarantine", async () => {
    // 1. Event-driven load wait
    const emitter = new EventEmitter();
    let loading = true;
    const mockWc = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => loading,
      getURL: () => "https://portal.example.com/reports",
      executeJavaScript: async () => true,
      on: (ev: string, fn: (...a: unknown[]) => void) => emitter.on(ev, fn),
      off: (ev: string, fn: (...a: unknown[]) => void) => emitter.off(ev, fn),
    };
    setTimeout(() => {
      loading = false;
      emitter.emit("dom-ready");
    }, 30);

    const waitLoad = await waitForPageCondition(
      mockWc as never,
      undefined,
      { load: "domcontentloaded", waitMs: 2000 },
    );
    expect(waitLoad.matched).toBe("domcontentloaded");
    expect(waitLoad.unmet).toBeUndefined();

    // 2. URL + selector condition wait
    const waitUrl = await waitForPageCondition(
      mockWc as never,
      undefined,
      { url: /\/reports$/, selector: "#table", waitMs: 1000 },
    );
    expect(waitUrl.matched).toBe("url");

    // 3. Download quarantine enforces 50 MiB cap, path-traversal guard, PDF sniffing & Zone.Identifier MOTW
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-quarantine-"));
    try {
      const quarantine = new DownloadQuarantine(tmpDir, 4096);
      const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");

      await expect(
        quarantine.ingestBuffer(pdfBytes, { name: "../../evil.pdf" }),
      ).rejects.toThrow(/path traversal/i);

      await expect(
        quarantine.ingestBuffer(Buffer.alloc(4097, 0x41), { name: "too-big.bin" }),
      ).rejects.toThrow(/exceed|between 1 byte/i);
      expect(MAX_BROWSER_DOWNLOAD_BYTES).toBe(50 * 1024 * 1024);

      // Simulate Electron DownloadItem completing cleanly on disk
      const rawIncomingPath = path.join(tmpDir, "incoming-temp.bin");
      await fsp.writeFile(rawIncomingPath, pdfBytes);
      const itemEmitter = new EventEmitter();
      setTimeout(() => itemEmitter.emit("done", {}, "completed"), 20);

      const quarantined = await waitForElectronDownloadItem(
        {
          getFilename: () => "quarterly-report.dat",
          getSavePath: () => rawIncomingPath,
          getTotalBytes: () => pdfBytes.byteLength,
          getURL: () => "https://reports.example.com/q4.pdf",
          once: (ev, fn) => itemEmitter.once(ev, fn),
          off: (ev, fn) => itemEmitter.off(ev, fn),
        },
        quarantine,
      );

      expect(quarantined.mimeType).toBe("application/pdf");
      expect(quarantined.size).toBe(pdfBytes.byteLength);
      expect(fs.existsSync(rawIncomingPath)).toBe(false);
      if (process.platform === "win32" && quarantined.motwApplied) {
        const motw = await readMarkOfTheWeb(quarantined.path);
        expect(motw).toContain("[ZoneTransfer]");
        expect(motw).toContain("ZoneId=3");
        expect(motw).toContain("HostUrl=https://reports.example.com/q4.pdf");
      }

      // Executable signature telemetry inside quarantine
      const peArt = await quarantine.ingestBuffer(
        Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
        { name: "setup.bin" },
      );
      expect(peArt.isExecutableSignature).toBe(true);

      // 4. Real CDP Network.requestWillBeSent -> loadingFinished networkidle tracking & dialog handling
      const netDbgEmitter = new EventEmitter() as EventEmitter & CdpDebuggerLike;
      const sentCmds: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let isAtt = true;
      netDbgEmitter.attach = () => {
        isAtt = true;
      };
      netDbgEmitter.detach = () => {
        isAtt = false;
      };
      netDbgEmitter.isAttached = () => isAtt;
      netDbgEmitter.sendCommand = async (method, params) => {
        sentCmds.push({ method, params });
        return {};
      };

      const cdpCtrl = new CdpSessionController(netDbgEmitter);
      await cdpCtrl.ensureAttached();

      // Test active JS dialog capture & accept/dismiss dispatch
      netDbgEmitter.emit("message", {}, "Page.javascriptDialogOpening", {
        type: "confirm",
        message: "Confirm delete?",
      });
      expect(cdpCtrl.getActiveDialog()).toMatchObject({
        type: "confirm",
        message: "Confirm delete?",
      });
      await cdpCtrl.handleJavaScriptDialog(true, "yes");
      expect(cdpCtrl.getActiveDialog()).toBeNull();
      expect(
        sentCmds.some(
          (c) =>
            c.method === "Page.handleJavaScriptDialog" &&
            c.params?.accept === true &&
            c.params?.promptText === "yes",
        ),
      ).toBe(true);

      // Test networkidle waits while request req-1 is in-flight, resolves after loadingFinished
      let idleDone = false;
      loading = false;
      setTimeout(() => {
        netDbgEmitter.emit("message", {}, "Network.requestWillBeSent", { requestId: "req-1" });
      }, 15);
      setTimeout(() => {
        netDbgEmitter.emit("message", {}, "Network.loadingFinished", { requestId: "req-1" });
      }, 120);

      const idlePromise = waitForPageCondition(
        mockWc as never,
        cdpCtrl,
        { load: "networkidle", idleMs: 200, waitMs: 2000 },
      ).then((r) => {
        idleDone = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(idleDone).toBe(false);
      const idleRes = await idlePromise;
      expect(idleRes.matched).toBe("networkidle");
      expect(idleRes.elapsedMs).toBeGreaterThanOrEqual(250);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires tab_download click -> will-download -> DownloadQuarantine, validates 302 redirects safely, and surfaces tab_run step failures", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-p10-fix-"));
    try {
      const quarantine = new DownloadQuarantine(tmpDir);
      const sessionEmitter = new EventEmitter();
      const mockWc = {
        isDestroyed: () => false,
        session: Object.assign(sessionEmitter, {
          fetch: async (url: string) => {
            if (url === "https://dl.example.com/start") {
              return new Response(null, {
                status: 302,
                headers: { location: "https://cdn.example.com/final.pdf" },
              });
            }
            if (url === "https://dl.example.com/ssrf") {
              return new Response(null, {
                status: 302,
                headers: { location: "http://127.0.0.1/secret.bin" },
              });
            }
            return new Response(Buffer.from("%PDF-1.7\nredirected\n"), {
              status: 200,
              headers: { "content-type": "application/pdf" },
            });
          },
        }),
      };

      const itemPayload = Buffer.from("%PDF-1.7\nnative-download\n");
      const mockTab = {
        id: "tab-dl",
        currentUrl: "https://portal.example.com/files",
        pageControl: { kind: "agent", sessionId: "s-dl", agentId: "s-dl" },
        driveForAgent: () => true,
        isInternalPage: () => false,
        getSnapshot: () => ({ title: "Files", url: "https://portal.example.com/files" }),
        view: { webContents: mockWc },
        agentDOM: {
          resetDiffState: () => {},
          resolveLinkHref: async () => null,
          clickElement: async () => {
            const itemEmitter = new EventEmitter();
            let chosenSavePath = "";
            const item = {
              getFilename: () => "export.bin",
              getSavePath: () => chosenSavePath,
              setSavePath: (p: string) => {
                chosenSavePath = p;
              },
              getTotalBytes: () => itemPayload.byteLength,
              getURL: () => "https://portal.example.com/export",
              getMimeType: () => "application/octet-stream",
              once: (ev: string, fn: (...a: unknown[]) => void) => itemEmitter.once(ev, fn),
              off: (ev: string, fn: (...a: unknown[]) => void) => itemEmitter.off(ev, fn),
            };
            sessionEmitter.emit("will-download", {}, item, mockWc);
            expect(chosenSavePath).not.toBe("");
            expect((item as { __vzQuarantineClaimed?: boolean }).__vzQuarantineClaimed).toBe(true);
            await fsp.writeFile(chosenSavePath, itemPayload);
            setTimeout(() => itemEmitter.emit("done", {}, "completed"), 15);
            return { success: true, message: "Clicked @e4" };
          },
          selectOption: async () => ({ success: false, message: "Option not found in dropdown" }),
          readPage: async () => ({
            url: "https://portal.example.com/files",
            title: "Files",
            loaderId: "l-1",
            summaryLines: [],
            elements: [],
          }),
          getRef: () => undefined,
          captureScreenshotWithHiddenFallback: async () => null,
        },
      };

      const executor = new ToolExecutor({
        tabPool: {
          getTab: () => mockTab,
          listTabs: () => [mockTab],
          focusTab: () => {},
        } as never,
        userRequests: {} as never,
        rateLimiter: {
          waitForTurn: async () => ({ release: () => {} }),
          recordRateLimitSuccess: () => {},
        } as never,
        getSettings: () => ({ ai: { rateLimiterEnabled: true, permissionMode: "autopilot" } }) as never,
        downloadQuarantine: quarantine,
        dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
      });

      // 1. Click-triggered no-href button -> will-download -> DownloadQuarantine
      const clickDl = await executor.execute({
        toolCallId: "tc-btn-dl",
        sessionId: "s-dl",
        name: "tab_download",
        input: { tabId: "tab-dl", elementId: "@e4", name: "custom-export.pdf" },
      });
      expect(clickDl.isError, clickDl.output).toBeUndefined();
      const qClick = JSON.parse(clickDl.output) as {
        name: string;
        mimeType: string;
        size: number;
        sha256: string;
      };
      expect(qClick.name).toBe("custom-export.pdf");
      expect(qClick.mimeType).toBe("application/pdf");
      expect(qClick.size).toBe(itemPayload.byteLength);

      // 2. Direct download follows safe HTTPS 302 redirect and blocks private SSRF redirect
      const okRedirect = await executor.execute({
        toolCallId: "tc-redir-ok",
        sessionId: "s-dl",
        name: "tab_download",
        input: { tabId: "tab-dl", url: "https://dl.example.com/start" },
      });
      expect(okRedirect.isError, okRedirect.output).toBeUndefined();
      expect(JSON.parse(okRedirect.output).mimeType).toBe("application/pdf");

      const ssrfRedirect = await executor.execute({
        toolCallId: "tc-redir-ssrf",
        sessionId: "s-dl",
        name: "tab_download",
        input: { tabId: "tab-dl", url: "https://dl.example.com/ssrf" },
      });
      expect(ssrfRedirect.isError).toBe(true);

      // 3. tab_run surfaces DOM failures (!res.success) instead of returning success silently
      const failedRun = await executor.execute({
        toolCallId: "tc-run-fail",
        sessionId: "s-dl",
        name: "tab_run",
        input: {
          tabId: "tab-dl",
          code: `await page.select('@e2', 'MissingOption');`,
        },
      });
      expect(failedRun.output).toContain("Option not found in dropdown");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
