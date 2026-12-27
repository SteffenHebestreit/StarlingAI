import { describe, expect, it } from "vitest";
import { AvatarLife, type AvatarMood, type AvatarPose } from "./avatarLife";

/** Chance that is the same in every run. */
function chance(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16_807) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

const FRAME = 1_000 / 30;

/** Every frame of `seconds` of its life. */
function watch(life: AvatarLife, seconds: number, mood: AvatarMood, from = 0): Array<AvatarPose & { now: number; wakesAt: number }> {
  return Array.from({ length: Math.round((seconds * 1_000) / FRAME) }, (_, index) => {
    const now = from + index * FRAME;
    return { ...life.at(now, mood), now, wakesAt: life.wakesAt };
  });
}

const MOODS = ["rest", "listening", "working", "waiting", "speaking"] as const;
const AXES = ["yaw", "pitch", "roll"] as const;

describe("AvatarLife", () => {
  it.each(MOODS)("turns its head without a jump and never so far that it shows it is one picture: %s", (mood) => {
    const frames = watch(new AvatarLife(chance(7)), 300, mood);
    for (const axis of AXES) {
      expect(Math.max(...frames.map((frame) => Math.abs(frame[axis])))).toBeLessThan(6);
      expect(new Set(frames.map((frame) => Math.sign(Math.round(frame[axis]))))).toContain(1);
      const steps = frames.slice(1).map((frame, index) => frame[axis] - frames[index]![axis]);
      expect(Math.max(...steps.map(Math.abs))).toBeLessThan(0.7);
      // Nor does its speed jump: a head has weight.
      expect(Math.max(...steps.slice(1).map((step, index) => Math.abs(step - steps[index]!)))).toBeLessThan(0.3);
    }
    expect(frames.every(({ brow }) => brow >= 0 && brow <= 1)).toBe(true);
  });

  it("blinks every few seconds, with the eyes shut for a moment", () => {
    const life = new AvatarLife(chance(3));
    const frames = Array.from({ length: 60_000 }, (_, now) => life.at(now, "rest").closed);
    const shut = frames.flatMap((closed, now) => (closed === 1 ? [now] : []));
    expect(shut.length).toBeGreaterThan(9);
    expect(shut.length).toBeLessThan(26);
    const gaps = shut.slice(1).map((now, index) => now - shut[index]!);
    expect(Math.max(...gaps)).toBeLessThan(6_100);
    // The lids are down for a tenth of a second and up for the rest.
    expect(frames.filter((closed) => closed > 0.5).length / shut.length).toBeCloseTo(80, -1);
    expect(frames.filter((closed) => closed > 0).length / shut.length).toBeLessThan(161);
  });

  it("holds still between two poses, and says when it will move again", () => {
    const frames = watch(new AvatarLife(chance(5)), 120, "rest");
    const asleep = frames.filter(({ now, wakesAt }) => wakesAt > now);
    expect(asleep.length / frames.length).toBeGreaterThan(0.4);
    for (const [index, { now, wakesAt }] of frames.entries()) {
      if (wakesAt <= now) continue;
      // Until then every frame would be the same one.
      const { closed, yaw, pitch, roll, brow } = frames[index]!;
      for (const next of frames.slice(index + 1).filter((frame) => frame.now < wakesAt)) expect(next).toMatchObject({ closed, yaw, pitch, roll, brow });
    }
  });

  it("needs no frames in between: it takes up where it was after a long time without any", () => {
    const life = new AvatarLife(chance(9));
    const before = watch(life, 20, "rest").at(-1)!;
    const after = life.at(3_600_000, "rest");
    for (const axis of AXES) expect(Math.abs(after[axis] - before[axis])).toBeLessThan(1);
    expect(life.wakesAt).toBeLessThanOrEqual(3_600_000);
  });

  it("answers at once when something else goes on, and moves most while it speaks", () => {
    const life = new AvatarLife(chance(11));
    const rest = watch(life, 60, "rest");
    const still = rest.at(-1)!;
    const listening = watch(life, 1, "listening", still.now + FRAME);
    expect(Math.abs(listening.at(-1)!.roll)).toBeGreaterThan(1.2);
    const way = (frames: AvatarPose[]) => frames.slice(1).reduce((sum, frame, index) => sum + Math.abs(frame.yaw - frames[index]!.yaw), 0);
    expect(way(watch(new AvatarLife(chance(11)), 60, "speaking"))).toBeGreaterThan(2.5 * way(rest));
    // At work it looks down.
    const pitch = (mood: AvatarMood) => watch(new AvatarLife(chance(2)), 120, mood).reduce((sum, frame) => sum + frame.pitch, 0) / 3_600;
    expect(pitch("working")).toBeGreaterThan(pitch("rest") + 2);
  });

  it("holds its head still for whoever asked for less movement, and still blinks", () => {
    const life = new AvatarLife(chance(13));
    const moving = watch(life, 30, "speaking").at(-1)!;
    expect(AXES.some((axis) => moving[axis] !== 0)).toBe(true);
    life.calm = true;
    const [first, ...calm] = watch(life, 60, "speaking", moving.now + 5_000);
    expect(first).toMatchObject({ pitch: 0, brow: 0 });
    expect(calm.every(({ yaw, pitch, roll, brow }) => Math.abs(yaw) + Math.abs(pitch) + Math.abs(roll) + brow === 0)).toBe(true);
    expect(calm.some(({ closed }) => closed > 0.5)).toBe(true);
  });
});
