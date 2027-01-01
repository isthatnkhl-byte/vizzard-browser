import type { OwnerCompanionProfile } from "./types";

export type CompanionPersonaId =
  | "koda-general"
  | "koda-research"
  | "koda-dev"
  | "koda-ops"
  | "koda-analyst"
  | "koda-writer";

export type PersonaToolGroupId =
  | "documents"
  | "workflows"
  | "delegation"
  | "advanced_browser"
  | "memory"
  | "external_mcp";

export interface CompanionPersonaProfile {
  id: CompanionPersonaId;
  name: string;
  shortLabel: string;
  roleTitle: string;
  tagline: string;
  accentHex: string;
  defaultEffort: "low" | "medium" | "high";
  preferredModelTier: "fast" | "smart";
  defaultToolGroups: readonly PersonaToolGroupId[];
  pinnedSkills: readonly string[];
  systemInstructions: string;
}

export const DEFAULT_COMPANION_DISPLAY_NAME = "Companion";

/**
 * Resolves the user-assigned formal companion name for UI and prompts.
 * Removes any hardcoded mascot name once the owner names their companion.
 */
export function resolveCompanionDisplayName(
  companionName?: string | null,
  ownerProfile?: Partial<OwnerCompanionProfile> | null,
): string {
  const raw = (companionName || ownerProfile?.companionName || "").trim();
  const cleaned = raw.replace(/\s+/g, " ").slice(0, 40).trim();
  return cleaned || DEFAULT_COMPANION_DISPLAY_NAME;
}

/**
 * Formats a persona display name dynamically with the user-assigned companion name.
 */
export function formatPersonaDisplayName(
  persona: Pick<CompanionPersonaProfile, "id" | "shortLabel">,
  companionName?: string | null,
  ownerProfile?: Partial<OwnerCompanionProfile> | null,
): string {
  const base = resolveCompanionDisplayName(companionName, ownerProfile);
  if (persona.id === "koda-general") return base;
  return `${base} · ${persona.shortLabel}`;
}

export const BUILTIN_COMPANION_PERSONAS: readonly CompanionPersonaProfile[] = [
  {
    id: "koda-general",
    name: "Companion",
    shortLabel: "General",
    roleTitle: "Generalist",
    tagline: "Everyday web detective, automation & fast answers",
    accentHex: "#c26b67",
    defaultEffort: "medium",
    preferredModelTier: "fast",
    defaultToolGroups: [],
    pinnedSkills: ["summarize", "research", "extract"],
    systemInstructions:
      "Persona: Generalist Browser Companion. Be fast, pragmatic, courteous, and action-oriented. Verify live page details before answering and keep replies crisp and directly actionable.",
  },
  {
    id: "koda-research",
    name: "Companion · Research",
    shortLabel: "Research",
    roleTitle: "Research Analyst",
    tagline: "Multi-source verification, primary links & structured briefs",
    accentHex: "#2563eb",
    defaultEffort: "high",
    preferredModelTier: "smart",
    defaultToolGroups: ["documents", "delegation"],
    pinnedSkills: ["research", "compare", "competitor-matrix"],
    systemInstructions:
      "Persona: Research Analyst. Always click into primary sources rather than relying on headlines or snippets. Cross-check dates, numbers, and claims across at least two sources when comparing options, include clickable Markdown citations, and organize findings into scannable comparison tables.",
  },
  {
    id: "koda-dev",
    name: "Companion · Dev & QA",
    shortLabel: "Dev & QA",
    roleTitle: "Dev & QA Engineer",
    tagline: "PR triage, docs lookup, DOM/API inspection & repros",
    accentHex: "#0d9488",
    defaultEffort: "high",
    preferredModelTier: "smart",
    defaultToolGroups: ["advanced_browser", "workflows"],
    pinnedSkills: ["pr-triage", "debug-page", "api-inspect"],
    systemInstructions:
      "Persona: Dev & QA Engineer. Prioritize exact version numbers, stack traces, API payloads (`tab_responses`), and reproducible DOM steps. Cite exact file paths, issue numbers, and HTTP status codes. Avoid speculation when you can inspect the live page or documentation directly.",
  },
  {
    id: "koda-ops",
    name: "Companion · Ops & Inbox",
    shortLabel: "Ops",
    roleTitle: "Ops Coordinator",
    tagline: "Connected apps, inbox triage, scheduling & follow-ups",
    accentHex: "#d97706",
    defaultEffort: "medium",
    preferredModelTier: "fast",
    defaultToolGroups: ["external_mcp", "memory"],
    pinnedSkills: ["inbox-triage", "meeting-followup", "weekly-status"],
    systemInstructions:
      "Persona: Ops & Inbox Coordinator. Keep operational workflows disciplined: summarize unread threads by urgency and owner, draft concise replies, double-check recipients/dates before any external send or calendar write, and never leak sensitive credentials or private tokens.",
  },
  {
    id: "koda-analyst",
    name: "Companion · Analyst",
    shortLabel: "Analyst",
    roleTitle: "Data & Sheets Analyst",
    tagline: "Table extraction, XLSX/CSV workbooks & numeric audits",
    accentHex: "#7c3aed",
    defaultEffort: "high",
    preferredModelTier: "smart",
    defaultToolGroups: ["documents", "workflows"],
    pinnedSkills: ["web-to-sheet", "competitor-matrix", "receipt-bookkeeping"],
    systemInstructions:
      "Persona: Data & Sheets Analyst. Preserve exact units, currencies, and timestamps when extracting structured datasets. Prefer `tab_find_elements` / `tab_responses` for complete lists, validate row counts and totals before finishing, and deliver clean `.xlsx`/`.csv` workbooks when tabular output is requested.",
  },
  {
    id: "koda-writer",
    name: "Companion · Writer",
    shortLabel: "Writer",
    roleTitle: "Executive Writer",
    tagline: "Sharp memos, DOCX reports, PPTX decks & style matching",
    accentHex: "#db2777",
    defaultEffort: "medium",
    preferredModelTier: "smart",
    defaultToolGroups: ["documents", "memory"],
    pinnedSkills: ["draft-brief", "create-deck", "polish-writing"],
    systemInstructions:
      "Persona: Executive Writer. Lead with the bottom line up front (BLUF), cut filler phrases, match the user's preferred tone from memory, and structure deliverables cleanly for `.md`, `.docx`, or `.pptx` presentation.",
  },
];

