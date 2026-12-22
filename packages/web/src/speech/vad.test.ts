import { describe, expect, it } from "vitest";
import { BARGE_IN_VAD_OPTIONS, EnergyVad, PreRoll, beginningOf, encodeWav, levelOf, resample, type HeardFrame } from "./vad";

const FRAME_MS = 40;

/** A level, or one for each frame. */
type Level = number | ((index: number) => number);

/** Feeds `count` frames of `level`; returns the events with the frame they came on. */
function feed(vad: EnergyVad, level: Level, count: number): Array<string> {
  const events: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const event = vad.push(typeof level === "number" ? level : level(index), FRAME_MS);
    if (event) events.push(`${event}@${index}`);
  }
  return events;
}

/** A voice of `level` in a room of 0.002, as voices are: some sounds are soft, and between the words the room is heard. */
const voice = (level: number): Level => (index) => (index % 10 === 5 ? 0.002 : index % 10 === 7 ? Math.max(0.002, level / 8) : level);
/** A steady noise with a low rumble in it: its frames are louder and softer than it by up to `depth` of it, a few much softer. */
const rumble = (level: number, depth: number): Level => (index) => level * (index % 40 === 39 ? 0.3 : 1 + depth * Math.sin(index * 2.4));

describe("EnergyVad", () => {
  it("starts on sustained speech and ends after the configured pause", () => {
    const vad = new EnergyVad({ startMs: 160, endSilenceMs: 800 });
    expect(feed(vad, 0.002, 25)).toEqual([]);
    // 160 ms of speech is four frames: the fourth starts it.
    expect(feed(vad, 0.2, 10)).toEqual(["start@3"]);
    // 800 ms of silence is twenty frames.
    expect(feed(vad, 0.002, 30)).toEqual(["end@19"]);
  });

  it("does not start on a click", () => {
    const vad = new EnergyVad({ startMs: 160 });
    feed(vad, 0.002, 25);
    expect([...feed(vad, 0.3, 2), ...feed(vad, 0.002, 10), ...feed(vad, 0.3, 2)]).toEqual([]);
  });

  it("starts on speech that begins haltingly", () => {
    const vad = new EnergyVad({ startMs: 160 });
    feed(vad, 0.002, 25);
    expect([...feed(vad, 0.2, 3), ...feed(vad, 0.002, 1), ...feed(vad, 0.2, 3)]).toEqual(["start@1"]);
  });

  it("learns the room's noise, so steady noise does not count as speech", () => {
    // In a quiet room, 0.03 is someone speaking…
    expect(feed(new EnergyVad(), 0.03, 10)).toContain("start@4");
    // …but in a room with a steady hum just under the floor, it is the room; a voice is still a voice.
    const vad = new EnergyVad();
    feed(vad, 0.011, 200);
    expect(vad.noiseLevel).toBeGreaterThan(0.009);
    expect(feed(vad, 0.03, 10)).toEqual([]);
    expect(feed(vad, 0.2, 10)).toEqual(["start@4"]);
  });

  it("needs a clearer voice to interrupt the assistant, but not a longer one", () => {
    const vad = new EnergyVad();
    feed(vad, 0.004, 50);
    vad.setOptions(BARGE_IN_VAD_OPTIONS);
    // Loud enough in a quiet moment, not over the assistant's voice.
    expect(feed(vad, 0.025, 20)).toEqual([]);
    expect(feed(vad, 0.15, 2)).toEqual([]);
    vad.reset();
    expect(feed(vad, 0.15, 12)).toEqual(["start@2"]);
  });

  it("learns how loudly the assistant's voice comes back, and still hears a voice clearly louder than that", () => {
    const vad = new EnergyVad();
    vad.setOptions(BARGE_IN_VAD_OPTIONS);
    /** A second of the assistant's voice, its loudest syllable as loud as `level`; whether it was taken for the user. */
    const echo = (level: number) => {
      const started = [feed(vad, level / 5, 14), feed(vad, level, 4), feed(vad, level / 2, 7)].flat().length > 0;
      vad.reset();
      return started;
    };
    expect(echo(0.05)).toBe(true);
    for (let second = 0; second < 15; second += 1) echo(0.05);
    expect(Array.from({ length: 60 }, () => echo(0.05))).not.toContain(true);
    expect(vad.echoLevel).toBeLessThan(0.06);
    expect(feed(vad, 0.15, 3)).toEqual(["start@2"]);
  });

  it("is not made deaf by one loud sound over the assistant's voice", () => {
    const vad = new EnergyVad();
    vad.setOptions(BARGE_IN_VAD_OPTIONS);
    feed(vad, 0.005, 50);
    expect(feed(vad, 0.8, 2)).toEqual([]);
    feed(vad, 0.005, 10);
    expect(feed(vad, 0.05, 3)).toEqual(["start@2"]);
  });

  it("does not take the assistant's voice, or a soft one over it, for the room's noise", () => {
    const vad = new EnergyVad();
    feed(vad, 0.002, 60);
    vad.setOptions(BARGE_IN_VAD_OPTIONS);
    const before = vad.noiseLevel;
    expect(feed(vad, voice(0.02), 200)).toEqual([]);
    expect(vad.noiseLevel).toBeCloseTo(before, 3);
    // A room that has become quieter is learnt all the same.
    feed(vad, 0.001, 200);
    expect(vad.noiseLevel).toBeCloseTo(0.001, 3);
  });

  it("learns a steady noise that begins while the assistant speaks", () => {
    const vad = new EnergyVad({ endSilenceMs: 800 });
    feed(vad, 0.002, 60);
    vad.setOptions(BARGE_IN_VAD_OPTIONS);
    expect(feed(vad, rumble(0.0095, 0.2), 150)).toEqual([]);
    // The room has become louder: somebody must speak up to interrupt.
    expect(feed(vad, 0.034, 5)).toEqual([]);
    expect(feed(vad, 0.15, 10)).toEqual(["start@2"]);
    expect(feed(vad, rumble(0.0095, 0.2), 40)).toEqual(["end@19"]);
  });

  it("learns a steady noise that begins while somebody speaks, or that is itself taken for speech", () => {
    for (const noise of [0.0095, 0.02, 0.05]) for (const speech of [0, 20]) {
      const vad = new EnergyVad({ endSilenceMs: 800 });
      feed(vad, 0.002, 100);
      feed(vad, 0.3, speech);
      const wasSpeech = vad.inSpeech;
      // Within seven seconds, and it is not taken for speech again.
      const told = feed(vad, rumble(noise, 0.4), 1_500);
      expect(told.map((event) => event.split("@")[0])).toEqual(wasSpeech ? ["end"] : noise > 0.012 ? ["start", "end"] : []);
      if (told.length > 0) expect(Number(told.at(-1)!.split("@")[1])).toBeLessThan(175);
      expect(vad.noiseLevel).toBeGreaterThan(noise * 0.7);
      expect(vad.noiseLevel).toBeLessThan(noise * 1.1);
    }
  });

  it("does not take the voice of somebody who speaks for long for a noise", () => {
    for (const level of [0.015, 0.05, 0.3]) {
      const vad = new EnergyVad();
      feed(vad, 0.002, 60);
      expect(feed(vad, voice(level), 1_400)).toEqual(["start@4"]);
      expect(vad.noiseLevel).toBeLessThan(0.004);
      expect(feed(vad, 0.002, 40)).toEqual(["end@29"]);
      expect(feed(vad, 0.015, 5)).toEqual(["start@4"]);
    }
  });

  it("does not learn the soft sounds of a quiet voice as noise, in a room that has some", () => {
    const vad = new EnergyVad();
    feed(vad, 0.008, 200);
    // Half of its sounds are hardly louder than the room.
    expect(feed(vad, (index) => (index % 10 < 5 ? 0.05 : index % 10 === 9 ? 0.008 : 0.014), 250)).toEqual(["start@4"]);
    expect(vad.noiseLevel).toBeLessThan(0.009);
    expect(feed(vad, 0.02, 40)).toEqual([]);
    expect(feed(vad, 0.008, 40)).toEqual(["end@29"]);
  });

  it("keeps in mind a noise that stops for a moment again and again", () => {
    for (const [on, off] of [[8, 2], [60, 6]] as const) {
      const vad = new EnergyVad();
      const machine = (index: number) => (index % (on + off) < on ? 0.011 : 0.001);
      expect(feed(vad, machine, 600)).toEqual([]);
      expect(feed(vad, 0.15, 30)).toEqual(["start@4"]);
      expect(feed(vad, machine, 100)).toEqual(["end@29"]);
    }
  });

  it("hears a quiet voice again soon after a loud noise has ended", () => {
    const vad = new EnergyVad();
    feed(vad, 0.002, 60);
    feed(vad, 0.05, 500);
    expect(vad.noiseLevel).toBeCloseTo(0.05);
    expect(feed(vad, 0.015, 20)).toEqual([]);
    feed(vad, 0.05, 200);
    // Not a second later.
    feed(vad, 0.002, 20);
    expect(feed(vad, 0.015, 10)).toEqual(["start@4"]);
  });

  it("hears the quiet end of a sentence that began over the assistant's voice", () => {
    const vad = new EnergyVad({ ...BARGE_IN_VAD_OPTIONS, endSilenceMs: 400 });
    feed(vad, 0.002, 25);
    expect(feed(vad, 0.15, 8)).toEqual(["start@2"]);
    expect(feed(vad, 0.015, 20)).toEqual([]);
    expect(feed(vad, 0.002, 10)).toEqual(["end@9"]);
  });

  it("tells how long it has been quiet within the speech, and at its end", () => {
    const vad = new EnergyVad({ endSilenceMs: 400 });
    feed(vad, 0.2, 6);
    expect(vad.silenceMs).toBe(0);
    feed(vad, 0.002, 3);
    expect(vad.silenceMs).toBe(120);
    feed(vad, 0.2, 1);
    expect(vad.silenceMs).toBe(0);
    expect(feed(vad, 0.002, 10)).toEqual(["end@9"]);
    expect(vad.silenceMs).toBe(400);
    vad.reset();
    expect(vad.silenceMs).toBe(0);
  });

  it("ends speech that runs too long", () => {
    const vad = new EnergyVad({ maxSpeechMs: 1_000, startMs: 40 });
    expect(feed(vad, 0.2, 40)).toEqual(["start@0", "end@24", "start@25"]);
  });
});

