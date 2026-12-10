/**
 * Steering checkpoints: a fan-out pauses its wait for a message the person typed into the turn.
 *
 * execute_plan, parallel_delegate and run_task_graph wait inside one tool call until every
 * specialist they started has returned. A message typed meanwhile reached the caller that planned
 * the work only when the slowest of them was done: nobody could drop a step the message made
 * pointless, add the one it asked for, or end a run that was now off course. They ran to the end,
 * and the caller planned again over their results.
 *
 * Here the wait races the message. When one arrives the tool returns at once with what has
 * finished and what is still running, and the running work goes ON: nothing is lost by pausing.
 * The caller reads the message at its next step and decides. It can call again to collect, wrap a
 * run up early while keeping what it has (`stop`: the run's windDownSignal), cancel a run and
 * discard its result (`drop`: the run's abort signal), send a run a note on what changes for it
 * (`tell`: the run's callerNotes), add plan steps that start at once beside the running ones
 * (execute_plan `add`), or re-record the plan, which keeps the results and the runs of the steps it
 * leaves unchanged (tools/turn-plan-tool.ts).
 *
 * THE CALLER IS THE ONLY READER. The pieces of such a fan-out do not read the user's message
 * themselves (fanOutRunOptions): what reaches a running piece is the caller's note, about that
 * piece. The message used to be folded into every running specialist as well (agent/sub-agent.ts
 * foldNewSteeringIntoRun), each told to apply it to its own task only. Over two lab measurements
 * (2026-12-09) the runs that had it folded in wrote another step's work in 25 of 32 cases, and
 * those that had not in 1 of 10: "drop X, write Y instead" is an instruction, and a run that reads
 * it writes Y, whatever it is told about whose work Y is.
 *
 * The running work is held here between the two calls, by the caller's session and tool. Nothing
 * runs on unheld: what a caller never collects is cancelled when its run ends, or with the turn.
 *
 * A dropped run also takes back what it wrote to the shared channel (swarm/run-writes.ts): each
 * member runs as its own writer, so the findings and partial results of work the person no longer
 * wants do not reach the agents that run next, the answer, or its QA. The files it wrote to the
 * workspace stay, and the report on it names them (droppedFilesClause).
 */
import { randomUUID } from "node:crypto";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { discardRunWrites } from "../swarm/memory.js";
import { filesWrittenBy, runAsWriter } from "../swarm/run-writes.js";
import type { ToolContext, ToolResult } from "../tools/registry.js";
import { FAN_OUT_NOTE_UNREAD_LEAD, FAN_OUT_NOT_TOLD_LEAD, FAN_OUT_TOLD_LEAD } from "./runtime-evidence-dump.js";
import { rootSessionOf } from "./session-ids.js";
import { turnSteeringManager } from "./turn-steering.js";

const log = childLogger("agent:steering-checkpoint");

/** Messages remembered per caller as already paused for (announced), the oldest going first. */
const MAX_ANNOUNCED_PER_CALLER = 64;
/** Callers remembered at once; the oldest goes first. */
const MAX_CALLERS = 1_000;

/** The fan-out tools that pause. */
export type CheckpointTool = "execute_plan" | "parallel_delegate" | "run_task_graph";

/** The lead of every pause report: the model reads the message right after it. */
export const STEERING_PAUSE_LEAD = "PAUSED FOR THE USER'S MESSAGE — it follows this result. Nothing was stopped:";

export function steeringCheckpointsEnabled(): boolean {
  const orchestration = getConfig().orchestration;
  return (orchestration?.midTurnSteering ?? true) && (orchestration?.steeringCheckpoints ?? true);
}

/**
 * The steering messages each caller has already paused for, by its session id. Each message
 * pauses a caller once at most. A caller that drains nothing (a nested turn, say) would otherwise
 * read the same message as unread at every call, and pause on it for good.
 */
const announced = new Map<string, Set<string>>();

function announcedFor(owner: string): Set<string> {
  let ids = announced.get(owner);
  if (!ids) {
    ids = new Set();
    announced.set(owner, ids);
    if (announced.size > MAX_CALLERS) {
      const oldest = announced.keys().next().value;
      if (oldest !== undefined) announced.delete(oldest);
    }
  }
  return ids;
}

/** Waits for a steering message the caller has not read. */
export interface SteeringWatch {
  /** Resolves when one arrives; never rejects. */
  readonly arrived: Promise<void>;
  hasArrived(): boolean;
  dispose(): void;
}

