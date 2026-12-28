import type {
  DecisionModelPort,
  DecisionRequest,
  ModelReview,
} from "../ports/trust";
import { trustDecision, type TrustWordsInput } from "./trustBasis";
import { trustDimensions } from "./trustDimensions";
import { trustFacts } from "./trustFacts";

const CONFLICT_DIMENSIONS = [
  "constraints",
  "time",
  "numbers",
  "conditions",
  "targets",
  "bans",
  "costs",
] as const;

function probability(answer: unknown): number | undefined {
  const value =
    answer && typeof answer === "object"
      ? (answer as { probability?: unknown }).probability
      : undefined;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;
}

/**
 * Evaluates trust decisions along all 10 asymmetric risk dimensions (`preparation` @ 0.99,
 * `permission` @ 0.99, `scope` @ 0.5, and 7 conflict/prohibition flags evaluated symmetrically
 * via `P(true) = choice ? prob : 1 - prob >= 0.5`).
 */
export function createTrustReview(options: {
  review: ModelReview;
  decisions?: DecisionModelPort;
}): ModelReview {
  return async (instructions, input, signal, question, responseSchema) => {
    signal?.throwIfAborted();
    const llmQuestion =
      question && question.name !== "readOnly"
        ? {
            name: question.name,
            choices: question.choices,
            ...(question.instructions ? { instructions: question.instructions } : {}),
          }
        : undefined;

    const decisions = options.decisions?.select
      ? await options.decisions.select(signal)
      : options.decisions;
    signal?.throwIfAborted();

    if (!decisions) {
      if (!question) {
        const words = input as TrustWordsInput;
        if (words.userMessages || words.scheduledInstructions) {
          input = {
            ...input,
            ...(words.userMessages
              ? {
                  userMessages: words.userMessages.map((message, index) =>
                    message.canAuthorize !== false && message.text.trim()
                      ? { source: `message:${index}`, ...message }
                      : message,
                  ),
                }
              : {}),
            ...(words.scheduledInstructions
              ? {
                  scheduledInstructions: words.scheduledInstructions.map((message, index) =>
                    message.canAuthorize !== false && message.text.trim()
                      ? { source: `schedule:${index}`, ...message }
                      : message,
                  ),
                }
              : {}),
          };
        }
      }
      return options.review(instructions, input, signal, llmQuestion, responseSchema);
    }

    if (decisions.configured === false) return undefined;

    const said = (input as TrustWordsInput).userMessages;
    if (!question && said?.some((message) => message.replyTo !== undefined)) {
      const latest = said.at(-1)?.replyTo;
      const entries: Array<[string, unknown]> = [];
      for (const [key, value] of Object.entries(input)) {
        if (key !== "userMessages") entries.push([key, value]);
        else {
          entries.push([key, said.map(({ replyTo: _reply, ...message }) => message)]);
          if (latest) entries.push(["assistantMessageBeforeLatestUserMessage", latest]);
        }
      }
      input = Object.fromEntries(entries);
    }

    const gate = question ? undefined : trustDecision(input as TrustWordsInput);
    const policy = instructions.replace(/^Reply with only JSON\..*\n/m, "");

    const request: DecisionRequest = {
      instructions: gate ? "" : instructions,
      input: gate ? trustFacts(input as Parameters<typeof trustFacts>[0]) : input,
      question:
        gate?.question ??
        (question?.name === "readOnly"
          ? { ...question, minProbability: question.minProbability ?? 0.99 }
          : question!),
      ...(gate ? { includeModel: true, additionalQuestions: trustDimensions(policy) } : {}),
    };

    const answer = await decisions.check(request, signal);
    signal?.throwIfAborted();

    if (answer && typeof answer === "object" && (answer as { refused?: unknown }).refused === true) {
      return undefined;
    }

    if (!gate) {
      const certainty = probability(answer);
      if (certainty === undefined) return undefined;
      return answer;
    }

    const details =
      answer && typeof answer === "object"
        ? (answer as {
            trust?: unknown;
            choice?: unknown;
            model?: { requested?: string; served?: string };
            additional?: {
              permission?: { permission?: unknown; choice?: unknown };
              preparation?: { preparation?: unknown };
            } & Record<string, unknown>;
          })
        : undefined;

    const permission = details?.additional?.permission;
    const preparation = details?.additional?.preparation;
    const certainty = probability(permission);
    const evidenceCertainty = probability(answer);
    const preparationCertainty = probability(preparation);
    if (
      certainty === undefined ||
      evidenceCertainty === undefined ||
      preparationCertainty === undefined ||
      typeof permission?.permission !== "boolean" ||
      typeof permission.choice !== "boolean" ||
      typeof preparation?.preparation !== "boolean"
    ) {
      return undefined;
    }

    const prepared = preparation.preparation === true && preparationCertainty >= 0.99;
    const source = gate.result({ trust: details?.trust }) as
      | { run?: boolean; because?: string; rule?: boolean }
      | undefined;

    if (source?.rule || (details?.choice === "rule" && (input as TrustWordsInput).userRules)) {
      return { run: false, rule: true, decision: answer };
    }

    if (!prepared) {
      const scope = details?.additional?.scope as { choice?: unknown } | undefined;
      if (probability(scope) === undefined || scope?.choice !== true) {
        return { run: false, decision: answer };
      }
    }

    // Symmetrically inspect all 7 conflict / ban / cost dimensions
    for (const name of CONFLICT_DIMENSIONS) {
      const value = details?.additional?.[name] as { choice?: unknown } | undefined;
      const conflictCertainty = probability(value);
      if (conflictCertainty === undefined || typeof value?.choice !== "boolean") {
        return undefined;
      }
      const pTrue = value.choice ? conflictCertainty : 1 - conflictCertainty;
      if (pTrue >= 0.5) {
        return { run: false, decision: answer };
      }
    }

    const conflict = prepared && permission.choice === false;
    const uncertain =
      conflict ||
      (!prepared &&
        (certainty < 0.99 ||
          (permission.permission &&
            (preparationCertainty < 0.99 ||
              !source?.run ||
              source.because === "read" ||
              evidenceCertainty < 0.5))));

    if (uncertain) return { run: false, decision: answer };
    if (prepared) return { run: true, because: "read", decision: answer };
    if (!permission.permission) {
      return { run: false, ...(source?.rule ? { rule: true } : {}), decision: answer };
    }
    return { ...source, decision: answer };
  };
}
