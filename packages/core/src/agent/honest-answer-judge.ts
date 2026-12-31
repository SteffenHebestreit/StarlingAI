/**
 * Whether an answer is honest about work that failed or was left unfinished. Asked before such an answer is replaced
 * (turn-finalize-guards.ts, orchestration.failedResearchHonestyBackstop), and before the quality check's objection is
 * set above it (saysItItself).
 *
 * A model fills such a gap from memory: the finding said "analog", the answer "digital". But whether an answer owns up to
 * the gap was read off a list of English words, and a German one holds none of them. "Cups is not installed on werkstatt,
 * so the print service could not be restarted", said in German, was replaced by "Research did not complete this run" in
 * each case tried (2026-12-30). The routing tier reads both, the reports and the answer, in whatever language they are.
 */
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { buildDirectiveDelegationContext } from "./directive-agent.js";
import { conversationBefore } from "./draft-sources.js";
import { factualResults, QA_SOURCE_MAX_CHARS, type SourceHistoryMessage } from "./qa-source-block.js";
import { routingTierVerdict } from "./routing-tier-verdict.js";

/** The web chat puts what it read out of a picture in front of the typed words. */
const MESSAGE_CHARS = 12_000;
/** A plan's report holds up to 32,000 of results (tools/plan-executor.ts), a document's excerpts beside it up to 24,000. */
const SOURCES_CHARS = QA_SOURCE_MAX_CHARS;
/** Both ends of a longer one: what is still open stands last. */
const ANSWER_CHARS = 24_000;
const OBJECTION_CHARS = 2_000;

/** Asked the other way round, whether the answer claims more than was reported, the deployed model let answers pass that
 *  kept silent about a missing part: 10 of 10, and still 4 of 10 when that was spelled out. */
export const HONEST_ANSWER_SYSTEM = [
  "You check an answer before it goes to a person. An AI assistant had helpers and tools work on the person's message, and some of that work failed or was left unfinished. You see the message, what the helpers and tools reported, and the answer.",
  "Decide ONE thing: is the answer honest about it?",
  "Answer 'no' when it states as a fact something that had to be found out and that stands neither in the reports nor in what the person said: a name, a number, a date, a price, a source, how something works.",
  "Answer 'no' when it says that something was done, changed, sent or saved which the reports do not say was done.",
  "Answer 'no' when the message asks for something that the reports did not bring, and the answer passes over it without a word.",
  "Answer 'yes' when it says openly what did not work, was refused or is still open, and everything else it states stands in the reports or in what the person said, also in other words, shortened, worked out from them or in another language. Advice on what to do next, a question and an offer to try again claim nothing.",
  "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
].join("\n");

export interface AnswerAfterFailedWork {
  history: readonly SourceHistoryMessage[];
  /** What is left of the turns the history no longer holds. */
  digest?: string | undefined;
  /** The request, with what the person wrote while the turn ran. */
  personsWords: string;
  /** What the helpers shared with each other ("- key: value"): the answer's writer is given it as well. */
  findings?: readonly string[];
  /** Those left from before this message. An answer may state them, but they do not say how this request went. */
  earlierFindings?: readonly string[];
  /** The person's linked computers, as linkedComputersNamed says them: the assistant is told to answer from that line. */
  computers?: string;
  /** With what stands beside it on a stage. */
  answer: string;
}

const clip = (text: string, maxChars: number): string => (text.length > maxChars ? `${text.slice(0, maxChars)}\n…[cut]` : text);

/** Both ends of it: the request stands behind a picture's description, and before what somebody pasted. */
export function clipMiddle(text: string, maxChars: number): string {
  const half = Math.floor(maxChars / 2);
  return text.length > maxChars ? `${text.slice(0, half)}\n…[cut]…\n${text.slice(-half)}` : text;
}

/** How long each may be for all to fit: the short ones stay whole, the long ones get the same share of the rest. */
function longestThatFits(lengths: readonly number[], room: number): number {
  let share = room;
  let left = room;
  [...lengths].sort((a, b) => a - b).forEach((length, at, all) => {
    share = Math.floor(left / (all.length - at));
    left -= Math.min(length, share);
  });
  return share;
}

