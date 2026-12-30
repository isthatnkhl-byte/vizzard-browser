import React, { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserSettings, ChatLoopState, SpeechReplyMode } from "../../shared/types";
import {
  startMicCapture,
  voiceSpeechPlayer,
  type MicCaptureHandle,
} from "../audio/voiceEngine";
import { IconMic, IconStopSquare, IconVolume2, IconVolumeX } from "./Icons";

interface UseVoiceConversationOpts {
  chat: ChatLoopState;
  settings: BrowserSettings;
  onUpdateSettings: (patch: Partial<BrowserSettings>) => void;
  onTranscribedText: (text: string, shouldAutoSend: boolean) => void;
}

export interface VoiceConversationState {
  recording: boolean;
  handsFreeLocked: boolean;
  transcribing: boolean;
  speaking: boolean;
  levels: [number, number, number, number];
  error: string | null;
  replyMode: SpeechReplyMode;
  clearError: () => void;
  handleMicPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => void;
  handleMicPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => void;
  handleMicPointerCancel: () => void;
  toggleMicDictation: () => void;
  cancelRecording: () => void;
  stopSpeaking: () => void;
  cycleReplyMode: () => void;
  notifyTextSubmit: () => void;
  speakReply: (text: string) => void;
}

export function useVoiceConversation({
  chat,
  settings,
  onUpdateSettings,
  onTranscribedText,
}: UseVoiceConversationOpts): VoiceConversationState {
  const voiceCfg = settings.voice ?? {
    replyMode: "voice_only" as SpeechReplyMode,
    voice: "auto",
    rate: 1.0,
    autoSend: true,
  };
  const replyMode: SpeechReplyMode = voiceCfg.replyMode ?? "voice_only";

  const [recording, setRecording] = useState(false);
  const [handsFreeLocked, setHandsFreeLocked] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [speaking, setSpeaking] = useState(() => voiceSpeechPlayer.isSpeaking());
  const [levels, setLevels] = useState<[number, number, number, number]>([0.2, 0.2, 0.2, 0.2]);
  const [error, setError] = useState<string | null>(null);

  const micHandleRef = useRef<MicCaptureHandle | null>(null);
  const pressStartAtRef = useRef<number>(0);
  const startingRef = useRef<boolean>(false);
  const lastTurnWasSpokenRef = useRef<boolean>(false);
  const spokenIdsRef = useRef<Set<string>>(new Set());
  const initialMessagesSeededRef = useRef<boolean>(false);
  const lastSessionIdRef = useRef<string>(chat.sessionId);

  useEffect(() => {
    return voiceSpeechPlayer.subscribe(setSpeaking);
  }, []);

  // Avoid speaking old historical messages on boot or session switch
  useEffect(() => {
    if (lastSessionIdRef.current !== chat.sessionId) {
      lastSessionIdRef.current = chat.sessionId;
      initialMessagesSeededRef.current = false;
      lastTurnWasSpokenRef.current = false;
      voiceSpeechPlayer.stop();
    }
    if (!initialMessagesSeededRef.current) {
      initialMessagesSeededRef.current = true;
      spokenIdsRef.current = new Set(chat.messages.map((m) => m.id));
    }
  }, [chat.sessionId, chat.messages]);

  // Speak instant cold-start ack bubbles right away (even while status === "running")
  // without consuming lastTurnWasSpokenRef so the final answer still speaks on completion.
  useEffect(() => {
    if (replyMode === "off") return;
    const ackMsg = [...chat.messages].reverse().find((m) => m.role === "assistant" && m.isAck && m.text?.trim());
    if (!ackMsg || spokenIdsRef.current.has(ackMsg.id)) return;
    const shouldSpeak =
      replyMode === "always" || (replyMode === "voice_only" && lastTurnWasSpokenRef.current);
    spokenIdsRef.current.add(ackMsg.id);
    if (!shouldSpeak) return;
    void voiceSpeechPlayer.speak(ackMsg.text, {
      voice: voiceCfg.voice,
      rate: voiceCfg.rate,
    });
  }, [chat.messages, replyMode, voiceCfg.rate, voiceCfg.voice]);

  // Speak completed assistant replies when Voice Reply is 'always' or on spoken turns in 'voice_only'
  useEffect(() => {
    if (replyMode === "off") return;
    if (chat.status === "running") return;

    const lastMsg = chat.messages[chat.messages.length - 1];
    if (!lastMsg || lastMsg.role !== "assistant" || lastMsg.streaming) return;
    if (!lastMsg.text?.trim()) return;
    if (spokenIdsRef.current.has(lastMsg.id)) return;

    const shouldSpeak =
      replyMode === "always" || (replyMode === "voice_only" && lastTurnWasSpokenRef.current);
    spokenIdsRef.current.add(lastMsg.id);
    if (!shouldSpeak) return;

    lastTurnWasSpokenRef.current = false;
    void voiceSpeechPlayer.speak(lastMsg.text, {
      voice: voiceCfg.voice,
      rate: voiceCfg.rate,
    });
  }, [chat.messages, chat.status, replyMode, voiceCfg.rate, voiceCfg.voice]);

  // Clean up capture if unmounted
  useEffect(() => {
    return () => {
      micHandleRef.current?.cancel();
      micHandleRef.current = null;
    };
  }, []);

  const beginCapture = useCallback(async () => {
    if (micHandleRef.current || startingRef.current || transcribing) return;
    startingRef.current = true;
    setError(null);
    voiceSpeechPlayer.stop(); // Natural barge-in when user starts speaking

    try {
      const handle = await startMicCapture((bars) => setLevels(bars));
      micHandleRef.current = handle;
      setRecording(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Microphone access denied.");
    } finally {
      startingRef.current = false;
    }
  }, [transcribing]);

  const finishCapture = useCallback(async () => {
    const handle = micHandleRef.current;
    if (!handle) {
      setRecording(false);
      setHandsFreeLocked(false);
      return;
    }
    micHandleRef.current = null;
    setRecording(false);
    setHandsFreeLocked(false);
    setLevels([0.2, 0.2, 0.2, 0.2]);

    try {
      const { wavBase64, durationMs } = await handle.stop();
      if (durationMs < 220) {
        return;
      }
      setTranscribing(true);
      const res = (await window.vizzardAPI?.invoke("speech:transcribe", {
        audioBase64: wavBase64,
        mimeType: "audio/wav",
        fileName: "speech.wav",
      })) as { text?: string } | undefined;

      const text = (res?.text || "").trim();
      if (!text) {
        setError("Didn't catch anything — try speaking closer to the mic.");
        return;
      }
      const autoSend = voiceCfg.autoSend !== false;
      if (autoSend) {
        lastTurnWasSpokenRef.current = true;
      }
      onTranscribedText(text, autoSend);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Speech transcription failed.");
    } finally {
      setTranscribing(false);
    }
  }, [onTranscribedText, voiceCfg.autoSend]);

  const cancelRecording = useCallback(() => {
    micHandleRef.current?.cancel();
    micHandleRef.current = null;
    setRecording(false);
    setHandsFreeLocked(false);
    setLevels([0.2, 0.2, 0.2, 0.2]);
  }, []);

  const handleMicPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 || transcribing) return;
      e.preventDefault();
      if (recording && handsFreeLocked) {
        void finishCapture();
        return;
      }
      pressStartAtRef.current = performance.now();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failures
      }
      void beginCapture();
    },
    [beginCapture, finishCapture, handsFreeLocked, recording, transcribing],
  );

  const handleMicPointerUp = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
      const heldMs = performance.now() - pressStartAtRef.current;
      // Short click (<260ms) locks hands-free dictation open until clicked again; longer hold sends on release (PTT)
      if (heldMs < 260 && (recording || startingRef.current) && !handsFreeLocked) {
        setHandsFreeLocked(true);
        return;
      }
      if (recording) {
        void finishCapture();
      }
    },
    [finishCapture, handsFreeLocked, recording],
  );

  const handleMicPointerCancel = useCallback(() => {
    if (recording && !handsFreeLocked) {
      void finishCapture();
    }
  }, [finishCapture, handsFreeLocked, recording]);

  const toggleMicDictation = useCallback(() => {
    if (transcribing) return;
    if (recording) {
      void finishCapture();
    } else {
      setHandsFreeLocked(true);
      void beginCapture();
    }
  }, [beginCapture, finishCapture, recording, transcribing]);

  const stopSpeaking = useCallback(() => {
    voiceSpeechPlayer.stop();
  }, []);

  const cycleReplyMode = useCallback(() => {
    if (speaking) {
      voiceSpeechPlayer.stop();
      return;
    }
    const order: SpeechReplyMode[] = ["voice_only", "always", "off"];
    const next = order[(order.indexOf(replyMode) + 1) % order.length] ?? "voice_only";
    onUpdateSettings({
      voice: {
        ...voiceCfg,
        replyMode: next,
      },
    });
  }, [onUpdateSettings, replyMode, speaking, voiceCfg]);

  const notifyTextSubmit = useCallback(() => {
    lastTurnWasSpokenRef.current = false;
  }, []);

  const speakReply = useCallback(
    (text: string) => {
      void voiceSpeechPlayer.speak(text, {
        voice: voiceCfg.voice,
        rate: voiceCfg.rate,
      });
    },
    [voiceCfg.rate, voiceCfg.voice],
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    recording,
    handsFreeLocked,
    transcribing,
    speaking,
    levels,
    error,
    replyMode,
    clearError,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
    toggleMicDictation,
    cancelRecording,
    stopSpeaking,
    cycleReplyMode,
    notifyTextSubmit,
    speakReply,
  };
}

