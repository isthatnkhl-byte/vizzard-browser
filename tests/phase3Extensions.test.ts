import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
  class MockWebContents {
    id = 101;
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    private destroyed = false;
    on(ev: string, fn: (...args: unknown[]) => void) {
      const list = this.listeners.get(ev) ?? [];
      list.push(fn);
      this.listeners.set(ev, list);
      return this;
    }
    once(ev: string, fn: (...args: unknown[]) => void) {
      return this.on(ev, fn);
    }
    isDestroyed() {
      return this.destroyed;
    }
    close() {
      this.destroyed = true;
    }
    loadURL = vi.fn(async () => {});
    focus = vi.fn();
    windowOpenHandler?: (details: { url: string }) => { action: string };
    setWindowOpenHandler(fn: (details: { url: string }) => { action: string }) {
      this.windowOpenHandler = fn;
    }
  }
  class MockWebContentsView {
    webContents = new MockWebContents();
    setBounds = vi.fn();
    setVisible = vi.fn();
  }
  return {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: class {
      contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
      isDestroyed() {
        return false;
      }
      getContentSize() {
        return [1280, 800];
      }
    },
    WebContentsView: MockWebContentsView,
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString("utf8"),
    },
  };
});

import {
  ExtensionPopupController,
  extractExtensionIdFromInput,
  extractZipBuffer,
  parseCrxBufferToZip,
  readExtensionManifestMetadata,
} from "../electron/main/browser/extensionManager";
import {
  isDedicatedInternalRoute,
  mapChromeInternalUrl,
  normalizeNavigationInput,
} from "../electron/main/browser/urlUtils";
import { AppStore } from "../electron/main/storage/appStore";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-ext-test-"));
  tempDirs.push(dir);
  return dir;
}

