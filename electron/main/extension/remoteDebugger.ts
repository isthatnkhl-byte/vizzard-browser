import type { CdpDebuggerLike } from "../browser/cdpSession";

export interface ExtensionBridgeTransport {
  isConnected(): boolean;
  request<T = unknown>(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

/**
 * CdpDebuggerLike bridge backed by Chrome's `chrome.debugger` extension API over WebSocket.
 * Attaches lazily on the first command and translates CDP events/detaches transparently
 * into `CdpSessionController` / `AgentDomService`.
 */
export class RemoteDebuggerAdapter implements CdpDebuggerLike {
  chromeTabId: number;
  private readonly bridge: ExtensionBridgeTransport;
  private readyPromise: Promise<number> | null = null;
  private attached = false;
  private attachPromise: Promise<void> | null = null;
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(chromeTabId: number, bridge: ExtensionBridgeTransport) {
    this.chromeTabId = chromeTabId;
    this.bridge = bridge;
  }

  bindPendingTabId(promise: Promise<number>): void {
    this.readyPromise = promise.then((realId) => {
      this.chromeTabId = realId;
      this.readyPromise = null;
      return realId;
    });
  }

  isAttached(): boolean {
    return this.attached && this.bridge.isConnected();
  }

  attach(_protocolVersion = "1.3"): void {
    if (this.attached && this.attachPromise) return;
    if (!this.bridge.isConnected()) {
      throw new Error("Vizzard Chrome extension is not connected.");
    }
    this.attached = true;
    const waitTabId = this.readyPromise ?? Promise.resolve(this.chromeTabId);
    this.attachPromise = waitTabId
      .then((tabId) => this.bridge.request("cdp:attach", { chromeTabId: tabId }, 10_000))
      .then(() => undefined)
      .catch((err) => {
        this.attached = false;
        this.attachPromise = null;
        this.emit("detach", {}, err instanceof Error ? err.message : String(err));
        throw err;
      });
  }

  detach(): void {
    if (!this.attached && !this.attachPromise) return;
    this.attached = false;
    this.attachPromise = null;
    if (this.bridge.isConnected()) {
      void this.bridge
        .request("cdp:detach", { chromeTabId: this.chromeTabId }, 5_000)
        .catch(() => {});
    }
    this.emit("detach", {}, "target_detached");
  }

  async sendCommand(
    method: string,
    commandParams?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    if (!this.bridge.isConnected()) {
      this.attached = false;
      this.attachPromise = null;
      throw new Error("Vizzard Chrome extension disconnected.");
    }
    if (!this.attached) {
      this.attach("1.3");
    }
    if (this.attachPromise) {
      await this.attachPromise;
    }
    return this.bridge.request(
      "cdp:send",
      {
        chromeTabId: this.chromeTabId,
        method,
        params: commandParams ?? {},
        ...(sessionId ? { sessionId } : {}),
      },
      20_000,
    );
  }

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): unknown {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  handleRemoteEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.emit("message", { method, params, ...(sessionId ? { sessionId } : {}) });
  }

  handleRemoteDetach(reason = "target_detached"): void {
    if (!this.attached && !this.attachPromise) return;
    this.attached = false;
    this.attachPromise = null;
    this.emit("detach", {}, reason);
  }

  private emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(...args);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}
