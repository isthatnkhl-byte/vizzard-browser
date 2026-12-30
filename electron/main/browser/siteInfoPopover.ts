import { BrowserWindow, WebContentsView } from "electron";
import type {
  LayoutViewportRect,
  PermissionDecision,
  SitePermissionKind,
} from "../../../shared/types";

export interface SiteInfoPopoverPayload {
  origin: string;
  host: string;
  protocol: "https" | "http" | "internal";
  permissions: Partial<Record<SitePermissionKind, PermissionDecision>>;
  neverSleep?: boolean;
  theme: "dark" | "light";
  accentHex: string;
}

const SITE_INFO_HTML = `<!doctype html>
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
    border-radius: 12px;
    background: #171820;
    color: #f4f4f6;
    border: 1px solid rgba(255, 255, 255, 0.13);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.52);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .panel.light {
    background: #ffffff;
    color: #141417;
    border-color: rgba(0, 0, 0, 0.12);
    box-shadow: 0 16px 36px rgba(15, 23, 42, 0.14);
  }
  .head {
    padding: 12px 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .panel.light .head { border-bottom-color: rgba(0, 0, 0, 0.08); }
  .head-info { min-width: 0; flex: 1; }
  .host {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status-line {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    margin-top: 2px;
    color: #34d399;
  }
  .status-line.warn { color: #fbbf24; }
  .status-line.internal { color: #a1a1aa; }
  .panel.light .status-line.internal { color: #52525b; }
  .close-btn {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: #a1a1aa;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .close-btn:hover { background: rgba(255,255,255,0.08); color: #fff; }
  .panel.light .close-btn:hover { background: rgba(0,0,0,0.06); color: #141417; }
  .section {
    padding: 10px 14px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    flex: 1;
    overflow-y: auto;
  }
  .section-title {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #71717a;
    font-weight: 600;
    margin-bottom: 2px;
  }
  .perm-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 4px 0;
  }
  .perm-label {
    font-size: 12px;
    color: rgba(244,244,246,0.9);
  }
  .panel.light .perm-label { color: #27272a; }
  .perm-select {
    background: #111218;
    border: 1px solid rgba(255,255,255,0.12);
    border-radius: 7px;
    color: #f4f4f6;
    font-size: 11px;
    padding: 4px 8px;
    outline: none;
    cursor: pointer;
  }
  .panel.light .perm-select {
    background: #f4f4f6;
    border-color: rgba(0,0,0,0.12);
    color: #141417;
  }
  .foot {
    padding: 10px 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .panel.light .foot { border-top-color: rgba(0, 0, 0, 0.08); }
  .btn {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: #f4f4f6;
    border-radius: 8px;
    padding: 6px 11px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn:hover { background: rgba(255, 255, 255, 0.11); }
  .btn.danger {
    color: #f87171;
    border-color: rgba(248, 113, 113, 0.35);
    background: rgba(248, 113, 113, 0.1);
  }
  .btn.danger:hover { background: rgba(248, 113, 113, 0.2); }
  .panel.light .btn {
    border-color: rgba(0,0,0,0.12);
    background: rgba(0,0,0,0.04);
    color: #141417;
  }
  .panel.light .btn.danger {
    color: #dc2626;
    border-color: rgba(220, 38, 38, 0.3);
    background: rgba(220, 38, 38, 0.08);
  }
  .cleared-msg {
    font-size: 11px;
    color: #34d399;
    display: none;
  }
</style>
</head>
<body>
  <div id="panel" class="panel">
    <div class="head">
      <div class="head-info">
        <div id="hostEl" class="host"></div>
        <div id="statusEl" class="status-line"></div>
      </div>
      <button id="closeBtn" class="close-btn" title="Close">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
          <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
        </svg>
      </button>
    </div>
    <div id="permsSection" class="section"></div>
    <div id="footBar" class="foot">
      <button id="clearBtn" class="btn danger">Clear Site Data</button>
      <span id="clearedMsg" class="cleared-msg">Site data cleared</span>
    </div>
  </div>
  <script>
    var PERM_LIST = [
      { key: "media", label: "Camera & Microphone" },
      { key: "geolocation", label: "Location" },
      { key: "notifications", label: "Notifications" },
      { key: "clipboard-read", label: "Clipboard Read" },
      { key: "display-capture", label: "Screen Sharing" },
      { key: "midi", label: "MIDI Devices" }
    ];
    var currentOrigin = "";

    document.getElementById("closeBtn").addEventListener("click", function() {
      if (window.__vizzardPopover) {
        window.__vizzardPopover.sendAction({ scope: "siteinfo", type: "close" });
      }
    });

    document.getElementById("clearBtn").addEventListener("click", function() {
      if (!currentOrigin || !window.__vizzardPopover) return;
      window.__vizzardPopover.sendAction({ scope: "siteinfo", type: "clear-data", origin: currentOrigin });
      document.getElementById("clearedMsg").style.display = "inline";
    });

    window.addEventListener("keydown", function(e) {
      if (e.key === "Escape" && window.__vizzardPopover) {
        window.__vizzardPopover.sendAction({ scope: "siteinfo", type: "close" });
      }
    });

    window.__setSiteInfo = function(data) {
      var panel = document.getElementById("panel");
      var hostEl = document.getElementById("hostEl");
      var statusEl = document.getElementById("statusEl");
      var permsSection = document.getElementById("permsSection");
      var footBar = document.getElementById("footBar");
      var clearedMsg = document.getElementById("clearedMsg");

      panel.classList.toggle("light", data.theme === "light");
      currentOrigin = data.origin || "";
      hostEl.textContent = data.host || data.origin || "Current Page";
      clearedMsg.style.display = "none";

      statusEl.className = "status-line";
      if (data.protocol === "https") {
        statusEl.textContent = "Connection is secure (HTTPS)";
      } else if (data.protocol === "http") {
        statusEl.classList.add("warn");
        statusEl.textContent = "Connection is not encrypted (HTTP)";
      } else {
        statusEl.classList.add("internal");
        statusEl.textContent = "Built-in Vizzard page";
      }

      permsSection.textContent = "";
      if (data.protocol === "internal") {
        var note = document.createElement("div");
        note.className = "perm-label";
        note.style.opacity = "0.7";
        note.textContent = "Built-in pages run locally inside Vizzard with no external permissions.";
        permsSection.appendChild(note);
        footBar.style.display = "none";
        return;
      }

      footBar.style.display = "flex";
      var title = document.createElement("div");
      title.className = "section-title";
      title.textContent = "Site Permissions";
      permsSection.appendChild(title);

      var perms = data.permissions || {};
      for (var i = 0; i < PERM_LIST.length; i++) {
        (function(item) {
          var row = document.createElement("div");
          row.className = "perm-row";
          var lbl = document.createElement("span");
          lbl.className = "perm-label";
          lbl.textContent = item.label;

          var sel = document.createElement("select");
          sel.className = "perm-select";
          var opts = [
            { v: "ask", t: "Ask (Default)" },
            { v: "allow", t: "Allow" },
            { v: "block", t: "Block" }
          ];
          var cur = perms[item.key] || "ask";
          for (var j = 0; j < opts.length; j++) {
            var opt = document.createElement("option");
            opt.value = opts[j].v;
            opt.textContent = opts[j].t;
            if (opts[j].v === cur) opt.selected = true;
            sel.appendChild(opt);
          }
          sel.addEventListener("change", function() {
            if (window.__vizzardPopover) {
              window.__vizzardPopover.sendAction({
                scope: "siteinfo",
                type: "set-permission",
                origin: currentOrigin,
                permission: item.key,
                decision: sel.value
              });
            }
          });
          row.appendChild(lbl);
          row.appendChild(sel);
          permsSection.appendChild(row);
        })(PERM_LIST[i]);
      }

      if (data.host) {
        var sleepRow = document.createElement("div");
        sleepRow.className = "perm-row";
        sleepRow.style.marginTop = "4px";
        sleepRow.style.paddingTop = "8px";
        sleepRow.style.borderTop = "1px solid rgba(128,128,128,0.18)";
        var sleepLbl = document.createElement("span");
        sleepLbl.className = "perm-label";
        sleepLbl.textContent = "Keep Awake (Never Sleep)";
        var sleepChk = document.createElement("input");
        sleepChk.type = "checkbox";
        sleepChk.checked = !!data.neverSleep;
        sleepChk.style.cursor = "pointer";
        sleepChk.addEventListener("change", function() {
          if (window.__vizzardPopover) {
            window.__vizzardPopover.sendAction({
              scope: "siteinfo",
              type: "set-never-sleep",
              host: data.host,
              enabled: sleepChk.checked
            });
          }
        });
        sleepRow.appendChild(sleepLbl);
        sleepRow.appendChild(sleepChk);
        permsSection.appendChild(sleepRow);
      }
    };
  </script>
</body>
</html>`;

