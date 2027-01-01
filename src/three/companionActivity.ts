import type { ChatLoopState, SubagentRunView, ToolCallLog } from '../../shared/types';
import {
  COMPANION_ANIMATION_SETS,
  normalizeCompanionVariant,
  type CompanionActivity,
  type CompanionVariant,
} from './companionModels';
import { companionRendererPool } from './companionRendererPool';

const SEARCH_TOOLS = new Set([
  'web_search',
  'tab_find',
  'history_search',
  'memory_search',
  'public_search',
  'search',
]);

const TYPING_TOOLS = new Set([
  'tab_type',
  'tab_run',
  'tab_evaluate',
  'tab_select',
  'tab_press_key',
  'tab_fill',
  'task',
  'browser_script',
]);

const READING_TOOLS = new Set([
  'tab_read',
  'tab_diff',
  'fetch_content',
  'local_files_read',
  'tab_screenshot',
  'tab_open',
  'browser_snapshot',
]);

const COMPANION_STORAGE_KEY = 'vizzard:companionVariant';
const COMPANION_CHANGE_EVENT = 'vizzard:companion-change';

function classifyToolCallActivity(tool: ToolCallLog): CompanionActivity | null {
  const name = (tool.name || "").toLowerCase();
  if (
    SEARCH_TOOLS.has(name) ||
    name.includes("search") ||
    name.includes("find") ||
    name.includes("query")
  ) {
    return "searching";
  }
  if (
    TYPING_TOOLS.has(name) ||
    name.includes("type") ||
    name.includes("eval") ||
    name.includes("script") ||
    name.includes("write") ||
    name.includes("edit") ||
    name.includes("create") ||
    name.includes("save") ||
    name.includes("press") ||
    name.includes("fill") ||
    name.includes("click") ||
    name.includes("select") ||
    name === "tab_run"
  ) {
    return "typing";
  }
  if (
    READING_TOOLS.has(name) ||
    name.includes("read") ||
    name.includes("analy") ||
    name.includes("inspect") ||
    name.includes("fetch") ||
    name.includes("extract") ||
    name.includes("snapshot") ||
    name.includes("diff") ||
    name.includes("screenshot") ||
    name.includes("audit") ||
    name.includes("open")
  ) {
    return "reading";
  }
  return null;
}

/**
 * Maps current ChatLoopState + latest running tool/thinking trace to the rigged 3D companion animation state:
 * - Web search -> searching (magnifying glass sweep)
 * - Reading or analysing -> reading (open book + page turn)
 * - Writing on UI or a file -> typing (mechanical keyboard typing)
 * - Thinking / streaming thought tokens -> thinking (chin ponder + idea sparkle)
 */
export function deriveCompanionActivity(
  chat: Pick<ChatLoopState, "status" | "messages">
): CompanionActivity {
  if (chat.status === "waiting_user") {
    return "waiting";
  }
  if (chat.status !== "running") {
    return "idle";
  }

  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const msg = chat.messages[i];
    if (msg.role !== "assistant") continue;

    // While actively streaming thought tokens before text/tool execution, keep thinker animation active
    if (msg.streaming && msg.thinkingText && !msg.text) {
      const runningTool = (msg.toolCalls ?? []).find(
        (tc) => tc.status === "running" || tc.status === "waiting_feedback"
      );
      if (!runningTool) {
        return "thinking";
      }
    }

    const calls = msg.toolCalls ?? [];
    for (let j = calls.length - 1; j >= 0; j--) {
      if (calls[j].status === "running" || calls[j].status === "waiting_feedback") {
        const mapped = classifyToolCallActivity(calls[j]);
        if (mapped) return mapped;
        return "thinking";
      }
    }

    if (msg.streaming && calls.length > 0 && !msg.text) {
      const lastCall = calls[calls.length - 1];
      const mapped = classifyToolCallActivity(lastCall);
      if (mapped) return mapped;
    }

    if (msg.thinkingText || msg.streaming) {
      return "thinking";
    }
    break;
  }

  return "thinking";
}

