import { BrowserWindow, WebContentsView } from "electron";
import type { LayoutViewportRect } from "../../../shared/types";
import type { SearchSuggestionItem } from "../../../shared/searchSuggestions";

export interface OmniboxSuggestOverlayPayload {
  items: SearchSuggestionItem[];
  selectedIndex: number;
  theme: "dark" | "light";
  isIncognito?: boolean;
  accentHex?: string;
}

const OMNIBOX_SUGGEST_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: "Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .panel {
    width: 100%;
    height: 100%;
    border-radius: 16px;
    background: rgba(20, 21, 30, 0.96);
    color: #f4f4f8;
    border: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: 0 16px 40px -8px rgba(0, 0, 0, 0.58);
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 4px 0;
  }
  .panel::-webkit-scrollbar { width: 5px; }
  .panel::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.14);
    border-radius: 999px;
  }
  .panel.light {
    background: rgba(255, 255, 255, 0.98);
    color: #0f172a;
    border-color: rgba(15, 23, 42, 0.1);
    box-shadow: 0 16px 36px -8px rgba(15, 23, 42, 0.18);
  }
  .panel.light::-webkit-scrollbar-thumb {
    background: rgba(15, 23, 42, 0.14);
  }
  .row {
    width: 100%;
    height: 41px;
    flex-shrink: 0;
    border: none;
    background: transparent;
    color: inherit;
    text-align: left;
    padding: 0 14px;
    display: flex;
    align-items: center;
    gap: 10px;
    cursor: pointer;
    position: relative;
    transition: background-color 95ms ease;
    border-bottom: 1px solid rgba(255, 255, 255, 0.065);
  }
  .row:last-child {
    border-bottom: none;
  }
  .panel.light .row {
    border-bottom-color: rgba(15, 23, 42, 0.075);
  }
  .panel.light .row:last-child {
    border-bottom: none;
  }
  .row:hover {
    background: rgba(255, 255, 255, 0.06);
  }
  .panel.light .row:hover {
    background: rgba(15, 23, 42, 0.045);
  }
  .row.selected {
    background: var(--row-selected-bg, rgba(139, 92, 246, 0.16));
  }
  .icon-box {
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: rgba(255, 255, 255, 0.06);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: #9ca3af;
    overflow: hidden;
  }
  .panel.light .icon-box {
    background: rgba(15, 23, 42, 0.05);
    color: #64748b;
  }
  .icon-box img {
    width: 15px;
    height: 15px;
    object-fit: contain;
    border-radius: 3px;
    display: block;
  }
  .icon-box svg {
    width: 14px;
    height: 14px;
    display: block;
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding-right: 12px;
  }
  .title {
    flex: 0 1 auto;
    max-width: 66%;
    min-width: 0;
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .title.full {
    max-width: 100%;
  }
  .sub {
    flex: 1 1 70px;
    min-width: 44px;
    font-size: 11px;
    color: rgba(203, 213, 225, 0.62);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .panel.light .sub {
    color: rgba(71, 85, 105, 0.72);
  }
  .badge {
    flex-shrink: 0;
    font-size: 10px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    color: rgba(203, 213, 225, 0.74);
    letter-spacing: 0.01em;
  }
  .panel.light .badge {
    background: rgba(15, 23, 42, 0.055);
    color: #64748b;
  }
  .badge.kind-tab {
    background: var(--tab-badge-bg, rgba(139, 92, 246, 0.18));
    color: var(--tab-badge-fg, #a78bfa);
  }
</style>
</head>
<body>
  <div id="panel" class="panel"></div>
  <script>
    var KIND_LABEL = {
      tab: "Switch Tab",
      query: "Searched",
      history: "History",
      bookmark: "Bookmark",
      search: "Search"
    };
    var SVG_ICONS = {
      query: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><polyline points="12 7.5 12 12 15 13.8"/></svg>',
      search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>',
      bookmark: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><polygon points="12 2.5 14.9 8.6 21.5 9.5 16.7 14.1 17.9 20.7 12 17.5 6.1 20.7 7.3 14.1 2.5 9.5 9.1 8.6 12 2.5"/></svg>',
      tab: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 10h18"/></svg>',
      globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="3.8" ry="9"/><line x1="3.4" y1="12" x2="20.6" y2="12"/></svg>',
      github: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.58 2 12.23c0 4.52 2.87 8.35 6.84 9.7.5.1.68-.22.68-.49v-1.72c-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.35 1.12 2.92.85.09-.66.35-1.12.63-1.38-2.22-.26-4.56-1.14-4.56-5.08 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.31.1-2.72 0 0 .84-.27 2.75 1.05A9.3 9.3 0 0 1 12 6.84c.85 0 1.71.12 2.5.35 1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.46.1 2.72.64.72 1.03 1.64 1.03 2.76 0 3.95-2.34 4.82-4.57 5.07.36.32.68.94.68 1.9v2.82c0 .27.18.6.69.49A10.24 10.24 0 0 0 22 12.23C22 6.58 17.52 2 12 2Z"/></svg>',
      discord: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.27 5.33A16.5 16.5 0 0 0 15.17 4a11.3 11.3 0 0 0-.52 1.07 15.2 15.2 0 0 0-5.3 0A11.3 11.3 0 0 0 8.83 4a16.5 16.5 0 0 0-4.1 1.33C2.14 9.28 1.43 13.13 1.78 16.93a16.6 16.6 0 0 0 5.03 2.57 12.5 12.5 0 0 0 1.08-1.76 10.7 10.7 0 0 1-1.7-.82l.41-.32a11.8 11.8 0 0 0 10.8 0l.41.32c-.54.33-1.12.6-1.7.82.31.62.67 1.21 1.08 1.76a16.6 16.6 0 0 0 5.03-2.57c.42-4.4-.72-8.22-2.95-11.6ZM8.68 14.61c-.98 0-1.79-.92-1.79-2.04s.79-2.04 1.79-2.04c1 0 1.8.92 1.79 2.04 0 1.12-.79 2.04-1.79 2.04Zm6.64 0c-.98 0-1.79-.92-1.79-2.04s.79-2.04 1.79-2.04c1 0 1.8.92 1.79 2.04 0 1.12-.79 2.04-1.79 2.04Z"/></svg>',
      google: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21.6 12.23c0-.72-.06-1.4-.18-2.06H12v3.9h5.38a4.6 4.6 0 0 1-2 3.02v2.51h3.23c1.9-1.75 2.99-4.33 2.99-7.37Z"/><path d="M12 22c2.7 0 4.96-.9 6.61-2.4l-3.23-2.51c-.9.6-2.04.96-3.38.96-2.6 0-4.81-1.75-5.6-4.11H3.06v2.59A10 10 0 0 0 12 22Z"/><path d="M6.4 13.94a6 6 0 0 1 0-3.88V7.47H3.06a10 10 0 0 0 0 9.06l3.34-2.59Z"/><path d="M12 5.95c1.47 0 2.79.51 3.83 1.5l2.87-2.87C16.95 2.96 14.7 2 12 2A10 10 0 0 0 3.06 7.47l3.34 2.59c.79-2.36 3-4.11 5.6-4.11Z"/></svg>',
      youtube: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21.58 7.19a2.75 2.75 0 0 0-1.94-1.94C17.93 4.8 12 4.8 12 4.8s-5.93 0-7.64.45A2.75 2.75 0 0 0 2.42 7.2 28.8 28.8 0 0 0 2 12a28.8 28.8 0 0 0 .42 4.81 2.75 2.75 0 0 0 1.94 1.94c1.71.45 7.64.45 7.64.45s5.93 0 7.64-.45a2.75 2.75 0 0 0 1.94-1.94A28.8 28.8 0 0 0 22 12a28.8 28.8 0 0 0-.42-4.81ZM10 15.1V8.9l5.4 3.1L10 15.1Z"/></svg>'
    };

    function pickFallbackSvg(item) {
      if (item.kind === "query") return SVG_ICONS.query;
      if (item.kind === "search") return SVG_ICONS.search;
      var url = String(item.targetUrl || "").toLowerCase();
      if (url.indexOf("discord.com") !== -1) return SVG_ICONS.discord;
      if (url.indexOf("github.com") !== -1) return SVG_ICONS.github;
      if (url.indexOf("youtube.com") !== -1 || url.indexOf("youtu.be") !== -1) return SVG_ICONS.youtube;
      if (url.indexOf("google.com") !== -1) return SVG_ICONS.google;
      if (item.kind === "bookmark") return SVG_ICONS.bookmark;
      if (item.kind === "tab") return SVG_ICONS.tab;
      return SVG_ICONS.globe;
    }

    function resolveFaviconSrc(item) {
      if (item.kind === "query" || item.kind === "search") return "";
      if (item.faviconUrl && item.faviconUrl.indexOf("data:image/") === 0) {
        return item.faviconUrl;
      }
      return "";
    }

    window.__setSuggestData = function(payload) {
      var panel = document.getElementById("panel");
      if (!payload || !Array.isArray(payload.items)) {
        panel.textContent = "";
        return;
      }

      var isLight = payload.theme === "light" && !payload.isIncognito;
      panel.classList.toggle("light", isLight);
      var accent = payload.isIncognito ? "#94a3b8" : (payload.accentHex || "#8b5cf6");
      panel.style.setProperty("--row-selected-bg", accent + (isLight ? "1f" : "29"));
      panel.style.setProperty("--tab-badge-bg", accent + (isLight ? "1c" : "26"));
      panel.style.setProperty("--tab-badge-fg", accent);

      panel.textContent = "";
      var items = payload.items;
      for (var i = 0; i < items.length; i++) {
        (function(item, idx) {
          var row = document.createElement("button");
          row.type = "button";
          row.className = "row" + (idx === payload.selectedIndex ? " selected" : "");
          row.addEventListener("mousedown", function(e) {
            e.preventDefault();
            if (window.__vizzardPopover) {
              window.__vizzardPopover.sendAction({
                scope: "omnibox-suggest",
                type: "select",
                item: item
              });
            }
          });

          var iconBox = document.createElement("span");
          iconBox.className = "icon-box";
          var favSrc = resolveFaviconSrc(item);
          if (favSrc) {
            var img = document.createElement("img");
            img.alt = "";
            img.decoding = "async";
            img.onerror = function() {
              iconBox.innerHTML = pickFallbackSvg(item);
            };
            img.src = favSrc;
            iconBox.appendChild(img);
          } else {
            iconBox.innerHTML = pickFallbackSvg(item);
          }

          var main = document.createElement("span");
          main.className = "main";
          var title = document.createElement("span");
          title.className = "title" + (item.subtitle ? "" : " full");
          title.textContent = item.label || item.queryText || "";
          main.appendChild(title);

          if (item.subtitle) {
            var sub = document.createElement("span");
            sub.className = "sub";
            sub.textContent = item.subtitle;
            main.appendChild(sub);
          }

          var badge = document.createElement("span");
          badge.className = "badge kind-" + (item.kind || "history");
          badge.textContent = KIND_LABEL[item.kind] || "History";

          row.appendChild(iconBox);
          row.appendChild(main);
          row.appendChild(badge);
          panel.appendChild(row);
        })(items[i], i);
      }

      if (payload.selectedIndex >= 0) {
        var selEl = panel.children[payload.selectedIndex];
        if (selEl && typeof selEl.scrollIntoView === "function") {
          selEl.scrollIntoView({ block: "nearest" });
        }
      }
    };
  </script>
</body>
</html>`;

export class OmniboxSuggestOverlayController {
  private readonly window: BrowserWindow;
  private readonly preloadPath: string;
  private view: WebContentsView | null = null;
  private readyPromise: Promise<void> | null = null;
  private isLoaded = false;
  private isVisible = false;
  private lastBoundsKey = "";
  private requestSeq = 0;
  private idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly IDLE_DESTROY_MS = 30_000;

  constructor(window: BrowserWindow, preloadPath: string) {
    this.window = window;
    this.preloadPath = preloadPath;
  }

  get webContentsId(): number | null {
    if (!this.view) return null;
    try {
      return this.view.webContents.isDestroyed() ? null : this.view.webContents.id;
    } catch {
      return null;
    }
  }

  private ensureView(): Promise<void> {
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    if (this.readyPromise) return this.readyPromise;
    if (this.window.isDestroyed()) return Promise.resolve();

    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: this.preloadPath,
      },
    });
    if (typeof view.setBackgroundColor === "function") {
      view.setBackgroundColor("#00000000");
    }
    if (typeof view.setBorderRadius === "function") {
      view.setBorderRadius(16);
    }
    view.setVisible(false);
    this.view = view;
    this.window.contentView.addChildView(view);

    this.readyPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.isLoaded = true;
        resolve();
      };
      view.webContents.once("did-finish-load", finish);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(OMNIBOX_SUGGEST_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  async show(anchorRect: LayoutViewportRect, payload: OmniboxSuggestOverlayPayload): Promise<void> {
    if (this.window.isDestroyed()) return;
    if (!payload.items || payload.items.length === 0) {
      this.hide();
      return;
    }

    const seq = ++this.requestSeq;
    await this.ensureView();
    if (this.window.isDestroyed() || !this.view || seq !== this.requestSeq) return;

    const { width: winW, height: winH } = this.window.getContentBounds();
    const anchorW = Math.max(320, Math.round(anchorRect.width));
    const cardW = Math.min(Math.max(460, anchorW), 620, Math.max(320, winW - 24));
    const visibleRows = Math.min(payload.items.length, 7);
    const rawY = Math.round(anchorRect.y + anchorRect.height + 7);
    const maxAvailH = Math.max(84, winH - rawY - 12);
    const cardH = Math.min(visibleRows * 41 + 9, maxAvailH);
    const rawX = Math.round(anchorRect.x + (anchorRect.width - cardW) / 2);
    const x = Math.max(8, Math.min(rawX, Math.max(8, winW - cardW - 12)));
    const y = Math.max(8, rawY);
    const boundsKey = `${x},${y},${cardW},${cardH}`;

    try {
      this.window.contentView.addChildView(this.view);
      if (boundsKey !== this.lastBoundsKey) {
        this.view.setBounds({ x, y, width: cardW, height: cardH });
        this.lastBoundsKey = boundsKey;
      }
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        await this.view.webContents.executeJavaScript(
          `window.__setSuggestData(${JSON.stringify(payload)});`,
          true,
        );
      }
      if (!this.isVisible) {
        this.view.setVisible(true);
        this.isVisible = true;
      }
    } catch {
      // Ignore transient overlay failures when window closes
    }
  }

  hide(): void {
    this.requestSeq += 1;
    if (!this.view || !this.isVisible) return;
    this.isVisible = false;
    try {
      this.view.setVisible(false);
    } catch {
      // Ignore
    }
    if (this.idleDestroyTimer) clearTimeout(this.idleDestroyTimer);
    this.idleDestroyTimer = setTimeout(() => {
      this.idleDestroyTimer = null;
      if (!this.isVisible) this.destroy();
    }, OmniboxSuggestOverlayController.IDLE_DESTROY_MS);
  }

  destroy(): void {
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    this.isVisible = false;
    this.isLoaded = false;
    const view = this.view;
    this.view = null;
    this.readyPromise = null;
    this.lastBoundsKey = "";
    if (!view) return;
    try {
      if (!this.window.isDestroyed()) {
        this.window.contentView.removeChildView(view);
      }
      if (!view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    } catch {
      // Ignore
    }
  }
}
