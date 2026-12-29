import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionCheckpointStore } from "../electron/main/agent/checkpoint";
import { loadStudioDocument } from "../electron/main/browser/documentStudio";
import { extractZipBuffer, parseCrxBufferToZip } from "../electron/main/browser/extensionManager";
import { redactSensitiveUrlParams } from "../electron/main/browser/urlUtils";
import { loadReaderDocument } from "../electron/main/documents/filePreview";
import { redactErrorValue, redactSecretText } from "../electron/main/security/redaction";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { createSqliteModelTraces } from "../electron/main/storage/traces";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeStoredZip(files: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(f.content.length, 18);
    lh.writeUInt32LE(f.content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, f.content);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(f.content.length, 20);
    cd.writeUInt32LE(f.content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + f.content.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function encodeVarint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

function pbBytes(fieldNum: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint(fieldNum * 8 + 2), encodeVarint(data.length), data]);
}

function extIdFromSpki(spkiDer: Buffer): string {
  const h = crypto.createHash("sha256").update(spkiDer).digest().subarray(0, 16);
  let id = "";
  for (const b of h) {
    id += String.fromCharCode(97 + ((b >> 4) & 0x0f));
    id += String.fromCharCode(97 + (b & 0x0f));
  }
  return id;
}

describe("P1 Wave 1 Security Fixes (P1-01 through P1-15)", () => {
  it("P1-01: blocks SSRF, metadata, private IPs, and UNC/SMB paths in documentStudio & filePreview", async () => {
    await expect(loadStudioDocument("http://169.254.169.254/latest/meta-data/a.pdf")).rejects.toThrow(/blocked/i);
    await expect(loadStudioDocument("\\\\server\\share\\doc.pdf")).rejects.toThrow(/UNC|SMB/i);
    await expect(loadStudioDocument("file://server/share/doc.pdf")).rejects.toThrow(/UNC|SMB|host/i);
    await expect(loadReaderDocument("http://127.0.0.1:43125/api/health")).rejects.toThrow(/blocked/i);
    await expect(loadReaderDocument("\\\\server\\share\\notes.md")).rejects.toThrow(/UNC|SMB/i);
    await expect(loadReaderDocument("file://attacker/share/notes.md")).rejects.toThrow(/UNC|SMB|host/i);

    // Redirect to private IP is blocked before fetching
    await expect(
      loadReaderDocument("https://docs.example/start.md", {
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        sessionFetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/blocked/i);
  });

  it("P1-03: verifies CRX3 RSA signatures + extension ID binding and rejects unsigned Web Store payloads", () => {
    const zipBytes = makeStoredZip([{ name: "manifest.json", content: Buffer.from('{"name":"ok","version":"1.0"}') }]);
    // Raw ZIP rejected when an expected Web Store extId is asserted
    expect(() => parseCrxBufferToZip(zipBytes, "a".repeat(32))).toThrow(/signed CRX/i);

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubDer = publicKey.export({ format: "der", type: "spki" });
    const realId = extIdFromSpki(pubDer);
    const signedHeaderData = Buffer.from([0x0a, 0x10, ...crypto.createHash("sha256").update(pubDer).digest().subarray(0, 16)]);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(signedHeaderData.length, 0);
    const payload = Buffer.concat([Buffer.from("CRX3 SignedData\0", "ascii"), lenBuf, signedHeaderData, zipBytes]);
    const sig = crypto.sign("sha256", payload, privateKey);

    const proof = Buffer.concat([pbBytes(1, pubDer), pbBytes(2, sig)]);
    const header = Buffer.concat([pbBytes(2, proof), pbBytes(10000, signedHeaderData)]);
    const prefix = Buffer.alloc(12);
    prefix.write("Cr24", 0, "ascii");
    prefix.writeUInt32LE(3, 4);
    prefix.writeUInt32LE(header.length, 8);
    const crx3 = Buffer.concat([prefix, header, zipBytes]);

    expect(parseCrxBufferToZip(crx3, realId).equals(zipBytes)).toBe(true);
    expect(() => parseCrxBufferToZip(crx3, "b".repeat(32))).toThrow(/verification failed/i);

    // Tampered ZIP fails signature verification
    const tampered = Buffer.from(crx3);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => parseCrxBufferToZip(tampered, realId)).toThrow(/verification failed/i);

    // P1-31 / extraction safety: actual byte check on stored zip works for valid archive
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vz-p1-crx-"));
    tempDirs.push(tmp);
    extractZipBuffer(zipBytes, tmp);
    expect(fs.existsSync(path.join(tmp, "manifest.json"))).toBe(true);
  });

  it("P1-04 / P1-05 / P1-07 / P1-12 / P1-15: fail-closed static regressions", () => {
    const pickerSrc = fs.readFileSync(path.resolve("electron/main/browser/displayMediaPicker.ts"), "utf8");
    expect(pickerSrc).not.toContain("includeSystemAudio: true");

    const sessionSrc = fs.readFileSync(path.resolve("electron/main/browser/sessionManager.ts"), "utf8");
    expect(sessionSrc).not.toContain('audio: "loopback"');

    const studioSrc = fs.readFileSync(path.resolve("src/components/DocumentStudio.tsx"), "utf8");
    expect(studioSrc).toContain("enableXfa: false");
    expect(studioSrc).toContain("isEvalSupported: false");
    expect(studioSrc).not.toContain("<embed");

    const extSrc = fs.readFileSync(path.resolve("electron/main/browser/extensionManager.ts"), "utf8");
    expect(extSrc).toContain("sandbox: true");
    expect(extSrc).not.toContain('endsWith(".googleapis.com")');
    expect(extSrc).not.toContain('endsWith(".googleusercontent.com")');

    const iconsSrc = fs.readFileSync(path.resolve("src/components/Icons.tsx"), "utf8");
    expect(iconsSrc).not.toContain("/favicon.ico");
    expect(iconsSrc).toContain('startsWith("data:image/")');

    const suggestSrc = fs.readFileSync(path.resolve("electron/main/browser/omniboxSuggestOverlay.ts"), "utf8");
    expect(suggestSrc).not.toContain("/favicon.ico");
    expect(suggestSrc).toContain('indexOf("data:image/")');

    const hoverSrc = fs.readFileSync(path.resolve("electron/main/browser/tabHoverPreview.ts"), "utf8");
    expect(hoverSrc).toContain('indexOf("data:image/")');

    const indexSrc = fs.readFileSync(path.resolve("electron/main/index.ts"), "utf8");
    expect(indexSrc).not.toContain('wc.send("vizzard:otp-fill"');
    expect(indexSrc).not.toContain("return { ok: true, code: totp.code");
    expect(indexSrc).toContain("DANGEROUS_DOWNLOAD_EXT_RE");

    const smtcSrc = fs.readFileSync(path.resolve("electron/main/smtc/smtcService.ts"), "utf8");
    expect(smtcSrc).not.toContain("vz-mk-");
    expect(smtcSrc).toContain("-EncodedCommand");
  });

  it("P1-09 / P1-10 / P1-14: redacts XML, multipart, double-encoded URLs, Error values, and skips Incognito persistence", () => {
    const xml = "<auth><password>SuperSecretXml99</password><api_key>k-123456</api_key></auth>";
    const cleanXml = redactSecretText(xml, [], { includeAssignments: false });
    expect(cleanXml).not.toContain("SuperSecretXml99");
    expect(cleanXml).not.toContain("k-123456");

    const multipart =
      'Content-Disposition: form-data; name="password"\r\n\r\nMultiPartPass77\r\n--boundary';
    expect(redactSecretText(multipart, [], { includeAssignments: false })).not.toContain("MultiPartPass77");

    expect(
      redactSensitiveUrlParams("https://example.com/cb?%2574oken=secretVal&ok=1#access_token%253dabc"),
    ).not.toContain("secretVal");
    expect(
      redactSensitiveUrlParams("https://example.com/cb?ok=1#access_token%253dabc"),
    ).not.toContain("abc");

    expect(redactErrorValue(new Error("boom ntn_1234567890abcdefghijklmno"), [])).not.toContain(
      "ntn_1234567890abcdefghijklmno",
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-p1-incog-"));
    tempDirs.push(dir);
    const ckpt = new SessionCheckpointStore(dir);
    const saved = ckpt.saveMessages("incognito:t1", [{ id: "m1", role: "user", content: "secret", timestamp: 1 }]);
    expect(saved.bytes).toBe(0);
    expect(fs.readdirSync(dir)).toHaveLength(0);

    const db = openVizzardDatabase({ dataDir: dir });
    try {
      const traces = createSqliteModelTraces({ database: db });
      traces.record({
        id: "tr-incog",
        name: "agent_turn",
        provider: "openai",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        messages: [],
        tools: [],
        output: { text: "private" },
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: null,
        },
        metadata: { sessionId: "incognito:t1", incognito: 1 },
      });
      expect(traces.readTrace("tr-incog")).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
