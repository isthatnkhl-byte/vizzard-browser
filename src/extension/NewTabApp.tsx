import React, { useEffect, useRef, useState } from "react";
import wordmarkSrc from "../assets/vizzard-wordmark.png";
import { CompanionSlot } from "../components/CompanionSlot";
import { ParticleWordmark } from "../components/ParticleWordmark";
import { fetchDaemonHealth, installExtensionVizzardApi, type DaemonHealth } from "./bridgeClient";

installExtensionVizzardApi();

function toNavigationUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/i.test(trimmed) && !trimmed.includes(" ")) {
    return `https://${trimmed}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

export const NewTabApp: React.FC = () => {
  const [query, setQuery] = useState("");
  const [health, setHealth] = useState<DaemonHealth | null>(null);
  const searchBarRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    void fetchDaemonHealth().then(setHealth);
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const navigate = async (target: string) => {
    const dest = toNavigationUrl(target);
    if (!dest) return;
    if (typeof chrome !== "undefined" && chrome.tabs) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (active?.id) {
        await chrome.tabs.update(active.id, { url: dest });
        return;
      }
    }
    window.location.href = dest;
  };

  const handleOpenSidePanel = async () => {
    if (typeof chrome !== "undefined" && chrome.tabs) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (chrome.sidePanel?.open && active) {
        try {
          if (typeof active.windowId === "number") {
            await chrome.sidePanel.open({ windowId: active.windowId });
            return;
          }
          if (typeof active.id === "number") {
            await chrome.sidePanel.open({ tabId: active.id });
            return;
          }
        } catch {
          // Fall back via background script / tab
        }
      }
      if (chrome.runtime?.sendMessage) {
        await chrome.runtime
          .sendMessage({
            kind: "open-side-panel",
            windowId: active?.windowId,
            tabId: active?.id,
          })
          .catch(() => {});
        return;
      }
    }
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        width: "100vw",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        background:
          "radial-gradient(circle at 50% 25%, rgba(16, 185, 129, 0.12), transparent 55%), #070a0f",
        color: "#f8fafc",
        padding: "24px",
        position: "relative",
        overflow: "hidden",
      }}
    >
      <div style={{ width: "min(680px, 92vw)", display: "flex", flexDirection: "column", alignItems: "center", gap: "18px" }}>
        <div style={{ width: "100%", display: "flex", justifyContent: "center" }}>
          <ParticleWordmark
            src={wordmarkSrc}
            alt="Vizzard"
            accentHex="#10b981"
            secondaryHex="#38bdf8"
            theme="dark"
            wrapTargetRef={searchBarRef}
          />
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void navigate(query);
          }}
          style={{ width: "100%" }}
        >
          <div
            ref={searchBarRef}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              width: "100%",
              padding: "12px 16px",
              borderRadius: "16px",
              background: "rgba(15, 23, 42, 0.85)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              boxShadow: "0 18px 40px rgba(0, 0, 0, 0.45)",
            }}
          >
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search Google or enter URL..."
              autoFocus
              style={{
                flex: 1,
                background: "transparent",
                border: "none",
                outline: "none",
                color: "#f8fafc",
                fontSize: "15px",
              }}
            />
            <span
              style={{
                fontSize: "11px",
                padding: "3px 7px",
                borderRadius: "6px",
                background: "rgba(255,255,255,0.08)",
                color: "rgba(248,250,252,0.7)",
              }}
            >
              Ctrl+K
            </span>
            <button
              type="submit"
              style={{
                border: "none",
                borderRadius: "10px",
                padding: "7px 14px",
                background: "linear-gradient(135deg, #10b981, #0ea5e9)",
                color: "#fff",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Go
            </button>
          </div>
        </form>

        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", justifyContent: "center" }}>
          {[
            { label: "ChatGPT", url: "https://chatgpt.com/" },
            { label: "Google AI Studio", url: "https://aistudio.google.com/" },
            { label: "Google Accounts", url: "https://accounts.google.com/" },
            { label: "GitHub", url: "https://github.com/" },
          ].map((item) => (
            <button
              key={item.url}
              type="button"
              onClick={() => void navigate(item.url)}
              style={{
                border: "1px solid rgba(255,255,255,0.12)",
                background: "rgba(255,255,255,0.05)",
                color: "#e2e8f0",
                borderRadius: "999px",
                padding: "6px 14px",
                fontSize: "12px",
                cursor: "pointer",
              }}
            >
              {item.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void handleOpenSidePanel()}
            style={{
              border: "1px solid rgba(16, 185, 129, 0.45)",
              background: "rgba(16, 185, 129, 0.16)",
              color: "#a7f3d0",
              borderRadius: "999px",
              padding: "6px 14px",
              fontSize: "12px",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Open Vizzard AI Side Panel
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px", marginTop: "6px" }}>
          <div style={{ width: 92, height: 92 }}>
            <CompanionSlot variant="dock" status="idle" />
          </div>
          <div style={{ fontSize: "12px", color: "rgba(226, 232, 240, 0.72)" }}>
            {health?.ok
              ? `Vizzard Daemon Active (:${health.daemonPort}) | ${health.bridgeConnected ? "Chrome Debugger Bridge Ready" : "Waiting for bridge"}`
              : "Start daemon with `npm run daemon` for AI Side Panel & MCP"}
          </div>
        </div>
      </div>
    </div>
  );
};
