import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import type {
  AgentCursorState,
  PageControl,
  TabDrive,
  TabSnapshot,
} from "../../../shared/types";
import { AgentDomService } from "../browser/agentDom";
import {
  nextDrive,
  pageAgentMarker,
  resolveEffectiveControlMode,
} from "../core/driveStateMachine";
import { TabOperationsGuard } from "../core/tabOperations";
import {
  RemoteDebuggerAdapter,
  type ExtensionBridgeTransport,
} from "./remoteDebugger";

export interface ChromeTabInfoPayload {
  id: number;
  windowId: number;
  url: string;
  title: string;
  favIconUrl?: string;
  active: boolean;
  pinned?: boolean;
  mutedInfo?: { muted?: boolean };
  audible?: boolean;
  status?: "loading" | "complete";
  incognito?: boolean;
  width?: number;
  height?: number;
}

const EXTRACT_MARKDOWN_SCRIPT = `(() => {
  try {
    const title = (document.title || "").trim();
    const lines = [];
    if (title) lines.push("# " + title, "");
    const root = document.querySelector("main, article, [role='main']") || document.body;
    if (!root) return lines.join("\\n");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    const seen = new Set();
    let el = walker.currentNode;
    while (el) {
      if (el instanceof HTMLElement) {
        const tag = el.tagName;
        if (/^(H1|H2|H3|H4|P|LI|PRE|BLOCKQUOTE)$/i.test(tag)) {
          const text = (el.innerText || "").replace(/\\s+/g, " ").trim();
          if (text && !seen.has(text)) {
            seen.add(text);
            if (tag === "H1") lines.push("# " + text);
            else if (tag === "H2") lines.push("## " + text);
            else if (tag === "H3" || tag === "H4") lines.push("### " + text);
            else if (tag === "LI") lines.push("- " + text);
            else lines.push(text);
          }
        }
      }
      el = walker.nextNode();
      if (lines.length > 500) break;
    }
    return lines.join("\\n").slice(0, 60000);
  } catch (err) {
    return String(err || "");
  }
})()`;

/**
 * Minimal WebContents-compatible shim backed by `RemoteDebuggerAdapter` so existing
 * Vizzard agent/tool code (`executeJavaScript`, `waitForTabReady`, `debugger`) works unchanged.
 */
class ExtensionWebContentsShim extends EventEmitter {
  readonly debugger: RemoteDebuggerAdapter;
  private readonly getTabState: () => {
    url: string;
    title: string;
    loading: boolean;
    destroyed: boolean;
  };

  constructor(
    debuggerAdapter: RemoteDebuggerAdapter,
    getTabState: () => {
      url: string;
      title: string;
      loading: boolean;
      destroyed: boolean;
    },
  ) {
    super();
    this.debugger = debuggerAdapter;
    this.getTabState = getTabState;
  }

  isDestroyed(): boolean {
    return this.getTabState().destroyed;
  }

  isLoadingMainFrame(): boolean {
    return this.getTabState().loading;
  }

  getURL(): string {
    return this.getTabState().url;
  }

  getTitle(): string {
    return this.getTabState().title;
  }

  async executeJavaScript<T = unknown>(code: string, _userGesture = false): Promise<T> {
    if (this.isDestroyed()) {
      throw new Error("Tab is closed.");
    }
    const res = (await this.debugger.sendCommand("Runtime.evaluate", {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "JavaScript evaluation failed.",
      );
    }
    return res?.result?.value as T;
  }

  async insertText(text: string): Promise<void> {
    await this.debugger.sendCommand("Input.insertText", { text });
  }

  sendInputEvent(_input: Record<string, unknown>): void {
    // AgentDom uses CDP Input.dispatch* directly when attached.
  }

  get session(): { fetch?: typeof fetch } {
    return {};
  }
}

/**
 * TabRuntime-compatible wrapper around a live Chrome browser tab controlled via extension.
 */
export class ExtensionTabRuntime {
  readonly id: string;
  chromeTabId: number;
  readonly workspaceId = "ws-chrome";
  readonly agentOperations = new TabOperationsGuard();
  readonly remoteDebugger: RemoteDebuggerAdapter;
  readonly webContentsShim: ExtensionWebContentsShim;
  readonly view: { webContents: WebContents };
  readonly agentDOM: AgentDomService;

