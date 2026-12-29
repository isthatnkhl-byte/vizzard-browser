import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  type AiProviderKind,
  type BrowserSettings,
  type ChatAttachmentSummary,
  type ChatLoopState,
  type TabSnapshot,
  type UserRequestAnswer,
  type UserRequestView,
} from "../../shared/types";
import { AiSidebar } from "../components/AiSidebar";
import {
  fetchDaemonHealth,
  installExtensionVizzardApi,
  type DaemonHealth,
} from "./bridgeClient";

const api = installExtensionVizzardApi();

const INITIAL_SETTINGS: BrowserSettings = {
  theme: "dark",
  accentPreset: "emerald",
  searchEngine: "google",
  showBookmarksBar: false,
  adblockEnabled: true,
  adBlockExceptedSites: [],
  websiteZoom: {},
  mobileEmulation: "none",
  hibernationTimeoutMinutes: 20,
  ai: {
    provider: "gemini",
    model: "gemini-2.5-flash",
    apiKey: "",
    includeActiveTabScreenshot: false,
    rateLimiterEnabled: true,
  },
};

const INITIAL_CHAT: ChatLoopState = {
  sessionId: "ext-session",
  status: "idle",
  activeTabId: null,
  sessions: [],
  messages: [],
  rateNotices: [],
};

