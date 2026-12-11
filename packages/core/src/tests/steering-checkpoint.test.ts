import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext, ToolResult } from "../tools/registry.js";
import type { TurnPlan } from "../agent/turn-plan.js";

/**
 * A MESSAGE FROM THE USER PAUSES A PLAN'S WAIT (agent/steering-checkpoint.ts).
 *
 * execute_plan used to return only once every step it started had come back, so the orchestrator
 * read a message typed meanwhile only after the slowest specialist was done: nothing the message
 * made pointless could be stopped, nothing it asked for added. Here every dispatched step is held
 * open by the test until it resolves it, and the tests prove: the call returns at once with the
 * step still running; the next call collects that same run instead of starting it again; `drop`
 * cancels a run and what builds on it; `stop` winds a run down and keeps its result; a plan
 * revised in the same turn keeps the steps it left unchanged; and what nobody collected ends with
 * the turn. A dropped run also takes back what it shared (swarm/run-writes.ts).
 */

interface Dispatch {
  name: string;
  args: Record<string, unknown>;
  ctx: ToolContext;
  resolve: (result: ToolResult) => void;
}
const dispatched: Dispatch[] = [];

/**
 * What a dispatched step shares as it starts (`now`), and while it unwinds from a cancel (`late`),
 * and the workspace files it writes as it starts (`files`, recorded as the sub-agent loop records them).
 */
interface StepShares { now?: Array<[string, string]>; late?: Array<[string, string]>; partial?: string; latePartial?: string; files?: string[] }
let sharesOf: (task: string) => StepShares = () => ({});

vi.mock("../tools/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/registry.js")>();
  return {
    ...actual,
    executeTool: vi.fn((name: string, args: Record<string, unknown>, toolCtx: ToolContext) => {
      // record_plan's fold runs the real executor; only what the executor dispatches is held.
      if (name === "execute_plan") return actual.executeTool(name, args, toolCtx);
      // Everything below runs in the step's own run, as a specialist's writes do.
      return (async () => {
        const memory = await import("../swarm/memory.js");
        const shares = sharesOf(String(args["task"] ?? ""));
        for (const [key, value] of shares.now ?? []) await memory.writeSharedFact(toolCtx.sessionId, key, value);
        const { recordRunFile } = await import("../swarm/run-writes.js");
        for (const file of shares.files ?? []) recordRunFile(file);
        if (shares.partial) {
          await memory.appendPartialResult({ sessionId: toolCtx.sessionId, taskId: "t", agentName: String(args["agentName"]), content: shares.partial, ts: "0" });
        }
        return new Promise<ToolResult>((resolve) => {
          dispatched.push({ name, args, ctx: toolCtx, resolve });
          // A cancelled run comes back the way a delegation does when its signal aborts, sharing on its way out.
          const aborted = new Promise<void>((r) => toolCtx.signal?.addEventListener("abort", () => r(), { once: true }));
          void aborted.then(async () => {
            for (const [key, value] of shares.late ?? []) await memory.writeSharedFact(toolCtx.sessionId, key, value);
            if (shares.latePartial) {
              await memory.appendPartialResult({ sessionId: toolCtx.sessionId, taskId: "t", agentName: String(args["agentName"]), content: shares.latePartial, ts: "1" });
            }
            resolve({ success: false, output: "", error: "Turn cancelled — delegation aborted." });
          });
        });
      })();
    }),
  };
});

const { getTool } = await import("../tools/registry.js");
await import("../tools/plan-executor.js");
await import("../tools/turn-plan-tool.js");
const { appendTurnPlanSteps, persistTurnPlan, loadTurnPlan, clearTurnPlanForSession } = await import("../agent/turn-plan.js");
const { carryPlanOutcomes } = await import("../tools/plan-executor.js");
const { turnSteeringManager } = await import("../agent/turn-steering.js");
const {
  applyTell,
  beginTurnFanOuts,
  discardFinishedRun,
  droppedFilesClause,
  hasTell,
  unreadNoteIds,
  endTurnFanOuts,
  resetSteeringCheckpointsForTests,
  startCheckpointMember,
  watchSteering,
} = await import("../agent/steering-checkpoint.js");
const { classifyPostOrchestrationDisposition } = await import("../agent/runtime.js");
const { readAllFacts, readPartialResults, writeSharedFact, resetSharedMemoryForTests } = await import("../swarm/memory.js");
const { buildModelVisibleToolResult } = await import("../agent/tool-result-format.js");

const SESSION = "steering-checkpoint-session";

const basePlan = (steps: TurnPlan["steps"]): TurnPlan => ({
  objective: "compare the Nordlicht measurement series",
  steps,
  acceptanceCriteria: [],
  stopConditions: [],
  riskTier: "low",
  wide: false,
  createdAt: new Date(0).toISOString(),
});

