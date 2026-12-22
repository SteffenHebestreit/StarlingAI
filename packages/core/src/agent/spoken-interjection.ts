/**
 * What a person means by words the microphone picked up while the assistant was speaking or working.
 *
 * In a conversation people hum along, talk to somebody else, call a halt, correct and add. Stopping
 * for every sound makes the assistant lose its place to a cough; taking every sound for a message
 * starts work nobody asked for. One short call on the routing tier tells the three apart, reading the
 * words in whatever language they are in, with no list of words. While the assistant works a second
 * call beside it tells the wish for silence from a halt to the work.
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
 * work, stop talking and go on with it. message: anything to act on or answer.
 */
export type InterjectionKind = "backchannel" | "stop" | "quiet" | "message";
/** What the assistant was doing when it was said: working on a request, or speaking its answer. */
export type InterjectionDuring = "work" | "reply";

/** The person is waiting to see whether the assistant heard them. */
export const INTERJECTION_TIMEOUT_MS = 2_500;
/** One word, and room for the punctuation or line break a model puts around it. */
const VERDICT_MAX_TOKENS = 8;
/**
 * The judge reads up to this much, some forty seconds of speech. Nobody hums along for longer, so
 * longer words are a message without asking: judged by a part of them, a request in the rest is lost.
 */
const TEXT_CHARS = 600;
const SAYING_CHARS = 400;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Measured on the routing tier (harness lab 2026-12-22): 9 of 200 utterances written without knowledge of
 * this text judged wrongly, in seven languages. An earlier text that asked only whether the assistant
 * should be quiet or stop working got 23 of the same 200 wrong: it took "Hold on." for a message.
 */
export const INTERJECTION_SYSTEM = `A person talks with an assistant by voice. You read what the microphone picked up while the assistant was speaking or working, and decide what it was. Answer with one word.
BACKCHANNEL: it asks for nothing: a listener's sound or a remark of agreement, a yes to something the assistant has only stated, a laugh, noise, or somebody talking to someone else.
STOP: the assistant is to be quiet, to wait or to leave it, and nothing else: they have heard enough, no longer need it or have dealt with it themselves, however politely they put it.
MESSAGE: everything else: an addition, a correction, a question, a new request, also when it begins with a yes, a no or a stop and goes on with what is to be different. Any yes or no to a question the assistant has just asked is an answer, a hummed one too: MESSAGE.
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

export interface Interjection {
  text: string;
  during: InterjectionDuring;
  /** What the assistant was saying or had just said, when it was speaking. */
  saying?: string;
  /** What the person had said a moment before: these words may be the rest of it. */
  before?: string;
  sessionId?: string;
  /** The caller's hang-up. */
  signal?: AbortSignal;
}

/** The judged words and what they were said over. Of the assistant's words the end counts: it may be a question. */
export function interjectionUser({ text, during, saying, before }: Pick<Interjection, "text" | "during" | "saying" | "before">): string {
  const spoken = saying && oneLine(saying).slice(-SAYING_CHARS);
  const earlier = before && oneLine(before).slice(-SAYING_CHARS);
  return [
    during === "work" ? "The assistant was working on their request, not speaking." : "The assistant was speaking its answer.",
    ...(spoken ? [`The assistant's last words: ${JSON.stringify(spoken)}`] : []),
    ...(earlier ? [`A moment before, the person had said: ${JSON.stringify(earlier)}`] : []),
    `Picked up: ${JSON.stringify(oneLine(text))}`,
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
  if (oneLine(interjection.text).length > TEXT_CHARS) return "message";
  const ask = async <Kind extends string>(system: string, kinds: readonly Kind[]): Promise<Kind | undefined> => {
    try {
      const response = await runWithCallAttribution(
        { callSite: "routing_tier", agentName: "spoken_interjection", ...(sessionId ? { sessionId } : {}) },
        () => within(INTERJECTION_TIMEOUT_MS, signal, (callSignal) => provider().complete(
          [{ role: "system", content: system }, { role: "user", content: interjectionUser(interjection) }],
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
  const [kind, about] = await Promise.all([
    ask(INTERJECTION_SYSTEM, ["backchannel", "stop", "message"]),
    interjection.during === "work" ? ask(TALKING_SYSTEM, ["talk", "work"]) : undefined,
  ]);
  return about === "talk" ? "quiet" : kind ?? "message";
}
