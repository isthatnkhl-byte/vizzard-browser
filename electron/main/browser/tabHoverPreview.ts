import { BrowserWindow, WebContentsView } from "electron";
import type { LayoutViewportRect } from "../../../shared/types";

export interface TabHoverPreviewPayload {
  title: string;
  url: string;
  faviconUrl?: string;
  imageDataUrl?: string;
  statusBadge?: string;
  memoryLabel?: string;
  isInternal?: boolean;
  isIncognito?: boolean;
  isHibernated?: boolean;
  isGroup?: boolean;
  groupSummary?: string[];
  theme: "dark" | "light";
  accentHex: string;
}

const PREVIEW_HTML = `<!doctype html>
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
  .card {
    width: 100%;
    height: 100%;
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: #16171f;
    color: #f4f4f6;
    border: 1px solid rgba(255, 255, 255, 0.13);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.52);
    opacity: 0;
    transform: translate3d(-4px, 0, 0);
    transition: opacity 95ms cubic-bezier(0.22, 1, 0.36, 1), transform 110ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  .card.visible {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
  .card.light {
    background: #ffffff;
    color: #141417;
    border-color: rgba(0, 0, 0, 0.12);
    box-shadow: 0 12px 28px rgba(15, 23, 42, 0.14);
  }
  .card.incognito {
    background: #14161d;
    color: #eef1f7;
    border-color: rgba(148, 163, 184, 0.28);
  }
  .thumb-wrap {
    position: relative;
    width: 100%;
    flex: 1;
    min-height: 0;
    background: linear-gradient(160deg, rgba(255, 255, 255, 0.03), rgba(0, 0, 0, 0.26));
    overflow: hidden;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .card.light .thumb-wrap {
    background: linear-gradient(160deg, #f8f7fc, #eef0f6);
    border-bottom-color: rgba(0, 0, 0, 0.08);
  }
  .thumb-wrap.hidden {
    display: none;
  }
  .thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top center;
    display: block;
  }
  .thumb-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 10px 14px;
  }
  .thumb-placeholder-icon {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.12);
    flex-shrink: 0;
  }
  .card.light .thumb-placeholder-icon {
    background: rgba(0, 0, 0, 0.045);
    border-color: rgba(0, 0, 0, 0.09);
  }
  .thumb-placeholder-icon img {
    width: 17px;
    height: 17px;
    object-fit: contain;
    border-radius: 4px;
  }
  .thumb-placeholder-label {
    font-size: 11px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.65);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card.light .thumb-placeholder-label {
    color: rgba(20, 20, 23, 0.65);
  }
  .group-list {
    width: 100%;
    height: 100%;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 5px;
  }
  .group-row {
    font-size: 11px;
    color: rgba(255, 255, 255, 0.8);
    padding: 4px 8px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.055);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card.light .group-row {
    color: rgba(20, 20, 23, 0.82);
    background: rgba(0, 0, 0, 0.045);
  }
  .meta {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex-shrink: 0;
  }
  .meta.compact-only {
    height: 100%;
    justify-content: center;
    padding: 11px 13px;
  }
  .meta-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .favicon {
    width: 15px;
    height: 15px;
    border-radius: 4px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .favicon-svg {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .title {
    flex: 1;
    min-width: 0;
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .badge {
    font-size: 9.5px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    flex-shrink: 0;
    letter-spacing: 0.02em;
  }
  .url {
    font-size: 11px;
    color: #9ca3af;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding-left: 24px;
  }
  .card.light .url {
    color: #6b7280;
  }
</style>
</head>
<body>
  <div id="card" class="card">
    <div id="thumbWrap" class="thumb-wrap">
      <img id="thumbImg" class="thumb-img" alt="" style="display:none" />
      <div id="thumbPlaceholder" class="thumb-placeholder" style="display:none">
        <div class="thumb-placeholder-icon" id="phIcon"></div>
        <div class="thumb-placeholder-label" id="phLabel"></div>
      </div>
      <div id="groupList" class="group-list" style="display:none"></div>
    </div>
    <div id="metaBox" class="meta">
      <div class="meta-top">
        <img id="faviconImg" class="favicon" alt="" style="display:none" />
        <span id="faviconSvg" class="favicon-svg" style="display:none"></span>
        <span id="titleEl" class="title"></span>
        <span id="badgeEl" class="badge" style="display:none"></span>
      </div>
      <div id="urlEl" class="url"></div>
    </div>
  </div>
  <script>
    var VZ_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><rect x="1.5" y="1.5" width="21" height="21" rx="5.2" fill="#F5EFE2" stroke="#DDD3BE" stroke-width="0.9"/><text x="12" y="15.8" text-anchor="middle" font-family="Consolas, monospace" font-size="11" font-weight="800" fill="#111111">Vz</text></svg>';
    var GLOBE_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="3.8" ry="9"/><line x1="3.4" y1="12" x2="20.6" y2="12"/></svg>';
    var INCOGNITO_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11h18"/><path d="M5 11l2-5.5a1.5 1.5 0 0 1 1.4-1h7.2a1.5 1.5 0 0 1 1.4 1L19 11"/><circle cx="8" cy="16.5" r="2.5"/><circle cx="16" cy="16.5" r="2.5"/><path d="M10.5 16.5h3"/></svg>';
    var MOON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>';

    window.__setPreview = function(data) {
      var card = document.getElementById("card");
      var thumbWrap = document.getElementById("thumbWrap");
      var thumbImg = document.getElementById("thumbImg");
      var thumbPh = document.getElementById("thumbPlaceholder");
      var phIcon = document.getElementById("phIcon");
      var phLabel = document.getElementById("phLabel");
      var groupList = document.getElementById("groupList");
      var metaBox = document.getElementById("metaBox");
      var favImg = document.getElementById("faviconImg");
      var favSvg = document.getElementById("faviconSvg");
      var titleEl = document.getElementById("titleEl");
      var badgeEl = document.getElementById("badgeEl");
      var urlEl = document.getElementById("urlEl");

      if (!data) {
        card.classList.remove("visible");
        return;
      }

      card.classList.toggle("light", data.theme === "light" && !data.isIncognito);
      card.classList.toggle("incognito", Boolean(data.isIncognito));
      var accent = data.isIncognito ? "#94a3b8" : (data.accentHex || "#8b5cf6");
      card.style.boxShadow = "inset 0 2px 0 0 " + accent + ", 0 12px 30px rgba(0, 0, 0, 0.48)";

      titleEl.textContent = data.title || "Untitled";
      urlEl.textContent = data.memoryLabel ? (data.url ? data.url + "  •  " + data.memoryLabel : data.memoryLabel) : (data.url || "");

      if (data.statusBadge) {
        badgeEl.textContent = data.statusBadge;
        badgeEl.style.display = "inline-block";
        badgeEl.style.color = accent;
        badgeEl.style.background = accent + "24";
      } else if (data.isInternal) {
        badgeEl.textContent = data.isIncognito ? "Private" : "Vizzard";
        badgeEl.style.display = "inline-block";
        badgeEl.style.color = accent;
        badgeEl.style.background = accent + "20";
      } else {
        badgeEl.style.display = "none";
      }

      var hasFav = typeof data.faviconUrl === "string" && data.faviconUrl.indexOf("data:image/") === 0;
      if (hasFav) {
        favImg.src = data.faviconUrl;
        favImg.style.display = "block";
        favSvg.style.display = "none";
      } else {
        favImg.style.display = "none";
        favSvg.style.display = "inline-flex";
        favSvg.style.color = data.isIncognito ? "#cbd5e1" : (data.theme === "light" ? "#475569" : "#a1a1aa");
        favSvg.innerHTML = data.isIncognito ? INCOGNITO_SVG : (data.isInternal ? VZ_SVG : GLOBE_SVG);
      }

      if (data.imageDataUrl && data.imageDataUrl.startsWith("data:image/")) {
        thumbWrap.classList.remove("hidden");
        metaBox.classList.remove("compact-only");
        thumbImg.src = data.imageDataUrl;
        thumbImg.style.display = "block";
        thumbPh.style.display = "none";
        groupList.style.display = "none";
      } else if (data.isGroup && Array.isArray(data.groupSummary) && data.groupSummary.length > 0) {
        thumbWrap.classList.remove("hidden");
        metaBox.classList.remove("compact-only");
        thumbImg.style.display = "none";
        thumbPh.style.display = "none";
        groupList.style.display = "flex";
        groupList.textContent = "";
        for (var i = 0; i < data.groupSummary.length; i++) {
          var row = document.createElement("div");
          row.className = "group-row";
          row.textContent = data.groupSummary[i];
          groupList.appendChild(row);
        }
      } else if (data.isInternal) {
        thumbWrap.classList.add("hidden");
        metaBox.classList.add("compact-only");
        thumbImg.style.display = "none";
        thumbPh.style.display = "none";
        groupList.style.display = "none";
      } else {
        thumbWrap.classList.remove("hidden");
        metaBox.classList.remove("compact-only");
        thumbImg.style.display = "none";
        groupList.style.display = "none";
        thumbPh.style.display = "flex";
        phIcon.textContent = "";
        if (hasFav) {
          var img = document.createElement("img");
          img.src = data.faviconUrl;
          img.alt = "";
          phIcon.appendChild(img);
        } else {
          var iconWrap = document.createElement("span");
          iconWrap.style.display = "inline-flex";
          iconWrap.style.color = data.isIncognito ? "#cbd5e1" : accent;
          iconWrap.innerHTML = data.isHibernated ? MOON_SVG : (data.isIncognito ? INCOGNITO_SVG : GLOBE_SVG);
          phIcon.appendChild(iconWrap);
        }
        phLabel.textContent = data.isHibernated
          ? "Sleeping — RAM saved"
          : (data.url || "Active webpage");
      }

      requestAnimationFrame(function() {
        card.classList.add("visible");
      });
    };
  </script>
</body>
</html>`;

