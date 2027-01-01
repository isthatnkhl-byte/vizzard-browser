import React, { useMemo, useState } from "react";
import {
  formatRoutineScheduleLabel,
  slugifyRoutineCommand,
  STARTER_ROUTINES,
  type RoutineCategory,
  type RoutineRecord,
  type RoutineScheduleKind,
  type StarterRoutineTemplate,
} from "../../shared/routines";
import {
  IconCheck,
  IconClock,
  IconPlay,
  IconPlus,
  IconSparkles,
  IconTrash,
} from "./Icons";

interface RoutinesPageProps {
  routines: RoutineRecord[];
  companionName: string;
  isIncognito?: boolean;
  onSaveRoutine: (
    routine: Partial<RoutineRecord> & { name: string; prompt: string },
  ) => Promise<void> | void;
  onDeleteRoutine: (id: string) => Promise<void> | void;
  onRunRoutine: (id: string) => Promise<void> | void;
}

const CATEGORY_LABELS: Record<RoutineCategory, { label: string; accent: string }> = {
  briefing: { label: "Briefing", accent: "#2563eb" },
  research: { label: "Research", accent: "#7c3aed" },
  inbox: { label: "Inbox & Ops", accent: "#d97706" },
  dev: { label: "Dev & QA", accent: "#0d9488" },
  custom: { label: "Custom", accent: "#c26b67" },
};

const WEEKDAY_OPTIONS = [
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
  { value: 0, label: "Sunday" },
];

