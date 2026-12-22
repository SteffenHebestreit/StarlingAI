/**
 * German numbers as words. The cloned voice reads many of them wrongly when they stand in digits
 * ("19,99 €" became "1909 Euro", "240 €" became "24 Euro"), and rightly when they are written out:
 * 20 of 20 sentences came back from the speech recogniser as they were meant (2026-12-22). English
 * digits it reads right, except rows of them.
 *
 * spokenForm.ts has already written out what surrounds a number (dates, times, amounts, units), so
 * what is left here is the number itself and the mark between two of them. A number may become words,
 * but never another number; what is no number (a version's letters, a code) stays as it is written.
 */

const UNDER_TWENTY = [
  "null", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun", "zehn", "elf", "zwölf", "dreizehn",
  "vierzehn", "fünfzehn", "sechzehn", "siebzehn", "achtzehn", "neunzehn",
];
const TENS = ["", "", "zwanzig", "dreißig", "vierzig", "fünfzig", "sechzig", "siebzig", "achtzig", "neunzig"];
const ENGLISH_DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** 0 to 999. `last` is whether the number ends here, where one is "eins" and not "ein". */
function underThousand(value: number, last: boolean): string {
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  const start = hundreds ? `${hundreds === 1 ? "ein" : UNDER_TWENTY[hundreds]}hundert` : "";
  if (rest === 0) return start;
  if (rest === 1) return `${start}${last ? "eins" : "ein"}`;
  if (rest < 20) return `${start}${UNDER_TWENTY[rest]}`;
  const one = rest % 10;
  return `${start}${one ? `${one === 1 ? "ein" : UNDER_TWENTY[one]}und` : ""}${TENS[Math.floor(rest / 10)]}`;
}

/** A whole number from 0 to 999 999 999 999 as German says it. */
export function germanCardinal(value: number): string {
  if (value === 0) return UNDER_TWENTY[0]!;
  const parts: string[] = [];
  const billions = Math.floor(value / 1e9);
  const millions = Math.floor(value / 1e6) % 1000;
  const thousands = Math.floor(value / 1000) % 1000;
  const rest = value % 1000;
  if (billions) parts.push(billions === 1 ? "eine Milliarde" : `${underThousand(billions, false)} Milliarden`);
  if (millions) parts.push(millions === 1 ? "eine Million" : `${underThousand(millions, false)} Millionen`);
  const below = `${thousands ? `${underThousand(thousands, false)}tausend` : ""}${rest ? underThousand(rest, true) : ""}`;
  if (below) parts.push(below);
  return parts.join(" ");
}

/** Four digits from 1100 to 1999, without a mark for the thousands, are said in hundreds: years above all. */
function wholeNumber(digits: string): string {
  const value = Number(digits);
  if (/^1[1-9]\d\d$/.test(digits)) {
    return `${UNDER_TWENTY[Math.floor(value / 100)]}hundert${value % 100 ? underThousand(value % 100, true) : ""}`;
  }
  return germanCardinal(value);
}

/** "0171" as "null eins sieben eins". */
function digitByDigit(digits: string, names: readonly string[]): string {
  return [...digits].map((digit) => names[Number(digit)]!).join(" ");
}

const MAX_WHOLE_DIGITS = 6;
/** Units of the feminine gender, where one of them is "eine". */
const FEMININE = "Stunde|Minute|Sekunde|Million|Milliarde|Kilowattstunde|Kilokalorie|Tonne|Woche|Person|Seite|Tasse|Prise";
const NEUTER_OR_MASCULINE =
  "Uhr|Euro|Cent|Dollar|Franken|Pfund|Prozent|Grad|Tag|Monat|Jahr|Liter|Milliliter|Gramm|Kilogramm|Milligramm|Kilometer|Meter|" +
  "Zentimeter|Millimeter|Quadratmeter|Quadratkilometer|Kubikmeter|Kilowatt|Megabyte|Gigabyte|Terabyte|Stück|Esslöffel|Teelöffel|Mal|mal";
const FEMININE_AFTER = new RegExp(`^\\s(?:${FEMININE})(?!\\p{L})`, "u");
const DATIVE_BEFORE = /(?<!\p{L})(?:in|nach|seit|vor|mit|von|zu|bei|aus)\s$/iu;

/** "Moosweg 14b, 24999 Moosgrund": a postal code is read out. */
const IN_AN_ADDRESS = /(?:\p{L}\.?(?:\s\d{1,3}){1,4}\s?\p{L}?,|PLZ:?)\s$/u;

