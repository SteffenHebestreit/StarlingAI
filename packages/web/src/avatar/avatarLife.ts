/**
 * What keeps the avatar from looking like a photograph: its head, its brows and its blinks.
 *
 * It takes a pose, holds it for a while and takes another. In between nothing moves, so the page
 * need not draw: `wakesAt` says when something will move next. How often it changes its pose, and
 * into what, follows from what is going on: while it speaks it moves most, while it listens it
 * tilts its head, while it works it looks down, as at something on the desk.
 *
 * Time and chance are passed in.
 */
import type { AvatarState } from "./avatarFormat";

/** What the avatar does, apart from its mouth. */
export type AvatarMood = "rest" | "listening" | "working" | "waiting" | "speaking";

export type AvatarPose = Omit<AvatarState, "open" | "colour">;

type Range = readonly [from: number, to: number];

interface Manner {
  /** Degrees: the face to one side, down (up is negative), and the head's tilt. Which side is chance. */
  yaw: Range;
  pitch: Range;
  roll: Range;
  /** Raised brows, 0 to 1. */
  brow: Range;
  /** Milliseconds from one pose to the next. */
  every: Range;
  /** How briskly it moves, in 1/s: a pose is under way for seven to eight times 1 / this. */
  pace: number;
}

// A head turned by more than about nine degrees shows that it is one picture.
const MANNERS: Readonly<Record<AvatarMood, Manner>> = {
  rest: { yaw: [0, 3.5], pitch: [-1, 1.5], roll: [0, 1.5], brow: [0, 0.1], every: [4_500, 9_500], pace: 2.6 },
  listening: { yaw: [0, 1.5], pitch: [-0.5, 1], roll: [1.8, 3.5], brow: [0.15, 0.35], every: [2_800, 6_000], pace: 3.4 },
  working: { yaw: [1.5, 5], pitch: [2, 4.5], roll: [0, 1.2], brow: [0, 0.1], every: [3_500, 7_500], pace: 2.6 },
  waiting: { yaw: [0, 1.5], pitch: [0, 1.2], roll: [2.2, 4], brow: [0.35, 0.6], every: [3_500, 7_000], pace: 3 },
  speaking: { yaw: [0, 3.5], pitch: [-1.2, 2.6], roll: [0, 2.2], brow: [0, 0.4], every: [700, 2_100], pace: 5 },
};

const BLINK_EVERY: Range = [2_500, 6_000];
/** Now and then one blink follows another. */
const TWICE = 0.12;
const TWICE_AFTER = 260;
const CLOSING_MS = 60;
const OPENING_MS = 100;

/** The still time after the page has drawn it for the first time. */
const FIRST_POSE: Range = [1_200, 3_000];

/** A value on its way to another one, without a jump in its speed even when it is sent somewhere else. */
class Glide {
  value = 0;
  private speed = 0;

  constructor(private target = 0) {}

  to(target: number): void {
    this.target = target;
  }

  /** `pace` in 1/s. The exact path of a critically damped spring, whatever the time between two frames. */
  step(seconds: number, pace: number): void {
    const away = this.value - this.target;
    const push = this.speed + pace * away;
    const left = Math.exp(-pace * seconds);
    this.value = this.target + (away + push * seconds) * left;
    this.speed = (this.speed - pace * push * seconds) * left;
  }

  /** Whether it has arrived; then it is there, and stays. */
  rest(near: number): boolean {
    if (Math.abs(this.value - this.target) > near || Math.abs(this.speed) > near) return false;
    this.value = this.target;
    this.speed = 0;
    return true;
  }

  /** At once. */
  jump(): void {
    this.value = this.target;
    this.speed = 0;
  }
}

export class AvatarLife {
  private readonly yaw = new Glide();
  private readonly pitch = new Glide();
  private readonly roll = new Glide();
  private readonly brow = new Glide();
  private mood: AvatarMood | null = null;
  private last: number | null = null;
  private poseAt = 0;
  private blinkAt = 0;
  private blinkBegan = -Infinity;
  /** Whether nothing but time passes until `wakesAt`. */
  private still = true;

  /** @param calm the viewer asked for less movement: it blinks, and holds its head still. */
  constructor(private readonly random: () => number = Math.random, public calm = false) {}

  /** The pose at `now`, in milliseconds, which only ever grows. */
  at(now: number, mood: AvatarMood): AvatarPose {
    if (this.last === null) {
      this.poseAt = now + this.between(FIRST_POSE);
      this.blinkAt = now + this.between(BLINK_EVERY);
    } else if (mood !== this.mood) {
      this.poseAt = now;
    }
    // A page that was not drawn for a while goes on where it was; it does not make up for it.
    const seconds = Math.min(0.1, (now - (this.last ?? now)) / 1_000);
    this.last = now;
    this.mood = mood;
    const manner = MANNERS[mood];
    if (now >= this.poseAt) {
      this.take(manner);
      this.poseAt = now + this.between(manner.every);
    }
    if (now >= this.blinkAt) {
      this.blinkBegan = now;
      this.blinkAt = now + (this.random() < TWICE ? TWICE_AFTER : this.between(BLINK_EVERY));
    }
    const parts = [this.yaw, this.pitch, this.roll, this.brow];
    for (const part of parts) {
      if (this.calm) part.jump();
      else part.step(seconds, manner.pace);
    }
    const arrived = [this.yaw, this.pitch, this.roll].map((part) => part.rest(0.02)).concat(this.brow.rest(0.005)).every(Boolean);
    const closed = this.lids(now - this.blinkBegan);
    this.still = arrived && closed === 0 && now - this.blinkBegan >= CLOSING_MS;
    return { closed, yaw: this.yaw.value, pitch: this.pitch.value, roll: this.roll.value, brow: this.brow.value };
  }

  /** When it moves next by itself: at once while a movement is under way. */
  get wakesAt(): number {
    return this.still ? Math.min(this.poseAt, this.blinkAt) : (this.last ?? 0);
  }

  private take(manner: Manner): void {
    const side = () => (this.random() < 0.5 ? -1 : 1);
    this.yaw.to(this.calm ? 0 : side() * this.between(manner.yaw));
    this.pitch.to(this.calm ? 0 : this.between(manner.pitch));
    this.roll.to(this.calm ? 0 : side() * this.between(manner.roll));
    this.brow.to(this.calm ? 0 : this.between(manner.brow));
  }

  private lids(since: number): number {
    const share = since < CLOSING_MS ? since / CLOSING_MS : 1 - (since - CLOSING_MS) / OPENING_MS;
    const closed = Math.min(1, Math.max(0, share));
    return closed * closed * (3 - 2 * closed);
  }

  private between([from, to]: Range): number {
    return from + (to - from) * this.random();
  }
}
