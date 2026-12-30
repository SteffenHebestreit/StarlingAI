import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeardSound } from "@/desktop/bridge";
import { voice } from "./sound.fixture";
import { UtteranceRecorder, VoiceCapture, frameLength, type SpeechSnapshot, type Utterance, type VoiceCaptureOptions } from "./voiceCapture";

/** Where a built page has it. */
const WORKLET = "/assets/microphoneWorklet-0a1b2c3d.js";
vi.mock("./microphoneWorklet.ts?worker&url", () => ({ default: "/assets/microphoneWorklet-0a1b2c3d.js" }));

const RATE = 16_000;
/** 40 ms at 16 kHz. */
const FRAME = 640;
const frame = (value: number) => new Float32Array(FRAME).fill(value);

function recorder(options: { endSilenceMs?: number; noSpeechTimeoutMs?: number } = {}) {
  const utterances: Array<Utterance | null> = [];
  let starts = 0;
  const instance = new UtteranceRecorder(
    { onSpeechStart: () => { starts += 1; }, onUtterance: (utterance) => utterances.push(utterance) },
    { endSilenceMs: options.endSilenceMs ?? 1_200, ...(options.noSpeechTimeoutMs ? { noSpeechTimeoutMs: options.noSpeechTimeoutMs } : {}) },
    RATE,
  );
  return { instance, utterances, starts: () => starts };
}

const feed = (target: UtteranceRecorder, value: number, count: number) => {
  for (let index = 0; index < count; index += 1) target.push(frame(value));
};

/** The WAV's samples (16-bit PCM after a 44-byte header). */
async function samplesOf(utterance: SpeechSnapshot): Promise<Int16Array> {
  return new Int16Array((await utterance.audio.arrayBuffer()).slice(44));
}

describe("UtteranceRecorder", () => {
  // A recorder started once speech was detected lost what came before the detection: the first
  // syllable — and, in a conversation, the first utterance went to the detector, not the recording.
  it("records an utterance from before its detected start to the pause after it", async () => {
    const { instance, utterances, starts } = recorder();
    instance.listen();
    feed(instance, 0.001, 20);
    feed(instance, 0.2, 10);
    expect(starts()).toBe(1);
    feed(instance, 0.001, 40);
    expect(utterances).toHaveLength(1);
    const samples = await samplesOf(utterances[0]!);
    // Every loud frame is in it, including the ones heard before speech was recognised as such.
    expect(samples.filter((sample) => sample > 0.1 * 0x7fff)).toHaveLength(10 * FRAME);
    expect(samples[0]).toBeLessThan(0.01 * 0x7fff);
    expect(utterances[0]!.speechMs).toBeGreaterThanOrEqual(400);
  });

  it("keeps listening for the next utterance", () => {
    const { instance, utterances } = recorder();
    instance.listen();
    for (let round = 0; round < 2; round += 1) {
      feed(instance, 0.001, 15);
      feed(instance, 0.2, 12);
      feed(instance, 0.001, 35);
    }
    expect(utterances.filter(Boolean)).toHaveLength(2);
  });

  it("does not hear a knock, and ignores the microphone while paused", () => {
    const { instance, utterances, starts } = recorder();
    instance.listen();
    feed(instance, 0.001, 20);
    feed(instance, 0.2, 4);
    feed(instance, 0.001, 40);
    instance.pause();
    feed(instance, 0.2, 20);
    expect(starts()).toBe(0);
    expect(utterances).toEqual([]);
  });

  it("records straight away for the mic button, and gives up when nothing is said", () => {
    const { instance, utterances } = recorder({ noSpeechTimeoutMs: 2_000 });
    instance.record(800);
    feed(instance, 0.001, 49);
    expect(utterances).toEqual([]);
    feed(instance, 0.001, 1);
    expect(utterances).toEqual([null]);
    expect(instance.mode).toBe("paused");
  });

  it("ends a mic-button recording on the pause after speech, or when finished by hand", () => {
    const paused = recorder();
    paused.instance.record(800);
    feed(paused.instance, 0.2, 15);
    feed(paused.instance, 0.001, 19);
    expect(paused.utterances).toEqual([]);
    feed(paused.instance, 0.001, 1);
    expect(paused.utterances[0]?.speechMs).toBe(600);

    const byHand = recorder();
    byHand.instance.record();
    feed(byHand.instance, 0.2, 15);
    byHand.instance.finish();
    expect(byHand.utterances[0]?.speechMs).toBe(600);
    expect(byHand.instance.mode).toBe("paused");
  });
});

const ROOM = 0.001;
const VOICE = 0.2;
/** Somebody who speaks for long: in the gaps between the words the room is heard. */
const TALK = (index: number) => (index % 10 === 9 ? ROOM : VOICE);
const HUM = (index: number) => (index % 2 ? 0.009 : 0.011);

/** A listening recorder that has heard a second of the room, and what it tells, each with the frame it came on. */
function conversation(options: Partial<VoiceCaptureOptions> = {}) {
  const log: string[] = [];
  const snapshots: SpeechSnapshot[] = [];
  const utterances: Array<Utterance | null> = [];
  let frames = 0;
  const note = (event: string) => log.push(`${event}@${frames}`);
  const instance = new UtteranceRecorder({
    onSpeechStart: () => note("start"),
    onPause: (snapshot) => { snapshots.push(snapshot); note("pause"); },
    onResume: () => note("resume"),
    onUtterance: (utterance) => { utterances.push(utterance); note(utterance ? "said" : "nothing"); },
  }, { endSilenceMs: 1_200, ...options }, RATE);
  /** Feeds `count` frames, numbered from 1 in each call; returns what they made the recorder tell. */
  const hear = (level: number | ((index: number) => number), count: number): string[] => {
    log.length = 0;
    for (frames = 1; frames <= count; frames += 1) instance.push(frame(typeof level === "number" ? level : level(frames)));
    return [...log];
  };
  instance.listen();
  hear(ROOM, 25);
  return { instance, hear, snapshots, utterances };
}

/** How many frames of voice a recording holds. */
async function voicedFrames(recording: SpeechSnapshot): Promise<number> {
  return (await samplesOf(recording)).filter((sample) => sample > 0.1 * 0x7fff).length / FRAME;
}

