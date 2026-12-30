import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CLI_AGENT_BOT_PRESETS,
  getDefaultModelForProvider,
  getModelPresetsForProvider,
  type BrowserSettings,
  type ChatAttachmentSummary,
  type ChatLoopState,
  type TabSnapshot,
  type UserRequestAnswer,
  type UserRequestView,
  type Workspace,
} from "../../shared/types";
import type { SavableLoginSummary } from "../../shared/browserHandoff";
import {
  AgentMessageCard,
  AgentRequestsStack,
  mergeConsecutiveAssistantMessages,
  PermissionShieldPicker,
  type SavablePromptItem,
} from "./AgentTracePrimitives";
import {
  applySlashCommand,
  detectSlashCommand,
  type AgentSkillItem,
  type SlashCommandMatch,
} from "../../shared/agentSkills";
import {
  filterSkillsForQuery,
  SlashCommandPopup,
  useAgentSkills,
} from "./SlashCommandPopup";
import { SkillsManagerModal } from "./SkillsManagerModal";
import {
  AttachPickerButton,
  AttachmentBadgeList,
  useChatAttachments,
} from "./ChatAttachmentBar";
import { AppMentionComposerPopup, applyAtMention, detectAtMention, useConnectedMcpApps, type AtMentionMatch, type ConnectedAppSummary } from "./AppMentionComposerPopup";
import { EffortSelectPill, ModelPresetSelect } from "./AiModelControls";
import { CompanionProfileModal } from "./CompanionProfileModal";
import { CompanionSlot } from "./CompanionSlot";
import { useVoiceConversation, VoiceMicButton, VoiceReplyToggle } from "./VoiceControls";
import { COMPANION_PRESETS, type CompanionVariant } from "../three/companionModels";
import {
  deriveCompanionActivity,
  formatCompanionActivityLabel,
  getStoredCompanionVariant,
  subscribeCompanionVariant,
} from "../three/companionActivity";
import {
  IconArrowRight,
  IconBot,
  IconChevronDown,
  IconExternalLink,
  IconLayoutFocusLeft,
  IconPlus,
  IconPuzzle,
  IconSettings,
  IconStopSquare,
  SiteLogo,
  WorkspaceBadge,
} from "./Icons";

interface AgentChatStageProps {
  chat: ChatLoopState;
  requests: UserRequestView[];
  settings: BrowserSettings;
  tabs: TabSnapshot[];
  activeTabId?: string | null;
  workspaces?: Workspace[];
  activeWorkspaceId?: string;
  onSend: (
    prompt: string,
    targetTabId?: string | null,
    attachments?: ChatAttachmentSummary[],
  ) => void;
  onSteer: (instruction: string) => void;
  onStop: () => void;
  onNewChat: () => void;
  onUpdateSettings: (patch: Partial<BrowserSettings>) => void;
  onNavigate: (url: string) => void;
  onFocusTab?: (tabId?: string, fallbackUrl?: string) => void;
  onAnswerRequest: (
    requestId: string,
    answer: UserRequestAnswer,
  ) => Promise<{ handled?: boolean; savableLogin?: SavableLoginSummary } | void>;
}

type StudioMode = "converse" | "research" | "automate";

const STUDIO_STARTERS: Array<{
  id: string;
  title: string;
  subtitle: string;
  mode: StudioMode;
  prompt: string;
}> = [
  {
    id: "compare-tabs",
    title: "Compare open tabs",
    subtitle: "Extract pricing, key points, and trade-offs side by side.",
    mode: "research",
    prompt: "Review my open tabs, extract the key points from each, and give a crisp side-by-side comparison.",
  },
  {
    id: "guided-flow",
    title: "Complete a workflow",
    subtitle: "Step through multi-page forms and pause whenever login is needed.",
    mode: "automate",
    prompt: "Help me complete a task on a website step by step, and hand control back whenever credentials are needed.",
  },
  {
    id: "deep-dive",
    title: "Research a topic",
    subtitle: "Search public sources cleanly and summarize cited findings.",
    mode: "research",
    prompt: "Run a thorough web search on a topic, read the top primary sources, and summarize concrete findings.",
  },
  {
    id: "connected-apps",
    title: "Inspect workspace tools",
    subtitle: "Review connected apps and run tasks across authorized tools.",
    mode: "converse",
    prompt: "List my connected workspace tools and summarize what actions I can automate safely here.",
  },
];

