/**
 * When each sound of a known text is heard in the voice that says it. The text tells which sounds
 * come and in what order, the voice when.
 *
 * Every step of the voice is measured in four bands. That is enough to tell kinds of sounds apart: an
 * s is loud in the highest only, an open vowel up to the second, of an m the lowest is left, and a
 * pause is as quiet as this voice ever gets. The sounds are laid along the voice where they fit it
 * best, each about as long as it usually is at this voice's pace.
 *
 * The voice may still be arriving. All ways the text may have gone so far are led on together, step by
 * step, and the best one by now says where the sounds are: a wrong turn is left again as soon as the
 * voice tells better.
 */
import type { SpeechStream } from "../speech/speechStream";
import type { Sound, SoundSpan } from "./mouthShapes";
import type { SaidSound } from "./speechSounds";

const STEP_SECONDS = 0.01;
/** Hz. */
const BANDS: ReadonlyArray<readonly [from: number, to: number]> = [[80, 600], [700, 1_700], [1_800, 3_200], [3_800, 7_800]];

/** How loud the bands are, in dB against the voice's loud level, and by how much each of them varies. */
type Likeness = readonly [number, number, number, number, varies: number];
/**
 * Measured in 720 sentences of four voices, three women and a man, German and English. What is said with
 * the voice as well as without it, like d and t, has a likeness for each.
 */
const LIKE: Readonly<Record<Sound, readonly Likeness[]>> = {
  A: [[-8, -7, -20, -37, 3.5]], AE: [[-7, -13, -20, -35, 4]], E: [[-4, -18, -17, -34, 3.5]], I: [[-5, -23, -22, -36, 4]],
  O: [[-5, -11, -30, -43, 4]], OE: [[-5, -17, -23, -40, 3.5]], U: [[-7, -18, -35, -46, 5]], UE: [[-5, -23, -26, -43, 4]],
  UH: [[-6, -17, -24, -38, 4.5]], ER: [[-3, -13, -22, -44, 3]],
  M: [[-6, -27, -38, -49, 4], [-33, -42, -44, -47, 6]], F: [[-16, -34, -39, -45, 5], [-37, -33, -31, -35, 4.5]], W: [[-11, -27, -44, -49, 6]],
  SH: [[-32, -24, -16, -17, 6]], S: [[-22, -36, -36, -27, 6.5], [-40, -36, -33, -19, 4.5]], CH: [[-33, -34, -24, -23, 7]],
  TH: [[-13, -33, -37, -44, 5], [-38, -41, -40, -41, 4]], T: [[-6, -28, -38, -48, 4], [-34, -40, -39, -37, 7]],
  L: [[-6, -22, -31, -41, 5]], R: [[-12, -20, -29, -42, 5.5]], K: [[-27, -32, -36, -42, 8.5]], H: [[-19, -24, -30, -39, 6.5]], J: [[-10, -31, -30, -38, 5]],
  _: [[-99, -99, -99, -99, 3]], // as quiet as it gets
};

/** So many steps are taken in for one drawing at most. */
const PART = 25;
/** And no fewer than this, unless the voice ends. */
const FEWEST = 10;
/** More at once where the voice is ahead of them: it went on while the page was hidden and nothing was drawn. */
const LATE_PART = 200;
/** The voice is measured by so many of its last steps: how loud it gets, and how quiet in every band. */
const LATELY = 500;
/** So much of them may be louder still, or quieter. */
const EXTREMES = 0.05;
/** dB against the loud level. The noise in a pause lies between these two, or it is none. */
const QUIETEST = -55;
const NOISIEST = -22;
/** dB of full scale. What does not change is noise, and the voice is still to come, unless it is louder than this. */
const STEADY = -30;

/** How badly a step of the voice fits a sound, at most: one that is wrong in the text must not decide. The next four are in the same measure. */
const WORST = 18;
/** So much is added for a sound e times as long as expected, or as short. */
const LENGTH = 20;
/** For a pause that the text does not have. */
const PAUSE = 80;
/** For every sound that is left when the voice is over. */
const UNSAID = 20;
/** A way that fits so much worse than the best one is given up. */
const GIVEN_UP = 200;
/** Times its expected length no sound is longer: where the voice says more than the text, the mouth must not stand still. */
const LONGEST = 3;
/** The pace that a way had before a sound counts like so many steps. */
const PACE_STEPS = 45;
/** The last sound before a pause lasts so many times as long as the text tells. */
const LINGERS = 1.5;

/** The mouth is a little ahead of what is heard, and on its way to the next sound: up to there nothing is moved any more. */
const SETTLED_SECONDS = 0.1;
/** While there is a pause the next sound is at least so many steps away: the lips do not get ready for it yet. */
const NOT_YET = 20;

