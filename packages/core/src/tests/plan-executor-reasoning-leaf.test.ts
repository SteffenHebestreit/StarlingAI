import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnPlan } from "../agent/turn-plan.js";

const calls: string[] = [];

vi.mock("../tools/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/registry.js")>();
  return {
    ...actual,
    executeTool: vi.fn(async (name: string) => {
      calls.push(name);
      return { success: true, output: `${name} done: three findings` };
    }),
  };
});

const { getTool } = await import("../tools/registry.js");
await import("../tools/plan-executor.js");
const { persistTurnPlan } = await import("../agent/turn-plan.js");

const SESSION = "plan-reasoning-leaf";
const plan = (steps: TurnPlan["steps"]): TurnPlan => ({
  objective: "answer the question",
  steps,
  acceptanceCriteria: [],
  stopConditions: [],
  riskTier: "low",
  wide: false,
  createdAt: new Date(0).toISOString(),
});
const run = () => getTool("execute_plan")!.execute({}, { sessionId: SESSION, workspacePath: "/w" } as never);

/**
 * A tool-less `direct` step that consumes other steps' results and that nothing depends on is the
 * plan describing the reply the orchestrator writes next. Reported as YOURS TO DO it demanded
 * another execute_plan({completed}) round trip for work that IS the reply.
 */
describe("execute_plan — a trailing reasoning step is the answer, not a blocker", () => {
  beforeEach(() => { calls.length = 0; });
  afterEach(() => { vi.clearAllMocks(); });

  it("reports a tool-less direct step that consumes results and that nothing depends on as done — and names it as the final step", async () => {
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "gather the facts", kind: "delegate", agent: "researcher" },
      { id: "s2", description: "summarize the findings for the user", kind: "direct", dependsOn: ["s1"] },
    ]));
    const result = await run();
    expect(calls).toEqual(["delegate_to_agent"]);
    expect(result.metadata?.["done"]).toBe(2);
    expect(result.metadata?.["manual"]).toBe(0);
    expect(result.output).not.toMatch(/YOURS TO DO/);
    // Said plainly: nothing ran it; if it needs a tool after all, that tool has not been called.
    expect(result.output).toMatch(/FINAL STEP[\s\S]*s2[\s\S]*summarize the findings/);
    expect(result.output).toMatch(/did not run/);
  });

  it("keeps a standalone tool-less step as the orchestrator's own work", async () => {
    // No dependsOn: it consumes nothing, so it is not the synthesis of anything — "decide the
    // framing" is work the orchestrator does and reports, not the reply.
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "gather the facts", kind: "delegate", agent: "researcher" },
      { id: "s2", description: "decide the framing", kind: "direct" },
    ]));
    const result = await run();
    expect(result.metadata?.["manual"]).toBe(1);
    expect(result.output).toMatch(/YOURS TO DO[\s\S]*s2/);
  });

  it("counts a tool-less step that only the final report waits on as part of the reply too", async () => {
    // Session 71e3a090's plan: the orchestrator's own document queries, three research steps, its own
    // consistency checks on the document, and the report. Once s1 was marked done, s5 came back as
    // YOURS TO DO: 64 s to work the sums out and mark it done, then again in the reply.
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "query the document further", kind: "direct" },
      { id: "s2", description: "verify the electrics", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s3", description: "verify the appliances", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s4", description: "verify the vehicle", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s5", description: "own consistency checks", kind: "direct", dependsOn: ["s1"] },
      { id: "s6", description: "final report", kind: "direct", dependsOn: ["s1", "s2", "s3", "s4", "s5"] },
    ]));
    const first = await run();
    expect(calls).toEqual(["delegate_to_agent", "delegate_to_agent", "delegate_to_agent"]);
    expect(first.output).toMatch(/YOURS TO DO[\s\S]*s1/);
    const second = await getTool("execute_plan")!.execute({ completed: ["s1"] }, { sessionId: SESSION, workspacePath: "/w" } as never);
    expect(second.metadata?.["manual"]).toBe(0);
    expect(second.metadata?.["pending"]).toBe(0);
    expect(second.metadata?.["done"]).toBe(6);
    expect(second.output).not.toMatch(/YOURS TO DO/);
    expect(second.output).toMatch(/FINAL STEP[\s\S]*s5 — own consistency checks[\s\S]*s6 — final report/);
  });

  it("counts every step of a diamond of tool-less steps as the reply", async () => {
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "gather the facts", kind: "delegate", agent: "researcher" },
      { id: "s2", description: "check the sums", kind: "direct", dependsOn: ["s1"] },
      { id: "s3", description: "check the dates", kind: "direct", dependsOn: ["s1"] },
      { id: "s4", description: "write the report", kind: "direct", dependsOn: ["s2", "s3"] },
    ]));
    const result = await run();
    expect(result.metadata?.["done"]).toBe(4);
    expect(result.metadata?.["manual"]).toBe(0);
    expect(result.output).not.toMatch(/YOURS TO DO/);
  });

  it("hands over a tool-less step whose result a step with a tool waits on", async () => {
    // Its result is input to the write, not part of the reply: the orchestrator works it out first.
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "gather the facts", kind: "delegate", agent: "researcher" },
      { id: "s2", description: "decide what the note says", kind: "direct", dependsOn: ["s1"] },
      { id: "s3", description: "write the note", kind: "direct", tool: "write_file", toolArgs: { path: "note.md", content: "x" }, dependsOn: ["s2"] },
    ]));
    const result = await run();
    expect(result.metadata?.["manual"]).toBe(1);
    expect(result.output).toMatch(/YOURS TO DO[\s\S]*s2/);
  });

  it("still hands over a tool-less direct step that other steps wait on", async () => {
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "decide the outline", kind: "direct" },
      { id: "s2", description: "write it up", kind: "delegate", agent: "content_writer", dependsOn: ["s1"] },
    ]));
    const result = await run();
    expect(calls).toEqual([]);
    expect(result.metadata?.["manual"]).toBe(1);
    expect(result.output).toMatch(/YOURS TO DO/);
  });
});
