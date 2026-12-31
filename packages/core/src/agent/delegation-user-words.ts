/**
 * The user's own words, carried to a delegated specialist next to the orchestrator's task.
 *
 * A specialist starts from `task` and `context`, and both are the orchestrator's paraphrase. When
 * the paraphrase leaves out an explicit constraint, nothing downstream can recover it: in session
 * f4ebf47b the user wrote "nicht den fast-tier", the delegated task said nothing about the tier,
 * and image_creator rendered on the fast tier again. The specialist's own tool guidance ("choose
 * 'quality' ONLY when the user explicitly asked") depends on words it could not see.
 *
 * So the words a person actually typed this turn ride along, bounded and never translated, and
 * stay OUT of `task`: routing, the reuse signature, the language normalizer and the audit preview
 * all key on `task`, and none of them should change because of this.
 */
import { defangFramingMarkers } from "../guardrails/framing-markers.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { SPECIALIST_REPLY_LANGUAGE_INSTRUCTION } from "./reply-language.js";
import type { HandedOn } from "./stage.js";
import { currentTurnStartIndex, midTurnUserMessages, type TurnBoundaryMessage } from "./turn-boundary.js";

/** What the user typed this turn: the message that opened it, then anything added while it ran. */
export interface TurnUserWords {
  opening: string;
  midTurn: string[];
  /** What the person gave besides them, for the figures of an answer to be worked out from
   *  (calculation-recheck.ts): what they wrote before this turn and the calculator returned to it, and the
   *  documents of this message. */
  given?: () => { earlier: string; documents: string | undefined };
}

/** What the person added while the turn ran. Not their answers to ask_user: the question stands with them, and so may
 *  a choice they clicked, and both are the assistant's wording. */
export const addedByPerson = (words: TurnUserWords | undefined): string[] =>
  (words?.midTurn ?? []).filter((entry) => !entry.startsWith('(asked "'));

/** Everything the person typed this turn. An answer to ask_user stands without its question, whose words and numbers
 *  are the assistant's. */
export const typedByPerson = (words: TurnUserWords | undefined): string =>
  [words?.opening ?? "", ...(words?.midTurn ?? []).map((entry) => entry.replace(/^\(asked "[\s\S]*"\) /, ""))].join("\n");

/** Long pastes keep their head and tail; the middle is the part least likely to hold the ask. */
const OPENING_MAX_CHARS = 1_200;
const MID_TURN_MAX_CHARS = 400;
/** Only the latest additions: an older one has usually been superseded by a newer one. */
const MID_TURN_MAX_ENTRIES = 3;

// Deliberately NOT "Original user request:". runtime-utils.ts reads that phrase as a delegation
// task echoed back into an answer, and this block is a different thing.
const LABEL = "[USER'S OWN WORDS — this turn, verbatim, untranslated]";
/**
 * A value the user chose is a constraint a refusal does not hand to the worker. In E2E
 * core-ix-browser-order-form-express-refused the page refused the express shipping the user chose;
 * the browser agent picked standard itself, submitted again and reported the reference it got. In
 * both blocks, because a task that already quotes the user's words gets only the second.
 *
 * A fallback the user named for that case ("Express, sonst Standard") is the user's choice too, and
 * filling a missed field or re-entering the same value in the format asked for substitutes nothing
 * (the browser_agent prompt's own exception), so neither is blocked.
 */
export const REFUSED_CHOICE_RULE =
  "If something refuses a value the user chose, use the alternative the user named for that case if they named one; "
  + "otherwise report the refusal and leave the choice to the user — never substitute one of your own (filling a missed "
  + "field or re-entering the same value in the required format is fine).";
// The language sentence is here because this block is the only place a specialist sees what the
// user actually wrote. Its task is the orchestrator's paraphrase and is often English, and a
// specialist that mirrored its task delivered an English page to a German speaker.
const GUIDANCE =
  "The task above is the orchestrator's summary. Your assignment is still the task; use these words to honour any "
  + "explicit instruction or constraint the user stated that applies to your part (e.g. a model, quality tier, format, "
  + "language, a value they chose, something to avoid). Where the summary and the user's words disagree on such a "
  + `constraint, follow the user's words. ${REFUSED_CHOICE_RULE} ${SPECIALIST_REPLY_LANGUAGE_INSTRUCTION} `
  + "Do not repeat this block.";
