/**
 * The figures a model adds from its head to an answer that rests on a calculation, worked out by a
 * program after all (orchestration.calculationGuard).
 *
 * Told to take its figures from the calculator's result, the model still adds some of its own: "about
 * 59,000 € repaid", "almost 65 % of the payment is interest" (the first live loan, 2026-12-22). Another
 * run of the calculator for them took 45 to 95 s, and the answer written after it had new ones. Here one
 * short call writes a function for just these figures, the calculation service runs it, and the code
 * compares: nearly all turn out right, and the answer stands. The text is never changed here.
 *
 * Measured on 2026-12-23: after a first question 44 of 94 answers had such figures, and 5 went on to the
 * calculator. After a follow-up ("and at 4.1 %?") it was 62 of 72, and 24, 23 and 23 went on in three runs,
 * most of them with a figure that was wrong. The others cost a run of the calculator and no wrong answer.
 * Each call took 5 to 10 s. An answer nobody calculated for is not for this check: its figures need
 * the calculator's own way to a result and its check.
 */
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { executeTool, type ToolContext } from "../tools/registry.js";
import { CALCULATION_TOOL } from "./calculator.js";
import { datesIn, type FigureLedger, monthsIn, statedNumber } from "./figure-ledger.js";
import type { FigureCheckSpan } from "./figure-provenance.js";

/** A figure of the answer with what stands around it there: the same number in another place is another figure. */
export interface PlacedFigure {
  before: string;
  figure: string;
  after: string;
}

export interface RecheckOutcome {
  /** Figures a function works out to what the answer states. */
  confirmed: PlacedFigure[];
  /** Figures the answer assumes or recalls: nothing to work out. */
  assumed: string[];
  /** What nothing settled, as the answer writes it. */
  left: string[];
  /** Those of them that two functions work out to the same value near by. */
  wrong: Array<{ figure: string; value: number }>;
}

/** Runs a program and returns what the calculation service says, also about a failure. */
export type RunCalculation = (code: string) => Promise<string>;

/** The service returns a figure only when the program's check() is about it. This says that there is none on
 *  purpose: the program is the second way itself, and what it returns is compared with the answer. */
const NO_CHECK = "check = None";

/** Runs a program in the calculation service, through the same gate as any tool call. */
export function calculationRunner(context: ToolContext): RunCalculation {
  return async (code) => {
    const result = await executeTool(CALCULATION_TOOL, { code: `${code}\n\n${NO_CHECK}`, inputs: {} }, context);
    return result.success ? result.output : `Error: ${result.error ?? "no result"}`;
  };
}

/** More than this is a table worked out in the head, and the calculator's. */
const MAX_FIGURES = 40;
const REQUEST_CHARS = 4_000;
const KNOWN_CHARS = 8_000;
const EARLIER_CHARS = 16_000;
const ANSWER_CHARS = 10_000;
const REPLY_TOKENS = 2_500;
const ORIGINS_TOKENS = 1_200;
const CALL_MS = 30_000;

export const ORIGINS_SYSTEM = [
  "An assistant's answer to a question states figures, some of them marked, like ⟦F1: 0.32⟧. Write one line for every mark that says where its figure comes from.",
  "Mostly it follows from other values, of the question, of the answer or of other marks. Then name them and how it follows, in a few words, without working it out.",
  "It follows from nothing when the answer assumes it as an example (\"for instance at 0.32 €\"), recalls it as a fact (a tax rate, a typical price, the 60 minutes of an hour), or only names something with it (an index, a version). Then write the one word given.",
  "Example: a question about 2,000 kWh, and \"for instance at ⟦F1: 0.32⟧ € per kWh that is ⟦F2: 640⟧ €\":\nF1: given\nF2: the kWh times F1",
].join("\n");

