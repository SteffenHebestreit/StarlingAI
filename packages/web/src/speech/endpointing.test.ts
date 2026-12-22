import { describe, expect, it } from "vitest";
import { COMPLETE_END_SILENCE_MS, OPEN_END_SILENCE_MS, UNKNOWN_END_SILENCE_MS, WORDLESS_END_SILENCE_MS, endSilenceFor } from "./endpointing";

const complete = COMPLETE_END_SILENCE_MS;
const open = OPEN_END_SILENCE_MS;
const unknown = UNKNOWN_END_SILENCE_MS;

describe("endSilenceFor", () => {
  it("waits least after a finished sentence and longest after an open one", () => {
    expect(WORDLESS_END_SILENCE_MS).toBeLessThan(complete);
    expect(complete).toBeLessThan(unknown);
    expect(unknown).toBeLessThan(open);
  });

  it.each([
    ["Wie wird das Wetter morgen in Moosgrund?", complete],
    ["Schreib Mira Lindqvist, dass ich später komme.", complete],
    ["Stopp!", complete],
    ["Er sagte: \u201eIch komme.\u201c", complete],
    ["(Bis morgen.) ", complete],
    ["明日の天気は？", complete],
  ])("a closing mark of the recogniser ends it soon: %s", (text, expected) => {
    expect(endSilenceFor(text)).toBe(expected);
  });

  it.each([
    ["Ich brauche einen Termin am...", open],
    ["Ich brauche einen Termin am\u2026", open],
    ["Schreib ihr bitte,", open],
    ["Schreib ihr bitte:", open],
    ["Ich wollte noch \u2013", open],
    ["Ich wollte noch-", open],
    // The recogniser sets marks here, and set none at the end.
    ["Schreib Mira Lindqvist, dass ich", open],
    ["Danke. Und dann noch", open],
    ["Das w\u00e4re so, um", open],
    ["Im Jahr 2026. Und dann", open],
  ])("an open end is given time: %s", (text, expected) => {
    expect(endSilenceFor(text)).toBe(expected);
  });

  it.each([
    // A recogniser that sets no marks at all must not make every turn wait the longest.
    ["wie wird das wetter morgen", unknown],
    ["Ja", unknown],
    // The full stop may be the number's or the abbreviation's: "am 22. Dezember", "z. B. morgen".
    ["Der Termin ist am 22.", unknown],
    ["Vielleicht mit der Bahn, z. B.", unknown],
    ["Vielleicht mit der Bahn, z.B.", unknown],
    ["Ich habe einen Termin bei Dr.", unknown],
    ["Entweder heute bzw.", unknown],
    // Such a full stop does not tell either that the recogniser sets marks.
    ["Am 22. Dezember", unknown],
    ["Ich komme z. B. morgen", unknown],
    ["Zu Dr. Lindqvist", unknown],
  ])("what does not tell is waited for as usual: %s", (text, expected) => {
    expect(endSilenceFor(text)).toBe(expected);
  });

  it("a sound the recogniser found no word in is not waited on", () => {
    expect(endSilenceFor("")).toBe(WORDLESS_END_SILENCE_MS);
    expect(endSilenceFor(" ... ")).toBe(WORDLESS_END_SILENCE_MS);
  });

  it.each(["Ja.", "Mach das Licht aus.", "Das stimmt so.", "Um 19 Uhr."])("a short last word ends it like any other: %s", (text) => {
    expect(endSilenceFor(text)).toBe(complete);
  });

  it.each([
    ["Der Zug fährt um 15.30.", complete],
    ["Der Zug fährt um 15:30.", complete],
    ["Das kostet 3,50.", complete],
    ["Es sind 120.", complete],
  ])("a full stop after a number that takes no ordinal ends it: %s", (text, expected) => {
    expect(endSilenceFor(text)).toBe(expected);
  });
});
