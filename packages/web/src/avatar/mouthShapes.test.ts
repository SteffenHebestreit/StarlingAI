import { describe, expect, it } from "vitest";
import { mouthAt, type Sound, type SoundSpan } from "./mouthShapes";

/** Sounds one after the other from second 0, each as long as given or a tenth of a second. */
function said(...sounds: Array<Sound | [Sound, number]>): SoundSpan[] {
  let end = 0;
  return sounds.map((one) => {
    const [sound, seconds] = typeof one === "string" ? [one, 0.1] : one;
    return { sound, start: end, end: (end += seconds) };
  });
}
/** The mouth in the middle of the sound with this number. */
const during = (spans: SoundSpan[], index: number) => mouthAt(spans, (spans[index]!.start + spans[index]!.end) / 2);

describe("mouthAt", () => {
  it("shuts the lips for an m, a b or a p, whatever is beside it, and for no other sound", () => {
    for (const vowel of ["A", "E", "I", "O", "U"] as const) {
      expect(during(said(vowel, ["M", 0.05], vowel), 1).open, vowel).toBeLessThan(0.08);
      expect(during(said(vowel, ["T", 0.05], vowel), 1).open, vowel).toBeGreaterThan(0.15);
    }
  });

  it("shows no teeth between lips that touch, but lets them be round", () => {
    expect(during(said("I", "M", "I"), 1).colour).toBeLessThan(0.2);
    expect(during(said("U", "M", "U"), 1).colour).toBeLessThan(-0.4);
  });

  it("has a shape for every vowel: wide open for a, spread for i, round and small for u", () => {
    const [a, i, u] = (["A", "I", "U"] as const).map((vowel) => during(said("T", [vowel, 0.15], "T"), 1));
    expect(a!.open).toBeGreaterThan(0.75);
    expect(Math.abs(a!.colour)).toBeLessThan(0.1);
    expect(i!.colour).toBeGreaterThan(0.75);
    expect(u!.colour).toBeLessThan(-0.75);
    expect(Math.max(i!.open, u!.open)).toBeLessThan(0.45);
  });

  it("keeps the lips round beside a sound that spreads them, and lets the y of you be round already", () => {
    expect(during(said("T", ["I", 0.07], "U", "T"), 2).colour).toBeLessThan(-0.6);
    expect(during(said("T", ["J", 0.07], "U", "T"), 2).colour).toBeLessThan(-0.9);
    // Round lips are felt in the sound beside them, spread ones less.
    expect(during(said("T", "I", "U", "T"), 1).colour).toBeLessThan(0.4);
    expect(during(said("T", "I", "S", "T"), 1).colour).toBeGreaterThan(0.75);
  });

  it("makes the lips for a vowel ready in the sounds before it: a word like Tür is round from its first letter", () => {
    expect(during(said("T", "UE", "R"), 0).colour).toBeLessThan(-0.6);
    expect(during(said("T", "I", "R"), 0).colour).toBeGreaterThan(0.6);
  });

  it("is shut before the first sound, after the last, and where the voice pauses without a mark in the text", () => {
    const spans: SoundSpan[] = [{ sound: "A", start: 0.5, end: 0.7 }, { sound: "O", start: 1.2, end: 1.4 }];
    for (const second of [0, 0.3, 0.95, 1.6, 9]) expect(mouthAt(spans, second).open, String(second)).toBeLessThan(0.05);
    for (const second of [0.6, 1.3]) expect(mouthAt(spans, second).open).toBeGreaterThan(0.5);
    expect(mouthAt([], 1)).toEqual({ open: 0, colour: 0 });
  });

  it("stays open at a comma the voice reads over", () => {
    const [over, without] = [said("A", ["_", 0], "O"), said("A", "O")];
    for (const second of [0.05, 0.1, 0.15]) expect(mouthAt(over, second)).toEqual(mouthAt(without, second));
    expect(mouthAt(said("A", ["_", 0.3], "O"), 0.25).open).toBeLessThan(0.05);
  });

  it("moves from one shape to the next and does not jump", () => {
    const spans = [...said("_", "M", "O", "R", "T", "E", "T", "I", "K", "SH", "A", "M", "_", "F", "UE", "R"), { sound: "A" as const, start: 2, end: 2.12 }];
    let last = mouthAt(spans, -0.5);
    for (let second = -0.5; second < 2.6; second += 1 / 120) {
      const now = mouthAt(spans, second);
      // From shut to wide open takes four frames of a film at least.
      expect(Math.abs(now.open - last.open), second.toFixed(2)).toBeLessThan(0.2);
      expect(Math.abs(now.colour - last.colour), second.toFixed(2)).toBeLessThan(0.25);
      last = now;
    }
  });
});