export const RECHECK_SYSTEM = [
  "An assistant's answer rests on a calculation, but it also states figures the calculation did not return. In the answer below the number of each of them is hidden behind a mark: ⟦F1: ?⟧. You write one Python function that works these figures out from the values they depend on. A program runs it and compares.",
  "Define `def calculate():` without parameters. It returns a dict with one entry for every mark: {\"F1\": ..., \"F2\": ...}. Reply with the Python code only: no explanation, no comments.",
  "Work out every figure that follows from other values, however simple. Take those values from the question, from the conversation and the documents before it, from what the calculation returned (it is right), from the rest of the answer and from constants of nature or the calendar. In a German text 50.795 is 50795 and 1.245,42 is 1245.42. Do all arithmetic in code, with full precision and without rounding. Never write a value you worked out in your head into the code: an entry that is a plain number (\"F1\": 625 instead of 5**4) is refused.",
  "Return each value in the unit the answer states it in: 65.4 for \"⟦F1: ?⟧ %\", 59000 for \"⟦F1: ?⟧ €\", 1.31 for \"⟦F1: ?⟧ Mio\". A mark stands for its number alone, not for the sentence or table row around it: in \"x = (14 + ⟦F3: ?⟧) / 6\" it is the square root taken before. \"Falls by ⟦F1: ?⟧ %\" is a positive number. A mark that says \"signed\" hides its plus or minus as well: \"change from 200 to 150 | ⟦F1: ? signed⟧ €\" is -50. Text is returned for a date (\"2027-03-22\"), a month (\"2027-03\"), and for a time or a length of time in several units, as its numbers with colons: \"4:51\" for \"⟦F1: ? hours ? minutes⟧\".",
  "A mark that shows its number, like ⟦F1: 0.32⟧, was assumed as an example or recalled as a fact. It gets the text \"given\", and the others are worked out from its number. Should it follow from other values after all, return what is right. Return None for a figure you cannot work out.",
  "Example: a question about 2,000 kWh, and \"at ⟦F1: 0.32⟧ € per kWh that is ⟦F2: ?⟧ €\":\n```python\ndef calculate():\n    kwh = 2000\n    price = 0.32\n    return {\"F1\": \"given\", \"F2\": kwh * price}\n```",
  "The modules math, statistics, decimal, fractions and datetime are there without an import.",
].join("\n");

/** What the function is written from, besides what the calculation returned: nothing the assistant wrote itself, or
 *  its guess would confirm the figure it made of it. */
interface Given {
  /** The person's words in this turn, or the order the calculator was given. */
  request: string;
  /** "And at 4.1 %?" is answered with what changed since the answer before, and its values stand only there. */
  earlier?: string | undefined;
  documents?: string | undefined;
}

const saidBefore = ({ earlier, documents }: Given): string => [
  ["The conversation before the question", earlier?.trim().slice(-EARLIER_CHARS)],
  ["From the documents the person gave", documents?.trim().slice(0, EARLIER_CHARS)],
].flatMap(([what, text]) => (text ? [`${what}:\n${text}\n\n`] : [])).join("");

/** Where a mark stands. Going by its name alone, the model gave both marks of "48.000 ÷ ⟦F2: ?⟧ = ⟦F3: ?⟧" the quotient. */
function placeOf(marked: string, id: string): string {
  const at = marked.indexOf(`⟦${id}: `);
  return `${id}: ${marked.slice(Math.max(0, at - 120), at).split("\n").at(-1)!}${marked.slice(at, at + 90).split("\n", 1)[0]!}`;
}

const again = (marked: string, open: readonly string[], refused: readonly string[]): string => [
  "This is about the marks in these places; the others need no value.",
  ...open.map((id) => placeOf(marked, id)),
  "Read each place again and work its mark out in code, or return None where it follows from nothing but hidden marks.",
  ...(refused.length > 0 ? [`${refused.join(", ")}: a plain number stood in the code before, which is refused. Write how it is calculated, days and dates with datetime.`] : []),
].join("\n");

/** What the answer assumes or recalls ("at 30 ct") is asked for first, from the answer as it is: the function
 *  needs those numbers for what follows from them, and nothing is calculated here that could be bent. */
export function buildOriginsMessages(input: Given & { marked: string }): LLMMessage[] {
  return [
    { role: "system", content: ORIGINS_SYSTEM },
    { role: "user", content: `${saidBefore(input)}Question:\n${input.request.slice(0, REQUEST_CHARS)}\n\nThe answer:\n${input.marked.slice(0, ANSWER_CHARS)}` },
  ];
}

/**
 * The model does not see the figures it works out. Shown them, it wrote them into the code or bent the
 * calculation to them: 5,840 kWh at 30 ct became `5840 * 0.30 / 10` to give the wrong 175.20 €. `open` are the
 * marks a second look is about, `refused` those the first function had as plain numbers.
 */
