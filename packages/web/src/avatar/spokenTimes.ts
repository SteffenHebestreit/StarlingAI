/**
 * Where the sounds of a text are in a voice whose sound the page never gets, the browser's own.
 *
 * Most of those voices tell when each of their words begins. From there on its sounds follow each other
 * at the pace the voice was found to have, and the last one waits for the next word. A voice that tells
 * of no word, like Google's in Chrome, is taken to keep one pace from its beginning to its end.
 */
import type { SpokenNow } from "../speech/utteranceHeard";
import type { Sound, SoundSpan } from "./mouthShapes";
import type { SaidSound, SaidText } from "./speechSounds";

/** A sound waits for the next word for so long, in seconds. Then it is over: the voice has made a pause. */
const HELD = 0.12;
/** A word that is not told of yet is at least so far away, and further after a pause: the lips get ready for it and no more. */
const NOT_YET = 0.03;
const NOT_YET_AFTER_PAUSE = 0.12;
/** The usual pace counts like so many seconds of the voice itself. */
const USUAL_SECONDS = 1;
/**
 * What a voice that tells of no word takes of the usual time. Measured on Google's voices in Chrome, 60
 * sentences each: 0.89 in English and in German, and eight sentences in ten within a tenth of that.
 */
const PACE_UNTOLD = 0.9;
/** Who takes longer than this for a word, compared to the pace so far, has made a pause. */
const PAUSED = 1.6;
/** How the mouth moves to a word of which nothing is known, and for how long at most. */
const SOME_WORD: readonly SaidSound[] = [["T", 0.07], ["E", 0.11], ["T", 0.07], ["UH", 0.11], ["T", 0.07]];
const SOME_WORD_SECONDS = 0.43;

export function spokenTimes({ sounds, places }: SaidText, { text, second, words }: Pick<SpokenNow, "text" | "second" | "words">): SoundSpan[] {
  const spans: SoundSpan[] = [];
  /** The next sound, and when it begins. */
  let [next, time] = [0, 0];
  /** What the voice took for its words so far, and what they usually take. */
  let [taken, usual] = [words ? USUAL_SECONDS : USUAL_SECONDS * PACE_UNTOLD, USUAL_SECONDS];
  /**
   * When it came to further words of what it is at. It can make more of them than are known here: "8:15 Uhr" is "acht
   * Uhr und fünfzehn Minuten" to the voices of Windows. The mouth goes on as long as they do.
   */
  let further: number[] = [];

  const lasts = (sound: Sound, seconds: number): void => { spans.push({ sound, start: time, end: (time += seconds) }); };
  /** The last sound is held until `end`, but not for long. */
  const wait = (end: number): void => {
    if (time >= end) return;
    const last = spans.at(-1);
    if (last) spans[spans.length - 1] = { ...last, end: Math.min(end, time + HELD) };
    time = end;
  };

  /** Lays the sounds before `place` in the text one after the other. They last until the next word is `told` of, or as long as they usually do. */
  const lay = (place: number, told = Infinity): void => {
    const [from, start] = [next, time];
    while (next < sounds.length && places[next]! < place) next += 1;
    const some = sounds.slice(from, next);
    const long = some.reduce((sum, [, seconds]) => sum + seconds, 0);
    const expected = (long * taken) / usual;
    const share = start + expected > told ? Math.max(0, told - start) / long : taken / usual;
    const pause = some.at(-1)?.[0] === "_" ? some.pop() : undefined;
    for (const [sound, seconds] of some) lasts(sound, seconds * share);
    const over = time;
    for (const begins of further.filter((begins) => begins >= over)) {
      wait(begins);
      const until = Math.min(told, begins + SOME_WORD_SECONDS);
      for (const [sound, seconds] of SOME_WORD) if (time < until) lasts(sound, Math.min(seconds, until - time));
    }
    further = [];
    if (pause) lasts(pause[0], Math.min(pause[1] * share, Math.max(0, told - time)));
    else if (told < Infinity && time === over && !some.some(([sound]) => sound === "_")) [taken, usual] = [taken + Math.min(told - start, expected * PAUSED), usual + long];
    wait(told < Infinity ? told : words ? second + (spans.at(-1)?.sound === "_" ? NOT_YET_AFTER_PAUSE : NOT_YET) : 0);
  };

  if (words) {
    words.forEach(([place, begins], index) => {
      if (place === words[index - 1]?.[0]) further.push(begins);
      else lay(place, begins);
    });
    // What it is at goes to the next space: a word, or a whole date. Before the first one, all there is is silence.
    const [place, , length = 0] = words.at(-1) ?? [0, 0];
    const rest = text.slice(place + length).search(/\s/);
    lay(!words.length ? 0 : rest < 0 ? Infinity : place + length + rest);
  }
  lay(Infinity);
  return spans;
}
