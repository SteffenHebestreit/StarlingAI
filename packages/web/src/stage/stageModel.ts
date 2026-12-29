/**
 * What the page at /stage shows, read out of the conversation: the caption (the answer's opening), and
 * the surfaces the assistant put on the stage with show_on_stage (core agent/stage.ts). A surface is in
 * the metadata of its call, live and in a reloaded transcript alike, so there is nothing else to keep.
 *
 * Everything in a surface is text from outside. It is drawn as text, never as HTML or Markdown.
 *
 * Free of Vue and of the store, so the rules can be tested on their own.
 */
import { spokenOpening } from "../speech/speechText";
import { displayStatus, isQuietStep, stepDurationMs, stepHint, stepOutcome, stepTitle, type StepDisplayStatus, type TurnStep } from "../composables/turnSteps";
import type { TurnLanguage } from "../composables/turnText";

export const STAGE_TOOL = "show_on_stage";
const KINDS = ["statement", "table", "output", "draft"] as const;

export interface StageSurface {
  id: string;
  /** `answer`: a long answer of a turn that showed nothing, which the page puts here itself. */
  kind: (typeof KINDS)[number] | "answer";
  title: string;
  text?: string;
  columns?: string[];
  rows?: string[][];
  /** How many rows or characters there were when not all of them are here. */
  cutFrom?: number;
  /** How many columns there were when not all of them are here. */
  columnsCutFrom?: number;
  to?: string;
  subject?: string;
  /** The tool whose result this is, unchanged. `written`: a specialist's own words. Absent: the assistant wrote it. */
  source?: { tool: string; agent?: string; written?: true };
}

/** A surface and when it was last shown or changed. */
export interface ShownSurface extends StageSurface {
  at: Date;
}

/** The minimum of a chat message this needs (stores/gateway.ts ChatMessage). */
export interface StageMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: Date;
  toolCalls?: Array<{ name: string; metadata?: Record<string, unknown> }>;
  midTurn?: boolean;
  steer?: unknown;
  progress?: boolean;
  continued?: boolean;
  blocked?: boolean;
}

export interface StageScene {
  /** Every surface of the conversation as it is now, the one shown last at the end. */
  shown: ShownSurface[];
  /** The ids of those on the stage. */
  standing: string[];
  /** Those among them that the last turn showed or changed. */
  fresh: string[];
  /** What the assistant said last; empty while a turn has said nothing yet. */
  caption: string;
  /** The answer holds more than the caption, and nothing on the stage says it. */
  more: boolean;
  /** What the person asked last. */
  asked: string;
}

const LIVE = "streaming";

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const cells = (value: unknown): string[] => (Array.isArray(value) ? value.map((cell) => str(cell) ?? "") : []);

/** The surface in a call's metadata, or null for anything this page cannot draw. */
export function readSurface(value: unknown): StageSurface | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  // As the stage numbers them (core agent/stage.ts). It goes into the person's own words, with a click on a draft.
  const id = /^st\d+$/.exec(str(data["id"]) ?? "")?.[0];
  const kind = KINDS.find((known) => known === data["kind"]);
  if (!id || !kind) return null;
  const text = str(data["text"]);
  const rows = Array.isArray(data["rows"]) ? data["rows"].map(cells) : undefined;
  if (kind === "table" ? !rows : text === undefined) return null;
  const source = data["source"] as Record<string, unknown> | undefined;
  const tool = str(source?.["tool"]);
  const agent = str(source?.["agent"]);
  const cutFrom = data["cutFrom"];
  const columnsCutFrom = data["columnsCutFrom"];
  const to = str(data["to"]);
  const subject = str(data["subject"]);
  return {
    id, kind, title: str(data["title"]) ?? "",
    ...(text !== undefined ? { text } : {}),
    ...(rows ? { rows, columns: cells(data["columns"]) } : {}),
    ...(typeof cutFrom === "number" ? { cutFrom } : {}),
    ...(typeof columnsCutFrom === "number" ? { columnsCutFrom } : {}),
    ...(to ? { to } : {}),
    ...(subject ? { subject } : {}),
    ...(tool ? { source: { tool, ...(agent ? { agent } : {}), ...(source?.["written"] === true ? { written: true as const } : {}) } } : {}),
  };
}

/** What was asked, as the heading over its answer. */
function headline(asked: string): string {
  const line = asked.trim().split("\n")[0]!.trim();
  return line.length <= 80 ? line : `${line.slice(0, 80).replace(/\s+\S*$/, "")} …`;
}

/** What a call put on the stage: its own surface, or those the steps of the plan it ran did (core tools/plan-executor.ts). */
function shownBy({ name, metadata }: { name: string; metadata?: Record<string, unknown> }): unknown[] {
  if (name === STAGE_TOOL) return [metadata?.["stageSurface"]];
  const ofSteps = name === "record_plan" || name === "execute_plan" ? metadata?.["stageSurfaces"] : undefined;
  return Array.isArray(ofSteps) ? ofSteps : [];
}

const opensTurn = (message: StageMessage): boolean => message.role === "user" && !message.midTurn && !message.steer;

