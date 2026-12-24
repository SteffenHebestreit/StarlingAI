/**
 * The names of the calculation route: the agent that writes the function, and the service's tool that
 * runs it (docker/calc-mcp). In a module of their own because the delegation tools need them too and
 * agent/calculation-guard.ts imports from those.
 *
 * A run of this agent is the odd one out among delegations. It works only on values it is handed and
 * brings no fact into the turn, so it never counts as the research a turn owes (runtime.ts), is never
 * itself sent to a researcher in its place, and is never answered with an earlier run whose values
 * may have been others (tools/sub-agent.ts).
 */
export const CALCULATOR_AGENT = "calculator";
export const CALCULATION_TOOL = "mcp__calc__run_calculation";

/** Begins the service's note about the figures it held back because the program's check() does not cover them. */
const LEFT_OUT = "\nleft out: ";

/** What a run returned, without that note, which is for the run that can repair the program. Shared as a finding it
 *  still said "do not state it" of a figure the next run had calculated and checked. */
export const withoutLeftOutNote = (output: string): string => output.split(LEFT_OUT, 1)[0]!;

/** What a run has calculated: what it returned, and what was put into it, since the answer may name a constant of the
 *  function (the density of water) the run received nowhere. When figures were held back, the comments and check()
 *  do not count: there the model had written two of them down, and stated them (2026-12-24). */
export function calculatedIn(args: Record<string, unknown> | undefined, output: string): unknown[] {
  if (!output.includes(LEFT_OUT)) return [args, output];
  const code = String(args?.["code"] ?? "").replace(/^def check\([\s\S]*?(?=^[A-Za-z_@]|$(?![\s\S]))/m, "").replace(/#.*$/gm, "");
  return [{ ...args, code }, withoutLeftOutNote(output)];
}

/**
 * Put into the history after a round that only calculated, on a turn that has looked nothing up yet.
 * Unlike [SYNTHESIS REQUIRED] it does not turn away what the model asks for next: a request can need a
 * calculation and a lookup, and a calculation can end in "the price is missing". Under the synthesis
 * requirement every lookup after it was refused, also one the runtime had just ordered, and the person
 * got "research incomplete" for research nobody had begun (review, 2026-12-22).
 */
export const CALCULATION_RETURNED_MARKER = "[CALCULATION RETURNED]";
export const CALCULATION_RETURNED_DIRECTIVE = `${CALCULATION_RETURNED_MARKER} The calculator's result is above. `
  + "If everything the request asks for can be answered now, write the final answer, and take the figures from that result: do not work out further figures yourself. "
  + "If a part of the request still has to be looked up or done, also a value the calculator says is missing, delegate that part now, and have the calculator work with what comes back. "
  + "If only the person can know a missing value, ask for it, or state the assumption the result rests on. "
  + "Do NOT repeat the same calculation.";

/** For a run that also holds web_table: cells copied by hand into a function are added up correctly and
 *  still wrong when one was misread (609 for a stock of 596, E2E 2026-10-09). */
export const WEB_TABLE_FIRST =
  "A total, count, average, minimum or maximum over the rows of a web table comes from web_table; never copy its rows into a calculation.";
