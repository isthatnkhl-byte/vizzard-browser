import React, { useEffect, useMemo, useRef, useState } from "react";
import type { OwnerCompanionProfile } from "../../shared/types";
import { resolveCompanionDisplayName } from "../../shared/companionPersonas";
import { Companion3D } from "./Companion3D";
import { IconArrowRight, IconCheck, IconClose } from "./Icons";
import {
  CUSTOM_COMPANION_ANIMATIONS,
  type CompanionActivity,
} from "../three/companionModels";

export interface WelcomeStoryOverlayProps {
  open: boolean;
  workspaceName: string;
  isIsolatedWorkspace?: boolean;
  initialProfile?: Partial<OwnerCompanionProfile> | null;
  initialCompanionName?: string;
  onComplete: (profile: OwnerCompanionProfile, skipped?: boolean) => Promise<void> | void;
  onDismiss: () => void;
}

type StoryFieldKey = Exclude<keyof OwnerCompanionProfile, "completedAt">;

interface StoryChapter {
  id: StoryFieldKey;
  chapterTitle: string;
  activity: CompanionActivity;
  badge: string;
  getQuestion: (draft: OwnerCompanionProfile) => string;
  getSubtitle: (draft: OwnerCompanionProfile) => string;
  placeholder: string;
  suggestions?: readonly string[];
  multiAppend?: boolean;
  multiline?: boolean;
  maxLength: number;
}

const EMPTY_PROFILE: OwnerCompanionProfile = {
  ownerName: "",
  companionName: "",
  roleOrWork: "",
  primaryGoals: "",
  communicationStyle: "",
  workingHours: "",
  preferredTools: "",
  favoriteTopics: "",
  autonomyPreference: "",
  boundaries: "",
};

