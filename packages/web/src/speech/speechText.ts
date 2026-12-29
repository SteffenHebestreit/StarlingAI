/**
 * Text as it is spoken. A reply is markdown, and read as it stands a voice says "asterisk", spells
 * out every URL and reads code character by character. This turns it into sentences a voice can
 * say, cuts them into the pieces a speech service is asked for one at a time, and names the
 * language they are in.
 *
 * Free of Vue and of the store, so it can be exercised on its own.
 */

import { opensSentenceAfterNumber, startsWithDate } from "./spokenForm";

/** A language as the speech service is asked for it: a two-letter code. */
export type LanguageCode = string;

const LANGUAGE_NAMES: Record<string, LanguageCode> = {
  german: "de", deutsch: "de", english: "en", englisch: "en", polish: "pl", polski: "pl",
  french: "fr", spanish: "es", italian: "it", dutch: "nl", portuguese: "pt",
};

/** "de" for "de-DE", "de_de", "German" or "de"; undefined for anything else (and for "auto"). */
export function languageCode(value: string | null | undefined): LanguageCode | undefined {
  const text = value?.trim().toLowerCase().replace(/_/g, "-");
  if (!text || text === "auto") return undefined;
  if (LANGUAGE_NAMES[text]) return LANGUAGE_NAMES[text];
  return /^([a-z]{2})(?:-[a-z0-9]{2,8})*$/.exec(text)?.[1];
}

const LOCALES: Record<string, string> = { de: "de-DE", en: "en-US", pl: "pl-PL" };

/** The locale a browser voice is chosen by: "de-DE" for "de". */
export function localeFor(code: LanguageCode): string {
  return LOCALES[code] ?? code;
}

// Short, frequent words that occur in one of the three languages and hardly in the others.
// Ambiguous ones ("to", "i", "die" as an English verb is rare enough to keep) stay out.
const WORDS: Record<"de" | "en" | "pl", ReadonlySet<string>> = {
  de: new Set([
    "und", "der", "die", "das", "nicht", "ich", "ist", "ein", "eine", "einen", "zu", "mit", "für", "auf",
    "sie", "es", "wir", "du", "sich", "den", "dem", "des", "auch", "oder", "aber", "wenn", "dass", "wie",
    "noch", "nur", "kann", "sind", "bitte", "hier", "jetzt", "schon", "habe", "hast", "wird", "werden",
  ]),
  en: new Set([
    "the", "and", "is", "are", "of", "you", "your", "it", "this", "that", "with", "for", "on", "not",
    "can", "be", "have", "has", "will", "what", "how", "please", "here", "now", "there", "which", "would",
  ]),
  pl: new Set([
    "nie", "jest", "się", "że", "oraz", "może", "jak", "dla", "czy", "są", "tak", "już", "przez", "jestem",
  ]),
};
const LETTERS: Record<"de" | "pl", RegExp> = { de: /[äöüß]/g, pl: /[łąęśćźżń]/g };

/** The language a text is written in, among German, English and Polish — or undefined when it does not say. */
export function detectLanguage(text: string): LanguageCode | undefined {
  const lowered = text.toLowerCase();
  const words = lowered.match(/\p{L}+/gu) ?? [];
  const score = { de: 0, en: 0, pl: 0 };
  for (const word of words) {
    if (WORDS.de.has(word)) score.de += 1;
    if (WORDS.en.has(word)) score.en += 1;
    if (WORDS.pl.has(word)) score.pl += 1;
  }
  score.de += Math.min(3, lowered.match(LETTERS.de)?.length ?? 0);
  score.pl += Math.min(3, lowered.match(LETTERS.pl)?.length ?? 0) * 2;
  const ranked = (Object.entries(score) as Array<[LanguageCode, number]>).sort((a, b) => b[1] - a[1]);
  const [first, second] = ranked;
  if (!first || first[1] === 0 || first[1] === second?.[1]) return undefined;
  return first[0];
}

const END_PUNCTUATION = /[.!?…:;,]$/;

function asSentence(line: string): string {
  const text = line.trim();
  if (!text) return "";
  return END_PUNCTUATION.test(text) ? text : `${text}.`;
}

