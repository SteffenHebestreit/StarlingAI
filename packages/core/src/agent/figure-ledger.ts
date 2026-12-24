/**
 * Which figures of an answer the run did not get from anywhere, by value.
 *
 * figure-provenance.ts compares figures by their digits. That finds an invented table and says nothing
 * about a result: "10 % von 4.870 € sind 487 €" has the digits it was given, and so has the wrong
 * "48,70 €". The check for figures the model worked out itself (calculation-guard.ts) therefore keeps
 * the values: what the run received, what a calculation returned to it, and the dates in both. A figure
 * of the answer is accounted for when it states one of them
 *
 * - as it is, in any notation ("1.200,00", "1200", "1 200"),
 * - in thousands or millions of the same number ("1,31 Mio" of 1306667), or as a percentage of it,
 * - rounded: from three digits on, and from two for what a calculation returned ("rund 4,8 Stunden" of
 *   4.843). Two digits of everything a run has read would match by chance.
 *
 * Figures of one digit are not looked at: they are everywhere and prove nothing.
 */
import { FIGURE_BODY, asciiDigit, figureKey, type FigureCheckSpan } from "./figure-provenance.js";

/** A number as its digits without the zeros around them, and the power of ten of the first one. */
interface Value {
  readonly digits: string;
  readonly power: number;
  /** How many digits were written, zeros at the end included: 3 for "20,0". */
  readonly written: number;
  /** How many of them after the decimal mark. */
  readonly places: number;
}

interface Source extends Value {
  readonly percent: boolean;
  readonly calculated: boolean;
  /** Written with decimals: "1,2 Mio" is 1200000, but 15 years are not 15,000 €. */
  readonly decimals: boolean;
  /** A year or a part of a date: nobody rounds one. 7 × 29 = 203 passed as this year, 2026. */
  readonly whole: boolean;
}