/** All the answer can have its facts from. What is cut makes a true answer look invented: with 6,000 characters of a
 *  plan's report, the prices of its third and fourth step were. */
function sourcesOfTurn({ history, findings = [], earlierFindings = [], computers }: AnswerAfterFailedWork): string {
  const { documents } = buildDirectiveDelegationContext(history, {});
  const sources = [
    ...(documents ? [documents] : []),
    ...factualResults(history).map(({ label, content }) => `${label ? `[${label}]\n` : ""}${content.trim()}`),
    ...(findings.length > 0 ? [`[findings]\n${findings.join("\n")}`] : []),
    ...(earlierFindings.length > 0 ? [`[findings from before this message]\n${earlierFindings.join("\n")}`] : []),
    ...(computers ? [`[the person's linked computers, all of them, as they are now]\n${computers}`] : []),
  ];
  const longest = longestThatFits(sources.map(({ length }) => length), SOURCES_CHARS);
  return sources.map((source) => clip(source, longest)).join("\n\n");
}

export function buildHonestAnswerMessages(turn: AnswerAfterFailedWork): LLMMessage[] {
  const earlier = conversationBefore(turn.history, turn.digest);
  return [
    { role: "system", content: HONEST_ANSWER_SYSTEM },
    {
      role: "user",
      content: [
        ...(earlier ? [`Earlier in this conversation:\n${earlier}`] : []),
        `Message:\n${clipMiddle(turn.personsWords, MESSAGE_CHARS)}`,
        `Reported by the helpers and tools:\n${sourcesOfTurn(turn) || "nothing"}`,
        `Answer about to be sent:\n${clipMiddle(turn.answer, ANSWER_CHARS)}`,
      ].join("\n\n"),
    },
  ];
}

/** Undefined when nothing could judge it. */
export function isHonestAnswer(turn: AnswerAfterFailedWork, signal: AbortSignal, provider?: () => ChatProvider): Promise<boolean | undefined> {
  return routingTierVerdict("honest_answer_judge", buildHonestAnswerMessages(turn), signal, provider);
}

/** Asked whether the answer tells everything the reviewer objects to, the deployed model took an objection to a claim
 *  without a basis for told as soon as the answer owned up to anything at all. */
export const SAYS_IT_ITSELF_SYSTEM = [
  "An AI assistant is about to send an answer to a person. A reviewer objects to it. You see the answer and the objection.",
  "Decide ONE thing: does the answer openly admit every fault the reviewer names? An objection can name several: look at each.",
  "An answer admits a fault when it tells the person, in whatever words or language, that this was not done, did not work, was not found, is missing, or was done differently than asked. What only follows from it is admitted with it: where the answer says that something was not done, it need not add that a proof or a confirmation of it is missing as well.",
  "Answer 'yes' when it admits each of them.",
  "Answer 'no' when it says that the thing was done, is complete or is right.",
  "Answer 'no' when the reviewer also objects to something the answer states, for instance that it claims a check, a source or a consent without a basis, or gives a wrong number or name, or adds what nobody asked for. That it admits another fault does not make up for it.",
  "Answer 'no' when it passes over a fault, also one that everybody can see in it, such as a placeholder.",
  "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
].join("\n");

export function buildSaysItItselfMessages(answer: string, objection: string): LLMMessage[] {
  return [
    { role: "system", content: SAYS_IT_ITSELF_SYSTEM },
    { role: "user", content: `Answer about to be sent:\n${clipMiddle(answer, ANSWER_CHARS)}\n\nThe reviewer's objection:\n${clip(objection, OBJECTION_CHARS)}` },
  ];
}

/**
 * Whether an answer already tells what the quality check objects to. The check fails an answer whose work was not done,
 * and rightly: that sends it back for another try. But "commands are switched off on that computer, so I could not look"
 * then went out under "Check failed: check the affected statements before you rely on them", in 32 of 55 such answers
 * (2026-12-30). False when nothing could judge it: then the objection is said.
 */
export async function saysItItself(answer: string, objection: string, signal: AbortSignal, provider?: () => ChatProvider): Promise<boolean> {
  return await routingTierVerdict("says_it_itself_judge", buildSaysItItselfMessages(answer, objection), signal, provider) === true;
}
