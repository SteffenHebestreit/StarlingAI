/**
 * Receptionist — the generic first-contact gatekeeper in front of the runtime.
 *
 * Every incoming user message hits this first. Trivial conversational turns
 * ("hi", "thanks", "how are you") do not need the full ~22KB system prompt, tool
 * loading, and the swarm loop that `_runTurn` pays for. The receptionist answers
 * them with a tiny routing-tier model + a compressed memory capsule, then
 * returns. EVERY miss falls through to the full runtime:
 *
 *   Stage 0 — deterministic gate (free): any detected task intent (reuses the
 *     runtime's own classifier), any registered/ configured escalate term, or
 *     anything that isn't short and conversational → escalate. No LLM call.
 *   Stage 1 — micro-call: a few-hundred-token prompt on `model.tiers.routing`.
 *     The model answers in one short sentence, or emits `<ESCALATE>` for any
 *     real request. Over-long / empty / error → escalate.
 *
 * Product-agnostic: core ships NO domain deny-list. Forks specialise it via
 * registerReceptionistPolicy() (receptionist-policy.ts) — e.g. a medical fork
 * registers a clinical/PII deny-list + a clinic persona. Because it is opt-in
 * (config.receptionist.enabled) and fail-safe (any miss escalates), enabling it
 * can only reduce latency on trivial turns — it never changes how real work is
 * handled.
 */

import { getConfig } from "../config/loader.js";
import { decideWithReadout } from "../decisions/incumbent-readout.js";
import { FAST_LANE } from "../decisions/points.js";
import { applyActiveModelPreset, createChatProvider, getChatProviderForTier, tierModelDefaults } from "../providers/index.js";
import { effectiveOrchestration } from "../runtime/effort-context.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { scanOutput } from "../guardrails/output.js";
import { answerAssertsSpecifics } from "./citation-honesty.js";
import { buildDynamicTurnGuidance } from "./intent-classifier.js";
import { getReceptionistEscalateTerms, getReceptionistPersonaLines } from "./receptionist-policy.js";
import { listUserMemoryRecords, listWorkspaceMemoryRecords } from "../memory/service.js";
import { loadMainAssistantPersonality } from "../personality/service.js";
import type { ChatProvider, LLMMessage } from "../providers/lmstudio.js";
import { childLogger } from "../logger.js";
import { defaultReplyLanguage } from "./reply-language.js";
import { detectTextLanguage } from "./text-language.js";

const log = childLogger("agent:receptionist");

export const ESCALATE_SENTINEL = "<ESCALATE>";

/**
 * The hand-on word, however the model wrapped it: "<ESCALATE>", the bare word, "[ESCALATE]",
 * "**ESCALATE**". Upper case only, as the prompt writes it; a reply never uses it otherwise.
 * Harness lab 2026-12-21: three of thirteen confirmations of a shown draft came back as the bare
 * word, which was read as an answer and sent to the person as the reply.
 */
const ESCALATE_WORD = /(?<![A-Za-z])ESCALATE/;

/** Does a reply of the desk's model hand the message on? */
function namesEscalation(text: string): boolean {
  return ESCALATE_WORD.test(text);
}

const SHORT_MESSAGE_MAX_CHARS = 120;
const SHORT_MESSAGE_MAX_WORDS = 12;

export type FrontDeskDecision = { fastLane: true } | { fastLane: false; reason: string };

/**
 * Stage 0 — deterministic gate. No LLM. Conservative: escalates on any detected
 * task intent, any registered/configured escalate term, or anything that isn't
 * short and conversational. A `true` result only means "candidate for the fast
 * lane"; the micro-call is the final arbiter.
 */
export function classifyFrontDesk(
  userMessage: string,
  opts: { alwaysEscalateTerms?: readonly string[]; confidenceAttempt?: boolean; confidenceMaxChars?: number } = {},
): FrontDeskDecision {
  const normalized = userMessage.trim().toLowerCase();
  if (!normalized) return { fastLane: false, reason: "empty" };

  // Any task intent the runtime's classifier already recognises → full path. This is
  // the safety backbone for confidence-attempt mode: research/freshness/source/mail/
  // user-own-facts/computer/server/maintenance turns all set a guidance flag here and
  // escalate, so the relaxed gate below only ever sees questions with NO task signal.
  if (buildDynamicTurnGuidance(userMessage) !== null) {
    return { fastLane: false, reason: "task-intent" };
  }

  // Fork-registered + operator-configured escalate terms → never front-desk it.
  const deny = [
    ...getReceptionistEscalateTerms(),
    ...(opts.alwaysEscalateTerms ?? []).map((t) => t.toLowerCase()),
  ];
  if (deny.some((term) => term && normalized.includes(term))) {
    return { fastLane: false, reason: "escalate-term" };
  }

  // CONFIDENCE-ATTEMPT: a clearly-direct, self-contained question (no task intent, no
  // escalate term) up to a length ceiling is a candidate — the micro-call self-scores
  // confidence and abstains (escalates) when unsure. Without this flag the front desk
  // stays smalltalk-only (the original behaviour).
  if (opts.confidenceAttempt) {
    if (normalized.length > (opts.confidenceMaxChars ?? 400)) {
      return { fastLane: false, reason: "too-long-for-attempt" };
    }
    return { fastLane: true };
  }

  if (!isShortConversational(normalized)) {
    return { fastLane: false, reason: "not-short-conversational" };
  }

  return { fastLane: true };
}

