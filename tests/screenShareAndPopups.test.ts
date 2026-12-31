import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({
  app: { getPath: () => "", isPackaged: false },
  session: { fromPartition: () => ({}) },
}));
import type { DesktopCapturerSource } from "electron";
import {
  buildPopupBrowserWindowOptions,
  classifyWindowOpenRequest,
  isAllowedPopupUrl,
} from "../electron/main/browser/popupHelper";
import { buildDisplayMediaCallbackPayload } from "../electron/main/browser/displayMediaPicker";
import { ALLOWED_PERMISSIONS, mapSitePermissionKind } from "../electron/main/browser/sessionManager";

describe("Screen share & popup fixes", () => {
  it("allows blank portals, popouts, OAuth links, and sized popups as popup windows", () => {
    expect(isAllowedPopupUrl("")).toBe(true);
    expect(isAllowedPopupUrl("about:blank")).toBe(true);
    expect(isAllowedPopupUrl("https://discord.com/popout")).toBe(true);
    expect(isAllowedPopupUrl("javascript:void(0)")).toBe(false);

    const blankPortal = classifyWindowOpenRequest({ url: "", features: "width=860,height=620" });
    expect(blankPortal.allowed).toBe(true);
    expect(blankPortal.openAsPopup).toBe(true);
    expect(blankPortal.width).toBe(860);
    expect(blankPortal.height).toBe(620);

    const aboutBlank = classifyWindowOpenRequest({ url: "about:blank", features: "popup" });
    expect(aboutBlank.allowed).toBe(true);
    expect(aboutBlank.openAsPopup).toBe(true);

    const discordOAuth = classifyWindowOpenRequest({
      url: "https://discord.com/oauth2/authorize?client_id=123",
      features: "",
    });
    expect(discordOAuth.allowed).toBe(true);
    expect(discordOAuth.openAsPopup).toBe(true);

    const regularLink = classifyWindowOpenRequest({
      url: "https://example.com/article",
      features: "",
      disposition: "foreground-tab",
    });
    expect(regularLink.allowed).toBe(true);
    expect(regularLink.openAsPopup).toBe(false);
  });

  it("builds sandboxed popup BrowserWindow options with requested dimensions", () => {
    const opts = buildPopupBrowserWindowOptions({ width: 920, height: 680 });
    expect(opts.width).toBe(920);
    expect(opts.height).toBe(680);
    expect(opts.autoHideMenuBar).toBe(true);
    expect(opts.webPreferences?.sandbox).toBe(true);
    expect(opts.webPreferences?.contextIsolation).toBe(true);
    expect(opts.webPreferences?.nodeIntegration).toBe(false);
  });

  it("builds DisplayMedia callback payload respecting audioRequested and user toggle", () => {
    const mockSource = { id: "screen:0:0", name: "Entire screen" } as DesktopCapturerSource;

    expect(
      buildDisplayMediaCallbackPayload({
        source: null,
        audioRequested: true,
        includeSystemAudio: true,
        platform: "win32",
      }),
    ).toEqual({});

    expect(
      buildDisplayMediaCallbackPayload({
        source: mockSource,
        audioRequested: false,
        includeSystemAudio: true,
        platform: "win32",
      }),
    ).toEqual({ video: mockSource });

    expect(
      buildDisplayMediaCallbackPayload({
        source: mockSource,
        audioRequested: true,
        includeSystemAudio: true,
        platform: "win32",
      }),
    ).toEqual({ video: mockSource, audio: "loopback" });

    expect(
      buildDisplayMediaCallbackPayload({
        source: mockSource,
        audioRequested: true,
        includeSystemAudio: false,
        platform: "win32",
      }),
    ).toEqual({ video: mockSource });
  });

  it("permits speaker-selection, window-management, audioCapture, and display-capture", () => {
    expect(ALLOWED_PERMISSIONS.has("speaker-selection")).toBe(true);
    expect(ALLOWED_PERMISSIONS.has("window-management")).toBe(true);
    expect(mapSitePermissionKind("audioCapture")).toBe("media");
    expect(mapSitePermissionKind("videoCapture")).toBe("media");
    expect(mapSitePermissionKind("display-capture")).toBe("display-capture");
  });
});
