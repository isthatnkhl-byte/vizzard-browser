import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BrowserHandoffInput, SavableLoginSummary } from "../../shared/browserHandoff";
import type { UserRequestView } from "../../shared/types";
import { IconBack, IconLock, IconReload, IconWinMaximize } from "./Icons";

const NAMED_KEYS = new Set([
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
const MOUSE_BUTTONS = ["left", "middle", "right"] as const;
const BATCH_BYTES = 64 * 1024;
const MAX_TEXT_PIECE = 2000;
const encoder = new TextEncoder();

interface BrowserHandoffProps {
  request: UserRequestView;
  paused?: boolean;
  onReturnToAi: (requestId: string) => Promise<{ handled: boolean; savableLogin?: SavableLoginSummary }>;
  onAbort: (requestId: string) => void;
  onSavableLogin?: (info: { requestId: string; host: string }) => void;
}

const IconMinimizeBox: React.FC<{ size?: number }> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="4 14 10 14 10 20" />
    <polyline points="20 10 14 10 14 4" />
    <line x1="14" y1="10" x2="21" y2="3" />
    <line x1="3" y1="21" x2="10" y2="14" />
  </svg>
);

export const BrowserHandoff: React.FC<BrowserHandoffProps> = ({
  request,
  paused = false,
  onReturnToAi,
  onAbort,
  onSavableLogin,
}) => {
  const api = window.vizzardAPI;
  const screenRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef<BrowserHandoffInput[]>([]);
  const sendingRef = useRef<Promise<void> | null>(null);
  const copyResolveRef = useRef<((text: string) => void) | null>(null);
  const lifetimeRef = useRef(new AbortController());
  const pressedRef = useRef<{ x: number; y: number; button: (typeof MOUSE_BUTTONS)[number] } | null>(null);
  const pasteTokenRef = useRef(0);
  const pasteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameLoadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewIdRef = useRef<string>(crypto.randomUUID());
  const pendingSeqRef = useRef<number>(0);

  const [attempt, setAttempt] = useState(0);
  const [live, setLive] = useState(false);
  const [shown, setShown] = useState(Boolean(request.screenshotDataUrl));
  const [frameSrc, setFrameSrc] = useState(request.screenshotDataUrl ?? "");
  const [origin, setOrigin] = useState<string | undefined>(request.origin);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [failures, setFailures] = useState(0);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState("");
  const [loadingNav, setLoadingNav] = useState<"back" | "reload" | null>(null);
  const [returning, setReturning] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const unavailable = failures >= 3;
  const isPayment = request.purpose === "payment";
  const returnBlocked = request.stage.kind === "user" && Boolean(request.stage.returnBlocked);
  const busy = returning || loadingNav !== null;

  function clearPasteFallback() {
    pasteTokenRef.current += 1;
    if (pasteTimerRef.current !== null) {
      clearTimeout(pasteTimerRef.current);
      pasteTimerRef.current = null;
    }
  }

  function stopInput(controller: AbortController = lifetimeRef.current) {
    clearPasteFallback();
    controller.abort();
    pendingRef.current.length = 0;
  }

  useEffect(() => {
    pendingSeqRef.current = 0;
    setLive(false);
    setShown(Boolean(request.screenshotDataUrl));
    setFrameSrc(request.screenshotDataUrl ?? "");
    setFailures(0);
    setLocked(false);
    if (lifetimeRef.current.signal.aborted) {
      lifetimeRef.current = new AbortController();
    }
    const ctrl = lifetimeRef.current;
    return () => stopInput(ctrl);
  }, [request.id]);

  // Subscribe to frame-acked Electron IPC frames for this requestId + viewId
  useEffect(() => {
    if (!api || unavailable || locked || paused || returnBlocked) return;
    const viewId = crypto.randomUUID();
    viewIdRef.current = viewId;
    let active = true;

    const clearFrameTimer = () => {
      if (frameLoadTimerRef.current !== null) {
        clearTimeout(frameLoadTimerRef.current);
        frameLoadTimerRef.current = null;
      }
    };

    const unsubscribe = api.subscribeState("handoff.frame", (pkt) => {
      if (!active || pkt.requestId !== request.id || pkt.viewId !== viewId) return;
      if (pkt.locked) {
        clearFrameTimer();
        setLocked(true);
        setLive(false);
        setError(pkt.error || "Private document active; observations paused.");
        return;
      }
      if (pkt.closed) {
        clearFrameTimer();
        setLive(false);
        return;
      }
      if (pkt.origin) setOrigin(pkt.origin);
      if (pkt.dataUrl) {
        pendingSeqRef.current = pkt.seq;
        clearFrameTimer();
        frameLoadTimerRef.current = setTimeout(() => {
          frameLoadTimerRef.current = null;
          if (!active) return;
          setLive(false);
          setFailures((v) => v + 1);
          setError("Browser frame timed out while decoding; reconnecting...");
        }, 10_000);
        setFrameSrc(pkt.dataUrl);
      }
    });

    void api
      .invoke("handoff:start", { requestId: request.id, viewId })
      .then((res) => {
        const out = res as { ok?: boolean; error?: string } | undefined;
        if (active && out && out.ok === false) {
          setError(out.error || "Unable to start handoff stream.");
          setFailures((v) => v + 1);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : "Could not start handoff stream.");
          setFailures((v) => v + 1);
        }
      });

    return () => {
      active = false;
      clearFrameTimer();
      unsubscribe();
      void api.invoke("handoff:stop", { requestId: request.id, viewId }).catch(() => {});
    };
  }, [api, request.id, attempt, unavailable, locked, paused, returnBlocked]);

  // Connect stall watchdog (15s) and automatic exponential-free 1s retry (up to 3 attempts)
  useEffect(() => {
    if (!api || live || locked || unavailable || paused || returnBlocked) return;
    const stallTimer = setTimeout(() => {
      setError((prev) => prev || "Live browser canvas stalled while connecting.");
      setFailures((v) => v + 1);
    }, 15_000);
    return () => clearTimeout(stallTimer);
  }, [api, live, locked, unavailable, paused, returnBlocked, attempt]);

  useEffect(() => {
    if (!api || failures <= 0 || unavailable || locked || paused || returnBlocked) return;
    const retryTimer = setTimeout(() => {
      setAttempt((v) => v + 1);
    }, 1_000);
    return () => clearTimeout(retryTimer);
  }, [api, failures, unavailable, locked, paused, returnBlocked]);

  function flush(): Promise<void> {
    const signal = lifetimeRef.current.signal;
    sendingRef.current ??= (async () => {
      while (pendingRef.current.length && !signal.aborted && api) {
        const batch: BrowserHandoffInput[] = [];
        let bytes = 0;
        for (const item of pendingRef.current) {
          const size = encoder.encode(JSON.stringify(item)).length;
          if (
            batch.length > 0 &&
            (bytes + size > BATCH_BYTES || item.type === "copy" || batch[batch.length - 1]?.type === "copy")
          ) {
            break;
          }
          batch.push(item);
          bytes += size;
        }
        pendingRef.current.splice(0, batch.length);
        try {
          const res = (await api.invoke("handoff:input", {
            requestId: request.id,
            inputs: batch,
          })) as { ok?: boolean; copiedText?: string } | undefined;
          if (signal.aborted) return;
          if (batch.some((i) => i.type !== "mouse" || i.event !== "move")) {
            setError("");
          }
          if (typeof res?.copiedText === "string" && res.copiedText.length > 0) {
            if (copyResolveRef.current) {
              const resolver = copyResolveRef.current;
              copyResolveRef.current = null;
              resolver(res.copiedText);
            } else {
              void navigator.clipboard?.writeText(res.copiedText).catch(() => {});
            }
          } else if (copyResolveRef.current && batch.some((i) => i.type === "copy")) {
            const resolver = copyResolveRef.current;
            copyResolveRef.current = null;
            resolver("");
          }
        } catch (err) {
          if (signal.aborted) return;
          setError(err instanceof Error ? err.message : "Input could not be forwarded.");
          setLive(false);
          pendingRef.current.length = 0;
          setAttempt((v) => v + 1);
          throw err;
        }
      }
    })().finally(() => {
      sendingRef.current = null;
      if (pendingRef.current.length && !signal.aborted) {
        void flush().catch(() => {});
      }
    });
    return sendingRef.current;
  }

  function queueInput(input: BrowserHandoffInput) {
    if (!live || returning || loadingNav !== null) return;
    const queued = pendingRef.current;
    const last = queued[queued.length - 1];
    if (
      last?.type === "mouse" &&
      last.event === "move" &&
      input.type === "mouse" &&
      input.event === "move"
    ) {
      queued[queued.length - 1] = input;
    } else if (last?.type === "wheel" && input.type === "wheel") {
      queued[queued.length - 1] = {
        type: "wheel",
        deltaX: last.deltaX + input.deltaX,
        deltaY: last.deltaY + input.deltaY,
      };
    } else if (
      last?.type === "text" &&
      input.type === "text" &&
      last.text.length + input.text.length <= MAX_TEXT_PIECE
    ) {
      queued[queued.length - 1] = { type: "text", text: last.text + input.text };
    } else {
      queued.push(input);
    }
    void flush().catch(() => {});
  }

  function normalizedPoint(event: React.MouseEvent<HTMLImageElement>) {
    const el = event.currentTarget;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height || !naturalSize.width || !naturalSize.height) return null;
    const scale = Math.min(box.width / naturalSize.width, box.height / naturalSize.height);
    const w = naturalSize.width * scale;
    const h = naturalSize.height * scale;
    const x = (event.clientX - box.left - (box.width - w) / 2) / w;
    const y = (event.clientY - box.top - (box.height - h) / 2) / h;
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
  }

  function handleMouse(event: React.MouseEvent<HTMLImageElement>, kind: "move" | "down" | "up") {
    const pt = normalizedPoint(event);
    const btn = MOUSE_BUTTONS[event.button];
    if (kind !== "move" && !btn) return event.preventDefault();
    if (!pt) return;
    if (kind === "down") {
      screenRef.current?.focus();
      pressedRef.current = { ...pt, button: btn };
    }
    if (kind === "up") pressedRef.current = null;
    queueInput({ type: "mouse", event: kind, ...pt, ...(kind === "move" ? {} : { button: btn }) });
  }

  function releaseHeldMouse() {
    const held = pressedRef.current;
    pressedRef.current = null;
    if (held) {
      queueInput({ type: "mouse", event: "up", x: held.x, y: held.y, button: held.button });
    }
  }

  function pasteText(raw: string) {
    const clean = raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    for (const chunk of clean.match(/[\s\S]{1,2000}/gu) ?? []) {
      queueInput({ type: "text", text: chunk });
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    const mac = /Mac|iPhone|iPad/.test(window.navigator.platform);
    if (
      event.key.length === 1 &&
      !event.metaKey &&
      (event.getModifierState("AltGraph") || (!event.ctrlKey && (!event.altKey || mac)))
    ) {
      event.preventDefault();
      queueInput({ type: "text", text: event.key });
      return;
    }
    if (event.altKey) return;
    const letter = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      const primary = mac ? event.metaKey : event.ctrlKey;
      if (!primary || !/^[a-z0-9]$/.test(letter)) return;
      if (letter === "v") {
        if (typeof navigator.clipboard?.readText === "function") {
          clearPasteFallback();
          const token = pasteTokenRef.current;
          pasteTimerRef.current = setTimeout(() => {
            pasteTimerRef.current = null;
            if (pasteTokenRef.current !== token || lifetimeRef.current.signal.aborted) return;
            void navigator.clipboard
              .readText()
              .then((txt) => {
                if (txt && pasteTokenRef.current === token && !lifetimeRef.current.signal.aborted) {
                  pasteText(txt);
                }
              })
              .catch(() => {});
          }, 0);
        }
        return;
      }
      event.preventDefault();
      if (letter === "c" && !event.shiftKey) {
        // Bind ClipboardItem synchronously inside the user gesture so Chromium preserves clipboard write activation across IPC.
        if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
          const textPromise = new Promise<string>((resolve) => {
            copyResolveRef.current = resolve;
            setTimeout(() => {
              if (copyResolveRef.current === resolve) {
                copyResolveRef.current = null;
                resolve("");
              }
            }, 3_000);
          });
          void navigator.clipboard
            .write([
              new ClipboardItem({
                "text/plain": textPromise.then((txt) => new Blob([txt], { type: "text/plain" })),
              }),
            ])
            .catch(() => {});
        }
        queueInput({ type: "copy" });
        return;
      }
      queueInput({ type: "key", key: `Control+${event.shiftKey ? "Shift+" : ""}${letter}` });
      return;
    }
    if (NAMED_KEYS.has(event.key)) {
      event.preventDefault();
      queueInput({ type: "key", key: `${event.shiftKey ? "Shift+" : ""}${event.key}` });
    }
  }

  function handlePaste(event: React.ClipboardEvent<HTMLDivElement>) {
    clearPasteFallback();
    event.preventDefault();
    const txt = event.clipboardData?.getData("text/plain");
    if (txt) pasteText(txt);
  }

  async function navigateAction(action: "back" | "reload") {
    if (!api || busy || isPayment || paused) return;
    setLoadingNav(action);
    try {
      await flush();
      await api.invoke("handoff:navigate", { requestId: request.id, action });
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Navigation failed.");
    } finally {
      setLoadingNav(null);
    }
  }

  async function handleDone() {
    if (busy) return;
    setReturning(true);
    try {
      await flush();
      const res = await onReturnToAi(request.id);
      if (res?.savableLogin?.host) {
        onSavableLogin?.({ requestId: request.id, host: res.savableLogin.host });
      }
      if (res?.handled) {
        stopInput();
      } else {
        setError("Could not safely clear private fields yet. Finish or clear the form in the main tab before handing control back.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not hand control back.");
    } finally {
      setReturning(false);
    }
  }

  useEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      queueInput({
        type: "wheel",
        deltaX: Math.round(event.deltaX * scale),
        deltaY: Math.round(event.deltaY * scale),
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [live, returning, loadingNav]);

  // Global paste listener when the canvas container has focus (for browsers that target document on Cmd/Ctrl+V)
  useEffect(() => {
    const onGlobalPaste = (event: ClipboardEvent) => {
      if (document.activeElement !== screenRef.current) return;
      if (event.target === screenRef.current) return;
      clearPasteFallback();
      event.preventDefault();
      const txt = event.clipboardData?.getData("text/plain");
      if (txt) pasteText(txt);
    };
    document.addEventListener("paste", onGlobalPaste);
    return () => document.removeEventListener("paste", onGlobalPaste);
  }, [live, returning, loadingNav]);

  // Collapse expanded modal portal cleanly on Escape
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  // Auto-scroll inline handoff container into view cleanly on initial connect or resize
  useEffect(() => {
    const el = screenRef.current;
    if (!el || expanded || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, live]);

  let hostLabel = "Browser";
  try {
    if (origin) hostLabel = new URL(origin).host || origin;
  } catch {
    if (origin) hostLabel = origin;
  }

  const statusText = locked
    ? "Locked (Private)"
    : returnBlocked
      ? "Return blocked"
      : paused
        ? "Paused"
        : returning
          ? "Returning control..."
          : unavailable
            ? "Disconnected"
            : live
              ? "Interactive Control"
              : failures > 0
                ? "Reconnecting..."
                : "Connecting view...";

  const panel = (
    <div className={`browser-handoff${expanded ? " browser-handoff-expanded" : ""}`}>
      <div className="browser-handoff-header">
        <span className="browser-handoff-origin">
          {origin?.startsWith("https:") && <IconLock size={12} />}
          <span>{hostLabel}</span>
        </span>
        <span className="browser-handoff-status">{statusText}</span>
        <button
          type="button"
          className="icon-btn"
          title={expanded ? "Shrink browser handoff" : "Expand browser handoff"}
          onClick={() => setExpanded((v) => !v)}
          disabled={busy}
        >
          {expanded ? <IconMinimizeBox size={12} /> : <IconWinMaximize size={11} />}
        </button>
      </div>

      <div
        ref={screenRef}
        className="browser-handoff-screen"
        tabIndex={0}
        role="application"
        aria-label="Interactive browser handoff canvas"
        aria-disabled={!live || busy || locked}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      >
        {(!unavailable || returnBlocked) && !locked && frameSrc && (
          <img
            src={frameSrc}
            alt="Live browser handoff view"
            draggable={false}
            hidden={!shown}
            onLoad={(event) => {
              const isStreamedFrame = pendingSeqRef.current > 0;
              setShown(true);
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) {
                setNaturalSize((prev) =>
                  prev.width === naturalWidth && prev.height === naturalHeight
                    ? prev
                    : { width: naturalWidth, height: naturalHeight },
                );
              }
              if (isStreamedFrame) {
                if (frameLoadTimerRef.current !== null) {
                  clearTimeout(frameLoadTimerRef.current);
                  frameLoadTimerRef.current = null;
                }
                setLive(true);
                setFailures(0);
                if (api) {
                  void api
                    .invoke("handoff:frame-ack", {
                      requestId: request.id,
                      viewId: viewIdRef.current,
                      seq: pendingSeqRef.current,
                    })
                    .catch(() => {});
                }
              }
            }}
            onMouseMove={(e) => handleMouse(e, "move")}
            onMouseDown={(e) => handleMouse(e, "down")}
            onMouseUp={(e) => handleMouse(e, "up")}
            onMouseLeave={releaseHeldMouse}
            onContextMenu={(e) => e.preventDefault()}
          />
        )}
        {unavailable && !locked && (
          <div className="browser-handoff-empty">
            <div>Live canvas could not connect. Use the main tab directly or reconnect.</div>
            <button
              type="button"
              className="pill-btn"
              onClick={() => {
                setFailures(0);
                setError("");
                setAttempt((v) => v + 1);
              }}
            >
              Reconnect Canvas
            </button>
          </div>
        )}
      </div>

      {(error || returnBlocked) && (
        <div className="browser-handoff-error" role="alert">
          {error || "Private fields could not be scrubbed automatically. Keep this page open, clear sensitive inputs, and retry."}
        </div>
      )}

      <div className="browser-handoff-bar">
        <div style={{ display: "flex", gap: 4 }}>
          <button
            type="button"
            className="icon-btn"
            title={isPayment ? "Back disabled during payment" : "Back"}
            disabled={busy || isPayment || paused}
            onClick={() => void navigateAction("back")}
          >
            <IconBack size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={isPayment ? "Reload disabled during payment" : "Reload"}
            disabled={busy || isPayment || paused}
            onClick={() => void navigateAction("reload")}
          >
            <IconReload size={13} />
          </button>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className="pill-btn primary"
            disabled={busy}
            onClick={() => void handleDone()}
          >
            {returning ? "Returning..." : "Hand Back to AI"}
          </button>
          <button
            type="button"
            className="pill-btn"
            disabled={busy}
            onClick={() => onAbort(request.id)}
          >
            Abort
          </button>
        </div>
      </div>
    </div>
  );

  if (!expanded) return panel;
  return (
    <>
      <div className="browser-handoff-placeholder">
        <span>Browser handoff open in expanded overlay.</span>
      </div>
      {createPortal(
        <>
          <div className="browser-handoff-overlay" onClick={() => setExpanded(false)} />
          {panel}
        </>,
        document.body,
      )}
    </>
  );
};