function formatRelativeTime(ts?: number): string {
  if (!ts) return "Never run";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

export const RoutinesPage: React.FC<RoutinesPageProps> = ({
  routines,
  companionName,
  isIncognito,
  onSaveRoutine,
  onDeleteRoutine,
  onRunRoutine,
}) => {
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [commandDraft, setCommandDraft] = useState("");
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [promptDraft, setPromptDraft] = useState("");
  const [scheduleDraft, setScheduleDraft] = useState<RoutineScheduleKind>("manual");
  const [timeDraft, setTimeDraft] = useState("09:00");
  const [dayDraft, setDayDraft] = useState(1);
  const [categoryDraft, setCategoryDraft] = useState<RoutineCategory>("custom");
  const [saving, setSaving] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);

  const existingCommands = useMemo(
    () => new Set(routines.map((r) => r.command.toLowerCase())),
    [routines],
  );

  const openCreateEditor = () => {
    setEditingId(null);
    setNameDraft("");
    setCommandDraft("");
    setDescriptionDraft("");
    setPromptDraft("");
    setScheduleDraft("manual");
    setTimeDraft("09:00");
    setDayDraft(1);
    setCategoryDraft("custom");
    setEditorOpen(true);
  };

  const openEditEditor = (r: RoutineRecord) => {
    setEditingId(r.id);
    setNameDraft(r.name);
    setCommandDraft(r.command);
    setDescriptionDraft(r.description);
    setPromptDraft(r.prompt);
    setScheduleDraft(r.schedule);
    setTimeDraft(r.timeOfDay || "09:00");
    setDayDraft(typeof r.dayOfWeek === "number" ? r.dayOfWeek : 1);
    setCategoryDraft(r.category || "custom");
    setEditorOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nameDraft.trim() || !promptDraft.trim() || saving) return;
    setSaving(true);
    try {
      await onSaveRoutine({
        ...(editingId ? { id: editingId } : {}),
        name: nameDraft.trim(),
        command: slugifyRoutineCommand(commandDraft.trim() || nameDraft.trim()),
        description: descriptionDraft.trim(),
        prompt: promptDraft.trim(),
        schedule: scheduleDraft,
        timeOfDay:
          scheduleDraft === "daily" ||
          scheduleDraft === "weekdays" ||
          scheduleDraft === "weekly"
            ? timeDraft
            : undefined,
        dayOfWeek: scheduleDraft === "weekly" ? dayDraft : undefined,
        category: categoryDraft,
        enabled: true,
      });
      setEditorOpen(false);
      setEditingId(null);
    } finally {
      setSaving(false);
    }
  };

  const adoptStarter = async (tpl: StarterRoutineTemplate) => {
    await onSaveRoutine({
      name: tpl.name,
      command: tpl.command,
      description: tpl.description,
      prompt: tpl.prompt,
      schedule: tpl.schedule,
      timeOfDay: tpl.timeOfDay,
      dayOfWeek: tpl.dayOfWeek,
      category: tpl.category,
      enabled: true,
    });
  };

  const handleCopyCommand = (r: RoutineRecord) => {
    const slashText = `/routine ${r.command}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(slashText).catch(() => {});
    }
    setCopiedId(r.id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === r.id ? null : cur));
    }, 1500);
  };

  const handleRun = async (id: string) => {
    setRunningId(id);
    try {
      await onRunRoutine(id);
    } finally {
      window.setTimeout(() => setRunningId((cur) => (cur === id ? null : cur)), 650);
    }
  };

  const previewSlug = slugifyRoutineCommand(commandDraft.trim() || nameDraft.trim() || "my-routine");

  return (
    <div className="routines-page">
      <header className="routines-hero">
        <div className="routines-hero-copy">
          <div className="routines-kicker">
            <IconSparkles size={13} />
            <span>Workspace Automations · Slash Command Ready</span>
          </div>
          <h1>Routines</h1>
          <p>
            Save repeatable workflows for {companionName} in this workspace. Run any routine with
            one click below or type <code>/routine &lt;name&gt;</code> in chat.
          </p>
        </div>

        <div className="routines-hero-actions">
          <button
            type="button"
            className="primary-btn routines-new-btn"
            disabled={isIncognito}
            onClick={openCreateEditor}
          >
            <IconPlus size={14} />
            <span>New Routine</span>
          </button>
        </div>
      </header>

      {isIncognito && (
        <div className="routines-banner">
          Routines are read-only in Incognito windows so nothing is written to disk.
        </div>
      )}

      {editorOpen && (
        <form className="routines-editor-card" onSubmit={(e) => void handleSave(e)}>
          <div className="routines-editor-head">
            <strong>{editingId ? "Edit Routine" : "Create Workspace Routine"}</strong>
            <span className="routines-slash-preview">/routine {previewSlug}</span>
          </div>

          <div className="routines-form-grid">
            <label className="routines-field">
              <span>Routine name</span>
              <input
                type="text"
                required
                maxLength={120}
                placeholder="e.g. Morning Executive Briefing"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
              />
            </label>

            <label className="routines-field">
              <span>Slash trigger (optional)</span>
              <input
                type="text"
                maxLength={40}
                placeholder={previewSlug}
                value={commandDraft}
                onChange={(e) => setCommandDraft(e.target.value)}
              />
            </label>
          </div>

          <label className="routines-field">
            <span>Short description</span>
            <input
              type="text"
              maxLength={240}
              placeholder="What this routine accomplishes in one sentence..."
              value={descriptionDraft}
              onChange={(e) => setDescriptionDraft(e.target.value)}
            />
          </label>

          <label className="routines-field">
            <span>Instructions for {companionName}</span>
            <textarea
              rows={4}
              required
              maxLength={12000}
              placeholder={`Describe the exact steps ${companionName} should take when this routine runs...`}
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
            />
          </label>

          <div className="routines-form-grid three">
            <label className="routines-field">
              <span>Category</span>
              <select
                value={categoryDraft}
                onChange={(e) => setCategoryDraft(e.target.value as RoutineCategory)}
              >
                <option value="briefing">Briefing</option>
                <option value="research">Research</option>
                <option value="inbox">Inbox &amp; Ops</option>
                <option value="dev">Dev &amp; QA</option>
                <option value="custom">Custom</option>
              </select>
            </label>

            <label className="routines-field">
              <span>Cadence</span>
              <select
                value={scheduleDraft}
                onChange={(e) => setScheduleDraft(e.target.value as RoutineScheduleKind)}
              >
                <option value="manual">Manual (/routine)</option>
                <option value="daily">Daily</option>
                <option value="weekdays">Weekdays</option>
                <option value="weekly">Weekly</option>
                <option value="on_startup">On workspace open</option>
              </select>
            </label>

            {(scheduleDraft === "daily" ||
              scheduleDraft === "weekdays" ||
              scheduleDraft === "weekly") && (
              <label className="routines-field">
                <span>Preferred time</span>
                <input
                  type="time"
                  value={timeDraft}
                  onChange={(e) => setTimeDraft(e.target.value)}
                />
              </label>
            )}
          </div>

          {scheduleDraft === "weekly" && (
            <label className="routines-field" style={{ maxWidth: 220 }}>
              <span>Day of week</span>
              <select
                value={dayDraft}
                onChange={(e) => setDayDraft(Number(e.target.value))}
              >
                {WEEKDAY_OPTIONS.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="routines-editor-actions">
            <button
              type="button"
              className="secondary-btn"
              onClick={() => {
                setEditorOpen(false);
                setEditingId(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary-btn"
              disabled={saving || !nameDraft.trim() || !promptDraft.trim()}
            >
              <IconCheck size={14} />
              <span>{saving ? "Saving..." : editingId ? "Save Changes" : "Create Routine"}</span>
            </button>
          </div>
        </form>
      )}

      <section className="routines-section">
        <div className="routines-section-head">
          <h2>Saved in this workspace</h2>
          <span className="routines-count-pill">{routines.length}</span>
        </div>

        {routines.length === 0 ? (
          <div className="routines-empty">
            <strong>No routines saved yet</strong>
            <p>
              Create a custom routine or pick a ready-made template below to start running
              repeatable workflows with <code>/routine</code>.
            </p>
          </div>
        ) : (
          <div className="routines-grid">
            {routines.map((r) => {
              const cat = CATEGORY_LABELS[r.category] ?? CATEGORY_LABELS.custom;
              return (
                <article
                  key={r.id}
                  className={`routine-card ${r.enabled ? "" : "is-disabled"}`}
                >
                  <div className="routine-card-top">
                    <span
                      className="routine-cat-badge"
                      style={{ color: cat.accent, borderColor: `${cat.accent}44` }}
                    >
                      {cat.label}
                    </span>
                    <button
                      type="button"
                      className="routine-cmd-pill"
                      title="Copy slash command"
                      onClick={() => handleCopyCommand(r)}
                    >
                      {copiedId === r.id ? "Copied" : `/routine ${r.command}`}
                    </button>
                  </div>

                  <h3>{r.name}</h3>
                  <p className="routine-card-desc">
                    {r.description || r.prompt.slice(0, 140)}
                  </p>

                  <div className="routine-card-meta">
                    <span className="routine-meta-item">
                      <IconClock size={12} />
                      <span>{formatRoutineScheduleLabel(r)}</span>
                    </span>
                    <span className="routine-meta-dot">·</span>
                    <span className="routine-meta-item">
                      {r.runCount} {r.runCount === 1 ? "run" : "runs"}
                    </span>
                    <span className="routine-meta-dot">·</span>
                    <span className="routine-meta-item">
                      {formatRelativeTime(r.lastRunAt)}
                    </span>
                  </div>

                  <div className="routine-card-actions">
                    <button
                      type="button"
                      className="primary-btn routine-run-btn"
                      disabled={runningId === r.id}
                      onClick={() => void handleRun(r.id)}
                    >
                      <IconPlay size={12} />
                      <span>{runningId === r.id ? "Launching..." : "Run Now"}</span>
                    </button>

                    <div className="routine-card-secondary">
                      <button
                        type="button"
                        className="secondary-btn routine-sm-btn"
                        disabled={isIncognito}
                        onClick={() =>
                          void onSaveRoutine({ ...r, enabled: !r.enabled })
                        }
                      >
                        {r.enabled ? "Pause" : "Resume"}
                      </button>
                      <button
                        type="button"
                        className="secondary-btn routine-sm-btn"
                        disabled={isIncognito}
                        onClick={() => openEditEditor(r)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="icon-btn routine-del-btn"
                        title="Delete routine"
                        disabled={isIncognito}
                        onClick={() => void onDeleteRoutine(r.id)}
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
      </section>

      <section className="routines-section">
        <div className="routines-section-head">
          <h2>Starter Templates</h2>
          <span className="routines-section-sub">One-click workspace routines</span>
        </div>

        <div className="routines-starter-grid">
          {STARTER_ROUTINES.map((tpl) => {
            const cat = CATEGORY_LABELS[tpl.category];
            const alreadyAdded = existingCommands.has(tpl.command.toLowerCase());
            return (
              <div key={tpl.id} className="routine-starter-card">
                <div className="routine-card-top">
                  <span
                    className="routine-cat-badge"
                    style={{ color: cat.accent, borderColor: `${cat.accent}44` }}
                  >
                    {cat.label}
                  </span>
                  <span className="routine-schedule-tag">
                    {formatRoutineScheduleLabel(tpl)}
                  </span>
                </div>
                <strong>{tpl.name}</strong>
                <p>{tpl.description}</p>
                <div className="routine-starter-foot">
                  <code>/routine {tpl.command}</code>
                  <button
                    type="button"
                    className={alreadyAdded ? "secondary-btn routine-sm-btn" : "primary-btn routine-sm-btn"}
                    disabled={isIncognito || alreadyAdded}
                    onClick={() => void adoptStarter(tpl)}
                  >
                    {alreadyAdded ? (
                      <>
                        <IconCheck size={12} />
                        <span>Added</span>
                      </>
                    ) : (
                      <>
                        <IconPlus size={12} />
                        <span>Add</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
};