function isShortConversational(normalized: string): boolean {
  if (normalized.length > SHORT_MESSAGE_MAX_CHARS) return false;
  const words = normalized.split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= SHORT_MESSAGE_MAX_WORDS;
}

export interface ReceptionistResult {
  /** true → answer directly with `response`; false → fall through to full runtime. */
  handled: boolean;
  response?: string;
  escalateReason?: string;
}

export type CompleteFn = (messages: LLMMessage[], signal?: AbortSignal) => Promise<string>;

export interface RunReceptionistDeps {
  complete: CompleteFn;
  memoryCapsule?: string;
  assistantName?: string;
  personaLines?: readonly string[];
  maxResponseChars?: number;
  alwaysEscalateTerms?: readonly string[];
  /** Confidence-attempt mode (config.receptionist.confidenceAttempt). */
  confidenceAttempt?: boolean;
  /** Candidate-length ceiling for the relaxed Stage-0 gate in confidence-attempt mode. */
  confidenceMaxChars?: number;
  /** For the decision ledger. */
  sessionId?: string;
  /** The language the conversation has been using, for a message that carries none. */
  conversationLanguage?: string;
  /** agents.mainAssistant.defaultLanguage. */
  defaultLanguage?: string;
  /** The assistant's previous reply: the desk is shown the question it ends on, if any
   *  (buildReceptionistMessages). */
  previousReply?: string;
  /** What the user wrote earlier in the conversation (delegation-user-words.ts earlierUserWords):
   *  read for the form of address they use, and shown to no other prompt of the desk. */
  earlierUserWords?: readonly string[];
  /**
   * The model `complete` runs on, for the logit readout of the same question (decisions.readout):
   * "small talk or task?" answered as one letter. Without it the readout is never asked.
   */
  readout?: { provider: Pick<ChatProvider, "complete">; signal?: AbortSignal };
}

/**
 * Run the front desk. Injectable `complete` keeps this unit-testable without a
 * provider. Never throws — any failure escalates.
 */
