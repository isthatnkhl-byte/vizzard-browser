import { afterEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  escapeEdgeSsmlText,
  formatSpeechReplyText,
  VizzardSpeechProvider,
} from "../electron/main/providers/speechProvider";
import {
  getRateLimitBucketForChannel,
  validateIpcPayload,
} from "../electron/main/ipc/ipcGatekeeper";
import { buildCompanionRig, updateCompanionAnimation } from "../src/three/companionModels";
import {
  registerPaintedCompanionGeometry,
  type PaintedMiraRig,
} from "../src/three/paintedMiraRig";
import type { AiProviderConfig } from "../shared/types";

function makeAiConfig(overrides: Partial<AiProviderConfig> = {}): AiProviderConfig {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    apiKey: "",
    includeActiveTabScreenshot: true,
    rateLimiterEnabled: true,
    ...overrides,
  };
}

describe("Voice Mode — formatting, providers, IPC, and companion lip-sync", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("cleans markdown, code blocks, and URLs for natural speech readout", () => {
    const raw = [
      "## Summary",
      "Here is **your answer** from [OpenAI Docs](https://platform.openai.com/docs/guides/speech) and https://example.com/path.",
      "```ts",
      "const secret = 123;",
      "```",
      "- First item",
      "- `inline_code()` check",
    ].join("\n");

    const spoken = formatSpeechReplyText(raw);
    expect(spoken).toContain("Summary");
    expect(spoken).toContain("your answer");
    expect(spoken).toContain("OpenAI Docs");
    expect(spoken).toContain("example.com");
    expect(spoken).toContain("Code snippet omitted.");
    expect(spoken).toContain("inline_code()");
    expect(spoken).not.toContain("**");
    expect(spoken).not.toContain("```");
    expect(spoken).not.toContain("https://");
  });

  it("transcribes audio using configured Gemini audio endpoint cleanly", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "Open the latest tab please." }] } }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new VizzardSpeechProvider(() =>
      makeAiConfig({
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: "test-gemini-key",
      }),
    );

    const text = await provider.transcribe(Buffer.from("RIFFtest"), "audio/wav");
    expect(text).toBe("Open the latest tab please.");
    expect(provider.getLastEngines().sttEngine).toBe("gemini-audio");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("gemini-2.5-flash:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-gemini-key");
  });

  it("transcribes and synthesizes via OpenAI-compatible endpoints when key is set", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ text: "Search for flights tomorrow" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => new Uint8Array([0x49, 0x44, 0x33, 0x04]).buffer,
      });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new VizzardSpeechProvider(
      () =>
        makeAiConfig({
          provider: "openai",
          model: "gpt-4o",
          apiKey: "sk-test-openai",
        }),
      { disableEdgeTts: true },
    );

    const transcript = await provider.transcribe(Buffer.from("RIFFwav"), "audio/wav");
    expect(transcript).toBe("Search for flights tomorrow");
    expect(provider.getLastEngines().sttEngine).toBe("openai-whisper");

    const synth = await provider.synthesize("Done! Checking flights now.", {
      voice: "nova",
      rate: 1.1,
    });
    expect(synth.mimeType).toBe("audio/mpeg");
    expect(synth.engine).toBe("openai-tts");
    expect(Buffer.from(synth.bytes).subarray(0, 3).toString("ascii")).toBe("ID3");
  });

  if (process.platform === "win32") {
    it("synthesizes real RIFF WAV audio via zero-key local Windows SAPI fallback", async () => {
      const provider = new VizzardSpeechProvider(() => makeAiConfig(), { disableEdgeTts: true });
      const out = await provider.synthesize("Hello from Vizzard.", { voice: "auto", rate: 1.0 });
      expect(out.mimeType).toBe("audio/wav");
      expect(out.bytes.length).toBeGreaterThan(200);
      expect(out.bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(out.bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
    }, 60_000);

    it("exposes Edge Neural realistic female voices and synthesizes en-US-AvaNeural MP3 by default", async () => {
      const fakeMp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04]);
      const synthMock = vi.fn().mockResolvedValue(fakeMp3);
      const provider = new VizzardSpeechProvider(() => makeAiConfig(), {
        edgeSynthesizer: synthMock,
      });
      const status = await provider.getStatus();
      expect(status.ttsEngine).toBe("edge-neural");
      expect(status.voices.some((v) => v.id === "en-US-AvaNeural" && v.engine === "edge")).toBe(true);
      expect(status.voices.some((v) => v.id === "en-US-EmmaNeural" && v.engine === "edge")).toBe(true);
      expect(status.voices.some((v) => v.id === "en-GB-SoniaNeural" && v.engine === "edge")).toBe(true);

      const out = await provider.synthesize("Web Research & Browsing: A < B > C \"hi\" 'ok'.", { voice: "auto", rate: 1.05 });
      expect(out.engine).toBe("edge-neural");
      expect(out.mimeType).toBe("audio/mpeg");
      expect(out.bytes).toEqual(fakeMp3);
      expect(synthMock).toHaveBeenCalledWith(
        "Web Research &amp; Browsing: A &lt; B &gt; C &quot;hi&quot; &apos;ok&apos;.",
        "en-US-AvaNeural",
        1.05,
      );
      expect(escapeEdgeSsmlText("A & B < C > D")).toBe("A &amp; B &lt; C &gt; D");
    }, 30_000);
  }

  it("enforces audio rate-limit bucket and payload schema validation in IPC gatekeeper", () => {
    expect(getRateLimitBucketForChannel("speech:transcribe")).toBe("audio");
    expect(getRateLimitBucketForChannel("speech:synthesize")).toBe("audio");
    expect(getRateLimitBucketForChannel("speech:status")).toBe("audio");

    expect(() =>
      validateIpcPayload("speech:transcribe", {
        audioBase64: "UklGRg==",
        mimeType: "audio/wav",
        fileName: "speech.wav",
      }),
    ).not.toThrow();

    expect(() =>
      validateIpcPayload("speech:transcribe", {
        audioBase64: "",
        mimeType: "audio/wav",
      }),
    ).toThrow(/Validation failed/);

    expect(() =>
      validateIpcPayload("speech:synthesize", {
        text: "Hello world",
        voice: "nova",
      }),
    ).not.toThrow();
  });

  it("drives Koda painted companion mouthGroup visibility & aperture from speechLevel", () => {
    registerPaintedCompanionGeometry("koda", new THREE.BoxGeometry(0.4, 1.5, 0.3), null);

    const built = buildCompanionRig("koda", "idle", "bust");
    if (built.rig.kind !== "painted_mira") throw new Error("Expected painted Koda rig");
    const rig: PaintedMiraRig = built.rig;
    expect(rig.face.mouthGroup).toBeDefined();

    rig.speechLevel = 0;
    rig.isSpeaking = false;
    updateCompanionAnimation(rig, 0.5, 0.016, 0, 0, 0, 0, false, false);
    expect(rig.face.mouthGroup.visible).toBe(false);

    rig.isSpeaking = true;
    updateCompanionAnimation(rig, 0.52, 0.016, 0, 0, 0, 0, false, false);
    expect(rig.face.mouthGroup.visible).toBe(true);

    rig.speechLevel = 0.85;
    for (let i = 0; i < 6; i++) {
      updateCompanionAnimation(rig, 0.55 + i * 0.02, 0.02, 0, 0, 0, 0, false, false);
    }
    expect(rig.face.mouthGroup.visible).toBe(true);
    expect(rig.face.mouthCavity.scale.y).toBeGreaterThan(0.015);

    built.dispose();
  });
});