/**
 * Watch for a message the caller has not read, or null when this call does not pause: the
 * feature is off, no turn is running, or the call runs as a member of a fan-out that pauses
 * itself (ToolContext._steeringCheckpointOwned). One already waiting counts at once: the caller
 * planned this call without it.
 */
export function watchSteering(ctx: Pick<ToolContext, "sessionId" | "steeringSeenIds" | "_steeringCheckpointOwned">): SteeringWatch | null {
  if (!steeringCheckpointsEnabled() || ctx._steeringCheckpointOwned) return null;
  if (!turnSteeringManager.isTurnActive(ctx.sessionId)) return null;
  const owner = ctx.sessionId;
  const unread = (): boolean => {
    const entries = turnSteeringManager.turnLogOf(owner);
    if (entries.length === 0) return false;
    const seen = ctx.steeringSeenIds?.() ?? new Set(entries.filter((message) => message.taken).map((message) => message.id));
    const pausedFor = announced.get(owner);
    return entries.some((message) => !seen.has(message.id) && !pausedFor?.has(message.id));
  };
  let fired = false;
  let resolve!: () => void;
  const arrived = new Promise<void>((done) => { resolve = done; });
  const fire = (): void => {
    if (fired) return;
    fired = true;
    resolve();
  };
  const off = turnSteeringManager.onEnqueued(owner, fire);
  if (unread()) fire();
  return { arrived, hasArrived: () => fired, dispose: off };
}

/** Record that the caller paused for every message of the turn so far (see `announced`). */
export function markSteeringAnnounced(ctx: Pick<ToolContext, "sessionId">): void {
  const ids = announcedFor(ctx.sessionId);
  for (const message of turnSteeringManager.turnLogOf(ctx.sessionId)) ids.add(message.id);
  while (ids.size > MAX_ANNOUNCED_PER_CALLER) {
    const oldest = ids.values().next().value;
    if (oldest === undefined) break;
    ids.delete(oldest);
  }
}

export const STEERED: unique symbol = Symbol("steered");

/** `work`'s value, or STEERED when a message arrives first. Without a watch, just `work`. */
export async function untilSettledOrSteered<T>(work: Promise<T>, watch: SteeringWatch | null): Promise<T | typeof STEERED> {
  if (!watch) return work;
  if (watch.hasArrived()) return STEERED;
  return Promise.race([work, watch.arrived.then((): typeof STEERED => STEERED)]);
}

/** Opens the note a fan-out's caller sends to one running piece (the resuming call's `tell`). */
export const CALLER_NOTE_PREFIX = "[NOTE FROM WHOEVER GAVE YOU THIS TASK — sent while you work]";

/** The notes a fan-out's caller has sent to one piece (CheckpointMember.tell), for the runs doing its work. */
export interface CallerNotes {
  /** The notes from position `from` on, oldest first: a run reads on from where it left off. */
  since(from: number): readonly string[];
}

/** One piece of work a fan-out started: a plan step, a parallel task, a graph node. */
export interface CheckpointMember<T> {
  readonly id: string;
  readonly label: string;
  /** The run's writer token: what it wrote to the shared channel is recorded under it. */
  readonly token: string;
  readonly startedAt: number;
  readonly promise: Promise<T>;
  /** True once `promise` has settled. */
  settled: boolean;
  /** How the caller ended it, if it did. */
  ending?: "stop" | "drop";
  /** Wrap up: the run ends after its current step and hands back what it has. */
  stop(): void;
  /** Cancel: the run is aborted, and its result and what it shared are discarded. */
  drop(): void;
  /**
   * Send the run a note on what changes for it: it reads the note at its next step and carries on.
   * False when the run has ended or is being ended, and the note went nowhere.
   */
  tell(note: string): boolean;
  /** How many of the caller's notes no run of this piece has read. Once it has settled: never read. */
  unreadNotes(): number;
}

/**
 * What a run started from `ctx` takes from a fan-out that pauses for the user's message, for every
 * way a piece runs (a delegated specialist, an ephemeral agent and its architect):
 * - windDownSignal: the caller's request to wrap up (`stop`).
 * - callerDecidesOnSteering: the caller reads the message and decides what it changes, so the run
 *   does not read it, and neither do the runs it starts (agent/sub-agent.ts). A running piece that
 *   read it took on the work the message asked for while its caller planned the same work again:
 *   in the lab both wrote the replacement text, and the dropped piece wrote it first.
 * - callerNotes: what the caller tells this piece instead (`tell`).
 */
