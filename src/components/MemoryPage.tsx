import React, { useEffect, useMemo, useState } from "react";
import type { MemoryAreaView, MemoryEntryView, MemoryStateSnapshot } from "../../shared/types";
import { IconArchive, IconBrain, IconCheck, IconDownload, IconPlus, IconSearch, IconShield } from "./Icons";

type MemoryTab = "tentative" | "observed" | "stated" | "archive" | "skills";

const AREAS: MemoryAreaView[] = ["about", "preferences", "people", "routines", "lessons"];

export interface MemoryPageProps {
  isIncognito?: boolean;
  onNavigate?: (url: string) => void;
}

const EMPTY_STATE: MemoryStateSnapshot = {
  entries: [],
  archive: [],
  byteSize: 0,
  liveByteSize: 0,
  maxBytes: 262_144,
  curatorConfigured: false,
  skills: [],
};

export const MemoryPage: React.FC<MemoryPageProps> = ({ isIncognito = false }) => {
  const api = window.vizzardAPI;
  const [state, setState] = useState<MemoryStateSnapshot>(EMPTY_STATE);
  const [tab, setTab] = useState<MemoryTab>("stated");
  const [query, setQuery] = useState("");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [areaDraft, setAreaDraft] = useState<MemoryAreaView>("about");
  const [titleDraft, setTitleDraft] = useState("");
  const [textDraft, setTextDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!api || isIncognito) return;
    let active = true;
    const unsub = api.subscribeState("memory.state", (snap) => {
      if (active) setState(snap);
    });
    void api
      .invoke("memory:get-state", {})
      .then((raw) => {
        const snap = raw as MemoryStateSnapshot | undefined;
        if (active && snap && Array.isArray(snap.entries)) setState(snap);
      })
      .catch(() => {
        void api
          .getStateSnapshot("memory.state")
          .then((snap) => {
            if (active && snap) setState(snap);
          })
          .catch(() => {});
      });
    return () => {
      active = false;
      unsub();
    };
  }, [api, isIncognito]);

  const counts = useMemo(
    () => ({
      tentative: state.entries.filter((e) => e.status === "tentative").length,
      observed: state.entries.filter((e) => e.status === "observed").length,
      stated: state.entries.filter((e) => e.status === "stated").length,
      archive: state.archive.length,
      skills: state.skills.length,
    }),
    [state],
  );

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list =
      tab === "archive"
        ? state.archive
        : tab === "skills"
          ? []
          : state.entries.filter((e) => e.status === tab);
    if (!q) return list;
    return list.filter(
      (e) =>
        e.slug.toLowerCase().includes(q) ||
        e.title.toLowerCase().includes(q) ||
        e.area.toLowerCase().includes(q) ||
        e.text.toLowerCase().includes(q),
    );
  }, [state, tab, query]);

  const runAction = async (label: string, fn: () => Promise<{ ok?: boolean; error?: string; summary?: string }>) => {
    if (isIncognito || busy) return;
    setBusy(true);
    setErrorMsg("");
    setStatusMsg("");
    try {
      const res = await fn();
      if (res && res.ok === false) {
        setErrorMsg(res.error || `${label} failed.`);
      } else {
        setStatusMsg(res?.summary || `${label} complete.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!api || !textDraft.trim()) return;
    await runAction("Save memory", async () => {
      const res = (await api.invoke("memory:add", {
        area: areaDraft,
        title: titleDraft.trim() || undefined,
        text: textDraft.trim(),
      })) as { ok?: boolean; error?: string };
      if (res?.ok !== false) {
        setTitleDraft("");
        setTextDraft("");
        setTab("stated");
      }
      return res;
    });
  };

  const startEdit = (entry: MemoryEntryView) => {
    setEditingId(entry.id);
    setEditText(entry.text);
    setErrorMsg("");
  };

  const saveEdit = async (entryId: string) => {
    if (!api) return;
    await runAction("Update memory", async () => {
      const res = (await api.invoke("memory:update", { id: entryId, text: editText })) as {
        ok?: boolean;
        error?: string;
      };
      if (res?.ok !== false) setEditingId(null);
      return res;
    });
  };

  const usagePct = Math.min(100, Math.round((state.byteSize / Math.max(1, state.maxBytes)) * 100));

  if (isIncognito) {
    return (
      <div className="internal-page" style={{ padding: 32, maxWidth: 880, margin: "0 auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <IconShield size={20} />
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>Memory Disabled in Incognito</h1>
        </div>
        <p style={{ opacity: 0.78, lineHeight: 1.55 }}>
          Vizzard never reads, learns, exports, or modifies personal memory inside an Incognito session.
        </p>
      </div>
    );
  }

  return (
    <div className="internal-page" style={{ padding: 28, maxWidth: 980, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 16, flexWrap: "wrap", marginBottom: 18 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <IconBrain size={20} />
            <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>Personal Memory</h1>
          </div>
          <p style={{ opacity: 0.74, fontSize: 13, marginTop: 6 }}>
            Owner-only firewall: inferred notes require verbatim user-message quote proof. Secrets and card numbers are always blocked.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="pill-btn"
            disabled={busy || !api}
            onClick={() =>
              void runAction("Lint", async () => {
                const res = (await api!.invoke("memory:lint", {})) as { ok?: boolean; report?: { totalChanges: number; expiredCount: number; staleCount: number; duplicateCount: number } };
                return {
                  ok: res?.ok !== false,
                  summary: res?.report
                    ? `Linted: ${res.report.expiredCount} expired, ${res.report.staleCount} stale, ${res.report.duplicateCount} duplicate.`
                    : "Memory lint finished.",
                };
              })
            }
          >
            <IconShield size={13} /> Lint
          </button>
          <button
            type="button"
            className="pill-btn"
            disabled={busy || !api}
            onClick={() =>
              void runAction("Import MEMORY.md", async () => {
                const res = (await api!.invoke("memory:import-markdown", {})) as { ok?: boolean; cancelled?: boolean; added?: number; skipped?: number; error?: string };
                if (res?.cancelled) return { ok: true, summary: "Import cancelled." };
                return {
                  ok: res?.ok !== false,
                  error: res?.error,
                  summary: `Imported ${res?.added ?? 0} notes (${res?.skipped ?? 0} skipped).`,
                };
              })
            }
          >
            <IconPlus size={13} /> Import
          </button>
          <button
            type="button"
            className="pill-btn"
            disabled={busy || !api}
            onClick={() =>
              void runAction("Export MEMORY.md", async () => {
                const res = (await api!.invoke("memory:export-markdown", {})) as { ok?: boolean; cancelled?: boolean; error?: string };
                if (res?.cancelled) return { ok: true, summary: "Export cancelled." };
                return { ok: res?.ok !== false, error: res?.error, summary: "Exported MEMORY.md." };
              })
            }
          >
            <IconDownload size={13} /> Export
          </button>
        </div>
      </div>

      <div style={{ marginBottom: 18 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, opacity: 0.78, marginBottom: 6 }}>
          <span>Tree budget: {(state.byteSize / 1024).toFixed(1)} KiB / {(state.maxBytes / 1024).toFixed(0)} KiB ({usagePct}%)</span>
          <span>Live: {(state.liveByteSize / 1024).toFixed(1)} KiB</span>
        </div>
        <div style={{ height: 6, borderRadius: 999, background: "rgba(128,128,128,0.2)", overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${usagePct}%`, background: usagePct > 85 ? "#ef4444" : "var(--accent, #6366f1)", transition: "width 180ms ease" }} />
        </div>
      </div>

      {statusMsg && <div role="status" style={{ fontSize: 12.5, padding: "8px 12px", borderRadius: 8, background: "rgba(16,185,129,0.14)", marginBottom: 12 }}>{statusMsg}</div>}
      {errorMsg && <div role="alert" style={{ fontSize: 12.5, padding: "8px 12px", borderRadius: 8, background: "rgba(239,68,68,0.14)", marginBottom: 12 }}>{errorMsg}</div>}

      <form onSubmit={(e) => void handleAdd(e)} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 18, padding: 12, borderRadius: 12, border: "1px solid rgba(128,128,128,0.22)" }}>
        <select
          value={areaDraft}
          onChange={(e) => setAreaDraft(e.target.value as MemoryAreaView)}
          aria-label="Memory area"
          style={{ padding: "7px 10px", borderRadius: 8, background: "transparent", color: "inherit", border: "1px solid rgba(128,128,128,0.3)" }}
        >
          {AREAS.map((a) => (
            <option key={a} value={a}>{a}</option>
          ))}
        </select>
        <input
          type="text"
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          placeholder="Short label (optional)"
          style={{ flex: "0 1 180px", padding: "7px 10px", borderRadius: 8, background: "transparent", color: "inherit", border: "1px solid rgba(128,128,128,0.3)" }}
        />
        <input
          type="text"
          value={textDraft}
          onChange={(e) => setTextDraft(e.target.value)}
          placeholder="Add a durable fact, preference, routine, or lesson..."
          style={{ flex: "1 1 260px", padding: "7px 10px", borderRadius: 8, background: "transparent", color: "inherit", border: "1px solid rgba(128,128,128,0.3)" }}
        />
        <button type="submit" className="pill-btn primary" disabled={busy || !textDraft.trim()}>
          <IconPlus size={13} /> Save
        </button>
      </form>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 14 }}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(["tentative", "observed", "stated", "archive", "skills"] as MemoryTab[]).map((t) => (
            <button
              key={t}
              type="button"
              className={`pill-btn${tab === t ? " primary" : ""}`}
              onClick={() => setTab(t)}
            >
              {t === "archive" && <IconArchive size={12} />}
              {t.charAt(0).toUpperCase() + t.slice(1)} ({counts[t]})
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 10px", borderRadius: 8, border: "1px solid rgba(128,128,128,0.28)" }}>
          <IconSearch size={13} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter memory..."
            style={{ background: "transparent", border: "none", outline: "none", color: "inherit", fontSize: 13 }}
          />
        </div>
      </div>

      {tab === "skills" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {state.skills.length === 0 ? (
            <div style={{ opacity: 0.7, padding: 20 }}>No learned or built-in skills available.</div>
          ) : (
            state.skills.map((sk) => (
              <div key={`${sk.source}:${sk.name}`} style={{ padding: 12, borderRadius: 10, border: "1px solid rgba(128,128,128,0.2)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600, fontSize: 13.5 }}>
                  <span>/{sk.name}</span>
                  <span style={{ fontSize: 11, opacity: 0.65 }}>{sk.source}</span>
                </div>
                <div style={{ fontSize: 12.5, opacity: 0.8, marginTop: 4 }}>{sk.description}</div>
              </div>
            ))
          )}
        </div>
      ) : visibleEntries.length === 0 ? (
        <div style={{ opacity: 0.7, padding: 24, textAlign: "center", borderRadius: 12, border: "1px dashed rgba(128,128,128,0.28)" }}>
          No {tab} entries yet.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {visibleEntries.map((entry) => (
            <div key={entry.id} style={{ padding: 14, borderRadius: 12, border: "1px solid rgba(128,128,128,0.22)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 13.5 }}>{entry.title}</strong>
                  <span style={{ fontSize: 11, opacity: 0.68 }}>{entry.area}/{entry.slug}</span>
                  <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 999, background: "rgba(128,128,128,0.16)" }}>{entry.origin}</span>
                  {entry.archiveReason && (
                    <span style={{ fontSize: 11, opacity: 0.75 }}>({entry.archiveReason})</span>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  {tab !== "archive" && entry.status !== "stated" && (
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={busy || !api}
                      onClick={() =>
                        void runAction("Confirm", async () => {
                          return (await api!.invoke("memory:confirm", { id: entry.id })) as { ok?: boolean; error?: string };
                        })
                      }
                    >
                      <IconCheck size={12} /> Confirm
                    </button>
                  )}
                  {tab !== "archive" && editingId !== entry.id && (
                    <button type="button" className="pill-btn" disabled={busy} onClick={() => startEdit(entry)}>
                      Edit
                    </button>
                  )}
                  {tab !== "archive" ? (
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={busy || !api}
                      onClick={() =>
                        void runAction("Archive", async () => {
                          return (await api!.invoke("memory:archive", { id: entry.id })) as { ok?: boolean };
                        })
                      }
                    >
                      Archive
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={busy || !api}
                      onClick={() =>
                        void runAction("Restore", async () => {
                          return (await api!.invoke("memory:restore", { id: entry.id })) as { ok?: boolean };
                        })
                      }
                    >
                      Restore
                    </button>
                  )}
                  <button
                    type="button"
                    className="pill-btn"
                    disabled={busy || !api}
                    onClick={() =>
                      void runAction("Forget", async () => {
                        return (await api!.invoke("memory:delete", { id: entry.id })) as { ok?: boolean };
                      })
                    }
                  >
                    Forget
                  </button>
                </div>
              </div>

              {editingId === entry.id ? (
                <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                  <input
                    type="text"
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    style={{ flex: 1, padding: "6px 10px", borderRadius: 8, background: "transparent", color: "inherit", border: "1px solid rgba(128,128,128,0.35)" }}
                  />
                  <button type="button" className="pill-btn primary" disabled={busy} onClick={() => void saveEdit(entry.id)}>
                    Save
                  </button>
                  <button type="button" className="pill-btn" onClick={() => setEditingId(null)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <div style={{ fontSize: 13, lineHeight: 1.5 }}>{entry.text}</div>
              )}

              {entry.quote && (
                <div style={{ fontSize: 11.5, opacity: 0.7, marginTop: 8, fontStyle: "italic" }}>
                  Source quote: "{entry.quote}"
                </div>
              )}
              <div style={{ fontSize: 11, opacity: 0.6, marginTop: 6 }}>
                Updated {entry.updatedAt.slice(0, 10)} · {entry.sources.length} source(s){entry.expires ? ` · expires ${entry.expires}` : ""}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