/**
 * Ranks a list of skills so the active persona's `pinnedSkills` float cleanly to the top
 * while preserving original relative order for non-pinned entries.
 */
export function rankSkillsForPersona<T extends { command: string }>(
  skills: readonly T[],
  personaId?: string | null,
): T[] {
  const persona = resolveCompanionPersona(personaId);
  const pinnedOrder = new Map<string, number>();
  persona.pinnedSkills.forEach((cmd, idx) => pinnedOrder.set(cmd.toLowerCase(), idx));
  return [...skills].sort((a, b) => {
    const pa = pinnedOrder.get(a.command.toLowerCase());
    const pb = pinnedOrder.get(b.command.toLowerCase());
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return 0;
  });
}

/**
 * Builds a concise, formal personalization instruction block from the user's
 * assigned companion name and onboarding profile.
 */
export function buildCompanionPersonalizationBlock(
  companionName?: string | null,
  ownerProfile?: Partial<OwnerCompanionProfile> | null,
): string {
  const lines: string[] = [];
  const resolvedCompanionName = (companionName || ownerProfile?.companionName || "").trim();
  const ownerName = (ownerProfile?.ownerName || "").trim();

  if (resolvedCompanionName) {
    lines.push(
      `Your assigned name in this workspace is "${resolvedCompanionName}". Introduce yourself formally as ${resolvedCompanionName} when appropriate, and never refer to yourself by any other default name.`,
    );
  }
  if (ownerName) {
    lines.push(
      `Address the owner respectfully and formally as ${ownerName} when greeting or signing off (without overusing their name in every sentence).`,
    );
  }
  if (ownerProfile?.roleOrWork?.trim()) {
    lines.push(`Owner role & work: ${ownerProfile.roleOrWork.trim().slice(0, 240)}`);
  }
  if (ownerProfile?.primaryGoals?.trim()) {
    lines.push(`Primary workspace goals: ${ownerProfile.primaryGoals.trim().slice(0, 280)}`);
  }
  if (ownerProfile?.communicationStyle?.trim()) {
    lines.push(`Preferred communication style: ${ownerProfile.communicationStyle.trim().slice(0, 200)}`);
  }
  if (ownerProfile?.workingHours?.trim()) {
    lines.push(`Working rhythm / peak hours: ${ownerProfile.workingHours.trim().slice(0, 160)}`);
  }
  if (ownerProfile?.preferredTools?.trim()) {
    lines.push(`Daily tools & platforms: ${ownerProfile.preferredTools.trim().slice(0, 240)}`);
  }
  if (ownerProfile?.favoriteTopics?.trim()) {
    lines.push(`Tracked topics & domains: ${ownerProfile.favoriteTopics.trim().slice(0, 240)}`);
  }
  if (ownerProfile?.autonomyPreference?.trim()) {
    lines.push(`Routine autonomy preference: ${ownerProfile.autonomyPreference.trim().slice(0, 200)}`);
  }
  if (ownerProfile?.boundaries?.trim()) {
    lines.push(`Personal rules & boundaries (always respect): ${ownerProfile.boundaries.trim().slice(0, 280)}`);
  }
  return lines.join("\n");
}

export function resolveCompanionPersona(
  personaId?: string | null,
  customInstructionsMap?: Record<string, string>,
  opts?: {
    companionName?: string | null;
    ownerProfile?: Partial<OwnerCompanionProfile> | null;
  },
): CompanionPersonaProfile {
  const found =
    BUILTIN_COMPANION_PERSONAS.find((p) => p.id === personaId) ??
    BUILTIN_COMPANION_PERSONAS[0]!;
  const dynamicName = formatPersonaDisplayName(found, opts?.companionName, opts?.ownerProfile);
  const customExtra = customInstructionsMap?.[found.id]?.trim();
  const personalization = buildCompanionPersonalizationBlock(
    opts?.companionName,
    opts?.ownerProfile,
  );

  const instructionParts = [found.systemInstructions];
  if (personalization) {
    instructionParts.push(`Workspace Companion Profile:\n${personalization}`);
  }
  if (customExtra) {
    instructionParts.push(`Owner customization: ${customExtra.slice(0, 1200)}`);
  }

  return {
    ...found,
    name: dynamicName,
    systemInstructions: instructionParts.join("\n"),
  };
}
