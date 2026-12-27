/**
 * The sounds a voice makes of a text, in their order and at their usual length, for lips that form
 * them (mouthShapes.ts).
 */
import { englishSounds } from "./englishSounds";
import { germanSounds } from "./germanSounds";
import { letterSounds } from "./letterSounds";
import type { Sound } from "./mouthShapes";
import { saidWords } from "./saidWords";

/** A sound as it is said: which one, and how long it usually lasts, in seconds. */
export type SaidSound = readonly [sound: Sound, seconds: number];

/** A text as it is said, with a pause at its beginning, at its end and wherever a voice may make one. */
export interface SaidText {
  readonly sounds: readonly SaidSound[];
  /** For every sound, where in the text its word or its mark begins; -1 for the silence before the first one. */
  readonly places: readonly number[];
}

/** Before a vowel, "the" is said like "thee". An I before another vowel is none: that is the y of "year". */
const BEGINS_WITH_VOWEL = /^(?!I [AEIOU])[AEIOU]/;
const THEE: SaidSound = ["I", 0.09];

/** How long a voice pauses, if it does, in seconds: before its first word, at a stop, at a comma. */
const FIRST = 0.1;
const STOP = 0.37;
const REST = 0.18;
/** Before a pause it takes so many times as long for the last syllable, from its vowel on. */
const DRAWN_OUT = 1.5;
const VOWEL = /^[AEIOU]/;

const count = (text: string, kind: RegExp): number => text.match(kind)?.length ?? 0;

/**
 * How `text` is said in `language`, a two-letter code or a locale; null where most of it is written in
 * letters that are not known here.
 */
export function saidText(text: string, language: string): SaidText | null {
  // Letters and not words: Japanese writes a whole clause as one word, "AI" in the middle of it.
  if (2 * count(text, /\p{Script=Latin}/gu) < count(text, /\p{L}/gu)) return null;
  const code = language.slice(0, 2).toLowerCase();
  const known = code === "de" || code === "en" ? code : null;
  const soundsOf = known === "de" ? germanSounds : known === "en" ? englishSounds : letterSounds;
  /** Many words come more than once. */
  const heard = new Map<string, readonly SaidSound[]>();
  const sounds: SaidSound[] = [];
  const places: number[] = [];
  const add = (more: readonly SaidSound[], place: number): void => {
    sounds.push(...more);
    places.push(...more.map(() => place));
  };
  const pause = (seconds: number, place: number): void => {
    if (sounds.at(-1)?.[0] === "_") {
      sounds.push(["_", Math.max(seconds, sounds.pop()![1])]);
      return;
    }
    const word = places.at(-1);
    for (let at = sounds.length - 1, inVowel = false; at >= 0 && places[at] === word; at -= 1) {
      const [sound, usual] = sounds[at]!;
      if (inVowel && !VOWEL.test(sound)) break;
      inVowel ||= VOWEL.test(sound);
      sounds[at] = [sound, DRAWN_OUT * usual];
    }
    add([["_", seconds]], place);
  };
  /** Whether the last word was the English "the". */
  let afterThe = false;
  pause(FIRST, -1);
  for (const { place, words, pause: made } of saidWords(text, known)) {
    if (made) [afterThe] = [false, pause(made === "long" ? STOP : REST, place)];
    for (const word of words) {
      const more = heard.get(word) ?? soundsOf(word);
      heard.set(word, more);
      if (afterThe && BEGINS_WITH_VOWEL.test(more.map(([sound]) => sound).join(" "))) sounds[sounds.length - 1] = THEE;
      afterThe = known === "en" && /^the$/i.test(word);
      add(more, place);
    }
  }
  pause(STOP, text.length);
  return { sounds, places };
}
