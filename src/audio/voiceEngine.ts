import { companionRendererPool } from "../three/companionRendererPool";

const TARGET_SAMPLE_RATE = 16_000;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function downsampleFloat32(
  chunks: readonly Float32Array[],
  inputSampleRate: number,
  targetSampleRate = TARGET_SAMPLE_RATE,
): Float32Array {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  if (totalLen === 0) return new Float32Array(0);

  const merged = new Float32Array(totalLen);
  let writeAt = 0;
  for (const c of chunks) {
    merged.set(c, writeAt);
    writeAt += c.length;
  }

  if (inputSampleRate <= targetSampleRate || Math.abs(inputSampleRate - targetSampleRate) < 10) {
    return merged;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outLen = Math.max(1, Math.floor(merged.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(merged.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += merged[j] ?? 0;
      count++;
    }
    out[i] = count > 0 ? sum / count : merged[start] ?? 0;
  }
  return out;
}

export function encodePcm16WavBytes(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE,
): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(offset, Math.round(int16), true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x4000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export interface MicCaptureHandle {
  stop: () => Promise<{ wavBase64: string; durationMs: number }>;
  cancel: () => void;
}

export async function startMicCapture(
  onLevels: (bars: [number, number, number, number]) => void,
): Promise<MicCaptureHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone capture is unavailable in this environment.");
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtx();
  if (audioCtx.state === "suspended") {
    await audioCtx.resume();
  }

  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 64;
  analyser.smoothingTimeConstant = 0.65;

  const processor = audioCtx.createScriptProcessor(2048, 1, 1);
  const sinkGain = audioCtx.createGain();
  sinkGain.gain.value = 0;

  const chunks: Float32Array[] = [];
  const freqBins = new Uint8Array(analyser.frequencyBinCount);
  let rafId: number | null = null;
  let closed = false;
  const startedAt = performance.now();

  processor.onaudioprocess = (ev) => {
    if (closed) return;
    const ch0 = ev.inputBuffer.getChannelData(0);
    if (ch0 && ch0.length > 0) {
      chunks.push(new Float32Array(ch0));
    }
  };

  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(sinkGain);
  sinkGain.connect(audioCtx.destination);

  const pumpLevels = () => {
    if (closed) return;
    analyser.getByteFrequencyData(freqBins);
    const b0 = (freqBins[1] ?? 0) / 255;
    const b1 = (freqBins[3] ?? 0) / 255;
    const b2 = (freqBins[5] ?? 0) / 255;
    const b3 = (freqBins[8] ?? 0) / 255;
    onLevels([
      Math.max(0.14, Math.min(1, b0 * 1.45)),
      Math.max(0.14, Math.min(1, b1 * 1.45)),
      Math.max(0.14, Math.min(1, b2 * 1.45)),
      Math.max(0.14, Math.min(1, b3 * 1.45)),
    ]);
    rafId = requestAnimationFrame(pumpLevels);
  };
  rafId = requestAnimationFrame(pumpLevels);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    try {
      processor.disconnect();
      analyser.disconnect();
      source.disconnect();
      sinkGain.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore stop errors
      }
    }
    void audioCtx.close().catch(() => {});
  };

  return {
    stop: async () => {
      const sampleRate = audioCtx.sampleRate || 48_000;
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      cleanup();
      const pcm = downsampleFloat32(chunks, sampleRate, TARGET_SAMPLE_RATE);
      const wavBytes = encodePcm16WavBytes(pcm, TARGET_SAMPLE_RATE);
      return {
        wavBase64: uint8ToBase64(wavBytes),
        durationMs,
      };
    },
    cancel: () => {
      cleanup();
    },
  };
}

export function splitSpeechSentences(rawText: string, maxChunkChars = 260): string[] {
  const normalized = String(rawText || "")
    .replace(/```[\s\S]*?```/g, " Code snippet omitted. ")
    .replace(/\[([^\]]+)\]\((?:https?|file|vizzard):\/\/[^)]+\)/gi, "$1")
    .replace(/https?:\/\/([a-z0-9.-]+)\S*/gi, (_m, host: string) => host.replace(/^www\./i, ""))
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s*$/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*{1,3}|~{1,2})/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return [];

  const rawParts = normalized.split(/(?<=[.!?])\s+/).filter(Boolean);
  const chunks: string[] = [];
  let buf = "";
  for (const part of rawParts) {
    if (!buf) {
      buf = part;
    } else if (buf.length + 1 + part.length <= maxChunkChars) {
      buf += " " + part;
    } else {
      chunks.push(buf);
      buf = part;
    }
    if (chunks.length >= 8) break;
  }
  if (buf && chunks.length < 8) chunks.push(buf);
  return chunks.length > 0 ? chunks : [normalized.slice(0, maxChunkChars)];
}

class VoiceSpeechPlayer {
  private audioCtx: AudioContext | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeRaf: number | null = null;
  private playbackSeq = 0;
  private listeners = new Set<(speaking: boolean) => void>();
  private speaking = false;

  isSpeaking(): boolean {
    return this.speaking;
  }

