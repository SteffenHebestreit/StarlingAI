/**
 * Where the specifics of a draft written without a lookup can still come from: the conversation before the
 * question, and what the calculator returned for it. Shown to the judge of recited facts
 * (ungrounded-claim-judge.ts), which is told that everything else is from the model's memory. So it has to
 * be what the model itself had in view, and only what has a source.
 */
import { CALCULATION_CALL_ID_PREFIX, CALCULATOR_AGENT, calculationsOfTurn, holdsCalculation, ledgerOfTurn } from "./calculation-guard.js";
import { carriesUnverifiedCaveat } from "./citation-honesty.js";
import { stripDelegatedRunRecord } from "./delegated-run-record.js";
import { datesIn } from "./figure-ledger.js";
import { sourceText } from "./qa-source-block.js";
import { currentTurnStartIndex, midTurnUserMessages, startsTurn } from "./turn-boundary.js";
import type { DraftSources } from "./ungrounded-claim-judge.js";

/** One message, and everything both said: a pasted offer and a long answer fit together. */
const MESSAGE_CHARS = 4_000;
const CONVERSATION_CHARS = 10_000;
/** One specialist's report of an earlier turn, as much as the model still sees of it, and all of them. */
const REPORT_CHARS = 2_000;
const REPORTS_CHARS = 4_000;
/** What the assistant itself had looked up in memory or documents: the model sees no more of it either. */
const LOOKUP_CHARS = 500;
const INPUTS_SHOWN = 12;

interface HistoryMessage {
  role: string;
  content?: unknown;
  tool_calls?: readonly unknown[] | undefined;
  metadata?: Record<string, unknown> | undefined;
  timestamp?: string | undefined;
}

const clip = (text: string, maxChars: number): string => (text.length > maxChars ? `${text.slice(0, maxChars)}\n…[truncated]` : text);

/** Said on another day: Monday's share price is no source for "today it stands at". */
function saidEarlier(timestamp: string | undefined, today: Date): string {
  const said = timestamp ? new Date(timestamp) : today;
  return Number.isNaN(said.getTime()) || said.toDateString() === today.toDateString()
    ? ""
    : ` (on ${said.toLocaleDateString("sv-SE")}, no source for a value of today)`;
}

/** A specialist's report, or that of a plan, a fan-out, a workflow or the knowledge base. A task graph returns
 *  a list of its nodes, no findings. */
const reportsWork = (metadata: Record<string, unknown> | undefined): boolean => metadata !== undefined
  && (["agentName", "workflowName", "kbId"].some((key) => typeof metadata[key] === "string")
    || metadata["planExecution"] === true || Array.isArray(metadata["nestedCalls"]) || holdsCalculation(metadata));

/** What recall_context or search_documents returned to the assistant itself. */
const looksUp = (metadata: Record<string, unknown> | undefined): boolean =>
  typeof metadata?.["recallIntent"] === "string" || Array.isArray(metadata?.["excerpts"]);

/** The message with the person's own words only: what they wrote while a turn ran comes in a wrapper, and the
 *  progress monitor's redirect is not theirs although it has their role. */
function inTheirWords(message: HistoryMessage): HistoryMessage {
  const own = midTurnUserMessages(message);
  return own ? { ...message, content: own.map(({ text }) => text).join("\n") } : message;
}

/**
 * The messages before the current turn that have a source. What the assistant writes beside a tool call
 * announces the call. An answer that went out as unverified has none, nor has a draft of the same turn:
 * repeated without the note it would become a known fact. So would the price it had calculated with, which
 * the turn's calculation repeats, and that of a turn that was stopped before anything checked it.
 */
function sourcedBefore(history: readonly HistoryMessage[]): HistoryMessage[] {
  const sourced: HistoryMessage[] = [];
  let answer: "none" | "sourced" | "unverified" = "none";
  for (let i = currentTurnStartIndex(history) - 1; i >= 0; i -= 1) {
    const message = history[i]!;
    const { role, content, tool_calls: calls, metadata } = message;
    if (role === "assistant") {
      if ((calls?.length ?? 0) > 0 || metadata?.["turnFailed"] === true) continue;
      // A follow-up of the turn may stand behind the answer.
      if (carriesUnverifiedCaveat(String(content ?? ""))) answer = "unverified";
      else if (answer === "none") answer = "sourced";
      if (answer === "unverified") continue;
    } else if (role === "tool" && answer !== "sourced" && holdsCalculation(metadata)) continue;
    if (startsTurn(message)) answer = "none";
    sourced.unshift(inTheirWords(message));
  }
  return sourced;
}

/** What was said and reported before the current turn, in its order; the latest is kept when it is too long.
 *  `only`: the messages asked for, when it is not all of them. */
export function conversationBefore(
  history: readonly HistoryMessage[],
  digest = "",
  today = new Date(),
  only: (message: HistoryMessage) => boolean = () => true,
): string {
  const said: string[] = [];
  let left = CONVERSATION_CHARS;
  let reportsLeft = REPORTS_CHARS;
  for (const { role, content, metadata, timestamp } of sourcedBefore(history).filter(only).reverse()) {
    if (left <= 0) break;
    const text = typeof content === "string" ? content.trim() : "";
    if (!text) continue;
    if (role === "tool") {
      const agent = metadata?.["agentName"];
      const lookup = looksUp(metadata);
      const report = lookup || reportsWork(metadata) ? sourceText(stripDelegatedRunRecord(text), metadata ?? {}) : "";
      if (!report || reportsLeft <= 0) continue;
      const kept = clip(report, Math.min(reportsLeft, lookup ? LOOKUP_CHARS : REPORT_CHARS));
      const by = typeof agent === "string" ? agent : lookup ? "memory or documents" : "specialists";
      said.unshift(`Returned by ${by}${saidEarlier(timestamp, today)}: ${kept}`);
      reportsLeft -= kept.length;
      continue;
    }
    if (role !== "user" && role !== "assistant") continue;
    const kept = clip(text, Math.min(left, MESSAGE_CHARS));
    said.unshift(`${role === "user" ? "User" : "Assistant"}${saidEarlier(timestamp, today)}: ${kept}`);
    left -= kept.length;
  }
  // The turns the history no longer holds, as the model reads them.
  if (digest && left > 0) said.unshift(clip(digest, left));
  return said.join("\n\n");
}

