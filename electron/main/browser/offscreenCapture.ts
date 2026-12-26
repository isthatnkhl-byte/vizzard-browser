import type { BrowserWindow, Session, WebContents } from "electron";
import { assertSafeUrlForLLM } from "./urlUtils";

export interface OffscreenWorkerOptions {
  width?: number;
  height?: number;
  frameRate?: number;
  session?: Session;
  preloadPath?: string;
  userAgent?: string;
}

export interface OffscreenCaptureOptions extends OffscreenWorkerOptions {
  url: string;
  waitMs?: number;
  timeoutMs?: number;
  quality?: number;
  signal?: AbortSignal;
}

export interface OffscreenCaptureResult {
  url: string;
  title: string;
  width: number;
  height: number;
  base64: string;
  mimeType: "image/jpeg";
}

export interface OffscreenWorkerHandle {
  window: BrowserWindow;
  webContents: WebContents;
  captureJpeg(quality?: number): Promise<{ base64: string; width: number; height: number }>;
  dispose(): void;
}

export function normalizeOffscreenDimensions(opts?: {
  width?: number;
  height?: number;
  frameRate?: number;
  quality?: number;
}): { width: number; height: number; frameRate: number; quality: number } {
  const width = Math.max(320, Math.min(2560, Math.round(opts?.width ?? 1280)));
  const height = Math.max(240, Math.min(1600, Math.round(opts?.height ?? 800)));
  const frameRate = Math.max(1, Math.min(60, Math.round(opts?.frameRate ?? 30)));
  const quality = Math.max(20, Math.min(100, Math.round(opts?.quality ?? 82)));
  return { width, height, frameRate, quality };
}

/**
 * Creates a hardened, unshown `offscreen: true` BrowserWindow worker tab that renders real
 * Chromium compositor frames without displaying an OS window. Intended for headless automation,
 * background research, and CI capture where `show: false` non-OSR windows stall `capturePage()`.
 */
export async function createOffscreenWorkerWindow(
  opts?: OffscreenWorkerOptions,
): Promise<OffscreenWorkerHandle> {
  const { BrowserWindow: ElectronBrowserWindow } = await import("electron");
  const { width, height, frameRate } = normalizeOffscreenDimensions(opts);
  const win = new ElectronBrowserWindow({
    show: false,
    width,
    height,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      ...(opts?.session ? { session: opts.session } : {}),
      ...(opts?.preloadPath ? { preload: opts.preloadPath } : {}),
    },
  });
  const wc = win.webContents;
  if (typeof wc.setFrameRate === "function") {
    wc.setFrameRate(frameRate);
  }
  if (opts?.userAgent) {
    wc.setUserAgent(opts.userAgent);
  }

  return {
    window: win,
    webContents: wc,
    async captureJpeg(quality = 82) {
      if (win.isDestroyed() || wc.isDestroyed()) {
        throw new Error("Offscreen worker window was closed before capture.");
      }
      const q = normalizeOffscreenDimensions({ quality }).quality;
      const img = await wc.capturePage();
      const rawSize = img.getSize();
      if (rawSize.width <= 0 || rawSize.height <= 0) {
        throw new Error("Offscreen worker produced an empty frame.");
      }
      const needsResize =
        (rawSize.width !== width || rawSize.height !== height) &&
        typeof img.resize === "function";
      const outImg = needsResize ? img.resize({ width, height }) : img;
      const outSize = outImg.getSize();
      return {
        base64: outImg.toJPEG(q).toString("base64"),
        width: outSize.width,
        height: outSize.height,
      };
    },
    dispose() {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    },
  };
}

/**
 * Loads a validated HTTP/HTTPS URL inside an ephemeral `offscreen: true` worker window,
 * captures a 1:1 CSS-normalized JPEG frame, and always destroys the worker in `finally`.
 */
export async function captureOffscreenUrl(
  opts: OffscreenCaptureOptions,
): Promise<OffscreenCaptureResult> {
  const safe = assertSafeUrlForLLM(opts.url);
  if (!safe.ok) {
    throw new Error(safe.reason);
  }
  opts.signal?.throwIfAborted();
  const { width, height, quality } = normalizeOffscreenDimensions(opts);
  const timeoutMs = Math.max(1_000, Math.min(30_000, Math.round(opts.timeoutMs ?? 12_000)));
  const waitMs = Math.max(0, Math.min(5_000, Math.round(opts.waitMs ?? 250)));

  const worker = await createOffscreenWorkerWindow({ ...opts, width, height });
  const onAbort = () => worker.dispose();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Offscreen capture load timed out.")), timeoutMs);
      worker.webContents.once("did-finish-load", () => {
        clearTimeout(timer);
        resolve();
      });
      worker.webContents.once("did-fail-load", (_ev, code, desc) => {
        clearTimeout(timer);
        reject(new Error(`Offscreen load failed (${code}): ${desc}`));
      });
      void worker.window.loadURL(opts.url).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    opts.signal?.throwIfAborted();
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const shot = await worker.captureJpeg(quality);
    return {
      url: worker.webContents.getURL() || opts.url,
      title: worker.webContents.getTitle() || "",
      width: shot.width,
      height: shot.height,
      base64: shot.base64,
      mimeType: "image/jpeg",
    };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    worker.dispose();
  }
}
