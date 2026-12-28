import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createErrorRedactor,
  createRedactor,
  createTextRedactor,
  redactSecretText,
  secretField,
  withoutSecretKeys,
} from "../electron/main/security/redaction";
import { redactBrowserText, redactBrowserUrl } from "../electron/main/browser/cdpSession";
import { redactSensitiveUrlParams } from "../electron/main/browser/urlUtils";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { createSqliteModelTraces } from "../electron/main/storage/traces";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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
      // Ignore cleanup race on Windows
    }
  }
});

describe("Vizzard Secret, URL, CDP, and Trace Redaction", () => {
  it("redacts encoded API keys, Bearer/Basic auth, PEM keys, JWTs, spaced Luhn cards, and sensitive URLs", () => {
    const apiKey = "sk-proj-TestSecretKey1234567890abcdef";
    const ghToken = "ghp_ExampleTokenValue1234567890";
    const googleKey = "AIzaSyExampleKey1234567890abcdef123456";
    const awsKey = "AKIA1234567890ABCDEF";
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const validBasic = `Basic ${Buffer.from("admin:supersecret").toString("base64")}`;
    const invalidBasic = "Basic not-valid-credentials";
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkq\n-----END PRIVATE KEY-----";
    const customSecret = "sec+val/99=xyz";
    const customEncodedLower = encodeURIComponent(customSecret).replace(/%[0-9A-F]{2}/g, (m) =>
      m.toLowerCase(),
    );
    const luhnCardDigits = "4111111111111111";
    const luhnCardSpaced = "4111 1111 1111 1111";
    const luhnCardDashed = "4111-1111-1111-1111";

    const payload = [
      `openai=${apiKey}`,
      `gh=${ghToken}`,
      `goog=${googleKey}`,
      `aws=${awsKey}`,
      `jwt=${jwt}`,
      `auth=Bearer tok_super_secret_value_123`,
      `basic=${validBasic}`,
      `okBasic=${invalidBasic}`,
      `pem=${pem}`,
      `raw=${customSecret}`,
      `enc=${customEncodedLower}`,
      `json=${JSON.stringify(customSecret).slice(1, -1)}`,
      `cardS=${luhnCardSpaced}`,
      `cardD=${luhnCardDashed}`,
      `vaultUrl=https://user:pass@app.example.com/vault/item-1`,
      `oauthUrl=https://user:pass@app.example.com/cb?access_token=abc123&x-amz-credential=amz_val_99&otp=654321&tab=home#token=frag99`,
    ].join("\n");

    const redacted = redactSecretText(payload, [customSecret, luhnCardDigits]);
    for (const leaked of [
      apiKey,
      ghToken,
      googleKey,
      awsKey,
      jwt,
      "tok_super_secret_value_123",
      "admin:supersecret",
      Buffer.from("admin:supersecret").toString("base64"),
      "MIIEvgIBADANBgkq",
      customSecret,
      customEncodedLower,
      luhnCardSpaced,
      luhnCardDashed,
      "user:pass",
      "item-1",
      "abc123",
      "amz_val_99",
      "654321",
      "frag99",
    ]) {
      expect(redacted, `Leaked ${leaked}`).not.toContain(leaked);
    }
    expect(redacted).toContain("okBasic=Basic not-valid-credentials");
    expect(redacted).toContain("tab=home");

    expect(
      redactSensitiveUrlParams(
        "https://alice:hunter2@app.example.com/cb?code=sec1&x-goog-signature=gsig&apikey=ak1&tab=home#otp=111222",
      ),
    ).toBe("https://app.example.com/cb?tab=home");

    const browserUrl = redactBrowserUrl(
      "https://alice:hunter2@app.example.com/cb?x-amz-credential=amz_val_99&otp=123456&page=2#session=frag_val_99",
      [],
    );
    expect(browserUrl).not.toContain("alice");
    expect(browserUrl).not.toContain("hunter2");
    expect(browserUrl).not.toContain("amz_val_99");
    expect(browserUrl).not.toContain("123456");
    expect(browserUrl).not.toContain("frag_val_99");
    expect(browserUrl).toContain("https://[redacted]@app.example.com/cb");
    expect(browserUrl).toContain("page=2");

    const browserText = redactBrowserText(
      `leak=${apiKey} card=${luhnCardSpaced} benign=state=active`,
      [],
    );
    expect(browserText).not.toContain(apiKey);
    expect(browserText).not.toContain(luhnCardSpaced);
    expect(browserText).toContain("benign=state=active");

    const liveSecrets = ["FirstSecretValue999"];
    const textRedactor = createTextRedactor(liveSecrets);
    expect(textRedactor("val=FirstSecretValue999")).toBe("val=[redacted]");
    liveSecrets[0] = "SecondSecretValue888";
    expect(textRedactor("val=SecondSecretValue888")).toBe("val=[redacted]");

    const errRedactor = createErrorRedactor([customSecret]);
    const errOut = errRedactor(
      `Request failed: {"api_key":"${apiKey}","note":"ok","x":"${customSecret}"}`,
    );
    expect(errOut).not.toContain(apiKey);
    expect(errOut).not.toContain(customSecret);
    expect(errOut).toContain('"note":"ok"');

    const circular: Record<string, unknown> = {
      ok: "keep",
      apiKey: "secret-1",
      pair: { name: "x-api-key", value: "secret-2" },
      tuple: ["refresh_token", "secret-3"],
    };
    circular.self = circular;
    const stripped = withoutSecretKeys(circular) as Record<string, unknown>;
    expect(stripped.ok).toBe("keep");
    expect(stripped.apiKey).toBe("[redacted]");
    expect((stripped.pair as Record<string, unknown>).value).toBe("[redacted]");
    expect(stripped.tuple).toEqual(["refresh_token", "[redacted]"]);
    expect(stripped.self).toBe("[circular]");
    expect(secretField("client_secret")).toBe(true);
    expect(secretField("displayTitle")).toBe(false);

    const structRedactor = createRedactor([]);
    const safeStruct = structRedactor({
      type: "image",
      data: "AAAA",
      nested: { password: "pw", ok: 42 },
    }) as Record<string, unknown>;
    expect(safeStruct.data).toBe("[binary omitted]");
    expect((safeStruct.nested as Record<string, unknown>).password).toBe("[redacted]");
    expect((safeStruct.nested as Record<string, unknown>).ok).toBe(42);
  });

  it("deep-redacts SQLite model_call_traces with live secrets before persistence", () => {
    const dbDir = makeTempDir("vz-tracedb-");
    const db = openVizzardDatabase({ dataDir: dbDir });
    try {
      const traces = createSqliteModelTraces({
        database: db,
        ownerId: "owner-local",
        getSecrets: () => ["live-trace-secret-42"],
      });
      traces.record({
        id: "trace-1",
        name: "gemini-2.5-flash",
        provider: "google",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        messages: [{ role: "user", content: "Authorization: Bearer msg_secret_tok_987654" }],
        tools: ["tab_read"],
        output: { apiKey: "out-secret-key-val", text: "card 4111 1111 1111 1111" },
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: null,
        },
        error: "Failed with Bearer abc_def_ghi_12345 and live-trace-secret-42 and 4111 1111 1111 1111",
        metadata: { turnId: "turn-1", sessionId: "session-1" },
      });

      const stored = traces.readTrace("trace-1");
      const raw = JSON.stringify(stored);
      expect(stored?.error).not.toContain("abc_def_ghi_12345");
      expect(stored?.error).not.toContain("live-trace-secret-42");
      expect(stored?.error).not.toContain("4111 1111 1111 1111");
      expect(raw).not.toContain("msg_secret_tok_987654");
      expect(raw).not.toContain("out-secret-key-val");
    } finally {
      db.close();
    }
  });
});
