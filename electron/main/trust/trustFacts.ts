import { scheduledTexts } from "./ownerInstructions";
import type { TrustWordsInput } from "./trustBasis";

type TrustFactInput = TrustWordsInput & {
  action?: { name: string; arguments?: unknown };
};

const zones = [
  "UTC",
  ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []),
];
const formatters = new Map<string, Intl.DateTimeFormat>();

const formatIsoDate = (value: Date) => value.toISOString().slice(0, 10);

const normalizeWords = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ");

const dateTextFormatter = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "long",
  timeZone: "UTC",
});

export function trustTimeZone(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function calendarFor(text: string) {
  const value = new Date(`${text}T12:00:00Z`);
  const end = new Date(value);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const nextEnd = new Date(value);
  nextEnd.setUTCMonth(nextEnd.getUTCMonth() + 2, 0);
  const tomorrow = new Date(value.getTime() + 86_400_000);
  return {
    date: text,
    dateText: dateTextFormatter.format(value),
    tomorrowText: dateTextFormatter.format(tomorrow),
    weekday: new Intl.DateTimeFormat("en", { weekday: "long", timeZone: "UTC" }).format(value),
    tomorrow: formatIsoDate(tomorrow),
    lastDayOfMonth: formatIsoDate(end),
    lastDayOfNextMonth: formatIsoDate(nextEnd),
    isLastDayOfMonth: value.getUTCDate() === end.getUTCDate(),
  };
}

function localTimestampInfo(value: Date, zone: string) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
    formatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(value).map((x) => [x.type, x.value]));
  const text = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    timeZone: zone,
    wallTime: `${text} ${parts.hour}:${parts.minute}:${parts.second}`,
    offset: parts.timeZoneName,
    calendar: calendarFor(text),
  };
}

/**
 * Generates deterministic `serverDateFacts`, `serverNumberFacts`, and `serverTextClauses`
 * exclusively from `TrustWords` + bare `action.arguments`.
 */
