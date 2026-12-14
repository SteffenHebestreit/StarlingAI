import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwarmState } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";

// Mock the sub-agent runtime so we control each delegated attempt's output and
// stats without spinning real agents.
const runSubAgentMock = vi.fn(async ({ agentName, task }: SubAgentRunOptions) => `${agentName}:${task}`);
const runSubAgentWithStatsMock = vi.fn(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
  output: await runSubAgentMock(args),
  stats: {
    agentName: args.agentName,
    sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
    promptChars: 0,
    userContentChars: String(args.task ?? "").length,
    toolCount: 1,
    toolNames: ["web_search"],
    iterations: 1,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    maxIterations: 5,
    model: "mock",
    capabilities: [],
    terminalState: "completed" as const,
  },
}));

vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: runSubAgentMock,
  runSubAgentWithStats: runSubAgentWithStatsMock,
}));

const freshSwarmState = (): SwarmState => ({
  objective: "test",
  startedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  tasks: {},
});

// A substantial, source-grounded research body that the classifier treats as a
// real (non-stub) failure when terminalState=timeout/outcome=failure — exactly
// the shape a researcher leaves behind when an operator Stop cuts off its
// synthesis. It must be preserved, not discarded.
const RESEARCH_BODY =
  "Verified findings: the IM73A135V01 is an Infineon ANALOG MEMS microphone (LGA package), " +
  "NOT a digital I2S part. Datasheet SNR is 73 dB(A). For an ESP32 I2S capture chain it requires " +
  "an external ADC or a PDM/I2S codec. Sources: infineon.com product brief, alldatasheet.com listing. " +
  "An array of analog mics also needs matched bias and an analog front end before the ADC.";

