import { WebContentsView, screen, type BrowserWindow } from "electron";
import type {
  BrowserSettings,
  ExtensionInfo,
  InstalledWebApp,
  LayoutViewportRect,
} from "../../../shared/types";
import type { SearchSuggestionItem } from "../../../shared/searchSuggestions";

export interface OmniboxNotchState {
  tabId: string;
  url: string;
  displayUrl: string;
  title: string;
  isInternal: boolean;
  isSecure: boolean;
  isHttpWarning: boolean;
  isLoading: boolean;
  starred: boolean;
  onionAvailable: boolean;
  canInstallApp: boolean;
  installedAppId: string | null;
  searchEngine: BrowserSettings["searchEngine"];
  theme: "dark" | "light";
  accentHex: string;
  accentSecondaryHex?: string;
  focusInput?: boolean;
  selectAll?: boolean;
}

export interface ToolsNotchState {
  tabId: string;
  tabUrl: string;
  isInternal: boolean;
  isIncognito: boolean;
  theme: "dark" | "light";
  accentHex: string;
  vpnStatus: "disconnected" | "connecting" | "connected" | "error";
  vpnExitCountry?: string;
  vpnMode?: string;
  adblockEnabled: boolean;
  adblockBlockedCount: number;
  downloadsActive: number;
  downloadsTotal: number;
  zoomPercent: number;
  readerActive: boolean;
  focusMode: boolean;
  extensions: Array<Pick<ExtensionInfo, "id" | "name" | "pinned" | "iconDataUrl" | "popupPath">>;
  installedApps: Array<Pick<InstalledWebApp, "id" | "name" | "scopeOrigin" | "iconUrl">>;
  canInstallActiveApp: boolean;
}

const SHADOW_PAD_X = 34;
const SHADOW_PAD_TOP = 6;
const SHADOW_PAD_BOTTOM = 40;
const COLLAPSE_DURATION_MS = 155;
const UNHOVER_GRACE_MS = 95;
const CURSOR_POLL_MS = 50;

const OMNIBOX_MIN_WIDTH = 460;
const OMNIBOX_MAX_WIDTH = 700;
const OMNIBOX_BAR_HEIGHT = 46;
const OMNIBOX_SUGGESTION_ROW_HEIGHT = 48;
const TOOLS_CARD_WIDTH = 428;
const TOOLS_CARD_BASE_HEIGHT = 336;

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function pointInRect(
  px: number,
  py: number,
  r: { x: number; y: number; width: number; height: number },
  pad = 0,
): boolean {
  return (
    px >= r.x - pad &&
    px <= r.x + r.width + pad &&
    py >= r.y - pad &&
    py <= r.y + r.height + pad
  );
}

function buildOmniboxHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: "Inter", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;
    user-select: none;
    -webkit-font-smoothing: antialiased;
  }
  :root {
    --bg: rgba(17, 17, 24, 0.96);
    --surface: rgba(25, 25, 34, 0.98);
    --surface-hover: rgba(255, 255, 255, 0.08);
    --border: rgba(255, 255, 255, 0.14);
    --text: #f5f5f8;
    --text-muted: #9b9aa9;
    --accent: #8b5cf6;
    --accent-rgb: 139, 92, 246;
    --accent-secondary: #c084fc;
    --accent-secondary-rgb: 192, 132, 252;
    --shadow: 0 18px 34px -8px rgba(0, 0, 0, 0.52), 0 6px 14px -3px rgba(0, 0, 0, 0.34);
    --pill-bg: rgba(255, 255, 255, 0.06);
  }
  @property --omnibox-neon-angle {
    syntax: "<angle>";
    initial-value: 0deg;
    inherits: false;
  }
  @keyframes omniboxNeonOrbit {
    0% { --omnibox-neon-angle: 0deg; }
    100% { --omnibox-neon-angle: 360deg; }
  }
  body.theme-light {
    --bg: rgba(255, 255, 255, 0.98);
    --surface: rgba(248, 250, 252, 0.98);
    --surface-hover: rgba(15, 23, 42, 0.06);
    --border: rgba(15, 23, 42, 0.12);
    --text: #0f172a;
    --text-muted: #64748b;
    --shadow: 0 14px 30px -6px rgba(15, 23, 42, 0.16), 0 4px 10px -2px rgba(15, 23, 42, 0.08);
    --pill-bg: rgba(15, 23, 42, 0.05);
  }
  .shell {
    padding: ${SHADOW_PAD_TOP}px ${SHADOW_PAD_X}px ${SHADOW_PAD_BOTTOM}px;
    width: 100%;
  }
  .motion-stage {
    opacity: 0;
    transform: translate3d(0, -10px, 0) scale(0.42, 0.56);
    transform-origin: top center;
    will-change: transform, opacity;
    pointer-events: none;
    transition:
      transform 165ms cubic-bezier(0.2, 0.9, 0.25, 1),
      opacity 130ms cubic-bezier(0.2, 0.9, 0.25, 1);
  }
  .motion-stage.is-open {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1, 1);
    pointer-events: auto;
  }
  .motion-stage.is-closing {
    opacity: 0;
    transform: translate3d(0, -10px, 0) scale(0.42, 0.56);
    pointer-events: none;
    transition:
      transform 140ms cubic-bezier(0.4, 0, 1, 1),
      opacity 115ms ease-out;
  }
  .oval-orbit-ring {
    position: relative;
    isolation: isolate;
    padding: 1.5px;
    border-radius: 999px;
    background: conic-gradient(
      from var(--omnibox-neon-angle),
      rgba(var(--accent-rgb), 0.16) 0deg,
      rgba(var(--accent-rgb), 0.3) 110deg,
      var(--accent) 158deg,
      var(--accent-secondary) 182deg,
      rgba(var(--accent-rgb), 0.32) 225deg,
      rgba(var(--accent-rgb), 0.16) 360deg
    );
    animation: omniboxNeonOrbit 5.2s linear infinite;
    box-shadow:
      0 0 28px -8px rgba(var(--accent-rgb), 0.48),
      0 0 14px -5px rgba(var(--accent-secondary-rgb), 0.26),
      var(--shadow);
    transition: box-shadow 180ms ease;
  }
  .oval-orbit-ring::before {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: 999px;
    background: conic-gradient(
      from var(--omnibox-neon-angle),
      transparent 0deg,
      transparent 125deg,
      rgba(var(--accent-rgb), 0.36) 168deg,
      rgba(var(--accent-secondary-rgb), 0.28) 188deg,
      transparent 230deg,
      transparent 360deg
    );
    filter: blur(11px);
    opacity: 0.78;
    pointer-events: none;
    z-index: -1;
  }
  .oval-orbit-ring:hover,
  .oval-orbit-ring.editing {
    animation-duration: 3.1s;
    box-shadow:
      0 0 38px -6px rgba(var(--accent-rgb), 0.65),
      0 0 18px -4px rgba(var(--accent-secondary-rgb), 0.36),
      var(--shadow);
  }
  .oval-bar {
    height: ${OMNIBOX_BAR_HEIGHT - 3}px;
    width: 100%;
    border-radius: 999px;
    background: var(--bg);
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 8px 0 10px;
  }
  .icon-btn {
    width: 30px;
    height: 30px;
    border-radius: 999px;
    border: none;
    background: transparent;
    color: var(--text-muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 110ms ease, color 110ms ease;
  }
  .icon-btn:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  .icon-btn.secure { color: #10b981; }
  .icon-btn.warn { color: #f59e0b; }
  .icon-btn.starred { color: #f59e0b; }
  .icon-btn.go-btn {
    background: var(--accent);
    color: #ffffff;
  }
  .icon-btn.go-btn:hover {
    filter: brightness(1.08);
    background: var(--accent);
    color: #ffffff;
  }
  .pill-btn {
    height: 26px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--pill-bg);
    color: var(--text);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    transition: background 110ms ease, border-color 110ms ease;
  }
  .pill-btn:hover {
    background: var(--surface-hover);
    border-color: var(--accent);
  }
  .pill-btn.onion {
    border-color: rgba(139, 92, 246, 0.45);
    color: #c4b5fd;
  }
  body.theme-light .pill-btn.onion {
    color: #6d28d9;
  }
  .input-wrap {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
  }
  #url-input {
    width: 100%;
    border: none;
    outline: none;
    background: transparent;
    color: var(--text);
    font-family: inherit;
    font-size: 13px;
    font-weight: 450;
    letter-spacing: -0.005em;
    user-select: text;
  }
  #url-input::placeholder {
    color: var(--text-muted);
  }
  .suggestions {
    margin-top: 8px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 18px;
    box-shadow: var(--shadow);
    padding: 6px;
    display: none;
    flex-direction: column;
    gap: 2px;
    max-height: 278px;
    overflow-y: auto;
  }
  .suggestions.open {
    display: flex;
  }
  .sug-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 12px;
    border: none;
    background: transparent;
    color: var(--text);
    width: 100%;
    text-align: left;
    cursor: pointer;
    transition: background 95ms ease;
  }
  .sug-row:hover, .sug-row.selected {
    background: var(--surface-hover);
  }
  .sug-row.selected {
    outline: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .sug-icon {
    width: 24px;
    height: 24px;
    border-radius: 8px;
    background: var(--pill-bg);
    color: var(--text-muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .sug-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .sug-title {
    font-size: 12.5px;
    font-weight: 550;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sug-sub {
    font-size: 11px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sug-badge {
    font-size: 10px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--pill-bg);
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.03em;
    flex-shrink: 0;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="shell" id="shell">
    <div class="motion-stage" id="motion-stage">
      <div class="oval-orbit-ring" id="orbit-ring">
        <form class="oval-bar" id="oval-form">
          <button type="button" class="icon-btn" id="sec-btn" title="Site security and permissions"></button>
          <div class="input-wrap">
            <input id="url-input" type="text" autocomplete="off" spellcheck="false" placeholder="Search Vizzard or enter URL..." />
          </div>
          <button type="button" class="pill-btn onion hidden" id="onion-btn" title="Open .onion service">.onion</button>
          <button type="button" class="pill-btn hidden" id="app-btn" title="Install or open Web App">App</button>
          <button type="button" class="icon-btn" id="star-btn" title="Bookmark current page"></button>
          <button type="submit" class="icon-btn go-btn" id="go-btn" title="Navigate">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
          </button>
        </form>
      </div>
      <div class="suggestions" id="suggestions"></div>
    </div>
  </div>
<script>
  const send = (payload) => {
    window.__vizzardPopover?.sendAction({ scope: "omnibox-notch", ...payload });
  };
  let state = null;
  let suggestions = [];
  let selectedIdx = -1;
  let dirty = false;

  const stage = document.getElementById("motion-stage");
  const orbitRing = document.getElementById("orbit-ring");
  const form = document.getElementById("oval-form");
  const secBtn = document.getElementById("sec-btn");
  const input = document.getElementById("url-input");
  const onionBtn = document.getElementById("onion-btn");
  const appBtn = document.getElementById("app-btn");
  const starBtn = document.getElementById("star-btn");
  const sugBox = document.getElementById("suggestions");

  const ICONS = {
    lock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    warn: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    search: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
    starEmpty: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
    starFilled: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
    globe: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>',
    history: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
    tab: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="14" x="3" y="5" rx="2"/><path d="M3 9h18"/></svg>'
  };

  function iconForKind(kind) {
    if (kind === "tab") return ICONS.tab;
    if (kind === "bookmark") return ICONS.starFilled;
    if (kind === "history") return ICONS.history;
    if (kind === "query" || kind === "search") return ICONS.search;
    return ICONS.globe;
  }

  function renderSuggestions() {
    sugBox.innerHTML = "";
    if (!suggestions.length) {
      sugBox.classList.remove("open");
      return;
    }
    sugBox.classList.add("open");
    suggestions.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sug-row" + (idx === selectedIdx ? " selected" : "");
      const iconWrap = document.createElement("span");
      iconWrap.className = "sug-icon";
      iconWrap.innerHTML = iconForKind(item.kind);
      const main = document.createElement("span");
      main.className = "sug-main";
      const t = document.createElement("span");
      t.className = "sug-title";
      t.textContent = item.label || item.queryText || "";
      const sub = document.createElement("span");
      sub.className = "sug-sub";
      sub.textContent = item.subtitle || item.targetUrl || (item.kind === "search" || item.kind === "query" ? "Search web" : item.queryText || "");
      main.appendChild(t);
      main.appendChild(sub);
      const badge = document.createElement("span");
      badge.className = "sug-badge";
      badge.textContent = item.kind === "tab" ? "Tab" : item.kind;
      btn.appendChild(iconWrap);
      btn.appendChild(main);
      btn.appendChild(badge);
      btn.addEventListener("mouseenter", () => {
        selectedIdx = idx;
        Array.from(sugBox.children).forEach((el, cIdx) => {
          el.classList.toggle("selected", cIdx === idx);
        });
      });
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        send({ type: "pick-suggestion", item });
      });
      sugBox.appendChild(btn);
    });
  }

  window.__setNotchOpen = (open) => {
    if (open) {
      const alreadyVisible = stage.classList.contains("is-open") && !stage.classList.contains("is-closing");
      if (!alreadyVisible) {
        stage.classList.remove("is-closing", "is-open");
        void stage.offsetWidth;
        requestAnimationFrame(() => stage.classList.add("is-open"));
      }
    } else {
      stage.classList.remove("is-open");
      stage.classList.add("is-closing");
    }
  };

  function hexToRgbTuple(hex, fallback) {
    if (typeof hex !== "string") return fallback;
    const clean = hex.trim().replace(/^#/, "");
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback;
    const n = parseInt(clean, 16);
    return ((n >> 16) & 255) + ", " + ((n >> 8) & 255) + ", " + (n & 255);
  }

  window.__applyOmniboxState = (next) => {
    const prevTab = state?.tabId;
    const prevDisplay = state?.displayUrl;
    state = next;
    document.body.classList.toggle("theme-light", next.theme === "light");
    const primaryHex = next.accentHex || "#8b5cf6";
    const secondaryHex = next.accentSecondaryHex || primaryHex;
    document.documentElement.style.setProperty("--accent", primaryHex);
    document.documentElement.style.setProperty("--accent-rgb", hexToRgbTuple(primaryHex, "139, 92, 246"));
    document.documentElement.style.setProperty("--accent-secondary", secondaryHex);
    document.documentElement.style.setProperty("--accent-secondary-rgb", hexToRgbTuple(secondaryHex, "192, 132, 252"));

    secBtn.className = "icon-btn " + (next.isHttpWarning ? "warn" : next.isSecure ? "secure" : "");
    secBtn.innerHTML = next.isHttpWarning ? ICONS.warn : next.isSecure ? ICONS.lock : ICONS.search;

    starBtn.className = "icon-btn " + (next.starred ? "starred" : "");
    starBtn.innerHTML = next.starred ? ICONS.starFilled : ICONS.starEmpty;
    starBtn.classList.toggle("hidden", !!next.isInternal);

    onionBtn.classList.toggle("hidden", !next.onionAvailable);
    if (next.installedAppId) {
      appBtn.textContent = "Open App";
      appBtn.classList.remove("hidden");
    } else if (next.canInstallApp) {
      appBtn.textContent = "Install App";
      appBtn.classList.remove("hidden");
    } else {
      appBtn.classList.add("hidden");
    }

    suggestions = [];
    selectedIdx = -1;
    renderSuggestions();

    if (!dirty || prevTab !== next.tabId || prevDisplay !== next.displayUrl) {
      input.value = next.displayUrl || "";
      dirty = false;
    }

    window.__setNotchOpen(true);

    if (next.focusInput) {
      dirty = false;
      orbitRing.classList.add("editing");
      form.classList.add("editing");
      setTimeout(() => {
        input.focus();
        if (next.selectAll !== false) input.select();
      }, 20);
    }
  };

  window.__applyOmniboxSuggestions = (items) => {
    suggestions = Array.isArray(items) ? items : [];
    selectedIdx = -1;
    renderSuggestions();
  };

  secBtn.addEventListener("click", () => send({ type: "open-siteinfo" }));
  starBtn.addEventListener("click", () => send({ type: "toggle-bookmark" }));
  onionBtn.addEventListener("click", () => send({ type: "open-onion" }));
  appBtn.addEventListener("click", () => send({ type: "app-action" }));

  input.addEventListener("focus", () => {
    orbitRing.classList.add("editing");
    form.classList.add("editing");
    send({ type: "editing", active: true });
  });
  input.addEventListener("blur", () => {
    orbitRing.classList.remove("editing");
    form.classList.remove("editing");
    dirty = false;
    send({ type: "editing", active: false });
  });
  input.addEventListener("input", () => {
    dirty = true;
    send({ type: "query", value: input.value });
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      dirty = false;
      send({ type: "close" });
      return;
    }
    if (e.key === "ArrowDown" && suggestions.length > 0) {
      e.preventDefault();
      selectedIdx = (selectedIdx + 1) % suggestions.length;
      renderSuggestions();
      return;
    }
    if (e.key === "ArrowUp" && suggestions.length > 0) {
      e.preventDefault();
      selectedIdx = selectedIdx <= 0 ? suggestions.length - 1 : selectedIdx - 1;
      renderSuggestions();
      return;
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (selectedIdx >= 0 && suggestions[selectedIdx]) {
      send({ type: "pick-suggestion", item: suggestions[selectedIdx] });
      return;
    }
    const raw = input.value.trim();
    if (raw) send({ type: "navigate", value: raw });
  });
</script>
</body>
</html>`;
}

function buildToolsHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: "Inter", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;
    user-select: none;
    -webkit-font-smoothing: antialiased;
  }
  :root {
    --bg: rgba(14, 14, 16, 0.78);
    --surface: rgba(255, 255, 255, 0.045);
    --surface-hover: rgba(255, 255, 255, 0.09);
    --border: rgba(255, 255, 255, 0.11);
    --divider: rgba(255, 255, 255, 0.085);
    --text: rgba(248, 248, 250, 0.96);
    --text-soft: rgba(248, 248, 250, 0.76);
    --text-muted: rgba(255, 255, 255, 0.44);
    --accent: #ffffff;
    --shadow: 0 22px 48px -12px rgba(0, 0, 0, 0.62), 0 6px 18px -4px rgba(0, 0, 0, 0.4);
  }
  .shell {
    padding: 4px 14px ${SHADOW_PAD_BOTTOM}px ${SHADOW_PAD_X}px;
    width: 100%;
  }
  .motion-stage {
    opacity: 0;
    transform: translate3d(0, -8px, 0) scale(0.95);
    transform-origin: top right;
    will-change: transform, opacity;
    pointer-events: none;
    transition:
      transform 160ms cubic-bezier(0.2, 0.9, 0.25, 1),
      opacity 130ms cubic-bezier(0.2, 0.9, 0.25, 1);
  }
  .motion-stage.is-open {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
    pointer-events: auto;
  }
  .motion-stage.is-closing {
    opacity: 0;
    transform: translate3d(0, -8px, 0) scale(0.95);
    pointer-events: none;
    transition:
      transform 130ms cubic-bezier(0.4, 0, 1, 1),
      opacity 110ms ease-out;
  }
  .card {
    background: var(--bg);
    backdrop-filter: blur(26px) saturate(145%);
    -webkit-backdrop-filter: blur(26px) saturate(145%);
    border: 1px solid var(--border);
    border-radius: 18px;
    box-shadow: var(--shadow);
    padding: 16px 18px 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-height: 490px;
    overflow-y: auto;
  }
  .columns {
    display: grid;
    grid-template-columns: 1fr 1px 1fr;
    gap: 0 14px;
    align-items: stretch;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .col-divider {
    width: 1px;
    background: var(--divider);
    margin: 2px 0;
  }
  .col-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 6px 8px;
  }
  .col-title {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .incog-tag {
    font-size: 10px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    color: var(--text);
  }
  .opt-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
  }
  .opt-row {
    width: 100%;
    border: none;
    background: transparent;
    color: var(--text-soft);
    border-radius: 10px;
    padding: 7px 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    text-align: left;
    transition: background 110ms ease, color 110ms ease;
  }
  .opt-row:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  .opt-row.active {
    color: var(--text);
    font-weight: 600;
  }
  .opt-left {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  .opt-check {
    width: 14px;
    height: 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: var(--text);
    opacity: 0;
  }
  .opt-row.active .opt-check {
    opacity: 1;
  }
  .opt-ico {
    width: 15px;
    height: 15px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: var(--text-muted);
  }
  .opt-row:hover .opt-ico,
  .opt-row.active .opt-ico {
    color: var(--text);
  }
  .opt-label {
    font-size: 13px;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .opt-meta {
    font-size: 11px;
    color: var(--text-muted);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .col-footer {
    margin-top: 8px;
    padding-top: 2px;
  }
  .outline-pill {
    width: 100%;
    height: 34px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.025);
    color: var(--text-soft);
    font-size: 12px;
    font-weight: 500;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    cursor: pointer;
    transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
  }
  .outline-pill:hover {
    background: var(--surface-hover);
    border-color: rgba(255, 255, 255, 0.22);
    color: var(--text);
  }
  .outline-pill.dashed {
    border-style: dashed;
  }
  .zoom-pill {
    width: 100%;
    height: 34px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.025);
    padding: 0 6px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
  }
  .zoom-btn {
    height: 24px;
    min-width: 28px;
    padding: 0 6px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: var(--text-soft);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 100ms ease, color 100ms ease;
  }
  .zoom-btn:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  .ext-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding-top: 2px;
  }
  .ext-chip {
    height: 26px;
    max-width: 126px;
    padding: 0 8px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-soft);
    font-size: 11px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
  }
  .ext-chip:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  .ext-chip img { width: 13px; height: 13px; border-radius: 3px; object-fit: contain; }
  .ext-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bottom-sep {
    height: 1px;
    background: var(--divider);
    margin: 0 -2px;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="shell" id="shell">
    <div class="motion-stage" id="motion-stage">
      <div class="card" id="card">
        <div class="columns">
          <div class="col">
            <div class="col-head">
              <span class="col-title">Controls</span>
              <span class="incog-tag hidden" id="incog-tag">Incognito</span>
            </div>
            <div class="opt-list" id="quick-grid"></div>
            <div class="col-footer">
              <div class="zoom-pill" aria-label="Page Zoom">
                <button type="button" class="zoom-btn" id="zoom-out" title="Zoom out">-</button>
                <button type="button" class="zoom-btn" id="zoom-reset" title="Reset zoom">100%</button>
                <button type="button" class="zoom-btn" id="zoom-in" title="Zoom in">+</button>
                <button type="button" class="zoom-btn" id="devtools-btn" title="Developer Tools">&lt;/&gt;</button>
              </div>
            </div>
          </div>
          <div class="col-divider"></div>
          <div class="col">
            <div class="col-head">
              <span class="col-title">Browser</span>
            </div>
            <div class="opt-list" id="menu-list"></div>
            <div class="col-footer">
              <button type="button" class="outline-pill dashed" id="incog-btn"></button>
            </div>
          </div>
        </div>
        <div class="ext-strip hidden" id="ext-strip"></div>
        <div class="bottom-sep"></div>
        <button type="button" class="outline-pill" id="settings-btn"></button>
      </div>
    </div>
  </div>
<script>
  const send = (payload) => {
    window.__vizzardPopover?.sendAction({ scope: "tools-notch", ...payload });
  };
  let state = null;
  const stage = document.getElementById("motion-stage");
  const incogTag = document.getElementById("incog-tag");
  const quickGrid = document.getElementById("quick-grid");
  const zoomReset = document.getElementById("zoom-reset");
  const extStrip = document.getElementById("ext-strip");
  const menuList = document.getElementById("menu-list");
  const incogBtn = document.getElementById("incog-btn");
  const settingsBtn = document.getElementById("settings-btn");

  const SVG = {
    check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    vpn: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>',
    shield: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>',
    reader: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>',
    focus: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
    downloads: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>',
    apps: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1.5"/><rect width="7" height="7" x="14" y="3" rx="1.5"/><rect width="7" height="7" x="14" y="14" rx="1.5"/><rect width="7" height="7" x="3" y="14" rx="1.5"/></svg>',
    ext: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.704 1.704a2.4 2.4 0 0 1-.704 1.704l-1.568 1.568c-.23.23-.338.556-.289.878l.195 1.281a2 2 0 0 1-1.977 2.304h-1.298a1.2 1.2 0 0 0-.848.352l-.918.918a2 2 0 0 1-2.828 0l-.918-.918a1.2 1.2 0 0 0-.848-.352H8.485a2 2 0 0 1-1.977-2.304l.195-1.281a1.2 1.2 0 0 0-.289-.878L4.846 13.7a2.4 2.4 0 0 1 0-3.408l1.568-1.568c.23-.23.338-.556.289-.878L6.508 6.565A2 2 0 0 1 8.485 4.26h1.298c.318 0 .624-.126.848-.352l.918-.918a2 2 0 0 1 2.828 0l.918.918c.224.226.53.352.848.352h1.298a2 2 0 0 1 1.977 2.304z"/></svg>',
    history: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>',
    vault: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    incog: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    settings: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>'
  };

  function makeControlRow(title, meta, iconSvg, active, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "opt-row" + (active ? " active" : "");
    btn.innerHTML = '<span class="opt-left"><span class="opt-check">' + SVG.check + '</span><span class="opt-ico">' + iconSvg + '</span><span class="opt-label"></span></span><span class="opt-meta"></span>';
    btn.querySelector(".opt-label").textContent = title;
    btn.querySelector(".opt-meta").textContent = meta || "";
    btn.addEventListener("click", onClick);
    return btn;
  }

  function makeNavRow(label, badge, iconSvg, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "opt-row";
    btn.innerHTML = '<span class="opt-left"><span class="opt-ico">' + iconSvg + '</span><span class="opt-label"></span></span><span class="opt-meta"></span>';
    btn.querySelector(".opt-label").textContent = label;
    btn.querySelector(".opt-meta").textContent = badge || "";
    btn.addEventListener("click", onClick);
    return btn;
  }

  window.__setNotchOpen = (open) => {
    if (open) {
      const alreadyVisible = stage.classList.contains("is-open") && !stage.classList.contains("is-closing");
      if (!alreadyVisible) {
        stage.classList.remove("is-closing", "is-open");
        void stage.offsetWidth;
        requestAnimationFrame(() => stage.classList.add("is-open"));
      }
    } else {
      stage.classList.remove("is-open");
      stage.classList.add("is-closing");
    }
  };

  window.__applyToolsState = (next) => {
    state = next;
    incogTag.classList.toggle("hidden", !next.isIncognito);
    zoomReset.textContent = Math.round(next.zoomPercent || 100) + "%";

    quickGrid.innerHTML = "";
    const vpnActive = next.vpnStatus === "connected" || next.vpnStatus === "connecting";
    const vpnMeta = next.vpnStatus === "connected"
      ? (next.vpnExitCountry || "On")
      : next.vpnStatus === "connecting"
        ? "..."
        : "Off";
    quickGrid.appendChild(makeControlRow("VPN / Tor", vpnMeta, SVG.vpn, vpnActive, () => {
      send({ type: "open-drawer", drawer: "vpn" });
    }));
    quickGrid.appendChild(makeControlRow(
      "Shield",
      next.adblockEnabled ? String(next.adblockBlockedCount || 0) : "Off",
      SVG.shield,
      next.adblockEnabled,
      () => send({ type: "open-drawer", drawer: "shield" }),
    ));
    quickGrid.appendChild(makeControlRow(
      "Reader",
      next.readerActive ? "On" : "",
      SVG.reader,
      next.readerActive,
      () => send({ type: "toggle-reader" }),
    ));
    quickGrid.appendChild(makeControlRow(
      "Focus",
      next.focusMode ? "On" : "",
      SVG.focus,
      next.focusMode,
      () => send({ type: "toggle-focus" }),
    ));

    extStrip.innerHTML = "";
    const exts = Array.isArray(next.extensions) ? next.extensions.slice(0, 6) : [];
    if (exts.length > 0) {
      extStrip.classList.remove("hidden");
      exts.forEach((ext) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "ext-chip";
        if (typeof ext.iconDataUrl === "string" && ext.iconDataUrl.startsWith("data:image/")) {
          const img = document.createElement("img");
          img.src = ext.iconDataUrl;
          chip.appendChild(img);
        }
        const label = document.createElement("span");
        label.textContent = ext.name;
        chip.appendChild(label);
        chip.addEventListener("click", () => send({ type: "open-extension", extensionId: ext.id }));
        extStrip.appendChild(chip);
      });
    } else {
      extStrip.classList.add("hidden");
    }

    menuList.innerHTML = "";
    const dlBadge = next.downloadsActive > 0
      ? (next.downloadsActive + " active")
      : (next.downloadsTotal > 0 ? String(next.downloadsTotal) : "");
    menuList.appendChild(makeNavRow("Downloads", dlBadge, SVG.downloads, () => {
      send({ type: "open-url", url: "vizzard://downloads" });
    }));
    menuList.appendChild(makeNavRow(
      next.canInstallActiveApp ? "Install App" : "Web Apps",
      next.installedApps.length ? String(next.installedApps.length) : "",
      SVG.apps,
      () => send({ type: next.canInstallActiveApp ? "install-active-app" : "open-apps" }),
    ));
    menuList.appendChild(makeNavRow(
      "Extensions",
      next.extensions.length ? String(next.extensions.length) : "",
      SVG.ext,
      () => send({ type: "open-drawer", drawer: "extensions" }),
    ));
    menuList.appendChild(makeNavRow("Password Vault", "", SVG.vault, () => {
      send({ type: "open-drawer", drawer: "vault" });
    }));
    menuList.appendChild(makeNavRow("History", "", SVG.history, () => {
      send({ type: "open-url", url: "vizzard://history" });
    }));

    incogBtn.innerHTML = SVG.incog + "<span>" + (next.isIncognito ? "Browse Time" : "New Incognito") + "</span>";
    incogBtn.onclick = () => {
      if (next.isIncognito) {
        send({ type: "open-url", url: "vizzard://browsetime" });
      } else {
        send({ type: "new-incognito" });
      }
    };

    settingsBtn.innerHTML = SVG.settings + "<span>Settings</span>";
    settingsBtn.onclick = () => send({ type: "open-url", url: "vizzard://settings" });

    window.__setNotchOpen(true);
  };

  document.getElementById("zoom-out").addEventListener("click", () => send({ type: "zoom", delta: -1 }));
  document.getElementById("zoom-reset").addEventListener("click", () => send({ type: "zoom", delta: 0 }));
  document.getElementById("zoom-in").addEventListener("click", () => send({ type: "zoom", delta: 1 }));
  document.getElementById("devtools-btn").addEventListener("click", () => send({ type: "devtools" }));
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") send({ type: "close" });
  });
</script>
</body>
</html>`;
}

class BaseTopNotchOverlay {
  protected view: WebContentsView | null = null;
  protected readyPromise: Promise<void> | null = null;
  protected visible = false;
  protected isCollapsing = false;
  protected hideFinalizeTimer: NodeJS.Timeout | null = null;
  protected cursorPollTimer: NodeJS.Timeout | null = null;
  protected idleDestroyTimer: NodeJS.Timeout | null = null;
  private static readonly IDLE_DESTROY_MS = 30_000;
  protected outsideSinceMs: number | null = null;
  protected triggerRectDip: LayoutViewportRect = { x: 0, y: 0, width: 100, height: 20 };
  protected cardRectDip: LayoutViewportRect = { x: 0, y: 0, width: 300, height: 48 };

  constructor(
    protected readonly parentWindow: BrowserWindow,
    protected readonly preloadPath: string,
    private readonly htmlFactory: () => string,
  ) {}

  get webContentsId(): number | null {
    if (!this.view || this.view.webContents.isDestroyed()) return null;
    return this.view.webContents.id;
  }

  isOpen(): boolean {
    return this.visible && !this.isCollapsing;
  }

  warmUp(): void {
    void this.ensureReady();
  }

  protected isLockedOpen(): boolean {
    return false;
  }

  protected onCollapsedNow(): void {
    // Subclass cleanup hook
  }

  protected async ensureReady(): Promise<WebContentsView | null> {
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    if (this.parentWindow.isDestroyed()) return null;
    if (this.view && !this.view.webContents.isDestroyed() && this.readyPromise) {
      await this.readyPromise;
      return this.view;
    }

    const view = new WebContentsView({
      webPreferences: {
        preload: this.preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        transparent: true,
      },
    });
    view.setBackgroundColor("#00000000");
    this.view = view;
    view.webContents.on("blur", () => {
      if (this.visible && !this.isCollapsing) {
        this.hide();
      }
    });
    const html = this.htmlFactory();
    this.readyPromise = view.webContents
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch(() => {});
    await this.readyPromise;
    return this.view;
  }

  protected attachAndBound(bounds: { x: number; y: number; width: number; height: number }): void {
    if (this.parentWindow.isDestroyed() || !this.view || this.view.webContents.isDestroyed()) return;
    const isAlreadyAttached = this.visible;
    if (!isAlreadyAttached) {
      try {
        this.parentWindow.contentView.removeChildView(this.view);
      } catch {
        // Not currently attached
      }
      this.parentWindow.contentView.addChildView(this.view);
    } else {
      // Ensure top Z-order if another view was added
      try {
        this.parentWindow.contentView.addChildView(this.view);
      } catch {
        // Ignore if already attached
      }
    }
    this.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(120, Math.round(bounds.width)),
      height: Math.max(60, Math.round(bounds.height)),
    });
    this.visible = true;
    this.isCollapsing = false;
    this.outsideSinceMs = null;
    this.startCursorWatchdog();
  }

  protected clearHideTimers(): void {
    if (this.hideFinalizeTimer) {
      clearTimeout(this.hideFinalizeTimer);
      this.hideFinalizeTimer = null;
    }
    this.isCollapsing = false;
  }

  protected stopCursorWatchdog(): void {
    if (this.cursorPollTimer) {
      clearInterval(this.cursorPollTimer);
      this.cursorPollTimer = null;
    }
    this.outsideSinceMs = null;
  }

  protected startCursorWatchdog(): void {
    this.stopCursorWatchdog();
    this.cursorPollTimer = setInterval(() => {
      if (!this.visible || this.isCollapsing || this.parentWindow.isDestroyed()) {
        this.stopCursorWatchdog();
        return;
      }
      if (this.isLockedOpen()) {
        this.outsideSinceMs = null;
        return;
      }
      try {
        const winBounds = this.parentWindow.getContentBounds();
        const cursor = screen.getCursorScreenPoint();
        const relX = cursor.x - winBounds.x;
        const relY = cursor.y - winBounds.y;
        const insideCard = pointInRect(relX, relY, this.cardRectDip, 10);
        const insideTrigger = pointInRect(relX, relY, this.triggerRectDip, 8);
        if (insideCard || insideTrigger) {
          this.outsideSinceMs = null;
          return;
        }
        const now = Date.now();
        if (this.outsideSinceMs === null) {
          this.outsideSinceMs = now;
        } else if (now - this.outsideSinceMs >= UNHOVER_GRACE_MS) {
          this.hide();
        }
      } catch {
        // Ignore transient screen query issues
      }
    }, CURSOR_POLL_MS);
  }

  /**
   * Smoothly animates the notch collapsing back before removing its child WebContentsView.
   */
  hide(immediate = false): void {
    this.stopCursorWatchdog();
    if (!this.visible) return;
    if (immediate || !this.view || this.view.webContents.isDestroyed() || this.parentWindow.isDestroyed()) {
      this.finalizeHide();
      return;
    }
    if (this.isCollapsing) return;
    this.isCollapsing = true;
    this.onCollapsedNow();
    void this.view.webContents.executeJavaScript("window.__setNotchOpen?.(false);").catch(() => {});
    if (this.hideFinalizeTimer) clearTimeout(this.hideFinalizeTimer);
    this.hideFinalizeTimer = setTimeout(() => {
      this.finalizeHide();
    }, COLLAPSE_DURATION_MS);
  }

  private finalizeHide(): void {
    this.clearHideTimers();
    this.stopCursorWatchdog();
    this.visible = false;
    this.onCollapsedNow();
    if (this.parentWindow.isDestroyed() || !this.view || this.view.webContents.isDestroyed()) return;
    try {
      this.parentWindow.contentView.removeChildView(this.view);
    } catch {
      // Already detached
    }
    if (this.idleDestroyTimer) clearTimeout(this.idleDestroyTimer);
    this.idleDestroyTimer = setTimeout(() => {
      this.idleDestroyTimer = null;
      if (!this.visible && !this.isCollapsing) {
        this.destroy();
      }
    }, BaseTopNotchOverlay.IDLE_DESTROY_MS);
  }

  destroy(): void {
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    this.finalizeHide();
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    if (this.view && !this.view.webContents.isDestroyed()) {
      (this.view.webContents as unknown as { destroy?: () => void }).destroy?.();
    }
    this.view = null;
    this.readyPromise = null;
  }
}

