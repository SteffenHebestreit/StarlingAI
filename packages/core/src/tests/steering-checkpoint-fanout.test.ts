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
 * coordinator's duplicate-call cache; `drop` cancels a worker and its result is discarded; and a
 * paused graph starts no new node until it is resumed.
 */

interface WorkerCall {
  task: string;
  signal?: AbortSignal;
  release: (content: string) => void;
}
const workerCalls: WorkerCall[] = [];
/** The coordinator's model calls, each as the conversation it was sent. */
const coordinatorConvos: string[] = [];
let coordinatorStep: (call: number, convo: string) => unknown;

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
      workerCalls.push({ task, ...(signal ? { signal } : {}), release: (content) => resolve(text(content)) });
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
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
  },
}), "utf8");

await import("../tools/sub-agent.js");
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
    expect(coordinatorConvos[2]).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(coordinatorConvos[2]).toContain("Keep the summary short.");
    // The second, identical resume collected the work; it was not replayed from the cache.
    expect(coordinatorConvos[3]).toContain("SERIES-A: 41 readings");
    expect(coordinatorConvos[3]).toContain("SERIES-B: 17 readings");
    expect(coordinatorConvos.join("\n")).not.toContain("This is a cached result");
    expect(workerCalls).toHaveLength(2);
    expect(result.output).toContain("41 readings");
  });

  it("parallel_delegate: drop cancels a running worker and discards its result", async () => {
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("parallel_delegate", { tasks: [
          { agentName: "analyst", task: "Evaluate Nordlicht series A." },
          { agentName: "analyst", task: "Evaluate Nordlicht series B." },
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
    turnSteeringManager.enqueue(ROOT, "Series B is not needed any more.");
    await run;

    const seriesB = workerCalls.find((worker) => worker.task.includes("series B"))!;
    expect(seriesB.signal?.aborted).toBe(true);
    expect(coordinatorConvos[2]).toContain("SERIES-A: 41 readings");
    expect(coordinatorConvos[2]).toContain("dropped at the user's request");
    expect(workerCalls).toHaveLength(2);
  });

  it("run_task_graph: no new node starts while paused; resume starts it, drop cancels another", async () => {
    // The coordinator's resume waits for the test, so the graph stays paused while series A ends.
    let decide!: () => void;
    const decided = new Promise<void>((resolve) => { decide = resolve; });
    coordinatorStep = (call) => {
      if (call === 1) {
        return toolCall("run_task_graph", { nodes: [
          { id: "a", agentName: "analyst", task: "Evaluate Nordlicht series A." },
          { id: "b", agentName: "analyst", task: "Evaluate Nordlicht series B." },
          { id: "c", agentName: "analyst", task: "Evaluate Nordlicht series C, building on series A.", dependsOn: ["a"] },
        ] });
      }
      if (call === 2) return decided.then(() => toolCall("run_task_graph", { resume: true, drop: ["b"] }));
      return text("Series A has 41 readings, series C 9.");
    };
    const run = runCoordinator();
    await until(() => workerCalls.length === 2, "a and b to start");
    turnSteeringManager.enqueue(ROOT, "Skip series B.");
    await until(() => coordinatorConvos.length === 2, "the coordinator to read the pause");
    expect(coordinatorConvos[1]).toContain("PAUSED FOR THE USER'S MESSAGE");
    expect(coordinatorConvos[1]).toContain("NOT STARTED");
    // Series A finishes while the graph is paused: c, which waits on it, does not start yet.
    workerCalls.find((worker) => worker.task.includes("series A"))!.release("SERIES-A: 41 readings");
    await new Promise((r) => setTimeout(r, 100));
    expect(workerCalls).toHaveLength(2);
    decide();
    await until(() => workerCalls.length === 3, "c to start after the resume");
    workerCalls.find((worker) => worker.task.includes("series C"))!.release("SERIES-C: 9 readings");
    await run;

    const seriesB = workerCalls.find((worker) => worker.task.includes("series B"))!;
    expect(seriesB.signal?.aborted).toBe(true);
    expect(coordinatorConvos[2]).toContain("- b [dropped: dropped at the user's request");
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

  it("a worker of a pausing fan-out applies the user's message to its own task only; a run on its own to the rest of its work", async () => {
    // In the lab a running worker took on the work the message asked for while its caller delegated
    // the same work again: both wrote it. The caller decides what is added, dropped or reassigned.
    turnSteeringManager.enqueue(ROOT, "Series B is no longer needed; evaluate series C instead.");
    coordinatorStep = (call) => (call === 1
      ? toolCall("parallel_delegate", { tasks: [{ agentName: "analyst", task: "Evaluate Nordlicht series A." }] })
      : text("Series A evaluated."));
    const coordinated = runCoordinator();
    await until(() => workerCalls.length === 1, "the worker's model call");
    expect(workerCalls[0]!.task).toContain("Series B is no longer needed");
    expect(workerCalls[0]!.task).toContain("Whoever gave you this task reads it too");
    expect(workerCalls[0]!.task).not.toContain("apply it to the REST of your work");
    workerCalls[0]!.release("Series A: 41 readings.");
    await coordinated;

    // The control: the same worker run on its own takes the message as its own instruction.
    workerCalls.length = 0;
    const alone = runSubAgentWithStats({ agentName: "analyst", task: "Evaluate Nordlicht series A.", parentSessionId: ROOT, workspacePath: tempDir });
    await until(() => workerCalls.length === 1, "the lone run's model call");
    expect(workerCalls[0]!.task).toContain("apply it to the REST of your work");
    workerCalls[0]!.release("Series A: 41 readings.");
    await alone;
  });
});
