export {};

declare global {
  interface ChromeTab {
    id?: number;
    windowId: number;
    url?: string;
    pendingUrl?: string;
    title?: string;
    favIconUrl?: string;
    active: boolean;
    pinned: boolean;
    mutedInfo?: { muted?: boolean };
    audible?: boolean;
    status?: "loading" | "complete";
    incognito?: boolean;
    width?: number;
    height?: number;
  }

  interface ChromeWindow {
    id?: number;
    focused: boolean;
  }

  interface ChromeDebuggee {
    tabId?: number;
    extensionId?: string;
    targetId?: string;
  }

  interface ChromeBridgeEvent<T extends (...args: never[]) => void> {
    addListener(cb: T): void;
    removeListener(cb: T): void;
  }

  const chrome: {
    runtime?: {
      id?: string;
      getURL?(path: string): string;
      lastError?: { message?: string };
      onInstalled?: ChromeBridgeEvent<() => void>;
      onStartup?: ChromeBridgeEvent<() => void>;
      onMessage?: ChromeBridgeEvent<
        (msg: unknown, sender: unknown, sendResponse: (res?: unknown) => void) => boolean | void
      >;
      sendMessage?(msg: unknown): Promise<unknown>;
    };
    tabs?: {
      query(queryInfo: Record<string, unknown>): Promise<ChromeTab[]>;
      get(tabId: number): Promise<ChromeTab>;
      create(createProperties: { url?: string; active?: boolean }): Promise<ChromeTab>;
      update(tabId: number, updateProperties: { url?: string; active?: boolean }): Promise<ChromeTab>;
      remove(tabIds: number | number[]): Promise<void>;
      reload(tabId: number): Promise<void>;
      goBack(tabId: number): Promise<void>;
      goForward(tabId: number): Promise<void>;
      onCreated: ChromeBridgeEvent<(tab: ChromeTab) => void>;
      onUpdated: ChromeBridgeEvent<(tabId: number, changeInfo: Record<string, unknown>, tab: ChromeTab) => void>;
      onRemoved: ChromeBridgeEvent<(tabId: number) => void>;
      onActivated: ChromeBridgeEvent<(activeInfo: { tabId: number; windowId: number }) => void>;
      onMoved: ChromeBridgeEvent<(tabId: number) => void>;
    };
    windows?: {
      WINDOW_ID_NONE: number;
      update(windowId: number, updateInfo: { focused?: boolean }): Promise<ChromeWindow>;
      onFocusChanged: ChromeBridgeEvent<(windowId: number) => void>;
    };
    debugger?: {
      attach(target: ChromeDebuggee, requiredVersion: string): Promise<void>;
      detach(target: ChromeDebuggee): Promise<void>;
      sendCommand(
        target: ChromeDebuggee & { sessionId?: string },
        method: string,
        commandParams?: Record<string, unknown>,
      ): Promise<unknown>;
      onEvent: ChromeBridgeEvent<
        (source: ChromeDebuggee & { sessionId?: string }, method: string, params?: Record<string, unknown>) => void
      >;
      onDetach: ChromeBridgeEvent<(source: ChromeDebuggee, reason: string) => void>;
    };
    sidePanel?: {
      setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void>;
      open?(options: { tabId?: number; windowId?: number }): Promise<void>;
    };
    action?: {
      onClicked: ChromeBridgeEvent<(tab: ChromeTab) => void>;
    };
    alarms?: {
      create(name: string, alarmInfo: { periodInMinutes?: number }): void;
      onAlarm: ChromeBridgeEvent<(alarm: { name: string }) => void>;
    };
    storage?: {
      local?: {
        get(keys: string[] | string): Promise<Record<string, unknown>>;
        set(items: Record<string, unknown>): Promise<void>;
      };
    };
  };
}
