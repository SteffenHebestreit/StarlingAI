import { describe, expect, it, vi } from "vitest";
import { SpeechStream } from "../speech/speechStream";
import type { WordHeard } from "../speech/utteranceHeard";
import { saidText } from "./speechSounds";
import { VoiceMouth, type HeardVoice } from "./voiceMouth";

vi.mock("./speechSounds", async (original) => {
  const real = await original<typeof import("./speechSounds")>();
  return { ...real, saidText: vi.fn(real.saidText) };
});

const RATE = 16_000;
/** So many seconds of a vowel, as loud all the way. */
const vowelOf = (seconds: number) => SpeechStream.of(Float32Array.from({ length: seconds * RATE }, (_, index) => 0.3 * Math.sin((2 * Math.PI * 1_200 * index) / RATE)), RATE);
const vowel = vowelOf(1.5);
const silence = SpeechStream.of(new Float32Array(1.5 * RATE), RATE);

/** The mouth to a voice, thirty times a second. */
function watch(seconds: number, voice: Omit<HeardVoice, "second">) {
  const mouth = new VoiceMouth();
  return Array.from({ length: Math.round(seconds * 30) }, (_, index) => ({ second: index / 30, ...mouth.at({ ...voice, second: index / 30 }) }));
}
const lowest = (shapes: ReturnType<typeof watch>, of: "open" | "colour") => Math.min(...shapes.map((shape) => shape[of]));
const highest = (shapes: ReturnType<typeof watch>, of: "open" | "colour") => Math.max(...shapes.map((shape) => shape[of]));

