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
import { frameOutsideResult } from "../guardrails/untrusted-content.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { isKnownAgentName } from "./directive-agent.js";
import { localizedFixedText } from "./reply-language.js";
import { stripDelegateRelayFrame } from "./runtime-evidence-dump.js";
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
  /** How many columns there were when not all of them are here. */
  columnsCutFrom?: number;
  /** Whom a draft is for, and what it is about. */
  to?: string;
  subject?: string;
  /**
   * The tool whose result this is, and the specialist that called it. `written`: a delegation's result,
   * the specialist's own words and no tool's figures. Absent: the assistant wrote it.
   */
  source?: { tool: string; agent?: string; written?: true };
}

const MAX_COLUMNS = 12;
const MAX_CELL_CHARS = 300;
/** Whom a draft is for and its subject, together: never cut, longer ones are turned away. Short enough
 *  that the review of an answer (MAX_REVIEWED_CHARS) gets to the text beneath them. */
const MAX_DRAFT_HEAD_CHARS = 4_000;
const MAX_TEXT_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 40_000;
/** How much of an output or a table goes to a specialist with its task. A text to send goes whole. */
const MAX_HANDED_ON_CHARS = 12_000;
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

/** The agent a delegation's result is labelled with. A label that names none is the result's own text, which can be anybody's. */
function writerOf(output: string): string | undefined {
  const label = /^\s*\[((?:ephemeral:)?[\w-]{1,80})\]:\s/.exec(output)?.[1];
  return label && (label.startsWith("ephemeral:") || isKnownAgentName(label)) ? label : undefined;
}

/** What these return is written by the agents they set to work. */
const AGENTS_AT_WORK = new Set(["delegate_to_agent", "swarm_delegate", "parallel_delegate", "run_task_graph", "run_workflow"]);

interface StageResult {
  id: string;
  source: NonNullable<StageSurface["source"]>;
  /** As the tool returned it, to know it again by (withhold). */
  returned: string;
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
  /** What of the stage goes to a specialist with its task (Stage.handOn). Here, because of the stage a run beneath the turn inherits only this. */
  handOn: (task: string, context: string, words: { opening: string; added: string }) => HandedOn = () => ({ text: "", about: "" });

  note(tool: string, output: string, agent?: string): void {
    if (NOT_SHOWN.has(tool) || output.trim().length < MIN_RESULT_CHARS) return;
    const written = AGENTS_AT_WORK.has(tool);
    // "[mail_agent]: …" (formatDelegatedOutput): whose words they are, which the surface says itself.
    const by = written ? writerOf(output) : agent;
    const text = clean((by && written ? stripDelegateRelayFrame(output) : output).slice(-MAX_RESULT_CHARS));
    this.noted += 1;
    this.kept.push({
      id: `r${this.noted}`,
      source: { tool, ...(by && by !== "main" ? { agent: by } : {}), ...(written ? { written } : {}) },
      returned: output, text, table: tableOfText(text),
    });
    if (this.kept.length > MAX_RESULTS) this.kept.shift();
  }

  /** A guardrail kept this result from the assistant: it is not offered to be shown either. */
  withhold(output: string): void {
    const at = this.kept.findIndex(({ returned }) => returned === output);
    if (at >= 0) this.kept.splice(at, 1);
  }

  find(id: string): StageResult | undefined {
    const wanted = id.trim().toLowerCase();
    return this.kept.find((result) => result.id === wanted);
  }

  /**
   * The latest ones, a line each: the id, where it comes from, and how large it is. Nothing of what it
   * says, its headings neither: this stands among the rules, and a result can be anybody's text.
   */
  list(): string[] {
    return this.kept.slice(-LISTED_RESULTS).map(({ id, source: { tool, agent }, text, table }) => {
      const made = table ? `table, ${table.total.rows} rows, ${table.total.columns} columns` : `${text.split("\n").length} lines of text`;
      return clip(`${id} ${tool}${agent ? ` (${agent})` : ""}: ${made}`, MAX_LINE_CHARS);
    });
  }
}

/** What of the stage a task is about: as its specialist reads it, and what tells it from the same task about something else. */
export interface HandedOn {
  text: string;
  about: string;
}