const STORY_CHAPTERS: readonly StoryChapter[] = [
  {
    id: "ownerName",
    chapterTitle: "Introduction",
    activity: "wave_double",
    badge: "Personal Identity",
    getQuestion: () => "Welcome to your workspace. What should I call you?",
    getSubtitle: () =>
      "I will address you formally and remember your preferences locally across this workspace.",
    placeholder: "Your preferred name (e.g. Krishna, Alex, Dr. Rao)...",
    maxLength: 80,
  },
  {
    id: "companionName",
    chapterTitle: "Naming Your Companion",
    activity: "heart_hands",
    badge: "Companion Name",
    getQuestion: (d) =>
      d.ownerName
        ? `Pleasure to meet you, ${d.ownerName}. What would you like to name me?`
        : "Before we begin, what would you like to name me?",
    getSubtitle: () =>
      "Choose a formal name you enjoy working with. I will use it across the sidebar, browser overlays, and every conversation.",
    placeholder: "Give me a name (e.g. Nova, Atlas, Aria, Clara)...",
    suggestions: ["Nova", "Atlas", "Aria", "Clara", "Orion", "Sage"],
    maxLength: 40,
  },
  {
    id: "roleOrWork",
    chapterTitle: "Your Craft",
    activity: "bow",
    badge: "Role & Context",
    getQuestion: (d) => {
      const me = d.companionName || "your companion";
      return d.ownerName
        ? `Thank you, ${d.ownerName} — I will serve formally as ${me}. What do you do?`
        : `I will serve formally as ${me}. What do you do?`;
    },
    getSubtitle: () =>
      "Knowing your profession or studies helps me tailor depth, terminology, and citations immediately.",
    placeholder: "e.g. Software Engineer, Founder, Product Designer, Student...",
    suggestions: [
      "Software Engineer",
      "Founder & Product Builder",
      "Researcher & Analyst",
      "Designer & Creative",
      "Student & Learner",
      "Operations & Finance",
    ],
    maxLength: 240,
  },
  {
    id: "primaryGoals",
    chapterTitle: "Workspace Focus",
    activity: "superhero",
    badge: "Goals & Priorities",
    getQuestion: (d) =>
      d.ownerName
        ? `What are your primary goals in this workspace, ${d.ownerName}?`
        : "What are your primary goals in this workspace?",
    getSubtitle: () =>
      "Share the main projects, habits, or outcomes you want to accelerate here.",
    placeholder: "e.g. Ship product features, compare vendors, manage client research...",
    suggestions: [
      "Deep research & synthesis",
      "Engineering & PR workflows",
      "Inbox, calendar & follow-ups",
      "Market & competitor tracking",
    ],
    multiAppend: true,
    multiline: true,
    maxLength: 300,
  },
  {
    id: "communicationStyle",
    chapterTitle: "Voice & Style",
    activity: "nod_yes",
    badge: "Communication",
    getQuestion: () => "How would you like me to communicate with you?",
    getSubtitle: () =>
      "This guides my response length, structure, and formality on every turn.",
    placeholder: "e.g. Concise bullet points with sources, formal and direct...",
    suggestions: [
      "Concise & executive (BLUF)",
      "Formal, structured & thorough",
      "Warm, calm & step-by-step",
      "Technical & citation-first",
    ],
    maxLength: 200,
  },
  {
    id: "workingHours",
    chapterTitle: "Daily Rhythm",
    activity: "stretch",
    badge: "Schedule",
    getQuestion: () => "When are your peak focus hours or typical work schedule?",
    getSubtitle: () =>
      "Helps me time daily briefings, routines, and gentle reminders around your rhythm.",
    placeholder: "e.g. Weekdays 9:00 AM - 6:00 PM IST, deep work in mornings...",
    suggestions: [
      "Early mornings (7 AM - 12 PM)",
      "Standard work hours (9 AM - 6 PM)",
      "Afternoon & evening sprints",
      "Late-night deep focus",
    ],
    maxLength: 160,
  },
  {
    id: "preferredTools",
    chapterTitle: "Daily Toolkit",
    activity: "dj_groove",
    badge: "Apps & Platforms",
    getQuestion: () => "Which tools, websites, or platforms do you rely on daily?",
    getSubtitle: () =>
      "Select as many as fit or type your own so I recognize your workflow right away.",
    placeholder: "e.g. GitHub, Gmail, Notion, Linear, Google Sheets, Figma...",
    suggestions: [
      "GitHub",
      "Gmail & Calendar",
      "Notion",
      "Linear",
      "Google Sheets",
      "Slack",
      "Figma",
    ],
    multiAppend: true,
    maxLength: 260,
  },
  {
    id: "favoriteTopics",
    chapterTitle: "Topics & Radar",
    activity: "tiptoe_sneak",
    badge: "Interests",
    getQuestion: () => "What topics, industries, or trends should I keep an eye on for you?",
    getSubtitle: () =>
      "Useful for morning briefings, research comparisons, and proactive insights.",
    placeholder: "e.g. AI systems, SaaS startups, macro finance, developer tools...",
    suggestions: [
      "AI & Developer Tools",
      "Startups & Product Strategy",
      "Finance & Markets",
      "Design & Craft",
      "Science & Research",
    ],
    multiAppend: true,
    maxLength: 260,
  },
  {
    id: "autonomyPreference",
    chapterTitle: "Working Together",
    activity: "salute",
    badge: "Autonomy",
    getQuestion: () => "How autonomous should I be when handling routine browser tasks?",
    getSubtitle: () =>
      "Sensitive actions like sign-ins, payments, and external sends always respect your safety gates.",
    placeholder: "e.g. Handle research automatically, ask before form submissions...",
    suggestions: [
      "Ask before important clicks & submits",
      "Draft first, always let me review",
      "Move fast on research, confirm external writes",
      "Guide me step-by-step interactively",
    ],
    maxLength: 200,
  },
  {
    id: "boundaries",
    chapterTitle: "Trust & Boundaries",
    activity: "meditate",
    badge: "Personal Rules",
    getQuestion: (d) =>
      d.ownerName
        ? `Last question, ${d.ownerName}: any personal rules or boundaries I should always respect?`
        : "Last question: are there any personal rules or boundaries I should always respect?",
    getSubtitle: () =>
      "Anything I should never touch, phrasing to avoid, or habits you care strongly about.",
    placeholder: "e.g. Never send emails without approval, keep personal banking off-limits...",
    suggestions: [
      "Never send messages without my explicit review",
      "Keep banking & private accounts strictly off-limits",
      "Always verify facts before stating numbers",
      "Keep responses free of filler or hype",
    ],
    multiAppend: true,
    multiline: true,
    maxLength: 300,
  },
];

