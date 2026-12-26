/**
 * The sounds of a word in a language that has no rules of its own here, read letter by letter. That is
 * close where a language writes as it speaks, like Spanish or Polish, and rough for French.
 */
import type { Sound } from "./mouthShapes";
import type { SaidSound } from "./speechSounds";

/** What a letter stands for in most of the languages that have it. One with an accent that is not here is read without it. */
const LETTERS = new Map(Object.entries({
  A: "a", AE: "äæ", E: "e", I: "iyj", O: "oåą", OE: "öøőœ", U: "u", UE: "üű", UH: "ı",
  M: "mbp", F: "fvw", W: "ł", SH: "šžčćśźżş", S: "szcçß", T: "tdnđ", L: "l", R: "r", K: "kgq", H: "h",
}).flatMap(([sound, letters]) => [...letters].map((letter) => [letter, sound as Sound] as const)));

const VOWEL_SECONDS = 0.08;
const CONSONANT_SECONDS = 0.07;

export function letterSounds(word: string): SaidSound[] {
  const written = word.toLowerCase().normalize("NFC").replace(/sch|[sc]h|[scr]z/g, "š").replace(/c(?![eiyèéêëíî])/g, "k").replace(/x/g, "ks").replace(/(.)\1+/gu, "$1");
  return [...written].flatMap((letter): SaidSound[] => {
    const sound = LETTERS.get(letter) ?? LETTERS.get(letter.normalize("NFD")[0]!);
    return sound ? [[sound, /^[AEIOU]/.test(sound) ? VOWEL_SECONDS : CONSONANT_SECONDS]] : [];
  });
}
