/**
 * What the lips show of speech: the sounds a viewer can tell apart by looking, the shape the mouth
 * has for each, and how one shape becomes the next.
 *
 * A mouth does not stand still for a sound and then jump to the next one. Every sound pulls it
 * towards its own shape, from a little before it begins until a little after it ends, each with a
 * strength of its own: a b shuts the lips whatever is around it, but a t leaves them as the vowels
 * beside it want them, which is why "Tür" is round from its first letter on. The mouth is where
 * those pulls balance (the dominance functions of Cohen and Massaro, 1993).
 */

/** Sounds with the same lips are one here: b, p and m, or t, d and n. */
export type Sound =
  | "A" /* Tag, father */ | "AE" /* spät, cat */ | "E" /* See, bed */ | "I" /* Liebe, see */
  | "O" /* Rose, go */ | "OE" /* schön */ | "U" /* gut, moon */ | "UE" /* über */
  | "UH" /* bitte, the */ | "ER" /* bird */
  | "M" /* m, b, p */ | "F" /* f, v, the German w */ | "W" /* the English w */
  | "SH" /* Schiff, ship, chip, jam */ | "S" /* s, z */ | "CH" /* ich */ | "TH" /* this */
  | "T" /* t, d, n */ | "L" | "R" | "K" /* k, g, ng, ach */ | "H" | "J" /* ja, yes */
  | "_" /* a pause */;

/** A sound in its place, in seconds. */
export interface SoundSpan {
  readonly sound: Sound;
  readonly start: number;
  readonly end: number;
}

/** The two numbers the avatar's mouth is drawn from (avatarFormat.ts). */
export interface MouthShape {
  /** 0 shut, 1 as wide as it goes. */
  open: number;
  /** -1 round as for "oo", 0 plain, 1 wide as for "ee". */
  colour: number;
}

interface Pull extends Readonly<MouthShape> {
  /** How hard the sound holds each of the two, where a vowel holds with 1. */
  readonly holdsOpen: number;
  readonly holdsColour: number;
  /** For how long its pull is felt before it begins and after it ends, in seconds. */
  readonly lead: number;
  readonly lag: number;
}

const vowel = (open: number, colour: number, holds = 1): Pull => ({ open, colour, holdsOpen: holds, holdsColour: holds, lead: 0.07, lag: 0.05 });
const consonant = (open: number, holdsOpen: number, colour = 0, holdsColour = 0.1, lead = 0.035, lag = 0.03): Pull =>
  ({ open, colour, holdsOpen, holdsColour, lead, lag });

const PULLS: Readonly<Record<Sound, Pull>> = {
  A: vowel(0.9, 0),
  AE: vowel(0.72, 0.45),
  E: vowel(0.56, 0.68),
  I: vowel(0.34, 0.95),
  O: vowel(0.66, -0.85),
  OE: vowel(0.48, -0.75),
  U: vowel(0.32, -1),
  UE: vowel(0.3, -0.95),
  UH: vowel(0.36, 0, 0.5),
  ER: vowel(0.4, -0.3, 0.8),
  M: consonant(0, 12, 0, 0.3, 0.03, 0.025),
  F: consonant(0.1, 8, 0.1, 0.5, 0.03, 0.025),
  W: consonant(0.14, 3, -1, 3, 0.05, 0.035),
  SH: consonant(0.14, 2.2, -0.75, 2.5, 0.05, 0.035),
  S: consonant(0.09, 2.5, 0.55, 0.8),
  CH: consonant(0.14, 2, 0.65, 0.8),
  TH: consonant(0.2, 1.6, 0.1, 0.4),
  T: consonant(0.2, 1),
  L: consonant(0.24, 1),
  R: consonant(0.3, 0.7),
  K: consonant(0.3, 0.7),
  H: consonant(0.36, 0.3, 0, 0.05, 0.03, 0.03),
  J: consonant(0.3, 0.7, 0.9, 0.3),
  // Shut, but free to be round already for what comes.
  _: { open: 0, colour: 0, holdsOpen: 1, holdsColour: 0.4, lead: 0.05, lag: 0.06 },
};

/** A sound is reached in its middle and already gives way towards its ends: by this much of its length, and no more than so many seconds. */
const EDGE = 0.3;
const EDGE_SECONDS = 0.025;
/** Round lips are made early and let go late: their pull is felt so much longer. */
const ROUND_REACH = 1.6;
/** Beyond so many leads or lags nothing is felt any more. */
const FELT = 3;
const FURTHEST = FELT * ROUND_REACH * Math.max(...Object.values(PULLS).map(({ lead, lag }) => Math.max(lead, lag)));

/** Where the first span begins that ends after `second`. */
function firstEndingAfter(spans: readonly SoundSpan[], second: number): number {
  let [from, to] = [0, spans.length];
  while (from < to) {
    const middle = (from + to) >> 1;
    if (spans[middle]!.end < second) from = middle + 1;
    else to = middle;
  }
  return from;
}

/** Lips that touch cannot be drawn wide without showing the teeth: they are no wider than so many times their opening. */
const WIDE_FOR_OPENING = 6;

/** Quiet for so long, the mouth shuts. A voice that goes on sooner has made no pause, comma or not. */
const PAUSE_SECONDS = 0.03;

/** The mouth at `second` of a speech whose sounds are `spans`, one after the other. Where there is none, it is shut. */
export function mouthAt(spans: readonly SoundSpan[], second: number): MouthShape {
  let [open, opens, colour, colours] = [0, 0, 0, 0];
  const feel = (sound: Sound, start: number, end: number): void => {
    if (sound === "_" && end - start < PAUSE_SECONDS) return;
    const pull = PULLS[sound];
    const edge = Math.min(EDGE * (end - start), EDGE_SECONDS);
    // How far away the sound is, in its own leads or lags; 0 in its middle.
    const away = Math.max(0, (start + edge - second) / pull.lead, (second - end + edge) / pull.lag);
    if (away >= FELT * ROUND_REACH) return;
    const opening = pull.holdsOpen * Math.exp(-(away ** 2));
    const colouring = pull.holdsColour * Math.exp(-((away / (pull.colour < 0 ? ROUND_REACH : 1)) ** 2));
    open += opening * pull.open;
    opens += opening;
    colour += colouring * pull.colour;
    colours += colouring;
  };

  const first = firstEndingAfter(spans, second - FURTHEST);
  let quietSince = spans[first - 1]?.end ?? -Infinity;
  for (let at = first; quietSince - FURTHEST <= second; at += 1) {
    const { sound, start, end } = spans[at] ?? { sound: "_" as const, start: Infinity, end: Infinity };
    feel("_", quietSince, start);
    if (start - FURTHEST > second) break;
    feel(sound, start, end);
    quietSince = end;
  }
  const opening = open / opens;
  return { open: opening, colour: Math.min(colour / colours, WIDE_FOR_OPENING * opening) };
}
