/**
 * The words a voice says for a text: figures, signs and short forms in full, abbreviations letter by letter.
 *
 * What the player speaks has most of that done already (speech/spokenForm.ts), a text that a page hands in
 * with a voice of its own has none. Voices do not agree on all of it. This follows those of Windows, and for
 * years and fractions Google's in Chrome: they tell of no word, so that the number of syllables has to be theirs.
 */
import { figureInWords, type FigureLanguage } from "./figureWords";

/** The words said for a piece of a text, or a pause that a voice may make there. */
export interface SaidPart {
  /** Where in the text the piece begins. */
  readonly place: number;
  readonly words: readonly string[];
  /** As at the end of a sentence, or as at a comma. */
  readonly pause?: "long" | "short";
}

interface Language {
  /** What the letters from A to Z are called. */
  readonly names: readonly string[];
  readonly signs: ReadonlyMap<string, string>;
  /** What is written short and said in full. A period that is part of it ends no sentence. */
  readonly short: ReadonlyMap<string, string>;
  /** Abbreviations that could be read as a word, and are not. */
  readonly spelled: ReadonlySet<string>;
  /** Words that look like an abbreviation: a few that once were one, and those somebody stresses with capitals. */
  readonly stressed: ReadonlySet<string>;
  readonly pieces: RegExp;
}

const map = (entries: Readonly<Record<string, string>>): ReadonlyMap<string, string> => new Map(Object.entries(entries));
const set = (row: string): ReadonlySet<string> => new Set(row.split(" "));

/** What a language writes in a way of its own, as patterns: see piecesOf(). */
interface OwnPieces {
  readonly letters?: string;
  readonly day?: string;
  readonly signs?: string;
  readonly hour?: string;
  /** A phone number, besides those of nine digits and more. */
  readonly rows?: string;
  readonly scale: string;
  readonly behind?: string;
  readonly dash: string;
}

const COIN = "\\s?[€$£]";
/** Between the rows of a phone number. */
const GAP = "(?:\\)?[ -]|\\s?/\\s?)";
/** A phone number and the like: nine digits and more in rows, but no date, nor "8000-10000". */
const ROWS = `(?!\\d{4}-\\d\\d-\\d\\d|\\d\\d?/\\d\\d?/\\d{4}|[1-9]\\d{3,5}-[1-9]\\d{4,5}(?![\\d-]))(?=\\d(?:${GAP}?\\d){8})\\d+(?:${GAP}\\d{2,})+(?![\\d:])`;
/** "555-0123". */
const SEVEN_DIGITS = "\\d{3}-\\d{4}(?![\\d-])";
/** What closes a quotation or a bracket may stand behind a mark. */
const MARK_ENDS = "(?=[\"'’“”»)\\]]*(?:\\s|$))";
/** One side of "5-10", "9:00-10:15" or "2020-2026", but not of "2026-12-26". */
const FROM = "(?<=(?<![\\d.,:–-])(?:\\d{1,3}(?:[.,:]\\d+)?\\.?\\s?|[1-9]\\d{3,5})[–-])";
const TO = "(?=\\s?[€$£]?[1-9]\\d{0,5}(?:[.,:]\\d+)?(?![\\d:–-]))";

/**
 * All that a text is made of. What has to stand in front of a sign is looked for from behind the sign: some
 * browsers would else go back over the text at every letter.
 */
const piecesOf = ({ letters, day, signs, hour, rows, scale, behind, dash }: OwnPieces): RegExp => new RegExp([
  `(?<letters>${letters ? `${letters}|` : ""}(?<!\\p{L})\\p{L}\\.(?:\\s?\\p{L}\\.)+)`,
  ...(day ? [`(?<day>${day})`] : []),
  `(?<coin>[€$£])\\s?(?<amount>\\d+(?:[.,]\\d+)*)(?<scale>(?:${scale})(?!\\p{L}))?`,
  `(?<sign>${signs ? `${signs}|` : ""}km/h(?!\\p{L})|[ckm]?m[²³]|[%€$£&+=@×÷½⅓⅔¼¾]|°(?:[CF](?!\\p{L}))?|(?<![\\d/.,])(?:1/[234]|2/3|3/4)(?![\\d/\\p{L}]))`,
  "(?<word>[\\p{L}\\p{M}]+(?:['’][\\p{L}\\p{M}]+)*)",
  `(?<rows>${ROWS}${rows ? `|${rows}` : ""})`,
  ...(hour ? [`(?<hour>${hour})`] : []),
  `(?<figure>(?:[01]?\\d|2[0-4])(?::\\d\\d){1,2}(?![.,:]?\\d)|\\d+(?:[.,]\\d+)*)(?<behind>${behind ? `${behind}|` : ""}${COIN})?`,
  `(?<to>${dash}${FROM}${TO})`,
  "(?<minus>[-−](?<=(?:^|[\\s(])[-−])(?=\\d))",
  `(?<stop>\\n|\\.(?!\\s+\\p{Ll})${MARK_ENDS}|[!?…:;]${MARK_ENDS})`,
  // "16:9" is no time.
  "(?<rest>,(?=\\s|$)|(?<=\\s)[-–](?=\\s)|[—()]|:(?<=\\d:)(?=\\d))",
].join("|"), "gu");