export function buildRecheckMessages(input: Given & { known: string; marked: string }, open: readonly string[] = [], refused: readonly string[] = []): LLMMessage[] {
  return [
    { role: "system", content: RECHECK_SYSTEM },
    {
      role: "user",
      content: `${saidBefore(input)}Question:\n${input.request.slice(0, REQUEST_CHARS)}\n\nWhat the calculation returned:\n${input.known.slice(-KNOWN_CHARS)}\n\nThe answer:\n${input.marked.slice(0, ANSWER_CHARS)}${open.length > 0 ? `\n\n${again(input.marked, open, refused)}` : ""}`,
    },
  ];
}

/** Several numbers that are one figure: right are the 51 minutes only together with the 3 hours. */
interface Whole extends FigureCheckSpan {
  /** Its numbers: "2027:3:22", "3:22" without a year, "2027:3" for a month, "4:51" for a time. */
  readonly numbers: string;
  /** What the model sees of it. */
  readonly hidden: string;
}

interface Mark {
  readonly id: string;
  readonly text: string;
  readonly span: FigureCheckSpan;
  readonly whole?: Whole;
}

const UNIT = String.raw`(?:(?:Jahr|Monat|Woche|Tag|Stunde|Minute|Sekunde)(?:e|en|n)?|(?:year|month|week|day|hour|minute|second|hr|min|sec)s?|Std|Sek|[hmsd])\b`;
const TIME_RES = [
  // Up to where its first unit comes again: "3 h 53 min and 5 h 51 min" are two, "12 Monate, 24 Monate" is none.
  new RegExp(String.raw`(?<![\d.,:])\d{1,4}\s?(?=(\p{L}{1,2}))${UNIT}(?:\.?,?\s*(?:und\s|and\s)?\s*(?!\d+\s?\1)\d{1,2}(?:[.,]\d+)?\s?${UNIT})+`, "giu"),
  /(?<![\d.,:])\d{1,2}(?::\d{2}){1,2}(?![\d:])/g,
  // A date the ledger does not read: the day and the month of 04/14/2037 stand or fall with its year.
  /(?<![\d/])\d{1,2}\/\d{1,2}\/\d{4}(?![\d/])/g,
];
/** "The average is 12.5." is written like the 12th of May. */
const DECIMAL_RE = /^\d{1,2}\.\d{1,2}(?=\.\s*$)/;

const numbersOf = (text: string): string => (text.match(/\d+/g) ?? []).map(Number).join(":");

function wholesIn(answer: string): Whole[] {
  const times = TIME_RES.flatMap((re) => [...answer.matchAll(re)]).map((match) => ({
    start: match.index, end: match.index + match[0].length, numbers: numbersOf(match[0]), hidden: match[0].replace(/\d+/g, "?"),
  }));
  const dates = datesIn(answer).map(({ start, end, date }) => {
    const decimal = DECIMAL_RE.exec(answer.slice(start, end))?.[0];
    return { start, end: decimal ? start + decimal.length : end, numbers: numbersOf(date), hidden: decimal ? "?" : "? (a date)" };
  });
  return [...dates, ...monthsIn(answer).map(({ start, end, date }) => ({ start, end, numbers: numbersOf(date), hidden: "? (a month)" })), ...times];
}

/** A sign in front of a figure or of its currency; "80–90 %", "35°–45°", "80 €–90 €", "14 - 10" and
 *  "23.–25.12." have none.
 *  At the start of a cell or a bracket a space may follow it: "| + 1.414,70 € |". The dash of a list below a
 *  table is none. */