/**
 * What the figures of the next answer can be worked out from (calculation-recheck.ts): what the person wrote
 * before the current turn, and what the calculator returned to it. Nothing the assistant wrote, and no other
 * report: a plan's repeats the line of its step, and what was recalled from another chat is an answer again. A
 * figure made of the assistant's guess would be confirmed by the guess.
 */
export const givenBefore = (history: readonly HistoryMessage[]): string => conversationBefore(history, "", new Date(), ({ role, metadata }) =>
  role === "user" || metadata?.["agentName"] === CALCULATOR_AGENT);

/** What a call hands over in words; its limits and flags are no figures of the calculation. */
function wordsOfCall(call: unknown): string {
  const given = String((call as { function?: { arguments?: unknown } }).function?.arguments ?? "");
  const words: string[] = [];
  try {
    JSON.parse(given, (_key, value: unknown) => {
      if (typeof value === "string") words.push(value);
      return value;
    });
  } catch {
    return given;
  }
  return words.join("\n");
}

/** What stood beside the conversation when the turn began. Not what the model reads later: the memory is no
 *  longer there then, and this turn's calls and results are, a price it recalled among them. */
export interface BesideConversation {
  /** The digest of the turns the history no longer holds. */
  digest?: string;
  /** The facts the person had the assistant remember. */
  remembered?: string;
  /** Every message the runtime added, document excerpts and guidance too. */
  shown?: readonly HistoryMessage[];
}

/**
 * Figures the assistant put into this turn's calculations although nothing said or returned by then contains
 * them. `ownInputs`: a price it recalled for the charging station. The calculator repeats what it was given,
 * so such a price comes back in its result and looks as if it had been worked out. `rememberedFacts`: what the
 * person had it remember and such a figure is from, a tariff for one, which looks just as recalled. A figure
 * from a document excerpt is neither. What the person wrote out ("zwanzig Jahre") or gave in another unit is
 * named as the assistant's, which changed no verdict: terms and amounts are not what the judge looks for.
 */
export function calculationInputs(
  history: readonly HistoryMessage[],
  { digest = "", remembered = "", shown = [] }: BesideConversation = {},
): { ownInputs: string[]; rememberedFacts: string[] } {
  const start = currentTurnStartIndex(history);
  const said = [{ role: "system", content: digest }, ...sourcedBefore(history), ...history.slice(Math.max(start, 0), start + 1)];
  const facts = remembered.split("\n").map((line) => line.replace(/^- /, "").trim()).filter(Boolean);
  const received = ledgerOfTurn(said);
  // "Until 14 May" goes to the calculator with its year: still the person's date.
  const days = new Set<string>();
  const noteDays = (content: unknown) => datesIn(typeof content === "string" ? content : "")
    .forEach(({ date }) => { if (date.length === 5) days.add(date); });
  [...said, ...shown].forEach(({ content }) => noteDays(content));
  facts.forEach(noteDays);
  const brought = new Set<string>();
  for (const message of history.slice(start + 1)) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        const quotes = String((call as { id?: unknown }).id).startsWith(CALCULATION_CALL_ID_PREFIX);
        // The runtime's own order quotes the person and the answer before, cut where it gets too long, maybe
        // within a figure. Nothing in it is the assistant's, unless that answer had no source.
        const words = quotes ? wordsOfCall(call).replace(/\S*…/gu, " ") : wordsOfCall(call);
        if (quotes && !carriesUnverifiedCaveat(words)) continue;
        for (const { start: from, end } of received.openSpans(words, datesIn(words).filter(({ date }) => days.has(date.slice(-5))), true)) {
          brought.add(words.slice(from, end) + (/^\s?[%‰]/.exec(words.slice(end))?.[0] ?? ""));
        }
      }
      continue;
    }
    const { content } = inTheirWords(message);
    if (typeof content !== "string") continue;
    if (message.role === "tool" && holdsCalculation(message.metadata)) received.calculated(content);
    else received.receive(content);
    noteDays(content);
  }
  const missingIn = (messages: readonly HistoryMessage[]) => {
    const ledger = ledgerOfTurn(messages);
    return (figure: string) => ledger.openSpans(figure, [], true).length > 0;
  };
  const missingInFacts = missingIn(facts.map((content) => ({ role: "system", content })));
  return {
    ownInputs: [...brought].filter((figure) => missingInFacts(figure)).filter(missingIn(shown)).slice(0, INPUTS_SHOWN),
    rememberedFacts: facts.filter((content) => {
      const missing = missingIn([{ role: "system", content }]);
      return [...brought].some((figure) => !missing(figure));
    }),
  };
}

export function draftSources(history: readonly HistoryMessage[], beside: BesideConversation = {}): DraftSources {
  const calculated = calculationsOfTurn(history);
  return {
    earlier: conversationBefore(history, beside.digest),
    calculated,
    ...(calculated ? calculationInputs(history, beside) : {}),
  };
}