describe("VoiceMouth", () => {
  it("forms the words of a text: round lips for a u, wide ones for an i, shut ones for an m", () => {
    expect(lowest(watch(1, { text: "Uhu", language: "de" }), "colour")).toBeLessThan(-0.7);
    expect(highest(watch(1, { text: "Igel", language: "de" }), "colour")).toBeGreaterThan(0.6);
    const mama = watch(1, { text: "Mama", language: "de" });
    expect(highest(mama, "open")).toBeGreaterThan(0.6);
    // Open for one a and for the other, and shut in between.
    const widest = mama.flatMap(({ open }, index) => (open > 0.2 && open > (mama[index - 1]?.open ?? 0) && open >= (mama[index + 1]?.open ?? 0) ? [index] : []));
    expect(widest).toHaveLength(2);
    expect(lowest(mama.slice(...widest), "open")).toBeLessThan(0.13);
  });

  it("goes by the words that the browser tells of", () => {
    const words: WordHeard[] = [[0, 0.1], [4, 1.2]];
    const mouth = new VoiceMouth();
    const at = (second: number) => mouth.at({ text: "ja, uhu", language: "de", second, words: words.filter(([, begins]) => begins <= second) });
    // After the first one it waits for the second, with its lips ready when that is due, and does not say it before it comes.
    expect(at(0.2).open).toBeGreaterThan(0.6);
    for (let second = 0.55; second < 1.2; second += 0.05) expect(at(second).open).toBeLessThan(0.25);
    expect(at(1.3).open).toBeGreaterThan(0.28);
    expect(at(1.3).colour).toBeLessThan(-0.75);
  });

  it("goes by the sound where there is one, and shuts its mouth where that is silent", () => {
    expect(highest(watch(1.4, { stream: vowel, text: "Aa", language: "de" }), "open")).toBeGreaterThan(0.6);
    expect(highest(watch(1.4, { stream: silence, text: "Aa", language: "de" }), "open")).toBeLessThan(0.1);
    // A voice that begins late: what was heard of it is kept from one drawing to the next.
    const samples = new Float32Array(4 * RATE);
    samples.set(vowel.read(0, 1.5 * RATE), 2.5 * RATE);
    const late = watch(3.8, { stream: SpeechStream.of(samples, RATE), text: "Aa", language: "de" });
    expect(highest(late.slice(0, 70), "open")).toBeLessThan(0.1);
    expect(highest(late.slice(75), "open")).toBeGreaterThan(0.6);
  });

  it("goes by the sound alone once the words of the text are over and the voice says more", () => {
    const more = watch(2.6, { stream: vowelOf(3), text: "Aa", language: "de" });
    expect(lowest(more.slice(30, 60), "open")).toBeLessThan(0.05);
    expect(lowest(more.slice(70), "open")).toBeGreaterThan(0.6);
  });

  it("keeps its mouth shut after the last word that the browser told of, though it tells of the end late", () => {
    const after = watch(4, { text: "Ja.", language: "de", words: [[0, 0]] });
    expect(highest(after.slice(0, 10), "open")).toBeGreaterThan(0.6);
    expect(highest(after.slice(15), "open")).toBeLessThan(0.05);
  });

  it("speaks on when the language is not known", () => {
    expect(highest(watch(1, { text: "Mama", language: null as unknown as undefined }), "open")).toBeGreaterThan(0.6);
  });

  it("opens and shuts by the sound alone where nobody knows the words, and forms no shape", () => {
    for (const voice of [{ stream: vowel }, { stream: vowel, text: "Привет", language: "ru" }]) {
      const shapes = watch(1.4, voice);
      expect(shapes[20]!.open).toBeGreaterThan(0.6);
      expect(shapes.every(({ colour }) => colour === 0)).toBe(true);
    }
  });

  it("keeps the pace of speech where the browser tells of words that nobody can read", () => {
    expect(highest(watch(3, { text: "Привет", language: "ru", words: [[0, 0]] }), "open")).toBeGreaterThan(0.3);
  });

  it("goes by the sound alone where its rules fail at a text, and tries that text no second time", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(saidText).mockImplementationOnce(() => {
      throw new Error("no word for a sign");
    });
    const shapes = watch(1.4, { stream: vowel, text: "Uhu", language: "de" });
    expect(shapes[20]!.open).toBeGreaterThan(0.6);
    expect(shapes.every(({ colour }) => colour === 0)).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("keeps the pace of speech for a voice of which nothing is known, and for one whose words are long over", () => {
    expect(new Set(watch(3, {}).map(({ open }) => open.toFixed(2))).size).toBeGreaterThan(20);
    const over = watch(4, { text: "Ja.", language: "de" });
    const shut = over.findIndex(({ open }, index) => open < 0.05 && over[index - 1]?.open! > open);
    expect(highest(over.slice(0, shut), "open")).toBeGreaterThan(0.6);
    expect(highest(over.slice(shut, shut + 12), "open")).toBeLessThan(0.05);
    expect(highest(over.slice(60), "open")).toBeGreaterThan(0.3);
  });

  it("looks for the sounds of a text anew in another voice and in another language", () => {
    const mouth = new VoiceMouth();
    const widest = (voice: Omit<HeardVoice, "second">) => Math.max(...Array.from({ length: 30 }, (_, index) => mouth.at({ ...voice, second: index / 30 }).open));
    expect(widest({ text: "Aa", language: "de", stream: vowel })).toBeGreaterThan(0.6);
    expect(widest({ text: "Aa", language: "de", stream: silence })).toBeLessThan(0.1);
    // In German it sounds like "dee".
    expect(widest({ text: "Die", language: "de" })).toBeLessThan(0.45);
    expect(widest({ text: "Die", language: "en" })).toBeGreaterThan(0.6);
  });

  it("takes the next text for another one", () => {
    const mouth = new VoiceMouth();
    const lips = (text: string) => Math.min(...Array.from({ length: 15 }, (_, index) => mouth.at({ text, language: "de", second: index / 30 }).colour));
    expect(lips("ii")).toBeGreaterThan(-0.1);
    expect(lips("uu")).toBeLessThan(-0.7);
    expect(lips("ii")).toBeGreaterThan(-0.1);
  });
});
