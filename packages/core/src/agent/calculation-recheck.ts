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
 * Measured on 95 answers around a result, 38 of them with such figures (2026-12-23): 33 were settled, each
 * call in 5 to 10 s. The five wrong figures ("0.5177, roughly 51.87 %") were all left, and with them five
 * right ones, which costs a run of the calculator and no wrong answer. An answer nobody calculated for is
 * not for this check: its figures need the calculator's own way to a result and its check.
 */
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { executeTool, type ToolContext } from "../tools/registry.js";
import { CALCULATION_TOOL } from "./calculator.js";
import { datesIn, monthsIn, statedNumber, type FigureLedger } from "./figure-ledger.js";
import type { FigureCheckSpan } from "./figure-provenance.js";

export interface RecheckOutcome {
  confirmed: number;
  /** Figures the answer assumes or recalls: nothing to work out. */
  assumed: string[];
  /** What nothing settled, as the answer writes it. */
  left: string[];
  /** Those of them that two functions work out to the same value near by. */
  wrong: Array<{ figure: string; value: number }>;
}

/** Runs a program and returns what the calculation service says, also about a failure. */
export type RunCalculation = (code: string) => Promise<string>;

/** Runs a program in the calculation service, through the same gate as any tool call. */
export function calculationRunner(context: ToolContext): RunCalculation {
  return async (code) => {
    const result = await executeTool(CALCULATION_TOOL, { code, inputs: {} }, context);
    return result.success ? result.output : `Error: ${result.error ?? "no result"}`;
  };
}

/** More than this is a table worked out in the head, and the calculator's. */
const MAX_FIGURES = 40;
const REQUEST_CHARS = 1_500;
const KNOWN_CHARS = 8_000;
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
  "Work out every figure that follows from other values, however simple. Take those values from the question, from what the calculation returned (it is right), from the rest of the answer and from constants of nature or the calendar, and do all arithmetic in code, with full precision and without rounding. Never write a value you worked out in your head into the code: an entry that is a plain number (\"F1\": 625 instead of 5**4) is refused.",
  "Return each value in the unit the answer states it in: 65.4 for \"⟦F1: ?⟧ %\", 59000 for \"⟦F1: ?⟧ €\", 1.31 for \"⟦F1: ?⟧ Mio\". A mark stands for its number alone, not for the sentence or table row around it: in \"x = (14 + ⟦F3: ?⟧) / 6\" it is the square root taken before. \"Falls by ⟦F1: ?⟧ %\" is a positive number. Text is returned for a date (\"2027-03-22\"), a month (\"2027-03\"), and for a time or a length of time in several units, as its numbers with colons: \"4:51\" for \"⟦F1: ? hours ? minutes⟧\".",
  "A mark that shows its number, like ⟦F1: 0.32⟧, was assumed as an example or recalled as a fact. It gets the text \"given\", and the others are worked out from its number. Should it follow from other values after all, return what is right. Return None for a figure you cannot work out.",
  "Example: a question about 2,000 kWh, and \"at ⟦F1: 0.32⟧ € per kWh that is ⟦F2: ?⟧ €\":\n```python\ndef calculate():\n    kwh = 2000\n    price = 0.32\n    return {\"F1\": \"given\", \"F2\": kwh * price}\n```",
  "The modules math, statistics, decimal, fractions and datetime are there without an import.",
].join("\n");

const again = (names: readonly string[]): string =>
  `This is about ${names.join(", ")}; the other marks need no value. Read the place of each of these again and work it out in code, or return None where it follows from nothing but hidden marks.`;

/** What the answer assumes or recalls ("at 30 ct") is asked for first, from the answer as it is: the function
 *  needs those numbers for what follows from them, and nothing is calculated here that could be bent. */
export function buildOriginsMessages(input: { request: string; marked: string }): LLMMessage[] {
  return [
    { role: "system", content: ORIGINS_SYSTEM },
    { role: "user", content: `Question:\n${input.request.slice(0, REQUEST_CHARS)}\n\nThe answer:\n${input.marked.slice(0, ANSWER_CHARS)}` },
  ];
}

/**
 * The model does not see the figures it works out. Shown them, it wrote them into the code or bent the
 * calculation to them: 5,840 kWh at 30 ct became `5840 * 0.30 / 10` to give the wrong 175.20 €. `open` are the
 * marks a second look is about.
 */
export function buildRecheckMessages(input: { request: string; known: string; marked: string }, open: readonly string[] = []): LLMMessage[] {
  return [
    { role: "system", content: RECHECK_SYSTEM },
    {
      role: "user",
      content: `Question:\n${input.request.slice(0, REQUEST_CHARS)}\n\nWhat the calculation returned:\n${input.known.slice(-KNOWN_CHARS)}\n\nThe answer:\n${input.marked.slice(0, ANSWER_CHARS)}${open.length > 0 ? `\n\n${again(open)}` : ""}`,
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

/** A minus in front of a figure or of its currency; "80–90 %", "35°–45°", "80 €–90 €" and "14 - 10" have none. */
const MINUS_RE = /(?:^|[^\p{L}\p{N})\]}%°])(?<!\d\s?\p{Sc})([-−–]\p{Sc}?)$/u;

