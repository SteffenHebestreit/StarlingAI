/**
 * A sentence as the voice is given it. A speech service cuts its text after every period, colon or
 * semicolon that is followed by a space and says the parts one by one, so "am 22. Dezember, z. B."
 * comes out in four fragments. Here everything written short is written out the way a person says it.
 *
 * Each rule applies only where the text around it shows what is meant; anything else stays as it is
 * written. A number may become words (numberWords.ts), but it never becomes another number.
 */

import { englishDigitRows, germanCardinal, germanNumbersInWords, hasResult, isSpan } from "./numberWords";

// ── What follows and what precedes ────────────────────────────────────────

/**
 * Words that open a sentence and are never nouns. After "22." a capital letter says nothing in
 * German, where nouns have one too: "die 2. Runde" is an ordinal, "Es waren 22. Dann" is an end.
 */
const SENTENCE_OPENERS: Record<"de" | "en", ReadonlySet<string>> = {
  de: new Set((
    "der die das den dem des ein eine einen einem einer eines ich du er sie es wir ihr man mein meine dein deine " +
    "sein seine unser unsere dies diese dieser dieses diesen diesem jede jeder jedes kein keine alle alles viele " +
    "einige manche beide dann danach dort da hier heute gestern jetzt nun so also aber und oder doch denn wenn weil " +
    "falls ob als wie wo was wer wann warum welche welcher welches in im am an auf aus bei beim mit nach von vom vor " +
    "zu zum zur für gegen ohne um bis ab seit über unter zwischen während wegen trotz nicht nur noch auch schon sehr " +
    "bitte ja nein außerdem deshalb daher trotzdem insgesamt zudem anschließend dabei dazu damit davon danke"
  ).split(" ")),
  en: new Set((
    "the a an i you he she it we they this that these those there here then now today tomorrow yesterday so and or " +
    "but if when while because as at by for from in into of on to with without after before not no yes please my your " +
    "his her its our their all some many most every each what who how why where which is are was do does can will also"
  ).split(" ")),
};

/**
 * Verbs and adverbs that open a sentence and are hardly ever nouns. People are called Klar and Schön,
 * so these say nothing after a title.
 */
const VERBS_AND_ADVERBS: Record<"de" | "en", ReadonlySet<string>> = {
  de: new Set((
    "soll sollen sollte kann kannst können könnte möchtest möchten magst willst wollen brauchst brauchen hast haben " +
    "hat habe hätte ist sind bin bist war wäre wird werden gibt passt geht klingt darf darfst muss musst müssen weißt " +
    "sag gib lass nimm melde schreib leider gern gerne morgen übermorgen vielleicht natürlich eigentlich übrigens " +
    "allerdings sonst somit bisher später vorher zuerst schließlich deswegen sobald solange bevor nachdem obwohl " +
    "etwa circa rund ungefähr knapp mindestens höchstens maximal dauert kostet täglich werktags morgens vormittags " +
    "nachmittags abends nachts gut klar super perfekt prima schön"
  ).split(" ")),
  en: new Set((
    "shall should would could may might must have has did does let if sure great okay about around roughly " +
    "approximately nearly almost up over under between unfortunately maybe perhaps however"
  ).split(" ")),
};

const CLOSERS = "[\"'“”‘’«»)\\]]*";
const AT_END = new RegExp(`^${CLOSERS}\\s*$`);

