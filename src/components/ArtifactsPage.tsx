import React, { useMemo, useState } from "react";
import {
  formatArtifactBytes,
  type UserArtifactKind,
  type UserArtifactRecord,
} from "../../shared/artifacts";
import {
  IconCheck,
  IconClose,
  IconExternalLink,
  IconFileText,
  IconFolder,
  IconLayers,
  IconPlus,
  IconSearch,
  IconSparkles,
  IconStar,
  IconTrash,
} from "./Icons";

interface ArtifactsPageProps {
  artifacts: UserArtifactRecord[];
  companionName: string;
  isIncognito?: boolean;
  onCreateArtifact: (input: {
    title: string;
    fileName: string;
    content: string;
    description?: string;
    openPreview?: boolean;
  }) => Promise<void> | void;
  onOpenArtifact: (id: string, mode?: "tab" | "reader" | "folder") => Promise<void> | void;
  onReadArtifact: (
    id: string,
  ) => Promise<{
    ok?: boolean;
    isBinary?: boolean;
    content?: string;
    truncated?: boolean;
    error?: string;
  }>;
  onTogglePin: (id: string) => Promise<void> | void;
  onDeleteArtifact: (id: string, deleteFile?: boolean) => Promise<void> | void;
  onAskCompanionBuild?: (prompt: string) => void;
}

const KIND_META: Record<UserArtifactKind, { label: string; accent: string }> = {
  website: { label: "Website", accent: "#2563eb" },
  document: { label: "Document", accent: "#0d9488" },
  spreadsheet: { label: "Spreadsheet", accent: "#16a34a" },
  presentation: { label: "Deck", accent: "#d97706" },
  markdown: { label: "Markdown", accent: "#7c3aed" },
  code: { label: "Code", accent: "#db2777" },
  pdf: { label: "PDF", accent: "#e11d48" },
  image: { label: "Image", accent: "#0891b2" },
  file: { label: "File", accent: "#64748b" },
};

type FilterTab = "all" | "website" | "docs" | "code" | "pinned";

