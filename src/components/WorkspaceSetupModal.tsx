import React, { useEffect, useMemo, useState } from "react";
import type { Workspace } from "../../shared/types";
import { IconContainer, IconSwap, WorkspaceBadge } from "./Icons";

interface WorkspaceSetupModalProps {
  targetWorkspace: Workspace;
  previousWorkspaceId: string;
  workspaces: Workspace[];
  tabCountsByWorkspace: Record<string, number>;
  onStartIsolated: () => Promise<void> | void;
  onSyncFromWorkspace: (sourceWorkspaceId: string) => Promise<void> | void;
  onCancel: () => Promise<void> | void;
}

export const WorkspaceSetupModal: React.FC<WorkspaceSetupModalProps> = ({
  targetWorkspace,
  previousWorkspaceId,
  workspaces,
  tabCountsByWorkspace,
  onStartIsolated,
  onSyncFromWorkspace,
  onCancel,
}) => {
  const otherWorkspaces = useMemo(() => {
    const others = workspaces.filter((w) => w.id !== targetWorkspace.id);
    return [...others].sort((a, b) => {
      const aScore = (a.setupCompleted ? 2 : 0) + ((tabCountsByWorkspace[a.id] ?? 0) > 0 ? 1 : 0);
      const bScore = (b.setupCompleted ? 2 : 0) + ((tabCountsByWorkspace[b.id] ?? 0) > 0 ? 1 : 0);
      return bScore - aScore;
    });
  }, [workspaces, targetWorkspace.id, tabCountsByWorkspace]);

  const defaultSourceId = useMemo(() => {
    if (otherWorkspaces.some((w) => w.id === previousWorkspaceId)) {
      return previousWorkspaceId;
    }
    return otherWorkspaces.find((w) => w.setupCompleted)?.id ?? otherWorkspaces[0]?.id ?? "";
  }, [otherWorkspaces, previousWorkspaceId]);

  const [step, setStep] = useState<"choose" | "pick-workspace">("choose");
  const [selectedSourceId, setSelectedSourceId] = useState<string>(defaultSourceId);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setStep("choose");
    setSelectedSourceId(defaultSourceId);
    setBusy(false);
  }, [targetWorkspace.id, defaultSourceId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        void onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  const handleIsolated = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onStartIsolated();
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async () => {
    if (busy || !selectedSourceId) return;
    setBusy(true);
    try {
      await onSyncFromWorkspace(selectedSourceId);
    } finally {
      setBusy(false);
    }
  };

  const selectedSource = otherWorkspaces.find((w) => w.id === selectedSourceId) ?? null;

  return (
    <div className="ws-setup-backdrop" role="dialog" aria-modal="true" aria-labelledby="ws-setup-title">
      <div className="ws-setup-modal">
        <div className="ws-setup-header">
          <WorkspaceBadge name={targetWorkspace.name} color={targetWorkspace.accentHex} />
          <div className="ws-setup-title-wrap">
            <h2 id="ws-setup-title">Set up “{targetWorkspace.name}”</h2>
            <p>
              {step === "choose"
                ? "This workspace has no previous tabs. Choose whether to sync settings and data from an existing workspace or start isolated."
                : "Select an existing workspace to sync settings, cookies, site logins, bookmarks, and history from."}
            </p>
          </div>
        </div>

        {step === "choose" ? (
          <div className="ws-setup-options">
            <button
              type="button"
              className="ws-setup-option-card"
              disabled={busy || otherWorkspaces.length === 0}
              onClick={() => setStep("pick-workspace")}
            >
              <div className="ws-setup-option-head">
                <span className="ws-setup-option-icon">
                  <IconSwap size={14} />
                </span>
                <strong>Sync settings &amp; data from an existing workspace</strong>
              </div>
              <span className="ws-setup-option-desc">
                Copy companion profile, name, routines, settings, cookies, logins, bookmarks, and history from another workspace.
              </span>
            </button>

            <button
              type="button"
              className="ws-setup-option-card isolated"
              disabled={busy}
              onClick={() => void handleIsolated()}
            >
              <div className="ws-setup-option-head">
                <span className="ws-setup-option-icon">
                  <IconContainer size={14} />
                </span>
                <strong>Start isolated instead</strong>
              </div>
              <span className="ws-setup-option-desc">
                Start fresh with a new companion welcome story, separate cookies, accounts, routines, and workspace settings.
              </span>
            </button>
          </div>
        ) : (
          <div className="ws-setup-picker">
            <div className="ws-setup-list" role="radiogroup" aria-label="Existing workspaces">
              {otherWorkspaces.map((ws) => {
                const count = tabCountsByWorkspace[ws.id] ?? 0;
                const isSelected = ws.id === selectedSourceId;
                const statusText = ws.setupCompleted
                  ? ws.sessionMode === "synced"
                    ? "Synced"
                    : "Isolated"
                  : "Fresh";
                return (
                  <button
                    key={ws.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`ws-setup-source-row ${isSelected ? "selected" : ""}`}
                    onClick={() => setSelectedSourceId(ws.id)}
                  >
                    <span className={`ws-setup-radio ${isSelected ? "selected" : ""}`} aria-hidden="true" />
                    <WorkspaceBadge name={ws.name} color={ws.accentHex} />
                    <span className="ws-setup-source-name">{ws.name}</span>
                    <span className="ws-setup-source-meta">
                      {count} {count === 1 ? "tab" : "tabs"} • {statusText}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="ws-setup-footer">
          {step === "pick-workspace" ? (
            <>
              <button
                type="button"
                className="pill-btn"
                disabled={busy}
                onClick={() => setStep("choose")}
              >
                Back
              </button>
              <button
                type="button"
                className="pill-btn primary"
                disabled={busy || !selectedSourceId}
                onClick={() => void handleSync()}
              >
                {busy
                  ? "Syncing…"
                  : selectedSource
                    ? `Sync from ${selectedSource.name}`
                    : "Sync & Open"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="pill-btn"
              disabled={busy}
              onClick={() => void onCancel()}
            >
              Cancel
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
