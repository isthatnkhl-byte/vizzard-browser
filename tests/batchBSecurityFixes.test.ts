import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskCoordinator, validateWakeCheck } from "../electron/main/agent/tasks";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { AgentDomService } from "../electron/main/browser/agentDom";
import { redactBrowserText, redactBrowserUrl } from "../electron/main/browser/cdpSession";
import { startExtensionDaemon, type ExtensionDaemonHandle } from "../electron/main/extension/daemonServer";
import { readResponseTextBounded, safePublicFetchResolved, safeRemoteFetch, validateMcpEndpoint } from "../electron/main/mcp/safeRemoteFetch";
import { createKeepOutStore, matchesKeepOutRule, normalizeKeepOutPattern } from "../electron/main/security/keepOutStore";
import { createErrorRedactor, redactSecretText } from "../electron/main/security/redaction";
import { openVizzardDatabase } from "../electron/main/storage/database";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { WebSocket } = require("ws") as {
  WebSocket: new (url: string, opts?: { headers?: Record<string, string> }) => {
    readyState: number;
    close(): void;
    on(event: string, cb: (...args: unknown[]) => void): void;
  };
};

const tempDirs: string[] = [];
const daemonHandles: ExtensionDaemonHandle[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemonHandles.length > 0) {
    await daemonHandles.pop()!.close().catch(() => {});
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Batch B — Security P1 Fixes", () => {
  it("B1: locks down daemonServer auth, strict extension origin allowlist, host header, and fallback MCP cleanup", async () => {
    // Occupy a fixed MCP port so daemonServer exercises the ephemeral fallback MCP branch
    const blocker = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("busy");
    });
    servers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const busyPort = (blocker.address() as { port: number }).port;

    const allowedExtId = "abcdefghijklmnopabcdefghijklmnop";
    const evilExtId = "bcdefghijklmnopabcdefghijklmnopa";
    const dataDir = makeTempDir("vz-bb-daemon-");

    const daemon = await startExtensionDaemon({
      port: 0,
      mcpPort: busyPort,
      dataDir,
      autoStartMcp: true,
      allowedExtensionIds: [allowedExtId],
    });
    daemonHandles.push(daemon);

    expect(daemon.authToken.length).toBeGreaterThanOrEqual(32);
    expect(fs.readFileSync(daemon.authTokenPath, "utf8")).toBe(daemon.authToken);
    expect(daemon.mcpStatus.enabled).toBe(true);
    const fallbackEndpoint = daemon.mcpStatus.endpoint!;
    expect(fallbackEndpoint).not.toContain(`:${busyPort}/`);

    // Unauthenticated /api/health without Origin is blocked when allowlist requires Origin
    expect((await fetch(`${daemon.daemonUrl}/api/health`)).status).toBe(403);
    // Authenticated /api/health with allowed Origin returns full status
    const pubHealth = (await (
      await fetch(`${daemon.daemonUrl}/api/health`, {
        headers: {
          Authorization: `Bearer ${daemon.authToken}`,
          Origin: `chrome-extension://${allowedExtId}`,
        },
      })
    ).json()) as Record<string, unknown>;
    expect(pubHealth.ok).toBe(true);

    // Unauthenticated missing-Origin /api/invoke and /api/state fail closed (403 when allowlist requires Origin)
    expect(
      (
        await fetch(`${daemon.daemonUrl}/api/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: "tabs:navigate", payload: { tabId: "t1", input: "https://evil.test" } }),
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${daemon.daemonUrl}/api/state?topic=settings.state`)).status).toBe(403);

    // Unauthenticated /api/invoke with allowed Origin returns 401
    expect(
      (
        await fetch(`${daemon.daemonUrl}/api/invoke`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: `chrome-extension://${allowedExtId}`,
          },
          body: JSON.stringify({ channel: "tabs:navigate", payload: { tabId: "t1", input: "https://evil.test" } }),
        })
      ).status,
    ).toBe(401);

    // Web origin (http://localhost) and non-allowlisted extension origin return 403 even WITH valid token
    expect(
      (
        await fetch(`${daemon.daemonUrl}/api/state?topic=settings.state`, {
          headers: {
            Authorization: `Bearer ${daemon.authToken}`,
            Origin: "http://127.0.0.1:3000",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${daemon.daemonUrl}/api/state?topic=settings.state`, {
          headers: {
            Authorization: `Bearer ${daemon.authToken}`,
            Origin: `chrome-extension://${evilExtId}`,
          },
        })
      ).status,
    ).toBe(403);

    // Allowed extension origin + Bearer token succeeds
    const okState = await fetch(`${daemon.daemonUrl}/api/state?topic=settings.state`, {
      headers: {
        Authorization: `Bearer ${daemon.authToken}`,
        Origin: `chrome-extension://${allowedExtId}`,
      },
    });
    expect(okState.status).toBe(200);
    expect(okState.headers.get("access-control-allow-origin")).toBe(`chrome-extension://${allowedExtId}`);

    // Unknown channel fails closed with 400 (not { ok: true })
    const badChan = await fetch(`${daemon.daemonUrl}/api/invoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.authToken}`,
        Origin: `chrome-extension://${allowedExtId}`,
      },
      body: JSON.stringify({ channel: "totally:unknown", payload: {} }),
    });
    expect(badChan.status).toBe(400);

    // WS upgrade rejects unauthenticated, missing Origin (when allowlist configured), and evil extension ID
    const expectWsReject = (url: string, headers?: Record<string, string>) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(url, headers ? { headers } : undefined);
        ws.on("open", () => {
          ws.close();
          resolve(false);
        });
        ws.on("error", () => resolve(true));
      });
    expect(await expectWsReject(`ws://127.0.0.1:${daemon.daemonPort}/ws/bridge`)).toBe(true);
    expect(
      await expectWsReject(
        `ws://127.0.0.1:${daemon.daemonPort}/ws/bridge?token=${encodeURIComponent(daemon.authToken)}`,
      ),
    ).toBe(true);
    expect(
      await expectWsReject(
        `ws://127.0.0.1:${daemon.daemonPort}/ws/bridge?token=${encodeURIComponent(daemon.authToken)}`,
        { Origin: `chrome-extension://${evilExtId}` },
      ),
    ).toBe(true);

    // Allowed extension origin + token connects cleanly
    const allowedWsOk = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${daemon.daemonPort}/ws/bridge?token=${encodeURIComponent(daemon.authToken)}`,
        { headers: { Origin: `chrome-extension://${allowedExtId}` } },
      );
      ws.on("open", () => {
        ws.close();
        resolve(true);
      });
      ws.on("error", () => resolve(false));
    });
    expect(allowedWsOk).toBe(true);

    // Closing daemon must stop the fallback MCP listener (no port leak)
    await daemon.close();
    daemonHandles.pop();
    await expect(fetch(fallbackEndpoint, { method: "POST" })).rejects.toThrow();
  });

  it("B3: blocks trailing-dot Keep-Out bypasses, rejects 127.example.com as non-loopback, and guards adblock updates", async () => {
    // Trailing-dot Keep-Out across host, origin, and prefix rules + bare host:port & IPv6 rules
    expect(matchesKeepOutRule("https://bank.com./account", normalizeKeepOutPattern("bank.com"))).toBe(true);
    expect(matchesKeepOutRule("https://sub.bank.com../", normalizeKeepOutPattern("bank.com"))).toBe(true);
    expect(matchesKeepOutRule("https://bank.com./", normalizeKeepOutPattern("https://bank.com"))).toBe(true);
    expect(matchesKeepOutRule("https://bank.com./private/keys", normalizeKeepOutPattern("https://bank.com/private"))).toBe(true);
    expect(matchesKeepOutRule("https://bank.com./private/keys", normalizeKeepOutPattern("bank.com/private"))).toBe(true);
    expect(matchesKeepOutRule("https://bank.com/private-other", normalizeKeepOutPattern("https://bank.com/private"))).toBe(false);
    expect(normalizeKeepOutPattern("https://bank.com./private/").pattern).toBe("https://bank.com/private");
    // P0 bare host:port and IPv6 Keep-Out regression checks
    expect(matchesKeepOutRule("http://localhost:3000/app", normalizeKeepOutPattern("localhost:3000"))).toBe(true);
    expect(matchesKeepOutRule("https://example.com/", normalizeKeepOutPattern("example.com:443"))).toBe(true);
    expect(matchesKeepOutRule("http://example.com/", normalizeKeepOutPattern("example.com:80"))).toBe(true);
    expect(matchesKeepOutRule("http://[::1]:8080/a", normalizeKeepOutPattern("[::1]:8080"))).toBe(true);
    expect(matchesKeepOutRule("http://[::1]/admin", normalizeKeepOutPattern("[::1]/admin"))).toBe(true);
    expect(matchesKeepOutRule("https://example.com/%61dmin", normalizeKeepOutPattern("example.com/admin"))).toBe(true);
    expect(matchesKeepOutRule("https://example.com//admin", normalizeKeepOutPattern("example.com/admin"))).toBe(true);
    expect(matchesKeepOutRule("http://[::ffff:127.0.0.1]/", normalizeKeepOutPattern("127.0.0.1"))).toBe(true);
    expect(matchesKeepOutRule("https://[2001:db8::1]/secret", normalizeKeepOutPattern("[2001:0db8::1]"))).toBe(true);
    expect(matchesKeepOutRule("http://[::1]/", normalizeKeepOutPattern("0:0:0:0:0:0:0:1"))).toBe(true);
    expect(() => normalizeKeepOutPattern("https://example.com/%E0%A4%A")).toThrow();
    expect(() => normalizeKeepOutPattern("example.com:abc")).toThrow();

    // safeRemoteFetch must NOT treat 127.example.com as loopback
    expect(() => validateMcpEndpoint("http://127.example.com/mcp")).toThrow(/HTTPS/);
    expect(() => validateMcpEndpoint("http://localhost./mcp")).not.toThrow();
    await expect(safeRemoteFetch("http://127.example.com/mcp")).rejects.toThrow(/HTTPS/);
    await expect(safePublicFetchResolved("https://[::ffff:127.0.0.1]/")).rejects.toThrow(/blocked/i);

    // Bounded reader cancels oversized responses immediately
    const bigRes = new Response("a".repeat(2048), { headers: { "content-type": "text/plain" } });
    await expect(readResponseTextBounded(bigRes, 512)).rejects.toThrow(/512-byte limit/);

    // adblockEngine must not invoke raw global fetch or https.get in updateLists()
    const adblockSrc = fs.readFileSync(
      path.join(process.cwd(), "electron/main/browser/adblockEngine.ts"),
      "utf8",
    );
    expect(adblockSrc).not.toContain("fromPrebuiltFull(fetch)");
    expect(adblockSrc).toContain("fromPrebuiltFull(guardedFilterFetch)");
    expect(adblockSrc).not.toContain("https.get(");
    expect(adblockSrc).toContain("safePublicFetchResolved");
  });

  it("B4: blocks IPv4-mapped IPv6, NAT64, CGNAT, and DNS-rebinding targets in wake_check", async () => {
    expect(() => validateWakeCheck({ kind: "url_change", target: "https://[::ffff:127.0.0.1]/" })).toThrow();
    expect(() => validateWakeCheck({ kind: "url_change", target: "https://[::ffff:7f00:1]/" })).toThrow();
    expect(() => validateWakeCheck({ kind: "url_change", target: "https://[::ffff:169.254.169.254]/latest" })).toThrow();
    expect(() => validateWakeCheck({ kind: "url_change", target: "https://[64:ff9b::7f00:1]/" })).toThrow();
    expect(() => validateWakeCheck({ kind: "url_change", target: "https://100.64.0.1/" })).toThrow();
    expect(() => validateWakeCheck({ kind: "url_change", target: "https://localhost./status" })).toThrow();
    expect(validateWakeCheck({ kind: "url_change", target: "https://example.com/status" })?.target).toBe(
      "https://example.com/status",
    );

    const tasksSrc = fs.readFileSync(path.join(process.cwd(), "electron/main/agent/tasks.ts"), "utf8");
    expect(tasksSrc).toContain("safePublicFetchResolved");
    expect(tasksSrc).toContain("readResponseTextBounded");
    expect(tasksSrc).not.toMatch(/await\s+fetch\s*\(/);
    expect(typeof TaskCoordinator).toBe("function");
  });

  it("B5: enforces tab_upload POSIX case/boundary/lstat fail-closed, tab_run landed check, screenshot masking, and sign-in-only login capture", async () => {
    const dataDir = makeTempDir("vz-bb-up-");
    const db = openVizzardDatabase({ dataDir });
    try {
      const keepOut = createKeepOutStore({ database: db });
      const uploadRoot = makeTempDir("vz-bb-files-");
      const secretDir = path.join(uploadRoot, "Secrets");
      const safeDir = path.join(uploadRoot, "secrets_safe");
      fs.mkdirSync(secretDir, { recursive: true });
      fs.mkdirSync(safeDir, { recursive: true });
      const secretFile = path.join(secretDir, "id.txt");
      const safeFile = path.join(safeDir, "public.txt");
      fs.writeFileSync(secretFile, "top-secret");
      fs.writeFileSync(safeFile, "hello");

      keepOut.addScopeHint("local", secretDir.toLowerCase());
      const uploadedPaths: string[][] = [];
      const tab = {
        id: "t-up",
        workspaceId: "ws-1",
        currentUrl: "https://upload.example/",
        isInternalPage: () => false,
        pageControl: { kind: "agent" as const, agentId: "s-1" },
        driveForAgent: () => true,
        getSnapshot: () => ({ id: "t-up", workspaceId: "ws-1", url: "https://upload.example/", errorInfo: null }),
        view: { webContents: { isDestroyed: () => false } },
        agentDOM: {
          getRef: (ref: string) => ({ ref, version: 1, role: "button", name: "File", frameId: "main", loaderId: "" }),
          inspectTarget: async () => null,
          uploadFile: vi.fn(async (_t: string, paths: string[]) => {
            uploadedPaths.push(paths);
            return { success: true, message: "uploaded" };
          }),
        },
      };
      const exec = new ToolExecutor({
        tabPool: { getTab: () => tab, listTabs: () => [tab], focusTab: () => {} } as never,
        userRequests: {} as never,
        rateLimiter: { waitForTurn: async () => ({ release: () => {} }), recordRateLimitSuccess: () => {} } as never,
        getSettings: () => ({ ai: { permissionMode: "full_access", rateLimiterEnabled: true } }) as never,
        keepOutStore: keepOut,
      });

      // Mixed-case path inside lowercased Keep-Out dir MUST be blocked
      const blockedRes = await exec.execute({
        toolCallId: "tc-up-1",
        sessionId: "s-1",
        name: "tab_upload",
        input: { tabId: "t-up", elementId: "@e1", filePath: secretFile },
      });
      expect(blockedRes.isError).toBe(true);
      expect(blockedRes.output).toContain("keep_out_blocked");

      // Sibling prefix directory (`secrets_safe`) MUST NOT false-positive
      const allowedRes = await exec.execute({
        toolCallId: "tc-up-2",
        sessionId: "s-1",
        name: "tab_upload",
        input: { tabId: "t-up", elementId: "@e1", filePath: safeFile },
      });
      expect(allowedRes.isError).toBeFalsy();
      expect(uploadedPaths[0]?.[0]).toBe(path.resolve(safeFile));

      // Ancestor lstat failure fails closed
      const toolSrc = fs.readFileSync(path.join(process.cwd(), "electron/main/agent/toolExecutor.ts"), "utf8");
      expect(toolSrc).toContain("path_unverifiable:");
      // tab_run open/back/forward/reload all invoke assertLandedUrlSafe (which stops & resets to about:blank)
      const helperIdx = toolSrc.indexOf("const assertLandedUrlSafe =");
      const helperSlice = toolSrc.slice(helperIdx, helperIdx + 1800);
      expect(helperSlice).toContain("landedKeepOut");
      expect(helperSlice).toContain("landedAgentGuard");
      expect(helperSlice).toContain("wc.stop()");
      expect(helperSlice).toContain('"about:blank"');
      expect((toolSrc.match(/await assertLandedUrlSafe\(activeTab\);/g) ?? []).length).toBeGreaterThanOrEqual(17);

      // agentDom masks unsealed password/OTP inputs and fails closed if secret masking throws
      const fakeDom = new AgentDomService({
        id: "tab-shot",
        webContents: {
          isDestroyed: () => false,
          getURL: () => "https://login.example/",
          getTitle: () => "Login",
          capturePage: async () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }),
          executeJavaScript: vi.fn(async () => 1),
        } as never,
        agentOperations: { isActive: () => true, assertActive: () => {} } as never,
        isControlActiveForAgent: () => true,
        setAgentCursor: () => {},
        getViewportBounds: () => ({ width: 800, height: 600 }),
      });
      fakeDom.addSecrets(["SuperSecret99"]);
      vi.spyOn(fakeDom, "maskSecrets").mockRejectedValue(new Error("CDP dead"));
      const shot = await fakeDom.captureScreenshotWithHiddenFallback();
      expect(shot).toBeNull();

      // userRequests gates captureSavableLoginForEntry strictly to sign-in and omits previewShot on sign-in
      let latestPending: Array<{ id: string; screenshotDataUrl?: string }> = [];
      const mgr = new UserRequestsManager(
        { incrementCaptchaQueue: () => {}, decrementCaptchaQueue: () => {} } as never,
        (reqs) => {
          latestPending = reqs;
        },
      );
      const clearTypedLogin = vi.fn();
      const getTypedLogin = vi.fn(() => ({
        origin: "https://pay.example",
        username: "alice",
        password: "secret-password",
        at: Date.now() + 1000,
      }));
      const fakeTab = {
        id: "tab-pay",
        workspaceId: "ws-1",
        currentUrl: "https://pay.example/checkout",
        pageControl: { kind: "agent" as const, agentId: "s-1" },
        pauseDriveForUserTakeover: async () => ({ kind: "user" as const, requestId: "r" }),
        resumeDriveAfterUserTakeover: async () => true,
        beginPrivateSignIn: () => true,
        takeOverPrivateSignIn: () => true,
        finishPrivateSignIn: async () => true,
        setWaitingForCaptcha: () => {},
        agentDOM: {
          isPrivateDocumentLocked: () => false,
          captureScreenshotWithHiddenFallback: async () => ({ base64: "AAAA", width: 100, height: 100 }),
          setPrivateDocument: () => {},
          clearTypedLogin,
          getTypedLogin,
        },
      };
      const reqPayment = mgr.requestPage({
        tab: fakeTab as never,
        sessionId: "s-1",
        purpose: "payment",
        reason: "Pay",
      });
      const payId = latestPending[0]!.id;
      const payAns = await mgr.answerWithResult(payId, { action: "return" });
      await reqPayment;
      expect(payAns.savableLogin).toBeUndefined();
      expect(getTypedLogin).not.toHaveBeenCalled();
      expect(clearTypedLogin).toHaveBeenCalled();

      const reqSignIn = mgr.requestPage({
        tab: fakeTab as never,
        sessionId: "s-1",
        purpose: "sign-in",
        reason: "Sign in",
      });
      await Promise.resolve();
      const signInView = latestPending[0]!;
      expect(signInView.screenshotDataUrl).toBeUndefined();
      await mgr.answerWithResult(signInView.id, { action: "cancel" });
      await reqSignIn;
    } finally {
      db.close();
    }
  });

  it("B6: enforces Apache-2.0 §4(b) header, 4-char error redaction, query redaction in page text, and anchored URL hash redaction", () => {
    const redactionSrc = fs.readFileSync(
      path.join(process.cwd(), "electron/main/security/redaction.ts"),
      "utf8",
    );
    expect(redactionSrc).toContain("Modified for Vizzard Browser");
    expect(redactionSrc).toContain("See NOTICE.");

    // Ordering regression: 4-char secret colliding with query param name must NOT leak value
    const authParamRedacted = redactSecretText(
      "https://example.com/?auth=SUPER_REAL_PASSWORD_123",
      ["auth"],
    );
    expect(authParamRedacted).not.toContain("SUPER_REAL_PASSWORD_123");
    expect(authParamRedacted).not.toContain("auth");

    // Short 4-7 char secret MUST be redacted in tool errors AND survive 4,100+ repeated matches without DoS throw
    const errRedactor = createErrorRedactor(["839201", "pw42", "aaaa"]);
    const errOut = errRedactor("OTP 839201 rejected; pin pw42 invalid");
    expect(errOut).not.toContain("839201");
    expect(errOut).not.toContain("pw42");
    expect(() => errRedactor("aaaa".repeat(1200))).not.toThrow();

    // Plain page text redacts query tokens while keeping benign `state=active` text
    const safeText = redactBrowserText(
      "Visit https://app.example/cb?access_token=leak_tok_123&tab=ok benign=state=active",
      [],
    );
    expect(safeText).not.toContain("leak_tok_123");
    expect(safeText).toContain("tab=ok");
    expect(safeText).toContain("benign=state=active");

    // Anchored URL hash regex keeps benign fragments like #monkey=1 / #hotkey=x while redacting tokens & SPA/encoded forms
    expect(redactBrowserUrl("https://docs.example/page#monkey=1", [])).toBe("https://docs.example/page#monkey=1");
    expect(redactBrowserUrl("https://docs.example/page#hotkey=x", [])).toBe("https://docs.example/page#hotkey=x");
    const redactedHash = redactBrowserUrl("https://docs.example/cb#section=1&access_token=secret99", []);
    expect(redactedHash).not.toContain("secret99");
    expect(redactBrowserUrl("https://docs.example/#token%3Dencsec", [])).not.toContain("encsec");
    expect(redactBrowserUrl("https://docs.example/#!token=bangsec", [])).not.toContain("bangsec");
    expect(redactBrowserUrl("https://docs.example/#/reset;token=semisec", [])).not.toContain("semisec");
    // Nested URL query param secret must be scrubbed even when queryChanged triggers re-encoding
    const nested = redactBrowserUrl("https://example.com/?token=s1&next=https://other.test/?secret=s2", []);
    expect(nested).not.toContain("s1");
    expect(nested).not.toContain("s2");
    expect(redactBrowserUrl("https://docs.example/#token%253Ddblenc", [])).not.toContain("dblenc");
    const deepNested = "https://a.test/?next=" + encodeURIComponent("https://b.test/?next=" + encodeURIComponent("https://c.test/?next=" + encodeURIComponent("https://d.test/?next=https://e.test/?token=deepsec")));
    expect(redactBrowserUrl(deepNested, [])).not.toContain("deepsec");
    // Saturation test: >4096 structural matches before a known literal secret must fail closed, never leak
    const padded = "Bearer tok123456 ".repeat(4200) + "MY_REAL_SECRET_999";
    expect(redactSecretText(padded, ["MY_REAL_SECRET_999"])).not.toContain("MY_REAL_SECRET_999");
  });
});