/** Builds a minimal valid ZIP buffer for unit testing. */
function buildTestZip(entries: Array<{ name: string; content: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const method = e.deflate ? 8 : 0;
    const payload = e.deflate ? zlib.deflateRawSync(e.content) : e.content;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(e.content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(e.content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Feature A: Toolbar-Pinned Chrome Extensions & Native Popups", () => {
  it("extracts Chrome Web Store extension IDs from URLs and raw IDs", () => {
    const id = "cjpalhdlnbpafiamejdnhcphjbkeiagm";
    expect(extractExtensionIdFromInput(id)).toBe(id);
    expect(
      extractExtensionIdFromInput(
        `https://chromewebstore.google.com/detail/ublock-origin/${id}?hl=en`,
      ),
    ).toBe(id);
    expect(
      extractExtensionIdFromInput(
        `https://chrome.google.com/webstore/detail/test/${id}`,
      ),
    ).toBe(id);
    expect(extractExtensionIdFromInput("not-a-valid-extension")).toBeNull();
  });

  it("unwraps CRX3 & CRX2 headers and extracts ZIP contents with path-traversal protection", () => {
    const zip = buildTestZip([
      {
        name: "manifest.json",
        content: Buffer.from(JSON.stringify({ name: "Sample Ext", version: "1.0" })),
        deflate: true,
      },
      {
        name: "popup/popup.html",
        content: Buffer.from("<h1>Hi</h1>"),
        deflate: false,
      },
    ]);

    // CRX3 wrap with valid RSA signature
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubDer = publicKey.export({ format: "der", type: "spki" });
    const encodeVarint = (n: number): Buffer => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v);
      return Buffer.from(out);
    };
    const pbBytes = (fieldNum: number, data: Buffer): Buffer =>
      Buffer.concat([encodeVarint(fieldNum * 8 + 2), encodeVarint(data.length), data]);
    const signedHeaderData = Buffer.from([
      0x0a,
      0x10,
      ...crypto.createHash("sha256").update(pubDer).digest().subarray(0, 16),
    ]);
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32LE(signedHeaderData.length, 0);
    const crx3Sig = crypto.sign(
      "sha256",
      Buffer.concat([Buffer.from("CRX3 SignedData\0", "ascii"), sizeBuf, signedHeaderData, zip]),
      privateKey,
    );
    const headerPayload = Buffer.concat([
      pbBytes(2, Buffer.concat([pbBytes(1, pubDer), pbBytes(2, crx3Sig)])),
      pbBytes(10000, signedHeaderData),
    ]);
    const crx3Header = Buffer.alloc(12 + headerPayload.length);
    crx3Header.write("Cr24", 0, "ascii");
    crx3Header.writeUInt32LE(3, 4);
    crx3Header.writeUInt32LE(headerPayload.length, 8);
    headerPayload.copy(crx3Header, 12);
    const crx3Buf = Buffer.concat([crx3Header, zip]);
    expect(parseCrxBufferToZip(crx3Buf).equals(zip)).toBe(true);

    // Reject unsigned dummy CRX3 header
    const dummyCrx3 = Buffer.alloc(12 + 5);
    dummyCrx3.write("Cr24", 0, "ascii");
    dummyCrx3.writeUInt32LE(3, 4);
    dummyCrx3.writeUInt32LE(5, 8);
    expect(() => parseCrxBufferToZip(Buffer.concat([dummyCrx3, zip]))).toThrow();

    // CRX2 wrap with valid RSA-SHA1 signature
    const crx2Sig = crypto.sign("sha1", zip, privateKey);
    const crx2Header = Buffer.alloc(16);
    crx2Header.write("Cr24", 0, "ascii");
    crx2Header.writeUInt32LE(2, 4);
    crx2Header.writeUInt32LE(pubDer.length, 8);
    crx2Header.writeUInt32LE(crx2Sig.length, 12);
    const crx2Buf = Buffer.concat([crx2Header, pubDer, crx2Sig, zip]);
    expect(parseCrxBufferToZip(crx2Buf).equals(zip)).toBe(true);

    const outDir = path.join(makeTempDir(), "unpacked");
    extractZipBuffer(parseCrxBufferToZip(crx3Buf), outDir);
    expect(fs.existsSync(path.join(outDir, "manifest.json"))).toBe(true);
    expect(fs.readFileSync(path.join(outDir, "popup", "popup.html"), "utf8")).toBe("<h1>Hi</h1>");

    const maliciousZip = buildTestZip([{ name: "../../evil.txt", content: Buffer.from("bad") }]);
    expect(() => extractZipBuffer(maliciousZip, outDir)).toThrow(/Blocked unsafe path/);
  });

  it("reads extension popup, description, and base64 icon metadata from manifest.json", () => {
    const extDir = makeTempDir();
    fs.mkdirSync(path.join(extDir, "icons"));
    fs.writeFileSync(path.join(extDir, "icons", "icon32.png"), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(
      path.join(extDir, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "My Ext",
        version: "2.1.0",
        description: "Blocks clutter cleanly",
        action: {
          default_popup: "/popup.html",
          default_icon: { "16": "icons/icon16.png", "32": "icons/icon32.png" },
        },
      }),
    );

    const meta = readExtensionManifestMetadata(extDir);
    expect(meta.description).toBe("Blocks clutter cleanly");
    expect(meta.popupPath).toBe("popup.html");
    expect(meta.iconDataUrl).toMatch(/^data:image\/png;base64,/);
  });

  it("persists extension paths & pinned IDs in AppStore and toggles ExtensionPopupController", async () => {
    const dataDir = makeTempDir();
    const store = new AppStore(dataDir);
    const extPath = path.join(dataDir, "my-ext");
    store.addExtensionPath(extPath);
    expect(store.getSavedExtensionPaths()).toContain(path.resolve(extPath));
    expect(store.togglePinnedExtension("ext-123")).toBe(true);
    expect(store.getPinnedExtensionIds()).toContain("ext-123");
    expect(store.togglePinnedExtension("ext-123")).toBe(false);
    store.removeExtensionPath(extPath);
    expect(store.getSavedExtensionPaths()).toHaveLength(0);

    const mockMainWin = {
      isDestroyed: () => false,
      getContentSize: () => [1280, 800],
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    } as never;
    const popupCtrl = new ExtensionPopupController(mockMainWin);
    const opened = await popupCtrl.toggle(
      "ext-123",
      "popup.html",
      {} as never,
      { x: 900, y: 40, width: 28, height: 28 },
    );
    expect(opened).toBe(true);
    expect(popupCtrl.activeExtensionId).toBe("ext-123");
    const closedOnSecondClick = await popupCtrl.toggle(
      "ext-123",
      "popup.html",
      {} as never,
      { x: 900, y: 40, width: 28, height: 28 },
    );
    expect(closedOnSecondClick).toBe(false);
    expect(popupCtrl.activeExtensionId).toBeNull();
  });

  it("maps chrome://extensions and other chrome:// routes to vizzard:// internal pages", () => {
    expect(mapChromeInternalUrl("chrome://extensions")).toBe("vizzard://extensions");
    expect(mapChromeInternalUrl("CHROME://Extensions/?id=abc")).toBe("vizzard://extensions");
    expect(mapChromeInternalUrl("chrome://settings")).toBe("vizzard://settings");
    expect(mapChromeInternalUrl("chrome://downloads")).toBe("vizzard://downloads");
    expect(mapChromeInternalUrl("chrome://unknown-page")).toBeNull();

    const normalizedExt = normalizeNavigationInput("chrome://extensions");
    expect(normalizedExt).toBe("vizzard://extensions");
    expect(isDedicatedInternalRoute(normalizedExt)).toBe(true);
  });

  it("opens extension popup child links in a new tab via onOpenTab", async () => {
    const openedUrls: string[] = [];
    type MockPopupView = {
      webContents: { windowOpenHandler?: (d: { url: string }) => { action: string } };
    };
    let capturedView: MockPopupView | undefined;
    const mockMainWin = {
      isDestroyed: () => false,
      getContentSize: () => [1280, 800],
      contentView: {
        addChildView: vi.fn((v: MockPopupView) => {
          capturedView = v;
        }),
        removeChildView: vi.fn(),
      },
    } as never;
    const popupCtrl = new ExtensionPopupController(mockMainWin, (url) => openedUrls.push(url));
    await popupCtrl.toggle(
      "dhdgffkkebhmkfjojejmpbldmpobfkfo",
      "action.html",
      {} as never,
      { x: 900, y: 40, width: 28, height: 28 },
    );

    const handler = capturedView?.webContents.windowOpenHandler;
    expect(handler).toBeDefined();
    const res = handler?.({ url: "chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo/options.html" });
    expect(res).toEqual({ action: "deny" });
    expect(openedUrls).toEqual(["chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo/options.html"]);
    expect(popupCtrl.activeExtensionId).toBeNull();
  });
});
