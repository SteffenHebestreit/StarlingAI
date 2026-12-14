import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A COORDINATOR'S FAN-OUT PAUSES FOR THE USER'S MESSAGE (agent/steering-checkpoint.ts), end to end.
 *
 * A coordinator runs parallel_delegate or run_task_graph and the user types into the turn while its
 * workers run. Before, the coordinator read the message only once every worker had come back. Here
 * the workers' model calls are held open by the test, so the tests can prove: the coordinator's next
 * step sees the pause report and the message while the workers still run; a resume collects the
 * SAME runs (no worker is started twice); a second identical resume is not answered from the
 * coordinator's duplicate-call cache; `drop` cancels a worker and its result is discarded; a
 * paused graph starts no new node until it is resumed; the workers do not read the message
 * themselves, down to the runs they start; and `tell` hands a running worker its caller's note.
 */

interface WorkerCall {
  task: string;
  signal?: AbortSignal;
  release: (content: string) => void;
  /** Answer with a tool call instead, so the worker goes on to another step. */
  callTool: (name: string, args: Record<string, unknown>) => void;
}
const workerCalls: WorkerCall[] = [];
/** The coordinator's model calls, each as the conversation it was sent. */
const coordinatorConvos: string[] = [];
let coordinatorStep: (call: number, convo: string) => unknown;
/** The model calls of a worker that coordinates workers of its own (agent `relay`). */
const relayConvos: string[] = [];
let relayStep: (call: number, convo: string) => unknown = () => text("Relayed.");

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const text = (content: string) => ({ content, tool_calls: [], usage, finishReason: "stop" });
const toolCall = (name: string, args: Record<string, unknown>) => ({
  content: "",
  tool_calls: [{ id: `call-${coordinatorConvos.length}`, name, arguments: args }],
  usage,
  finishReason: "tool_calls",
});

function respond(messages: Array<{ role: string; content?: unknown }>, signal?: AbortSignal): Promise<unknown> {
  const convo = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
  // The evidence distillation shares the provider; it finds nothing here.
  if (messages.some((m) => m.role === "system" && /evidence-distillation step/i.test(String(m.content)))) return Promise.resolve(text("NONE"));
  if (convo.includes("Evaluate the measurement series you are given.")) {
    return new Promise((resolve, reject) => {
      const task = messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
      workerCalls.push({
        task,
        ...(signal ? { signal } : {}),
        release: (content) => resolve(text(content)),
        callTool: (name, args) => resolve({ content: "", tool_calls: [{ id: `worker-call-${workerCalls.length}`, name, arguments: args }], usage, finishReason: "tool_calls" }),
      });
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
  }
  if (convo.includes("Relay the evaluation to your analyst.")) {
    relayConvos.push(convo);
    return Promise.resolve(relayStep(relayConvos.length, convo));
  }
  coordinatorConvos.push(convo);
  return Promise.resolve(coordinatorStep(coordinatorConvos.length, convo));
}

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: Array<{ role: string; content?: unknown }>, _tools: unknown, signal?: AbortSignal) { return respond(messages, signal); }
    async completeViaStream(messages: Array<{ role: string; content?: unknown }>, _tools: unknown, signal?: AbortSignal) { return respond(messages, signal); }
  },
}));

const tempDir = mkdtempSync(join(tmpdir(), "starlingai-steering-fanout-"));
const configPath = join(tempDir, "starlingai.json");
process.env["SAI_CONFIG_PATH"] = configPath;
writeFileSync(configPath, JSON.stringify({
  workspacePath: tempDir,
  agents: { defaultContainerized: false },
  subAgents: {
    coord: { description: "Coordinator of the measurement evaluation.", systemPrompt: "Coordinate the evaluation.", tools: ["parallel_delegate", "run_task_graph"], maxIterations: 8 },
    analyst: { description: "Evaluates one measurement series.", systemPrompt: "Evaluate the measurement series you are given.", tools: [], maxIterations: 2 },
    surveyor: { description: "Evaluates one measurement series in several steps.", systemPrompt: "Evaluate the measurement series you are given.", tools: ["read_shared_facts"], maxIterations: 8 },
    relay: { description: "Hands a measurement series to an analyst.", systemPrompt: "Relay the evaluation to your analyst.", tools: ["parallel_delegate"], maxIterations: 4 },
    scribe: { description: "Evaluates one measurement series and saves it.", systemPrompt: "Evaluate the measurement series you are given.", tools: ["write_file"], maxIterations: 4 },
  },
}), "utf8");