  currentUrl: string;
  title: string;
  faviconUrl?: string;
  isLoading: boolean;
  isPinned = false;
  isAudioMuted = false;
  isAudible = false;
  destroyed = false;
  viewport = { width: 1280, height: 800 };
  tabDrive: TabDrive | undefined = undefined;
  pageControl: PageControl = { kind: "available" };
  agentCursor: AgentCursorState | null = null;
  private handBackWaiters: Array<() => void> = [];
  private readonly bridge: ExtensionBridgeTransport;
  private readonly onChanged: () => void;

  constructor(
    info: ChromeTabInfoPayload,
    bridge: ExtensionBridgeTransport,
    onChanged: () => void,
  ) {
    this.chromeTabId = info.id;
    this.id = `tab-${info.id}`;
    this.currentUrl = info.url || "about:blank";
    this.title = info.title || info.url || "Tab";
    this.faviconUrl = info.favIconUrl;
    this.isLoading = info.status === "loading";
    this.isPinned = Boolean(info.pinned);
    this.isAudioMuted = Boolean(info.mutedInfo?.muted);
    this.isAudible = Boolean(info.audible);
    this.viewport = {
      width: info.width && info.width > 100 ? info.width : 1280,
      height: info.height && info.height > 100 ? info.height : 800,
    };
    this.bridge = bridge;
    this.onChanged = onChanged;
    this.remoteDebugger = new RemoteDebuggerAdapter(info.id, bridge);
    this.webContentsShim = new ExtensionWebContentsShim(this.remoteDebugger, () => ({
      url: this.currentUrl,
      title: this.title,
      loading: this.isLoading,
      destroyed: this.destroyed,
    }));
    const wc = this.webContentsShim as unknown as WebContents;
    this.view = { webContents: wc };
    this.agentDOM = new AgentDomService(
      {
        id: this.id,
        webContents: wc,
        agentOperations: this.agentOperations,
        isControlActiveForAgent: () => this.isAgentActivelyControlling(),
        setAgentCursor: (cursor) => {
          this.agentCursor = cursor;
          this.onChanged();
        },
        getViewportBounds: () => this.viewport,
      },
      this.remoteDebugger,
    );
  }

  updateFromChrome(info: ChromeTabInfoPayload): void {
    const wasLoading = this.isLoading;
    this.currentUrl = info.url || this.currentUrl;
    this.title = info.title || this.title || this.currentUrl;
    if (info.favIconUrl !== undefined) {
      this.faviconUrl = info.favIconUrl;
    }
    this.isLoading = info.status === "loading";
    this.isPinned = Boolean(info.pinned);
    this.isAudioMuted = Boolean(info.mutedInfo?.muted);
    this.isAudible = Boolean(info.audible);
    if (info.width && info.width > 100 && info.height && info.height > 100) {
      this.viewport = { width: info.width, height: info.height };
    }
    if (wasLoading && !this.isLoading) {
      this.webContentsShim.emit("did-stop-loading");
    }
  }

  markDestroyed(): void {
    this.destroyed = true;
    this.agentOperations.dispose();
    this.remoteDebugger.handleRemoteDetach("tab_closed");
    this.webContentsShim.emit("did-fail-load");
    this.webContentsShim.emit("destroyed");
    this.resolveHandBackWaiters();
  }

  isInternalPage(): boolean {
    return /^(chrome|chrome-extension|edge|about|devtools):/i.test(this.currentUrl);
  }

  getLastHttpStatus(): number | null {
    return null;
  }

  isAgentActivelyControlling(): boolean {
    return this.pageControl.kind === "agent";
  }

  driveForAgent(sessionId: string, agentId = sessionId): boolean {
    if (this.tabDrive?.driver === sessionId && this.pageControl.kind === "agent") {
      return true;
    }
    const res = nextDrive(this.tabDrive, { kind: "grant", driver: sessionId, agentId });
    if (res.ok) {
      this.agentOperations.resume();
      this.tabDrive = res.drive;
      this.pageControl = res.drive.control;
      this.onChanged();
      return true;
    }
    return false;
  }

  releaseAgentDrive(sessionId?: string): void {
    if (!this.tabDrive) return;
    if (sessionId && this.tabDrive.driver !== sessionId) return;
    this.tabDrive = undefined;
    this.pageControl = { kind: "available" };
    this.agentCursor = null;
    this.remoteDebugger.detach();
    this.resolveHandBackWaiters();
    this.onChanged();
  }

  async pauseDriveForUserTakeover(requestId = `req-${Date.now()}`): Promise<string | null> {
    if (this.pageControl.kind !== "agent") return null;
    await this.agentOperations.holdUntilIdle(() => this.pageControl.kind === "agent", 3_000).catch(() => {});
    const res = nextDrive(this.tabDrive, { kind: "take-over", requestId });
    if (res.ok) {
      const driver = res.drive.driver;
      this.tabDrive = res.drive;
      this.pageControl = res.drive.control;
      this.onChanged();
      return driver;
    }
    return null;
  }

