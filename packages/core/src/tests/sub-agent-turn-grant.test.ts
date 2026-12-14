import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const completeMock = vi.fn();

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal) {
      return completeMock(messages, tools, signal);
    }
  },
}));

/**
 * An unbounded grant covers the TURN, so it reaches every run in the delegation tree.
 *
 * Session eb4f5863: the operator granted unbounded to a coordinator; the grant was filed
 * against the turn, but the deadline of the coordinator's children read only the run's OWN
 * grant. One child died on its 240 s default deadline minutes later, and its sibling asked
 * the operator again at 238 s. These drive the real runSubAgent loop with the grant held by
 * a SIBLING run of the same turn, never by the run under test.
 */

const ROOT = "grant-turn";
/** A sibling in the same turn: the run the operator actually answered for. */
const SIBLING = `sub:${ROOT}:mission_coordinator:1`;
const LATE_ANSWER = "Finished the current LLM run after the deadline.";

function writeConfig(): { tempDir: string } {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-turn-grant-"));
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath: tempDir,
    subAgents: {
      slow_agent: {
        description: "Turn grant fixture",
        systemPrompt: "Work the task.",
        tools: [],
        maxIterations: 2,
        turnTimeoutMs: 1000,
      },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  return { tempDir };
}

/** A completion that answers at 1500 ms — after the 1000 ms deadline — unless aborted. */
function slowCompletion(onAbort: () => void) {
  return (_messages: unknown, _tools: unknown, signal?: AbortSignal) => new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => {
      onAbort();
      reject(new Error("aborted"));
    }, { once: true });
    setTimeout(() => resolve({
      content: LATE_ANSWER,
      tool_calls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    }), 1500);
  });
}

describe("an unbounded grant on the turn reaches every run in it", () => {
  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    completeMock.mockReset();
    const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
    longRunningGenerationManager.resetForTests();
    vi.resetModules();
    const configLoader = await import("../config/loader.js");
    configLoader.resetConfigForTests();
    const swarmMemory = await import("../swarm/memory.js");
    await swarmMemory.resetSharedMemoryForTests();
  });

  it("a sibling's grant waives this run's deadline: the late answer comes back, nothing is aborted", async () => {
    const { tempDir } = writeConfig();
    vi.resetModules();
    let sawAbort = false;
    completeMock.mockImplementation(slowCompletion(() => { sawAbort = true; }));
    try {
      const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
      longRunningGenerationManager.markUnbounded(SIBLING);
      const { runSubAgentWithStats } = await import("../agent/sub-agent.js");

      const result = await runSubAgentWithStats({
        agentName: "slow_agent",
        task: "Do a slow thing.",
        parentSessionId: ROOT,
        workspacePath: tempDir,
      });

      // Reading only the run's own grant, the 1000 ms deadline aborts the call that would
      // answer at 1500 ms, and the run ends as a timeout without the answer.
      expect(sawAbort).toBe(false);
      expect(result.output).toContain(LATE_ANSWER);
      expect(result.stats.terminalState).toBe("completed");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it("the same run without any grant in its turn is still cut at the deadline (the case above discriminates)", async () => {
    const { tempDir } = writeConfig();
    vi.resetModules();
    let sawAbort = false;
    completeMock.mockImplementation(slowCompletion(() => { sawAbort = true; }));
    try {
      const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
      // A grant in a DIFFERENT turn must not leak into this one.
      longRunningGenerationManager.markUnbounded("sub:other-turn:mission_coordinator:1");
      const { runSubAgentWithStats } = await import("../agent/sub-agent.js");

      const result = await runSubAgentWithStats({
        agentName: "slow_agent",
        task: "Do a slow thing.",
        parentSessionId: ROOT,
        workspacePath: tempDir,
      });

      expect(sawAbort).toBe(true);
      expect(result.output).not.toContain(LATE_ANSWER);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it("a stop given after the turn grant still winds the run down", async () => {
    const { tempDir } = writeConfig();
    vi.resetModules();
    completeMock.mockImplementation(slowCompletion(() => {}));
    try {
      const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
      longRunningGenerationManager.markUnbounded(SIBLING);
      longRunningGenerationManager.requestStop(ROOT, "user_cancel:test", "test");
      const { runSubAgentWithStats } = await import("../agent/sub-agent.js");

      const startedAt = Date.now();
      const result = await runSubAgentWithStats({
        agentName: "slow_agent",
        task: "Do a slow thing.",
        parentSessionId: ROOT,
        workspacePath: tempDir,
      });
      const elapsedMs = Date.now() - startedAt;

      // With the stop poll under `!isUnbounded`, a turn-wide grant mutes the stop: the run
      // calls the model, the grant suspends the deadline, and the late answer comes back as
      // a completed run. Honoured, the stop winds the run down before its first call and
      // well before the 1000 ms deadline could have. (An operator stop reuses the timeout
      // wind-down path, so the terminal state reads "timeout".)
      expect(completeMock).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(1000);
      expect(result.output).not.toContain(LATE_ANSWER);
      expect(result.stats.terminalState).toBe("timeout");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);
});
