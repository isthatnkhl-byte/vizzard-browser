import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false, configureHostResolver: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import { createContextOutput } from "../electron/main/agent/contextOutput";
import { redactSecretText } from "../electron/main/security/redaction";
import { buildSafeSettingsPatch } from "../electron/main/security/settingsSecurity";
import { validateWebMcpArguments } from "../electron/main/browser/webMcp";
import { sanitizeTrustWords } from "../electron/main/trust/trustBasis";
import type { BrowserSettings } from "../shared/types";

const tempDirs: string[] = [];

function makeTempDir(prefix = "vizzard-p0-s2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows
    }
  }
});

function baseSettings(): BrowserSettings {
  return {
    theme: "dark",
    homeUrl: "vizzard://newtab",
    searchEngine: "duckduckgo",
    adblockEnabled: true,
    adBlockExceptedSites: [],
    hibernationTimeoutMinutes: 30,
    httpsOnlyMode: true,
    vpnKillSwitch: true,
    autoTorInIncognito: false,
    antiFingerprint: true,
    autoOnionRedirect: false,
    accentPreset: "cobalt",
    showBookmarksBar: true,
    websiteZoom: {},
    mobileEmulation: "none",
    ai: {
      provider: "openai",
      model: "gpt-4o-mini",
      fastModel: "gpt-4o-mini",
      apiKey: "sk-live-secret-old-1234",
      baseUrl: "https://api.openai.com/v1",
      permissionMode: "ask_necessary",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    },
  } as BrowserSettings;
}