describe("a pause within an utterance", () => {
  it("is told of once, with everything said so far, and the utterance ends with it", async () => {
    const { hear, snapshots, utterances } = conversation();
    expect(hear(VOICE, 10)).toEqual(["start@5"]);
    // 350 ms are over with the ninth frame, 1200 ms with the thirtieth.
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@30"]);
    expect(await voicedFrames(snapshots[0]!)).toBe(10);
    expect(snapshots[0]!.speechMs).toBe(400);
    expect(await voicedFrames(utterances[0]!)).toBe(10);
    expect(utterances[0]!.sinceSnapshot).toBe(false);
  });

  it("is not told of when it is shorter than that", () => {
    const { hear } = conversation();
    hear(VOICE, 10);
    expect(hear(ROOM, 8)).toEqual([]);
    expect(hear(VOICE, 10)).toEqual([]);
    expect(hear(ROOM, 9)).toEqual(["pause@9"]);
  });

  it("is told of after the time the caller asks for", () => {
    const { hear } = conversation({ pauseMs: 600 });
    hear(VOICE, 10);
    expect(hear(ROOM, 20)).toEqual(["pause@15"]);
  });

  it("is told of each time, the later snapshot holding what the earlier one had", async () => {
    const { hear, snapshots, utterances } = conversation();
    hear(VOICE, 10);
    expect(hear(ROOM, 12)).toEqual(["pause@9"]);
    expect(hear(VOICE, 7)).toEqual(["resume@1"]);
    expect(hear(ROOM, 30)).toEqual(["pause@9", "said@30"]);
    expect(await Promise.all(snapshots.map(voicedFrames))).toEqual([10, 17]);
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.sinceSnapshot).toBe(false);
  });

  it("is over with the first sound after it, even one frame before the utterance would have ended", async () => {
    const { hear, utterances } = conversation();
    hear(VOICE, 10);
    expect(hear(ROOM, 29)).toEqual(["pause@9"]);
    expect(hear(VOICE, 5)).toEqual(["resume@1"]);
    // The silence is counted anew.
    expect(hear(ROOM, 29)).toEqual(["pause@9"]);
    expect(hear(ROOM, 1)).toEqual(["said@1"]);
    expect(await voicedFrames(utterances[0]!)).toBe(15);
  });

  it("leaves speech out of its snapshot that comes after it, and the utterance says so", async () => {
    const { instance, hear, snapshots, utterances } = conversation();
    hear(VOICE, 10);
    hear(ROOM, 12);
    hear(VOICE, 5);
    hear(ROOM, 4);
    instance.finish();
    expect(await voicedFrames(snapshots[0]!)).toBe(10);
    expect(await voicedFrames(utterances[0]!)).toBe(15);
    expect(utterances[0]!.sinceSnapshot).toBe(true);
  });

  it("is told of after whatever was long enough to be heard as speech", () => {
    const { hear, utterances } = conversation();
    expect(hear(VOICE, 5)).toEqual(["start@5"]);
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@30"]);
    expect(utterances[0]!.speechMs).toBe(200);
  });

  it("does not hide that the voice trailed off after its snapshot, too softly to end the pause", async () => {
    const { hear, utterances } = conversation();
    const soft = 0.006;
    hear(VOICE, 10);
    expect(hear(ROOM, 12)).toEqual(["pause@9"]);
    expect(hear(soft, 2)).toEqual([]);
    expect(hear(ROOM, 20)).toEqual(["said@16"]);
    expect(utterances[0]!.sinceSnapshot).toBe(true);
    // A breath, or what the snapshot already holds, is nothing to transcribe the sentence again for.
    for (const frames of [[VOICE, 10, ROOM, 12, soft, 1, ROOM, 1, soft, 1], [VOICE, 10, soft, 9]]) {
      const start = utterances.length;
      for (let index = 0; index < frames.length; index += 2) hear(frames[index]!, frames[index + 1]!);
      hear(ROOM, 30);
      expect(utterances).toHaveLength(start + 1);
      expect(utterances[start]!.sinceSnapshot).toBe(false);
    }
    // They went on, and what trailed off is in the next snapshot.
    hear(VOICE, 10);
    hear(ROOM, 12);
    hear(soft, 2);
    hear(VOICE, 5);
    hear(ROOM, 30);
    expect(utterances.at(-1)!.sinceSnapshot).toBe(false);
  });

  it("is a pause in a room that is as loud as a soft voice elsewhere", () => {
    const { hear, utterances } = conversation();
    hear(0.006, 200);
    hear(VOICE, 10);
    hear(0.007, 30);
    expect(utterances[0]!.sinceSnapshot).toBe(false);
  });

  it("counts as speech without a snapshot when nobody was there to be told of it", () => {
    const { instance, utterances } = recorder();
    instance.listen();
    feed(instance, VOICE, 10);
    feed(instance, ROOM, 30);
    expect(utterances[0]!.sinceSnapshot).toBe(true);
  });
});

describe("the silence that ends an utterance", () => {
  it("can be made shorter or longer while the pause lasts, for this utterance only", () => {
    const { instance, hear } = conversation();
    for (const [endSilenceMs, end] of [[600, "said@3"], [1_800, "said@33"]] as const) {
      hear(VOICE, 10);
      expect(hear(ROOM, 12)).toEqual(["pause@9"]);
      instance.setEndSilence(endSilenceMs);
      // Counted from the last sound, 12 frames of it have passed.
      expect(hear(ROOM, 35)).toEqual([end]);
    }
    hear(VOICE, 10);
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@30"]);
  });

  it("ends it with the next frame when that much has already passed", async () => {
    const { instance, hear, utterances } = conversation();
    hear(VOICE, 10);
    hear(ROOM, 20);
    instance.setEndSilence(600);
    expect(utterances).toEqual([]);
    expect(hear(ROOM, 5)).toEqual(["said@1"]);
    expect(await voicedFrames(utterances[0]!)).toBe(10);
    expect(utterances[0]!.sinceSnapshot).toBe(false);
  });

  it("does not cut off a user who goes on in that very frame", () => {
    const { instance, hear } = conversation();
    hear(VOICE, 10);
    hear(ROOM, 20);
    instance.setEndSilence(600);
    expect(hear(VOICE, 3)).toEqual(["resume@1"]);
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@30"]);
  });

  it("holds for the pause it was judged by, not for the next one in the same utterance", () => {
    const { instance, hear } = conversation();
    hear(VOICE, 10);
    hear(ROOM, 10);
    instance.setEndSilence(600);
    hear(VOICE, 10);
    // A transcript of the second pause takes longer than what is left of 600 ms.
    expect(hear(ROOM, 29)).toEqual(["pause@9"]);
    instance.setEndSilence(1_800);
    expect(hear(ROOM, 20)).toEqual(["said@16"]);
  });

  it("is not changed for the next utterance by a call that comes when nothing is being said", () => {
    const { instance, hear } = conversation();
    instance.setEndSilence(200);
    hear(VOICE, 10);
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@30"]);
  });

  it("may be shorter than a pause to tell of", () => {
    const { instance, hear, utterances } = conversation();
    hear(VOICE, 10);
    instance.setEndSilence(200);
    expect(hear(ROOM, 20)).toEqual(["said@5"]);
    expect(utterances[0]!.sinceSnapshot).toBe(true);
  });
});

