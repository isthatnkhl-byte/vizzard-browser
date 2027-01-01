import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Companion3D } from "./Companion3D";
import {
  COMPANION_ANIMATION_SETS,
  CORE_COMPANION_ANIMATIONS,
  CUSTOM_COMPANION_ANIMATIONS,
  type CompanionActivity,
  type CompanionVariant,
} from "../three/companionModels";
import {
  formatCompanionActivityLabel,
  setStoredCompanionVariant,
} from "../three/companionActivity";
import {
  BUILTIN_COMPANION_PERSONAS,
  formatPersonaDisplayName,
  resolveCompanionDisplayName,
  type CompanionPersonaId,
} from "../../shared/companionPersonas";
import type { OwnerCompanionProfile } from "../../shared/types";
import { IconCheck, IconClose, IconSparkles } from "./Icons";

interface CompanionProfileModalProps {
  open: boolean;
  activeVariant: CompanionVariant;
  onClose: () => void;
}

function describeCompanionActivity(activity: CompanionActivity): string {
  const found = COMPANION_ANIMATION_SETS.find((a) => a.id === activity);
  if (found?.description) return found.description;
  if (activity === "waiting") {
    return "Attentive pause posture waiting for your input or verification.";
  }
  return "Interactive 3D companion animation synced to your workspace.";
}

