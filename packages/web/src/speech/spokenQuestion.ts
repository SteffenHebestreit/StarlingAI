/**
 * A question of the running turn (ask_user) as it is read out: the question and, when it comes with
 * a few choices, the choices. Someone who talks with the assistant hears what is asked and answers
 * by voice; "I have a question" alone sent them to the screen.
 */

import { toSpeakableText, type LanguageCode } from "./speechText";

/** More choices than this are for the eye: nobody remembers the first by the last. */
const MAX_SPOKEN_CHOICES = 5;
/** A choice longer than this is a text, not a name for something. */
const MAX_CHOICE_CHARS = 80;

export function spokenQuestion(question: string, choices: readonly string[] | undefined, language: LanguageCode | undefined): string {
  const asked = toSpeakableText(question);
  const options = (choices ?? []).map((choice) => toSpeakableText(choice).replace(/[.;:,]+$/, "")).filter(Boolean);
  if (options.length < 2 || options.length > MAX_SPOKEN_CHOICES || options.some((option) => option.length > MAX_CHOICE_CHARS)) return asked;
  // A question that names its choices already is not followed by them once more.
  if (options.every((option) => asked.toLowerCase().includes(option.toLowerCase()))) return asked;
  const german = language === "de";
  const list = `${options.slice(0, -1).join(", ")} ${german ? "oder" : "or"} ${options.at(-1)}`;
  return `${asked} ${german ? "Zur Auswahl stehen" : "The options are"} ${list}.`.trim();
}
