export type RoutineScheduleKind =
  | "manual"
  | "daily"
  | "weekdays"
  | "weekly"
  | "on_startup";

export type RoutineCategory =
  | "briefing"
  | "research"
  | "inbox"
  | "dev"
  | "custom";

export interface RoutineRecord {
  id: string;
  name: string;
  command: string;
  description: string;
  prompt: string;
  schedule: RoutineScheduleKind;
  /** Optional HH:MM 24-hour clock time for daily/weekdays/weekly schedules. */
  timeOfDay?: string;
  /** Optional day of week (0 = Sun .. 6 = Sat) for weekly schedules. */
  dayOfWeek?: number;
  enabled: boolean;
  category: RoutineCategory;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  runCount: number;
}

export interface StarterRoutineTemplate {
  id: string;
  name: string;
  command: string;
  description: string;
  prompt: string;
  schedule: RoutineScheduleKind;
  timeOfDay?: string;
  dayOfWeek?: number;
  category: RoutineCategory;
}

export const STARTER_ROUTINES: readonly StarterRoutineTemplate[] = [
  {
    id: "starter-morning-briefing",
    name: "Morning Executive Briefing",
    command: "morning-brief",
    description:
      "Summarize today's key priorities, open workspace tabs, and headlines in your tracked domains.",
    prompt:
      "Prepare a crisp Morning Executive Briefing tailored to my role, goals, and tracked topics from memory. Summarize any important open tabs, check major developments in my tracked topics using web_search, and give me a focused top-3 action list for today.",
    schedule: "weekdays",
    timeOfDay: "09:00",
    category: "briefing",
  },
  {
    id: "starter-inbox-triage",
    name: "Inbox & Follow-Up Triage",
    command: "inbox-sweep",
    description:
      "Scan unread messages or connected inbox tabs, sort by urgency, and draft polite replies.",
    prompt:
      "Review my open inbox tab or connected messaging tools. Group unread items into Urgent Action, Waiting On Others, and FYI, and draft concise formal replies for the top items without sending anything until I approve.",
    schedule: "daily",
    timeOfDay: "10:00",
    category: "inbox",
  },
  {
    id: "starter-industry-radar",
    name: "Industry & Competitor Radar",
    command: "industry-radar",
    description:
      "Track launches, announcements, and primary research updates across your favorite topics.",
    prompt:
      "Search primary sources for notable launches, product updates, and announcements from the past 7 days across my favorite topics and industry from memory. Return a cited briefing table with key takeaways and links.",
    schedule: "weekly",
    timeOfDay: "09:30",
    dayOfWeek: 1,
    category: "research",
  },
  {
    id: "starter-pr-qa-sweep",
    name: "PR & Issue Triage Sweep",
    command: "pr-sweep",
    description:
      "Review open pull requests, CI status, and blocking discussions in active project tabs.",
    prompt:
      "Inspect my active repository or tracker tabs (or connected GitHub/Linear tools). Highlight failing checks, high-priority blockers, and review requests, citing exact PR/issue numbers and recommended next actions.",
    schedule: "weekdays",
    timeOfDay: "11:00",
    category: "dev",
  },
];

export function slugifyRoutineCommand(input: string): string {
  const cleaned = String(input || "")
    .toLowerCase()
    .trim()
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "routine";
}

export function findRoutineByQuery(
  routines: readonly RoutineRecord[],
  query: string,
): RoutineRecord | undefined {
  const trimmed = String(query || "").trim().toLowerCase();
  if (!trimmed || routines.length === 0) return undefined;
  const normalizedSlug = slugifyRoutineCommand(trimmed);

  // 1. Exact command match
  const exactCommand = routines.find(
    (r) => r.command.toLowerCase() === trimmed || r.command.toLowerCase() === normalizedSlug,
  );
  if (exactCommand) return exactCommand;

  // 2. Exact name match
  const exactName = routines.find((r) => r.name.toLowerCase() === trimmed);
  if (exactName) return exactName;

  // 3. Prefix or substring match (prefer enabled routines)
  const sorted = [...routines].sort((a, b) => Number(b.enabled) - Number(a.enabled));
  return sorted.find(
    (r) =>
      r.command.toLowerCase().includes(normalizedSlug) ||
      r.name.toLowerCase().includes(trimmed) ||
      r.description.toLowerCase().includes(trimmed),
  );
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function formatRoutineScheduleLabel(
  routine: Pick<RoutineRecord, "schedule" | "timeOfDay" | "dayOfWeek">,
): string {
  const time = routine.timeOfDay?.trim();
  switch (routine.schedule) {
    case "manual":
      return "Manual";
    case "on_startup":
      return "On workspace open";
    case "daily":
      return time ? `Daily · ${time}` : "Daily";
    case "weekdays":
      return time ? `Weekdays · ${time}` : "Weekdays";
    case "weekly": {
      const dayIdx =
        typeof routine.dayOfWeek === "number" && routine.dayOfWeek >= 0 && routine.dayOfWeek <= 6
          ? routine.dayOfWeek
          : 1;
      const day = WEEKDAY_SHORT[dayIdx];
      return time ? `Weekly · ${day} ${time}` : `Weekly · ${day}`;
    }
    default:
      return "Manual";
  }
}
