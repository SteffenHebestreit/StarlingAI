/**
 * The avatar's part in what goes on: the mouth follows the voice, the rest follows its mood.
 * Free of the page: it is told the time and what is heard, and says what to draw and when next.
 */
import type { HeardNow } from "../speech/audioOutput";
import type { AvatarState } from "./avatarFormat";
import { AvatarLife, type AvatarMood } from "./avatarLife";
import { SpeechMouth, inventedOpening } from "./speechMouth";

/**
 * A face as an interface gives it that knows what its own voice says. `open` and `colour` are the
 * mouth's, as they are. Anything else, a nod or raised brows at a stressed word, comes on top of what
 * the avatar does by itself, so nothing jumps where it begins and ends.
 */
export type AvatarFace = Pick<AvatarState, "open"> & Partial<AvatarState>;

/**
 * What is heard now: a place in a sound the page has, the face to it, or "unknown" for a voice whose
 * sound the page never gets, like the browser's own. Null while nobody speaks.
 */
export type AvatarVoice = HeardNow | AvatarFace | "unknown" | null;

/** Less than this of anything is nothing: a level read off a player is 0 in silence, or not quite. */
const NOTHING = 0.02;

const isFace = (voice: AvatarVoice): voice is AvatarFace => voice !== null && typeof voice === "object" && "open" in voice;

/** What an interface says is heard, without what would do harm: a face at rest and a clip that is not there yet are silence, a sound without a place in it is not known. */
export function heard(voice: AvatarVoice): AvatarVoice {
  if (!voice || voice === "unknown") return voice;
  if (isFace(voice)) return Object.values(voice).some((value) => Math.abs(value) > NOTHING) ? voice : null;
  if (!voice.stream) return null;
  return Number.isFinite(voice.second) ? voice : "unknown";
}

/** Of the way from shut to open, per second: a voice that is cut off shuts the mouth in a moment, not in one frame. */
const MOUTH_SPEED = 10;
/** Of the way from one end to the other, per second, for the rest that a face has added: a head is heavier than a mouth. */
const LETS_GO = 3;
/** Between two sentences the avatar stays in its part for so long. */
const PAUSE_MS = 600;

/** What a face may add to, and how far that goes. A head turned further shows that it is one picture. */
const ADDED = [["closed", 0, 1], ["brow", 0, 1], ["yaw", -9, 9], ["pitch", -9, 9], ["roll", -9, 9]] as const;

/** `value` on its way to `wanted`, no further than `most`. */
const towards = (value: number, wanted: number, most: number): number => value + Math.min(most, Math.max(-most, wanted - value));

const within = (value: number, from: number, to: number): number => Math.min(to, Math.max(from, value));
const orNone = (value: number | undefined): number => (Number.isFinite(value) ? value! : 0);

export class AvatarActor {
  private readonly mouth = new SpeechMouth();
  private readonly life: AvatarLife;
  private open = 0;
  private colour = 0;
  /** What a face adds, and what is left of that after it. */
  private readonly added = { closed: 0, brow: 0, yaw: 0, pitch: 0, roll: 0 };
  private last: number | null = null;
  private spokeAt = -Infinity;
  /** Since when a voice of unknown sound is heard. */
  private began: number | null = null;
  private busy = false;

  constructor(random: () => number = Math.random) {
    this.life = new AvatarLife(random);
  }

  /** Whether the viewer asked for less movement: the head holds still then. */
  set calm(calm: boolean) {
    this.life.calm = calm;
  }

  /** What it looks like at `now`, in milliseconds, which only ever grows. */
  at(now: number, voice: AvatarVoice, mood: Exclude<AvatarMood, "speaking">): AvatarState {
    const seconds = Math.min(0.1, (now - (this.last ?? now)) / 1_000);
    this.last = now;
    this.began = voice === "unknown" ? this.began ?? now : null;
    const face = isFace(voice) ? voice : null;
    if (face) {
      // Whoever gives the mouth knows how it moves.
      this.open = within(orNone(face.open), 0, 1);
      this.colour = within(orNone(face.colour), -1, 1);
    } else {
      let open = 0;
      if (this.began !== null) open = inventedOpening((now - this.began) / 1_000);
      else if (voice && typeof voice === "object" && "stream" in voice) open = this.mouth.openAt(voice.stream, voice.second);
      this.open = towards(this.open, open, MOUTH_SPEED * seconds);
      // The sound does not tell the shape of the lips (speechMouth.ts). From round to wide is twice the way.
      this.colour = towards(this.colour, 0, 2 * MOUTH_SPEED * seconds);
    }
    if (voice && !(face && this.open <= NOTHING)) this.spokeAt = now;
    const speaking = now - this.spokeAt < PAUSE_MS;
    const state = { ...this.life.at(now, speaking ? "speaking" : mood), open: this.open, colour: this.colour };
    for (const [name, from, to] of ADDED) {
      const { added } = this;
      added[name] = face ? within(orNone(face[name]), from, to) : towards(added[name], 0, LETS_GO * (to - from) * seconds);
      if (name === "closed" || !this.life.calm) state[name] = within(state[name] + added[name], from, to);
    }
    this.busy = speaking || face !== null || this.open > 0 || this.colour !== 0 || Object.values(this.added).some((left) => left !== 0);
    return state;
  }

  /** When it has to be drawn again, unless a voice begins or its mood changes: at once while it moves. */
  get nextAt(): number {
    return this.busy ? this.last ?? 0 : this.life.wakesAt;
  }
}