const ctx = (extra: Record<string, unknown> = {}) => ({ sessionId: SESSION, workspacePath: "/w", ...extra }) as unknown as ToolContext;
const executePlan = (args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<ToolResult> =>
  getTool("execute_plan")!.execute(args, ctx(extra));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const stepOf = (dispatch: Dispatch | undefined): string => String(dispatch?.args["task"] ?? "").split("\n")[0] ?? "";

describe("execute_plan pauses for the user's message", () => {
  let token: string;
  beforeEach(async () => {
    dispatched.length = 0;
    sharesOf = () => ({});
    await resetSharedMemoryForTests();
    // Each test is its own turn: a plan an earlier test recorded "this turn" must not be revised.
    await clearTurnPlanForSession(SESSION);
    turnSteeringManager.resetForTests();
    resetSteeringCheckpointsForTests();
    token = turnSteeringManager.markTurnActive(SESSION);
  });
  afterEach(() => {
    turnSteeringManager.markTurnDone(SESSION, token);
    resetSteeringCheckpointsForTests();
    vi.clearAllMocks();
  });

  it("returns at once with the step still running, and the next call collects that same run", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" },
      { id: "s2", description: "write the comparison", kind: "delegate", agent: "content_writer", dependsOn: ["s1"] },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Also include the Nordlicht winter values.");

    const paused = await first;
    expect(paused.metadata?.["steeringCheckpoint"]).toBe(true);
    expect(paused.metadata?.["planExecution"]).toBeUndefined();
    expect(paused.metadata?.["runningSteps"]).toEqual(["s1"]);
    expect(paused.output).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(paused.output).toMatch(/RUNNING:\n {2}- s1 /);
    // New work is added beside the running steps, without listing them again; a rebuilt plan starts
    // its new steps only once the running ones are done.
    expect(paused.output).toContain("Work the plan does not have → execute_plan({add:[{description:\"<the step>\", agent:\"<specialist>\"}]}): it starts at once, beside the running steps, which you do not list again.");
    expect(paused.output).toContain("Its new steps start once the running ones are done.");
    expect(dispatched[0]!.ctx.signal?.aborted).toBe(false);
    expect((await loadTurnPlan(SESSION))?.outcomes?.find((o) => o.id === "s1")?.status).toBe("running");

    // The orchestrator reads the message (the runtime drains it) and carries on.
    turnSteeringManager.drain(SESSION, token);
    const second = executePlan();
    dispatched[0]!.resolve({ success: true, output: "SERIES-A: 41 readings" });
    await until(() => dispatched.length === 2, "s2 to be dispatched");
    expect(String(dispatched[1]!.args["task"])).toContain("SERIES-A: 41 readings");
    dispatched[1]!.resolve({ success: true, output: "comparison written" });
    const done = await second;

    expect(done.metadata?.["planExecution"]).toBe(true);
    expect(done.metadata?.["done"]).toBe(2);
    // s1 ran once: collected, not dispatched again.
    expect(dispatched.filter((d) => d.args["agentName"] === "researcher")).toHaveLength(1);
    expect((done.metadata?.["nestedCalls"] as unknown[]).length).toBe(2);
  });

  it("pauses before dispatching anything for a message the orchestrator has not read, and only once", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" },
    ]));
    turnSteeringManager.enqueue(SESSION, "Use series B instead.");

    const paused = await executePlan();
    expect(paused.metadata?.["steeringCheckpoint"]).toBe(true);
    expect(dispatched).toHaveLength(0);
    expect(paused.output).toMatch(/NOT STARTED:\n {2}- s1/);

    // Called again without the message drained (a caller that reads none): it does not pause on
    // the same message a second time.
    const next = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    dispatched[0]!.resolve({ success: true, output: "done" });
    expect((await next).metadata?.["planExecution"]).toBe(true);
  });

  it("drop cancels a running step, discards it, and drops the steps that build on it", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s3", description: "chart series B", kind: "delegate", agent: "chart_designer", dependsOn: ["s2"] },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 2, "the parallel group to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Series B is no longer needed.");
    expect((await first).metadata?.["steeringCheckpoint"]).toBe(true);
    turnSteeringManager.drain(SESSION, token);

    const seriesB = dispatched.find((d) => stepOf(d).includes("evaluate series B"))!;
    const seriesA = dispatched.find((d) => stepOf(d).includes("evaluate series A"))!;
    const second = executePlan({ drop: ["s2"] });
    await until(() => seriesB.ctx.signal?.aborted === true, "s2 to be cancelled");
    expect(seriesA.ctx.signal?.aborted).toBe(false);
    seriesA.resolve({ success: true, output: "SERIES-A: 41 readings" });
    const result = await second;

    expect(result.metadata?.["done"]).toBe(1);
    expect(result.metadata?.["failed"]).toBe(0);
    expect(result.metadata?.["dropped"]).toBe(2);
    expect(result.output).toContain("DROPPED at the user's request");
    expect(result.output).toContain("s3 (delegate) chart series B — dropped with s2, which it depends on");
    // The chart step never ran.
    expect(dispatched.some((d) => d.args["agentName"] === "chart_designer")).toBe(false);
    const outcomes = (await loadTurnPlan(SESSION))?.outcomes ?? [];
    expect(outcomes.map((o) => [o.id, o.status])).toEqual([["s1", "done"], ["s2", "dropped"], ["s3", "dropped"]]);
  });

  it("stop winds a running step down and keeps what it hands back", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "That is enough detail, wrap it up.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    // A note for the step this call stops goes nowhere, and is not reported as one that missed.
    const second = executePlan({ stop: ["s1"], tell: [{ id: "s1", note: "Add the spring values." }] });
    await until(() => dispatched[0]!.ctx.windDownSignal?.aborted === true, "s1 to be asked to wrap up");
    expect(dispatched[0]!.ctx.signal?.aborted).toBe(false);
    expect(dispatched[0]!.ctx.callerNotes?.since(0)).toEqual([]);
    dispatched[0]!.resolve({ success: true, output: "SERIES-A so far: 12 readings" });
    const result = await second;

    expect(result.metadata?.["done"]).toBe(1);
    expect(result.output).toContain("SERIES-A so far: 12 readings");
    expect(result.output).toContain("Asked to wrap up: s1");
    expect(result.output).not.toContain("Told —");
    expect(result.output).not.toContain("Not told —");
  });

  it("tell hands a running step the caller's note; a step that ends first, or is not running, is said so", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s3", description: "chart both series", kind: "delegate", agent: "chart_designer", dependsOn: ["s1", "s2"] },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 2, "the parallel group to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Count the winter readings only.");
    const paused = await first;
    // The running steps have not read the message: the caller is told so, and how to pass it on.
    expect(paused.output).toContain("keep working while you read it, and have not seen it");
    expect(paused.output).toContain("execute_plan({tell:[{id:\"<id>\", note:\"<what changes for it>\"}]})");
    turnSteeringManager.drain(SESSION, token);

    const seriesA = dispatched.find((d) => stepOf(d).includes("evaluate series A"))!;
    const seriesB = dispatched.find((d) => stepOf(d).includes("evaluate series B"))!;
    expect(seriesA.ctx.callerNotes?.since(0)).toEqual([]);
    const second = executePlan({ tell: [
      { id: "s1", note: "Count winter readings only." },
      { id: "s2", note: "Count winter readings only." },
      { id: "s3", note: "Chart winter only." },
      { id: "s9", note: "No such step." },
    ] });
    await until(() => seriesA.ctx.callerNotes?.since(0).length === 1, "s1 to be handed its note");
    // Each step reads its own notes: s1 has read its note above, s2 ends without reading its own.
    expect(seriesA.ctx.callerNotes?.since(1)).toEqual([]);
    seriesA.resolve({ success: true, output: "SERIES-A: 9 winter readings" });
    seriesB.resolve({ success: true, output: "SERIES-B: 17 readings" });
    await until(() => dispatched.length === 3, "s3 to be dispatched");
    dispatched[2]!.resolve({ success: true, output: "CHART" });
    const result = await second;

    expect(result.output).toContain("Told — each reads its note at its next action: s1, s2.");
    expect(result.output).toContain("Not told — not running, so the note went nowhere: s3.");
    expect(result.output).toContain("Note not read — finished before reading the note you sent, so check the result against it: s2.");
    expect(result.output).toContain("Ignored — no such step id: s9.");
    // The step started after the note was sent is not handed another step's note.
    expect(dispatched[2]!.ctx.callerNotes?.since(0)).toEqual([]);
  });

  it("add starts a new step at once beside the running ones, and drop with add replaces a step in one call", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "write the Nordlicht lantern text", kind: "delegate", agent: "content_writer" },
      { id: "s2", description: "write the Fjordkessel text", kind: "delegate", agent: "content_writer" },
      { id: "s3", description: "write the Moosbank text", kind: "delegate", agent: "content_writer" },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Drop the Moosbank, write one for the Gletscherbecher instead.");
    expect((await first).metadata?.["steeringCheckpoint"]).toBe(true);
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({
      drop: ["s3"],
      add: [{ description: "write the Gletscherbecher text", agent: "content_writer" }],
      objective: "three product texts: Nordlicht lantern, Fjordkessel, Gletscherbecher",
    });
    // The new step starts while s1 still runs; s1 is neither cancelled nor started again.
    await until(() => dispatched.length === 2, "the added step to be dispatched");
    const added = dispatched[1]!;
    expect(stepOf(added)).toBe("STEP s4 — write the Gletscherbecher text");
    expect(String(added.args["task"])).toContain("three product texts: Nordlicht lantern, Fjordkessel, Gletscherbecher");
    // It is shown the plan as it stands: the step it replaces is not one of its siblings.
    expect(String(added.args["context"])).toContain("write the Fjordkessel text");
    expect(String(added.args["context"])).not.toContain("Moosbank");
    expect(dispatched[0]!.ctx.signal?.aborted).toBe(false);

    // s1 done: the plan's next step starts at once, while the added step still runs.
    dispatched[0]!.resolve({ success: true, output: "lantern text saved" });
    await until(() => dispatched.length === 3, "s2 to be dispatched");
    expect(stepOf(dispatched[2])).toBe("STEP s2 — write the Fjordkessel text");
    added.resolve({ success: true, output: "Gletscherbecher text saved" });
    dispatched[2]!.resolve({ success: true, output: "Fjordkessel text saved" });
    const result = await second;

    expect(result.metadata?.["done"]).toBe(3);
    expect(result.output).toContain("Gletscherbecher text saved");
    expect(result.output).toContain("Added to the plan: s4.");
    expect(dispatched.filter((d) => stepOf(d).includes("Nordlicht"))).toHaveLength(1);
    const stored = await loadTurnPlan(SESSION);
    expect(stored?.objective).toBe("three product texts: Nordlicht lantern, Fjordkessel, Gletscherbecher");
    expect(stored?.outcomes?.map((o) => [o.id, o.status])).toEqual([["s1", "done"], ["s2", "done"], ["s3", "dropped"], ["s4", "done"]]);
  });

  it("an added step that needs a running step's result starts once that step is done; one the plan cannot run is not added", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 2, "the parallel group to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Chart series A when it is done.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({
      add: [
        { id: "chart", description: "chart series A", agent: "chart_designer", dependsOn: ["s1"] },
        { description: "chart series C", agent: "chart_designer", dependsOn: ["s9"] },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(dispatched).toHaveLength(2);
    // s1 done: the chart starts at once, while s2 still runs.
    dispatched.find((d) => stepOf(d).includes("series A"))!.resolve({ success: true, output: "SERIES-A: 41 readings" });
    await until(() => dispatched.length === 3, "the chart step to be dispatched");
    expect(stepOf(dispatched[2])).toBe("STEP chart — chart series A");
    expect(String(dispatched[2]!.args["task"])).toContain("SERIES-A: 41 readings");
    dispatched[2]!.resolve({ success: true, output: "chart made" });
    dispatched.find((d) => stepOf(d).includes("series B"))!.resolve({ success: true, output: "SERIES-B: 17 readings" });
    const result = await second;

    expect(result.metadata?.["done"]).toBe(3);
    expect(result.output).toContain("Added to the plan: chart.");
    expect(result.output).toContain("Not added — no description, past the plan's step limit, or depending on a step the plan does not have: 1 step(s).");
    const stored = await loadTurnPlan(SESSION);
    expect(stored?.steps.map((step) => step.id)).toEqual(["s1", "s2", "chart"]);
    expect(stored?.joined).toEqual(["chart"]);
  });

  it("the plan's own steps keep its order: the step after a parallel group waits for all of it", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s3", description: "write the comparison", kind: "delegate", agent: "content_writer" },
    ]));
    const running = executePlan();
    await until(() => dispatched.length === 2, "the parallel group to be dispatched");
    dispatched.find((d) => stepOf(d).includes("series A"))!.resolve({ success: true, output: "SERIES-A: 41 readings" });
    await new Promise((r) => setTimeout(r, 30));
    expect(dispatched).toHaveLength(2);
    dispatched.find((d) => stepOf(d).includes("series B"))!.resolve({ success: true, output: "SERIES-B: 17 readings" });
    await until(() => dispatched.length === 3, "s3 to be dispatched");
    dispatched[2]!.resolve({ success: true, output: "comparison written" });
    expect((await running).metadata?.["done"]).toBe(3);
  });

  it("a step added in an earlier call still runs beside the plan after another pause", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "write the Nordlicht lantern text", kind: "delegate", agent: "content_writer" },
      { id: "s2", description: "write the Fjordkessel text", kind: "delegate", agent: "content_writer" },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Also write one for the Gletscherbecher.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({ add: [{ description: "write the Gletscherbecher text", agent: "content_writer" }] });
    await until(() => dispatched.length === 2, "the added step to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Keep them short.");
    expect((await second).metadata?.["steeringCheckpoint"]).toBe(true);
    turnSteeringManager.drain(SESSION, token);

    // Collected by a call that added nothing: s2 still starts once s1 is done, beside s3.
    const progress: Array<{ step?: { id: string }; running?: Array<{ id: string }> }> = [];
    const third = executePlan({}, { reportProgress: (update: (typeof progress)[number]) => progress.push(update) });
    dispatched[0]!.resolve({ success: true, output: "lantern text saved" });
    await until(() => dispatched.length === 3, "s2 to be dispatched");
    expect(stepOf(dispatched[2])).toBe("STEP s2 — write the Fjordkessel text");
    dispatched[2]!.resolve({ success: true, output: "Fjordkessel text saved" });
    await until(() => progress.some((update) => update.step?.id === "s2"), "s2's progress message");
    // Its progress message names the step a call before this one started, still running.
    expect(progress.find((update) => update.step?.id === "s2")?.running?.map((step) => step.id)).toEqual(["s3"]);
    dispatched[1]!.resolve({ success: true, output: "Gletscherbecher text saved" });
    expect((await third).metadata?.["done"]).toBe(3);
  });

  it("an added step the plan reaches when nothing else runs starts once", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Chart series A when it is done.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({ add: [{ id: "chart", description: "chart series A", agent: "chart_designer", dependsOn: ["s1"] }] });
    dispatched[0]!.resolve({ success: true, output: "SERIES-A: 41 readings" });
    await until(() => dispatched.length === 2, "the chart step to be dispatched");
    await new Promise((r) => setTimeout(r, 30));
    expect(dispatched).toHaveLength(2);
    dispatched[1]!.resolve({ success: true, output: "chart made" });
    expect((await second).metadata?.["done"]).toBe(2);
  });

  it("a cancelled turn collects every step it was running, and starts nothing more", async () => {
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s3", description: "write the comparison", kind: "delegate", agent: "content_writer" },
    ]));
    const turn = new AbortController();
    const running = executePlan({}, { signal: turn.signal });
    await until(() => dispatched.length === 2, "the parallel group to be dispatched");
    turn.abort();
    const result = await running;

    expect(dispatched).toHaveLength(2);
    expect((await loadTurnPlan(SESSION))?.outcomes?.map((o) => [o.id, o.status])).toEqual([["s1", "failed"], ["s2", "failed"], ["s3", "pending"]]);
    expect(result.output).toContain("the turn was cancelled before these ran");
  });

  it("drop names the files a dropped step wrote, which stay; a step that never ran here names none", async () => {
    sharesOf = (task) => (task.includes("Moosbank") ? { files: ["texts/moosbank.md"] } : task.includes("draft") ? { files: ["texts/draft.md"] } : {});
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "write the Moosbank text", kind: "delegate", agent: "content_writer", parallelGroup: 1 },
      { id: "s2", description: "write the draft", kind: "delegate", agent: "content_writer", parallelGroup: 1 },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 2, "both steps to be dispatched");
    turnSteeringManager.enqueue(SESSION, "The Moosbank is no longer needed.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const moosbank = dispatched.find((d) => stepOf(d).includes("Moosbank"))!;
    const draft = dispatched.find((d) => stepOf(d).includes("draft"))!;
    const second = executePlan({ drop: ["s1"] });
    await until(() => moosbank.ctx.signal?.aborted === true, "s1 to be cancelled");
    draft.resolve({ success: true, output: "draft saved" });
    const result = await second;
    expect(result.output).toContain(
      "s1 (delegate) write the Moosbank text — dropped at the user's request; any result it had was discarded; the files it wrote stay in the workspace: texts/moosbank.md",
    );

    // A finished step dropped later names the files of its run.
    const later = await executePlan({ drop: ["s2"] });
    expect(later.output).toContain(
      "s2 (delegate) write the draft — dropped at the user's request; any result it had was discarded; the files it wrote stay in the workspace: texts/draft.md",
    );

    // A step that never ran here wrote nothing, though an earlier run under its id did.
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "write the Fjordkessel text", kind: "delegate", agent: "content_writer" },
    ]));
    const unrun = await executePlan({ drop: ["s1"] });
    expect(unrun.output).toContain("s1 (delegate) write the Fjordkessel text — dropped at the user's request; any result it had was discarded");
    expect(unrun.output).not.toContain("moosbank.md");
  });

  it("a step asked to wrap up that comes back with nothing names the files it wrote", async () => {
    sharesOf = () => ({ files: ["texts/half-done.md"] });
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "write the Moosbank text", kind: "delegate", agent: "content_writer" },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Stop the Moosbank text.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({ stop: ["s1"] });
    await until(() => dispatched[0]!.ctx.windDownSignal?.aborted === true, "s1 to be asked to wrap up");
    dispatched[0]!.resolve({ success: false, output: "", error: "stopped before a result" });
    const result = await second;
    expect(result.output).toContain(
      "s1 (delegate) write the Moosbank text — wrapped up at the user's request before it had a usable result; the files it wrote stay in the workspace: texts/half-done.md",
    );
  });

  it("a step asked to wrap up whose run comes back unusable hands its recorded file up with its step", async () => {
    // The one failed run that carries files: its script ran and its figures were made up
    // (tools/plan-executor.ts runStep). Wrapped up, the step is dropped and the file still goes up.
    const script = { filename: "count.js", outputPath: "generated/count.js", sourceTool: "write_file", sourceAgent: "coder" };
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "count the Moosbank orders with a script", kind: "delegate", agent: "coder" },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Stop the count.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({ stop: ["s1"] });
    await until(() => dispatched[0]!.ctx.windDownSignal?.aborted === true, "s1 to be asked to wrap up");
    dispatched[0]!.resolve({
      success: true,
      output: "[coder]: Es gibt [not observed] Bestellungen.",
      metadata: {
        agentName: "coder", delegationOutcome: "partial", terminalState: "completed",
        specialistExecutions: { attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 1 },
        artifacts: [script],
      },
    });
    const result = await second;
    expect(result.output).toContain("s1 (delegate) count the Moosbank orders with a script — wrapped up at the user's request before it had a usable result");
    expect(result.metadata?.["artifacts"]).toEqual([{ ...script, sourceStep: "s1" }]);
  });

  it("a plan revised in the same turn keeps an unchanged running step and cancels a removed one", async () => {
    const turnStartedAt = Date.now() - 1_000;
    const record = (steps: unknown[]) => getTool("record_plan")!.execute(
      { objective: "compare the Nordlicht measurement series", steps },
      ctx({ turnStartedAt }),
    );
    sharesOf = (task) => (task.includes("series B") ? { files: ["series/b.csv"] } : {});
    const seriesA = { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 };
    await record([seriesA, { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 }]);
    const first = executePlan({}, { turnStartedAt });
    await until(() => dispatched.length === 2, "both steps to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Drop series B, add the winter values for A.");
    expect((await first).metadata?.["steeringCheckpoint"]).toBe(true);
    turnSteeringManager.drain(SESSION, token);

    const revised = await record([
      seriesA,
      { id: "s3", description: "add the winter values for series A", kind: "delegate", agent: "researcher", dependsOn: ["s1"] },
    ]);
    expect(revised.output).toContain("still running, collected by execute_plan: s1");
    expect(revised.output).toContain("cancelled while running, as you changed or removed them: s2");
    expect(revised.output).toContain("the files they wrote stay in the workspace — s2: series/b.csv");
    const runA = dispatched.find((d) => stepOf(d).includes("evaluate series A"))!;
    const runB = dispatched.find((d) => stepOf(d).includes("evaluate series B"))!;
    expect(runB.ctx.signal?.aborted).toBe(true);
    expect(runA.ctx.signal?.aborted).toBe(false);

    const second = executePlan({}, { turnStartedAt });
    runA.resolve({ success: true, output: "SERIES-A: 41 readings" });
    await until(() => dispatched.length === 3, "s3 to be dispatched");
    expect(String(dispatched[2]!.args["task"])).toContain("SERIES-A: 41 readings");
    dispatched[2]!.resolve({ success: true, output: "winter values added" });
    const done = await second;
    expect(done.metadata?.["done"]).toBe(2);
    // Series A ran once, across the revision.
    expect(dispatched.filter((d) => stepOf(d).includes("evaluate series A"))).toHaveLength(1);
  });

  it("a dropped step takes back what it shared, and shares nothing more; a kept step's findings stay", async () => {
    // A finding from before the plan, which series B overwrites while it runs.
    await writeSharedFact(SESSION, "nordlicht_station", "north mast");
    sharesOf = (task) => task.includes("evaluate series B")
      ? { now: [["series_b_mean", "17.2"], ["nordlicht_station", "south mast"]], late: [["series_b_note", "cut off"]], partial: "SERIES-B partial", latePartial: "SERIES-B cut off" }
      : task.includes("evaluate series A") ? { now: [["series_a_mean", "41.0"]] } : {};
    await persistTurnPlan(SESSION, basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 },
    ]));
    const first = executePlan();
    await until(() => dispatched.length === 2, "the parallel group to be dispatched");
    expect((await readAllFacts(SESSION))["series_b_mean"]).toBe("17.2");
    turnSteeringManager.enqueue(SESSION, "Series B is no longer needed.");
    await first;
    turnSteeringManager.drain(SESSION, token);

    const second = executePlan({ drop: ["s2"] });
    const seriesA = dispatched.find((d) => stepOf(d).includes("evaluate series A"))!;
    const seriesB = dispatched.find((d) => stepOf(d).includes("evaluate series B"))!;
    await until(() => seriesB.ctx.signal?.aborted === true, "s2 to be cancelled");
    seriesA.resolve({ success: true, output: "SERIES-A: 41 readings" });
    await second;

    const facts = await readAllFacts(SESSION);
    expect(facts["series_a_mean"]).toBe("41.0");
    expect(facts["series_b_mean"]).toBeUndefined();
    expect(facts["nordlicht_station"]).toBe("north mast");
    // Written by the cancelled run on its way out, after the drop.
    expect(facts["series_b_note"]).toBeUndefined();
    const partials = (await readPartialResults(SESSION)).map((r) => r.content);
    expect(partials).not.toContain("SERIES-B partial");
    expect(partials).not.toContain("SERIES-B cut off");
  });

  it("a re-recorded plan that changes a finished step takes back what that step shared", async () => {
    const turnStartedAt = Date.now() - 1_000;
    sharesOf = (task) => task.includes("evaluate series A") ? { now: [["series_a_mean", "41.0"]] }
      : task.includes("evaluate series B") ? { now: [["series_b_mean", "17.2"]] } : {};
    const record = (steps: unknown[]) => getTool("record_plan")!.execute(
      { objective: "compare the Nordlicht measurement series", steps },
      ctx({ turnStartedAt }),
    );
    const seriesB = { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher", parallelGroup: 1 };
    await record([{ id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher", parallelGroup: 1 }, seriesB]);
    const run = executePlan({}, { turnStartedAt });
    await until(() => dispatched.length === 2, "both steps to be dispatched");
    for (const dispatch of dispatched) dispatch.resolve({ success: true, output: `${stepOf(dispatch)}: done` });
    expect((await run).metadata?.["done"]).toBe(2);

    const revised = await record([{ id: "s1", description: "evaluate series A, winter only", kind: "delegate", agent: "researcher", parallelGroup: 1 }, seriesB]);
    expect(revised.output).toContain("results discarded, as you changed them or what they build on: s1");
    const facts = await readAllFacts(SESSION);
    expect(facts["series_a_mean"]).toBeUndefined();
    expect(facts["series_b_mean"]).toBe("17.2");
  });

  it("record_plan running the plan in the same call says it started, not that it ran, when it pauses", async () => {
    const recording = getTool("record_plan")!.execute(
      { objective: "compare the Nordlicht measurement series", steps: [{ id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" }] },
      ctx({ turnStartedAt: Date.now() - 1_000, responseToolCalls: ["record_plan"] }),
    );
    await until(() => dispatched.length === 1, "s1 to be dispatched from inside record_plan");
    turnSteeringManager.enqueue(SESSION, "Also include the Nordlicht winter values.");
    const result = await recording;

    expect(result.metadata?.["steeringCheckpoint"]).toBe(true);
    expect(result.output).toContain("STARTED in this same call");
    expect(result.output).toContain("PAUSED FOR THE USER'S MESSAGE");
    // The fold's receipt would tell the model every step has run and not to call execute_plan again.
    expect(result.output).not.toContain("EXECUTED in this same call");
    expect(dispatched[0]!.ctx.signal?.aborted).toBe(false);
  });

  it("what nobody collected is cancelled when the turn ends, and a replaced turn's end leaves it alone", async () => {
    const generation = beginTurnFanOuts(SESSION);
    await persistTurnPlan(SESSION, basePlan([{ id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" }]));
    const first = executePlan();
    await until(() => dispatched.length === 1, "s1 to be dispatched");
    turnSteeringManager.enqueue(SESSION, "Never mind.");
    await first;

    const replacement = beginTurnFanOuts(SESSION);
    endTurnFanOuts(SESSION, generation);
    expect(dispatched[0]!.ctx.signal?.aborted).toBe(false);
    endTurnFanOuts(SESSION, replacement);
    expect(dispatched[0]!.ctx.signal?.aborted).toBe(true);
  });
});

describe("appendTurnPlanSteps", () => {
  it("gives added steps ids the plan does not use, keeps the plan's own, and refuses one depending on a step the plan lacks, with what depends on it", () => {
    const plan = basePlan([
      { id: "s1", description: "evaluate series A", kind: "delegate", agent: "researcher" },
      { id: "s2", description: "evaluate series B", kind: "delegate", agent: "researcher" },
    ]);
    const { plan: next, added, refused } = appendTurnPlanSteps(plan, [
      { id: "s1", description: "chart series A", agent: "chart_designer" },
      { description: "chart series B", agent: "chart_designer", dependsOn: ["s2"] },
      { id: "w", description: "add the winter values", dependsOn: ["s9"] },
      { description: "chart the winter values", dependsOn: ["w"] },
      { description: "  " },
    ]);
    expect(added.map((step) => [step.id, step.description, step.dependsOn ?? []])).toEqual([
      ["s3", "chart series A", []],
      ["s4", "chart series B", ["s2"]],
    ]);
    expect(refused).toBe(3);
    expect(next.steps.slice(0, 2)).toEqual(plan.steps);
    expect(next.steps.map((step) => step.id)).toEqual(["s1", "s2", "s3", "s4"]);
    expect(appendTurnPlanSteps(plan, undefined)).toEqual({ plan, added: [], refused: 0 });
  });
});

describe("carryPlanOutcomes", () => {
  const step = (id: string, description: string, dependsOn?: string[]) =>
    ({ id, description, kind: "delegate" as const, agent: "researcher", ...(dependsOn ? { dependsOn } : {}) });

  it("keeps an unchanged step's result, and drops what changed or builds on a change", () => {
    const earlier = {
      steps: [step("s1", "evaluate series A"), step("s2", "evaluate series B"), step("s3", "compare", ["s2"]), step("s4", "chart series A", ["s1"])],
      outcomes: [
        { id: "s1", status: "done" as const, result: "A" },
        { id: "s2", status: "done" as const, result: "B" },
        { id: "s3", status: "done" as const, result: "A vs B" },
        { id: "s4", status: "running" as const },
      ],
    };
    const revision = carryPlanOutcomes(earlier, {
      steps: [step("s1", "evaluate series A"), step("s2", "evaluate series B, winter only"), step("s3", "compare", ["s2"]), step("s4", "chart series A", ["s1"])],
    });
    expect(revision.kept).toEqual(["s1"]);
    expect(revision.stillRunning).toEqual(["s4"]);
    expect(revision.discarded).toEqual(["s2", "s3"]);
    expect(revision.cancelled).toEqual([]);
    expect(revision.outcomes.map((o) => o.id)).toEqual(["s1", "s4"]);
  });

  it("keeps a running step re-recorded with a note added; one described otherwise, replaced in its place or handed to another agent is cancelled", () => {
    const writer = (id: string, description: string, extra: Record<string, unknown> = {}) =>
      ({ id, description, kind: "delegate" as const, agent: "content_writer", ...extra });
    const earlier = {
      steps: [
        writer("s1", "Produkttext 'Nordlicht-Laterne' schreiben", { deliverable: "file" }),
        writer("s2", "Produkttext 'Fjordkessel' schreiben"),
        writer("s3", "Produkttext 'Moosbank' schreiben"),
        writer("s4", "Produkttext 'Polarkiste' schreiben"),
        writer("s5", "Bild zum Fjordkessel suchen"),
        writer("s6", "Produktliste lesen"),
      ],
      outcomes: [
        ...["s1", "s2", "s3", "s4", "s5"].map((id) => ({ id, status: "running" as const })),
        { id: "s6", status: "done" as const, result: "vier Produkte" },
      ],
    };
    const revision = carryPlanOutcomes(earlier, {
      steps: [
        // A note after it, the deliverable left out: the run has its own.
        writer("s1", "Produkttext 'Nordlicht-Laterne' schreiben — läuft bereits, nicht neu starten"),
        // A note before it, other case and spacing.
        writer("s2", "Läuft bereits: produkttext 'Fjordkessel'  schreiben"),
        // The replacement for a dropped step, in its place under its id, with the same agent.
        writer("s3", "Produkttext 'Gletscherbecher' schreiben (ersetzt die Moosbank)"),
        writer("s4", "Kurzen Text über die Polarkiste verfassen"),
        writer("s5", "Bild zum Fjordkessel suchen", { agent: "image_creator" }),
        // A finished step's result answers its description as it was: a note is a change there.
        writer("s6", "Produktliste lesen (erledigt)"),
      ],
    });
    expect(revision.stillRunning).toEqual(["s1", "s2"]);
    expect(revision.cancelled).toEqual(["s3", "s4", "s5"]);
    expect(revision.kept).toEqual([]);
    expect(revision.discarded).toEqual(["s6"]);
  });

  it("cancels a running step that was removed, and starts failed steps over", () => {
    const revision = carryPlanOutcomes({
      steps: [step("s1", "evaluate series A"), step("s2", "evaluate series B")],
      outcomes: [{ id: "s1", status: "failed" as const }, { id: "s2", status: "running" as const }],
    }, { steps: [step("s1", "evaluate series A")] });
    expect(revision.cancelled).toEqual(["s2"]);
    expect(revision.outcomes).toEqual([]);
  });
});

describe("the steering checkpoint watch", () => {
  beforeEach(() => {
    turnSteeringManager.resetForTests();
    resetSteeringCheckpointsForTests();
  });

  it("does not pause without a running turn, or inside a fan-out that pauses itself", () => {
    expect(watchSteering(ctx())).toBeNull();
    turnSteeringManager.markTurnActive(SESSION);
    expect(watchSteering(ctx({ _steeringCheckpointOwned: true }))).toBeNull();
    expect(watchSteering(ctx())).not.toBeNull();
  });

  it("a specialist pauses only for a message it has not folded in", async () => {
    turnSteeringManager.markTurnActive(SESSION);
    const { id } = turnSteeringManager.enqueue(SESSION, "first note");
    const seen = new Set([id!]);
    const watch = watchSteering(ctx({ steeringSeenIds: () => seen }))!;
    expect(watch.hasArrived()).toBe(false);
    turnSteeringManager.enqueue(SESSION, "second note");
    await watch.arrived;
    expect(watch.hasArrived()).toBe(true);
    watch.dispose();
  });

  it("a finished step's run is taken back by its step id only within its own turn", async () => {
    await resetSharedMemoryForTests();
    const shareAs = async (key: string) => {
      const member = startCheckpointMember("s1", "evaluate series A", ctx(), () => writeSharedFact(SESSION, key, "41.0"), "execute_plan");
      await member.promise;
    };
    const earlierTurn = beginTurnFanOuts(SESSION);
    await shareAs("series_a_mean");
    endTurnFanOuts(SESSION, earlierTurn);
    // The next turn's s1 is another step: discarding it leaves the earlier turn's findings alone.
    beginTurnFanOuts(SESSION);
    await discardFinishedRun(SESSION, "execute_plan", "s1");
    expect((await readAllFacts(SESSION))["series_a_mean"]).toBe("41.0");
    // The control: within its turn, the step's run is taken back.
    await shareAs("series_a_max");
    await discardFinishedRun(SESSION, "execute_plan", "s1");
    expect((await readAllFacts(SESSION))["series_a_max"]).toBeUndefined();
  });

  it("onEnqueued is not called for a message already waiting", () => {
    turnSteeringManager.markTurnActive(SESSION);
    turnSteeringManager.enqueue(SESSION, "waiting");
    const heard: number[] = [];
    const off = turnSteeringManager.onEnqueued(SESSION, () => heard.push(1));
    expect(heard).toEqual([]);
    turnSteeringManager.enqueue(SESSION, "new");
    expect(heard).toEqual([1]);
    off();
  });

  it("a member's stop winds it down and its drop cancels it; the caller's abort reaches it", () => {
    const parent = new AbortController();
    const seen: ToolContext[] = [];
    const member = startCheckpointMember("t1", "probe", ctx({ signal: parent.signal }), async (memberCtx) => { seen.push(memberCtx); return 1; });
    expect(seen[0]!._steeringCheckpointOwned).toBe(true);
    member.stop();
    expect(seen[0]!.windDownSignal?.aborted).toBe(true);
    expect(seen[0]!.signal?.aborted).toBe(false);
    const other = startCheckpointMember("t2", "probe", ctx({ signal: parent.signal }), async (memberCtx) => { seen.push(memberCtx); return 2; });
    parent.abort();
    expect(seen[1]!.signal?.aborted).toBe(true);
    expect(other.ending).toBeUndefined();
  });

  it("a member's tell reaches its run from where the run left off; an ended member takes none", async () => {
    const seen: ToolContext[] = [];
    let finish!: () => void;
    const member = startCheckpointMember("t1", "probe", ctx(), (memberCtx) => { seen.push(memberCtx); return new Promise<number>((r) => { finish = () => r(1); }); });
    expect(member.tell("  ")).toBe(false);
    expect(member.tell("Count winter readings only.")).toBe(true);
    expect(member.unreadNotes()).toBe(1);
    expect(seen[0]!.callerNotes?.since(0)).toEqual(["Count winter readings only."]);
    expect(member.unreadNotes()).toBe(0);
    expect(member.tell("And spring.")).toBe(true);
    expect(seen[0]!.callerNotes?.since(1)).toEqual(["And spring."]);
    // A fan-out inside the piece hands its own pieces the piece's notes, as it does the wind-down.
    const inner: ToolContext[] = [];
    startCheckpointMember("t1a", "inner probe", seen[0]!, async (memberCtx) => { inner.push(memberCtx); return 1; });
    expect(inner[0]!.callerNotes?.since(0)).toEqual(["Count winter readings only.", "And spring."]);

    member.stop();
    expect(member.tell("Too late.")).toBe(false);
    finish();
    await member.promise;
    expect(member.tell("Too late.")).toBe(false);
    expect(seen[0]!.callerNotes?.since(0)).toHaveLength(2);
  });

  it("applyTell reaches the running members named, every one for \"*\", and names what it missed", async () => {
    const hold = () => new Promise<number>(() => {});
    const running = startCheckpointMember("a", "probe", ctx(), hold);
    const other = startCheckpointMember("b", "probe", ctx(), hold);
    const done = startCheckpointMember("c", "probe", ctx(), async () => 1);
    await done.promise;
    const members = [running, other, done];

    expect(applyTell(members, { tell: [{ id: "a", note: "one" }, { id: "c", note: "late" }, { id: "zz", note: "nobody" }, { id: "a" }] }))
      .toEqual({ told: ["a"], missed: ["c", "zz"] });
    expect(applyTell(members, { tell: [{ id: "*", note: "everyone" }] })).toEqual({ told: ["a", "b"], missed: [] });
    // One {id: note} object reads the same, and `message` for `note`.
    expect(applyTell(members, { tell: { b: "two" } })).toEqual({ told: ["b"], missed: [] });
    expect(applyTell(members, { tell: [{ id: "b", message: "three" }] })).toEqual({ told: ["b"], missed: [] });
    expect(running.unreadNotes()).toBe(2);
    expect(other.unreadNotes()).toBe(3);
    expect(hasTell({ tell: [{ id: "a", note: "x" }] })).toBe(true);
    expect(hasTell({ tell: [] })).toBe(false);
    expect(hasTell({})).toBe(false);
    // Nobody running: "*" reached no one, and says so.
    running.drop();
    other.drop();
    expect(applyTell(members, { tell: [{ id: "*", note: "anyone?" }] })).toEqual({ told: [], missed: ["*"] });
    // A piece that ended unread is named once it is collected; a dropped one is not, nor one still running.
    let finish!: () => void;
    const late = startCheckpointMember("d", "probe", ctx(), () => new Promise<number>((r) => { finish = () => r(1); }));
    expect(late.tell("for d")).toBe(true);
    expect(unreadNoteIds([...members, late])).toEqual([]);
    finish();
    await late.promise;
    expect(unreadNoteIds([...members, late])).toEqual(["d"]);
  });
});

describe("droppedFilesClause", () => {
  it("names up to six files and counts the rest; a piece that wrote none adds nothing", () => {
    expect(droppedFilesClause([])).toBe("");
    expect(droppedFilesClause(["a.md"])).toBe("; the files it wrote stay in the workspace: a.md");
    const eight = ["1.md", "2.md", "3.md", "4.md", "5.md", "6.md", "7.md", "8.md"];
    expect(droppedFilesClause(eight)).toBe("; the files it wrote stay in the workspace: 1.md, 2.md, 3.md, 4.md, 5.md, 6.md and 2 more");
  });
});

describe("a paused fan-out's result", () => {
  const pause = "PAUSED FOR THE USER'S MESSAGE — it follows this result. Nothing was stopped: the tasks marked running keep working while you read it.";

  it("is neither a finished orchestration nor framed as one", () => {
    // Whatever its text says: framed like a finished fan-out, the same text classifies as one.
    const framed = `Parallel delegation completed. Successful tasks: 1/2. Failed tasks: 0.\nObserved evidence:\n${pause}`;
    const message = { role: "tool" as const, content: framed, metadata: { steeringCheckpoint: true, nestedCalls: [] } };
    expect(classifyPostOrchestrationDisposition([message])).toBe("none");
    expect(classifyPostOrchestrationDisposition([{ ...message, metadata: {} }])).not.toBe("none");
    expect(buildModelVisibleToolResult("parallel_delegate", pause, { steeringCheckpoint: true })).toBe(pause);
    // Without the mark the same tool's result is framed as a finished fan-out.
    expect(buildModelVisibleToolResult("parallel_delegate", pause, {})).toContain("Parallel delegation completed");
  });
});
