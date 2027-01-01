/**
 * Semantic ungrounded-claim judge — the prose/named-entity sibling of the structural
 * `looksLikeUnsourcedSpecificClaims` detector (citation-honesty.ts).
 *
 * The structural detector counts fact-SHAPE tokens (numbers+units, currencies, percents,
 * years, dates, codes). It is blind to fabrication that carries NO such tokens: a wrong
 * operator/institution, a mis-stated law, or a confidently-wrong account of how a PARTICULAR
 * real-world system works (audit 57c99128: a tool-free "how does the Danish deposit system
 * work" answer named the wrong operator with zero numbers the counter could see, so the guard
 * never fired). This module lets a cheap routing-tier LLM read the user's question + the
 * assistant's tool-free draft and judge whether the draft asserts SPECIFIC, checkable
 * external-world facts AS IF confirmed — the exact "validate the assumptions" signal the
 * de-lex removed when it hardwired the sourceSensitive routing flag off.
 *
 * Pure + injectable (message-builder + verdict parser), mirroring receptionist.ts so the
 * runtime wiring stays a thin provider call and the judgment logic is unit-testable without a
 * provider. Language-independent — no topic/keyword table; the judge reasons about the draft
 * in whatever language it is written.
 */
import type { LLMMessage } from "../providers/lmstudio.js";

/** Drafts shorter than this are not worth a judge call — a terse reply asserts little, and the
 *  structural tier already has a 400-char floor, so the two tiers share the same eligibility. */
export const UNGROUNDED_JUDGE_MIN_CHARS = 400;

/** How much of the draft the judge reads. A few thousand chars is plenty to see whether the
 *  answer leans on specific external facts; keeps the routing-tier prompt cheap. */
const MAX_DRAFT_CHARS = 4_000;
/** The calculator's results: a repayment plan of 180 rows, and the latest when there is more. */
const MAX_CALCULATED_CHARS = 12_000;

const clip = (text: string, maxChars: number): string => (text.length > maxChars ? `${text.slice(0, maxChars)}\n…[truncated]` : text);

/** Where a draft without a lookup still has its specifics from (draft-sources.ts). */
export interface DraftSources {
  /** What was said and reported before this question. */
  earlier?: string;
  /** What the calculator returned for this answer. */
  calculated?: string;
  /** Figures the assistant put into that calculation and nothing it was given contains. */
  ownInputs?: readonly string[];
  /** What the person had it remember, where a figure of that calculation is from there. */
  rememberedFacts?: readonly string[];
}

/**
 * What the assistant says of itself is no fact about the world. "What can you do?" and "can you install the updates
 * on my laptop?" were answered rightly, and the judge called 199 of 210 such drafts recited: 13 of 20 turns went to
 * the web researcher and came with a warning, after up to 169 seconds (2027-01-01). Left aside first, sentence by
 * sentence, it is 84 of 280 drafts, and of 48 turns none went there; only named among what is 'no', it was still 53
 * of 70. Recited facts are found as before (96 of 96), also among sentences about the assistant (48 of 48), a single
 * one of them in 73 of 80. What is IN an account has to be said: without that, 3 of 40 drafts with invented mails or
 * appointments passed, with it 2 of 80. Made to name the claim before its verdict, the judge let 15 of 40 of them pass.
 */
const ASSISTANT_ITSELF = "First leave aside every sentence of the draft about the assistant itself: what it can and cannot do here and how that goes, its agents, tools, approvals and messages, its own app (StarlingAI), and which of the user's computers and accounts it is connected with. "
  + "It knows these from its own setup, so they need no source. What is in an account or a file or on a computer is not among them: that it would have had to look up. Judge only the sentences that are left; when none is left, the answer is 'no'.";

