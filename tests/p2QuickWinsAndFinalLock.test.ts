import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encryptSecretField, decryptSecretField } from "../electron/main/storage/appStore";
import { classifyLinkedInFamily, extractRegistrableDomain } from "../electron/main/agent/rateLimiter";
import { ModelCooldownTracker, toModelRequestError } from "../electron/main/agent/failureTaxonomy";
import { ModelRequestError } from "../electron/main/ports";
import { redactSecretText } from "../electron/main/security/redaction";
import { neutralised } from "../electron/main/agent/prompt";
import { matchesKeepOutRule, normalizeKeepOutPattern } from "../electron/main/security/keepOutStore";
import { isLiteralPrivateOrLocalUrl } from "../electron/main/network/ssrfGuard";
import { isPrivateOrLoopbackPeerHost } from "../electron/main/network/warpRegistrar";
import { isLoopbackHostname } from "../electron/main/security/settingsSecurity";
import { shouldUseStrictWebRtc } from "../electron/main/network/leakGuard";
import { pickPreferredFaviconUrl } from "../electron/main/browser/tabManager";
import { normalizeNavigationInput } from "../electron/main/browser/urlUtils";
import { normalizeExactOrigin } from "../electron/main/browser/devtoolsPrivate";
import { TaskCoordinator } from "../electron/main/agent/tasks";
import { VpnKeyStore } from "../electron/main/network/vpnKeyStore";

