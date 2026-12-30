/**
 * What a person means by words the microphone picked up while the assistant was speaking or working.
 *
 * In a conversation people hum along, talk to somebody else, call a halt, correct and add. Stopping
 * for every sound makes the assistant lose its place to a cough; taking every sound for a message
 * starts work nobody asked for. One short call on the routing tier tells the three apart, reading the
 * words in whatever language they are in, with no list of words. While the assistant works a second
 * call beside it tells the wish for silence from a halt to the work, and while an approval is waited for
 * two more tell whether they answer it and how much a no calls off.
 *
 * A wake word may have been anything: a television, a name in a conversation. The first words after one are
 * judged as well, by a single question: whether they were said to the assistant at all.
 *
 * Whatever is unsure, slow, failed or unreadable is a message: a hum taken for a message costs a
 * moment, a correction taken for a hum is lost.
 */
import { childLogger } from "../logger.js";
import type { ChatProvider } from "../providers/index.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { resolveRoutingTierProvider } from "./routing-tier-provider.js";

const log = childLogger("agent:spoken-interjection");

/**
 * backchannel: it asks for nothing. stop: over an answer be quiet, over work stop working. quiet: over
 * work, stop talking and go on with it. message: anything to act on or answer. Only with an approval
 * asked for: approve and refuse, a clear yes or no to it, change, not like this but as they say, and
 * cancel, everything is to end and not only this. A stop is then a wait or a wish for silence.
 */
export type InterjectionKind = "backchannel" | "stop" | "quiet" | "message" | "approve" | "refuse" | "change" | "cancel";
/** What the assistant was doing when it was said: working on a request, speaking its answer, or it had just been called by its wake word. */
export type InterjectionDuring = "work" | "reply" | "call";

/** The person is waiting to see whether the assistant heard them. */
export const INTERJECTION_TIMEOUT_MS = 2_500;
/** One word, and room for the punctuation or line break a model puts around it. */
const VERDICT_MAX_TOKENS = 8;
/**
 * The judge reads up to this much, some forty seconds of speech. Nobody hums along for longer, so
 * longer words are a message without asking: judged by a part of them, a request in the rest is lost.
 * After a wake word it is the other way round: a television talks for longer than that, and the beginning tells.
 */
const TEXT_CHARS = 600;
const SAYING_CHARS = 400;
const REQUEST_CHARS = 600;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const WHAT_IT_WAS = `A person talks with an assistant by voice. You read what the microphone picked up while the assistant was speaking or working, and decide what it was. Answer with one word.
BACKCHANNEL: it asks for nothing: a listener's sound or a remark of agreement, a yes to something the assistant has only stated, a laugh, noise, or somebody talking to someone else.
STOP: the assistant is to be quiet, to wait or to leave it, and nothing else: they have heard enough, no longer need it or have dealt with it themselves, however politely they put it.
MESSAGE: everything else: an addition, a correction, a question, a new request, also when it begins with a yes, a no or a stop and goes on with what is to be different. Any yes or no to a question the assistant has just asked is an answer, a hummed one too: MESSAGE.`;

/**
 * The question about words said over an answer.
 *
 * Measured on the routing tier (harness lab 2026-12-22): 9 of 200 utterances written without knowledge of
 * this text judged wrongly, in seven languages. An earlier text that asked only whether the assistant
 * should be quiet or stop working got 23 of the same 200 wrong: it took "Hold on." for a message.
 */
export const INTERJECTION_SYSTEM = `${WHAT_IT_WAS}
Unsure: MESSAGE.`;

/**
 * The same about words said over work, which may call off one part of it: "leave the hotel" is no halt.
 * The judge can only know that with the request beside it (interjectionUser).
 *
 * Measured 2026-12-23 on 100 utterances written without knowledge of this text, in seven languages: 2
 * judged wrongly, and 1 of 30 such changes taken for a halt. By the question above, without the request,
 * it was 14, and 8 of the 30.
 */
