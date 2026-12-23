/**
 * A draft that repeats an earlier answer almost word for word is one of two things: the text the person
 * asked for again ("send me that again, with a line on how to post it"), or an old answer given out as if
 * the new request had been carried out ("now build me the learning platform", audit c97a9907). The words of
 * a request do not settle it: a list of verbs and nouns knew "erstelle mir die Webapp", but not "baue mir
 * die Lernplattform" or "ja, leg sie an". So where that list does not say that something is to be built, the
 * routing tier is asked. Only a draft that does repeat an answer gets here, so the call is rare.
 */
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { parseUngroundedClaimVerdict } from "./ungrounded-claim-judge.js";

const MESSAGE_CHARS = 1_500;
const ANSWER_CHARS = 2_000;

/** Measured on the deployed model (2026-12-23): all of 16 requests for the text again were found, and of 20
 *  for something else only "go ahead" and "weiter" were unsure, at 0.3 and 0.4. */
export const REPEAT_WANTED_SYSTEM = [
  "An AI assistant is about to answer a message with a text it has already sent earlier in the conversation, almost word for word. You see the person's message and that text.",
  "Decide ONE thing: does the message ask for this text itself: to see, hear or get it again, also in another form, shortened, translated or with an addition?",
  "Answer 'yes' if so. Answer 'no' when the message asks for something to be DONE or MADE that the text only describes, proposes or prepares: to build, create, save, schedule, send off, order, change or continue something, to look something up or check whether it is right or current; when it agrees to a proposal or tells the assistant to go on; or when it asks about something else.",
  "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
].join("\n");

export function buildRepeatWantedMessages(message: string, answer: string): LLMMessage[] {
  return [
    { role: "system", content: REPEAT_WANTED_SYSTEM },
    { role: "user", content: `Message:\n${message.slice(0, MESSAGE_CHARS)}\n\nText the assistant sent earlier:\n${answer.slice(0, ANSWER_CHARS)}` },
  ];
}

/** Whether the person asked for the text the draft repeats. No answer counts as no: the copy is not sent. */
export async function repeatWasAskedFor(
  provider: ChatProvider | null | undefined,
  message: string,
  draft: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!provider) return false;
  try {
    const { content } = await runWithCallAttribution({ callSite: "routing_tier", agentName: "repeated_answer_judge" }, () =>
      provider.complete(buildRepeatWantedMessages(message, draft), [], signal));
    return parseUngroundedClaimVerdict(content ?? "");
  } catch {
    return false;
  }
}