export class SiteInfoPopoverController {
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
      view.setBorderRadius(12);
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
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(SITE_INFO_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  async toggle(anchorRect: LayoutViewportRect, payload: SiteInfoPopoverPayload): Promise<boolean> {
    if (this.isVisible) {
      this.hide();
      return false;
    }
    await this.show(anchorRect, payload);
    return true;
  }

  async show(anchorRect: LayoutViewportRect, payload: SiteInfoPopoverPayload): Promise<void> {
    if (this.window.isDestroyed()) return;
    await this.ensureView();
    if (this.window.isDestroyed() || !this.view) return;

    const { width: winW, height: winH } = this.window.getContentBounds();
    const cardW = 320;
    const cardH = payload.protocol === "internal" ? 142 : 376;
    const x = Math.max(8, Math.min(Math.round(anchorRect.x), Math.max(8, winW - cardW - 12)));
    const y = Math.max(8, Math.min(Math.round(anchorRect.y + anchorRect.height + 6), Math.max(8, winH - cardH - 12)));

    try {
      this.window.contentView.addChildView(this.view);
      this.view.setBounds({ x, y, width: cardW, height: cardH });
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        await this.view.webContents.executeJavaScript(
          `window.__setSiteInfo(${JSON.stringify(payload)});`,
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
    }, SiteInfoPopoverController.IDLE_DESTROY_MS);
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
