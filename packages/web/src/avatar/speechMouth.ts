/**
 * How far the avatar's mouth opens while it speaks, read off the voice as it is played.
 *
 * Open vowels are what is loud between 700 and 2000 Hz. The hiss of an s lies above that and the hum
 * of an n below it, and both are made with the mouth nearly shut. Against openings worked out from
 * the words of two recorded sentences, this band came closest of eight that were tried.
 *
 * It tells how far the mouth is open and not which sound it makes: whether the lips are round or
 * wide was not to be had from the sound in the same recordings.
 */
import type { SpeechStream } from "../speech/speechStream";

/** Hz. */
const BAND_FROM = 700;
const BAND_TO = 2_000;
/** The band's loudness is taken for every so many seconds of the voice. */
const STEP_SECONDS = 0.01;
/** So many dB below the voice's loud level the mouth is shut. */
const RANGE_DB = 28;
/** The opening at the loud level, and the furthest one. The widest mouth of a picture is a shout. */
const LOUD_OPENING = 0.75;
const WIDEST = 0.9;
/** Above 1: what is half as loud opens the mouth less than half. */
const CURVE = 1.5;
/** The spread of the bell curve the openings are blended with: a mouth does not jump. */
const SOFT_SECONDS = 0.03;
/** The mouth is ahead of its sound, and a frame is seen a moment after it is drawn. */
const AHEAD_SECONDS = 0.04;
/** So much of a clip is taken in for one drawing: all of a long one at once would hold up the page. */
const PART_SECONDS = 2;

/** The share of a voice that is quieter than its loud level. */
const LOUD_SHARE = 0.92;
/** What is so many dB below the loudest sound is a pause and says nothing about the voice. */
const PAUSE_DB = 40;
/** After so many levels, five seconds of the voice, all before them count half: another voice is soon measured by itself. */
const REMEMBERED = 500;
const QUIETEST_DB = 90;

/** How loud this page's voice is where it is loud, from all that was heard of it: a clip's first word is measured by the ones before. */
class LoudLevel {
  /** How often each level was there, from 0 dB down. */
  private counts = new Array<number>(QUIETEST_DB + 1).fill(0);
  private total = 0;
  private known: number | null = null;

  add(level: number): void {
    const below = Math.min(QUIETEST_DB, Math.max(0, Math.round(-level)));
    this.counts[below]! += 1;
    this.total += 1;
    this.known = null;
    if (this.total < 2 * REMEMBERED) return;
    this.counts = this.counts.map((count) => count / 2);
    this.total /= 2;
  }

  get level(): number {
    if (this.known !== null) return this.known;
    const loudest = Math.max(0, this.counts.findIndex((count) => count > 0));
    const voice = this.counts.slice(loudest, loudest + PAUSE_DB);
    let louder = (1 - LOUD_SHARE) * voice.reduce((sum, count) => sum + count, 0);
    const below = voice.findIndex((count) => (louder -= count) <= 0);
    this.known = -(loudest + Math.max(0, below));
    return this.known;
  }
}

/** The loudness of one clip's band, as far as the clip has arrived. */
class BandLevels {
  readonly levels: number[] = [];
  /** The samples of one level. */
  readonly size: number;
  /** The filter: a band-pass of the second order, 0 dB at the middle of the band. */
  private readonly gain: number;
  private readonly back: readonly [number, number];
  private before: [x1: number, x2: number, y1: number, y2: number] = [0, 0, 0, 0];
  private taken = 0;
  private energy = 0;
  private filled = 0;

  constructor(readonly stream: SpeechStream) {
    const { sampleRate } = stream;
    this.size = Math.max(1, Math.round(sampleRate * STEP_SECONDS));
    const middle = Math.sqrt(BAND_FROM * BAND_TO);
    const turn = (2 * Math.PI * middle) / sampleRate;
    const width = (Math.sin(turn) * (BAND_TO - BAND_FROM)) / (2 * middle);
    this.gain = width / (1 + width);
    this.back = [(-2 * Math.cos(turn)) / (1 + width), (1 - width) / (1 + width)];
  }

  /** Takes in what has arrived since: up to `second`, and beyond it no more than one part. */
  listen(loud: LoudLevel, second: number): void {
    const { length, sampleRate } = this.stream;
    const to = Math.min(length, Math.max(Math.ceil(second * sampleRate), this.taken + PART_SECONDS * sampleRate));
    if (this.taken === to) return;
    const samples = this.stream.read(this.taken, to);
    this.taken = to;
    let [x1, x2, y1, y2] = this.before;
    for (const sample of samples) {
      // One that is no number would stay in the filter for good.
      const x = Number.isFinite(sample) ? sample : 0;
      const y = this.gain * (x - x2) - this.back[0] * y1 - this.back[1] * y2;
      [x2, x1, y2, y1] = [x1, x, y1, y];
      this.energy += y * y;
      this.filled += 1;
      if (this.filled < this.size) continue;
      const level = 10 * Math.log10(this.energy / this.size + 1e-12);
      this.levels.push(level);
      loud.add(level);
      this.energy = 0;
      this.filled = 0;
    }
    this.before = [x1, x2, y1, y2];
  }
}

export class SpeechMouth {
  private readonly loud = new LoudLevel();
  private clip: BandLevels | null = null;

  /** How far the mouth is open, from 0 to 1, while `second` of `stream` is heard. */
  openAt(stream: SpeechStream, second: number): number {
    if (this.clip?.stream !== stream) this.clip = new BandLevels(stream);
    const { clip, loud } = this;
    clip.listen(loud, second + AHEAD_SECONDS + 4 * SOFT_SECONDS);
    // The middle of a step is what its level belongs to.
    const place = ((second + AHEAD_SECONDS) * stream.sampleRate) / clip.size - 0.5;
    const spread = SOFT_SECONDS / STEP_SECONDS;
    let sum = 0;
    let weights = 0;
    for (let step = Math.ceil(place - 3 * spread); step <= place + 3 * spread; step += 1) {
      const weight = Math.exp(-0.5 * ((step - place) / spread) ** 2);
      weights += weight;
      const level = clip.levels[step];
      if (level === undefined) continue;
      const share = Math.max(0, (level - loud.level) / RANGE_DB + 1);
      sum += weight * Math.min(WIDEST, LOUD_OPENING * share ** CURVE);
    }
    return sum / weights;
  }
}

/** A number from 0 to 1 for a whole number, always the same one. */
const scattered = (count: number, of: number): number => {
  const value = Math.sin(count * 12.9898 + of * 78.233) * 43_758.5453;
  return value - Math.floor(value);
};

/** Syllables in a second of speech. */
const SYLLABLES = 4.6;

/** Whether the mouth stays shut for a syllable, as it does between two phrases. */
const silent = (syllable: number): boolean => syllable < 0 || scattered(syllable, 1) < 0.12;

/**
 * An opening for a voice whose sound the page never gets, the browser's own: syllables at the pace
 * of speech, no two alike, now and then a pause. It fits the voice in its length only.
 */
export function inventedOpening(second: number): number {
  const place = Math.max(0, second) * SYLLABLES;
  const syllable = Math.floor(place);
  const peak = silent(syllable) ? 0 : 0.3 + 0.35 * scattered(syllable, 2);
  // Between two syllables of a phrase the mouth narrows and does not shut.
  const next = place - syllable < 0.5 ? syllable : syllable + 1;
  const valley = silent(next - 1) || silent(next) ? 0 : 0.05 + 0.2 * scattered(next, 3);
  return valley + (peak - valley) * Math.sin(Math.PI * (place - syllable)) ** 2;
}
