/**
 * execute_plan — run the plan the orchestrator recorded, instead of re-deriving it by hand.
 *
 * THE PLAN COULD ALWAYS SAY THIS; NOTHING COULD RUN IT. `record_plan` has always accepted a
 * mixed, dependency-ordered, partly-parallel plan — each step tagged `reuse` (a scene/job),
 * `delegate` (an agent) or `direct` (the orchestrator itself), with `dependsOn` and
 * `parallelGroup`. Its own output then said "Recording a plan is NOT execution", and the three
 * executors underneath are each single-type: run_task_graph takes agent nodes only, run_workflow
 * takes one workflow, a job takes scenes. So the graph was flattened back into prose and
 * re-assembled by the model, and whether the order survived was unobservable.
 *
 * This walks the plan and dispatches per kind. It deliberately does NOT reimplement delegation
 * or workflow execution: it calls the registered tools, so every step inherits what those
 * already carry — tier gating, per-turn caps, approval callbacks, swarm state, artifact
 * propagation and audit. The scheduler is the only new logic, and it lives next door in
 * agent/plan-frontier.ts where it can be tested without running anything.
 *
 * All three kinds dispatch: `delegate` to the agent, `reuse` to the named workflow, `direct` to
 * the tool the step names — so one plan can chain tools, agents and workflows in a single
 * dependency order. A `direct` step that names no tool is reasoning rather than a call, and stays
 * the orchestrator's: those are reported back as work to do, along with anything blocked behind
 * them, and because the executor records per-step outcomes, calling it again after doing them
 * continues where it stopped.
 */
import { registerTool, executeTool, getTool, type ToolContext, type ToolResult } from "./registry.js";
import { childLogger } from "../logger.js";
import { logAudit } from "../audit/logger.js";
import {
  appendTurnPlanSteps,
  loadTurnPlan,
  persistTurnPlan,
  readPlanObjective,
  type TurnPlan,
  type TurnPlanStep,
  type TurnPlanStepOutcome,
  type TurnPlanStepStatus,
} from "../agent/turn-plan.js";
import { planFrontier, planCycle } from "../agent/plan-frontier.js";
import { BLOCKED_STEP_TOOLS } from "./tool-pipeline.js";
import { deliverableParameterSchema } from "./delegation-artifact-classification.js";
import { filesWrittenBy } from "../swarm/run-writes.js";
import { getPerTurnToolCallLimit } from "../agent/delegation-response-collapse.js";
import { delegationAgentsOf, type NestedToolCall } from "../agent/turn-tool-contribution.js";
import { withScheduledDelegationAllowance, withTurnGatherRole, withoutProgressMilestones, batchEvidenceGatherPoint } from "./sub-agent.js";
import { isWebReachingToolName } from "./agent-routing.js";
import { createFanOutExecutionRecords, readExecutionRecord, unbackedFiguresMasked } from "../agent/delegated-run-record.js";
import { UNOBSERVED_FIGURE_MARKER } from "../agent/figure-provenance.js";
import { progressFileNames, progressStepOf } from "../agent/turn-progress.js";
import { currentTurnStartIndex } from "../agent/turn-boundary.js";
import {
  STEERED,
  STEERING_PAUSE_LEAD,
  applyTell,
  tellParameterSchema,
  tellReportLine,
  unreadNoteIds,
  discardFinishedRun,
  droppedFilesClause,
  filesOfLastRun,
  holdPausedFanOut,
  markSteeringAnnounced,
  peekPausedFanOut,
  memberState,
  startCheckpointMember,
  takePausedFanOut,
  untilSettledOrSteered,
  watchSteering,
  type CheckpointMember,
} from "../agent/steering-checkpoint.js";
// The labels of the turn context a step's task carries after its own line, shared with the readers
// that measure what the step itself asks (taskOwnWordChars, delegationAsksForFile).
import {
  PLAN_STEP_CRITERIA_LABEL,
  PLAN_STEP_OBJECTIVE_LABEL,
  PLAN_STEP_SECTION_SEPARATOR,
  PLAN_STEP_STOP_CONDITIONS_LABEL,
  PLAN_STEP_UPSTREAM_RESULTS_LABEL,
} from "../agent/plan-step-task.js";
// This tool's output is mostly untrusted delegated content, re-emitted as the orchestrator's own.
// A step whose result merely quoted an HTML-ish role tag replaced the ENTIRE report with "Tool
// output blocked by guardrails", while the metadata still said N done and 0 failed, so the turn
// synthesized over it. And it could not be retried: the results are already persisted, so the next
// call re-emits the same text and is blocked again. Hence every carried or reported result is
// defanged rather than left for checkToolOutput to block.
import { defangFramingMarkers } from "../guardrails/framing-markers.js";
import { isWantedDifferently } from "../guardrails/spoken-approval.js";
import { STAGE_TOOL } from "../agent/stage.js";
import { currentRequestContext } from "../runtime/request-context.js";
// The report's results section and the leads of what follows it, shared with the reader that shows
// the results to the user (agent/runtime-evidence-dump.ts planReportResultsForDisplay).
import {
  PLAN_ADDED_LEAD,
  PLAN_CLOSING_ALL_RAN,
  PLAN_CLOSING_OUTSTANDING,
  PLAN_FINAL_STEP_HEADING,
  PLAN_NOT_ADDED_LEAD,
  PLAN_IGNORED_IDS_LEAD,
  PLAN_MARKED_DONE_LEAD,
  PLAN_RESULTS_HEADING,
  PLAN_RETRIED_LEAD,
  PLAN_STOPPED_LEAD,
  formatPlanStepResult,
  planResultsOmittedNote,
} from "../agent/runtime-evidence-dump.js";

const log = childLogger("tool:execute_plan");

/** Hard stop on scheduler rounds, so a plan that never settles cannot spin. */
const MAX_ROUNDS = 16;
/** How much of a completed step's result is carried to the steps that depend on it. */
const CARRIED_RESULT_CHARS = 1_200;
/**
 * How much of the steps' results is handed BACK to the orchestrator, shared among them
 * (shareResultBudget). Handing the results back is the point of the tool — the orchestrator is told
 * to write the final answer from them, and a `direct` or `reuse` step's output reaches it through
 * no other channel — but a wide plan must not flood the turn either, so the total is bounded.
 *
 * SHARED, NOT PER STEP (session 71e3a090, 2026-12-08). Each result used to be cut at 4,000
 * characters whatever the others used: three research steps returned 14,373, 13,674 and 6,709
 * characters, the orchestrator saw 12,000 of the 34,756, and the answer left out everything in the
 * cut parts. 32,000 is what the orchestrator's 64K-token window affords: that turn's answering call
 * held 38K tokens with three 12K reports, and with only the latest report of a plan kept in full
 * (AgentSession.getCollapsedHistory) it holds about the same with this budget.
 */
export const REPORTED_RESULTS_TOTAL_CHARS = 32_000;
/** The least one reported result is given. A plan with more results than this allows names the rest without showing them. */
const REPORTED_RESULT_MIN_CHARS = 800;
/** What is stored of a result the report did not show (a failed step's partial output), for a resumed call. */
const STORED_UNREPORTED_RESULT_CHARS = 4_000;
/** Headings of a clipped result's cut part named in its marker, at most. */
const CUT_HEADINGS_MAX = 12;

/**
 * Each result's share of `total`, in the order given: a result shorter than an even share keeps all
 * of it, and what it leaves goes to the longer ones. Exported for tests.
 */
export function shareResultBudget(lengths: readonly number[], total: number): number[] {
  const shares = lengths.map(() => 0);
  const shortestFirst = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length);
  let left = total;
  shortestFirst.forEach(({ length, index }, k) => {
    const share = Math.min(length, Math.floor(left / (shortestFirst.length - k)));
    shares[index] = share;
    left -= share;
  });
  return shares;
}