/**
 * Build the routing-tier judge prompt. The draft was produced WITHOUT any retrieval this turn,
 * so the only question is whether it RELIES on specific external-world facts that a source would
 * be needed to trust. Deliberately conservative wording ("when genuinely unsure → no") so a
 * legitimate general-knowledge / reasoning / user-content answer is not force-delegated; the
 * failure mode this catches is the confidently-specific one, which is unambiguous. Pure.
 *
 * Shown the question and the draft alone, the judge took the loan of the question before for a recited
 * amount: "and at 4.1 %?" was calculated, rejected, calculated again and sent to the web, 209 seconds
 * (2026-12-23). So it also reads what already has a source. Measured on drafts of the deployed model: of 62
 * follow-ups that only used what was there it rejected 36, now 6; all 63 drafts with recited facts are still
 * found, 35 of them with a single such sentence. A price the assistant recalled for the calculation came back
 * in the result and passed as worked out in 2 or 3 of 7 drafts, hence `ownInputs` and what is said of the
 * calculator: now none. The person's own remembered tariff looks the same to the judge: without
 * `rememberedFacts` it rejected 4 of 5 such answers. Without anything to show, the wording is the one it
 * had: the new one flagged more first questions (22 of 50 against 20).
 */
export function buildUngroundedClaimJudgeMessages(userMessage: string, draft: string, { earlier = "", calculated = "", ownInputs = [], rememberedFacts = [] }: DraftSources = {}): LLMMessage[] {
  const sourced = earlier !== "" || calculated !== "";
  const system = [
    sourced
      ? "You are a source-honesty checker inside an AI assistant. You are shown the user's question and the assistant's DRAFT answer, and before them, where there are any, the exchange before this question and what a calculator returned for the answer."
      : "You are a source-honesty checker inside an AI assistant. You are shown the user's question and the assistant's DRAFT answer.",
    ASSISTANT_ITSELF,
    sourced
      ? `The draft was written WITHOUT any web search or document lookup this turn: ${calculated
        ? "what the calculator worked out has a source, but the calculator looks nothing up: a price, rate, rule or other real-world value it was given to calculate with, and that neither the user nor the earlier exchange gave, comes purely from the model's memory, like everything else the draft states that is not in the messages shown to you."
        : "whatever it states that is not in the messages shown to you comes purely from the model's memory."}`
      : "The draft was written WITHOUT any web search, document lookup, or other tool call this turn — it is purely from the model's memory.",
    `Decide ONE thing: does the draft state${sourced ? ", from memory," : ""} SPECIFIC, CHECKABLE claims about the external world AS IF they were established fact — for example a named real organisation / operator / company / product / brand, a concrete price / fee / amount, a rate or statistic, a law or regulation, a date, or the specific mechanism of how a PARTICULAR real-world system, service, or place actually works — the kind of claim that would need a source to trust and could be wrong if recited from memory?`,
    `Answer 'yes' if the draft leans on such specific external facts. Answer 'no' if the draft is general knowledge, reasoning, a definition, an opinion, advice, a calculation, code, small talk, or is about content the user themselves provided${sourced ? " or the earlier exchange already contains, also when it repeats, explains, shortens, translates, compares or calculates with it" : ""}.`,
    `Judge the SUBJECT, not the phrasing: describing how a general concept works in principle (a hash map, a network protocol, photosynthesis, a physical law) is 'no'; describing how a specific real-world scheme or institution works, or citing its operator / prices / rules, is 'yes'${sourced ? " unless the user or the earlier exchange already said so" : ""}.`,
    "When you are genuinely unsure, answer 'no' — do not over-trigger on ordinary explanations.",
    "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
  ].join("\n");
  const user = [
    ...(earlier ? [`Earlier in this conversation:\n${earlier}`] : []),
    ...(calculated ? [[
      `Returned by a calculator for this answer (it only calculates and checked none of the values it was given):\n${calculated.length > MAX_CALCULATED_CHARS ? `…[truncated]\n${calculated.slice(-MAX_CALCULATED_CHARS)}` : calculated}`,
      ...(ownInputs.length > 0 ? [`Given to the calculator by the assistant, not by the user: ${ownInputs.join("; ")}`] : []),
      ...(rememberedFacts.length > 0 ? [`Taken from what the assistant has remembered about the user: ${rememberedFacts.join("; ")}`] : []),
    ].join("\n")] : []),
    `User question:\n${userMessage}`,
    `Assistant draft answer:\n${clip(draft, MAX_DRAFT_CHARS)}`,
  ].join("\n\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * Build the UP-FRONT source-sensitivity classifier prompt. Unlike the post-draft judge above,
 * this reads ONLY the user's question (no draft yet) and decides whether answering it will require
 * asserting specific external-world facts that should be verified first. A positive verdict lets the
 * runtime set the sourceSensitive signal BEFORE the model drafts, so the turn researches FIRST
 * (requiresDelegatedResearch → suppress the throwaway draft + force orchestration) instead of
 * "answer, then research". Same VERDICT contract, so parseUngroundedClaimVerdict handles the reply.
 * Discriminates on the SUBJECT (a specific real-world scheme/institution → yes; a general concept
 * that works the same everywhere → no), NOT on the "how does X work" phrasing — the earlier version's
 * blanket "unsure → no" false-negatived a named country's deposit scheme (audit c88851e8:
 * upfront_source_sensitive_clear on exactly the source-sensitive repro). Pure / language-independent —
 * a semantic boundary the model applies in any language, NOT a topic keyword table.
 */
export function buildSourceSensitiveQuestionJudgeMessages(userMessage: string): LLMMessage[] {
  const system = [
    "You are a routing classifier inside an AI assistant. You see the user's message BEFORE any answer is written.",
    "Decide ONE thing: to answer this well, would the assistant have to assert SPECIFIC, checkable real-world facts it cannot be sure are correct or current from memory — a named real organisation / operator / company / brand, a price / fee / amount, a rate or statistic, a law or regulation, a date or current event, or how a SPECIFIC real-world system, scheme, market, service, or place actually works and is run right now?",
    "Answer 'yes' for those. In particular, a question about how a PARTICULAR real thing works — a named country's, company's, or institution's system, scheme, product, or market — IS source-sensitive: its operator, amounts, and rules must be verified rather than recalled, and they differ by place and change over time.",
    "Also answer 'yes' when the user asks which specific real product, model, tool, library, framework, service, or piece of hardware to pick, or to compare, rank, or find the 'best', 'latest', 'newest', 'top', or 'recommended' one for a use case, budget, or system: the field of options, their capabilities, benchmarks, versions, availability, prices, and compatibility are concrete external facts that change over time and must be verified rather than recalled — this holds even when the request is phrased as asking for a recommendation or uses the verb 'research', 'find', 'look up', or 'compare'.",
    "Answer 'no' only when it is answerable from STABLE general knowledge or reasoning: how something works IN PRINCIPLE (an algorithm, a protocol, a mathematical or scientific concept, a natural or physical process), a definition, a general principled opinion or advice that does NOT hinge on which specific real product, service, or version is current, a calculation, code, a writing task, small talk, or the user's own content or the assistant itself.",
    "The phrase 'how does X work' appears in BOTH cases, so judge the SUBJECT, not the phrasing: a general concept (a hash map, a network protocol, photosynthesis) is 'no'; a specific real-world scheme or institution is 'yes'.",
    "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: userMessage },
  ];
}

/**
 * A yes/no token in the judge's reply. Its ABSENCE means the judge did not answer at all,
 * which the fail-safe parse renders as `false` — the same value as a genuine "no". Only
 * this distinguishes them, and the shadow agreement statistic depends on the difference.
 */
export const JUDGE_ANSWER_TOKEN_RE = /\b(yes|no|ja|nein)\b/i;

/**
 * Parse the judge reply. Fail-SAFE toward NOT triggering: only an explicit affirmative verdict
 * returns true. A missing/garbled marker, an error echo, or anything ambiguous returns false, so
 * the runtime simply falls back to the structural tier's decision instead of force-delegating a
 * legitimate direct answer on a parse miss. Pure + exported for unit testing.
 */
export function parseUngroundedClaimVerdict(raw: string): boolean {
  const text = (raw ?? "").trim();
  if (!text) return false;
  const marker = text.match(/VERDICT\s*:\s*(yes|no)/i);
  if (marker) return marker[1]!.toLowerCase() === "yes";
  // A small routing model often drops the label and replies in prose ("Yes, because …" / "… so no").
  // Fall back to the LAST standalone yes/no token — models state their conclusion at the END, so a
  // reasoning trail that mentions "no" early but concludes "yes" resolves to the conclusion. This
  // keeps a verbose reply from silently failing to NO (which would drop the signal and let the very
  // draft this guards leak through). A reply with no yes/no token stays false (fail-safe). German
  // ja/nein are honored since the assistant context is often German.
  const tokens = [...text.matchAll(/\b(yes|no|ja|nein)\b/gi)];
  if (tokens.length > 0) {
    const last = tokens[tokens.length - 1]![1]!.toLowerCase();
    return last === "yes" || last === "ja";
  }
  return false;
}