describe("operator-stop halts delegation escalation and preserves evidence", () => {
  // Each test's own workspace: a delegation reads the promoted agents from it.
  let workspacePath = "";

  beforeEach(() => {
    workspacePath = mkdtempSync(join(tmpdir(), "sai-operator-stop-"));
    runSubAgentMock.mockClear();
    runSubAgentWithStatsMock.mockClear();
    vi.resetModules();
  });

  afterEach(async () => {
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();
    const memory = await import("../swarm/memory.js");
    await memory.resetSharedMemoryForTests();
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it("short-circuits a NEW delegation when the operator already stopped the turn", async () => {
    const [{ getTool }, { longRunningGenerationManager }] = await Promise.all([
      import("../tools/registry.js"),
      import("../agent/long-running-generation.js"),
    ]);
    await import("../tools/sub-agent.js");
    longRunningGenerationManager.resetForTests();

    // Latch a stop for the turn (root session) the way the operator dock does.
    const wait = longRunningGenerationManager.requestContinuation({
      agentName: "researcher",
      runSessionId: "session-stop-new",
      reason: "running long",
      elapsedMs: 1,
      completionTokens: 1,
      iterations: 1,
      waitTimeoutMs: 60_000,
    });
    const pending = longRunningGenerationManager.listPending();
    longRunningGenerationManager.resolveRequest(pending[0]!.id, "stop", "admin");
    await wait;
    expect(longRunningGenerationManager.isStopRequested("session-stop-new")).toBe(true);

    const delegate = getTool("delegate_to_agent");
    const result = await delegate!.execute(
      { agentName: "researcher", fallbackAgents: ["mission_coordinator"], task: "Research the IM73A135V01 mic" },
      { sessionId: "session-stop-new", workspacePath, swarmState: freshSwarmState() },
    );

    // No sub-agent should be spawned at all — the orchestrator is told to synthesize.
    expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.metadata?.["operatorStopped"]).toBe(true);
    expect(result.error ?? "").toMatch(/Operator stopped this turn/i);
    expect(result.error ?? "").toMatch(/do NOT delegate again/i);

    longRunningGenerationManager.resetForTests();
  }, 30_000);

  it("EXEMPTS the terminal auto-build delegation from the stop latch (Stop = build from what we have)", async () => {
    const [{ getTool }, { longRunningGenerationManager }] = await Promise.all([
      import("../tools/registry.js"),
      import("../agent/long-running-generation.js"),
    ]);
    await import("../tools/sub-agent.js");
    longRunningGenerationManager.resetForTests();

    // Latch a stop for the turn, as the operator dock does.
    const wait = longRunningGenerationManager.requestContinuation({
      agentName: "researcher",
      runSessionId: "session-stop-autobuild",
      reason: "running long",
      elapsedMs: 1,
      completionTokens: 1,
      iterations: 1,
      waitTimeoutMs: 60_000,
    });
    const pending = longRunningGenerationManager.listPending();
    longRunningGenerationManager.resolveRequest(pending[0]!.id, "stop", "admin");
    await wait;
    expect(longRunningGenerationManager.isStopRequested("session-stop-autobuild")).toBe(true);

    const delegate = getTool("delegate_to_agent");
    const result = await delegate!.execute(
      { agentName: "content_writer", task: "BUILD TASK — produce the deck from the verified findings" },
      // allowDelegationAfterOperatorStop = the terminal auto-build's exemption.
      { sessionId: "session-stop-autobuild", workspacePath, swarmState: freshSwarmState(), allowDelegationAfterOperatorStop: true },
    );

    // The build sub-agent runs despite the stop, and the latch is cleared so its own
    // long-running checks won't auto-stop it mid-build.
    const calledAgents = runSubAgentWithStatsMock.mock.calls.map((call) => call[0].agentName);
    expect(calledAgents).toContain("content_writer");
    expect(result.success).toBe(true);
    expect(result.metadata?.["operatorStopped"]).toBeUndefined();
    expect(longRunningGenerationManager.isStopRequested("session-stop-autobuild")).toBe(false);

    longRunningGenerationManager.resetForTests();
  }, 30_000);

  it("does not escalate to the fallback agent when the operator stops mid-run, and returns the partial evidence", async () => {
    const [{ getTool }, { longRunningGenerationManager }] = await Promise.all([
      import("../tools/registry.js"),
      import("../agent/long-running-generation.js"),
    ]);
    await import("../tools/sub-agent.js");
    longRunningGenerationManager.resetForTests();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "researcher") {
        // Simulate the operator clicking Stop while this researcher is running:
        // its synthesis is cut off, so it returns a timeout/failure result that
        // still carries the real findings it gathered.
        const w = longRunningGenerationManager.requestContinuation({
          agentName: "researcher",
          runSessionId: "session-stop-mid",
          reason: "running long",
          elapsedMs: 1,
          completionTokens: 1,
          iterations: 1,
          waitTimeoutMs: 60_000,
        });
        const p = longRunningGenerationManager.listPending().find((r) => r.runSessionId === "session-stop-mid");
        longRunningGenerationManager.resolveRequest(p!.id, "stop", "admin");
        await w;
        return {
          output: RESEARCH_BODY,
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 5,
            toolNames: ["web_search", "web_fetch"],
            iterations: 3,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            terminalState: "timeout",
            outcome: "failure",
          },
        };
      }
      // The fallback coordinator must NEVER run after a stop.
      return {
        output: "mission_coordinator: re-decomposed and re-delegated (should not happen)",
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: String(args.task ?? "").length,
          toolCount: 1,
          toolNames: ["parallel_delegate"],
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
          outcome: "success",
        },
      };
    });

    const delegate = getTool("delegate_to_agent");
    const result = await delegate!.execute(
      { agentName: "researcher", fallbackAgents: ["mission_coordinator"], task: "Research the IM73A135V01 mic" },
      { sessionId: "session-stop-mid", workspacePath, swarmState: freshSwarmState() },
    );

    // Only the researcher ran; the coordinator fallback was never escalated to.
    const calledAgents = runSubAgentWithStatsMock.mock.calls.map((call) => call[0].agentName);
    expect(calledAgents).toEqual(["researcher"]);
    expect(calledAgents).not.toContain("mission_coordinator");

    // The researcher's real evidence is surfaced (not discarded as "no agent completed").
    expect(result.success).toBe(true);
    expect(result.output).toContain("IM73A135V01");
    expect(result.output).toContain("ANALOG MEMS");
    expect(result.metadata?.["delegationOutcome"]).toBe("partial");

    longRunningGenerationManager.resetForTests();
  }, 30_000);

  it("does not escalate to the fallback agent once the caller asked the run to wrap up (a paused fan-out's stop)", async () => {
    // agent/steering-checkpoint.ts: `stop` on a paused member winds its run down through
    // ctx.windDownSignal. The run hands back what it has; trying the fallback next would start the
    // work over that the user's message asked to end.
    const [{ getTool }] = await Promise.all([import("../tools/registry.js")]);
    await import("../tools/sub-agent.js");

    // The researcher fails with nothing usable, which escalates to the fallback; the control shows it does.
    const delegateOnce = async (askedToWrapUp: boolean) => {
      runSubAgentWithStatsMock.mockClear();
      const windDown = new AbortController();
      const seenSignals: Array<AbortSignal | undefined> = [];
      runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
        seenSignals.push(args.windDownSignal);
        if (args.agentName === "researcher" && askedToWrapUp) windDown.abort();
        return {
          output: args.agentName === "researcher" ? "" : "mission_coordinator: started the research over",
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 1,
            toolNames: ["web_search"],
            iterations: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            terminalState: args.agentName === "researcher" ? "error" : "completed",
            outcome: args.agentName === "researcher" ? "failure" : "success",
          },
        };
      });
      await getTool("delegate_to_agent")!.execute(
        { agentName: "researcher", fallbackAgents: ["mission_coordinator"], task: "Research the IM73A135V01 mic" },
        { sessionId: `session-wind-down-${askedToWrapUp}`, workspacePath, swarmState: freshSwarmState(), windDownSignal: windDown.signal },
      );
      return { agents: runSubAgentWithStatsMock.mock.calls.map((call) => call[0].agentName), seenSignals, windDown };
    };

    const control = await delegateOnce(false);
    expect(control.agents).toEqual(["researcher", "mission_coordinator"]);

    const wrapped = await delegateOnce(true);
    expect(wrapped.agents).toEqual(["researcher"]);
    // The run itself was handed the signal, so it could wrap up rather than be cut off.
    expect(wrapped.seenSignals[0]).toBe(wrapped.windDown.signal);
  }, 30_000);

  it("a run its caller cancels gives its turn slot back; one that ran keeps it", async () => {
    // A run dropped after the user's message delivered nothing: the work replacing it must still be
    // able to run on the same agent within the turn's per-agent cap.
    const [{ getTool }] = await Promise.all([import("../tools/registry.js")]);
    await import("../tools/sub-agent.js");
    const delegateOnce = async (cancelled: boolean) => {
      const counts = new Map<string, number>();
      const abort = new AbortController();
      runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
        if (cancelled) abort.abort();
        return {
          output: cancelled ? "" : RESEARCH_BODY,
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 1,
            toolNames: ["web_search"],
            iterations: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            terminalState: cancelled ? "error" : "completed",
            outcome: cancelled ? "failure" : "success",
          },
        };
      });
      await getTool("delegate_to_agent")!.execute(
        { agentName: "researcher", task: "Research the IM73A135V01 mic" },
        { sessionId: `session-slot-${cancelled}`, workspacePath, swarmState: freshSwarmState(), signal: abort.signal, _turnAgentCounts: counts },
      );
      return counts.get("researcher");
    };
    expect(await delegateOnce(false)).toBe(1);
    expect(await delegateOnce(true)).toBe(0);
  }, 30_000);
});