/** A figure as FIGURE_BODY has it, or as a formula writes it: 0{,}6667, 40.093{,}34 and 135\\,000. */
const FORMULA_BODY = String.raw`\p{Nd}{1,3}(?:\\,\p{Nd}{3})+(?:(?:[.,]|\{[.,]\})\p{Nd}+)?(?!\p{N})|(?:\p{Nd}{1,3}(?:[.,]\p{Nd}{3})+|\p{Nd}+)\{[.,]\}\p{Nd}+(?!\p{N})`;
const FIGURE_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:${FORMULA_BODY}|${FIGURE_BODY})`, "gu");
const GLUED_FIGURE_RE = new RegExp(String.raw`(?<=[\p{L}_])${FIGURE_BODY}`, "gu");
/** "141 277 500": grouped by plain spaces, which also stand between the figures of a list. */
const SPACED_RE = /(?<![\p{L}\p{N}_.,])\p{Nd}{1,3}(?: \p{Nd}{3})+(?:[.,]\p{Nd}+)?(?!\p{N})/gu;
/** The number of an item of a list, "10. ". */
const ITEM_RE = /^[ \t]*\d{1,3}[.)](?=\s)/gm;
const YEAR_RE = /^(?:19|20)\d{2}$/;

function valueOf(raw: string): Value {
  const ascii = raw.replace(/\p{Nd}/gu, asciiDigit);
  // A formula says which mark it means: "\\," groups, "{,}" is the decimal one.
  const inFormula = ascii.search(/\{[.,]\}/);
  const text = ascii.replace(/\\,/g, "").replace(/[^\d.,]/g, "");
  const marks = [...text.matchAll(/[.,]/g)];
  const last = marks.at(-1);
  // One kind of mark: twice, or once before exactly three digits, it groups. Read the other way, "1.250"
  // as 1.25, the number is a thousandth of it, which counts as the same.
  const groups = !last || (inFormula < 0
    && marks.every((mark) => mark[0] === last[0]) && (marks.length > 1 || /^[1-9]\d{0,2}[.,]\d{3}$/.test(text)));
  const whole = (groups ? text : text.slice(0, last.index)).replace(/\D/g, "").replace(/^0+/, "");
  const decimals = groups ? "" : text.slice(last.index + 1);
  const all = `${whole}${decimals}`.replace(/^0+/, "");
  return {
    digits: all.replace(/0+$/, ""),
    power: whole ? whole.length - 1 : all.length - decimals.length - 1,
    written: all.length,
    places: decimals.length,
  };
}

/**
 * The number a figure states and the values it can stand for: rounded to its last digit, to two digits
 * or more in thousands ("59.000"), or cut off after three ("42.12" of 42.1296). Nobody rounds a year.
 */
export function statedNumber(raw: string): { value: number; low: number; high: number } {
  const { digits, power, places, written } = valueOf(raw);
  const value = Number(`${digits || "0"}e${power - digits.length + 1}`);
  const step = 10 ** (places > 0 ? -places : power < 3 || YEAR_RE.test(raw) ? 0 : power - Math.max(digits.length, 2) + 1);
  // Of 3692.307692 a billionth is more than its last digit.
  const slack = Math.min(1e-9 * value, step / 100);
  // 9,960 is 10,000 to two digits, 9,600 is not.
  const below = digits === "1" && step > 1 ? step / 20 : step / 2;
  // 47.89 is not 47.88 cut off, it is the next number.
  return { value, low: value - below - slack, high: value + (places > 0 && written > 2 ? step - slack : step / 2 + slack) };
}

/** Whether a figure is looked at: two digits or more, and "5,00 €" is one digit like "5 €". */
function counts(raw: string): boolean {
  if (figureKey(raw).length < 2) return false;
  const { digits, power } = valueOf(raw);
  return digits.length > 1 || power > 0;
}

const followedByPercent = (text: string, end: number): boolean => /^\s?[%‰]/.test(text.slice(end, end + 2));

// ── Dates ──────────────────────────────────────────────────────────────────────────────────────

/** The names of the months as the languages the assistant answers in write them, long and short. */
const MONTHS = new Map(["de", "en", "fr", "es", "it", "nl", "pt"].flatMap((locale) =>
  (["long", "short"] as const).flatMap((month) => Array.from({ length: 12 }, (_, index) => {
    const parts = new Intl.DateTimeFormat(locale, { day: "numeric", month, timeZone: "UTC" }).formatToParts(new Date(Date.UTC(2026, index, 1)));
    return [(parts.find((part) => part.type === "month")?.value ?? "").toLowerCase().replace(/\.$/, ""), index + 1] as const;
  }))));

const DATE_RES: ReadonlyArray<{ re: RegExp; read: (groups: Array<string | undefined>) => [string?, string?, string?] }> = [
  // 2027-03-22, and a program's date(2027, 3, 22)
  { re: /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g, read: ([y, m, d]) => [y, m, d] },
  { re: /\bdate(?:time)?\(\s*(\d{4}),\s*(\d{1,2}),\s*(\d{1,2})\b/g, read: ([y, m, d]) => [y, m, d] },
  // 22.03.2027, 22.3.27, 22.03.
  { re: /(?<![\d.,])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}|\d{2}))?(?![\d.]*\d)/g, read: ([d, m, y]) => [y, m, d] },
  // 22. März 2027, 22 March, March 22, 2027
  { re: /(?<!\d)(\d{1,2})(?:\.|st|nd|rd|th)?\s(?:de\s)?(\p{L}{3,10})\.?,?(?:\s(?:de\s)?(\d{4}))?(?!\d)/gu, read: ([d, m, y]) => [y, m, d] },
  { re: /(?<!\p{L})(\p{L}{3,10})\.?\s(\d{1,2})(?:st|nd|rd|th)?(?:,?\s(\d{4}))?(?![.,]?\d)/gu, read: ([m, d, y]) => [y, m, d] },
];

export interface WrittenDate extends FigureCheckSpan {
  /** "2027-03-22", or "03-22" where no year is written. */
  readonly date: string;
}

export function datesIn(text: string): WrittenDate[] {
  const found: WrittenDate[] = [];
  for (const { re, read } of DATE_RES) {
    for (const match of text.matchAll(re)) {
      const [y, m, d] = read(match.slice(1));
      const month = /^\d/.test(m!) ? Number(m) : MONTHS.get(m!.toLowerCase());
      const day = Number(d);
      if (!month || month > 12 || day < 1 || day > 31) continue;
      const inYear = `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      found.push({ start: match.index, end: match.index + match[0].length, date: y ? `${y.length === 2 ? `20${y}` : y}-${inYear}` : inYear });
    }
  }
  // The longer one where two start alike or overlap: "22 March 2027" holds "March 20".
  let end = 0;
  return found.sort((one, other) => one.start - other.start || other.end - one.end).filter((date) => {
    if (date.start < end) return false;
    end = date.end;
    return true;
  });
}

/** The months written with their year and no day, "April 2037" and "04/2037", as "2037-04". */
export function monthsIn(text: string): WrittenDate[] {
  return [...text.matchAll(/(?<![\p{L}\d/])(\p{L}{3,10}|\d{1,2})(?:\.?\s(?:de\s)?|\/)((?:19|20)\d{2})(?!\d)/gu)].flatMap((match) => {
    const month = /^\d/.test(match[1]!) ? (match[0].includes("/") ? Number(match[1]) : 0) : MONTHS.get(match[1]!.toLowerCase()) ?? 0;
    return month >= 1 && month <= 12 ? [{ start: match.index, end: match.index + match[0].length, date: `${match[2]}-${String(month).padStart(2, "0")}` }] : [];
  });
}