  subscribe(listener: (speaking: boolean) => void): () => void {
    this.listeners.add(listener);
    listener(this.speaking);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setSpeakingState(next: boolean): void {
    if (this.speaking === next) return;
    this.speaking = next;
    if (!next) {
      companionRendererPool.setSpeechLevel(0, false);
    }
    for (const cb of this.listeners) {
      try {
        cb(next);
      } catch {
        // Ignore listener errors
      }
    }
  }

  stop(): void {
    this.playbackSeq++;
    if (this.activeRaf !== null) {
      cancelAnimationFrame(this.activeRaf);
      this.activeRaf = null;
    }
    if (this.activeSource) {
      try {
        this.activeSource.onended = null;
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // Ignore
      }
      this.activeSource = null;
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {
      // Ignore
    }
    companionRendererPool.setSpeechLevel(0, false);
    this.setSpeakingState(false);
  }

  async speak(text: string, opts?: { voice?: string; rate?: number }): Promise<void> {
    const clean = String(text || "").trim();
    if (!clean) return;
    this.stop();
    const mySeq = ++this.playbackSeq;
    const chunks = splitSpeechSentences(clean);
    if (chunks.length === 0) return;

    const synthChunk = async (chunkText: string) => {
      const result = (await window.vizzardAPI?.invoke("speech:synthesize", {
        text: chunkText,
        voice: opts?.voice,
        rate: opts?.rate,
      })) as { audioBase64?: string; mimeType?: string } | undefined;
      return result?.audioBase64 || null;
    };

    try {
      let currentPromise: Promise<string | null> | null = synthChunk(chunks[0]!);
      for (let i = 0; i < chunks.length; i++) {
        if (mySeq !== this.playbackSeq || !currentPromise) return;
        const audioB64 = await currentPromise;
        if (mySeq !== this.playbackSeq) return;
        if (!audioB64) {
          throw new Error("Empty synthesized audio chunk");
        }
        // Pre-fetch next sentence while current sentence speaks aloud so transitions stay gapless
        currentPromise = i + 1 < chunks.length ? synthChunk(chunks[i + 1]!) : null;
        await this.playEncodedAudioWithLipSync(audioB64, mySeq, i < chunks.length - 1);
      }
      if (mySeq === this.playbackSeq) {
        companionRendererPool.setSpeechLevel(0, false);
        this.setSpeakingState(false);
      }
      return;
    } catch {
      if (mySeq !== this.playbackSeq) return;
    }

    // Fallback to Chromium/OS Web Speech Synthesis if IPC synthesis unavailable
    await this.speakViaBrowserSynthesis(clean, mySeq, opts?.rate ?? 1.0);
  }

  private async playEncodedAudioWithLipSync(
    audioBase64: string,
    mySeq: number,
    keepSpeakingAfter = false,
  ): Promise<void> {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new AudioCtx();
    }
    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume();
    }
    if (mySeq !== this.playbackSeq) return;

    const rawBuf = base64ToArrayBuffer(audioBase64);
    const decoded = await this.audioCtx.decodeAudioData(rawBuf);
    if (mySeq !== this.playbackSeq) return;

    const src = this.audioCtx.createBufferSource();
    src.buffer = decoded;
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.55;

    src.connect(analyser);
    analyser.connect(this.audioCtx.destination);
    this.activeSource = src;
    this.setSpeakingState(true);

    const timeBuf = new Uint8Array(analyser.fftSize);
    const pump = () => {
      if (mySeq !== this.playbackSeq) return;
      analyser.getByteTimeDomainData(timeBuf);
      let sq = 0;
      for (let i = 0; i < timeBuf.length; i++) {
        const norm = (timeBuf[i]! - 128) / 128;
        sq += norm * norm;
      }
      const rms = Math.sqrt(sq / timeBuf.length);
      const level = Math.min(1, Math.max(0.24, rms * 4.8));
      companionRendererPool.setSpeechLevel(level, true);
      this.activeRaf = requestAnimationFrame(pump);
    };

    await new Promise<void>((resolve) => {
      src.onended = () => {
        if (this.activeRaf !== null) {
          cancelAnimationFrame(this.activeRaf);
          this.activeRaf = null;
        }
        this.activeSource = null;
        if (mySeq === this.playbackSeq && !keepSpeakingAfter) {
          companionRendererPool.setSpeechLevel(0, false);
          this.setSpeakingState(false);
        }
        resolve();
      };
      this.activeRaf = requestAnimationFrame(pump);
      src.start(0);
    });
  }

  private async speakViaBrowserSynthesis(text: string, mySeq: number, rate: number): Promise<void> {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const plain = text
      .replace(/```[\s\S]*?```/g, " Code snippet omitted. ")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/[*_`#>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 750);
    if (!plain) return;

    await new Promise<void>((resolve) => {
      const utter = new SpeechSynthesisUtterance(plain);
      const voices = window.speechSynthesis.getVoices?.() ?? [];
      const femaleFallback = voices.find((v) =>
        /zira|ava|aria|emma|jenny|sonia|samantha|female/i.test(v.name),
      );
      if (femaleFallback) utter.voice = femaleFallback;
      utter.rate = Math.min(1.6, Math.max(0.7, rate));
      let wordBoost = 0;
      const startTime = performance.now();

      const pumpCadence = () => {
        if (mySeq !== this.playbackSeq) return;
        const t = (performance.now() - startTime) / 1000;
        wordBoost *= 0.88;
        const syllable = 0.36 + 0.34 * Math.abs(Math.sin(t * 9.5)) + wordBoost;
        companionRendererPool.setSpeechLevel(Math.min(1, syllable), true);
        this.activeRaf = requestAnimationFrame(pumpCadence);
      };

      utter.onstart = () => {
        if (mySeq !== this.playbackSeq) return;
        this.setSpeakingState(true);
        this.activeRaf = requestAnimationFrame(pumpCadence);
      };
      utter.onboundary = () => {
        wordBoost = 0.35;
      };
      const done = () => {
        if (this.activeRaf !== null) {
          cancelAnimationFrame(this.activeRaf);
          this.activeRaf = null;
        }
        if (mySeq === this.playbackSeq) {
          companionRendererPool.setSpeechLevel(0, false);
          this.setSpeakingState(false);
        }
        resolve();
      };
      utter.onend = done;
      utter.onerror = done;
      window.speechSynthesis.speak(utter);
    });
  }
}

export const voiceSpeechPlayer = new VoiceSpeechPlayer();
