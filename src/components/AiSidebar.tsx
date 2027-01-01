import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CLI_AGENT_BOT_PRESETS,
  getCliAgentBotMeta,
  getDefaultModelForProvider,
  getModelPresetsForProvider,
  isCliAgentProviderId,
  type BrowserSettings,
  type ChatAttachmentSummary,
  type ChatLoopState,
  type TabSnapshot,
  type UserRequestAnswer,
  type UserRequestView,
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
import {
  AppMentionComposerPopup,
  applyAtMention,
  detectAtMention,
  useConnectedMcpApps,
  type AtMentionMatch,
  type ConnectedAppSummary,
} from "./AppMentionComposerPopup";
import { CompanionProfileModal } from "./CompanionProfileModal";
import {
  BUILTIN_COMPANION_PERSONAS,
  resolveCompanionDisplayName,
  resolveCompanionPersona,
  type CompanionPersonaId,
} from "../../shared/companionPersonas";
import { CompanionSlot } from "./CompanionSlot";
import { EffortSelectPill, ModelPresetSelect } from "./AiModelControls";
import { useVoiceConversation, VoiceMicButton, VoiceReplyToggle } from "./VoiceControls";
import type { CompanionVariant } from "../three/companionModels";
import {
  deriveCompanionActivity,
  formatCompanionActivityLabel,
  getStoredCompanionVariant,
  subscribeCompanionVariant,
} from "../three/companionActivity";
import {
  IconArrowRight,
  IconChevronDown,
  IconClose,
  IconExpandWindow,
  IconExternalLink,
  IconPlus,
  IconSettings,
  IconStopSquare,
  SiteLogo,
} from "./Icons";

interface AiSidebarProps {
  chat: ChatLoopState;
  requests: UserRequestView[];
  activeTab: TabSnapshot | null;
  tabs?: TabSnapshot[];
  settings: BrowserSettings;
  onSend: (prompt: string, attachments?: ChatAttachmentSummary[]) => void;
  onSteer: (instruction: string) => void;
  onStop: () => void;
  onClear: () => void;
  onSelectChat?: (sessionId: string) => void;
  onOpenFullChat?: () => void;
  onFocusTab?: (tabId?: string, fallbackUrl?: string) => void;
  onAnswerRequest: (
    requestId: string,
    answer: UserRequestAnswer,
  ) => Promise<{ handled?: boolean; savableLogin?: SavableLoginSummary } | void>;
  onUpdateSettings: (patch: Partial<BrowserSettings>) => void;
  onCloseSidebar: () => void;
}

const SIDEBAR_QUICK_PROMPTS = [
  "Summarize key points on this page",
  "Extract structured items into a list",
  "Inspect available forms on this tab",
];