await import("../tools/sub-agent.js");
await import("../tools/filesystem.js");
const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
const { turnSteeringManager } = await import("../agent/turn-steering.js");
const { resetSteeringCheckpointsForTests } = await import("../agent/steering-checkpoint.js");
const { resetSharedMemoryForTests } = await import("../swarm/memory.js");

const ROOT = "steering-fanout-root";

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const runCoordinator = () => runSubAgentWithStats({
  agentName: "coord",
  task: "Evaluate the Nordlicht measurement series A and B.",
  parentSessionId: ROOT,
  workspacePath: tempDir,
});

describe("a coordinator's fan-out pauses for the user's message", () => {
  let token: string;
  beforeEach(async () => {
    workerCalls.length = 0;
    coordinatorConvos.length = 0;
    relayConvos.length = 0;
    relayStep = () => text("Relayed.");
    turnSteeringManager.resetForTests();
    resetSteeringCheckpointsForTests();
    await resetSharedMemoryForTests();
    token = turnSteeringManager.markTurnActive(ROOT);
  });
  afterEach(() => {
    turnSteeringManager.markTurnDone(ROOT, token);
    resetSteeringCheckpointsForTests();
  });
  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("parallel_delegate: paused twice, resumed twice with the same call, each worker run once", async () => {
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("parallel_delegate", { tasks: [
          { agentName: "analyst", task: "Evaluate Nordlicht series A." },
          { agentName: "analyst", task: "Evaluate Nordlicht series B." },
        ] });
      }
      if (call === 2) {
        // A second message, typed while the coordinator decides on the first.
        turnSteeringManager.enqueue(ROOT, "Keep the summary short.");
        return toolCall("parallel_delegate", { resume: true });
      }
      if (call === 3) {
        for (const worker of workerCalls) worker.release(worker.task.includes("series A") ? "SERIES-A: 41 readings" : "SERIES-B: 17 readings");
        return toolCall("parallel_delegate", { resume: true });
      }
      return text("Series A has 41 readings, series B 17.");
    };
    const run = runCoordinator();
    await until(() => workerCalls.length === 2, "both workers to start");
    turnSteeringManager.enqueue(ROOT, "Also note the winter values.");
    const result = await run;

    expect(coordinatorConvos[1]).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(coordinatorConvos[1]).toContain("Also note the winter values.");
    expect(coordinatorConvos[1]).toContain("the tasks marked running keep working while you read it, and have not seen it.");
    expect(coordinatorConvos[1]).toContain("parallel_delegate({resume:true, tell:[{id:\"<id>\", note:\"<what changes for it>\"}]})");
    expect(coordinatorConvos[2]).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(coordinatorConvos[2]).toContain("Keep the summary short.");
    // The second, identical resume collected the work; it was not replayed from the cache.
    expect(coordinatorConvos[3]).toContain("SERIES-A: 41 readings");
    expect(coordinatorConvos[3]).toContain("SERIES-B: 17 readings");
    expect(coordinatorConvos.join("\n")).not.toContain("This is a cached result");
    expect(workerCalls).toHaveLength(2);
    expect(result.output).toContain("41 readings");
  });

  it("parallel_delegate: drop cancels a running worker and discards its result, naming the file it saved", async () => {
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("parallel_delegate", { tasks: [
          { agentName: "analyst", task: "Evaluate Nordlicht series A." },
          { agentName: "scribe", task: "Evaluate Nordlicht series B." },
        ] });
      }
      if (call === 2) {
        workerCalls.find((worker) => worker.task.includes("series A"))!.release("SERIES-A: 41 readings");
        return toolCall("parallel_delegate", { resume: true, drop: ["parallel_2"] });
      }
      return text("Series A has 41 readings.");
    };
    const run = runCoordinator();
    await until(() => workerCalls.length === 2, "both workers to start");
    // Series B saves its draft, and is evaluating on when the message comes.
    workerCalls.find((worker) => worker.task.includes("series B"))!.callTool("write_file", { path: "series/b.md", content: "# Series B: 17 readings" });
    await until(() => workerCalls.length === 3, "series B to go on after saving");
    turnSteeringManager.enqueue(ROOT, "Series B is not needed any more.");
    await run;

    const seriesB = workerCalls.filter((worker) => worker.task.includes("series B")).at(-1)!;
    expect(seriesB.signal?.aborted).toBe(true);
    expect(coordinatorConvos[2]).toContain("SERIES-A: 41 readings");
    // Its result is discarded, its file is not: the report says where it is, as write_file put it.
    expect(coordinatorConvos[2]).toContain("(dropped at the user's request; its result was discarded; the files it wrote stay in the workspace: generated/series/b.md)");
    expect(workerCalls).toHaveLength(3);
  });

  it("run_task_graph: no new node starts while paused; resume starts it, drop cancels another", async () => {
    // The coordinator's resume waits for the test, so the graph stays paused while series A ends.
    let decide!: () => void;
    const decided = new Promise<void>((resolve) => { decide = resolve; });
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("run_task_graph", { nodes: [
          { id: "a", agentName: "analyst", task: "Evaluate Nordlicht series A." },
          { id: "b", agentName: "scribe", task: "Evaluate Nordlicht series B." },
          { id: "c", agentName: "analyst", task: "Evaluate Nordlicht series C, building on series A.", dependsOn: ["a"] },
        ] });
      }
      if (call === 2) {
        return decided.then(() => toolCall("run_task_graph", { resume: true, drop: ["b"], tell: [
          { id: "a", note: "Winter only." }, { id: "b", note: "Winter only." }, { id: "c", note: "Winter only." }, { id: "x", note: "Nobody." },
        ] }));
      }
      return text("Series A has 41 readings, series C 9.");
    };
    const run = runCoordinator();
    await until(() => workerCalls.length === 2, "a and b to start");
    workerCalls.find((worker) => worker.task.includes("series B"))!.callTool("write_file", { path: "series/b-graph.md", content: "# Series B" });
    await until(() => workerCalls.length === 3, "b to go on after saving");
    turnSteeringManager.enqueue(ROOT, "Skip series B.");
    await until(() => coordinatorConvos.length === 2, "the coordinator to read the pause");
    expect(coordinatorConvos[1]).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(coordinatorConvos[1]).toContain("NOT STARTED");
    // Series A finishes while the graph is paused: c, which waits on it, does not start yet.
    workerCalls.find((worker) => worker.task.includes("series A"))!.release("SERIES-A: 41 readings");
    await new Promise((r) => setTimeout(r, 100));
    expect(workerCalls).toHaveLength(3);
    decide();
    await until(() => workerCalls.length === 4, "c to start after the resume");
    workerCalls.find((worker) => worker.task.includes("series C"))!.release("SERIES-C: 9 readings");
    await run;

    const seriesB = workerCalls.filter((worker) => worker.task.includes("series B")).at(-1)!;
    expect(seriesB.signal?.aborted).toBe(true);
    expect(coordinatorConvos[2]).toContain("- b [dropped: dropped at the user's request; any result it had was discarded; the files it wrote stay in the workspace: generated/series/b-graph.md]");
    // a had finished and c had not started; b was dropped by the same call, so it is not named.
    expect(coordinatorConvos[2]).toContain("Not told — not running, so the note went nowhere: a, c. Ignored — no such node id: x.");
    expect(coordinatorConvos[2]).toContain("- c [completed]");
    // The dropped node reads as dropped in the swarm state too, not as a failure.
    expect(coordinatorConvos[2]).not.toMatch(/- b \[failed\]/);
    // The pause report is not a finding to share with siblings.
    expect(coordinatorConvos[2]).not.toMatch(/auto_coord_run_task_graph_\w+: \[coord\/run_task_graph\] PAUSED/);
  });

  it("a run asked to wrap up ends before its next model call and says why", async () => {
    const windDown = new AbortController();
    windDown.abort();
    const result = await runSubAgentWithStats({
      agentName: "analyst",
      task: "Evaluate Nordlicht series D.",
      parentSessionId: ROOT,
      workspacePath: tempDir,
      windDownSignal: windDown.signal,
    });
    expect(workerCalls).toHaveLength(0);
    expect(result.output).toContain("was asked to wrap up early after the user's message");
  });

  it("the workers of a pausing fan-out do not read the user's message, nor do the runs they start; a run on its own does", async () => {
    // The caller reads the message and decides. In the lab the running workers read it too, and
    // wrote the work it asked for besides their own in 25 of 32 runs (1 of 10 without it).
    const MESSAGE = "Series B is no longer needed; evaluate series C instead.";
    relayStep = (call) => (call === 1
      ? toolCall("parallel_delegate", { tasks: [{ agentName: "analyst", task: "Evaluate Nordlicht series A for the relay." }] })
      : text("Relayed: series A has 41 readings."));
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("parallel_delegate", { tasks: [
          { agentName: "relay", task: "Have Nordlicht series A evaluated." },
          { agentName: "analyst", task: "Evaluate Nordlicht series B." },
        ] });
      }
      if (call === 2) {
        for (const worker of workerCalls) worker.release("41 readings.");
        return toolCall("parallel_delegate", { resume: true });
      }
      return text("Series A evaluated.");
    };
    const coordinated = runCoordinator();
    await until(() => workerCalls.length === 2, "the analyst and the relay's analyst to start");
    turnSteeringManager.enqueue(ROOT, MESSAGE);
    await coordinated;

    // The coordinator paused and read it; nothing below it did, and the relay's own fan-out did not pause.
    expect(coordinatorConvos[1]).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(coordinatorConvos[1]).toContain(MESSAGE);
    expect(relayConvos).toHaveLength(2);
    expect(relayConvos.join("\n")).not.toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(relayConvos.join("\n")).not.toContain(MESSAGE);
    expect(workerCalls.map((worker) => worker.task).join("\n")).not.toContain(MESSAGE);

    // The control: the same worker run on its own takes the message as its own instruction.
    workerCalls.length = 0;
    const alone = runSubAgentWithStats({ agentName: "analyst", task: "Evaluate Nordlicht series A.", parentSessionId: ROOT, workspacePath: tempDir });
    await until(() => workerCalls.length === 1, "the lone run's model call");
    expect(workerCalls[0]!.task).toContain(MESSAGE);
    expect(workerCalls[0]!.task).toContain("apply it to the REST of your work");
    workerCalls[0]!.release("Series A: 41 readings.");
    await alone;
  });

  it("tell hands a running worker its caller's note at its next step; one that ends first is named", async () => {
    const MESSAGE = "Only the winter values matter now.";
    const NOTE = "Count the winter readings only.";
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("parallel_delegate", { tasks: [
          { agentName: "surveyor", task: "Evaluate Nordlicht series A." },
          { agentName: "analyst", task: "Evaluate Nordlicht series B." },
        ] });
      }
      if (call === 2) return toolCall("parallel_delegate", { tell: [{ id: "*", note: NOTE }] });
      return text("Series A has 9 winter readings.");
    };
    const run = runCoordinator();
    await until(() => workerCalls.length === 2, "both workers to start");
    const surveyorCalls = () => workerCalls.filter((worker) => worker.task.includes("series A"));
    turnSteeringManager.enqueue(ROOT, MESSAGE);
    await until(() => coordinatorConvos.length === 2, "the coordinator to read the pause and tell its workers");

    // The surveyor goes on step by step: the note is in the first step it takes once it was sent.
    let withNote: string | undefined;
    for (let step = 1; step <= 6 && !withNote; step++) {
      const call = surveyorCalls()[step - 1]!;
      call.callTool("read_shared_facts", {});
      await until(() => surveyorCalls().length === step + 1, `the surveyor's step ${step + 1}`);
      if (surveyorCalls()[step]!.task.includes(NOTE)) withNote = surveyorCalls()[step]!.task;
    }
    expect(withNote).toContain("[NOTE FROM WHOEVER GAVE YOU THIS TASK — sent while you work]");
    expect(withNote).not.toContain(MESSAGE);
    // Read once: the step after it is not handed the note again.
    surveyorCalls().at(-1)!.callTool("read_shared_facts", {});
    const before = surveyorCalls().length;
    await until(() => surveyorCalls().length === before + 1, "the surveyor's step after the note");
    expect(surveyorCalls().at(-1)!.task.split(NOTE)).toHaveLength(2);
    surveyorCalls().at(-1)!.release("SERIES-A: 9 winter readings");
    // The analyst answers in its one step, which began before the note was sent.
    workerCalls.find((worker) => worker.task.includes("series B"))!.release("SERIES-B: 17 readings");
    await run;

    expect(coordinatorConvos[2]).toContain("SERIES-A: 9 winter readings");
    expect(coordinatorConvos[2]).toContain("Told — each reads its note at its next action: parallel_1, parallel_2.");
    expect(coordinatorConvos[2]).toContain("Note not read — finished before reading the note you sent, so check the result against it: parallel_2.");
  });
});
