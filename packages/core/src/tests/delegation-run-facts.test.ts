import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwarmState, ToolContext, ToolResult } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";

/**
 * WHAT A DELEGATION HANDS UP OF WHERE ITS RUN WORKED.
 *
 * What an agent did on a linked computer, on a server or in a service leaves no file in this workspace. Its run says so
 * (agent/sub-agent.ts SubAgentRunResult.workedElsewhere), and everything behind it that asks whether a file was made
 * goes by that: so it has to come up from every delegation, whatever became of its run.
 */
type Run = Partial<Omit<SubAgentRunResult, "stats">> & { stats?: Partial<SubAgentRunResult["stats"]> };
const runs = vi.hoisted(() => ({ byAgent: {} as Record<string, unknown[]>, asked: [] as string[] }));
vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: vi.fn(async () => "done"),
  runSubAgentWithStats: vi.fn(async ({ agentName, parentSessionId }: SubAgentRunOptions): Promise<SubAgentRunResult> => {
    runs.asked.push(agentName);
    const { stats, ...rest } = (runs.byAgent[agentName]?.shift() ?? {}) as Run;
    return {
      output: `${agentName} looked it up: web01 has 42 GB free, web02 has 17 GB free, and both run nginx 1.29.`,
      ...rest,
      stats: {
        agentName, sessionId: `sub:${parentSessionId}:${agentName}:test`, promptChars: 0, userContentChars: 0, toolCount: 1, toolNames: ["ssh_exec"],
        iterations: 1, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, maxIterations: 5, model: "mock", capabilities: [],
        terminalState: "completed", outcome: "success", ...stats,
      },
    };
  }),
}));

const THERE: Run = { workedElsewhere: true };
const PICTURE = { filename: "shot.png", outputPath: "generated/mcp/shot.png", screenshot: true };

describe("what a delegation says of work on another machine", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sai-run-facts-"));
    vi.resetModules();
  });
  afterEach(async () => {
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(dir, { recursive: true, force: true });
    runs.byAgent = {};
    runs.asked = [];
  });

  async function ask(tool: string, args: Record<string, unknown>, byAgent: Record<string, Run[]>, more: Partial<ToolContext> = {}): Promise<ToolResult> {
    runs.byAgent = byAgent;
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const now = new Date().toISOString();
    const swarmState: SwarmState = { objective: "test", startedAt: now, updatedAt: now, tasks: {} };
    return getTool(tool)!.execute(args, { sessionId: `facts-${tool}`, workspacePath: dir, swarmState, ...more } as ToolContext);
  }
  const TASK = "Check how much space is left on the servers web01 and web02 with df -h.";

  it("nothing where its run did none", async () => {
    const result = await ask("delegate_to_agent", { agentName: "shell_agent", task: TASK }, {});
    expect(result.success).toBe(true);
    expect(result.metadata).not.toHaveProperty("workedElsewhere");
  });

  it("that it was done, of a run that ended well", async () => {
    const result = await ask("delegate_to_agent", { agentName: "shell_agent", task: TASK }, { shell_agent: [THERE] });
    expect(result).toMatchObject({ success: true, metadata: { workedElsewhere: true } });
  });

  it("also of a run that was cut short, and of one that failed", async () => {
    const cut = await ask("delegate_to_agent", { agentName: "researcher", task: TASK }, {
      researcher: [{ ...THERE, output: "Findings so far: web01 has 42 GB free of 100 GB on its root partition; the logs of nginx fill 11 GB of it. ".repeat(4), stats: { terminalState: "timeout", outcome: "failure" } }],
    });
    expect(cut).toMatchObject({ success: true, metadata: { partialFallback: true, workedElsewhere: true } });

    const failed = await ask("delegate_to_agent", { agentName: "shell_agent", task: TASK }, {
      shell_agent: [{ ...THERE, output: "[Sub-agent error: the model did not answer]", stats: { terminalState: "error", outcome: "failure" } }],
    });
    expect(failed).toMatchObject({ success: false, metadata: { workedElsewhere: true } });
  });

  it("and does not call the report of a failed one a file it never wrote", async () => {
    const task = { agentName: "content_writer", task: "The free space of web01 as disk.md in its home folder.", deliverable: "file" };
    const report = "The report has been saved as disk.md on web01. The second server is off.";
    const why = async (run: Run) => String((await ask("delegate_to_agent", task, { content_writer: [{ ...run, output: report, stats: { outcome: "failure" } }] })).error);
    expect(await why({})).toContain("its reply claims a file it never wrote");
    expect(await why(THERE)).toContain(report);
  });

  it("of the first agent, when another one takes the task over from it", async () => {
    const result = await ask("delegate_to_agent", { agentName: "shell_agent", fallbackAgents: ["ops_triage"], task: TASK }, {
      shell_agent: [{ ...THERE, output: "[Sub-agent error: the model did not answer]", stats: { terminalState: "error", outcome: "failure" } }],
    });
    expect(runs.asked).toEqual(["shell_agent", "ops_triage"]);
    expect(result).toMatchObject({ success: true, metadata: { agentName: "ops_triage", workedElsewhere: true } });
  });

  it("of one slice among several, and of one node of a graph", async () => {
    const slices = await ask("parallel_delegate", { tasks: [
      { agentName: "researcher", task: "Find the newest version of nginx." }, { agentName: "shell_agent", task: TASK },
    ] }, { shell_agent: [THERE] });
    expect(runs.asked.sort()).toEqual(["researcher", "shell_agent"]);
    expect(slices.metadata).toMatchObject({ workedElsewhere: true });

    const graph = await ask("run_task_graph", { nodes: [
      { id: "find", agentName: "researcher", task: "Find the newest version of nginx." }, { id: "check", agentName: "shell_agent", task: TASK, dependsOn: ["find"] },
    ] }, { shell_agent: [THERE] });
    expect(graph.metadata).toMatchObject({ workedElsewhere: true });
  });

  it("and in the turn's record of loops a picture of the browser is no file its run made", async () => {
    const loops: NonNullable<ToolContext["_turnLoopRuns"]> = [];
    await ask("delegate_to_agent", { agentName: "researcher", task: "The prices of the shop." }, {
      researcher: [{ artifacts: [PICTURE, { filename: "prices.md", outputPath: "generated/prices.md" }], loopEnforced: { toolName: "browser_screenshot", count: 4 } as never }],
    }, { _turnLoopRuns: loops });
    expect(loops.map(({ paths }) => paths)).toEqual([["generated/prices.md"]]);
  });

  it("and takes a run that only took a picture of its browser for none that made the file", async () => {
    const shots: Run = { artifacts: [PICTURE], stats: { toolNames: ["browser_navigate", "browser_screenshot"] }, output: "I will now write the price list with all twelve articles into one file." };
    const task = { agentName: "content_writer", task: "The price list of the shop as prices.md.", deliverable: "file" };
    const seen = await ask("delegate_to_agent", task, { content_writer: [shots] });
    expect(seen.success).toBe(false);
    const made = await ask("delegate_to_agent", task, { content_writer: [{ ...shots, artifacts: [PICTURE, { filename: "prices.md", outputPath: "generated/prices.md" }] }] });
    expect(made).toMatchObject({ success: true, metadata: { artifacts: [PICTURE, { filename: "prices.md" }] } });
  });
});
