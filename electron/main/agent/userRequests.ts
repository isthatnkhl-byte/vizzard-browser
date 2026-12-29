import crypto from "node:crypto";
import {
  SAVABLE_LOGIN_TTL_MS,
  type BrowserHandoffInput,
  type ChallengeDetectionResult,
  type HandoffFramePacket,
  type SavableLoginSummary,
} from "../../../shared/browserHandoff";
import type {
  QuestionItem,
  UserRequestAnswer,
  UserRequestPurpose,
  UserRequestStage,
  UserRequestView,
} from "../../../shared/types";
import { BrowserLockedError, type HandoffTypedLogin } from "../browser/agentDom";
import type { TabRuntime } from "../browser/tabManager";
import type { AgentRateLimiter } from "./rateLimiter";

// Cross-shadow-root password & OTP DOM scrubber for UserRequests handoff hygiene
const PASSWORD_OTP_SCRUB_SCRIPT = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (!r || !r.querySelectorAll) continue;
    for (const el of r.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  const areaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (!setter) return false;
  const sensitive = roots.flatMap((r) =>
    Array.from(r.querySelectorAll('input,textarea,[contenteditable]')).filter((el) => {
      if (el.isContentEditable) {
        const meta = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
        return /(?:^|[^a-z0-9])(?:otp|totp|cvv|cvc|passcode|password|passwd|pin|secret|token|card_?number)(?:$|[^a-z0-9])/.test(meta);
      }
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (el.tagName === 'INPUT' && t === 'password') return true;
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (/(?:password|one-time-code|cc-)/.test(ac)) return true;
      const meta = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      return /(?:^|[^a-z0-9])(?:otp|totp|cvv|cvc|passcode|password|passwd|pin|card_?number|secret|token)(?:$|[^a-z0-9])/.test(meta);
    })
  );
  for (const el of sensitive) {
    if (el.tagName === 'INPUT') setter.call(el, '');
    else if (el.tagName === 'TEXTAREA' && areaSetter) areaSetter.call(el, '');
    else if (el.isContentEditable) el.textContent = '';
  }
  return sensitive.every((el) => el.isContentEditable ? el.textContent === '' : el.value === '');
})()`;

function isSavableLoginOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol === "https:") return true;
    const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  } catch {
    return false;
  }
}

export interface SavableLoginRecord extends HandoffTypedLogin {
  requestId: string;
  workspaceId: string;
  expiresAt: number;
  timer?: NodeJS.Timeout;
}

interface PendingPageEntry {
  kind: "page";
  tab: TabRuntime;
  view: UserRequestView;
  resolve: (outcome: { status: string; reason?: string }) => void;
  capturingReturn?: boolean;
  finishingTask?: Promise<boolean>;
}

interface PendingQuestionEntry {
  kind: "question";
  attachedTab?: TabRuntime;
  takeoverId?: string;
  view: UserRequestView;
  resolve: (outcome: { status: string; reply?: string | string[] }) => void;
  finishingTask?: Promise<boolean>;
}

interface PendingCaptchaEntry {
  kind: "captcha";
  tab: TabRuntime;
  view: UserRequestView;
  resolve: (outcome: "confirmed" | "skipped") => void;
  finishingTask?: Promise<boolean>;
}

type PendingEntry = PendingPageEntry | PendingQuestionEntry | PendingCaptchaEntry;

interface HandoffViewStream {
  requestId: string;
  viewId: string;
  seq: number;
  closed: boolean;
  abortController: AbortController;
  lastOrigin?: string;
  lastHash?: string;
  lastEmittedAt?: number;
  lastAckResolve?: () => void;
}

/**
 * Vizzard `UserRequests`:
 * Coordinates human takeovers (`handoff`), isolated private `sign-in` / `payment`
 * flows, CAPTCHA verification pauses, blocking question cards, frame-acked live
 * interactive canvas streaming, and ephemeral 10m RAM typed-login capture.
 */
export class UserRequestsManager {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly handoffStreams = new Map<string, HandoffViewStream>();
  private readonly savableLogins = new Map<string, SavableLoginRecord>();
  private readonly rateLimiter: AgentRateLimiter;
  private readonly onChanged: (requests: UserRequestView[]) => void;
  private onHandoffFrame?: (packet: HandoffFramePacket) => void;

  constructor(
    rateLimiter: AgentRateLimiter,
    onChanged: (requests: UserRequestView[]) => void,
    onHandoffFrame?: (packet: HandoffFramePacket) => void,
  ) {
    this.rateLimiter = rateLimiter;
    this.onChanged = onChanged;
    this.onHandoffFrame = onHandoffFrame;
  }

  setHandoffFramePublisher(publisher: (packet: HandoffFramePacket) => void): void {
    this.onHandoffFrame = publisher;
  }

  listViews(): UserRequestView[] {
    return [...this.pending.values()].map((e) => e.view);
  }

  hasPendingForTab(tabId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.view.pageId === tabId) return true;
    }
    return false;
  }

  async requestPage(opts: {
    tab: TabRuntime;
    sessionId: string;
    toolCallId?: string;
    purpose: Extract<UserRequestPurpose, "handoff" | "sign-in" | "payment">;
    reason: string;
    challenge?: ChallengeDetectionResult;
    signal?: AbortSignal;
  }): Promise<{ status: string; reason?: string }> {
    const { tab, sessionId, purpose, reason, signal } = opts;
    if (signal?.aborted) return { status: "cancelled" };
    if (this.hasPendingForTab(tab.id)) {
      throw new Error("This page already has a pending request.");
    }
    if (tab.pageControl.kind !== "agent") {
      throw new Error("Request control of an agent-controlled page only.");
    }

    let origin = "";
    try {
      origin = new URL(tab.currentUrl).origin;
    } catch {
      origin = "";
    }
    if ((purpose === "sign-in" || purpose === "payment") && !origin.startsWith("https://")) {
      throw new Error(`Private ${purpose} requires an HTTPS page.`);
    }

    const requestId = crypto.randomUUID();
    const previewShot =
      tab.agentDOM.isPrivateDocumentLocked?.() || purpose === "payment" || purpose === "sign-in"
        ? null
        : await tab.agentDOM.captureScreenshotWithHiddenFallback(signal).catch(() => null);
    const transitioned =
      purpose === "handoff"
        ? (await tab.pauseDriveForUserTakeover(requestId)) !== null
        : tab.beginPrivateSignIn(requestId);
    if (!transitioned) {
      throw new Error("The page changed control before the request started.");
    }

    const view: UserRequestView = {
      id: requestId,
      sessionId,
      toolCallId: opts.toolCallId,
      pageId: tab.id,
      origin: origin || tab.currentUrl,
      purpose,
      reason,
      stage: { kind: "user" },
      screenshotDataUrl: previewShot ? `data:image/jpeg;base64,${previewShot.base64}` : undefined,
      ...(opts.challenge ? { challenge: opts.challenge } : {}),
      createdAt: Date.now(),
    };

    if (purpose === "payment") {
      tab.agentDOM.setPrivateDocument?.(tab.currentUrl || "payment://locked");
    }
    if (purpose !== "handoff") {
      tab.takeOverPrivateSignIn(requestId);
    }

    return new Promise((resolve) => {
      const entry: PendingPageEntry = {
        kind: "page",
        tab,
        view,
        resolve,
      };
      this.pending.set(requestId, entry);
      this.publish();

      const onAbort = () => {
        void this.finishPage(entry, "cancelled");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async requestQuestion(opts: {
    sessionId: string;
    toolCallId?: string;
    reason: string;
    questions: QuestionItem[];
    attachedTab?: TabRuntime;
    signal?: AbortSignal;
  }): Promise<{ status: string; reply?: string | string[] }> {
    if (opts.signal?.aborted) return { status: "cancelled" };
    const requestId = crypto.randomUUID();
    let takeoverId: string | undefined;

    if (opts.attachedTab && opts.attachedTab.pageControl.kind === "agent") {
      const paused = await opts.attachedTab.pauseDriveForUserTakeover(requestId);
      if (paused) {
        takeoverId = requestId;
      }
    }

    const view: UserRequestView = {
      id: requestId,
      sessionId: opts.sessionId,
      toolCallId: opts.toolCallId,
      pageId: opts.attachedTab?.id,
      purpose: "question",
      reason: opts.reason,
      stage: { kind: "waiting" },
      questions: opts.questions,
      createdAt: Date.now(),
    };

    return new Promise((resolve) => {
      const entry: PendingQuestionEntry = {
        kind: "question",
        attachedTab: opts.attachedTab,
        takeoverId,
        view,
        resolve,
      };
      this.pending.set(requestId, entry);
      this.publish();

      opts.signal?.addEventListener(
        "abort",
        () => {
          void this.finishQuestion(entry, { status: "cancelled" });
        },
        { once: true },
      );
    });
  }

  async requestCaptcha(opts: {
    tab: TabRuntime;
    sessionId: string;
    toolCallId?: string;
    reason?: string;
    challenge?: ChallengeDetectionResult;
    signal?: AbortSignal;
  }): Promise<"confirmed" | "skipped"> {
    if (opts.signal?.aborted) return "skipped";
    const requestId = crypto.randomUUID();
    this.rateLimiter.incrementCaptchaQueue();
    opts.tab.setWaitingForCaptcha(true);
    const previewShot = opts.tab.agentDOM.isPrivateDocumentLocked?.()
      ? null
      : await opts.tab.agentDOM.captureScreenshotWithHiddenFallback(opts.signal).catch(() => null);
    await opts.tab.pauseDriveForUserTakeover(requestId);

    let origin = "";
    try {
      origin = new URL(opts.tab.currentUrl).origin;
    } catch {
      origin = opts.tab.currentUrl;
    }

    const view: UserRequestView = {
      id: requestId,
      sessionId: opts.sessionId,
      toolCallId: opts.toolCallId,
      pageId: opts.tab.id,
      origin,
      purpose: "captcha",
      reason: opts.reason || "Solve the CAPTCHA so Vizzard AI can continue reading this page.",
      stage: { kind: "user" },
      screenshotDataUrl: previewShot ? `data:image/jpeg;base64,${previewShot.base64}` : undefined,
      ...(opts.challenge ? { challenge: opts.challenge } : {}),
      createdAt: Date.now(),
    };

    return new Promise((resolve) => {
      const entry: PendingCaptchaEntry = {
        kind: "captcha",
        tab: opts.tab,
        view,
        resolve: async (outcome) => {
          opts.tab.setWaitingForCaptcha(false);
          this.rateLimiter.decrementCaptchaQueue();
          await opts.tab.resumeDriveAfterUserTakeover(requestId);
          resolve(outcome);
        },
      };
      this.pending.set(requestId, entry);
      this.publish();

      opts.signal?.addEventListener(
        "abort",
        () => {
          if (this.pending.has(requestId)) {
            void this.answer(requestId, { action: "skip" });
          }
        },
        { once: true },
      );
    });
  }

  private getInteractiveEntry(requestId: string): PendingPageEntry | PendingCaptchaEntry | null {
    const entry = this.pending.get(requestId);
    if (!entry || entry.kind === "question") return null;
    if (entry.view.purpose === "payment") return null;
    return entry;
  }

  /**
   * Starts a frame-acked live handoff screenshot stream (`handoff.frame`) for an active request.
   * Waits for explicit `ackHandoffFrame()` after each delivered frame so slow renderers never buffer.
   */
  async startHandoffStream(requestId: string, viewId: string): Promise<{ ok: boolean; error?: string }> {
    const entry = this.getInteractiveEntry(requestId);
    if (!entry) {
      return { ok: false, error: "This browser handoff is no longer open." };
    }
    if (entry.tab.agentDOM.isPrivateDocumentLocked?.()) {
      return { ok: false, error: "Browser observations are paused while a private document is active (423)." };
    }

    this.stopHandoffView(viewId);
    const stream: HandoffViewStream = {
      requestId,
      viewId,
      seq: 0,
      closed: false,
      abortController: new AbortController(),
    };
    this.handoffStreams.set(viewId, stream);

    void (async () => {
      try {
        while (!stream.closed && !stream.abortController.signal.aborted) {
          const current = this.getInteractiveEntry(requestId);
          if (
            !current ||
            current.tab.isReleased?.() === true ||
            current.tab.view?.webContents?.isDestroyed() === true
          ) {
            this.onHandoffFrame?.({
              requestId,
              viewId,
              seq: ++stream.seq,
              dataUrl: "",
              width: 0,
              height: 0,
              closed: true,
            });
            break;
          }
          if (current.tab.agentDOM.isPrivateDocumentLocked?.()) {
            this.onHandoffFrame?.({
              requestId,
              viewId,
              seq: ++stream.seq,
              dataUrl: "",
              width: 0,
              height: 0,
              locked: true,
              error: "Browser observations are paused during private input (423).",
            });
            break;
          }

          let captured: { dataUrl: string; width: number; height: number; origin?: string; hash?: string } | null = null;
          try {
            captured = await current.tab.agentDOM.captureHandoffFrame(stream.abortController.signal);
          } catch (err) {
            if (err instanceof BrowserLockedError) {
              this.onHandoffFrame?.({
                requestId,
                viewId,
                seq: ++stream.seq,
                dataUrl: "",
                width: 0,
                height: 0,
                locked: true,
                error: err.message,
              });
              break;
            }
            captured = null;
          }

          if (stream.closed || stream.abortController.signal.aborted) break;
          if (!captured) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }

          const now = Date.now();
          const unchanged =
            Boolean(captured.hash) &&
            stream.lastHash === captured.hash &&
            stream.lastOrigin === captured.origin &&
            typeof stream.lastEmittedAt === "number" &&
            now - stream.lastEmittedAt < 2_500;
          if (unchanged) {
            await new Promise((r) => setTimeout(r, 95));
            continue;
          }

          stream.lastOrigin = captured.origin;
          stream.lastHash = captured.hash;
          stream.lastEmittedAt = now;
          const ackWaiter = new Promise<void>((resolveAck) => {
            const finish = () => {
              clearTimeout(safetyTimer);
              if (stream.lastAckResolve === finish) {
                stream.lastAckResolve = undefined;
              }
              resolveAck();
            };
            const safetyTimer = setTimeout(finish, 15_000);
            safetyTimer.unref?.();
            stream.lastAckResolve = finish;
          });

          this.onHandoffFrame?.({
            requestId,
            viewId,
            seq: ++stream.seq,
            dataUrl: captured.dataUrl,
            origin: captured.origin,
            width: captured.width,
            height: captured.height,
          });

          await ackWaiter;
          if (stream.closed || stream.abortController.signal.aborted) break;
          await new Promise((r) => setTimeout(r, 65));
        }
      } finally {
        this.stopHandoffView(viewId);
      }
    })();

    return { ok: true };
  }

  stopHandoffStream(requestId: string, viewId: string): { ok: boolean } {
    const existing = this.handoffStreams.get(viewId);
    if (existing && existing.requestId === requestId) {
      this.stopHandoffView(viewId);
    }
    return { ok: true };
  }

  private stopHandoffView(viewId: string): void {
    const stream = this.handoffStreams.get(viewId);
    if (!stream) return;
    stream.closed = true;
    stream.abortController.abort();
    stream.lastAckResolve?.();
    stream.lastAckResolve = undefined;
    this.handoffStreams.delete(viewId);
  }

  private stopHandoffStreamsForRequest(requestId: string): void {
    for (const [viewId, stream] of [...this.handoffStreams.entries()]) {
      if (stream.requestId === requestId) {
        this.stopHandoffView(viewId);
      }
    }
  }

  ackHandoffFrame(
    requestId: string,
    viewId: string,
  ): { ok: true; origin?: string } {
    const stream = this.handoffStreams.get(viewId);
    if (!stream || stream.requestId !== requestId || stream.closed) {
      throw new Error("The browser frame is no longer waiting.");
    }
    const entry = this.getInteractiveEntry(requestId);
    if (!entry) {
      this.stopHandoffView(viewId);
      throw new BrowserLockedError("This browser handoff has already closed.");
    }
    if (entry.tab.agentDOM.isPrivateDocumentLocked?.()) {
      this.stopHandoffView(viewId);
      throw new BrowserLockedError();
    }
    stream.lastAckResolve?.();
    return {
      ok: true,
      ...(stream.lastOrigin ? { origin: stream.lastOrigin } : {}),
    };
  }

  async sendHandoffInput(
    requestId: string,
    inputs: BrowserHandoffInput[],
  ): Promise<{ ok: true; copiedText?: string }> {
    const entry = this.getInteractiveEntry(requestId);
    if (!entry) {
      throw new BrowserLockedError("This browser handoff is no longer open.");
    }
    if (entry.tab.agentDOM.isPrivateDocumentLocked?.()) {
      throw new BrowserLockedError();
    }

    let copiedText: string | undefined;
    for (const input of inputs) {
      if (!this.pending.has(requestId)) {
        throw new BrowserLockedError("This browser handoff closed while sending input.");
      }
      const res = await entry.tab.agentDOM.dispatchHandoffInput(input);
      if (input.type === "copy") {
        copiedText = typeof res === "string" ? res : undefined;
      }
    }
    return {
      ok: true,
      ...(copiedText !== undefined ? { copiedText } : {}),
    };
  }

  navigateHandoff(requestId: string, action: "back" | "reload"): { ok: true } {
    const entry = this.getInteractiveEntry(requestId);
    if (!entry) {
      throw new BrowserLockedError("This browser handoff is no longer open.");
    }
    if (action === "back") {
      entry.tab.goBack();
    } else {
      entry.tab.reload();
    }
    return { ok: true };
  }

  private captureSavableLoginForEntry(entry: PendingPageEntry | PendingCaptchaEntry): SavableLoginSummary | undefined {
    if (entry.kind !== "page" || entry.view.purpose !== "sign-in") {
      entry.tab.agentDOM.clearTypedLogin?.();
      return undefined;
    }
    const login = entry.tab.agentDOM.getTypedLogin?.(entry.view.createdAt);
    if (!login || !login.password || !isSavableLoginOrigin(login.origin)) {
      return undefined;
    }
    const prev = this.savableLogins.get(entry.view.id);
    if (prev?.timer) clearTimeout(prev.timer);

    const timer = setTimeout(() => {
      this.savableLogins.delete(entry.view.id);
    }, SAVABLE_LOGIN_TTL_MS);
    timer.unref?.();

    this.savableLogins.set(entry.view.id, {
      ...login,
      requestId: entry.view.id,
      workspaceId: entry.tab.workspaceId,
      expiresAt: Date.now() + SAVABLE_LOGIN_TTL_MS,
      timer,
    });
    return { host: new URL(login.origin).host };
  }

  consumeSavableLogin(requestId: string, now = Date.now()): SavableLoginRecord | null {
    this.pruneExpiredSavableLogins(now);
    const rec = this.savableLogins.get(requestId);
    if (!rec) return null;
    if (rec.timer) clearTimeout(rec.timer);
    this.savableLogins.delete(requestId);
    return rec;
  }

  getSavableLoginHost(requestId: string, now = Date.now()): string | null {
    this.pruneExpiredSavableLogins(now);
    const rec = this.savableLogins.get(requestId);
    if (!rec) return null;
    try {
      return new URL(rec.origin).host;
    } catch {
      return rec.origin;
    }
  }

  pruneExpiredSavableLogins(now = Date.now()): number {
    let removed = 0;
    for (const [id, rec] of this.savableLogins.entries()) {
      if (rec.expiresAt <= now) {
        if (rec.timer) clearTimeout(rec.timer);
        this.savableLogins.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async answerWithResult(
    requestId: string,
    answer: UserRequestAnswer,
  ): Promise<{ handled: boolean; savableLogin?: SavableLoginSummary }> {
    const entry = this.pending.get(requestId);
    if (!entry) return { handled: false };

    if (entry.kind === "captcha") {
      if (entry.finishingTask) {
        await entry.finishingTask;
        return { handled: true };
      }
      this.stopHandoffStreamsForRequest(requestId);
      entry.tab.agentDOM.clearTypedLogin?.();
      this.pending.delete(requestId);
      this.publish();
      await Promise.resolve(entry.resolve(answer.action === "return" ? "confirmed" : "skipped"));
      return { handled: true };
    }

    if (entry.kind === "question") {
      if (answer.action === "cancel") {
        return { handled: await this.finishQuestion(entry, { status: "cancelled" }) };
      }
      if (answer.action === "skip") {
        return { handled: await this.finishQuestion(entry, { status: "skipped" }) };
      }
      if (answer.action === "reply") {
        return { handled: await this.finishQuestion(entry, { status: "answered", reply: answer.reply }) };
      }
      return { handled: false };
    }

    switch (answer.action) {
      case "take-over":
        if (entry.tab.pageControl.kind !== "user") {
          await entry.tab.pauseDriveForUserTakeover(requestId);
        }
        this.updateStage(entry, { kind: "user" });
        return { handled: true };
      case "return": {
        if (entry.finishingTask || entry.capturingReturn) {
          return { handled: true };
        }
        entry.capturingReturn = true;
        this.stopHandoffStreamsForRequest(requestId);
        let savable: SavableLoginSummary | undefined;
        try {
          if (entry.view.purpose === "sign-in") {
            await entry.tab.agentDOM.captureActiveDomInputsForLogin?.().catch(() => {});
            savable = this.captureSavableLoginForEntry(entry);
          } else {
            entry.tab.agentDOM.clearTypedLogin?.();
          }
          const ok = await this.finishPage(entry, "returned");
          if (!ok && savable) {
            this.consumeSavableLogin(requestId);
            return { handled: false };
          }
          return { handled: ok, ...(ok && savable ? { savableLogin: savable } : {}) };
        } finally {
          entry.capturingReturn = false;
        }
      }
      case "failed":
        if (entry.capturingReturn) return { handled: true };
        this.stopHandoffStreamsForRequest(requestId);
        entry.tab.agentDOM.clearTypedLogin?.();
        return {
          handled: await this.finishPage(
            entry,
            "failed",
            entry.view.purpose === "payment"
              ? "User ended the payment request."
              : "User could not finish sign-in.",
          ),
        };
      case "skip":
      case "cancel":
        if (entry.capturingReturn) return { handled: true };
        this.stopHandoffStreamsForRequest(requestId);
        entry.tab.agentDOM.clearTypedLogin?.();
        return { handled: await this.finishPage(entry, "cancelled") };
      default:
        return { handled: false };
    }
  }

  async answer(requestId: string, answer: UserRequestAnswer): Promise<boolean> {
    const res = await this.answerWithResult(requestId, answer);
    return res.handled;
  }

  async answerForTab(tabId: string, action: "take-over" | "return"): Promise<boolean | undefined> {
    for (const entry of this.pending.values()) {
      if (entry.view.pageId === tabId) {
        return this.answer(entry.view.id, { action });
      }
    }
    return undefined;
  }

  async pageClosed(tabId: string): Promise<void> {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.view.pageId !== tabId) continue;
      this.stopHandoffStreamsForRequest(id);
      this.pending.delete(id);
      if (entry.kind === "captcha") {
        entry.resolve("skipped");
      } else if (entry.kind === "page") {
        entry.resolve({ status: "page-closed" });
      } else {
        entry.resolve({ status: "cancelled" });
      }
    }
    this.publish();
  }

  private async finishQuestion(
    entry: PendingQuestionEntry,
    result: { status: string; reply?: string | string[] },
  ): Promise<boolean> {
    if (entry.finishingTask) return entry.finishingTask;
    entry.finishingTask = (async () => {
      if (entry.attachedTab && entry.takeoverId) {
        await entry.attachedTab.resumeDriveAfterUserTakeover(entry.takeoverId);
      }
      this.pending.delete(entry.view.id);
      this.publish();
      entry.resolve(result);
      return true;
    })();
    return entry.finishingTask;
  }

  private async finishPage(
    entry: PendingPageEntry,
    outcome: "returned" | "cancelled" | "failed",
    reason?: string,
  ): Promise<boolean> {
    if (entry.finishingTask) return entry.finishingTask;
    entry.finishingTask = (async () => {
      const isPrivate = entry.view.purpose === "sign-in" || entry.view.purpose === "payment";
      const sanitizeBeforeHandBack = async (): Promise<boolean> => {
        if (!isPrivate) return true;
        if (!entry.tab.view) return false;
        const wc = entry.tab.view.webContents;
        if (wc.isDestroyed()) return false;

        if (entry.view.purpose === "sign-in") {
          wc.navigationHistory.clear();
          const frames = wc.mainFrame.framesInSubtree;
          if (frames.length === 0) return false;
          const scrubbedAll = await Promise.all(
            frames.map((f) =>
              f.executeJavaScript(PASSWORD_OTP_SCRUB_SCRIPT, true).catch(() => false),
            ),
          );
          return scrubbedAll.every((ok) => ok === true);
        }

        // Strict payment hygiene: reset document completely to about:blank
        return entry.tab.replaceDocumentWithCleanBlank();
      };

      const resumed = await entry.tab.resumeDriveAfterUserTakeover(
        entry.view.id,
        sanitizeBeforeHandBack,
      );

      entry.tab.agentDOM.clearTypedLogin?.();

      if (!resumed && isPrivate) {
        // Lock page with returnBlocked instead of leaking private surface back to AI
        this.updateStage(entry, { kind: "user", returnBlocked: true });
        entry.finishingTask = undefined;
        return false;
      }

      if (entry.view.purpose === "payment") {
        entry.tab.agentDOM.setPrivateDocument?.(undefined);
      }

      this.pending.delete(entry.view.id);
      this.publish();
      entry.resolve(outcome === "failed" ? { status: "failed", reason } : { status: outcome });
      return true;
    })();
    return entry.finishingTask;
  }

  private updateStage(entry: PendingEntry, stage: UserRequestStage): void {
    entry.view = { ...entry.view, stage };
    this.publish();
  }

  private publish(): void {
    this.onChanged(this.listViews());
  }
}