const ENGLISH_SCALE = "\\s(?:thousand|million|billion|trillion)|bn|[KkMmB]";
const GERMAN_MONTH = "(?:Jan|Feb|Mär|Apr|Mai|Ju[nl]|Aug|Sep|Okt|Nov|Dez)";
/** Behind it a number with a period is the fourth of something, and no end of a sentence as in "Zimmer 4. Bitte klopfen." */
const GERMAN_ARTICLE = "(?<!\\p{L})(?:[AaIi]m|[Vv]om|[Zz]u[mr]|[Bb]eim|[Bb]is|[Dd](?:er|ie|as|e[mns])|(?:[MmDdSs]?[Ee]in|[Kk]ein|[Ii]hr|[Uu]nse?r|[Ee]ure?|[Jj]ed|[Dd]ies)(?:e[mnrs]?)?)";

const LANGUAGES: Readonly<Record<FigureLanguage, Language>> = {
  de: {
    names: "ah beh zeh deh eh eff geh hah ih jott kah ell emm enn oh peh kuh err ess teh uh vau weh ix üpsilon zett".split(" "),
    signs: map({
      "%": "Prozent", "€": "Euro", $: "Dollar", "£": "Pfund", "&": "und", "+": "plus", "×": "mal", "÷": "geteilt durch", "=": "gleich", "@": "ät", ".": "Punkt", "-": "bis",
      "°": "Grad", "°C": "Grad Celsius", "°F": "Grad Fahrenheit", "km/h": "Kilometer pro Stunde",
      "m²": "Quadratmeter", "km²": "Quadratkilometer", "cm²": "Quadratzentimeter", "mm²": "Quadratmillimeter", "m³": "Kubikmeter", "km³": "Kubikkilometer", "cm³": "Kubikzentimeter", "mm³": "Kubikmillimeter",
      "½": "ein halb", "⅓": "ein Drittel", "⅔": "zwei Drittel", "¼": "ein Viertel", "¾": "drei Viertel", "Fr.": "Frau", Tel: "Telefon", "Tel.": "Telefon", min: "Minuten", EL: "Esslöffel", TL: "Teelöffel", E: "ih", T: "tih",
    }),
    short: map({
      Hi: "hai", hi: "hai", Hey: "heh ih", hey: "heh ih", OK: "okay", Ok: "okay", ok: "okay", EUR: "Euro", USD: "uh ess Dollar", WLAN: "weh lan", iOS: "ei oh ess", Gmail: "dschi mail", JSON: "dschäisen", JPEG: "dschäi peg", USt: "uh ess teh",
      zB: "zum Beispiel", dh: "das heißt", ua: "unter anderem", usw: "und so weiter", "bzw.": "beziehungsweise", "ca.": "circa", "ggf.": "gegebenenfalls",
      "evtl.": "eventuell", "inkl.": "inklusive", "zzgl.": "zuzüglich", "bzgl.": "bezüglich", "vgl.": "vergleiche", "lt.": "laut", "max.": "max", "mind.": "mindestens",
      "Dr.": "Doktor", "med.": "med", "Prof.": "Professor", "Hr.": "Herr", "St.": "Sankt", "Nr.": "Nummer", "Co.": "Ko", MwSt: "Mehrwertsteuer", Hbf: "Hauptbahnhof",
      "Mio.": "Millionen", "Mrd.": "Milliarden", "Std.": "Stunden", "Min.": "Minuten", "Sek.": "Sekunden", etc: "et zetera",
      kg: "Kilogramm", mg: "Milligramm", km: "Kilometer", cm: "Zentimeter", mm: "Millimeter", ml: "Milliliter",
      kW: "Kilowatt", kWh: "Kilowattstunden", MHz: "Megahertz", GHz: "Gigahertz",
      "Feb.": "Februar", "Aug.": "August", "Sept.": "September", "Okt.": "Oktober", "Nov.": "November", "Dez.": "Dezember",
    }),
    spelled: set("ADAC BIP EU HIV KI LED SAP SUV USA"),
    stressed: set("AB ALL ALS AM AN AUF AUS BEI DA DIE DU EIN ER ES ICH IHM IHN IHR IM IN ISO IST JA NEU NIE OB SIE SO UFO UM UND UNO UNS WIE WO ZU"),
    pieces: piecesOf({
      letters: "(?<!\\p{L})(?:z\\.\\s?B|d\\.\\s?h|u\\.\\s?a)\\.",
      // "Punkt" is said in the name of a page, not in that of a file.
      signs: "Fr\\.(?=\\s\\p{Lu})|Tel(?:\\.|(?=:|\\s*(?:[+(\\d]|$)))|(?:min|[ET]L)(?<=[\\d½⅓⅔¼¾]\\s?\\p{L}+)(?!\\p{L})|[ET](?=-(?:Mail|Shirt))|\\.(?:(?<=www\\.)|(?<=[\\p{L}\\d]\\.)(?=(?:com|org|net|info|de|at|ch|eu|io|ai)(?!\\p{L})))",
      // "0461 - 98765"
      rows: `0\\d{2,5}\\s[–-]\\s\\d{3,}(?:${GAP}\\d{2,})*(?![\\d:])`,
      scale: "\\s(?:Mio|Mrd|Million(?:en)?|Milliarden?)",
      // "24.12.", "1. Mai", "am 3. Tag"; "14:30 Uhr" is said with one "Uhr".
      behind: `\\.(?:(?<=(?<![\\d.,:])(?!0\\.)\\d\\d?\\.(?:0?[1-9]|1[0-2])\\.)|(?<=(?<![\\d.,:])\\d\\d?\\.)(?=\\s?${GERMAN_MONTH})|(?<=${GERMAN_ARTICLE}\\s\\d\\d?\\.)(?=\\s?[\\p{L}–-]))`
        + "|(?<=[.:]\\d\\d)\\s?Uhr(?!\\p{L})|(?<=[.,]\\d\\d)\\s(?:Euro|EUR)(?!\\p{L})",
      dash: "[–-]",
    }),
  },
  en: {
    names: "ay bee see dee ee eff jee aitch eye jay kay ell em en oh pee cue are ess tee you vee doubleyou ex why zee".split(" "),
    signs: map({
      "%": "percent", "€": "euros", $: "dollars", "£": "pounds", "&": "and", "+": "plus", "×": "times", "÷": "divided by", "=": "equals", "@": "at", ".": "dot", "-": "to",
      "°": "degrees", "°C": "degrees Celsius", "°F": "degrees Fahrenheit", "km/h": "kilometers per hour",
      "m²": "square meters", "km²": "square kilometers", "cm²": "square centimeters", "mm²": "square millimeters", "m³": "cubic meters", "km³": "cubic kilometers", "cm³": "cubic centimeters", "mm³": "cubic millimeters",
      "½": "one half", "⅓": "one third", "⅔": "two thirds", "¼": "one quarter", "¾": "three quarters", "#": "number", "No.": "number", "St.": "street", St: "street", ":": "to",
      g: "grams", ms: "milliseconds", sec: "seconds", min: "minutes", hr: "hour", hrs: "hours",
      Jan: "January", Mar: "March", Sat: "Saturday", Sun: "Sunday",
    }),
    short: map({
      "Mr.": "mister", "Mrs.": "missis", "Ms.": "miz", "Dr.": "doctor", "Prof.": "professor", "St.": "saint", "Jr.": "junior", "Sr.": "senior", "Ltd.": "limited", "Inc.": "incorporated",
      "vs.": "versus", etc: "et cetera", "approx.": "approximately", EUR: "euros", USD: "you ess dollars", Gmail: "gee mail", Ctrl: "control", "Rd.": "road", "Blvd.": "boulevard",
      "Feb.": "February", "Apr.": "April", "Jun.": "June", "Jul.": "July", "Aug.": "August", "Sep.": "September", "Sept.": "September", "Oct.": "October", "Nov.": "November", "Dec.": "December",
      "Mon.": "Monday", "Tue.": "Tuesday", "Tues.": "Tuesday", "Wed.": "Wednesday", "Thu.": "Thursday", "Thurs.": "Thursday", "Fri.": "Friday",
      kg: "kilograms", mg: "milligrams", lb: "pounds", lbs: "pounds", oz: "ounces", tbsp: "tablespoons", tsp: "teaspoons",
      km: "kilometers", cm: "centimeters", mm: "millimeters", ft: "feet", mph: "miles per hour", kW: "kilowatts", kWh: "kilowatt hours", MHz: "megahertz", GHz: "gigahertz",
    }),
    spelled: set("AI ASAP DIY EU FAQ HIV MIT SOS SUV UCLA UK USA USDA VIP YMCA"),
    stressed: set("ALL AN AND ANY ARE AS ASK AT BE BY DO END GO HE IF IN IS ME MY NEW NO NOW OF OFF OLD ON ONE OR OUR OUT OWN SEE SHE SO THE TO TOO TRY TWO UP USE WE WHO WHY YOU"),
    pieces: piecesOf({
      // "9 am", but "I am". The article has no capital inside a sentence: "Option A", "Q&A", "A4".
      letters: "(?:am(?<=\\d\\s?am)|A(?:(?<=(?:[\\p{L}\\d,]\\s|[\\d&-])A)|(?=\\d)))(?![\\p{L}\\p{M}'’])",
      // Names or words as well, but for a day or a year behind them: "the Sun, 93 million miles away".
      day: "(?:Jan|Mar|Sat|Sun)(?=\\.?,?\\s(?:\\d\\d?|\\d{4})(?![\\d.,]*\\d|\\s(?:thousand|million|billion|trillion)))",
      signs: "No\\.(?=\\s?\\d)|St(?:\\.(?!\\s\\p{Lu})|(?=,|\\s*$|\\s\\p{Ll}))|#(?=\\d)|:(?<=\\d:)(?=\\d)|(?:g|ms|sec|min|hrs?)(?<=\\d\\s?\\p{L}+)(?![\\p{L}'’])|\\.(?<=[\\p{L}\\d]\\.)(?=\\p{Ll})",
      hour: "(?:0?[1-9]|1[0-2]):00(?![\\d:]|\\s?(?:[AaPp]\\.?[Mm]|[–-]))",
      rows: SEVEN_DIGITS,
      scale: ENGLISH_SCALE,
      behind: "(?:st|nd|rd|th|s)(?!\\p{L})",
      // Windows' voice says nothing for the long one.
      dash: "-",
    }),
  },
};
/** In a language that is not known here. */
const PIECES = piecesOf({ rows: SEVEN_DIGITS, scale: ENGLISH_SCALE, dash: "-" });

