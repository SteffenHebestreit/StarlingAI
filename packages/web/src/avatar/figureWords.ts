/** Figures in words, for the lips: close enough to what a voice says of them, without knowing what they count. */
import { germanCardinal } from "../speech/numberWords";

export type FigureLanguage = "de" | "en";

const SMALL = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen "
  + "eighteen nineteen").split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const LARGE = [[1e9, "billion"], [1e6, "million"], [1_000, "thousand"], [100, "hundred"]] as const;

function englishCardinal(value: number): string {
  if (value < 20) return SMALL[value]!;
  const rest = (of: number): string => (value % of ? ` ${englishCardinal(value % of)}` : "");
  if (value < 100) return TENS[Math.floor(value / 10) - 2]! + rest(10);
  const [of, name] = LARGE.find(([least]) => value >= least)!;
  return `${englishCardinal(Math.floor(value / of))} ${name}${rest(of)}`;
}

const GERMAN = {
  cardinal: germanCardinal,
  /** A number whose thousands are parted. */
  parted: /^\d{1,3}(?:\.\d{3})+(?!\.?\d)/,
  point: ",",
  said: { ",": "Komma", ".": "Punkt", ":": "Uhr" } as Readonly<Record<string, string>>,
  /** A number that is said like a year, by its hundreds. */
  year: (value: number) => value > 1_099 && value < 2_000 && `${germanCardinal(Math.floor(value / 100))}hundert${value % 100 ? germanCardinal(value % 100) : ""}`,
};
const ENGLISH: typeof GERMAN = {
  cardinal: englishCardinal,
  parted: /^\d{1,3}(?:,\d{3})+(?!,?\d)/,
  point: ".",
  said: { ".": "point" },
  year: (value) => value > 1_099 && value < 2_100 && value % 1_000 > 9
    && `${englishCardinal(Math.floor(value / 100))} ${value % 100 ? `${value % 100 < 10 ? "oh " : ""}${englishCardinal(value % 100)}` : "hundred"}`,
};

/** Any other German ordinal has a "ten" or a "sten" behind it, any other English one a "th". */
const GERMAN_ORDINALS: Readonly<Record<string, string>> = { 1: "ersten", 3: "dritten", 7: "siebten", 8: "achten" };
const ENGLISH_ORDINALS: Readonly<Record<string, string>> = { one: "first", two: "second", three: "third", five: "fifth" };

const germanOrdinal = (figure: string): string => GERMAN_ORDINALS[Number(figure)] ?? `${germanCardinal(Number(figure))}${Number(figure) < 20 ? "ten" : "sten"}`;
/** "4.", "24.12." and "24.12.2026", but not "4.0." or "0.5.". */
const GERMAN_DATE = /^(?!0\.)(\d\d?)\.(?:(0?[1-9]|1[0-2])\.(\d{4}|\d\d)?)?$/;

/**
 * A figure in the words of `language`: "3,5" is "drei Komma fünf", "1998" "nineteen ninety eight". Decimals, a row
 * of more than six digits and one that begins with a zero are read out digit by digit.
 *
 * `behind` is what else belongs to it: the "th" of an ordinal, or its period in German; the "s" of "1990s"; the
 * "Uhr" of a time.
 */
export function figureInWords(figure: string, language: FigureLanguage, behind = ""): string[] {
  const { cardinal, parted, point, said, year } = language === "de" ? GERMAN : ENGLISH;
  if (behind === "Uhr") return figureInWords(figure.replace(".", ":"), language);
  if (language === "de") {
    const [, day, month, ofYear] = GERMAN_DATE.exec(figure + behind) ?? [];
    if (day) return [germanOrdinal(day), ...(month ? [germanOrdinal(month)] : []), ...(ofYear ? figureInWords(ofYear, language) : [])];
  } else if (behind) {
    const words = figureInWords(figure, language);
    if (behind === "s") return [...words, behind];
    return ENGLISH_ORDINALS[words.at(-1)!] ? [...words.slice(0, -1), ENGLISH_ORDINALS[words.at(-1)!]!] : [...words, "th"];
  }
  const plain = figure.replace(parted, (whole) => whole.replace(/\D/g, ""));
  return plain.split(/(\D)/).flatMap((part, at, parts) => {
    const [mark, next] = [parts[at - 1], parts[at + 1]];
    // Before the seconds of a time there is no "Uhr".
    if (!/\d/.test(part)) return part === ":" && at > 1 ? [] : said[part] ?? [];
    const value = Number(part);
    if (mark === ":") return part === "00" ? [] : `${language === "en" && part.startsWith("0") && value ? "oh " : ""}${cardinal(value)}`.split(" ");
    if (mark === point || part.length > (plain === figure ? 6 : 12) || (/^0\d/.test(part) && next !== ":")) return [...part].map((digit) => cardinal(Number(digit)));
    return ((part === figure && year(value)) || cardinal(value)).split(" ");
  });
}