  clearControl(): void {
    this.tabDrive = undefined;
    this.pageControl = { kind: "available" };
    this.agentCursor = null;
    this.resolveHandBackWaiters();
    this.onChanged();
  }

  waitForHandBack(signal?: AbortSignal): Promise<void> {
    if (this.pageControl.kind === "agent") return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        this.handBackWaiters = this.handBackWaiters.filter((w) => w !== done);
        reject(new DOMException("Aborted", "AbortError"));
      };
      this.handBackWaiters.push(done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private resolveHandBackWaiters(): void {
    const waiters = this.handBackWaiters.splice(0);
    for (const w of waiters) {
      try {
        w();
      } catch {
        // Ignore waiter errors
      }
    }
  }

  navigate(targetUrl: string): void {
    this.currentUrl = targetUrl;
    this.isLoading = true;
    void this.bridge
      .request("tab:navigate", { chromeTabId: this.chromeTabId, url: targetUrl })
      .catch(() => {});
    this.onChanged();
  }

  goBack(): void {
    void this.bridge.request("tab:back", { chromeTabId: this.chromeTabId }).catch(() => {});
  }

  goForward(): void {
    void this.bridge.request("tab:forward", { chromeTabId: this.chromeTabId }).catch(() => {});
  }

  reload(): void {
    void this.bridge.request("tab:reload", { chromeTabId: this.chromeTabId }).catch(() => {});
  }

  async extractMarkdown(): Promise<string> {
    if (this.isInternalPage()) {
      return "This tab does not contain a web document.";
    }
    try {
      const md = await this.webContentsShim.executeJavaScript<string>(EXTRACT_MARKDOWN_SCRIPT);
      return md || "(Empty page content)";
    } catch {
      return "Could not extract markdown from this page.";
    }
  }

  getSnapshot(): TabSnapshot {
    const control = this.pageControl;
    return {
      id: this.id,
      workspaceId: this.workspaceId,
      url: this.currentUrl,
      title: this.title,
      faviconUrl: this.faviconUrl,
      isLoading: this.isLoading,
      canGoBack: true,
      canGoForward: true,
      isAudioMuted: this.isAudioMuted,
      isAudible: this.isAudible,
      isPinned: this.isPinned,
      pageControl: control,
      effectiveMode: resolveEffectiveControlMode(control),
      agentMarker: pageAgentMarker(control),
      targetFps: 60,
      isWaitingForCaptcha: false,
      zoomFactor: 1,
      errorInfo: null,
      agentCursor: this.agentCursor,
    };
  }
}

/**
 * TabPoolManager-compatible adapter synced with real Chrome tabs over the extension bridge.
 */
export class ExtensionTabPoolAdapter {
  private readonly bridge: ExtensionBridgeTransport;
  private readonly onChanged: () => void;
  private readonly tabsByChromeId = new Map<number, ExtensionTabRuntime>();
  private readonly tabsById = new Map<string, ExtensionTabRuntime>();
  private activeTabId: string | null = null;
  private companionActivity: string = "idle";

  constructor(bridge: ExtensionBridgeTransport, onChanged: () => void) {
    this.bridge = bridge;
    this.onChanged = onChanged;
  }

  syncChromeTabs(tabs: ChromeTabInfoPayload[], activeChromeTabId?: number | null): void {
    const liveIds = new Set<number>();
    let detectedActive: string | null = null;
    for (const raw of tabs) {
      if (typeof raw?.id !== "number" || raw.incognito) continue;
      liveIds.add(raw.id);
      let runtime = this.tabsByChromeId.get(raw.id);
      if (!runtime) {
        runtime = new ExtensionTabRuntime(raw, this.bridge, this.onChanged);
        this.tabsByChromeId.set(raw.id, runtime);
        this.tabsById.set(runtime.id, runtime);
      } else {
        runtime.updateFromChrome(raw);
      }
      if (activeChromeTabId === raw.id || (activeChromeTabId == null && raw.active)) {
        detectedActive = runtime.id;
      }
    }
    for (const [chromeId, runtime] of this.tabsByChromeId) {
      if (!liveIds.has(chromeId)) {
        this.tabsByChromeId.delete(chromeId);
        this.tabsById.delete(runtime.id);
        this.tabsById.delete(`tab-${chromeId}`);
        runtime.markDestroyed();
      }
    }
    if (detectedActive) {
      this.activeTabId = detectedActive;
    } else if (this.activeTabId && !this.tabsById.has(this.activeTabId)) {
      this.activeTabId = this.tabsById.keys().next().value ?? null;
    }
    this.onChanged();
  }