/** Whether offsets, asked in ascending order, lie in one of `spans`, sorted and apart. */
function insideInOrder(spans: readonly FigureCheckSpan[]): (offset: number) => boolean {
  let next = 0;
  return (offset) => {
    while (next < spans.length && spans[next]!.end <= offset) next++;
    return next < spans.length && offset >= spans[next]!.start;
  };
}

const inside = (offset: number, spans: readonly FigureCheckSpan[]): boolean =>
  spans.some((span) => offset >= span.start && offset < span.end);

// ── The ledger ─────────────────────────────────────────────────────────────────────────────────

export class FigureLedger {
  /** By their digits, and those in order: an answer is checked against everything a run has read. */
  private readonly sources = new Map<string, Source[]>();
  private ordered: string[] | undefined;
  private readonly dates = new Set<string>();
  /** Figures and dates the run wrote into its own calls, or a failed check refuted: handed back to it by
   *  a tool, they are still its own. */
  private readonly claims = new Set<string>();

  /** What the run was given. With `claimsStay`, everything but its own claims. */
  receive(text: string | null | undefined, claimsStay = false): void {
    this.read(text, (key, source) => {
      if (claimsStay && this.claims.has(key)) return;
      if (source) this.add(source);
      else this.addDate(key);
    });
  }

  /** What the run itself put into a call, or a check refuted. A figure it had received stays received. */
  claim(value: unknown): void {
    for (const text of textsOf(value)) {
      this.read(text, (key, source) => {
        const known = source
          ? this.sources.get(source.digits)?.some((other) => other.power === source.power)
          : this.dates.has(key);
        if (!known) this.claims.add(key);
      });
    }
  }

  /** What a completed calculation accounts for: its result, and the values and constants put into it. */
  calculated(value: unknown): void {
    for (const text of textsOf(value)) {
      this.read(text, (key, source) => {
        if (source) this.add({ ...source, calculated: true });
        else this.addDate(key);
      });
    }
  }

  /** Where `text` states figures and dates this ledger accounts for. */
  accountedSpans(text: string): FigureCheckSpan[] {
    return this.check(text).accounted;
  }

  /** The figures and dates of `text` nothing accounts for, as they are written there, each once. */
  unaccounted(text: string, skip: readonly FigureCheckSpan[] = []): string[] {
    return [...new Set(this.openSpans(text, skip).map((figure) => text.slice(figure.start, figure.end)))];
  }

  /** Where they stand. `rates`: also those of one digit that are a price or a rate, "0,80 €" and "7 %". */
  openSpans(text: string, skip: readonly FigureCheckSpan[] = [], rates = false): FigureCheckSpan[] {
    return this.check(text, rates).open.filter((figure) => !inside(figure.start, skip));
  }

  private check(text: string, rates = false): { accounted: FigureCheckSpan[]; open: FigureCheckSpan[] } {
    const accounted: FigureCheckSpan[] = [];
    const open: FigureCheckSpan[] = [];
    const read: FigureCheckSpan[] = [];
    for (const span of datesIn(text)) {
      // "The average is 12.5." is no 12 May: a decimal the full stop of its sentence follows.
      const decimal = /^(\d{1,2}\.\d{1,2})\.(?:\s|$)/.exec(text.slice(span.start, span.end))?.[1];
      if (this.dates.has(span.date)) accounted.push(span);
      else if (decimal && this.accounts(valueOf(decimal), false)) {
        const figure = { start: span.start, end: span.start + decimal.length };
        accounted.push(figure);
        read.push(figure);
        continue;
      }
      // A date nobody gave. In words it is read as the figures it holds: "22 mm" is not one, "March 22" may
      // be the title of a report.
      else if (/^\d[\d.\s-]*$/.test(text.slice(span.start, span.end))) open.push({ start: span.start, end: text.slice(span.start, span.end).trimEnd().length + span.start });
      else continue;
      read.push(span);
    }
    for (const match of text.matchAll(ITEM_RE)) read.push({ start: match.index, end: match.index + match[0].length });
    for (const match of text.matchAll(SPACED_RE)) {
      const span = { start: match.index, end: match.index + match[0].length };
      if (inside(span.start, read)) continue;
      const parts = match[0].split(" ");
      // A list of figures it knows, "120 135 150", and not "5 500", where only the 500 was given.
      const list = (parts.length > 2 || parts[0]!.length === 3) && parts.every((part) => counts(part) && this.accounts(valueOf(part), false));
      if (list || this.accounts(valueOf(match[0]), followedByPercent(text, span.end))) accounted.push(span);
      else open.push(span);
      read.push(span);
    }
    for (const match of text.matchAll(FIGURE_RE)) {
      const span = { start: match.index, end: match.index + match[0].length };
      const percent = followedByPercent(text, span.end);
      const looked = counts(match[0]) || (rates && valueOf(match[0]).digits !== "" && (percent || valueOf(match[0]).places > 0));
      if (!looked || inside(span.start, read)) continue;
      (this.accounts(valueOf(match[0]), percent) ? accounted : open).push(span);
    }
    return { accounted, open: open.sort((a, b) => a.start - b.start) };
  }