/** When the task already quotes the user's words, only the refused-choice rule and the language instruction are still missing. */
const LANGUAGE_ONLY_LABEL = "[REPLY LANGUAGE]";
const LANGUAGE_ONLY_GUIDANCE =
  `The user's own words are quoted in the task or context above. ${REFUSED_CHOICE_RULE} ${SPECIALIST_REPLY_LANGUAGE_INSTRUCTION}`;

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.round((maxChars * 2) / 3);
  const tail = maxChars - head;
  return `${text.slice(0, head)}…(${text.length - head - tail} chars omitted)…${text.slice(text.length - tail)}`;
}

function normalizeForContainment(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * The line the web chat (and the E2E runner, which sends what it sends) puts first in the bubble
 * text of a message with attachments: "📎 " and the file names. It is in no message.
 */
const ATTACHMENT_LINE = /^📎[^\n]*(?:\n|$)/u;

/**
 * The words specialists are told the user typed, from a chat entry point that received the typed
 * text separately from the message (the web chat's displayContent). That field is supplied by the
 * client and the input guardrail and moderation run on the message alone, so the typed text is
 * trusted only when the checked message contains it; otherwise the checked message is used.
 *
 * With attachments the bubble text starts with the attachment line, and the message carries each
 * picture's analysis ahead of the typed text instead. Read as a whole the bubble text was in no
 * message, so the whole message, the analysis a vision model wrote included, was taken for the
 * user's words: a specialist told to write in the language of the user's own words read an English
 * description as what a German speaker wrote. The words are what follows that line, and none when
 * nothing follows it.
 *
 * `withoutFlags` takes the entry point's inline flags (--auto, --effort, …) out of the typed text,
 * as they were taken out of the message. It runs on the text after the attachment line: run on the
 * whole bubble text, a flag typed first took the line break in front of it, the typed words joined
 * the attachment line, and the turn got no words of the person's at all.
 */
export function typedUserWords(
  checkedMessage: string,
  typed: string | undefined,
  withoutFlags: (text: string) => string = (text) => text,
): string {
  const text = typed?.trim() ?? "";
  if (!text) return checkedMessage;
  const attachmentLine = ATTACHMENT_LINE.exec(text)?.[0];
  if (!attachmentLine) {
    const words = withoutFlags(text).trim();
    return words && checkedMessage.includes(words) ? words : checkedMessage;
  }
  const afterAttachments = withoutFlags(text.slice(attachmentLine.length)).trim();
  return checkedMessage.includes(afterAttachments) ? afterAttachments : checkedMessage;
}

/** The most of the person's earlier words another prompt is shown: room for two long messages. */
const EARLIER_MAX_CHARS = 2_500;

/**
 * What the person wrote in this conversation before the turn now running, for another prompt to
 * quote: one line per message, oldest first, bounded and defanged as in userWordsLines. The newest
 * come first when there is not room for all; a long one that does not fit leaves it to the others.
 *
 * A stored user message can hold more than their words: a picture's analysis in front of them, the
 * wrapper around a mid-turn message, a /run scene's template in place of the typed command. The web
 * chat stores the bubble text beside the message (displayContent), so what was typed is read from
 * there and, as in typedUserWords, taken only when the checked message contains it. A message
 * without bubble text (a channel's) is taken whole.
 */
export function earlierUserWords(
  history: readonly (TurnBoundaryMessage & { content?: unknown })[],
  withoutFlags: (text: string) => string = (text) => text,
): string[] {
  const lines: string[] = [];
  let room = EARLIER_MAX_CHARS;
  for (const message of history.slice(0, Math.max(0, currentTurnStartIndex(history))).reverse()) {
    const texts = midTurnUserMessages(message)?.map((entry) => entry.text) ?? [typedInStoredMessage(message, withoutFlags)];
    for (const text of texts.reverse()) {
      const line = defangFramingMarkers(clipMiddle(text.replace(/\s+/g, " ").trim(), OPENING_MAX_CHARS));
      if (!line || line.length > room) continue;
      room -= line.length;
      lines.push(line);
    }
  }
  return lines.reverse();
}

/** The typed words of a stored message that opened a turn, or "" when it holds none of them. */
function typedInStoredMessage(message: TurnBoundaryMessage & { content?: unknown }, withoutFlags: (text: string) => string): string {
  const content = message.role === "user" && typeof message.content === "string" ? message.content : "";
  const bubble = message.metadata?.["displayContent"];
  if (typeof bubble !== "string" || !bubble.trim()) return content;
  const typed = withoutFlags(bubble.trim().replace(ATTACHMENT_LINE, "")).trim();
  return content.includes(typed) ? typed : "";
}

/**
 * The user's words as lines another prompt can quote: clipped, framing markers defanged, mid-turn
 * additions marked. `isNew` drops a part the reader already has; by default only empty parts go.
 * `openingMaxChars` is for a reader that has to find something in the request, not only its subject.
 * Shared, so every prompt that quotes the user bounds and defangs the words the same way.
 */
export function userWordsLines(
  words: TurnUserWords | undefined,
  isNew: (part: string) => boolean = (part) => part.length > 0,
  openingMaxChars = OPENING_MAX_CHARS,
): string[] {
  if (!words) return [];
  const opening = words.opening.trim();
  const lines: string[] = [];
  if (isNew(opening)) lines.push(defangFramingMarkers(clipMiddle(opening, openingMaxChars)));
  for (const entry of words.midTurn.slice(-MID_TURN_MAX_ENTRIES)) {
    const trimmed = entry.trim();
    if (isNew(trimmed)) lines.push(`(added mid-turn) ${defangFramingMarkers(clipMiddle(trimmed, MID_TURN_MAX_CHARS))}`);
  }
  return lines;
}

/**
 * The block appended to a specialist's first message, or "" when there is nothing to add.
 *
 * A part the task or context already quotes is dropped, so a task that embeds the request itself
 * (the source-sensitive frames do) does not carry it twice. `alreadyCarried` is what the
 * specialist will see anyway: its task and its context. When everything is already carried, the
 * refused-choice rule and the reply-language instruction still are not, so they alone are added.
 */
export function renderUserWordsBlock(words: TurnUserWords | undefined, alreadyCarried: string): string {
  if (!words) return "";
  const carried = normalizeForContainment(alreadyCarried);
  const lines = userWordsLines(words, (part) => {
    const normalized = normalizeForContainment(part);
    return normalized.length > 0 && !carried.includes(normalized);
  });
  if (lines.length === 0) {
    const anyWords = userWordsLines(words).length > 0;
    return anyWords ? `\n\n${LANGUAGE_ONLY_LABEL} ${LANGUAGE_ONLY_GUIDANCE}` : "";
  }
  return `\n\n${LABEL}\n${GUIDANCE}\n${lines.join("\n")}`;
}

/**
 * The block for one specialist run, and after it what the person has on their stage and the task is
 * about (agent/stage.ts Stage.handOn). An A2A bridge agent forwards its task to another instance, so
 * both are kept off it: they never leave this instance unless someone sends them.
 */
export function userWordsBlockForRun(
  agentDomain: string | undefined,
  words: TurnUserWords | undefined,
  task: string,
  context: string | undefined,
): string {
  if (agentDomain === "a2a") return "";
  return renderUserWordsBlock(words, `${task}\n${context ?? ""}`) + shownForTask(task, context, words).text;
}

/** What of the stage this task is about; nothing without a stage. */
export function shownForTask(task: string, context: string | undefined, words: TurnUserWords | undefined): HandedOn {
  const said = { opening: words?.opening ?? "", added: typedByPerson({ opening: "", midTurn: words?.midTurn ?? [] }) };
  return currentRequestContext()?.stageResults?.handOn(task, context ?? "", said) ?? { text: "", about: "" };
}
