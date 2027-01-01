import React, { useEffect, useState } from "react";
import { IconCheck, IconClose, IconStar } from "./Icons";

export interface OnboardingChecklistItemUi {
  id: string;
  title: string;
  description: string;
  actionLabel: string;
  actionKind: "open-settings" | "open-personas" | "run-prompt" | "open-apps";
  actionTarget?: string;
  starterPrompt?: string;
  completed: boolean;
}

export interface OnboardingChecklistStateUi {
  visible: boolean;
  dismissed: boolean;
  snoozedUntil: number | null;
  completedCount: number;
  totalCount: number;
  allCompleted: boolean;
  items: OnboardingChecklistItemUi[];
}

interface OnboardingChecklistCardProps {
  onNavigate: (url: string) => void;
  onRunPrompt?: (prompt: string) => void;
  onOpenSettings?: (section?: string) => void;
}

export const OnboardingChecklistCard: React.FC<OnboardingChecklistCardProps> = ({
  onNavigate,
  onRunPrompt,
  onOpenSettings,
}) => {
  const [state, setState] = useState<OnboardingChecklistStateUi | null>(null);
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    let active = true;
    const api = (window as unknown as { vizzard?: { invoke?: (ch: string, p?: unknown) => Promise<unknown> } }).vizzard;
    if (!api?.invoke) return;
    void api
      .invoke("onboarding:get-state")
      .then((res) => {
        if (active && res && typeof res === "object") {
          setState(res as OnboardingChecklistStateUi);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  if (!state || !state.visible) return null;

  const invoke = (ch: string, payload?: unknown) => {
    const api = (window as unknown as { vizzard?: { invoke?: (c: string, p?: unknown) => Promise<unknown> } }).vizzard;
    if (!api?.invoke) return;
    void api
      .invoke(ch, payload)
      .then((res) => {
        if (res && typeof res === "object") {
          setState(res as OnboardingChecklistStateUi);
        }
      })
      .catch(() => {});
  };

  const handleAction = (item: OnboardingChecklistItemUi) => {
    if (item.actionKind === "open-settings") {
      if (onOpenSettings) onOpenSettings(item.actionTarget);
      else onNavigate(item.actionTarget ? `vizzard://settings#${item.actionTarget}` : "vizzard://settings");
      return;
    }
    if (item.actionKind === "open-apps") {
      onNavigate("vizzard://apps");
      return;
    }
    if (item.actionKind === "open-personas") {
      window.dispatchEvent(new CustomEvent("vizzard:open-companion-modal"));
      invoke("onboarding:complete-item", { id: item.id });
      return;
    }
    if (item.actionKind === "run-prompt" && item.starterPrompt) {
      if (onRunPrompt) {
        onRunPrompt(item.starterPrompt);
      } else {
        window.dispatchEvent(
          new CustomEvent("vizzard:run-starter-prompt", {
            detail: { prompt: item.starterPrompt },
          }),
        );
      }
      invoke("onboarding:complete-item", { id: item.id });
    }
  };

  const pct =
    state.totalCount > 0 ? Math.round((state.completedCount / state.totalCount) * 100) : 0;

  return (
    <section
      className="uxp-section"
      style={{
        marginTop: 14,
        border: "1px solid var(--border-subtle, rgba(128,128,128,0.22))",
        borderRadius: 14,
        padding: "14px 16px",
        background: "var(--bg-surface, rgba(255,255,255,0.03))",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: "transparent",
            border: "none",
            padding: 0,
            color: "inherit",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span style={{ color: "var(--accent)", display: "inline-flex" }}>
            <IconStar size={14} />
          </span>
          <span style={{ fontSize: 13, fontWeight: 600 }}>Get started with Vizzard</span>
          <span style={{ fontSize: 11, opacity: 0.65 }}>
            {state.completedCount}/{state.totalCount} complete ({pct}%)
          </span>
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            onClick={() => invoke("onboarding:snooze", { hours: 24 })}
            style={{
              background: "transparent",
              border: "none",
              fontSize: 11,
              opacity: 0.65,
              cursor: "pointer",
              color: "inherit",
              padding: "3px 6px",
            }}
          >
            Remind tomorrow
          </button>
          <button
            type="button"
            aria-label="Dismiss checklist"
            onClick={() => invoke("onboarding:dismiss")}
            style={{
              background: "transparent",
              border: "none",
              opacity: 0.65,
              cursor: "pointer",
              color: "inherit",
              display: "inline-flex",
              padding: 4,
            }}
          >
            <IconClose size={13} />
          </button>
        </div>
      </div>

      <div
        style={{
          height: 3,
          borderRadius: 999,
          background: "rgba(128,128,128,0.16)",
          marginTop: 10,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${pct}%`,
            background: "var(--accent)",
            transition: "width 240ms ease",
          }}
        />
      </div>

      {expanded && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))",
            gap: 8,
            marginTop: 12,
          }}
        >
          {state.items.map((item) => (
            <div
              key={item.id}
              style={{
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 8,
                padding: "10px 12px",
                borderRadius: 10,
                border: "1px solid var(--border-subtle, rgba(128,128,128,0.18))",
                opacity: item.completed ? 0.62 : 1,
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <span
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 999,
                    flexShrink: 0,
                    marginTop: 1,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    border: item.completed
                      ? "1px solid var(--accent)"
                      : "1px solid rgba(128,128,128,0.35)",
                    background: item.completed ? "var(--accent)" : "transparent",
                    color: item.completed ? "#fff" : "inherit",
                  }}
                >
                  {item.completed ? <IconCheck size={11} /> : null}
                </span>
                <div>
                  <div
                    style={{
                      fontSize: 12.5,
                      fontWeight: 600,
                      textDecoration: item.completed ? "line-through" : "none",
                    }}
                  >
                    {item.title}
                  </div>
                  <div style={{ fontSize: 11.5, opacity: 0.72, marginTop: 2, lineHeight: 1.35 }}>
                    {item.description}
                  </div>
                </div>
              </div>
              {!item.completed && (
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    onClick={() => handleAction(item)}
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      padding: "4px 10px",
                      borderRadius: 7,
                      border: "1px solid var(--border-default, rgba(128,128,128,0.3))",
                      background: "var(--accent-soft, rgba(128,128,128,0.12))",
                      color: "inherit",
                      cursor: "pointer",
                    }}
                  >
                    {item.actionLabel}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