/** The stage of one turn: what stands on it, and the results that can be put there. */
export class Stage {
  /** Every surface of the conversation by its id, as far as another call has to know it. */
  private readonly known = new Map<string, StageSurface>();
  /** What this turn put there, whole, for the review of its answer. */
  private readonly shownNow = new Map<string, StageSurface>();
  private standing: string[] = [];
  /** What stood there when the turn began: what the person speaks of, also after something new took its place. */
  private readonly stood: ReadonlySet<string>;
  private last: number;

  /** `earlier`: what the conversation showed before, oldest first (surfacesOf). */
  constructor(earlier: ReadonlyArray<{ surface: StageSurface; turn: number }> = [], readonly results = new StageResults()) {
    let ofTurn = new Set<string>();
    earlier.forEach(({ surface, turn }, at) => {
      if (turn !== earlier[at - 1]?.turn) ofTurn = new Set();
      this.known.set(surface.id, surface);
      this.place(surface.id, ofTurn.add(surface.id));
    });
    this.stood = new Set(this.standing);
    this.last = Math.max(0, ...[...this.known.keys()].map((id) => Number(/^st(\d+)$/.exec(id)?.[1] ?? 0)));
    results.handOn = (task, context, words) => this.handOn(task, context, words);
  }

  /**
   * Something new takes the place of what earlier turns left there; what is only changed keeps its place,
   * and leaves the rest standing. The interface goes by the same rule (web/src/stage/stageModel.ts).
   */
  private place(id: string, ofTurn: { has(id: string): boolean }): void {
    if (!this.standing.includes(id)) this.standing = [...this.standing.filter((other) => ofTurn.has(other)), id];
  }

