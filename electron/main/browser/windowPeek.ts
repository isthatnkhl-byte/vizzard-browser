import { BrowserWindow, screen } from "electron";

export interface WindowPeekOptions {
  url: string;
  anchorBounds?: { x: number; y: number; width: number; height: number };
  partition?: string;
}

const BLOCKED_PEEK_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
]);

export function isAllowedPeekUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (BLOCKED_PEEK_HOSTS.has(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Hardened OS-native floating preview window (`WindowPeek`) for Shift+Click
 * link inspection and sidecar previews without disturbing the active tab stack.
 * Blocks popups, non-HTTP(S) redirects, and cloud metadata SSRF, and dismisses on Escape.
 */
export class WindowPeekController {
  private win: BrowserWindow | null = null;
  private currentUrl = "";

  open(
    opts: WindowPeekOptions & { onPromoteToTab?: (url: string) => void },
    parent?: BrowserWindow | null,
  ): boolean {
    if (!isAllowedPeekUrl(opts.url)) return false;
    this.currentUrl = opts.url;

    const parentBounds = parent && !parent.isDestroyed() ? parent.getBounds() : null;
    const display = screen.getDisplayNearestPoint({
      x: parentBounds ? parentBounds.x + Math.round(parentBounds.width / 2) : 400,
      y: parentBounds ? parentBounds.y + Math.round(parentBounds.height / 2) : 300,
    }).workArea;

    const width = Math.min(920, Math.max(540, Math.round(display.width * 0.62)));
    const height = Math.min(700, Math.max(440, Math.round(display.height * 0.72)));
    const x = Math.round(display.x + (display.width - width) / 2);
    const y = Math.round(display.y + (display.height - height) / 2);

    if (!this.win || this.win.isDestroyed()) {
      this.win = new BrowserWindow({
        parent: parent ?? undefined,
        width,
        height,
        x,
        y,
        show: false,
        frame: true,
        autoHideMenuBar: true,
        title: "Vizzard Peek",
        backgroundColor: "#14151a",
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          ...(opts.partition ? { partition: opts.partition } : {}),
        },
      });
      // Security hardening: block arbitrary popup windows & unsafe protocol redirects
      this.win.webContents.setWindowOpenHandler(({ url }) => {
        if (isAllowedPeekUrl(url) && opts.onPromoteToTab) {
          opts.onPromoteToTab(url);
        }
        return { action: "deny" };
      });
      this.win.webContents.on("will-navigate", (ev, targetUrl) => {
        if (!isAllowedPeekUrl(targetUrl)) {
          ev.preventDefault();
        } else {
          this.currentUrl = targetUrl;
        }
      });
      this.win.webContents.on("before-input-event", (_ev, input) => {
        if (input.type === "keyDown" && input.key === "Escape") {
          this.close();
        }
      });
      this.win.on("closed", () => {
        this.win = null;
        this.currentUrl = "";
      });
    } else {
      this.win.setBounds({ x, y, width, height });
    }

    void this.win.loadURL(opts.url).catch(() => {});
    this.win.show();
    return true;
  }

  getCurrentUrl(): string {
    return this.currentUrl;
  }

  isOpen(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = null;
    this.currentUrl = "";
  }
}