export async function runReceptionist(
  userMessage: string,
  deps: RunReceptionistDeps,
): Promise<ReceptionistResult> {
  const confidenceAttempt = deps.confidenceAttempt === true;
  const gate = classifyFrontDesk(userMessage, {
    alwaysEscalateTerms: deps.alwaysEscalateTerms,
    confidenceAttempt,
    ...(deps.confidenceMaxChars !== undefined ? { confidenceMaxChars: deps.confidenceMaxChars } : {}),
  });
  if (!gate.fastLane) return { handled: false, escalateReason: gate.reason };

  const promptOptions: ReceptionistPromptOptions = {
    memoryCapsule: deps.memoryCapsule,
    assistantName: deps.assistantName,
    personaLines: deps.personaLines ?? getReceptionistPersonaLines(),
    confidenceAttempt,
    ...(deps.conversationLanguage ? { conversationLanguage: deps.conversationLanguage } : {}),
    ...(deps.defaultLanguage ? { defaultLanguage: deps.defaultLanguage } : {}),
    ...(deps.previousReply ? { previousReply: deps.previousReply } : {}),
  };
  const maxChars = deps.maxResponseChars ?? 400;
  let raw: string;
  let layaReadTask: boolean;
  try {
    // Laya may call a message a task on its own: then it goes straight to the full assistant and
    // the micro-call — about two seconds on the shared GPU for a message that escalates anyway —
    // is never waited for. "Small talk" it may not decide alone: only the model can write the reply.
    // The same holds for the logit readout when it decides (decisions.readout "on"): its "task"
    // escalates without the micro-call, its "small talk" still needs the micro-call's reply.
    // A "task" Laya may not yet decide alone still counts against the model's own answer: see
    // layaReadTask below.
    const outcome = await decideWithReadout<string>({
      point: FAST_LANE,
      state: { message: userMessage },
      languageOf: userMessage,
      incumbent: (signal) => askFrontDesk(userMessage, {
        complete: deps.complete, promptOptions, maxChars, signal,
        ...(deps.earlierUserWords ? { earlierUserWords: deps.earlierUserWords } : {}),
      }),
      toKey: (reply) => (receptionistEscalated(reply, confidenceAttempt) ? "task" : "small_talk"),
      fromKey: () => ESCALATE_SENTINEL,
      ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
      readout: {
        provider: deps.readout?.provider,
        agentName: "receptionist",
        parsedFor: ["small_talk"],
        ...(deps.readout?.signal ? { signal: deps.readout.signal } : {}),
      },
    });
    if (outcome.decidedBy === "laya") return { handled: false, escalateReason: "laya-task" };
    raw = outcome.value ?? "";
    layaReadTask = outcome.laya?.choice === "task";
  } catch (err) {
    log.debug({ err }, "Receptionist micro-call failed — escalating");
    return { handled: false, escalateReason: "micro-call-error" };
  }

  let text: string;
  if (confidenceAttempt) {
    // Fail-safe: only a self-reported high-confidence, non-sentinel answer is kept;
    // low/unsure/unparseable/abstain all escalate to the full model.
    const verdict = parseReceptionistConfidence(raw);
    if (!verdict.confident) {
      return { handled: false, escalateReason: "low-confidence" };
    }
    text = verdict.answer;
  } else {
    text = raw.trim();
    if (!text || namesEscalation(text)) {
      return { handled: false, escalateReason: "model-escalated" };
    }
  }
  // Laya read the message as a task and the model answered it anyway: the full assistant takes it.
  // Handing on costs a slower answer, answering costs the request: harness lab 2026-12-21, a draft
  // that ended in an offer, not a question ("give me a yes and I'll set it up"), was confirmed and
  // the desk replied that it would set it up, with nothing done. Laya had read the confirmation as
  // a task, short of what the gate lets it decide alone. The live ledger (311 front-desk decisions
  // since 2026-10-05) had the model answer a message Laya called a task 5 times, all one test
  // question. Only where Laya's answer may count: its shadow mode changes nothing (decide.ts).
  if (layaReadTask) {
    return { handled: false, escalateReason: "laya-task-disagrees" };
  }
  if (text.length > maxChars) {
    return { handled: false, escalateReason: "response-too-long" };
  }

  // Structural belt: the fast-lane returns BEFORE the full honesty chain (up-front
  // source-sensitivity classifier + post-draft judges), so a small routing model that
  // answered a source-sensitive question despite its prompt would otherwise ship totally
  // unvalidated. Refuse to keep a fast-lane answer that ASSERTS external-world specifics
  // (≥2 named-fact-shape tokens: prices/rates/stats/years/dates/part-codes) and escalate
  // to the full, verifiable path instead. Greeting / small-talk / about-you / definition /
  // calculation answers — the fast-lane's documented scope — carry no such tokens, so their
  // coverage is unaffected. Structural + language-independent, no keyword table.
  if (answerAssertsSpecifics(text)) {
    return { handled: false, escalateReason: "asserts-specifics" };
  }

  // Output guardrail — the same secret-scan + extension hooks the full path runs
  // on its final response. Unsafe-with-redaction → send the redacted text; a hard
  // block → escalate rather than surface a "[BLOCKED …]" placeholder.
  const scan = scanOutput(text);
  if (scan.safe === false) {
    const redacted = (scan.redacted ?? "").trim();
    if (!redacted || redacted.startsWith("[BLOCKED")) {
      return { handled: false, escalateReason: "output-guardrail" };
    }
    return { handled: true, response: redacted };
  }
  return { handled: true, response: text };
}

/**
 * The desk model's answer to a message: the hand-on word, or the reply. One call decides, and only
 * when it answers does a second, short prompt word the reply; that one may still hand on.
 *
 * Two calls because every instruction about wording cost the first one its decision. Told how to
 * address the user, it answered requests it had handed on before (harness lab 2026-12-22: 55 of 64
 * handed on without the line, 37 to 45 with it, wherever it stood), and at times wrote its reasoning
 * out as the reply. Measured on the desk's whole path, one call against two: requests handed on
 * 72 of 90 against 88, a message that says du or shows no form answered informally 31 of 60 against
 * 60, for about 0.8 s more on a small-talk turn. A message that is handed on costs no second call.
 *
 * In a conversation under way a third, shorter call reads the form of address (askFormOfAddress).
 * It starts together with the first, so the reply waits about 0.1 s longer for it, not 0.9 s, and a
 * message that is handed on has cost it for nothing.
 */
export async function askFrontDesk(userMessage: string, ask: {
  complete: CompleteFn;
  promptOptions: ReceptionistPromptOptions;
  maxChars: number;
  signal?: AbortSignal;
  earlierUserWords?: readonly string[];
}): Promise<string> {
  const confidenceAttempt = ask.promptOptions.confidenceAttempt === true;
  const deciding = ask.complete(buildReceptionistMessages(userMessage, ask.promptOptions), ask.signal);
  const form = confidenceAttempt ? undefined : askFormOfAddress(userMessage, ask.earlierUserWords ?? [], ask.complete, ask.signal);
  const decided = await deciding;
  // A confidence attempt also answers definitions and sums, which are not the wording prompt's to
  // write. An answer the checks in runReceptionist refuse is left for them to refuse.
  if (confidenceAttempt || receptionistEscalated(decided, false)
    || decided.trim().length > ask.maxChars || answerAssertsSpecifics(decided)) return decided;
  try {
    const address = await form;
    return await ask.complete(buildReceptionistWordingMessages(userMessage, { ...ask.promptOptions, ...(address ? { address } : {}) }), ask.signal);
  } catch (err) {
    // The first call's reply is a good one in the wrong form of address at worst.
    log.debug({ err }, "Receptionist wording call failed — keeping the first reply");
    return decided;
  }
}

