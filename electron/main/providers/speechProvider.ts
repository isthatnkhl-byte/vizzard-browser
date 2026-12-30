import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type {
  AiProviderConfig,
  SpeechStatusResult,
  SpeechVoiceOption,
} from "../../../shared/types";
import {
  SpeechProviderError,
  type SpeechPort,
  type SpeechSynthesisOptions,
  type SpeechVoice,
} from "../ports/speech";
import type { ProviderUsageEvent } from "../ports/models";
import { assertSafeModelEndpoint } from "../agent/models";

const EDGE_VOICES: readonly SpeechVoiceOption[] = [
  { id: "en-US-AvaNeural", name: "Ava — Natural Warm Female (Edge Neural · Best)", language: "en-US", engine: "edge" },
  { id: "en-US-EmmaNeural", name: "Emma — Clear Expressive Female (Edge Neural)", language: "en-US", engine: "edge" },
  { id: "en-US-AriaNeural", name: "Aria — Crisp Polite Female (Edge Neural)", language: "en-US", engine: "edge" },
  { id: "en-US-JennyNeural", name: "Jenny — Conversational Female (Edge Neural)", language: "en-US", engine: "edge" },
  { id: "en-US-MichelleNeural", name: "Michelle — Smooth Warm Female (Edge Neural)", language: "en-US", engine: "edge" },
  { id: "en-GB-SoniaNeural", name: "Sonia — British Female (Edge Neural)", language: "en-GB", engine: "edge" },
  { id: "en-GB-LibbyNeural", name: "Libby — Bright British Female (Edge Neural)", language: "en-GB", engine: "edge" },
  { id: "en-IN-NeerjaNeural", name: "Neerja — Indian English Female (Edge Neural)", language: "en-IN", engine: "edge" },
];

const EDGE_VOICE_IDS = new Set(EDGE_VOICES.map((v) => v.id));

const OPENAI_VOICES: readonly SpeechVoiceOption[] = [
  { id: "nova", name: "Nova (OpenAI Neural Female)", language: "en", engine: "openai" },
  { id: "alloy", name: "Alloy (OpenAI Neural Neutral)", language: "en", engine: "openai" },
  { id: "shimmer", name: "Shimmer (OpenAI Neural Warm)", language: "en", engine: "openai" },
  { id: "onyx", name: "Onyx (OpenAI Neural Deep)", language: "en", engine: "openai" },
  { id: "echo", name: "Echo (OpenAI Neural Clear)", language: "en", engine: "openai" },
];

const OPENAI_VOICE_IDS = new Set(OPENAI_VOICES.map((v) => v.id));

interface CandidateApiEndpoint {
  provider: "openai" | "compatible" | "groq" | "gemini";
  apiKey: string;
  baseUrl: string;
  hasCustomBaseUrl: boolean;
  model: string;
}

/**
 * Normalizes markdown-heavy assistant replies into crisp spoken prose:
 * removes code fences, inline ticks, markdown formatting, and long raw URLs.
 */
export function formatSpeechReplyText(rawText: string, maxChars = 1800): string {
  let text = String(rawText || "");
  if (!text.trim()) return "";

  // Replace fenced code blocks with a brief spoken cue
  text = text.replace(/```[\s\S]*?```/g, " Code snippet omitted. ");
  // Convert markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\((?:https?|file|vizzard):\/\/[^)]+\)/gi, "$1");
  // Replace bare URLs with a spoken domain
  text = text.replace(/https?:\/\/([a-z0-9.-]+)\S*/gi, (_m, host: string) =>
    host.replace(/^www\./i, ""),
  );
  // Strip local file:/// links
  text = text.replace(/file:\/\/\/\S+/gi, "");
  // Strip headings, blockquotes, list bullets, bold/italic/inline code while preserving snake_case identifiers
  text = text
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*{1,3}|~{1,2})/g, "")
    .replace(/(^|\s)_+([^_\n]+?)_+(?=\s|[.,!?;:]|$)/g, "$1$2");

  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxChars) {
    const slice = text.slice(0, maxChars);
    const lastStop = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
    text = lastStop > maxChars * 0.45 ? slice.slice(0, lastStop + 1) : `${slice.trim()}...`;
  }
  return text;
}

/**
 * Escapes XML-reserved characters and strips illegal XML 1.0 control bytes
 * before embedding plain text inside MsEdgeTTS's SSML template.
 */