const NAME_OF_A_PLACE = new RegExp(`^\\s(?!(?:${FEMININE}|${NEUTER_OR_MASCULINE})n?(?!\\p{L}))\\p{Lu}`, "u");

/** One number as it is written in German, or undefined when it is none that can be told. */
function numberInWords(written: string, before: string, after: string): string | undefined {
  const [whole = "", fraction] = written.split(",");
  const digits = whole.replace(/\./g, "");
  // A row of digits without marks is a number somebody reads out, not an amount; so is one that begins with 0.
  if (fraction === undefined && whole === digits && (digits.length > MAX_WHOLE_DIGITS || /^0\d/.test(digits))) {
    return digitByDigit(digits, UNDER_TWENTY);
  }
  if (digits.length > 12) return undefined;
  if (whole === digits && digits.length === 5 && IN_AN_ADDRESS.test(before) && NAME_OF_A_PLACE.test(after)) return digitByDigit(digits, UNDER_TWENTY);
  if (fraction !== undefined) return `${germanCardinal(Number(digits))} Komma ${digitByDigit(fraction, UNDER_TWENTY)}`;
  if (digits === "1") {
    const isDative = DATIVE_BEFORE.test(before);
    if (FEMININE_AFTER.test(after)) return isDative ? "einer" : "eine";
    if (new RegExp(`^\\s(?:${NEUTER_OR_MASCULINE})(?!\\p{L})`, "u").test(after)) return isDative && !/^\sUhr/.test(after) ? "einem" : "ein";
    // "1 bis 2 Tage", but "von 1 bis 10".
    if (/^\sbis\s/.test(after)) return /^\sbis\s[\d.,]+\s(?:\p{Lu}|mal)/u.test(after) ? "ein" : "eins";
    // The last of a score or a calculation, but not "zu 1 Buch".
    if (/\d\szu\s$/.test(before) || (/(?<!\p{L})(?:zu|mal|durch|plus|minus)\s$/u.test(before) && !/^\s\p{Lu}/u.test(after))) return "eins";
    if (/^-\p{L}/u.test(after)) return "ein";
    if (/^\s(?:(?:zu|Komma|Punkt|gegen)\s|von\s\d)/u.test(after)) return "eins";
    if (/(?<!\p{L})(?:Nummer|die)\s$/u.test(before) && !/^\s\p{Lu}/u.test(after)) return "eins";
    // Before any other noun its gender decides between "ein" and "eine", which the digit leaves to the voice.
    if (/^\s\p{L}/u.test(after)) return undefined;
  }
  return whole === digits ? wholeNumber(digits) : germanCardinal(Number(digits));
}

/** Not inside a word, a code or a longer number ("A4", "CO2", "3.2.1"). */
const START = "(?<![\\p{L}\\p{N}_@#]|\\p{N}[.,:/+-])";
const NUMBER = "\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|\\d+(?:,\\d+)?";

/** Groups of digits said digit by digit, with a comma between two of them, where a person takes a breath. */
function groupsInWords(match: string, names: readonly string[]): string {
  const plus = match.startsWith("+") ? "plus " : "";
  return plus + match.match(/\d+/g)!.map((group) => digitByDigit(group, names)).join(", ");
}

/** A telephone number: it begins with 0 or +, has seven digits or more, and is written in groups. */
const PHONE = new RegExp(`${START}(?<!\\d )(?:\\+\\d{1,3}|0\\d{1,5})(?:[ /-]{1,3}(?:\\(0\\)[ /-]?)?\\(?\\d{2,}\\)?)+(?![\\p{L}\\p{N}]|[.,]\\d)`, "gu");
/** An order or an account number: groups with nothing but a space between them… */
const ROW = new RegExp(`${START}\\d+(?: \\d+)+(?![\\p{L}\\p{N}]|[.,:/-]\\d| (?:Uhr|Euro|Prozent|Grad))`, "gu");
/** …or three and more with hyphens or slashes. */
const HYPHENATED = new RegExp(`${START}\\d+(?:[-/]\\d+){2,}(?![\\p{L}\\p{N}]|[.,:/-]\\d)`, "gu");
const HYPHENATED_DATE = /^(?:\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{4}-\d{2}-\d{2})$/;