describe("from one utterance to the next", () => {
  it("records what follows an ended utterance at once as the next one, without being told to listen", async () => {
    const { instance, hear, utterances } = conversation();
    hear(VOICE, 10);
    hear(ROOM, 10);
    instance.setEndSilence(600);
    expect(hear(ROOM, 5)).toEqual(["said@5"]);
    expect(hear(VOICE, 12)).toEqual(["start@5"]);
    expect(hear(ROOM, 30)).toEqual(["pause@9", "said@30"]);
    expect(await Promise.all(utterances.map((utterance) => voicedFrames(utterance!)))).toEqual([10, 12]);
  });

  it("keeps a next word's soft beginning that was taken for the end of the silence", async () => {
    const { hear, utterances } = conversation();
    hear(VOICE, 10);
    hear(ROOM, 27);
    // Too soft to be speech, and the utterance ends with the last of it.
    expect(hear(0.006, 3)).toEqual(["said@3"]);
    hear(VOICE, 10);
    hear(ROOM, 30);
    const soft = (await samplesOf(utterances[1]!)).filter((sample) => sample > 0.005 * 0x7fff && sample < 0.007 * 0x7fff);
    expect(soft).toHaveLength(3 * FRAME);
    expect(await voicedFrames(utterances[1]!)).toBe(10);
  });

  it("goes on with what is being said when it is told to listen again", () => {
    const { instance, hear } = conversation();
    hear(VOICE, 10);
    instance.listen();
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@30"]);
  });

  it("splits speech at the maximum length without losing or repeating any of it", async () => {
    const { hear, snapshots, utterances } = conversation();
    // A minute is 1500 frames; the next utterance starts five frames later, and has those five.
    expect(hear(TALK, 1_600)).toEqual(["start@5", "said@1500", "start@1505"]);
    expect(utterances[0]!.sinceSnapshot).toBe(true);
    expect(snapshots).toEqual([]);
    expect(hear(ROOM, 30)).toEqual(["pause@9", "said@30"]);
    expect(await Promise.all(utterances.map((utterance) => voicedFrames(utterance!)))).toEqual([1_350, 90]);
  });

  it("ends a sentence as usual that reaches the maximum length in a pause", () => {
    const { hear, utterances } = conversation();
    hear(TALK, 1_485);
    expect(hear(ROOM, 40)).toEqual(["pause@9", "said@15"]);
    expect(utterances[0]!.sinceSnapshot).toBe(false);
  });
});

describe("the beginning of what is said", () => {
  it("is recorded although a short first word and a gap came before the speech was heard as such", async () => {
    for (const bargeIn of [false, true]) {
      const { instance, hear, utterances } = conversation();
      instance.setBargeIn(bargeIn);
      const [word, start] = bargeIn ? [2, "start@3"] : [4, "start@5"];
      expect(hear(VOICE, word)).toEqual([]);
      hear(ROOM, 9);
      expect(hear(VOICE, 10)).toEqual([start]);
      hear(ROOM, 30);
      expect(await voicedFrames(utterances[0]!)).toBe(word + 10);
    }
  });

  it("is recorded although it was too soft to interrupt the assistant, which has stopped since", async () => {
    const { instance, hear, utterances } = conversation();
    instance.setBargeIn(true);
    expect(hear(0.025, 25)).toEqual([]);
    instance.setBargeIn(false);
    expect(hear(0.025, 20)).toEqual(["start@5"]);
    hear(ROOM, 30);
    const said = (await samplesOf(utterances[0]!)).filter((sample) => sample > 0.02 * 0x7fff);
    expect(said).toHaveLength(45 * FRAME);
  });

  it("does not have the assistant's own voice in it, nor an earlier sound", async () => {
    const lengthOf = async (utterance: Utterance | null) => (await samplesOf(utterance!)).length / FRAME;
    const { instance, hear, utterances } = conversation();
    instance.setBargeIn(true);
    hear(0.018, 60);
    hear(VOICE, 10);
    hear(ROOM, 30);
    // 450 ms of what was before, twelve frames.
    expect(await lengthOf(utterances[0]!)).toBe(12 + 10 + 30);
    instance.setBargeIn(false);
    hear(ROOM, 30);
    hear(VOICE, 3);
    hear(ROOM, 13);
    hear(VOICE, 10);
    hear(ROOM, 30);
    expect(await lengthOf(utterances[1]!)).toBe(12 + 10 + 30);
  });
});

describe("a sound over the assistant's voice", () => {
  it("that was only a knock gives nothing as soon as it has faded, and the next one is heard again", () => {
    const { instance, hear } = conversation();
    instance.setBargeIn(true);
    for (let round = 0; round < 2; round += 1) {
      expect(hear(VOICE, 3)).toEqual(["start@3"]);
      expect(hear(ROOM, 80)).toEqual(["nothing@9"]);
    }
  });

  it("is judged by itself, however soon it follows another", () => {
    const { instance, hear } = conversation();
    instance.setBargeIn(true);
    for (const gap of [15, 25, 30]) {
      expect(hear(VOICE, 3)).toEqual(["start@3"]);
      expect(hear(ROOM, gap)).toEqual(["nothing@9"]);
    }
  });

  it("is judged by what is as loud as the user has to be, not by the softer sound before it", () => {
    const { instance, hear } = conversation();
    instance.setBargeIn(true);
    hear(0.025, 5);
    expect(hear(VOICE, 3)).toEqual(["start@3"]);
    expect(hear(ROOM, 40)).toEqual(["nothing@9"]);
  });

  it("gives nothing just as soon when the caller takes the voice for silent once it has started", () => {
    const { instance, hear } = conversation();
    instance.setBargeIn(true);
    hear(VOICE, 3);
    instance.setBargeIn(false);
    expect(hear(ROOM, 40)).toEqual(["nothing@9"]);
  });

  it("that was a short word is recorded with what follows it soon", async () => {
    const { instance, hear, snapshots, utterances } = conversation();
    instance.setBargeIn(true);
    hear(VOICE, 3);
    expect(hear(ROOM, 25)).toEqual(["nothing@9"]);
    expect(hear(VOICE, 10)).toEqual(["start@3"]);
    expect(hear(ROOM, 30)).toEqual(["pause@9", "said@30"]);
    expect(await voicedFrames(snapshots[0]!)).toBe(13);
    expect(await voicedFrames(utterances[1]!)).toBe(13);
    expect(utterances[1]!.speechMs).toBe(13 * 40);
    // Nothing between the two is missing.
    expect((await samplesOf(utterances[1]!)).length / FRAME).toBe(12 + 3 + 25 + 10 + 30);
  });

  it("is not recorded with what is said much later", async () => {
    const { instance, hear, utterances } = conversation();
    instance.setBargeIn(true);
    hear(VOICE, 3);
    hear(ROOM, 30);
    hear(VOICE, 10);
    hear(ROOM, 30);
    expect(await voicedFrames(utterances[1]!)).toBe(10);
    // Its lead-in is the usual one: about 450 ms before the voice.
    expect((await samplesOf(utterances[1]!)).length / FRAME).toBe(12 + 10 + 30);
  });

  it("that is its echo holds it a few times at most, however often it is said again", () => {
    const { instance, hear } = conversation();
    instance.setBargeIn(true);
    const held = Array.from({ length: 30 }, () => [...hear(0.05, 4), ...hear(ROOM, 40)].length > 0);
    expect(held[0]).toBe(true);
    expect(held.filter(Boolean).length).toBeLessThan(8);
    expect(held.slice(8)).not.toContain(true);
    expect(hear(VOICE, 5)).toEqual(["start@3"]);
  });

  it("must be clearly louder than a voice in a quiet moment", () => {
    expect(conversation().hear(0.025, 20)).toEqual(["start@5"]);
    const { instance, hear } = conversation();
    instance.setBargeIn(true);
    expect(hear(0.025, 20)).toEqual([]);
    instance.setBargeIn(false);
    hear(ROOM, 40);
    expect(hear(0.025, 20)).toEqual(["start@5"]);
  });
});