interface VoiceMicButtonProps {
  voice: VoiceConversationState;
  compact?: boolean;
}

export const VoiceMicButton: React.FC<VoiceMicButtonProps> = ({ voice, compact = false }) => {
  const {
    recording,
    handsFreeLocked,
    transcribing,
    levels,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
    toggleMicDictation,
    cancelRecording,
  } = voice;

  const title = recording
    ? handsFreeLocked
      ? "Listening (click to stop & transcribe)"
      : "Release to transcribe & send (tap for hands-free)"
    : transcribing
      ? "Transcribing speech..."
      : "Hold to talk (or click for hands-free dictation)";

  return (
    <div className={`voice-mic-wrap ${recording ? "is-recording" : ""} ${transcribing ? "is-busy" : ""}`}>
      <button
        type="button"
        className={`voice-mic-btn ${compact ? "is-compact" : ""} ${recording ? "is-recording" : ""} ${transcribing ? "is-busy" : ""}`}
        title={title}
        aria-label={title}
        aria-pressed={recording}
        disabled={transcribing}
        onPointerDown={handleMicPointerDown}
        onPointerUp={handleMicPointerUp}
        onPointerCancel={handleMicPointerCancel}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleMicDictation();
          } else if (e.key === "Escape" && recording) {
            e.preventDefault();
            cancelRecording();
          }
        }}
      >
        <IconMic size={compact ? 13 : 14} />
        {recording ? (
          <span className="voice-eq-bars" aria-hidden="true">
            {levels.map((lv, idx) => (
              <span
                key={idx}
                className="voice-eq-bar"
                style={{ transform: `scaleY(${lv.toFixed(2)})` }}
              />
            ))}
          </span>
        ) : transcribing ? (
          <span className="voice-mic-label">Transcribing…</span>
        ) : null}
      </button>
      {recording && (
        <button
          type="button"
          className="voice-mic-cancel"
          title="Cancel recording"
          aria-label="Cancel voice recording"
          onClick={cancelRecording}
        >
          ×
        </button>
      )}
    </div>
  );
};