export type FormOfAddress = "formal" | "informal";

/**
 * How the user addresses the assistant: in this message when it shows a form, else in their earlier
 * ones. "Schönen Abend noch!" shows none, and someone who had said Sie all along got "Dir auch!".
 * Undefined, so that the wording prompt goes by the message alone, when there are no earlier words
 * (then nothing is asked) or no answer that can be read. Never rejects.
 *
 * Measured on the desk's whole path (harness lab 2026-12-22, 133 conversations under way in German,
 * French, Italian and Spanish): a user who says Sie was answered with du 52 times in 160 by the
 * message alone and 3 times with this call, one who says du with Sie 6 times in 164 and 3 times.
 * Shown the earlier messages itself, the wording prompt reported on the tasks in them ("Licht ist
 * aus"); asked about earlier and last message in two calls, the model took a casual tone for du.
 */
async function askFormOfAddress(userMessage: string, earlier: readonly string[], complete: CompleteFn, signal?: AbortSignal): Promise<FormOfAddress | undefined> {
  if (earlier.length === 0) return undefined;
  try {
    return parseFormOfAddress(await complete(buildFormOfAddressMessages(userMessage, earlier), signal));
  } catch (err) {
    log.debug({ err }, "Receptionist form-of-address call failed: the message alone decides");
    return undefined;
  }
}

export function parseFormOfAddress(answer: string): FormOfAddress | undefined {
  // The two words in the order asked for: the model leaves the labels out now and then.
  const words = answer.toUpperCase().match(/\b(?:FORMAL|INFORMAL|NONE)\b/g) ?? [];
  if (words.length !== 2) return undefined;
  const [earlier, last] = words;
  return (last === "NONE" ? earlier : last) === "FORMAL" ? "formal" : "informal";
}

export function buildFormOfAddressMessages(userMessage: string, earlier: readonly string[]): LLMMessage[] {
  return [
    {
      role: "system",
      content: "A user wrote these messages to you, an AI assistant. Do they address you formally (Sie, Ihnen, Ihr; vous; Lei; usted; a verb form such as \"prüfen Sie\", \"pourriez-vous\", \"può\", \"puede\") or informally (du, dir, dein; tu; a verb form such as \"schau mal\", \"peux-tu\", \"puoi\", \"puedes\")? "
        + "Only such a word or verb form counts, never a casual or polite tone. "
        + "What they write to or about someone else (a letter, a card, a quote) does not count. "
        + "Judge the earlier messages and the last message apart. If the earlier ones changed from one form to the other, the newest of them counts. "
        + "Reply with two lines, each with one word, FORMAL, INFORMAL or, when nothing there shows either, NONE:\nEARLIER: <word>\nLAST: <word>",
    },
    {
      role: "user",
      content: `EARLIER MESSAGES:\n${earlier.map((text, i) => `${i + 1}. ${text}`).join("\n")}\n\nLAST MESSAGE:\n${userMessage}`,
    },
  ];
}

/** Did the front desk's model hand the message on, rather than answer it? */
export function receptionistEscalated(raw: string, confidenceAttempt: boolean): boolean {
  if (confidenceAttempt) return !parseReceptionistConfidence(raw).confident;
  const text = raw.trim();
  return !text || namesEscalation(text);
}

/** A character of a script that puts no spaces between words. */
const UNSPACED_SCRIPT_CHARACTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

/**
 * Does the user's message carry NO reliable language signal? A bare social token — "hi", "hey",
 * "ok", "danke", an emoji — is used verbatim in German chat too, so it does NOT establish English.
 *
 * Decided in CODE, deliberately, rather than in the prompt. The prompt-only attempt ("reply in the
 * same language; if too short/ambiguous default to German") did NOT work on the tiny fast-lane
 * model: it competes with the stronger "ALWAYS reply in the SAME language (English → English)"
 * rule, so the model reads the English word "hi", matches that rule, and answers in English —
 * the observed bug (session 5d9136bd: a German user's "hi" got "Hello! How can I help you
 * today?"), which survived the first prompt-only fix. When the signal is undetermined the builder
 * emits ONE unconditional language directive instead, leaving the model nothing to weigh.
 *
 * Structural, no keyword table: an umlaut/ß is a positive German marker; otherwise a message of at
 * most two short word-tokens (or pure emoji/punctuation) is treated as carrying no language. In a
 * script written without spaces each character counts as a word: split at spaces, a Chinese or
 * Japanese sentence ("如何在冬天储存电池？") was one word, and got the bare-greeting directive.
 *
 * The fast lane's rule only. The full path asks the detector alone (reply-language.ts,
 * buildTurnReplyLanguageInstruction).
 */