function digitRows(text: string, names: readonly string[]): string {
  const digits = (match: string) => match.replace(/\D/g, "").length;
  return text
    .replace(PHONE, (match) => (digits(match) < 7 || HYPHENATED_DATE.test(match) ? match : groupsInWords(match, names)))
    // "2026 14 Uhr" is a year and an hour; seven digits, or twice three, are one number in groups.
    .replace(ROW, (match) => (digits(match) >= 7 || /^\d{3} \d{3}$/.test(match) ? groupsInWords(match, names) : match))
    .replace(HYPHENATED, (match) => (HYPHENATED_DATE.test(match) ? match : groupsInWords(match, names)));
}

/**
 * "AB-4471-Z", "INV-2026-144", "COVID-19": capital letters and numbers joined with hyphens. A long number
 * in it is said digit by digit, a short one as a number; "4F" and "K7" are left for the voice to spell.
 */
const CODE = /(?<![\p{L}\p{N}_@/.-])\p{Lu}[\p{Lu}\p{N}]*(?:-[\p{Lu}\p{N}]+)+(?![\p{L}\p{N}_@/-]|\.\p{L})/gu;
function codeInWords(match: string): string {
  const parts = match.split("-");
  if (!parts.some((part) => /^\d+$/.test(part))) return match;
  return parts
    .map((part) => (!/^\d+$/.test(part) ? part : /^(?:0|[1-9]\d?)$/.test(part) ? germanCardinal(Number(part)) : digitByDigit(part, UNDER_TWENTY)))
    .join(parts.length > 2 ? ", " : " ");
}