export function deriveSubagentCompanionActivity(sa: SubagentRunView): CompanionActivity {
  if (sa.status !== 'running') {
    return 'idle';
  }
  const calls = sa.toolCalls ?? [];
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].status === 'running' || calls[i].status === 'waiting_feedback') {
      return classifyToolCallActivity(calls[i]) ?? 'thinking';
    }
  }
  const act = (sa.activeAction || '').toLowerCase();
  if (act.includes('search') || act.includes('find') || act.includes('query')) return 'searching';
  if (act.includes('type') || act.includes('click') || act.includes('script') || act.includes('edit')) {
    return 'typing';
  }
  if (act.includes('read') || act.includes('open') || act.includes('fetch') || act.includes('shot')) {
    return 'reading';
  }
  return 'thinking';
}

const SUBAGENT_VARIANT_ROSTER: CompanionVariant[] = ['koda'];

export function pickSubagentCompanionVariant(
  _activeMainVariant: CompanionVariant,
  _subagentIndex: number,
): CompanionVariant {
  return SUBAGENT_VARIANT_ROSTER[0];
}

export function formatCompanionActivityLabel(activity: CompanionActivity): string {
  switch (activity) {
    case 'searching':
      return 'Searching';
    case 'typing':
      return 'Writing & Running';
    case 'reading':
      return 'Reading Pages';
    case 'thinking':
      return 'Thinking';
    case 'waiting':
      return 'Needs Input';
    case 'greet':
      return 'Greeting';
    case 'celebrate':
      return 'Celebrating';
    case 'idle':
      return 'Standby';
    default: {
      const found = COMPANION_ANIMATION_SETS.find((a) => a.id === activity);
      return found ? found.label : 'Standby';
    }
  }
}

const syncedBakedVariants = new Set<CompanionVariant>();
let paintedMiraSyncBound = false;

export function syncCompanionFramesToMain(variant: CompanionVariant): void {
  if (typeof window === 'undefined' || !window.vizzardAPI) return;
  if (!paintedMiraSyncBound) {
    paintedMiraSyncBound = true;
    window.addEventListener('vizzard:painted-companion-ready', (e) => {
      const v = (e as CustomEvent<{ variant?: CompanionVariant }>).detail?.variant;
      if (v) {
        const normalized = normalizeCompanionVariant(v);
        syncedBakedVariants.delete(normalized);
        syncCompanionFramesToMain(normalized);
      }
    });
  }
  if (syncedBakedVariants.has(variant)) return;
  window.setTimeout(() => {
    try {
      if (syncedBakedVariants.has(variant)) return;
      const frames = companionRendererPool.bakeVariantFrames(variant);
      if (Object.keys(frames).length > 0) {
        syncedBakedVariants.add(variant);
        void window.vizzardAPI
          ?.invoke('companion:set-frames', {
            variant,
            frames: frames as Record<string, string[]>,
          })
          .catch(() => {
            syncedBakedVariants.delete(variant);
          });
      }
    } catch {
      // Ignore WebGL unavailability in non-GPU test harnesses
    }
  }, 60);
}

export function getStoredCompanionVariant(): CompanionVariant {
  if (typeof window === 'undefined') return 'koda';
  try {
    const raw = window.localStorage.getItem(COMPANION_STORAGE_KEY);
    const normalized = normalizeCompanionVariant(raw);
    if (raw !== normalized) {
      window.localStorage.setItem(COMPANION_STORAGE_KEY, normalized);
    }
    void window.vizzardAPI?.invoke('companion:set-active', { variant: normalized }).catch(() => {});
    syncCompanionFramesToMain(normalized);
    return normalized;
  } catch {
    // Ignore storage access restrictions
  }
  syncCompanionFramesToMain('koda');
  return 'koda';
}

export function setStoredCompanionVariant(variant: CompanionVariant): void {
  if (typeof window === 'undefined') return;
  const normalized = normalizeCompanionVariant(variant);
  try {
    window.localStorage.setItem(COMPANION_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage errors
  }
  void window.vizzardAPI?.invoke('companion:set-active', { variant: normalized }).catch(() => {});
  syncCompanionFramesToMain(normalized);
  window.dispatchEvent(new CustomEvent(COMPANION_CHANGE_EVENT, { detail: normalized }));
}

export function subscribeCompanionVariant(
  listener: (variant: CompanionVariant) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = (e: Event) => {
    const next = normalizeCompanionVariant((e as CustomEvent<string>).detail);
    listener(next);
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === COMPANION_STORAGE_KEY && e.newValue) {
      listener(normalizeCompanionVariant(e.newValue));
    }
  };
  window.addEventListener(COMPANION_CHANGE_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(COMPANION_CHANGE_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}