/** The word that follows a period, in small letters, when it is written with a capital. */
function capitalAfter(after: string): string | undefined {
  return /^\s+["„“»(]*(\p{Lu}\p{L}*)/u.exec(after)?.[1]?.toLowerCase();
}

const languagesOf = (language: "de" | "en" | undefined) => (language ? [language] : ["de", "en"] as const);

/** Whether what follows a period opens a new sentence for certain, in `language` or, without one, in either. */
function opensSentence(after: string, language?: "de" | "en"): boolean {
  const word = capitalAfter(after);
  return word !== undefined && languagesOf(language).some((one) => SENTENCE_OPENERS[one].has(word) || VERBS_AND_ADVERBS[one].has(word));
}

/** A verb with its subject after it: "Brauchst du", "Holen wir". A noun is hardly ever followed by one. */
const VERB_WITH_SUBJECT: Record<"de" | "en", RegExp> = {
  de: /^\s+["„“»(]*\p{Lu}\p{Ll}+\s(?:ich|du|er|es|man|wir|ihr|sie|Sie)(?!\p{L})/u,
  en: /^\s+["“(]*\p{Lu}\p{Ll}+\s(?:I|you|he|she|it|we|they)(?!\p{L})/u,
};

/** The same after a number with its period, where a capital and a pronoun are a verb and its subject: "am 22. Brauchst du ...". */
export function opensSentenceAfterNumber(after: string, language?: "de" | "en"): boolean {
  if (opensSentence(after, language)) return true;
  if (NEXT_MONTH.test(after) || COUNTED_NOUN.test(after)) return false;
  return languagesOf(language).some((one) => VERB_WITH_SUBJECT[one].test(after));
}

/**
 * Whether the period of an abbreviation is also the end of its sentence. `often` is for the ones a
 * sentence tends to end with ("usw."): there any capital letter is a new sentence.
 */
function endsSentence(after: string, language: "de" | "en", often: boolean): boolean {
  if (AT_END.test(after)) return true;
  return often ? /^\s+["„“»(]*\p{Lu}/u.test(after) : opensSentence(after, language);
}

/** The last word before a place; undefined where a mark or nothing at all is before it. */
function wordBefore(before: string): string | undefined {
  return /(?:^|[^\p{L}])(\p{L}+)\s*$/u.exec(before)?.[1];
}

function atSentenceStart(before: string): boolean {
  return /(?:^|[.!?…]["“”«»)]*\s+)["„“»(]*$/.test(before);
}

/**
 * Whether the number after `before` is the number of something and so begins no span: "Tag 1 – 25 km"
 * is the first day and its way, "etwa 5 – 7 km" is one length. What is numbered has its name before it.
 */
function numbersSomething(before: string, language: "de" | "en"): boolean {
  const word = wordBefore(before);
  // "iOS" is a name with its capital inside.
  if (!word || !/\p{Lu}/u.test(word) || WHOLE_DAY_OR_MONTH.test(word)) return false;
  const lower = word.toLowerCase();
  return !SENTENCE_OPENERS[language].has(lower) && !VERBS_AND_ADVERBS[language].has(lower);
}

/**
 * Like String.replace, but `replace` sees the text before a match as it has already become. Undefined
 * leaves the match alone.
 */
function rewrite(
  text: string,
  pattern: RegExp,
  replace: (match: RegExpExecArray, before: string, after: string) => string | undefined,
): string {
  let out = "";
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    out += text.slice(from, match.index);
    const end = match.index + match[0].length;
    out += replace(match, out, text.slice(end)) ?? match[0];
    from = end;
  }
  return out + text.slice(from);
}

/** `spoken` with a capital when `written` had one. */
function likeWritten(written: string, spoken: string): string {
  return /^\p{Lu}/u.test(written) ? spoken.charAt(0).toUpperCase() + spoken.slice(1) : spoken;
}

// ── Days of the week ──────────────────────────────────────────────────────

const WEEKDAYS: Record<string, string> = {
  Mo: "Montag", Di: "Dienstag", Mi: "Mittwoch", Do: "Donnerstag", Fr: "Freitag", Sa: "Samstag", So: "Sonntag",
};
const DAY_NAME = `(?:${Object.values(WEEKDAYS).join("|")}|Sonnabend)`;
const SHORT_DAY = `(?:${Object.keys(WEEKDAYS).join("|")})`;
/** "Mo.", and "Mo" where a dash joins it to another day. */
const WEEKDAY_SHORT = new RegExp(`(?<![\\p{L}\\p{N}.])(${SHORT_DAY})(\\.?)(?![\\p{L}\\p{N}])(\\s?[-–]\\s?(?=(?:${SHORT_DAY}(?:\\.|(?!\\p{L}))|${DAY_NAME})(?!\\p{L}|-\\p{L})))?`, "gu");
const DAY_NAMES_SPAN = new RegExp(`(?<=(?<!\\p{L})${DAY_NAME})[-–](?=${DAY_NAME}(?!\\p{L}))`, "gu");
/** "Sa+So", "Mi/Do", "Sa & So". */
const DAYS_JOINED = new RegExp(`(?<=(?<![\\p{L}\\p{N}.])(?:${SHORT_DAY}\\.?|${DAY_NAME}))\\s?[/+&]\\s?(?=(?:${SHORT_DAY}|${DAY_NAME})(?!\\p{L}))`, "gu");
const DAY_BEFORE = new RegExp(`${DAY_NAME}(?:,|\\s?/|\\s(?:und|oder|bis))\\s?$`, "u");
const DAY_AFTER = new RegExp(`^(?:,|\\s?/|\\s(?:und|oder|bis))\\s?(?:${SHORT_DAY}(?:\\.|(?!\\p{L}))|${DAY_NAME}(?!\\p{L}))`, "u");
/** With a colon or a comma where the day is a cell of a table or the head of a line. */
const TIME_AFTER = /^[:,]?\s(?:um\s|ab\s|von\s)?\d{1,2}(?::\d{2}(?!\d)|(?:\.\d{2})?\s?(?:Uhr|h(?!\p{L})|[-–]|bis\s))|^,?\s\d{1,2}\.(?:\s|\d)|^[:,]?\s[-−]?\d{1,2}(?:\/[-−]?\d{1,2})?\s?(?:°|Grad)/u;
const DAYTIME_AFTER = /^\s(?:Morgen|Vormittag|Mittag|Nachmittag|Abend|Nacht|früh)(?!\p{L})/u;
const OPEN_AFTER = /^[:,]?\s(?:geschlossen|geöffnet|Ruhetag|frei)(?!\p{L})/u;
const CLOCK_SHAPE = "\\d{1,2}(?:[:.]\\d{2})?";
/** What makes a day of "So" even where a sentence begins with it: "So 10-14 Uhr", "So, 20.12.", "So geschlossen.", "So: 5 °C" */
const ONLY_AFTER_SUNDAY = new RegExp(
  `^[:,]?\\s(?:${CLOCK_SHAPE}(?:\\sUhr)?\\s?(?:[-–]|bis)\\s?${CLOCK_SHAPE}\\s?(?:Uhr|h)(?!\\p{L})|\\d{1,2}:\\d{2}\\s?[-–]\\s?\\d{1,2}:\\d{2}|(?:geschlossen|Ruhetag)(?:[.,;)]|$))|^,?\\s\\d{1,2}\\.\\s?(?:\\d{1,2}\\.|Jan|Feb|März|Apr|Mai|Jun|Jul|Aug|Sep|Okt|Nov|Dez)|^[:,]\\s[-−]?\\d{1,2}(?:/[-−]?\\d{1,2})?\\s?(?:°|Grad)`,
  "u",
);
/** "Fr. von Moosgrund", "Fr. und Hr. Lindqvist": a woman, not Friday. */
const NAME_AFTER_TITLE = /^\s(?:(?:und|oder|von|van|zu|zur|de|der|den)\s)+\p{Lu}/u;
const BEFORE_WEEKDAY = new Set("am vom zum ab jeden diesen nächsten kommenden letzten".split(" "));

/**
 * "Mo.–Fr. 9 Uhr" with the days' names. Without a day, a time or a word like "am" beside it, "Fr." is
 * a woman's title and "So." a word.
 */
function writeOutWeekdays(text: string): string {
  const named = text.replace(DAY_NAMES_SPAN, " bis ").replace(DAYS_JOINED, " und ");
  return rewrite(named, WEEKDAY_SHORT, ([, day, period, dash], before, after) => {
    if (/-$/.test(before)) return undefined;
    const name = WEEKDAYS[day!]!;
    if (dash) return `${name} bis `;
    const timed = TIME_AFTER.test(after) || DAYTIME_AFTER.test(after) || OPEN_AFTER.test(after);
    const led = BEFORE_WEEKDAY.has(wordBefore(before)?.toLowerCase() ?? "");
    const beforeName = day === "Fr" && capitalAfter(after) !== undefined;
    const listed = DAY_BEFORE.test(before) || (DAY_AFTER.test(after) && (period !== "" || day !== "So"));
    // Inside a sentence the word is written small, so a capital "So" is the day.
    const isWord = day === "So" && !period && (atSentenceStart(before) || /:\s+["„“»]?$/.test(before)) && !ONLY_AFTER_SUNDAY.test(after);
    // "Fr. nur bis 16 Uhr": the name after a woman's title would have a capital.
    const goesOn = period && day !== "So" && /^\s\p{Ll}/u.test(after) && !(day === "Fr" && NAME_AFTER_TITLE.test(after));
    if (timed ? isWord : !(led && period) && !goesOn && (!listed || beforeName)) return undefined;
    // With a noun after it, "am Mo." says no more than any other day whether the sentence goes on.
    return name + (period && !timed && endsSentence(after, "de", true) ? "." : "");
  });
}

// ── Abbreviations ─────────────────────────────────────────────────────────

interface Abbreviation {
  /** Written with its periods; `~` stands for the space some leave out. */
  written: string;
  spoken: string;
  /** What has to come next for it to be this abbreviation at all. */
  before?: "number" | "name";
  /** Whether a new sentence can come after it, so that its period stays: seldom, or often. */
  ends?: "seldom" | "often";
  /** Where the same letters are something else. */
  unless?: (before: string, after: string, written: string) => boolean;
}

/** "Max." with a capital inside a sentence is somebody's name. */
const isNameInside = (before: string, _after: string, written: string) => (
  /^\p{Lu}/u.test(written) && !atSentenceStart(before) && !/[:(–-]\s*$/.test(before)
);
/** "Fälle dieser Art. 3 davon ...": the kind, not an article, unless the law it is in follows the number. */
const isKind = (before: string, after: string) => (
  /(?:^|[^\p{L}])(?:die|diese|jede|(?:[mds]?ein|ihr|unser)e|(?!(?:oder|aber|über|unter|hinter)\s)\p{L}*er)\s*$/iu.test(before)
  && !/^\s*\d+\s+(?:Abs|\p{Lu}{2})/u.test(after)
);
/** "in Größe S. 5 Stück", "M oder S. 5 Stück". */
const isSize = (before: string) => /(?:^|[^\p{L}])(?:Größen?|in|X{0,3}[SML])(?:\s?(?:,|\/|und|oder))?\s*$/u.test(before);

const ABBREVIATIONS: Record<"de" | "en", readonly Abbreviation[]> = {
  de: [
    { written: "z.~B.", spoken: "zum Beispiel" },
    { written: "d.~h.", spoken: "das heißt" },
    { written: "i.~d.~R.", spoken: "in der Regel" },
    { written: "u.~a.", spoken: "unter anderem", ends: "seldom" },
    { written: "v.~a.", spoken: "vor allem" },
    { written: "z.~T.", spoken: "zum Teil" },
    { written: "u.~U.", spoken: "unter Umständen" },
    { written: "o.~ä.", spoken: "oder Ähnliches", ends: "often" },
    { written: "o.~Ä.", spoken: "oder Ähnliches", ends: "often" },
    { written: "u.~ä.", spoken: "und Ähnliches", ends: "often" },
    { written: "u.~Ä.", spoken: "und Ähnliches", ends: "often" },
    { written: "s.~o.", spoken: "siehe oben", ends: "often" },
    { written: "s.~u.", spoken: "siehe unten", ends: "often" },
    { written: "v.~Chr.", spoken: "vor Christus", ends: "seldom" },
    { written: "n.~Chr.", spoken: "nach Christus", ends: "seldom" },
    { written: "bzw.", spoken: "beziehungsweise" },
    { written: "ca.", spoken: "circa" },
    { written: "usw.", spoken: "und so weiter", ends: "often" },
    { written: "vorauss.", spoken: "voraussichtlich" },
    { written: "z.~Zt.", spoken: "zurzeit" },
    { written: "tägl.", spoken: "täglich" },
    { written: "mtl.", spoken: "monatlich" },
    { written: "MwSt.", spoken: "Mehrwertsteuer", ends: "often" },
    { written: "MwSt", spoken: "Mehrwertsteuer" },
    { written: "etc.", spoken: "et cetera", ends: "often" },
    { written: "ggf.", spoken: "gegebenenfalls" },
    { written: "evtl.", spoken: "eventuell" },
    { written: "inkl.", spoken: "inklusive", ends: "seldom" },
    { written: "exkl.", spoken: "exklusive", ends: "seldom" },
    { written: "zzgl.", spoken: "zuzüglich", ends: "seldom" },
    { written: "bspw.", spoken: "beispielsweise" },
    { written: "vgl.", spoken: "vergleiche" },
    { written: "max.", spoken: "maximal", before: "number", unless: isNameInside },
    { written: "min.", spoken: "mindestens", before: "number", unless: isNameInside },
    { written: "Nr.", spoken: "Nummer", before: "number" },
    { written: "S.", spoken: "Seite", before: "number", unless: isSize },
    { written: "Abs.", spoken: "Absatz", before: "number" },
    { written: "Art.", spoken: "Artikel", before: "number", unless: isKind },
    { written: "Kap.", spoken: "Kapitel", before: "number" },
    { written: "Abb.", spoken: "Abbildung", before: "number" },
    { written: "Bd.", spoken: "Band", before: "number" },
    { written: "Tel.", spoken: "Telefon", ends: "seldom" },
    { written: "Jh.", spoken: "Jahrhundert", ends: "seldom" },
    { written: "Hbf.", spoken: "Hauptbahnhof", ends: "often" },
    { written: "Bhf.", spoken: "Bahnhof", ends: "often" },
    { written: "Co.~KG", spoken: "Co KG" },
    { written: "Co.", spoken: "Co", ends: "often" },
    { written: "Dr.~med.", spoken: "Doktor", before: "name" },
    { written: "Dr.", spoken: "Doktor", before: "name" },
    { written: "Prof.", spoken: "Professor", before: "name" },
    { written: "Hr.", spoken: "Herr", before: "name" },
    { written: "Fr.", spoken: "Frau", before: "name" },
    { written: "Kpt.", spoken: "Kapitän", before: "name" },
    { written: "St.", spoken: "Sankt", before: "name" },
    { written: "Dipl.-Ing.", spoken: "Diplomingenieur", before: "name" },
    { written: "Ing.", spoken: "Ingenieur", before: "name" },
  ],
  en: [
    { written: "e.~g.", spoken: "for example" },
    { written: "i.~e.", spoken: "that is" },
    { written: "etc.", spoken: "et cetera", ends: "often" },
    { written: "vs.", spoken: "versus" },
    { written: "approx.", spoken: "approximately" },
    // "No. 3 people replied": where a sentence begins it may as well be an answer.
    { written: "No.", spoken: "number", before: "number", unless: atSentenceStart },
    { written: "fig.", spoken: "figure", before: "number" },
    { written: "vol.", spoken: "volume", before: "number" },
    { written: "p.", spoken: "page", before: "number", unless: (_before, _after, written) => written === "P." },
    { written: "pp.", spoken: "pages", before: "number" },
    { written: "Co.", spoken: "Co", ends: "often" },
    { written: "Inc.", spoken: "Incorporated", ends: "often" },
    { written: "Ltd.", spoken: "Limited", ends: "often" },
    { written: "Jr.", spoken: "Junior", ends: "often" },
    { written: "Sr.", spoken: "Senior", ends: "often" },
    { written: "Dr.", spoken: "Doctor", before: "name" },
    { written: "Prof.", spoken: "Professor", before: "name" },
    { written: "Mr.", spoken: "Mr", before: "name" },
    { written: "Mrs.", spoken: "Mrs", before: "name" },
    { written: "Ms.", spoken: "Ms", before: "name" },
    { written: "St.", spoken: "St", before: "name" },
    { written: "Mt.", spoken: "Mount", before: "name" },
  ],
};

/** One pattern for a table's abbreviations, the longest first; a small first letter also matches as a capital. */
function abbreviationPattern(entries: readonly Abbreviation[]): { pattern: RegExp; find: (written: string) => Abbreviation } {
  const key = (written: string) => written.replace(/[~\s]/g, "");
  const byKey = new Map(entries.map((entry) => [key(entry.written), entry]));
  const alternatives = [...entries]
    .sort((a, b) => b.written.length - a.written.length)
    .map(({ written }) => {
      const source = written.replace(/\./g, "\\.").replace(/~/g, "\\s?");
      const first = source.charAt(0);
      return first === first.toLowerCase() ? `[${first}${first.toUpperCase()}]${source.slice(1)}` : source;
    });
  return {
    pattern: new RegExp(`(?<![\\p{L}\\p{N}.])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`, "gu"),
    find: (written) => byKey.get(key(written)) ?? byKey.get(key(written.charAt(0).toLowerCase() + written.slice(1)))!,
  };
}

const ABBREVIATION_PATTERNS = { de: abbreviationPattern(ABBREVIATIONS.de), en: abbreviationPattern(ABBREVIATIONS.en) };

function writeOutAbbreviations(text: string, language: "de" | "en"): string {
  const { pattern, find } = ABBREVIATION_PATTERNS[language];
  // In a law, "S." after a paragraph's part is one of its sentences and no page.
  const source = language === "de" ? text.replace(/(?<=(?<!\p{L})Abs(?:\.|atz)\s?\d{1,2}\p{Ll}?\s)S\.(?=\s?\d)/gu, "Satz") : text;
  return rewrite(source, pattern, ([written], before, after) => {
    const entry = find(written);
    if (entry.unless?.(before, after, written)) return undefined;
    // "Nr. A12" is numbered too; "S. A12" may be anything.
    if (entry.before === "number" && !(entry.written === "Nr." ? /^\s*\p{Lu}{0,3}-?\d/u : /^\s*\d/).test(after)) return undefined;
    if (entry.before === "name" && !isName(after, language) && !TITLES_TOGETHER.test(after)) return undefined;
    // The period at the very end of a text is always the sentence's too.
    const ends = entry.ends ? endsSentence(after, language, entry.ends === "often") : !entry.before && AT_END.test(after);
    return likeWritten(written, entry.spoken) + (ends && written.endsWith(".") ? "." : "");
  });
}

/** "Hr. und Fr. Lindqvist": the name comes after the second title. */
const TITLES_TOGETHER = /^\s(?:und|oder)\s(?:Fr\.|Hr\.|Frau|Herrn?|Dr\.|Prof\.)\s+\p{Lu}/u;

/** Whether a capital follows that is no article, pronoun or the like: "Dr. Lindqvist", not "Frau Dr. Sie kommt". */
function isName(after: string, language: "de" | "en"): boolean {
  const word = capitalAfter(after);
  return word !== undefined && !SENTENCE_OPENERS[language].has(word);
}

const TITLES = new Set(["herr", "herrn", "frau", "doktor", "professor", "mr", "mrs", "ms", "doctor"]);
/** Words that somebody's name follows. After a verb a letter may as well be an answer: "Richtig ist B. Moosgrund ...". */
const BEFORE_NAMES: Record<"de" | "en", ReadonlySet<string>> = {
  de: new Set("von mit bei für an gegen ohne nach zu und oder als wie laut neben über".split(" ")),
  en: new Set("by from to with for of and or as at".split(" ")),
};

/**
 * "J. Berg" without the period the service would cut at. After a noun the letter may as well end a
 * sentence ("Vitamin C. Moosgrund ..."), and so may one named together with another ("A und B.
 * Variante B ..."): there it stays, for a short pause is better than two sentences run together.
 */
function joinInitials(text: string, language: "de" | "en"): string {
  return rewrite(text, /(?<![\p{L}\p{N}.])\p{Lu}\.(?:\s?\p{Lu}\.)*(?=\s?\p{Lu}\p{L})/gu, ([initials], before, after) => {
    const previous = wordBefore(before)?.toLowerCase();
    const named = previous ? TITLES.has(previous) || BEFORE_NAMES[language].has(previous) : !/:\s*$/.test(before);
    const oneOfSeveral = /(?:^|[^\p{L}\p{N}])\p{Lu}\d{0,2}(?:,|,?\s\p{Ll}+)\s$/u.test(before);
    if (!named || oneOfSeveral || opensSentence(after, language)) return undefined;
    return initials.replace(/\.\s?/g, " ").trim() + (/^\s/.test(after) ? "" : " ");
  });
}

// ── German numbers, ordinals and dates ────────────────────────────────────

const IRREGULAR_ORDINALS: Record<number, string> = { 1: "erst", 3: "dritt", 7: "siebt", 8: "acht" };

type OrdinalEnding = "e" | "en" | "em" | "er" | "es";

/** "zweiundzwanzigsten" for 22 and "en"; `value` is 1 to 999. */
function germanOrdinal(value: number, ending: OrdinalEnding): string {
  const rest = value % 100;
  const hundreds = value - rest;
  const start = hundreds === 0 ? "" : hundreds === 100 ? "hundert" : germanCardinal(hundreds);
  const stem = rest === 0 ? "st" : IRREGULAR_ORDINALS[rest] ?? `${germanCardinal(rest)}${rest < 20 ? "t" : "st"}`;
  return `${start}${stem}${ending}`;
}

const MONTHS = [
  "Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember",
];
const MONTH_FORMS: Record<string, string> = {
  Jänner: "Jänner", Feber: "Feber", "Jan.": "Januar", "Feb.": "Februar", "Mär.": "März", "Apr.": "April", "Jun.": "Juni",
  "Jul.": "Juli", "Aug.": "August", "Sep.": "September", "Sept.": "September", "Okt.": "Oktober", "Nov.": "November",
  "Dez.": "Dezember",
};
for (const month of MONTHS) MONTH_FORMS[month] = month;
const MONTH = `(?:${Object.keys(MONTH_FORMS).sort((a, b) => b.length - a.length).join("|").replace(/\./g, "\\.")})(?!\\p{L})`;
const NEXT_MONTH = new RegExp(`^\\s+(${MONTH})`, "u");
const WHOLE_DAY_OR_MONTH = new RegExp(`^(?:${DAY_NAME}s?|${MONTHS.join("|")})$`);
const DAY_OF_MONTH = new RegExp(`^(?:0?[1-9]|[12]\\d|3[01])\\.\\s+${MONTH}`, "u");
/** Days named together before one month: "3. bis 5. Mai", "3., 4. und 5. Mai". */
const DAYS_THEN_MONTH = new RegExp(`^(?:\\s*(?:,|und|oder|bis)\\s*\\d{1,2}\\.)+\\s+${MONTH}`, "u");

/** Whether a text begins with a day and its month ("22. Dezember"), and so not with a numbered item. */
export function startsWithDate(text: string): boolean {
  return DAY_OF_MONTH.test(text);
}

/** The ending an ordinal takes after a word that says its case. Those ending in -r say it only with the word before them. */
const ENDING_AFTER: Record<string, OrdinalEnding> = {
  die: "e", das: "e", diese: "e", dieses: "e", jede: "e", jedes: "e", jene: "e", welche: "e", welches: "e",
  ans: "e", ins: "e", aufs: "e", fürs: "e", ums: "e", durchs: "e",
  den: "en", dem: "en", des: "en", am: "en", vom: "en", zum: "en", zur: "en", beim: "en", im: "en",
  diesen: "en", diesem: "en", jeden: "en", jedem: "en",
};
const FEMININE_OR_SUBJECT = new Set(["der", "dieser", "jeder", "jener", "welcher"]);
const DATIVE_PREPOSITIONS = new Set((
  "in an auf aus bei mit nach von zu ab vor hinter neben zwischen über unter wegen trotz innerhalb außerhalb gegenüber"
).split(" "));
/**
 * Feminine nouns, by their endings and by the last part of a compound ("Halbzeit", "Reihenfolge"),
 * without the masculine ones that end the same way. A neuter noun never follows "der" and an ordinal.
 */
const FEMININE_NOUN = new RegExp(
  "^(?!(?:erbe|bote|wille|glaube|hase|löwe|neffe|riese|opa|papa|\\p{L}*(?:name|kollege|buchstabe|gedanke|zeuge|junge|experte|" +
  "loge|käse|vorsitzende|abgeordnete|angestellte|beamte|(?<!se|ur)kunde|sprung|schwung))$)" +
  "\\p{L}*(?:e|a|ung|ion|heit|keit|schaft|tät|ik|enz|(?:di|in)stanz|[akn]tur|tei|erei|elei|(?:er|[tgd])in|zeit|arbeit|nacht|stadt|" +
  "frau|hand|(?<!ein|auf)wand|bahn|bank|fahrt|geburt|flucht|form|norm|frist|kraft|macht|nachricht|schicht|sicht|" +
  "antwort|person|saison|schrift|spur|tour|figur|tür|uhr|wahl|zahl|welt|mail|nummer|ziffer|kammer|klammer|mutter|tochter|schwester|staffel|tafel|formel|regel|insel|" +
  "dosis|basis|show|burg|party|app|vorsitzenden)$",
  "iu",
);
/** Neuter nouns that are counted by their place, and the endings that make a noun neuter. */
const NEUTER_NOUN = new RegExp(
  "^\\p{L}*(?:jahr|jahrhundert|jahrtausend|quartal|semester|kapitel|geschoss|stockwerk|wochenende|spiel|treffen|gleis|kind|mal|" +
  "tor|zimmer|haus|bild|buch|team|projekt|angebot|ergebnis|konzert|album|chen|lein|um|ment)$",
  "iu",
);
/** Nouns that are counted by their place without an article: "Musterweg 3, 2. Stock". */
const COUNTED_ALONE = new RegExp(
  "^\\s+(\\p{L}*(?:tag|woche|monat|jahr|halbjahr|quartal|semester|jahrhundert|stock|stockwerk|etage|geschoss|kapitel|abschnitt|" +
  "absatz|teil|band|schritt|platz|rang|runde|spieltag|halbzeit|klasse|liga|auflage|reihe|staffel|folge|generation|gang|versuch|fc))(?!\\p{L})",
  "iu",
);
/** The ending an ordinal has when nothing before it shows a case: the noun's own. */
const endingOfNoun = (noun: string): OrdinalEnding => (FEMININE_NOUN.test(noun) ? "e" : NEUTER_NOUN.test(noun) ? "es" : "er");
/** What follows an ordinal: other ordinals of its row, an adjective, and the noun they belong to. */
const NOUN_AFTER_ORDINAL = new RegExp(
  "^(?:\\s*(?:,|und|oder|bis|[-–/])\\s*(?:der\\s+)?\\d{1,3}\\.)*" +
  "\\s+(?:(?!(?:\\p{Ll}*einen|den|diesen|jeden|gegen|wegen|neben|zwischen)\\s)\\p{Ll}+en\\s+)?(?:\\p{L}+-)*(\\p{Lu}\\p{L}*)",
  "u",
);
/**
 * Nouns that are counted by their place after "am", "vom" and "zum", and nouns with nothing after
 * them. After "am 22." another capital may as well begin the next sentence.
 */
const COUNTED_NOUN = new RegExp(
  "^\\s+[\"„“»]?(?:\\p{L}*(?:tage?|abend|mittwoch|woche(?:nende)?|monat|jahr|jahrhundert|jahrtausend|jubiläum|advent|mal|platz|rang|preis|" +
  "stock|stockwerk|geschoss|quartal|semester|halbjahr|kapitel|abschnitt|absatz|satz|teil|band|punkt|schritt|spiel|lauf|gang|" +
  "versuch|anlauf|termin|kurs|treffen|kilometer|gleis|kind|krieg|vorsitzenden)(?!\\p{L})|\\p{Lu}[\\p{L}-]*(?:[.?;)]|$))",
  "iu",
);
const VERB = "(?!(?:ge\\p{L}+t|mit|seit|jetzt|nicht|erst|fast|dort|statt|laut|selbst)\\s)" +
  "(?:\\p{Ll}+t|sind|war|waren|wird|werden|kann|können|soll|sollen|muss|müssen|darf|will|wollen|haben)\\s";
/** A capital with a verb after it, and more: "Mira kommt auch". That is how a sentence begins; "Bahnhof wieder" goes on with one. */
const SUBJECT_AND_VERB = new RegExp(`^\\s+["„“»]?\\p{Lu}\\p{L}*\\s${VERB}`, "u");
/** Prepositions a date follows without an article ("bis 3. Mai", "für Dienstag, 22. Dezember"). */
const DATE_PREPOSITIONS = new Set("ab bis seit von vor nach zwischen gegen auf für um über statt".split(" "));
/** After these a number with a period is a day even where the sentence ends with it: "Wir sehen uns am 22." */
const DAY_ALONE_AFTER = new Set(["am", "vom", "zum"]);
const ARTICLE_OF_A_DAY = new RegExp(`(?:${DAY_NAME},?\\s+den|(?<!\\p{L})(?:seit|ab|nach|vor)\\s+dem)\\s*$`, "iu");
const isDayAlone = (before: string) => DAY_ALONE_AFTER.has(wordBefore(before)?.toLowerCase() ?? "") || ARTICLE_OF_A_DAY.test(before);

/**
 * Whether a day named without its month ends its sentence before a capital that may be a noun. Things
 * are counted up to a dozen, so a higher number is a day; a lower one is one where the next words
 * begin a sentence. "zum 2. Bürgermeister" is never a day, "bis zum 2." may be.
 */
function dayMayEnd(value: number, before: string, after: string): boolean {
  if (capitalAfter(after) === undefined || COUNTED_NOUN.test(after)) return false;
  if (/zum\s*$/i.test(before) && !/(?:^|[^\p{L}])bis\s+zum\s*$/iu.test(before)) return false;
  return value > 12 || (!atSentenceStart(before.replace(/\p{L}+\s*$/u, "")) && SUBJECT_AND_VERB.test(after));
}

const WEEKDAY = /(?:^|[^\p{L}])(?:(\p{L}+)\s+)?(?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonnabend|Sonntag),?\s*$/u;
const ORDINAL_STEM = "(?:\\p{L}*hundert)?(?:erst|zweit|dritt|viert|fünft|sechst|siebt|acht|neunt|\\p{L}*zehnt|elft|zwölft)|\\p{L}+[zß]igst|\\p{L}*hundertst";
/** An ordinal already written out, with nothing but a joining word since: the next one has the same case. */
const AFTER_ORDINAL = new RegExp(`(?<!\\p{L})(?:${ORDINAL_STEM})(en|er|e)(?:\\s+\\p{Lu}\\p{L}+)?(?:\\s+\\d{2}(?:\\d{2})?)?\\s*(?:,|(?<=\\s)(?:und|oder|bis))\\s*$`, "iu");

/** The ending of an ordinal with an article or a word like one before it; undefined without one. */
function endingAfterArticle(before: string, after: string, isMonth: boolean): OrdinalEnding | undefined {
  const joined = AFTER_ORDINAL.exec(before)?.[1] as OrdinalEnding | undefined;
  if (joined) return joined;
  const word = wordBefore(before);
  if (!word) return undefined;
  const lower = word.toLowerCase();
  if (Object.hasOwn(ENDING_AFTER, lower)) return ENDING_AFTER[lower];
  if (FEMININE_OR_SUBJECT.has(lower)) {
    // "der" is the subject before a masculine noun, a month among them, and a day named alone is one
    // too. Before a feminine noun it is always "of" or "to", and after a preposition as well.
    if (isMonth) return "e";
    const noun = NOUN_AFTER_ORDINAL.exec(after)?.[1];
    const earlier = wordBefore(before.slice(0, before.trimEnd().length - word.length))?.toLowerCase() ?? "";
    return (noun && FEMININE_NOUN.test(noun)) || DATIVE_PREPOSITIONS.has(earlier) ? "en" : "e";
  }
  const possessive = /^(?:ein|kein|mein|dein|sein|ihr|unser|eur)(e|en|em|er|es)$/.exec(lower)?.[1];
  if (possessive) return possessive === "e" ? "e" : "en";
  // "unser 10. Jubiläum": without an ending of its own the word leaves it to the ordinal to show the gender.
  if (!isMonth && /^(?:ein|kein|mein|dein|sein|ihr|unser|euer)$/.test(lower)) {
    const noun = NOUN_AFTER_ORDINAL.exec(after)?.[1];
    return noun ? (NEUTER_NOUN.test(noun) ? "es" : "er") : undefined;
  }
  return undefined;
}

/** The ending of a day before its month, which needs no article: "Heute ist Dienstag, 22. Dezember". */
function endingBeforeMonth(before: string): OrdinalEnding {
  const article = endingAfterArticle(before, "", true);
  if (article) return article;
  const weekday = WEEKDAY.exec(before);
  const word = (weekday ? weekday[1] : wordBefore(before))?.toLowerCase();
  if (!word) return "er";
  if (ENDING_AFTER[word] === "en" || DATE_PREPOSITIONS.has(word)) return "en";
  // "Am kommenden Dienstag, 22. Dezember": the day has the case its weekday's adjective shows.
  if (weekday && word.endsWith("en")) return "en";
  // An adjective between the article and the day has the ending the day takes: "am kommenden 22. Dezember".
  const adjective = /(?:^|[^\p{L}])(\p{L}+)\s+\p{Ll}+e(n?)\s*$/u.exec(before);
  if (adjective && endingAfterArticle(adjective[1]!, "", true)) return adjective[2] ? "en" : "e";
  return "er";
}

function spokenDay(day: number, ending: OrdinalEnding, before: string): string {
  const word = germanOrdinal(day, ending);
  return atSentenceStart(before) ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

const NOT_IN_NUMBER = "(?<![\\p{L}\\p{N}.,:/+−€$£-])";
const DAY = "(0?[1-9]|[12]\\d|3[01])";
const MONTH_NUMBER = "(0?[1-9]|1[0-2])";
/** "22.12.", "22.12.2026", "22. 12. 2026" and "22.12.26". */
const DATE = new RegExp(`${NOT_IN_NUMBER}${DAY}\\.\\s?${MONTH_NUMBER}\\.(?:\\s?([12]\\d{3})|(\\d{2}))?(?![\\p{L}\\p{N}]|[.,:/-]\\d)`, "gu");
const DATE_AHEAD = `${DAY}\\.\\s?${MONTH_NUMBER}\\.(?!\\p{L})`;
const DATE_SPAN = new RegExp(`(${NOT_IN_NUMBER}\\d{1,2}\\.\\d{1,2}\\.(?:\\d{4}|\\d{2})?)\\s?([-–/])\\s?(?=\\d{1,2}\\.\\d{1,2}\\.)`, "gu");
const DAY_SPAN = new RegExp(`(${NOT_IN_NUMBER}\\d{1,2}\\.)\\s?([-–/])\\s?(?=\\d{1,2}\\.\\s+${MONTH}|${DATE_AHEAD})`, "gu");
/** A day whose month only the last one of its row has: "24. und 25.12.", "3., 4. und 5.12.". */
const DAY_BEFORE_DATE = new RegExp(`${NOT_IN_NUMBER}${DAY}\\.(?=(?:(?:,|\\s(?:und|oder|bis))\\s\\d{1,2}\\.)*\\s(?:und|oder|bis)\\s${DATE_AHEAD})`, "gu");
const ORDINAL = new RegExp(`${NOT_IN_NUMBER}(\\d{1,3})\\.(?=\\s|,|$|["“”«»)])`, "gu");

/** "2026-10-11", as machines write it. */
const ISO_DATE = new RegExp(`${NOT_IN_NUMBER}([12]\\d{3})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])(?![\\p{L}\\p{N}]|[-.:/][\\p{L}\\p{N}])`, "gu");

/** What is numbered with periods as well: "Kapitel 4.2.", "Version 2.3. und 2.4.". */
const NUMBERED_WITH_PERIODS = new RegExp(
  "(?:^|[^\\p{L}])(?:Version(?:en)?|Release|Kapitel|Abschnitt|Punkt|Ziffer|Regel|Tabelle|Abbildung|Nummer|Artikel|Absatz|Paragraf)" +
  "\\s*[:,(]?\\s*(?:[\\d.]+(?:,|\\s(?:und|oder|bis))\\s+)*$",
  "iu",
);
const BEFORE_A_DATE = new Set("der den dem ab bis seit".split(" "));
/** "24.12., danach" and "Papier 16.12., Glas": a row of dates goes on after a word or two. */
const ROW_OF_DATES = new RegExp(`te[nr]?\\s(?:${MONTHS.join("|")})(?:\\s\\d{4})?(?:,|\\s(?:und|oder))(?:\\s(?!(?:auf|die|mit)\\s)\\p{L}+){1,2}\\s$`, "u");
/** Where the sentence does not end with the period of "22.12.". */
const GOES_ON = /^(?:[,;:)]|\s?[-–—]\s|\s+(?:\p{Ll}|\d{1,2}(?::\d{2}|\sUhr|\sbis\s\d)))/u;

/** Whether "22.12." is a day and no version or chapter, which only its surroundings tell. */
function isDate(day: string, month: string, year: string | undefined, before: string, after: string): boolean {
  if (NUMBERED_WITH_PERIODS.test(before)) return false;
  const word = wordBefore(before)?.toLowerCase() ?? "";
  // No version has a zero before its first number.
  if (year?.length === 4 || DAY_ALONE_AFTER.has(word) || AFTER_ORDINAL.test(before) || WEEKDAY.test(before) || day.startsWith("0")) return true;
  const goesOn = !year && GOES_ON.test(after);
  // "Ubuntu 22.04."
  if (month.startsWith("0") && day.length === 2) return goesOn || !numbersSomething(before, "de");
  // "Node 22.12. npm ist dabei": a command or an "iPhone" begins its sentence with a small letter.
  const mayEnd = numbersSomething(before, "de") && /^\s+(?!(?:bis|und|oder)\s)\p{Ll}/u.test(after);
  const late = Number(day) > 12;
  if ((late && goesOn && !mayEnd) || (!year && ROW_OF_DATES.test(before))) return true;
  const marked = BEFORE_A_DATE.has(word) || /[:(]\s*$/.test(before);
  return goesOn ? marked || DATE_AFTER.test(after) : marked && (year ? late : day.length + month.length === 4);
}
const DATE_AFTER = new RegExp(`^\\sbis\\s${DATE_AHEAD}`, "u");

function writeOutDates(text: string): string {
  const joint = (_match: string, day: string, mark: string) => `${day}${mark === "/" ? " und " : " bis "}`;
  const named = rewrite(
    text.replace(ISO_DATE, "$3.$2.$1").replace(DATE_SPAN, joint).replace(DAY_SPAN, joint),
    DAY_BEFORE_DATE,
    ([, day], before) => (NUMBERED_WITH_PERIODS.test(before) ? undefined : spokenDay(Number(day), endingBeforeMonth(before), before)),
  );
  return rewrite(named, DATE, ([, day, month, fullYear, shortYear], before, after) => {
    const year = fullYear ?? shortYear;
    if (!isDate(day!, month!, year, before, after)) return undefined;
    const date = `${spokenDay(Number(day), endingBeforeMonth(before), before)} ${MONTHS[Number(month) - 1]}`;
    return year ? `${date} ${year}` : GOES_ON.test(after) ? date : `${date}.`;
  });
}

function writeOutOrdinals(text: string): string {
  return rewrite(text, ORDINAL, ([, digits], before, after) => {
    const value = Number(digits);
    if (value === 0 || digits!.startsWith("0")) return undefined;
    if (value <= 31 && (NEXT_MONTH.test(after) || DAYS_THEN_MONTH.test(after))) {
      return spokenDay(value, endingBeforeMonth(before), before);
    }
    const ending = endingAfterArticle(before, after, false);
    if (!ending) {
      const noun = COUNTED_ALONE.exec(after)?.[1];
      if (!noun) return undefined;
      if (/(?:^|[,(:–-])\s*$/.test(before)) return spokenDay(value, endingOfNoun(noun), before);
      // "in 3. Generation": with no article the ordinal shows the case.
      return /(?:^|\s)(?:in|ab|seit|nach|vor|aus|mit)\s*$/iu.test(before) ? germanOrdinal(value, FEMININE_NOUN.test(noun) ? "er" : "em") : undefined;
    }
    const word = germanOrdinal(value, ending);
    // A comma or a small letter after the period: the sentence goes on, so the period made an ordinal.
    if (/^(?:,|\s+\p{Ll})/u.test(after)) return word;
    const ends = AT_END.test(after) || opensSentenceAfterNumber(after, "de");
    if (value <= 31 && isDayAlone(before)) {
      // "am 22. 15 Uhr" goes on; before any other figure nothing says so.
      if (/^\s+\d/.test(after)) return /^\s+\d{1,2}\sUhr/.test(after) ? word : `${word}.`;
      return ends || dayMayEnd(value, before, after) ? `${word}.` : word;
    }
    return !ends && capitalAfter(after) !== undefined ? word : undefined;
  });
}

const SHORT_MONTH = new RegExp(`(?<=(?:ste|te)[nr]?\\s)(?:${Object.keys(MONTH_FORMS).filter((form) => form.endsWith(".")).join("|").replace(/\./g, "\\.")})`, "gu");

/** "zweiundzwanzigsten Dez." once the day is written out. */
function writeOutMonths(text: string): string {
  return rewrite(text, SHORT_MONTH, ([form], _before, after) => (
    MONTH_FORMS[form]! + (endsSentence(after, "de", false) ? "." : "")
  ));
}

// ── Times ─────────────────────────────────────────────────────────────────

const CLOCK = "([01]?\\d|2[0-4])(?:[:.]([0-5]\\d))?";
const CLOCK_MINUTES = "([01]?\\d|2[0-4]):([0-5]\\d)";
const NOT_A_DURATION = "(?!\\d|:\\d|\\s*(?:Uhr|Minuten|Stunden|Sekunden|Min\\b|min\\b|Std\\b|h\\b))";
const CLOCK_SPAN = new RegExp(`${NOT_IN_NUMBER}${CLOCK}(\\s?Uhr)?(\\s?[-–]\\s?|\\sbis\\s|\\sund\\s)${CLOCK}\\s?Uhr(?!\\p{L})`, "gu");
const BARE_CLOCK_SPAN = new RegExp(`${NOT_IN_NUMBER}${CLOCK_MINUTES}\\s?(?:[-–]|\\sbis\\s)\\s?${CLOCK_MINUTES}${NOT_A_DURATION}`, "gu");
/** "8–18:30", with nothing else to say that these are hours. */
const HOUR_TO_CLOCK = new RegExp(`${NOT_IN_NUMBER}([01]?\\d|2[0-4])[-–]${CLOCK_MINUTES}${NOT_A_DURATION}`, "gu");
const CLOCK_TIME = new RegExp(`${NOT_IN_NUMBER}([01]?\\d|2[0-4])[:.]([0-5]\\d)\\s?Uhr(?!\\p{L})`, "gu");
const BARE_CLOCK_TIME = new RegExp(`(?<=(?:^|[^\\p{L}])(?:um|ab|gegen)\\s)${CLOCK_MINUTES}${NOT_A_DURATION}`, "giu");

function clock(hour: string, minutes: string | undefined): string {
  return `${Number(hour)} Uhr${minutes && Number(minutes) > 0 ? ` ${Number(minutes)}` : ""}`;
}

function writeOutTimes(text: string): string {
  const spans = rewrite(text, CLOCK_SPAN, ([, fromHour, fromMinutes, named, joint, toHour, toMinutes], before) => {
    const to = clock(toHour!, toMinutes);
    if (/[-–]/.test(joint!)) {
      // "Linie 4 – 9 Uhr": the number of the line, and a time.
      const isTime = named !== undefined || fromMinutes !== undefined || !/\s/.test(joint!) || !numbersSomething(before, "de");
      if (!isTime) return `${fromHour}${joint}${to}`;
    } else if (named !== undefined) {
      return undefined;
    }
    const from = fromMinutes === undefined ? String(Number(fromHour)) : clock(fromHour!, fromMinutes);
    return `${from} ${joint!.trim() === "und" ? "und" : "bis"} ${to}`;
  });
  return spans
    .replace(BARE_CLOCK_SPAN, (_match, a: string, b: string, c: string, d: string) => `${clock(a, b)} bis ${clock(c, d)}`)
    .replace(HOUR_TO_CLOCK, (match, from: string, to: string, minutes: string) => (Number(from) < Number(to) ? `${Number(from)} bis ${clock(to, minutes)}` : match))
    .replace(CLOCK_TIME, (_match, hour: string, minutes: string) => clock(hour, minutes))
    .replace(BARE_CLOCK_TIME, (_match, hour: string, minutes: string) => clock(hour, minutes));
}

// ── Units ─────────────────────────────────────────────────────────────────

/** A unit as it is written, with the word for one of it and for any other number. */
type Units = Record<string, readonly [one: string, many: string]>;

const UNITS: Record<"de" | "en", Units> = {
  de: {
    "km/h": ["Kilometer pro Stunde", "Kilometer pro Stunde"],
    "m/s": ["Meter pro Sekunde", "Meter pro Sekunde"],
    km: ["Kilometer", "Kilometer"], m: ["Meter", "Meter"], cm: ["Zentimeter", "Zentimeter"], mm: ["Millimeter", "Millimeter"],
    "km²": ["Quadratkilometer", "Quadratkilometer"], "m²": ["Quadratmeter", "Quadratmeter"], "m³": ["Kubikmeter", "Kubikmeter"],
    kg: ["Kilogramm", "Kilogramm"], g: ["Gramm", "Gramm"], mg: ["Milligramm", "Milligramm"],
    l: ["Liter", "Liter"], ml: ["Milliliter", "Milliliter"],
    "%": ["Prozent", "Prozent"], "°C": ["Grad", "Grad"], "°F": ["Grad Fahrenheit", "Grad Fahrenheit"], "°": ["Grad", "Grad"],
    "€": ["Euro", "Euro"], EUR: ["Euro", "Euro"], Euro: ["Euro", "Euro"], $: ["Dollar", "Dollar"], USD: ["Dollar", "Dollar"],
    US$: ["Dollar", "Dollar"], ct: ["Cent", "Cent"], CHF: ["Franken", "Franken"], "£": ["Pfund", "Pfund"], "Stk.": ["Stück", "Stück"],
    EL: ["Esslöffel", "Esslöffel"], TL: ["Teelöffel", "Teelöffel"], "Pck.": ["Päckchen", "Päckchen"],
    kWh: ["Kilowattstunde", "Kilowattstunden"], MWh: ["Megawattstunde", "Megawattstunden"], GWh: ["Gigawattstunde", "Gigawattstunden"],
    TWh: ["Terawattstunde", "Terawattstunden"], W: ["Watt", "Watt"], kW: ["Kilowatt", "Kilowatt"], MW: ["Megawatt", "Megawatt"], GW: ["Gigawatt", "Gigawatt"],
    V: ["Volt", "Volt"], mAh: ["Milliamperestunde", "Milliamperestunden"], Ah: ["Amperestunde", "Amperestunden"], lm: ["Lumen", "Lumen"],
    hPa: ["Hektopascal", "Hektopascal"], t: ["Tonne", "Tonnen"], ha: ["Hektar", "Hektar"], "l/m²": ["Liter pro Quadratmeter", "Liter pro Quadratmeter"],
    "l/100 km": ["Liter auf 100 Kilometer", "Liter auf 100 Kilometer"], "kWh/100 km": ["Kilowattstunde auf 100 Kilometer", "Kilowattstunden auf 100 Kilometer"],
    "Mbit/s": ["Megabit pro Sekunde", "Megabit pro Sekunde"], "Gbit/s": ["Gigabit pro Sekunde", "Gigabit pro Sekunde"],
    "MB/s": ["Megabyte pro Sekunde", "Megabyte pro Sekunde"], "GB/s": ["Gigabyte pro Sekunde", "Gigabyte pro Sekunde"],
    Hz: ["Hertz", "Hertz"], kHz: ["Kilohertz", "Kilohertz"], MHz: ["Megahertz", "Megahertz"], GHz: ["Gigahertz", "Gigahertz"],
    kcal: ["Kilokalorie", "Kilokalorien"], kB: ["Kilobyte", "Kilobyte"], MB: ["Megabyte", "Megabyte"], GB: ["Gigabyte", "Gigabyte"], TB: ["Terabyte", "Terabyte"],
    h: ["Stunde", "Stunden"], "Std.": ["Stunde", "Stunden"], min: ["Minute", "Minuten"], "min.": ["Minute", "Minuten"],
    Min: ["Minute", "Minuten"], "Min.": ["Minute", "Minuten"], "Sek.": ["Sekunde", "Sekunden"], s: ["Sekunde", "Sekunden"], ms: ["Millisekunde", "Millisekunden"],
    "Pers.": ["Person", "Personen"], "Pkt.": ["Punkt", "Punkte"],
    "Tsd.": ["Tausend", "Tausend"], "Mio.": ["Million", "Millionen"], "Mrd.": ["Milliarde", "Milliarden"], "Bio.": ["Billion", "Billionen"],
  },
  en: {
    "km/h": ["kilometers per hour", "kilometers per hour"], mph: ["mile per hour", "miles per hour"],
    km: ["kilometer", "kilometers"], m: ["meter", "meters"], cm: ["centimeter", "centimeters"], mm: ["millimeter", "millimeters"],
    ft: ["foot", "feet"], kg: ["kilogram", "kilograms"], g: ["gram", "grams"], lb: ["pound", "pounds"], lbs: ["pounds", "pounds"],
    "%": ["percent", "percent"], "°C": ["degree Celsius", "degrees Celsius"], "°F": ["degree Fahrenheit", "degrees Fahrenheit"],
    "°": ["degree", "degrees"], "€": ["euro", "euros"],
    h: ["hour", "hours"], min: ["minute", "minutes"], s: ["second", "seconds"],
  },
};
/** Letters that are a unit only after a space: "iPhone 5s", "RTX 4080s". */
const AFTER_A_SPACE = new Set(["s", "t", "V", "W"]);

const GERMAN_NUMBER = "\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|\\d+(?:[.,]\\d+)?";
const ENGLISH_NUMBER = "\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?";
/** A plus or minus belongs to the number after it only where nothing is directly before it: "10%-20%" is a span. */
const SIGN = "(?<=^|[\\s(\\[\"„“»])[-−+]";

/** The units as they are written, the longest first. */
function unitNames(names: readonly string[]): string {
  return [...names].sort((a, b) => b.length - a.length)
    .map((unit) => (AFTER_A_SPACE.has(unit) ? `(?<=\\s)${unit}` : unit.replace(/[.$]/g, "\\$&"))).join("|");
}

/** An amount with its unit, or two of them with a dash between. */
function unitPattern(number: string, units: Units): RegExp {
  const names = unitNames(Object.keys(units));
  // After a currency's sign "5m" are millions. "5 €/Monat" goes on with what it is counted by; a
  // letter, a digit or "-Lauf" makes the unit part of a name.
  return new RegExp(
    `${NOT_IN_NUMBER}(?<![€$£]\\s)(?<sign>${SIGN})?(?:(?<from>${number})(?:\\s?(?<fromUnit>${names}))?(?<dash>\\s?[-–]\\s?))?` +
    `(?<to>${number})\\s?(?<unit>${names})(?:(?<per>\\/)(?=\\p{L}{2}|m[²³]|[lhms](?![\\p{L}/²]))|(?![\\p{L}\\p{N}²³]|/\\p{L}|-\\p{L}))`,
    "gu",
  );
}

const UNIT_PATTERNS = { de: unitPattern(GERMAN_NUMBER, UNITS.de), en: unitPattern(ENGLISH_NUMBER, UNITS.en) };
function unitWithoutNumber(per: string, scales: string, units: Units): RegExp {
  return new RegExp(`(?<!\\p{L})(?:(${per})|(${scales}))\\s(${unitNames(Object.keys(units))})(?![\\p{L}\\p{N}²³/]|-\\p{L})`, "gu");
}
const UNIT_WITHOUT_NUMBER = {
  de: unitWithoutNumber("[Pp]ro", "[MB]illion(?:en)?|Milliarden?|[Tt]ausend", UNITS.de), en: unitWithoutNumber("per", "million|billion|thousand", UNITS.en),
};
const JOINTS = { de: { to: "bis", per: "pro" }, en: { to: "to", per: "per" } };

/** "-5" and "+5" as they are said, in both languages. */
function spokenSign(sign: string | undefined): string {
  return !sign ? "" : sign === "+" ? "plus " : "minus ";
}

/** "1.299" as "1299": the voice reads the period as a decimal point. German only, where it can be nothing else. */
function withoutThousandsMark(number: string): string {
  return /^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/.test(number) ? number.replace(/\./g, "") : number;
}

/** The same as it is said: a long number without its marks would be read out digit by digit (numberWords.ts). */
function asSaid(number: string): string {
  return withoutThousandsMark(number).replace(/^[1-9]\d{6,}/, (whole) => whole.replace(/\B(?=(?:\d{3})+$)/g, "."));
}

function numberValue(number: string, language: "de" | "en"): number {
  return Number(language === "de" ? withoutThousandsMark(number).replace(",", ".") : number.replace(/,/g, ""));
}

/** Euros and cents, which German says apart: "19,99 €" is "19 Euro 99". */
function centsOf(number: string, unit: string, language: "de" | "en"): readonly [euros: string, cents: number] | undefined {
  if (language !== "de" || UNITS.de[unit]![0] !== "Euro") return undefined;
  const [, euros, cents] = /^(\d+),(\d{2})$/.exec(withoutThousandsMark(number)) ?? [];
  return euros === undefined ? undefined : [asSaid(euros), Number(cents)];
}

function spokenAmount(number: string, unit: string, language: "de" | "en"): string {
  const price = centsOf(number, unit, language);
  if (price) {
    const [euros, cents] = price;
    if (cents === 0) return `${euros} Euro`;
    return Number(euros) === 0 ? `${cents} Cent` : `${euros} Euro ${cents}`;
  }
  const said = language === "de" ? asSaid(number) : number;
  return `${said} ${UNITS[language][unit]![numberValue(number, language) === 1 ? 0 : 1]}`;
}

/** "1/8 l", "½ h", "-3/2 °C", "1:30 h": a unit after two numbers that numberWords.ts writes out together. */
const UNIT_OF_TWO = new RegExp(
  "(?<![\\p{L}\\p{N}.,:/]|[^\\s([][+-])((?:\\d{1,2}\\s?)?(?:\\d{1,3}/[-−]?\\d{1,3}|[¼½¾⅐-⅞])|\\d{1,3}(?::[0-5]\\d){1,2}(?:,\\d+)?)" +
  `\\s?(${unitNames(Object.keys(UNITS.de))})(?![\\p{L}\\p{N}/²³]|-\\p{L})`,
  "gu",
);

/** What stands between groups of three digits as their mark: a space, one that does not break, a Swiss apostrophe. */
const SPACED_NUMBER = /(?<![\p{L}\p{N}.,:/+]|\d\s|\p{L}-)[1-9]\d{0,2}(?:([ \u00a0\u2009\u202f'’])\d{3})(?:\1\d{3})*(?![\p{L}\p{N}]|[.:/]\d|\s\d)/gu;
const MONEY = "[€$£]|EUR|USD|CHF|Euro|Dollar|Franken|euros?|dollars?";
/** Whose number is read out as it is grouped, whatever it ends with. */
const READ_OUT = /(?:nummer|nr\.|konto|code|pin|telefon|tel\.|number|account|no\.|phone|call|dial|hotline|fax)(?!\p{L})[^.!?]*$/iu;
/** Before a noun only money says so: "1 400 g Dose" is one can. English shows no nouns, so there any word counts as one. */
const UNIT_AFTER = Object.fromEntries((["de", "en"] as const).map((language) => {
  const names = unitNames([...Object.keys(UNITS[language]), ...Object.values(UNITS[language]).flat()]);
  const alone = `(?!\\p{L}|\\s${language === "de" ? "\\p{Lu}" : "\\p{L}"})`;
  return [language, new RegExp(`^(?:[.,]\\d+)?(?:(?:\\s?[-–]\\s?|\\s(?:bis|to)\\s)[\\d.,\\s]+)?\\s?(?:(?:${MONEY})(?!\\p{L})|(?:${names})${alone})`, "u")];
})) as Record<"de" | "en", RegExp>;

/**
 * "10 000 €" with the mark its language has for the thousands. An ordinary space may as well stand
 * between two numbers ("Zimmer 12 120 Euro"): there two of three signs have to say that it does not.
 */
function joinThousands(text: string, language: "de" | "en"): string {
  const joined = rewrite(text, SPACED_NUMBER, ([number, space], before, after) => {
    if (/\d[-–]$/.test(before) && !/(?<![\d.,])[1-9]\d{0,2}(?:[.,]\d{3})*[-–]$/.test(before)) return undefined;
    const signs = [
      number.endsWith(" 000"), UNIT_AFTER[language].test(after) || /[€$£]\s?$/.test(before),
      !numbersSomething(before, language) && !READ_OUT.test(before),
    ];
    if (space === " " && signs.filter(Boolean).length < 2) return undefined;
    return number.replace(/\D/g, language === "de" ? "." : ",");
  });
  return joined.replace(/[\u00a0\u2009\u202f]/g, " ");
}

function writeOutUnits(text: string, language: "de" | "en"): string {
  const words = JOINTS[language];
  // "2h 30m": the letter that stands for metres anywhere else.
  const timed = text
    .replace(/(?<=\d)(\s?h)\s?([0-5]?\d)\s?m(?:in)?(?![\p{L}\p{N}])/gu, "$1 $2 min")
    // "3m 20s" and "3 m 20 s", where "50 m 23 s" is a way and its time.
    .replace(/(?<=(?<![\d.,])(?:[1-5]?\d(?=m)|\d))\s?m\s?([0-5]?\d)\s?s(?![\p{L}\p{N}])/gu, " min $1 s");
  const amounts = rewrite(timed, UNIT_PATTERNS[language], (match, before, after) => {
    const { sign, from, fromUnit, dash, to, unit, per } = match.groups as Record<string, string | undefined>;
    const amount = spokenAmount(to!, unit!, language);
    let start = "";
    if (from !== undefined) {
      const rises = numberValue(from, language) * (sign && sign !== "+" ? -1 : 1) < numberValue(to!, language);
      const spaced = /\s/.test(dash!);
      const isSpan = rises && (fromUnit ? fromUnit === unit : !spaced || !numbersSomething(before, language));
      if (!isSpan) {
        // "3-2 %" is left for whoever wrote it; a dash with spaces stands between two things.
        if (!spaced) return undefined;
        start = `${fromUnit ? spokenAmount(from, fromUnit, language) : from}${dash}`;
      } else if (centsOf(from, unit!, language) ?? centsOf(to!, unit!, language)) {
        start = `${spokenAmount(from, unit!, language)} ${words.to} `;
      } else {
        start = `${language === "de" ? asSaid(from) : from} ${words.to} `;
      }
    }
    const period = unit!.endsWith(".") && endsSentence(after, language, false) ? "." : "";
    return `${spokenSign(sign)}${start}${amount}${period}${per ? ` ${words.per} ` : ""}`;
  });
  // What an amount is counted by, and in: "pro kg", "5 Millionen km".
  return rewrite(amounts, UNIT_WITHOUT_NUMBER[language], ([, per, scale, unit], _before, after) => {
    const period = unit!.endsWith(".") && endsSentence(after, language, false) ? "." : "";
    return `${per ?? scale} ${UNITS[language][unit!]![per ? 0 : 1]}${period}`;
  });
}

// ── Whole texts ───────────────────────────────────────────────────────────

/** A colon or semicolon the sentence goes on after is a comma to the ear, and nothing to cut at. */
function joinClauses(text: string): string {
  return text
    // An abbreviation's period and the one after it (speechText.ts) are a single end to the ear.
    .replace(/(?<=\p{L})\.\.(?=\s+\p{Lu}|$)/gu, ".")
    .replace(/\.{2,}(?=\s+\p{Ll})/gu, "…")
    .replace(/(?<=\S)[:;](?=\s+\S)(?<!\d[:;](?=\s+\d))/g, ",");
}

/** What the two numbers of a slash count one of the other of; any other noun has them side by side. */
const OF_A_WHOLE = /(?:seite|schritt|teil|folge|runde|etappe|lektion|aufgabe|phase|frage|nachricht|bewertung|wertung|note|punktzahl)\s*:?\s*$/iu;
const SLASHED = new RegExp(`${NOT_IN_NUMBER}(\\d{1,3})/(\\d{1,3})(?![\\p{L}\\p{N}/]|[.,-]\\d)`, "gu");

/** What follows where a noun with its number is all there is: "Gleis 3/4 ist gesperrt", not "Die Form 3/4 hoch füllen". */
const AFTER_NUMBERED = new RegExp(`^(?:\\s?$|[.,;:!?)]|\\s(?:und|oder|bis)\\s(?:\\d|\\p{Lu})|\\s${VERB})`, "u");
/** "Seite 2/5" and "Gleis 3/4 ist gesperrt" name no share, as "Nimm 3/4 Liter" does. */
function writeOutSlashes(text: string): string {
  return rewrite(text, SLASHED, ([, a, b], before, after) => {
    if (OF_A_WHOLE.test(before) && Number(a) <= Number(b)) return `${a} von ${b}`;
    const counts = /^\s(?:\p{Lu}|der|des|aller|vom|davon)/u.test(after);
    // "Die Klassen 3/4 und 5/6": what the first two number, the next two do as well.
    const named = before.replace(/(?:\d{1,3}\s\d{1,3}(?:,|\s(?:und|oder|bis))\s)+$/, "");
    const isNumbered = Number(b) > 4 || named !== before || AFTER_NUMBERED.test(after);
    return isNumbered && !counts && numbersSomething(named, "de") ? `${a} ${b}` : undefined;
  });
}

const spacedSpan = (number: string) => new RegExp(`(?<![\\p{L}\\p{N}.,:/+−-]|\\d\\s|[-–]\\s)(${number})\\s[-–]\\s(${number})(?!\\p{N}|[.,:/]\\d|\\s?[-–]\\s?\\d|(?!x(?!\\p{L}))\\p{L})`, "gu");
const SPACED_SPANS = { de: spacedSpan(GERMAN_NUMBER), en: spacedSpan(ENGLISH_NUMBER) };
const isYear = (number: string): boolean => /^(?:1\d|20)\d\d$/.test(number);

/** "3 – 5 Leute", "2010 – 2020". After a noun the dash is a pause ("Tag 1 – 25 Leute"), beside a result a minus. */
function writeOutSpans(text: string, language: "de" | "en"): string {
  return rewrite(text, SPACED_SPANS[language], ([, from, to], before, after) => {
    const paused = numbersSomething(before, language) || /(?<!\p{L})um\s$/iu.test(before) || (isYear(from!) && !isYear(to!));
    return !paused && isSpan(from!, to!) && !hasResult(before, after) ? `${from} ${JOINTS[language].to} ${to}` : undefined;
  });
}

/** "€ 25" and "CHF 25", where the units expect the sign after the number. In "5 Mio. € 2025" and "in € 2025" it has another. */
const CURRENCY_BEFORE = new RegExp(`(?<![\\p{L}\\p{N}]|\\d\\s|(?:Mio\\.|Mrd\\.|Bio\\.|Tsd\\.|illion(?:en)?|illiarden?|tausend|(?<!\\p{L})in)\\s?)([€$£]|CHF|EUR|USD)\\s?(${GERMAN_NUMBER})(?![\\p{L}\\p{N}]|[.,-]\\d)`, "gu");
/** "10x15 cm": a unit is only read after a number that stands alone. */
const SIZE = /(?<![\p{L}\p{N}_-])(?!0x)\d+(?:,\d+)?(?:x\d+(?:,\d+)?)+(?!\p{L}*[\d_]|\p{L}{3})/gu;

function german(text: string): string {
  const spaced = joinThousands(text, "de")
    // "999,– €" has no cents.
    .replace(/(?<=\d),[-–—]{1,2}(?![\d-])/g, "")
    // A time of day, where "1:30 h" is how long something takes.
    .replace(/(?<=(?<!\p{L})(?:(?:ab|gegen)\s\d?|um\s(?:[012](?=\d)|(?=[6-9])))\d:[0-5]\d)\s?h(?!\p{L})/giu, " Uhr")
    .replace(/(?<![\d:.,])(\d{1,2}:[0-5]\d)(?:\s?h)?(\s?[-–]\s?|\sbis\s)([12]\d:[0-5]\d)\s?h(?!\p{L})/gu, "$1$2$3 Uhr")
    .replace(SIZE, (match) => match.replace(/x/g, " x "))
    // "14°/6°" are two amounts.
    .replace(/(?<=\d\s?(?:°C?|%|€))\s?\/\s?(?=[-−+]?\d)/gu, ", ")
    .replace(CURRENCY_BEFORE, "$2 $1");
  let result = writeOutWeekdays(spaced);
  result = rewrite(result, UNIT_OF_TWO, ([, numbers, unit], _before, after) => {
    const isPart = /^(?:\d\/|[¼½¾⅐-⅞])/.test(numbers!);
    return `${numbers} ${UNITS.de[unit!]![isPart ? 0 : 1]}${unit!.endsWith(".") && endsSentence(after, "de", false) ? "." : ""}`;
  });
  result = writeOutUnits(result, "de");
  result = writeOutAbbreviations(result, "de");
  // "Eichenstr. 5", "in der Moosgrund-Str. gibt es".
  result = rewrite(result, /(?<!\p{L})(\p{Lu}\p{L}*s|[Ss])tr\.(?![\p{L}\p{N}])/gu, ([, name], _before, after) => (
    `${name}traße${endsSentence(after, "de", false) ? "." : ""}`
  ));
  result = writeOutTimes(result);
  result = writeOutSpans(writeOutSlashes(writeOutMonths(writeOutOrdinals(writeOutDates(result)))), "de");
  // A comma or a small letter goes on with the sentence, so the period after a number before it ends nothing.
  return germanNumbersInWords(joinClauses(joinInitials(result, "de")).replace(/(?<=\d)\.(?=,|\s\p{Ll})/gu, ""));
}

const ENGLISH_MONTHS: Record<string, string> = {
  Jan: "January", Feb: "February", Mar: "March", Apr: "April", Jun: "June", Jul: "July", Aug: "August",
  Sep: "September", Sept: "September", Oct: "October", Nov: "November", Dec: "December",
};
const ENGLISH_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];
const SCALES: Record<string, string> = { k: "thousand", m: "million", mn: "million", b: "billion", bn: "billion", tn: "trillion" };
/** "€5", "€5-10" and "$5m": English writes the currency first, and what follows the number belongs to the amount. */
const CURRENCY_FIRST = new RegExp(
  `(?<![\\p{L}\\p{N}])([€$£])\\s?(${ENGLISH_NUMBER})(?:(?:[-–]|\\s?[-–]\\s?(?=\\1))(?:\\1\\s?)?(${ENGLISH_NUMBER}))?` +
  `(?:\\s?(thousand|million|billion|trillion|[mbt]n|[kmb]))?(?![\\p{L}\\p{N}]|[.,-]\\d|-\\p{L})`,
  "giu",
);

function writeOutCurrency(text: string): string {
  return text.replace(CURRENCY_FIRST, (match, currency: string, from: string, to: string | undefined, scale: string | undefined) => {
    if (to !== undefined && numberValue(from, "en") >= numberValue(to, "en")) return match;
    const scaled = scale ? ` ${SCALES[scale.toLowerCase()] ?? scale}` : "";
    if (currency !== "€") return `${currency}${from}${scaled}${to === undefined ? "" : ` to ${currency}${to}${scaled}`}`;
    // The sign goes where the units expect it, unless a word stands there.
    return `${from}${to === undefined ? "" : ` to ${to}`}${scaled ? `${scaled} euros` : " €"}`;
  });
}

/** "500-1000" is written like "555-0134", which is said digit by digit as the telephone number it is. So is "(212) 450-4000". */
const ROUND_SPAN = /(?<![\p{L}\p{N}.,:/+−-])([1-9]\d\d)[-–]([1-9]\d{3})(?![\p{L}\p{N}–-]|[.,:/]\d)/gu;
const MONEY_AFTER = new RegExp(`^\\s?(?:${MONEY})(?!\\p{L})`, "u");
function writeOutRoundSpans(text: string): string {
  return rewrite(text, ROUND_SPAN, ([, from, to], before, after) => {
    const isRound = Number(from) % 50 === 0 && Number(to) % 50 === 0 && !READ_OUT.test(before) && !/[\d)]\s*$/.test(before);
    return isRound || MONEY_AFTER.test(after) ? `${from} to ${to}` : undefined;
  });
}

function english(text: string): string {
  const dated = joinThousands(text, "en").replace(ISO_DATE, (_match, year: string, month: string, day: string) => `${ENGLISH_MONTH_NAMES[Number(month) - 1]} ${Number(day)}, ${year}`);
  let result = writeOutUnits(writeOutCurrency(dated).replace(/(?<=[$£]\d[\d.,]*)\/(?=\p{L}{2})/gu, " per "), "en");
  result = writeOutAbbreviations(result, "en");
  result = result.replace(/(?<!\p{L})(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.(?=\s+\d)/gu, (_match, month: string) => ENGLISH_MONTHS[month]!);
  result = rewrite(result, /(?<=\d\s?)([ap])\.\s?m\.(?!\p{L})/giu, ([, half], _before, after) => (
    `${half!.toUpperCase()}M${endsSentence(after, "en", true) ? "." : ""}`
  ));
  return englishDigitRows(joinClauses(joinInitials(writeOutRoundSpans(writeOutSpans(result, "en")), "en")));
}

/**
 * `text` as the voice is given it, in the two languages this knows (two-letter codes); any other
 * text is returned as it is.
 */
export function toSpokenForm(text: string, language: string): string {
  if (language === "de") return german(text);
  if (language === "en") return english(text);
  return text;
}

const FIGURE = /\d+(?:[.,:]\d+)*/g;

/** A figure in words. Long numbers and those that begin with a zero are said digit by digit. */
function figureInWords(figure: string): string {
  return figure
    .replace(/[.,](?=\d{3}(?!\d))/g, "")
    .split(/[.,:]/)
    .map((part) => (part.length > 6 || /^0\d/.test(part) ? [...part].map((digit) => germanCardinal(Number(digit))).join(" ") : germanCardinal(Number(part))))
    .join(" Komma ");
}

/**
 * How many characters the voice has to say for `text`. A figure is short to write and long to say:
 * "1.283,55" are eight characters and fifty-five. It is counted in German words, which are about as
 * long as those of the other languages and rarely shorter.
 */
export function spokenLength(text: string, language: string): number {
  return toSpokenForm(text, language).replace(FIGURE, figureInWords).length;
}
