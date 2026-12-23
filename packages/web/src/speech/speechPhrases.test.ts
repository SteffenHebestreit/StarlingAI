import { describe, expect, it } from "vitest";
import { PhraseBook, phrasesFor, spokenPhraseLanguage, type PhraseKind } from "./speechPhrases";

const KINDS: Record<PhraseKind, true> = {
  ack: true, understood: true, approved: true, refused: true, onScreen: true, notTaken: true, searching: true, reading: true, browsing: true, running: true, writing: true,
  creating: true, delegating: true, planning: true, checking: true, composing: true, stillWorking: true, stillWorkingLong: true,
  needsInput: true, approval: true, failed: true, fullAnswerInChat: true,
};

describe("phrases", () => {
  it("are German for German and English for every other language", () => {
    expect(phrasesFor("ack", "de")[0]).toBe("Alles klar.");
    expect(phrasesFor("ack", "pl")).toEqual(phrasesFor("ack", "en"));
    expect(phrasesFor("ack", undefined)).toEqual(phrasesFor("ack", "en"));
    expect(spokenPhraseLanguage("pl")).toBe("en");
  });

  it("take their wordings in turn, per kind and language", () => {
    const book = new PhraseBook();
    const acks = [book.pick("ack", "de"), book.pick("ack", "de"), book.pick("ack", "de"), book.pick("ack", "de")].map((phrase) => phrase.text);
    expect(acks).toEqual([...phrasesFor("ack", "de"), phrasesFor("ack", "de")[0]]);
    expect(book.pick("ack", "en")).toEqual({ text: phrasesFor("ack", "en")[0], language: "en" });
    expect(book.pick("stillWorking", "de").text).toBe(phrasesFor("stillWorking", "de")[0]);
  });

  it("promise no time, and an acknowledgement speaks of no work", () => {
    for (const kind of Object.keys(KINDS) as PhraseKind[]) {
      for (const language of ["de", "en"]) {
        expect(phrasesFor(kind, language).length).toBeGreaterThan(0);
        for (const phrase of phrasesFor(kind, language)) {
          expect(phrase).not.toMatch(/\b(?:moment|gleich|kurz|sofort|bald|sekunde|minute|soon|almost|shortly|quick|second)/i);
        }
      }
    }
    // What was said may have been small talk: a word or two that would be right after "Good morning" as well.
    for (const phrase of [...phrasesFor("ack", "de"), ...phrasesFor("ack", "en")]) expect(phrase.split(" ").length).toBeLessThanOrEqual(2);
  });
});