export function fanOutRunOptions(
  ctx: Pick<ToolContext, "_steeringCheckpointOwned" | "windDownSignal" | "callerNotes">,
): { windDownSignal?: AbortSignal; callerDecidesOnSteering?: true; callerNotes?: CallerNotes } {
  return {
    ...(ctx.windDownSignal ? { windDownSignal: ctx.windDownSignal } : {}),
    ...(ctx._steeringCheckpointOwned === true && steeringCheckpointsEnabled() ? { callerDecidesOnSteering: true as const } : {}),
    ...(ctx.callerNotes ? { callerNotes: ctx.callerNotes } : {}),
  };
}

/** The last run of each fan-out piece, by caller, tool and piece id: a finished one can still be discarded. */
const lastRuns = new Map<string, Map<string, string>>();

function rememberRun(owner: string, tool: CheckpointTool, id: string, token: string): void {
  let runs = lastRuns.get(owner);
  if (!runs) {
    runs = new Map();
    lastRuns.set(owner, runs);
    if (lastRuns.size > MAX_CALLERS) {
      const oldest = lastRuns.keys().next().value;
      if (oldest !== undefined) lastRuns.delete(oldest);
    }
  }
  runs.set(`${tool}:${id}`, token);
}

/**
 * Take back what the last run of a fan-out piece shared, once it has finished and its result is
 * discarded (a plan step dropped after it was done, or changed by a re-recorded plan). A running
 * member is dropped instead (CheckpointMember.drop), which does the same.
 */
export function discardFinishedRun(owner: string, tool: CheckpointTool, id: string): Promise<void> {
  const token = lastRuns.get(owner)?.get(`${tool}:${id}`);
  return token ? discardRunWrites(token) : Promise.resolve();
}

/** The workspace files the last run of a fan-out piece wrote, for the report when it is dropped. */
export function filesOfLastRun(owner: string, tool: CheckpointTool, id: string): readonly string[] {
  const token = lastRuns.get(owner)?.get(`${tool}:${id}`);
  return token ? filesWrittenBy(token) : [];
}

/** How many of a dropped piece's files its report names; the rest are counted. */
const DROPPED_FILES_SHOWN = 6;

