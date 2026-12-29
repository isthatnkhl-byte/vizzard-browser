import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { MarkdownRichView } from "./MarkdownRichView";
import {
  detectAndKnockoutPaperBackground,
  eraseMarksWithBrush,
  eraseMarksWithRect,
  pointsToSmoothSvgPath,
  type NormPoint,
  type StudioMarkItem,
} from "./studioGeometry";
import "./DocumentStudio.css";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type AnnotationTool = "select" | "highlight" | "pen" | "underline" | "rect" | "note" | "eraser";
export type StudioMark = StudioMarkItem;

interface StudioPdfPayload {
  source: string;
  fileName: string;
  ext: string;
  kind: "pdf";
  sizeBytes: number;
  pdfBytes?: Uint8Array;
  pdfBase64?: string;
}

interface StudioSavedState {
  source: string;
  fileName: string;
  kind: string;
  lastOpenedAt: number;
  bookmarkedPages: number[];
  notes: string;
  marks: StudioMark[];
}

interface DocumentStudioProps {
  url: string;
  onNavigate: (targetUrl: string) => void;
}

const COLORS = [
  { id: "amber", hex: "#f59e0b", label: "Amber" },
  { id: "cyan", hex: "#06b6d4", label: "Cyan" },
  { id: "emerald", hex: "#10b981", label: "Emerald" },
  { id: "rose", hex: "#f43f5e", label: "Rose" },
  { id: "violet", hex: "#8b5cf6", label: "Violet" },
  { id: "ink", hex: "#111827", label: "Ink" },
];

function extractFileParam(url: string): string {
  const qIdx = url.indexOf("?");
  if (qIdx === -1) return "";
  const params = new URLSearchParams(url.slice(qIdx + 1));
  return params.get("file")?.trim() ?? "";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toUint8ArrayCopy(data: Uint8Array | ArrayBuffer | undefined, b64?: string): Uint8Array | null {
  if (data instanceof Uint8Array && data.byteLength > 0) {
    return new Uint8Array(data);
  }
  if (data && typeof (data as ArrayBuffer).byteLength === "number") {
    return new Uint8Array(data as ArrayBuffer);
  }
  if (b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return null;
}

function computeOfflineSummary(text: string): {
  wordCount: number;
  readingMinutes: number;
  keySentences: string[];
} {
  const cleaned = (text || "").trim();
  if (!cleaned) {
    return { wordCount: 0, readingMinutes: 0, keySentences: [] };
  }
  const words = cleaned.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const readingMinutes = Math.max(1, Math.round(wordCount / 220));

  const sentences = cleaned
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 40 && s.length <= 280);

  const freq = new Map<string, number>();
  for (const w of words) {
    const low = w.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (low.length >= 4) freq.set(low, (freq.get(low) ?? 0) + 1);
  }

  const scored = sentences.map((s, idx) => {
    const tokens = s.toLowerCase().split(/\s+/);
    let score = 0;
    for (const t of tokens) {
      score += freq.get(t.replace(/[^a-z0-9]/g, "")) ?? 0;
    }
    return { s, idx, score: score / Math.max(6, tokens.length) };
  });

  const top = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.s);

  return { wordCount, readingMinutes, keySentences: top };
}

interface AnnotationOverlayProps {
  page: number;
  tool: AnnotationTool;
  color: string;
  strokeWidth: number;
  marks: StudioMark[];
  onAddMark: (mark: StudioMark) => void;
  onEraseMark: (id: string) => void;
  onEraseBrush: (page: number, brushPoints: NormPoint[], radiusNorm: number) => void;
  onEraseRect: (page: number, rect: { x: number; y: number; w: number; h: number }) => void;
  onUpdateNoteText: (id: string, text: string) => void;
  children?: React.ReactNode;
}