describe("quiet speakers and noisy rooms", () => {
  it("hears a quiet voice in a quiet room, its pauses and its short answers", () => {
    const { hear, utterances } = conversation();
    expect(hear(0.015, 10)).toEqual(["start@5"]);
    expect(hear(ROOM, 30)).toEqual(["pause@9", "said@30"]);
    // "Ja" is no longer than this.
    hear(0.015, 7);
    expect(hear(ROOM, 30)).toEqual(["pause@9", "said@30"]);
    expect(utterances.map((utterance) => utterance?.speechMs)).toEqual([400, 280]);
  });

  it("tells pauses from speech over a steady noise, and the noise is neither", () => {
    const { hear } = conversation();
    expect(hear(HUM, 200)).toEqual([]);
    expect(hear(0.025, 20)).toEqual([]);
    hear(HUM, 100);
    expect(hear(VOICE, 10)).toEqual(["start@5"]);
    expect(hear(HUM, 12)).toEqual(["pause@9"]);
    expect(hear(VOICE, 5)).toEqual(["resume@1"]);
    expect(hear(HUM, 40)).toEqual(["pause@9", "said@30"]);
  });

  it("tells of the end of a sentence at once over a noise that began during the assistant's voice", () => {
    const { instance, hear, utterances } = conversation();
    instance.setBargeIn(true);
    hear(ROOM, 50);
    expect(hear(HUM, 150)).toEqual([]);
    expect(hear(VOICE, 10)).toEqual(["start@3"]);
    instance.setBargeIn(false);
    expect(hear(HUM, 1_500)).toEqual(["pause@9", "said@30"]);
    expect(utterances[0]!.speechMs).toBe(400);
  });

  it("counts and records the voice, not a loud room it is heard in", async () => {
    const { hear, utterances } = conversation();
    hear(0.02, 300);
    hear(VOICE, 10);
    hear(0.02, 30);
    expect(utterances.at(-1)!.speechMs).toBe(400);
    expect((await samplesOf(utterances.at(-1)!)).length / FRAME).toBe(12 + 10 + 30);
  });

  it("is done with a steady noise within seconds, however loud it is", () => {
    for (const noise of [0.02, 0.1]) {
      const told = conversation().hear(noise, 1_500);
      expect(told.map((event) => event.split("@")[0])).toEqual(["start", "pause", "said"]);
      expect(Number(told[2]!.split("@")[1])).toBeLessThan(150);
    }
  });
});

/** A sound of `ms` at `level` as a microphone delivers it, `shift` samples into a frame; what the recorder tells of it. */
function atMicrophone({ rate, ms, level, shift, bargeIn }: { rate: number; ms: number; level: number; shift: number; bargeIn: boolean }): string[] {
  const size = frameLength(rate);
  const told: string[] = [];
  const instance = new UtteranceRecorder({
    onSpeechStart: () => told.push("start"),
    onPause: () => told.push("pause"),
    onUtterance: (utterance) => told.push(utterance ? "said" : "nothing"),
  }, { endSilenceMs: 1_200 }, rate);
  instance.listen();
  instance.setBargeIn(bargeIn);
  const from = 20 * size + shift;
  const to = from + Math.round((rate * ms) / 1_000);
  for (let at = 0; at < 2.6 * rate; at += size) {
    // As loud as its samples' root mean square: every other one is negative.
    instance.push(Float32Array.from({ length: size }, (_, index) => (at + index >= from && at + index < to ? level : ROOM) * (index % 2 ? 1 : -1)));
  }
  return told;
}

describe("frameLength", () => {
  it("is a power of two, and as long as at an ordinary rate or shorter", () => {
    expect([8_000, 16_000, 24_000, 32_000, 44_100, 48_000, 96_000].map(frameLength)).toEqual([256, 512, 1_024, 1_024, 2_048, 2_048, 4_096]);
  });
});

// A headset may give 16 or 24 kHz.
describe.each([48_000, 44_100, 32_000, 24_000, 16_000])("a short word at a microphone's %i samples a second", (rate) => {
  const shifts = Array.from({ length: 16 }, (_, index) => (index * frameLength(rate)) / 16);

  it("is kept wherever it falls between the frames", () => {
    for (const ms of [215, 230, 250]) for (const shift of shifts) {
      expect(atMicrophone({ rate, ms, level: 0.1, shift, bargeIn: false })).toEqual(["start", "pause", "said"]);
    }
  });

  it("interrupts the assistant wherever it falls between the frames, and a knock is never something said", () => {
    for (const shift of shifts) {
      expect(atMicrophone({ rate, ms: 175, level: 0.1, shift, bargeIn: true })).toEqual(["start", "pause", "said"]);
      expect(atMicrophone({ rate, ms: 90, level: 0.1, shift, bargeIn: true })).not.toContain("said");
      expect(atMicrophone({ rate, ms: 40, level: 0.1, shift, bargeIn: true })).toEqual([]);
    }
  });
});

