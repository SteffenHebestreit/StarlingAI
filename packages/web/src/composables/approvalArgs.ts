import type { TurnLanguage } from "./turnText";

/**
 * What a yes to a linked computer's session allows. The gateway words it in English
 * (linkedSessionApproval, core/src/tools/linked-computers.ts), and it is the sentence of that card a
 * person has to understand. Words not in here are shown as they came.
 */
const ALLOWS_DE: Readonly<Record<string, string>> = {
  "See the screen and use mouse and keyboard until the session ends, without asking for each step":
    "Bildschirm sehen, Maus und Tastatur benutzen, bis die Sitzung endet, ohne bei jedem Schritt zu fragen",
  "See the screen until the session ends": "Bildschirm sehen, bis die Sitzung endet",
  "See the screen until the session ends. You are asked about each click and each key, because somebody else has written into this conversation":
    "Bildschirm sehen, bis die Sitzung endet. Bei jedem Klick und jeder Taste wird gefragt, weil jemand anderes in dieses Gespräch geschrieben hat",
};

/**
 * Signs that nobody sees and that make a text read as another one than it is: they turn the order of what follows around, go
 * back to the beginning of the line, or stand between two letters. What belongs to a word or an emoji stays, and so do the
 * blanks and soft hyphens of an ordinary mail. (The gateway is stricter with a command: core/src/tools/shown-text.ts.)
 */
const HIDDEN = /\u{1F3F4}[\u{E0061}-\u{E007A}]+\u{E007F}|(?![\n\t])([\p{Cc}\p{Bidi_Control}\u200B\u2028\u2029\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}])/gu;

/** A text as whoever approves it has to see it: such a sign is written out by its number. */
export const withHiddenShown = (text: string): string => text.replaceAll("\r\n", "\n")
  .replace(HIDDEN, (whole, sign?: string) => (sign ? `⟨U+${sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩` : whole));

/** An approval's arguments as its card shows them: the call's own, with that one sentence in the reader's language. */
export function shownArgs(args: Readonly<Record<string, unknown>>, language: TurnLanguage): Record<string, unknown> {
  const german = language === "de" && typeof args["allows"] === "string" ? ALLOWS_DE[args["allows"]] : undefined;
  return german ? { ...args, allows: german } : { ...args };
}