interface VoiceReplyToggleProps {
  voice: VoiceConversationState;
  compact?: boolean;
}

export const VoiceReplyToggle: React.FC<VoiceReplyToggleProps> = ({ voice, compact = false }) => {
  const { speaking, replyMode, cycleReplyMode } = voice;

  const label = speaking
    ? "Stop"
    : replyMode === "always"
      ? "Voice On"
      : replyMode === "voice_only"
        ? "Auto Voice"
        : "Muted";

  const title = speaking
    ? "Speaking — click to stop readout"
    : replyMode === "always"
      ? "Readout: Always speak replies (click to mute)"
      : replyMode === "voice_only"
        ? "Readout: Auto-speak replies to voice prompts (click for Always)"
        : "Readout: Muted (click for Auto-speak)";

  return (
    <button
      type="button"
      className={`voice-reply-btn ${compact ? "is-compact" : ""} ${speaking ? "is-speaking" : `mode-${replyMode}`}`}
      onClick={cycleReplyMode}
      title={title}
      aria-label={title}
    >
      {speaking ? (
        <>
          <IconStopSquare size={10} />
          <span className="voice-speak-waves" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          {!compact && <span>{label}</span>}
        </>
      ) : replyMode === "off" ? (
        <>
          <IconVolumeX size={compact ? 13 : 14} />
          {!compact && <span>{label}</span>}
        </>
      ) : (
        <>
          <IconVolume2 size={compact ? 13 : 14} />
          {!compact && <span>{label}</span>}
        </>
      )}
    </button>
  );
};
