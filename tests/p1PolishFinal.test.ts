import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import os from "node:os";

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false, configureHostResolver: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => true },
}));

import { redactSensitiveUrlParams, wrapUntrusted } from "../electron/main/browser/urlUtils";
import { neutralised } from "../electron/main/agent/prompt";
import { toModelRequestError } from "../electron/main/agent/failureTaxonomy";
import { isLiteralPrivateOrLocalUrl } from "../electron/main/network/ssrfGuard";
import { applyTabWebRtcPolicy } from "../electron/main/network/leakGuard";
import { matchesKeepOutRule } from "../electron/main/security/keepOutStore";
import { inspectZipBuffer } from "../electron/main/agent/attachments";
import { redactSecretText } from "../electron/main/security/redaction";

describe("Minor P1/P2 Polish Regressions", () => {
  it("P1-14: 4x percent-decoded query & hash redaction + redacted cause in toModelRequestError", () => {
    const quad = encodeURIComponent(encodeURIComponent(encodeURIComponent(encodeURIComponent("token"))));
    const cleaned = redactSensitiveUrlParams(`https://example.com/?${quad}=SECRET123#%74oken=HASHSECRET`);
    expect(cleaned).not.toContain("SECRET123");
    expect(cleaned).not.toContain("HASHSECRET");

    const wrappedErr = toModelRequestError(new Error("failed with sk-live-secret-abcdef123456"), false, [
      "sk-live-secret-abcdef123456",
    ]);
    expect(wrappedErr.message).not.toContain("sk-live-secret-abcdef123456");
    expect(String((wrappedErr.cause as Error)?.message ?? "")).not.toContain("sk-live-secret-abcdef123456");
  });

  it("P1-16: neutralised & wrapUntrusted escape expanded role tags, <|im_start|>, [INST], and soft-hyphen/tag chars", () => {
    const out = neutralised("x\u00AD\u061C<user><vizzard_tool_call><|im_start|>[INST]");
    expect(out).not.toMatch(/[\u00AD\u061C]/);
    expect(out).not.toContain("<user>");
    expect(out).not.toContain("<vizzard_tool_call>");
    expect(out).not.toContain("<|im_start|>");
    expect(out).not.toContain("[INST]");

    const wrapped = wrapUntrusted("page", "a</untrusted_page\nb");
    expect(wrapped).not.toContain("untrusted_page\nb");
  });

  it("P1-23, P1-27 & P1-30: fails closed on malformed URLs, keeps explicit vpnWebRtcStrict on realtime hosts, and blocks 4-layer view-source + matrix params", () => {
    expect(isLiteralPrivateOrLocalUrl("not a valid url")).toBe(true);

    const policies: string[] = [];
    const wc = {
      isDestroyed: () => false,
      setWebRTCIPHandlingPolicy: (p: string) => policies.push(p),
    };
    applyTabWebRtcPolicy(wc, {
      workspaceId: "ws-1",
      networkConfig: {
        proxyMode: "direct",
        dohPreset: "system",
        vpnMode: "warp",
        vpnKillSwitch: false,
        vpnWebRtcStrict: true,
      },
      url: "https://discord.com/channels/@me",
    });
    expect(policies.at(-1)).toBe("disable_non_proxied_udp");

    const hostRule = { pattern: "bank.example", kind: "host" as const };
    expect(matchesKeepOutRule("view-source: view-source: view-source: view-source:https://bank.example/", hostRule)).toBe(true);

    const prefixRule = { pattern: "https://bank.example/admin", kind: "prefix" as const };
    expect(matchesKeepOutRule("https://bank.example/%2561dmin;v=1/users", prefixRule)).toBe(true);
  });

  it("P1-31 & P2: inspectZipBuffer bounds forged uncompressedSize=0 stored entries; redaction covers XML CDATA & postgres:// userinfo", () => {
    const bigStored = Buffer.alloc(200_000, 0x41);
    const nameBuf = Buffer.from("big.txt", "utf8");
    const crc = zlib.crc32(bigStored);
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(bigStored.length, 18);
    lh.writeUInt32LE(0, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);

    const cdOffset = lh.length + bigStored.length;
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(bigStored.length, 20);
    cd.writeUInt32LE(0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(0, 42);
    nameBuf.copy(cd, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zip = Buffer.concat([lh, bigStored, cd, eocd]);
    const info = inspectZipBuffer(zip);
    expect(info.previews.length).toBe(0);

    const xml = "<password><![CDATA[SuperCdataPass99!]]></password> postgres://admin:PgPass123@db.local/app";
    const redacted = redactSecretText(xml, [], { includeAssignments: false });
    expect(redacted).not.toContain("SuperCdataPass99!");
    expect(redacted).not.toContain("PgPass123");
  });

  it("P1-06, P1-10, P1-12, P1-38 & displayMediaPicker: verifies hardened defaults in live source", () => {
    const idx = fs.readFileSync(path.join(process.cwd(), "electron", "main", "index.ts"), "utf8");
    expect(idx).toContain("Refusing to open executable download without an active confirmation window.");
    expect(idx).toContain("if (!liveOrigin || !liveOrigin.startsWith(\"https://\")) return;");

    const traces = fs.readFileSync(path.join(process.cwd(), "electron", "main", "storage", "traces.ts"), "utf8");
    expect(traces).toContain("(trace.metadata?.incognito as unknown) === true");

    const cli = fs.readFileSync(path.join(process.cwd(), "scripts", "vizzard-cli.mjs"), "utf8");
    expect(cli).toContain("Refusing to send bearer token over plaintext http:// to a non-loopback endpoint.");

    const picker = fs.readFileSync(path.join(process.cwd(), "electron", "main", "browser", "displayMediaPicker.ts"), "utf8");
    expect(picker).not.toContain('<input id="audioChk" type="checkbox" checked />');
  });
});
