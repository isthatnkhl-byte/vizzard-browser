import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import zlib from "node:zlib";
import { BrowserWindow, WebContentsView, type Session } from "electron";
import type { LayoutViewportRect } from "../../../shared/types";

export interface ExtensionManifestMetadata {
  description?: string;
  popupPath?: string;
  iconDataUrl?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

/**
 * Extracts a 32-character Chromium extension ID from a Chrome Web Store URL or bare ID.
 */
export function extractExtensionIdFromInput(rawInput: string): string | null {
  const trimmed = (rawInput || "").trim();
  if (!trimmed) return null;
  if (/^[a-p]{32}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const urlMatch = trimmed.match(/\/([a-p]{32})(?:[/?#]|$)/i);
  if (urlMatch) {
    return urlMatch[1].toLowerCase();
  }
  const paramMatch = trimmed.match(/(?:^|[?&#]id=)([a-p]{32})(?:[&#]|$)/i);
  if (paramMatch) {
    return paramMatch[1].toLowerCase();
  }
  return null;
}

function extensionIdFromPublicKey(derPubKey: Buffer): string {
  const hash = crypto.createHash("sha256").update(derPubKey).digest().subarray(0, 16);
  let out = "";
  for (const byte of hash) {
    out += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    out += String.fromCharCode(97 + (byte & 0x0f));
  }
  return out;
}

function readProtobufVarint(buf: Buffer, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let cursor = pos;
  while (cursor < buf.length && shift <= 35) {
    const b = buf[cursor++]!;
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return { value: result, next: cursor };
    shift += 7;
  }
  throw new Error("Malformed CRX3 protobuf varint.");
}

function verifyCrx3Signature(
  headerBytes: Buffer,
  zipBytes: Buffer,
  expectedExtId?: string,
): void {
  const rsaProofs: Array<{ publicKey: Buffer; signature: Buffer }> = [];
  const ecdsaProofs: Array<{ publicKey: Buffer; signature: Buffer }> = [];
  let signedHeaderData: Buffer | null = null;

  let cursor = 0;
  while (cursor < headerBytes.length) {
    const tagInfo = readProtobufVarint(headerBytes, cursor);
    cursor = tagInfo.next;
    const fieldNum = Math.floor(tagInfo.value / 8);
    const wireType = tagInfo.value & 7;
    if (wireType === 2) {
      const lenInfo = readProtobufVarint(headerBytes, cursor);
      cursor = lenInfo.next;
      const end = cursor + lenInfo.value;
      if (end > headerBytes.length) throw new Error("Truncated CRX3 protobuf field.");
      const slice = headerBytes.subarray(cursor, end);
      cursor = end;
      if (fieldNum === 2 || fieldNum === 3) {
        let pk: Buffer | null = null;
        let sig: Buffer | null = null;
        let pc = 0;
        while (pc < slice.length) {
          const pTag = readProtobufVarint(slice, pc);
          pc = pTag.next;
          const pField = Math.floor(pTag.value / 8);
          const pWire = pTag.value & 7;
          if (pWire !== 2) throw new Error("Unexpected CRX3 AsymmetricKeyProof wire type.");
          const pLen = readProtobufVarint(slice, pc);
          pc = pLen.next;
          if (pc + pLen.value > slice.length) throw new Error("Truncated CRX3 proof field.");
          const val = slice.subarray(pc, pc + pLen.value);
          pc += pLen.value;
          if (pField === 1) pk = val;
          else if (pField === 2) sig = val;
        }
        if (pk && sig) {
          (fieldNum === 2 ? rsaProofs : ecdsaProofs).push({ publicKey: pk, signature: sig });
        }
      } else if (fieldNum === 10000) {
        signedHeaderData = slice;
      }
    } else if (wireType === 0) {
      cursor = readProtobufVarint(headerBytes, cursor).next;
    } else {
      throw new Error("Unsupported CRX3 protobuf wire type.");
    }
  }

  if (!signedHeaderData) {
    throw new Error("CRX3 package is missing signed_header_data.");
  }
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32LE(signedHeaderData.length, 0);
  const signedPayload = Buffer.concat([
    Buffer.from("CRX3 SignedData\0", "ascii"),
    sizeBuf,
    signedHeaderData,
    zipBytes,
  ]);

  let matchedProof = false;
  const allProofs = [
    ...rsaProofs.map((p) => ({ ...p, kind: "rsa" as const })),
    ...ecdsaProofs.map((p) => ({ ...p, kind: "ecdsa" as const })),
  ];
  for (const proof of allProofs) {
    const derivedId = extensionIdFromPublicKey(proof.publicKey);
    if (expectedExtId && derivedId !== expectedExtId.toLowerCase()) {
      continue;
    }
    try {
      const pubKey = crypto.createPublicKey({ key: proof.publicKey, format: "der", type: "spki" });
      if (crypto.verify("sha256", signedPayload, pubKey, proof.signature)) {
        matchedProof = true;
        break;
      }
    } catch {
      // Try next proof if multiple keys are present
    }
  }
  if (!matchedProof) {
    throw new Error("CRX3 signature or extension ID verification failed.");
  }
}

/**
 * Parses and cryptographically verifies CRX2/CRX3 envelope headers and returns the embedded ZIP Buffer.
 */
export function parseCrxBufferToZip(crxBuf: Buffer, expectedExtId?: string): Buffer {
  if (crxBuf.length < 4) {
    throw new Error("Invalid CRX payload: buffer too small.");
  }
  // Allow raw ZIP only when no expected Web Store extension ID is asserted.
  if (crxBuf[0] === 0x50 && crxBuf[1] === 0x4b && crxBuf[2] === 0x03 && crxBuf[3] === 0x04) {
    if (expectedExtId) {
      throw new Error("Expected signed CRX package for Web Store extension install.");
    }
    return crxBuf;
  }
  if (crxBuf.toString("ascii", 0, 4) !== "Cr24") {
    throw new Error("Unsupported extension package: expected Cr24 or ZIP header.");
  }
  const version = crxBuf.readUInt32LE(4);
  if (version === 3) {
    if (crxBuf.length < 12) throw new Error("Corrupt CRX3 header.");
    const headerSize = crxBuf.readUInt32LE(8);
    const zipOffset = 12 + headerSize;
    if (zipOffset >= crxBuf.length) throw new Error("Corrupt CRX3 zip offset.");
    const headerBytes = crxBuf.subarray(12, zipOffset);
    const zipBytes = crxBuf.subarray(zipOffset);
    verifyCrx3Signature(headerBytes, zipBytes, expectedExtId);
    return zipBytes;
  }
  if (version === 2) {
    if (crxBuf.length < 16) throw new Error("Corrupt CRX2 header.");
    const pubKeyLen = crxBuf.readUInt32LE(8);
    const sigLen = crxBuf.readUInt32LE(12);
    const zipOffset = 16 + pubKeyLen + sigLen;
    if (zipOffset >= crxBuf.length) throw new Error("Corrupt CRX2 zip offset.");
    const pubKeyDer = crxBuf.subarray(16, 16 + pubKeyLen);
    const sigBytes = crxBuf.subarray(16 + pubKeyLen, zipOffset);
    const zipBytes = crxBuf.subarray(zipOffset);
    if (expectedExtId && extensionIdFromPublicKey(pubKeyDer) !== expectedExtId.toLowerCase()) {
      throw new Error("CRX2 public key does not match requested extension ID.");
    }
    const pubKey = crypto.createPublicKey({ key: pubKeyDer, format: "der", type: "spki" });
    if (!crypto.verify("sha1", zipBytes, pubKey, sigBytes)) {
      throw new Error("CRX2 signature verification failed.");
    }
    return zipBytes;
  }
  throw new Error(`Unsupported CRX version: ${version}`);
}

/**
 * Pure-Node ZIP extractor supporting Stored (0) and Deflate (8) entries with path-traversal protection.
 */
export function extractZipBuffer(zipBuf: Buffer, destDir: string): void {
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  // Locate End of Central Directory (PK\x05\x06) searching backwards
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (
      zipBuf[i] === 0x50 &&
      zipBuf[i + 1] === 0x4b &&
      zipBuf[i + 2] === 0x05 &&
      zipBuf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: central directory not found.");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > 5000) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${totalEntries}).`);
  }
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  let totalUncompressedBytes = 0;
  const MAX_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;

  for (let n = 0; n < totalEntries; n += 1) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Corrupt ZIP central directory entry.");
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const fileNameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("Extension ZIP exceeds safe extracted size limit.");
    }

    const rawName = zipBuf.toString("utf8", cursor + 46, cursor + 46 + fileNameLen);
    cursor += 46 + fileNameLen + extraLen + commentLen;

    const normalizedRel = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    const relSegments = normalizedRel.split("/").filter(Boolean);
    const winReservedRe = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
    if (
      normalizedRel.includes("\0") ||
      normalizedRel.includes(":") ||
      relSegments.some((seg) => seg === ".." || winReservedRe.test(seg))
    ) {
      throw new Error(`Blocked unsafe path in archive: ${rawName}`);
    }
    if (!normalizedRel || normalizedRel.endsWith("/")) {
      const dirTarget = path.resolve(resolvedDest, normalizedRel);
      if (dirTarget.startsWith(resolvedDest + path.sep) || dirTarget === resolvedDest) {
        fs.mkdirSync(dirTarget, { recursive: true });
      }
      continue;
    }

    const outPath = path.resolve(resolvedDest, normalizedRel);
    if (!outPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Blocked unsafe path in archive: ${rawName}`);
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local header for ${rawName}`);
    }
    const lFileNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lFileNameLen + lExtraLen;
    if (dataStart + compressedSize > zipBuf.length) {
      throw new Error(`Corrupt entry bounds for ${rawName}`);
    }
    const slice = zipBuf.subarray(dataStart, dataStart + compressedSize);

    let fileData: Buffer;
    const remainingBudget = MAX_UNCOMPRESSED_BYTES - totalUncompressedBytes + uncompressedSize;
    const entryMaxBytes = Math.min(64 * 1024 * 1024, Math.max(0, remainingBudget));
    if (method === 0) {
      if (slice.length > entryMaxBytes) {
        throw new Error("Extension ZIP entry exceeds safe extracted size limit.");
      }
      fileData = slice;
    } else if (method === 8) {
      fileData = zlib.inflateRawSync(slice, { maxOutputLength: entryMaxBytes });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`);
    }
    // Enforce budget on ACTUAL decompressed bytes rather than untrusted central directory metadata.
    totalUncompressedBytes = totalUncompressedBytes - uncompressedSize + fileData.length;
    if (totalUncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("Extension ZIP exceeds safe extracted size limit.");
    }

    const parentDir = path.dirname(outPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const realDest = fs.realpathSync(resolvedDest);
    const realParent = fs.realpathSync(parentDir);
    const cmpDest = process.platform === "win32" ? realDest.toLowerCase() : realDest;
    const cmpParent = process.platform === "win32" ? realParent.toLowerCase() : realParent;
    if (cmpParent !== cmpDest && !cmpParent.startsWith(cmpDest + path.sep)) {
      throw new Error(`Blocked symlink parent directory in archive: ${rawName}`);
    }
    try {
      if (fs.lstatSync(outPath).isSymbolicLink()) {
        throw new Error(`Blocked symlink target in archive: ${rawName}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    fs.writeFileSync(outPath, fileData);
  }
}

/**
 * Downloads an extension CRX directly from Chrome Web Store update endpoint.
 */
export function downloadWebStoreCrx(extId: string, redirectsLeft = 5): Promise<Buffer> {
  const url =
    `https://clients2.google.com/service/update2/crx?response=redirect` +
    `&prodversion=134.0.0.0&acceptformat=crx2,crx3` +
    `&x=id%3D${encodeURIComponent(extId)}%26installsource%3Dondemand%26uc`;
  return fetchBinaryWithRedirects(url, redirectsLeft);
}

function isTrustedExtensionHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "clients2.google.com" ||
    h === "clients2.googleusercontent.com" ||
    h === "update.googleapis.com" ||
    h.endsWith(".gvt1.com")
  );
}

function fetchBinaryWithRedirects(targetUrl: string, redirectsLeft: number): Promise<Buffer> {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== "https:" || !isTrustedExtensionHost(parsed.hostname)) {
    return Promise.reject(new Error(`Blocked untrusted extension download host: ${parsed.hostname}`));
  }
  return new Promise((resolve, reject) => {
    const req = https.get(
      targetUrl,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
        },
        timeout: 20_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(loc, targetUrl).toString();
          resolve(fetchBinaryWithRedirects(nextUrl, redirectsLeft - 1));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Extension download failed with HTTP ${status}.`));
          return;
        }
        const MAX_EXTENSION_BYTES = 150 * 1024 * 1024;
        let received = 0;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          received += c.length;
          if (received > MAX_EXTENSION_BYTES) {
            req.destroy(new Error("Extension package exceeds 150 MB limit."));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Extension download timed out."));
    });
    req.on("error", reject);
  });
}

function pickBestIconRelPath(iconField: unknown): string | undefined {
  if (typeof iconField === "string" && iconField.trim()) {
    return iconField.trim();
  }
  if (iconField && typeof iconField === "object") {
    const entries = Object.entries(iconField as Record<string, unknown>)
      .filter(([, val]) => typeof val === "string" && val.trim().length > 0)
      .sort((a, b) => Math.abs(Number(a[0]) - 32) - Math.abs(Number(b[0]) - 32));
    if (entries.length > 0) {
      return String(entries[0][1]).trim();
    }
  }
  return undefined;
}

/**
 * Reads extension manifest metadata (description, default popup path, and base64 icon).
 */
export function readExtensionManifestMetadata(extPath: string): ExtensionManifestMetadata {
  if (!extPath) return {};
  try {
    const manifestPath = path.join(extPath, "manifest.json");
    if (!fs.existsSync(manifestPath)) return {};
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const actionObj = (manifest.action ?? manifest.browser_action) as
      | Record<string, unknown>
      | undefined;

    const description =
      typeof manifest.description === "string" && !manifest.description.startsWith("__MSG_")
        ? manifest.description
        : undefined;

    const popupRaw =
      typeof actionObj?.default_popup === "string" ? actionObj.default_popup.trim() : undefined;
    const popupPath = popupRaw ? popupRaw.replace(/^\/+/, "") : undefined;

    const iconRel =
      pickBestIconRelPath(actionObj?.default_icon) ?? pickBestIconRelPath(manifest.icons);
    let iconDataUrl: string | undefined;
    if (iconRel) {
      const cleanRel = iconRel.replace(/^\/+/, "");
      const absExtRoot = path.resolve(extPath);
      const absIcon = path.resolve(absExtRoot, cleanRel);
      const ext = path.extname(absIcon).toLowerCase();
      const cmpRoot = process.platform === "win32" ? absExtRoot.toLowerCase() : absExtRoot;
      const cmpIcon = process.platform === "win32" ? absIcon.toLowerCase() : absIcon;
      if (
        ext !== ".svg" &&
        MIME_BY_EXT[ext] &&
        cmpIcon.startsWith(cmpRoot + path.sep)
      ) {
        try {
          const st = fs.lstatSync(absIcon);
          if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 512 * 1024) {
            const realRoot = fs.realpathSync(absExtRoot);
            const realIcon = fs.realpathSync(absIcon);
            const cmpRealRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
            const cmpRealIcon = process.platform === "win32" ? realIcon.toLowerCase() : realIcon;
            if (cmpRealIcon.startsWith(cmpRealRoot + path.sep)) {
              const b64 = fs.readFileSync(realIcon).toString("base64");
              iconDataUrl = `data:${MIME_BY_EXT[ext]};base64,${b64}`;
            }
          }
        } catch {
          // Skip unreadable or symlinked extension icons
        }
      }
    }

    return { description, popupPath, iconDataUrl };
  } catch {
    return {};
  }
}

/**
 * Top-layer native Extension Action Popup WebContentsView.
 */
export class ExtensionPopupController {
  private readonly mainWindow: BrowserWindow;
  private readonly onOpenTab?: (url: string) => void;
  private view: WebContentsView | null = null;
  private currentKey: string | null = null;

  constructor(mainWindow: BrowserWindow, onOpenTab?: (url: string) => void) {
    this.mainWindow = mainWindow;
    this.onOpenTab = onOpenTab;
  }

  get activeExtensionId(): string | null {
    return this.currentKey;
  }

  async toggle(
    extensionId: string,
    popupPath: string,
    ses: Session,
    anchorRect: LayoutViewportRect,
  ): Promise<boolean> {
    if (this.currentKey === extensionId && this.view) {
      this.hide();
      return false;
    }

    this.hide();
    if (this.mainWindow.isDestroyed()) return false;

    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (typeof view.webContents?.setWindowOpenHandler === "function") {
      view.webContents.setWindowOpenHandler(({ url }) => {
        if (
          this.onOpenTab &&
          (url.startsWith(`chrome-extension://${extensionId}/`) ||
            url.startsWith("https://") ||
            url.startsWith("http://"))
        ) {
          this.onOpenTab(url);
          this.hide();
        }
        return { action: "deny" };
      });
    }
    if (typeof view.webContents?.on === "function") {
      view.webContents.on("will-navigate", (ev, navUrl) => {
        if (!navUrl.startsWith(`chrome-extension://${extensionId}/`)) {
          ev.preventDefault();
        }
      });
    }
    this.view = view;
    this.currentKey = extensionId;

    const width = 360;
    const height = 460;
    const [winW, winH] = this.mainWindow.getContentSize();
    const x = Math.max(8, Math.min(winW - width - 10, Math.round(anchorRect.x + anchorRect.width - width)));
    const y = Math.max(8, Math.min(winH - height - 10, Math.round(anchorRect.y + anchorRect.height + 6)));

    try {
      this.mainWindow.contentView.addChildView(view);
      view.setBounds({ x, y, width, height });
      view.setVisible(true);
    } catch {
      this.hide();
      return false;
    }

    view.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        this.hide();
      }
    });
    view.webContents.on("blur", () => {
      this.hide();
    });

    const targetUrl = `chrome-extension://${extensionId}/${popupPath.replace(/^\/+/, "")}`;
    await view.webContents.loadURL(targetUrl).catch(() => {});
    try {
      view.webContents.focus();
    } catch {
      // Ignore
    }
    return true;
  }

  hide(): void {
    const view = this.view;
    this.view = null;
    this.currentKey = null;
    if (!view) return;
    try {
      if (!this.mainWindow.isDestroyed()) {
        this.mainWindow.contentView.removeChildView(view);
      }
      if (!view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    } catch {
      // Ignore
    }
  }

  destroy(): void {
    this.hide();
  }
}
