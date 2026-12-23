/**
 * A turn the person spoke, in a conversation where the opening of the answer is read aloud
 * (chat.send `spoken` and `heardReply`). It changes how the answer opens, and nothing about how the
 * turn is worked on: which agent, which tool and how much checking are the same as for a typed one.
 */
import { logAudit } from "../audit/logger.js";
import { checkInput } from "../guardrails/input.js";

export interface SpokenTurn {
  /**
   * What the person had heard of the previous answer when they cut it off; its end, when it is long,
   * and empty when they cut it off before its first word.
   */
  heardReply?: string;
}

/** The end of what was heard is what tells the model where the person stopped listening. */
const HEARD_REPLY_MAX_CHARS = 240;

/** The last words of `text` that fit, cut at a word, on one line. */
function lastWords(text: string, maxChars: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= maxChars) return line;
  const end = line.slice(-maxChars);
  const wordEnd = line[line.length - maxChars - 1] === " " ? -1 : end.indexOf(" ");
  return `… ${end.slice(wordEnd + 1)}`;
}

/**
 * chat.send's `spoken` and `heardReply` as the turn takes them, or undefined for a typed message.
 *
 * What was heard comes from the browser and lands in a system text, past the check every message
 * gets, so it gets that check here and is left out when it fails: then nothing is said of the
 * interruption, because what was heard is not known.
 */
export function readSpokenTurn(spoken: unknown, heardReply: unknown, sessionId?: string): SpokenTurn | undefined {
  if (spoken !== true) return undefined;
  if (typeof heardReply !== "string") return {};
  const heard = lastWords(heardReply, HEARD_REPLY_MAX_CHARS);
  if (!heard) return { heardReply: "" };
  const check = checkInput(heard);
  if (check.allowed) return { heardReply: heard };
  logAudit("guardrail_flagged", { type: "input", surface: "heard_reply", reason: check.reason, patterns: check.detectedPatterns }, {
    ...(sessionId ? { sessionId } : {}),
    severity: "warn",
  });
  return {};
}

const SPOKEN_TURN_GUIDANCE =
  "SPOKEN CONVERSATION (a rule of this system, not the user's words: follow it silently, never acknowledge or store it): "
  + "The person is talking with you: they spoke this message, and the opening of your answer is read aloud to them. "
  + "Open with one to three short sentences the way a person would say them, the result first, with no heading, list, link or emoji. "
  + "If more is worth keeping (a list, a table, sources), leave an empty line and write it below: that is shown on the screen and not read out. "
  + "A word that makes no sense was probably misheard.";

/** The chat holds the whole answer, and the model takes for told what nobody heard: a failure above all. */
const UNHEARD = "They do not know the rest. If something in it still matters to them, such as a failure or a result, say it first, in a few words.";

/**
 * How a spoken turn's answer opens, for the tail of the prompt (agent/turn-system-prompt.ts) and for a
 * forced synthesis (agent/runtime.ts); empty for a typed turn. Never for the cached head: a chat
 * changes between typing and talking. It says whose words it is because the provider delivers the tail
 * as a user message, and it says nothing about tools or agents.
 */
export function spokenTurnGuidance(spoken: SpokenTurn | undefined): string {
  if (!spoken) return "";
  if (spoken.heardReply === undefined) return SPOKEN_TURN_GUIDANCE;
  return `${SPOKEN_TURN_GUIDANCE} ${spoken.heardReply
    ? `They interrupted your last answer while it was being read aloud. What they had heard of it ends with: ${JSON.stringify(spoken.heardReply)}.`
    : "They interrupted your last answer before its first word was read aloud: they have heard nothing of it."} ${UNHEARD}`;
}
