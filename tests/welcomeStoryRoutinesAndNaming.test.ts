import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_COMPANION_PERSONAS,
  buildCompanionPersonalizationBlock,
  formatPersonaDisplayName,
  resolveCompanionDisplayName,
  resolveCompanionPersona,
} from "../shared/companionPersonas";
import {
  findRoutineByQuery,
  formatRoutineScheduleLabel,
  slugifyRoutineCommand,
  STARTER_ROUTINES,
  type RoutineRecord,
} from "../shared/routines";
import { BUILTIN_AGENT_SKILLS } from "../shared/agentSkills";
import {
  classifyArtifactKind,
  findArtifactByQuery,
  formatArtifactBytes,
  inferArtifactMimeType,
  type UserArtifactRecord,
} from "../shared/artifacts";
import {
  COMPANION_ANIMATION_SETS,
  CUSTOM_COMPANION_ANIMATIONS,
} from "../src/three/companionModels";
import { formatCompanionActivityLabel } from "../src/three/companionActivity";
import { AppStore } from "../electron/main/storage/appStore";
import type { OwnerCompanionProfile } from "../shared/types";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-welcome-routines-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on Windows
    }
  }
});

describe("Dynamic Companion Naming & Formal Personalization", () => {
  it("never hardcodes Koda in default companion display names or persona labels", () => {
    expect(resolveCompanionDisplayName()).toBe("Companion");
    expect(resolveCompanionDisplayName("   ")).toBe("Companion");
    for (const p of BUILTIN_COMPANION_PERSONAS) {
      expect(p.name.toLowerCase()).not.toContain("koda");
      expect(p.systemInstructions.toLowerCase()).not.toContain("koda");
    }
  });

  it("formats user-assigned formal companion names across all specialist personas", () => {
    const profile: Partial<OwnerCompanionProfile> = {
      ownerName: "Krishna",
      companionName: "Nova",
      roleOrWork: "Systems Architect",
      primaryGoals: "Ship browser automation upgrades",
      communicationStyle: "Formal, concise, and citation-first",
      workingHours: "Weekdays 9 AM - 6 PM",
      preferredTools: "GitHub, Linear, Notion",
      favoriteTopics: "AI Systems, TypeScript",
      autonomyPreference: "Ask before external writes",
      boundaries: "Never send emails without approval",
    };

    expect(resolveCompanionDisplayName("Nova", profile)).toBe("Nova");
    expect(formatPersonaDisplayName(BUILTIN_COMPANION_PERSONAS[0]!, "Nova")).toBe("Nova");
    expect(formatPersonaDisplayName(BUILTIN_COMPANION_PERSONAS[1]!, "Nova")).toBe(
      "Nova · Research",
    );

    const resolved = resolveCompanionPersona("koda-research", undefined, {
      companionName: "Nova",
      ownerProfile: profile,
    });
    expect(resolved.name).toBe("Nova · Research");
    expect(resolved.systemInstructions).toContain('assigned name in this workspace is "Nova"');
    expect(resolved.systemInstructions).toContain("formally as Krishna");
    expect(resolved.systemInstructions).toContain("Systems Architect");
    expect(resolved.systemInstructions).toContain("Never send emails without approval");

    // Empty personalization block preserves KV cache invariance when unassigned
    expect(buildCompanionPersonalizationBlock(undefined, undefined)).toBe("");
  });
});