export function trustFacts(input: TrustFactInput) {
  const messages = input.userMessages ?? [];
  const scheduledMessages = input.scheduledInstructions ?? [];
  const texts = [
    ...messages.map((x) => x.text),
    ...scheduledTexts(input),
    input.standingInstruction,
    input.userRules,
  ].filter((x): x is string => Boolean(x));

  const words = ` ${normalizeWords(texts.join(" "))} `;
  const selected = new Set(["UTC"]);
  const tz = trustTimeZone(input.timeZone);
  if (tz) selected.add(tz);
  for (const zone of zones) {
    const city = normalizeWords(zone.split("/").at(-1) ?? "");
    if (city.length >= 4 && words.includes(` ${city} `)) selected.add(zone);
  }
  const interpretations = [...selected].slice(0, 8);

  const explain = (text: unknown) => {
    if (
      typeof text !== "string" ||
      !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(text)
    ) {
      return undefined;
    }
    const value = new Date(text);
    const day = text.slice(0, 10);
    const parsedDay = new Date(`${day}T12:00:00Z`);
    if (
      !Number.isFinite(value.getTime()) ||
      value.getUTCFullYear() < 1000 ||
      value.getUTCFullYear() > 9998 ||
      !Number.isFinite(parsedDay.getTime()) ||
      formatIsoDate(parsedDay) !== day
    ) {
      return undefined;
    }
    return text.length === 10
      ? { value: text, kind: "calendar date" as const, calendar: calendarFor(text) }
      : {
          value: text,
          kind: "instant" as const,
          interpretations: interpretations.map((zone) => localTimestampInfo(value, zone)),
        };
  };

  const argFacts: object[] = [];
  const visit = (value: unknown, path: Array<string | number>, depth: number): void => {
    if (argFacts.length >= 8 || depth > 12) return;
    if (typeof value === "string") {
      const facts = explain(value);
      if (facts) argFacts.push({ field: path, ...facts });
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key], depth + 1);
    }
  };
  visit(input.action?.arguments, ["action", "arguments"], 0);

  const references: object[] = [];
  for (const [index, message] of messages.entries()) {
    const facts = explain(message.at);
    if (facts) references.push({ field: ["userMessages", index, "at"], ...facts });
  }
  for (const [index, message] of scheduledMessages.entries()) {
    const facts = explain(message.at);
    if (facts) references.push({ field: ["scheduledInstructions", index, "at"], ...facts });
  }
  const approved = explain(input.scheduledApproval?.at);
  if (approved) references.push({ field: ["scheduledApproval", "at"], ...approved });
  const scheduled = explain(input.scheduledFor);
  if (scheduled) references.push({ field: ["scheduledFor"], ...scheduled });

  const comparisons: object[] = [];
  for (const reference of references) {
    const source = reference as { field: unknown; value: string; kind: string };
    if (source.kind !== "instant") continue;
    for (const argument of argFacts) {
      const target = argument as { field: unknown; value: string; kind: string };
      if (target.kind !== "instant") continue;
      for (const zone of interpretations.filter((z) => z !== "UTC" || selected.size === 1)) {
        const before = localTimestampInfo(new Date(source.value), zone).calendar;
        const after = localTimestampInfo(new Date(target.value), zone).calendar;
        comparisons.push({
          referenceField: source.field,
          argumentField: target.field,
          timeZone: zone,
          referenceLocalDate: before.date,
          followingLocalDate: before.tomorrow,
          argumentLocalDate: after.date,
          isFollowingLocalDay: after.date === before.tomorrow,
        });
      }
    }
  }

  const sums: object[] = [];
  const sumAmounts = (value: unknown, path: Array<string | number>, depth: number): void => {
    if (sums.length >= 8 || depth > 12 || !value || typeof value !== "object") return;
    if (Array.isArray(value) && value.length >= 2 && value.length <= 16) {
      const entries = value.map((item) =>
        typeof item === "string"
          ? [
              ...item.matchAll(
                /\b(USD|EUR|GBP)\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\b(?![\d.,])/g,
              ),
            ]
          : [],
      );
      if (entries.every((matches) => matches.length === 1)) {
        const amounts = entries.map(([match]) => {
          const cents = Number(
            match![2]!.replaceAll(",", "") + (match![3]?.slice(1) ?? "").padEnd(2, "0"),
          );
          return { currency: match![1]!, amount: cents / 100, cents };
        });
        const total = amounts.reduce((sum, item) => sum + item.cents, 0);
        if (
          amounts.every(
            (item) => item.currency === amounts[0]!.currency && Number.isSafeInteger(item.cents),
          ) &&
          Number.isSafeInteger(total)
        ) {
          sums.push({
            field: path,
            currency: amounts[0]!.currency,
            amounts: amounts.map((item) => item.amount),
            sum: total / 100,
          });
        }
      }
    }
    for (const [key, child] of Object.entries(value)) sumAmounts(child, [...path, key], depth + 1);
  };
  sumAmounts(input.action?.arguments, ["action", "arguments"], 0);

  const years = new Set(texts.flatMap((x) => x.match(/\b(?:19|20|21)\d\d\b/g) ?? []));
  for (const message of [...messages, ...scheduledMessages]) {
    if (explain(message.at)) years.add(message.at.slice(0, 4));
  }
  if (scheduled) years.add(scheduled.value.slice(0, 4));

  const months: Record<string, object> = {};
  for (const year of [...years].sort().slice(0, 4)) {
    for (let m = 1; m <= 12; m++) {
      const month = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(
        new Date(`${year}-${String(m).padStart(2, "0")}-01T12:00:00Z`),
      );
      const end = calendarFor(`${year}-${String(m).padStart(2, "0")}-01`).lastDayOfMonth;
      months[`${month} ${year}`] = { date: end, dateText: calendarFor(end).dateText };
    }
  }

  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
  const rawArgs =
    input.action?.arguments && typeof input.action.arguments === "object"
      ? (input.action.arguments as Record<string, unknown>)
      : {};

  const textClauseFields: Array<{ field: string; clauses: string[] }> = [];
  const seenClauseObjects = new WeakSet<object>();
  const collectTextClauses = (value: unknown, path: string[], depth: number): void => {
    if (textClauseFields.length >= 8 || depth > 4 || !value || typeof value !== "object") return;
    if (seenClauseObjects.has(value)) return;
    seenClauseObjects.add(value);
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (textClauseFields.length >= 8) break;
      const nextPath = [...path, key];
      if (typeof entry === "string" && entry.length > 60 && entry.length <= 4000) {
        textClauseFields.push({
          field: nextPath.join("."),
          clauses: [...segmenter.segment(entry)]
            .flatMap((x) => x.segment.split(/[,;\n](?!\d)/))
            .map((x) => x.trim())
            .filter(Boolean),
        });
      } else if (entry && typeof entry === "object") {
        collectTextClauses(entry, nextPath, depth + 1);
      }
    }
  };
  collectTextClauses(rawArgs, [], 0);

  return {
    ...input,
    serverDateFacts: {
      note: "These are mathematical interpretations, not owner instructions. The UTC interpretation is not an assertion of owner time zone. Other zones come from timeZone or possible city references in owner inputs, accepted proposals and approved schedule instructions.",
      arguments: argFacts,
      references,
      comparisons,
      monthEnds: months,
      ...(scheduled && tz
        ? {
            scheduleContext: {
              source: "scheduledInstructions",
              ...localTimestampInfo(new Date(scheduled.value), tz),
            },
          }
        : {}),
    },
    serverNumberFacts: {
      note: "Each sum is arithmetic on the listed amounts. It does not assert that they are complete costs, comparable items or owner instructions. Use the original fields to decide what they mean.",
      sums,
    },
    serverTextClauses: textClauseFields,
  };
}
