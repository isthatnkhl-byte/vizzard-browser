import {
  type BrowserWindow,
  desktopCapturer,
  type DesktopCapturerSource,
  type Streams,
  WebContentsView,
} from "electron";

export interface DisplayMediaSourceItem {
  id: string;
  name: string;
  kind: "screen" | "window";
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
}

export interface DisplayMediaSelectionPayload {
  origin: string;
  audioRequested: boolean;
  canShareSystemAudio: boolean;
  theme: "dark" | "light";
  accentHex: string;
  sources: DisplayMediaSourceItem[];
}

export function buildDisplayMediaCallbackPayload(opts: {
  source?: DesktopCapturerSource | null;
  audioRequested: boolean;
  includeSystemAudio: boolean;
  platform?: NodeJS.Platform;
}): Streams {
  if (!opts.source) return {};
  const platform = opts.platform ?? process.platform;
  const allowAudio = platform === "win32" && Boolean(opts.audioRequested) && Boolean(opts.includeSystemAudio);
  return {
    video: opts.source,
    ...(allowAudio ? { audio: "loopback" as const } : {}),
  };
}

const DISPLAY_MEDIA_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    user-select: none;
  }
  .backdrop {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(5, 8, 12, 0.58);
    backdrop-filter: blur(8px);
    padding: 20px;
  }
  .modal {
    width: min(680px, 100%);
    max-height: min(560px, 100%);
    display: flex;
    flex-direction: column;
    background: rgba(16, 20, 26, 0.98);
    color: #f3f6fa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 14px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
    overflow: hidden;
  }
  .modal.light {
    background: rgba(250, 251, 254, 0.99);
    color: #141820;
    border-color: rgba(16, 24, 36, 0.14);
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 18px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .modal.light .header { border-bottom-color: rgba(16, 24, 36, 0.09); }
  .title { font-size: 14.5px; font-weight: 600; }
  .subtitle { font-size: 12px; color: #9aa6b8; margin-top: 2px; }
  .modal.light .subtitle { color: #5b6678; }
  .close-btn {
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    opacity: 0.7;
    cursor: pointer;
    display: grid;
    place-items: center;
  }
  .close-btn:hover { opacity: 1; background: rgba(255, 255, 255, 0.08); }
  .modal.light .close-btn:hover { background: rgba(16, 24, 36, 0.07); }
  .tabs {
    display: flex;
    gap: 8px;
    padding: 10px 18px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }
  .modal.light .tabs { border-bottom-color: rgba(16, 24, 36, 0.08); }
  .tab {
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    color: inherit;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .modal.light .tab {
    border-color: rgba(16, 24, 36, 0.12);
    background: rgba(16, 24, 36, 0.04);
  }
  .tab.active {
    background: var(--accent, #10b981);
    color: #08120c;
    border-color: transparent;
    font-weight: 600;
  }
  .grid {
    flex: 1;
    overflow-y: auto;
    padding: 14px 18px;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(185px, 1fr));
    gap: 12px;
    min-height: 210px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 8px;
    border-radius: 10px;
    border: 1.5px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.03);
    cursor: pointer;
    text-align: left;
    color: inherit;
    transition: border-color 120ms ease, background 120ms ease;
  }
  .modal.light .card {
    border-color: rgba(16, 24, 36, 0.12);
    background: rgba(16, 24, 36, 0.03);
  }
  .card:hover { background: rgba(255, 255, 255, 0.07); }
  .modal.light .card:hover { background: rgba(16, 24, 36, 0.06); }
  .card.selected {
    border-color: var(--accent, #10b981);
    background: rgba(16, 185, 129, 0.12);
  }
  .thumb {
    width: 100%;
    aspect-ratio: 16 / 9;
    border-radius: 6px;
    object-fit: cover;
    background: #0b0e14;
  }
  .card-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .app-icon { width: 15px; height: 15px; border-radius: 3px; flex-shrink: 0; }
  .card-title {
    font-size: 12px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .empty {
    grid-column: 1 / -1;
    display: grid;
    place-items: center;
    padding: 36px;
    font-size: 12.5px;
    color: #9aa6b8;
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 18px 15px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  .modal.light .footer { border-top-color: rgba(16, 24, 36, 0.09); }
  .audio-toggle {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: #c8d2e0;
    cursor: pointer;
  }
  .modal.light .audio-toggle { color: #364152; }
  .actions { display: flex; gap: 8px; margin-left: auto; }
  .btn {
    padding: 7px 16px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: inherit;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .modal.light .btn {
    border-color: rgba(16, 24, 36, 0.15);
    background: rgba(16, 24, 36, 0.05);
  }
  .btn.primary {
    background: var(--accent, #10b981);
    color: #06130b;
    border-color: transparent;
    font-weight: 600;
  }
  .btn.primary:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
</head>
<body>
  <div id="backdrop" class="backdrop">
    <div id="modal" class="modal" role="dialog" aria-modal="true" aria-label="Choose what to share">
      <div class="header">
        <div>
          <div class="title">Choose what to share</div>
          <div id="originLabel" class="subtitle"></div>
        </div>
        <button id="closeBtn" class="close-btn" title="Cancel">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
            <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
          </svg>
        </button>
      </div>
      <div class="tabs">
        <button id="tabScreen" class="tab active" type="button">Entire Screen</button>
        <button id="tabWindow" class="tab" type="button">Windows</button>
      </div>
      <div id="grid" class="grid"></div>
      <div class="footer">
        <label id="audioWrap" class="audio-toggle">
          <input id="audioChk" type="checkbox" />
          <span>Share system audio</span>
        </label>
        <div class="actions">
          <button id="cancelBtn" class="btn" type="button">Cancel</button>
          <button id="shareBtn" class="btn primary" type="button">Share</button>
        </div>
      </div>
    </div>
  </div>
  <script>
    var allSources = [];
    var activeKind = "screen";
    var selectedId = "";
    var tabScreen = document.getElementById("tabScreen");
    var tabWindow = document.getElementById("tabWindow");
    var grid = document.getElementById("grid");
    var shareBtn = document.getElementById("shareBtn");
    var audioWrap = document.getElementById("audioWrap");
    var audioChk = document.getElementById("audioChk");

    function sendCancel() {
      if (window.__vizzardPopover) {
        window.__vizzardPopover.sendAction({ scope: "displaymedia", type: "cancel" });
      }
    }
    function sendShare() {
      if (!selectedId || !window.__vizzardPopover) return;
      window.__vizzardPopover.sendAction({
        scope: "displaymedia",
        type: "select",
        sourceId: selectedId,
        shareAudio: !!(audioWrap.style.display !== "none" && audioChk.checked)
      });
    }

    function renderGrid() {
      tabScreen.classList.toggle("active", activeKind === "screen");
      tabWindow.classList.toggle("active", activeKind === "window");
      var list = allSources.filter(function(s) { return s.kind === activeKind; });
      if (!list.some(function(s) { return s.id === selectedId; })) {
        selectedId = list[0] ? list[0].id : "";
      }
      shareBtn.disabled = !selectedId;
      grid.textContent = "";
      if (list.length === 0) {
        var empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = activeKind === "screen" ? "No displays found." : "No application windows found.";
        grid.appendChild(empty);
        return;
      }
      for (var i = 0; i < list.length; i++) {
        (function(src) {
          var card = document.createElement("button");
          card.type = "button";
          card.className = "card" + (src.id === selectedId ? " selected" : "");
          var img = document.createElement("img");
          img.className = "thumb";
          img.src = src.thumbnailDataUrl;
          img.alt = src.name;
          var meta = document.createElement("div");
          meta.className = "card-meta";
          if (src.appIconDataUrl) {
            var ico = document.createElement("img");
            ico.className = "app-icon";
            ico.src = src.appIconDataUrl;
            meta.appendChild(ico);
          }
          var title = document.createElement("span");
          title.className = "card-title";
          title.textContent = src.name;
          meta.appendChild(title);
          card.appendChild(img);
          card.appendChild(meta);
          card.addEventListener("click", function() {
            selectedId = src.id;
            renderGrid();
          });
          card.addEventListener("dblclick", function() {
            selectedId = src.id;
            sendShare();
          });
          grid.appendChild(card);
        })(list[i]);
      }
    }

    tabScreen.addEventListener("click", function() { activeKind = "screen"; renderGrid(); });
    tabWindow.addEventListener("click", function() { activeKind = "window"; renderGrid(); });
    document.getElementById("closeBtn").addEventListener("click", sendCancel);
    document.getElementById("cancelBtn").addEventListener("click", sendCancel);
    shareBtn.addEventListener("click", sendShare);
    document.getElementById("backdrop").addEventListener("click", function(e) {
      if (e.target === e.currentTarget) sendCancel();
    });
    window.addEventListener("keydown", function(e) {
      if (e.key === "Escape") sendCancel();
    });

    window.__setDisplayMediaPayload = function(data) {
      var modal = document.getElementById("modal");
      modal.classList.toggle("light", data.theme === "light");
      modal.style.setProperty("--accent", data.accentHex || "#10b981");
      var safeOrigin = String(data.origin || "This site")
        .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
        .slice(0, 120) || "This site";
      document.getElementById("originLabel").textContent =
        safeOrigin + " wants to view your screen or window";
      allSources = Array.isArray(data.sources) ? data.sources : [];
      var hasScreens = allSources.some(function(s) { return s.kind === "screen"; });
      activeKind = hasScreens ? "screen" : "window";
      selectedId = "";
      audioWrap.style.display = data.canShareSystemAudio ? "inline-flex" : "none";
      audioChk.checked = false;
      renderGrid();
    };
  </script>
</body>
</html>`;

export class DisplayMediaPickerController {
  private readonly window: BrowserWindow;
  private readonly preloadPath: string;
  private view: WebContentsView | null = null;
  private readyPromise: Promise<void> | null = null;
  private isLoaded = false;
  private pending: {
    audioRequested: boolean;
    sourceMap: Map<string, DesktopCapturerSource>;
    resolve: (streams: Streams) => void;
  } | null = null;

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
    view.setVisible(false);
    this.view = view;
    this.window.contentView.addChildView(view);

    this.readyPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.isLoaded = true;
        resolve();
      };
      view.webContents.once("did-finish-load", finish);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(DISPLAY_MEDIA_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  private syncBounds(): void {
    if (!this.view || this.window.isDestroyed()) return;
    const { width, height } = this.window.getContentBounds();
    this.view.setBounds({
      x: 0,
      y: 0,
      width: Math.max(400, width),
      height: Math.max(300, height),
    });
  }

  private bringToFront(): void {
    if (!this.view || this.window.isDestroyed()) return;
    try {
      this.window.contentView.removeChildView(this.view);
      this.window.contentView.addChildView(this.view);
    } catch {
      // Ignore ordering error
    }
  }

  cancelPending(): void {
    if (this.pending) {
      const { resolve } = this.pending;
      this.pending = null;
      resolve({});
    }
    this.hide();
  }

  handleAction(action: Record<string, unknown>): void {
    if (!this.pending) {
      this.hide();
      return;
    }
    const { audioRequested, sourceMap, resolve } = this.pending;
    this.pending = null;
    this.hide();

    if (action.type === "select" && typeof action.sourceId === "string") {
      const chosen = sourceMap.get(action.sourceId);
      resolve(
        buildDisplayMediaCallbackPayload({
          source: chosen,
          audioRequested,
          includeSystemAudio: Boolean(action.shareAudio),
        }),
      );
      return;
    }
    resolve({});
  }

  async pickSource(opts: {
    origin: string;
    audioRequested: boolean;
    theme: "dark" | "light";
    accentHex: string;
  }): Promise<Streams> {
    this.cancelPending();

    let sources: DesktopCapturerSource[] = [];
    try {
      sources = await desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true,
      });
    } catch {
      return {};
    }

    if (sources.length === 0) return {};

    if (this.window.isDestroyed()) {
      return {};
    }

    await this.ensureView();
    if (!this.view || !this.isLoaded || this.view.webContents.isDestroyed()) {
      return {};
    }

    const sourceMap = new Map<string, DesktopCapturerSource>();
    const items: DisplayMediaSourceItem[] = [];
    for (const s of sources) {
      sourceMap.set(s.id, s);
      const isScreen = s.id.startsWith("screen:");
      items.push({
        id: s.id,
        name: s.name || (isScreen ? "Screen" : "Window"),
        kind: isScreen ? "screen" : "window",
        thumbnailDataUrl: s.thumbnail?.toDataURL() || "",
        appIconDataUrl: !isScreen && s.appIcon ? s.appIcon.toDataURL() : null,
      });
    }

    const payload: DisplayMediaSelectionPayload = {
      origin: opts.origin,
      audioRequested: opts.audioRequested,
      canShareSystemAudio: process.platform === "win32" && opts.audioRequested,
      theme: opts.theme,
      accentHex: opts.accentHex,
      sources: items,
    };

    return new Promise<Streams>((resolve) => {
      this.pending = {
        audioRequested: opts.audioRequested,
        sourceMap,
        resolve,
      };
      this.syncBounds();
      this.bringToFront();
      void this.view!.webContents
        .executeJavaScript(`window.__setDisplayMediaPayload(${JSON.stringify(payload)});`)
        .then(() => {
          if (!this.pending || !this.view || this.view.webContents.isDestroyed()) return;
          this.view.setVisible(true);
        })
        .catch(() => {
          this.cancelPending();
        });
    });
  }

  hide(): void {
    if (!this.view) return;
    try {
      this.view.setVisible(false);
    } catch {
      // Ignore
    }
  }

  destroy(): void {
    this.cancelPending();
    if (!this.view) return;
    try {
      if (!this.window.isDestroyed()) {
        this.window.contentView.removeChildView(this.view);
      }
      this.view.webContents.close();
    } catch {
      // Ignore
    }
    this.view = null;
    this.readyPromise = null;
    this.isLoaded = false;
  }
}
