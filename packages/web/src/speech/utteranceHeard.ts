/**
 * How far the browser's own voice (speechSynthesis) has come in what it says. The page never gets its
 * sound. It is told when the voice begins and ends, and by most voices of every word.
 */

/**
 * A word that a voice has come to: where in the text it begins, at which second of the voice, and its length there, if
 * the browser tells. The voices of Windows make several words of "8 °C", and all of them are told of at the 8.
 */
export type WordHeard = readonly [place: number, second: number, length?: number];

/** A voice that tells of a sentence tells of its first word at once, or it tells of no word at all. In seconds. */
const FIRST_WORD = 0.5;

/** What is heard of it at a moment. */
export interface SpokenNow {
  readonly text: string;
  readonly language: string;
  /** Since it began. Of a voice that tells of no word, as it would be at the usual rate. */
  readonly second: number;
  /** The words it has come to; undefined for a voice that tells of none. */
  readonly words?: readonly WordHeard[];
}

export class UtteranceHeard {
  /** Seconds heard before it was held; null until it begins. */
  private before: number | null = null;
  /** Since when it is heard; null while it is silent. */
  private since: number | null = null;
  private words: readonly WordHeard[] | undefined;

  constructor(private readonly text: string, private readonly language: string, private readonly rate = 1) {}

  /** It begins. Whoever took it to sound already was wrong, unless it has told of a word. */
  begins(): void {
    if (!this.words?.length) [this.before, this.since, this.words] = [null, null, undefined];
    this.sounds();
  }

  /** It is taken to have begun, or goes on after it was held. */
  sounds(): void {
    this.before ??= 0;
    this.since ??= performance.now();
  }

  /** It comes to a word, or only to a sentence, that begins at this character. For some browsers that is how they tell that it begins. */
  comesTo(place: number, isWord = true, length?: number): void {
    if (this.before === null) this.sounds();
    if (this.since === null) return;
    this.words ??= [];
    if (isWord) this.words = [...this.words, length ? [place, this.second, length] : [place, this.second]];
  }

  /** It is held, or over. */
  stops(): void {
    this.before = this.second;
    this.since = null;
  }

  private get second(): number {
    // Its words tell how fast a voice is. Google's, which tell of none, do not take the rate at its word:
    // at 0.8 they are 0.77 times as fast, at 1.5 1.9 times, and at 2 3.6 times.
    const pace = this.words ? 1 : Math.exp(1.3 * (this.rate - 1));
    return (this.before ?? 0) + (this.since === null ? 0 : ((performance.now() - this.since) / 1_000) * pace);
  }

  /** Null while it is silent. */
  get now(): SpokenNow | null {
    const { text, language, second } = this;
    const words = this.words?.length || second < FIRST_WORD ? this.words : undefined;
    return this.since === null ? null : { text, language, second, ...(words && { words }) };
  }
}

/** What is heard of `utterance`, which begins now, from what the browser tells of it. */
export function heardOf(utterance: SpeechSynthesisUtterance, language: string): UtteranceHeard {
  const heard = new UtteranceHeard(utterance.text, language, utterance.rate);
  heard.sounds();
  utterance.addEventListener("resume", () => heard.sounds());
  for (const told of ["pause", "end", "error"] as const) utterance.addEventListener(told, () => heard.stops());
  utterance.addEventListener("boundary", ({ charIndex, charLength, name }) => heard.comesTo(charIndex, name !== "sentence", charLength));
  return heard;
}