const AnnotationOverlay: React.FC<AnnotationOverlayProps> = ({
  page,
  tool,
  color,
  strokeWidth,
  marks,
  onAddMark,
  onEraseMark,
  onEraseBrush,
  onEraseRect,
  onUpdateNoteText,
  children,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [draftPoints, setDraftPoints] = useState<NormPoint[]>([]);
  const [draftRect, setDraftRect] = useState<{ startX: number; startY: number; x: number; y: number; w: number; h: number } | null>(null);
  const [eraserCursor, setEraserCursor] = useState<NormPoint | null>(null);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);

  const pageMarks = useMemo(() => marks.filter((m) => m.page === page), [marks, page]);
  const isFreehandTool = tool === "pen" || tool === "highlight";
  const eraserStrokeSvg = Math.max(22, strokeWidth * 7);
  const eraserRadiusNorm = eraserStrokeSvg / 2000;

  const toNorm = (clientX: number, clientY: number) => {
    const el = svgRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))),
      y: Math.max(0, Math.min(1, (clientY - r.top) / Math.max(1, r.height))),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (tool === "select") return;
    const pt = toNorm(e.clientX, e.clientY);
    if (tool === "note") {
      const id = `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      onAddMark({
        id,
        page,
        tool: "note",
        color,
        strokeWidth,
        rect: { x: pt.x, y: pt.y, w: 0, h: 0 },
        text: "",
        createdAt: Date.now(),
      });
      setOpenNoteId(id);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool === "eraser") {
      setEraserCursor(pt);
      if (e.shiftKey) {
        setDraftRect({ startX: pt.x, startY: pt.y, x: pt.x, y: pt.y, w: 0, h: 0 });
      } else {
        setDraftPoints([pt]);
      }
      return;
    }
    if (isFreehandTool) {
      setDraftPoints([pt]);
    } else {
      setDraftRect({ startX: pt.x, startY: pt.y, x: pt.x, y: pt.y, w: 0, h: 0 });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const pt = toNorm(e.clientX, e.clientY);
    if (tool === "eraser") {
      setEraserCursor(pt);
      if (draftRect) {
        setDraftRect({
          startX: draftRect.startX,
          startY: draftRect.startY,
          x: Math.min(draftRect.startX, pt.x),
          y: Math.min(draftRect.startY, pt.y),
          w: Math.abs(pt.x - draftRect.startX),
          h: Math.abs(pt.y - draftRect.startY),
        });
      } else if (draftPoints.length > 0) {
        setDraftPoints((prev) => [...prev, pt]);
      }
      return;
    }
    if (isFreehandTool && draftPoints.length > 0) {
      if (e.shiftKey) {
        const start = draftPoints[0];
        const dx = Math.abs(pt.x - start.x);
        const dy = Math.abs(pt.y - start.y);
        const snapped = dx >= dy ? { x: pt.x, y: start.y } : { x: start.x, y: pt.y };
        setDraftPoints([start, snapped]);
      } else {
        setDraftPoints((prev) => [...prev, pt]);
      }
    } else if (draftRect) {
      setDraftRect({
        startX: draftRect.startX,
        startY: draftRect.startY,
        x: Math.min(draftRect.startX, pt.x),
        y: Math.min(draftRect.startY, pt.y),
        w: Math.abs(pt.x - draftRect.startX),
        h: Math.abs(pt.y - draftRect.startY),
      });
    }
  };

  const handlePointerUp = () => {
    if (tool === "eraser") {
      if (draftRect && (draftRect.w > 0.004 || draftRect.h > 0.004)) {
        onEraseRect(page, { x: draftRect.x, y: draftRect.y, w: draftRect.w, h: draftRect.h });
      } else if (draftPoints.length > 0) {
        onEraseBrush(page, draftPoints, eraserRadiusNorm);
      }
      setDraftPoints([]);
      setDraftRect(null);
      return;
    }
    if (isFreehandTool && draftPoints.length > 0) {
      const activeTool = tool === "highlight" ? "highlight" : "pen";
      onAddMark({
        id: `${activeTool}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        page,
        tool: activeTool,
        color,
        strokeWidth,
        points:
          draftPoints.length === 1
            ? [draftPoints[0], { x: draftPoints[0].x + 0.002, y: draftPoints[0].y }]
            : draftPoints,
        createdAt: Date.now(),
      });
    } else if (draftRect && (draftRect.w > 0.006 || draftRect.h > 0.006)) {
      const activeTool = tool === "underline" || tool === "rect" ? tool : "rect";
      onAddMark({
        id: `${activeTool}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        page,
        tool: activeTool,
        color,
        strokeWidth,
        rect: { x: draftRect.x, y: draftRect.y, w: draftRect.w, h: draftRect.h },
        createdAt: Date.now(),
      });
    }
    setDraftPoints([]);
    setDraftRect(null);
  };

  const activeNote = pageMarks.find((m) => m.tool === "note" && m.id === openNoteId);
  const highlightMarks = pageMarks.filter((m) => m.tool === "highlight");

  return (
    <>
      <svg className="doc-studio-highlight-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none">
        {highlightMarks.map((m) => {
          if (m.points && m.points.length > 0) {
            return (
              <path
                key={m.id}
                d={pointsToSmoothSvgPath(m.points)}
                fill="none"
                stroke={m.color}
                strokeWidth={Math.max(16, m.strokeWidth * 6)}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeOpacity={0.48}
              />
            );
          }
          if (m.rect) {
            return (
              <rect
                key={m.id}
                x={m.rect.x * 1000}
                y={m.rect.y * 1000}
                width={m.rect.w * 1000}
                height={Math.max(14, m.rect.h * 1000)}
                fill={m.color}
                fillOpacity={0.45}
                rx={4}
              />
            );
          }
          return null;
        })}
        {tool === "highlight" && draftPoints.length > 0 && (
          <path
            d={pointsToSmoothSvgPath(draftPoints)}
            fill="none"
            stroke={color}
            strokeWidth={Math.max(16, strokeWidth * 6)}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity={0.48}
          />
        )}
      </svg>

      {children && <div className="doc-studio-content-layer">{children}</div>}

      <svg
        ref={svgRef}
        className="doc-studio-annot-svg"
        viewBox="0 0 1000 1000"
        preserveAspectRatio="none"
        style={{
          pointerEvents: tool === "select" ? "none" : "auto",
          cursor: tool === "eraser" ? "none" : tool === "select" ? "default" : "crosshair",
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => {
          if (tool === "eraser") setEraserCursor(null);
        }}
      >
        {pageMarks.map((m) => {
          if (m.tool === "highlight" || m.tool === "note") return null;
          if (m.tool === "pen" && m.points && m.points.length > 0) {
            return (
              <path
                key={m.id}
                d={pointsToSmoothSvgPath(m.points)}
                fill="none"
                stroke={m.color}
                strokeWidth={m.strokeWidth * 1.4}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            );
          }
          if (m.rect && m.tool === "underline") {
            const y = (m.rect.y + m.rect.h) * 1000;
            return (
              <line
                key={m.id}
                x1={m.rect.x * 1000}
                y1={y}
                x2={(m.rect.x + m.rect.w) * 1000}
                y2={y}
                stroke={m.color}
                strokeWidth={Math.max(3, m.strokeWidth * 1.5)}
                strokeLinecap="round"
              />
            );
          }
          if (m.rect && m.tool === "rect") {
            return (
              <rect
                key={m.id}
                x={m.rect.x * 1000}
                y={m.rect.y * 1000}
                width={m.rect.w * 1000}
                height={m.rect.h * 1000}
                fill={m.color}
                fillOpacity={0.08}
                stroke={m.color}
                strokeWidth={Math.max(2, m.strokeWidth)}
                rx={4}
              />
            );
          }
          return null;
        })}
        {tool === "pen" && draftPoints.length > 0 && (
          <path
            d={pointsToSmoothSvgPath(draftPoints)}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth * 1.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {tool !== "eraser" && draftRect && (
          <rect
            x={draftRect.x * 1000}
            y={draftRect.y * 1000}
            width={draftRect.w * 1000}
            height={draftRect.h * 1000}
            fill={color}
            fillOpacity={0.08}
            stroke={color}
            strokeWidth={2}
          />
        )}
        {tool === "eraser" && draftPoints.length > 0 && (
          <g>
            <path
              d={pointsToSmoothSvgPath(draftPoints)}
              fill="none"
              stroke="#ef4444"
              strokeWidth={eraserStrokeSvg}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeOpacity={0.34}
            />
            <path
              d={pointsToSmoothSvgPath(draftPoints)}
              fill="none"
              stroke="#ef4444"
              strokeWidth={2}
              strokeDasharray="6 4"
              strokeLinecap="round"
              strokeOpacity={0.85}
            />
          </g>
        )}
        {tool === "eraser" && draftRect && (
          <rect
            x={draftRect.x * 1000}
            y={draftRect.y * 1000}
            width={draftRect.w * 1000}
            height={draftRect.h * 1000}
            fill="#ef4444"
            fillOpacity={0.22}
            stroke="#ef4444"
            strokeWidth={2.5}
            strokeDasharray="6 4"
            rx={4}
          />
        )}
        {tool === "eraser" && eraserCursor && !draftRect && (
          <circle
            cx={eraserCursor.x * 1000}
            cy={eraserCursor.y * 1000}
            r={eraserStrokeSvg / 2}
            fill="#ef4444"
            fillOpacity={draftPoints.length > 0 ? 0.28 : 0.12}
            stroke="#ef4444"
            strokeWidth={2}
          />
        )}
      </svg>

      {pageMarks
        .filter((m) => m.tool === "note" && m.rect)
        .map((note, idx) => (
          <button
            key={note.id}
            type="button"
            className="doc-studio-note-pin"
            style={{
              left: `${(note.rect?.x ?? 0.1) * 100}%`,
              top: `${(note.rect?.y ?? 0.1) * 100}%`,
              background: note.color,
            }}
            title={note.text || "Open annotation note"}
            onClick={(e) => {
              e.stopPropagation();
              if (tool !== "eraser") {
                setOpenNoteId((prev) => (prev === note.id ? null : note.id));
              }
            }}
          >
            {idx + 1}
          </button>
        ))}

      {activeNote && activeNote.rect && (
        <div
          className="doc-studio-note-popover"
          style={{
            left: `min(calc(100% - 264px), ${activeNote.rect.x * 100}%)`,
            top: `min(calc(100% - 170px), ${activeNote.rect.y * 100 + 3}%)`,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="row-between" style={{ fontSize: 12, fontWeight: 600 }}>
            <span>Sticky Note · P{page}</span>
            <button
              type="button"
              className="doc-studio-tool-btn active"
              style={{ height: 22, padding: "0 8px", fontSize: 11 }}
              onClick={() => setOpenNoteId(null)}
            >
              Done
            </button>
          </div>
          <textarea
            className="doc-studio-note-textarea"
            rows={3}
            placeholder="Write annotation note..."
            value={activeNote.text ?? ""}
            onChange={(e) => onUpdateNoteText(activeNote.id, e.target.value)}
          />
          <button
            type="button"
            className="doc-studio-tool-btn"
            style={{
              alignSelf: "flex-end",
              height: 24,
              padding: "0 10px",
              fontSize: 11,
              color: "#ef4444",
              borderColor: "rgba(239, 68, 68, 0.35)",
            }}
            onClick={() => {
              onEraseMark(activeNote.id);
              setOpenNoteId(null);
            }}
          >
            Delete Pin
          </button>
        </div>
      )}
    </>
  );
};

type PaperTint = "crisp" | "sepia" | "dark";

const PAPER_TINT_FILTER: Record<PaperTint, string> = {
  crisp: "contrast(1.07)",
  sepia: "sepia(0.28) contrast(1.05) brightness(0.98)",
  dark: "invert(0.92) hue-rotate(180deg) contrast(1.06)",
};

const PdfPageCanvas: React.FC<{
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
  paperTint: PaperTint;
  onDetectedBg?: (pageNumber: number, bgCss: string) => void;
}> = ({ pdfDoc, pageNumber, zoom, paperTint, onDetectedBg }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 720, h: 960 });
  const [nearViewport, setNearViewport] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setNearViewport(Boolean(entry?.isIntersecting)),
      { rootMargin: "1200px 0px" },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    const canvas = canvasRef.current;
    if (!nearViewport) {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      return;
    }
    void (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1.25 * zoom });
        setDims({ w: Math.round(baseViewport.width), h: Math.round(baseViewport.height) });
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const viewport = page.getViewport({ scale: 1.25 * zoom * dpr });
        const targetCanvas = canvasRef.current;
        if (!targetCanvas) return;
        const ctx = targetCanvas.getContext("2d");
        if (!ctx) return;
        targetCanvas.width = Math.round(viewport.width);
        targetCanvas.height = Math.round(viewport.height);
        targetCanvas.style.width = `${Math.round(baseViewport.width)}px`;
        targetCanvas.style.height = `${Math.round(baseViewport.height)}px`;
        ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas: targetCanvas,
          background: "rgba(0,0,0,0)",
        });
        await renderTask.promise;
        if (cancelled) return;
        try {
          const img = ctx.getImageData(0, 0, targetCanvas.width, targetCanvas.height);
          const bgCss = detectAndKnockoutPaperBackground(img.data, targetCanvas.width, targetCanvas.height);
          ctx.putImageData(img, 0, 0);
          if (bgCss && onDetectedBg) onDetectedBg(pageNumber, bgCss);
        } catch {
          // Safe fallback if canvas pixels cannot be read
        }
      } catch {
        // Individual page render failure shouldn't crash viewer
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, pageNumber, zoom, nearViewport, onDetectedBg]);

  return (
    <div ref={hostRef} style={{ width: dims.w, height: dims.h }}>
      <canvas
        ref={canvasRef}
        style={{
          display: "block",
          width: dims.w,
          height: dims.h,
          filter: PAPER_TINT_FILTER[paperTint],
          transition: "filter 0.2s ease",
        }}
      />
    </div>
  );
};

export const DocumentStudio: React.FC<DocumentStudioProps> = ({ url, onNavigate }) => {
  const api = typeof window !== "undefined" ? window.vizzardAPI : undefined;
  const sourceParam = useMemo(() => extractFileParam(url), [url]);

  const [doc, setDoc] = useState<StudioPdfPayload | null>(null);
  const [rawPdfBytes, setRawPdfBytes] = useState<Uint8Array | null>(null);
  const [nativePdfUrl, setNativePdfUrl] = useState<string>("");
  const [useNativeViewer, setUseNativeViewer] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [passwordNeeded, setPasswordNeeded] = useState<boolean>(false);
  const [passwordDraft, setPasswordDraft] = useState<string>("");
  const [passwordError, setPasswordError] = useState<string>("");
  const [recentDocs, setRecentDocs] = useState<StudioSavedState[]>([]);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfPageTexts, setPdfPageTexts] = useState<string[]>([]);
  const [pdfNumPages, setPdfNumPages] = useState<number>(0);
  const [pageBgColors, setPageBgColors] = useState<Record<number, string>>({});

  const [activePage, setActivePage] = useState<number>(1);
  const [zoom, setZoom] = useState<number>(1);
  const [tool, setTool] = useState<AnnotationTool>("select");
  const [color, setColor] = useState<string>("#f59e0b");
  const [strokeWidth, setStrokeWidth] = useState<number>(3);
  const [paperTint, setPaperTint] = useState<PaperTint>("crisp");
  const [singlePageMode, setSinglePageMode] = useState<boolean>(false);
  const [styleMenuOpen, setStyleMenuOpen] = useState<boolean>(false);
  const stageRef = useRef<HTMLElement | null>(null);

  const [marks, setMarks] = useState<StudioMark[]>([]);
  const [historyPast, setHistoryPast] = useState<StudioMark[][]>([]);
  const [historyFuture, setHistoryFuture] = useState<StudioMark[][]>([]);
  const [bookmarkedPages, setBookmarkedPages] = useState<number[]>([]);
  const [notes, setNotes] = useState<string>("");

  const [leftRailOpen, setLeftRailOpen] = useState<boolean>(true);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);
  const [inspectorTab, setInspectorTab] = useState<"summary" | "notes">("summary");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [urlPromptOpen, setUrlPromptOpen] = useState<boolean>(false);
  const [urlInput, setUrlInput] = useState<string>("");
  const [aiQuestion, setAiQuestion] = useState<string>("");
  const [aiSummary, setAiSummary] = useState<string>("");
  const [aiLoading, setAiLoading] = useState<boolean>(false);
  const [statusToast, setStatusToast] = useState<string>("");
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const commitMarks = useCallback((updater: (prev: StudioMark[]) => StudioMark[]) => {
    setMarks((prev) => {
      const next = updater(prev);
      if (next === prev) return prev;
      setHistoryPast((past) => [...past.slice(-39), prev]);
      setHistoryFuture([]);
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setHistoryPast((past) => {
      if (past.length === 0) return past;
      const previous = past[past.length - 1];
      setMarks((cur) => {
        setHistoryFuture((fut) => [...fut, cur]);
        return previous;
      });
      return past.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistoryFuture((fut) => {
      if (fut.length === 0) return fut;
      const nextState = fut[fut.length - 1];
      setMarks((cur) => {
        setHistoryPast((past) => [...past.slice(-39), cur]);
        return nextState;
      });
      return fut.slice(0, -1);
    });
  }, []);

  const handleEraseBrush = useCallback(
    (page: number, brushPoints: NormPoint[], radiusNorm: number) => {
      commitMarks((prev) => eraseMarksWithBrush(prev, page, brushPoints, radiusNorm));
    },
    [commitMarks],
  );

  const handleEraseRect = useCallback(
    (page: number, rect: { x: number; y: number; w: number; h: number }) => {
      commitMarks((prev) => eraseMarksWithRect(prev, page, rect));
    },
    [commitMarks],
  );

  const refreshRecent = useCallback(() => {
    if (!api) return;
    void api.invoke("doc-studio:list-recent", {}).then((list) => {
      if (Array.isArray(list)) setRecentDocs(list as StudioSavedState[]);
    });
  }, [api]);

  useEffect(() => {
    refreshRecent();
  }, [refreshRecent]);

  // Clean up native Blob URL on changes
  useEffect(() => {
    if (!rawPdfBytes || rawPdfBytes.byteLength === 0) {
      setNativePdfUrl("");
      return;
    }
    const blobUrl = URL.createObjectURL(
      new Blob([rawPdfBytes.buffer as ArrayBuffer], { type: "application/pdf" }),
    );
    setNativePdfUrl(blobUrl);
    return () => URL.revokeObjectURL(blobUrl);
  }, [rawPdfBytes]);

  const openPdfBytesWithPassword = useCallback(
    async (bytes: Uint8Array, password?: string, cancelledCheck?: () => boolean) => {
      const task = pdfjsLib.getDocument({
        data: new Uint8Array(bytes),
        cMapUrl: "./pdfjs/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "./pdfjs/standard_fonts/",
        useSystemFonts: true,
        enableXfa: false,
        isEvalSupported: false,
        stopAtErrors: false,
        verbosity: 0,
        ...(password ? { password } : {}),
      } as Parameters<typeof pdfjsLib.getDocument>[0]);
      try {
        const loadedPdf = await task.promise;
        if (cancelledCheck?.()) {
          await (loadedPdf as { destroy?: () => Promise<void> }).destroy?.();
          return;
        }
        setPasswordNeeded(false);
        setPasswordError("");
        setPdfDoc(loadedPdf);
        setPdfNumPages(loadedPdf.numPages);
        setUseNativeViewer(false);

        const extracted: string[] = [];
        const cap = Math.min(loadedPdf.numPages, 120);
        for (let p = 1; p <= cap; p += 1) {
          if (cancelledCheck?.()) return;
          try {
            const page = await loadedPdf.getPage(p);
            const tc = await page.getTextContent();
            const line = tc.items
              .map((it) => ("str" in it ? it.str : ""))
              .join(" ")
              .replace(/\s+/g, " ")
              .trim();
            extracted.push(line);
          } catch {
            extracted.push("");
          }
        }
        if (!cancelledCheck?.()) setPdfPageTexts(extracted);
      } catch (err) {
        const name = (err as { name?: string })?.name ?? "";
        if (name === "PasswordException") {
          setPasswordNeeded(true);
          setPasswordError(
            password ? "Incorrect password. Please try again." : "",
          );
          return;
        }
        // Fallback seamlessly to Chromium's native PDF renderer
        setUseNativeViewer(true);
        setStatusToast("Switched to Native PDF engine for this file.");
        setTimeout(() => setStatusToast(""), 3500);
      }
    },
    [],
  );

  // Load PDF whenever ?file= changes
  useEffect(() => {
    if (!api || !sourceParam) {
      setDoc(null);
      setRawPdfBytes(null);
      setPdfDoc(null);
      setPdfNumPages(0);
      setPdfPageTexts([]);
      setErrorMsg("");
      setPasswordNeeded(false);
      setUseNativeViewer(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorMsg("");
    setAiSummary("");
    setPdfDoc(null);
    setRawPdfBytes(null);
    setPdfNumPages(0);
    setPdfPageTexts([]);
    setPageBgColors({});
    setPasswordNeeded(false);
    setUseNativeViewer(false);

    void api
      .invoke("doc-studio:load", { source: sourceParam })
      .then(async (res) => {
        if (cancelled) return;
        const payload = res as { doc: StudioPdfPayload; savedState: StudioSavedState | null };
        setDoc(payload.doc);
        setMarks(payload.savedState?.marks ?? []);
        setBookmarkedPages(payload.savedState?.bookmarkedPages ?? []);
        setNotes(payload.savedState?.notes ?? "");
        setHistoryPast([]);
        setHistoryFuture([]);
        setActivePage(1);
        refreshRecent();

        const bytes = toUint8ArrayCopy(payload.doc.pdfBytes, payload.doc.pdfBase64);
        if (!bytes) {
          throw new Error("Could not decode PDF binary stream.");
        }
        setRawPdfBytes(bytes);
        setLoading(false);
        await openPdfBytesWithPassword(bytes, undefined, () => cancelled);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, sourceParam, refreshRecent, openPdfBytesWithPassword]);

  // Persist marks / bookmarks / notes cleanly
  useEffect(() => {
    if (!api || !doc) return;
    const timer = setTimeout(() => {
      void api.invoke("doc-studio:save-state", {
        source: doc.source,
        fileName: doc.fileName,
        kind: "pdf",
        bookmarkedPages,
        notes,
        marks,
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [api, doc, bookmarkedPages, notes, marks]);

  const totalPages = pdfNumPages;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === "y") {
        e.preventDefault();
        handleRedo();
        return;
      }
      const shortcutTools: Record<string, AnnotationTool> = {
        v: "select",
        h: "highlight",
        p: "pen",
        u: "underline",
        r: "rect",
        n: "note",
        e: "eraser",
      };
      if (!e.ctrlKey && !e.metaKey && !e.altKey && shortcutTools[key]) {
        setTool(shortcutTools[key]);
        return;
      }
      if (e.key === "ArrowLeft" && totalPages > 1) {
        setActivePage((p) => Math.max(1, p - 1));
      } else if (e.key === "ArrowRight" && totalPages > 1) {
        setActivePage((p) => Math.min(totalPages, p + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [totalPages, handleUndo, handleRedo]);

  const fullExtractedText = useMemo(() => pdfPageTexts.join("\n\n"), [pdfPageTexts]);
  const offlineSummary = useMemo(() => computeOfflineSummary(fullExtractedText), [fullExtractedText]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !doc) return [] as Array<{ page: number; snippet: string }>;
    return pdfPageTexts
      .map((txt, idx) => ({ page: idx + 1, txt }))
      .filter((item) => item.txt.toLowerCase().includes(q))
      .map((item) => ({ page: item.page, snippet: item.txt.slice(0, 120) }));
  }, [searchQuery, doc, pdfPageTexts]);

  const jumpToPage = (pageNum: number) => {
    const clamped = Math.max(1, Math.min(totalPages || 1, pageNum));
    setActivePage(clamped);
    const el = pageRefs.current.get(clamped);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleOpenPicker = async () => {
    if (!api) return;
    const res = (await api.invoke("doc-studio:pick-file", {})) as {
      canceled?: boolean;
      filePath?: string;
    };
    if (!res?.canceled && res?.filePath) {
      onNavigate(`vizzard://tools?file=${encodeURIComponent(res.filePath)}`);
    }
  };

  const handleExportNotes = async () => {
    if (!api || !doc) return;
    const lines: string[] = [
      `# ${doc.fileName} — Vizzard PDF Studio Notes`,
      `- Source: ${doc.source}`,
      `- Size: ${formatBytes(doc.sizeBytes)}`,
      `- Words: ${offlineSummary.wordCount} (~${offlineSummary.readingMinutes} min read)`,
      "",
    ];
    if (aiSummary.trim()) {
      lines.push("## AI Summary", aiSummary.trim(), "");
    } else if (offlineSummary.keySentences.length > 0) {
      lines.push("## Key Takeaways", ...offlineSummary.keySentences.map((s) => `- ${s}`), "");
    }
    if (bookmarkedPages.length > 0) {
      lines.push(`## Bookmarked Pages: ${bookmarkedPages.join(", ")}`, "");
    }
    if (notes.trim()) {
      lines.push("## Study Notes", notes.trim(), "");
    }
    const noteMarks = marks.filter((m) => m.tool === "note" || m.tool === "highlight");
    if (noteMarks.length > 0) {
      lines.push("## Marks & Pins");
      for (const m of noteMarks) {
        lines.push(`- Page ${m.page} [${m.tool}]: ${m.text || "(visual mark)"}`);
      }
      lines.push("");
    }
    const res = (await api.invoke("doc-studio:export-notes", {
      fileName: doc.fileName,
      markdown: lines.join("\n"),
    })) as { saved?: boolean; filePath?: string };
    if (res?.saved) {
      setStatusToast(`Exported notes to ${res.filePath}`);
      setTimeout(() => setStatusToast(""), 3500);
    }
  };

  const capturePdfPageImages = async (targetPages: number[]) => {
    if (!pdfDoc) return [];
    const out: Array<{ page: number; mimeType: "image/jpeg"; base64: string }> = [];
    const uniquePages = [...new Set(targetPages)].filter((p) => p >= 1 && p <= pdfDoc.numPages).slice(0, 3);
    for (const p of uniquePages) {
      try {
        const page = await pdfDoc.getPage(p);
        const viewport = page.getViewport({ scale: 1.5 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
        const base64 = dataUrl.split(",")[1];
        if (base64) out.push({ page: p, mimeType: "image/jpeg", base64 });
      } catch {
        // Skip failed page snapshot
      }
    }
    return out;
  };

  const handleRunAiSummary = async (customQuestion?: string) => {
    if (!api || !doc || (!fullExtractedText.trim() && !pdfDoc)) return;
    setAiLoading(true);
    try {
      const pageImages = pdfDoc ? await capturePdfPageImages([activePage, activePage + 1, 1]) : undefined;
      const res = (await api.invoke("doc-studio:summarize-ai", {
        fileName: doc.fileName,
        content: fullExtractedText,
        question: customQuestion,
        pageImages,
      })) as { summary?: string };
      setAiSummary(res?.summary || "No response returned.");
    } catch (err) {
      setAiSummary(err instanceof Error ? err.message : String(err));
    } finally {
      setAiLoading(false);
    }
  };

  const toggleBookmarkPage = (p: number) => {
    setBookmarkedPages((prev) =>
      prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p].sort((a, b) => a - b),
    );
  };

  const handleDropFile = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0] as (File & { path?: string }) | undefined;
    if (!file?.path) return;
    if (file.path.toLowerCase().endsWith(".pdf")) {
      onNavigate(`vizzard://tools?file=${encodeURIComponent(file.path)}`);
    } else {
      onNavigate(`vizzard://reader?file=${encodeURIComponent(file.path)}`);
    }
  };

  return (
    <div
      className="doc-studio-shell"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDropFile}
    >
      <div className="doc-studio-toolbar">
        <div className="doc-studio-group">
          <button
            type="button"
            className={`doc-studio-tool-btn ${leftRailOpen ? "active" : ""}`}
            onClick={() => setLeftRailOpen((v) => !v)}
            title="Toggle Outline & Marks Rail"
          >
            Outline
          </button>
          <div className="doc-studio-pill-track">
            <button type="button" className="doc-studio-tool-btn" onClick={() => void handleOpenPicker()}>
              Open PDF
            </button>
            <button
              type="button"
              className={`doc-studio-tool-btn ${urlPromptOpen ? "active" : ""}`}
              onClick={() => setUrlPromptOpen((v) => !v)}
            >
              URL
            </button>
            <button
              type="button"
              className="doc-studio-tool-btn"
              onClick={() => onNavigate("vizzard://reader")}
              title="Open Markdown, Word, Slides & Sheet Reader"
            >
              File Reader
            </button>
          </div>
          {doc && (
            <div className="doc-studio-file-chip" title={doc.fileName}>
              <span className="doc-studio-kind-badge">PDF</span>
              <span className="doc-studio-filename">{doc.fileName}</span>
            </div>
          )}
        </div>

        <div className="doc-studio-group">
          <div className="doc-studio-pill-track">
            {(
              [
                { id: "select", label: "Select", shortcut: "V" },
                { id: "highlight", label: "Brush", shortcut: "H · Hold Shift for straight line" },
                { id: "pen", label: "Pen", shortcut: "P" },
                { id: "underline", label: "Line", shortcut: "U" },
                { id: "rect", label: "Box", shortcut: "R" },
                { id: "note", label: "Note", shortcut: "N" },
                { id: "eraser", label: "Eraser", shortcut: "E · Drag brush or Shift+Drag red box" },
              ] as Array<{ id: AnnotationTool; label: string; shortcut: string }>
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                title={`${t.label} (${t.shortcut})`}
                className={`doc-studio-tool-btn ${tool === t.id ? "active" : ""}`}
                onClick={() => setTool(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="doc-studio-style-anchor">
            <button
              type="button"
              className={`doc-studio-tool-btn ${styleMenuOpen ? "active" : ""}`}
              onClick={() => setStyleMenuOpen((v) => !v)}
              title="Ink Color, Brush Width, Paper Mode & Layout"
            >
              <span
                style={{
                  width: 11,
                  height: 11,
                  borderRadius: "50%",
                  background: color,
                  border: "1.5px solid var(--text-primary)",
                }}
              />
              <span>Style</span>
            </button>

            {styleMenuOpen && (
              <div className="doc-studio-popover" onClick={(e) => e.stopPropagation()}>
                <div className="doc-studio-popover-label">Ink Color</div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`doc-studio-swatch ${color === c.hex ? "active" : ""}`}
                      style={{ background: c.hex }}
                      title={c.label}
                      onClick={() => setColor(c.hex)}
                    />
                  ))}
                </div>
                <div className="doc-studio-popover-label" style={{ marginTop: 2 }}>
                  Brush &amp; Eraser Size
                </div>
                <div className="doc-studio-pill-track" style={{ width: "100%" }}>
                  {[
                    { val: 2, label: "Fine" },
                    { val: 3, label: "Med" },
                    { val: 5, label: "Broad" },
                    { val: 7, label: "XL" },
                  ].map((s) => (
                    <button
                      key={s.val}
                      type="button"
                      style={{ flex: 1 }}
                      className={`doc-studio-tool-btn ${strokeWidth === s.val ? "active" : ""}`}
                      onClick={() => setStrokeWidth(s.val)}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                <div className="doc-studio-popover-label" style={{ marginTop: 2 }}>
                  Paper Reading Tint
                </div>
                <div className="doc-studio-pill-track" style={{ width: "100%" }}>
                  {(
                    [
                      { id: "crisp", label: "Crisp" },
                      { id: "sepia", label: "Sepia" },
                      { id: "dark", label: "Night" },
                    ] as Array<{ id: PaperTint; label: string }>
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      style={{ flex: 1 }}
                      className={`doc-studio-tool-btn ${paperTint === t.id ? "active" : ""}`}
                      onClick={() => setPaperTint(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <div className="doc-studio-pill-track" style={{ width: "100%" }}>
                  <button
                    type="button"
                    style={{ flex: 1 }}
                    className={`doc-studio-tool-btn ${!singlePageMode ? "active" : ""}`}
                    onClick={() => setSinglePageMode(false)}
                  >
                    Continuous
                  </button>
                  <button
                    type="button"
                    style={{ flex: 1 }}
                    className={`doc-studio-tool-btn ${singlePageMode ? "active" : ""}`}
                    onClick={() => setSinglePageMode(true)}
                  >
                    Single Page
                  </button>
                </div>
                {doc && (
                  <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ flex: 1, fontSize: 11 }}
                      onClick={() => {
                        const txt = pdfPageTexts[activePage - 1] ?? "";
                        if (txt) {
                          void navigator.clipboard?.writeText(txt);
                          setStatusToast(`Copied Page ${activePage} text`);
                          setTimeout(() => setStatusToast(""), 2400);
                        }
                        setStyleMenuOpen(false);
                      }}
                    >
                      Copy Page Text
                    </button>
                    <button
                      type="button"
                      className="pill-btn danger"
                      style={{ fontSize: 11 }}
                      disabled={marks.filter((m) => m.page === activePage).length === 0}
                      onClick={() => {
                        commitMarks((prev) => prev.filter((m) => m.page !== activePage));
                        setStyleMenuOpen(false);
                      }}
                    >
                      Clear Page
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="doc-studio-pill-track">
            <button
              type="button"
              className="doc-studio-tool-btn"
              disabled={historyPast.length === 0}
              title="Undo (Ctrl+Z)"
              onClick={handleUndo}
            >
              Undo
            </button>
            <button
              type="button"
              className="doc-studio-tool-btn"
              disabled={historyFuture.length === 0}
              title="Redo (Ctrl+Y)"
              onClick={handleRedo}
            >
              Redo
            </button>
          </div>
        </div>

        <div className="doc-studio-group">
          {doc && totalPages > 1 && !useNativeViewer && (
            <div className="doc-studio-pill-track">
              <button
                type="button"
                className="doc-studio-tool-btn"
                disabled={activePage <= 1}
                onClick={() => jumpToPage(activePage - 1)}
              >
                ‹
              </button>
              <span style={{ fontSize: 11.5, padding: "0 4px", minWidth: 44, textAlign: "center" }}>
                {activePage} / {totalPages}
              </span>
              <button
                type="button"
                className="doc-studio-tool-btn"
                disabled={activePage >= totalPages}
                onClick={() => jumpToPage(activePage + 1)}
              >
                ›
              </button>
            </div>
          )}
          {nativePdfUrl && (
            <button
              type="button"
              className={`doc-studio-tool-btn ${useNativeViewer ? "active" : ""}`}
              title="Switch between Annotation Canvas and Chromium Native PDF Engine"
              onClick={() => setUseNativeViewer((v) => !v)}
            >
              {useNativeViewer ? "Annotate Mode" : "Native PDF"}
            </button>
          )}
          <div className="doc-studio-pill-track">
            <button
              type="button"
              className="doc-studio-tool-btn"
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
            >
              −
            </button>
            <button
              type="button"
              className="doc-studio-tool-btn"
              onClick={() => setZoom((z) => (Math.abs(z - 1) < 0.05 ? 1.25 : 1))}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className="doc-studio-tool-btn"
              onClick={() => setZoom((z) => Math.min(2.4, Number((z + 0.15).toFixed(2))))}
            >
              +
            </button>
          </div>
          {doc && (
            <>
              <button
                type="button"
                className={`doc-studio-tool-btn ${bookmarkedPages.includes(activePage) ? "active" : ""}`}
                onClick={() => toggleBookmarkPage(activePage)}
              >
                {bookmarkedPages.includes(activePage) ? "Marked" : "Mark"}
              </button>
              <button type="button" className="doc-studio-tool-btn" onClick={() => void handleExportNotes()}>
                Export
              </button>
            </>
          )}
          <button
            type="button"
            className={`doc-studio-tool-btn ${inspectorOpen ? "active" : ""}`}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            Studio AI
          </button>
        </div>
      </div>

      {urlPromptOpen && (
        <form
          style={{
            display: "flex",
            gap: 8,
            padding: "8px 14px",
            borderBottom: "1px solid var(--border-subtle)",
            background: "var(--bg-surface)",
          }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!urlInput.trim()) return;
            onNavigate(`vizzard://tools?file=${encodeURIComponent(urlInput.trim())}`);
            setUrlPromptOpen(false);
          }}
        >
          <input
            className="field-input"
            placeholder="Paste local PDF path or https:// PDF URL..."
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
          />
          <button type="submit" className="pill-btn primary">
            Open PDF
          </button>
        </form>
      )}

      {statusToast && (
        <div
          style={{
            padding: "6px 14px",
            fontSize: 12,
            background: "var(--accent-soft)",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          {statusToast}
        </div>
      )}

      <div className="doc-studio-body">
        {doc && (
          <aside className={`doc-studio-rail ${leftRailOpen ? "" : "collapsed"}`}>
            <div className="doc-studio-panel-scroll">
              <input
                className="field-input"
                placeholder="Search PDF text..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{ fontSize: 12 }}
              />
              {searchQuery.trim() && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 600 }}>
                    Matches ({searchMatches.length})
                  </div>
                  {searchMatches.map((m) => (
                    <button
                      key={m.page}
                      type="button"
                      className="doc-studio-rail-item"
                      onClick={() => jumpToPage(m.page)}
                    >
                      <span>Page {m.page}</span>
                    </button>
                  ))}
                </div>
              )}

              <div style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 600 }}>
                Pages ({pdfNumPages})
              </div>
              {Array.from({ length: pdfNumPages }, (_, idx) => idx + 1).map((p) => {
                const count = marks.filter((m) => m.page === p).length;
                const marked = bookmarkedPages.includes(p);
                return (
                  <button
                    key={p}
                    type="button"
                    className={`doc-studio-rail-item ${activePage === p ? "active" : ""}`}
                    onClick={() => jumpToPage(p)}
                  >
                    <span>
                      Page {p}{marked ? " (Marked)" : ""}
                    </span>
                    {count > 0 && <span style={{ fontSize: 10.5, opacity: 0.75 }}>{count}</span>}
                  </button>
                );
              })}

              {marks.length > 0 && (
                <>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 600, marginTop: 6 }}>
                    Annotations ({marks.length})
                  </div>
                  {marks.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="doc-studio-rail-item"
                      onClick={() => jumpToPage(m.page)}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden" }}>
                        <span style={{ width: 8, height: 8, borderRadius: "50%", background: m.color, flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          P{m.page} · {m.text || m.tool}
                        </span>
                      </span>
                    </button>
                  ))}
                </>
              )}
            </div>
          </aside>
        )}

        <main
          ref={stageRef}
          className="doc-studio-stage"
          onClick={() => {
            if (styleMenuOpen) setStyleMenuOpen(false);
          }}
        >
          {loading && <div className="card">Loading PDF into Vizzard PDF Studio...</div>}
          {errorMsg && (
            <div className="card" style={{ maxWidth: 640, color: "var(--danger, #f43f5e)" }}>
              <strong>Could not open PDF</strong>
              <div>{errorMsg}</div>
            </div>
          )}

          {passwordNeeded && rawPdfBytes && (
            <form
              className="card"
              style={{ maxWidth: 420, width: "100%", display: "flex", flexDirection: "column", gap: 10 }}
              onSubmit={(e) => {
                e.preventDefault();
                void openPdfBytesWithPassword(rawPdfBytes, passwordDraft);
              }}
            >
              <strong>This PDF is Password-Protected</strong>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                Enter the document password to unlock and annotate it inside PDF Studio.
              </span>
              <input
                type="password"
                className="field-input"
                placeholder="PDF password"
                value={passwordDraft}
                onChange={(e) => setPasswordDraft(e.target.value)}
                autoFocus
              />
              {passwordError && <span style={{ fontSize: 12, color: "var(--danger)" }}>{passwordError}</span>}
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" className="pill-btn primary">
                  Unlock PDF
                </button>
                {nativePdfUrl && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => {
                      setPasswordNeeded(false);
                      setUseNativeViewer(true);
                    }}
                  >
                    Try Native Engine
                  </button>
                )}
              </div>
            </form>
          )}

          {!loading && !errorMsg && !doc && (
            <div className="doc-studio-empty">
              <div>
                <h2 style={{ marginBottom: 6 }}>Vizzard PDF Studio</h2>
                <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  Dedicated high-compatibility <strong>.pdf</strong> reader &amp; annotator (supporting encrypted PDFs, CJK fonts, scanned PDFs, &amp; native engine fallback). Looking for Markdown, Word, Slides, or Sheets? Open <strong>File Reader</strong> right beside Studio.
                </div>
              </div>
              <div style={{ display: "flex", justifyContent: "center", gap: 10, flexWrap: "wrap" }}>
                <button type="button" className="pill-btn primary" onClick={() => void handleOpenPicker()}>
                  Open PDF File
                </button>
                <button type="button" className="pill-btn" onClick={() => setUrlPromptOpen(true)}>
                  Open PDF URL / Path
                </button>
                <button type="button" className="pill-btn" onClick={() => onNavigate("vizzard://reader")}>
                  Open Markdown / Office Reader
                </button>
              </div>
              {recentDocs.length > 0 && (
                <div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 600, marginBottom: 8, textAlign: "left" }}>
                    Recent PDFs
                  </div>
                  <div className="doc-studio-recent-grid">
                    {recentDocs.map((item) => (
                      <button
                        key={item.source}
                        type="button"
                        className="doc-studio-recent-card"
                        onClick={() => onNavigate(`vizzard://tools?file=${encodeURIComponent(item.source)}`)}
                      >
                        <strong style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {item.fileName}
                        </strong>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          PDF · {item.marks.length} marks
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {!loading && !errorMsg && useNativeViewer && nativePdfUrl && (
            <div className="doc-studio-empty-state" style={{ padding: 32, textAlign: "center" }}>
              <p style={{ margin: "0 0 10px", fontSize: 14, fontWeight: 600 }}>
                Embedded native PDF viewer disabled inside privileged UI shell
              </p>
              <p style={{ margin: 0, fontSize: 12.5, opacity: 0.78 }}>
                This PDF could not be rendered safely by PDF.js. Open it externally or switch to a text-based copy.
              </p>
            </div>
          )}

          {!loading && !errorMsg && !useNativeViewer && !passwordNeeded && doc && pdfDoc &&
            (singlePageMode ? [activePage] : Array.from({ length: pdfNumPages }, (_, i) => i + 1)).map((pageNum) => (
              <div
                key={pageNum}
                ref={(el) => {
                  if (el) pageRefs.current.set(pageNum, el);
                }}
                className="doc-studio-page-frame"
                style={{
                  background:
                    paperTint === "sepia"
                      ? "#f7f0df"
                      : paperTint === "dark"
                        ? "#16181f"
                        : pageBgColors[pageNum] || "#ffffff",
                }}
                onMouseEnter={() => setActivePage(pageNum)}
              >
                <AnnotationOverlay
                  page={pageNum}
                  tool={tool}
                  color={color}
                  strokeWidth={strokeWidth}
                  marks={marks}
                  onAddMark={(m) => commitMarks((prev) => [...prev, m])}
                  onEraseMark={(id) => commitMarks((prev) => prev.filter((x) => x.id !== id))}
                  onEraseBrush={handleEraseBrush}
                  onEraseRect={handleEraseRect}
                  onUpdateNoteText={(id, text) =>
                    setMarks((prev) => prev.map((x) => (x.id === id ? { ...x, text } : x)))
                  }
                >
                  <PdfPageCanvas
                    pdfDoc={pdfDoc}
                    pageNumber={pageNum}
                    zoom={zoom}
                    paperTint={paperTint}
                    onDetectedBg={(pNum, bgCss) =>
                      setPageBgColors((prev) => (prev[pNum] === bgCss ? prev : { ...prev, [pNum]: bgCss }))
                    }
                  />
                </AnnotationOverlay>
              </div>
            ))}
        </main>

        {doc && (
          <aside className={`doc-studio-inspector ${inspectorOpen ? "" : "collapsed"}`}>
            <div className="doc-studio-panel-tabs">
              <button
                type="button"
                className={`doc-studio-panel-tab ${inspectorTab === "summary" ? "active" : ""}`}
                onClick={() => setInspectorTab("summary")}
              >
                Summary &amp; AI
              </button>
              <button
                type="button"
                className={`doc-studio-panel-tab ${inspectorTab === "notes" ? "active" : ""}`}
                onClick={() => setInspectorTab("notes")}
              >
                Marks &amp; Notes
              </button>
            </div>

            {inspectorTab === "summary" ? (
              <div className="doc-studio-panel-scroll">
                <div className="doc-studio-card">
                  <div className="doc-studio-popover-label">PDF Insights</div>
                  <div style={{ fontSize: 12.5 }}>
                    <strong>{pdfNumPages}</strong> pages · <strong>{offlineSummary.wordCount}</strong> words ·{" "}
                    {formatBytes(doc.sizeBytes)}
                  </div>
                </div>

                {offlineSummary.keySentences.length > 0 && (
                  <div className="doc-studio-card">
                    <div className="doc-studio-popover-label">Instant Key Takeaways</div>
                    <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, lineHeight: 1.55, display: "flex", flexDirection: "column", gap: 6, color: "var(--text-secondary)" }}>
                      {offlineSummary.keySentences.map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="doc-studio-card">
                  <div className="row-between">
                    <strong style={{ fontSize: 12 }}>AI PDF Assistant</strong>
                    <button
                      type="button"
                      className="pill-btn primary"
                      disabled={aiLoading || (!fullExtractedText.trim() && !pdfDoc)}
                      onClick={() => void handleRunAiSummary()}
                    >
                      {aiLoading ? "Analyzing..." : "Summarize"}
                    </button>
                  </div>
                  <form
                    style={{ display: "flex", gap: 6 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!aiQuestion.trim()) return;
                      void handleRunAiSummary(aiQuestion);
                    }}
                  >
                    <input
                      className="field-input"
                      placeholder="Ask anything about this PDF..."
                      value={aiQuestion}
                      onChange={(e) => setAiQuestion(e.target.value)}
                      style={{ fontSize: 12 }}
                    />
                    <button type="submit" className="pill-btn" disabled={aiLoading}>
                      Ask
                    </button>
                  </form>
                  {aiSummary && (
                    <div
                      style={{
                        fontSize: 12.5,
                        lineHeight: 1.55,
                        userSelect: "text",
                        paddingTop: 4,
                        borderTop: "1px solid var(--border-subtle)",
                      }}
                    >
                      <MarkdownRichView source={aiSummary} />
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="doc-studio-panel-scroll">
                <div className="doc-studio-card">
                  <div className="row-between">
                    <strong style={{ fontSize: 12 }}>Bookmarked Pages ({bookmarkedPages.length})</strong>
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => toggleBookmarkPage(activePage)}
                    >
                      {bookmarkedPages.includes(activePage) ? "Unmark" : `Mark P${activePage}`}
                    </button>
                  </div>
                  {bookmarkedPages.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {bookmarkedPages.map((p) => (
                        <button
                          key={p}
                          type="button"
                          className="pill-btn"
                          onClick={() => jumpToPage(p)}
                        >
                          Page {p}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="doc-studio-card">
                  <strong style={{ fontSize: 12 }}>Study Scratchpad</strong>
                  <textarea
                    className="doc-studio-note-textarea"
                    rows={10}
                    placeholder="Write study notes, action items, or quotes..."
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                  <button type="button" className="pill-btn primary" onClick={() => void handleExportNotes()}>
                    Export Notes &amp; Marks (.md)
                  </button>
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
};