export const WelcomeStoryOverlay: React.FC<WelcomeStoryOverlayProps> = ({
  open,
  workspaceName,
  isIsolatedWorkspace,
  initialProfile,
  initialCompanionName,
  onComplete,
  onDismiss,
}) => {
  const [stepIndex, setStepIndex] = useState(0); // 0..9 = 10 questions, 10 = finale summary
  const [saving, setSaving] = useState(false);
  const [manualAnimOverride, setManualAnimOverride] = useState<CompanionActivity | null>(null);
  const [animFilter, setAnimFilter] = useState<"all" | "welcome" | "playful" | "expressive" | "focus">("all");
  const [draft, setDraft] = useState<OwnerCompanionProfile>(() => ({
    ...EMPTY_PROFILE,
    ...(initialProfile ?? {}),
    companionName: initialProfile?.companionName || initialCompanionName || "",
  }));
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("vizzard:modal-overlay", { detail: { open: true } }));
    return () => {
      window.dispatchEvent(new CustomEvent("vizzard:modal-overlay", { detail: { open: false } }));
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setStepIndex(0);
    setSaving(false);
    setManualAnimOverride(null);
    setDraft({
      ...EMPTY_PROFILE,
      ...(initialProfile ?? {}),
      companionName: initialProfile?.companionName || initialCompanionName || "",
    });
  }, [open, initialProfile, initialCompanionName]);

  useEffect(() => {
    if (!open || stepIndex >= STORY_CHAPTERS.length) return;
    const id = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(id);
  }, [open, stepIndex]);

  const isFinale = stepIndex >= STORY_CHAPTERS.length;
  const activeChapter = !isFinale ? STORY_CHAPTERS[stepIndex] : null;
  const liveCompanionName = resolveCompanionDisplayName(draft.companionName, draft);
  const storyDefaultActivity: CompanionActivity = isFinale
    ? "star_jump"
    : activeChapter?.activity ?? "wave_double";
  const activeActivity: CompanionActivity = manualAnimOverride ?? storyDefaultActivity;
  const visibleCustomAnims = useMemo(() => {
    if (animFilter === "all") return CUSTOM_COMPANION_ANIMATIONS;
    return CUSTOM_COMPANION_ANIMATIONS.filter((a) => a.category === animFilter);
  }, [animFilter]);
  const activeAnimMeta = useMemo(
    () => CUSTOM_COMPANION_ANIMATIONS.find((a) => a.id === activeActivity),
    [activeActivity],
  );

  const answeredSummary = useMemo(() => {
    const rows: Array<{ label: string; value: string }> = [];
    if (draft.ownerName.trim()) rows.push({ label: "Owner", value: draft.ownerName.trim() });
    if (draft.companionName.trim())
      rows.push({ label: "Companion Name", value: draft.companionName.trim() });
    if (draft.roleOrWork.trim()) rows.push({ label: "Role & Craft", value: draft.roleOrWork.trim() });
    if (draft.primaryGoals.trim())
      rows.push({ label: "Workspace Goals", value: draft.primaryGoals.trim() });
    if (draft.communicationStyle.trim())
      rows.push({ label: "Communication Style", value: draft.communicationStyle.trim() });
    if (draft.workingHours.trim())
      rows.push({ label: "Focus Rhythm", value: draft.workingHours.trim() });
    if (draft.preferredTools.trim())
      rows.push({ label: "Daily Tools", value: draft.preferredTools.trim() });
    if (draft.favoriteTopics.trim())
      rows.push({ label: "Tracked Topics", value: draft.favoriteTopics.trim() });
    if (draft.autonomyPreference.trim())
      rows.push({ label: "Autonomy", value: draft.autonomyPreference.trim() });
    if (draft.boundaries.trim())
      rows.push({ label: "Personal Rules", value: draft.boundaries.trim() });
    return rows;
  }, [draft]);

  if (!open) return null;

  const currentFieldValue = activeChapter ? draft[activeChapter.id] || "" : "";

  const updateCurrentValue = (value: string) => {
    if (!activeChapter) return;
    setDraft((prev) => ({
      ...prev,
      [activeChapter.id]: value.slice(0, activeChapter.maxLength),
    }));
  };

  const applySuggestion = (chip: string) => {
    if (!activeChapter) return;
    if (!activeChapter.multiAppend) {
      updateCurrentValue(chip);
      return;
    }
    const existing = (draft[activeChapter.id] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasChip = existing.some((item) => item.toLowerCase() === chip.toLowerCase());
    const nextList = hasChip
      ? existing.filter((item) => item.toLowerCase() !== chip.toLowerCase())
      : [...existing, chip];
    updateCurrentValue(nextList.join(", "));
  };

  const isChipSelected = (chip: string): boolean => {
    if (!activeChapter) return false;
    const raw = (draft[activeChapter.id] || "").trim().toLowerCase();
    if (!raw) return false;
    if (!activeChapter.multiAppend) return raw === chip.toLowerCase();
    return raw
      .split(",")
      .map((s) => s.trim())
      .includes(chip.toLowerCase());
  };

  const goNext = () => {
    setManualAnimOverride(null);
    setStepIndex((i) => Math.min(STORY_CHAPTERS.length, i + 1));
  };

  const goBack = () => {
    setManualAnimOverride(null);
    setStepIndex((i) => Math.max(0, i - 1));
  };

  const finishStory = async (skipped = false) => {
    if (saving) return;
    setSaving(true);
    try {
      await onComplete(
        {
          ...draft,
          completedAt: Date.now(),
        },
        skipped,
      );
    } finally {
      setSaving(false);
    }
  };

  const companionSpeechLine = (() => {
    if (isFinale) {
      return draft.ownerName.trim()
        ? `Everything is noted, ${draft.ownerName.trim()}. I am ${liveCompanionName}, ready whenever you need me.`
        : `Everything is noted. I am ${liveCompanionName}, ready to assist in ${workspaceName}.`;
    }
    if (stepIndex === 0) {
      return "Hello! Let us take a minute to get acquainted so I can work the way you like.";
    }
    if (stepIndex === 1) {
      return draft.companionName.trim()
        ? `"${draft.companionName.trim()}" has a wonderful ring to it.`
        : "I would be honored to carry the name you choose for me.";
    }
    return draft.ownerName.trim()
      ? `${liveCompanionName} · Listening carefully, ${draft.ownerName.trim()}`
      : `${liveCompanionName} · Learning your preferences`;
  })();

  const progressPct = Math.round(
    (Math.min(stepIndex + 1, STORY_CHAPTERS.length) / STORY_CHAPTERS.length) * 100,
  );

  return (
    <div
      className="welcome-story-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Welcome Story Onboarding"
    >
      <div className="welcome-story-topbar">
        <div className="welcome-story-ws-pill">
          <span>
            {workspaceName || "Workspace"}
            {isIsolatedWorkspace ? " · Fresh Isolated Session" : " · Companion Onboarding"}
          </span>
        </div>

        <button
          type="button"
          className="welcome-story-skip-all"
          disabled={saving}
          onClick={() => void finishStory(true)}
        >
          <span>Skip for now</span>
          <IconClose size={13} />
        </button>
      </div>

      <div className="welcome-story-shell">
        <aside className="welcome-story-stage-pane">
          <div className="welcome-story-pedestal">
            <div className="welcome-story-3d-frame">
              <Companion3D
                variant="koda"
                activity={activeActivity}
                pose="full"
                interactive
                forceLightTheme
                label={liveCompanionName}
              />
            </div>
          </div>

          <div className="welcome-story-nameplate">
            <strong>{liveCompanionName}</strong>
            <span>{isFinale ? "Personalized Companion" : activeChapter?.badge || "Getting Acquainted"}</span>
          </div>

          <div className="welcome-story-speech">
            <p>{companionSpeechLine}</p>
          </div>

          <div className="welcome-anim-showcase">
            <div className="welcome-anim-head">
              <strong>
                Emotes &amp; Animations ({CUSTOM_COMPANION_ANIMATIONS.length})
              </strong>
              <span>{activeAnimMeta ? activeAnimMeta.label : "Story Pose"}</span>
            </div>

            <div className="welcome-anim-filter-row">
              {(
                [
                  { id: "all", label: "All 20" },
                  { id: "welcome", label: "Welcome" },
                  { id: "playful", label: "Playful" },
                  { id: "expressive", label: "Expressive" },
                  { id: "focus", label: "Focus" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`welcome-anim-tab ${animFilter === tab.id ? "active" : ""}`}
                  onClick={() => setAnimFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="welcome-anim-grid">
              {visibleCustomAnims.map((anim) => {
                const isSelected = activeActivity === anim.id;
                return (
                  <button
                    key={anim.id}
                    type="button"
                    className={`welcome-anim-pill ${isSelected ? "active" : ""}`}
                    title={anim.description}
                    onClick={() => setManualAnimOverride(anim.id)}
                  >
                    {anim.label}
                  </button>
                );
              })}
            </div>
          </div>
        </aside>

        <main className="welcome-story-card">
          {!isFinale && activeChapter ? (
            <>
              <div className="welcome-story-progress-head">
                <div className="welcome-story-chapter-meta">
                  <span className="welcome-story-step-pill">
                    Question {stepIndex + 1} of {STORY_CHAPTERS.length}
                  </span>
                  <span className="welcome-story-chapter-name">
                    {activeChapter.chapterTitle}
                  </span>
                </div>
                <div className="welcome-story-dots" aria-label="Onboarding progress">
                  {STORY_CHAPTERS.map((ch, idx) => {
                    const filled = Boolean((draft[ch.id] || "").trim());
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        className={`welcome-story-dot ${
                          idx === stepIndex ? "current" : ""
                        } ${filled ? "filled" : ""}`}
                        title={`Question ${idx + 1}: ${ch.chapterTitle}`}
                        onClick={() => setStepIndex(idx)}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="welcome-story-progress-track">
                <div
                  className="welcome-story-progress-fill"
                  style={{ width: `${progressPct}%` }}
                />
              </div>

              <div className="welcome-story-question-block" key={activeChapter.id}>
                <h1>{activeChapter.getQuestion(draft)}</h1>
                <p>{activeChapter.getSubtitle(draft)}</p>

                {activeChapter.multiline ? (
                  <textarea
                    ref={(el) => {
                      inputRef.current = el;
                    }}
                    className="welcome-story-input multiline"
                    rows={3}
                    value={currentFieldValue}
                    maxLength={activeChapter.maxLength}
                    placeholder={activeChapter.placeholder}
                    onChange={(e) => updateCurrentValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        goNext();
                      }
                    }}
                  />
                ) : (
                  <input
                    ref={(el) => {
                      inputRef.current = el;
                    }}
                    type="text"
                    className="welcome-story-input"
                    value={currentFieldValue}
                    maxLength={activeChapter.maxLength}
                    placeholder={activeChapter.placeholder}
                    onChange={(e) => updateCurrentValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        goNext();
                      }
                    }}
                  />
                )}

                {activeChapter.suggestions && activeChapter.suggestions.length > 0 && (
                  <div className="welcome-story-chips">
                    {activeChapter.suggestions.map((chip) => {
                      const active = isChipSelected(chip);
                      return (
                        <button
                          key={chip}
                          type="button"
                          className={`welcome-story-chip ${active ? "selected" : ""}`}
                          onClick={() => applySuggestion(chip)}
                        >
                          {active && <IconCheck size={12} />}
                          <span>{chip}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="welcome-story-footer">
                <div className="welcome-story-footer-left">
                  {stepIndex > 0 ? (
                    <button
                      type="button"
                      className="welcome-story-ghost-btn"
                      onClick={goBack}
                    >
                      Back
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="welcome-story-ghost-btn"
                      onClick={onDismiss}
                    >
                      Later
                    </button>
                  )}
                </div>

                <div className="welcome-story-footer-right">
                  <button
                    type="button"
                    className="welcome-story-ghost-btn"
                    onClick={goNext}
                  >
                    Skip question
                  </button>
                  <button
                    type="button"
                    className="welcome-story-primary-btn"
                    onClick={goNext}
                  >
                    <span>
                      {stepIndex === STORY_CHAPTERS.length - 1 ? "Review Profile" : "Continue"}
                    </span>
                    <IconArrowRight size={14} />
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="welcome-story-finale">
              <div className="welcome-story-step-pill">
                Ready · Stored Locally in Workspace Memory
              </div>
              <h1>
                {draft.ownerName.trim()
                  ? `It is a pleasure, ${draft.ownerName.trim()}. Meet ${liveCompanionName}.`
                  : `Your companion ${liveCompanionName} is ready.`}
              </h1>
              <p>
                These preferences will be saved locally to this workspace and remembered in your
                private Memory Vault. You can refine them anytime in Companion Profile or Memory.
              </p>

              {answeredSummary.length > 0 ? (
                <div className="welcome-story-summary-grid">
                  {answeredSummary.map((row) => (
                    <div key={row.label} className="welcome-story-summary-item">
                      <span>{row.label}</span>
                      <strong>{row.value}</strong>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="welcome-story-summary-empty">
                  No details entered yet — you can go back to answer any question or personalize
                  later from Companion Profile.
                </div>
              )}

              <div className="welcome-story-footer">
                <button
                  type="button"
                  className="welcome-story-ghost-btn"
                  disabled={saving}
                  onClick={() => setStepIndex(STORY_CHAPTERS.length - 1)}
                >
                  Edit answers
                </button>
                <button
                  type="button"
                  className="welcome-story-primary-btn"
                  disabled={saving}
                  onClick={() => void finishStory(false)}
                >
                  <IconCheck size={14} />
                  <span>
                    {saving ? "Saving to Memory..." : `Begin with ${liveCompanionName}`}
                  </span>
                </button>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
