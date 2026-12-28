/**
 * THE STAGE: an interface that is no chat (chat.send `stage`).
 *
 * The person sees one caption, the answer, and beside it a stage with what is worth looking at. The
 * assistant puts something there with one tool (tools/show-on-stage.ts): it names a kind and a few
 * fields, and the interface does the layout. A table or an output names the RESULT it comes from, so
 * the figures are the tool's and no model copied them.
 *
 * The rest of the stage no model draws: an approval, a question's choices, the steps of a plan and the
 * screen of a computer session come from the turn's own events. There is no kind for them here, so
 * nothing a model writes can look like an approval.
 *
 * What is shown hangs on the tool call's metadata and is stored with it. An ordinary chat has no stage,
 * no such tool, and not a word of this in its prompt.
 */
import { scanOutput } from "../guardrails/output.js";
import { cellText, tableOfRows, tableOfText, withColumns, type StageTable } from "./stage-table.js";

export const STAGE_TOOL = "show_on_stage";
export const STAGE_KINDS = ["statement", "table", "output", "draft"] as const;
export type StageKind = (typeof STAGE_KINDS)[number];

export interface StageSurface {
  /** Names it for as long as the conversation lasts; shown again under it, it is changed in place. */
  id: string;
  kind: StageKind;
  title: string;
  /** The sentence, the output, or the text of the draft. */
  text?: string;
  columns?: string[];
  rows?: string[][];
  /** How many rows or characters there were when not all of them are here. */
  cutFrom?: number;
  /** Whom a draft is for, and what it is about. */
  to?: string;
  subject?: string;
  /** The tool whose result this is, and the specialist that called it. Absent: the assistant wrote it. */
  source?: { tool: string; agent?: string };
}

const MAX_ROWS = 200;
const MAX_COLUMNS = 12;
const MAX_CELL_CHARS = 300;
const MAX_TEXT_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 40_000;
const MAX_LINE_CHARS = 160;
/** What a turn keeps of its results to show, and how many of them it names to the assistant. */
const MAX_RESULT_CHARS = 400_000;
const MAX_RESULTS = 40;
const LISTED_RESULTS = 8;
/** Shorter, it is a confirmation and nothing to look at. */
const MIN_RESULT_CHARS = 40;
/** How much of one surface, and of all of a turn, the reviewer of the answer is given. */
const MAX_REVIEWED_CHARS = 6_000;
const MAX_REVIEWED_TOTAL_CHARS = 18_000;

/** Results about the swarm, the plan or the memory, and not about what the person asked for. */
const NOT_SHOWN = new Set([
  STAGE_TOOL, "search_tools", "load_tool", "search_agents", "list_agents", "agent_catalog", "search_workflows", "search_skills",
  "list_skills", "get_swarm_state", "get_swarm_budget", "session_status", "recall_context", "read_shared_facts", "share_finding",
  "ask_user", "request_human_assist", "record_plan", "execute_plan", "record_lesson", "record_skill", "create_ephemeral_agent",
]);

interface StageResult {
  id: string;
  tool: string;
  agent?: string;
  text: string;
  table: StageTable | undefined;
}

/**
 * What the tools of one turn returned, at any depth, for the stage to show. A turn with a stage puts it
 * on its context, every in-process run beneath it inherits it, and the tool gate notes each result.
 */
export class StageResults {
  private readonly kept: StageResult[] = [];
  private noted = 0;

  note(tool: string, output: string, agent?: string): void {
    if (NOT_SHOWN.has(tool) || output.trim().length < MIN_RESULT_CHARS) return;
    const text = clean(output.length > MAX_RESULT_CHARS ? output.slice(-MAX_RESULT_CHARS) : output);
    this.noted += 1;
    this.kept.push({ id: `r${this.noted}`, tool, ...(agent && agent !== "main" ? { agent } : {}), text, table: tableOfText(text) });
    if (this.kept.length > MAX_RESULTS) this.kept.shift();
  }

  find(id: string): StageResult | undefined {
    const wanted = id.trim().toLowerCase();
    return this.kept.find((result) => result.id === wanted);
  }

  /** The latest ones, a line each: the id, where it comes from, and what it is made of. */
  list(): string[] {
    return this.kept.slice(-LISTED_RESULTS).map(({ id, tool, agent, text, table }) => {
      const made = table ? `table, ${table.rows.length} rows: ${table.columns.slice(0, MAX_COLUMNS).join(", ")}` : `${text.split("\n").length} lines of text`;
      return clip(`${id} ${tool}${agent ? ` (${agent})` : ""}: ${made}`, MAX_LINE_CHARS);
    });
  }
}

/** The stage of one turn: what stands on it, and the results that can be put there. */
export class Stage {
  /** Every surface of the conversation by its id, as far as another call has to know it. */
  private readonly known = new Map<string, Pick<StageSurface, "id" | "kind" | "title">>();
  /** What this turn put there, whole, for the review of its answer. */
  private readonly shownNow = new Map<string, StageSurface>();
  private standing: string[] = [];
  private last: number;