/** "$10k", "$2.5M" and "$1bn" in full. */
const SCALES: Readonly<Record<string, string>> = { k: "thousand", K: "thousand", m: "million", M: "million", bn: "billion", B: "billion" };
const FRACTIONS: Readonly<Record<string, string>> = { "1/2": "½", "1/3": "⅓", "2/3": "⅔", "1/4": "¼", "3/4": "¾" };
/** World War II, Kapitel IV: behind a word with a capital. */
const ROMAN = /^(?=..)X{0,3}(?:IX|IV|V?I{0,3})$/;
const ROMAN_VALUES: Readonly<Record<string, number>> = { I: 1, V: 5, X: 10 };

/** Said letter by letter, unless the text is a headline in capitals: EU, API. Not PIN, which can be said as a word, nor the article "a". */
const FEW_LETTERS = /^(?:(?![aA]$)\p{L}|\p{Lu}{2}|(?![^AEIOUÄÖÜ][AEIOUÄÖÜ][^AEIOUÄÖÜ])\p{Lu}{3})$/u;
/** What a word can begin with and end with in German or English, and the vowels in between. */
const FIRST = "(?:[B-DF-HJ-NP-TV-XZ]?|[BCFGKLP]L|[BCDFGKPTW]R|S[CKLMNPQTVWZ][LR]?|[GKP]N|NG|[DKQTZ]W|[BFK]J|[PT]S|[BCDGKPRSTWZ]H[LR]?|SCH[LMNRW]?|PF[LR]?|TSCH|SPH|CZ)";
const LAST = "(?:[LR]?(?:H(?![BCFGK]))?[LMNRW]{0,2}(?:BB?|B?SCH|C[HK]?|DD?|FF?|GG?|GD|GH|J|KK?|PP?|P[FH]|Q|SS?|TSCH|SH|T[TZ]?|TCH|TH|X|ZZ?)?(?:S?TS?|S|TH)?"
  + "|[LMNR]?S[CKM]S?|SP|R?VS?T?|GNS?|[DFST]L)";