describe("Section 1 P2 Quick Wins & Final Security Lock", () => {
  it("encryptSecretField / decryptSecretField respect explicit safeStorage: null", () => {
    const plain = "sk-test-explicit-null-12345";
    expect(encryptSecretField(plain, null)).toBe(plain);
    expect(decryptSecretField("enc:dpapi:ZmFrZQ==", null)).toBe("");
  });

  it("rateLimiter strips trailing dots on LinkedIn and registrable domains", () => {
    expect(classifyLinkedInFamily("https://www.linkedin.com./in/alice")?.family).toBe("member_profile");
    expect(extractRegistrableDomain("https://www.linkedin.com./in/alice")).toBe("linkedin.com");
    expect(extractRegistrableDomain("https://sub.example.com.")).toBe("example.com");
  });

  it("ModelCooldownTracker preserves permanent failure cooldowns on primary success and redacts reasons", () => {
    const tracker = new ModelCooldownTracker();
    const t0 = 1_000_000;
    tracker.recordFailure("openai", "gpt-backup", "invalid_api_key sk-proj-1234567890abcdef", t0);
    tracker.recordFailure("google", "gemini-primary", "rate_limit 429", t0);
    tracker.recordFailure("anthropic", "claude-temp", "timeout", t0);

    const backup = tracker.getCooldown("openai", "gpt-backup", t0);
    expect(backup?.reason).not.toContain("sk-proj-1234567890abcdef");

    tracker.recordSuccess("google", "gemini-primary", t0 + 100);
    expect(tracker.getCooldown("openai", "gpt-backup", t0 + 100)).toBeDefined();
    expect(tracker.getCooldown("anthropic", "claude-temp", t0 + 100)).toBeUndefined();
  });

  it("toModelRequestError re-wraps and redacts ModelRequestError.cause", () => {
    const leaked = "sk-ant-secretvalue1234567890";
    const base = new ModelRequestError(
      { kind: "authentication", message: "Upstream failed", retryable: false },
      { cause: new Error(`bearer ${leaked}`) },
    );
    const wrapped = toModelRequestError(base, false, [leaked]);
    expect((wrapped.cause as Error)?.message).not.toContain(leaked);
  });

  it("redaction covers pin, passcode, security_code and query cvv/cvc/totp", () => {
    const jsonOut = redactSecretText('{"pin": 4821, "passcode": "998877", "security_code": "321"}');
    expect(jsonOut).not.toContain("4821");
    expect(jsonOut).not.toContain("998877");
    expect(jsonOut).not.toContain("321");

    const urlOut = redactSecretText("https://example.com/verify?cvv=999&cvc=888&totp=123456&ok=1");
    expect(urlOut).not.toContain("999");
    expect(urlOut).not.toContain("888");
    expect(urlOut).not.toContain("123456");
    expect(urlOut).toContain("ok=1");
  });

  it("prompt neutralised defangs extra tool and chat-template delimiters", () => {
    const out = neutralised(
      "<tool_call><tool_response><function_call><active_tab><untrusted_element_locations><|eot_id|><|start_header_id|><<SYS>>",
    );
    expect(out).not.toContain("<tool_call>");
    expect(out).not.toContain("<tool_response>");
    expect(out).not.toContain("<function_call>");
    expect(out).not.toContain("<active_tab>");
    expect(out).not.toContain("<untrusted_element_locations>");
    expect(out).not.toContain("<|eot_id|>");
    expect(out).not.toContain("<|start_header_id|>");
    expect(out).not.toContain("<<SYS>>");
  });

  it("keepOutStore handles semicolon-disguised dotdot and fails closed on deep nested wrappers", () => {
    const prefixRule = normalizeKeepOutPattern("https://corp.example.com/admin");
    expect(matchesKeepOutRule("https://corp.example.com/public/..;x/admin", prefixRule)).toBe(true);
    const deep = `${"view-source:".repeat(10)}https://corp.example.com/admin`;
    expect(matchesKeepOutRule(deep, prefixRule)).toBe(true);
  });

  it("ssrfGuard and warpRegistrar block DNS-rebinding suffixes and trailing-dot local domains", () => {
    expect(isLiteralPrivateOrLocalUrl("http://127.0.0.1.nip.io/")).toBe(true);
    expect(isLiteralPrivateOrLocalUrl("https://a.sslip.io/")).toBe(true);
    expect(isLiteralPrivateOrLocalUrl("https://app.localtest.me/")).toBe(true);
    expect(isLiteralPrivateOrLocalUrl("https://example.com/")).toBe(false);

    expect(isPrivateOrLoopbackPeerHost("localhost.")).toBe(true);
    expect(isPrivateOrLoopbackPeerHost("router.local.")).toBe(true);
    expect(isPrivateOrLoopbackPeerHost("meta.internal")).toBe(true);
    expect(isPrivateOrLoopbackPeerHost("engage.cloudflareclient.com")).toBe(false);
  });

  it("settingsSecurity recognizes hex IPv4-mapped loopback ::ffff:7f00:1", () => {
    expect(isLoopbackHostname("::ffff:7f00:1")).toBe(true);
    expect(isLoopbackHostname("::ffff:0808:0808")).toBe(false);
  });

  it("shouldUseStrictWebRtc enforces strict UDP only when VPN, manual proxy, or Incognito is active", () => {
    expect(
      shouldUseStrictWebRtc("ws-1", {
        vpnMode: "off",
        proxyMode: "direct",
        vpnWebRtcStrict: true,
      } as never),
    ).toBe(false);
    expect(
      shouldUseStrictWebRtc("ws-1", {
        vpnMode: "wireguard",
        proxyMode: "direct",
        vpnWebRtcStrict: true,
      } as never),
    ).toBe(true);
    expect(
      shouldUseStrictWebRtc("ws-1", {
        vpnMode: "off",
        proxyMode: "manual",
        vpnWebRtcStrict: true,
      } as never),
    ).toBe(true);
    expect(
      shouldUseStrictWebRtc("ws-1", {
        vpnMode: "off",
        proxyMode: "direct",
      } as never),
    ).toBe(false);
  });

  it("pickPreferredFaviconUrl prefers raster icons and excludes SVG fallback", () => {
    expect(pickPreferredFaviconUrl(["https://site.test/icon.svg", "https://site.test/icon.webp"])).toBe(
      "https://site.test/icon.webp",
    );
    expect(pickPreferredFaviconUrl(["https://site.test/only.svg"])).toBeUndefined();
  });

  it("normalizeNavigationInput neutralizes dangerous schemes", () => {
    expect(normalizeNavigationInput("javascript:alert(1)", "duckduckgo")).toBe("about:blank");
    const data = normalizeNavigationInput("data:text/html,<script>1</script>", "duckduckgo");
    expect(data.startsWith("https://")).toBe(true);
    const blob = normalizeNavigationInput("blob:https://example.com/uuid", "duckduckgo");
    expect(blob.startsWith("https://")).toBe(true);
  });

  it("normalizeExactOrigin rejects opaque null and non-http origins", () => {
    expect(normalizeExactOrigin("null")).toBeNull();
    expect(normalizeExactOrigin("file:///etc/passwd")).toBeNull();
    expect(normalizeExactOrigin("https://example.com/path")).toBe("https://example.com");
  });

  it("VpnKeyStore keeps in-memory state consistent if flush throws", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-vpn-ks-"));
    const prevAllow = process.env.VIZZARD_ALLOW_PLAINTEXT_VPN_KEYS;
    process.env.VIZZARD_ALLOW_PLAINTEXT_VPN_KEYS = "1";
    try {
      const store = new VpnKeyStore(tmpDir);
      const added = store.saveProfile({
        name: "test-wg",
        backend: "wireguard",
        rawConfig:
          "[Interface]\nPrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEE=\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBFE=\nEndpoint = 198.51.100.10:51820\nAllowedIPs = 0.0.0.0/0\n",
      });
      const before = store.listProfiles().length;
      const origWrite = fs.writeFileSync;
      fs.writeFileSync = (() => {
        throw new Error("disk full");
      }) as typeof fs.writeFileSync;
      try {
        expect(() => store.deleteProfile(added.profile.id)).toThrow("disk full");
      } finally {
        fs.writeFileSync = origWrite;
      }
      expect(store.listProfiles().length).toBe(before);
    } finally {
      if (prevAllow === undefined) delete process.env.VIZZARD_ALLOW_PLAINTEXT_VPN_KEYS;
      else process.env.VIZZARD_ALLOW_PLAINTEXT_VPN_KEYS = prevAllow;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("TaskManager file_exists wake check blocks symlinked parent directories", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vz-task-sym-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-task-out-"));
    try {
      const targetFile = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(targetFile, "secret", "utf8");
      const linkDir = path.join(tmpRoot, "linked");
      try {
        fs.symlinkSync(outsideDir, linkDir, "junction");
      } catch {
        return; // Environment does not permit symlink/junction creation
      }
      const tm = new TaskCoordinator({ taskFilesRoot: tmpRoot } as never);
      const evalFn = (tm as unknown as {
        defaultEvaluateWakeCheck: (c: { kind: string; target: string }) => Promise<unknown>;
      }).defaultEvaluateWakeCheck.bind(tm);
      await expect(evalFn({ kind: "file_exists", target: "linked/secret.txt" })).rejects.toThrow(/Symlink|escapes/i);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