/** The headings in the part of `text` after `shown`: markdown headings and lines that are bold alone. */
function cutHeadings(text: string, shown: number): string[] {
  const nextLine = text.indexOf("\n", shown);
  if (nextLine < 0) return [];
  const headings: string[] = [];
  for (const line of text.slice(nextLine + 1).split("\n")) {
    const match = /^\s{0,3}(?:#{1,6}\s+(.+?)\s*#*|\*\*([^*]+)\*\*:?)\s*$/.exec(line);
    const heading = (match?.[1] ?? match?.[2])?.trim();
    if (heading) headings.push(heading.length > 80 ? `${heading.slice(0, 79)}…` : heading);
    if (headings.length >= CUT_HEADINGS_MAX) break;
  }
  return headings;
}

/**
 * A step's result cut to `share`, marked. The marker says how much was cut and what the cut part
 * covered, so the answer can say what it is not based on instead of passing over it.
 *
 * The marker goes into the STORED text too. A resumed call reads that back as the step's whole
 * result and compares it against itself, so a silently-clipped one would be presented as complete —
 * the same unmarked-truncation problem as the carried upstream results.
 */
function clipResult(text: string, share: number): string {
  // A stored result a resumed call reads back already carries the marker: it is measured without
  // it, cut again only if its share shrank, and the new marker keeps what the old one said.
  const earlier = CLIP_MARKER.exec(text);
  const body = earlier ? text.slice(0, earlier.index) : text;
  if (body.length <= share) return text;
  const total = earlier ? Number(earlier[2]) : body.length;
  const headings = [...cutHeadings(body, share), ...(earlier?.[3] ? earlier[3].split("; ") : [])].slice(0, CUT_HEADINGS_MAX);
  return `${body.slice(0, share)}\n…(clipped: ${share} of ${total} characters shown`
    + `${headings.length > 0 ? `; the rest covers: ${headings.join("; ")}` : ""})`;
}

/** clipResult's marker, at the end of a result it cut: shown, of total, and the cut part's headings. */
const CLIP_MARKER = /\n…\(clipped: (\d+) of (\d+) characters shown(?:; the rest covers: ([^\n]*))?\)$/;

function fail(error: string): ToolResult {
  return { success: false, output: "", error };
}

/**
 * The task text a dispatched step receives.
 *
 * A step description is one line, and one line is not a task. Run e95eec63 is what that costs: a
 * node whose task REFERRED to material it did not carry ("they pasted their config") produced an
 * entirely invented answer, because the specialist could not see the conversation. So a
 * dispatched step carries the objective it serves and the results of the steps it declared a
 * dependency on — which is exactly what `dependsOn` was already asserting is needed.
 *
 * What follows the step's own line is the TURN's, not the step's: the objective, criteria and stop
 * conditions are the same on every step, and the upstream results are material. Each section opens
 * with a label from agent/plan-step-task.ts, so the decisions about what the step itself asks — its
 * size for a staged build (taskOwnWordChars), its verbs for a file (delegationAsksForFile) — can read
 * the step's own text. A new section belongs there too, with a label of its own. Exported for tests.
 */
export function buildStepTask(plan: TurnPlan, step: TurnPlanStep, results: ReadonlyMap<string, string>): string {
  // THE STEP LEADS. delegate_to_agent dedups by a signature over the first 240 characters of the
  // task (buildTaskSignature in tools/sub-agent.ts), so opening every step with the same objective
  // banner made all of a plan's delegate steps signature-identical: the second step was SERVED THE
  // FIRST STEP'S OUTPUT as its own completed result, and the third onward failed as exhausted
  // reuse — a plan of five distinct steps running once and reporting two done, three failed, with
  // one step's evidence printed under two others' names. The id is in there because two steps may
  // legitimately share a description.
  const parts = [
    `STEP ${step.id} — ${step.description}`,
    `${PLAN_STEP_OBJECTIVE_LABEL} ${plan.objective}`,
  ];
  const upstream = (step.dependsOn ?? [])
    .map((id) => ({ id, text: results.get(id) }))
    .filter((entry): entry is { id: string; text: string } => Boolean(entry.text));
  if (upstream.length > 0) {
    parts.push(
      `${PLAN_STEP_UPSTREAM_RESULTS_LABEL}\n`
      + upstream.map((entry) => {
        const slice = entry.text.slice(0, CARRIED_RESULT_CHARS);
        // Unmarked truncation is worse than a short excerpt: the step is told to use this and not
        // re-derive it, so a fragment cut mid-sentence reads as the complete finding.
        return `[${entry.id}] ${defangFramingMarkers(slice)}${slice.length < entry.text.length ? "\n…(truncated — ask for the rest if you need it)" : ""}`;
      }).join("\n\n"),
    );
  }
  if (plan.acceptanceCriteria.length > 0) {
    parts.push(`${PLAN_STEP_CRITERIA_LABEL} ${plan.acceptanceCriteria.join("; ")}`);
  }
  // The criteria say what success looks like, and only that. A plan whose criteria could be met by
  // a confirmation page alone sent a browser step to get one: the page refused the shipping the user
  // chose, the step chose another itself and submitted again, and reported the reference. The plan's
  // own stop conditions ("an error on submit: report it") were recorded and never reached the step.
  // Last, so the text before them is unchanged. delegate_to_agent's reuse signature
  // (buildTaskSignature in tools/sub-agent.ts) reads the task whitespace-collapsed and cut at 240
  // characters, with "..." when longer, so it is the same with or without them only when the text
  // before them is already longer than that. A shorter task's signature does change, for every step
  // of the plan alike, and each still opens with its own step id.
  if (plan.stopConditions.length > 0) {
    parts.push(`${PLAN_STEP_STOP_CONDITIONS_LABEL} ${plan.stopConditions.join("; ")}`);
  }
  return parts.join(PLAN_STEP_SECTION_SEPARATOR);
}

/** How many of the plan's other steps a step is shown, and how much of each one's description. */
const REST_OF_PLAN_MAX_STEPS = 8;
const REST_OF_PLAN_DESCRIPTION_CHARS = 200;
/** Opens the context a dispatched step is handed when the plan has other steps. Exported for tests. */
export const PLAN_REST_OF_PLAN_LEAD =
  "THE REST OF THE PLAN — each of these is a step of its own, done in its own run. Do only your STEP: "
  + "do not start on any of these, and do not report them as missing.";

/**
 * The plan's other steps, handed to a dispatched step as its context, or undefined when it is the
 * plan's only step.
 *
 * A step's task carries the turn's objective and acceptance criteria (buildStepTask), and they name
 * every part of the turn. In the harness-lab task asking for an HTML chart and a .docx report (one
 * step each), chart_designer took the report for its own work in all six runs, with the agent
 * consultation and without: write_file on a .doc and a .docx (refused), generate_document, a
 * create_docx.py, and a reply saying the report had failed. content_writer's step had made the
 * .docx, and the QA verdict believed the failure. Shown the other steps, a step can see which part
 * is someone else's.
 *
 * It is the context, not the task: delegate_to_agent routes a step that names no agent on its task,
 * dedups a repeated one by it and runs its keyword tests over it, and none of them should read the
 * other steps' words as this one's. Exported for tests.
 */
export function buildRestOfPlan(plan: TurnPlan, step: TurnPlanStep): string | undefined {
  const others = plan.steps.filter((other) => other.id !== step.id);
  if (others.length === 0) return undefined;
  const lines = others.slice(0, REST_OF_PLAN_MAX_STEPS).map((other) => {
    const description = other.description.replace(/\s+/g, " ").trim();
    const clipped = description.length > REST_OF_PLAN_DESCRIPTION_CHARS
      ? `${description.slice(0, REST_OF_PLAN_DESCRIPTION_CHARS)}…`
      : description;
    return `- ${other.id}${other.agent ? ` (${other.agent})` : ""}: ${defangFramingMarkers(clipped)}`;
  });
  if (others.length > REST_OF_PLAN_MAX_STEPS) lines.push(`- …and ${others.length - REST_OF_PLAN_MAX_STEPS} more`);
  return [PLAN_REST_OF_PLAN_LEAD, ...lines].join("\n");
}

/** The ways on from a plan paused for the user's message, closing the pause report. */
const PLAN_PAUSE_OPTIONS = "Read the message, then:\n"
  + "  - It changes nothing about these steps → call execute_plan: it waits for the running steps and runs the rest.\n"
  + "  - A running step should end now and keep what it has → execute_plan({stop:[\"<id>\"]}). Steps no longer wanted → "
  + "execute_plan({drop:[\"<id>\"]}): a running one is cancelled, a finished one's result discarded (files it wrote stay in the workspace), "
  + "and the steps depending on them go with them.\n"
  + "  - A running step should carry on differently → execute_plan({tell:[{id:\"<id>\", note:\"<what changes for it>\"}]}): it reads your note and keeps working.\n"
  + "  - Work the plan does not have → execute_plan({add:[{description:\"<the step>\", agent:\"<specialist>\"}]}): it starts at once, beside the "
  + "running steps, which you do not list again. Replacing a step is drop and add in one call. If the message changes what the work is for, "
  + "restate it in objective.\n"
  + "  - The plan must be rebuilt → record_plan with the whole revised plan, running steps included. A step you keep stays in its place under its "
  + "id, with its description as listed (a note added to it is fine): it keeps its result, or keeps running. A step you leave out, or describe "
  + "otherwise, is cancelled. Its new steps start once the running ones are done. Then execute_plan.\n"
  + "Do not delegate a new piece of work yourself while steps still run. Do NOT write the final answer while a step you keep is still running.";

/** What a plan re-recorded in the same turn keeps of the one it replaces (carryPlanOutcomes). */
export interface PlanRevision {
  /** The outcomes the new plan starts from: those of the steps it kept. */
  outcomes: TurnPlanStepOutcome[];
  /** Kept steps that had finished, with their results. */
  kept: string[];
  /** Kept steps still running from a paused execute_plan, which the next call collects. */
  stillRunning: string[];
  /** Steps that were running and are gone or changed: their runs are to be cancelled. */
  cancelled: string[];
  /** Steps that had finished and are gone or changed: their results are discarded. */
  discarded: string[];
  /**
   * The cancelled and discarded steps that wrote files, with the files: those stay in the workspace,
   * and the report says so. Set by revisePlanInTurn when there are any.
   */
  leftFiles?: Array<{ id: string; files: readonly string[] }>;
}

/** What runs a step and what it builds on: its kind, agent, workflow, tool with its arguments, and dependencies. */
function sameStepRunner(a: TurnPlanStep, b: TurnPlanStep): boolean {
  const deps = (step: TurnPlanStep): string => JSON.stringify([...(step.dependsOn ?? [])].sort());
  return a.kind === b.kind
    && (a.agent ?? "") === (b.agent ?? "")
    && (a.workflow ?? "") === (b.workflow ?? "")
    && (a.tool ?? "") === (b.tool ?? "")
    && JSON.stringify(a.toolArgs ?? {}) === JSON.stringify(b.toolArgs ?? {})
    && deps(a) === deps(b);
}

/** The same work, as far as a step's result can tell: what runs it, what it is told, what it builds on. */
function sameStepWork(a: TurnPlanStep, b: TurnPlanStep): boolean {
  return sameStepRunner(a, b)
    && a.description === b.description
    && JSON.stringify(a.deliverable ?? null) === JSON.stringify(b.deliverable ?? null);
}

/**
 * A running step re-recorded as the work it is doing, which keeps running: the same runner, and a
 * description that still says all the running one said. A note added to it is not new work. In the
 * steering lab (2026-12-09) the model marked the steps it kept "— läuft bereits, nicht neu starten"
 * and the exact comparison cancelled 130 s of work on both and ran them again. Neither is a
 * deliverable the revision leaves out: the run has its own already. Other wording, or other work in
 * the step's place, still cancels the run; the replacement for a dropped step lands under that
 * step's id when the plan keeps its order, with the same agent.
 */
function keepsRunning(running: TurnPlanStep, next: TurnPlanStep): boolean {
  const said = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
  return sameStepRunner(running, next)
    && (next.deliverable === undefined || JSON.stringify(running.deliverable ?? null) === JSON.stringify(next.deliverable))
    && said(next.description).includes(said(running.description));
}

/**
 * What a plan re-recorded in the same turn keeps of the one it replaces. record_plan stored every
 * plan fresh, so revising one after the user's message (agent/steering-checkpoint.ts) threw away the
 * results of the steps it kept, and ran them again. Now a step kept under its id, doing the same
 * work, keeps its result (sameStepWork), or keeps running if a paused call left it running
 * (keepsRunning); nothing that builds on a step that changed keeps its result, since that came from
 * what the step produced before. Failed,
 * dropped and handed-back steps start over: re-recording one is asking for it again. Exported for
 * tests.
 */
export function carryPlanOutcomes(earlier: Pick<TurnPlan, "steps" | "outcomes">, next: Pick<TurnPlan, "steps">): PlanRevision {
  const before = new Map(earlier.steps.map((step) => [step.id, step]));
  const outcomeOf = new Map((earlier.outcomes ?? []).map((outcome) => [outcome.id, outcome]));
  const carried = new Set(next.steps
    .filter((step) => {
      const previous = before.get(step.id);
      const status = outcomeOf.get(step.id)?.status;
      if (previous === undefined) return false;
      return status === "done" ? sameStepWork(previous, step) : status === "running" && keepsRunning(previous, step);
    })
    .map((step) => step.id));
  for (let shrank = true; shrank;) {
    shrank = false;
    for (const step of next.steps) {
      if (carried.has(step.id) && (step.dependsOn ?? []).some((dep) => !carried.has(dep))) {
        carried.delete(step.id);
        shrank = true;
      }
    }
  }
  const revision: PlanRevision = { outcomes: [], kept: [], stillRunning: [], cancelled: [], discarded: [] };
  for (const outcome of earlier.outcomes ?? []) {
    if (carried.has(outcome.id)) {
      revision.outcomes.push(outcome);
      (outcome.status === "running" ? revision.stillRunning : revision.kept).push(outcome.id);
    } else if (outcome.status === "running") {
      revision.cancelled.push(outcome.id);
    } else if (outcome.status === "done" && before.get(outcome.id)) {
      revision.discarded.push(outcome.id);
    }
  }
  return revision;
}

/**
 * Carry what a plan re-recorded in this turn keeps of the one it replaces (carryPlanOutcomes), and
 * cancel the paused runs of the steps it changed or removed. The plan comes back with the kept
 * outcomes, or as it was when there is nothing to keep. Exported for record_plan.
 */
export function revisePlanInTurn(earlier: TurnPlan | null, next: TurnPlan, ctx: ToolContext): { plan: TurnPlan; revision?: PlanRevision } {
  const recordedAt = earlier ? Date.parse(earlier.createdAt) : Number.NaN;
  if (!earlier?.outcomes?.length || ctx.turnStartedAt === undefined || !Number.isFinite(recordedAt) || recordedAt < ctx.turnStartedAt) {
    return { plan: next };
  }
  const revision = carryPlanOutcomes(earlier, next);
  const leftFiles = [...revision.cancelled, ...revision.discarded]
    .map((id) => ({ id, files: filesOfLastRun(ctx.sessionId, "execute_plan", id) }))
    .filter((entry) => entry.files.length > 0);
  if (leftFiles.length > 0) revision.leftFiles = leftFiles;
  const held = peekPausedFanOut(ctx.sessionId, "execute_plan");
  for (const id of revision.cancelled) held?.members.get(id)?.drop();
  // A finished step whose result the new plan discards takes back what it shared, so the step that
  // replaces it is not served the old findings as evidence already gathered.
  for (const id of revision.discarded) void discardFinishedRun(ctx.sessionId, "execute_plan", id);
  if (revision.cancelled.length + revision.kept.length + revision.stillRunning.length + revision.discarded.length === 0) {
    return { plan: next };
  }
  return { plan: revision.outcomes.length > 0 ? { ...next, outcomes: revision.outcomes } : next, revision };
}

/** The detail a step dropped at the user's request carries. */
const DROPPED_DETAIL = "dropped at the user's request; any result it had was discarded";

/** The steps that depend on any of `ids`, directly or further down the chain, in plan order. */
function dependentsOf(plan: Pick<TurnPlan, "steps">, ids: ReadonlySet<string>): TurnPlanStep[] {
  const reached = new Set(ids);
  const found = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const step of plan.steps) {
      if (reached.has(step.id) || !(step.dependsOn ?? []).some((dep) => reached.has(dep))) continue;
      reached.add(step.id);
      found.add(step.id);
      grew = true;
    }
  }
  return plan.steps.filter((step) => found.has(step.id));
}

