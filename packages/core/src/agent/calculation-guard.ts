/**
 * Numbers are worked out by a program, not by the model (orchestration.calculationGuard).
 *
 * A model that calculates in its head is usually right and sometimes confidently wrong: asked for a
 * loan over 280,000 € it described payments that fall over the years and a remaining debt 1,961 €
 * too low (2026-12-22). The prompts send every calculation to the calculator agent, which writes a
 * function and runs it in the calculation service (docker/calc-mcp). This module is what happens
 * when a model answers without doing so:
 *
 * - Every figure of the answer is compared with what the run received (figure-ledger.ts). One
 *   that stands nowhere there is recalled, chosen, or worked out.
 * - A judge reads the question, the answer and those figures and decides whether one of them was
 *   worked out (decision point calculated_draft). An answer without such figures costs no call.
 * - The main assistant's draft is then replaced by a delegation to the calculator, once a turn
 *   (runtime.ts). A specialist that holds the service itself is sent back to it, once a run
 *   (sub-agent.ts).
 * - Once the calculator has delivered, such a figure is a remark beside the result. One short function
 *   works them all out (calculation-recheck.ts), and only what it does not settle goes on as above.
 *
 * One-digit results pass: figures of one digit are everywhere and prove nothing.
 */
import { decideWithReadout } from "../decisions/incumbent-readout.js";
import { layaConfigured } from "../decisions/laya-client.js";
import { CALCULATED_DRAFT } from "../decisions/points.js";
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { getTool } from "../tools/registry.js";
import { CALCULATION_TOOL, CALCULATOR_AGENT } from "./calculator.js";
import { readExecutionRecord, stripDelegatedRunRecord } from "./delegated-run-record.js";
import { buildDirectiveDelegationContext } from "./directive-agent.js";
import { FigureLedger } from "./figure-ledger.js";
import { numericDateForms } from "./figure-provenance.js";
import { sourceText } from "./qa-source-block.js";
import { unframeUntrusted } from "../guardrails/untrusted-content.js";
import { localizedFixedText } from "./reply-language.js";
import { currentTurnStartIndex } from "./turn-boundary.js";
import { JUDGE_ANSWER_TOKEN_RE, parseUngroundedClaimVerdict } from "./ungrounded-claim-judge.js";

export { CALCULATION_TOOL, CALCULATOR_AGENT };

/** Whether the calculation service is there: its tool is registered once its server was reached. */
export function calculationServiceConnected(): boolean {
  return getTool(CALCULATION_TOOL) !== undefined;
}

interface HistoryMessage {
  role: string;
  content?: unknown;
  metadata?: Record<string, unknown> | undefined;
}

/** The id of a calculation the runtime orders itself, to tell it from the model's own call. */
export const CALCULATION_CALL_ID_PREFIX = "calculation_";

const textOf = (message: HistoryMessage): string => (typeof message.content === "string" ? message.content : "");

/**
 * Whether a tool result holds what the calculator returned: its own delegation's, or the report of a plan,
 * a fan-out or a task graph with it among the agents. Read by the first alone, the right "rund 4,8
 * Stunden" from a plan's report was a figure of unknown origin and was calculated a second time.
 */
export function holdsCalculation(metadata: Record<string, unknown> | undefined): boolean {
  const { agentName, nestedCalls, nodeRuns } = metadata ?? {};
  const runs = [
    { agentName },
    ...(Array.isArray(nestedCalls) ? nestedCalls as unknown[] : []),
    ...(nodeRuns !== null && typeof nodeRuns === "object" ? Object.values(nodeRuns) as unknown[] : []),
  ];
  return runs.some((run) => (run as { agentName?: unknown } | null | undefined)?.agentName === CALCULATOR_AGENT);
}

/** Whether the calculator has run a calculation in this turn, whoever sent it. A report without one ("the
 *  interest rate is missing") leaves everything the answer then works out to be calculated. */
