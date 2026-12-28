/**
 * A table read out of a tool's result, so that a stage (agent/stage.ts) shows what the tool returned
 * and not what a model copied from it. Tools answer in text: a JSON list, a Markdown table, or the
 * tab-separated rows of sql_query. Anything else is no table.
 *
 * Read for every result of a turn, whatever somebody wrote into it: the work grows with the length of
 * the text and no faster.
 */

export interface StageTable {
  columns: string[];
  rows: string[][];
  /** How many of both there are, also those that are not here. */
  total: { columns: number; rows: number };
}

/** More rows nobody reads on a stage; of the columns a call may pick the few it shows. */
export const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLUMNS = 60;

/** One value as a cell shows it: on one line, a nested value as its JSON. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return text.replace(/\s+/g, " ").trim();
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Rows given as objects, or as lists; undefined when they are neither, or a mix. `all`: how many there
 *  are when these are only the first of them. */
export function tableOfRows(rows: readonly unknown[], columns: readonly string[] = [], all = rows.length): StageTable | undefined {
  const first = rows.slice(0, MAX_TABLE_ROWS);
  if (first.length === 0) return undefined;
  if (first.every(isRecord)) {
    const keys = new Set<string>();
    for (const row of first) for (const key of Object.keys(row)) keys.add(key);
    const kept = [...keys].slice(0, MAX_TABLE_COLUMNS);
    return { columns: kept, rows: first.map((row) => kept.map((key) => cellText(row[key]))), total: { columns: keys.size, rows: all } };
  }
  if (!first.every(Array.isArray)) return undefined;
  const lists = first as readonly unknown[][];
  const total = { columns: lists.reduce((most, row) => Math.max(most, row.length), columns.length), rows: all };
  if (total.columns === 0) return undefined;
  const kept = Array.from({ length: Math.min(total.columns, MAX_TABLE_COLUMNS) }, (_, at) => at);
  return {
    columns: columns.length > 0 ? kept.map((at) => columns[at] ?? "") : [],
    rows: lists.map((row) => kept.map((at) => cellText(row[at]))),
    total,
  };
}

/** A JSON answer: a list of records, or an object with exactly one such list in it ({ "results": […] }). */
function tableOfJson(text: string): StageTable | undefined {
  if (!/^[[{]/.test(text)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const lists = Array.isArray(parsed)
    ? [parsed]
    : isRecord(parsed) ? Object.values(parsed).filter((value): value is unknown[] => Array.isArray(value) && value.length > 0) : [];
  return lists.length === 1 && lists[0]!.every(isRecord) ? tableOfRows(lists[0]!) : undefined;
}

const markdownCells = (line: string): string[] => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "")
  .split(/(?<!\\)\|/).map((cell) => cellText(cell.replace(/\\\|/g, "|").replace(/\*\*|__|`/g, "")));

/** The line under a table's headings, cell by cell: one expression for all of it takes minutes on a long line. */
function isMarkdownRule(line: string): boolean {
  const inner = line.trim();
  return /^[|:\s-]+$/.test(inner) && inner.includes("|")
    && inner.replace(/^\|/, "").replace(/\|$/, "").split("|").every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}
const isTabRule = (line: string): boolean => /^[\t-]+$/.test(line) && line.includes("\t") && line.split("\t").every((cell) => cell.length >= 2);

/** The longest table among the text's lines: a header, a line of dashes, and the rows up to the first other line. */
function tableOfLines(text: string): StageTable | undefined {
  const lines = text.split(/\r?\n/);
  let best: StageTable | undefined;
  for (let at = 1; at < lines.length; at += 1) {
    const header = lines[at - 1]!;
    const rule = lines[at]!;
    const tabs = isTabRule(rule) && header.split("\t").length === rule.split("\t").length;
    if (!tabs && !(header.includes("|") && isMarkdownRule(rule))) continue;
    const cells = tabs ? (line: string) => line.split("\t").map(cellText) : markdownCells;
    let end = at + 1;
    while (end < lines.length && lines[end]!.includes(tabs ? "\t" : "|")) end += 1;
    const count = end - at - 1;
    if (count > (best?.total.rows ?? 0)) best = tableOfRows(lines.slice(at + 1, Math.min(end, at + 1 + MAX_TABLE_ROWS)).map(cells), cells(header), count) ?? best;
    // Its rows are read: a line of dashes among them opens no table of its own.
    at = end;
  }
  return best;
}

export function tableOfText(text: string): StageTable | undefined {
  const trimmed = text.trim();
  return tableOfJson(trimmed) ?? tableOfLines(trimmed);
}

/**
 * The asked columns in the asked order; when one of them is not there, the others follow them. A call
 * that names a heading the table does not have worded them itself ("Absender" for "Sender"): the few
 * that match by chance were no choice, and of six mails only their numbers stood there.
 */
export function withColumns(table: StageTable, asked: readonly string[]): StageTable {
  const known = table.columns.map((column) => column.trim().toLowerCase());
  const named = [...new Set(asked.map((column) => known.indexOf(column.trim().toLowerCase())))];
  if (named.length === 0) return table;
  const there = named.filter((index) => index >= 0);
  const all = there.length < named.length;
  const at = all ? [...new Set([...there, ...known.keys()])] : there;
  return {
    columns: at.map((index) => table.columns[index]!),
    rows: table.rows.map((row) => at.map((index) => row[index] ?? "")),
    total: { columns: all ? table.total.columns : at.length, rows: table.total.rows },
  };
}