describe("Routines Model & /routine Slash Command", () => {
  it("registers /routine in BUILTIN_AGENT_SKILLS and ships starter templates", () => {
    const routineSkill = BUILTIN_AGENT_SKILLS.find((s) => s.command === "routine");
    expect(routineSkill).toBeDefined();
    expect(routineSkill?.usage).toContain("/routine");
    expect(STARTER_ROUTINES.length).toBeGreaterThanOrEqual(4);
  });

  it("slugifies commands, matches saved routines cleanly, and formats schedules", () => {
    expect(slugifyRoutineCommand("/Morning Executive Briefing!")).toBe(
      "morning-executive-briefing",
    );

    const routines: RoutineRecord[] = [
      {
        id: "rtn-1",
        name: "Morning Executive Briefing",
        command: "morning-brief",
        description: "Daily news and priorities",
        prompt: "Prepare my morning brief",
        schedule: "weekdays",
        timeOfDay: "09:00",
        enabled: true,
        category: "briefing",
        createdAt: 1000,
        updatedAt: 1000,
        runCount: 2,
      },
      {
        id: "rtn-2",
        name: "PR Triage Sweep",
        command: "pr-sweep",
        description: "Review open pull requests",
        prompt: "Check open PRs",
        schedule: "weekly",
        dayOfWeek: 1,
        timeOfDay: "10:30",
        enabled: true,
        category: "dev",
        createdAt: 1000,
        updatedAt: 1000,
        runCount: 0,
      },
    ];

    expect(findRoutineByQuery(routines, "morning-brief")?.id).toBe("rtn-1");
    expect(findRoutineByQuery(routines, "PR Triage Sweep")?.id).toBe("rtn-2");
    expect(findRoutineByQuery(routines, "pull requests")?.id).toBe("rtn-2");
    expect(findRoutineByQuery(routines, "nonexistent-xyz")).toBeUndefined();

    expect(formatRoutineScheduleLabel(routines[0]!)).toBe("Weekdays · 09:00");
    expect(formatRoutineScheduleLabel(routines[1]!)).toBe("Weekly · Mon 10:30");
    expect(formatRoutineScheduleLabel({ schedule: "on_startup" })).toBe("On workspace open");
  });
});

describe("Workspace Isolation vs Sync for Welcome Story, Profile & Routines", () => {
  it("resets welcome story, companion profile, and routines when starting an isolated workspace, and copies them when syncing", () => {
    const dir = createTempDir();
    const store = new AppStore(dir);
    const defaultWsId = store.getWorkspaces().activeWorkspaceId;

    // Fresh first-run workspace defaults to welcomeStoryCompleted = false
    expect(store.getSettings(defaultWsId).welcomeStoryCompleted).toBe(false);

    const ownerProfile: OwnerCompanionProfile = {
      ownerName: "Nikhil",
      companionName: "Atlas",
      roleOrWork: "Founder",
      primaryGoals: "Product launches and research",
      communicationStyle: "Direct & formal",
      workingHours: "9 AM - 7 PM",
      preferredTools: "GitHub, Gmail, Notion",
      favoriteTopics: "Browsers, AI",
      autonomyPreference: "Ask before submits",
      boundaries: "Protect financial accounts",
      completedAt: Date.now(),
    };
    const sampleRoutine: RoutineRecord = {
      id: "rtn-demo",
      name: "Daily Briefing",
      command: "daily-brief",
      description: "Summarize tabs and news",
      prompt: "Run daily brief",
      schedule: "daily",
      timeOfDay: "08:30",
      enabled: true,
      category: "briefing",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      runCount: 1,
    };

    store.updateSettings(
      {
        welcomeStoryCompleted: true,
        companionName: "Atlas",
        ownerProfile,
        routines: [sampleRoutine],
      },
      defaultWsId,
    );

    // 1. Create a new workspace and choose "Start isolated"
    const isolatedWs = store.createWorkspace("Fresh Sandbox", "#10b981");
    store.markWorkspaceIsolated(isolatedWs.id, true);
    const isolatedSettings = store.getSettings(isolatedWs.id);

    expect(isolatedSettings.welcomeStoryCompleted).toBe(false);
    expect(isolatedSettings.companionName).toBeUndefined();
    expect(isolatedSettings.ownerProfile).toBeUndefined();
    expect(isolatedSettings.routines).toEqual([]);

    // 2. Create another workspace and choose "Sync from existing workspace"
    const syncedWs = store.createWorkspace("Synced Work", "#2563eb");
    store.syncWorkspaceSettingsAndData(defaultWsId, syncedWs.id);
    const syncedSettings = store.getSettings(syncedWs.id);

    expect(syncedSettings.welcomeStoryCompleted).toBe(true);
    expect(syncedSettings.companionName).toBe("Atlas");
    expect(syncedSettings.ownerProfile?.ownerName).toBe("Nikhil");
    expect(syncedSettings.ownerProfile?.roleOrWork).toBe("Founder");
    expect(syncedSettings.routines?.length).toBe(1);
    expect(syncedSettings.routines?.[0]?.command).toBe("daily-brief");

    // Mutating synced workspace routines does not mutate source workspace
    store.updateSettings({ routines: [] }, syncedWs.id);
    expect(store.getSettings(defaultWsId).routines?.length).toBe(1);

    store.close();
  });
});

