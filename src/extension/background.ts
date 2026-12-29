const DAEMON_WS_URL = "ws://127.0.0.1:43125/ws/bridge";

async function readDaemonToken(): Promise<string> {
  try {
    const stored = await chrome.storage?.local?.get(["vizzardDaemonToken"]);
    return typeof stored?.vizzardDaemonToken === "string" ? stored.vizzardDaemonToken.trim() : "";
  } catch {
    return "";
  }
}

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
const attachedTabs = new Set<number>();

function sendJson(msg: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Ignore transient send errors
  }
}

const ALLOWED_EXT_CDP_DOMAINS = new Set([
  "Accessibility",
  "DOM",
  "Emulation",
  "Input",
  "Network",
  "Page",
  "Runtime",
]);

const BLOCKED_EXT_CDP_METHODS = new Set([
  "Network.getAllCookies",
  "Network.getCookies",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Page.setDocumentContent",
  "Page.createIsolatedWorld",
]);

function isAllowedTabUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed === "about:blank") return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function pushTabsSnapshot(): Promise<void> {
  if (!chrome.tabs) return;
  try {
    const allTabs = (await chrome.tabs.query({})).filter((t) => !t.incognito);
    const activeTabs = (await chrome.tabs.query({ active: true, lastFocusedWindow: true })).filter(
      (t) => !t.incognito,
    );
    const activeTabId = activeTabs[0]?.id ?? allTabs.find((t) => t.active)?.id ?? null;
    const payload = allTabs.map((t) => ({
      id: t.id,
      windowId: t.windowId,
      url: t.url || t.pendingUrl || "about:blank",
      title: t.title || t.url || "Tab",
      favIconUrl: t.favIconUrl,
      active: Boolean(t.active),
      pinned: Boolean(t.pinned),
      mutedInfo: t.mutedInfo,
      audible: Boolean(t.audible),
      status: t.status,
      incognito: Boolean(t.incognito),
      width: t.width,
      height: t.height,
    }));
    sendJson({ kind: "tabs:sync", tabs: payload, activeTabId });
  } catch {
    // Ignore query errors during browser shutdown/transition
  }
}

function scheduleSync(): void {
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void pushTabsSnapshot();
  }, 80);
}

async function assertNotIncognitoTab(tabId: number): Promise<void> {
  if (!chrome.tabs?.get) {
    throw new Error("chrome.tabs API unavailable; refusing extension bridge operation.");
  }
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new Error("Invalid chromeTabId; refusing extension bridge operation.");
  }
  const tab = await chrome.tabs.get(tabId);
  if (!tab || tab.incognito) {
    throw new Error("Incognito tabs are excluded from the Vizzard extension bridge.");
  }
}

async function handleRpc(type: string, payload: Record<string, unknown>): Promise<unknown> {
  const tabId = Number(payload.chromeTabId);
  if (type !== "tab:create") {
    await assertNotIncognitoTab(tabId);
  }

  switch (type) {
    case "cdp:attach": {
      if (!chrome.debugger) throw new Error("chrome.debugger API unavailable.");
      if (!attachedTabs.has(tabId)) {
        try {
          await chrome.debugger.attach({ tabId }, "1.3");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already attached/i.test(msg)) throw err;
        }
        attachedTabs.add(tabId);
      }
      return { attached: true };
    }
    case "cdp:detach": {
      if (chrome.debugger && attachedTabs.has(tabId)) {
        attachedTabs.delete(tabId);
        await chrome.debugger.detach({ tabId }).catch(() => {});
      }
      return { detached: true };
    }
    case "cdp:send": {
      if (!chrome.debugger) throw new Error("chrome.debugger API unavailable.");
      const method = String(payload.method || "");
      const domain = method.split(".")[0] || "";
      if (!ALLOWED_EXT_CDP_DOMAINS.has(domain) || BLOCKED_EXT_CDP_METHODS.has(method)) {
        throw new Error(`CDP method "${method}" is not permitted over the extension bridge.`);
      }
      const params =
        payload.params && typeof payload.params === "object"
          ? (payload.params as Record<string, unknown>)
          : {};
      if (method === "Page.navigate" && !isAllowedTabUrl(params.url)) {
        throw new Error("Only HTTP(S) or about:blank URLs are permitted for Page.navigate.");
      }
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
      if (sessionId) {
        throw new Error("Child CDP sessionId targets are not permitted over the extension bridge.");
      }
      if (!attachedTabs.has(tabId)) {
        try {
          await chrome.debugger.attach({ tabId }, "1.3");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already attached/i.test(msg)) throw err;
        }
        attachedTabs.add(tabId);
      }
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    }
    case "tab:create": {
      if (!chrome.tabs) throw new Error("chrome.tabs API unavailable.");
      const targetUrl = typeof payload.url === "string" ? payload.url : "about:blank";
      if (!isAllowedTabUrl(targetUrl)) {
        throw new Error("Only HTTP(S) or about:blank URLs are permitted over the extension bridge.");
      }
      const created = await chrome.tabs.create({
        url: targetUrl,
        active: payload.active !== false,
      });
      scheduleSync();
      return {
        id: created.id,
        windowId: created.windowId,
        url: created.url || created.pendingUrl || "about:blank",
        title: created.title || "New Tab",
        active: Boolean(created.active),
        status: created.status || "loading",
        width: created.width,
        height: created.height,
      };
    }
    case "tab:close": {
      if (!chrome.tabs) return { ok: false };
      await chrome.tabs.remove(tabId);
      scheduleSync();
      return { ok: true };
    }
    case "tab:focus": {
      if (!chrome.tabs) return { ok: false };
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId !== undefined && chrome.windows) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      scheduleSync();
      return { ok: true };
    }
    case "tab:navigate": {
      if (!chrome.tabs) return { ok: false };
      const targetUrl = String(payload.url || "about:blank");
      if (!isAllowedTabUrl(targetUrl)) {
        throw new Error("Only HTTP(S) or about:blank URLs are permitted over the extension bridge.");
      }
      await chrome.tabs.update(tabId, { url: targetUrl });
      scheduleSync();
      return { ok: true };
    }
    case "tab:back": {
      if (!chrome.tabs) return { ok: false };
      await chrome.tabs.goBack(tabId);
      return { ok: true };
    }
    case "tab:forward": {
      if (!chrome.tabs) return { ok: false };
      await chrome.tabs.goForward(tabId);
      return { ok: true };
    }
    case "tab:reload": {
      if (!chrome.tabs) return { ok: false };
      await chrome.tabs.reload(tabId);
      return { ok: true };
    }
    default:
      throw new Error(`Unsupported bridge RPC: ${type}`);
  }
}