interface StepRun {
  status: TurnPlanStepStatus;
  /** The call this step actually made, for the turn to account for as its own. */
  call?: NestedToolCall;
  detail?: string;
  result?: string;
  /** Artifacts the step produced, propagated so the parent turn can surface them as downloads. */
  artifacts?: unknown[];
  /** What the step put on the stage. */
  surface?: unknown;
  /** Tool calls that failed inside the step's specialist, propagated so the report can list them. */
  toolFailures?: unknown[];
  /** The metadata of the step's result, read for the record of the code its run executed. */
  executionMetadata?: Record<string, unknown>;
  /** The step failed only because its run masked figures (see the masked-step branch of runStep). */
  maskedFigures?: true;
}

/**
 * A step's recorded files or failed calls, each marked with the step whose run made it. The records
 * name the agent, and a plan often gives several steps to one agent: the report's lists then could
 * not say which step wrote a file (agent/tool-result-format.ts producedFileLine).
 */
function markedWithStep(entries: unknown[], key: "sourceStep" | "step", stepId: string): unknown[] {
  return entries.map((entry) => (entry && typeof entry === "object" && !Array.isArray(entry) ? { ...entry, [key]: stepId } : entry));
}

/**
 * What a step dispatches to, or null when it is the orchestrator's own work.
 *
 * All three kinds go out through the normal tool path, so each inherits the tier gate, the
 * sandbox contract, approval prompts and audit exactly as a directly-issued call would — the
 * executor grants nothing that the caller could not already do.
 */
function dispatchFor(plan: TurnPlan, step: TurnPlanStep, results: ReadonlyMap<string, string>):
  { tool: string; args: Record<string, unknown> } | { manual: string } {
  if (step.kind === "direct") {
    if (!step.tool) {
      return { manual: "a `direct` step with no `tool` is yours: the plan names nothing to dispatch" };
    }
    // A plan that lists itself as one of its own steps would re-enter here with the same plan and
    // the same pending step, forever — the round limit is per-call and does not survive nesting.
    if (step.tool === "execute_plan") {
      return { manual: "a plan cannot run itself as one of its own steps" };
    }
    // Re-recording mid-execution is a no-op with a misleading receipt: this call persists the plan
    // it is already holding, outcomes and all, the moment the round loop ends.
    if (step.tool === "record_plan") {
      return { manual: "a step cannot re-record the plan while that plan is executing — finish this run, then record a new plan" };
    }
    // Delegation belongs to `delegate` and `reuse` steps, where the plan accounts for it — as a
    // step of its own, in the dependency order, counted against the turn's delegate budget. Hidden
    // inside a `direct` step it is fan-out the plan does not know it is doing.
    if (BLOCKED_STEP_TOOLS.has(step.tool)) {
      return { manual: `\`${step.tool}\` fans out to other agents — make it a delegate or reuse step so the plan accounts for it, or run it yourself` };
    }
    return { tool: step.tool, args: { ...(step.toolArgs ?? {}) } };
  }
  if (step.kind === "reuse") {
    if (!step.workflow) {
      return { manual: "no workflow named on this reuse step — set `workflow` in the plan, or run it yourself" };
    }
    return { tool: "run_workflow", args: { name: step.workflow, context: buildStepTask(plan, step, results) } };
  }
  const restOfPlan = buildRestOfPlan(plan, step);
  return {
    tool: "delegate_to_agent",
    args: {
      ...(step.agent ? { agentName: step.agent } : {}),
      task: buildStepTask(plan, step, results),
      ...(restOfPlan ? { context: restOfPlan } : {}),
      ...(step.deliverable ? { deliverable: step.deliverable } : {}),
    },
  };
}

/**
 * The tool a step will dispatch to, or null when it is the orchestrator's own work. Kept beside
 * dispatchFor so the per-turn budget is charged to the same tool the step actually calls.
 */
function dispatchTargetOf(step: TurnPlanStep): string | null {
  if (step.kind === "delegate") return "delegate_to_agent";
  if (step.kind === "reuse") return step.workflow ? "run_workflow" : null;
  return step.tool && step.tool !== "execute_plan" && !BLOCKED_STEP_TOOLS.has(step.tool) ? step.tool : null;
}

/**
 * Whether this executor would dispatch at least one of the plan's steps. record_plan's plan-round
 * fold (orchestration.planRoundFold) asks before it runs the plan in its own call: a plan made only
 * of the orchestrator's own work has nothing to dispatch, and folding it would cost a report and
 * save no round. Read through dispatchTargetOf, so the two can never disagree about a step.
 */
export function planHasDispatchableStep(plan: Pick<TurnPlan, "steps">): boolean {
  return plan.steps.some((step) => dispatchTargetOf(step) !== null);
}

/**
 * What execute_plan would run if the turn called it now, marking the orchestrator's own steps done:
 * `completed`, the `direct` steps that are the orchestrator's (no tool to dispatch, reported YOURS TO
 * DO or not run yet) and that a step about to be dispatched waits on, and `dispatched`, the steps
 * that would then go out. Null when nothing would be dispatched.
 *
 * Read by the turn loop when a loop brake stops a turn that recorded a plan (agent/runtime.ts). In
 * session 7afef123 the plan's first step was the orchestrator's own document search and the next
 * two were a consistency check and a web check by specialists. The orchestrator searched three
 * rounds without calling execute_plan({completed:["s1"]}), the brake forced the answer, and neither
 * specialist ran: the answer said "verified" with nothing verified. The brake now hands the plan on
 * instead, once (the turn loop's own rule).
 *
 * Failed steps stay failed: whether to retry one is the orchestrator's call, and the plan report
 * names it. A `reuse` step naming no workflow is not the orchestrator's either; it stays owed.
 */
export function planContinuationAfterLoopBrake(plan: Pick<TurnPlan, "steps" | "outcomes">): { completed: string[]; dispatched: string[] } | null {
  const statuses = new Map((plan.outcomes ?? []).map((outcome) => [outcome.id, outcome.status]));
  const status = (id: string): TurnPlanStepStatus => statuses.get(id) ?? "pending";
  const byId = new Map(plan.steps.map((step) => [step.id, step]));
  const ownWork = new Set(plan.steps
    .filter((step) => step.kind === "direct" && dispatchTargetOf(step) === null)
    .filter((step) => status(step.id) === "manual" || status(step.id) === "pending" || status(step.id) === "running")
    .filter((step) => !isPartOfTheReply(plan as TurnPlan, step))
    .map((step) => step.id));
  const settled = new Set([...plan.steps.filter((step) => status(step.id) === "done").map((step) => step.id), ...ownWork]);
  const waiting = plan.steps.filter((step) => dispatchTargetOf(step) !== null && (status(step.id) === "pending" || status(step.id) === "running"));
  const willRun = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const step of waiting) {
      if (willRun.has(step.id)) continue;
      const deps = step.dependsOn ?? [];
      if (deps.every((dep) => byId.has(dep) && (settled.has(dep) || willRun.has(dep)))) {
        willRun.add(step.id);
        grew = true;
      }
    }
  }
  if (willRun.size === 0) return null;
  // Only the orchestrator's steps something about to run waits on, directly or further back.
  const needed = new Set<string>();
  const visit = (id: string): void => {
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (needed.has(dep)) continue;
      needed.add(dep);
      visit(dep);
    }
  };
  for (const id of willRun) visit(id);
  return {
    completed: plan.steps.filter((step) => ownWork.has(step.id) && needed.has(step.id)).map((step) => step.id),
    dispatched: plan.steps.filter((step) => willRun.has(step.id)).map((step) => step.id),
  };
}