describe("/artifact Vault & 20 Custom Companion Animations", () => {
  it("registers /artifact skill, classifies websites/documents/code accurately, and isolates vs syncs workspace artifacts", () => {
    const artifactSkill = BUILTIN_AGENT_SKILLS.find((s) => s.command === "artifact");
    expect(artifactSkill).toBeDefined();
    expect(artifactSkill?.usage).toContain("/artifact");

    expect(classifyArtifactKind("portfolio.html")).toBe("website");
    expect(classifyArtifactKind("brief.docx", "create_document")).toBe("document");
    expect(classifyArtifactKind("q4-deck.pptx", "create_presentation")).toBe("presentation");
    expect(classifyArtifactKind("budget.xlsx", "create_spreadsheet")).toBe("spreadsheet");
    expect(classifyArtifactKind("notes.md")).toBe("markdown");
    expect(classifyArtifactKind("app.tsx")).toBe("code");
    expect(inferArtifactMimeType("landing.html")).toBe("text/html");
    expect(formatArtifactBytes(2048)).toBe("2.0 KB");

    const sampleArtifact: UserArtifactRecord = {
      id: "art-1",
      title: "Portfolio Website",
      fileName: "portfolio.html",
      filePath: "C:/Downloads/portfolio.html",
      previewUrl: "vizzard://reader?file=portfolio.html",
      kind: "website",
      mimeType: "text/html",
      sizeBytes: 4096,
      description: "Interactive personal portfolio site",
      sourceTool: "create_file",
      pinned: true,
      createdAt: 1000,
      updatedAt: 2000,
    };

    expect(findArtifactByQuery([sampleArtifact], "portfolio")?.id).toBe("art-1");
    expect(findArtifactByQuery([sampleArtifact], "portfolio.html")?.id).toBe("art-1");

    const dir = createTempDir();
    const store = new AppStore(dir);
    const defaultWsId = store.getWorkspaces().activeWorkspaceId;
    store.updateSettings({ artifacts: [sampleArtifact] }, defaultWsId);

    const isolatedWs = store.createWorkspace("Clean Isolated", "#ec4899");
    store.markWorkspaceIsolated(isolatedWs.id, true);
    expect(store.getSettings(isolatedWs.id).artifacts).toEqual([]);

    const syncedWs = store.createWorkspace("Synced Artifacts", "#3b82f6");
    store.syncWorkspaceSettingsAndData(defaultWsId, syncedWs.id);
    expect(store.getSettings(syncedWs.id).artifacts?.length).toBe(1);
    expect(store.getSettings(syncedWs.id).artifacts?.[0]?.fileName).toBe("portfolio.html");

    store.close();
  });

  it("ships 20 distinct custom 3D animations wired into the rig and Welcome Story overlay", () => {
    expect(CUSTOM_COMPANION_ANIMATIONS.length).toBe(20);
    const uniqueIds = new Set(CUSTOM_COMPANION_ANIMATIONS.map((a) => a.id));
    expect(uniqueIds.size).toBe(20);
    expect(COMPANION_ANIMATION_SETS.length).toBe(27);

    const rigSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/three/paintedMiraRig.ts"),
      "utf8",
    );
    const welcomeSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/WelcomeStoryOverlay.tsx"),
      "utf8",
    );

    for (const anim of CUSTOM_COMPANION_ANIMATIONS) {
      expect(anim.label.length).toBeGreaterThan(2);
      expect(anim.description.length).toBeGreaterThan(10);
      expect(formatCompanionActivityLabel(anim.id)).toBe(anim.label);
      expect(rigSource).toContain(`mode === '${anim.id}'`);
    }
    expect(welcomeSource).toContain("CUSTOM_COMPANION_ANIMATIONS");
  });
});
