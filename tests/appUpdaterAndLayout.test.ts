import { EventEmitter } from "node:events";
import fs from "node:fs";
import type https from "node:https";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  buildFallbackReleasePayloadFromTag,
  downloadBinaryWithProgress,
  extractTagFromReleaseRedirectUrl,
  isNewerSemver,
  normalizeVersionLabel,
  parseSemverTuple,
  resolveExtractedAppRoot,
  selectReleaseAsset,
  selectReleaseSetupAsset,
} from "../electron/main/browser/appUpdater";
import { AppStore } from "../electron/main/storage/appStore";

describe("In-App GitHub Updater & Top/Left Tab Layout", () => {
  it("parses and compares SemVer release tags accurately", () => {
    expect(parseSemverTuple("v1.2.2")).toEqual([1, 2, 2]);
    expect(normalizeVersionLabel("v1.2.0-beta.1")).toBe("1.2.0");

    expect(isNewerSemver("v1.2.2", "1.2.1")).toBe(true);
    expect(isNewerSemver("v1.3.0", "1.2.9")).toBe(true);
    expect(isNewerSemver("v2.0.0", "1.99.99")).toBe(true);
    expect(isNewerSemver("v1.2.2", "1.2.2")).toBe(false);
    expect(isNewerSemver("v1.2.1", "1.2.2")).toBe(false);
  });

  it("selects Vizzard-win32-x64.zip over setup executables and resolves extracted root", () => {
    const picked = selectReleaseAsset([
      { name: "VizzardSetup.exe", browser_download_url: "https://example.com/VizzardSetup.exe", size: 39000 },
      { name: "Vizzard-win32-x64.zip", browser_download_url: "https://example.com/Vizzard-win32-x64.zip", size: 141000000 },
    ]);
    expect(picked?.name).toBe("Vizzard-win32-x64.zip");

    const fallback = selectReleaseAsset([
      { name: "VizzardSetup.exe", browser_download_url: "https://example.com/VizzardSetup.exe" },
    ]);
    expect(fallback?.name).toBe("VizzardSetup.exe");
    expect(
      selectReleaseSetupAsset([
        { name: "Vizzard-win32-x64.zip", browser_download_url: "https://example.com/zip.zip" },
        { name: "VizzardSetup.exe", browser_download_url: "https://example.com/VizzardSetup.exe" },
      ])?.name,
    ).toBe("VizzardSetup.exe");
    expect(selectReleaseAsset([])).toBeNull();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-extract-"));
    try {
      const nested = path.join(tmpDir, "Vizzard-win32-x64");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, "Vizzard.exe"), "MZ");
      expect(resolveExtractedAppRoot(tmpDir)).toBe(nested);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("defaults tabLayout to left and persists top layout preference in AppStore", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-layout-"));
    try {
      const store = new AppStore(tmpDir);
      expect(store.getSettings().tabLayout).toBe("left");

      const updated = store.updateSettings({ tabLayout: "top" });
      expect(updated.tabLayout).toBe("top");
      store.flushSync();

      const reloaded = new AppStore(tmpDir);
      expect(reloaded.getSettings().tabLayout).toBe("top");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects stalled or truncated mid-stream update downloads instead of hanging at 28%", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-upd-stall-"));
    try {
      const stalledDest = path.join(tmpDir, "stalled.zip");
      const fakeStallGet = ((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
        const req = new EventEmitter() as EventEmitter & { destroy: (e?: Error) => void };
        req.destroy = (err?: Error) => {
          if (err) req.emit("error", err);
        };
        const res = new PassThrough() as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
          complete: boolean;
        };
        res.statusCode = 200;
        res.headers = { "content-length": "1000" };
        res.complete = false;
        setTimeout(() => {
          cb(res);
          res.write(Buffer.alloc(280, 0x50)); // 28% sent then silently stops
        }, 10);
        return req;
      }) as unknown as typeof https.get;

      await expect(
        downloadBinaryWithProgress(
          "https://github.com/isthatnkhl-byte/vizzard-browser/releases/download/v1.4.0/Vizzard-win32-x64.zip",
          stalledDest,
          "Vizzard/1.3.5",
          () => {},
          1,
          { idleTimeoutMs: 120, httpsGet: fakeStallGet },
        ),
      ).rejects.toThrow(/stalled/i);
      expect(fs.existsSync(stalledDest)).toBe(false);

      // Also verify premature close / incomplete content-length rejects cleanly
      const truncatedDest = path.join(tmpDir, "truncated.zip");
      const fakeTruncatedGet = ((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
        const req = new EventEmitter() as EventEmitter & { destroy: (e?: Error) => void };
        req.destroy = () => {};
        const res = new PassThrough() as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
          complete: boolean;
        };
        res.statusCode = 200;
        res.headers = { "content-length": "1000" };
        res.complete = false;
        setTimeout(() => {
          cb(res);
          res.write(Buffer.alloc(280, 0x50));
          res.emit("aborted");
        }, 10);
        return req;
      }) as unknown as typeof https.get;

      await expect(
        downloadBinaryWithProgress(
          "https://github.com/isthatnkhl-byte/vizzard-browser/releases/download/v1.4.0/Vizzard-win32-x64.zip",
          truncatedDest,
          "Vizzard/1.3.5",
          () => {},
          1,
          { idleTimeoutMs: 500, httpsGet: fakeTruncatedGet },
        ),
      ).rejects.toThrow(/aborted/i);
      expect(fs.existsSync(truncatedDest)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts release tag from GitHub web redirect fallback when REST API returns HTTP 403", () => {
    expect(
      extractTagFromReleaseRedirectUrl("https://github.com/isthatnkhl-byte/vizzard-browser/releases/tag/v1.4.2"),
    ).toBe("v1.4.2");
    expect(extractTagFromReleaseRedirectUrl("/isthatnkhl-byte/vizzard-browser/releases/tag/v1.4.2")).toBe("v1.4.2");
    expect(extractTagFromReleaseRedirectUrl("https://github.com/isthatnkhl-byte/vizzard-browser/releases")).toBeNull();

    const payload = buildFallbackReleasePayloadFromTag("v1.4.2");
    expect(payload.tag_name).toBe("v1.4.2");
    expect(selectReleaseAsset(payload.assets)?.url).toBe(
      "https://github.com/isthatnkhl-byte/vizzard-browser/releases/download/v1.4.2/Vizzard-win32-x64.zip",
    );
    expect(selectReleaseSetupAsset(payload.assets)?.url).toBe(
      "https://github.com/isthatnkhl-byte/vizzard-browser/releases/download/v1.4.2/VizzardSetup.exe",
    );
  });

  it("renders inline glowing search nav, edge-rounded tab viewport, tools notch, and left-middle bookmark strips", () => {
    const appSource = fs.readFileSync(path.resolve("src/App.tsx"), "utf8");
    const cssSource = fs.readFileSync(path.resolve("src/styles/app.css"), "utf8");
    const tabManagerSource = fs.readFileSync(
      path.resolve("electron/main/browser/tabManager.ts"),
      "utf8",
    );
    const appStoreSource = fs.readFileSync(path.resolve("electron/main/storage/appStore.ts"), "utf8");
    const overlaySource = fs.readFileSync(
      path.resolve("electron/main/browser/topNotchOverlays.ts"),
      "utf8",
    );

    expect(appSource).not.toContain("omnibox-notch-pill");
    expect(appSource).not.toContain("omnibox-notch-pulse-left");
    expect(appSource).toContain("omnibox-orbit-ring");
    expect(appSource).toContain("omnibox-wrap");
    expect(appSource).toContain("omnibox-tab-hint");
    expect(cssSource).toContain("@keyframes omniboxNeonOrbit");
    expect(cssSource).toMatch(/\.viewport-pane\s*\{[^}]*border-radius:\s*14px/);
    expect(tabManagerSource).toContain("setBorderRadius");
    expect(appSource).toContain('data-notch-trigger="true"');
    expect(appSource).toContain("nav-actions-dock");
    expect(appSource).toContain("nav-actions-divider");
    expect(appSource).toContain("tools-notch-pill");
    expect(appSource).toContain("nav-agent-chat-pill");
    expect(appSource).toContain("koda-bust-open.png");
    expect(appSource).toContain("omnibox:suggest-show");
    expect(appSource).not.toContain("<span>Vizzard</span>");
    expect(appSource).not.toContain("titlebar-chat-pill");
    expect(cssSource).toMatch(/\.center-column\s*\{[^}]*border-radius:\s*14px/);
    expect(cssSource).toMatch(/\.viewport-stage\s*\{[^}]*padding:\s*0/);
    expect(appSource).toContain("rail-bookmarks-strip");
    expect(appSource).toContain("ws-bookmarks-section");
    expect(appSource).not.toContain('className="bookmarks-bar"');
    expect(appStoreSource).toMatch(/showBookmarksBar:\s*true/);
    expect(overlaySource).toContain("ToolsNotchController");
    expect(overlaySource).toContain("getCursorScreenPoint");
    expect(appSource.replace(/\r\n/g, "\n")).toContain(
      '{!isHtmlFullscreenActive && (\n          <div className="nav-toolbar">',
    );
    expect(appSource).toContain('"chat.delta"');
  });

  it("registers Windows default browser protocols and .pdf/.md file associations in osIntegration & installer", () => {
    const osSource = fs.readFileSync(
      path.resolve("electron/main/browser/osIntegration.ts"),
      "utf8",
    );
    const setupSource = fs.readFileSync(path.resolve("installer/VizzardSetup.cs"), "utf8");
    for (const ext of [".pdf", ".md", ".markdown", ".html", ".htm"]) {
      expect(osSource).toContain(`"${ext}"`);
      expect(setupSource).toContain(`"${ext}"`);
    }
    expect(osSource).toContain("Software\\\\Clients\\\\StartMenuInternet\\\\Vizzard\\\\Capabilities");
    expect(setupSource).toContain("OpenWithProgids");
    expect(setupSource).toContain("SupportedTypes");
  });
});
