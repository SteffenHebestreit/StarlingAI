/**
 * What the assistant says while a turn runs, in German and English: an acknowledgement of what was
 * said, one line per kind of work as the turn reaches it, a reminder that it is still working, and a
 * call when it needs the user. Any other language hears the English lines.
 *
 * Each kind has a few wordings, taken in turn, so a reminder does not repeat itself word for word.
 * No line says how long something will take, which nobody knows, and the acknowledgement speaks of
 * no work: what it answers may have been "Good morning".
 */

import type { LanguageCode } from "./speechText";

/** A kind of work a turn reaches, as it is announced. */
export type Milestone =
  | "searching" | "reading" | "browsing" | "running" | "writing"
  | "creating" | "delegating" | "planning" | "checking" | "composing";

export type PhraseKind =
  | Milestone
  | "ack" | "understood" | "approved" | "refused" | "onScreen" | "notTaken" | "stillWorking" | "stillWorkingLong" | "needsInput" | "approval" | "failed" | "fullAnswerInChat";

type PhraseLanguage = "de" | "en";

const PHRASES: Record<PhraseKind, Record<PhraseLanguage, readonly string[]>> = {
  ack: {
    de: ["Alles klar.", "Okay.", "Verstanden."],
    en: ["Alright.", "Okay.", "Got it."],
  },
  // What the user added while the turn was running has been taken in.
  understood: {
    de: ["Ist notiert.", "Okay, nehme ich mit auf."],
    en: ["Noted.", "Okay, I'll include that."],
  },
  // Their spoken yes or no to an approval has been taken.
  approved: {
    de: ["Gut, mache ich.", "Alles klar, wird erledigt."],
    en: ["Good, I'll do that.", "Alright, I'm on it."],
  },
  refused: {
    de: ["Gut, dann lasse ich das.", "Okay, das mache ich nicht."],
    en: ["Alright, I'll leave that.", "Okay, I won't do that."],
  },
  // What the turn waits on is answered on the page only: most approvals, a settings card.
  onScreen: {
    de: ["Darauf brauche ich eine Antwort auf dem Bildschirm.", "Das geht nur auf dem Bildschirm."],
    en: ["I need an answer to that on the screen.", "That only works on the screen."],
  },
  // What the person said was not understood or did not go out: the page says why.
  notTaken: {
    de: ["Das ist nicht angekommen. Warum, steht auf dem Bildschirm."],
    en: ["That didn't get through. The screen says why."],
  },
  searching: {
    de: ["Ich suche gerade nach Informationen.", "Ich recherchiere das gerade."],
    en: ["I'm looking that up.", "Searching for information now."],
  },
  reading: {
    de: ["Ich lese mir die Quellen durch.", "Ich sehe mir die Inhalte genauer an."],
    en: ["I'm reading through the sources.", "Taking a closer look at the content."],
  },
  browsing: {
    de: ["Ich arbeite gerade im Browser.", "Ich gehe die Seite im Browser durch."],
    en: ["I'm working in the browser.", "Going through the page in the browser."],
  },
  running: {
    de: ["Ich führe gerade ein paar Befehle aus.", "Ich lasse das gerade laufen."],
    en: ["I'm running a few commands.", "Running that now."],
  },
  writing: {
    de: ["Ich schreibe gerade die Dateien.", "Ich stelle das Dokument zusammen."],
    en: ["I'm writing the files.", "Putting the document together."],
  },
  creating: {
    de: ["Ich erstelle gerade das Bild.", "Ich arbeite an der Grafik."],
    en: ["I'm creating the image.", "Working on the visual now."],
  },
  delegating: {
    de: ["Ich ziehe einen Spezialisten hinzu.", "Ich gebe einen Teil an einen Spezialisten weiter."],
    en: ["I'm bringing in a specialist.", "Handing part of this to a specialist."],
  },
  planning: {
    de: ["Ich plane die nächsten Schritte.", "Ich lege mir einen Plan zurecht."],
    en: ["I'm planning the next steps.", "Working out a plan."],
  },
  checking: {
    de: ["Ich prüfe das Ergebnis noch einmal.", "Ich kontrolliere gerade das Ergebnis."],
    en: ["I'm double-checking the result.", "Verifying the result now."],
  },
  composing: {
    de: ["Ich formuliere gerade die Antwort.", "Ich fasse das Ergebnis zusammen."],
    en: ["I'm writing up the answer.", "Putting the answer together."],
  },
  stillWorking: {
    de: ["Ich bin noch dran.", "Ich arbeite noch daran."],
    en: ["Still on it.", "I'm still working on it."],
  },
  stillWorkingLong: {
    de: ["Das dauert länger, ich arbeite weiter daran.", "Ich bin immer noch dabei, danke für die Geduld."],
    en: ["This is taking longer, but I'm still at it.", "Still working on it, thanks for your patience."],
  },
  needsInput: {
    de: ["Ich brauche hier eine Rückmeldung.", "Ich habe eine Frage, bevor es weitergeht."],
    en: ["I need your input here.", "I have a question before I go on."],
  },
  approval: {
    de: ["Ich brauche auf dem Bildschirm eine Freigabe, bevor ich weitermache."],
    en: ["I need your approval on the screen before I continue."],
  },
  failed: {
    de: ["Das hat leider nicht geklappt."],
    en: ["Sorry, that didn't work."],
  },
  fullAnswerInChat: {
    de: ["Die ganze Antwort steht im Chat.", "Mehr dazu steht im Chat."],
    en: ["The full answer is in the chat.", "There's more in the chat."],
  },
};

function phraseLanguage(language: LanguageCode | undefined): PhraseLanguage {
  return language === "de" ? "de" : "en";
}

/** The language a phrase is actually spoken in: German for German, English for every other one. */
export function spokenPhraseLanguage(language: LanguageCode | undefined): LanguageCode {
  return phraseLanguage(language);
}

/** Every wording of a kind — what is synthesised ahead, so the first use is instant. */
export function phrasesFor(kind: PhraseKind, language: LanguageCode | undefined): readonly string[] {
  return PHRASES[kind][phraseLanguage(language)];
}

/** Hands out a kind's wordings in turn. */
export class PhraseBook {
  private readonly next = new Map<string, number>();

  pick(kind: PhraseKind, language: LanguageCode | undefined): { text: string; language: LanguageCode } {
    const lang = phraseLanguage(language);
    const variants = PHRASES[kind][lang];
    const key = `${kind}:${lang}`;
    const index = (this.next.get(key) ?? 0) % variants.length;
    this.next.set(key, index + 1);
    return { text: variants[index]!, language: lang };
  }
}
