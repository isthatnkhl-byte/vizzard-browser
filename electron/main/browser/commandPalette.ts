import { BrowserWindow, WebContentsView } from "electron";

export interface PaletteItem {
  id: string;
  category: "Tab" | "Closed Tab" | "Workspace" | "Session" | "Bookmark" | "Action";
  title: string;
  subtitle?: string;
  keywords?: string;
  action: Record<string, unknown>;
}

export interface CommandPalettePayload {
  items: PaletteItem[];
  theme: "dark" | "light";
  accentHex: string;
}

const PALETTE_HTML = `<!doctype html>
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
  .shell {
    width: 100%;
    height: 100%;
    border-radius: 14px;
    background: #171820;
    color: #f4f4f6;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 22px 60px rgba(0, 0, 0, 0.58);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .shell.light {
    background: #ffffff;
    color: #141417;
    border-color: rgba(0, 0, 0, 0.14);
    box-shadow: 0 20px 50px rgba(15, 23, 42, 0.18);
  }
  .search-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.09);
  }
  .shell.light .search-bar { border-bottom-color: rgba(0, 0, 0, 0.08); }
  .search-input {
    flex: 1;
    border: none;
    outline: none;
    background: transparent;
    color: inherit;
    font-size: 13.5px;
    user-select: text;
  }
  .search-input::placeholder { color: #71717a; }
  .esc-pill {
    font-size: 10px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.07);
    color: #9ca3af;
  }
  .shell.light .esc-pill { background: rgba(0, 0, 0, 0.06); color: #6b7280; }
  .list {
    flex: 1;
    overflow-y: auto;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .list::-webkit-scrollbar { width: 6px; }
  .list::-webkit-scrollbar-thumb { background: rgba(128, 134, 150, 0.28); border-radius: 999px; }
  .item {
    width: 100%;
    border: none;
    background: transparent;
    color: inherit;
    border-radius: 8px;
    padding: 8px 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    cursor: pointer;
    text-align: left;
  }
  .item.selected,
  .item:hover { background: rgba(255, 255, 255, 0.08); }
  .shell.light .item.selected,
  .shell.light .item:hover { background: rgba(0, 0, 0, 0.055); }
  .item-main {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .item-title {
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .item-sub {
    font-size: 11px;
    color: #9ca3af;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .shell.light .item-sub { color: #6b7280; }
  .item-cat {
    font-size: 10px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    flex-shrink: 0;
    background: rgba(255, 255, 255, 0.07);
    color: #a1a1aa;
  }
  .shell.light .item-cat { background: rgba(0, 0, 0, 0.05); color: #52525b; }
  .empty {
    padding: 28px 14px;
    text-align: center;
    font-size: 12px;
    color: #71717a;
  }
</style>
</head>
<body>
  <div id="shell" class="shell">
    <div class="search-bar">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.6;flex-shrink:0">
        <circle cx="11" cy="11" r="7" /><line x1="20" y1="20" x2="16.2" y2="16.2" />
      </svg>
      <input id="queryInput" class="search-input" placeholder="Search tabs, closed tabs, workspaces, bookmarks, or actions..." />
      <span class="esc-pill">Esc</span>
    </div>
    <div id="listEl" class="list"></div>
  </div>
  <script>
    var allItems = [];
    var filtered = [];
    var selectedIdx = 0;
    var accent = "#8b5cf6";

    var input = document.getElementById("queryInput");
    var listEl = document.getElementById("listEl");

    function closePalette() {
      if (window.__vizzardPopover) {
        window.__vizzardPopover.sendAction({ scope: "palette", type: "close" });
      }
    }

    function runItem(item) {
      if (!item || !window.__vizzardPopover) return;
      window.__vizzardPopover.sendAction({ scope: "palette", type: "run", action: item.action });
    }

    function render() {
      var q = (input.value || "").trim().toLowerCase();
      filtered = !q
        ? allItems.slice(0, 40)
        : allItems.filter(function(it) {
            var hay = (it.title + " " + (it.subtitle || "") + " " + it.category + " " + (it.keywords || "")).toLowerCase();
            return q.split(/\\s+/).every(function(tok) { return hay.indexOf(tok) !== -1; });
          }).slice(0, 40);

      if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);
      listEl.textContent = "";

      if (filtered.length === 0) {
        var emp = document.createElement("div");
        emp.className = "empty";
        emp.textContent = "No matching tabs, sessions, or commands.";
        listEl.appendChild(emp);
        return;
      }

      for (var i = 0; i < filtered.length; i++) {
        (function(item, idx) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.className = "item" + (idx === selectedIdx ? " selected" : "");
          if (idx === selectedIdx) {
            btn.style.boxShadow = "inset 2px 0 0 " + accent;
          }

          var main = document.createElement("span");
          main.className = "item-main";
          var titleEl = document.createElement("span");
          titleEl.className = "item-title";
          titleEl.textContent = item.title;
          main.appendChild(titleEl);
          if (item.subtitle) {
            var subEl = document.createElement("span");
            subEl.className = "item-sub";
            subEl.textContent = item.subtitle;
            main.appendChild(subEl);
          }

          var cat = document.createElement("span");
          cat.className = "item-cat";
          cat.textContent = item.category;

          btn.appendChild(main);
          btn.appendChild(cat);
          btn.addEventListener("mousedown", function(e) {
            e.preventDefault();
            runItem(item);
          });
          listEl.appendChild(btn);
        })(filtered[i], i);
      }

      var activeBtn = listEl.children[selectedIdx];
      if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
        activeBtn.scrollIntoView({ block: "nearest" });
      }
    }

    input.addEventListener("input", function() {
      selectedIdx = 0;
      render();
    });

    window.addEventListener("keydown", function(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (filtered.length > 0) {
          selectedIdx = (selectedIdx + 1) % filtered.length;
          render();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (filtered.length > 0) {
          selectedIdx = selectedIdx <= 0 ? filtered.length - 1 : selectedIdx - 1;
          render();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (filtered[selectedIdx]) runItem(filtered[selectedIdx]);
      }
    });

    window.__setPalette = function(data) {
      var shell = document.getElementById("shell");
      shell.classList.toggle("light", data.theme === "light");
      accent = data.accentHex || "#8b5cf6";
      allItems = Array.isArray(data.items) ? data.items : [];
      input.value = "";
      selectedIdx = 0;
      render();
      input.focus();
    };
  </script>
</body>
</html>`;