/** How loud a band is in every `size` of the samples, in dB. */
function bandLevels(samples: Float32Array, size: number, sampleRate: number, from: number, to: number): number[] {
  // A band-pass of the second order, gone through twice.
  const middle = Math.sqrt(from * to);
  // At a low sampling rate the highest band is beyond what there is: it listens at the upper end then.
  const turn = Math.min(3, (2 * Math.PI * middle) / sampleRate);
  const width = (Math.sin(turn) * (to - from)) / (2 * middle);
  const [gain, back1, back2] = [width / (1 + width), (-2 * Math.cos(turn)) / (1 + width), (1 - width) / (1 + width)];
  /** What is still to come of the last samples, in the next one and in the one after: of the first pass, y, and of the second, z. */
  let [y1, y2, z1, z2] = [0, 0, 0, 0];
  const levels: number[] = [];
  for (let at = 0; at < samples.length;) {
    let energy = 0;
    for (const end = at + size; at < end; at += 1) {
      // One that is no number would stay in the filter.
      const x = Number.isFinite(samples[at]) ? gain * samples[at]! : 0;
      const y = x + y1;
      y1 = y2 - back1 * y;
      y2 = -x - back2 * y;
      const z = gain * y + z1;
      z1 = z2 - back1 * z;
      z2 = -gain * y - back2 * z;
      energy += z * z;
    }
    levels.push(10 * Math.log10(energy / size));
  }
  return levels;
}

/** One way the text may have gone: into a sound, after the one before it had ended. In steps. */
interface Way {
  /** How badly the voice fits it so far. */
  misfit: number;
  readonly began: number;
  readonly ended: number;
  /** How long the voice makes its sounds, where 1 is as usual. */
  readonly pace: number;
  /** The way when the sound before began. */
  readonly before?: Way;
}
const NOWHERE: Way = { misfit: Infinity, began: 0, ended: 0, pace: 1 };

/** A sound of the text, in steps. */
interface Expected {
  readonly sound: Sound;
  readonly usual: number;
  /** The pause that the text has before it. */
  readonly pause: number;
  /** The ways that are in it, and the best one that is in a pause before it. */
  ways: Way[];
  rest: Way;
}

/** Of a sound that is so many times as long as expected. */
const lengthMisfit = (times: number): number => LENGTH * Math.log(times) ** 2;

export class SoundTimes {
  private readonly size: number;
  private readonly step: number;
  private readonly levels: number[][] = BANDS.map(() => []);
  /** The sounds without the pauses, and the silence after them. */
  private readonly sounds: Expected[] = [];
  /** Where each of them begins and ends, in seconds. */
  private times: number[] = [];
  private spans: SoundSpan[] = [];
  /** Steps that have been gone through, and whether that is the whole voice. */
  private gone = 0;
  private done = false;
  /** Ways that fit worse are given up. */
  private most = Infinity;
  /** The last second the mouth was drawn for, of those that were gone through by then. */
  private seen = -1;

  constructor(private readonly said: readonly SaidSound[], private readonly stream: SpeechStream) {
    this.size = Math.round(stream.sampleRate * STEP_SECONDS);
    this.step = this.size / stream.sampleRate;
    let pause = 0;
    // After the last sound a voice may be silent in any case.
    [...said, ["_", 0] as const].forEach(([sound, seconds], i) => {
      const steps = Math.max(1, seconds / this.step);
      if (sound === "_") pause += steps;
      if (sound === "_" && i < said.length) return;
      const usual = steps * (said[i + 1]?.[0] === "_" ? LINGERS : 1);
      this.sounds.push({ sound, usual, pause, ways: [], rest: { ...NOWHERE } });
      pause = 0;
    });
    this.sounds[0]!.rest.misfit = 0;
    this.lay();
  }

  /** Every sound's place, as far as can be told while `second` is heard: what was heard stays, and a pause that the text lacks is left open. */
  placesAt(second: number): readonly SoundSpan[] {
    const { stream, size, step, gone } = this;
    const there = Math.floor(stream.length / size);
    if (!this.done && (stream.ended || there >= gone + FEWEST)) {
      const to = Math.min(there, gone + (gone * step < second ? LATE_PART : PART));
      const samples = stream.read(gone * size, to * size);
      BANDS.forEach((band, index) => this.levels[index]!.push(...bandLevels(samples, size, stream.sampleRate, ...band)));
      const [loud, floor] = this.measure();
      while (this.gone < to) this.goOn(loud, floor);
      this.done = stream.ended && to === there;
      this.lay();
    }
    if (second <= this.gone * step) this.seen = Math.max(this.seen, second);
    return this.spans;
  }

