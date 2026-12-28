/**
 * A table read out of a tool's result, so that a stage (agent/stage.ts) shows what the tool returned
 * and not what a model copied from it. Tools answer in text: a JSON list, a Markdown table, or the
 * tab-separated rows of sql_query. Anything else is no table.
 */

export interface StageTable {
  columns: string[];
  rows: string[][];
}

/** One value as a cell shows it: on one line, a nested value as its JSON. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return text.replace(/\s+/g, " ").trim();
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Rows given as objects, or as lists; undefined when they are neither, or a mix. */
export function tableOfRows(rows: readonly unknown[], columns: readonly string[] = []): StageTable | undefined {
  if (rows.length === 0) return undefined;
  if (rows.every(isRecord)) {
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    return { columns: keys, rows: rows.map((row) => keys.map((key) => cellText(row[key]))) };
  }
  if (!rows.every(Array.isArray)) return undefined;
  const lists = rows as readonly unknown[][];
  const width = Math.max(columns.length, ...lists.map((row) => row.length));
  if (width === 0) return undefined;
  return {
    columns: columns.length > 0 ? Array.from({ length: width }, (_, at) => columns[at] ?? "") : [],
    rows: lists.map((row) => Array.from({ length: width }, (_, at) => cellText(row[at]))),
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

const MARKDOWN_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const TAB_RULE = /^-{2,}(\t-{2,})+$/;

/** The longest table among the text's lines: a header, a line of dashes, and the rows up to the first other line. */
function tableOfLines(text: string): StageTable | undefined {
  const lines = text.split(/\r?\n/);
  let best: StageTable | undefined;
  for (let at = 1; at < lines.length; at += 1) {
    const header = lines[at - 1]!;
    const rule = lines[at]!;
    const tabs = TAB_RULE.test(rule) && header.split("\t").length === rule.split("\t").length;
    const pipes = !tabs && header.includes("|") && rule.includes("|") && MARKDOWN_RULE.test(rule);
    if (!tabs && !pipes) continue;
    const cells = tabs ? (line: string) => line.split("\t").map(cellText) : markdownCells;
    const rows: string[][] = [];
    for (let next = at + 1; next < lines.length && lines[next]!.includes(tabs ? "\t" : "|"); next += 1) rows.push(cells(lines[next]!));
    const table = rows.length > 0 ? tableOfRows(rows, cells(header)) : undefined;
    if (table && table.rows.length > (best?.rows.length ?? 0)) best = table;
  }
  return best;
}

export function tableOfText(text: string): StageTable | undefined {
  const trimmed = text.trim();
  return tableOfJson(trimmed) ?? tableOfLines(trimmed);
}

/** The asked columns in the asked order; the whole table when none of them is there. */
export function withColumns(table: StageTable, asked: readonly string[]): StageTable {
  const known = table.columns.map((column) => column.trim().toLowerCase());
  const at = [...new Set(asked.map((column) => known.indexOf(column.trim().toLowerCase())))].filter((index) => index >= 0);
  if (at.length === 0) return table;
  return { columns: at.map((index) => table.columns[index]!), rows: table.rows.map((row) => at.map((index) => row[index] ?? "")) };
}