  handleRemoteCdpEvent(
    chromeTabId: number,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    this.tabsByChromeId
      .get(chromeTabId)
      ?.remoteDebugger.handleRemoteEvent(method, params, sessionId);
  }

  handleRemoteCdpDetach(chromeTabId: number, reason: string): void {
    this.tabsByChromeId.get(chromeTabId)?.remoteDebugger.handleRemoteDetach(reason);
  }

  listTabs(_workspaceId?: string): ExtensionTabRuntime[] {
    return [...this.tabsById.values()];
  }

  getTab(tabId: string): ExtensionTabRuntime | undefined {
    return this.tabsById.get(tabId);
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  getActiveTab(): ExtensionTabRuntime | undefined {
    return this.activeTabId ? this.tabsById.get(this.activeTabId) : undefined;
  }

  createTab(opts: {
    url?: string;
    focus?: boolean;
    controlledByAgent?: { sessionId: string; agentId: string };
  } = {}): ExtensionTabRuntime {
    const tempId = -Math.floor(Math.random() * 1_000_000 + 1);
    const runtime = new ExtensionTabRuntime(
      {
        id: tempId,
        windowId: 1,
        url: opts.url || "about:blank",
        title: opts.url || "New Tab",
        active: opts.focus !== false,
        status: "loading",
      },
      this.bridge,
      this.onChanged,
    );
    if (opts.controlledByAgent) {
      runtime.driveForAgent(opts.controlledByAgent.sessionId, opts.controlledByAgent.agentId);
    }
    this.tabsById.set(runtime.id, runtime);
    const createPromise = this.bridge
      .request<ChromeTabInfoPayload>("tab:create", {
        url: opts.url || "about:blank",
        active: opts.focus !== false,
      })
      .then((created) => {
        if (!created || typeof created.id !== "number") {
          throw new Error("Chrome did not return a tab ID.");
        }
        runtime.chromeTabId = created.id;
        this.tabsByChromeId.set(created.id, runtime);
        this.tabsById.set(`tab-${created.id}`, runtime);
        runtime.updateFromChrome(created);
        if (opts.focus !== false) {
          this.activeTabId = runtime.id;
        }
        this.onChanged();
        return created.id;
      });
    runtime.remoteDebugger.bindPendingTabId(createPromise);
    createPromise.catch(() => {
      runtime.markDestroyed();
      this.tabsById.delete(runtime.id);
      this.onChanged();
    });
    return runtime;
  }

  async createTabAsync(opts: {
    url?: string;
    focus?: boolean;
    controlledByAgent?: { sessionId: string; agentId: string };
  } = {}): Promise<ExtensionTabRuntime> {
    const created = await this.bridge.request<ChromeTabInfoPayload>("tab:create", {
      url: opts.url || "about:blank",
      active: opts.focus !== false,
    });
    let runtime = this.tabsByChromeId.get(created.id);
    if (!runtime) {
      runtime = new ExtensionTabRuntime(created, this.bridge, this.onChanged);
      this.tabsByChromeId.set(created.id, runtime);
      this.tabsById.set(runtime.id, runtime);
    }
    if (opts.controlledByAgent) {
      runtime.driveForAgent(opts.controlledByAgent.sessionId, opts.controlledByAgent.agentId);
    }
    if (opts.focus !== false) {
      this.activeTabId = runtime.id;
    }
    this.onChanged();
    return runtime;
  }

  async closeTab(tabId: string): Promise<void> {
    const tab = this.tabsById.get(tabId);
    if (!tab) return;
    await this.bridge.request("tab:close", { chromeTabId: tab.chromeTabId }).catch(() => {});
  }

  focusTab(tabId: string): void {
    const tab = this.tabsById.get(tabId);
    if (!tab) return;
    this.activeTabId = tab.id;
    void this.bridge.request("tab:focus", { chromeTabId: tab.chromeTabId }).catch(() => {});
    this.onChanged();
  }

  navigateTab(tabId: string, url: string): void {
    this.tabsById.get(tabId)?.navigate(url);
  }

  setCompanionActivity(activity: string): void {
    if (this.companionActivity === activity) return;
    this.companionActivity = activity;
    this.onChanged();
  }

  getCompanionActivity(): string {
    return this.companionActivity;
  }
}
