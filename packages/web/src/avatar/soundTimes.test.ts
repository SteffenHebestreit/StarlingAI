import { describe, expect, it, vi } from "vitest";
import { SpeechStream } from "../speech/speechStream";
import type { Sound, SoundSpan } from "./mouthShapes";
import { SoundTimes } from "./soundTimes";
import type { SaidSound } from "./speechSounds";

/**
 * The voice of these tests has four tones, of which each sound has its own mixture, in dB. A p has the
 * lips of an m but is made without the voice: such pairs are one sound of the text and two of the voice.
 */
const TONES = [220, 1_100, 2_400, 5_400];
const VOICE: Readonly<Record<string, readonly [sound: Sound, ...mixture: number[]]>> = {
  A: ["A", -8, -8, -20, -36], AE: ["AE", -7, -13, -20, -35], E: ["E", -4, -18, -17, -34], I: ["I", -4, -22, -22, -36],
  O: ["O", -5, -11, -30, -43], OE: ["OE", -5, -17, -23, -40], U: ["U", -6, -18, -34, -45], UE: ["UE", -5, -23, -26, -43],
  UH: ["UH", -6, -17, -24, -38], ER: ["ER", -3, -13, -22, -44],
  M: ["M", -6, -27, -38, -48], P: ["M", -33, -42, -44, -47], V: ["F", -16, -34, -39, -45], F: ["F", -37, -33, -31, -35],
  Z: ["S", -22, -36, -36, -27], S: ["S", -40, -36, -33, -19], DH: ["TH", -13, -33, -37, -44], TH: ["TH", -38, -41, -40, -41],
  N: ["T", -6, -28, -38, -48], T: ["T", -34, -40, -39, -37], W: ["W", -11, -27, -44, -49], SH: ["SH", -32, -24, -16, -17],
  CH: ["CH", -33, -34, -24, -23], L: ["L", -6, -22, -31, -41], R: ["R", -12, -20, -29, -42], K: ["K", -27, -32, -36, -42],
  H: ["H", -19, -24, -30, -39], J: ["J", -10, -31, -30, -38], _: ["_"],
};
const USUAL: Readonly<Record<string, number>> = { A: 0.09, I: 0.07, U: 0.07, M: 0.07, S: 0.09, _: 0.2 };
const RATE = 16_000;

const textOf = (names: readonly string[]): SaidSound[] => names.map((name) => [VOICE[name]![0], USUAL[name] ?? 0.08]);
/** A text, a letter for each sound. */
const text = (letters: string) => textOf([...letters]);
/** What the voice makes of it: "M7 A20" is an m of 0.07 s and an a of 0.2 s. */
const speak = (sounds: string) => sounds.split(" ").map((one) => {
  const name = /^\D+/.exec(one)![0];
  const [sound, ...mixture] = VOICE[name]!;
  return { name, sound, mixture, seconds: Number(one.slice(name.length)) / 100 };
});
type Spoken = ReturnType<typeof speak>;
const lengthOf = (spoken: Spoken) => spoken.reduce((sum, { seconds }) => sum + seconds, 0);

/** Its samples. That they are rounded is a faint noise in every recording. */
function samplesOf(spoken: Spoken, { rate = RATE, gain = 0.3, noise = 0.00002 } = {}): Float32Array {
  const samples = new Float32Array(Math.round(lengthOf(spoken) * rate));
  const loud = TONES.map(() => 0);
  let [at, end, random] = [0, 0, 1];
  for (const { mixture, seconds } of spoken) {
    end += seconds * rate;
    for (; at < Math.min(end, samples.length); at += 1) {
      random = (random * 16_807) % 2_147_483_647;
      samples[at] = noise * (random / 2 ** 30 - 1);
      TONES.forEach((tone, index) => {
        const level = mixture[index];
        // No voice changes from one sample to the next.
        loud[index]! += ((level === undefined ? 0 : gain * 10 ** (level / 20)) - loud[index]!) * (300 / rate);
        // At a low sampling rate the hiss of an s is at the upper end of what there is.
        samples[at]! += loud[index]! * Math.sin(2 * Math.PI * Math.min(tone / rate, 0.47) * at);
      });
    }
  }
  return samples;
}
const clip = (sounds: string, voice?: Parameters<typeof samplesOf>[1]) => SpeechStream.of(samplesOf(speak(sounds), voice), voice?.rate ?? RATE);