interface PlanHistoryMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; function?: { name?: string; arguments?: string } }>;
  metadata?: Record<string, unknown> | undefined;
}

function argsOf(raw: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * The plan's dispatchable steps that did not run this turn: pending, still running, failed, or handed
 * back for want of arguments, and not done by hand either (the orchestrator delegating to the step's
 * agent, running its workflow or calling its tool itself, with a result that is not an error). Empty when the executor never ran
 * the plan: its outcomes are the only record of which step ran, and without them a step the
 * orchestrator worked through call by call cannot be told from one nobody did.
 *
 * Read by the QA delivery gate (agent/turn-finalize-guards.ts). In session 7afef123 the plan's
 * consistency check and web check never ran; the reviewer failed the answer for claims nothing had
 * checked, and the rewrite it got, 125 s of synthesis, could only re-word the same unchecked claims
 * (it was discarded for figures it invented). A rewrite cannot do the work a step was planned for.
 */
export function planStepsNotRunThisTurn(
  plan: Pick<TurnPlan, "steps" | "outcomes">,
  history: readonly PlanHistoryMessage[],
): TurnPlanStep[] {
  if (!plan.outcomes) return [];
  const statuses = new Map(plan.outcomes.map((outcome) => [outcome.id, outcome.status]));
  const owed = plan.steps.filter((step) => {
    const status = statuses.get(step.id) ?? "pending";
    return dispatchTargetOf(step) !== null && (status === "pending" || status === "running" || status === "failed" || status === "manual" && lacksArguments(step));
  });
  if (owed.length === 0) return [];
  // What the turn ran itself, call by call, and got a result from.
  const turn = history.slice(currentTurnStartIndex(history) + 1);
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const agents = new Set<string>();
  const workflows = new Set<string>();
  const tools = new Set<string>();
  for (const message of turn) {
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (call.id && call.function?.name) calls.set(call.id, { name: call.function.name, args: argsOf(call.function.arguments) });
      }
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = calls.get(message.tool_call_id);
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!call || /^Error:/i.test(content)) continue;
    tools.add(call.name);
    if (call.name === "delegate_to_agent") {
      const ran = delegationAgentsOf(message.metadata).agentName ?? call.args["agentName"];
      if (typeof ran === "string") agents.add(ran);
    } else if (call.name === "run_workflow" && typeof call.args["name"] === "string") {
      workflows.add(call.args["name"]);
    }
  }
  return owed.filter((step) => {
    if (step.kind === "delegate") return !(step.agent && agents.has(step.agent));
    if (step.kind === "reuse") return !(step.workflow && workflows.has(step.workflow));
    return !(step.tool && tools.has(step.tool));
  });
}

/**
 * A tool-less `direct` step that consumes other steps' results and whose own result feeds nothing,
 * or only more steps like it: the plan's description of the reply the orchestrator writes next
 * ("check the sums", then "summarize the findings"). Reported as YOURS TO DO it demanded another
 * execute_plan({completed}) round trip — and showed the dashboard a plan "2/3 complete" with nothing
 * left to run — for work that IS the reply.
 *
 * The chain, not only the last step (session 71e3a090, 2026-12-08): "own consistency checks", which
 * only the final report waited on, was handed over as YOURS TO DO. The orchestrator spent 64 s
 * working the sums out to mark it done, and then worked them out again in the reply.
 */
function isPartOfTheReply(plan: TurnPlan, step: TurnPlanStep): boolean {
  const onPath = new Set<string>();
  const check = (current: TurnPlanStep): boolean => {
    if (current.kind !== "direct" || current.tool) return false;
    // It consumes other steps' results: the synthesis of something. A standalone tool-less step
    // ("decide the framing") consumes nothing — it is the orchestrator's own work, still handed over
    // as YOURS TO DO.
    if ((current.dependsOn ?? []).length === 0) return false;
    // A cycle is a malformed plan, not a reply.
    if (onPath.has(current.id)) return false;
    onPath.add(current.id);
    // A step something dispatched waits on is input to that step, not part of the reply.
    const fine = plan.steps
      .filter((other) => other.id !== current.id && (other.dependsOn ?? []).includes(current.id))
      .every(check);
    onPath.delete(current.id);
    return fine;
  };
  return check(step);
}

/**
 * Whether the caller may call the tool a step dispatches to.
 *
 * ToolContext.allowedTools is a contract on every tool that fans out to other tools: it must not
 * reach outside the caller's grant. This one dispatches a tool name the MODEL wrote into a plan,
 * so without the check a step could name anything the tier gate happens to permit.
 * ...but the lean tool catalog withholds the direct capability tools from the turn and lets the
 * orchestrator pull one in with load_tool, so the grant alone is narrower than the caller's real
 * reach: checking it by itself refused every `direct` step naming a normal tool. The loadable set
 * must come from the CALLER though, not from the config: the runtime narrows a turn's tool mode
 * on the fly — a source- or artifact-sensitive turn is downgraded to orchestration_only — and
 * reading the deployment's configured mode here handed those turns back every direct tool the
 * runtime had just taken away, through a plan step.
 */
export function stepToolReachable(tool: string, ctx: ToolContext): boolean {
  return !ctx.allowedTools
    || ctx.allowedTools.includes(tool)
    || (ctx.loadableTools ?? []).includes(tool);
}

/**
 * Whether a reuse or direct step reaches outside the workspace when it runs: a reuse step that will
 * run a configured workflow (whose agents may gather), or a direct step calling a web tool the turn
 * may call. Only a step that really dispatches counts, read through dispatchFor and runStep's own
 * reach check. A reuse step naming no workflow is handed back to the orchestrator, one naming a
 * workflow that does not resolve gets a routing miss before anything runs, and a direct fetch is
 * refused on every turn the judge flagged, whose tool mode (orchestration_only) offers no web tool
 * and loads none. Each used to count regardless, which exempted every step of its plan: the
 * 2f31f387 step, placed after one of them, ran on web_coder again.
 */
async function stepReachesOutside(plan: TurnPlan, step: TurnPlanStep, ctx: ToolContext): Promise<boolean> {
  if (step.kind === "delegate") return false;
  const dispatch = dispatchFor(plan, step, new Map());
  if ("manual" in dispatch || !stepToolReachable(dispatch.tool, ctx)) return false;
  if (step.kind === "direct") return isWebReachingToolName(dispatch.tool);
  // Imported here rather than at the top: the catalog loads the turn runtime, and only a reuse
  // step on a turn the judge flagged ever asks.
  const { workflowReferenceRuns } = await import("./workflow-catalog.js");
  return workflowReferenceRuns(String(dispatch.args["name"] ?? ""), ctx);
}

/**
 * Whether the plan may have an evidence gather point, on a turn the up-front judge said needs
 * outside facts: some delegate step names an agent that works only from the text it is handed, and
 * nothing in the plan reaches outside the workspace by itself — no delegate step naming an agent
 * that can, naming none or naming one the catalog does not know, and no reuse or direct step that
 * will (stepReachesOutside). The whole plan decides, not the round: a gathering step the scheduler
 * reaches later still means the plan gathers, and every step keeps the agent it names.
 */
async function planMayGather(plan: TurnPlan, ctx: ToolContext): Promise<boolean> {
  const delegates = plan.steps.filter((step) => step.kind === "delegate");
  if (batchEvidenceGatherPoint(ctx, delegates.map((step) => step.agent)) < 0) return false;
  for (const step of plan.steps) {
    if (await stepReachesOutside(plan, step, ctx)) return false;
  }
  return true;
}

/**
 * The gather point among the steps the scheduler is about to dispatch together: the first delegate
 * step naming an agent that works only from handed text, or undefined when the batch has none.
 */
function batchGatherPoint(batch: readonly TurnPlanStep[], ctx: ToolContext): string | undefined {
  const delegates = batch.filter((step) => step.kind === "delegate");
  const index = batchEvidenceGatherPoint(ctx, delegates.map((step) => step.agent));
  return index >= 0 ? delegates[index]!.id : undefined;
}

/**
 * The progress message for a step that came back (agent/turn-progress.ts): done or failed, what it
 * produced, what runs beside it and the next step not yet started. A step handed back to the
 * orchestrator (manual) did not run and posts nothing.
 */
function reportStepProgress(
  plan: TurnPlan,
  step: TurnPlanStep,
  run: StepRun,
  statuses: ReadonlyMap<string, TurnPlanStepStatus>,
  stillOut: ReadonlySet<string>,
  report: NonNullable<ToolContext["reportProgress"]>,
): void {
  if (run.status !== "done" && run.status !== "failed") return;
  const next = plan.steps.find((other) => other.id !== step.id && !stillOut.has(other.id) && (statuses.get(other.id) ?? "pending") === "pending");
  const files = progressFileNames(run.artifacts);
  report({
    kind: "step",
    step: progressStepOf(step),
    position: plan.steps.findIndex((other) => other.id === step.id) + 1,
    total: plan.steps.length,
    outcome: run.status,
    ...(run.status === "done" && run.result ? { result: run.result } : {}),
    ...(files.length ? { files } : {}),
    ...(run.status === "failed" && run.detail ? { reason: run.detail.slice(0, 160) } : {}),
    running: plan.steps.filter((other) => stillOut.has(other.id)).map(progressStepOf),
    ...(next ? { next: progressStepOf(next) } : {}),
  });
}

/**
 * Whether a direct step names a tool that needs arguments, and none. It could only fail. A plan said "put
 * the shorter version on the stage" that way, and the answer then took the mail that the next step had
 * sent for one that had not gone out. It stays a step of that tool: nobody has done it before the tool ran.
 */
function lacksArguments(step: TurnPlanStep): boolean {
  const required = step.kind === "direct" && step.tool ? getTool(step.tool)?.parameters?.["required"] : undefined;
  return Object.keys(step.toolArgs ?? {}).length === 0 && Array.isArray(required) && required.length > 0;
}