/** Every open figure under a name of its own, with its minus, and one of several numbers as a whole. */
function marksOf(answer: string, spans: readonly FigureCheckSpan[]): Mark[] {
  const wholes = wholesIn(answer);
  const marks: Mark[] = [];
  for (const open of spans) {
    const whole = wholes.find((written) => open.start >= written.start && open.start < written.end);
    const { start, end } = whole ?? open;
    const minus = MINUS_RE.exec(answer.slice(Math.max(0, start - 5), start))?.[1] ?? "";
    const span = { start: start - minus.length, end };
    if (marks.some((mark) => mark.span.start === span.start)) continue;
    marks.push({ id: `F${marks.length + 1}`, text: answer.slice(span.start, span.end), span, ...(whole ? { whole } : {}) });
  }
  return marks;
}

/** `answer` with the marks written into it, those in `shown` with their numbers. */
function withMarks(answer: string, marks: readonly Mark[], shown: (mark: Mark) => boolean): string {
  let text = "";
  let at = 0;
  for (const mark of marks) {
    text += `${answer.slice(at, mark.span.start)}⟦${mark.id}: ${shown(mark) ? mark.text : mark.whole?.hidden ?? "?"}⟧`;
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

const sameSign = (mark: Mark, value: number): boolean => (value < 0) === /^[-−–]/.test(mark.text);

/** Whether `value` is what the answer states at `mark`, in its unit: a factor of 100 is a mistake here. */
function states(answer: string, mark: Mark, value: unknown): boolean {
  if (typeof value === "string") {
    const told = /^\d{4}-\d{2}-\d{2}/.test(value) ? [value.slice(0, 10), value.slice(5, 10), value.slice(0, 7)] : [value];
    return mark.whole !== undefined && told.some((text) => numbersOf(text) === mark.whole!.numbers);
  }
  if (typeof value !== "number" || !sameSign(mark, value) || (mark.whole && !/^[-−–]?\d+\.\d+$/.test(mark.text))) return false;
  const size = Math.abs(value);
  const stated = statedNumber(mark.text);
  if (size >= stated.low && size <= stated.high) return true;
  if (String(stated.value).replace(/^0\.0*|\D|0+$/g, "").length > 2) return false;
  const before = answer.slice(Math.max(0, mark.span.start - 40), mark.span.start).replace(/[\s*_$€£]+$/, "");
  return ROUGHLY.some(({ before: cue, from, to }) => cue.test(before) && size >= from * stated.value && size <= to * stated.value);
}

/** Whether both functions came to this value, and near the stated one. Far from it, both may have read the
 *  place wrongly: 1,306.67 a month for "15,680 € a year". */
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
  input: { request: string; answer: string; known: string; ledger: FigureLedger; skip?: readonly FigureCheckSpan[] },
  opts: { signal?: AbortSignal } = {},
): Promise<RecheckOutcome | undefined> {
  if (!provider) return undefined;
  const { answer, ledger } = input;
  const marks = marksOf(answer, ledger.openSpans(answer, input.skip));
  if (marks.length === 0 || marks.length > MAX_FIGURES) return undefined;

  const ask = async (messages: LLMMessage[], maxTokens: number): Promise<string> => {
    const deadline = AbortSignal.timeout(CALL_MS);
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
    return (await runWithCallAttribution({ callSite: "routing_tier", agentName: "figure_recheck" }, () =>
      provider.complete(messages, [], signal, { maxTokens, temperature: 0 }))).content?.trim() ?? "";
  };
  const examples = new Set(Array.from((await ask(buildOriginsMessages({ request: input.request, marked: withMarks(answer, marks, () => true) }), ORIGINS_TOKENS)).matchAll(/^\W*(F\d+)\W+given\b(?! *[\p{L}\d])/gimu), (match) => match[1]!));

  const outcome: RecheckOutcome = { confirmed: 0, assumed: [], left: [], wrong: [] };
  /** What the first function returned; "given" for an example both have taken for one so far. */
  const firstValues = new Map<string, unknown>();
  /** Confirmed by the first function, which works with the examples. */
  let early: Mark[] = [];
  let written = false;
  let open = marks;
  for (const second of [false, true]) {
    // The first function needs the examples for what follows from them. The second sees no figure at all: called
    // an example, a wrong 850 € a month would pass, and with the 10,200 € a year made of it.
    const shown = (mark: Mark): boolean => !second && examples.has(mark.id);
    const reply = await ask(buildRecheckMessages(
      { request: input.request, known: input.known, marked: withMarks(answer, marks, shown) },
      second ? open.map((mark) => mark.id) : [],
    ), REPLY_TOKENS);
    const code = /```(?:python|py)?[ \t]*\n([\s\S]*?)(?:```|$(?![\s\S]))/.exec(reply)?.[1] ?? reply;
    if (!/^def calculate\(/m.test(code)) continue;
    written = true;
    const values = returnedValues(await run(code)) ?? {};
    open = open.filter((mark) => {
      const value = values[mark.id];
      if (value === undefined) return true;
      const first = firstValues.get(mark.id);
      const held = onlyHeld(value, code, ledger);
      if (shown(mark)) {
        firstValues.set(mark.id, value === null || states(answer, mark, value) ? "given" : value);
        return true;
      }
      if (examples.has(mark.id) && first === "given" && (value === null || value === "given" || (held && states(answer, mark, value)))) {
        outcome.assumed.push(mark.text);
        return false;
      }
      if (held) return true;
      if (states(answer, mark, value)) {
        outcome.confirmed++;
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
    outcome.confirmed -= early.length;
    open = marks.filter((mark) => open.includes(mark) || early.includes(mark));
  }
  outcome.left = open.map((mark) => mark.text);
  return outcome;
}