/** Asks as often as a mouth is drawn, and gives the last answer. */
function listen(times: SoundTimes, to: number, from = 0): readonly SoundSpan[] {
  let spans: readonly SoundSpan[] = [];
  for (let second = from; second < to; second += 1 / 60) spans = times.placesAt(second);
  return spans;
}

type Drawing = (second: number, times: SoundTimes, stream: SpeechStream) => void;
/** Listens to a voice that arrives in parts, only so much ahead of what is heard. */
function listenAsItArrives(letters: string, sounds: string, ahead: number, each: Drawing, { to = Infinity, part = 0.1 } = {}): void {
  const samples = samplesOf(speak(sounds));
  const stream = new SpeechStream(RATE);
  const times = new SoundTimes(text(letters), stream);
  for (let second = 0; second < Math.min(to, samples.length / RATE); second += 1 / 60) {
    while (stream.length < Math.min((second + ahead) * RATE, samples.length)) stream.push(samples.subarray(stream.length, stream.length + part * RATE));
    if (stream.length === samples.length) stream.finish();
    each(second, times, stream);
  }
}

/** By how much the sounds begin somewhere else than they do in the voice, at most; both have the same ones. */
function furthest(spans: readonly SoundSpan[], sounds: string): number {
  const spoken = speak(sounds);
  expect(spans.map(({ sound }) => sound)).toEqual(spoken.map(({ sound }) => sound));
  return Math.max(...spans.map(({ sound, start }, index) => (sound === "_" ? 0 : Math.abs(start - lengthOf(spoken.slice(0, index))))));
}

function expectOrder(spans: readonly SoundSpan[], letters: string): void {
  expect(spans.map(({ sound }) => sound).join("")).toBe(letters);
  spans.forEach(({ start, end }, index) => {
    expect(start).toBeGreaterThanOrEqual(spans[index - 1]?.end ?? 0);
    expect(end).toBeGreaterThanOrEqual(start);
  });
}