/** Dispatch one step to the tool that already knows how to run that kind of work. */
async function runStep(plan: TurnPlan, step: TurnPlanStep, results: ReadonlyMap<string, string>, ctx: ToolContext): Promise<StepRun> {
  const dispatch = dispatchFor(plan, step, results);
  if ("manual" in dispatch) return { status: "manual", detail: dispatch.manual };
  /**
   * Stamped on every outcome below, so nothing dispatched goes unreported to the turn. A delegation
   * carries the agents its own result named: a step that names no agent is routed, and the
   * architect fallback may answer it with an ephemeral agent, so who ran cannot be read from the
   * turn's grant (agent/directive-agent.ts). Read from a delegation's result only, never from
   * another tool's, whose metadata may come from a remote endpoint.
   */
  const made = (success: boolean, workflowNotFound = false, metadata?: Record<string, unknown>): StepRun["call"] => ({
    tool: dispatch.tool,
    success,
    ...(workflowNotFound ? { workflowNotFound: true } : {}),
    ...(dispatch.tool === "delegate_to_agent" ? delegationAgentsOf(metadata) : {}),
  });
  if (!stepToolReachable(dispatch.tool, ctx)) {
    return { status: "failed", detail: `'${dispatch.tool}' is not in this agent's allowed tool set` };
  }
  if (lacksArguments(step)) {
    return { status: "manual", detail: `the plan gives no \`toolArgs\` for \`${dispatch.tool}\` — call it yourself` };
  }

  try {
    // A plan's result is the last word before the answer, and a step's goes to the next one: a draft shown here is not sent back.
    const onStage = currentRequestContext()?.stageResults;
    if (onStage) onStage.looked = true;
    // The step tells its own progress (reportStepProgress): its delegation, and whatever runs inside
    // it, post no milestone of their own.
    const result = await executeTool(dispatch.tool, dispatch.args, withoutProgressMilestones(ctx));
    // Forwarded like the artifacts below, and from a failed step as well: which calls failed on the
    // way is what tells a recovery onto another path apart from the path the step asked for.
    const stepToolFailures = result.metadata?.["specialistToolFailures"];
    const failures = {
      ...(Array.isArray(stepToolFailures) && stepToolFailures.length > 0 ? { toolFailures: stepToolFailures } : {}),
      ...(result.metadata ? { executionMetadata: result.metadata } : {}),
    };
    // Refused as the plan has it, with how the person wants it instead: nothing failed, and a retry
    // would ask for the old one again. The orchestrator has their words, so the call is its to make.
    if (isWantedDifferently(result.metadata)) {
      return {
        status: "manual",
        detail: "the user wants this differently, as they said in their message: make the call yourself the way they want it",
        call: made(false),
      };
    }
    if (!result.success) {
      return {
        status: "failed",
        detail: (result.error ?? "step failed").slice(0, 300),
        call: made(false, false, result.metadata),
        ...failures,
        // A workflow stopped by a step whose run masked figures, and by nothing else
        // (tools/workflow-catalog.ts): the step failed for the same reason as the branch below.
        ...(result.metadata?.["blockedByMaskedFigures"] === true ? { maskedFigures: true as const } : {}),
      };
    }
    // A DELEGATION CAN FAIL ON A SUCCESSFUL ToolResult. delegate_to_agent returns success:true and
    // carries the verdict in metadata: the sub-agent's own <final_answer status="failure">, a
    // partial fallback, or a terminalState that is not "completed". Reading only the boolean
    // recorded such a step as `done` and carried its "I could not verify X" text into the dependent
    // steps as the evidence they were waiting for — with metadata.failed 0, so the turn synthesized
    // over it and the failed-research backstop never armed. The direct path relabels these
    // TASK FAILED (tool-result-format.ts) and the disposition classifier reads the same fields.
    if (step.kind === "delegate") {
      const meta = result.metadata ?? {};
      const terminalState = typeof meta["terminalState"] === "string" ? String(meta["terminalState"]) : undefined;
      const outcome = typeof meta["delegationOutcome"] === "string" ? String(meta["delegationOutcome"]) : undefined;
      const partial = outcome === "partial";
      if (meta["delegationSucceeded"] === false || outcome === "failure" || (!partial && terminalState && terminalState !== "completed")) {
        return {
          status: "failed",
          detail: `the specialist reported failure (${outcome ?? terminalState ?? "no usable result"})`,
          call: made(false, false, result.metadata),
          ...failures,
        };
      }
    }
    // A workflow that does not exist comes back SUCCESSFUL: run_workflow deliberately returns a
    // routing miss rather than an error (audit bd3d60dc), flagged as workflowNotFound. Taken at
    // face value the step was recorded `done`, counted in "N/N completed", and its "no saved
    // workflow matches…" prose was carried into the dependent steps as though it were research.
    if (step.kind === "reuse" && result.metadata?.["workflowNotFound"] === true) {
      return {
        status: "failed",
        detail: `no workflow named "${step.workflow}" exists — re-record the step with a real workflow name, or make it a delegate step`,
        call: made(true, true),
        ...failures,
      };
    }
    // Artifacts have to be forwarded explicitly: collectTurnArtifactAttachments walks the metadata
    // of the turn's TOOL MESSAGES, and a step's result is not one — it is a nested call inside this
    // tool. Dropping them leaves the user told a deck was built with nothing to download, and lets
    // the auto-build fire again for work already done. parallel_delegate and run_task_graph
    // aggregate the same way.
    const stepArtifacts = result.metadata?.["artifacts"];
    const forwardedArtifacts = Array.isArray(stepArtifacts) && stepArtifacts.length > 0 ? { artifacts: stepArtifacts } : {};
    // The same for the stage, which the interface draws from the turn's tool messages (agent/stage.ts surfacesOf): dropped
    // here, the answer said "the draft is ready" beside an empty stage.
    const surface = dispatch.tool === STAGE_TOOL ? result.metadata?.["stageSurface"] : undefined;
    // A STEP WHOSE FIGURES WERE MADE UP IS NOT A RESULT. Its run stated figures that no tool of it
    // returned, and they came back masked (agent/delegated-run-record.ts). In review such a coder
    // step came back partial, was recorded `done`, and its masked text went to the next step under
    // "RESULTS THIS STEP DEPENDS ON — use them; do not re-derive", while the report said every
    // step had run. It fails instead: nothing builds on it, and the report says what it lacks. Its
    // files still go up, so the turn can name them as written but not run successfully.
    if (unbackedFiguresMasked(readExecutionRecord(result.metadata?.["specialistExecutions"]))) {
      return {
        status: "failed",
        detail: `its run stated figures no tool returned (masked as ${UNOBSERVED_FIGURE_MARKER}), so they were not computed: `
          + "do not supply them, and do not run this step again this turn",
        call: made(true, false, result.metadata),
        ...forwardedArtifacts,
        ...failures,
        maskedFigures: true,
      };
    }
    return {
      status: "done",
      result: result.output,
      call: made(true, false, result.metadata),
      ...forwardedArtifacts,
      ...(surface ? { surface } : {}),
      ...failures,
    };
  } catch (err) {
    return {
      status: "failed",
      detail: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
      call: made(false),
    };
  }
}