export function languageIsUndetermined(userMessage: string): boolean {
  const raw = (userMessage ?? "").trim();
  if (!raw) return true;
  if (/[äöüß]/i.test(raw)) return false; // unambiguous German marker
  const words = raw
    .replace(UNSPACED_SCRIPT_CHARACTER, " $& ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return true; // emoji / punctuation only
  return words.length <= 2 && raw.length <= 15; // a bare greeting or acknowledgement
}

/** How far back from the end of the assistant's previous reply a question is looked for, and the
 *  most of it that is shown. */
const PREVIOUS_QUESTION_WINDOW_CHARS = 400;
const PREVIOUS_QUESTION_MAX_CHARS = 240;
const QUESTION_MARK = /[?？؟]/;
const SENTENCE_END = /[.!?？؟…]/;

/** What the desk's two prompts are built from. */
export interface ReceptionistPromptOptions {
  memoryCapsule?: string;
  assistantName?: string;
  personaLines?: readonly string[];
  confidenceAttempt?: boolean;
  /** The language this conversation has been using (read off the previous reply), if any. */
  conversationLanguage?: string;
  /** agents.mainAssistant.defaultLanguage — used only when the conversation has none yet. */
  defaultLanguage?: string;
  /**
   * The assistant's previous reply. The desk saw the message alone, so "ja bitte" after "shall I
   * keep watching this for you?" was small talk to it: it answered "Gerne!" and what the user had
   * just agreed to was never done (session af72b76e: "machen wir so" got "Alles klar!"). The
   * question that reply ends on, when it does (previousQuestion), goes into the user turn, in
   * front of the message, so the system text stays the same for every call.
   */
  previousReply?: string;
  /** How to address the user, where askFormOfAddress could tell. Goes into the wording prompt only. */
  address?: FormOfAddress;
}

/**
 * The question the assistant's previous reply ends on, if it asks one near its end: the sentence up
 * to its last question mark. Structural (a question mark, a sentence break), no word list.
 *
 * Only a question is ever shown to the desk. Measured on the routing model (2026-11-12, 32 cases x
 * 3, 6 wordings): shown the END of the previous reply whatever it was, the desk handed on most of
 * the plain small talk it used to answer (a "thanks" after a report, "ok cool" after a summary),
 * because the reply's facts read as a request for real-world information. Shown the question
 * alone, before the message, it handed on 47 of 48 messages that say yes to it, answer it or pick
 * an option (31 of 48 with the message alone) and still answered 42 of 48 small-talk messages (48
 * of 48); the six it handed on came after a question ("no thanks", "bye for now"), where the full
 * assistant's answer is right and only slower. With the question AFTER the message it handed on
 * every "no thanks" and "good night". Also showing a short previous reply that asks nothing (an
 * offer made as a statement) gained one case in 48 and is not done.
 */
export function previousQuestion(previousReply: string | undefined): string | undefined {
  const text = singleLine(previousReply ?? "").slice(-PREVIOUS_QUESTION_WINDOW_CHARS);
  let end = -1;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (QUESTION_MARK.test(text[i]!)) { end = i; break; }
  }
  if (end < 0) return undefined;
  let start = 0;
  for (let i = end - 1; i >= 0; i -= 1) {
    if (SENTENCE_END.test(text[i]!) && /\s/.test(text[i + 1] ?? "")) { start = i + 1; break; }
  }
  const question = text.slice(start, end + 1).trim();
  if (!question) return undefined;
  return question.length > PREVIOUS_QUESTION_MAX_CHARS ? `…${question.slice(-PREVIOUS_QUESTION_MAX_CHARS)}` : question;
}

