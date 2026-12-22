import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UtteranceRecorder, VoiceCapture, frameLength, type SpeechSnapshot, type Utterance, type VoiceCaptureOptions } from "./voiceCapture";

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
    gain = { value: 1 };
    onaudioprocess: ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null = null;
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
    createScriptProcessor: vi.fn((_size: number) => made()),
    createGain: made,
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
  const capture = (events: Partial<ConstructorParameters<typeof VoiceCapture>[0]> = {}) => new VoiceCapture({ onUtterance: () => undefined, ...events }, { endSilenceMs: 1_200 });
  /** The one buffer in which the browser hands over every frame. */
  const buffer = new Float32Array(512);
  const deliver = (processor: FakeNode, level: number, count: number) => {
    for (let index = 0; index < count; index += 1) {
      buffer.fill(level);
      processor.onaudioprocess!({ inputBuffer: { getChannelData: () => buffer } });
    }
  };
  const connected = () => nodes.filter((node) => node.to !== null).length;

  beforeEach(() => {
    nodes.length = 0;
    microphones = [];
    permission = Promise.resolve();
    vi.stubGlobal("window", { AudioContext: function AudioContext() { return context; } });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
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
      expect(context.createScriptProcessor).toHaveBeenLastCalledWith(512, 1, 1);
      const [source, processor, mute] = nodes as [FakeNode, FakeNode, FakeNode];
      expect([source.to, processor.to, mute.to]).toEqual([processor, mute, context.destination]);
      expect(mute.gain.value).toBe(0);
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
      expect(processor.onaudioprocess).toBeNull();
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
  });
});