registerTool({
  name: "execute_plan",
  description:
    "Execute the plan you recorded with record_plan: runs its steps in dependency order, running a parallelGroup concurrently, "
    + "dispatching each step by its kind — `delegate` steps to the specialist, `reuse` steps to the named workflow, `direct` steps "
    + "to the tool the step names — and passing each result to the steps that declared a dependency on it. It hands every step's "
    + "result back to you, which is what you write the final answer from. A `direct` step with no tool stays yours: it reports those "
    + "(and anything waiting on them), and once you have done them, call execute_plan again with completed:[\"<their ids>\"] to run "
    + "the steps that were waiting. Use this instead of re-issuing the plan's steps "
    + "as separate tool calls; the plan's order and parallelism are then actually honoured rather than reconstructed. "
    + "When the user sends a message while steps run, it returns at once, PAUSED, with the steps still running: "
    + "call it again to carry on, with stop or drop to end steps the message makes unwanted, tell for a step that carries on "
    + "differently, and add for new work, which starts at once beside the steps still running.",
  parameters: {
    type: "object",
    properties: {
      completed: {
        type: "array",
        items: { type: "string" },
        description: "Ids of steps you have since done yourself (the ones reported as YOURS TO DO). They are marked complete so the steps waiting on them can run.",
      },
      retry: {
        type: "array",
        items: { type: "string" },
        description: "Ids of failed (or dropped) steps to attempt again.",
      },
      stop: {
        type: "array",
        items: { type: "string" },
        description: "Ids of RUNNING steps to wrap up now: each ends after its current action and keeps what it has. A step not started yet is dropped instead.",
      },
      drop: {
        type: "array",
        items: { type: "string" },
        description: "Ids of steps the user no longer wants: a running one is cancelled, a finished one's result is discarded (files it wrote stay in the workspace), one not started never runs. Steps depending on them are dropped with them.",
      },
      tell: tellParameterSchema("step"),
      add: {
        type: "array",
        description: "New steps for work the plan does not have yet, in record_plan's step form. Each starts beside the steps still running as soon as "
          + "the steps in its dependsOn are done (at once when it has none), and holds none of the plan's own steps back; the steps already in the plan "
          + "are not listed again. To replace a step, drop it and add its replacement in the same call.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Optional; a new id, for another added step's dependsOn." },
            description: { type: "string", description: "What the step does." },
            kind: { type: "string", enum: ["delegate", "reuse", "direct"] },
            agent: { type: "string", description: "The specialist a delegate step goes to." },
            workflow: { type: "string", description: "The workflow a reuse step runs." },
            tool: { type: "string", description: "The tool a direct step calls." },
            toolArgs: { type: "object", description: "The direct step's tool arguments." },
            dependsOn: { type: "array", items: { type: "string" }, description: "Ids of steps whose results it needs." },
            deliverable: deliverableParameterSchema("delegate_step"),
          },
          required: ["description"],
        },
      },
      objective: {
        type: "string",
        description: "The plan's objective restated, when the user's message changed what the work is for. The steps that start from now on read it.",
      },
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const stored = await loadTurnPlan(ctx.sessionId);
    if (!stored) {
      return fail("No plan recorded this turn. Call record_plan first, then execute_plan.");
    }
    // A PLAN BELONGS TO THE TURN THAT RECORDED IT. The slot outlives the turn (session TTL) and
    // nothing clears it, so a later turn calling execute_plan without record_plan reloaded the last
    // turn's plan WITH its outcomes, dispatched nothing because every step was already done, and
    // handed back the OLD turn's results under "Every step has run — synthesize the final answer
    // from the results above": stale evidence answering a question it was never about.
    const recordedAt = Date.parse(stored.createdAt);
    if (ctx.turnStartedAt !== undefined && Number.isFinite(recordedAt) && recordedAt < ctx.turnStartedAt) {
      return fail("The stored plan was recorded in an EARLIER turn, so it is not this turn's plan and its results are not this turn's evidence. Call record_plan for what you are doing now, then execute_plan.");
    }
    // ADD: work the user's message asks for, joined to the plan while its steps run. Adding it by
    // re-recording the plan meant listing every step again, and a running step the model left out was
    // cancelled: in the steering lab (2026-12-10) it left out the running step in two runs of three,
    // and lost a text that was all but written. Added steps start at once, beside the running ones
    // (below), and a restated objective is what the steps that start from now on read.
    const addition = appendTurnPlanSteps(stored, args["add"]);
    const objective = readPlanObjective(args["objective"]);
    const plan: TurnPlan = objective ? { ...addition.plan, objective } : addition.plan;
    if (plan.steps.length === 0) {
      // Reachable without the model doing anything odd: normalizeTurnPlan drops any step it cannot
      // read a description from, so a whole plan can normalize to nothing. Reported as finished, it
      // told the orchestrator to write the final answer for a plan that never existed.
      return fail("The recorded plan has no steps — record_plan could not read any. Re-record it with a description on each step.");
    }
    const cycle = planCycle(plan);
    if (cycle.length > 0) {
      return fail(`The plan's dependsOn edges form a cycle (${cycle.join(" -> ")}), so it has no run order. Re-record it without the cycle.`);
    }

    const byId = new Map(plan.steps.map((step) => [step.id, step]));
    const statuses = new Map<string, TurnPlanStepStatus>(
      (plan.outcomes ?? []).map((outcome) => [outcome.id, outcome.status]),
    );
    const details = new Map<string, string>((plan.outcomes ?? []).flatMap((o) => (o.detail ? [[o.id, o.detail]] : [])));
    // Seeded from the store, so a resumed call can still feed an earlier step's output into a
    // dependent — and still report it. Results the first call held only in memory were lost.
    const results = new Map<string, string>((plan.outcomes ?? []).flatMap((o) => (o.result ? [[o.id, o.result]] : [])));
    const artifacts: unknown[] = [];
    const stageSurfaces: unknown[] = [];
    const specialistToolFailures: unknown[] = [];
    // The code each dispatched step's run executed (see parallel_delegate).
    const stepExecutions = createFanOutExecutionRecords();
    // The steps of this call that failed only because their run masked figures. The turn reads the
    // plan's failure as theirs only when every failed step is one of them (agent/runtime.ts): a
    // research step that really failed beside a masked coder step keeps the failure path armed.
    const maskedSteps: string[] = [];

    // THE RESUME PATH. Without these a `manual` step is terminal: it is not `pending`, so it is
    // never re-offered, and it never settles, so its dependents stay blocked for good. The tool
    // told the orchestrator to do the step and call again, and calling again could not do
    // anything — every later call returned byte-identical output while the plan never finished.
    const idList = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
    const unknownIds: string[] = [];
    const accept = (ids: string[], from: (status: TurnPlanStepStatus) => boolean, to: TurnPlanStepStatus, detail: string): string[] => {
      const applied: string[] = [];
      for (const id of ids) {
        if (!byId.has(id)) { unknownIds.push(id); continue; }
        if (!from(statuses.get(id) ?? "pending")) continue;
        statuses.set(id, to);
        details.set(id, detail);
        applied.push(id);
      }
      return applied;
    };
    // BUDGET FIRST, RETRY SECOND. The per-turn spend is derived from the steps that have already
    // been dispatched, so deriving it after `retry` moved a failed step back to pending would
    // forget that step's dispatch and hand the caller a fresh budget every time it retried.
    // Seeded from the TURN's own tally where the caller exposes it, so a plan cannot spend a second
    // full budget after the orchestrator has already spent one by hand.
    const spent = new Map<string, number>();
    for (const step of plan.steps) {
      const status = statuses.get(step.id) ?? "pending";
      if (status !== "done" && status !== "failed") continue;
      const tool = dispatchTargetOf(step);
      if (tool) spent.set(tool, (spent.get(tool) ?? 0) + 1);
    }

    const marked = accept(idList(args["completed"]), (status) => status !== "done" && status !== "running", "done", "done by the orchestrator");
    const retried = accept(idList(args["retry"]), (status) => status === "failed" || status === "manual" || status === "dropped", "pending", "retried");
    for (const id of retried) details.delete(id);

    // STEPS STILL RUNNING FROM A CALL THAT PAUSED for the user's message (agent/steering-checkpoint.ts).
    // That call returned with them running and left them held; this one collects them before it runs
    // anything after them. A step stored as running with nothing held is one an interrupted call left
    // behind, and runs again. A held run whose step is no longer running here (record_plan changed
    // or removed it) has nobody to report to, and is cancelled.
    const inFlight = new Map<string, CheckpointMember<{ step: TurnPlanStep; run: StepRun }>>();
    const priorPause = takePausedFanOut<{ step: TurnPlanStep; run: StepRun }>(ctx.sessionId, "execute_plan");
    for (const member of priorPause?.members.values() ?? []) {
      if (statuses.get(member.id) === "running" && member.ending !== "drop") inFlight.set(member.id, member);
      else member.drop();
    }
    for (const [id, status] of statuses) if (status === "running" && !inFlight.has(id)) statuses.set(id, "pending");

    // execute_plan dispatches from INSIDE one tool call, so the turn loop's per-turn caps never see
    // any of it. Left unbounded, a 12-step plan fans out 12 times in a turn that believes it allows
    // 5 — and capping only `delegate` steps left run_workflow's own limit of 2 just as open, since a
    // `reuse` step is a run_workflow call by another name. Every step is now charged to the tool it
    // actually dispatches, against that tool's own limit.
    let capHit: string | null = null;
    const spentOnTurn = (tool: string): number =>
      Math.max(spent.get(tool) ?? 0, ctx.getTurnToolCallCount?.(tool) ?? 0);

    // A deferral spends a round without dispatching, so a fixed ceiling under-ran a plan that hit
    // its budget a few times — and the leftovers were then labelled as waiting on something.
    const maxRounds = Math.max(MAX_ROUNDS, plan.steps.length * 2 + 4);
    let exitReason: "settled" | "rounds" | "aborted" = "settled";
    const ran: string[] = [];
    /** Dispatched successfully IN THIS CALL — what the turn may add to its own counters. */
    const dispatchedOk: string[] = [];
    /** Tool-less final steps reported as done because they ARE the reply — named, so the model does them. */
    const replySteps: string[] = [];
    /** Every call this run made, reported so the TURN applies its own accounting to each. */
    const nestedCalls: NestedToolCall[] = [];

    // STOP AND DROP: what the user's message made unwanted. A dropped step is cancelled if it runs,
    // loses its result if it finished, and never runs if it had not started; the steps depending on
    // it go with it, since they would build on what was discarded. A stopped step wraps up and keeps
    // what it has (CheckpointMember.stop); one that has not started has nothing to keep, and is
    // dropped instead. A dropped run was dispatched, so its call is reported, as one that delivered
    // nothing.
    const droppedNow: string[] = [];
    const stoppedNow: string[] = [];
    const dropStep = (id: string, detail: string): void => {
      const member = inFlight.get(id);
      // What it wrote stays in the workspace, and is named. A step that never ran here wrote nothing;
      // the last run under its id may be another step's, from the plan a revision replaced.
      const ran = member !== undefined || statuses.get(id) === "done" || statuses.get(id) === "failed";
      const files = member ? filesWrittenBy(member.token) : ran ? filesOfLastRun(ctx.sessionId, "execute_plan", id) : [];
      if (member) {
        member.drop();
        inFlight.delete(id);
        const tool = dispatchTargetOf(byId.get(id)!);
        if (tool) nestedCalls.push({ tool, success: false });
      } else if (statuses.get(id) === "done" || statuses.get(id) === "failed") {
        // Finished: what it shared goes with its result.
        void discardFinishedRun(ctx.sessionId, "execute_plan", id);
      }
      statuses.set(id, "dropped");
      details.set(id, `${detail}${droppedFilesClause(files)}`);
      results.delete(id);
      droppedNow.push(id);
    };
    const toDrop = new Set<string>();
    for (const id of idList(args["drop"])) {
      if (!byId.has(id)) { unknownIds.push(id); continue; }
      if (statuses.get(id) !== "dropped") toDrop.add(id);
    }
    for (const id of idList(args["stop"])) {
      if (!byId.has(id)) { unknownIds.push(id); continue; }
      const member = inFlight.get(id);
      if (member) {
        member.stop();
        stoppedNow.push(id);
      } else if ((statuses.get(id) ?? "pending") === "pending") {
        toDrop.add(id);
      }
    }
    for (const id of toDrop) dropStep(id, DROPPED_DETAIL);
    for (const step of dependentsOf(plan, new Set(toDrop))) {
      if (statuses.get(step.id) === "dropped") continue;
      const on = (step.dependsOn ?? []).find((dep) => toDrop.has(dep) || droppedNow.includes(dep));
      dropStep(step.id, `dropped with ${on ?? "a dropped step"}, which it depends on`);
    }

    // TELL: what the user's message changes for a step that carries on. The running steps have not
    // read the message (agent/steering-checkpoint.ts), so the note is all a step learns of it. After
    // stop and drop: a step this call ends is told nothing, and is not reported as missed.
    const tell = applyTell(inFlight.values(), args);
    const notTold: string[] = [];
    for (const id of tell.missed) {
      if (stoppedNow.includes(id) || droppedNow.includes(id)) continue;
      if (byId.has(id) || id === "*" || id === "all") notTold.push(id);
      else if (!unknownIds.includes(id)) unknownIds.push(id);
    }
    /** Steps that finished without reading a note sent to them, in this call or the one before. */
    const noteUnread: string[] = [];
    if (priorPause) {
      logAudit("steering_checkpoint_resumed", {
        tool: "execute_plan",
        stopped: stoppedNow.length,
        dropped: droppedNow.length,
        told: tell.told.length,
        added: addition.added.length,
      }, { sessionId: ctx.sessionId, severity: "info" });
    }

    // Steps the delegate budget has deferred. Held out of the frontier rather than breaking the
    // loop: planFrontier hands back ONE step per round unless a parallelGroup widens it, so
    // stopping at the first capped delegate abandoned everything behind it — including `direct`
    // and `reuse` steps the delegate budget does not govern, and the orchestrator's own steps,
    // which were then never reported as YOURS TO DO.
    const deferred = new Set<string>();
    let blocked: ReturnType<typeof planFrontier>["blocked"] = [];
    // On a turn the judge flagged, the plan's evidence gather point: the first step naming an agent
    // that works only from handed text that the scheduler DISPATCHES, picked as its batch goes out.
    // The scheduler runs a plan by its dependsOn edges, not in the order the model listed the
    // steps. Picked from the list, it could fall on a final build whose report step ran first,
    // exempt and without evidence, before the build itself was sent to research: neither
    // deliverable was made.
    // A step waiting on the orchestrator's own work, or deferred by the delegate budget, is not
    // dispatched and so does not hold it either. Without a verdict nothing here is even asked.
    const mayGather = ctx.turnEvidence?.required === true && await planMayGather(plan, ctx);
    let gatherPointId: string | undefined;

    // A MESSAGE FROM THE USER PAUSES THE WAIT (agent/steering-checkpoint.ts). Checked before steps
    // go out and raced against the steps running: the call returns with them still running, and
    // the orchestrator reads the message before anything else is dispatched.
    const watch = watchSteering(ctx);
    let steered = false;
    let round = 0;

    /** The steps of `steps` the per-turn budget still allows; the rest are deferred. */
    const affordable = (steps: readonly TurnPlanStep[]): TurnPlanStep[] => steps.filter((step) => {
      const tool = lacksArguments(step) ? null : dispatchTargetOf(step);
      const limit = tool ? getPerTurnToolCallLimit(tool) : undefined;
      if (!tool || limit === undefined) return true;
      if (spentOnTurn(tool) >= limit) { capHit = tool; deferred.add(step.id); return false; }
      spent.set(tool, spentOnTurn(tool) + 1);
      return true;
    });
    // The steps out right now, for each finished step's progress message: statuses hold a step as
    // running until the loop below collects it, after its progress message went out.
    const out = new Set(inFlight.keys());
    /** Start `batch` beside whatever runs: each step a member the next message can pause for. */
    const launch = (batch: readonly TurnPlanStep[]): void => {
      for (const step of batch) {
        statuses.set(step.id, "running");
        out.add(step.id);
      }
      if (mayGather && gatherPointId === undefined) gatherPointId = batchGatherPoint(batch, ctx);
      // The per-agent repeat cap is 2 per turn, so a parallelGroup of three steps sharing one
      // specialist was refused at the third. Raised for parallel batches only, the same three steps
      // as a sequence still were (nightly lab 2026-10-30: one page per step, all content_writer).
      // Every batch now gets room for its own steps on top of what each agent has already run.
      const batchCtx = withScheduledDelegationAllowance(
        ctx,
        batch.map((step) => (step.kind === "delegate" ? step.agent : undefined)),
        batch.length,
      );
      // A step reads the plan as it stands: a dropped step is no longer one of its siblings
      // (buildRestOfPlan), so a step added in its place is not shown the work it replaces.
      const current: TurnPlan = { ...plan, steps: plan.steps.filter((other) => statuses.get(other.id) !== "dropped") };
      for (const step of batch) {
        inFlight.set(step.id, startCheckpointMember(
          step.id,
          step.description,
          withTurnGatherRole(batchCtx, step.id === gatherPointId),
          (memberCtx) => runStep(current, step, results, memberCtx).then((run) => {
            out.delete(step.id);
            // A dropped step tells nothing: the user cancelled it.
            if (ctx.reportProgress && !memberCtx.signal?.aborted) reportStepProgress(plan, step, run, statuses, out, ctx.reportProgress);
            return { step, run };
          }),
          "execute_plan",
        ));
      }
    };

    // WHAT STARTS NEXT. The plan's own steps keep its order: its next batch starts once none of its
    // own steps runs (planFrontier). A step added while it ran (`add`, plan.joined) runs beside it:
    // it starts as soon as the steps it depends on are done, whatever else runs, and holds none of
    // the plan's own steps back. Waiting for every running step before starting anything made the
    // plan's next step wait for an added one too (steering lab 2026-12-10: the next step started
    // 37 s after the step before it had finished, when the added step did).
    const joined = new Set(plan.joined ?? []);
    const startable = (): TurnPlanStep[] => {
      const planIdle = [...inFlight.keys()].every((id) => joined.has(id));
      const frontier = planIdle ? planFrontier(plan, statuses, deferred) : undefined;
      if (frontier) blocked = frontier.blocked;
      const wanted = (frontier?.batch ?? []).filter((step) => !joined.has(step.id));
      for (const step of plan.steps) {
        if (!joined.has(step.id) || deferred.has(step.id) || (statuses.get(step.id) ?? "pending") !== "pending") continue;
        if ((step.dependsOn ?? []).every((dep) => statuses.get(dep) === "done")) wanted.push(step);
      }
      return wanted;
    };

    /** Take one finished step's outcome into the statuses, the results and the report. */
    const collect = (member: CheckpointMember<{ step: TurnPlanStep; run: StepRun }>, { step: ranStep, run }: { step: TurnPlanStep; run: StepRun }): void => {
      inFlight.delete(member.id);
      out.delete(member.id);
      if (statuses.get(member.id) !== "dropped") noteUnread.push(...unreadNoteIds([member]));
      // The plan's own step: a run held across a re-recorded plan carries the step it started as.
      const step = byId.get(ranStep.id) ?? ranStep;
      if (run.surface) stageSurfaces.push(run.surface);
      if (statuses.get(step.id) === "dropped") {
        if (run.call) nestedCalls.push({ ...run.call, success: false });
        return;
      }
      if (run.call) nestedCalls.push(run.call);
      if (member.ending === "stop" && run.status === "failed") {
        // Wrapped up at the user's request with nothing usable: what they asked for, not a failure.
        statuses.set(step.id, "dropped");
        details.set(step.id, `wrapped up at the user's request before it had a usable result${droppedFilesClause(filesWrittenBy(member.token))}`);
        results.delete(step.id);
        if (run.artifacts) artifacts.push(...markedWithStep(run.artifacts, "sourceStep", step.id));
        return;
      }
      if (run.status === "done") dispatchedOk.push(step.id);
      if (run.status === "manual" && isPartOfTheReply(plan, step)) {
        statuses.set(step.id, "done");
        details.set(step.id, "reasoning step — nothing to dispatch; it is the answer you write next");
        replySteps.push(step.id);
        return;
      }
      statuses.set(step.id, run.status);
      if (member.ending === "stop" && run.status === "done") details.set(step.id, "wrapped up early at the user's request; the result is what it had by then");
      else if (run.detail) details.set(step.id, run.detail);
      if (run.result) results.set(step.id, run.result);
      if (run.artifacts) artifacts.push(...markedWithStep(run.artifacts, "sourceStep", step.id));
      if (run.toolFailures) specialistToolFailures.push(...markedWithStep(run.toolFailures, "step", step.id));
      stepExecutions.add(run.executionMetadata, step.agent);
      if (run.status === "failed" && run.maskedFigures) maskedSteps.push(step.id);
      if (run.status === "done" || run.status === "failed") ran.push(step.id);
    };

    try {
      for (;;) {
        // The turn can be cancelled mid-plan; without this the scheduler walks the rest of it and
        // dispatches specialists nobody is waiting for any more. The steps out were cancelled with
        // it, and what they hand back is collected.
        if (ctx.signal?.aborted) {
          exitReason = "aborted";
          for (const member of [...inFlight.values()]) collect(member, await member.promise);
          break;
        }
        // Each start is a round; past the limit nothing more starts, and what runs is collected.
        const wanted = round < maxRounds ? startable() : [];
        if (wanted.length > 0) {
          if (watch?.hasArrived()) { steered = true; break; }
          round++;
          const batch = affordable(wanted);
          if (batch.length > 0) {
            if (round === maxRounds) exitReason = "rounds";
            launch(batch);
          }
        }
        if (inFlight.size === 0) {
          // Nothing runs: done, or every step wanted was deferred and the next look skips it.
          if (wanted.length === 0) break;
          continue;
        }
        // The first step back is collected at once, and what it unblocks starts beside the rest.
        const members = [...inFlight.values()];
        const first = await untilSettledOrSteered(
          Promise.race(members.map((member) => member.promise.then((outcome) => ({ member, outcome })))),
          watch,
        );
        if (first === STEERED) { steered = true; break; }
        collect(first.member, first.outcome);
      }
    } finally {
      watch?.dispose();
    }
    // Held for the call that collects them (agent/steering-checkpoint.ts); each message pauses once.
    if (steered) {
      holdPausedFanOut(ctx.sessionId, { tool: "execute_plan", members: inFlight as Map<string, CheckpointMember<unknown>>, pausedAt: Date.now() });
      markSteeringAnnounced(ctx);
    }

    // THE REPORTED RESULTS, each with its share of the budget, in plan order. Past as many results
    // as the budget gives REPORTED_RESULT_MIN_CHARS each, the rest are counted, not shown.
    const withResult = plan.steps.filter((step) => statuses.get(step.id) === "done" && results.get(step.id));
    const shownCount = Math.min(withResult.length, Math.floor(REPORTED_RESULTS_TOTAL_CHARS / REPORTED_RESULT_MIN_CHARS));
    const shares = shareResultBudget(withResult.slice(0, shownCount).map((step) => results.get(step.id)!.length), REPORTED_RESULTS_TOTAL_CHARS);
    const shown = new Map<string, string>(withResult.slice(0, shownCount).map((step, k) => [step.id, clipResult(results.get(step.id)!, shares[k]!)]));
    const omitted = withResult.length - shownCount;

    const finalOutcomes: TurnPlanStepOutcome[] = plan.steps.map((step) => {
      const status = statuses.get(step.id) ?? "pending";
      const detail = details.get(step.id);
      const result = results.get(step.id);
      return {
        id: step.id,
        status,
        ...(detail ? { detail } : {}),
        // What the report showed, so a resumed call reports the same text (clipResult).
        ...(result ? { result: shown.get(step.id) ?? clipResult(result, STORED_UNREPORTED_RESULT_CHARS) } : {}),
      };
    });
    await persistTurnPlan(ctx.sessionId, { ...plan, outcomes: finalOutcomes });

    const done = finalOutcomes.filter((o) => o.status === "done");
    const failed = finalOutcomes.filter((o) => o.status === "failed");
    const manual = finalOutcomes.filter((o) => o.status === "manual");
    const pending = finalOutcomes.filter((o) => o.status === "pending");
    const droppedSteps = finalOutcomes.filter((o) => o.status === "dropped");
    // A dependency the plan never defined can never be satisfied — that is a malformed plan, not
    // work in progress, and it must not be reported as a finished one.
    const malformed = blocked.filter((b) => b.kind === "missing");
    const outstanding = failed.length + manual.length + pending.length;

    logAudit("plan_executed", {
      agentName: ctx.currentAgentName ?? "main",
      steps: plan.steps.length,
      done: done.length,
      failed: failed.length,
      manual: manual.length,
      pending: pending.length,
      dispatched: ran.length,
      ...(addition.added.length > 0 ? { added: addition.added.length } : {}),
    }, { sessionId: ctx.sessionId, severity: failed.length > 0 || malformed.length > 0 ? "warn" : "info" });
    log.info({ done: done.length, failed: failed.length, manual: manual.length, dispatched: ran.length }, "Plan executed");

    const describe = (list: TurnPlanStepOutcome[]): string => list
      .map((o) => {
        const step = byId.get(o.id);
        return `  - ${o.id} (${step?.kind ?? "?"}) ${step?.description ?? ""}${o.detail ? ` — ${o.detail}` : ""}`;
      })
      .join("\n");
    // What this call was told to stop, ignore or redo, said once in either report.
    const requestLine = [
      addition.added.length > 0 ? `${PLAN_ADDED_LEAD}${addition.added.map((step) => step.id).join(", ")}.` : "",
      addition.refused > 0 ? `${PLAN_NOT_ADDED_LEAD}${addition.refused} step(s).` : "",
      marked.length > 0 ? `${PLAN_MARKED_DONE_LEAD}${marked.join(", ")}.` : "",
      retried.length > 0 ? `${PLAN_RETRIED_LEAD}${retried.join(", ")}.` : "",
      stoppedNow.length > 0 ? `${PLAN_STOPPED_LEAD}${stoppedNow.join(", ")} — each keeps what it has by then.` : "",
      tellReportLine(tell.told, notTold, noteUnread),
      unknownIds.length > 0 ? `${PLAN_IGNORED_IDS_LEAD}${unknownIds.join(", ")}.` : "",
    ].filter(Boolean).join(" ");

    // PAUSED FOR THE USER'S MESSAGE (agent/steering-checkpoint.ts). Not a plan report: nothing has
    // finished that the answer could be written from, and the steps still running are held for the
    // call that collects them. The model reads the message right after this and picks one of the
    // ways on (PLAN_PAUSE_OPTIONS). Carries the calls and files of the steps that did finish, which
    // no later report repeats.
    if (steered) {
      const running = plan.steps.filter((step) => inFlight.has(step.id));
      logAudit("steering_checkpoint", {
        tool: "execute_plan",
        running: running.length,
        done: done.length,
        pending: pending.length,
        dropped: droppedSteps.length,
      }, { sessionId: ctx.sessionId, severity: "info" });
      const pause = [`${STEERING_PAUSE_LEAD} the steps marked RUNNING keep working while you read it, and have not seen it. Plan: ${done.length}/${plan.steps.length} step(s) completed.`];
      if (running.length > 0) {
        pause.push(`RUNNING:\n${running.map((step) => `  - ${step.id} (${step.kind}${step.agent ? ` ${step.agent}` : ""}) ${step.description} — ${memberState(inFlight.get(step.id)!)}`).join("\n")}`);
      }
      if (pending.length > 0) pause.push(`NOT STARTED:\n${describe(pending)}`);
      if (done.length > 0) pause.push(`DONE:\n${describe(done)}`);
      if (failed.length > 0) pause.push(`FAILED:\n${describe(failed)}`);
      if (manual.length > 0) pause.push(`YOURS TO DO:\n${describe(manual)}`);
      if (droppedSteps.length > 0) pause.push(`DROPPED:\n${describe(droppedSteps)}`);
      if (requestLine) pause.push(requestLine);
      pause.push(PLAN_PAUSE_OPTIONS);
      return {
        success: true,
        output: pause.join("\n\n"),
        metadata: {
          steeringCheckpoint: true,
          steps: plan.steps.length,
          done: done.length,
          runningSteps: running.map((step) => step.id),
          planCreatedAt: plan.createdAt,
          nestedCalls,
          ...(artifacts.length > 0 ? { artifacts } : {}),
          ...(stageSurfaces.length > 0 ? { stageSurfaces } : {}),
          ...(specialistToolFailures.length > 0 ? { specialistToolFailures } : {}),
          ...stepExecutions.metadata(),
        },
      };
    }

    // THE RESULTS THEMSELVES. Naming the steps and then saying "synthesize the answer from their
    // results" is what produces an invented answer: the orchestrator was handed the roll-call and
    // told to write up work it could not see.
    const reported: string[] = [];
    const reportedIds: string[] = [];
    for (const [id, text] of shown) {
      reported.push(formatPlanStepResult(id, byId.get(id)?.description ?? "", defangFramingMarkers(text)));
      reportedIds.push(id);
    }

    const sections = [`Plan: ${done.length}/${plan.steps.length} step(s) completed.`];
    // WHAT IS STILL OWED COMES FIRST (2026-10-05). The results run to 32K and the collapsed history
    // keeps the head of a plan report (all of the latest on its own turn, 2K after it), so a FAILED
    // or YOURS TO DO list printed after them was the part cut off — the model read "every step's
    // result" and not which ones had failed. The outstanding sections below are pushed here; the
    // results after them.
    const resultSections: string[] = [];
    if (done.length > 0) resultSections.push(`COMPLETED:\n${describe(done)}`);
    if (reported.length > 0) {
      resultSections.push(`${PLAN_RESULTS_HEADING}\n\n${reported.join("\n\n")}`
        + (omitted > 0 ? `\n\n${planResultsOmittedNote(omitted)}` : ""));
    }
    if (replySteps.length > 0) {
      // Counted as done because nothing dispatches it — but said plainly, so a step that names
      // real work the model forgot to give a tool ("write the file", "send the mail") is not
      // quietly reported as finished.
      resultSections.push(`${PLAN_FINAL_STEP_HEADING}\n`
        + replySteps.map((id) => `  - ${id} — ${byId.get(id)?.description ?? ""}`).join("\n")
        + `\nIt did not run. If it needs a tool after all (writing a file, sending mail), call that tool now, before answering.`);
    }
    if (failed.length > 0) sections.push(`FAILED — retry with execute_plan({retry:["<id>"]}), reroute, or tell the user:\n${describe(failed)}`);
    if (manual.length > 0) {
      sections.push(`YOURS TO DO — do these now, then call execute_plan({completed:["<id>"]}) with their ids to continue:\n${describe(manual)}`);
    }
    if (droppedSteps.length > 0) {
      sections.push(`DROPPED at the user's request — not run, or stopped and discarded; do not present them as done:\n${describe(droppedSteps)}`);
    }
    if (blocked.length > 0) {
      sections.push(`WAITING — cannot run yet:\n${blocked.map((b) => `  - ${b.step.id} — ${b.reason}`).join("\n")}`);
    }
    // Everything still pending that planFrontier did not name as blocked — a step sitting two hops
    // behind a manual or failed one is in neither list, and so was reported nowhere at all.
    const blockedIds = new Set(blocked.map((b) => b.step.id));
    const stranded = pending.filter((o) => !blockedIds.has(o.id));
    if (stranded.length > 0) {
      // Say which it is. "Waiting further back in the chain" was printed for steps the budget had
      // deferred, for a cancelled turn, and for a scheduler that simply ran out of rounds — none of
      // which are waiting on anything.
      const why = exitReason === "aborted"
        ? "the turn was cancelled before these ran"
        : exitReason === "rounds"
          ? "the scheduler reached its round limit"
          : stranded.every((o) => deferred.has(o.id))
            ? "the per-turn budget was spent before these ran"
            : "waiting further back in the chain";
      sections.push(`NOT RUN — ${why}:\n${describe(stranded)}`);
    }
    if (malformed.length > 0) {
      sections.push(`THE PLAN IS MALFORMED: ${malformed.map((b) => b.step.id).join(", ")} depend on ids the plan never defines, so they can never run. `
        + `Re-record the plan with dependsOn naming real step ids (s1, s2, …), then execute_plan again.`);
    }
    if (capHit) {
      sections.push(`PER-TURN BUDGET REACHED for ${capHit} (${getPerTurnToolCallLimit(capHit)} per turn): the step(s) needing it were not dispatched. `
        + `Narrow the plan, do them yourself, or tell the user what is missing.`);
    }
    sections.push(...resultSections);
    if (requestLine) sections.push(requestLine);
    sections.push(
      outstanding > 0 ? PLAN_CLOSING_OUTSTANDING : PLAN_CLOSING_ALL_RAN,
    );

    // REPORTED, NOT THROWN. The turn replaces a failed tool's output with "Error: <error>", so
    // returning success:false for a plan with one failed step discarded the whole report — the
    // successful steps' results, which step failed, and the retry instruction — leaving the model
    // with a bare "1 plan step(s) failed" and no way to act on it. The plan RAN; what happened to
    // each step is in the report, and the turn's disposition classifier reads metadata.failed, so
    // the failure still classifies as one. run_workflow does the same for a routing miss (audit
    // bd3d60dc) and for the same reason.
    return {
      success: true,
      output: sections.join("\n\n"),
      metadata: {
        // The turn's post-orchestration classifier keys on this. execute_plan is an orchestration
        // result ONE LEVEL UP — it dispatches the delegations and workflows whose result shapes
        // that classifier recognizes, so its own result carries none of them.
        planExecution: true,
        steps: plan.steps.length,
        done: done.length,
        failed: failed.length,
        manual: manual.length,
        pending: pending.length,
        ...(droppedSteps.length > 0 ? { dropped: droppedSteps.length } : {}),
        executed: ran,
        // The steps whose results the report carries, in its order: read where the results are shown
        // to the user without the report around them (planReportResultsForDisplay), and, with the
        // plan's creation time, where a later report of the same plan carries everything this one
        // does (AgentSession.getCollapsedHistory).
        ...(reportedIds.length > 0 ? { reportedResultIds: reportedIds } : {}),
        planCreatedAt: plan.createdAt,
        // EVERY CALL THIS RUN MADE, for the turn to account for as its own — the delegation tally,
        // the workflow-completed flag, the per-turn budget, and whatever else that tail grows.
        // Reported rather than re-derived here: the turn owns those rules, and re-deriving them was
        // what made every one of them go missing for plan steps in the first place
        // (agent/turn-tool-contribution.ts).
        nestedCalls,
        // Reported for the audit line and the report, not consumed by the turn.
        delegated: dispatchedOk.filter((id) => byId.get(id)?.kind !== "direct").length,
        // Which steps are still owed, by id — record_plan's folded receipt names them in its first
        // line, where no history cap can cut them off. With their descriptions: where the results
        // are shown to the user, the steps that did not complete are named under them
        // (planReportResultsForDisplay).
        ...(outstanding > 0
          ? {
            outstandingSteps: [...failed, ...manual, ...pending].map((o) => ({
              id: o.id,
              status: o.status,
              ...(byId.get(o.id)?.description ? { description: byId.get(o.id)!.description } : {}),
            })),
          }
          : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(stageSurfaces.length > 0 ? { stageSurfaces } : {}),
        ...(specialistToolFailures.length > 0 ? { specialistToolFailures } : {}),
        ...stepExecutions.metadata(),
        ...(maskedSteps.length > 0 ? { maskedSteps } : {}),
      },
    };
  },
});