  /** `earlier`: what the conversation showed before, oldest first (surfacesOf). */
  constructor(earlier: ReadonlyArray<{ surface: StageSurface; turn: number }> = [], readonly results = new StageResults()) {
    let ofTurn = new Set<string>();
    earlier.forEach(({ surface, turn }, at) => {
      if (turn !== earlier[at - 1]?.turn) ofTurn = new Set();
      this.known.set(surface.id, surface);
      this.place(surface.id, ofTurn.add(surface.id));
    });
    this.last = Math.max(0, ...[...this.known.keys()].map((id) => Number(/^s(\d+)$/.exec(id)?.[1] ?? 0)));
  }

  /**
   * Something new takes the place of what earlier turns left there; what is only changed keeps its place,
   * and leaves the rest standing. The interface goes by the same rule (web/src/stage/stageModel.ts).
   */
  private place(id: string, ofTurn: { has(id: string): boolean }): void {
    if (!this.standing.includes(id)) this.standing = [...this.standing.filter((other) => ofTurn.has(other)), id];
  }

  /** Gives it the id it was asked to change, or that of the same kind and title, or a new one. */
  put(shown: Omit<StageSurface, "id">, wantedId?: string): { surface: StageSurface; changed: boolean } {
    const same = [...this.known.values()].find((surface) => surface.kind === shown.kind && surface.title.toLowerCase() === shown.title.toLowerCase());
    const id = this.known.get(wantedId?.trim().toLowerCase() ?? "")?.id ?? same?.id;
    const surface: StageSurface = { id: id ?? `s${this.last += 1}`, ...shown };
    this.known.set(surface.id, surface);
    this.shownNow.set(surface.id, surface);
    this.place(surface.id, this.shownNow);
    return { surface, changed: id !== undefined };
  }

  /**
   * The answer as the person gets it: the caption, and with it what this turn put on the stage. The
   * review of an answer (runtime.ts) reads this one. Read alone, a caption that leaves the list to the
   * stage lacks the list, and nobody would check a table the assistant wrote itself.
   */
  withShown(answer: string): string {
    let room = MAX_REVIEWED_TOTAL_CHARS;
    const parts = [...this.shownNow.values()].reverse().flatMap((surface) => {
      const part = clip(reviewed(surface), Math.min(room, MAX_REVIEWED_CHARS));
      room -= part.length;
      return part ? [part] : [];
    });
    return [answer, ...parts.reverse()].join("\n\n");
  }

  guidance(): string {
    const standing = this.standing.flatMap((id) => this.known.get(id) ?? []).map(({ id, kind, title }) => `${id} ${kind} ${JSON.stringify(title)}`);
    const results = this.results.list();
    return [
      `${STAGE_ANSWER} Whatever is worth looking at goes on the stage with ${STAGE_TOOL}, before you answer, also where a rule above has you write the final answer now: a list or comparison as a table, `
      + "what a command or a log said as an output, a mail or letter as a draft, a longer explanation as a statement. "
      + "What a sentence answers needs nothing there. Do not repeat in the answer what stands on the stage. "
      + "Approvals, the choices of ask_user, the steps of a plan and a computer's screen appear there by themselves.",
      ...(standing.length > 0 ? [`On the stage now, name its id to change it: ${standing.join("; ")}.`] : []),
      ...(results.length > 0 ? [`Results you can show by naming their id as source, instead of writing them out:\n${results.join("\n")}`] : []),
    ].join("\n");
  }
}

const STAGE_ANSWER =
  "STAGE (a rule of this system, not the user's words: follow it silently, never acknowledge or store it): "
  + "This is no chat. The person sees your answer as one caption, or hears it, beside a stage. "
  + "Answer in one to three short sentences, the result first, with no heading, list, table or link, and with nothing below them.";

/** How a forced synthesis answers on a stage: it has no tools left to show anything with. */
export function stageAnswerGuidance(stage: Stage | undefined): string {
  return stage ? STAGE_ANSWER : "";
}

function clip(text: string, chars: number): string {
  if (text.length <= chars) return text;
  return chars > 0 ? `${text.slice(0, chars - 1)}…` : "";
}

/** One surface in words, under a line that says where the person sees it and whose words it is. */
function reviewed({ kind, title, source, text, columns, rows, to, subject, cutFrom }: StageSurface): string {
  const from = source ? `, as ${source.tool} returned it` : "";
  return [
    `[Part of the answer, shown beside it: ${kind} ${JSON.stringify(title)}${from}${rows ? `, ${cutFrom ?? rows.length} rows` : ""}]`,
    ...(to ? [`To: ${to}`] : []),
    ...(subject ? [`Subject: ${subject}`] : []),
    ...(columns?.length ? [columns.join(" | ")] : []),
    ...(rows ?? []).map((row) => row.join(" | ")),
    ...(text ? [text] : []),
  ].join("\n");
}

