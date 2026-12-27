import { describe, expect, it } from "vitest";
import type { WordHeard } from "../speech/utteranceHeard";
import type { Sound } from "./mouthShapes";
import type { SaidText } from "./speechSounds";
import { spokenTimes } from "./spokenTimes";

/** "Ma mu, mo. Mi" with a tenth of a second for every sound. */
const text = "Ma mu, mo. Mi";
const written: Array<[Sound, number, number]> = [
  ["_", -1, 0.1], ["M", 0, 0.1], ["A", 0, 0.1], ["M", 3, 0.1], ["U", 3, 0.1], ["_", 5, 0.2],
  ["M", 7, 0.1], ["O", 7, 0.1], ["_", 9, 0.4], ["M", 11, 0.1], ["I", 11, 0.1], ["_", 13, 0.4],
];
const said: SaidText = { sounds: written.map(([sound, , seconds]) => [sound, seconds]), places: written.map(([, place]) => place) };

const places = (second: number, words?: WordHeard[]) => spokenTimes(said, { text, second, ...(words ? { words } : {}) });
/** When the vowels begin, by which one tells the words apart. */
const begins = (spans: ReturnType<typeof places>, sound: Sound) => spans.find((span) => span.sound === sound)!.start;
/** The sound at a second, a pause where there is none. */
const soundAt = (spans: ReturnType<typeof places>, second: number) => spans.find(({ start, end }) => start <= second && second < end)?.sound ?? "_";

describe("spokenTimes", () => {
  it("gives a voice that tells of no word one pace from its beginning to its end, a little faster than usual", () => {
    const spans = places(1);
    expect(spans.map(({ sound }) => sound)).toEqual(written.map(([sound]) => sound));
    expect(begins(spans, "U")).toBeCloseTo(0.4 * 0.9);
    expect(begins(spans, "I")).toBeCloseTo(1.4 * 0.9);
    expect(places(0.1)).toEqual(spans);
  });

  it("waits with a shut mouth for the first word of a voice that will tell of them", () => {
    const spans = places(0.6, []);
    expect(soundAt(spans, 0.6)).toBe("_");
    expect(begins(spans, "A")).toBeGreaterThan(0.6);
  });

  it("lets every word begin when the voice says so", () => {
    const spans = places(2.31, [[0, 0.3], [3, 0.55], [7, 1.2], [11, 2.3]]);
    for (const [word, second] of [["A", 0.3], ["U", 0.55], ["O", 1.2], ["I", 2.3]] as const) expect(begins(spans, word) - second, word).toBeLessThan(0.13);
    // The pause after the comma fills the time.
    expect(soundAt(spans, 0.9)).toBe("_");
  });

  it("does not go on to a word that is not told of yet: it holds the last sound for a moment and shuts the mouth", () => {
    const told: WordHeard[] = [[0, 0.3]];
    expect(soundAt(places(0.55, told), 0.55)).toBe("A");
    expect(soundAt(places(0.9, told), 0.9)).toBe("_");
    // But the lips are ready for it.
    expect(begins(places(0.9, told), "U")).toBeLessThan(1.1);
  });

  it("keeps the mouth shut for longer where the text has a pause before the next word", () => {
    const next = (second: number, told: WordHeard[]) => places(second, told).find(({ sound, start }) => sound === "M" && start > second)!.start - second;
    expect(next(0.9, [[0, 0.3]])).toBeLessThan(0.05);
    expect(next(1.3, [[0, 0.3], [3, 0.55]])).toBeGreaterThan(0.1);
  });

  it("says all of what the browser tells of at once, be it more than a word", () => {
    expect(begins(places(0.9, [[0, 0.3]]), "U")).toBeGreaterThan(0.9);
    expect(begins(places(0.9, [[0, 0.3, 5]]), "U")).toBeCloseTo(0.6);
  });

  it("moves the mouth on while the voice makes more words of a figure than are known, and no longer", () => {
    const told: WordHeard[] = [[0, 0.3], [0, 0.4], [0, 0.7], [0, 0.9]];
    const heardAt = (second: number) => soundAt(places(second, told.filter(([, begins]) => begins <= second)), second);
    // "Ma" is over at 0.5, when the voice was at its second word.
    expect([0.45, 0.65, 0.8, 1, 1.25, 1.5].map(heardAt)).toEqual(["A", "_", "E", "UH", "E", "_"]);
    // What comes next is said when it is told of, and at the pace of the voice so far, whatever the figure took.
    const spans = places(2.6, [...told, [3, 1.1], [7, 2.5]]);
    expect([1.05, 1.15, 1.25].map((second) => soundAt(spans, second))).toEqual(["UH", "M", "U"]);
    expect(spans.findLast(({ sound }) => sound === "O")!.end).toBeCloseTo(2.7);
  });

  it("does not add anything to a figure of which it knows as many words", () => {
    expect(places(0.5, [[0, 0.3], [0, 0.4], [0, 0.45]])).toEqual(places(0.5, [[0, 0.3]]));
    // The browser was busy, and told of a further word and of the next place at once.
    expect(soundAt(places(0.9, [[0, 0.3], [0, 0.7], [1, 0.7]]), 0.9)).toBe("_");
  });

  it("shuts the mouth for the pause behind a figure when the voice is done with it", () => {
    const spans = places(1.2, [[0, 0.3], [3, 0.55], [3, 0.8]]);
    expect(soundAt(spans, 0.9)).toBe("E");
    expect(soundAt(spans, 1.25)).toBe("_");
    // Without holding up what comes next.
    expect(soundAt(places(1.4, [[0, 0.3], [3, 0.55], [3, 0.8], [7, 1.3]]), 1.3)).toBe("M");
  });

  it("says all of a word that was over sooner than expected", () => {
    const spans = places(0.41, [[0, 0.3], [3, 0.4]]);
    expect(spans.slice(1, 3)).toEqual([{ sound: "M", start: 0.3, end: expect.closeTo(0.35) }, { sound: "A", start: expect.closeTo(0.35), end: expect.closeTo(0.4) }]);
  });

  it("learns the pace of the voice from its words, and hardly from a pause that no mark announces", () => {
    const lengthAfter = (second: number) => {
      const last = places(2.6, [[0, 0.3], [3, second], [7, 2.5]]).findLast(({ sound }) => sound === "I")!;
      return last.end - last.start;
    };
    expect(lengthAfter(0.5)).toBeCloseTo(0.1);
    expect(lengthAfter(0.6)).toBeCloseTo(0.108, 3);
    expect(lengthAfter(0.42)).toBeCloseTo(0.093, 3);
    expect(lengthAfter(1.5)).toBeCloseTo(0.11);
    // Nor from one that a mark announces, where the voice does not tell of the word behind it.
    expect(places(2.6, [[0, 0.3], [3, 0.5], [9, 1.9], [11, 2.3]]).findLast(({ sound }) => sound === "I")!.end).toBeCloseTo(2.5);
  });

  it("has every sound once and one after the other, whatever a browser tells", () => {
    for (const words of [[[11, 0.2], [0, 0.4], [99, 0.5]], [[3, 0], [7, 0], [3, 1]], [[7, 5]]] as WordHeard[][]) {
      const spans = places(1.5, words);
      expect(spans.filter(({ sound }) => sound !== "_").map(({ sound }) => sound).join("")).toBe("MAMUMOMI");
      spans.forEach(({ start, end }, index) => {
        expect(end).toBeGreaterThanOrEqual(start);
        expect(start).toBeGreaterThanOrEqual((spans[index - 1]?.end ?? 0) - 1e-9);
      });
    }
  });
});