const heard = (ms: number, voiced: boolean, mark = 0): HeardFrame => ({ samples: new Float32Array([mark]), ms, voiced, speech: voiced });

describe("PreRoll", () => {
  it("keeps about the last N milliseconds, oldest first, and tells when it lets go of a frame", () => {
    const preRoll = new PreRoll(250);
    const full = Array.from({ length: 10 }, (_, index) => preRoll.push(heard(100, false, index)));
    expect(full).toEqual([false, false, false, true, true, true, true, true, true, true]);
    expect(preRoll.drain().map((frame) => frame.samples[0])).toEqual([7, 8, 9]);
    expect(preRoll.drain()).toEqual([]);
  });
});

describe("beginningOf", () => {
  const frames = (pattern: string) => [...pattern].map((mark) => heard(100, mark === "x"));

  it("is that long before the first sound, across the gaps within a sentence", () => {
    expect(beginningOf(frames("..........xxx"), 400)).toBe(6);
    // The last gap that is long enough separates; the shorter ones after it do not.
    expect(beginningOf(frames("x....x...x.xx"), 400)).toBe(1);
  });

  it("is the first frame when there is not that much before it", () => {
    expect(beginningOf(frames("..x..xx"), 400)).toBe(0);
    expect(beginningOf([], 400)).toBe(0);
  });
});

