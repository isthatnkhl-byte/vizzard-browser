import crypto from "node:crypto";
import { BrowserWindow, WebContentsView } from "electron";
import type { LayoutViewportRect } from "../../../shared/types";

export interface AutofillCandidate {
  id: string;
  username: string;
  origin: string;
  totpCode?: string;
  totpRemainingSec?: number;
}

export interface AutofillPopoverPayload {
  origin: string;
  candidates: AutofillCandidate[];
  showGenerator: boolean;
  isOtpFocus?: boolean;
  theme: "dark" | "light";
  accentHex: string;
}

export function generateStrongPassword(length = 18): string {
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_=+";
  const all = lower + upper + digits + symbols;

  const pick = (pool: string) => pool[crypto.randomInt(0, pool.length)];
  const chars = [pick(lower), pick(upper), pick(digits), pick(symbols)];
  while (chars.length < Math.max(12, length)) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
}

const AUTOFILL_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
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
  .menu {
    width: 100%;
    height: 100%;
    border-radius: 10px;
    background: #171820;
    color: #f4f4f6;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 14px 34px rgba(0, 0, 0, 0.52);
    padding: 5px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    overflow-y: auto;
  }
  .menu.light {
    background: #ffffff;
    color: #141417;
    border-color: rgba(0, 0, 0, 0.13);
    box-shadow: 0 12px 28px rgba(15, 23, 42, 0.15);
  }
  .hdr {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #71717a;
    padding: 4px 8px 3px;
  }
  .row {
    width: 100%;
    border: none;
    background: transparent;
    color: inherit;
    border-radius: 7px;
    padding: 7px 9px;
    display: flex;
    align-items: center;
    gap: 9px;
    cursor: pointer;
    text-align: left;
    transition: background-color 90ms ease;
  }
  .row:hover { background: rgba(255, 255, 255, 0.08); }
  .menu.light .row:hover { background: rgba(0, 0, 0, 0.06); }
  .row-icon {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .row-text { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
  .row-user {
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row-sub {
    font-size: 10.5px;
    color: #9ca3af;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .menu.light .row-sub { color: #6b7280; }
  .divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.08);
    margin: 3px 4px;
  }
  .menu.light .divider { background: rgba(0, 0, 0, 0.08); }
</style>
</head>
<body>
  <div id="menu" class="menu"></div>
  <script>
    window.__setAutofill = function(data) {
      var menu = document.getElementById("menu");
      menu.classList.toggle("light", data.theme === "light");
      menu.textContent = "";

      var accent = /^#[0-9a-f]{6}$/i.test(data.accentHex || "") ? data.accentHex : "#8b5cf6";
      var candidates = Array.isArray(data.candidates) ? data.candidates : [];

      if (candidates.length > 0) {
        var hdr = document.createElement("div");
        hdr.className = "hdr";
        hdr.textContent = "Saved Logins";
        menu.appendChild(hdr);

        for (var i = 0; i < candidates.length; i++) {
          (function(item) {
            var btn = document.createElement("button");
            btn.className = "row";
            btn.type = "button";

            var icon = document.createElement("span");
            icon.className = "row-icon";
            icon.style.background = accent + "22";
            icon.style.color = accent;
            icon.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>';

            var txt = document.createElement("span");
            txt.className = "row-text";
            var userEl = document.createElement("span");
            userEl.className = "row-user";
            userEl.textContent = item.username || "Account";
            var subEl = document.createElement("span");
            subEl.className = "row-sub";
            subEl.textContent = item.origin || "";
            txt.appendChild(userEl);
            txt.appendChild(subEl);

            btn.appendChild(icon);
            btn.appendChild(txt);
            if (item.totpCode) {
              var otpPill = document.createElement("span");
              otpPill.style.fontFamily = "ui-monospace, Consolas, monospace";
              otpPill.style.fontSize = "11px";
              otpPill.style.fontWeight = "600";
              otpPill.style.padding = "2px 6px";
              otpPill.style.borderRadius = "6px";
              otpPill.style.background = accent + "22";
              otpPill.style.color = accent;
              otpPill.style.flexShrink = "0";
              otpPill.textContent = item.totpCode + (item.totpRemainingSec ? " (" + item.totpRemainingSec + "s)" : "");
              otpPill.title = "Click to fill & copy 2FA code";
              otpPill.addEventListener("mousedown", function(ev) {
                ev.preventDefault();
                ev.stopPropagation();
                if (window.__vizzardPopover) {
                  window.__vizzardPopover.sendAction({ scope: "autofill", type: "fill-otp", entryId: item.id });
                }
              });
              btn.appendChild(otpPill);
            }
            btn.addEventListener("mousedown", function(e) {
              e.preventDefault();
              if (window.__vizzardPopover) {
                window.__vizzardPopover.sendAction({
                  scope: "autofill",
                  type: data.isOtpFocus && item.totpCode ? "fill-otp" : "fill",
                  entryId: item.id
                });
              }
            });
            menu.appendChild(btn);
          })(candidates[i]);
        }
      }

      if (data.showGenerator) {
        if (candidates.length > 0) {
          var div = document.createElement("div");
          div.className = "divider";
          menu.appendChild(div);
        }
        var genBtn = document.createElement("button");
        genBtn.className = "row";
        genBtn.type = "button";

        var gIcon = document.createElement("span");
        gIcon.className = "row-icon";
        gIcon.style.background = "rgba(52, 211, 153, 0.16)";
        gIcon.style.color = "#34d399";
        gIcon.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

        var gTxt = document.createElement("span");
        gTxt.className = "row-text";
        var gUser = document.createElement("span");
        gUser.className = "row-user";
        gUser.textContent = "Generate Strong Password";
        var gSub = document.createElement("span");
        gSub.className = "row-sub";
        gSub.textContent = "18-character random password";
        gTxt.appendChild(gUser);
        gTxt.appendChild(gSub);

        genBtn.appendChild(gIcon);
        genBtn.appendChild(gTxt);
        genBtn.addEventListener("mousedown", function(e) {
          e.preventDefault();
          if (window.__vizzardPopover) {
            window.__vizzardPopover.sendAction({ scope: "autofill", type: "generate" });
          }
        });
        menu.appendChild(genBtn);
      }
    };
  </script>
</body>
</html>`;

export class AutofillPopoverController {
  private readonly window: BrowserWindow;
  private readonly preloadPath: string;
  private view: WebContentsView | null = null;
  private readyPromise: Promise<void> | null = null;
  private isLoaded = false;
  private isVisible = false;
  private blurTimer: ReturnType<typeof setTimeout> | null = null;
  private targetTabId: string | null = null;
  private showSeq = 0;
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

  get activeTabId(): string | null {
    return this.targetTabId;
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
      view.setBorderRadius(10);
    }
    view.setVisible(false);
    this.view = view;
    this.window.contentView.addChildView(view);

    this.readyPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.isLoaded = true;
        resolve();
      };
      view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      view.webContents.on("will-navigate", (ev) => {
        ev.preventDefault();
      });
      view.webContents.once("did-finish-load", finish);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(AUTOFILL_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  async show(
    tabId: string,
    anchorRect: LayoutViewportRect,
    payload: AutofillPopoverPayload,
  ): Promise<void> {
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    if (payload.candidates.length === 0 && !payload.showGenerator) {
      this.hide();
      return;
    }
    const seq = ++this.showSeq;
    if (this.window.isDestroyed()) return;
    await this.ensureView();
    if (seq !== this.showSeq || this.window.isDestroyed() || !this.view) return;

    this.targetTabId = tabId;
    const { width: winW, height: winH } = this.window.getContentBounds();
    const rowCount = Math.min(4, payload.candidates.length);
    const cardW = Math.max(248, Math.min(310, Math.round(anchorRect.width)));
    const cardH =
      (rowCount > 0 ? 28 + rowCount * 42 : 0) +
      (payload.showGenerator ? (rowCount > 0 ? 50 : 52) : 0) +
      10;

    const x = Math.max(8, Math.min(Math.round(anchorRect.x), Math.max(8, winW - cardW - 12)));
    const belowY = Math.round(anchorRect.y + anchorRect.height + 4);
    const y =
      belowY + cardH <= winH - 8
        ? belowY
        : Math.max(8, Math.round(anchorRect.y - cardH - 4));

    try {
      this.window.contentView.addChildView(this.view);
      this.view.setBounds({ x, y, width: cardW, height: cardH });
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        await this.view.webContents.executeJavaScript(
          `window.__setAutofill(${JSON.stringify(payload)});`,
          true,
        );
      }
      if (seq !== this.showSeq || this.window.isDestroyed() || !this.view) return;
      this.view.setVisible(true);
      this.isVisible = true;
    } catch {
      // Ignore transient errors
    }
  }

  scheduleHide(): void {
    if (this.blurTimer) clearTimeout(this.blurTimer);
    this.blurTimer = setTimeout(() => {
      this.blurTimer = null;
      try {
        if (this.view && !this.view.webContents.isDestroyed() && this.view.webContents.isFocused()) {
          return;
        }
      } catch {
        // Ignore
      }
      this.hide();
    }, 150);
  }

  hide(): void {
    this.showSeq += 1;
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    this.targetTabId = null;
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
    }, AutofillPopoverController.IDLE_DESTROY_MS);
  }

  destroy(): void {
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    this.showSeq += 1;
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    this.targetTabId = null;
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
