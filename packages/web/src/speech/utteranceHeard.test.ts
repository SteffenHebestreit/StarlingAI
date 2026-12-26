import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { heardOf, UtteranceHeard } from "./utteranceHeard";

beforeEach(() => { vi.useFakeTimers({ toFake: ["performance"] }); });
afterEach(() => { vi.useRealTimers(); });

it("says how far a voice has come that tells of no word, and nothing while it is silent", () => {
  const heard = new UtteranceHeard("Good morning.", "en");
  vi.advanceTimersByTime(700);
  expect(heard.now).toBeNull();
  heard.sounds();
  vi.advanceTimersByTime(400);
  // Told twice, by its beginning and its first word: it began once.
  heard.sounds();
  vi.advanceTimersByTime(100);
  expect(heard.now).toEqual({ text: "Good morning.", language: "en", second: 0.5 });
  heard.stops();
  expect(heard.now).toBeNull();
});

it("goes on after a pause where it was held, and not for a word that is told late", () => {
  const heard = new UtteranceHeard("Good morning.", "en");
  heard.sounds();
  vi.advanceTimersByTime(300);
  heard.stops();
  heard.stops();
  heard.comesTo(5);
  expect(heard.now).toBeNull();
  vi.advanceTimersByTime(5_000);
  heard.sounds();
  vi.advanceTimersByTime(200);
  expect(heard.now).toEqual({ text: "Good morning.", language: "en", second: expect.closeTo(0.5) });
});

it("counts the seconds of a voice at another rate as they would be at the usual one, unless its words tell its pace", () => {
  const secondAfterOne = (rate: number) => {
    const heard = new UtteranceHeard("Good morning.", "en", rate);
    heard.sounds();
    vi.advanceTimersByTime(1_000);
    return heard.now!.second;
  };
  expect(secondAfterOne(1)).toBe(1);
  // As measured on Google's voices.
  for (const [rate, faster] of [[0.8, 0.77], [1.2, 1.3], [1.5, 1.92], [2, 3.6]] as const) expect(secondAfterOne(rate) / faster).toBeCloseTo(1, 1);
  const told = new UtteranceHeard("Good morning.", "en", 2);
  told.sounds();
  vi.advanceTimersByTime(500);
  told.comesTo(5);
  vi.advanceTimersByTime(500);
  expect(told.now).toMatchObject({ second: 1, words: [[5, 0.5]] });
});

it("begins when it is told to, if it was only taken to have begun, but goes on when it has told of a word", () => {
  const heard = new UtteranceHeard("Good morning.", "en");
  heard.sounds();
  vi.advanceTimersByTime(700);
  heard.begins();
  expect(heard.now!.second).toBe(0);
  heard.comesTo(0);
  vi.advanceTimersByTime(300);
  heard.begins();
  expect(heard.now).toMatchObject({ second: 0.3, words: [[0, 0]] });
});

it("begins with the first word where the browser does not tell of the beginning", () => {
  const heard = new UtteranceHeard("Good morning.", "en");
  vi.advanceTimersByTime(300);
  heard.comesTo(0);
  expect(heard.now).toEqual({ text: "Good morning.", language: "en", second: 0, words: [[0, 0]] });
});

/** An utterance that begins, and the browser that tells of it. */
function utterance(text: string, rate = 1) {
  const said = Object.assign(new EventTarget(), { text, rate }) as unknown as SpeechSynthesisUtterance;
  const tell = (what: string, more: object = {}) => { said.dispatchEvent(Object.assign(new Event(what), more)); };
  return { heard: heardOf(said, "de"), tell };
}

it("goes by what the browser tells: sentences, words, being held and the end", () => {
  const { heard, tell } = utterance("Guten Morgen.");
  tell("boundary", { charIndex: 0, name: "sentence" });
  // It tells of words, and there was none yet.
  expect(heard.now!.words).toEqual([]);
  vi.advanceTimersByTime(300);
  tell("boundary", { charIndex: 0, name: "word" });
  vi.advanceTimersByTime(400);
  tell("pause");
  expect(heard.now).toBeNull();
  vi.advanceTimersByTime(1_000);
  tell("resume");
  tell("boundary", { charIndex: 6, name: "word" });
  expect(heard.now!.words).toEqual([[0, 0.3], [6, 0.7]]);
  tell("end");
  expect(heard.now).toBeNull();
});

it("is silent after an error", () => {
  const { heard, tell } = utterance("Guten Morgen.");
  expect(heard.now).toMatchObject({ second: 0 });
  tell("error");
  expect(heard.now).toBeNull();
});

it("takes a voice that tells only of sentences for one that tells of no word", () => {
  const { heard, tell } = utterance("Guten Morgen. Wie geht es?");
  tell("boundary", { charIndex: 0, name: "sentence" });
  vi.advanceTimersByTime(700);
  tell("boundary", { charIndex: 14, name: "sentence" });
  expect(heard.now).toEqual({ text: "Guten Morgen. Wie geht es?", language: "de", second: 0.7 });
  // Until it does.
  tell("boundary", { charIndex: 14, name: "word" });
  expect(heard.now!.words).toEqual([[14, 0.7]]);
});

it("knows every word the voice makes of a figure, all of them told of at the same place, and the length of the figure", () => {
  const { heard, tell } = utterance("Um 9:15 Uhr.");
  for (const [charIndex, charLength] of [[0, 2], [3, 4], [3, 4], [3, 4], [8, undefined]]) {
    tell("boundary", { charIndex, charLength, name: "word" });
    vi.advanceTimersByTime(100);
  }
  expect(heard.now).toMatchObject({ second: 0.5, words: [[0, 0, 2], [3, 0.1, 4], [3, 0.2, 4], [3, 0.3, 4], [8, 0.4]] });
});

it("goes by the rate of the utterance", () => {
  const { heard } = utterance("Guten Morgen.", 1.5);
  vi.advanceTimersByTime(1_000);
  expect(heard.now!.second).toBeGreaterThan(1.8);
});