/**
 * A reply's markdown as a voice says it: no code, no links' targets, no URLs, no emphasis marks or
 * emoji; headings, list items and table rows each end as a sentence, so the voice pauses after them.
 */
export function toSpeakableText(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  text = text.replace(/```[\s\S]*?(?:```|$)/g, "\n");
  text = text.replace(/<\/?[a-z][^>]*>/gi, " ");
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  // "[2]" and "[2](https://...)" point to a source: a mark for the eye.
  text = text.replace(/\[\d{1,3}\]\([^)]*\)|(?<=^|[\s.,;:!?)\]])\[\d{1,3}\](?!\()/g, "");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[\^[^\]]+\]/g, "");
  text = text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ");
  // Short inline code is a name and is read; long inline code is code.
  text = text.replace(/`([^`\n]*)`/g, (_match, code: string) => (code.length <= 40 ? code : " "));
  text = text.replace(/~~(.+?)~~/g, "$1");
  text = text.replace(/(\*{1,3})(?=\S)([\s\S]*?\S)\1/g, "$2");
  text = text.replace(/(^|[^\p{L}\p{N}])(_{1,3})(?=\S)([^\n]*?\S)\2(?=[^\p{L}\p{N}]|$)/gu, "$1$3");
  text = text.replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}/gu, "");
  text = text.replace(/\s*(?:→|⇒|->)\s*/g, ", ");

  const sentences: string[] = [];
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    if (/^(?:[-*_]\s*){3,}$/.test(line)) continue;
    if (/^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/.test(line)) continue;
    if (line.startsWith("|")) {
      line = line.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()).filter(Boolean).join(", ");
    }
    line = line.replace(/^#{1,6}\s+/, "").replace(/^>\s?/, "");
    // "22. Dezember ist ein Dienstag" begins with a day, not with the number of a list item.
    if (!startsWithDate(line)) line = line.replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "");
    const sentence = asSentence(line);
    if (sentence && /[\p{L}\p{N}]/u.test(sentence)) sentences.push(sentence);
  }
  // A line that ends with "inkl." has only the abbreviation's period: without one of its own, the next line would go on with it.
  const lines = sentences.map((sentence, index) => (
    index < sentences.length - 1 && /\p{L}\.$/u.test(sentence) && isInnerPeriod(sentence.slice(0, -1), "") ? `${sentence}.` : sentence
  ));
  return lines.join(" ").replace(/\s{2,}/g, " ").replace(/\s+([.,!?;:])/g, "$1").trim();
}

// ── Sentences ─────────────────────────────────────────────────────────────

/** Abbreviations of more than one letter that a sentence goes on after, in small letters. */
const ABBREVIATIONS = new Set((
  "dr prof hr fr nr str st tel abs art kap abb bd jh bzw ca usw ggf evtl inkl exkl zzgl bspw vgl max min std sek mio " +
  "mrd sog geb gem med chr jan feb mär apr jun jul aug sep sept okt nov dez mr mrs ms vs etc approx dept oct dec mar " +
  "co inc ltd jr sr hbf bhf ing dipl fig vol mt tsd kpt vorauss zt tägl mtl"
).split(" "));
/** Days of the week, which are words as well: only their capital and what comes next tell. "Fr." is a title too. */
const SHORT_WEEKDAY = /(?:^|[^\p{L}])(?:Mo|Di|Mi|Do|Sa|So)$/u;
const AFTER_WEEKDAY = /^\s*(?:\d|[-–]|(?:Mo|Di|Mi|Do|Fr|Sa|So)(?!\p{L})|(?:Morgen|Vormittag|Mittag|Nachmittag|Abend|Nacht)(?!\p{L}))/u;

const QUOTE_CLOSERS: Record<string, string> = { "„": "“”\"", "“": "”\"", "»": "«", "«": "»", "\"": "\"" };
/** A quotation longer than this is several sentences to be cut like any others. */
const MAX_QUOTE = 300;

/** Where the quotations of a text are: the places of their opening and closing marks. */
function quotations(text: string): Array<readonly [open: number, close: number]> {
  const spans: Array<readonly [number, number]> = [];
  for (let index = 0; index < text.length; index += 1) {
    const closers = QUOTE_CLOSERS[text[index]!];
    if (!closers || (text[index] === "\"" && index > 0 && !/[\s(]/.test(text[index - 1]!))) continue;
    let close = index + 1;
    while (close < text.length && !closers.includes(text[close]!)) close += 1;
    if (close >= text.length || close - index > MAX_QUOTE) continue;
    spans.push([index, close]);
    index = close;
  }
  return spans;
}

/** Whether the period after `before` belongs to a number, an initial or an abbreviation. */
function isInnerPeriod(before: string, after: string): boolean {
  // "22. Dezember", "3. Platz", "22.12. um": up to three digits; a year or a price can end a sentence.
  if (/(?:^|[^\p{L}\p{N}.,:])\d{1,3}$|(?:^|[^\d.])\d{1,2}\.\d{1,2}$/u.test(before)) return !opensSentenceAfterNumber(after);
  const word = /\p{L}+$/u.exec(before)?.[0].toLowerCase();
  if (!word) return false;
  if (word.length === 1) {
    // A unit's letter after a number ("22 °C.", "5 m.") can end the sentence, unless another letter with a period follows.
    return !/\d\s?°?[mglhstCFKVWAJN]$/.test(before) || /^\s*\p{L}\./u.test(after);
  }
  if (SHORT_WEEKDAY.test(before) && AFTER_WEEKDAY.test(after)) return true;
  // "Eichenstr. 5" goes on; before a capital the street may as well end its sentence.
  if (/\p{L}str$/u.test(word)) return /^\s*\d/.test(after);
  // "No." is a number only before one; anywhere else it is an answer.
  return ABBREVIATIONS.has(word) || (word === "no" && /^\s*\d/.test(after));
}

/**
 * The places a text may be cut at after a sentence. A cut that is missed makes a longer piece, a
 * wrong one tears a sentence apart: where the text does not say, there is no cut.
 */
function sentenceEnds(text: string, inQuotations: boolean): number[] {
  const spans = inQuotations ? [] : quotations(text);
  const ends: number[] = [];
  for (const match of text.matchAll(/([.!?…]+)(["'“”‘’«»)\]]*)(?=\s+\S)/g)) {
    const [whole, marks, closers] = match;
    const end = match.index + whole.length;
    if (spans.some(([open, close]) => open < end && end <= close)) continue;
    const after = text.slice(end);
    // A small letter goes on with the sentence, whatever the period was for; after a bare "?" or "!" it need not.
    if (/^\s+["„“»(]*\p{Ll}/u.test(after) && (closers || /[.…]$/.test(marks!))) continue;
    if (marks === "." && isInnerPeriod(text.slice(0, match.index), after)) continue;
    ends.push(end);
  }
  return ends;
}

/** The sentences of a speakable text, each with its closing punctuation. */
export function sentencesOf(text: string): string[] {
  const sentences: string[] = [];
  let from = 0;
  for (const end of [...sentenceEnds(text, false), text.length]) {
    const sentence = text.slice(from, end).trim();
    if (sentence) sentences.push(sentence);
    from = end;
  }
  return sentences;
}

// ── Pieces ────────────────────────────────────────────────────────────────

/** Where a person may pause inside a sentence: at its punctuation, or before a word that joins two parts of it. */
function clauseEnds(sentence: string): { marked: number[]; joined: number[] } {
  const marked = sentenceEnds(sentence, true);
  // A day after the comma takes its case from what is before it ("am 3., 4. und 5. Mai"): no cut there.
  for (const match of sentence.matchAll(/[,;:](?=\s+(?!\d{1,3}\.[\s\d,])\S)|\s[–—-](?=\s)/g)) marked.push(match.index + match[0].length);
  for (const match of sentence.matchAll(/\s(?=\()/g)) marked.push(match.index);
  // Not inside a row of figures either ("am 3. und 4. Mai"); "247.500 € und 3,87 %" are two amounts.
  const joined = [...sentence.matchAll(/\s(?=(?:und|oder|aber|sondern|sowie|and|or|but|because)\s(\S))/g)]
    .filter(({ index, [1]: next }) => !(/\d/.test(next!) ? /[\d.]$/ : /\d$/).test(sentence.slice(0, index)))
    .map((match) => match.index);
  return { marked: marked.sort((a, b) => a - b), joined };
}

/** Pieces of a sentence shorter than this sound like a slip of the tongue. */
const MIN_PIECE = 12;

/**
 * Cuts a sentence that is longer than `wanted` in two at the last clause that ends within it, or
 * else at the first one after it. Undefined when no clause ends within `max`.
 */
function cutAtClause(sentence: string, wanted: number, max: number, lengthOf: (text: string) => number): [string, string] | undefined {
  const { marked, joined } = clauseEnds(sentence);
  const usable = (ends: number[]) => ends
    .map((end) => [sentence.slice(0, end).trim(), sentence.slice(end).trim()] as [string, string])
    .filter(([head, tail]) => tail && lengthOf(head) >= MIN_PIECE && lengthOf(head) <= max);
  const within = (cuts: Array<[string, string]>) => cuts.filter(([head]) => lengthOf(head) <= wanted).at(-1);
  const [atMarks, atJoints] = [usable(marked), usable(joined)];
  return within(atMarks) ?? within(atJoints)
    ?? [...atMarks, ...atJoints].sort(([a], [b]) => a.length - b.length)[0];
}

/** Cuts a text at the last word that fits in `max`: for a text without any other place to cut at. */
function cutAtWord(text: string, max: number, lengthOf: (text: string) => number): [string, string] {
  let at = Math.min(text.length, max);
  while (at > 0 && (lengthOf(text.slice(0, at).trim()) > max || (at < text.length && !/\s/.test(text[at]!)))) at -= 1;
  if (at === 0) at = Math.max(1, Math.min(text.length, Math.floor((max * text.length) / Math.max(1, lengthOf(text)))));
  return [text.slice(0, at).trim(), text.slice(at).trim()];
}

/**
 * How a cloned voice is made, cautiously: the service makes one piece at a time, somewhat faster
 * than it is spoken. A piece asked for later than the ones before it last is heard as silence.
 */
export const VOICE_PACE = {
  /** Characters spoken in a second. */
  charsPerSecond: 15,
  /** Seconds of sound made in a second. */
  speed: 1.5,
  /** What every piece costs besides. */
  overheadMs: 300,
  /** Silence between two pieces that is still a pause for breath. */
  maxSilenceMs: 700,
  /** Pieces asked for beyond the one that is heard (speechPlayer.ts): what a stop throws away stays little. */
  piecesAhead: 2,
} as const;

/** How long the voice speaks `chars` characters. */
export function spokenMs(chars: number): number {
  return (chars / VOICE_PACE.charsPerSecond) * 1_000;
}

/** How long the service takes to make `chars` characters. */
export function synthesisMs(chars: number): number {
  return VOICE_PACE.overheadMs + spokenMs(chars) / VOICE_PACE.speed;
}

/** What `synthesisMs` makes in `ms`. */
function charsMadeIn(ms: number): number {
  return Math.max(0, ((ms - VOICE_PACE.overheadMs) / 1_000) * VOICE_PACE.speed * VOICE_PACE.charsPerSecond);
}

/** A first sentence shorter than this is a mere greeting, over before the next piece could be made. */
const GREETING_CHARS = 24;

export interface ChunkOptions {
  /** A first sentence longer than this is cut at a clause: nothing is heard until the first piece is made. */
  firstMax?: number;
  max?: number;
  /** How long a part is as it is spoken, when that is not how it is written (spokenForm.ts). */
  lengthOf?: (text: string) => number;
}

/**
 * The pieces a text is synthesised in, in order. The first is its first sentence, so the voice
 * starts soon; each one after it is as many sentences as can be made while the ones before it are
 * still heard, so the pieces grow and no silence opens between them. A single sentence too long for
 * that is cut at a clause. Every character of the text is in exactly one piece.
 */
export function speechChunks(text: string, options: ChunkOptions = {}): string[] {
  const max = options.max ?? 300;
  const firstMax = Math.min(options.firstMax ?? 120, max);
  const lengthOf = options.lengthOf ?? ((part: string) => part.length);
  const waiting = sentencesOf(text);
  const chunks: string[] = [];
  const sounds: number[] = [];
  /** Sound made and not heard yet when the service starts on the next piece: no more than the pieces kept ahead. */
  let ahead = 0;
  while (waiting.length > 0) {
    let piece = waiting.shift()!;
    let wanted = firstMax;
    let tooLong: boolean;
    if (chunks.length === 0) {
      while (waiting.length > 0 && lengthOf(piece) < GREETING_CHARS) piece = `${piece} ${waiting.shift()!}`;
      tooLong = lengthOf(piece) > firstMax;
    } else {
      wanted = Math.min(max, charsMadeIn(ahead + VOICE_PACE.maxSilenceMs));
      tooLong = lengthOf(piece) > wanted;
    }
    let cut = tooLong ? cutAtClause(piece, wanted, max, lengthOf) : undefined;
    if (!cut && lengthOf(piece) > max) cut = cutAtWord(piece, max, lengthOf);
    if (cut) {
      piece = cut[0];
      if (cut[1]) waiting.unshift(cut[1]);
    } else if (chunks.length > 0) {
      const fits = Math.min(max, charsMadeIn(ahead));
      while (waiting.length > 0 && lengthOf(`${piece} ${waiting[0]!}`) <= fits) piece = `${piece} ${waiting.shift()!}`;
    }
    chunks.push(piece);
    const length = lengthOf(piece);
    sounds.push(spokenMs(length));
    const kept = sounds.slice(-VOICE_PACE.piecesAhead).reduce((sum, sound) => sum + sound, 0);
    ahead = Math.min(kept, Math.max(0, ahead - synthesisMs(length)) + spokenMs(length));
  }
  return chunks;
}

/** A text in pieces of whole sentences up to `max` characters, for a voice that needs no time to make them. */
export function piecesWithin(text: string, max: number): string[] {
  const lengthOf = (part: string) => part.length;
  const waiting = sentencesOf(text);
  const pieces: string[] = [];
  while (waiting.length > 0) {
    let piece = waiting.shift()!;
    if (piece.length > max) {
      const [head, tail] = cutAtClause(piece, max, max, lengthOf) ?? cutAtWord(piece, max, lengthOf);
      piece = head;
      if (tail) waiting.unshift(tail);
    } else {
      while (waiting.length > 0 && piece.length + 1 + waiting[0]!.length <= max) piece = `${piece} ${waiting.shift()!}`;
    }
    pieces.push(piece);
  }
  return pieces;
}

// ── How much is read ──────────────────────────────────────────────────────

/** Whether a reply is short enough to be read in full rather than summarised. */
export function isShortForSpeech(speakable: string, limits: { maxChars?: number; maxSentences?: number } = {}): boolean {
  return speakable.length <= (limits.maxChars ?? 420) && sentencesOf(speakable).length <= (limits.maxSentences ?? 4);
}

/** The opening sentences of a text, up to `maxSentences` and about `maxChars`: a summary when none could be made. */
export function leadSentences(speakable: string, maxSentences = 2, maxChars = 320): string {
  const lead: string[] = [];
  for (const sentence of sentencesOf(speakable)) {
    if (lead.length >= maxSentences) break;
    if (lead.length > 0 && [...lead, sentence].join(" ").length > maxChars) break;
    lead.push(sentence);
  }
  return lead.join(" ");
}

const RULE = /^(?:[-*_]\s*){3,}$|^={3,}$/;
const TABLE_RULE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;

/**
 * Whether a line of an answer opens something to look at rather than to listen to. A numbered list
 * starts at one; a paragraph may start with any number.
 */
function opensLayout(line: string, next: string | undefined): boolean {
  return /^#{1,6}\s/.test(line) || /^(?:```|~~~)/.test(line) || RULE.test(line)
    || /^[-*+•]\s/.test(line) || (/^[01][.)]\s/.test(line) && !startsWithDate(line))
    || (next !== undefined && /^(?:={3,}|-{3,})$/.test(next) && !/[.!?…:]$/.test(line) && line !== "")
    || line.startsWith("|") || (next !== undefined && line.includes("|") && TABLE_RULE.test(next))
    // A line in bold that ends without a sentence's end is a heading in all but its marks.
    || /^(\*\*|__)(?:(?!\1).)*[^.!?…]\1:?$/.test(line);
}