export class OmniboxNotchController extends BaseTopNotchOverlay {
  private suggestionCount = 0;
  private editingPinned = false;

  constructor(parentWindow: BrowserWindow, preloadPath: string) {
    super(parentWindow, preloadPath, buildOmniboxHtml);
  }

  protected override isLockedOpen(): boolean {
    return this.editingPinned;
  }

  protected override onCollapsedNow(): void {
    this.editingPinned = false;
    this.suggestionCount = 0;
  }

  private computeBounds(): { x: number; y: number; width: number; height: number } {
    const content = this.parentWindow.isDestroyed()
      ? { width: 1280, height: 800 }
      : this.parentWindow.getContentBounds();
    const cardWidth = Math.max(
      Math.min(OMNIBOX_MIN_WIDTH, Math.max(320, content.width - 64)),
      Math.min(OMNIBOX_MAX_WIDTH, Math.round(content.width * 0.56)),
    );
    const centerX = this.triggerRectDip.x + this.triggerRectDip.width / 2;
    const cardX = Math.max(
      14,
      Math.min(content.width - cardWidth - 14, Math.round(centerX - cardWidth / 2)),
    );
    const cardY = Math.max(2, Math.round(this.triggerRectDip.y + 4));
    const sugHeight =
      this.suggestionCount > 0 ? Math.min(286, this.suggestionCount * OMNIBOX_SUGGESTION_ROW_HEIGHT + 14) : 0;
    const cardHeight = OMNIBOX_BAR_HEIGHT + sugHeight;
    this.cardRectDip = { x: cardX, y: cardY, width: cardWidth, height: cardHeight };

    const viewX = Math.max(0, cardX - SHADOW_PAD_X);
    const viewY = Math.max(0, cardY - SHADOW_PAD_TOP);
    const viewWidth = Math.min(content.width - viewX, cardWidth + SHADOW_PAD_X * 2);
    const viewHeight = Math.min(content.height - viewY, cardHeight + SHADOW_PAD_TOP + SHADOW_PAD_BOTTOM);
    return { x: viewX, y: viewY, width: viewWidth, height: viewHeight };
  }