/** A dropped piece's files as its report names them: the first few, and how many more. */
export function namedFiles(files: readonly string[]): string {
  const shown = files.slice(0, DROPPED_FILES_SHOWN);
  const more = files.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * What the report on a dropped piece adds when the piece wrote files: its result is discarded, its
 * files are not (swarm/run-writes.ts recordRunFile). Empty when it wrote none.
 */
export function droppedFilesClause(files: readonly string[]): string {
  return files.length === 0 ? "" : `; the files it wrote stay in the workspace: ${namedFiles(files)}`;
}

/**
 * Start one member under its own signals: an abort for `drop`, chained to the caller's, and a
 * wind-down for `stop`, chained to the caller's own wind-down so a coordinator asked to wrap up
 * passes it on. The member's context marks it as owned, so a fan-out inside it does not pause for
 * the same message, and carries the notes its caller sends it (`tell`). A fan-out tool run as the
 * piece itself never pauses, so nobody can tell its pieces anything: they read the notes of the
 * piece they work for, as they take its wind-down.
 *
 * A specialist run as the piece reads the notes itself and hands them to nobody: its own tools get
 * none (ToolContext.callerNotes). A note says what changes for the piece, and a coordinator decides
 * what that means for the workers it started; handed to each of them, "do C instead of B" would be
 * done by every one. The cost: a coordinator waiting on its own fan-out reads the note when that
 * returns, and a run in a container never reads one. Either way the caller is told when a piece
 * ended with a note unread (unreadNoteIds).
 */
export function startCheckpointMember<T>(
  id: string,
  label: string,
  ctx: ToolContext,
  run: (memberCtx: ToolContext) => Promise<T>,
  tool?: CheckpointTool,
): CheckpointMember<T> {
  const token = randomUUID();
  if (tool) rememberRun(ctx.sessionId, tool, id, token);
  const abort = new AbortController();
  const windDown = new AbortController();
  const notes: string[] = [];
  let notesRead = 0;
  const ownNotes: CallerNotes = {
    since(from) {
      notesRead = notes.length;
      return notes.slice(Math.max(0, from));
    },
  };
  // The turn's counters are created on the caller's context before the copy, so the member adds to
  // the turn's tally instead of starting one of its own (as tools/sub-agent.ts withTurnGatherRole).
  if (!ctx._turnAgentCounts) ctx._turnAgentCounts = new Map();
  if (!ctx._turnLoopRuns) ctx._turnLoopRuns = [];
  if (!ctx._turnWriteChurnTracker) ctx._turnWriteChurnTracker = new Map();
  const memberCtx: ToolContext = {
    ...ctx,
    signal: ctx.signal ? AbortSignal.any([ctx.signal, abort.signal]) : abort.signal,
    windDownSignal: ctx.windDownSignal ? AbortSignal.any([ctx.windDownSignal, windDown.signal]) : windDown.signal,
    callerNotes: ctx.callerNotes ?? ownNotes,
    _steeringCheckpointOwned: true,
  };
  const member: CheckpointMember<T> = {
    id,
    label,
    token,
    startedAt: Date.now(),
    settled: false,
    promise: undefined as unknown as Promise<T>,
    stop() {
      if (member.settled || member.ending) return;
      member.ending = "stop";
      windDown.abort();
    },
    drop() {
      if (member.ending === "drop") return;
      member.ending = "drop";
      if (!member.settled) abort.abort();
      void discardRunWrites(token);
    },
    tell(note) {
      const text = note.trim();
      if (!text || member.settled || member.ending) return false;
      notes.push(text);
      return true;
    },
    unreadNotes: () => notes.length - notesRead,
  };
  const promise = runAsWriter(token, () => run(memberCtx)).finally(() => { member.settled = true; });
  // A paused member may settle while nobody awaits it, and a rejection there must not go unhandled.
  promise.catch(() => {});
  (member as { promise: Promise<T> }).promise = promise;
  return member;
}

/** "running 42 s" or "finished, not yet collected", for a pause report. */
export function memberState(member: Pick<CheckpointMember<unknown>, "settled" | "startedAt">, now = Date.now()): string {
  if (member.settled) return "finished; its result is collected when you call again";
  return `running for ${Math.max(1, Math.round((now - member.startedAt) / 1000))} s`;
}

/** A fan-out paused for a message, holding its running members until the caller calls again. */
export interface PausedFanOut<T = unknown> {
  tool: CheckpointTool;
  members: Map<string, CheckpointMember<T>>;
  pausedAt: number;
  /** The rest of a paused parallel_delegate or run_task_graph call, for the call that resumes it. */
  resume?: unknown;
  /** Called when the fan-out is abandoned uncollected, after its members are cancelled. */
  onAbandon?: () => void;
}

/** Paused fan-outs by the caller's session id, then tool. */
const paused = new Map<string, Map<CheckpointTool, PausedFanOut>>();

export function holdPausedFanOut(owner: string, unit: PausedFanOut): void {
  let byTool = paused.get(owner);
  if (!byTool) {
    byTool = new Map();
    paused.set(owner, byTool);
  }
  const earlier = byTool.get(unit.tool);
  if (earlier && earlier !== unit) dropMembers(earlier, new Set(unit.members.keys()));
  byTool.set(unit.tool, unit);
}

export function peekPausedFanOut<T = unknown>(owner: string, tool: CheckpointTool): PausedFanOut<T> | undefined {
  return paused.get(owner)?.get(tool) as PausedFanOut<T> | undefined;
}

/** Take the caller's paused fan-out of `tool` to resume it: it is no longer held here. */
export function takePausedFanOut<T = unknown>(owner: string, tool: CheckpointTool): PausedFanOut<T> | undefined {
  const byTool = paused.get(owner);
  const unit = byTool?.get(tool);
  if (!byTool || !unit) return undefined;
  byTool.delete(tool);
  if (byTool.size === 0) paused.delete(owner);
  return unit as PausedFanOut<T>;
}

function dropMembers(unit: PausedFanOut, keep: ReadonlySet<string> = new Set()): number {
  let dropped = 0;
  for (const member of unit.members.values()) {
    if (keep.has(member.id) || member.settled) continue;
    member.drop();
    dropped += 1;
  }
  return dropped;
}

/**
 * Cancel what a caller paused and never collected. For the end of the caller's own run, where
 * whatever it left running has nobody to report to.
 */
export function abandonPausedFanOuts(owner: string): void {
  const byTool = paused.get(owner);
  announced.delete(owner);
  if (!byTool) return;
  paused.delete(owner);
  let dropped = 0;
  for (const unit of byTool.values()) {
    dropped += dropMembers(unit);
    unit.onAbandon?.();
  }
  if (dropped > 0) log.info({ owner, dropped }, "Cancelled paused fan-out work its caller never collected");
}

/** The turn running for each root session, by a number its start takes (beginTurnFanOuts). */
const turnGenerations = new Map<string, number>();
let nextGeneration = 1;

/** Mark a turn's start for its root session, and return the number its end hands back. */
export function beginTurnFanOuts(sessionId: string): number {
  const generation = nextGeneration++;
  const root = rootSessionOf(sessionId);
  turnGenerations.delete(root);
  turnGenerations.set(root, generation);
  if (turnGenerations.size > MAX_CALLERS) {
    const oldest = turnGenerations.keys().next().value;
    if (oldest !== undefined) turnGenerations.delete(oldest);
  }
  return generation;
}

/**
 * Cancel what every caller of the turn paused and never collected: at the end of the turn. A turn
 * another one replaced ends after its replacement has started, and leaves the session's work alone:
 * its own runs end with its own abort signal, which every member's signal is chained to.
 */
export function endTurnFanOuts(sessionId: string, generation: number): void {
  const root = rootSessionOf(sessionId);
  if (turnGenerations.get(root) !== generation) return;
  turnGenerations.delete(root);
  for (const owner of [...paused.keys(), ...announced.keys()]) {
    if (rootSessionOf(owner) === root) abandonPausedFanOuts(owner);
  }
  // The next turn's steps start over: a step id it reuses is not this turn's run.
  for (const owner of [...lastRuns.keys()]) {
    if (rootSessionOf(owner) === root) lastRuns.delete(owner);
  }
}

/** Reset for tests. */
export function resetSteeringCheckpointsForTests(): void {
  for (const owner of [...paused.keys()]) abandonPausedFanOuts(owner);
  paused.clear();
  announced.clear();
  turnGenerations.clear();
  lastRuns.clear();
}

/** The call that resumes a paused parallel_delegate or run_task_graph (PausedFanOut.resume). */
export type FanOutResume = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;

function idsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}