export class TabHoverPreviewController {
  private readonly window: BrowserWindow;
  private view: WebContentsView | null = null;
  private readyPromise: Promise<void> | null = null;
  private isLoaded = false;
  private isVisible = false;
  private requestSeq = 0;
  private lastBoundsKey = "";
  private idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly IDLE_DESTROY_MS = 30_000;

  constructor(window: BrowserWindow) {
    this.window = window;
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
      },
    });
    if (typeof view.setBackgroundColor === "function") {
      view.setBackgroundColor("#00000000");
    }
    if (typeof view.setBorderRadius === "function") {
      view.setBorderRadius(12);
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
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(PREVIEW_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  warmUp(): void {
    if (this.window.isDestroyed()) return;
    void this.ensureView();
  }

  beginRequest(): number {
    this.requestSeq += 1;
    return this.requestSeq;
  }

  isRequestCurrent(seq: number): boolean {
    return seq === this.requestSeq;
  }

  async show(
    seq: number,
    anchorRect: LayoutViewportRect,
    payload: TabHoverPreviewPayload,
    placement: "right" | "bottom" = "right",
  ): Promise<void> {
    if (this.window.isDestroyed() || seq !== this.requestSeq) return;
    await this.ensureView();
    if (this.window.isDestroyed() || seq !== this.requestSeq || !this.view) return;

    const { width: winW, height: winH } = this.window.getContentBounds();
    const cardW = 264;
    const cardH =
      payload.imageDataUrl || payload.isGroup
        ? 196
        : payload.isInternal
          ? 70
          : 112;

    const rawX =
      placement === "bottom"
        ? Math.round(anchorRect.x)
        : Math.round(anchorRect.x + anchorRect.width + 10);
    const x = Math.max(8, Math.min(rawX, Math.max(8, winW - cardW - 12)));
    const rawY =
      placement === "bottom"
        ? Math.round(anchorRect.y + anchorRect.height + 8)
        : Math.round(anchorRect.y + anchorRect.height / 2 - cardH / 2);
    const y = Math.max(8, Math.min(rawY, Math.max(8, winH - cardH - 12)));

    const boundsKey = `${x},${y},${cardW},${cardH}`;
    try {
      this.window.contentView.addChildView(this.view);
      if (boundsKey !== this.lastBoundsKey) {
        this.view.setBounds({ x, y, width: cardW, height: cardH });
        this.lastBoundsKey = boundsKey;
      }
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        await this.view.webContents.executeJavaScript(
          `window.__setPreview(${JSON.stringify(payload)});`,
          true,
        );
      }
      if (seq !== this.requestSeq || this.window.isDestroyed() || !this.view) return;
      if (!this.isVisible) {
        this.view.setVisible(true);
        this.isVisible = true;
      }
    } catch {
      // Ignore transient errors if window closed during hover
    }
  }

  hide(): void {
    this.requestSeq += 1;
    if (!this.view || !this.isVisible) return;
    this.isVisible = false;
    try {
      this.view.setVisible(false);
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        void this.view.webContents.executeJavaScript("window.__setPreview(null);", true).catch(() => {});
      }
    } catch {
      // Ignore if view/window already destroyed
    }
    if (this.idleDestroyTimer) clearTimeout(this.idleDestroyTimer);
    this.idleDestroyTimer = setTimeout(() => {
      this.idleDestroyTimer = null;
      if (!this.isVisible) this.destroy();
    }, TabHoverPreviewController.IDLE_DESTROY_MS);
  }

  destroy(): void {
    if (this.idleDestroyTimer) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
    this.requestSeq += 1;
    this.isVisible = false;
    this.isLoaded = false;
    this.lastBoundsKey = "";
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