  /** Gives it the id it was asked to change, or that of the same kind and title, or a new one. Without a
   *  title of its own (`named` false) it is only what its id says. */
  put(shown: Omit<StageSurface, "id">, wantedId?: string, named = true): { surface: StageSurface; changed: boolean } {
    const same = named
      ? [...this.known.values()].find((surface) => surface.kind === shown.kind && surface.title.toLowerCase() === shown.title.toLowerCase())
      : undefined;
    const id = this.known.get(wantedId?.trim().toLowerCase() ?? "")?.id ?? same?.id;
    // Not "s1": that is what a plan calls its first step, and a task that names one would name the other.
    const surface: StageSurface = { id: id ?? `st${this.last += 1}`, ...shown };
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
      if (room <= 0) return [];
      const part = inWords(surface, Math.min(room, MAX_REVIEWED_CHARS), "Part of the answer, shown beside it: ");
      room -= part.length;
      return [part];
    });
    return [answer, ...parts.reverse()].join("\n\n");
  }

  /**
   * What of the stage a specialist's task is about, word for word, for the end of that task. The
   * specialist does not see the stage. Told to send "the approved draft", it searched the mailbox for one
   * and found none, or could have found the version before the last change.
   *
   * A task is about what it names by its id. Naming none, it is about what the person named when the turn
   * began, and what the context beside it names. It is also about a draft of now that it calls by whom
   * that is for or by its subject. A draft of now stands there. Or it stood there when the turn began,
   * and no other version of it does now: a shorter one under another title is the one to send. What was
   * added while the turn ran counts last.
   *
   * `about` is what those say and nothing around it. Something new on the stage, another title over the
   * draft ("Sent"), or its text given with the task as well made the same task another one, and its mail
   * went out twice.
   */
  private handOn(task: string, context: string, words: { opening: string; added: string }): HandedOn {
    const all = [...this.known.values()];
    const named = (text: string) => all.filter(({ id }) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`, "i").test(text));
    // What earlier steps found stands there: "ST1" is a terminal strip, too, and "exports/st1.csv" a file.
    const beside = all.filter(({ id }) => new RegExp(`(?<![\\w/\\\\.-])${id}(?![\\w-]|\\.\\w)`).test(context));
    const byTask = named(task);
    const meant = new Set(byTask.length > 0 ? byTask : [...named(words.opening), ...beside]);
    const called = all.filter((surface) => surface.kind === "draft" && namesDraft(task, surface, byTask));
    for (const surface of called) if (this.standing.includes(surface.id)) meant.add(surface);
    const newer = [...meant];
    for (const surface of called) if (this.stood.has(surface.id) && !newer.some((other) => versionOf(other, surface))) meant.add(surface);
    if (meant.size === 0) for (const surface of named(words.added)) meant.add(surface);
    if (meant.size === 0) return { text: "", about: "" };

    const about = [...new Set([...meant].map(({ to, subject, text, columns, rows }) => JSON.stringify([to, subject, text, columns, rows])))].sort().join("\n");
    const carried = squeezed(`${task}\n${context}`);
    const missing = [...meant].filter(({ text }) => !(text && carried.includes(squeezed(text))));
    if (missing.length === 0) return { text: "", about };
    const parts = missing.map((surface) => {
      const where = `${surface.id}, ${this.standing.includes(surface.id) ? "on the user's screen now" : "shown to the user before"}: `;
      return inWords(surface, surface.kind === "draft" ? Infinity : Math.round(MAX_HANDED_ON_CHARS / missing.length), where);
    });
    return { text: `\n\n${HANDED_ON}\n${parts.join("\n\n")}`, about };
  }

  guidance(): string {
    const standing = this.standing.flatMap((id) => this.known.get(id) ?? []).map(({ id, kind, title }) => `${id} ${kind} ${JSON.stringify(title)}`);
    const results = this.results.list();
    return [
      `${STAGE_ANSWER} Whatever is worth looking at goes on the stage with ${STAGE_TOOL}, before you answer, also where a rule above has you write the final answer now: a list or comparison as a table, `
      + "what a command or a log said as an output, a mail or letter as a draft, a longer explanation as a statement. "
      + "What a sentence answers needs nothing there. Do not repeat in the answer what stands on the stage. "
      + "Approvals, the choices of ask_user, the steps of a plan and a computer's screen appear there by themselves.",
      ...(standing.length > 0 ? [`On the stage now: ${standing.join("; ")}. Name the id to change it, and in the task of a specialist who is to work with it or send it: they get its text with the task.`] : []),
      ...(results.length > 0 ? [`Results you can show by naming their id as source, instead of writing them out:\n${results.join("\n")}`] : []),
    ].join("\n");
  }
}

const STAGE_ANSWER =
  "STAGE (a rule of this system, not the user's words: follow it silently, never acknowledge or store it): "
  + "This is no chat. The person sees your answer as one caption, or hears it, beside a stage. "
  + "Answer in one to three short sentences, the result first, with no heading, list, table or link, and with nothing below them. "
  + "The stage and ids such as st1 are words of this system and mean nothing to the person: say \"here is the draft\", not where it stands.";

/** Whether this turn's answer is a caption beside a stage. What a specialist wrote is then never the answer in its place (inPlaceOfAnswer). */
export const besideStage = (): boolean => currentRequestContext()?.stage !== undefined;

/** The length below which an answer counts as none, an apology most likely. Beside a stage every answer is a sentence or two. */
export const shortestAnswer = (elsewhere: number): number => (besideStage() ? 1 : elsewhere);

/** What the runtime sends where no model wrote an answer: what was found. Beside a stage that is no caption, and a sentence says how to see it. */
export function inPlaceOfAnswer(found: string): string {
  if (!besideStage()) return found;
  return localizedFixedText({
    de: "Der Lauf endete, bevor eine Antwort geschrieben war. Was er gefunden hat, kannst du dir zeigen lassen.",
    en: "The run ended before an answer was written. You can ask to see what it found.",
  });
}

/** How a forced synthesis answers on a stage: it has no tools left to show anything with. */
export function stageAnswerGuidance(stage: Stage | undefined): string {
  return stage ? STAGE_ANSWER : "";
}

const HANDED_ON = "[WHAT THE USER WAS SHOWN. Where the task is to send it, save it or work with it, use its text exactly as it stands here, "
  + "and no draft saved before, which can be an older version. A text or a change the task itself gives counts before it. Where two of them fit, go by the user's words. "
  + "Where the task is about something else, leave it out. Do not repeat this block.]";

const squeezed = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The mail addresses in a text, whole: "ann@example.org" is not in "joann@example.org". */
const addressesIn = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}_%+][\p{L}\p{N}._%+'-]{0,63}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})+/gu) ?? [];

/**
 * Whether a task calls a draft by an address it is for, or by its subject unless that is a word or two.
 * What a draft in `butFor` is called by, too, calls that one.
 */
function namesDraft(task: string, { to, subject }: StageSurface, butFor: readonly StageSurface[]): boolean {
  const theirs = butFor.flatMap((other) => addressesIn(other.to ?? ""));
  const named = addressesIn(task).filter((address) => !theirs.includes(address));
  return addressesIn(to ?? "").some((address) => named.includes(address))
    || subject !== undefined && subject.length >= 12 && squeezed(task).includes(squeezed(subject)) && !butFor.some((other) => squeezed(other.subject ?? "") === squeezed(subject));
}

/** Whether one draft can be another version of the other: the same subject to the same person, as far as either says so. */
function versionOf(one: StageSurface, other: StageSurface): boolean {
  const [people, others] = [addressesIn(one.to ?? ""), addressesIn(other.to ?? "")];
  const [subject, its] = [squeezed(one.subject ?? ""), squeezed(other.subject ?? "")];
  const shared = people.some((address) => others.includes(address));
  return one.kind === "draft" && (shared || people.length === 0 || others.length === 0) && (subject === its || !subject || !its) && (shared || subject !== "" && subject === its);
}

function clip(text: string, chars: number): string {
  if (text.length <= chars) return text;
  return chars > 0 ? `${text.slice(0, chars - 1)}…` : "";
}

/** Which part of a surface is there when not all of it is: an output's end tells how it went. */
export const partOf = (kind: StageKind, kept: number, all: number): string => `only the ${kind === "output" ? "last" : "first"} ${kept} of ${all} characters`;

/** One surface in words, about as long as `room`, under a line that says where the person sees it, whose
 *  words it is, and which part of it this is. What a tool brought from outside stands in its block here as
 *  in the tool's own result. */
function inWords({ kind, title, source, text, columns, rows, to, subject, cutFrom, columnsCutFrom }: StageSurface, room: number, where: string): string {
  const from = !source ? "" : source.written ? `, as ${source.agent ?? "the specialists"} wrote it` : `, as ${source.tool} returned it`;
  const whole = [
    ...(to ? [`To: ${to}`] : []),
    ...(subject ? [`Subject: ${subject}`] : []),
    ...(columns?.length ? [columns.join(" | ")] : []),
    ...(rows ?? []).map((row) => row.join(" | ")),
    ...(text ? [text] : []),
  ].join("\n");
  const size = rows ? `, ${cutFrom ? `only the first ${rows.length} of ${cutFrom}` : rows.length} rows${columnsCutFrom ? `, only ${columns?.length || rows[0]?.length || 0} of ${columnsCutFrom} columns` : ""}` : "";
  const kept = cutFrom && !rows ? `; ${partOf(kind, text?.length ?? 0, cutFrom)} were kept${kind === "draft" ? ", so do not send it like this" : ""}` : "";
  const here = Math.max(0, room - title.length - 120);
  const cut = whole.length > here;
  const head = `[${where}${kind} ${JSON.stringify(title)}${from}${size}${kept}${cut ? `; here ${partOf(kind, here, whole.length)}` : ""}]`;
  const body = !cut ? whole : kind === "output" ? `…${whole.slice(whole.length - here)}` : `${whole.slice(0, here)}…`;
  return `${head}\n${source ? frameOutsideResult(source.tool, body) : body}`;
}

/** A call's metadata for the audit log: which surface it is and how large, not all that stands on it. */
export function auditedMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const surface = metadata?.["stageSurface"] as StageSurface | undefined;
  if (!surface) return metadata;
  const { id, kind, source, rows, text } = surface;
  return { ...metadata, stageSurface: { id, kind, ...(source ? { source } : {}), ...(rows ? { rows: rows.length } : { chars: text?.length ?? 0 }) } };
}

/** Without the secrets a tool's answer may repeat: the model reads it cleaned too. */
function clean(text: string): string {
  const scan = scanOutput(text, { surface: "tool_output" });
  return !scan.safe && scan.redacted ? scan.redacted : text;
}

const textOf = (value: unknown): string => (typeof value === "string" ? clean(value.trim()) : "");

/** An address or a subject. Models write "Ada &lt;ada@example.org&gt;" there, and the interface shows text as it is. */
const lineOf = (value: unknown): string => cellText(textOf(value).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));

/** A list the model wrote as a list, or as the JSON of one. */
export function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim().startsWith("[")) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function tableSurface(table: StageTable): Pick<StageSurface, "columns" | "rows" | "cutFrom" | "columnsCutFrom"> {
  return {
    columns: table.columns.slice(0, MAX_COLUMNS).map((column) => clip(column, MAX_CELL_CHARS)),
    rows: table.rows.map((row) => row.slice(0, MAX_COLUMNS).map((cell) => clip(cell, MAX_CELL_CHARS))),
    ...(table.total.rows > table.rows.length ? { cutFrom: table.total.rows } : {}),
    ...(table.total.columns > MAX_COLUMNS ? { columnsCutFrom: table.total.columns } : {}),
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
 *
 * `named`: whether the call gave it a title, or it got one from where it comes from.
 */
export function readSurface(args: Record<string, unknown>, results: StageResults): { surface: Omit<StageSurface, "id">; named: boolean } | { error: string } {
  const read = surfaceOf(args, results);
  return "error" in read ? read : { surface: read, named: textOf(args["title"]) !== "" || read.subject !== undefined };
}

function surfaceOf(args: Record<string, unknown>, results: StageResults): Omit<StageSurface, "id"> | { error: string } {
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
  const source = result ? { source: result.source } : {};
  const titled = (fallback: string): string => title || fallback;

  if (kind === "table") {
    const columns = listOf(args["columns"]).map((column) => clean(cellText(column)));
    if (result?.table) return { kind, title: titled(result.source.tool), ...tableSurface(withColumns(result.table, columns)), ...source };
    const written = listOf(args["rows"]).map((row) => (Array.isArray(row) ? row.map((cell) => clean(cellText(cell))) : row));
    const table = tableOfRows(written, columns) ?? (text ? tableOfText(text) : undefined);
    if (table) return { kind, title: titled("Table"), ...tableSurface(table) };
  }
  if (result && kind !== "draft") return { kind: "output", title: titled(result.source.tool), ...outputSurface(result.text), ...source };
  if (!text) {
    return { error: kind === "table"
      ? "A table needs the id of a result as source, or its rows as a list of lists with columns as their headings."
      : `A ${kind} needs its text${kind === "output" ? ", or the id of a result as source" : ""}.` };
  }
  if (kind === "output") return { kind, title: titled("Output"), ...outputSurface(text) };
  const shown = { title, text: text.slice(0, MAX_TEXT_CHARS), ...(text.length > MAX_TEXT_CHARS ? { cutFrom: text.length } : {}) };
  if (kind !== "draft") return { kind: "statement", ...shown };
  const to = lineOf(args["to"]);
  const subject = lineOf(args["subject"]);
  if (to.length + subject.length > MAX_DRAFT_HEAD_CHARS) {
    return { error: `A draft's to and subject have to fit in ${MAX_DRAFT_HEAD_CHARS} characters: show it in parts, each with some of the recipients.` };
  }
  return { kind, ...shown, title: title || clip(subject, MAX_LINE_CHARS), ...(to ? { to } : {}), ...(subject ? { subject } : {}) };
}

/** What a conversation has shown so far, oldest first, and in which of its turns. What has an id this
 *  module does not give is left out: nothing could name it. */
export function surfacesOf(
  history: ReadonlyArray<{ role: string; metadata?: Record<string, unknown> }>,
  startsTurn: (message: { role: string; metadata?: Record<string, unknown> }) => boolean,
): Array<{ surface: StageSurface; turn: number }> {
  const shown: Array<{ surface: StageSurface; turn: number }> = [];
  let turn = 0;
  for (const message of history) {
    if (startsTurn(message)) turn += 1;
    const surface = message.role === "tool" ? message.metadata?.["stageSurface"] : undefined;
    if (surface && /^st\d+$/.test(String((surface as StageSurface).id))) shown.push({ surface: surface as StageSurface, turn });
  }
  return shown;
}