  async show(anchorRect: LayoutViewportRect, state: OmniboxNotchState): Promise<void> {
    this.clearHideTimers();
    this.triggerRectDip = anchorRect;
    if (state.focusInput) {
      this.editingPinned = true;
    }
    const view = await this.ensureReady();
    if (!view || view.webContents.isDestroyed()) return;
    this.suggestionCount = 0;
    this.attachAndBound(this.computeBounds());
    await view.webContents
      .executeJavaScript(`window.__applyOmniboxSuggestions?.([]);window.__applyOmniboxState?.(${escapeScriptJson(state)});`)
      .catch(() => {});
    if (state.focusInput) {
      view.webContents.focus();
    }
  }

  async setSuggestions(items: SearchSuggestionItem[]): Promise<void> {
    this.suggestionCount = Math.min(items.length, 6);
    if (!this.view || this.view.webContents.isDestroyed() || !this.visible) return;
    this.attachAndBound(this.computeBounds());
    await this.view.webContents
      .executeJavaScript(`window.__applyOmniboxSuggestions?.(${escapeScriptJson(items.slice(0, 6))});`)
      .catch(() => {});
  }

  setTriggerHovered(hovered: boolean): void {
    if (hovered) {
      this.clearHideTimers();
      this.outsideSinceMs = null;
    }
  }