describe("SoundTimes", () => {
  it("finds the sounds where the voice says them, however long it makes each", () => {
    const sounds = "_20 M5 A25 S16 I5 M12 A7 S6 U20 M10 A12 _30 S5 A20 M12 I10 _20";
    expect(furthest(listen(new SoundTimes(text("_MASIMASUMA_SAMI_"), clip(sounds)), 2.5), sounds)).toBeLessThan(0.035);
  });

  it("knows every sound between two others, and without being told how long each of them is", () => {
    const THREE = [
      "OE7 A15 UE8", "OE7 AE15 U8", "T7 E15 TH8", "O7 I15 DH8", "U7 O15 K8", "R7 OE15 S8", "N7 U15 S8", "H7 UE15 TH8", "A7 UH15 O8", "UH7 ER15 J8",
      "A7 M15 DH8", "F7 P15 UE8", "M7 V15 O8", "M7 F15 N8", "F7 W15 CH8", "K7 SH15 CH8", "T7 Z15 O8", "SH7 S15 O8", "M7 CH15 F8", "M7 DH15 A8",
      "O7 TH15 K8", "E7 N15 W8", "H7 T15 O8", "O7 L15 TH8", "O14 R9 AE14", "W7 K15 DH8", "F7 H15 ER8", "AE7 J15 OE8",
    ];
    expect(THREE.map((three) => speak(three)[1]!.name).concat("_").sort()).toEqual(Object.keys(VOICE).sort());
    for (const three of THREE) {
      const sounds = `_20 ${three} _20`;
      const said = speak(sounds).map(({ sound }): SaidSound => [sound, sound === "_" ? 0.2 : 0.08]);
      expect(furthest(listen(new SoundTimes(said, clip(sounds)), 0.7), sounds), three).toBeLessThan(0.022);
    }
  });

  it("gives no time to a pause that the voice does not make, and leaves one open that the text does not have", () => {
    const spans = listen(new SoundTimes(text("_MASI_MASAM_"), clip("_20 M7 A9 S9 I7 M7 A9 _40 S9 A9 M7 _20")), 1.8);
    expect(spans[0]).toEqual({ sound: "_", start: 0, end: spans[1]!.start });
    expect(spans[11]!.end - spans[11]!.start).toBeCloseTo(0.2, 1);
    expect(spans[5]!.end - spans[5]!.start).toBe(0);
    expect(spans[8]!.start - spans[7]!.end).toBeGreaterThan(0.35);
    expect(Math.abs(spans[8]!.start - 1.08)).toBeLessThan(0.03);
  });

  it("follows the last sound to its end though it dies away", () => {
    for (const last of ["A", "T"]) {
      const samples = samplesOf(speak(`_20 M7 A10 S9 I8 ${last}28 _40`));
      // It is heard from 0.54 to 0.82 s, and is 20 dB softer at its end.
      for (let at = 0.58 * RATE; at < 0.82 * RATE; at += 1) samples[at]! *= 10 ** (-(at / RATE - 0.58) / 0.24);
      const { start, end } = listen(new SoundTimes(textOf(["_", "M", "A", "S", "I", last, "_"]), SpeechStream.of(samples, RATE)), 1.2)[5]!;
      expect(Math.abs(start - 0.54), last).toBeLessThan(0.03);
      expect(Math.abs(end - 0.82), last).toBeLessThan(0.03);
    }
  });

  it("knows how far a voice has got that is still arriving", () => {
    // In the midst of two sounds that are alike, and shortly after one has begun.
    for (const [letters, sounds, index, begins] of [["_SIISAM_", "_20 S9 I18", 3, 0.38], ["_MIMUSASUMIMA_", "_20 M6 I9 M8 U8 S12 A10 S9 U6 M5", 9, 0.88]] as const) {
      const stream = new SpeechStream(RATE);
      stream.push(samplesOf(speak(sounds)));
      expect(Math.abs(listen(new SoundTimes(text(letters), stream), 0.1)[index]!.start - begins), letters).toBeLessThan(0.03);
    }
  });

  it("corrects what is still to come as the voice arrives, and nothing that was heard", () => {
    const right = ["_MASIMASUMA_SAMI_", "_20 M14 A20 S20 I12 M16 A20 S18 U15 M12 A25 _30 S18 A20 M14 I15 _20", 0.3] as const;
    // Of a text that is not what the voice says, and with less of the voice, it changes its mind most.
    const wrong = [["_MIIISMMU_", "_20 M15 U5 U17 U19 I11 A15 U10 _20", 0.15], ["_MUSSAS_", "_20 I8 U17 _14 A8 _5 U10 A14 _20", 0.15]] as const;
    for (const [letters, sounds, ahead] of [right, ...wrong]) {
      let [before, corrected]: [readonly SoundSpan[], number] = [[], 0];
      listenAsItArrives(letters, sounds, ahead, (second, times) => {
        const spans = times.placesAt(second);
        before.forEach((was, index) => {
          const now = spans[index]!;
          if (was.end <= second) expect(now).toEqual(was);
          else if (was.start <= second + 0.08) expect(now.start).toBe(was.start);
          else expect(now.start).toBeGreaterThan(second);
          if (now.start !== was.start) corrected += 1;
        });
        before = spans;
        // The beginning may be heard again in between.
        times.placesAt(0);
      });
      expect(corrected).toBeGreaterThan(5);
      if (letters === right[0]) expect(furthest(before, sounds)).toBeLessThan(0.04);
    }
  });

  it("hears a quiet voice as well as a loud one, at every sampling rate", () => {
    const sounds = "_20 M5 A16 S14 I6 _30 S7 A12 M10 I12 _20";
    for (const rate of [8_000, 16_000, 22_050, 24_000, 44_100, 48_000]) {
      for (const gain of [0.02, 1]) {
        const spans = listen(new SoundTimes(text("_MASI_SAMI_"), clip(sounds, { rate, gain })), 1.5);
        expect(furthest(spans, sounds), `${rate} Hz, ${gain}`).toBeLessThan(0.03);
      }
    }
    // A hundredth of a second is no whole number of samples at some rates: that must not add up. This voice becomes softer, by 3 dB a second.
    const long = Array(11).fill(sounds).join(" ");
    const samples = samplesOf(speak(long), { rate: 22_050 }).map((sample, at) => sample * 10 ** ((-0.15 * at) / 22_050));
    expect(furthest(listen(new SoundTimes(text("_MASI_SAMI_".repeat(11)), SpeechStream.of(samples, 22_050)), 17), long)).toBeLessThan(0.03);
  });

  it("does not take noise for the voice, nor stumble over samples that are no numbers", () => {
    const sounds = "_90 M7 A12 S12 I7 _50 S8 A12 M9 I9 _30";
    // Some voices begin with samples that are all 0, or with less noise than there is in their pauses.
    for (const [noise, atFirst] of [[0.002, 1], [0.01, 1], [0.006, 0], [0.001, 0.05]] as const) {
      const samples = samplesOf(speak(sounds), { noise }).map((sample, at) => (at < 0.3 * RATE ? atFirst * sample : sample));
      samples[3_000] = NaN;
      samples[20_000] = Infinity;
      const spans = listen(new SoundTimes(text("_MASI_SAMI_"), SpeechStream.of(samples, RATE)), 2.5);
      expect(furthest(spans, sounds), `noise ${noise}, at first ${atFirst}`).toBeLessThan(0.04);
    }
  });

  it("does not lose its way where the text has a sound too many, one too few or a wrong one", () => {
    for (const [letters, sounds, places] of [
      // The text has an s too many, and not the second m.
      ["_MASSIASUMAS_", "_20 M7 A10 S9 I8 M7 A10 S9 U8 M7 A9 S10 _20", [[2, 0.27], [5, 0.46], [6, 0.61], [7, 0.71], [8, 0.8], [9, 0.88], [10, 0.95], [11, 1.04]]],
      // It has an i for the first s.
      ["_MUIAMUSUSU_", "_20 M7 U8 S14 A10 M7 U7 S8 U6 S10 U7 _20", [[2, 0.27], [3, 0.35], [4, 0.49], [5, 0.59], [6, 0.66], [7, 0.73], [8, 0.81], [9, 0.87], [10, 0.97]]],
    ] as const) {
      const spans = listen(new SoundTimes(text(letters), clip(sounds)), 1.4);
      for (const [index, begins] of places) expect(Math.abs(spans[index]!.start - begins), `${letters}, sound ${index}`).toBeLessThan(0.05);
    }
  });

  it("finds its way again after a word that the text does not have", () => {
    const spans = listen(new SoundTimes(text("_MASI_SAMUMASI_"), clip("_20 M7 A9 S9 I7 U9 M8 A9 U9 M8 _20 S9 A9 M7 U7 M7 A9 S9 I7 _20")), 1.9);
    for (const [index, begins] of [[1, 0.2], [2, 0.27], [3, 0.36], [6, 1.15], [7, 1.24], [8, 1.33], [10, 1.47], [13, 1.72]] as const) {
      expect(Math.abs(spans[index]!.start - begins), `sound ${index}`).toBeLessThan(0.05);
    }
  });

  it("finds its way after a word that is not said, when it knows that the voice is over", () => {
    // The text has "sasu" before the last word.
    const spans = listen(new SoundTimes(text("_MUMA_SASUMA_"), clip("_20 M7 U6 M8 A20 _30 M7 A19 _30")), 1.4);
    expect(Math.abs(spans[10]!.start - 0.91)).toBeLessThan(0.04);
    expect(Math.abs(spans[11]!.start - 0.98)).toBeLessThan(0.04);
    expect(spans[11]!.end).toBeLessThan(1.25);
  });

  it("learns the pace of the voice, and expects the rest of the text at it", () => {
    const letters = "_MASIMASUMASIMASUMASIMASU_";
    const said = text(letters).slice(1, -1);
    const usual = (part: readonly SaidSound[]) => part.reduce((sum, [, seconds]) => sum + seconds, 0);
    for (const pace of [0.5, 1.9]) {
      const sounds = ["_20", ...said.map(([sound, seconds]) => `${sound}${100 * seconds * pace}`), "_20"].join(" ");
      let spans: readonly SoundSpan[] = [];
      listenAsItArrives(letters, sounds, 0.2, (second, times) => { spans = times.placesAt(second); }, { to: 0.2 + 0.7 * pace * usual(said) });
      const three = spans.slice(-6, -3).reduce((sum, { start, end }) => sum + end - start, 0) / usual(said.slice(-5, -2));
      expect(three / pace).toBeGreaterThan(0.75);
      expect(three / pace).toBeLessThan(1.25);
      expect(Math.abs(spans.at(-5)!.start - (0.2 + pace * usual(said.slice(0, -4))))).toBeLessThan(0.06);
    }
  });

  it("expects the last sound before a pause to be longer than elsewhere", () => {
    const lengths = new SoundTimes(text("_MAMAMA_MAMA_"), new SpeechStream(RATE)).placesAt(0).map(({ start, end }) => end - start);
    for (const last of [6, 11]) expect(lengths[last]! / lengths[2]!).toBeGreaterThan(1.3);
    expect(lengths[7]).toBeCloseTo(0.2);
  });

  it("puts what is not said behind the end of the clip, whether that is all of it or it broke off", () => {
    const broken = new SpeechStream(RATE);
    broken.push(samplesOf(speak("_20 M7 A10 S9 I8 _5")));
    broken.breakOff(new Error("no more"));
    for (const stream of [clip("_20 M7 A10 S9 I8 _40"), broken]) {
      const letters = "_MASI_MASUSAMI_";
      const times = new SoundTimes(text(letters), stream);
      const spans = listen(times, stream.length / RATE);
      expect(Math.abs(spans[4]!.start - 0.46)).toBeLessThan(0.03);
      expect(spans[6]!.start).toBeGreaterThan(stream.length / RATE - 0.01);
      expectOrder(spans, letters);
      const read = vi.spyOn(stream, "read");
      times.placesAt(0.5);
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("lets one see that the text is over when the voice says more", () => {
    const more = "M7 I9 S9 U8 ".repeat(6).trim();
    const spans = listen(new SoundTimes(text("_MASI_"), clip(`_20 M7 A10 S9 I8 ${more}`)), 2.4);
    expect(spans.at(-1)!.end).toBeLessThan(1.6);
  });

  it("does not get ready for the next sound while the voice is silent", () => {
    listenAsItArrives("_MA_SIMA_", "_20 M7 A9 _200", 0.1, (second, times) => {
      const next = times.placesAt(second)[4]!;
      if (second > 0.6) expect(next.start - second).toBeGreaterThan(0.2);
    });
    // A player skips the silence that a clip begins with: what comes there is not known yet at the first drawings.
    const times = new SoundTimes(text("_MASI_"), clip("_95 M7 A10 S9 I8 _20"));
    expect(times.placesAt(0.8)[1]!.start).toBeGreaterThan(0.94);
  });

  it("keeps the places of a clip that is heard again", () => {
    const times = new SoundTimes(text("_MASIMASUMA_SAMI_"), clip("_20 M7 A20 S9 I17 M7 A9 S19 U8 M7 A19 _30 S9 A19 M7 I17 _20"));
    const heard = listen(times, 1).filter(({ end }) => end < 1);
    expect(heard.length).toBeGreaterThan(5);
    expect(times.placesAt(0.1).slice(0, heard.length)).toEqual(heard);
  });

  it("catches up in a moment after nothing was drawn for a while, as on a hidden page", () => {
    const sounds = `_20 ${"M7 A20 S9 I17 M7 A9 S19 U8 ".repeat(10)}_20`;
    const times = new SoundTimes(text(`_${"MASIMASU".repeat(10)}_`), clip(sounds));
    times.placesAt(0);
    // Six drawings.
    expect(furthest(listen(times, 9.6, 9.5), sounds)).toBeLessThan(0.03);
  });

  it("has a place for every sound, one after the other, whatever the voice says", () => {
    const letters = "_MASI__SUMASUMASIMA_";
    const noise = samplesOf(speak("_150"), { noise: 0.2 });
    const streams = [
      clip("_10 S30 U50 S20 U30 _20 A40"), clip("_200"), clip("A150"), new SpeechStream(RATE),
      ...[noise, noise.map(() => NaN), new Float32Array(0), new Float32Array(RATE)].map((samples) => SpeechStream.of(samples, RATE)),
    ];
    for (const stream of streams) {
      for (const said of [letters, "", "_", "A"]) {
        const times = new SoundTimes(text(said), stream);
        for (const second of [NaN, -1, 0, 0.5, 0.2, 3, Infinity, 1]) expectOrder(times.placesAt(second), said);
        expectOrder(listen(times, 2), said);
      }
    }
  });

  it("goes through all of the voice that is there, but takes little of it for one drawing and nothing twice", () => {
    const stream = clip("_20 M7 A20 S9 I17 M7 A9 S19 U8 M7 A19 _30 S9 A19 M7 I17 _20");
    const read = vi.spyOn(stream, "read");
    const times = new SoundTimes(text("_MASIMASUMA_SAMI_"), stream);
    for (let drawing = 0; drawing < 20; drawing += 1) times.placesAt(0);
    let at = 0;
    for (const [from, to] of read.mock.calls) {
      expect(from).toBe(at);
      expect(to - from).toBeLessThanOrEqual(0.25 * RATE);
      at = to;
    }
    expect(stream.length - at).toBeLessThan(0.01 * RATE);
    // Nor does it begin anew with every little piece that arrives.
    let pieces = 0;
    listenAsItArrives("_MASIMASU_", "_20 M7 A20 S9 I17 M7 A9 S19 U8 _30", 0.3, (second, times, arriving) => {
      const spy = vi.spyOn(arriving, "read");
      times.placesAt(second);
      pieces += spy.mock.calls.length;
      spy.mockRestore();
    }, { part: 0.02 });
    expect(pieces).toBeLessThan(20);
  });
});