const VOWELS = "[AEIOUYÄÖÜ]+(?![AEIOUYÄÖÜ])";
/** What nobody could say as a word: HTML, GmbH, npm, AfD, DSGVO, ADHD. Not NATO, nor "hm" and "pst". */
const UNSAYABLE = new RegExp("^(?:(?!(?:[Hh]+m+|[Mm]+h*m+|[Pp]s+t|[Ss]h+|[Bb]r+)$)[b-df-hj-np-tv-xzB-DF-HJ-NP-TV-XZ]{2,}|\\p{Lu}\\p{Ll}\\p{Lu}"
  + `|(?=[A-ZÄÖÜ]{4,6}$)(?:UU.*|[AEIOU]*|(?!${FIRST}${VOWELS}(?:${LAST}${FIRST}${VOWELS})*${LAST}$).*))$`, "u");
/** Of four capitals the last three can be like PIN, but for the letter before them: JPEG, LDAP, XBOX. */
const LETTER_FIRST = new RegExp(`^(?!${FIRST}[AEIOUÄÖÜ])[A-Z](?=[B-DF-HJ-NP-TV-XZ][AEIOUÄÖÜ][B-DF-HJ-NP-TV-XZ]$)`);
/** The capitals a word ends with are letters too, with the "s" of a plural behind them or without: ChatGPT, PDFs. */
const CAPITALS_LAST = /^(\p{L}*\p{Ll})?(\p{Lu}{2,})(s?)$/u;
const STREET = /str$/i;