  setEditing(active: boolean): void {
    this.editingPinned = active;
    if (active) {
      this.clearHideTimers();
      this.outsideSinceMs = null;
    }
  }
}

export class ToolsNotchController extends BaseTopNotchOverlay {
  private pinned = false;
  private lastState: ToolsNotchState | null = null;

  constructor(parentWindow: BrowserWindow, preloadPath: string) {
    super(parentWindow, preloadPath, buildToolsHtml);
  }

  protected override isLockedOpen(): boolean {
    return this.pinned;
  }

  protected override onCollapsedNow(): void {
    this.pinned = false;
  }

  private computeBounds(state?: ToolsNotchState | null): {
    x: number;
    y: number;
    width: number;
    height: number;
  } {
    const content = this.parentWindow.isDestroyed()
      ? { width: 1280, height: 800 }
      : this.parentWindow.getContentBounds();
    const cardWidth = Math.min(TOOLS_CARD_WIDTH, Math.max(240, content.width - 24));
    const rightEdge = this.triggerRectDip.x + this.triggerRectDip.width;
    const cardX = Math.max(10, Math.min(content.width - cardWidth - 14, Math.round(rightEdge - cardWidth)));
    const cardY = Math.max(2, Math.round(this.triggerRectDip.y + this.triggerRectDip.height + 2));
    const extHeight = state && state.extensions.length > 0 ? 44 : 0;
    const cardHeight = Math.min(Math.max(220, content.height - cardY - 12), TOOLS_CARD_BASE_HEIGHT + extHeight);
    this.cardRectDip = { x: cardX, y: cardY, width: cardWidth, height: cardHeight };

    const viewX = Math.max(0, cardX - SHADOW_PAD_X);
    const viewY = Math.max(0, cardY - 4);
    const viewWidth = Math.min(content.width - viewX, cardWidth + SHADOW_PAD_X + 14);
    const viewHeight = Math.min(content.height - viewY, cardHeight + SHADOW_PAD_BOTTOM);
    return { x: viewX, y: viewY, width: viewWidth, height: viewHeight };
  }

  async show(anchorRect: LayoutViewportRect, state: ToolsNotchState, pin = false): Promise<void> {
    this.clearHideTimers();
    this.triggerRectDip = anchorRect;
    if (pin) this.pinned = true;
    this.lastState = state;
    const view = await this.ensureReady();
    if (!view || view.webContents.isDestroyed()) return;
    this.attachAndBound(this.computeBounds(state));
    await view.webContents
      .executeJavaScript(`window.__applyToolsState?.(${escapeScriptJson(state)});`)
      .catch(() => {});
  }

  async refreshState(state: ToolsNotchState): Promise<void> {
    this.lastState = state;
    if (!this.visible || this.isCollapsing || !this.view || this.view.webContents.isDestroyed()) return;
    this.attachAndBound(this.computeBounds(state));
    await this.view.webContents
      .executeJavaScript(`window.__applyToolsState?.(${escapeScriptJson(state)});`)
      .catch(() => {});
  }

  setTriggerHovered(hovered: boolean): void {
    if (hovered) {
      this.clearHideTimers();
      this.outsideSinceMs = null;
    }
  }

  getLastState(): ToolsNotchState | null {
    return this.lastState;
  }
}
