import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spokenLength } from "./spokenForm";

class FakeUtterance {
  lang = "";
  voice: unknown = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onboundary: ((event: { charIndex: number; charLength?: number; name?: string }) => void) | null = null;
  constructor(readonly text: string) {}
}

const spoken: FakeUtterance[] = [];
let voices: Array<{ name: string; lang: string; default?: boolean }> = [];
const synth = {
  getVoices: () => voices,
  speak: (utterance: FakeUtterance) => { spoken.push(utterance); },
  cancel: vi.fn(() => { spoken.at(-1)?.onerror?.({ error: "canceled" }); }),
};
vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
vi.stubGlobal("window", {
  speechSynthesis: synth,
  setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => { clearTimeout(timer); },
});
const { browserVoice, browserVoiceNow } = await import("./browserVoice");

const settle = async () => { for (let round = 0; round < 5; round += 1) await Promise.resolve(); };
const FIRST = "Dieser Satz ist ein ganz normaler Satz mit etwas Inhalt. ".repeat(3).trim();
const SECOND = "Und hier ist der zweite Teil der ganzen langen Antwort.";
const TEXT = `${FIRST} ${SECOND}`;

describe("browserVoice", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    spoken.length = 0;
    synth.cancel.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("goes on after a pause from the word it was held in, and then with the rest", async () => {
    const outcome = browserVoice.speak(TEXT, "de", new AbortController().signal);
    expect(spoken.map((utterance) => utterance.text)).toEqual([FIRST]);
    spoken[0]!.onboundary!({ charIndex: 12 });
    expect(browserVoice.played()).toBeGreaterThan(0);
    browserVoice.pause();
    browserVoice.pause();
    // The engine tells of a word late: it is not where the voice was held.
    spoken[0]!.onboundary!({ charIndex: 40 });
    await settle();
    expect(synth.cancel).toHaveBeenCalledTimes(1);
    expect(spoken).toHaveLength(1);
    browserVoice.resume();
    browserVoice.resume();
    await settle();
    expect(spoken.map((utterance) => utterance.text)).toEqual([FIRST, FIRST.slice(12)]);
    // Its places count from the word it went on with.
    spoken[1]!.onboundary!({ charIndex: 4 });
    browserVoice.pause();
    browserVoice.resume();
    await settle();
    expect(spoken[2]!.text).toBe(FIRST.slice(16));
    spoken[2]!.onend!();
    await settle();
    expect(spoken[3]!.text).toBe(SECOND);
    expect(browserVoice.played()).toBeGreaterThan(0.7);
    spoken[3]!.onend!();
    await outcome;
    expect(browserVoice.played()).toBe(0);
  });

  it("stays held when it is let go and held again at once", async () => {
    const outcome = browserVoice.speak(TEXT, "de", new AbortController().signal);
    browserVoice.pause();
    await settle();
    browserVoice.resume();
    browserVoice.pause();
    await settle();
    expect(spoken).toHaveLength(1);
    browserVoice.resume();
    await settle();
    expect(spoken).toHaveLength(2);
    spoken[1]!.onend!();
    await settle();
    spoken[2]!.onend!();
    await outcome;
  });

  it("rejects when the browser cannot say it, and tells how far it came", async () => {
    const outcome = browserVoice.speak(TEXT, "de", new AbortController().signal);
    spoken[0]!.onend!();
    await settle();
    spoken[1]!.onerror!({ error: "synthesis-failed" });
    await expect(outcome).rejects.toThrow("synthesis-failed");
    expect(browserVoice.played()).toBeCloseTo(FIRST.length / (FIRST.length + SECOND.length));
    const next = browserVoice.speak(SECOND, "de", new AbortController().signal);
    expect(browserVoice.played()).toBe(0);
    spoken[2]!.onerror!({ error: "not-allowed" });
    await expect(next).rejects.toThrow("not-allowed");
    // Cut short from outside, a piece is over like any other.
    const last = browserVoice.speak(SECOND, "de", new AbortController().signal);
    spoken[3]!.onerror!({ error: "interrupted" });
    await last;
  });

  it("waits for the end of what is short to write and long to say", async () => {
    const prices = "Miete: 1.299,99 €, 1.345,50 €, 1.378,75 €, 1.410,25 €, 1.476,80 € und 1.532,95 €.";
    let over = false;
    void browserVoice.speak(prices, "de", new AbortController().signal).then(() => { over = true; });
    // Fourteen letters a second, after a moment in which the voice is loaded.
    vi.advanceTimersByTime(1_000 + (spokenLength(prices, "de") / 14) * 1_000);
    await settle();
    expect(over).toBe(false);
    expect(synth.cancel).not.toHaveBeenCalled();
    spoken[0]!.onend!();
    await settle();
    expect(over).toBe(true);
    vi.runAllTimers();
    expect(synth.cancel).not.toHaveBeenCalled();
  });

  it("lets a slow voice finish as long as it tells of its words, and silences it when it tells of none", async () => {
    let over = false;
    void browserVoice.speak(SECOND, "de", new AbortController().signal).then(() => { over = true; });
    const words = [...SECOND.matchAll(/\S+/g)].map((word) => word.index);
    for (const charIndex of words) {
      vi.advanceTimersByTime(3_500);
      spoken[0]!.onboundary!({ charIndex });
    }
    vi.advanceTimersByTime(3_500);
    await settle();
    expect(over).toBe(false);
    expect(synth.cancel).not.toHaveBeenCalled();
    // After its last word it has not much left to say.
    vi.advanceTimersByTime(2_000);
    await settle();
    expect(over).toBe(true);
    expect(synth.cancel).toHaveBeenCalledTimes(1);
  });

  it("silences a voice whose end does not come, before it goes on with the rest", async () => {
    let over = false;
    void browserVoice.speak(TEXT, "de", new AbortController().signal).then(() => { over = true; });
    const order: string[] = [];
    synth.cancel.mockImplementation(() => { order.push(`cancel after ${spoken.length}`); });
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(order).toEqual(["cancel after 1"]);
    expect(spoken.map((utterance) => utterance.text)).toEqual([FIRST, SECOND]);
    expect(over).toBe(false);
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(order).toEqual(["cancel after 1", "cancel after 2"]);
    expect(over).toBe(true);
  });

  it("holds the speech that took another one's place", async () => {
    const abort = new AbortController();
    void browserVoice.speak(FIRST, "de", abort.signal);
    abort.abort();
    void browserVoice.speak(SECOND, "de", new AbortController().signal);
    await settle();
    browserVoice.pause();
    await settle();
    browserVoice.resume();
    await settle();
    expect(spoken.map((utterance) => utterance.text)).toEqual([FIRST, SECOND, SECOND]);
    spoken[2]!.onend!();
    await settle();
  });

  it("speaks with a voice of the text's language, the one of its country before others", async () => {
    const [us, british, swiss, german, swissToo] = [
      { name: "a", lang: "en-US", default: true }, { name: "b", lang: "en-GB" }, { name: "c", lang: "de-CH" }, { name: "d", lang: "de_DE" }, { name: "e", lang: "de-CH", default: true },
    ];
    const chosen = async (language: string, installed: typeof voices) => {
      voices = installed;
      void browserVoice.speak("Hallo.", language, new AbortController().signal);
      const { voice } = spoken.at(-1)!;
      spoken.at(-1)!.onend!();
      await settle();
      return voice;
    };
    expect(await chosen("de", [us, swiss, german, swissToo])).toBe(german);
    expect(await chosen("de", [us, swiss, swissToo])).toBe(swissToo);
    expect(await chosen("en", [swiss, british])).toBe(british);
    voices = [];
  });

  it("is heard from the beginning or the first word that the browser tells of, and no longer than each piece", async () => {
    const outcome = browserVoice.speak(TEXT, "de", new AbortController().signal);
    vi.advanceTimersByTime(900);
    expect(browserVoiceNow()).toBeNull();
    spoken[0]!.onstart!();
    expect(browserVoiceNow()).not.toBeNull();
    browserVoice.pause();
    await settle();
    expect(browserVoiceNow()).toBeNull();
    // Told late, of a voice that was cut off.
    spoken[0]!.onstart!();
    vi.advanceTimersByTime(5_000);
    expect(browserVoiceNow()).toBeNull();
    browserVoice.resume();
    await settle();
    expect(browserVoiceNow()).toBeNull();
    spoken[1]!.onboundary!({ charIndex: 0 });
    expect(browserVoiceNow()).not.toBeNull();
    // Told late as well, and it is the next one that is heard.
    spoken[0]!.onstart!();
    expect(browserVoiceNow()).not.toBeNull();
    spoken[1]!.onend!();
    await settle();
    spoken[2]!.onend!();
    await outcome;
    expect(browserVoiceNow()).toBeNull();
  });

  it("tells what is said and which word it has come to, after a pause in what is left of the text", async () => {
    const outcome = browserVoice.speak(SECOND, "de", new AbortController().signal);
    spoken[0]!.onboundary!({ charIndex: 0, name: "sentence" });
    expect(browserVoiceNow()).toMatchObject({ text: SECOND, language: "de", words: [] });
    spoken[0]!.onboundary!({ charIndex: 4, charLength: 4 });
    expect(browserVoiceNow()!.words!.map(([place, , length]) => [place, length])).toEqual([[4, 4]]);
    browserVoice.pause();
    browserVoice.resume();
    await settle();
    spoken[1]!.onboundary!({ charIndex: 0 });
    expect(browserVoiceNow()).toMatchObject({ text: SECOND.slice(4) });
    expect(browserVoiceNow()!.words!.map(([place]) => place)).toEqual([0]);
    spoken[1]!.onend!();
    await outcome;
  });

  it("counts as heard after a second where the browser tells of nothing", async () => {
    const outcome = browserVoice.speak(SECOND, "de", new AbortController().signal);
    vi.advanceTimersByTime(990);
    expect(browserVoiceNow()).toBeNull();
    vi.advanceTimersByTime(20);
    expect(browserVoiceNow()).not.toBeNull();
    // It was only slow to begin.
    vi.advanceTimersByTime(500);
    spoken[0]!.onstart!();
    expect(browserVoiceNow()!.second).toBe(0);
    vi.advanceTimersByTime(60_000);
    await outcome;
    expect(browserVoiceNow()).toBeNull();
  });

  it("ends when it is stopped, playing or held", async () => {
    for (const held of [false, true]) {
      spoken.length = 0;
      const abort = new AbortController();
      const outcome = browserVoice.speak(TEXT, "de", abort.signal);
      if (held) browserVoice.pause();
      await settle();
      abort.abort();
      await outcome;
      expect(spoken).toHaveLength(1);
      browserVoice.resume();
      await settle();
      expect(spoken).toHaveLength(1);
    }
  });
});