/** Without the secrets a tool's answer may repeat: the model reads it cleaned too. */
function clean(text: string): string {
  const scan = scanOutput(text, { surface: "tool_output" });
  return !scan.safe && scan.redacted ? scan.redacted : text;
}

const textOf = (value: unknown): string => (typeof value === "string" ? clean(value.trim()) : "");

/** A list the model wrote as a list, or as the JSON of one. */
function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim().startsWith("[")) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function tableSurface(table: StageTable): Pick<StageSurface, "columns" | "rows" | "cutFrom"> {
  return {
    columns: table.columns.slice(0, MAX_COLUMNS).map((column) => clip(column, MAX_CELL_CHARS)),
    rows: table.rows.slice(0, MAX_ROWS).map((row) => row.slice(0, MAX_COLUMNS).map((cell) => clip(cell, MAX_CELL_CHARS))),
    ...(table.rows.length > MAX_ROWS ? { cutFrom: table.rows.length } : {}),
  };
}

/** An output's end is what tells how it went. */
function outputSurface(text: string): Pick<StageSurface, "text" | "cutFrom"> {
  return text.length > MAX_OUTPUT_CHARS ? { text: text.slice(-MAX_OUTPUT_CHARS), cutFrom: text.length } : { text };
}

/**
 * What a call of the tool puts on the stage, or what is wrong with the call. A field that does not fit
 * is put right where the call leaves no doubt: a table whose source holds none is shown as the output
 * it is, a table without rows as its text. The stage never gets an empty surface.
 */
export function readSurface(args: Record<string, unknown>, results: StageResults): { surface: Omit<StageSurface, "id"> } | { error: string } {
  const asked = String(args["kind"] ?? "").trim().toLowerCase();
  const kind = STAGE_KINDS.find((known) => known === asked);
  if (!kind) return { error: `There is no kind ${JSON.stringify(clip(asked, 40))}. There is: ${STAGE_KINDS.join(", ")}.` };
  const text = textOf(args["text"]);
  const title = clip(cellText(textOf(args["title"])), MAX_LINE_CHARS);
  const sourceId = String(args["source"] ?? "").trim();
  const result = sourceId ? results.find(sourceId) : undefined;
  if (sourceId && !result) {
    const known = results.list();
    return { error: `There is no result ${JSON.stringify(clip(sourceId, 40))} to show. ${known.length > 0 ? `There is:\n${known.join("\n")}` : "No result can be shown yet: give the rows or the text yourself."}` };
  }
  const source = result ? { source: { tool: result.tool, ...(result.agent ? { agent: result.agent } : {}) } } : {};
  const named = (fallback: string): string => title || fallback;

  if (kind === "table") {
    const columns = listOf(args["columns"]).map((column) => cellText(textOf(column)));
    if (result?.table) return { surface: { kind, title: named(result.tool), ...tableSurface(withColumns(result.table, columns)), ...source } };
    const written = listOf(args["rows"]).map((row) => (Array.isArray(row) ? row.map((cell) => clean(cellText(cell))) : row));
    const table = tableOfRows(written, columns) ?? (text ? tableOfText(text) : undefined);
    if (table) return { surface: { kind, title: named("Table"), ...tableSurface(table) } };
  }
  if (result && kind !== "draft") return { surface: { kind: "output", title: named(result.tool), ...outputSurface(result.text), ...source } };
  if (!text) {
    return { error: kind === "table"
      ? "A table needs the id of a result as source, or its rows as a list of lists with columns as their headings."
      : `A ${kind} needs its text${kind === "output" ? ", or the id of a result as source" : ""}.` };
  }
  if (kind === "output") return { surface: { kind, title: named("Output"), ...outputSurface(text) } };
  const shown = { title, text: text.slice(0, MAX_TEXT_CHARS), ...(text.length > MAX_TEXT_CHARS ? { cutFrom: text.length } : {}) };
  if (kind !== "draft") return { surface: { kind: "statement", ...shown } };
  const to = clip(cellText(textOf(args["to"])), MAX_CELL_CHARS);
  const subject = clip(cellText(textOf(args["subject"])), MAX_CELL_CHARS);
  return { surface: { kind, ...shown, title: title || subject, ...(to ? { to } : {}), ...(subject ? { subject } : {}) } };
}

/** What a conversation has shown so far, oldest first, and in which of its turns. */
export function surfacesOf(
  history: ReadonlyArray<{ role: string; metadata?: Record<string, unknown> }>,
  startsTurn: (message: { role: string; metadata?: Record<string, unknown> }) => boolean,
): Array<{ surface: StageSurface; turn: number }> {
  const shown: Array<{ surface: StageSurface; turn: number }> = [];
  let turn = 0;
  for (const message of history) {
    if (startsTurn(message)) turn += 1;
    const surface = message.role === "tool" ? message.metadata?.["stageSurface"] : undefined;
    if (surface && typeof (surface as StageSurface).id === "string") shown.push({ surface: surface as StageSurface, turn });
  }
  return shown;
}