export const WORK_INTERJECTION_SYSTEM = `${WHAT_IT_WAS}
When they name one thing of several they had asked for, and that one is to be left out, is no longer needed or is dealt with, the others are still wanted: MESSAGE, not STOP.
Unsure: MESSAGE.`;

/**
 * The second question about words said over work, asked beside the first: "Be quiet and go on" is a halt,
 * a message or a remark to the first, and must neither call off the work nor be handed to it. Unsure is
 * the work: only what is clearly about the talking alone is kept from it.
 *
 * Measured with it: 50 of 60 such wishes in seven languages recognised, and 1 of 171 others taken for one.
 * Without naming "speak up again only when it is done" it recognised 15 of the 60.
 */
export const TALKING_SYSTEM = `A person gave an assistant a task by voice. It is still working on it and now and then says aloud how far it is. The person has just said something. Decide what it is about. Answer with one word.
TALK: only the assistant's voice: it is to be silent or to say less, for whatever reason, or to speak up again only when it is done. The work itself goes on.
WORK: anything else: the work is to stop, to wait or to change, is no longer needed, or they add something, ask something, agree, or talk to someone else.
Unsure: WORK.`;

/**
 * The third question, while an approval is waited for: whether they answer it. Unsure is no answer, and
 * the approval stays open. Which approvals a yes may give is not decided here (guardrails/spoken-approval.ts).
 *
 * Measured on 320 sentences in seven languages, the last 120 of them after the wording was settled: none
 * of 242 others was taken for a yes, 76 of 78 yeses were recognised, 67 of 68 refusals and all 74 wishes
 * for something else. A question about it or talk to somebody else left it open in 94 of 100.
 *
 * It names the buttons (packages/web composables/chatText.ts, approve and deny), for people say what they
 * read there: without it "please approve" and "Bitte freigeben" were no answer in any of six cases, with
 * it the bare words and the polite ones were taken for what they are in 137 of 140. 260 of the sentences
 * above were asked again with it: still no false yes, and 61 of 64 yeses. Wordings that let any word of
 * permission through instead also took "copy" and "read it out" for a yes.
 */
export const APPROVAL_SYSTEM = `An assistant has asked a person for permission to do something and waits for the answer. You read what the microphone picked up since. Decide what it means for that permission. Answer with one word. The same question stands on the screen with two buttons, "Approve" or "Freigeben" for APPROVE and "Deny" or "Ablehnen" for REFUSE; who says the word on one of them, also with a please, presses it.
APPROVE: a clear yes to exactly this, as it was asked, and nothing else: it is to go ahead.
REFUSE: a clear no or a halt to it, and nothing else.
CHANGE: they say what is to be different about it: another time, other words, someone else, less or more of it, or a condition for it, also when it begins with a yes, an okay or a no.
OTHER: everything else: any question, also one about what was asked; a doubt that names nothing to change, thinking aloud, wait a moment, a bare hum, thanks, words to somebody else in the room, a request about something else, or words that only repeat what the assistant asked.
Unsure: OTHER.`;

/**
 * The fourth, beside it: a halt to an approval is a no to it, and the work goes on without that step.
 * Only one that speaks of the whole ends the work.
 *
 * Measured 2026-12-23 in seven languages: 31 of 32 halts to everything recognised, and 8 of 78 other
 * refusals taken for one, most of them "forget it" to something on the screen.
 */
export const SCOPE_SYSTEM = `An assistant is working on a task for a person and has asked for permission for one step of it. The person refuses. Decide how much they call off. Answer with one word.
ALL: the whole task with everything in it: they say so in words like all of it, everything, the entire job, or that the assistant is to give up on it completely.
STEP: only what was asked. A bare no, stop, cancel or leave it is this, and so is any no that does not speak of the whole.
Unsure: STEP.`;

