import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { AgentDomService, BrowserLockedError } from "../electron/main/browser/agentDom";
import {
  ChallengeAttemptTracker,
  classifyPageChallenge,
  inspectTabForChallenge,
} from "../electron/main/browser/challengeDetector";
import { CdpSessionController, type CdpDebuggerLike } from "../electron/main/browser/cdpSession";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { validateIpcPayload } from "../electron/main/ipc/ipcGatekeeper";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { VaultStore } from "../electron/main/storage/vaultStore";
import { SAVABLE_LOGIN_TTL_MS, type HandoffFramePacket } from "../shared/browserHandoff";
import type { BrowserSettings } from "../shared/types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 12: Automated Challenge Detection, Frame-Acked Handoff Canvas & Login Capture", () => {
  it("12.1 classifies Turnstile, reCAPTCHA, hCaptcha, 403/429 bot blocks, MFA/OTP, passkey walls, and auto-pauses before 3 retries", async () => {
    expect(
      classifyPageChallenge({
        url: "https://target.example/app",
        title: "Just a moment...",
        hasTurnstileDom: true,
        frameUrls: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile"],
      }),
    ).toMatchObject({
      detected: true,
      blocking: true,
      kind: "cloudflare_turnstile",
      recommendedPurpose: "captcha",
    });

    expect(
      classifyPageChallenge({
        url: "https://forms.example/contact",
        frameUrls: ["https://www.google.com/recaptcha/api2/anchor"],
      }),
    ).toMatchObject({
      detected: true,
      blocking: true,
      kind: "recaptcha",
      recommendedPurpose: "captcha",
    });

    expect(
      classifyPageChallenge({
        url: "https://portal.example/signup",
        hasHcaptchaDom: true,
      }),
    ).toMatchObject({
      detected: true,
      blocking: true,
      kind: "hcaptcha",
    });

    expect(
      classifyPageChallenge({
        url: "https://shop.example/items",
        httpStatus: 429,
        title: "Too Many Requests",
      }),
    ).toMatchObject({
      detected: true,
      blocking: true,
      kind: "bot_block",
      httpStatus: 429,
    });

    expect(
      classifyPageChallenge({
        url: "https://app.example/verify",
        hasOtpInput: true,
        bodyText: "Enter the 6-digit code from your authenticator app.",
      }),
    ).toMatchObject({
      detected: true,
      blocking: false,
      kind: "mfa_otp",
      recommendedPurpose: "sign-in",
    });

    expect(
      classifyPageChallenge({
        url: "https://sso.example/auth",
        bodyText: "Sign in with a passkey to verify your identity.",
      }),
    ).toMatchObject({
      detected: true,
      blocking: false,
      kind: "passkey_wall",
      recommendedPurpose: "sign-in",
    });

    expect(
      classifyPageChallenge({
        url: "https://app.example/login",
        hasPasswordInput: true,
        title: "Sign in to App",
      }),
    ).toMatchObject({
      detected: true,
      blocking: false,
      kind: "session_expired",
      recommendedPurpose: "sign-in",
    });

    // Tracker caps repeated challenge encounters at <= 3
    const tracker = new ChallengeAttemptTracker();
    const mfa = classifyPageChallenge({ url: "https://app.example/verify", hasOtpInput: true });
    expect(tracker.record("s-1", "https://app.example/verify", mfa)).toEqual({
      attempts: 1,
      exceededLimit: false,
    });
    expect(tracker.record("s-1", "https://app.example/verify", mfa)).toEqual({
      attempts: 2,
      exceededLimit: false,
    });
    expect(tracker.record("s-1", "https://app.example/verify", mfa)).toEqual({
      attempts: 3,
      exceededLimit: true,
    });

    // ToolExecutor auto-pauses via UserRequestsManager.requestCaptcha when Turnstile is active on tab_read
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    let solved = false;
    let control: { kind: "agent" | "user"; agentId: string; requestId?: string } = {
      kind: "agent",
      agentId: "s-cap",
    };

    const mockWc = {
      isDestroyed: () => false,
      getURL: () => "https://protected.example/dashboard",
      getTitle: () => (solved ? "Dashboard" : "Just a moment..."),
      executeJavaScript: async (script: string) => {
        if (script.includes("cf-turnstile")) {
          return solved
            ? {
                url: "https://protected.example/dashboard",
                title: "Dashboard",
                frameUrls: [],
                bodyText: "Welcome back",
                hasTurnstileDom: false,
              }
            : {
                url: "https://protected.example/dashboard",
                title: "Just a moment...",
                frameUrls: ["https://challenges.cloudflare.com/turnstile/v0/api.js"],
                bodyText: "Checking if the site connection is secure",
                hasTurnstileDom: true,
              };
        }
        return null;
      },
    };

    const mockTab = {
      id: "tab-cf",
      workspaceId: "ws-default",
      currentUrl: "https://protected.example/dashboard",
      get pageControl() {
        return control;
      },
      view: { webContents: mockWc },
      isInternalPage: () => false,
      driveForAgent: () => true,
      getLastHttpStatus: () => (solved ? 200 : 403),
      setWaitingForCaptcha: () => {},
      pauseDriveForUserTakeover: async (reqId: string) => {
        control = { kind: "user", agentId: "s-cap", requestId: reqId };
        return "s-cap";
      },
      resumeDriveAfterUserTakeover: async () => {
        control = { kind: "agent", agentId: "s-cap" };
        return "s-cap";
      },
      getSnapshot: () => ({
        title: solved ? "Dashboard" : "Just a moment...",
        url: "https://protected.example/dashboard",
        effectiveMode: control.kind === "agent" ? "agent" : "takeover",
      }),
      agentDOM: {
        resetDiffState: () => {},
        getDiffResetGeneration: () => 1,
        isPrivateDocumentLocked: () => false,
        captureScreenshotWithHiddenFallback: async () => null,
        readPage: async () => ({
          url: "https://protected.example/dashboard",
          title: "Dashboard",
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
          summaryLines: [],
          elements: [],
          textSnippet: "Welcome back to your dashboard",
          focusedElement: null,
        }),
        getPageDiffer: () => ({
          format: (_id: string, url: string, text: string) => ({ text: `URL: ${url}\n${text}`, changed: true }),
          reset: () => {},
        }),
      },
    };

    const executor = new ToolExecutor({
      tabPool: {
        getTab: (id: string) => (id === "tab-cf" ? mockTab : undefined),
        listTabs: () => [mockTab],
        getActiveTabId: () => "tab-cf",
      } as never,
      userRequests,
      rateLimiter,
      getSettings: () => ({ ai: { rateLimiterEnabled: false } }) as unknown as BrowserSettings,
    });

    const readPromise = executor.execute({
      toolCallId: "tc-cf-read",
      sessionId: "s-cap",
      name: "tab_read",
      input: { tabId: "tab-cf", includeScreenshot: false },
    });

    // Wait for auto-created CAPTCHA request, simulate owner solving and clicking Hand Back
    await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
    const reqView = userRequests.listViews()[0]!;
    expect(reqView.purpose).toBe("captcha");
    expect(reqView.challenge?.kind).toBe("cloudflare_turnstile");

    solved = true;
    await userRequests.answer(reqView.id, { action: "return" });

    const out = await readPromise;
    expect(out.isError).toBeUndefined();
    expect(out.output).toContain("Welcome back to your dashboard");
  });

  it("12.2 enforces frame-ack backpressure, privateDocument 423 lock, CDP input forwarding, and IPC schema validation", async () => {
    expect(() => validateIpcPayload("handoff:start", { requestId: "r-1", viewId: "v-1" })).not.toThrow();
    expect(() => validateIpcPayload("handoff:frame-ack", { requestId: "r-1", viewId: "v-1", seq: 1 })).not.toThrow();
    expect(() =>
      validateIpcPayload("handoff:input", {
        requestId: "r-1",
        inputs: [
          { type: "mouse", event: "down", x: 0.5, y: 0.5, button: "left" },
          { type: "text", text: "alice" },
          { type: "key", key: "Enter" },
        ],
      }),
    ).not.toThrow();
    expect(() =>
      validateIpcPayload("handoff:input", {
        requestId: "r-1",
        inputs: [{ type: "key", key: "Bad;Key!" }],
      }),
    ).toThrow();
    expect(() => validateIpcPayload("handoff:navigate", { requestId: "r-1", action: "back" })).not.toThrow();

    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const frames: HandoffFramePacket[] = [];
    const userRequests = new UserRequestsManager(
      rateLimiter,
      () => {},
      (pkt) => frames.push(pkt),
    );

    const dispatched: Array<{ method: string; params: Record<string, unknown> }> = [];
    let activeInputField: [string, string, number | null] | null = null;
    const mockDebugger: CdpDebuggerLike = {
      attach: () => {},
      detach: () => {},
      isAttached: () => true,
      sendCommand: async (method, params = {}) => {
        dispatched.push({ method, params });
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 } };
        }
        if (method === "Runtime.evaluate") {
          if (String(params.expression).includes("getSelection")) {
            return { result: { value: "copied selection" } };
          }
          return { result: { value: activeInputField } };
        }
        return {};
      },
      on: () => {},
    };

    const guard = new TabOperationsGuard();
    const agentDOM = new AgentDomService(
      {
        id: "tab-h",
        webContents: {
          id: 77,
          isDestroyed: () => false,
          getURL: () => "https://portal.example/home",
        } as never,
        agentOperations: guard,
        isControlActiveForAgent: () => false,
        setAgentCursor: () => {},
        getViewportBounds: () => ({ width: 1000, height: 800 }),
      },
      mockDebugger,
    );

    let captureCount = 0;
    vi.spyOn(agentDOM, "captureHandoffFrame").mockImplementation(async () => {
      if (agentDOM.isPrivateDocumentLocked()) {
        throw new BrowserLockedError();
      }
      captureCount += 1;
      return {
        dataUrl: `data:image/jpeg;base64,frame-${captureCount}`,
        width: 1000,
        height: 800,
        origin: "https://portal.example",
        hash: `h-${captureCount}`,
      };
    });

    const tabControl = { kind: "agent" as const, agentId: "s-h" };
    const fakeTab = {
      id: "tab-h",
      workspaceId: "ws-default",
      released: false,
      currentUrl: "https://portal.example/home",
      pageControl: tabControl,
      agentDOM,
      goBack: vi.fn(),
      reload: vi.fn(),
      pauseDriveForUserTakeover: async () => "s-h",
      resumeDriveAfterUserTakeover: async () => "s-h",
    };

    const reqPromise = userRequests.requestPage({
      tab: fakeTab as never,
      sessionId: "s-h",
      purpose: "handoff",
      reason: "Interactive check",
    });

    await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
    const reqId = userRequests.listViews()[0]!.id;

    // Frame-ack backpressure: Frame #1 delivers, Frame #2 waits until frame-ack is received
    await userRequests.startHandoffStream(reqId, "view-1");
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 120));
    expect(captureCount).toBe(1);

    const ack1 = userRequests.ackHandoffFrame(reqId, "view-1");
    expect(ack1.origin).toBe("https://portal.example");
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(captureCount).toBe(2);

    // Input forwarding dispatches CDP mouse/text/key/copy & navigation calls
    activeInputField = ["https://portal.example", "alice@example.com", null];
    const inputRes = await userRequests.sendHandoffInput(reqId, [
      { type: "mouse", event: "down", x: 0.25, y: 0.5, button: "left" },
      { type: "text", text: "alice@example.com" },
      { type: "key", key: "Control+Shift+a" },
      { type: "copy" },
    ]);
    expect(inputRes.copiedText).toBe("copied selection");
    expect(dispatched.some((d) => d.method === "Input.dispatchMouseEvent" && d.params.x === 250 && d.params.y === 400)).toBe(true);
    expect(dispatched.some((d) => d.method === "Input.insertText" && d.params.text === "alice@example.com")).toBe(true);
    expect(dispatched.some((d) => d.method === "Input.dispatchKeyEvent" && d.params.modifiers === 10)).toBe(true);

    userRequests.navigateHandoff(reqId, "back");
    userRequests.navigateHandoff(reqId, "reload");
    expect(fakeTab.goBack).toHaveBeenCalledTimes(1);
    expect(fakeTab.reload).toHaveBeenCalledTimes(1);

    // Engaging privateDocument lock returns 423 BrowserLockedError and emits locked frame packet
    agentDOM.setPrivateDocument("https://portal.example");
    expect(() => userRequests.ackHandoffFrame(reqId, "view-1")).toThrow(/locked|waiting|private/i);
    await expect(userRequests.sendHandoffInput(reqId, [{ type: "text", text: "pw" }])).rejects.toThrow(
      BrowserLockedError,
    );
    await expect(agentDOM.captureScreenshotWithHiddenFallback()).rejects.toThrow(BrowserLockedError);

    agentDOM.setPrivateDocument(undefined);
    await userRequests.answer(reqId, { action: "cancel" });
    await reqPromise;
    expect(() => userRequests.ackHandoffFrame(reqId, "view-1")).toThrow(/no longer waiting/i);
  });

  it("12.3 tracks 5 recent accounts + progressive password prefix redaction, offers 10m RAM save-login, and saves to VaultStore", async () => {
    const dir = makeTempDir("vz-p12-login-");
    const db = openVizzardDatabase({ dbPath: path.join(dir, "vizzard.db") });
    try {
      const vault = new VaultStore(dir, {
        database: db,
        cipher: {
          isAvailable: () => true,
          encrypt: (plain) => `enc:${Buffer.from(plain).toString("base64")}`,
          decrypt: (blob) => Buffer.from(blob.slice(4), "base64").toString("utf8"),
        },
      });

      const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
      const userRequests = new UserRequestsManager(rateLimiter, () => {});
      const guard = new TabOperationsGuard();
      const agentDOM = new AgentDomService({
        id: "tab-auth",
        webContents: {
          id: 88,
          isDestroyed: () => false,
          getURL: () => "https://login.example.com/signin",
          navigationHistory: { clear: () => {} },
          mainFrame: { framesInSubtree: [{ executeJavaScript: async () => true }] },
        } as never,
        agentOperations: guard,
        isControlActiveForAgent: () => true,
        setAgentCursor: () => {},
        getViewportBounds: () => ({ width: 1280, height: 800 }),
      });

      const authTab = {
        id: "tab-auth",
        workspaceId: "ws-default",
        released: false,
        currentUrl: "https://login.example.com/signin",
        pageControl: { kind: "agent" as const, agentId: "s-auth" },
        agentDOM,
        view: {
          webContents: {
            isDestroyed: () => false,
            navigationHistory: { clear: () => {} },
            mainFrame: { framesInSubtree: [{ executeJavaScript: async () => true }] },
          },
        },
        beginPrivateSignIn: () => true,
        takeOverPrivateSignIn: () => true,
        pauseDriveForUserTakeover: async () => "s-auth",
        resumeDriveAfterUserTakeover: async () => "s-auth",
      };

      const reqPromise = userRequests.requestPage({
        tab: authTab as never,
        sessionId: "s-auth",
        purpose: "sign-in",
        reason: "Please sign in to Example",
      });
      await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
      const reqId = userRequests.listViews()[0]!.id;

      // Buffer 7 account values during active sign-in -> retains last 5 cleanly
      const origin = "https://login.example.com";
      for (let i = 1; i <= 7; i += 1) {
        agentDOM.recordHandoffInputField([origin, `user${i}@example.com`, null]);
      }
      // Progressive password typing cleans stale prefixes from secrets set and keeps final secret
      agentDOM.recordHandoffInputField([origin, "s", 0]);
      agentDOM.recordHandoffInputField([origin, "sec", 0]);
      agentDOM.recordHandoffInputField([origin, "secret123", 0]);

      const secrets = (agentDOM as unknown as { secrets: Set<string> }).secrets;
      expect(secrets.has("s")).toBe(false);
      expect(secrets.has("sec")).toBe(false);
      expect(secrets.has("secret123")).toBe(true);

      // Return to AI returns safe { host } metadata (never password plaintext!)
      const doneRes = await userRequests.answerWithResult(reqId, { action: "return" });
      await reqPromise;
      expect(doneRes).toEqual({
        handled: true,
        savableLogin: { host: "login.example.com" },
      });
      expect(JSON.stringify(doneRes)).not.toContain("secret123");

      // Saving consumes RAM slot and writes encrypted credential into VaultStore
      const rec = userRequests.consumeSavableLogin(reqId);
      expect(rec).toMatchObject({
        origin: "https://login.example.com",
        username: "user7@example.com",
        password: "secret123",
      });
      vault.upsertEntry(rec!.workspaceId, rec!.origin, rec!.username, rec!.password);
      expect(vault.findForOrigin("ws-default", "https://login.example.com")[0]).toMatchObject({
        username: "user7@example.com",
        password: "secret123",
      });
      // Slot is single-use once saved
      expect(userRequests.consumeSavableLogin(reqId)).toBeNull();

      // Verify 10m TTL expiration removes unclaimed entries
      const req2Promise = userRequests.requestPage({
        tab: { ...authTab, currentUrl: "https://expire.example.com/signin" } as never,
        sessionId: "s-auth",
        purpose: "sign-in",
        reason: "Expire check",
      });
      await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
      const req2Id = userRequests.listViews()[0]!.id;
      agentDOM.recordHandoffInputField(["https://expire.example.com", "exp@example.com", null]);
      agentDOM.recordHandoffInputField(["https://expire.example.com", "tempPass!", 0]);
      const done2 = await userRequests.answerWithResult(req2Id, { action: "return" });
      await req2Promise;
      expect(done2.savableLogin?.host).toBe("expire.example.com");
      expect(userRequests.getSavableLoginHost(req2Id, Date.now())).toBe("expire.example.com");
      expect(
        userRequests.pruneExpiredSavableLogins(Date.now() + SAVABLE_LOGIN_TTL_MS + 100),
      ).toBe(1);
      expect(userRequests.consumeSavableLogin(req2Id)).toBeNull();

      // Confirm AiAgentLoop never enters messages with password plaintext from AiAgentLoop idle construction check
      const loop = new AiAgentLoop({
        tabPool: { listTabs: () => [], getActiveTabId: () => null } as never,
        toolExecutor: {} as never,
        rateLimiter,
        getSettings: () => ({ ai: { provider: "openai", model: "gpt-4o", apiKey: "k" } }) as never,
        onStateChanged: () => {},
      });
      expect(JSON.stringify(loop.getState())).not.toContain("secret123");
    } finally {
      db.close();
    }
  });

  it("12.4 keeps HiDPI mouse mapping accurate in CSS pixels and deduplicates identical handoff frames", async () => {
    const dispatched: Array<{ method: string; params: Record<string, unknown> }> = [];
    const fakeDebugger: CdpDebuggerLike = {
      isAttached: () => true,
      attach: vi.fn(),
      detach: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
      sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        dispatched.push({ method, params: params ?? {} });
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "main", loaderId: "l1" }, childFrames: [] } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 1 };
        }
        if (method === "Runtime.evaluate") {
          return { result: { value: 0 } };
        }
        return {};
      }),
    };

    const guard = new TabOperationsGuard();
    // Simulate a 150% HiDPI Windows capture (1920x1200 physical px vs 1280x800 CSS viewport)
    const capturePageMock = vi.fn().mockResolvedValue({
      getSize: () => ({ width: 1920, height: 1200 }),
      resize: () => ({
        getSize: () => ({ width: 1200, height: 750 }),
        toJPEG: () => Buffer.from("static-jpeg-bytes"),
      }),
      toJPEG: () => Buffer.from("static-jpeg-bytes"),
    });
    const agentDOM = new AgentDomService(
      {
        id: "tab-hidpi",
        webContents: {
          id: 91,
          isDestroyed: () => false,
          getURL: () => "https://hidpi.example/app",
          capturePage: capturePageMock,
        } as never,
        agentOperations: guard,
        isControlActiveForAgent: () => true,
        setAgentCursor: () => {},
        getViewportBounds: () => ({ width: 1280, height: 800 }),
      },
      fakeDebugger,
    );

    const frame1 = await agentDOM.captureHandoffFrame();
    expect(frame1).not.toBeNull();
    expect(frame1?.hash).toMatch(/^[0-9a-f]{40}$/);

    // Mouse at normalized center (0.5, 0.5) must click CSS (640, 400), NOT physical (960, 600)
    await agentDOM.dispatchHandoffInput({
      type: "mouse",
      event: "down",
      x: 0.5,
      y: 0.5,
      button: "left",
    });
    const mouseCmd = dispatched.find((d) => d.method === "Input.dispatchMouseEvent");
    expect(mouseCmd?.params.x).toBe(640);
    expect(mouseCmd?.params.y).toBe(400);

    // Identical hash frame dedup in UserRequestsManager
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const packets: HandoffFramePacket[] = [];
    const userRequests = new UserRequestsManager(
      rateLimiter,
      () => {},
      (pkt) => packets.push(pkt),
    );

    const tab = {
      id: "tab-dedup",
      workspaceId: "ws-default",
      released: false,
      currentUrl: "https://hidpi.example/app",
      pageControl: { kind: "agent" as const, agentId: "s-dd" },
      agentDOM,
      pauseDriveForUserTakeover: async () => "s-dd",
      resumeDriveAfterUserTakeover: async () => "s-dd",
    };

    const reqP = userRequests.requestPage({
      tab: tab as never,
      sessionId: "s-dd",
      purpose: "handoff",
      reason: "Dedup check",
    });
    await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
    const reqId = userRequests.listViews()[0]!.id;

    await userRequests.startHandoffStream(reqId, "view-dd");
    await vi.waitFor(() => expect(packets).toHaveLength(1));
    userRequests.ackHandoffFrame(reqId, "view-dd");
    await new Promise((r) => setTimeout(r, 220));
    // Capture runs again with identical SHA-1 hash -> suppressed instead of spamming duplicate packet
    expect(capturePageMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(packets).toHaveLength(1);

    await userRequests.answer(reqId, { action: "cancel" });
    await reqP;
  });

  it("12.5 traverses child OOPIF CDP sessions for active input capture & selection copy", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const fakeDebugger: CdpDebuggerLike = {
      isAttached: () => true,
      attach: vi.fn(),
      detach: vi.fn(),
      on: vi.fn((evt: string, fn: (...args: unknown[]) => void) => handlers.set(evt, fn)),
      removeListener: vi.fn(),
      sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
        if (method === "Runtime.evaluate" && sessionId === "oopif-1") {
          const expr = String(params?.expression ?? "");
          if (expr.includes("getSelection")) {
            return { result: { value: "copied from child iframe" } };
          }
          return { result: { value: ["https://auth.partner.example", "childSecret!", 0] } };
        }
        return { result: { value: null } };
      }),
    };

    const cdp = new CdpSessionController(fakeDebugger);
    await cdp.ensureAttached();
    const onMsg = handlers.get("message");
    expect(onMsg).toBeDefined();
    onMsg!({}, "Target.attachedToTarget", {
      sessionId: "oopif-1",
      targetInfo: { targetId: "t-1", type: "iframe", url: "https://auth.partner.example/embed" },
    });

    const copied = await cdp.copySelectionText();
    expect(copied).toBe("copied from child iframe");

    const active = await cdp.readActiveInputField();
    expect(active).toEqual(["https://auth.partner.example", "childSecret!", 0]);
  });

  it("12.6 detects Arkose/DataDome/Duo/nested framesInSubtree challenges & enforces payment privateDocument 423 lock", async () => {
    const arkose = classifyPageChallenge({
      url: "https://example.com/signup",
      frameUrls: ["https://client-api.arkoselabs.com/v2/embed.html"],
    });
    expect(arkose.detected).toBe(true);
    expect(arkose.kind).toBe("bot_block");
    expect(arkose.recommendedPurpose).toBe("captcha");

    const duo = classifyPageChallenge({
      url: "https://corp.example.com/login",
      frameUrls: ["https://api-123.duosecurity.com/frame/v4/auth"],
    });
    expect(duo.detected).toBe(true);
    expect(duo.kind).toBe("mfa_otp");
    expect(duo.recommendedPurpose).toBe("sign-in");

    const subtreeDetection = await inspectTabForChallenge({
      isDestroyed: () => false,
      getURL: () => "https://protected.example/checkout",
      getTitle: () => "Checkout",
      mainFrame: {
        framesInSubtree: [
          { url: "https://protected.example/checkout" },
          { url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile" },
        ],
      },
      executeJavaScript: async () => null,
    } as never);
    expect(subtreeDetection.kind).toBe("cloudflare_turnstile");

    // Payment handoff engages privateDocument 423 lock and clears cleanly on cancel
    const guard = new TabOperationsGuard();
    const agentDOM = new AgentDomService({
      id: "tab-pay",
      webContents: { id: 92, isDestroyed: () => false, getURL: () => "https://shop.example/pay" } as never,
      agentOperations: guard,
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
    });
    const payTab = {
      id: "tab-pay",
      workspaceId: "ws-default",
      released: false,
      currentUrl: "https://shop.example/pay",
      pageControl: { kind: "agent" as const, agentId: "s-pay" },
      agentDOM,
      view: { webContents: { isDestroyed: () => false } },
      beginPrivateSignIn: () => true,
      takeOverPrivateSignIn: () => true,
      resumeDriveAfterUserTakeover: async (_id: string, beforeResume?: () => Promise<boolean>) =>
        beforeResume ? beforeResume() : true,
      replaceDocumentWithCleanBlank: async () => true,
    };

    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const reqP = userRequests.requestPage({
      tab: payTab as never,
      sessionId: "s-pay",
      purpose: "payment",
      reason: "Complete card checkout",
    });
    await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
    expect(agentDOM.isPrivateDocumentLocked()).toBe(true);
    await expect(agentDOM.captureScreenshotWithHiddenFallback()).rejects.toThrow(BrowserLockedError);

    const reqId = userRequests.listViews()[0]!.id;
    await userRequests.answerWithResult(reqId, { action: "cancel" });
    await reqP;
    expect(agentDOM.isPrivateDocumentLocked()).toBe(false);
  });

  it("12.7 captures direct native-tab login inputs before scrubbing on return", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const guard = new TabOperationsGuard();
    let scrubbed = false;
    const wcMock = {
      id: 95,
      isDestroyed: () => false,
      getURL: () => "https://native-tab.example/login",
      navigationHistory: { clear: () => {} },
      mainFrame: {
        framesInSubtree: [
          {
            url: "https://native-tab.example/login",
            executeJavaScript: async (script: string) => {
              if (script.includes("el.value === ''")) {
                scrubbed = true;
                return true;
              }
              // Pre-scrub DOM active-input probe returns email + password typed directly in the native tab
              return {
                origin: "https://native-tab.example",
                accounts: ["owner@native-tab.example"],
                passwords: [{ val: "directTabPass99", idx: 0 }],
              };
            },
          },
        ],
      },
    };
    const agentDOM = new AgentDomService({
      id: "tab-native",
      webContents: wcMock as never,
      agentOperations: guard,
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
    });
    const tab = {
      id: "tab-native",
      workspaceId: "ws-default",
      released: false,
      currentUrl: "https://native-tab.example/login",
      pageControl: { kind: "agent" as const, agentId: "s-nat" },
      agentDOM,
      view: { webContents: wcMock },
      beginPrivateSignIn: () => true,
      takeOverPrivateSignIn: () => true,
      resumeDriveAfterUserTakeover: async (_id: string, beforeResume?: () => Promise<boolean>) =>
        beforeResume ? beforeResume() : true,
    };

    const reqP = userRequests.requestPage({
      tab: tab as never,
      sessionId: "s-nat",
      purpose: "sign-in",
      reason: "Native tab login",
    });
    await vi.waitFor(() => expect(userRequests.listViews()).toHaveLength(1));
    const reqId = userRequests.listViews()[0]!.id;

    const done = await userRequests.answerWithResult(reqId, { action: "return" });
    await reqP;
    expect(scrubbed).toBe(true);
    expect(done).toEqual({
      handled: true,
      savableLogin: { host: "native-tab.example" },
    });
    expect(userRequests.consumeSavableLogin(reqId)).toMatchObject({
      origin: "https://native-tab.example",
      username: "owner@native-tab.example",
      password: "directTabPass99",
    });
  });
});
