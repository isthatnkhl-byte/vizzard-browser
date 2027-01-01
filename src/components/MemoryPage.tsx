import React, { useEffect, useMemo, useState } from "react";
import type { LearnedSkillView, MemoryAreaView, MemoryEntryView, MemoryStateSnapshot } from "../../shared/types";
import { IconArchive, IconBrain, IconCheck, IconDownload, IconPlus, IconSearch, IconShield } from "./Icons";

type MemoryTab = "all" | "stated" | "observed" | "tentative" | "archive" | "skills";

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
  const [tab, setTab] = useState<MemoryTab>("all");
  const [query, setQuery] = useState("");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [areaDraft, setAreaDraft] = useState<MemoryAreaView>("about");
  const [titleDraft, setTitleDraft] = useState("");
  const [textDraft, setTextDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editingSkillName, setEditingSkillName] = useState<string | null>(null);
  const [skillDescDraft, setSkillDescDraft] = useState("");
  const [skillBodyDraft, setSkillBodyDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const refreshLiveState = () => {
    if (!api || isIncognito) return;
    void api
      .invoke("memory:get-state", {})
      .then((raw) => {
        const snap = raw as MemoryStateSnapshot | undefined;
        if (snap && Array.isArray(snap.entries)) setState(snap);
      })
      .catch(() => {});
  };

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
      all: state.entries.length,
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
      tab === "all"
        ? state.entries
        : tab === "archive"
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

  const startEditSkill = (sk: LearnedSkillView) => {
    setEditingSkillName(sk.name);
    setSkillDescDraft(sk.description);
    setSkillBodyDraft(sk.body);
    setErrorMsg("");
  };

  const saveEditSkill = async (skillName: string) => {
    if (!api) return;
    await runAction("Update skill", async () => {
      const res = (await api.invoke("memory:edit-learned-skill", {
        name: skillName,
        description: skillDescDraft.trim(),
        body: skillBodyDraft.trim(),
      })) as { ok?: boolean; error?: string };
      if (res?.ok !== false) setEditingSkillName(null);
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
    <div className="vz-page-shell" style={{ maxWidth: 980 }}>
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

      <div className="vz-kpi-grid" style={{ marginBottom: 16 }}>
        <div className="vz-kpi-card">
          <span className="vz-kpi-label">Active Memory</span>
          <span className="vz-kpi-value">{counts.all}</span>
          <span className="vz-kpi-sub">
            {counts.stated} stated • {counts.observed} observed • {counts.tentative} tentative
          </span>
        </div>
        <div className="vz-kpi-card">
          <span className="vz-kpi-label">Agent Skills</span>
          <span className="vz-kpi-value">{counts.skills}</span>
          <span className="vz-kpi-sub">Live built-in &amp; learned workflows</span>
        </div>
        <div className="vz-kpi-card">
          <span className="vz-kpi-label">Auto-Learning</span>
          <span className="vz-kpi-value" style={{ fontSize: 16 }}>
            {state.curatorConfigured ? "Active" : "Manual"}
          </span>
          <span className="vz-kpi-sub">
            {counts.archive} archived • {usagePct}% budget used
          </span>
        </div>
      </div>

      <div style={{ marginBottom: 18 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, opacity: 0.78, marginBottom: 6 }}>
          <span>Tree budget: {(state.byteSize / 1024).toFixed(1)} KiB / {(state.maxBytes / 1024).toFixed(0)} KiB ({usagePct}%)</span>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span>Live: {(state.liveByteSize / 1024).toFixed(1)} KiB</span>
            <button type="button" className="vz-btn" style={{ height: 24, fontSize: 11, padding: "0 10px" }} onClick={refreshLiveState}>
              Refresh
            </button>
          </div>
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
        <div className="vz-segmented" role="tablist">
          {(["all", "stated", "observed", "tentative", "archive", "skills"] as MemoryTab[]).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={`vz-seg-btn ${tab === t ? "active" : ""}`}
              onClick={() => setTab(t)}
            >
              {t === "archive" && <IconArchive size={12} />}
              {t.charAt(0).toUpperCase() + t.slice(1)} ({counts[t]})
            </button>
          ))}
        </div>
        <div className="vz-search-field" style={{ minWidth: 220 }}>
          <IconSearch size={13} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter memory..."
          />
        </div>
      </div>

      {tab === "skills" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {(state.learnedSkills?.length ?? 0) > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 600, opacity: 0.72, letterSpacing: "0.02em", textTransform: "uppercase" }}>
                Learned Procedural Skills ({state.learnedSkills!.length})
              </div>
              {state.learnedSkills!.map((sk) => (
                <div key={`learned:${sk.name}`} style={{ padding: 14, borderRadius: 12, border: "1px solid rgba(128,128,128,0.24)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13.5 }}>/{sk.name}</strong>
                      <span style={{ fontSize: 11, opacity: 0.68 }}>v{sk.version}</span>
                      {sk.overlayFor && (
                        <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 999, background: "rgba(128,128,128,0.16)" }}>
                          refines /{sk.overlayFor}
                        </span>
                      )}
                      {sk.edited && (
                        <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 999, background: "rgba(16,185,129,0.16)" }}>
                          Owner-locked
                        </span>
                      )}
                      {sk.stale && (
                        <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 999, background: "rgba(239,68,68,0.16)" }}>
                          Stale ({sk.failures} failures)
                        </span>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {editingSkillName !== sk.name && (
                        <button type="button" className="pill-btn" disabled={busy} onClick={() => startEditSkill(sk)}>
                          Edit
                        </button>
                      )}
                      {sk.history.length > 0 && (
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={busy || !api}
                          onClick={() => {
                            const prevSnap = sk.history[sk.history.length - 1]!;
                            void runAction(`Rollback /${sk.name} to v${prevSnap.version}`, async () => {
                              return (await api!.invoke("memory:rollback-learned-skill", {
                                name: sk.name,
                                version: prevSnap.version,
                              })) as { ok?: boolean; error?: string };
                            });
                          }}
                        >
                          Rollback to v{sk.history[sk.history.length - 1]!.version}
                        </button>
                      )}
                      <button
                        type="button"
                        className="pill-btn"
                        disabled={busy || !api}
                        onClick={() =>
                          void runAction(`Delete /${sk.name}`, async () => {
                            return (await api!.invoke("memory:delete-learned-skill", { name: sk.name })) as { ok?: boolean; error?: string };
                          })
                        }
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                  {editingSkillName === sk.name ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
                      <input
                        type="text"
                        value={skillDescDraft}
                        onChange={(e) => setSkillDescDraft(e.target.value)}
                        placeholder="Single-line description (max 200 chars)"
                        style={{ padding: "6px 10px", borderRadius: 8, background: "transparent", color: "inherit", border: "1px solid rgba(128,128,128,0.35)" }}
                      />
                      <textarea
                        rows={4}
                        value={skillBodyDraft}
                        onChange={(e) => setSkillBodyDraft(e.target.value)}
                        placeholder="Reusable procedure instructions"
                        style={{ padding: "8px 10px", borderRadius: 8, background: "transparent", color: "inherit", border: "1px solid rgba(128,128,128,0.35)", fontFamily: "inherit", fontSize: 12.5 }}
                      />
                      <div style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="pill-btn primary" disabled={busy} onClick={() => void saveEditSkill(sk.name)}>
                          Save & Lock
                        </button>
                        <button type="button" className="pill-btn" onClick={() => setEditingSkillName(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div style={{ fontSize: 12.5, opacity: 0.84, marginTop: 6 }}>{sk.description}</div>
                      <pre style={{ fontSize: 11.5, opacity: 0.72, marginTop: 6, whiteSpace: "pre-wrap", fontFamily: "inherit", marginBottom: 0 }}>
                        {sk.body.slice(0, 420)}{sk.body.length > 420 ? "..." : ""}
                      </pre>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}

          {(() => {
            const learnedNameSet = new Set(
              (state.learnedSkills ?? []).map((ls) => ls.name.toLowerCase()),
            );
            const otherSkills = state.skills.filter(
              (sk) => !learnedNameSet.has(sk.name.toLowerCase()),
            );
            if (otherSkills.length === 0 && (state.learnedSkills?.length ?? 0) === 0) {
              return <div style={{ opacity: 0.7, padding: 20 }}>No learned or built-in skills available.</div>;
            }
            return otherSkills.map((sk) => (
              <div key={`${sk.source}:${sk.name}`} style={{ padding: 12, borderRadius: 10, border: "1px solid rgba(128,128,128,0.2)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600, fontSize: 13.5 }}>
                  <span>/{sk.name}</span>
                  <span style={{ fontSize: 11, opacity: 0.65 }}>{sk.source}</span>
                </div>
                <div style={{ fontSize: 12.5, opacity: 0.8, marginTop: 4 }}>{sk.description}</div>
              </div>
            ));
          })()}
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
