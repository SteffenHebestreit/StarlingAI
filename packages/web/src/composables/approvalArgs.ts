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

/** An approval's arguments as its card shows them: the call's own, with that one sentence in the reader's language. */
export function shownArgs(args: Readonly<Record<string, unknown>>, language: TurnLanguage): Record<string, unknown> {
  const german = language === "de" && typeof args["allows"] === "string" ? ALLOWS_DE[args["allows"]] : undefined;
  return german ? { ...args, allows: german } : { ...args };
}