export function calculatorDelivered(history: readonly HistoryMessage[]): boolean {
  return history.slice(currentTurnStartIndex(history) + 1).some(({ role, metadata, content }) => role === "tool"
    && !/^Error:/i.test(textOf({ role, content }).trim())
    && (metadata?.["agentName"] === CALCULATOR_AGENT
      ? (readExecutionRecord(metadata["specialistExecutions"])?.succeededWithOutput ?? 0) > 0
      // The record of a fan-out adds up everybody's code.
      : metadata?.["calculatorRan"] === true && holdsCalculation(metadata)));
}

const resultMessages = (history: readonly HistoryMessage[], calculated: boolean): HistoryMessage[] => history
  .slice(currentTurnStartIndex(history) + 1)
  .filter((message) => message.role === "tool" && textOf(message).trim() && !/^Error:/i.test(unframeUntrusted(textOf(message)).trim())
    && holdsCalculation(message.metadata) === calculated);

/** What the turn's tools and specialists returned, what the calculator returned at the end. */
export function resultsOfTurn(history: readonly HistoryMessage[]): string {
  return [...resultMessages(history, false), ...resultMessages(history, true)]
    .map((message) => stripDelegatedRunRecord(textOf(message)).trim()).join("\n\n---\n\n");
}

/** What the calculator returned in this turn, whoever sent it, without the frame that tells the assistant how
 *  to relay it. Nothing when it calculated nothing: the report of a timeout is no result. */
export function calculationsOfTurn(history: readonly HistoryMessage[]): string {
  if (!calculatorDelivered(history)) return "";
  return resultMessages(history, true)
    .map((message) => sourceText(stripDelegatedRunRecord(textOf(message)), message.metadata ?? {})).join("\n\n---\n\n");
}

/**
 * The figures of a draft that nothing the turn received contains, as the draft writes them. Received
 * is what the person wrote, what tools and specialists returned, earlier answers, and what the
 * runtime put beside the conversation (document excerpts, memory, today's date). The standing system
 * prompt is not: its examples and limits would explain a small result by accident. What the calculator
 * answered may also be rounded to two digits.
 */
export function figuresOfUnknownOrigin(draft: string, messages: readonly HistoryMessage[], today = new Date()): string[] {
  return ledgerOfTurn(messages, today).unaccounted(draft);
}

export function ledgerOfTurn(messages: readonly HistoryMessage[], today = new Date()): FigureLedger {
  const ledger = new FigureLedger();
  ledger.receive(numericDateForms(today));
  for (const message of messages) {
    if (message.role === "tool" && holdsCalculation(message.metadata)) ledger.calculated(textOf(message));
    else ledger.receive(textOf(message));
  }
  return ledger;
}

// ── The judge ──────────────────────────────────────────────────────────────────────────────────

const REQUEST_CHARS = 1_500;
const DRAFT_CHARS = 4_000;
const FIGURES_SHOWN = 40;

/**
 * Measured on 68 drafts of the deployed model (2026-12-22): all 32 that calculated were found; 7 of
 * the 36 others were flagged, 6 of which did contain a figure the model had worked out (a late fee, a
 * price difference, a voltage divider). Asked only whether a figure is "a result", it also flagged
 * boiling points, paper sizes and the speed of light, hence the test "the same for anyone who asks".
 */
export const CALCULATED_DRAFT_SYSTEM = [
  "You check whether an AI assistant did arithmetic in its head. You see the user's question, the assistant's DRAFT answer, and the figures in the draft that nothing given to the assistant contains.",
  "Decide ONE thing: does the draft state a result that depends on the values of THIS question, so that it had to be worked out: a sum, difference, product, quotient, percentage, average, scaled or converted amount, duration, age, date difference, area, interest, payment, probability or total?",
  "Answer 'yes' if so, however easy the calculation is, also when the draft shows the steps, also for a rounded or rough figure. Also 'yes' when the draft works through an example with numbers it chose itself.",
  "Answer 'no' when the figures would be the same for anyone who asks, because they are recalled: constants, properties, specifications, sizes, prices, statistics, years, the same known value in a second unit; or when the assistant only chose or wrote them down: amounts in a recipe, times and repetitions in a plan or an agenda, typical values, sample inputs and expected values in code, a date or time of an event; or when they belong to a name, a version, a code or a list.",
  "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
].join("\n");