export const CompanionProfileModal: React.FC<CompanionProfileModalProps> = ({
  open,
  activeVariant,
  onClose,
}) => {
  const [selectedVariant, setSelectedVariant] = useState<CompanionVariant>(activeVariant);
  const [selectedPersonaId, setSelectedPersonaId] = useState<CompanionPersonaId>("koda-general");
  const [customPersonaMap, setCustomPersonaMap] = useState<Record<string, string>>({});
  const [companionNameDraft, setCompanionNameDraft] = useState("");
  const [ownerProfile, setOwnerProfile] = useState<OwnerCompanionProfile | null>(null);
  const [previewAnim, setPreviewAnim] = useState<CompanionActivity>("idle");
  const [animTab, setAnimTab] = useState<"core" | "custom">("core");
  const [saveNotice, setSaveNotice] = useState<string>("");
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open) {
      setSelectedVariant(activeVariant);
      setPreviewAnim("idle");
      setSaveNotice("");
      void window.vizzardAPI
        ?.getStateSnapshot("settings.state")
        .then((snap) => {
          if (snap?.ai?.activePersonaId) {
            const valid = BUILTIN_COMPANION_PERSONAS.find(
              (p) => p.id === snap.ai.activePersonaId,
            );
            if (valid) setSelectedPersonaId(valid.id);
          }
          if (
            snap?.ai?.customPersonaInstructions &&
            typeof snap.ai.customPersonaInstructions === "object"
          ) {
            setCustomPersonaMap({ ...snap.ai.customPersonaInstructions });
          }
          const resolvedName =
            (snap?.companionName || snap?.ownerProfile?.companionName || "").trim();
          setCompanionNameDraft(resolvedName);
          setOwnerProfile(snap?.ownerProfile ?? null);
        })
        .catch(() => {});
    }
  }, [open, activeVariant]);

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("vizzard:modal-overlay", { detail: { open: true } }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.dispatchEvent(new CustomEvent("vizzard:modal-overlay", { detail: { open: false } }));
    };
  }, [open]);

  if (!open) return null;

  const liveDisplayName = resolveCompanionDisplayName(companionNameDraft, ownerProfile);

  const persistCompanionName = (rawName: string) => {
    const cleaned = rawName.trim().slice(0, 40);
    setCompanionNameDraft(cleaned);
    void window.vizzardAPI
      ?.getStateSnapshot("settings.state")
      .then((snap) => {
        if (!snap) return;
        const nextOwnerProfile = snap.ownerProfile
          ? { ...snap.ownerProfile, companionName: cleaned }
          : undefined;
        return window.vizzardAPI?.invoke("settings:update", {
          companionName: cleaned,
          ...(nextOwnerProfile ? { ownerProfile: nextOwnerProfile } : {}),
        });
      })
      .then(() => {
        setSaveNotice(cleaned ? `Renamed to ${cleaned}` : "Companion name reset");
        window.setTimeout(() => setSaveNotice(""), 1800);
      })
      .catch(() => {});
  };

  const persistPersonaSettings = (
    nextPersonaId: CompanionPersonaId,
    nextCustomMap: Record<string, string>,
  ) => {
    const persona =
      BUILTIN_COMPANION_PERSONAS.find((p) => p.id === nextPersonaId) ??
      BUILTIN_COMPANION_PERSONAS[0]!;
    void window.vizzardAPI
      ?.getStateSnapshot("settings.state")
      .then((snap) => {
        if (!snap?.ai) return;
        return window.vizzardAPI?.invoke("settings:update", {
          ai: {
            ...snap.ai,
            activePersonaId: nextPersonaId,
            effort: persona.defaultEffort,
            customPersonaInstructions: nextCustomMap,
          },
        });
      })
      .catch(() => {});
  };

  const handleSelectPersona = (personaId: CompanionPersonaId) => {
    setSelectedPersonaId(personaId);
    setStoredCompanionVariant(selectedVariant);
    persistPersonaSettings(personaId, customPersonaMap);
  };

  const handleReplayWelcomeStory = () => {
    onClose();
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("vizzard:open-welcome-story"));
    }, 40);
  };

  const activeCustomText = customPersonaMap[selectedPersonaId] ?? "";
  const ownerSummaryBits = [
    ownerProfile?.ownerName ? `Owner: ${ownerProfile.ownerName}` : "",
    ownerProfile?.roleOrWork ? ownerProfile.roleOrWork : "",
    ownerProfile?.communicationStyle ? ownerProfile.communicationStyle : "",
  ].filter(Boolean);

  return createPortal(
    <div
      className="companion-profile-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Companion profile"
      onClick={onClose}
    >
      <div
        className="companion-profile-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="companion-profile-header">
          <div className="companion-profile-header-copy">
            <h2>{liveDisplayName} · Companion Profile</h2>
            <p>
              Name your companion, refine personal preferences, and choose a specialist role.
            </p>
          </div>
          <button
            type="button"
            className="icon-btn companion-profile-close"
            onClick={onClose}
            aria-label="Close companion profile"
          >
            <IconClose size={14} />
          </button>
        </header>

        <div className="companion-profile-body">
          <div className="companion-profile-stage-col">
            <div className="companion-profile-stage">
              <Companion3D
                variant={selectedVariant}
                activity={previewAnim}
                pose="full"
                interactive
                label={liveDisplayName}
              />
            </div>

            <div className="companion-profile-identity-card">
              <div className="companion-profile-field-head">
                <label
                  htmlFor="companion-name-input"
                  className="companion-profile-section-label"
                >
                  Companion name (workspace-scoped)
                </label>
                {saveNotice && (
                  <span className="companion-profile-save-badge">{saveNotice}</span>
                )}
              </div>
              <div className="companion-profile-name-row">
                <input
                  id="companion-name-input"
                  type="text"
                  className="companion-profile-name-input"
                  value={companionNameDraft}
                  maxLength={40}
                  placeholder="e.g. Nova, Atlas, Aria..."
                  onChange={(e) => setCompanionNameDraft(e.target.value)}
                  onBlur={() => persistCompanionName(companionNameDraft)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      persistCompanionName(companionNameDraft);
                    }
                  }}
                />
                <button
                  type="button"
                  className="companion-profile-apply-btn"
                  onClick={() => persistCompanionName(companionNameDraft)}
                >
                  Save
                </button>
              </div>
            </div>

            <div className="companion-profile-story-card">
              <div className="companion-profile-story-copy">
                <strong>
                  {ownerSummaryBits.length > 0
                    ? ownerProfile?.ownerName
                      ? `Personalized for ${ownerProfile.ownerName}`
                      : "Workspace personalization active"
                    : "Introduce yourself to your companion"}
                </strong>
                <span>
                  {ownerSummaryBits.length > 0
                    ? ownerSummaryBits.slice(1).join(" · ") ||
                      "All 10 onboarding preferences are saved locally in workspace memory."
                    : "Answer 10 short questions so your companion adapts to your role, tools, and style."}
                </span>
              </div>
              <button
                type="button"
                className="companion-profile-story-btn"
                onClick={handleReplayWelcomeStory}
              >
                <IconSparkles size={13} />
                <span>
                  {ownerSummaryBits.length > 0 ? "Replay Welcome Story" : "Start Welcome Story"}
                </span>
              </button>
            </div>

            <div className="companion-profile-anim-box">
              <div className="companion-profile-field-head">
                <div className="companion-profile-anim-caption">
                  <strong>{formatCompanionActivityLabel(previewAnim)}</strong>
                  <span>{describeCompanionActivity(previewAnim)}</span>
                </div>
              </div>

              <div className="companion-profile-anim-tabs">
                <button
                  type="button"
                  className={`studio-anim-tab ${animTab === "core" ? "active" : ""}`}
                  onClick={() => setAnimTab("core")}
                >
                  Core ({CORE_COMPANION_ANIMATIONS.length})
                </button>
                <button
                  type="button"
                  className={`studio-anim-tab ${animTab === "custom" ? "active" : ""}`}
                  onClick={() => setAnimTab("custom")}
                >
                  Custom Emotes ({CUSTOM_COMPANION_ANIMATIONS.length})
                </button>
              </div>

              <div className="companion-profile-anim-row">
                {(animTab === "core" ? CORE_COMPANION_ANIMATIONS : CUSTOM_COMPANION_ANIMATIONS).map((anim) => (
                  <button
                    key={anim.id}
                    type="button"
                    className={`studio-anim-chip ${previewAnim === anim.id ? "active" : ""}`}
                    title={anim.description}
                    onClick={() => setPreviewAnim(anim.id)}
                  >
                    {anim.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="companion-profile-roster-col">
            <span className="companion-profile-section-label">Active role persona</span>
            <div className="companion-profile-list">
              {BUILTIN_COMPANION_PERSONAS.map((persona) => {
                const selected = persona.id === selectedPersonaId;
                const displayName = formatPersonaDisplayName(
                  persona,
                  companionNameDraft,
                  ownerProfile,
                );
                return (
                  <button
                    key={persona.id}
                    type="button"
                    className={`companion-profile-card ${selected ? "selected" : ""}`}
                    onClick={() => handleSelectPersona(persona.id)}
                  >
                    <span
                      className="companion-profile-avatar-tile"
                      style={{ background: persona.accentHex }}
                    >
                      {persona.roleTitle.charAt(0)}
                    </span>
                    <div className="companion-profile-card-copy">
                      <strong>{displayName}</strong>
                      <span>{persona.tagline}</span>
                    </div>
                    {selected && (
                      <span className="companion-profile-active-mark" aria-label="Active">
                        <IconCheck size={14} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="companion-profile-custom-box">
              <label
                htmlFor="companion-custom-instructions"
                className="companion-profile-section-label"
              >
                Custom instructions (optional)
              </label>
              <textarea
                id="companion-custom-instructions"
                rows={3}
                className="companion-profile-textarea"
                placeholder={`Add extra rules or formatting preferences for ${liveDisplayName}...`}
                value={activeCustomText}
                onChange={(e) => {
                  const next = { ...customPersonaMap, [selectedPersonaId]: e.target.value };
                  setCustomPersonaMap(next);
                }}
                onBlur={() => persistPersonaSettings(selectedPersonaId, customPersonaMap)}
              />
            </div>
          </div>
        </div>

        <footer className="companion-profile-footer">
          <span className="companion-profile-hint">
            Drag character to rotate or click to hop
          </span>
          <button
            type="button"
            className="primary-btn"
            onClick={() => {
              persistCompanionName(companionNameDraft);
              persistPersonaSettings(selectedPersonaId, customPersonaMap);
              onClose();
            }}
          >
            Done
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
};