/** A check's note after an answer (core agent/citation-honesty.ts noteAfter): what it says first is a sentence in bold. */
const CHECK_NOTE = /^⚠\uFE0F?\s*\*\*([^\n]+?[.!?])\*\*/u;

/** What a note says first. A word or two in bold ("**Achtung!**", which is the assistant's own) says nothing without the sentence after it. */
function saidOfNote(note: string): string {
  const lead = toSpeakableText(CHECK_NOTE.exec(note)![1]!);
  return lead.split(/\s+/).length > 2 ? lead : leadSentences(toSpeakableText(note));
}

/** An answer without the notes that end it, and those notes. */
function withoutNotes(markdown: string): { answer: string; notes: string[] } {
  const paragraphs = markdown.replace(/\r\n?/g, "\n").trim().split(/\n{2,}/);
  let from = paragraphs.length;
  while (from > 0 && CHECK_NOTE.test(paragraphs[from - 1]!.trim())) from -= 1;
  return { answer: paragraphs.slice(0, from).join("\n\n"), notes: paragraphs.slice(from).map((note) => note.trim()) };
}

/**
 * The opening of an answer as it is read aloud: the paragraphs before its first heading, list,
 * table, code block or rule, up to a few sentences. Empty when the answer opens with one of those.
 * `rest` says that the screen shows more than is read.
 *
 * `notes`: for a caption (pages/Stage.vue), which is all a person sees or hears of an answer at first. What a
 * check noted at the end of it follows, in its first sentence, unless all of it is short enough. `onlyNotes`:
 * the answer itself opens with nothing to say. In a chat the note stands above the answer, and a warning at
 * its end is the assistant's own.
 */