/**
 * What is said for `text`, one piece after the other. Where the language is not known here, words are left as
 * written, and figures and signs are said in English: about as many syllables are better than none.
 */
export function* saidWords(text: string, language: FigureLanguage | null): Generator<SaidPart> {
  const known = language ?? "en";
  const { names, signs, short, spelled, stressed, pieces } = LANGUAGES[known];
  const isNoWord = (row: string): boolean => spelled.has(row) || UNSAYABLE.test(row);
  const isShort = (row: string, isCode = false): boolean => FEW_LETTERS.test(row) && (isCode || !stressed.has(row));
  // All in capitals, but no row of abbreviations: "USB, API, GPU". What is short can be a word there.
  const inCapitals = /\p{Ll}/u.test(text) ? [] : text.match(/\p{L}+/gu) ?? [];
  const isHeadline = inCapitals.filter((row) => !isNoWord(row) && !isShort(row)).length > inCapitals.length / 2;
  const isSpelled = (row: string, isCode?: boolean): boolean => isNoWord(row) || (!isHeadline && isShort(row, isCode));
  const spell = (row: string): string[] => [...row.toUpperCase()].map((letter) => names[letter.charCodeAt(0) - 65] ?? letter);
  /** What is said for an abbreviation, and nothing for a word. */
  const lettersOf = (row: string, isCode?: boolean): string[] | undefined => {
    if (LETTER_FIRST.test(row)) return [...spell(row[0]!), row.slice(1)];
    return isSpelled(row, isCode) ? spell(row) : undefined;
  };
  const isStreet = (word: string): boolean => language === "de" && STREET.test(word);

  const wordSaid = (word: string, before = "", after = ""): string[] => {
    if (!language) return [word];
    const full = short.get(word) ?? short.get(`${word}.`);
    if (full) return full.split(" ");
    if (isStreet(word)) return [word.replace(STREET, "straße")];
    if (ROMAN.test(word) && /(?<!\p{L})\p{Lu}\p{L}{2,}\s$/u.test(before)) {
      const values = [...word].map((letter) => ROMAN_VALUES[letter]!);
      return figureInWords(`${values.reduce((sum, value, at) => sum + (value < (values[at + 1] ?? 0) ? -value : value), 0)}`, known);
    }
    const [, start = "", capitals = "", plural = ""] = CAPITALS_LAST.exec(word) ?? [];
    // The "IM" of "IM73" is no word.
    const letters = plural ? undefined : lettersOf(word, /^\d/.test(after));
    const last = letters ? undefined : lettersOf(capitals);
    return letters ?? (last ? [...(lettersOf(start) ?? [start]), ...last, plural].filter(Boolean) : [word]);
  };
  /** What could be a year, but is none. */
  const inFull = (figure: string): string => figure.replace(/^\d(?=\d{3}$)/, known === "de" ? "$&." : "$&,");
  /** "$19.99" is "nineteen dollars and ninety nine cents", "$0.99" only the cents. */
  const amountSaid = (amount: string, coin: string, scale = ""): string[] => {
    const [, whole = amount, cents = ""] = (!scale && /^(.+)[.,](\d\d)$/.exec(amount)) || [];
    const coins = [...figureInWords(inFull(whole), known), ...(scale ? wordSaid(SCALES[scale] ?? scale) : []), signs.get(coin)!];
    if (!Number(cents)) return coins;
    const small = [...figureInWords(`${Number(cents)}`, known), coin === "£" ? "pence" : known === "de" ? "Cent" : "cents"];
    return /[1-9]/.test(whole) ? [...coins, signs.get("&")!, ...small] : small;
  };

  /** Where a short form ends whose period ends no sentence. */
  let shortEnds = -1;
  for (const { 0: piece, index: place, groups } of text.matchAll(language ? pieces : PIECES)) {
    const { letters, day, coin, amount, scale, sign, word, rows, hour, figure, behind = "", to, minus, stop } = groups!;
    const ends = place + piece.length;
    const before = text.slice(Math.max(0, place - 30), place);
    if (letters) {
      const row = letters.replace(/[.\s]/g, "");
      yield { place, words: !language ? [row] : short.get(row)?.split(" ") ?? spell(row) };
    } else if (day) {
      shortEnds = ends;
      yield { place, words: [signs.get(day)!] };
    } else if (amount) {
      yield { place, words: amountSaid(amount, coin!, scale?.trim()) };
    } else if (sign) {
      const fraction = FRACTIONS[sign] ?? sign;
      const words = signs.get(fraction)?.split(" ") ?? [];
      // "2 1/2" is "two and a half", in German "zwei ein halb".
      yield { place, words: known === "en" && /[¼-¾⅓⅔]/.test(fraction) && /\d\s?$/.test(before) ? ["and", ...words.map((said) => (said === "one" ? "a" : said))] : words };
    } else if (word) {
      if (word.length === 1 || short.has(`${word}.`) || isStreet(word)) shortEnds = ends;
      yield { place, words: wordSaid(word, before, text.slice(ends, ends + 1)) };
    } else if (rows) {
      for (const { 0: row, index } of rows.matchAll(/\d+/g)) {
        if (index) yield { place: place + index, words: [], pause: "short" };
        yield { place: place + index, words: [...row].flatMap((digit) => figureInWords(digit, known)) };
      }
    } else if (hour) {
      yield { place, words: [...figureInWords(hour, known), "o'clock"] };
    } else if (figure) {
      const kind = behind.trim().replace(/^euro?$/i, "€");
      // Four digits in a name that are no year are said by twos, "PCM1840", or one by one, "NW2106". Behind a hyphen English has them in full.
      const [name] = (/^(?!19|20)\d{4}$/.test(figure) && /\p{L}-?$/u.exec(before)) || [];
      const parts = !name ? [figure] : known === "en" && name.endsWith("-") ? [inFull(figure)] : figure.match(/^[2-9]\d0/.test(figure) ? /\d/g : /\d\d/g)!;
      yield { place, words: /[€$£]/.test(kind) ? amountSaid(figure, kind) : parts.flatMap((part) => figureInWords(part, known, kind)) };
    } else if (to || minus) {
      yield { place, words: [to ? signs.get("-")! : "minus"] };
    } else if (piece !== "." || place !== shortEnds) {
      yield { place, words: [], pause: stop ? "long" : "short" };
    }
  }
}