export function buildCalculatedDraftMessages(request: string, draft: string, figures: readonly string[]): LLMMessage[] {
  return [
    { role: "system", content: CALCULATED_DRAFT_SYSTEM },
    {
      role: "user",
      content: `User question:\n${request.slice(0, REQUEST_CHARS)}\n\nAssistant draft answer:\n${draft.slice(0, DRAFT_CHARS)}\n\n`
        + `Figures in the draft that nothing given to the assistant contains: ${figures.slice(0, FIGURES_SHOWN).join("; ")}`,
    },
  ];
}

/** Whether one of `figures` was worked out by the model; undefined when nothing could judge it. */
export async function judgeCalculatedDraft(
  provider: ChatProvider | null | undefined,
  input: { request: string; draft: string; figures: readonly string[] },
  opts: { sessionId?: string; signal?: AbortSignal } = {},
): Promise<boolean | undefined> {
  if (!provider && !layaConfigured()) return undefined;
  const outcome = await decideWithReadout<boolean>({
    point: CALCULATED_DRAFT,
    state: {
      question: input.request.slice(0, 800),
      draft: input.draft.slice(0, 2_400),
      figures: input.figures.slice(0, FIGURES_SHOWN).join("; "),
    },
    languageOf: input.request,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    incumbent: async (decisionSignal) => {
      if (!provider) return undefined;
      const answer = (await runWithCallAttribution({ callSite: "routing_tier", agentName: "calculated_draft_judge" }, () => provider.complete(
        buildCalculatedDraftMessages(input.request, input.draft, input.figures),
        [],
        opts.signal ? AbortSignal.any([opts.signal, decisionSignal]) : decisionSignal,
      ))).content ?? "";
      return JUDGE_ANSWER_TOKEN_RE.test(answer) ? parseUngroundedClaimVerdict(answer) : undefined;
    },
    toKey: (calculated) => (calculated ? "yes" : "no"),
    fromKey: (key) => key === "yes",
    readout: { provider: provider ?? undefined, agentName: "calculated_draft_judge" },
  });
  return outcome.value;
}

// ── What follows ───────────────────────────────────────────────────────────────────────────────

const TURN_RESULT_CHARS = 6_000;
const TURN_RESULTS_CHARS = 20_000;

/** What this turn's tools and specialists returned, the latest kept when it is too much. */
function turnResults(history: readonly HistoryMessage[]): string | undefined {
  const parts: string[] = [];
  let size = 0;
  for (const message of history.slice(currentTurnStartIndex(history) + 1).reverse()) {
    const text = message.role === "tool" ? textOf(message).trim() : "";
    if (!text || /^Error:/i.test(text)) continue;
    const part = text.length <= TURN_RESULT_CHARS ? text : `${text.slice(0, TURN_RESULT_CHARS)}…`;
    if (size + part.length > TURN_RESULTS_CHARS) break;
    size += part.length;
    parts.unshift(part);
  }
  return parts.length === 0
    ? undefined
    : `[WHAT THE TURN HAS FOUND SO FAR — results of the tools and specialists before this step; take the values from here]\n\n${parts.join("\n\n---\n\n")}`;
}

/**
 * The delegation that replaces a draft with worked-out figures. The person's request goes as it is.
 * The draft does not go along: its figures are what is in doubt, and a calculation that starts from
 * them tends to confirm them. Document excerpts and this turn's results travel beside the call
 * (ToolContext.delegationDocuments), never in its arguments, which the history keeps.
 */
export function buildCalculationDelegation(
  request: string,
  history: readonly HistoryMessage[],
  prior: { priorUserRequest?: string | undefined; priorAssistantAnswer?: string | undefined },
): { arguments: { agentName: string; task: string; context?: string }; documents?: string } {
  const { context, documents } = buildDirectiveDelegationContext(history, prior);
  const beside = [documents, turnResults(history)].filter(Boolean).join("\n\n");
  return {
    arguments: {
      agentName: CALCULATOR_AGENT,
      task: `${request.trim()}\n\n[Work out every figure the answer to this request needs that is not given in it or in the context. The assistant writes the answer around your results.]`,
      ...(context ? { context } : {}),
    },
    ...(beside ? { documents: beside } : {}),
  };
}