export const AiSidebar: React.FC<AiSidebarProps> = React.memo(({
  chat,
  requests,
  activeTab,
  tabs,
  settings,
  onSend,
  onSteer,
  onStop,
  onClear,
  onSelectChat,
  onOpenFullChat,
  onFocusTab,
  onAnswerRequest,
  onUpdateSettings,
  onCloseSidebar,
}) => {
  const [input, setInput] = useState("");
  const [showConfig, setShowConfig] = useState(false);
  const [savablePrompts, setSavablePrompts] = useState<SavablePromptItem[]>([]);
  const [companionVariant, setCompanionVariant] = useState<CompanionVariant>(() =>
    getStoredCompanionVariant()
  );
  const [profileOpen, setProfileOpen] = useState(false);
  const closeProfileModal = useCallback(() => setProfileOpen(false), []);
  const [dragOver, setDragOver] = useState(false);
  const [mentionMatch, setMentionMatch] = useState<AtMentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashMatch, setSlashMatch] = useState<SlashCommandMatch | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [skillsModalOpen, setSkillsModalOpen] = useState(false);
  const connectedApps = useConnectedMcpApps();
  const { skills, refreshSkills } = useAgentSkills(activeTab?.url);
  const sidebarTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const onFocusChat = () => {
      requestAnimationFrame(() => sidebarTextareaRef.current?.focus());
    };
    window.addEventListener("vizzard:focus-chat-input", onFocusChat);
    return () => window.removeEventListener("vizzard:focus-chat-input", onFocusChat);
  }, []);
  const threadRef = useRef<HTMLDivElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    const onOpenModal = () => setProfileOpen(true);
    window.addEventListener("vizzard:open-companion-modal", onOpenModal);
    return () => window.removeEventListener("vizzard:open-companion-modal", onOpenModal);
  }, []);

  const isRunning = chat.status === "running" || chat.status === "waiting_user";
  const companionActivity = deriveCompanionActivity(chat);

  const handleVoiceTranscript = useCallback(
    (text: string, shouldAutoSend: boolean) => {
      const clean = text.trim();
      if (!clean) return;
      if (shouldAutoSend) {
        if (isRunning) {
          onSteer(clean);
        } else {
          const attached = attachments.length > 0 ? [...attachments] : undefined;
          onSend(clean, attached);
          if (attached) clearAttachments();
        }
        return;
      }
      setInput((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean));
      requestAnimationFrame(() => sidebarTextareaRef.current?.focus());
    },
    [attachments, clearAttachments, isRunning, onSend, onSteer],
  );

  const voice = useVoiceConversation({
    chat,
    settings,
    onUpdateSettings,
    onTranscribedText: handleVoiceTranscript,
  });
  const sessions = chat.sessions ?? [];
  const activeSessionTitle =
    sessions.find((s) => s.id === chat.sessionId)?.title || "Companion chat";
  const activeCompanionName = resolveCompanionDisplayName(
    settings.companionName,
    settings.ownerProfile,
  );
  const activePersonaResolved = resolveCompanionPersona(
    settings.ai.activePersonaId,
    settings.ai.customPersonaInstructions,
    {
      companionName: settings.companionName,
      ownerProfile: settings.ownerProfile,
    },
  );

  const lastMessage = chat.messages[chat.messages.length - 1];
  const liveTextLen = (lastMessage?.text?.length ?? 0) + (lastMessage?.thinkingText?.length ?? 0);

  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 140 || lastMessage?.streaming) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chat.messages.length, requests.length, liveTextLen, lastMessage?.streaming]);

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

  const handlePickSidebarSlash = (skill: AgentSkillItem) => {
    if (skill.command === "clear") {
      setInput("");
      setSlashMatch(null);
      onClear();
      return;
    }
    if (skill.command === "stop") {
      setInput("");
      setSlashMatch(null);
      onStop();
      return;
    }
    const nextRes = slashMatch
      ? applySlashCommand(input, slashMatch, skill.command)
      : { nextValue: `/${skill.command} `, nextCursor: skill.command.length + 2 };
    setInput(nextRes.nextValue);
    setSlashMatch(null);
    setSlashIndex(0);
    requestAnimationFrame(() => {
      const el = sidebarTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextRes.nextCursor, nextRes.nextCursor);
      }
    });
  };

  const handlePickSidebarMention = (app: ConnectedAppSummary) => {
    if (!mentionMatch) return;
    const { nextValue, nextCursor } = applyAtMention(input, mentionMatch, app.name);
    setInput(nextValue);
    setMentionMatch(null);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const el = sidebarTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const val = input.trim();
    const attached = attachments.length > 0 ? [...attachments] : undefined;
    if (!val && !attached) return;
    voice.notifyTextSubmit();
    setInput("");
    setMentionMatch(null);
    setSlashMatch(null);
    if (isRunning && val) {
      onSteer(val);
    } else {
      onSend(val, attached);
      if (attached) clearAttachments();
    }
  };

  return (
    <aside
      className={`ai-sidebar ${dragOver ? "is-drag-over" : ""}`}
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
      <div className="ai-header">
        <div className="ai-header-identity">
          {chat.messages.length > 0 && (
            <div className="ai-header-koda-avatar">
              <CompanionSlot
                variant="dock"
                status={chat.status}
                activity={companionActivity}
                companionVariant={companionVariant}
                onClick={() => setProfileOpen(true)}
                title={`Open ${activeCompanionName} profile`}
              />
            </div>
          )}
          <div className="ai-header-titles">
            {sessions.length > 1 && onSelectChat ? (
              <select
                className="ai-session-select"
                aria-label="Switch active companion chat"
                value={chat.sessionId}
                onChange={(e) => onSelectChat(e.target.value)}
              >
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            ) : (
              <strong className="ai-header-title" title={activeSessionTitle}>
                {activeSessionTitle}
              </strong>
            )}
            <span className={`ai-status-sub state-${chat.status}`} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span>
                {chat.retryCountdownSec && chat.retryCountdownSec > 0
                  ? `${chat.retryReason || "Retrying"} (${chat.retryCountdownSec}s)`
                  : chat.status === "idle"
                    ? activePersonaResolved.name
                    : chat.status === "running"
                      ? formatCompanionActivityLabel(companionActivity)
                      : chat.status === "waiting_user"
                        ? "Needs input"
                        : "Attention"}
              </span>
              <select
                aria-label="Switch companion persona mode"
                title="Switch companion specialist mode"
                value={settings.ai.activePersonaId || "koda-general"}
                onChange={(e) => {
                  const nextId = e.target.value as CompanionPersonaId;
                  const chosen = resolveCompanionPersona(nextId);
                  onUpdateSettings({
                    ai: {
                      ...settings.ai,
                      activePersonaId: nextId,
                      effort: chosen.defaultEffort,
                    },
                  });
                }}
                style={{
                  fontSize: 10.5,
                  padding: "1px 6px",
                  borderRadius: 999,
                  border: "1px solid var(--border-subtle, rgba(128,128,128,0.28))",
                  background: "var(--bg-surface, rgba(128,128,128,0.08))",
                  color: "inherit",
                  cursor: "pointer",
                  maxWidth: 96,
                }}
              >
                {BUILTIN_COMPANION_PERSONAS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.shortLabel}
                  </option>
                ))}
              </select>
            </span>
          </div>
        </div>

        <div className="ai-header-actions">
          {onOpenFullChat && (
            <button
              type="button"
              className="icon-btn"
              title="Open full companion chat"
              onClick={onOpenFullChat}
            >
              <IconExpandWindow size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="New chat"
            onClick={onClear}
          >
            <IconPlus size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Provider settings"
            onClick={() => setShowConfig((v) => !v)}
          >
            <IconSettings size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Hide side chat"
            onClick={onCloseSidebar}
          >
            <IconClose size={14} />
          </button>
        </div>
      </div>

      {activeTab && !activeTab.url.startsWith("vizzard://") && (
        <div className="ai-context-ribbon" title={activeTab.url}>
          <SiteLogo faviconUrl={activeTab.faviconUrl} pageUrl={activeTab.url} size={13} />
          <span className="ai-context-label">Page</span>
          <span className="ai-context-target">{activeTab.title || activeTab.url}</span>
          {onFocusTab && (
            <button
              type="button"
              className="studio-tab-redirect-btn"
              title="Focus this tab"
              aria-label="Redirect to active page tab"
              onClick={() => onFocusTab(activeTab.id, activeTab.url)}
            >
              <IconExternalLink size={12} />
            </button>
          )}
        </div>
      )}

      {showConfig && (
        <div className="ai-config-panel">
          <div className="row-between">
            <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>Provider</span>
            <select
              className="field-select"
              style={{ width: 196 }}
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
              <optgroup label="Local CLI Agent Bots">
                {CLI_AGENT_BOT_PRESETS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.shortLabel}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
          <ModelPresetSelect
            provider={settings.ai.provider}
            value={settings.ai.model}
            onChange={(model) =>
              onUpdateSettings({ ai: { ...settings.ai, model } })
            }
            ariaLabel="Sidebar model preset"
          />
          {isCliAgentProviderId(settings.ai.provider) && (
            <input
              className="field-input"
              placeholder={`CLI path (${getCliAgentBotMeta(settings.ai.provider)?.defaultExecutable || "binary"})`}
              value={settings.ai.cliExecutablePath || settings.ai.claudeExecutablePath || ""}
              onChange={(e) =>
                onUpdateSettings({
                  ai: {
                    ...settings.ai,
                    cliExecutablePath: e.target.value,
                    ...(settings.ai.provider === "claude-acp"
                      ? { claudeExecutablePath: e.target.value }
                      : {}),
                  },
                })
              }
            />
          )}
          {settings.ai.provider !== "ollama" &&
            settings.ai.provider !== "compatible" &&
            !isCliAgentProviderId(settings.ai.provider) && (
              <input
                type="password"
                className="field-input"
                placeholder="API key"
                value={settings.ai.apiKey}
                onChange={(e) =>
                  onUpdateSettings({ ai: { ...settings.ai, apiKey: e.target.value } })
                }
              />
            )}
        </div>
      )}

      <div ref={threadRef} className="ai-thread">
        {chat.messages.length === 0 && (
          <div className="ai-empty-stage">
            <CompanionSlot
              variant="dock"
              status={chat.status}
              activity={companionActivity}
              companionVariant={companionVariant}
              onClick={() => setProfileOpen(true)}
            />
            <button
              type="button"
              className="studio-avatar-profile-btn"
              onClick={() => setProfileOpen(true)}
              title="Open companion profile"
            >
              <span>{activeCompanionName}</span>
              <IconChevronDown size={12} />
            </button>
            <div className="ai-empty-copy">
              <strong>
                {settings.ownerProfile?.ownerName
                  ? `Ready for you, ${settings.ownerProfile.ownerName}`
                  : activeCompanionName}
              </strong>
              <span>
                Inspect this tab, run /routine workflows, or drop files alongside the active page.
              </span>
            </div>
            <div className="ai-quick-prompts">
              {SIDEBAR_QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="ai-quick-prompt-btn"
                  onClick={() => onSend(q)}
                >
                  <span>{q}</span>
                  <IconArrowRight size={13} />
                </button>
              ))}
            </div>
          </div>
        )}

        {mergeConsecutiveAssistantMessages(chat.messages).map((m) => (
          <AgentMessageCard
            key={m.id}
            message={m}
            compact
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
        {chat.retryCountdownSec && chat.retryCountdownSec > 0 ? (
          <div className="agent-retry-card compact" role="status" aria-live="polite">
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
        <div ref={threadEndRef} />
      </div>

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

      <form className="ai-composer" onSubmit={handleSubmit}>
        <div className="ai-composer-card mention-composer-anchor">
          {slashMatch && (
            <SlashCommandPopup
              skills={skills}
              query={slashMatch.query}
              activeIndex={slashIndex}
              activePersonaId={settings.ai.activePersonaId}
              onHoverIndex={setSlashIndex}
              onSelect={handlePickSidebarSlash}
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
              onSelect={handlePickSidebarMention}
              onOpenExternalApps={() => {
                setMentionMatch(null);
                void window.vizzardAPI?.invoke("tabs:create", {
                  url: "vizzard://external-apps",
                  focus: true,
                });
              }}
            />
          )}
          <AttachmentBadgeList attachments={attachments} onRemove={removeAttachment} />
          {voice.error && (
            <div className="voice-error-banner" role="alert">
              <span>{voice.error}</span>
              <button type="button" onClick={voice.clearError} title="Dismiss">
                ×
              </button>
            </div>
          )}
          <textarea
            ref={sidebarTextareaRef}
            className="ai-textarea"
            value={input}
            onChange={(e) => {
              const nextVal = e.target.value;
              const cursor = e.target.selectionStart ?? nextVal.length;
              setInput(nextVal);
              const nextSlash = detectSlashCommand(nextVal, cursor);
              setSlashMatch(nextSlash);
              setSlashIndex(0);
              setMentionMatch(nextSlash ? null : detectAtMention(nextVal, cursor));
              setMentionIndex(0);
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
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
                if (
                  (e.key === "Enter" || e.key === "Tab") &&
                  !e.shiftKey &&
                  filteredSlashSkills.length > 0
                ) {
                  e.preventDefault();
                  const chosen = filteredSlashSkills[slashIndex] ?? filteredSlashSkills[0];
                  if (chosen) handlePickSidebarSlash(chosen);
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
                  setMentionIndex(
                    (i) => (i - 1 + filteredMentionApps.length) % filteredMentionApps.length,
                  );
                  return;
                }
                if (
                  (e.key === "Enter" || e.key === "Tab") &&
                  !e.shiftKey &&
                  filteredMentionApps.length > 0
                ) {
                  e.preventDefault();
                  const chosen = filteredMentionApps[mentionIndex] ?? filteredMentionApps[0];
                  if (chosen) handlePickSidebarMention(chosen);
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
                handleSubmit(e);
              }
            }}
            placeholder={
              isRunning
                ? "Queue a follow-up"
                : "Message, / for skills, @ for apps, or drop files"
            }
          />
          <div className="ai-composer-bar">
            <div className="ai-composer-tools">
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
                iconOnly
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
            </div>
            <div className="ai-composer-submit">
              {isRunning ? (
                <button type="button" className="studio-stop-btn" onClick={onStop} title="Stop">
                  <IconStopSquare size={12} />
                </button>
              ) : (
                <button
                  type="submit"
                  className="ai-send-orb"
                  disabled={!input.trim() && attachments.length === 0}
                  title="Send prompt (Enter)"
                >
                  <IconArrowRight size={13} />
                </button>
              )}
            </div>
          </div>
        </div>
      </form>

      <CompanionProfileModal
        open={profileOpen}
        activeVariant={companionVariant}
        onClose={closeProfileModal}
      />

      <SkillsManagerModal
        open={skillsModalOpen}
        skills={skills}
        onClose={() => setSkillsModalOpen(false)}
        onUseSkill={(sk) => handlePickSidebarSlash(sk)}
        onRefresh={refreshSkills}
      />
    </aside>
  );
});