export function buildReceptionistMessages(
  userMessage: string,
  opts: ReceptionistPromptOptions = {},
): LLMMessage[] {
  const languageLine = deskLanguageLine(userMessage, opts);
  const common = [
    // The desk sees none of the assistant's tools, so what it declines is its guess: "switch to
    // Claude" was answered "I cannot switch models" by a swarm that can. What it says it CAN do is
    // a guess too: "Was kannst du so?" was answered with small talk, the desk's own job.
    `Never say you cannot do something, and never say what you can do: only the full assistant knows what it can do. A request you would decline, or a question about what you can do, gets exactly ${ESCALATE_SENTINEL} and nothing else.`,
    // An answer to the assistant's question is the assistant's to act on: the desk cannot do what was
    // offered. KEEP THE WORDING AND THE ORDER (question first, message last): see previousQuestion.
    `If the user's message comes with a QUESTION the assistant asked just before it: a message that says yes to it, answers it or picks one of its options is the full assistant's to act on, so reply with exactly ${ESCALATE_SENTINEL} and nothing else. A message that says no to it, or is only thanks, a greeting or a goodbye, you answer yourself as usual.`,
    ...deskIdentityLines(opts),
  ];
  const lines = opts.confidenceAttempt
    ? [
        "You are the fast first-contact desk of an AI assistant — you see every incoming message before the full (larger, slower) assistant does.",
        "Answer the user yourself ONLY for a greeting, small talk, a question about YOU (your name, how you are), a definition of a common concept, or a quick calculation.",
        `Do NOT answer a question that depends on SPECIFIC real-world facts — a named organisation / operator / company / brand, a price / fee / amount, a rate or statistic, a law or rule, an event, or exactly how a PARTICULAR real system, product, place, or scheme actually works. You would be reciting it from memory and could be wrong, and you cannot verify it here. Also do NOT answer anything that needs a tool, a lookup, current or live data, the user's own files/history, or multi-step work. In ANY of these cases do NOT guess — reply with exactly ${ESCALATE_SENTINEL} and nothing else; it is routed to the full assistant, which can verify. A confident-sounding guess is worse than escalating.`,
        // Language policy mirrors the main path (personality/service.ts), but the
        // undetermined-language case is resolved in code (see languageIsUndetermined).
        languageLine,
        "Keep it to at most a few sentences. Do not introduce yourself unless explicitly asked.",
        "After your answer, on a NEW final line, output exactly 'CONFIDENCE: high' if you are confident the answer is complete and correct, or 'CONFIDENCE: low' otherwise. When in any doubt, prefer to escalate.",
        ...common,
      ]
    : [
        "You are the first-contact desk of an AI assistant — you see every incoming user message before the full assistant does.",
        // Language policy mirrors the main path (personality/service.ts), but the
        // undetermined-language case is resolved in code (see languageIsUndetermined).
        languageLine,
        "You handle ONLY trivial SOCIAL turns yourself: greetings, thanks, acknowledgements, small talk, and questions about YOU (your name, how you are).",
        `Escalate EVERYTHING else. In particular, ANY question asking for real-world information or how something actually works — a fact about a place, country, organisation, company, product, law, price, statistic, event, or exactly how a specific system / service / scheme works — you must NOT answer from your own memory (you would be guessing and could be wrong, and you cannot verify it here). Reply with exactly ${ESCALATE_SENTINEL} and nothing else; the full assistant can verify it. A confident-sounding guess is worse than escalating.`,
        `For anything that needs an action, a lookup, a task, files, or any real work, also reply with exactly ${ESCALATE_SENTINEL} and nothing else.`,
        `You have NO access to the user's files, documents, account, memory, or history. A question about the USER THEMSELVES — their CV, background, skills, projects, or what is stored about them (e.g. "do I have a CV on file?", "what's my role?") — you CANNOT answer, so reply with exactly ${ESCALATE_SENTINEL} and let the full assistant look it up.`,
        "When you do answer, keep it to ONE short, polite sentence. Do not introduce yourself unless explicitly asked.",
        ...common,
      ];
  return deskMessages(lines, userMessage, opts);
}

/**
 * The prompt that words the desk's reply, once buildReceptionistMessages' call has decided to answer
 * (askFrontDesk). Kept short on purpose: the same lines added to the long prompt made the model
 * write out its reasoning. It may still hand on, and does for most of the questions about what the
 * assistant can do that the first call answered.
 */
export function buildReceptionistWordingMessages(userMessage: string, opts: ReceptionistPromptOptions = {}): LLMMessage[] {
  return deskMessages([
    "You are an AI assistant. The user's message is a greeting, thanks, a goodbye, small talk or a question about you (your name, how you are). Reply to it in ONE short, friendly sentence, without saying what you can do.",
    deskLanguageLine(userMessage, opts),
    // One form, named, wherever askFormOfAddress could tell it. Otherwise (the first message of a
    // conversation, above all) the model goes by the message, and there formal first and the words
    // on the wish belong together: with only one of the two, a wish returned to someone who says Sie
    // still slipped into du ("Dir auch einen schönen Feierabend!"). "The way their message addresses
    // you, informally or formally" answered 27 formal messages informally in 29 of 325 replies, the
    // line below in 3 of 325, all three to one Italian message. Dutch "u" is answered with "je" by
    // either. The example words stay: a sentence without them, tried in the deciding prompt,
    // answered a message that shows no form formally 9 times in 12.
    opts.address === "formal" ? "Address the user formally (Sie, Ihnen, vous), also when you return a wish."
      : opts.address === "informal" ? "Address the user informally (du, dir, tu), also when you return a wish."
      : "If the user's message addresses you formally (Sie, Ihnen, vous), address them formally too, also when you return a wish. Otherwise use the informal form (du, tu).",
    `If the message is anything else, such as a request or a question about what you can do or help with, reply with exactly ${ESCALATE_SENTINEL} and nothing else.`,
    ...deskIdentityLines(opts),
  ], userMessage, opts);
}