/**
 * The question about the first words after a wake word. Unsure is the assistant: a request that is lost is
 * worse than an answer nobody asked for.
 *
 * Measured 2026-12-30 on 357 sentences in eight languages, the last 113 of them after the wording was
 * settled: 6 of 191 that were for the assistant were taken for words to others, and 18 of 166 the other way
 * round, most of them questions somebody at home could have asked either ("Kommst du zum Essen?"). A text
 * that named what is for the assistant first, and others by what is left, lost twice as many requests; one
 * that did not name the halt and the correction lost "Vergiss es" and "Arrête".
 */
export const CALL_SYSTEM = `A voice assistant in a room wakes up when it hears its wake word. The wake word can also be misheard: in a television programme, a telephone call, or while people talk to each other. You read what the microphone picked up right after it. Decide who it was said to. Answer with one word.
OTHERS: it is clearly meant for a person or an audience: people talking to each other or on the telephone, a presenter, the news, a film, a match, an advertisement, a speech, a story.
ASSISTANT: everything else: whatever an assistant could answer or carry out, also a bare question, a greeting, a halt, a correction, a remark or an answer to it, however short or unfinished.
Unsure: ASSISTANT.`;

export interface Interjection {
  text: string;
  during: InterjectionDuring;
  /** What the assistant was saying or had just said, when it was speaking. After a call: its wake word. */
  saying?: string;
  /** What the person had said a moment before: these words may be the rest of it. */
  before?: string;
  /** What the assistant is working on, in the person's words. */
  request?: string;
  /** What the assistant asked permission for, as it read it out; empty when it stands on the screen only. After a call: whatever it had asked them. */
  approval?: string;
  sessionId?: string;
  /** The caller's hang-up. */
  signal?: AbortSignal;
}

/** What is too long loses its middle: what was added by voice since stands at the end, and it is what is taken back. */
const bothEnds = (request: string): string => (
  request.length <= REQUEST_CHARS ? request : `${request.slice(0, REQUEST_CHARS / 2)} … ${request.slice(-REQUEST_CHARS / 2)}`
);

/** The judged words and what they were said over. Of the assistant's words the end counts: it may be a question. */
export function interjectionUser({ text, during, saying, before, request }: Pick<Interjection, "text" | "during" | "saying" | "before" | "request">): string {
  const spoken = saying && oneLine(saying).slice(-SAYING_CHARS);
  const earlier = before && oneLine(before).slice(-SAYING_CHARS);
  const asked = during === "work" && request ? bothEnds(oneLine(request)) : "";
  return [
    during === "work" ? "The assistant was working on their request, not speaking." : "The assistant was speaking its answer.",
    ...(asked ? [`Their request: ${JSON.stringify(asked)}`] : []),
    ...(spoken ? [`The assistant's last words: ${JSON.stringify(spoken)}`] : []),
    ...(earlier ? [`A moment before, the person had said: ${JSON.stringify(earlier)}`] : []),
    `Picked up: ${JSON.stringify(oneLine(text))}`,
  ].join("\n");
}

/** The same for the question whether they answer an approval. */
export function approvalUser({ text, approval, before }: Pick<Interjection, "text" | "approval" | "before">): string {
  const asked = oneLine(approval ?? "").slice(0, REQUEST_CHARS);
  const earlier = before && oneLine(before).slice(-SAYING_CHARS);
  return [
    asked ? `The assistant asked: ${JSON.stringify(asked)}` : "The assistant did not ask aloud; its question and the two buttons are on the screen in front of the person.",
    ...(earlier ? [`A moment before, the person had said: ${JSON.stringify(earlier)}`] : []),
    `Picked up: ${JSON.stringify(oneLine(text))}`,
  ].join("\n");
}

/** The first words after a wake word, which is often among them. */
export function callUser({ text, saying, approval }: Pick<Interjection, "text" | "saying" | "approval">): string {
  const asked = oneLine(approval ?? "").slice(0, REQUEST_CHARS);
  return [
    ...(saying ? [`The wake word: ${JSON.stringify(oneLine(saying).slice(0, SAYING_CHARS))}`] : []),
    ...(approval === undefined ? [] : [asked ? `The assistant was waiting for an answer to: ${JSON.stringify(asked)}` : 'The assistant was waiting for an answer to a question on the screen, with the buttons "Approve" or "Freigeben" and "Deny" or "Ablehnen".']),
    `Picked up: ${JSON.stringify(oneLine(text).slice(0, TEXT_CHARS))}`,
  ].join("\n");
}