export const AgentChatStage: React.FC<AgentChatStageProps> = ({
  chat,
  requests,
  settings,
  tabs,
  workspaces = [],
  activeWorkspaceId,
  onSend,
  onSteer,
  onStop,
  onNewChat,
  onUpdateSettings,
  onNavigate,
  onFocusTab,
  onAnswerRequest,
}) => {
  const [draft, setDraft] = useState("");
  const [studioMode, setStudioMode] = useState<StudioMode>("converse");
  const [selectedTargetTabId, setSelectedTargetTabId] = useState<string>("");
  const [savablePrompts, setSavablePrompts] = useState<SavablePromptItem[]>([]);
  const [companionVariant, setCompanionVariant] = useState<CompanionVariant>(() =>
    getStoredCompanionVariant()
  );
  const [profileOpen, setProfileOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [mentionMatch, setMentionMatch] = useState<AtMentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashMatch, setSlashMatch] = useState<SlashCommandMatch | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [skillsModalOpen, setSkillsModalOpen] = useState(false);
  const connectedApps = useConnectedMcpApps();
  const connectedAppsCount = connectedApps.length;
  const introTextareaRef = useRef<HTMLTextAreaElement>(null);
  const dockTextareaRef = useRef<HTMLTextAreaElement>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);

  const webTabs = tabs.filter((t) => !t.url.startsWith("vizzard://"));
  const targetTab =
    webTabs.find((t) => t.id === selectedTargetTabId) ?? webTabs[0] ?? null;
  const { skills, refreshSkills } = useAgentSkills(targetTab?.url);

  const {
    attachments,
    busy: attaching,
    pickAttachments,
    handlePaste,
    handleDrop,
    removeAttachment,
    clearAttachments,
  } = useChatAttachments();

  useEffect(() => subscribeCompanionVariant(setCompanionVariant), []);

  const filteredMentionApps = React.useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query.trim().toLowerCase();
    return q
      ? connectedApps.filter(
          (app) =>
            app.name.toLowerCase().includes(q) ||
            app.endpoint.toLowerCase().includes(q),
        )
      : connectedApps;
  }, [connectedApps, mentionMatch]);

  const filteredSlashSkills = React.useMemo(() => {
    if (!slashMatch) return [];
    return filterSkillsForQuery(skills, slashMatch.query);
  }, [skills, slashMatch]);

  const handleDraftChange = (nextVal: string, cursorPos: number | null) => {
    setDraft(nextVal);
    const cursor = cursorPos ?? nextVal.length;
    const sMatch = detectSlashCommand(nextVal, cursor);
    setSlashMatch(sMatch);
    setSlashIndex(0);
    setMentionMatch(sMatch ? null : detectAtMention(nextVal, cursor));
    setMentionIndex(0);
  };

  const handlePickSlashSkill = (
    skill: AgentSkillItem,
    textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  ) => {
    if (skill.command === "clear") {
      setDraft("");
      setSlashMatch(null);
      onNewChat();
      return;
    }
    if (skill.command === "stop") {
      setDraft("");
      setSlashMatch(null);
      onStop();
      return;
    }
    if (skill.modeHint) {
      setStudioMode(skill.modeHint);
    }
    const nextRes = slashMatch
      ? applySlashCommand(draft, slashMatch, skill.command)
      : { nextValue: `/${skill.command} `, nextCursor: skill.command.length + 2 };
    setDraft(nextRes.nextValue);
    setSlashMatch(null);
    setSlashIndex(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextRes.nextCursor, nextRes.nextCursor);
      }
    });
  };

  const handlePickMention = (
    app: ConnectedAppSummary,
    textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  ) => {
    if (!mentionMatch) return;
    const { nextValue, nextCursor } = applyAtMention(draft, mentionMatch, app.name);
    setDraft(nextValue);
    setMentionMatch(null);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const handleComposerKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  ) => {
    if (slashMatch) {
      if (e.key === "ArrowDown" && filteredSlashSkills.length > 0) {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % filteredSlashSkills.length);
        return;
      }
      if (e.key === "ArrowUp" && filteredSlashSkills.length > 0) {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + filteredSlashSkills.length) % filteredSlashSkills.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && filteredSlashSkills.length > 0) {
        e.preventDefault();
        const chosen = filteredSlashSkills[slashIndex] ?? filteredSlashSkills[0];
        if (chosen) handlePickSlashSkill(chosen, textareaRef);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashMatch(null);
        return;
      }
    }
    if (mentionMatch) {
      if (e.key === "ArrowDown" && filteredMentionApps.length > 0) {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % filteredMentionApps.length);
        return;
      }
      if (e.key === "ArrowUp" && filteredMentionApps.length > 0) {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + filteredMentionApps.length) % filteredMentionApps.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && filteredMentionApps.length > 0) {
        e.preventDefault();
        const chosen = filteredMentionApps[mentionIndex] ?? filteredMentionApps[0];
        if (chosen) handlePickMention(chosen, textareaRef);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionMatch(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isRunning) {
        const val = draft.trim();
        if (val) {
          setDraft("");
          setMentionMatch(null);
          setSlashMatch(null);
          onSteer(val);
        }
      } else {
        setMentionMatch(null);
        setSlashMatch(null);
        submitPrompt();
      }
    }
  };

  const activeWs =
    workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0];
  const isRunning = chat.status === "running" || chat.status === "waiting_user";
  const isEmpty = chat.messages.length === 0;
  const companionActivity = deriveCompanionActivity(chat);

  const activePresetMeta =
    COMPANION_PRESETS.find((p) => p.id === companionVariant) ?? COMPANION_PRESETS[0];
  const activeSession = chat.sessions?.find((s) => s.id === chat.sessionId);
  const retryLabel =
    chat.retryCountdownSec && chat.retryCountdownSec > 0
      ? `${chat.retryReason || "Retrying"} (${chat.retryCountdownSec}s)`
      : null;
  const statusLabel =
    retryLabel ??
    (chat.status === "running"
      ? formatCompanionActivityLabel(companionActivity)
      : chat.status === "waiting_user"
        ? "Needs input"
        : chat.status === "error"
          ? "Attention"
          : "Standby");

  useEffect(() => {
    if (!isEmpty) {
      feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [chat.messages.length, requests.length, isEmpty]);

  const submitPrompt = (rawText?: string, fromVoice = false) => {
    const clean = (rawText ?? draft).trim();
    const attached = attachments.length > 0 ? [...attachments] : undefined;
    if (!clean && !attached) return;
    if (!fromVoice) {
      voice.notifyTextSubmit();
    }
    if (!rawText) setDraft("");
    if (isRunning && clean) {
      onSteer(clean);
      return;
    }
    const modePrefix =
      clean.startsWith("/")
        ? ""
        : studioMode === "research"
          ? "[Deep Research] "
          : studioMode === "automate"
            ? "[Browser Automation] "
            : "";
    onSend(clean ? `${modePrefix}${clean}` : "", targetTab?.id ?? null, attached);
    if (attached) clearAttachments();
  };

  const handleVoiceTranscript = useCallback(
    (text: string, shouldAutoSend: boolean) => {
      const clean = text.trim();
      if (!clean) return;
      if (shouldAutoSend) {
        submitPrompt(clean, true);
        return;
      }
      setDraft((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean));
      requestAnimationFrame(() => {
        (isEmpty ? introTextareaRef : dockTextareaRef).current?.focus();
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [attachments, clearAttachments, isEmpty, isRunning, studioMode, targetTab?.id],
  );

  const voice = useVoiceConversation({
    chat,
    settings,
    onUpdateSettings,
    onTranscribedText: handleVoiceTranscript,
  });

  const handleSaveVaultLogin = async (requestId: string) => {
    setSavablePrompts((prev) =>
      prev.map((item) =>
        item.requestId === requestId ? { ...item, saving: true, error: "" } : item,
      ),
    );
    try {
      await window.vizzardAPI?.invoke("handoff:save-login", { requestId });
      setSavablePrompts((prev) =>
        prev.map((item) =>
          item.requestId === requestId ? { ...item, saving: false, saved: true } : item,
        ),
      );
    } catch (err) {
      setSavablePrompts((prev) =>
        prev.map((item) =>
          item.requestId === requestId
            ? {
                ...item,
                saving: false,
                error: err instanceof Error ? err.message : "Could not save login to Vault.",
              }
            : item,
        ),
      );
    }
  };

  const closeProfileModal = useCallback(() => setProfileOpen(false), []);

  const renderModelSelector = () => (
    <div className="studio-model-pill">
      <IconBot size={13} />
      <select
        className="studio-select-bare"
        aria-label="Active AI Provider"
        value={settings.ai.provider}
        onChange={(e) => {
          const nextProvider = e.target.value as BrowserSettings["ai"]["provider"];
          const presets = getModelPresetsForProvider(nextProvider);
          const keepModel = presets.some((p) => p.id === settings.ai.model.trim());
          const keepFast =
            !settings.ai.fastModel?.trim() ||
            presets.some((p) => p.id === settings.ai.fastModel?.trim());
          onUpdateSettings({
            ai: {
              ...settings.ai,
              provider: nextProvider,
              model: keepModel ? settings.ai.model : getDefaultModelForProvider(nextProvider),
              ...(keepFast ? {} : { fastModel: "" }),
            },
          });
        }}
      >
        <optgroup label="Cloud & Local API">
          <option value="anthropic">Anthropic Claude</option>
          <option value="openai">OpenAI</option>
          <option value="gemini">Google Gemini</option>
          <option value="openrouter">OpenRouter</option>
          <option value="groq">Groq</option>
          <option value="ollama">Ollama Local</option>
          <option value="compatible">OpenAI-Compatible</option>
        </optgroup>
        <optgroup label="CLI Agent Bots">
          {CLI_AGENT_BOT_PRESETS.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.shortLabel}
            </option>
          ))}
        </optgroup>
      </select>
      <span className="studio-model-sep">/</span>
      <ModelPresetSelect
        provider={settings.ai.provider}
        value={settings.ai.model}
        bare
        className="studio-select-bare"
        selectStyle={{ maxWidth: 185 }}
        ariaLabel="Active AI model preset"
        onChange={(model) =>
          onUpdateSettings({
            ai: { ...settings.ai, model },
          })
        }
      />
    </div>
  );

  const activeWhisperText =
    retryLabel ??
    (chat.status === "running"
      ? formatCompanionActivityLabel(companionActivity)
      : chat.status === "waiting_user"
        ? "Waiting for input"
        : null);

  const handleHeroPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const nx = ((e.clientX - r.left) / Math.max(1, r.width) - 0.5) * 2;
    const ny = ((e.clientY - r.top) / Math.max(1, r.height) - 0.5) * 2;
    e.currentTarget.style.setProperty("--hx", `${(nx * 6).toFixed(2)}deg`);
    e.currentTarget.style.setProperty("--hy", `${(-ny * 6).toFixed(2)}deg`);
    e.currentTarget.style.setProperty("--gx", `${(((nx + 1) / 2) * 100).toFixed(1)}%`);
    e.currentTarget.style.setProperty("--gy", `${(((ny + 1) / 2) * 100).toFixed(1)}%`);
  };

  const handleHeroPointerLeave = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.style.setProperty("--hx", "0deg");
    e.currentTarget.style.setProperty("--hy", "0deg");
  };

  const handleCardPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = (((e.clientX - r.left) / Math.max(1, r.width)) * 100).toFixed(1);
    const py = (((e.clientY - r.top) / Math.max(1, r.height)) * 100).toFixed(1);
    e.currentTarget.style.setProperty("--mx", `${px}%`);
    e.currentTarget.style.setProperty("--my", `${py}%`);
  };

  const heroLead =
    studioMode === "research"
      ? "What should we"
      : studioMode === "automate"
        ? "What should I"
        : "What's the";
  const heroAccent =
    studioMode === "research"
      ? "dig into?"
      : studioMode === "automate"
        ? "handle?"
        : "move?";

  return (
    <div
      className={`agent-chat-studio ${dragOver ? "is-drag-over" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        handleDrop(e);
      }}
    >
      <div className="studio-ambient-canvas" aria-hidden="true">
        <div className="studio-ambient-orb orb-a" />
        <div className="studio-ambient-orb orb-b" />
        <div className="studio-ambient-orb orb-c" />
      </div>

      {/* Floating Glass Header */}
      <header className="studio-topbar">
        <div className="studio-topbar-left">
          {activeWs && (
            <div className="studio-ws-pill">
              {activeWs.name.trim().toLowerCase() !== "general" && (
                <WorkspaceBadge name={activeWs.name} color={activeWs.accentHex} size={15} />
              )}
              <span>{activeWs.name}</span>
            </div>
          )}
          <div className={`studio-status-chip state-${chat.status}`}>
            <span className="studio-status-dot" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
          {!isEmpty && activeSession && (
            <span className="studio-thread-title">{activeSession.title}</span>
          )}
        </div>

        <div className="studio-topbar-right">
          {renderModelSelector()}
          <button
            type="button"
            className="studio-ghost-btn"
            onClick={onNewChat}
            title="Start a new chat"
          >
            <IconPlus size={14} />
            <span>New chat</span>
          </button>
          <button
            type="button"
            className="studio-icon-pill"
            title="Settings"
            onClick={() => onNavigate("vizzard://settings?section=ai")}
          >
            <IconSettings size={15} />
          </button>
        </div>
      </header>

      {isEmpty ? (
        <div className="studio-intro-wrap">
          {/* Interactive Companion Halo Stage */}
          <div
            className="studio-companion-theater"
            onPointerMove={handleHeroPointerMove}
            onPointerLeave={handleHeroPointerLeave}
          >
            <div className="studio-hero-orb-wrap">
              <div className="studio-hero-halo" aria-hidden="true" />
              <div className="studio-hero-orb">
                <CompanionSlot
                  variant="hero"
                  status={chat.status}
                  activity={companionActivity}
                  companionVariant={companionVariant}
                  onClick={() => setProfileOpen(true)}
                />
              </div>
            </div>
            <button
              type="button"
              className="studio-avatar-profile-btn"
              onClick={() => setProfileOpen(true)}
              title="Open character profile"
            >
              <span className="studio-avatar-live-dot" aria-hidden="true" />
              <span>{activePresetMeta.name}</span>
              <IconChevronDown size={12} />
            </button>
            <div className="studio-intro-copy">
              <h1>
                {heroLead}{" "}
                <span className="studio-hero-gradient-word">{heroAccent}</span>
              </h1>
              <p>
                Cross-tab research, multi-step flows, and connected apps in one live thread.
              </p>
            </div>
          </div>

          {/* Floating Frosted Composer Card */}
          <div className="studio-composer-card">
            <div className="studio-mode-row">
              <div className="studio-mode-segment" role="tablist" aria-label="Chat mode">
                {(
                  [
                    { id: "converse", label: "Converse" },
                    { id: "research", label: "Deep research" },
                    { id: "automate", label: "Autopilot" },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={studioMode === m.id}
                    className={`studio-mode-pill ${studioMode === m.id ? "active" : ""}`}
                    onClick={() => setStudioMode(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              {webTabs.length > 0 && (
                <div className="studio-target-select">
                  <span>Target</span>
                  <select
                    className="studio-select-bare"
                    value={targetTab?.id ?? ""}
                    onChange={(e) => setSelectedTargetTabId(e.target.value)}
                  >
                    {webTabs.map((t) => (
                      <option key={t.id} value={t.id}>
                        {(t.title || t.url).slice(0, 30)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <AttachmentBadgeList attachments={attachments} onRemove={removeAttachment} />

            <div className="mention-composer-anchor">
              {slashMatch && (
                <SlashCommandPopup
                  skills={skills}
                  query={slashMatch.query}
                  activeIndex={slashIndex}
                  onHoverIndex={setSlashIndex}
                  onSelect={(sk) => handlePickSlashSkill(sk, introTextareaRef)}
                  onManageSkills={() => {
                    setSlashMatch(null);
                    setSkillsModalOpen(true);
                  }}
                />
              )}
              {mentionMatch && !slashMatch && (
                <AppMentionComposerPopup
                  apps={connectedApps}
                  query={mentionMatch.query}
                  activeIndex={mentionIndex}
                  onHoverIndex={setMentionIndex}
                  onSelect={(app) => handlePickMention(app, introTextareaRef)}
                  onOpenExternalApps={() => {
                    setMentionMatch(null);
                    onNavigate("vizzard://external-apps");
                  }}
                />
              )}
              {voice.error && (
                <div className="voice-error-banner" role="alert">
                  <span>{voice.error}</span>
                  <button type="button" onClick={voice.clearError} title="Dismiss">
                    ×
                  </button>
                </div>
              )}
              <textarea
                ref={introTextareaRef}
                className="studio-textarea"
                value={draft}
                onChange={(e) => handleDraftChange(e.target.value, e.target.selectionStart)}
                onPaste={handlePaste}
                onKeyDown={(e) => handleComposerKeyDown(e, introTextareaRef)}
                placeholder={
                  studioMode === "research"
                    ? "Drop a topic, / for skills, or @ for connected apps..."
                    : studioMode === "automate"
                      ? "Describe the flow, / for skills, or @ for apps..."
                      : "Ask anything, / for skills, @ for apps, or drop files..."
                }
              />
            </div>

            <div className="studio-composer-footer">
              <div className="studio-capability-links">
                <AttachPickerButton busy={attaching} onPick={pickAttachments} />
                <button
                  type="button"
                  className="studio-cap-btn"
                  onClick={() => setSkillsModalOpen(true)}
                >
                  <span>/ Skills ({skills.length})</span>
                </button>
                <button
                  type="button"
                  className="studio-cap-btn"
                  onClick={() => onNavigate("vizzard://external-apps")}
                >
                  <IconBot size={12} />
                  <span>
                    {connectedAppsCount > 0 ? `Apps (${connectedAppsCount})` : "Apps"}
                  </span>
                </button>
                <button
                  type="button"
                  className="studio-cap-btn"
                  onClick={() => onNavigate("vizzard://reader")}
                >
                  <IconLayoutFocusLeft size={12} />
                  <span>Reader</span>
                </button>
                <PermissionShieldPicker
                  mode={settings.ai.permissionMode ?? "ask_necessary"}
                  direction="down"
                  compact
                  onChange={(permissionMode) =>
                    onUpdateSettings({
                      ai: { ...settings.ai, permissionMode },
                    })
                  }
                />
                <EffortSelectPill
                  compact
                  value={settings.ai.effort}
                  onChange={(effort) =>
                    onUpdateSettings({
                      ai: { ...settings.ai, effort },
                    })
                  }
                />
              </div>

              <div className="studio-composer-right">
                <VoiceMicButton voice={voice} compact />
                <VoiceReplyToggle voice={voice} compact />
                <button
                  type="button"
                  className="studio-send-btn"
                  disabled={!draft.trim() && attachments.length === 0}
                  onClick={() => submitPrompt()}
                  title="Send prompt (Enter)"
                >
                  <span>Send</span>
                  <IconArrowRight size={13} />
                </button>
              </div>
            </div>
          </div>

          {/* Interactive Bento Prompt Cards */}
          <div className="studio-starters-section">
            <div className="studio-starters-head">
              <span>Jump right in</span>
            </div>
            <div className="studio-starters-grid">
              {STUDIO_STARTERS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="studio-starter-card"
                  onPointerMove={handleCardPointerMove}
                  onClick={() => {
                    setStudioMode(s.mode);
                    submitPrompt(s.prompt);
                  }}
                >
                  <div className="studio-starter-top">
                    <strong>{s.title}</strong>
                    <span className={`studio-starter-mode mode-${s.mode}`}>{s.mode}</span>
                  </div>
                  <span className="studio-starter-sub">{s.subtitle}</span>
                  <span className="studio-starter-arrow" aria-hidden="true">
                    <IconArrowRight size={13} />
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="studio-active-layout">
          {/* Left Companion Rail — shows ONLY selected avatar + active state; click opens Character Profile */}
          <aside className="studio-companion-rail">
            <div className="studio-rail-stage">
              <CompanionSlot
                variant="rail"
                status={chat.status}
                activity={companionActivity}
                companionVariant={companionVariant}
                onClick={() => setProfileOpen(true)}
              />
              {activeWhisperText && (
                <div className="studio-companion-whisper">{activeWhisperText}</div>
              )}
              <button
                type="button"
                className="studio-avatar-profile-btn"
                onClick={() => setProfileOpen(true)}
                title="Open character profile"
              >
                <span>{activePresetMeta.name}</span>
                <IconChevronDown size={12} />
              </button>
            </div>

            {targetTab && (
              <div className="studio-rail-info">
                <div className="studio-rail-label">Linked tab</div>
                <div className="studio-rail-tab-row" title={targetTab.url}>
                  <SiteLogo faviconUrl={targetTab.faviconUrl} pageUrl={targetTab.url} size={14} />
                  <span className="studio-rail-tab">{targetTab.title || targetTab.url}</span>
                  {onFocusTab && (
                    <button
                      type="button"
                      className="studio-tab-redirect-btn"
                      title="Switch to linked tab"
                      aria-label="Redirect to linked tab"
                      onClick={() => onFocusTab(targetTab.id, targetTab.url)}
                    >
                      <IconExternalLink size={12} />
                    </button>
                  )}
                </div>
              </div>
            )}
            <button
              type="button"
              className="studio-cap-btn"
              style={{ width: "100%", justifyContent: "center" }}
              onClick={() => onNavigate("vizzard://external-apps")}
            >
              <IconPuzzle size={13} />
              <span>
                {connectedAppsCount > 0 ? `External Apps (${connectedAppsCount})` : "Connect External Apps"}
              </span>
            </button>
          </aside>

          {/* Main Chronological Agent Feed + Composer */}
          <div className="studio-conversation-col">
            <div className="studio-feed">
              <div className="studio-feed-inner">
                {mergeConsecutiveAssistantMessages(chat.messages).map((m) => (
                  <AgentMessageCard
                    key={m.id}
                    message={m}
                    tabs={tabs}
                    onFocusTab={onFocusTab}
                    onCloseTab={(tabId) => {
                      void window.vizzardAPI?.invoke("tabs:close", { tabId });
                    }}
                    onStopSubagent={(subagentId) => {
                      void window.vizzardAPI?.invoke("chat:stop-subagent", { subagentId });
                    }}
                  />
                ))}
                <AgentRequestsStack
                  requests={requests}
                  savablePrompts={savablePrompts}
                  onAnswerRequest={onAnswerRequest}
                  onSavableLogin={(info) =>
                    setSavablePrompts((prev) => [
                      ...prev.filter((item) => item.requestId !== info.requestId),
                      info,
                    ])
                  }
                  onSaveVaultLogin={handleSaveVaultLogin}
                  onDismissSavablePrompt={(reqId) =>
                    setSavablePrompts((prev) => prev.filter((item) => item.requestId !== reqId))
                  }
                />
                {chat.retryCountdownSec && chat.retryCountdownSec > 0 ? (
                  <div className="agent-retry-card" role="status" aria-live="polite">
                    <div className="agent-retry-card-row">
                      <span className="agent-retry-card-text">
                        {chat.retryReason || "Model stopped suddenly"}, retrying in{" "}
                        <strong>{chat.retryCountdownSec}s</strong>
                      </span>
                      <button type="button" className="agent-retry-stop-btn" onClick={onStop}>
                        Stop
                      </button>
                    </div>
                    <div className="agent-retry-bar">
                      <div
                        className="agent-retry-bar-fill"
                        style={{
                          width: `${Math.min(100, (chat.retryCountdownSec / Math.max(1, chat.retryTotalSec || 10)) * 100)}%`,
                        }}
                      />
                    </div>
                  </div>
                ) : null}
                <div ref={feedEndRef} />
              </div>
            </div>

            <form
              className="studio-dock-composer"
              onSubmit={(e) => {
                e.preventDefault();
                submitPrompt();
              }}
            >
              <AttachmentBadgeList attachments={attachments} onRemove={removeAttachment} />
              {voice.error && (
                <div className="voice-error-banner" role="alert">
                  <span>{voice.error}</span>
                  <button type="button" onClick={voice.clearError} title="Dismiss">
                    ×
                  </button>
                </div>
              )}

              <div className="mention-composer-anchor">
                {slashMatch && (
                  <SlashCommandPopup
                    skills={skills}
                    query={slashMatch.query}
                    activeIndex={slashIndex}
                    onHoverIndex={setSlashIndex}
                    onSelect={(sk) => handlePickSlashSkill(sk, dockTextareaRef)}
                    onManageSkills={() => {
                      setSlashMatch(null);
                      setSkillsModalOpen(true);
                    }}
                  />
                )}
                {mentionMatch && !slashMatch && (
                  <AppMentionComposerPopup
                    apps={connectedApps}
                    query={mentionMatch.query}
                    activeIndex={mentionIndex}
                    onHoverIndex={setMentionIndex}
                    onSelect={(app) => handlePickMention(app, dockTextareaRef)}
                    onOpenExternalApps={() => {
                      setMentionMatch(null);
                      onNavigate("vizzard://external-apps");
                    }}
                  />
                )}
                <textarea
                  ref={dockTextareaRef}
                  className="studio-dock-input"
                  value={draft}
                  onChange={(e) => handleDraftChange(e.target.value, e.target.selectionStart)}
                  onPaste={handlePaste}
                  onKeyDown={(e) => handleComposerKeyDown(e, dockTextareaRef)}
                  placeholder={
                    isRunning
                      ? "Queue a follow-up, / for skills, or @ for apps"
                      : "Follow up, / for skills, @ for connected apps, or attach files"
                  }
                />
              </div>
              <div className="studio-dock-actions">
                <AttachPickerButton busy={attaching} onPick={pickAttachments} />
                <button
                  type="button"
                  className="studio-slash-trigger-btn"
                  title="Skills & / commands"
                  onClick={() => setSkillsModalOpen(true)}
                >
                  <span>/ Skills</span>
                </button>
                <PermissionShieldPicker
                  compact
                  direction="up"
                  mode={settings.ai.permissionMode ?? "ask_necessary"}
                  onChange={(permissionMode) =>
                    onUpdateSettings({
                      ai: { ...settings.ai, permissionMode },
                    })
                  }
                />
                <EffortSelectPill
                  compact
                  value={settings.ai.effort}
                  onChange={(effort) =>
                    onUpdateSettings({
                      ai: { ...settings.ai, effort },
                    })
                  }
                />
                <VoiceMicButton voice={voice} compact />
                <VoiceReplyToggle voice={voice} compact />
                {webTabs.length > 0 && (
                  <span className="studio-dock-target">
                    Page: {(targetTab?.title || targetTab?.url || "None").slice(0, 28)}
                  </span>
                )}
                <div style={{ display: "flex", gap: 8, alignItems: "center", marginLeft: "auto" }}>
                  <button
                    type="button"
                    className="studio-inline-profile-trigger"
                    onClick={() => setProfileOpen(true)}
                    title="Open character profile"
                  >
                    <span>{activePresetMeta.name}</span>
                    <IconChevronDown size={12} />
                  </button>
                  {isRunning ? (
                    <>
                      <button
                        type="submit"
                        className="studio-ghost-btn"
                        disabled={!draft.trim()}
                      >
                        Steer
                      </button>
                      <button
                        type="button"
                        className="studio-stop-btn"
                        onClick={onStop}
                        title="Stop agent"
                      >
                        <IconStopSquare size={12} />
                      </button>
                    </>
                  ) : (
                    <button
                      type="submit"
                      className="studio-send-btn compact"
                      disabled={!draft.trim() && attachments.length === 0}
                    >
                      <span>Send</span>
                      <IconArrowRight size={13} />
                    </button>
                  )}
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      <CompanionProfileModal
        open={profileOpen}
        activeVariant={companionVariant}
        onClose={closeProfileModal}
      />

      <SkillsManagerModal
        open={skillsModalOpen}
        skills={skills}
        onClose={() => setSkillsModalOpen(false)}
        onUseSkill={(sk) =>
          handlePickSlashSkill(sk, isEmpty ? introTextareaRef : dockTextareaRef)
        }
        onRefresh={refreshSkills}
      />
    </div>
  );
};