/** The marks of a calculation, between two numbers with a space on both sides, or without any where nothing else is meant. */
const MARKS: Record<string, string> = {
  "×": "mal", x: "mal", "*": "mal", "·": "mal", "÷": "geteilt durch", ":": "geteilt durch", "/": "geteilt durch",
  "+": "plus", "−": "minus", "-": "minus", "–": "minus", "=": "gleich",
};
const CALCULATION = new RegExp(`(?<=\\d[%)]?|\\d (?:${FEMININE}|${NEUTER_OR_MASCULINE})n?)(?:\\s([×x*·÷:/+−–=-])\\s|\\s?([×*·÷+=])\\s?)(?=[(]?[-−]?\\d)`, "gu");
/** "10 - 3 ist 7.": a number and nothing more, where "10 – 12 ist 1 Gruppe da" calculates nothing. */
const IS_NUMBER = "\\s(?:ist|macht|is)\\s(?:[-−]|minus\\s)?\\d[\\d.,]*(?=[.,;!?)]|$)";
const EQUALS_AFTER = new RegExp(`^(?:[^.,;!?]|[.,]\\d)*(?:=|\\s(?:ergibt|gleich)\\s)|^(?:\\d[\\d.,]*)?${IS_NUMBER}`);
/** Whether the clause around a mark names a result: without one a dash is a pause ("Tag 1 – 25 km") and a colon a score. */
export function hasResult(before: string, after: string): boolean {
  return /=(?:[^.,;!?]|[.,]\d)*$/.test(before) || EQUALS_AFTER.test(after);
}
const OPERANDS = "(?:[\\d\\s.,()]|plus|minus|mal|geteilt durch)*";
const RESULT_BEFORE = new RegExp(`\\sgleich\\s${OPERANDS}$`);
const RESULT_AFTER = new RegExp(`^${OPERANDS}(?:\\s(?:gleich|ergibt)\\s|${IS_NUMBER})`);
/** The same once the marks are words, and with nothing but the calculation in between: "12-7 gleich 5". */
const isOperation = (before: string, after: string): boolean => RESULT_BEFORE.test(before) || RESULT_AFTER.test(after);
/** Signs before a number. */
const SIGNS: Record<string, string> = {
  "§": "Paragraf", "§§": "Paragrafen", "#": "Nummer", "±": "plus minus", "≈": "ungefähr", "~": "ungefähr",
  "<": "kleiner als", ">": "größer als", "≤": "höchstens", "≥": "mindestens", "<=": "höchstens", ">=": "mindestens", "√": "Wurzel aus",
};
/** A minus or plus belongs to the number it touches. An en dash may be a pause as well, but not before degrees. */
const SIGNED = /(?<=^|[\s(\["„“»/])(?<!\d\s)(?:[-−+](?=\d)|–(?=[\d,]+(?:\s(?:bis|und)\s(?:minus\s|plus\s|[-−–+])?[\d,]+)?\sGrad(?!\p{L})))/gu;

const PARTS = ["", "", "halb", "Drittel", "Viertel", "Fünftel", "Sechstel", "Siebtel", "Achtel", "Neuntel", "Zehntel"];
/** "zweieinhalb", "eine halbe Stunde", "drei Viertel", "eins und ein Drittel". */
function fractionInWords(whole: string | undefined, part: string, of: string, before: string, after: string): string {
  if (of === "2") {
    if (whole) return `${underThousand(Number(whole), false)}einhalb`;
    if (FEMININE_AFTER.test(after)) return DATIVE_BEFORE.test(before) ? "einer halben" : "eine halbe";
  }
  return `${whole ? `${germanCardinal(Number(whole))} und ` : ""}${underThousand(Number(part), false)} ${PARTS[Number(of)]}`;
}
/** What a share is taken of, and what is counted instead: "5/10 Gigabyte" are five of ten. */
const SHARE_OF = /^\s(?:(?:der|des|dieser|aller|davon|vom|von\s(?:den|der)|Stunden?|Sekunden?|Jahr|Tassen?|Esslöffel|Teelöffel|Liter|Pfund|Kilogramm|Tonnen?|Meter|Kilometer|Zoll|Takte?|Prozent|Grad)(?!\p{L})|von\s\d)/u;
const COUNTED = /^\s(?:Sterne|Punkte|\p{L}+byte|Tage|Monate|Jahre)/u;

/**
 * Two numbers with a slash: "1/8 Liter" is a share, "4/5 Sterne" and "7/10" are so many of so many, and
 * "24/7" and "2024/25" are said side by side.
 */
function slashedInWords(match: string, whole: string | undefined, a: string, b: string, before: string, after: string): string {
  const [part, of] = [Number(a), Number(b)];
  // Temperatures by day and by night, and the like. "2 1/2 Grad" and "um 1/2 Grad" are amounts.
  if (!whole && (/^\sUhr(?!\p{L})/u.test(after) || (/^\sGrad(?!\p{L})/u.test(after) && !/(?<!\p{L})um\s$/iu.test(before)))) return `${a} ${b}`;
  // "5/6 Aufgaben" are counted, "1/8 Paprika" and "3/4 Gurke" are cut.
  const isCounted = part > 1 && of > 4 && /^\s\p{Lu}/u.test(after);
  const isRating = COUNTED.test(after) || (([5, 10, 100].includes(of) || isCounted) && !SHARE_OF.test(after));
  if (part > 0 && part < of && of <= 10 && !isRating) return fractionInWords(whole, a, b, before, after);
  if (whole) return match;
  if (part <= of && (isRating || (/^\s\p{Lu}/u.test(after) && !SHARE_OF.test(after)))) return `${a} von ${b}`;
  return isOperation(before, after) ? `${a} geteilt durch ${b}` : `${a} ${b}`;
}

/** Two numbers with a dash between them: a span when they rise, a code when one begins with 0 or both are long and none is round. */
export function isSpan(from: string, to: string): boolean {
  if (/^0\d/.test(from) || /^0\d/.test(to) || valueOf(from) >= valueOf(to)) return false;
  return valueOf(to) < 3000 || (valueOf(from) % 50 === 0 && valueOf(to) % 50 === 0);
}
/** Without spaces: a dash that has them was judged by the words around it in spokenForm.ts. */
const SPAN = new RegExp(`${START}(${NUMBER})[-–](${NUMBER})(?![\\p{L}\\p{N}]|[-–.,:/]\\d)`, "gu");
const valueOf = (written: string): number => Number(written.replace(/\./g, "").replace(",", "."));

/** "bericht-2026.pdf" and "example.test": the name of a file or an address is left as it is. */
const FILE_NAME = /((?<![\p{L}\p{N}_./-])(?=[\p{N}_./-]*\p{L}[\p{L}\p{N}_./-]*\.)[\p{L}\p{N}_./-]*\.(?:\p{Ll}{2,4}|mp[34])(?![\p{L}\p{N}]))/u;

/** `text` with its numbers in words. Saying it twice changes nothing more. */
export function germanNumbersInWords(text: string): string {
  return text.split(FILE_NAME).map((part, index) => (index % 2 ? part : partInWords(part))).join("");
}

/** "14:03:27 Uhr" and "um 14:03:27" are a time of day; anything else took so long. */
function withSeconds(h: string, m: string, s: string, unit: string | undefined, before: string): string {
  if (unit !== " Uhr" && !(h.length === 2 && /(?<!\p{L})(?:um|ab|gegen|seit)\s$/iu.test(before))) return duration(h, m, s);
  return `${Number(h)} Uhr${Number(m) ? ` ${Number(m)}` : ""} und ${duration("0", "0", s)}`;
}

/** How long something took, without the parts that are nothing: "2 Stunden 1 Minute", "3 Minuten 26,5 Sekunden". */
function duration(hours: string, minutes: string, seconds: string): string {
  const said = ([[hours, "Stunde"], [minutes, "Minute"], [seconds, "Sekunde"]] as const)
    .map(([amount, unit]) => [amount.replace(/^0(?=\d)/, ""), unit] as const)
    .filter(([amount]) => !/^0(?:,0+)?$/.test(amount))
    .map(([amount, unit]) => `${amount} ${unit}${amount === "1" ? "" : "n"}`);
  return said.join(" ") || "0 Sekunden";
}

function partInWords(text: string): string {
  // "UTC-5" is a difference and no code.
  const signed = text.replace(/(?<!\p{L})(UTC|GMT|MEZ)\s?[-−](?=\d)/gu, "$1 minus ")
    // "GMT+1", and the time added in "90.+3".
    .replace(/(?<=\p{L})\+(?=\d)|(?<=\d)\.\+(?=\d)/gu, " plus ")
    // A small one alone, or a small figure on a year, is the mark of a footnote.
    .replace(/(?<=(?<![\d.,])\d+)\^(?=\d)|(?<=(?<![\d.,])\d{1,3})(?!¹(?![⁰¹²³⁴-⁹]))[⁰¹²³⁴-⁹]+(?!\p{L})/gu, (power) => ` hoch ${power === "^" ? "" : power.normalize("NFKD")}`)
    // "Android 14+".
    .replace(/(?<=\d)\+(?![\p{L}\p{N}+])/gu, " plus");
  const marked = digitRows(signed.replace(CODE, codeInWords), UNDER_TWENTY)
    .replace(/(?<![\p{L}\p{N}])[vV](?=\d+\.\d)/gu, "Version ")
    // "C# 12" is a name, "x≥3" is not.
    .replace(/(?<=(\p{L})?)(§§?|[<>]=?|(?<!\p{L})#|[±≤≥≈~√])\s?(?=\d)/gu, (_match, letter: string | undefined, sign: string) => `${letter ? " " : ""}${SIGNS[sign]} `)
    .replace(/(?<![\p{L}\p{N}])(?:(\d{1,2})\s?)?([¼½¾⅐-⅞])(?!\p{N})/gu, (match, whole: string | undefined, sign: string, at: number, all: string) => {
      const [part, of] = sign.normalize("NFKD").split("\u2044");
      return fractionInWords(whole, part!, of!, all.slice(0, at), all.slice(at + match.length));
    })
    .replace(CALCULATION, (match: string, spaced: string | undefined, tight: string | undefined, at: number, all: string) => {
      const mark = (spaced ?? tight)!;
      if (!/[-–:/]/.test(mark) || hasResult(all.slice(0, at), all.slice(at + match.length))) return ` ${MARKS[mark]} `;
      return mark === ":" ? " zu " : match;
    })
    .replace(SIGNED, (sign) => (sign === "+" ? "plus " : "minus "))
    // "2x", "2-3x" and "3 x täglich" are times; "4K" and "5G" are names.
    .replace(new RegExp(`${START}(\\d+(?:[-–]\\d+)?)\\s?[x×](?=\\s|$|[.,;!?)])`, "gu"), "$1 mal")
    .replace(SPAN, (match, from: string, to: string, at: number, all: string) => {
      const before = all.slice(0, at);
      if (isOperation(before, all.slice(at + match.length))) return `${from} minus ${to}`;
      if (isSpan(from, to) || (/(?<!\p{L})minus $/u.test(before) && !/^0\d/.test(from))) return `${from} bis ${to}`;
      return /^\d{4,}-\d{4,}$|-0\d/.test(match) ? groupsInWords(match, UNDER_TWENTY) : `${from} ${to}`;
    })
    // A rating and a ratio: "4,7/5", "2,35:1". Any other mark after a decimal number leaves it in digits.
    .replace(new RegExp(`${START}(\\d+,\\d+)\\s?/\\s?(5|6|10|100)(?![\\p{L}\\p{N}]|[.,/]\\d)`, "gu"), "$1 von $2")
    .replace(new RegExp(`${START}(\\d+,\\d+):(\\d{1,3})(?![\\p{L}\\p{N}]|[:.,]\\d)`, "gu"), "$1 zu $2")
    .replace(
      new RegExp(`${START}(?:(\\d{1,2})\\s)?(\\d{1,4})/(\\d{1,2}|100)(?![\\p{L}\\p{N}]|[.,/]\\d)`, "gu"),
      (match, whole: string | undefined, a: string, b: string, at: number, all: string) => (
        slashedInWords(match, whole, a, b, all.slice(0, at), all.slice(at + match.length))
      ),
    )
    // "3.5" is a version, or a decimal written the English way: "drei Punkt fünf".
    .replace(new RegExp(`${START}\\d+(?:\\.\\d+)+(?![\\p{L}\\p{N}]|[.,:/]\\d)`, "gu"), (match) => (
      /^[1-9]\d{0,2}(?:\.\d{3})+$/.test(match) ? match
        : match.split(".").map((part) => (/^0\d/.test(part) ? digitByDigit(part, UNDER_TWENTY) : wholeNumber(part))).join(" Punkt ")
    ))
    // How long something took: "2:03:45", "1:30 Stunden", "48:12 Minuten".
    .replace(new RegExp(`${START}(\\d{1,2}):([0-5]\\d):([0-5]\\d)(?![\\p{N}:]|[.,]\\d)(\\s(?:Stunden|Uhr)(?!\\p{L}))?`, "gu"), (_match, h: string, m: string, sec: string, unit: string | undefined, at: number, all: string) => (
      withSeconds(h, m, sec, unit, all.slice(0, at))
    ))
    .replace(new RegExp(`${START}(\\d{1,3}):([0-5]\\d)\\sStunden(?!\\p{L})`, "gu"), (_match, h: string, m: string) => duration(h, m, "0"))
    .replace(new RegExp(`${START}(\\d{1,3}):([0-5]\\d)(,\\d+)?\\sMinuten(?!\\p{L})`, "gu"), (_match, m: string, sec: string, part: string | undefined) => duration("0", m, `${sec}${part ?? ""}`))
    // "3:2", "16:9" and "1:25.000". Two digits after the colon are the minutes of a time of day where
    // the hour has two as well; "1:42" may be either, and both its numbers are said.
    .replace(new RegExp(`${START}(\\d{1,2}):(\\d)(?![\\p{L}\\p{N}]|[:.,]\\d)|${START}1:(?=\\d{3,}|\\d{1,3}\\.\\d{3})`, "gu"), (match) => match.replace(":", " zu "))
    .replace(new RegExp(`${START}([01]\\d|2[0-4]):([0-5]\\d)(?!\\p{N}|[:.,]\\d)`, "gu"), (_match, h: string, m: string) => (
      `${Number(h)} Uhr${Number(m) ? ` ${Number(m)}` : ""}`
    ))
    .replace(new RegExp(`${START}(\\d):([0-5]\\d)(?!\\p{N}|[:.,]\\d)`, "gu"), "$1, $2")
    // No time of day has these: "78:81".
    .replace(new RegExp(`${START}(\\d{1,3}):(\\d{2,3})(?![\\p{L}\\p{N}]|[:.,]\\d)`, "gu"), "$1 zu $2");
  // A number with a sign, a slash or a colon that no rule has read stays in digits, whole.
  return marked.replace(
    new RegExp(`${START}(?<!(?:^|[\\s(])[-−–+])(${NUMBER})((?:er|ern|ers|fach|mal)(?!\\p{L}))?(?![\\p{L}\\p{N}_]|[.,:/+–-]\\d)`, "gu"),
    (match, number: string, ending: string | undefined, at: number) => {
      const words = numberInWords(number, marked.slice(0, at), marked.slice(at + match.length));
      if (words === undefined) return match;
      return `${ending && words === "eins" ? "ein" : words}${ending ?? ""}`;
    },
  );
}

/** Rows of digits in English, which the voice gets wrong, digit by digit; other numbers it reads right. */
export function englishDigitRows(text: string): string {
  return digitRows(text, ENGLISH_DIGITS)
    .replace(new RegExp(`${START}(?:\\d{3}-\\d{4}|\\d{7,})(?![\\p{L}\\p{N}]|[.,:/-]\\d)`, "gu"), (match) => groupsInWords(match, ENGLISH_DIGITS));
}
