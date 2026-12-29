import type {
  DendriteInvokeChannel,
  DendriteInvokeMap,
  IPCStateSnapshotMap,
  IPCStateTopic,
  PreloadBridgeAPI,
} from "../../shared/types";

const DEFAULT_DAEMON_BASE = "http://127.0.0.1:43125";
const DEFAULT_WS_BASE = "ws://127.0.0.1:43125";

async function readDaemonToken(): Promise<string> {
  try {
    const stored = await chrome.storage?.local?.get(["vizzardDaemonToken"]);
    return typeof stored?.vizzardDaemonToken === "string" ? stored.vizzardDaemonToken.trim() : "";
  } catch {
    return "";
  }
}

async function authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const token = await readDaemonToken();
  return {
    ...(extra ?? {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export interface DaemonHealth {
  ok: boolean;
  daemonPort: number;
  bridgeConnected: boolean;
  tabCount: number;
  activeTabId: string | null;
  mcpStatus?: {
    enabled: boolean;
    endpoint?: string;
    token?: string;
    allowActions: boolean;
  };
  hasAiKey?: boolean;
  provider?: string;
  model?: string;
}

const listeners = new Map<IPCStateTopic, Set<(state: unknown) => void>>();
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function ensureStateWebSocket(): void {
  if (typeof window === "undefined") return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  void readDaemonToken().then((token) => {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (!token) return;
    try {
      const socket = new WebSocket(
        `${DEFAULT_WS_BASE}/ws/state?token=${encodeURIComponent(token)}`,
      );
      ws = socket;
      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { topic?: IPCStateTopic; state?: unknown };
          if (!msg?.topic) return;
          const set = listeners.get(msg.topic);
          if (!set) return;
          for (const cb of [...set]) {
            try {
              cb(msg.state);
            } catch {
              // Isolate listener error
            }
          }
        } catch {
          // Ignore malformed message
        }
      };
      socket.onclose = () => {
        if (ws === socket) ws = null;
        if (listeners.size > 0 && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            ensureStateWebSocket();
          }, 1500);
        }
      };
      socket.onerror = () => {
        // Handled via onclose reconnect
      };
    } catch {
      // Ignore socket init error when daemon is stopped
    }
  });
}

export async function fetchDaemonHealth(): Promise<DaemonHealth | null> {
  try {
    const res = await fetch(`${DEFAULT_DAEMON_BASE}/api/health`, {
      cache: "no-store",
      headers: await authHeaders(),
    });
    if (!res.ok) return null;
    return (await res.json()) as DaemonHealth;
  } catch {
    return null;
  }
}

export function createExtensionBridgeApi(): PreloadBridgeAPI {
  return {
    platform: typeof navigator !== "undefined" ? navigator.platform : "Win32",
    async invoke<K extends DendriteInvokeChannel>(
      channel: K,
      payload: DendriteInvokeMap[K],
    ): Promise<unknown> {
      const res = await fetch(`${DEFAULT_DAEMON_BASE}/api/invoke`, {
        method: "POST",
        headers: await authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ channel, payload }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: unknown;
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `Daemon request failed (${res.status}).`);
      }
      return data.result;
    },
    async getStateSnapshot<T extends IPCStateTopic>(topic: T): Promise<IPCStateSnapshotMap[T]> {
      const res = await fetch(
        `${DEFAULT_DAEMON_BASE}/api/state?topic=${encodeURIComponent(topic)}`,
        { cache: "no-store", headers: await authHeaders() },
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        state?: IPCStateSnapshotMap[T];
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `Failed to read ${topic}`);
      }
      return data.state as IPCStateSnapshotMap[T];
    },
    subscribeState<T extends IPCStateTopic>(
      topic: T,
      callback: (state: IPCStateSnapshotMap[T]) => void,
    ): () => void {
      ensureStateWebSocket();
      let set = listeners.get(topic);
      if (!set) {
        set = new Set();
        listeners.set(topic, set);
      }
      const wrapped = callback as (state: unknown) => void;
      set.add(wrapped);
      return () => {
        const cur = listeners.get(topic);
        if (!cur) return;
        cur.delete(wrapped);
        if (cur.size === 0) listeners.delete(topic);
      };
    },
  };
}

export function installExtensionVizzardApi(): PreloadBridgeAPI {
  const api = createExtensionBridgeApi();
  if (typeof window !== "undefined") {
    (window as unknown as { vizzardAPI?: PreloadBridgeAPI }).vizzardAPI = api;
  }
  return api;
}