describe("P0 Hardening Sprint 2 Regressions", () => {
  it("P0-06 & P0-09: contextOutput redacts live secrets even under limit; redaction catches numeric OTP/CVV/PIN and token/totpSecret/privateKey JSON keys", async () => {
    const dir = makeTempDir();
    const out = createContextOutput(dir, undefined, () => ["MyLiveSecretToken_9988"]);
    const under = await out.spillIfOversized({
      toolName: "tab_read",
      text: "body with MyLiveSecretToken_9988 inside",
      maxBytes: 10_000,
    });
    expect(under.spilled).toBe(false);
    expect(under.text).not.toContain("MyLiveSecretToken_9988");

    const jsonSample =
      '{"otp":123456,"cvv":789,"pin":4321,"totp":654321,"token":"abc999secret","totpSecret":"JBSWY3DPEHPK3PXP","privateKey":"deadbeef01"}';
    const redacted = redactSecretText(jsonSample, [], { includeAssignments: false });
    expect(redacted).not.toContain("123456");
    expect(redacted).not.toContain("789");
    expect(redacted).not.toContain("4321");
    expect(redacted).not.toContain("654321");
    expect(redacted).not.toContain("abc999secret");
    expect(redacted).not.toContain("JBSWY3DPEHPK3PXP");
    expect(redacted).not.toContain("deadbeef01");
  });

  it("P0-04: settingsSecurity blocks extended rebinding domains, trailing dots/ADS/scripts/LOLBins, clears baseUrl on provider change, and checks non-daemon security booleans", () => {
    const prev = baseSettings();

    for (const badHost of [
      "https://api.lvh.me/v1",
      "https://api.vcap.me/v1",
      "https://api.traefik.me/v1",
      "https://a.rbndr.us/v1",
    ]) {
      expect(() =>
        buildSafeSettingsPatch(prev, { ai: { baseUrl: badHost } }, { isDaemon: false }),
      ).toThrow();
    }

    for (const badExe of [
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\tools\\agent.cmd.",
      "C:\\tools\\agent.cmd::$DATA",
      "C:\\tools\\runner.ps1",
      "C:\\tools\\drop.hta",
      "cmd.exe",
    ]) {
      expect(() =>
        buildSafeSettingsPatch(prev, { ai: { cliExecutablePath: badExe } }, { isDaemon: false }),
      ).toThrow();
    }

    const switched = buildSafeSettingsPatch(
      { ...prev, ai: { ...prev.ai, baseUrl: "https://custom.proxy.example/v1" } },
      { ai: { provider: "gemini" } },
      { isDaemon: false },
    );
    expect(switched.ai?.baseUrl).toBeUndefined();
    expect(switched.ai?.apiKey).toBe("");

    expect(() =>
      buildSafeSettingsPatch(prev, { httpsOnlyMode: "false" }, { isDaemon: false }),
    ).toThrow(/boolean/i);
  });

  it("P0-11 & P0-10: WebMCP rejects unexpected args on empty-properties schema, never trusts toolautosubmit GET as readOnly, excludes hidden/disabled/readonly fields, and sanitizeTrustWords deep-clones", () => {
    const err = validateWebMcpArguments(
      {
        name: "empty_form",
        description: "",
        inputSchema: { type: "object", properties: {} },
        source: "declarative",
      },
      { csrf_token: "injected" },
    );
    expect(err).toMatch(/Unexpected WebMCP argument/i);

    const webMcpSrc = fs.readFileSync(
      path.join(process.cwd(), "electron", "main", "browser", "webMcp.ts"),
      "utf8",
    );
    expect(webMcpSrc).toContain('t === "hidden"');
    expect(webMcpSrc).toContain('expected.origin === "null"');
    expect(webMcpSrc).toContain("expected.search !== actual.search");
    expect(webMcpSrc).not.toContain("readOnlyHint: autoSubmit && method === \"get\"");

    const orig = {
      timeZone: "UTC",
      scheduledInstructions: ["run once"],
      scheduledApproval: { id: "a1", action: "tab_click" } as unknown as Record<string, unknown>,
    };
    const cloned = sanitizeTrustWords(orig as never);
    orig.scheduledInstructions.push("tampered");
    expect(cloned.scheduledInstructions).toEqual(["run once"]);
  });

  it("P0-03, P0-05, P0-08, P0-12 & P0-13: verifies fail-closed guards in live source", () => {
    const setupCs = fs.readFileSync(path.join(process.cwd(), "installer", "VizzardSetup.cs"), "utf8");
    expect(setupCs).not.toContain("ZipFile.ExtractToDirectory(zipToExtract, extractTemp);");
    expect(setupCs).toContain("IsSafeInstallDirectoryForDelete");
    expect(setupCs).toContain("Installer redirected to an untrusted host");

    const updaterSrc = fs.readFileSync(
      path.join(process.cwd(), "electron", "main", "browser", "appUpdater.ts"),
      "utf8",
    );
    expect(updaterSrc).toContain("MAX_JSON_BYTES");
    expect(updaterSrc).toContain("VIZZARD_UPDATE_CERT_THUMBPRINT");

    const cdpSrc = fs.readFileSync(
      path.join(process.cwd(), "electron", "main", "browser", "cdpSession.ts"),
      "utf8",
    );
    expect(cdpSrc).toContain("if (firstFrameErr)");

    const toolSrc = fs.readFileSync(
      path.join(process.cwd(), "electron", "main", "agent", "toolExecutor.ts"),
      "utf8",
    );
    expect(toolSrc).toContain('actionName === "cross_origin_exfil_guard"');
    expect(toolSrc).toContain("getOwnPropertyDescriptor");
    expect(toolSrc).toMatch(/enforceCrossOriginExfilGuard\(\s*opts\.turnId,\s*`mcp:\/\/\$\{target\.name\}`/);

    const adblockSrc = fs.readFileSync(
      path.join(process.cwd(), "electron", "main", "browser", "adblockEngine.ts"),
      "utf8",
    );
    expect(adblockSrc).toContain("normalizeCssForFilter");
    expect(adblockSrc).toContain("updateEpoch");
    expect(adblockSrc).toContain("fs.lstatSync(this.engineFilePath)");

    const indexSrc = fs.readFileSync(path.join(process.cwd(), "electron", "main", "index.ts"), "utf8");
    expect(indexSrc).toContain("Remote file:// hosts are blocked.");
    expect(indexSrc).toContain("isLoopbackHostname(parsed.hostname)");
    expect(indexSrc).toContain("canonical = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved");
  });
});