function deskLanguageLine(userMessage: string, opts: ReceptionistPromptOptions): string {
  // ONE unconditional directive when the message carries no language of its own — a conditional
  // ("...if ambiguous, default to German") is not reliably followed by the fast-lane model. The
  // language it names is the conversation's when there is one: hard-coding German answered an
  // English speaker's "thanks" in German.
  const fallbackLanguage = opts.conversationLanguage ?? opts.defaultLanguage ?? defaultReplyLanguage();
  const fallbackReason = opts.conversationLanguage
    ? "it is the language this conversation has been using"
    : `${fallbackLanguage} is this assistant's default language`;
  return languageIsUndetermined(userMessage)
    ? `Reply in ${fallbackLanguage.toUpperCase()}. This message is a bare greeting/acknowledgement that carries no language of its own, and ${fallbackReason}. Do NOT answer in any other language.`
    // KEEP THIS LINE AS IT IS, although it reads as if it forbade "answer in English" written in
    // German. Measured on the routing model (2026-09-25, 5 such requests x 3, 4 wordings): with it,
    // the model answered in the requested language or ESCALATED — the full assistant then applies
    // the whole reply-language rule — and answered in the wrong language once in 15. Every
    // "if the user asks for a language …" wording, whether a clause after this line, an entry in
    // the escalation list, or a rule stated first, was answered in the wrong language 3-5 times in
    // 15: the model took the mirror clause and dropped the exception.
    : "ALWAYS reply in the SAME language as the user's message (German → German, English → English). Never switch the language.";
}

/** Domain framing, the assistant's name and what is known of the user: the same in both prompts. */
function deskIdentityLines(opts: ReceptionistPromptOptions): string[] {
  return [
    ...(opts.personaLines ?? []),
    opts.assistantName ? `If asked your name, you are "${opts.assistantName}".` : "Do not invent a name for yourself.",
    opts.memoryCapsule ? `Known context (use only if directly relevant):\n${opts.memoryCapsule}` : "",
  ];
}

function deskMessages(lines: readonly string[], userMessage: string, opts: ReceptionistPromptOptions): LLMMessage[] {
  const asked = previousQuestion(opts.previousReply);
  return [
    { role: "system", content: lines.filter(Boolean).join("\n") },
    { role: "user", content: asked ? `[The assistant had just asked: "${asked}"]\n\n${userMessage}` : userMessage },
  ];
}

/**
 * Parse a confidence-attempt reply. Fail-SAFE: returns confident=false unless the
 * model explicitly self-reported `CONFIDENCE: high` and produced a non-empty answer
 * with no escalate sentinel. Anything else (sentinel, low/medium/unsure, or a missing
 * marker) means "escalate to the full model". The CONFIDENCE line is stripped from
 * the returned answer. Pure + exported for unit testing.
 */
export function parseReceptionistConfidence(raw: string): { confident: boolean; answer: string } {
  const text = raw.trim();
  if (!text || namesEscalation(text)) return { confident: false, answer: "" };
  const marker = text.match(/CONFIDENCE\s*:\s*(high|low|medium|unsure|none)/i);
  const answer = text.replace(/\n?\s*CONFIDENCE\s*:\s*\w+.*$/is, "").trim();
  if (!marker) return { confident: false, answer }; // no self-report → do not trust
  return { confident: marker[1]!.toLowerCase() === "high" && answer.length > 0, answer };
}

/** Longest capsule line: one fact never takes the whole capsule. */
const CAPSULE_LINE_MAX = 160;

/**
 * Compressed memory capsule — durable decisions + preferences only, capped hard.
 * The "compressed memory" the front desk gets instead of the full per-turn
 * retrieval; deeper recall stays on the full runtime path.
 */