/**
 * Apply a resuming call's `stop` and `drop` to the members it names: dropped ones are cancelled,
 * stopped ones wrap up. `drop` wins over `stop` for the same id. Ids no member has come back as
 * unknown, for the caller to handle (a graph node not started yet) or to report.
 */
export function applyStopAndDrop(
  members: Iterable<CheckpointMember<unknown>>,
  args: Record<string, unknown>,
): { stopped: string[]; dropped: string[]; unknown: string[] } {
  const byId = new Map([...members].map((member) => [member.id, member]));
  const stopped: string[] = [];
  const dropped: string[] = [];
  const unknown: string[] = [];
  for (const id of idsOf(args["drop"])) {
    const member = byId.get(id);
    if (!member) { unknown.push(id); continue; }
    member.drop();
    dropped.push(id);
  }
  for (const id of idsOf(args["stop"])) {
    const member = byId.get(id);
    if (!member) { if (!unknown.includes(id)) unknown.push(id); continue; }
    if (dropped.includes(id)) continue;
    member.stop();
    stopped.push(id);
  }
  return { stopped, dropped, unknown };
}

/** A resuming call's `tell`, read leniently: [{id, note}], or one {id: note} object. */
function notesOf(value: unknown): Array<{ id: string; note: string }> {
  const text = (entry: unknown): string => (typeof entry === "string" ? entry.trim() : "");
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as Record<string, unknown>;
      const id = text(record["id"]);
      const note = text(record["note"] ?? record["message"] ?? record["text"]);
      return id && note ? [{ id, note }] : [];
    });
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([id, note]) => (text(note) ? [{ id: id.trim(), note: text(note) }] : []));
  }
  return [];
}

/** True when a call carries notes for running pieces: with no new work named, it can only mean a paused call. */
export function hasTell(args: Record<string, unknown>): boolean {
  return notesOf(args["tell"]).length > 0;
}

/** The id that names every running piece in a `tell`. */
const TELL_EVERY_RUNNING = new Set(["*", "all"]);

/**
 * Apply a resuming call's `tell` to the running members it names ("*" for each of them): each gets
 * its note at its next step. Ids with no running member come back as `missed`, for the caller to
 * tell apart (finished, not started, ended by this same call, or unknown).
 */
