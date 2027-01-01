import { BrowserWindow, screen } from "electron";

export interface NativeTooltipOptions {
  text: string;
  subtitle?: string;
  screenX: number;
  screenY: number;
  theme?: "dark" | "light";
  delayMs?: number;
}

const TOOLTIP_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    background: transparent;
    overflow: hidden;
    font-family: "Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    user-select: none;
    pointer-events: none;
  }
  .tip {
    display: inline-flex;
    flex-direction: column;
    gap: 2px;
    max-width: 280px;
    padding: 6px 10px;
    border-radius: 8px;
    background: rgba(18, 19, 24, 0.94);
    color: #f4f4f8;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.35);
    font-size: 11.5px;
    line-height: 1.3;
  }
  .tip.light {
    background: rgba(255, 255, 255, 0.97);
    color: #0f172a;
    border-color: rgba(15, 23, 42, 0.12);
    box-shadow: 0 8px 18px rgba(15, 23, 42, 0.16);
  }
  .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: 10.5px; opacity: 0.72; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
</head>
<body>
  <div id="tip" class="tip"><div id="t" class="title"></div><div id="s" class="sub" style="display:none"></div></div>
  <script>
    window.__setTooltip = function(payload) {
      var tip = document.getElementById("tip");
      var t = document.getElementById("t");
      var s = document.getElementById("s");
      tip.classList.toggle("light", payload.theme === "light");
      t.textContent = String(payload.text || "");
      if (payload.subtitle) {
        s.textContent = String(payload.subtitle);
        s.style.display = "block";
      } else {
        s.textContent = "";
        s.style.display = "none";
      }
    };
  </script>
</body>
</html>`;

export function computeClampedTooltipBounds(
  screenX: number,
  screenY: number,
  width: number,
  height: number,
  workArea: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const pad = 10;
  let x = Math.round(screenX + 12);
  let y = Math.round(screenY + 16);
  if (x + width > workArea.x + workArea.width - pad) {
    x = Math.max(workArea.x + pad, Math.round(screenX - width - 12));
  }
  if (y + height > workArea.y + workArea.height - pad) {
    y = Math.max(workArea.y + pad, Math.round(screenY - height - 12));
  }
  return { x, y, width, height };
}

/**
 * OS-native click-through tooltip overlay window that floats reliably above
 * child `WebContentsView` surfaces without stealing focus or clipping.
 */
export class NativeTooltipWindow {
  private win: BrowserWindow | null = null;
  private showTimer: ReturnType<typeof setTimeout> | null = null;
  private ready = false;
  private pendingPayload: string | null = null;
  private pendingShow = false;

  private ensureWindow(parent?: BrowserWindow | null): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.win = new BrowserWindow({
      parent: parent ?? undefined,
      width: 240,
      height: 52,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      alwaysOnTop: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.win.setIgnoreMouseEvents(true);
    this.ready = false;
    void this.win
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TOOLTIP_HTML)}`)
      .then(() => {
        this.ready = true;
        // Flush any tooltip queued during cold HTML load so the very first hover never paints blank!
        if (this.pendingPayload && this.win && !this.win.isDestroyed()) {
          const payload = this.pendingPayload;
          this.pendingPayload = null;
          void this.win.webContents
            .executeJavaScript(`window.__setTooltip(${payload});`, false)
            .then(() => {
              if (this.pendingShow && this.win && !this.win.isDestroyed() && !this.win.isVisible()) {
                this.win.showInactive();
              }
            })
            .catch(() => {});
        }
      });
    return this.win;
  }

  show(opts: NativeTooltipOptions, parent?: BrowserWindow | null): void {
    this.cancelTimer();
    const delay = Math.max(0, Math.min(1_000, opts.delayMs ?? 150));
    const displayNow = () => {
      const text = (opts.text || "").trim();
      if (!text) return;
      const win = this.ensureWindow(parent);
      const estW = Math.max(96, Math.min(296, Math.max(text.length, (opts.subtitle ?? "").length) * 7 + 34));
      const estH = opts.subtitle ? 52 : 34;
      const workArea = screen.getDisplayNearestPoint({
        x: Math.round(opts.screenX),
        y: Math.round(opts.screenY),
      }).workArea;
      const bounds = computeClampedTooltipBounds(opts.screenX, opts.screenY, estW, estH, workArea);
      win.setBounds(bounds);
      const payload = JSON.stringify({
        text: text.slice(0, 140),
        subtitle: opts.subtitle?.slice(0, 140) || "",
        theme: opts.theme ?? "dark",
      });
      this.pendingShow = true;
      if (this.ready && !win.webContents.isDestroyed()) {
        this.pendingPayload = null;
        void win.webContents.executeJavaScript(`window.__setTooltip(${payload});`, false).catch(() => {});
        if (!win.isVisible()) win.showInactive();
      } else {
        this.pendingPayload = payload;
      }
    };

    if (delay === 0) displayNow();
    else this.showTimer = setTimeout(displayNow, delay);
  }

  hide(): void {
    this.cancelTimer();
    this.pendingShow = false;
    this.pendingPayload = null;
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  dispose(): void {
    this.cancelTimer();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
    this.ready = false;
  }

  private cancelTimer(): void {
    if (this.showTimer) {
      clearTimeout(this.showTimer);
      this.showTimer = null;
    }
  }
}