/** The conversation as the stage shows it. `live`: what the running turn has written of its answer so far. */
export function stageScene(messages: readonly StageMessage[], live = ""): StageScene {
  const shown = new Map<string, ShownSurface>();
  let standing: string[] = [];
  let ofTurn = new Set<string>();
  let caption = "";
  let more = false;
  let asked = "";
  const show = (surface: StageSurface, at: Date): void => {
    // The one shown last is the last of the map.
    shown.delete(surface.id);
    shown.set(surface.id, { ...surface, at });
    ofTurn.add(surface.id);
    // Something new takes the place of what earlier turns left there; what is only changed keeps its
    // place. The assistant is told what stands there by the same rule (core agent/stage.ts Stage.place).
    if (!standing.includes(surface.id)) standing = [...standing.filter((other) => ofTurn.has(other)), surface.id];
  };

  for (const message of messages) {
    if (opensTurn(message)) {
      ofTurn = new Set();
      asked = message.content;
      caption = "";
      more = false;
      continue;
    }
    if (message.role !== "assistant" || message.progress) continue;
    for (const call of message.toolCalls ?? []) {
      for (const shown of shownBy(call)) {
        const surface = readSurface(shown);
        if (surface) show(surface, message.timestamp);
      }
    }
    const said = message.id === LIVE ? live : message.content;
    if (!said.trim()) continue;
    const opening = spokenOpening(said, { notes: true });
    caption = opening.text;
    more = opening.rest;
    // Still being written, or the turn went on after it: whether it stays this long is not known yet.
    if (!more || message.id === LIVE || message.continued || message.blocked || ofTurn.size > 0) continue;
    show({ id: `answer:${message.id}`, kind: "answer", title: headline(asked), text: said }, message.timestamp);
    more = false;
  }
  return { shown: [...shown.values()], standing, fresh: [...ofTurn], caption, more, asked };
}

/** What stands large, what beside it, and what is only in the strip below. */
export function arrange(scene: Pick<StageScene, "shown" | "standing">, focus: string | null, beside = 2): { main: ShownSurface | null; sides: ShownSurface[] } {
  const standing = scene.shown.filter(({ id }) => scene.standing.includes(id)).reverse();
  const main = scene.shown.find(({ id }) => id === focus) ?? standing[0] ?? null;
  // An earlier one is looked at alone: beside it, what stands now would read as belonging to it.
  if (!main || !scene.standing.includes(main.id)) return { main, sides: [] };
  return { main, sides: standing.filter(({ id }) => id !== main.id).slice(0, beside) };
}

const NUMBER = /^[-+−]?(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d+)?(?:\s?(?:%|€|\$|£|[kKMGT]i?B))?$/;

/** Which columns hold nothing but figures: those stand to the right, so that they can be compared. */
export function figureColumns(rows: readonly (readonly string[])[]): boolean[] {
  return (rows[0] ?? []).map((_, column) => {
    const filled = rows.map((row) => row[column] ?? "").filter(Boolean);
    return filled.length > 0 && filled.every((cell) => NUMBER.test(cell));
  });
}

export interface WorkItem {
  id: string;
  title: string;
  status: StepDisplayStatus | "waiting";
  note?: string;
  durationMs?: number;
}

/** A task of the running turn as the swarm records it, kept structural. */
interface SourceTask {
  id: string;
  title: string;
  status: string;
  attempts?: Array<{ startedAt?: string; finishedAt?: string }>;
}

const TASK_STATUS: Record<string, WorkItem["status"]> = {
  running: "running", completed: "done", partial: "done", failed: "failed", blocked: "failed",
};
/** More are not read at a glance: the last of them say where the work is. */
const MAX_WORK_ITEMS = 9;

/**
 * What the running turn does, a line each: the tasks of its plan where it has several, else the calls
 * its assistant makes. Its own bookkeeping, putting something on the stage, and a question, which
 * stands there itself, are left out.
 */
export function workBoard(steps: readonly TurnStep[], tasks: readonly SourceTask[], now: number, lang: TurnLanguage): WorkItem[] {
  const items = tasks.length > 1
    ? tasks.map(({ id, title, status, attempts }): WorkItem => {
      const last = attempts?.at(-1);
      const from = Date.parse(last?.startedAt ?? "");
      const to = last?.finishedAt ? Date.parse(last.finishedAt) : now;
      return { id, title, status: TASK_STATUS[status] ?? "waiting", ...(Number.isFinite(from) && to >= from ? { durationMs: to - from } : {}) };
    })
    : steps.filter((step) => step.kind === "tool" && step.depth === 0 && step.name !== STAGE_TOOL && step.name !== "ask_user" && !isQuietStep(step)).map((step): WorkItem => {
      const note = step.status === "running" ? step.progress ?? stepHint(step, now, lang) : stepOutcome(step, lang);
      const durationMs = stepDurationMs(step, now);
      return { id: step.id, title: stepTitle(step, lang), status: displayStatus(step), ...(note ? { note } : {}), ...(durationMs !== undefined ? { durationMs } : {}) };
    });
  return items.slice(-MAX_WORK_ITEMS);
}

/** What the figure does, in the orb's words (components/AvatarCanvas.vue `ai-state`). */
export function figureState(now: { asks: boolean; hears: boolean; speaks: boolean; works: boolean; writes: boolean }): string {
  if (now.asks) return "waiting";
  if (now.speaks) return "speaking";
  if (now.hears) return "listening";
  if (now.writes) return "output";
  return now.works ? "activity" : "default";
}