function connectBridge(): void {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  void readDaemonToken().then((token) => {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (!token) return;
    try {
      const socket = new WebSocket(`${DAEMON_WS_URL}?token=${encodeURIComponent(token)}`);
      ws = socket;

      socket.onopen = () => {
        void pushTabsSnapshot();
      };

      socket.onmessage = (ev) => {
        let msg: {
          kind?: string;
          reqId?: string;
          type?: string;
          payload?: Record<string, unknown>;
        };
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg;
        } catch {
          return;
        }
        if (msg.kind === "rpc:req" && msg.reqId && msg.type) {
          const reqId = msg.reqId;
          void handleRpc(msg.type, msg.payload ?? {})
            .then((result) => {
              sendJson({ kind: "rpc:res", reqId, ok: true, result });
            })
            .catch((err) => {
              sendJson({
                kind: "rpc:res",
                reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
      };

      socket.onclose = () => {
        if (ws === socket) ws = null;
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectBridge();
          }, 1500);
        }
      };

      socket.onerror = () => {
        // Reconnect handled by onclose
      };
    } catch {
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectBridge();
        }, 2000);
      }
    }
  });
}

async function openSidePanelForTarget(target: { windowId?: number; tabId?: number }): Promise<void> {
  if (chrome.sidePanel?.open) {
    try {
      if (typeof target.windowId === "number") {
        await chrome.sidePanel.open({ windowId: target.windowId });
        return;
      }
      if (typeof target.tabId === "number") {
        await chrome.sidePanel.open({ tabId: target.tabId });
        return;
      }
    } catch {
      // Fall through to tab fallback
    }
  }
  if (chrome.tabs && chrome.runtime?.getURL) {
    await chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html"), active: true });
  }
}

if (chrome.sidePanel?.setPanelBehavior) {
  // Use explicit action.onClicked listener so Edge & Chrome both open reliably
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
}

chrome.action?.onClicked.addListener((tab) => {
  connectBridge();
  void openSidePanelForTarget({ windowId: tab.windowId, tabId: tab.id });
});

chrome.runtime?.onMessage?.addListener((rawMsg, _sender, sendResponse) => {
  const msg = rawMsg as { kind?: string; windowId?: number; tabId?: number } | undefined;
  if (msg?.kind === "open-side-panel") {
    connectBridge();
    void openSidePanelForTarget({ windowId: msg.windowId, tabId: msg.tabId }).then(() =>
      sendResponse({ ok: true }),
    );
    return true;
  }
  return false;
});

chrome.tabs?.onCreated.addListener(() => scheduleSync());
chrome.tabs?.onUpdated.addListener(() => scheduleSync());
chrome.tabs?.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  scheduleSync();
});
chrome.tabs?.onActivated.addListener(() => scheduleSync());
chrome.tabs?.onMoved.addListener(() => scheduleSync());
chrome.windows?.onFocusChanged.addListener(() => scheduleSync());

chrome.debugger?.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== "number" || !attachedTabs.has(source.tabId)) return;
  sendJson({
    kind: "cdp:event",
    chromeTabId: source.tabId,
    method,
    params: params ?? {},
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
  });
});

chrome.debugger?.onDetach.addListener((source, reason) => {
  if (typeof source.tabId !== "number") return;
  attachedTabs.delete(source.tabId);
  sendJson({
    kind: "cdp:detached",
    chromeTabId: source.tabId,
    reason,
  });
});

chrome.runtime?.onInstalled?.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  }
  connectBridge();
});

chrome.runtime?.onStartup?.addListener(() => connectBridge());

if (chrome.alarms) {
  chrome.alarms.create("vizzard-bridge-keepalive", { periodInMinutes: 0.4 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "vizzard-bridge-keepalive") {
      connectBridge();
      if (ws?.readyState === WebSocket.OPEN) {
        sendJson({ kind: "ping" });
      }
    }
  });
}

connectBridge();