export function applyTell(
  members: Iterable<CheckpointMember<unknown>>,
  args: Record<string, unknown>,
): { told: string[]; missed: string[] } {
  const all = [...members];
  const byId = new Map(all.map((member) => [member.id, member]));
  const told: string[] = [];
  const missed: string[] = [];
  for (const { id, note } of notesOf(args["tell"])) {
    if (TELL_EVERY_RUNNING.has(id) && !byId.has(id)) {
      const reached = all.filter((member) => member.tell(note)).map((member) => member.id);
      for (const memberId of reached) {
        if (!told.includes(memberId)) told.push(memberId);
      }
      if (reached.length === 0 && !missed.includes(id)) missed.push(id);
      continue;
    }
    if (byId.get(id)?.tell(note)) {
      if (!told.includes(id)) told.push(id);
    } else if (!missed.includes(id)) {
      missed.push(id);
    }
  }
  return { told, missed: missed.filter((id) => !told.includes(id)) };
}

/** The pieces that ended without reading a note their caller sent them, for the collecting report. */
export function unreadNoteIds(members: Iterable<CheckpointMember<unknown>>): string[] {
  return [...members].filter((member) => member.settled && member.ending !== "drop" && member.unreadNotes() > 0).map((member) => member.id);
}

/**
 * What a call says of its `tell` and of notes that went unread, or "" when there is nothing to say.
 * `notTold` are the ids named that had no running piece.
 */
export function tellReportLine(told: readonly string[], notTold: readonly string[], unread: readonly string[]): string {
  return [
    told.length > 0 ? `${FAN_OUT_TOLD_LEAD}${told.join(", ")}.` : "",
    notTold.length > 0 ? `${FAN_OUT_NOT_TOLD_LEAD}${notTold.join(", ")}.` : "",
    unread.length > 0 ? `${FAN_OUT_NOTE_UNREAD_LEAD}${unread.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
}

/** The `tell` parameter of a fan-out tool, in the words of its unit. */
export function tellParameterSchema(unit: "step" | "task" | "node"): Record<string, unknown> {
  return {
    type: "array",
    items: {
      type: "object",
      properties: {
        id: { type: "string", description: `Id of a RUNNING ${unit}, or "*" for every running one.` },
        note: { type: "string", description: `What changes for that ${unit}, in words it can act on: it has not read the user's message.` },
      },
      required: ["id", "note"],
    },
    description: `Notes for running ${unit}s that carry on differently after the user's message: each reads its note at its next action and keeps working.`,
  };
}

/**
 * The report of a parallel_delegate or run_task_graph call paused for the user's message: what runs,
 * what finished, what has not started, and the ways on. Collected nothing, so it reports no calls.
 */
export function fanOutPauseReport(
  tool: "parallel_delegate" | "run_task_graph",
  members: ReadonlyArray<CheckpointMember<unknown>>,
  notStarted: ReadonlyArray<{ id: string; label: string }> = [],
): ToolResult {
  const unit = tool === "parallel_delegate" ? "task" : "node";
  const now = Date.now();
  const lines = [
    `${STEERING_PAUSE_LEAD} the ${unit}s marked running keep working while you read it, and have not seen it.`,
    `${unit.toUpperCase()}S:\n${members.map((member) => `  - ${member.id} ${member.label} — ${memberState(member, now)}`).join("\n")}`,
  ];
  if (notStarted.length > 0) {
    lines.push(`NOT STARTED (they start once you resume):\n${notStarted.map((node) => `  - ${node.id} ${node.label}`).join("\n")}`);
  }
  lines.push(
    "Read the message, then:\n"
    + `  - It changes nothing about these ${unit}s → ${tool}({resume:true}) collects them${notStarted.length > 0 ? " and runs the rest" : ""}.\n`
    + `  - A running ${unit} should end now and keep what it has → ${tool}({resume:true, stop:["<id>"]}). ${unit[0]!.toUpperCase()}${unit.slice(1)}s no longer wanted → `
    + `${tool}({resume:true, drop:["<id>"]}): cancelled, and their results discarded (files they wrote stay in the workspace)${tool === "run_task_graph" ? "; the nodes depending on them are dropped with them" : ""}.\n`
    + `  - A running ${unit} should carry on differently → ${tool}({resume:true, tell:[{id:"<id>", note:"<what changes for it>"}]}): it reads your note and keeps working.\n`
    + "  - Work must be added → resume this call first, then start the new work in another call.\n"
    + `Do NOT write the final answer while a ${unit} you keep is still running.`,
  );
  return {
    success: true,
    output: lines.join("\n\n"),
    metadata: {
      steeringCheckpoint: true,
      running: members.filter((member) => !member.settled).map((member) => member.id),
      nestedCalls: [],
    },
  };
}