export function spokenOpening(
  markdown: string,
  limits: { maxChars?: number; maxSentences?: number; notes?: boolean } = {},
): { text: string; rest: boolean; onlyNotes?: true } {
  const whole = openingOf(markdown, limits.maxChars ?? 420, limits.maxSentences ?? 4);
  const { answer, notes } = limits.notes && whole.rest ? withoutNotes(markdown) : { answer: markdown, notes: [] };
  if (notes.length === 0) return whole;
  const said = notes.map(saidOfNote).join(" ");
  const opening = openingOf(answer, Math.max(1, (limits.maxChars ?? 420) - said.length), Math.max(1, (limits.maxSentences ?? 4) - notes.length));
  return {
    text: [opening.text, said].filter(Boolean).join(" "),
    rest: opening.rest || notes.some((note) => note.replace(CHECK_NOTE, "").trim() !== ""),
    ...(!opening.text && answer.trim() ? { onlyNotes: true } : {}),
  };
}

function openingOf(markdown: string, maxChars: number, maxSentences: number): { text: string; rest: boolean } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim());
  const stop = lines.findIndex((line, index) => opensLayout(line, lines[index + 1]));
  const prose = stop < 0 ? lines : lines.slice(0, stop);
  let rest = stop >= 0 && lines.slice(stop).some((line) => line && !RULE.test(line));

  const spoken: string[] = [];
  let full = false;
  for (const paragraph of prose.join("\n").split(/\n{2,}/)) {
    if (!paragraph.trim()) continue;
    // A line that goes on in small letters was only wrapped; any other ends as a sentence.
    const sentences = sentencesOf(toSpeakableText(paragraph.replace(/\n(?=\p{Ll})/gu, " ")));
    if (sentences.length === 0) rest = true;
    for (const sentence of sentences) {
      full ||= spoken.length >= maxSentences || (spoken.length > 0 && [...spoken, sentence].join(" ").length > maxChars);
      if (full) rest = true;
      else spoken.push(sentence);
    }
  }
  // "Here are the dates:" with nothing after it leaves the listener waiting; said alone it is all there is.
  if (!full && rest && spoken.length > 1 && spoken.at(-1)!.endsWith(":")) spoken.pop();
  let text = spoken.join(" ");
  if (text.length > maxChars) {
    rest = true;
    [text] = cutAtClause(text, maxChars, maxChars, (part) => part.length) ?? cutAtWord(text, maxChars, (part) => part.length);
  }
  return { text, rest };
}