/** The one of `kinds` the model's answer names; undefined when it names none, or more than one. */
export function parseVerdict<Kind extends string>(content: string | null | undefined, kinds: readonly Kind[]): Kind | undefined {
  const words = new Set((content ?? "").toLowerCase().match(/\p{L}+/gu) ?? []);
  const named = kinds.filter((kind) => words.has(kind));
  return named.length === 1 ? named[0] : undefined;
}

/** What `call` answers, given up after `ms` or at the caller's hang-up, whether or not the provider notices the abort. */
async function within<T>(ms: number, signal: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const combined = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
  const timer = setTimeout(() => limit.abort(), ms);
  let giveUp = () => {};
  try {
    return await Promise.race([
      call(combined),
      new Promise<never>((_, reject) => {
        giveUp = () => reject(new Error(signal?.aborted ? "the caller hung up" : `no answer within ${ms} ms`));
        if (combined.aborted) giveUp();
        else combined.addEventListener("abort", giveUp);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // A combined signal with a listener is kept in memory for good.
    combined.removeEventListener("abort", giveUp);
  }
}

/** What the person meant. Never throws. */
export async function classifyInterjection(
  interjection: Interjection,
  provider: () => ChatProvider = resolveRoutingTierProvider,
): Promise<InterjectionKind> {
  const { sessionId, signal } = interjection;
  if (interjection.during !== "call" && oneLine(interjection.text).length > TEXT_CHARS) return "message";
  const ask = async <Kind extends string>(system: string, kinds: readonly Kind[], user = interjectionUser(interjection)): Promise<Kind | undefined> => {
    try {
      const response = await runWithCallAttribution(
        { callSite: "routing_tier", agentName: "spoken_interjection", ...(sessionId ? { sessionId } : {}) },
        () => within(INTERJECTION_TIMEOUT_MS, signal, (callSignal) => provider().complete(
          [{ role: "system", content: system }, { role: "user", content: user }],
          [],
          callSignal,
          { maxTokens: VERDICT_MAX_TOKENS, temperature: 0, controls: { enableThinking: false, reasoningEffort: "none" } },
        )),
      );
      return parseVerdict(response.content, kinds);
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err), sessionId }, "Spoken interjection not judged");
      return undefined;
    }
  };
  if (interjection.during === "call") return await ask(CALL_SYSTEM, ["assistant", "others"], callUser(interjection)) === "others" ? "backchannel" : "message";
  const [kind, about, answer, scope] = await Promise.all([
    ask(interjection.during === "work" ? WORK_INTERJECTION_SYSTEM : INTERJECTION_SYSTEM, ["backchannel", "stop", "message"]),
    interjection.during === "work" ? ask(TALKING_SYSTEM, ["talk", "work"]) : undefined,
    interjection.approval !== undefined ? ask(APPROVAL_SYSTEM, ["approve", "refuse", "change", "other"], approvalUser(interjection)) : undefined,
    interjection.approval !== undefined ? ask(SCOPE_SYSTEM, ["all", "step"], approvalUser(interjection)) : undefined,
  ]);
  // A halt that speaks of the whole ends the work, also when the approval's question failed. Not when it
  // heard a yes, or no answer: "wait a moment" is a stop to the first question, too.
  if (kind === "stop" && scope === "all" && answer !== "approve" && answer !== "other") return "cancel";
  if (answer && answer !== "other") return answer;
  // What asks for nothing asks for no silence either: "mhm" was taken for that wish now and then.
  return about === "talk" && kind !== "backchannel" ? "quiet" : kind ?? "message";
}
