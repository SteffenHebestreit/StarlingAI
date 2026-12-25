import { describe, expect, it, vi } from "vitest";
import { SpeechStream } from "../speech/speechStream";
import { SpeechMouth, inventedOpening } from "./speechMouth";

const RATE = 24_000;
type Part = [seconds: number, hertz: number, loudness: number];

/** A voice made of tones, one after the other. */
const voiceAt = (rate: number, ...parts: Part[]): Float32Array => Float32Array.from(parts.flatMap(([seconds, hertz, loudness]) =>
  Array.from({ length: Math.round(seconds * rate) }, (_, index) => loudness * Math.sin((2 * Math.PI * hertz * index) / rate))));
const voice = (...parts: Part[]): Float32Array => voiceAt(RATE, ...parts);
const opening = (samples: Float32Array, second: number, mouth = new SpeechMouth()) => mouth.openAt(SpeechStream.of(samples, RATE), second);

describe("SpeechMouth", () => {
  it("opens for a vowel and shuts for the silence after it", () => {
    const samples = voice([0.5, 1_200, 0.3], [0.5, 1_200, 0], [0.5, 1_200, 0.3]);
    expect(opening(samples, 0.25)).toBeGreaterThan(0.7);
    expect(opening(samples, 0.75)).toBe(0);
    expect(opening(samples, 1.25)).toBeGreaterThan(0.7);
    expect(opening(samples, 5)).toBe(0);
  });

  it("stays nearly shut for a hum and for a hiss that are as loud as the vowel", () => {
    const samples = voice([0.5, 1_200, 0.3], [0.5, 180, 0.3], [0.5, 7_000, 0.3]);
    expect(opening(samples, 0.25)).toBeGreaterThan(0.7);
    expect(opening(samples, 0.75)).toBeLessThan(0.3);
    expect(opening(samples, 1.25)).toBeLessThan(0.3);
  });

  it("opens less for what is said more quietly, and as far for a quiet voice as for a loud one", () => {
    const samples = voice([0.5, 1_200, 0.3], [0.5, 1_200, 0.05]);
    const half = opening(samples, 0.75);
    expect(half).toBeGreaterThan(0.05);
    expect(half).toBeLessThan(0.45);
    expect(opening(samples.map((sample) => sample / 20), 0.25)).toBeCloseTo(opening(samples, 0.25), 1);
  });

  it("begins to open before the sound is heard, and does not jump", () => {
    const stream = SpeechStream.of(voice([0.5, 1_200, 0], [0.5, 1_200, 0.3]), RATE);
    const mouth = new SpeechMouth();
    expect(mouth.openAt(stream, 0.5)).toBeGreaterThan(0.4);
    expect(mouth.openAt(stream, 0.35)).toBe(0);
    let last = 0;
    for (let second = 0; second < 1; second += 1 / 30) {
      const open = mouth.openAt(stream, second);
      expect(Math.abs(open - last)).toBeLessThan(0.45);
      last = open;
    }
  });

  it("reads a voice that arrives in parts as it reads a whole one", () => {
    const samples = voice([0.3, 1_100, 0.2], [0.2, 300, 0.3], [0.4, 1_500, 0.1]);
    const whole = opening(samples, 0.7);
    const stream = new SpeechStream(RATE);
    const mouth = new SpeechMouth();
    expect(mouth.openAt(stream, 0)).toBe(0);
    for (let from = 0; from < samples.length; from += 1_777) {
      stream.push(samples.slice(from, from + 1_777));
      mouth.openAt(stream, from / RATE);
    }
    expect(mouth.openAt(stream, 0.7)).toBeCloseTo(whole, 6);
  });

  it("takes in a long clip a part at a time, and always as far as it is heard", () => {
    const samples = voice([9, 1_200, 0], [1, 1_200, 0.3], [10, 1_200, 0]);
    const stream = SpeechStream.of(samples, RATE);
    const read = vi.spyOn(stream, "read");
    const mouth = new SpeechMouth();
    mouth.openAt(stream, 0);
    expect(read).toHaveBeenCalledExactlyOnceWith(0, 2 * RATE);
    // The page was not drawn for a while.
    expect(mouth.openAt(stream, 9.5)).toBeCloseTo(opening(samples, 9.5), 6);
    for (let drawing = 0; drawing < 10; drawing += 1) mouth.openAt(stream, 9.6);
    const parts = read.mock.calls.slice(2).map(([from, to]) => to - from);
    expect(Math.max(...parts)).toBeLessThanOrEqual(2 * RATE);
    expect(read.mock.calls.at(-1)![1]).toBe(samples.length);
  });

  it.each([11_025, 16_000, 22_050, 44_100, 48_000])("is on time at the end of a long clip too, at %i samples a second", (rate) => {
    const spoken: Part[] = [[14, 1_200, 0], [1, 1_200, 0.3]];
    const at = (second: number) => new SpeechMouth().openAt(SpeechStream.of(voiceAt(rate, ...spoken), rate), second);
    // While it opens fastest.
    expect(at(13.96)).toBeCloseTo(opening(voice(...spoken), 13.96), 1);
    expect(at(14)).toBeCloseTo(opening(voice(...spoken), 14), 1);
  });

  it("soon measures another voice by itself: a quieter one that takes over opens the mouth as far", () => {
    const mouth = new SpeechMouth();
    mouth.openAt(SpeechStream.of(voice([60, 1_200, 0.3]), RATE), 60);
    const quieter = SpeechStream.of(voice([30, 1_200, 0.05]), RATE);
    expect(mouth.openAt(quieter, 1)).toBeLessThan(0.45);
    expect(mouth.openAt(quieter, 25)).toBeGreaterThan(0.7);
  });

  it.each([Number.NaN, Infinity])("shuts after a clip that has %d among its samples, as after any other", (broken) => {
    const samples = voice([0.5, 1_200, 0.3], [0.5, 1_200, 0]);
    samples[4_000] = broken;
    expect(opening(samples, 0.4)).toBeGreaterThan(0.7);
    expect(opening(samples, 0.75)).toBe(0);
  });

  it("measures a clip's first word by the clips before it", () => {
    const mouth = new SpeechMouth();
    const quiet = voice([0.5, 1_200, 0.02]);
    expect(opening(quiet, 0.25)).toBeGreaterThan(0.7);
    opening(voice([2, 1_200, 0.3]), 1, mouth);
    expect(opening(quiet, 0.25, mouth)).toBeLessThan(0.3);
  });
});

describe("inventedOpening", () => {
  const moments = Array.from({ length: 1_000 }, (_, index) => inventedOpening(index / 100));

  it("moves like speech: never still for long, never wide, now and then shut", () => {
    expect(Math.max(...moments)).toBeLessThan(0.7);
    expect(Math.min(...moments.slice(100))).toBe(0);
    const changes = moments.slice(1).map((open, index) => Math.abs(open - moments[index]!));
    expect(Math.max(...changes)).toBeLessThan(0.12);
    const peaks = moments.filter((open, index) => open > 0.2 && open > (moments[index - 1] ?? 0) && open >= (moments[index + 1] ?? 0));
    expect(peaks.length).toBeGreaterThan(30);
    expect(new Set(peaks.map((peak) => peak.toFixed(2))).size).toBeGreaterThan(15);
  });
});