export function escapeEdgeSsmlText(text: string): string {
  return String(text || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function runPowerShell(
  script: string,
  extraEnv: Record<string, string>,
  timeoutMs = 25_000,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const psExe =
      process.platform === "win32"
        ? path.join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          )
        : "powershell.exe";
    const minimalEnv: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: process.env.PATH,
      PATHEXT: process.env.PATHEXT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      ...extraEnv,
    };
    const child = spawn(
      psExe,
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: minimalEnv,
      },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Ignore kill failures
      }
      reject(new SpeechProviderError("Local Windows Speech timed out."));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore kill failures
      }
      reject(new SpeechProviderError("Speech request aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
    const MAX_STDERR_CHARS = 64 * 1024;
    child.stdout.on("data", (chunk: Buffer) => {
      const next = stdout + chunk.toString("utf8");
      stdout = next.length > MAX_STDOUT_CHARS ? next.slice(next.length - MAX_STDOUT_CHARS) : next;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const next = stderr + chunk.toString("utf8");
      stderr = next.length > MAX_STDERR_CHARS ? next.slice(next.length - MAX_STDERR_CHARS) : next;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new SpeechProviderError(`Failed to run Windows Speech: ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (code !== 0) {
        reject(new SpeechProviderError(stderr.trim() || `Windows Speech exited with code ${code}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function collectApiEndpoints(
  cfg: AiProviderConfig,
  opts: { includeBackups?: boolean } = {},
): CandidateApiEndpoint[] {
  const candidates: CandidateApiEndpoint[] = [];
  const push = (
    provider: AiProviderConfig["provider"],
    apiKey?: string,
    baseUrl?: string,
    model?: string,
  ) => {
    const key = (apiKey || "").trim();
    if (!key) return;
    const custom = Boolean(baseUrl?.trim());
    if (provider === "openai" || provider === "compatible" || provider === "groq") {
      const defBase =
        provider === "groq" ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1";
      candidates.push({
        provider,
        apiKey: key,
        baseUrl: (baseUrl || defBase).replace(/\/$/, ""),
        hasCustomBaseUrl: custom,
        model: model || (provider === "groq" ? "whisper-large-v3-turbo" : "whisper-1"),
      });
    } else if (provider === "gemini") {
      candidates.push({
        provider: "gemini",
        apiKey: key,
        baseUrl: (baseUrl || "https://generativelanguage.googleapis.com").replace(/\/$/, ""),
        hasCustomBaseUrl: custom,
        model: model || "gemini-2.5-flash",
      });
    }
  };

  push(cfg.provider, cfg.apiKey, cfg.baseUrl, cfg.fastModel || cfg.model);
  if (opts.includeBackups) {
    for (const b of cfg.backups ?? []) {
      push(b.provider, b.apiKey, b.baseUrl, b.model);
    }
  }
  return candidates;
}

function isBlockedModelEndpointError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /^(?:Blocked unsafe model endpoint:|Plaintext http:\/\/ model endpoints|Loopback model endpoints|Unsupported model endpoint scheme:|Model endpoint URL must not contain embedded credentials|Invalid model endpoint URL)/i.test(
    err.message,
  );
}

export class VizzardSpeechProvider implements SpeechPort {
  readonly id = "vizzard-speech";
  configured = true;
  transcriptionConfigured = true;
  defaultVoice = "en-US-AvaNeural";
  voices: readonly SpeechVoice[] = [];
  private cachedSystemVoices: SpeechVoiceOption[] | null = null;
  private lastTtsEngine = "edge-neural";
  private lastSttEngine = process.platform === "win32" ? "windows-sapi" : "unavailable";
  private edgeClient: {
    setMetadata(voice: string, fmt: string): Promise<void>;
    toStream(text: string, prosody?: { rate?: string | number }): { audioStream: NodeJS.ReadableStream };
    close(): void;
  } | null = null;
  private edgeQueue: Promise<unknown> = Promise.resolve();
  private edgeIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly disableEdgeTts: boolean;
  private readonly customEdgeSynthesizer?: (
    text: string,
    voice: string,
    rate: number,
  ) => Promise<Buffer>;

  constructor(
    private readonly getAiConfig: () => AiProviderConfig,
    opts?: {
      disableEdgeTts?: boolean;
      edgeSynthesizer?: (text: string, voice: string, rate: number) => Promise<Buffer>;
    },
  ) {
    this.disableEdgeTts = Boolean(opts?.disableEdgeTts);
    this.customEdgeSynthesizer = opts?.edgeSynthesizer;
  }

  dispose(): void {
    if (this.edgeIdleTimer) {
      clearTimeout(this.edgeIdleTimer);
      this.edgeIdleTimer = null;
    }
    this.closeEdgeClient();
  }

  private closeEdgeClient(): void {
    if (this.edgeClient) {
      try {
        this.edgeClient.close();
      } catch {
        // Ignore close errors
      }
      this.edgeClient = null;
    }
  }

  private bumpEdgeIdleTimer(): void {
    if (this.edgeIdleTimer) clearTimeout(this.edgeIdleTimer);
    this.edgeIdleTimer = setTimeout(() => {
      this.edgeIdleTimer = null;
      this.closeEdgeClient();
    }, 90_000);
  }

  private synthesizeEdge(
    cleanText: string,
    voiceId: string,
    speed: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; mimeType: string; fileName: string; engine: string }> {
    const chosenVoice = EDGE_VOICE_IDS.has(voiceId) ? voiceId : "en-US-AvaNeural";
    const ssmlSafeText = escapeEdgeSsmlText(cleanText);
    const task = this.edgeQueue.then(async () => {
      if (!ssmlSafeText) {
        throw new SpeechProviderError("Nothing speakable in reply.");
      }
      if (this.customEdgeSynthesizer) {
        const bytes = await this.customEdgeSynthesizer(ssmlSafeText, chosenVoice, speed);
        this.lastTtsEngine = "edge-neural";
        return {
          bytes,
          mimeType: "audio/mpeg",
          fileName: "reply.mp3",
          engine: "edge-neural",
        };
      }

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts") as {
        MsEdgeTTS: new (opts?: {
          connectionTimeoutMs?: number;
          synthesisTimeoutMs?: number;
        }) => {
          setMetadata(voice: string, fmt: string): Promise<void>;
          toStream(
            text: string,
            prosody?: { rate?: string | number },
          ): { audioStream: NodeJS.ReadableStream };
          close(): void;
        };
        OUTPUT_FORMAT: { AUDIO_24KHZ_48KBITRATE_MONO_MP3: string };
      };

      const runOnce = async () => {
        if (!this.edgeClient) {
          this.edgeClient = new MsEdgeTTS({
            connectionTimeoutMs: 6_000,
            synthesisTimeoutMs: 12_000,
          });
        }
        await this.edgeClient.setMetadata(
          chosenVoice,
          OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
        );
        const pct = Math.round((speed - 1.0) * 100);
        const rateStr = pct === 0 ? "default" : `${pct > 0 ? "+" : ""}${pct}%`;
        const { audioStream } = this.edgeClient.toStream(ssmlSafeText, { rate: rateStr });
        const chunks: Buffer[] = [];
        return await new Promise<Buffer>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
            if (err) reject(err);
            else resolve(Buffer.concat(chunks));
          };
          const timeout = setTimeout(() => finish(new SpeechProviderError("Edge TTS timed out.")), 10_000);
          const onAbort = () => finish(new SpeechProviderError("Speech aborted."));
          signal?.addEventListener("abort", onAbort, { once: true });

          audioStream.on("data", (chunk: Buffer) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          audioStream.on("end", () => finish());
          audioStream.on("error", (e: Error) => finish(e));
        });
      };

      let mp3Bytes: Buffer;
      try {
        mp3Bytes = await runOnce();
      } catch {
        // Reconnect once cleanly if the warm socket rotated
        this.closeEdgeClient();
        mp3Bytes = await runOnce();
      }
      if (!mp3Bytes.length) {
        throw new SpeechProviderError("Edge TTS returned empty audio.");
      }
      this.bumpEdgeIdleTimer();
      this.lastTtsEngine = "edge-neural";
      return {
        bytes: mp3Bytes,
        mimeType: "audio/mpeg",
        fileName: "reply.mp3",
        engine: "edge-neural",
      };
    });
    this.edgeQueue = task.catch(() => {});
    return task;
  }

  async refreshVoices(signal?: AbortSignal, force = false): Promise<void> {
    if (force) this.cachedSystemVoices = null;
    await this.getAvailableVoices(signal);
  }

  async getAvailableVoices(signal?: AbortSignal): Promise<SpeechVoiceOption[]> {
    const ai = this.getAiConfig();
    const endpoints = collectApiEndpoints(ai);
    const hasOpenAiTts = endpoints.some((e) => e.provider === "openai" || e.provider === "compatible");

    if (process.platform === "win32" && !this.cachedSystemVoices) {
      try {
        const script = `
          Add-Type -AssemblyName System.Speech
          $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
          try {
            $synth.GetInstalledVoices() | ForEach-Object {
              $vi = $_.VoiceInfo
              "$($vi.Name)|$($vi.Culture.Name)|$($vi.Gender)"
            }
          } finally {
            $synth.Dispose()
          }
        `;
        const { stdout } = await runPowerShell(script, {}, 15_000, signal);
        const sysVoices: SpeechVoiceOption[] = [];
        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const [name, culture, gender] = line.split("|");
          if (name) {
            sysVoices.push({
              id: name,
              name: `${name.replace(/^Microsoft\s+/i, "").replace(/\s+Desktop$/i, "")} (Offline · ${gender || "System"})`,
              language: culture || "en-US",
              engine: "system",
            });
          }
        }
        this.cachedSystemVoices = sysVoices;
      } catch {
        this.cachedSystemVoices = [];
      }
    }

    const combined: SpeechVoiceOption[] = [
      ...(!this.disableEdgeTts ? EDGE_VOICES : []),
      ...(hasOpenAiTts ? OPENAI_VOICES : []),
      ...(this.cachedSystemVoices ?? []),
    ];
    this.voices = combined.map((v) => ({ id: v.id, name: v.name, language: v.language }));
    return combined;
  }

  async getStatus(signal?: AbortSignal): Promise<SpeechStatusResult> {
    const ai = this.getAiConfig();
    const endpoints = collectApiEndpoints(ai);
    const voices = await this.getAvailableVoices(signal);
    const openAiOrGroq = endpoints.find((e) => e.provider === "openai" || e.provider === "compatible" || e.provider === "groq");
    const gemini = endpoints.find((e) => e.provider === "gemini");
    const sttEngine = openAiOrGroq
      ? `${openAiOrGroq.provider}-whisper`
      : gemini
        ? "gemini-audio"
        : process.platform === "win32"
          ? "windows-sapi"
          : "unavailable";
    const ttsEngine = !this.disableEdgeTts
      ? "edge-neural"
      : endpoints.some((e) => e.provider === "openai" || e.provider === "compatible")
        ? "openai-tts"
        : process.platform === "win32"
          ? "windows-sapi"
          : "browser-tts";
    return {
      available: true,
      sttEngine,
      ttsEngine,
      voices,
    };
  }

  async transcribe(
    audio: Buffer | { bytes: Uint8Array; mimeType: string; name: string },
    mimeType = "audio/wav",
    signal?: AbortSignal,
    _report?: (usage: ProviderUsageEvent) => void,
  ): Promise<string> {
    const bytes = Buffer.isBuffer(audio) ? audio : Buffer.from(audio.bytes);
    const resolvedMime = Buffer.isBuffer(audio) ? mimeType : audio.mimeType || mimeType;
    const resolvedName = Buffer.isBuffer(audio) ? "speech.wav" : audio.name || "speech.wav";
    if (!bytes.length) {
      throw new SpeechProviderError("No audio recorded.");
    }

    const ai = this.getAiConfig();
    const endpoints = collectApiEndpoints(ai);

    // 1. Try OpenAI / Groq Whisper / Gemini audio transcription if key is configured
    for (const ep of endpoints) {
      if (ep.provider === "openai" || ep.provider === "compatible" || ep.provider === "groq") {
        try {
          const text = await this.transcribeOpenAiCompatible(ep, bytes, resolvedMime, resolvedName, signal);
          this.lastSttEngine = `${ep.provider}-whisper`;
          return text;
        } catch (err) {
          if (isBlockedModelEndpointError(err)) {
            throw err;
          }
          // Fall through cleanly
        }
      }
      if (ep.provider === "gemini") {
        try {
          const text = await this.transcribeGemini(ep, bytes, resolvedMime, signal);
          this.lastSttEngine = "gemini-audio";
          return text;
        } catch (err) {
          if (isBlockedModelEndpointError(err)) {
            throw err;
          }
          // Fall through cleanly
        }
      }
    }

    // 2. Zero-key offline local Windows Speech Recognition fallback
    if (process.platform === "win32") {
      const text = await this.transcribeWindowsLocal(bytes, signal);
      this.lastSttEngine = "windows-sapi";
      return text;
    }

    throw new SpeechProviderError(
      "No speech transcription provider configured (add an OpenAI/Gemini/Groq API key or run on Windows).",
    );
  }

  async synthesize(
    text: string,
    voiceOrOptions?: string | (SpeechSynthesisOptions & { rate?: number }),
    signal?: AbortSignal,
    _report?: (usage: ProviderUsageEvent) => void,
  ): Promise<{ bytes: Buffer; mimeType: string; fileName?: string; engine?: string }> {
    const cleanText = formatSpeechReplyText(text);
    if (!cleanText) {
      throw new SpeechProviderError("Nothing speakable in reply.");
    }

    const voice =
      typeof voiceOrOptions === "string"
        ? voiceOrOptions
        : voiceOrOptions?.voice || "auto";
    const rate =
      typeof voiceOrOptions === "object" && typeof voiceOrOptions?.rate === "number"
        ? Math.min(1.6, Math.max(0.65, voiceOrOptions.rate))
        : 1.0;

    const ai = this.getAiConfig();
    const endpoints = collectApiEndpoints(ai);
    const openAiEp = endpoints.find((e) => e.provider === "openai" || e.provider === "compatible");

    const isExplicitOpenAiVoice = OPENAI_VOICE_IDS.has(voice);
    const isExplicitEdgeVoice = EDGE_VOICE_IDS.has(voice);
    const isExplicitSystemVoice =
      voice !== "auto" && !isExplicitOpenAiVoice && !isExplicitEdgeVoice;

    // 1. Edge Online Neural Voices (near-zero CPU, <1s latency, natural female voice)
    if (!this.disableEdgeTts && (voice === "auto" || isExplicitEdgeVoice)) {
      try {
        return await this.synthesizeEdge(
          cleanText,
          voice === "auto" ? "en-US-AvaNeural" : voice,
          rate,
          signal,
        );
      } catch {
        // Fall through to OpenAI or offline Windows SAPI if offline
      }
    }

    // 2. OpenAI-compatible neural TTS if configured
    if (openAiEp && !isExplicitSystemVoice) {
      try {
        const chosenVoice = isExplicitOpenAiVoice ? voice : "nova";
        const ttsUrl = `${openAiEp.baseUrl}/audio/speech`;
        await assertSafeModelEndpoint(openAiEp.provider, ttsUrl, openAiEp.hasCustomBaseUrl);
        const res = await fetch(ttsUrl, {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${openAiEp.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "tts-1",
            voice: chosenVoice,
            input: cleanText,
            speed: rate,
            response_format: "mp3",
          }),
          signal: signal ?? AbortSignal.timeout(25_000),
        });
        if (res.ok) {
          const arr = Buffer.from(await res.arrayBuffer());
          this.lastTtsEngine = "openai-tts";
          return {
            bytes: arr,
            mimeType: "audio/mpeg",
            fileName: "reply.mp3",
            engine: "openai-tts",
          };
        }
      } catch (err) {
        if (isBlockedModelEndpointError(err)) {
          throw err;
        }
        // Fall through cleanly to local Windows Speech synthesis
      }
    }

    // 3. Offline Windows SAPI fallback (zero internet needed)
    if (process.platform === "win32") {
      const wav = await this.synthesizeWindowsLocal(cleanText, isExplicitSystemVoice ? voice : "", rate, signal);
      this.lastTtsEngine = "windows-sapi";
      return {
        bytes: wav,
        mimeType: "audio/wav",
        fileName: "reply.wav",
        engine: "windows-sapi",
      };
    }

    throw new SpeechProviderError("TTS is unavailable offline on this platform.");
  }

  getLastEngines(): { sttEngine: string; ttsEngine: string } {
    return { sttEngine: this.lastSttEngine, ttsEngine: this.lastTtsEngine };
  }

  private async transcribeOpenAiCompatible(
    ep: CandidateApiEndpoint,
    bytes: Buffer,
    mimeType: string,
    fileName: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(bytes)], { type: mimeType || "audio/wav" });
    form.append("file", blob, fileName || "speech.wav");
    form.append("model", ep.provider === "groq" ? "whisper-large-v3-turbo" : "whisper-1");
    form.append("response_format", "json");

    const sttUrl = `${ep.baseUrl}/audio/transcriptions`;
    await assertSafeModelEndpoint(ep.provider, sttUrl, ep.hasCustomBaseUrl);
    const res = await fetch(sttUrl, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${ep.apiKey}` },
      body: form,
      signal: signal ?? AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      throw new SpeechProviderError(`Transcription HTTP ${res.status}`);
    }
    const json = (await res.json()) as { text?: string };
    return (json?.text || "").trim();
  }

  private async transcribeGemini(
    ep: CandidateApiEndpoint,
    bytes: Buffer,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const modelId = /gemini/i.test(ep.model) ? ep.model : "gemini-2.5-flash";
    const endpoint = `${ep.baseUrl}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    await assertSafeModelEndpoint(ep.provider, endpoint, ep.hasCustomBaseUrl);
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": ep.apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                text: "Transcribe the spoken audio verbatim into clean plain text with punctuation. Output only the transcript text (no quotes or commentary). If silent or unintelligible, return an empty string.",
              },
              {
                inlineData: {
                  mimeType: mimeType || "audio/wav",
                  data: bytes.toString("base64"),
                },
              },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      }),
      signal: signal ?? AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      throw new SpeechProviderError(`Gemini transcription HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    return parts
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .join(" ")
      .trim();
  }

  private async transcribeWindowsLocal(wavBytes: Buffer, signal?: AbortSignal): Promise<string> {
    const tmpWav = path.join(os.tmpdir(), `vizzard-stt-${crypto.randomUUID()}.wav`);
    await fs.promises.writeFile(tmpWav, wavBytes, { mode: 0o600 });
    try {
      const script = `
        Add-Type -AssemblyName System.Speech
        $wavPath = $env:VIZZARD_STT_WAV
        $rec = $null
        try {
          $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
          $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
          $rec.SetInputToWaveFile($wavPath)
          $parts = New-Object System.Collections.Generic.List[string]
          while ($true) {
            $r = $rec.Recognize()
            if ($null -eq $r) { break }
            if ($r.Text) { $parts.Add($r.Text) }
          }
          [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
          [Console]::Write(($parts -join ' '))
        } finally {
          if ($null -ne $rec) { $rec.Dispose() }
        }
      `;
      const { stdout } = await runPowerShell(script, { VIZZARD_STT_WAV: tmpWav }, 25_000, signal);
      return stdout.trim();
    } finally {
      try {
        const st = await fs.promises.stat(tmpWav);
        if (st.size > 0) {
          const fh = await fs.promises.open(tmpWav, "r+");
          try {
            const chunkSize = 1024 * 1024;
            const zeros = Buffer.alloc(Math.min(st.size, chunkSize), 0);
            let offset = 0;
            while (offset < st.size) {
              const len = Math.min(zeros.length, st.size - offset);
              await fh.write(zeros, 0, len, offset);
              offset += len;
            }
          } finally {
            await fh.close();
          }
        }
      } catch {
        // Ignore wipe errors before unlink
      }
      await fs.promises.rm(tmpWav, { force: true }).catch(() => {});
    }
  }

  private async synthesizeWindowsLocal(
    cleanText: string,
    voiceName: string,
    rate: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const sapiRate = Math.max(-5, Math.min(5, Math.round((rate - 1.0) * 8)));
    const script = `
      Add-Type -AssemblyName System.Speech
      $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
      $ms = New-Object System.IO.MemoryStream
      try {
        $v = $env:VIZZARD_TTS_VOICE
        if ($v) {
          try { $synth.SelectVoice($v) } catch {}
        } else {
          $female = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Gender -eq 'Female' } | Select-Object -First 1
          if ($null -ne $female) {
            try { $synth.SelectVoice($female.VoiceInfo.Name) } catch {}
          }
        }
        $synth.Rate = [int]$env:VIZZARD_TTS_RATE
        $synth.SetOutputToWaveStream($ms)
        $synth.Speak($env:VIZZARD_TTS_TEXT)
        [Console]::Write([Convert]::ToBase64String($ms.ToArray()))
      } finally {
        $synth.Dispose()
        $ms.Dispose()
      }
    `;
    const { stdout } = await runPowerShell(
      script,
      {
        VIZZARD_TTS_TEXT: cleanText,
        VIZZARD_TTS_VOICE: voiceName,
        VIZZARD_TTS_RATE: String(sapiRate),
      },
      45_000,
      signal,
    );
    const trimmed = stdout.trim();
    if (!trimmed) {
      throw new SpeechProviderError("Windows Speech returned empty audio.");
    }
    return Buffer.from(trimmed, "base64");
  }
}