const SIGN_RE = /(?:^|[^\p{L}\p{N})\]}%°])(?<!\d\.|\d\s?\p{Sc})([-−–+]\p{Sc}?)$|[|(](?:[^\S\n]|[*_])*([-−–+]\s\p{Sc}?)$/u;
function signBefore(text: string, start: number): string {
  const [, sign, spaced] = SIGN_RE.exec(text.slice(Math.max(0, start - 8), start)) ?? [];
  return sign ?? spaced ?? "";
}

/** Every open figure under a name of its own, with its sign, and one of several numbers as a whole. */
function marksOf(answer: string, spans: readonly FigureCheckSpan[]): Mark[] {
  const wholes = wholesIn(answer);
  const marks: Mark[] = [];
  for (const open of spans) {
    const whole = wholes.find((written) => open.start >= written.start && open.start < written.end);
    const { start, end } = whole ?? open;
    const sign = signBefore(answer, start);
    const span = { start: start - sign.length, end };
    if (marks.some((mark) => mark.span.start === span.start)) continue;
    marks.push({ id: `F${marks.length + 1}`, text: answer.slice(span.start, span.end), span, ...(whole ? { whole } : {}) });
  }
  return marks;
}

/** Up to 40 characters of its line on either side, whole words, with the line break where the line begins or ends there. */
function placed(answer: string, { text, span }: Mark): PlacedFigure {
  const lines = `\n${answer}\n`;
  const before = /\n[^\n]{0,40}$|(?<=\s)[^\n]{0,40}$/.exec(lines.slice(Math.max(0, span.start - 40), span.start + 1))?.[0] ?? "";
  const after = /^[^\n]{0,40}(?:\n|(?=\s))/.exec(lines.slice(span.end + 1, span.end + 42))?.[0] ?? "";
  return { before, figure: text, after };
}

/** Whether `text` still has the figure where it was checked, and not as part of a longer number. */
export function standsIn(text: string, { before, figure, after }: PlacedFigure): boolean {
  const lines = `\n${text}\n`;
  const place = before + figure + after;
  for (let at = lines.indexOf(place); at >= 0; at = lines.indexOf(place, at + 1)) {
    const begins = before.startsWith("\n") || !/\d[.,]?$/.test(lines.slice(0, at));
    const ends = after.endsWith("\n") || !/^[.,]?\d/.test(lines.slice(at + place.length));
    if (begins && ends) return true;
  }
  return false;
}

const hiddenAs = ({ text, whole }: Mark): string => `${whole?.hidden ?? "?"}${/^[-−–+]/.test(text) ? " signed" : ""}`;

/** `answer` with the marks written into it, those in `shown` with their numbers. */
function withMarks(answer: string, marks: readonly Mark[], shown: (mark: Mark) => boolean): string {
  let text = "";
  let at = 0;
  for (const mark of marks) {
    text += `${answer.slice(at, mark.span.start)}⟦${mark.id}: ${shown(mark) ? mark.text : hiddenAs(mark)}⟧`;
    at = mark.span.end;
  }
  return text + answer.slice(at);
}

/** What the function returned by mark; undefined when it did not run through. */
function returnedValues(said: string): Record<string, unknown> | undefined {
  const json = /^result: ([\s\S]*?)(?=\n(?:check|printed):|$(?![\s\S]))/m.exec(said)?.[1];
  if (json === undefined) return undefined;
  try {
    const values: unknown = JSON.parse(json);
    if (values === null || typeof values !== "object" || Array.isArray(values)) return undefined;
    // A Decimal comes as text, and a Fraction as { exact, decimal }.
    return Object.fromEntries(Object.entries(values).map(([id, value]: [string, unknown]) => {
      const number = (value as { decimal?: unknown } | null)?.decimal ?? value;
      return [id, typeof number === "string" && /^-?\d+(?:\.\d+)?$/.test(number) ? Number(number) : number];
    }));
  } catch {
    return undefined;
  }
}

/** Whether the program only holds the value, or its hundredfold: the model guessed it or worked it out in its
 *  head, and that is no result. One the calculation returned may stand there. */
function onlyHeld(value: unknown, code: string, ledger: FigureLedger): boolean {
  const program = code.replace(/#.*$/gm, "").replace(/(?<=\d)_(?=\d)/g, "");
  if (typeof value === "string") {
    return ledger.unaccounted(value).length > 0 && (new RegExp(`["']${value.replace(/[^\w:-]/g, ".")}["']`).test(program) || datesIn(program).some(({ date }) => date.startsWith(value)));
  }
  if (typeof value !== "number") return false;
  return ledger.unaccounted(program).flatMap((raw) => raw.split(",")).some((raw) =>
    [1, 100, 0.01].some((factor) => Math.abs(Number(raw) * factor - Math.abs(value)) <= 1e-9 * Math.abs(value)));
}

/** Words in front of a figure of two digits at most ("about 60,000") that is meant roughly; in other languages
 *  it is worked out like any other, and one that is not exact goes to the calculator. A limit ("at most
 *  250,000 €") is mostly the result itself, and "a loan over 310,000 €" is no "more than". */
const ROUGHLY: ReadonlyArray<{ before: RegExp; from: number; to: number }> = [
  { before: /(?<!\p{L})(?:rund|etwa|ca\.?|circa|ungefähr|about|around|roughly|approximately|approx\.?|[~≈])$/iu, from: 0.975, to: 1.025 },
  { before: /(?<!\p{L})(?:fast|knapp|beinahe|nahezu|almost|nearly|just under)$/iu, from: 0.975, to: 1 },
];

const sameSign = (mark: Mark, value: number | string): boolean => (typeof value === "string" ? value.startsWith("-") : value < 0) === /^[-−–]/.test(mark.text);

const NUMBER_RE = /\d+(?:[.,]\d+)*/g;

/** Whether a figure just beside its value is what two others that stand there add up to: 12,439.16 less 10,024.81
 *  is 2,414.35, and with the cents behind them 2,414.37. Two digits that changed places add up to nothing, the
 *  number of a list or the 1 of "1 year" is too small to count, and a count is wrong when it is one off. */
function addsUp(mark: Mark, size: number, shown: readonly number[]): boolean {
  const { value, low, high } = statedNumber(mark.text);
  const off = Math.abs(size - value);
  const amounts = shown.filter((one) => one >= 100 * off);
  return off < Math.min(1e-4 * value, 1)
    && amounts.some((one) => amounts.some((other) => [one + other, one - other].some((sum) => sum >= low - 1e-9 && sum <= high + 1e-9)));
}

/** Whether `value` is what the answer states at `mark`, in its unit: a factor of 100 is a mistake here. `shown`:
 *  the other numbers of the answer. */
function states(answer: string, mark: Mark, value: unknown, shown: readonly number[]): boolean {
  if (typeof value === "string") {
    const told = /^\d{4}-\d{2}-\d{2}/.test(value) ? [value.slice(0, 10), value.slice(5, 10), value.slice(0, 7)] : [value];
    return mark.whole !== undefined && sameSign(mark, value) && told.some((text) => numbersOf(text) === mark.whole!.numbers);
  }
  if (typeof value !== "number" || !sameSign(mark, value) || (mark.whole && !/^[-−–+]?\d+\.\d+$/.test(mark.text))) return false;
  const size = Math.abs(value);
  const stated = statedNumber(mark.text);
  if (size >= stated.low && size <= stated.high) return true;
  if (String(stated.value).replace(/^0\.0*|\D|0+$/g, "").length > 2) return addsUp(mark, size, shown);
  const before = answer.slice(Math.max(0, mark.span.start - 40), mark.span.start).replace(/[\s*_$€£]+$/, "");
  return ROUGHLY.some(({ before: cue, from, to }) => cue.test(before) && size >= from * stated.value && size <= to * stated.value);
}

/** Whether both functions came to this value, and near the stated one. Far from it, both may have read the
 *  place wrongly: 1,306.67 a month for "15,680 € a year", 2.76 ct for the right 5.5 ct per kilometre. */
function corrects(mark: Mark, value: unknown, first: unknown): value is number {
  if (typeof value !== "number" || typeof first !== "number" || mark.whole || !sameSign(mark, value)) return false;
  const stated = statedNumber(mark.text).value;
  return Math.abs(value - first) <= 1e-3 * Math.abs(value) && Math.abs(Math.abs(value) - stated) <= 0.2 * stated;
}

/**
 * Has the figures of `answer` that `ledger` cannot account for worked out by a program. `known` is what
 * the calculation returned. Undefined when that was not possible (no model, no code, too many figures),
 * and the caller goes on as without this.
 */
export async function recheckFigures(
  provider: ChatProvider | null | undefined,
  run: RunCalculation,
  input: Given & { answer: string; known: string; ledger: FigureLedger; skip?: readonly FigureCheckSpan[] },
  opts: { signal?: AbortSignal } = {},
): Promise<RecheckOutcome | undefined> {
  if (!provider) return undefined;
  const { answer, ledger, documents } = input;
  // What a reply quotes ("> 1.423 € im Monat") may be the assistant's.
  const own = (text: string): string => text.replace(/^(User\b[^:\n]*:)?[ \t]*>.*$/gm, "$1");
  const given: Given = { request: own(input.request), earlier: own(input.earlier ?? ""), documents };
  const marks = marksOf(answer, ledger.openSpans(answer, input.skip));
  if (marks.length === 0 || marks.length > MAX_FIGURES) return undefined;

  const ask = async (messages: LLMMessage[], maxTokens: number): Promise<string> => {
    const deadline = AbortSignal.timeout(CALL_MS);
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
    return (await runWithCallAttribution({ callSite: "routing_tier", agentName: "figure_recheck" }, () =>
      provider.complete(messages, [], signal, { maxTokens, temperature: 0 }))).content?.trim() ?? "";
  };
  /** The function the model writes, and what it returns. One that fails is written once more: "184.554,90" in it is
   *  a pair of numbers to Python. */
  const workOut = async (messages: LLMMessage[], repair = true): Promise<{ code: string; values: Record<string, unknown> } | undefined> => {
    const reply = await ask(messages, REPLY_TOKENS);
    const code = /```(?:python|py)?[ \t]*\n([\s\S]*?)(?:```|$(?![\s\S]))/.exec(reply)?.[1] ?? reply;
    if (!/^def calculate\(/m.test(code)) return undefined;
    const said = await run(code);
    const failed = repair ? /^(?:Error: )?(No result\. (?!The service)[\s\S]{1,500})/.exec(said)?.[1] : undefined;
    if (failed) return workOut([...messages, { role: "assistant", content: reply }, { role: "user", content: `${failed}\nReply with the corrected code.` }], false);
    return { code, values: returnedValues(said) ?? {} };
  };
  const examples = new Set(Array.from((await ask(buildOriginsMessages({ ...given, marked: withMarks(answer, marks, () => true) }), ORIGINS_TOKENS)).matchAll(/^\W*(F\d+)\W+given\b(?! *[\p{L}\d])/gimu), (match) => match[1]!));

  // Without the figures themselves: two wrong ones that fit each other would confirm each other.
  const numbers = [...answer.matchAll(NUMBER_RE)].filter(({ index }) => !marks.some(({ span }) => index >= span.start && index < span.end)).map(([raw]) => statedNumber(raw).value);
  const outcome: RecheckOutcome = { confirmed: [], assumed: [], left: [], wrong: [] };
  /** What the first function returned; "given" for an example both have taken for one so far. */
  const firstValues = new Map<string, unknown>();
  /** Confirmed by the first function, which works with the examples. */
  let early: Mark[] = [];
  const refused: string[] = [];
  let written = false;
  let open = marks;
  for (const second of [false, true]) {
    // The first function needs the examples for what follows from them. The second sees no figure at all: called
    // an example, a wrong 850 € a month would pass, and with the 10,200 € a year made of it.
    const shown = (mark: Mark): boolean => !second && examples.has(mark.id);
    const work = await workOut(buildRecheckMessages(
      { ...given, known: input.known, marked: withMarks(answer, marks, shown) },
      second ? open.map((mark) => mark.id) : [], refused,
    ));
    if (!work) continue;
    written = true;
    const { code, values } = work;
    open = open.filter((mark) => {
      const value = values[mark.id];
      if (value === undefined) return true;
      const first = firstValues.get(mark.id);
      const held = onlyHeld(value, code, ledger);
      if (shown(mark)) {
        firstValues.set(mark.id, value === null || states(answer, mark, value, numbers) ? "given" : value);
        return true;
      }
      if (examples.has(mark.id) && first === "given" && (value === null || value === "given" || (held && states(answer, mark, value, numbers)))) {
        outcome.assumed.push(mark.text);
        return false;
      }
      if (held) {
        refused.push(mark.id);
        return true;
      }
      if (states(answer, mark, value, numbers)) {
        outcome.confirmed.push(placed(answer, mark));
        return false;
      }
      if (!second) firstValues.set(mark.id, value);
      else if (corrects(mark, value, first)) outcome.wrong.push({ figure: mark.text, value });
      return true;
    });
    if (open.length === 0) break;
    if (!second) early = marks.filter((mark) => !open.includes(mark));
  }
  if (!written) return undefined;
  // What was taken for an example is none: what the first function made of it is not worked out either.
  if (open.some((mark) => examples.has(mark.id))) {
    outcome.confirmed.splice(0, early.length);
    open = marks.filter((mark) => open.includes(mark) || early.includes(mark));
  }
  outcome.left = open.map((mark) => mark.text);
  return outcome;
}