export function buildMemoryCapsule(workspacePath: string, maxChars = 400): string {
  const records = [
    ...listUserMemoryRecords(workspacePath),
    ...listWorkspaceMemoryRecords(workspacePath),
  ]
    .filter((r) => r.kind === "decision" || r.kind === "preference" || r.kind === "fact")
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  const lines: string[] = [];
  let used = 0;
  for (const record of records) {
    // With its subject: the content alone often names no topic ("Polarstern-Rooibos" for the user's
    // favourite tea), and a capsule of bare values could not answer the question it was stored for.
    const content = singleLine(record.content);
    const subject = singleLine(record.subject ?? "");
    // The value has the line first; the subject gets the room it leaves ("- " and ": " aside). The
    // line was cut after the subject was prepended, and a subject has no length cap of its own
    // (memory_promote copies an outcome's task text): a 154-character one left "… live tracking: Us"
    // and no value.
    const label = subject && !content.toLowerCase().includes(subject.toLowerCase())
      ? fitCapsuleLabel(subject, CAPSULE_LINE_MAX - 4 - content.length)
      : "";
    const line = `- ${label ? `${label}: ` : ""}${content}`.slice(0, CAPSULE_LINE_MAX);
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

/** A subject in at most `room` characters: whole, cut after a word with "…", or left out when not
 *  even its first word fits. */
function fitCapsuleLabel(subject: string, room: number): string {
  if (subject.length <= room) return subject;
  const cut = subject.slice(0, Math.max(0, room)).lastIndexOf(" ");
  return cut > 0 ? `${subject.slice(0, cut)}…` : "";
}

export interface FastLaneOutcome {
  response: string;
}

/**
 * Why the fast lane did not answer. Every one of these collapsed to `null` before, so a
 * production run showing 0 of 5 fast-lane hits could not say whether the gate rejected the
 * message, the small model escalated, or — the actual live cause — no routing tier exists
 * under a model preset, which makes the lane silently unreachable.
 */
export type FastLaneEscalateReason =
  | "disabled"
  | "no-routing-tier"
  | "error"
  | string;

/**
 * Production entry used by the runtime. Returns the response when the front desk
 * handled the turn, or `null` to fall through to the full runtime. Never throws.
 */
export async function tryReceptionistFastLane(
  userMessage: string,
  signal?: AbortSignal,
  context: FastLaneConversationContext = {},
): Promise<FastLaneOutcome | null> {
  const outcome = await tryReceptionistFastLaneDetailed(userMessage, signal, context);
  return outcome.handled ? { response: outcome.response } : null;
}

/** What the fast lane may know about the conversation it is answering inside. */
export interface FastLaneConversationContext {
  /** The assistant's previous reply in this session, if any: the language anchor for a message
   *  that carries none of its own, and what a short message may be an answer to. */
  previousReply?: string;
  /** What the user wrote before this message (RunReceptionistDeps.earlierUserWords). */
  earlierUserWords?: readonly string[];
  /** For the decision ledger. */
  sessionId?: string;
  /** The session's workspace root: under multi-user auth the user's own root, where their workspace
   *  memories are. The configured root is the shared one. */
  workspacePath?: string;
}

/**
 * Same lane, but it reports WHY it declined. The runtime logs the reason; a caller that
 * only needs the answer can use {@link tryReceptionistFastLane}.
 */
export async function tryReceptionistFastLaneDetailed(
  userMessage: string,
  signal?: AbortSignal,
  context: FastLaneConversationContext = {},
): Promise<{ handled: true; response: string } | { handled: false; escalateReason: FastLaneEscalateReason }> {
  const config = getConfig();
  if (!config.receptionist?.enabled) return { handled: false, escalateReason: "disabled" };

  // No routing tier → there is no cheap model to answer with; use the full path.
  // reasoningEffort "none" is the point of this lane: it answers trivial turns ("hi")
  // cheaply, and on a graded-thinking model the default effort would otherwise spend
  // ~1.3k reasoning characters deciding how to say hello. Families that do not honor
  // the field ignore it, so this is safe across model swaps.
  // Under a model preset the tier resolver returns null for every turn, so the lane never
  // runs at all — the reason the live deployment recorded 0 of 5 hits. The fallback builds a
  // provider from the caller's own merged config carrying the tier's controls; it is
  // flag-gated because making the fast lane start answering on a deployment where it never
  // has is a behaviour change, not a repair.
  const provider = effectiveOrchestration().routingTierPresetFallback === true
    ? (getChatProviderForTier("routing", { reasoningEffort: "none" })
      ?? createChatProvider({
        ...applyActiveModelPreset(config.agents.defaults.model),
        ...tierModelDefaults("routing"),
        reasoningEffort: "none",
      }))
    : getChatProviderForTier("routing", { reasoningEffort: "none" });
  if (!provider) return { handled: false, escalateReason: "no-routing-tier" };

  let capsule = "";
  try {
    capsule = buildMemoryCapsule(context.workspacePath ?? config.workspacePath);
  } catch (err) {
    log.debug({ err }, "Memory capsule build failed — continuing without it");
  }

  let assistantName: string | undefined;
  try {
    assistantName = loadMainAssistantPersonality().identity?.name;
  } catch { /* default: unnamed */ }

  // Read the conversation's language off the previous reply, which is written in it. Only a
  // message with no language of its own uses it. Not awaited: the gateway loads the detector at
  // boot, and until it has, the configured default stands in.
  const conversationLanguage = context.previousReply?.trim() && languageIsUndetermined(userMessage)
    ? detectTextLanguage(context.previousReply)?.name
    : undefined;

  const result = await runReceptionist(userMessage, {
    ...(conversationLanguage ? { conversationLanguage } : {}),
    ...(context.previousReply?.trim() ? { previousReply: context.previousReply } : {}),
    ...(context.earlierUserWords?.length ? { earlierUserWords: context.earlierUserWords } : {}),
    defaultLanguage: defaultReplyLanguage(),
    // A routing-tier call like the triage and the source-sensitivity judge, labelled like them.
    // Unlabelled it inherited the turn's own context, so its provider row read agentName main,
    // callSite main_turn — indistinguishable from the orchestrator's first call on the same model.
    complete: async (messages, callSignal) => (await runWithCallAttribution({ callSite: "routing_tier", agentName: "receptionist" }, () =>
      provider.complete(messages, [], callSignal && signal ? AbortSignal.any([signal, callSignal]) : callSignal ?? signal))).content ?? "",
    readout: { provider, ...(signal ? { signal } : {}) },
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    memoryCapsule: capsule || undefined,
    assistantName,
    personaLines: getReceptionistPersonaLines(),
    maxResponseChars: config.receptionist.maxResponseChars,
    alwaysEscalateTerms: config.receptionist.alwaysEscalateTerms,
    confidenceAttempt: config.receptionist.confidenceAttempt === true,
    confidenceMaxChars: config.receptionist.confidenceAttemptMaxChars,
  });

  return result.handled && result.response
    ? { handled: true, response: result.response }
    : { handled: false, escalateReason: result.escalateReason ?? "unhandled" };
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
