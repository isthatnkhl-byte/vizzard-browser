import React, { useCallback, useEffect, useState } from "react";
import {
  BUILTIN_AGENT_SKILLS,
  type AgentSkillItem,
} from "../../shared/agentSkills";
import {
  rankSkillsForPersona,
  resolveCompanionPersona,
} from "../../shared/companionPersonas";
import { IconExternalLink, IconTerminal } from "./Icons";

const CATEGORY_LABEL: Record<AgentSkillItem["category"], string> = {
  reading: "Reading",
  research: "Research",
  automation: "Automation",
  scripts: "Script",
  session: "Session",
};

export function filterSkillsForQuery(
  skills: AgentSkillItem[],
  query: string,
  activePersonaId?: string | null,
): AgentSkillItem[] {
  const ordered = activePersonaId ? rankSkillsForPersona(skills, activePersonaId) : skills;
  const q = query.trim().toLowerCase();
  if (!q) return ordered;
  return ordered.filter(
    (sk) =>
      sk.command.toLowerCase().includes(q) ||
      sk.name.toLowerCase().includes(q) ||
      sk.description.toLowerCase().includes(q) ||
      sk.category.toLowerCase().includes(q),
  );
}

export function useAgentSkills(activeUrl?: string): {
  skills: AgentSkillItem[];
  refreshSkills: () => Promise<void>;
} {
  const [skills, setSkills] = useState<AgentSkillItem[]>(BUILTIN_AGENT_SKILLS);

  const refreshSkills = useCallback(async () => {
    const api = typeof window !== "undefined" ? window.vizzardAPI : undefined;
    if (!api) return;
    try {
      const list = (await api.invoke("skills:list", activeUrl ? { domain: activeUrl } : {})) as
        | AgentSkillItem[]
        | undefined;
      if (Array.isArray(list) && list.length > 0) {
        setSkills(list);
      }
    } catch {
      // Keep built-in fallback list when running in browser preview
    }
  }, [activeUrl]);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  return { skills, refreshSkills };
}

export const SlashCommandPopup: React.FC<{
  skills: AgentSkillItem[];
  query: string;
  activeIndex: number;
  activePersonaId?: string | null;
  onHoverIndex: (index: number) => void;
  onSelect: (skill: AgentSkillItem) => void;
  onManageSkills: () => void;
}> = ({
  skills,
  query,
  activeIndex,
  activePersonaId,
  onHoverIndex,
  onSelect,
  onManageSkills,
}) => {
  const filtered = filterSkillsForQuery(skills, query, activePersonaId);
  const pinnedSet = new Set(
    resolveCompanionPersona(activePersonaId).pinnedSkills.map((c) => c.toLowerCase()),
  );

  return (
    <div className="mention-popup slash-popup" role="listbox" aria-label="Agent skills and slash commands">
      <div className="mention-popup-head">
        <span>Skills &amp; / Commands</span>
        <button
          type="button"
          className="slash-manage-link"
          onMouseDown={(e) => {
            e.preventDefault();
            onManageSkills();
          }}
        >
          <span>Manage skills</span>
          <IconExternalLink size={11} />
        </button>
      </div>

      {filtered.length === 0 ? (
        <button
          type="button"
          className="mention-popup-empty-btn"
          onMouseDown={(e) => {
            e.preventDefault();
            onManageSkills();
          }}
        >
          <span className="mention-popup-empty-left">
            <IconTerminal size={14} />
            <span>No skill matching &ldquo;/{query}&rdquo; — Create a custom skill</span>
          </span>
          <IconExternalLink size={12} />
        </button>
      ) : (
        <div className="mention-popup-list">
          {filtered.map((sk, idx) => (
            <button
              key={sk.id}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              className={`mention-popup-item slash-popup-item ${idx === activeIndex ? "active" : ""}`}
              data-pinned={pinnedSet.has(sk.command.toLowerCase()) ? "true" : undefined}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(sk);
              }}
            >
              <span className="slash-cmd-badge">/{sk.command}</span>
              <span className="slash-popup-body">
                <span className="slash-popup-title">{sk.name}</span>
                <span className="slash-popup-desc">{sk.description}</span>
              </span>
              <span className={`slash-cat-pill cat-${sk.category}`}>
                {sk.kind === "script"
                  ? "Learned script"
                  : !sk.builtin
                    ? "Custom"
                    : CATEGORY_LABEL[sk.category]}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