const STARTER_HTML_SITE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Workspace Showcase</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, system-ui, -apple-system, sans-serif;
      background: #f6f4ef;
      color: #16181f;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 32px;
    }
    .card {
      max-width: 640px;
      width: 100%;
      background: #ffffff;
      border: 1px solid rgba(15, 23, 42, 0.1);
      border-radius: 20px;
      padding: 36px;
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08);
    }
    .badge {
      display: inline-block;
      padding: 4px 12px;
      border-radius: 999px;
      background: #eef2ff;
      color: #4f46e5;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 14px;
    }
    h1 { font-size: 28px; letter-spacing: -0.02em; margin-bottom: 10px; }
    p { font-size: 15px; line-height: 1.6; color: #475569; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">Vizzard Artifact</span>
    <h1>Interactive Workspace Page</h1>
    <p>Created and stored locally in your workspace Artifacts vault. Edit this HTML or ask your companion via /artifact to expand it.</p>
  </main>
</body>
</html>`;

const STARTER_MD_NOTE = `# Project Brief

## Objective
Summarize key milestones, deliverables, and next actions for this workspace.

## Checklist
- [ ] Confirm core scope and requirements
- [ ] Gather primary references and metrics
- [ ] Review final deliverable
`;

function formatRelative(ts?: number): string {
  if (!ts) return "";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return "Just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

export const ArtifactsPage: React.FC<ArtifactsPageProps> = ({
  artifacts,
  companionName,
  isIncognito,
  onCreateArtifact,
  onOpenArtifact,
  onReadArtifact,
  onTogglePin,
  onDeleteArtifact,
  onAskCompanionBuild,
}) => {
  const [filter, setFilter] = useState<FilterTab>("all");
  const [query, setQuery] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [fileNameDraft, setFileNameDraft] = useState("workspace-page.html");
  const [descDraft, setDescDraft] = useState("");
  const [contentDraft, setContentDraft] = useState(STARTER_HTML_SITE);
  const [saving, setSaving] = useState(false);

  const [previewItem, setPreviewItem] = useState<UserArtifactRecord | null>(null);
  const [previewContent, setPreviewContent] = useState<string>("");
  const [previewBinary, setPreviewBinary] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [previewViewMode, setPreviewViewMode] = useState<"rendered" | "source">("rendered");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...artifacts]
      .sort((a, b) => {
        if (Boolean(b.pinned) !== Boolean(a.pinned)) return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .filter((item) => {
        if (filter === "website" && item.kind !== "website") return false;
        if (
          filter === "docs" &&
          !["document", "spreadsheet", "presentation", "pdf"].includes(item.kind)
        ) {
          return false;
        }
        if (filter === "code" && !["markdown", "code", "file"].includes(item.kind)) {
          return false;
        }
        if (filter === "pinned" && !item.pinned) return false;
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          item.fileName.toLowerCase().includes(q) ||
          (item.description || "").toLowerCase().includes(q) ||
          item.kind.toLowerCase().includes(q)
        );
      });
  }, [artifacts, filter, query]);

  const counts = useMemo(() => {
    const websites = artifacts.filter((a) => a.kind === "website").length;
    const docs = artifacts.filter((a) =>
      ["document", "spreadsheet", "presentation", "pdf"].includes(a.kind),
    ).length;
    const pinned = artifacts.filter((a) => a.pinned).length;
    return { total: artifacts.length, websites, docs, pinned };
  }, [artifacts]);

  const handleOpenPreview = async (item: UserArtifactRecord) => {
    setPreviewItem(item);
    setPreviewContent("");
    setPreviewBinary(false);
    setPreviewError("");
    setPreviewViewMode(item.kind === "website" ? "rendered" : "source");
    setPreviewLoading(true);
    try {
      const res = await onReadArtifact(item.id);
      if (!res?.ok) {
        setPreviewError(res?.error || "Unable to read artifact preview.");
      } else if (res.isBinary) {
        setPreviewBinary(true);
      } else {
        setPreviewContent(res.content || "");
      }
    } catch {
      setPreviewError("Failed to load artifact content.");
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleCreate = async (e: React.FormEvent, openAfter = false) => {
    e.preventDefault();
    if (!titleDraft.trim() || !fileNameDraft.trim() || saving) return;
    setSaving(true);
    try {
      await onCreateArtifact({
        title: titleDraft.trim(),
        fileName: fileNameDraft.trim(),
        description: descDraft.trim(),
        content: contentDraft,
        openPreview: openAfter,
      });
      setComposerOpen(false);
      setTitleDraft("");
      setDescDraft("");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="artifacts-page">
      <header className="artifacts-hero">
        <div className="artifacts-hero-copy">
          <div className="artifacts-kicker">
            <IconLayers size={13} />
            <span>Workspace Vault · /artifact Command Ready</span>
          </div>
          <h1>Artifacts</h1>
          <p>
            Every file, interactive HTML website, document, deck, and spreadsheet you or{" "}
            {companionName} create in this workspace is stored here. Type{" "}
            <code>/artifact &lt;idea or name&gt;</code> in chat anytime.
          </p>
        </div>

        <div className="artifacts-hero-actions">
          {onAskCompanionBuild && (
            <button
              type="button"
              className="secondary-btn artifacts-action-btn"
              onClick={() =>
                onAskCompanionBuild(
                  "/artifact Build a clean interactive single-page HTML website showcasing my workspace goals and save it as workspace-showcase.html",
                )
              }
            >
              <IconSparkles size={13} />
              <span>Build with {companionName}</span>
            </button>
          )}
          <button
            type="button"
            className="primary-btn artifacts-action-btn"
            disabled={isIncognito}
            onClick={() => {
              setComposerOpen((v) => !v);
              if (!titleDraft) setTitleDraft("Workspace Showcase");
            }}
          >
            <IconPlus size={14} />
            <span>New Artifact</span>
          </button>
        </div>
      </header>

      {isIncognito && (
        <div className="routines-banner">
          Artifacts are disabled in Incognito windows so no local files are persisted.
        </div>
      )}

      {composerOpen && (
        <form
          className="artifacts-composer"
          onSubmit={(e) => void handleCreate(e, false)}
        >
          <div className="artifacts-composer-head">
            <strong>Create Local File or Website Artifact</strong>
            <div className="artifacts-template-chips">
              <button
                type="button"
                className="secondary-btn routine-sm-btn"
                onClick={() => {
                  setTitleDraft("Interactive Showcase");
                  setFileNameDraft("showcase.html");
                  setContentDraft(STARTER_HTML_SITE);
                }}
              >
                HTML Website
              </button>
              <button
                type="button"
                className="secondary-btn routine-sm-btn"
                onClick={() => {
                  setTitleDraft("Project Brief");
                  setFileNameDraft("project-brief.md");
                  setContentDraft(STARTER_MD_NOTE);
                }}
              >
                Markdown Brief
              </button>
              <button
                type="button"
                className="secondary-btn routine-sm-btn"
                onClick={() => {
                  setTitleDraft("Workspace Config");
                  setFileNameDraft("workspace-data.json");
                  setContentDraft('{\n  "project": "Vizzard Workspace",\n  "status": "active"\n}\n');
                }}
              >
                JSON Data
              </button>
            </div>
          </div>

          <div className="routines-form-grid">
            <label className="routines-field">
              <span>Title</span>
              <input
                type="text"
                required
                maxLength={140}
                placeholder="e.g. Portfolio Landing Page"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
              />
            </label>
            <label className="routines-field">
              <span>File name (extension sets artifact type)</span>
              <input
                type="text"
                required
                maxLength={140}
                placeholder="e.g. portfolio.html, report.md, data.json"
                value={fileNameDraft}
                onChange={(e) => setFileNameDraft(e.target.value)}
              />
            </label>
          </div>

          <label className="routines-field">
            <span>Short note (optional)</span>
            <input
              type="text"
              maxLength={240}
              placeholder="What this file or website is for..."
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
            />
          </label>

          <label className="routines-field">
            <span>Source content</span>
            <textarea
              rows={8}
              className="artifacts-code-textarea"
              value={contentDraft}
              onChange={(e) => setContentDraft(e.target.value)}
            />
          </label>

          <div className="routines-editor-actions">
            <button
              type="button"
              className="secondary-btn"
              onClick={() => setComposerOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="secondary-btn"
              disabled={saving || !titleDraft.trim() || !fileNameDraft.trim()}
            >
              <IconCheck size={14} />
              <span>Save to Vault</span>
            </button>
            <button
              type="button"
              className="primary-btn"
              disabled={saving || !titleDraft.trim() || !fileNameDraft.trim()}
              onClick={(e) => void handleCreate(e, true)}
            >
              <IconExternalLink size={13} />
              <span>{saving ? "Saving..." : "Save & Open in Tab"}</span>
            </button>
          </div>
        </form>
      )}

      <div className="artifacts-toolbar">
        <div className="artifacts-filters">
          {(
            [
              { id: "all", label: `All (${counts.total})` },
              { id: "website", label: `Websites (${counts.websites})` },
              { id: "docs", label: `Docs & Sheets (${counts.docs})` },
              { id: "code", label: "Markdown & Code" },
              { id: "pinned", label: `Pinned (${counts.pinned})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`artifacts-filter-pill ${filter === tab.id ? "active" : ""}`}
              onClick={() => setFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="artifacts-search-box">
          <IconSearch size={13} />
          <input
            type="text"
            placeholder="Search files, websites, decks..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {previewItem && (
        <section className="artifacts-preview-panel">
          <div className="artifacts-preview-head">
            <div className="artifacts-preview-title">
              <strong>{previewItem.title}</strong>
              <code>{previewItem.fileName}</code>
            </div>
            <div className="artifacts-preview-actions">
              {previewItem.kind === "website" && !previewBinary && (
                <div className="artifacts-view-toggle">
                  <button
                    type="button"
                    className={previewViewMode === "rendered" ? "active" : ""}
                    onClick={() => setPreviewViewMode("rendered")}
                  >
                    Live Preview
                  </button>
                  <button
                    type="button"
                    className={previewViewMode === "source" ? "active" : ""}
                    onClick={() => setPreviewViewMode("source")}
                  >
                    HTML Source
                  </button>
                </div>
              )}
              <button
                type="button"
                className="secondary-btn routine-sm-btn"
                onClick={() => void onOpenArtifact(previewItem.id, "tab")}
              >
                <IconExternalLink size={12} />
                <span>Open in Tab</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close preview"
                onClick={() => setPreviewItem(null)}
              >
                <IconClose size={13} />
              </button>
            </div>
          </div>

          <div className="artifacts-preview-body">
            {previewLoading ? (
              <div className="artifacts-preview-empty">Loading artifact...</div>
            ) : previewError ? (
              <div className="artifacts-preview-empty">{previewError}</div>
            ) : previewBinary ? (
              <div className="artifacts-preview-empty">
                <p>
                  This is a rich binary document ({previewItem.fileName}). Open it directly in
                  Vizzard Reader for full visual rendering.
                </p>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => void onOpenArtifact(previewItem.id, "reader")}
                >
                  Open in Vizzard Reader
                </button>
              </div>
            ) : previewItem.kind === "website" && previewViewMode === "rendered" ? (
              <iframe
                title={previewItem.title}
                className="artifacts-preview-iframe"
                sandbox="allow-scripts"
                srcDoc={previewContent}
              />
            ) : (
              <pre className="artifacts-preview-code">{previewContent}</pre>
            )}
          </div>
        </section>
      )}

      {filtered.length === 0 ? (
        <div className="artifacts-empty-state">
          <IconFileText size={24} />
          <strong>
            {artifacts.length === 0
              ? "Your Artifacts vault is empty"
              : "No artifacts match this filter"}
          </strong>
          <p>
            Whenever {companionName} builds an HTML website, Markdown report, Word doc, PowerPoint
            deck, or Excel sheet — or when you click <strong>New Artifact</strong> — it appears
            right here automatically.
          </p>
        </div>
      ) : (
        <div className="artifacts-grid">
          {filtered.map((item) => {
            const meta = KIND_META[item.kind] ?? KIND_META.file;
            const sizeText = formatArtifactBytes(item.sizeBytes);
            return (
              <article key={item.id} className="artifact-card">
                <div className="artifact-card-top">
                  <span
                    className="routine-cat-badge"
                    style={{ color: meta.accent, borderColor: `${meta.accent}44` }}
                  >
                    {meta.label}
                  </span>
                  <button
                    type="button"
                    className={`icon-btn artifact-pin-btn ${item.pinned ? "pinned" : ""}`}
                    title={item.pinned ? "Unpin artifact" : "Pin artifact"}
                    disabled={isIncognito}
                    onClick={() => void onTogglePin(item.id)}
                  >
                    <IconStar size={13} filled={Boolean(item.pinned)} />
                  </button>
                </div>

                <h3>{item.title}</h3>
                <code className="artifact-filename">{item.fileName}</code>
                {item.description && <p className="artifact-desc">{item.description}</p>}

                <div className="routine-card-meta">
                  {sizeText && <span className="routine-meta-item">{sizeText}</span>}
                  {sizeText && <span className="routine-meta-dot">·</span>}
                  <span className="routine-meta-item">{formatRelative(item.updatedAt)}</span>
                </div>

                <div className="routine-card-actions">
                  <button
                    type="button"
                    className="primary-btn routine-run-btn"
                    onClick={() =>
                      item.kind === "website" || item.kind === "markdown" || item.kind === "code"
                        ? void handleOpenPreview(item)
                        : void onOpenArtifact(item.id, "reader")
                    }
                  >
                    <span>{item.kind === "website" ? "Preview Site" : "Open"}</span>
                  </button>

                  <div className="routine-card-secondary">
                    <button
                      type="button"
                      className="secondary-btn routine-sm-btn"
                      title="Open in new tab"
                      onClick={() => void onOpenArtifact(item.id, "tab")}
                    >
                      <IconExternalLink size={12} />
                      <span>Tab</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Reveal in folder"
                      onClick={() => void onOpenArtifact(item.id, "folder")}
                    >
                      <IconFolder size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn routine-del-btn"
                      title="Remove from vault"
                      disabled={isIncognito}
                      onClick={() => void onDeleteArtifact(item.id, false)}
                    >
                      <IconTrash size={13} />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