  /** The voice's loud level, and for every band the one that a pause has. */
  private measure(): [loud: number, floor: number[]] {
    // Where there is no sound at all, nothing is told of the noise in this voice.
    const sorted = this.levels.map((band) => Float32Array.from(band.slice(-LATELY).filter(Number.isFinite)).sort());
    const levelsOver = (share: number) => sorted.map((band) => band[Math.floor(share * band.length)] ?? -100);
    const quiet = levelsOver(EXTREMES);
    const loud = Math.max(...levelsOver(1 - EXTREMES), Math.min(STEADY, Math.max(...quiet) - NOISIEST));
    return [loud, quiet.map((level) => loud + Math.min(NOISIEST, Math.max(QUIETEST, level - loud)))];
  }

  /** Leads all ways on by one step of the voice. */
  private goOn(loud: number, floor: readonly number[]): void {
    const { levels, gone, most } = this;
    const now = (this.gone += 1);
    const misfitOf = (sound: Sound): number => Math.min(WORST, ...LIKE[sound].map((like) => {
      const varies = like[4];
      let [sum, squares] = [0, 0];
      floor.forEach((low, band) => {
        const off = Math.max(low, levels[band]![gone]!) - Math.max(low, loud + like[band]!);
        sum += off;
        squares += off ** 2;
      });
      // That a sound is softer or louder as a whole says little against it.
      return BANDS.length * Math.log(varies) + (squares - (sound === "_" ? 0 : 0.2 * sum ** 2)) / varies ** 2 / 2;
    }));
    const silentMisfit = misfitOf("_");
    /** The best way whose sound, the one before, may have ended just now. */
    let [least, ready] = [Infinity, NOWHERE];
    for (const here of this.sounds) {
      const { sound, usual, pause, rest } = here;
      rest.misfit += silentMisfit;
      if (rest.misfit > most && here.ways.length === 0 && ready === NOWHERE) continue;
      // Every way takes this step where it is. Those that fit too badly by now, or stay for too long, are given up.
      const misfit = misfitOf(sound);
      here.ways = here.ways.filter((way) => (way.misfit += misfit) < most && now - way.began <= LONGEST * usual * way.pace);
      // Where the sound before may have ended, this one begins, or a pause before it.
      const from = rest.misfit < ready.misfit ? rest : ready;
      if (from.misfit < most) here.ways.push({ ...from, began: now });
      const paused = ready.misfit + (pause > 0 ? 0 : PAUSE);
      if (paused < rest.misfit) here.rest = { ...ready, misfit: paused };
      // And this one may end.
      ready = NOWHERE;
      for (const way of here.ways) {
        least = Math.min(least, way.misfit);
        const steps = now - way.began;
        const misfit = way.misfit + lengthMisfit(steps / usual / way.pace);
        const pace = (way.pace * PACE_STEPS + steps) / (PACE_STEPS + usual);
        if (misfit < ready.misfit) ready = { misfit, began: now, ended: now, pace, before: way };
      }
    }
    this.most = least + GIVEN_UP;
  }

  /** Lays the sounds along the best way by now, and those to come behind it. */
  private lay(): void {
    const { sounds, gone } = this;
    // A voice that is whole has said everything.
    const unsaid = this.done && this.stream.whole ? UNSAID : 0;
    let [best, at, least] = [NOWHERE, 0, Infinity];
    sounds.forEach(({ usual, ways, rest }, k) => {
      for (const way of [rest, ...ways]) {
        // A sound that goes on is not too short yet.
        const misfit = way.misfit + (way === rest ? 0 : lengthMisfit(Math.max(1, (gone - way.began) / usual / way.pace))) + unsaid * (sounds.length - k);
        if (misfit < least) [best, at, least] = [way, k, misfit];
      }
    });
    const places: Array<[start: number, end: number]> = [];
    for (let k = at, way = best; way.before; way = way.before) places[(k -= 1)] = [way.before.began, way.ended];
    let start = best.began;
    // The silence after the last sound does not move on: one sees by it that the text is over.
    if (best === sounds[at]!.rest) start = at < sounds.length - 1 ? gone + NOT_YET : best.ended + sounds[at]!.pause;
    for (let k = at; k < sounds.length; k += 1) {
      const end = Math.max(gone, start + sounds[k]!.usual * best.pace);
      places[k] = [start, end];
      start = end + (sounds[k + 1]?.pause ?? 0);
    }

    const settled = this.seen + SETTLED_SECONDS;
    this.times = places.flat().map((place, i) => (this.times[i]! < settled ? this.times[i]! : Math.max(place * this.step, settled)));
    let [next, end] = [0, 0];
    this.spans = this.said.map(([sound]) => {
      const start = sound === "_" ? end : this.times[next++]!;
      end = this.times[sound === "_" ? next : next++]!;
      return { sound, start, end };
    });
  }
}