/**
 * Sent back to a specialist that holds the calculation service and answered with figures of its own.
 * It names none of them: the run reads this message as input, and a figure named here would count
 * as received from then on. A file comes first: an answer put right over a report that still holds the
 * figure from the model's head contradicts what the person downloads.
 */
export const CALCULATION_NUDGE = [
  `Your answer states at least one figure that you worked out yourself: nothing you received contains it, and no run of ${CALCULATION_TOOL} returned it.`,
  `Do not calculate in your head. Write the calculation as a function, run it with ${CALCULATION_TOOL}, and then give your COMPLETE answer again with the figures the run returned.`,
  "If you wrote such a figure into a file, correct the file before you answer.",
  "Leave out a figure you cannot calculate that way, and say so.",
  "The person asking sees neither this note nor your earlier answer: do not thank for it, apologize or mention a correction, just answer the request.",
].join(" ");

/** Put under what the turn had gathered, when that is the answer because nobody wrote one and the last
 *  calculation could not be run any more. */
export function withMissingCalculationNote(answer: string): string {
  return `${answer.trimEnd()}\n\n${localizedFixedText({
    de: "*Hinweis: Die Berechnung dazu ließ sich nicht mehr ausführen. Ihr Ergebnis fehlt hier.*",
    en: "*Note: the calculation for this could not be run any more. Its result is missing here.*",
  })}`;
}

/**
 * Put under an answer that keeps figures from the model's head beside those of a calculation, because the
 * calculator cannot be ordered any more. One that was worked out to another value is named with it and not
 * replaced in the text: "almost 65 %" would become "almost 64 %", and the 30 of "30 April" a 31. The note does
 * not call it wrong either: 11.2 buckets are 12 to buy, and "more than 60,000" is true of 67,286.67.
 */
export function withEstimatedNote(answer: string, recheck?: { wrong: ReadonlyArray<{ figure: string; value: number }>; left: readonly string[] }): string {
  const wrong = recheck?.wrong ?? [];
  const write = (locale: string, inText: string): string => [...new Set(wrong.map(({ figure, value }) => {
    const digits = Math.abs(value) >= 1_000 ? { maximumFractionDigits: 2 } : { maximumSignificantDigits: 6 };
    return `${value.toLocaleString(locale, { ...digits, useGrouping: !/^\d{4}$/.test(figure) })} (${inText} ${figure})`;
  }))].join("; ");
  const others = !recheck || recheck.left.length > wrong.length;
  const estimated = localizedFixedText({
    de: "Einzelne Zahlen in dieser Antwort sind überschlagen und nicht nachgerechnet.",
    en: "Some figures in this answer are estimates and have not been calculated.",
  });
  const corrected = localizedFixedText({
    de: `Genau gerechnet: ${write("de-DE", "im Text:")}.`,
    en: `Calculated exactly: ${write("en-US", "in the text:")}.`,
  });
  return `${answer.trimEnd()}\n\n*${localizedFixedText({ de: "Hinweis:", en: "Note:" })} ${[...(wrong.length > 0 ? [corrected] : []), ...(others ? [estimated] : [])].join(" ")}*`;
}

/**
 * Put under an answer whose figures the calculator was asked for and could not work out, or under one
 * that could not be written again from what it did work out (`returned`).
 */
export function withUncalculatedNote(answer: string, returned?: string): string {
  const note = returned?.trim()
    ? `${localizedFixedText({
        de: "*Hinweis: Die ausgerechneten Zahlen in dieser Antwort sind ungeprüft. Es gelten die Ergebnisse der Nachrechnung, die sich nicht mehr einarbeiten ließen:*",
        en: "*Note: the figures worked out in this answer have not been checked. Go by the results of the calculation, which could not be worked into it any more:*",
      })}\n\n${returned.trim()}`
    : localizedFixedText({
        de: "*Hinweis: Die Berechnung ließ sich gerade nicht ausführen. Die ausgerechneten Zahlen in dieser Antwort sind deshalb ungeprüft.*",
        en: "*Note: the calculation could not be run just now, so the figures worked out in this answer have not been checked.*",
      });
  return `${answer.trimEnd()}\n\n${note}`;
}