  private accounts(stated: Value, percent: boolean): boolean {
    if (this.sources.get(stated.digits)?.some((source) => sameNumber(stated.power - source.power, source, percent))) return true;
    // "1.310" of 1306.67 is written with four digits and rounded to three.
    for (const length of new Set([stated.written, stated.digits.length])) {
      if (length < 2) continue;
      const cut = stated.digits.padEnd(length, "0");
      const below = stated.digits === "1" ? "9".repeat(length) : String(BigInt(cut) - 1n).padStart(length, "0");
      if (this.rounds(cut, "0", "5", stated.power, percent)) return true;
      if (this.rounds(below, "5", ":", stated.power - (stated.digits === "1" ? 1 : 0), percent)) return true;
    }
    return false;
  }

  /** Whether a source starts with these digits and goes on with one from `from` to before `to`. */
  private rounds(start: string, from: string, to: string, power: number, percent: boolean): boolean {
    this.ordered ??= [...this.sources.keys()].sort();
    const ordered = this.ordered;
    let low = 0;
    for (let high = ordered.length; low < high;) {
      const middle = (low + high) >> 1;
      if (ordered[middle]! < start + from) low = middle + 1;
      else high = middle;
    }
    for (; low < ordered.length && ordered[low]! < start + to; low++) {
      if (this.sources.get(ordered[low]!)!.some((source) =>
        !source.whole && start.length >= (source.calculated ? 2 : 3) && sameNumber(power - source.power, source, percent))) return true;
    }
    return false;
  }

  private add(source: Source): void {
    const alike = this.sources.get(source.digits);
    if (!alike) {
      this.sources.set(source.digits, [source]);
      this.ordered = undefined;
    } else if (!alike.some((other) => other.power === source.power && other.percent === source.percent
      && other.calculated === source.calculated && (source.whole || !other.whole))) alike.push(source);
  }

  private addDate(date: string): void {
    this.dates.add(date);
    if (date.length === 10) this.dates.add(date.slice(5));
  }

  /** Every figure and date of an input: also the parts of "1200,950", a row of a CSV file, and the digits
   *  of "v18.17.0". */
  private read(text: string | null | undefined, take: (key: string, source?: Source) => void): void {
    if (!text) return;
    const dates = datesIn(text);
    for (const { date } of dates) take(date);
    const add = (raw: string, partOfDate = false, percent = false): void => {
      const value = valueOf(raw);
      if (!value.digits) return;
      const whole = partOfDate || YEAR_RE.test(raw);
      take(`${value.digits}e${value.power}`, { ...value, percent, whole, calculated: false, decimals: value.digits.length > value.power + 1 });
    };
    const partOfDate = insideInOrder(dates);
    for (const match of text.matchAll(FIGURE_RE)) {
      const dated = partOfDate(match.index);
      add(match[0], dated, followedByPercent(text, match.index + match[0].length));
      if (/^[\d,]+$/.test(match[0]) && match[0].includes(",")) for (const part of match[0].split(",")) add(part, dated);
    }
    for (const match of text.matchAll(GLUED_FIGURE_RE)) {
      add(match[0]);
      add(/^\p{Nd}+/u.exec(match[0])![0]);
    }
    for (const match of text.matchAll(SPACED_RE)) add(match[0]);
  }
}

/** Whether two numbers with the same digits are the same one, `shift` powers of ten apart: 0.19 and 19 %
 *  are, a length in m and in km is, and a calculation's own result in cents or centimetres. */
function sameNumber(shift: number, source: Source, percent: boolean): boolean {
  if (shift === 0) return true;
  if (Math.abs(shift) === 2 && (percent || source.percent || source.calculated)) return true;
  if (shift % 3 !== 0) return false;
  // 40000 Wh are 40 kWh, and a decimal result "200.000" is 200.
  if (source.calculated && shift === -3 && source.power >= 3) return true;
  return source.digits.length > 2 || (source.digits.length === 2 && (source.decimals || Math.abs(shift) > 3 || (shift < 0 && source.power >= 3)));
}

/** Every string and number in a call's arguments, at any depth, as text. */
function textsOf(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number") return [String(value)];
  if (!value || typeof value !== "object" || depth >= 8) return [];
  return (Array.isArray(value) ? value : Object.values(value)).flatMap((entry) => textsOf(entry, depth + 1));
}