export class CommandPaletteController {
  private readonly window: BrowserWindow;
  private readonly preloadPath: string;
  private view: WebContentsView | null = null;
  private readyPromise: Promise<void> | null = null;
  private isLoaded = false;
  private isVisible = false;

  constructor(window: BrowserWindow, preloadPath: string) {
    this.window = window;
    this.preloadPath = preloadPath;
  }

  private idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly IDLE_DESTROY_MS = 30_000;

  get webContentsId(): number | null {
    if (!this.view) return null;
    try {
      return this.view.webContents.isDestroyed() ? null : this.view.webContents.id;
    } catch {
      return null;
    }
  }

  get open(): boolean {
    return this.isVisible;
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
      view.setBorderRadius(14);
    }
    view.setVisible(false);
    view.webContents.on("blur", () => {
      this.hide();
    });
    this.view = view;
    this.window.contentView.addChildView(view);

    this.readyPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.isLoaded = true;
        resolve();
      };
      view.webContents.once("did-finish-load", finish);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(PALETTE_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  async toggle(payload: CommandPalettePayload): Promise<boolean> {
    if (this.isVisible) {
      this.hide();
      return false;
    }
    await this.show(payload);
    return true;
  }

  async show(payload: CommandPalettePayload): Promise<void> {
    if (this.window.isDestroyed()) return;
    await this.ensureView();
    if (this.window.isDestroyed() || !this.view) return;

    const { width: winW, height: winH } = this.window.getContentBounds();
    const cardW = Math.min(600, Math.max(360, winW - 40));
    const cardH = Math.min(420, Math.max(260, winH - 120));
    const x = Math.round((winW - cardW) / 2);
    const y = Math.min(72, Math.max(24, Math.round(winH * 0.1)));

    try {
      this.window.contentView.addChildView(this.view);
      this.view.setBounds({ x, y, width: cardW, height: cardH });
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        await this.view.webContents.executeJavaScript(
          `window.__setPalette(${JSON.stringify(payload)});`,
          true,
        );
      }
      this.view.setVisible(true);
      this.view.webContents.focus();
      this.isVisible = true;
    } catch {
      // Ignore transient errors
    }
  }

  hide(): void {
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
    }, CommandPaletteController.IDLE_DESTROY_MS);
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
