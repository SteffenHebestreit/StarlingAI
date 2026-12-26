import { describe, expect, it } from "vitest";
import { SpeechStream } from "../speech/speechStream";
import { AvatarActor, heard, type AvatarFace, type AvatarVoice } from "./avatarActor";
import type { AvatarState } from "./avatarFormat";

const RATE = 16_000;
const FRAME = 1_000 / 30;
/** Three seconds of a vowel. */
const stream = SpeechStream.of(Float32Array.from({ length: 3 * RATE }, (_, index) => 0.3 * Math.sin((2 * Math.PI * 1_200 * index) / RATE)), RATE);

/** Lets it act for `seconds`, told each time what is heard after so many of them. */
function act(actor: AvatarActor, from: number, seconds: number, voice: (gone: number) => AvatarVoice) {
  return Array.from({ length: Math.round((seconds * 1_000) / FRAME) }, (_, index) => {
    const now = from + index * FRAME;
    return { ...actor.at(now, voice((index * FRAME) / 1_000), "rest"), now, nextAt: actor.nextAt };
  });
}

describe("AvatarActor", () => {
  it("speaks with its mouth while the voice is heard, and shuts it in a moment when that is cut off", () => {
    const actor = new AvatarActor(() => 0.5);
    const speaking = act(actor, 0, 1.5, (second) => ({ stream, second }));
    expect(speaking.at(-1)!.open).toBeGreaterThan(0.7);
    // Neither opens nor shuts in one frame.
    expect(speaking[1]!.open).toBeLessThan(0.4);
    // How the lips are formed is not to be had from the sound.
    expect(speaking.every(({ colour }) => colour === 0)).toBe(true);
    const after = act(actor, speaking.at(-1)!.now + FRAME, 0.3, () => null);
    expect(after[0]!.open).toBeGreaterThan(0.3);
    expect(after.at(-1)!.open).toBe(0);
  });

  it("forms the words of a voice whose text is known, with its sound or without", () => {
    for (const voice of [{}, { words: [[0, 0]] as const }, { stream }]) {
      const speaking = act(new AvatarActor(() => 0.5), 0, 1, (second) => ({ text: "Du", language: "de", second, ...voice }));
      expect(Math.min(...speaking.map(({ colour }) => colour)), Object.keys(voice).join()).toBeLessThan(-0.7);
      expect(Math.max(...speaking.map(({ open }) => open)), Object.keys(voice).join()).toBeGreaterThan(0.25);
    }
  });

  it("moves its mouth to the browser's voice, whose sound nobody has", () => {
    const actor = new AvatarActor(() => 0.5);
    const speaking = act(actor, 5_000, 4, () => "unknown");
    expect(Math.max(...speaking.map(({ open }) => open))).toBeGreaterThan(0.4);
    expect(new Set(speaking.map(({ open }) => open.toFixed(3))).size).toBeGreaterThan(60);
    expect(act(actor, 9_000, 0.5, () => null).at(-1)!.open).toBe(0);
  });

  it("takes a mouth as an interface gives it, on the scale of its pictures, and lets go of it like of any other", () => {
    const actor = new AvatarActor(() => 0.5);
    const given = act(actor, 0, 0.5, (second) => ({ open: second < 0.2 ? 0.1 : 0.9, colour: second < 0.2 ? 1 : -1 }));
    expect(given.map(({ open }) => open)).toEqual(given.map((_, index) => (index < 6 ? 0.1 : 0.9)));
    expect(given.map(({ colour }) => colour)).toEqual(given.map((_, index) => (index < 6 ? 1 : -1)));
    const after = act(actor, 500, 0.3, () => null);
    expect(after[0]!.open).toBeGreaterThan(0.4);
    expect(after[0]!.colour).toBeLessThan(-0.2);
    expect(after.at(-1)).toMatchObject({ open: 0, colour: 0 });
    expect(actor.at(900, { open: 7, colour: -3 }, "rest")).toMatchObject({ open: 1, colour: -1 });
    expect(actor.at(930, { open: Number.NaN }, "rest")).toMatchObject({ open: 0, colour: 0 });
  });

  it("adds what else a face brings to what it does by itself, no further than a head may turn", () => {
    const poses = (face: Partial<AvatarFace>, calm = false) => {
      const actor = new AvatarActor(() => 0.5);
      actor.calm = calm;
      return act(actor, 0, 3, () => ({ open: 0.5, ...face }));
    };
    const [own, more] = [poses({}), poses({ pitch: 3, brow: 0.5, yaw: 40, closed: 1, roll: Number.NaN })];
    expect(more.every(({ pitch }, index) => Math.abs(pitch - own[index]!.pitch - 3) < 1e-9)).toBe(true);
    expect(more.every(({ brow }, index) => Math.abs(brow - own[index]!.brow - 0.5) < 1e-9)).toBe(true);
    expect(more.map(({ roll }) => roll)).toEqual(own.map(({ roll }) => roll));
    expect(own.at(-1)!.yaw).not.toBe(0);
    expect(more.at(-1)).toMatchObject({ yaw: 9, closed: 1 });
    // A viewer who asked for less movement keeps a head that holds still.
    expect(poses({ pitch: 3, brow: 0.5, yaw: 40, closed: 1 }, true).at(-1)).toMatchObject({ pitch: 0, brow: 0, yaw: 0, closed: 1 });
  });

  it("lets go of what a face has added as of the mouth, and rests after it", () => {
    const actor = new AvatarActor(() => 0.5);
    const held = act(actor, 0, 1, () => ({ open: 0.3, pitch: 6, roll: 4, brow: 0.6, closed: 0.8 })).at(-1)!;
    const after = act(actor, 1_000, 0.8, () => null);
    for (const [name, step] of [["pitch", 2], ["roll", 2], ["brow", 0.12], ["closed", 0.12]] as const) {
      const way = [held, ...after].map((state) => state[name]);
      expect(Math.max(...way.slice(1).map((value, index) => Math.abs(value - way[index]!))), `${name} jumps`).toBeLessThan(step);
      expect(Math.abs(way.at(-1)!), `${name} stays`).toBeLessThan(held[name] / 3);
    }
    expect(act(actor, 1_800, 4, () => null).some(({ now, nextAt }) => nextAt > now)).toBe(true);
  });

  it("holds its head like somebody who speaks while it speaks, and between two sentences", () => {
    const actor = new AvatarActor(() => 0.5);
    let now = 0;
    const tilt = (seconds: number, voice: AvatarVoice) => {
      let state: AvatarState | null = null;
      for (const end = now + seconds * 1_000; now < end; now += FRAME) state = actor.at(now, voice, "listening");
      return Math.abs(state!.roll);
    };
    expect(tilt(4, null)).toBeGreaterThan(2);
    expect(tilt(2, "unknown")).toBeLessThan(1.3);
    expect(tilt(0.5, null)).toBeLessThan(1.3);
    expect(tilt(1.5, null)).toBeGreaterThan(2);
  });

  it("nods with a shut mouth without taking itself for speaking", () => {
    const actor = new AvatarActor(() => 0.5);
    let state = actor.at(0, null, "listening");
    for (let now = FRAME; now < 5_000; now += FRAME) state = actor.at(now, { open: 0, pitch: 3 }, "listening");
    // The tilt of somebody who listens; who speaks holds the head straighter.
    expect(Math.abs(state.roll)).toBeGreaterThan(2);
    expect(state.pitch).toBeGreaterThan(3);
  });

  it("does not rest before it has let go of a nod", () => {
    // Nothing of its own moves so soon.
    const actor = new AvatarActor(() => 0.5);
    act(actor, 0, 0.3, () => ({ open: 0, pitch: 6 }));
    const after = act(actor, 300, 1, () => null);
    expect(after.filter(({ now, nextAt }) => nextAt > now).every(({ pitch }) => pitch === 0)).toBe(true);
    expect(after.at(-1)!.nextAt).toBeGreaterThan(after.at(-1)!.now);
  });

  it("stays in its part between two sentences, and needs no drawing once it rests", () => {
    const actor = new AvatarActor(() => 0.5);
    act(actor, 0, 1, (second) => ({ stream, second }));
    const after = act(actor, 1_000, 8, () => null);
    const awake = after.filter(({ now, nextAt }) => nextAt <= now);
    expect(after.slice(0, 15).every(({ now, nextAt }) => nextAt <= now)).toBe(true);
    expect(awake.length).toBeLessThan(after.length * 0.7);
    expect(after.at(-1)!.nextAt).toBeGreaterThan(after.at(-1)!.now);
  });
});

it.each<[string, AvatarVoice, AvatarVoice]>([
  ["nothing", null, null],
  ["a voice whose sound the page never gets", "unknown", "unknown"],
  ["a sound and the place in it", { stream, second: 1 }, { stream, second: 1 }],
  ["a sound without a place in it", { stream, second: Number.NaN }, "unknown"],
  ["a clip that is not there yet", { stream: null!, second: 0 }, null],
  ["a text without its sound", { text: "Du", second: 1 }, { text: "Du", second: 1 }],
  ["no text and no sound", { text: "", second: 1 }, null],
  ["a mouth", { open: 0.3 }, { open: 0.3 }],
  ["a mouth that is shut", { open: 0 }, null],
  ["the level of a silent player", { open: 0.01, colour: 0 }, null],
  ["a nod in between", { open: 0, pitch: 2 }, { open: 0, pitch: 2 }],
])("hears in what an interface says: %s", (_, said, voice) => {
  expect(heard(said)).toEqual(voice);
});