describe("how much of a recording is speech", () => {
  it("includes a beginning that is only just louder than a noisy room", () => {
    const { hear, utterances } = conversation();
    hear(0.008, 200);
    expect(hear(0.022, 3)).toEqual([]);
    hear(VOICE, 10);
    hear(0.008, 30);
    expect(utterances[0]!.speechMs).toBe(13 * 40);
  });
});

describe("the mic button", () => {
  it("records to the pause it was given and tells of nothing before", () => {
    const { instance, hear, utterances } = conversation();
    instance.record(800);
    expect(hear(VOICE, 15)).toEqual([]);
    expect(hear(ROOM, 15)).toEqual([]);
    expect(hear(VOICE, 5)).toEqual([]);
    expect(hear(ROOM, 40)).toEqual(["said@20"]);
    expect(utterances[0]).toMatchObject({ speechMs: 800, sinceSnapshot: true });
    expect(instance.mode).toBe("paused");
    expect(hear(VOICE, 20)).toEqual([]);
  });

  it("takes a sound for a cough that a conversation takes for a short answer", () => {
    const { instance, hear } = conversation();
    instance.record(800);
    hear(VOICE, 7);
    expect(hear(ROOM, 20)).toEqual(["nothing@20"]);
  });
});

describe("VoiceCapture", () => {
  class FakeNode {
    to: FakeNode | null = null;
    /** Of the one in the audio thread. */
    port = { onmessage: null as ((event: { data: Float32Array }) => void) | null, told: [] as unknown[], postMessage(what: unknown) { this.told.push(what); } };
    connect(to: FakeNode): FakeNode { this.to = to; return to; }
    disconnect(): void { this.to = null; }
  }
  const nodes: FakeNode[] = [];
  const made = () => { nodes.push(new FakeNode()); return nodes.at(-1)!; };
  const context = {
    state: "running",
    sampleRate: 16_000,
    destination: new FakeNode(),
    createMediaStreamSource: vi.fn(made),
    audioWorklet: { addModule: vi.fn(async (_url: string) => undefined) },
    resume: vi.fn(async () => { context.state = "running"; }),
  };
  /** The microphones the browser has given, each with two tracks. */
  let microphones: Array<{ stopped: number }> = [];
  /** The tracks of the last one. */
  let tracks: Array<{ stop: () => void; onended?: () => void }> = [];
  /** What the browser waits for before it gives one. */
  let permission: Promise<void> = Promise.resolve();
  const getUserMedia = async () => {
    await permission;
    const microphone = { stopped: 0 };
    microphones.push(microphone);
    const track = { stop: () => { microphone.stopped += 1; } };
    const own = [track, { ...track }];
    tracks = own;
    return { getTracks: () => own };
  };
  const capture = (events: Partial<ConstructorParameters<typeof VoiceCapture>[0]> = {}, options: Partial<VoiceCaptureOptions> = {}) =>
    new VoiceCapture({ onUtterance: () => undefined, ...events }, { endSilenceMs: 1_200, ...options });
  const worklet = vi.fn((_context: unknown, _name: string, _options: AudioWorkletNodeOptions) => made());
  let buffer = new Float32Array(512);
  const deliver = (processor: FakeNode, level: number, count: number) => {
    for (let index = 0; index < count; index += 1) {
      processor.port.onmessage!({ data: buffer.slice().fill(level) });
    }
  };
  const connected = () => nodes.filter((node) => node.to !== null).length;

  /** What the app is told of the page's microphone. */
  const told: boolean[] = [];

  beforeEach(() => {
    nodes.length = 0;
    microphones = [];
    told.length = 0;
    context.sampleRate = 16_000;
    buffer = new Float32Array(512);
    permission = Promise.resolve();
    vi.stubGlobal("window", { AudioContext: function AudioContext() { return context; } });
    vi.stubGlobal("AudioWorkletNode", function AudioWorkletNode(...made: Parameters<typeof worklet>) { return worklet(...made); });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("starlingDesktop", { microphone: (open: boolean) => { told.push(open); } });
  });
  afterAll(() => { vi.unstubAllGlobals(); });

  it("hears what the browser gives it, silently, until it is closed: then nothing stays open or connected", async () => {
    const levels: number[] = [];
    const utterances: Array<Utterance | null> = [];
    const instance = capture({ onLevel: (level) => levels.push(level), onUtterance: (utterance) => utterances.push(utterance) });
    for (let round = 1; round <= 2; round += 1) {
      nodes.length = 0;
      await instance.open();
      await instance.open();
      expect(microphones).toHaveLength(round);
      expect(instance.isOpen).toBe(true);
      expect(worklet).toHaveBeenLastCalledWith(context, "microphone", expect.objectContaining({ channelCount: 1, processorOptions: { length: 512 } }));
      const [source, processor] = nodes as [FakeNode, FakeNode];
      expect([source.to, processor.to]).toEqual([processor, context.destination]);
      instance.listen();
      deliver(processor, VOICE, 10);
      expect(levels.at(-1)).toBeCloseTo(0.8);
      deliver(processor, ROOM, 40);
      expect(utterances).toHaveLength(round);
      expect((await samplesOf(utterances.at(-1)!)).filter((sample) => sample > 0.1 * 0x7fff)).toHaveLength(10 * 512);

      // Closed in the middle of a sentence, which is not in what is said the next time.
      deliver(processor, VOICE, 10);
      instance.close();
      instance.close();
      expect(microphones.map((microphone) => microphone.stopped)).toEqual(new Array(round).fill(2));
      expect(connected()).toBe(0);
      expect([processor.port.onmessage, processor.port.told]).toEqual([null, ["close"]]);
      expect(instance.isOpen).toBe(false);
    }
  });

  it("tells when the microphone is taken away, and not of one that was closed", async () => {
    const lost = vi.fn();
    const instance = capture({ onLost: lost });
    await instance.open();
    const [first] = tracks;
    instance.close();
    first!.onended!();
    await instance.open();
    first!.onended!();
    expect(lost).not.toHaveBeenCalled();
    tracks[0]!.onended!();
    expect(lost).toHaveBeenCalledTimes(1);
    instance.close();
  });

  it("ends a recording with what was heard when the microphone is taken away, unless somebody is told of that", async () => {
    for (const onLost of [undefined, vi.fn()]) {
      const utterances: Array<Utterance | null> = [];
      const instance = capture({ onUtterance: (utterance) => utterances.push(utterance), ...(onLost ? { onLost } : {}) });
      await instance.open();
      instance.record();
      deliver(nodes.at(-1)!, VOICE, 20);
      for (const { onended } of tracks) onended!();
      expect(utterances.map((utterance) => utterance?.speechMs)).toEqual(onLost ? [] : [640]);
      instance.close();
    }
  });

  it("wakes the page's context, without which nothing is heard", async () => {
    context.state = "suspended";
    const instance = capture();
    await instance.open();
    expect(context.state).toBe("running");
    instance.close();
  });

  it("leaves no microphone open when it is closed while the browser still asks for permission", async () => {
    let allow = () => undefined as void;
    permission = new Promise<void>((resolve) => { allow = resolve; });
    const instance = capture();
    const opened = instance.open();
    instance.close();
    allow();
    await opened;
    expect(microphones).toEqual([{ stopped: 2 }]);
    expect(instance.isOpen).toBe(false);
    expect(connected()).toBe(0);
    await instance.open();
    expect(instance.isOpen).toBe(true);
    instance.close();
  });

  it("has one microphone open at most, though it was opened twice before the browser gave one", async () => {
    const instance = capture();
    await Promise.all([instance.open(), instance.open()]);
    expect(microphones.map((microphone) => microphone.stopped)).toEqual([2, 0]);
    instance.close();
    expect(microphones.map((microphone) => microphone.stopped)).toEqual([2, 2]);
  });

  it("gives back a microphone that the page's context cannot read", async () => {
    context.createMediaStreamSource.mockImplementationOnce(() => { throw new Error("Different sample rates"); });
    const instance = capture();
    await expect(instance.open()).rejects.toThrow("Different sample rates");
    expect(microphones).toEqual([{ stopped: 2 }]);
    expect(instance.isOpen).toBe(false);
    expect(told).toEqual([true, false]);
  });

  it("does not open the microphone when the part that is to read it is not to be had, and looks for that again under another address: a browser never asks twice for one", async () => {
    vi.resetModules();
    const { VoiceCapture: OfANewPage } = await import("./voiceCapture");
    context.audioWorklet.addModule.mockClear();
    const instance = new OfANewPage({ onUtterance: () => undefined }, { endSilenceMs: 1_200 });
    for (let again = 0; again < 2; again += 1) {
      context.audioWorklet.addModule.mockImplementationOnce(async () => { throw new Error("No such file"); });
      await expect(instance.open()).rejects.toThrow("No such file");
      expect([microphones, instance.isOpen, told]).toEqual([[], false, []]);
    }
    await instance.open();
    expect(instance.isOpen).toBe(true);
    expect(context.audioWorklet.addModule.mock.calls).toEqual([[WORKLET], [`${WORKLET}?again=1`], [`${WORKLET}?again=2`]]);
    instance.close();
  });

  it("asks for the microphone in the click itself once that part is there: Safari takes no later call for the click's", async () => {
    const instance = capture();
    await instance.open();
    instance.close();
    context.audioWorklet.addModule.mockClear();
    const asks = vi.fn(getUserMedia);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: asks } });
    const opened = instance.open();
    expect(asks).toHaveBeenCalledTimes(1);
    await opened;
    expect(context.audioWorklet.addModule).not.toHaveBeenCalled();
    instance.close();
  });

  it("tells the desktop app while it is open, which does not listen beside it then", async () => {
    const instance = capture();
    await instance.open();
    expect(told).toEqual([true]);
    instance.close();
    instance.close();
    expect(told).toEqual([true, false]);
  });

  it("records for the mic button what it hears from the first moment on", async () => {
    const utterances: Array<Utterance | null> = [];
    const instance = capture({ onUtterance: (utterance) => utterances.push(utterance) });
    await instance.open();
    instance.record();
    deliver(nodes[1]!, 0.4, 20);
    instance.finish();
    instance.close();
    expect(utterances[0]?.speechMs).toBeGreaterThan(500);
  });

  describe("called by a wake word another microphone has heard", () => {
    const WORD = 0.2;
    const REQUEST = 0.4;
    const LIVE = 0.6;
    /** Sound of these levels, each for so many seconds. */
    const sound = (rate: number, word: number, ...parts: Array<[level: number, seconds: number]>): HeardSound =>
      ({ samples: Float32Array.from(parts.flatMap(([level, seconds]) => Array<number>(Math.round(seconds * rate)).fill(level))), rate, word, clear: true });
    /** Two seconds of the room, the word, and the request right after it. */
    const called = (rate = 16_000) => sound(rate, 2.7, [ROOM, 2], [WORD, 0.7], [ROOM, 0.2], [REQUEST, 0.6]);

    /** Until this microphone has heard something as well, it is the other one that hears what is said. */
    async function onlyOnceItHears(soundBefore: () => Promise<HeardSound | null>) {
      await new Promise((done) => setTimeout(done, 5));
      if (vi.isMockFunction(soundBefore)) expect(soundBefore).not.toHaveBeenCalled();
    }
    /** Half a second of this microphone: then the other one is asked. */
    const enough = () => Math.ceil((0.5 * context.sampleRate) / buffer.length);
    /** Opens a microphone that hears `level` while the sound from before is fetched, and listens. That is asked for `late` frames after it could have been. */
    async function opened(soundBefore: () => Promise<HeardSound | null>, level = LIVE, late = 0) {
      const starts = vi.fn();
      const utterances: Array<Utterance | null> = [];
      const instance = capture({ onSpeechStart: starts, onUtterance: (utterance) => utterances.push(utterance) }, { soundBefore });
      const open = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      const processor = nodes[1]!;
      deliver(processor, level, enough() - 1);
      await onlyOnceItHears(soundBefore);
      deliver(processor, level, 1 + late);
      await new Promise((done) => setTimeout(done, 5));
      deliver(processor, level, 3 - late);
      await open;
      expect(starts).not.toHaveBeenCalled();
      instance.listen();
      return { instance, processor, utterances, starts };
    }
    /** The levels in a recording one after the other, each with its share in seconds, but for the room and the edges between two levels. */
    async function levelsIn(utterance: Utterance): Promise<Array<[number, number]>> {
      const levels: Array<[number, number]> = [];
      for (const sample of await samplesOf(utterance)) {
        const level = Math.round((sample / 0x7fff) * 100) / 100;
        if (level !== WORD && level !== REQUEST && level !== LIVE) continue;
        if (levels.at(-1)?.[0] !== level) levels.push([level, 0]);
        levels.at(-1)![1] += 1 / 16_000;
      }
      return levels.filter(([, seconds]) => seconds > 0.01).map(([level, seconds]) => [level, Math.round(seconds * 100) / 100]);
    }

    it.each([[16_000, 512], [48_000, 2_048]])("records what was said since as if it had been open all along, at %d samples a second", async (rate, length) => {
      context.sampleRate = rate;
      buffer = new Float32Array(length);
      const fetched = vi.fn(async () => called());
      const { instance, processor, utterances, starts } = await opened(fetched);
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(starts).toHaveBeenCalledTimes(1);
      deliver(processor, LIVE, 6);
      deliver(processor, ROOM, 60);
      instance.close();
      expect(utterances).toHaveLength(1);
      // Where nothing shows how the two belong together, the other one's sound ends when it was asked for.
      expect(await levelsIn(utterances[0]!)).toEqual([[WORD, 0.7], [REQUEST, 0.6], [LIVE, Math.round((9 * length * 100) / rate) / 100]]);
    });

    it("records nothing twice when the page was busy and asks late, and waits for an answer that takes its time", async () => {
      const { instance, processor, utterances } = await opened(async () => { await new Promise((done) => setTimeout(done, 30)); return called(); }, LIVE, 3);
      deliver(processor, LIVE, 6);
      deliver(processor, ROOM, 60);
      instance.close();
      expect(await levelsIn(utterances[0]!)).toEqual([[WORD, 0.7], [REQUEST, 0.6], [LIVE, 0.19]]);
    });

    /** Whether this recording is a part of what was to be heard in the room, with nothing missing and nothing there twice. */
    async function isPartOf(room: Float32Array, utterance: Utterance): Promise<boolean> {
      const recorded = await samplesOf(utterance);
      const fits = (start: number, index: number): boolean => Math.abs(recorded[index]! / 0x7fff - room[start + index]!) < 0.001;
      // Its loudest sample first: where it is quiet, its beginning fits nearly everywhere.
      const loudest = [...recorded.keys()].reduce((best, index) => (Math.abs(recorded[index]!) > Math.abs(recorded[best]!) ? index : best), 0);
      return [...room.keys()].some((start) => fits(start, loudest) && recorded.every((_, index) => fits(start, index)));
    }
    /** A second of quiet, then they speak for three, and it is quiet again. */
    const spoken = (rate: number) => Float32Array.from([...voice(1, rate).map((sample) => sample * 0.002), ...voice(3, rate, 1), ...voice(2, rate, 4).map((sample) => sample * 0.002)]);

    it.each([
      ["as fast as the other one", 0],
      ["a third of a second behind it, as on a busy computer", -0.35],
      ["a whole second behind it", -0.99],
      ["a little before it", 0.08],
    ])("goes on exactly where the other one ends, %s", async (_how, before) => {
      const rate = context.sampleRate;
      const room = spoken(rate);
      const [asked, heardAlready] = [2 * rate, enough() * buffer.length];
      let at = asked - heardAlready + Math.round(before * rate);
      const hear = (processor: FakeNode, frames: number) => { for (let index = 0; index < frames; index += 1, at += buffer.length) processor.port.onmessage!({ data: room.slice(at, at + buffer.length) }); };
      const utterances: Array<Utterance | null> = [];
      const soundBefore = async (): Promise<HeardSound> => ({ samples: room.slice(0, asked), rate, word: 0.5, clear: true });
      const instance = capture({ onUtterance: (utterance) => utterances.push(utterance) }, { soundBefore });
      const open = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      hear(nodes[1]!, enough());
      await open;
      instance.listen();
      hear(nodes[1]!, Math.floor((room.length - at) / buffer.length));
      instance.close();
      expect(utterances[0]!.audio.size / 2 / rate).toBeGreaterThan(3);
      expect(await isPartOf(room, utterances[0]!)).toBe(true);
    });

    it.each([
      ["in the middle of their words, which the browser still damps for it", 3],
      ["in a quiet moment, right before their first word", 2],
    ])("has everything they say once when it opens %s", async (_when, at) => {
      const rate = context.sampleRate;
      const quiet = new Float32Array(2 * rate);
      const room = Float32Array.from([...quiet, ...voice(3, rate, 1), ...quiet]);
      const asked = at * rate;
      const hear = (from: number, to: number, loud = 1) => { for (let at = from; at + buffer.length <= to; at += buffer.length) nodes[1]!.port.onmessage!({ data: room.slice(at, at + buffer.length).map((sample) => sample * loud) }); };
      const utterances: Array<Utterance | null> = [];
      const soundBefore = async (): Promise<HeardSound> => ({ samples: room.slice(0, asked), rate, word: 0.5, clear: true });
      const instance = capture({ onUtterance: (utterance) => utterances.push(utterance) }, { soundBefore });
      const open = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      hear(asked - enough() * buffer.length, asked, 0);
      await open;
      instance.listen();
      hear(asked, room.length);
      instance.close();
      expect(utterances[0]!.audio.size / 2 / rate).toBeGreaterThan(3);
      expect(await isPartOf(room, utterances[0]!)).toBe(true);
    });

    it("closed while it was still behind the other one, it leaves out nothing the next time", async () => {
      const said = voice(3, 16_000);
      const soundBefore = vi.fn<() => Promise<HeardSound | null>>(async () => null).mockImplementationOnce(async () => ({ samples: said, rate: 16_000, word: 0.5, clear: true }));
      const utterances: Array<Utterance | null> = [];
      const instance = capture({ onUtterance: (utterance) => utterances.push(utterance) }, { soundBefore });
      const first = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      for (let at = 2 * 16_000; at < 2 * 16_000 + enough() * 512; at += 512) nodes[1]!.port.onmessage!({ data: said.slice(at, at + 512) });
      await first;
      instance.listen();
      instance.close();
      utterances.length = 0;
      nodes.length = 0;
      const second = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      deliver(nodes[1]!, LIVE, enough());
      await second;
      instance.listen();
      deliver(nodes[1]!, ROOM, 60);
      instance.close();
      expect(await levelsIn(utterances[0]!)).toEqual([[LIVE, 0.51]]);
    });

    it("begins nothing with the word itself, whose end may still be heard when it was recognised", async () => {
      const { instance, processor, utterances, starts } = await opened(async () => sound(16_000, 2.7, [ROOM, 2], [WORD, 0.79], [ROOM, 0.3]), ROOM);
      deliver(processor, ROOM, 60);
      expect(starts).not.toHaveBeenCalled();
      expect(utterances).toEqual([]);
      deliver(processor, LIVE, 20);
      deliver(processor, ROOM, 60);
      instance.close();
      expect(await levelsIn(utterances[0]!)).toEqual([[LIVE, 0.64]]);
    });

    it("has a single short word that is said in the same breath", async () => {
      const { instance, processor, utterances } = await opened(async () => sound(16_000, 2.7, [ROOM, 2], [WORD, 0.7], [ROOM, 0.1], [REQUEST, 0.12], [ROOM, 0.3]), ROOM);
      deliver(processor, ROOM, 60);
      instance.close();
      expect(await levelsIn(utterances[0]!)).toEqual([[WORD, 0.7], [REQUEST, 0.12]]);
    });

    it("has it as well when it comes only now, whatever the assistant has said meanwhile", async () => {
      const { instance, processor, utterances } = await opened(async () => sound(16_000, 2.7, [ROOM, 2], [WORD, 0.7], [ROOM, 0.1]), ROOM);
      instance.setBargeIn(true);
      instance.setBargeIn(false);
      deliver(processor, LIVE, 5);
      deliver(processor, ROOM, 60);
      instance.close();
      expect(await levelsIn(utterances[0]!)).toEqual([[WORD, 0.7], [LIVE, 0.16]]);
    });

    it.each([
      ["when it comes later", 60, 0],
      ["after a longer thing they said right away", 0, 20],
    ])("takes as brief a sound for a knock, as always, %s", async (_when, quiet, said) => {
      const { instance, processor, utterances, starts } = await opened(async () => sound(16_000, 2.7, [ROOM, 2], [WORD, 0.7], [ROOM, 0.1]), ROOM);
      deliver(processor, LIVE, said);
      deliver(processor, ROOM, quiet || 50);
      instance.setBargeIn(false);
      const before = starts.mock.calls.length;
      expect(utterances).toHaveLength(before);
      deliver(processor, LIVE, 5);
      deliver(processor, ROOM, 60);
      instance.close();
      expect([before, starts.mock.calls.length]).toEqual(said ? [1, 1] : [0, 0]);
    });

    it.each([
      ["nothing is known of it", async () => null],
      ["it cannot be had", async () => { throw new Error("The ear is gone"); }],
    ])("goes by what it hears itself when %s", async (_why, soundBefore) => {
      const { instance, processor, utterances } = await opened(soundBefore);
      deliver(processor, LIVE, 6);
      deliver(processor, ROOM, 60);
      instance.close();
      // Half a second until it asked, 3 frames until it had its answer, and the 6.
      expect(await levelsIn(utterances[0]!)).toEqual([[LIVE, 0.8]]);
    });

    describe("and time goes by", () => {
      beforeEach(() => { vi.useFakeTimers(); });
      afterEach(() => { vi.useRealTimers(); });
      /** Opens a microphone that has heard so many frames by now. */
      async function opening(soundBefore: () => Promise<HeardSound | null>, frames: number) {
        nodes.length = 0;
        const utterances: Array<Utterance | null> = [];
        const opens = vi.fn();
        const instance = capture({ onUtterance: (utterance) => utterances.push(utterance) }, { soundBefore });
        void instance.open().then(opens);
        await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
        deliver(nodes[1]!, LIVE, frames);
        return { instance, opens, utterances };
      }

      it("does not wait for it for long once it was asked for", async () => {
        const { instance, opens, utterances } = await opening(() => new Promise(() => undefined), enough());
        await vi.advanceTimersByTimeAsync(1_499);
        expect(opens).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(opens).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        instance.listen();
        deliver(nodes[1]!, ROOM, 60);
        instance.close();
        expect(await levelsIn(utterances[0]!)).toEqual([[LIVE, 0.51]]);
      });

      it("has what was said when the browser takes seconds to begin with the microphone", async () => {
        const soundBefore = vi.fn(async () => called());
        const { instance, opens, utterances } = await opening(soundBefore, 0);
        await vi.advanceTimersByTimeAsync(4_900);
        expect([soundBefore.mock.calls.length, opens.mock.calls.length]).toEqual([0, 0]);
        deliver(nodes[1]!, LIVE, enough());
        await vi.waitFor(() => { expect(opens).toHaveBeenCalled(); });
        instance.listen();
        deliver(nodes[1]!, LIVE, 10);
        deliver(nodes[1]!, ROOM, 60);
        instance.close();
        expect(await levelsIn(utterances[0]!)).toEqual([[WORD, 0.7], [REQUEST, 0.6], [LIVE, 0.32]]);
      });

      it("has it even when that takes too long", async () => {
        const soundBefore = vi.fn(async () => called());
        const { instance, opens, utterances } = await opening(soundBefore, 0);
        await vi.advanceTimersByTimeAsync(5_000);
        expect([soundBefore.mock.calls.length, opens.mock.calls.length]).toEqual([1, 1]);
        instance.listen();
        deliver(nodes[1]!, LIVE, 10);
        deliver(nodes[1]!, ROOM, 60);
        instance.close();
        expect(await levelsIn(utterances[0]!)).toEqual([[WORD, 0.7], [REQUEST, 0.6], [LIVE, 0.32]]);
      });

      it("records nothing twice when it has heard too little to tell where the two belong together", async () => {
        const rate = context.sampleRate;
        const room = spoken(rate);
        const asked = 2 * rate;
        const { instance, opens, utterances } = await opening(async () => ({ samples: room.slice(0, asked), rate, word: 0.5, clear: true }), 0);
        const hear = (from: number, to: number) => { for (let at = from; at + 512 <= to; at += 512) nodes[1]!.port.onmessage!({ data: room.slice(at, at + 512) }); };
        const begins = asked - 6 * 512;
        hear(begins, asked);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(opens).toHaveBeenCalled();
        instance.listen();
        hear(asked, room.length);
        instance.close();
        vi.useRealTimers();
        expect(await isPartOf(room, utterances[0]!)).toBe(true);
      });

      it("closed before it heard anything, it is done, and leaves that sound to the next one", async () => {
        const soundBefore = vi.fn(async () => called());
        const { instance, opens } = await opening(soundBefore, 0);
        instance.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(opens).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(soundBefore).not.toHaveBeenCalled();
      });
    });

    it("asks for it anew each time it is opened, and leaves nothing of one that was closed meanwhile", async () => {
      let hand = (_sound: HeardSound | null) => undefined as void;
      const soundBefore = vi.fn(() => new Promise<HeardSound | null>((resolve) => { hand = resolve; }));
      const utterances: Array<Utterance | null> = [];
      const instance = capture({ onUtterance: (utterance) => utterances.push(utterance) }, { soundBefore });
      const first = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      deliver(nodes[1]!, LIVE, enough());
      await vi.waitFor(() => { expect(soundBefore).toHaveBeenCalledTimes(1); });
      const handFirst = hand;
      instance.close();
      nodes.length = 0;
      const second = instance.open();
      await vi.waitFor(() => { expect(nodes).toHaveLength(2); });
      deliver(nodes[1]!, ROOM, enough());
      await vi.waitFor(() => { expect(soundBefore).toHaveBeenCalledTimes(2); });
      hand(null);
      await second;
      handFirst(called());
      await first;
      instance.listen();
      deliver(nodes[1]!, LIVE, 10);
      deliver(nodes[1]!, ROOM, 60);
      instance.close();
      expect(await levelsIn(utterances[0]!)).toEqual([[LIVE, 0.32]]);
    });
  });
});