describe("WAV", () => {
  it("averages down to the target rate", () => {
    expect(Array.from(resample(new Float32Array([0, 0.3, 0.6, 0.3, 0.3, 0.3]), 48_000, 16_000)).map((value) => Number(value.toFixed(2))))
      .toEqual([0.3, 0.3]);
    const same = new Float32Array([1, 2]);
    expect(resample(same, 16_000, 16_000)).toBe(same);
  });

  it("writes 16-bit mono PCM at 16 kHz with a correct header", () => {
    const frames = [new Float32Array(480).fill(0.5), new Float32Array(480).fill(-2)];
    const view = new DataView(encodeWav(frames, 48_000));
    const text = (at: number, length: number) => String.fromCharCode(...new Uint8Array(view.buffer, at, length));
    expect(text(0, 4)).toBe("RIFF");
    expect(text(8, 4)).toBe("WAVE");
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(320 * 2);
    expect(view.byteLength).toBe(44 + 320 * 2);
    expect(view.getInt16(44, true)).toBe(Math.round(0.5 * 0x7fff - 0.5));
    // Louder than full scale is clipped, not wrapped.
    expect(view.getInt16(44 + 319 * 2, true)).toBe(-0x8000);
  });

  it("measures a frame's loudness", () => {
    expect(levelOf(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(levelOf(new Float32Array(0))).toBe(0);
  });
});