export const SidePanelApp: React.FC = () => {
  const [chat, setChat] = useState<ChatLoopState>(INITIAL_CHAT);
  const [requests, setRequests] = useState<UserRequestView[]>([]);
  const [tabs, setTabs] = useState<TabSnapshot[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [settings, setSettings] = useState<BrowserSettings>(() => ({ ...INITIAL_SETTINGS }));
  const [health, setHealth] = useState<DaemonHealth | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [baseUrlDraft, setBaseUrlDraft] = useState("");
  const [providerDraft, setProviderDraft] = useState<AiProviderKind>("gemini");
  const [modelDraft, setModelDraft] = useState("gemini-2.5-flash");
  const [saveNote, setSaveNote] = useState<string | null>(null);

  const refreshHealth = useCallback(async () => {
    const h = await fetchDaemonHealth();
    setHealth(h);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    void refreshHealth();
    const healthTimer = setInterval(() => void refreshHealth(), 4000);

    let unsubChat: (() => void) | undefined;
    let unsubDelta: (() => void) | undefined;
    let unsubReqs: (() => void) | undefined;
    let unsubTabs: (() => void) | undefined;
    let unsubSettings: (() => void) | undefined;

    const hydrate = async () => {
      try {
        const [c, r, t, s] = await Promise.all([
          api.getStateSnapshot("chat.state"),
          api.getStateSnapshot("chat.userRequests"),
          api.getStateSnapshot("tabs.state"),
          api.getStateSnapshot("settings.state"),
        ]);
        if (c) setChat(c);
        if (r?.requests) setRequests(r.requests);
        if (t?.tabs) {
          setTabs(t.tabs);
          setActiveTabId(t.activeTabId);
        }
        if (s) {
          setSettings(s);
          setProviderDraft(s.ai.provider);
          setModelDraft(s.ai.model);
          setBaseUrlDraft(s.ai.baseUrl || "");
        }
      } catch {
        // Daemon may still be starting; health poll will keep UI informed
      }
    };
    void hydrate();

    unsubChat = api.subscribeState("chat.state", (next) => setChat(next));
    unsubDelta = api.subscribeState("chat.delta", (delta) => {
      setChat((prev) => {
        if (prev.sessionId !== delta.sessionId) return prev;
        const idx = prev.messages.findIndex((m) => m.id === delta.messageId);
        if (idx === -1) return prev;
        const nextMsgs = prev.messages.slice();
        const target = nextMsgs[idx];
        nextMsgs[idx] = {
          ...target,
          text: delta.text,
          ...(delta.thinkingText !== undefined ? { thinkingText: delta.thinkingText } : {}),
        };
        return { ...prev, messages: nextMsgs };
      });
    });
    unsubReqs = api.subscribeState("chat.userRequests", (p) => setRequests(p.requests || []));
    unsubTabs = api.subscribeState("tabs.state", (p) => {
      setTabs(p.tabs || []);
      setActiveTabId(p.activeTabId);
    });
    unsubSettings = api.subscribeState("settings.state", (next) => {
      setSettings(next);
    });

    return () => {
      clearInterval(healthTimer);
      unsubChat?.();
      unsubDelta?.();
      unsubReqs?.();
      unsubTabs?.();
      unsubSettings?.();
    };
  }, [refreshHealth]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveNote(null);
    try {
      await api.invoke("settings:update", {
        ai: {
          provider: providerDraft,
          model: modelDraft.trim() || settings.ai.model,
          ...(providerDraft === "compatible" ? { baseUrl: baseUrlDraft.trim() || undefined } : {}),
          ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        } as unknown as BrowserSettings["ai"],
      });
      setApiKeyDraft("");
      setSaveNote("Saved.");
      await refreshHealth();
      setTimeout(() => setShowConfig(false), 500);
    } catch (err) {
      setSaveNote(err instanceof Error ? err.message : "Failed to save.");
    }
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100vw",
        height: "100vh",
        background: "var(--bg-primary, #0b0e14)",
        color: "var(--text-primary, #f1f5f9)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          padding: "6px 10px",
          borderBottom: "1px solid rgba(255,255,255,0.08)",
          fontSize: "11px",
          background: "rgba(15, 23, 42, 0.85)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: health?.ok
                ? health.bridgeConnected
                  ? "#10b981"
                  : "#f59e0b"
                : "#ef4444",
              flexShrink: 0,
            }}
          />
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {health?.ok
              ? `Daemon :${health.daemonPort} | ${health.tabCount} tabs${health.mcpStatus?.enabled ? " | MCP ON" : ""}`
              : "Daemon offline (run: npm run daemon)"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setShowConfig((v) => !v)}
          style={{
            border: "1px solid rgba(255,255,255,0.14)",
            background: showConfig ? "rgba(56,189,248,0.18)" : "rgba(255,255,255,0.05)",
            color: "inherit",
            borderRadius: "6px",
            padding: "2px 8px",
            fontSize: "11px",
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          {settings.ai.apiKey || health?.hasAiKey ? "API & MCP" : "Set API Key"}
        </button>
      </div>

      {showConfig && (
        <form
          onSubmit={(e) => void handleSaveProvider(e)}
          style={{
            padding: "10px",
            borderBottom: "1px solid rgba(255,255,255,0.1)",
            background: "rgba(15, 23, 42, 0.96)",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            fontSize: "12px",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", gap: "6px" }}>
            <select
              value={providerDraft}
              onChange={(e) => setProviderDraft(e.target.value as AiProviderKind)}
              style={{
                flex: 1,
                padding: "5px",
                borderRadius: "6px",
                background: "#0f172a",
                color: "#f8fafc",
                border: "1px solid rgba(255,255,255,0.15)",
              }}
            >
              <option value="gemini">Google Gemini</option>
              <option value="openai">OpenAI</option>
              <option value="anthropic">Anthropic</option>
              <option value="compatible">OpenAI-Compatible / Ollama</option>
            </select>
            <input
              value={modelDraft}
              onChange={(e) => setModelDraft(e.target.value)}
              placeholder="Model"
              style={{
                flex: 1.2,
                padding: "5px",
                borderRadius: "6px",
                background: "#0f172a",
                color: "#f8fafc",
                border: "1px solid rgba(255,255,255,0.15)",
              }}
            />
          </div>
          <input
            type="password"
            value={apiKeyDraft}
            onChange={(e) => setApiKeyDraft(e.target.value)}
            placeholder={health?.hasAiKey ? "API key set (leave blank to keep)" : "Paste API key"}
            style={{
              padding: "5px 8px",
              borderRadius: "6px",
              background: "#0f172a",
              color: "#f8fafc",
              border: "1px solid rgba(255,255,255,0.15)",
            }}
          />
          {providerDraft === "compatible" && (
            <input
              value={baseUrlDraft}
              onChange={(e) => setBaseUrlDraft(e.target.value)}
              placeholder="Base URL (e.g. http://127.0.0.1:11434/v1)"
              style={{
                padding: "5px 8px",
                borderRadius: "6px",
                background: "#0f172a",
                color: "#f8fafc",
                border: "1px solid rgba(255,255,255,0.15)",
              }}
            />
          )}
          {health?.mcpStatus?.enabled && (
            <div style={{ fontSize: "10px", opacity: 0.78, wordBreak: "break-all" }}>
              MCP: {health.mcpStatus.endpoint} | Token: configured
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: "11px", color: "#38bdf8" }}>{saveNote || ""}</span>
            <button
              type="submit"
              style={{
                padding: "4px 10px",
                borderRadius: "6px",
                border: "none",
                background: "#0ea5e9",
                color: "#fff",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              Save
            </button>
          </div>
        </form>
      )}

      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <AiSidebar
          chat={chat}
          requests={requests}
          activeTab={activeTab}
          tabs={tabs}
          settings={settings}
          onSend={(prompt: string, attachments?: ChatAttachmentSummary[]) => {
            void api.invoke("chat:send", {
              prompt,
              tabId: activeTab?.id ?? null,
              attachments,
            });
          }}
          onSteer={(instruction: string) => {
            void api.invoke("chat:steer", { instruction });
          }}
          onStop={() => {
            void api.invoke("chat:stop", {});
          }}
          onClear={() => {
            void api.invoke("chat:clear", {});
          }}
          onSelectChat={(sessionId: string) => {
            void api.invoke("chat:select", { sessionId });
          }}
          onFocusTab={(tabId?: string, fallbackUrl?: string) => {
            if (tabId) {
              void api.invoke("tabs:focus", { tabId });
            } else if (fallbackUrl) {
              void api.invoke("tabs:create", { url: fallbackUrl, focus: true });
            }
          }}
          onAnswerRequest={async (requestId: string, answer: UserRequestAnswer) => {
            const res = await api.invoke("userRequests:answer", { requestId, answer });
            return (res ?? undefined) as { handled?: boolean } | undefined;
          }}
          onUpdateSettings={(patch: Partial<BrowserSettings>) => {
            void api.invoke("settings:update", patch);
          }}
          onCloseSidebar={() => window.close()}
        />
      </div>
    </div>
  );
};
