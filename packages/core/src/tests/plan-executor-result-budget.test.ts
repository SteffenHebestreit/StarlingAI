import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnPlan } from "../agent/turn-plan.js";

/**
 * THE RESULTS THE ORCHESTRATOR WRITES ITS ANSWER FROM, and how much of them it gets.
 *
 * Session 71e3a090 (2026-12-08): three research steps returned 14,373, 13,674 and 6,709 characters,
 * each was cut at 4,000 whatever the others used, and the answer left out everything in the cut
 * parts. The budget is now shared, and a cut part is named by its headings.
 */
const outputs = vi.hoisted(() => new Map<string, string>());

vi.mock("../tools/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/registry.js")>();
  return {
    ...actual,
    executeTool: vi.fn(async (_name: string, args: Record<string, unknown>) => {
      const step = /STEP (s\d+)/.exec(String(args["task"] ?? ""))?.[1] ?? "";
      return { success: true, output: outputs.get(step) ?? "done" };
    }),
  };
});

const { getTool } = await import("../tools/registry.js");
const { shareResultBudget, REPORTED_RESULTS_TOTAL_CHARS } = await import("../tools/plan-executor.js");
const { persistTurnPlan, loadTurnPlan } = await import("../agent/turn-plan.js");
const { PLAN_REPORT_MAX_CHARS } = await import("../agent/tool-result-format.js");
const { PLAN_VALUE_MAX } = await import("../swarm/memory.js");

const SESSION = "plan-result-budget";
const plan = (steps: TurnPlan["steps"]): TurnPlan => ({
  objective: "compare the three offers",
  steps,
  acceptanceCriteria: [],
  stopConditions: [],
  riskTier: "low",
  wide: false,
  createdAt: new Date(0).toISOString(),
});
const execute = (args: Record<string, unknown> = {}) => getTool("execute_plan")!.execute(args, { sessionId: SESSION, workspacePath: "/w" } as never);

/** A researcher's report of exactly `length` characters whose last sections are `tailHeadings`. */
function report(label: string, length: number, tailHeadings: readonly string[]): string {
  const tail = tailHeadings.map((heading, k) => `${k % 2 === 0 ? `## ${heading}` : `**${heading}**`}\n${"detail line\n".repeat(20)}`).join("");
  const head = `${label} findings\n${"a finding with its source\n".repeat(Math.ceil(length / 25))}`;
  return `${head.slice(0, length - tail.length - 1)}\n${tail}`;
}

afterEach(() => {
  outputs.clear();
  vi.clearAllMocks();
});

describe("shareResultBudget", () => {
  it("gives a short result all of it and splits what it leaves among the longer ones", () => {
    expect(shareResultBudget([14_373, 13_674, 6_709], 32_000)).toEqual([12_646, 12_645, 6_709]);
  });

  it("gives every result all of it when they fit, and never more than the total", () => {
    expect(shareResultBudget([3_000, 500, 9_000], 32_000)).toEqual([3_000, 500, 9_000]);
    const shares = shareResultBudget([40_000, 40_000, 40_000, 40_000], 32_000);
    expect(shares).toEqual([8_000, 8_000, 8_000, 8_000]);
  });
});

describe("execute_plan — the report's results", () => {
  it("shares the budget among the steps and names what each cut part covered (session 71e3a090)", async () => {
    outputs.set("s1", report("Pricing", 14_373, ["Fees", "Discounts", "Refunds"]));
    outputs.set("s2", report("Licensing", 13_674, ["Terms", "Renewal"]));
    outputs.set("s3", report("Support", 6_709, ["Opening hours"]));
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "check the pricing", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s2", description: "check the licensing", kind: "delegate", agent: "researcher", parallelGroup: 1 },
      { id: "s3", description: "check the support", kind: "delegate", agent: "researcher", parallelGroup: 1 },
    ]));

    const result = await execute();
    // The short one whole, its last section included; the two long ones at an even share of the rest.
    expect(result.output).toContain(outputs.get("s3")!.slice(-200));
    expect(result.output).toContain("clipped: 12646 of 14373 characters shown; the rest covers: Fees; Discounts; Refunds)");
    expect(result.output).toContain("clipped: 12645 of 13674 characters shown; the rest covers: Terms; Renewal)");
    // Three times what the old 4,000-a-step cut showed, inside the report's own cap.
    expect(result.output.length).toBeGreaterThan(REPORTED_RESULTS_TOTAL_CHARS);
    expect(result.output.length).toBeLessThan(PLAN_REPORT_MAX_CHARS);
  });

  it("stores what it showed, so the resumed call that finishes the plan shows the same", async () => {
    outputs.set("s2", report("Pricing", 30_000, ["Fees"]));
    outputs.set("s3", report("Licensing", 30_000, ["Terms"]));
    await persistTurnPlan(SESSION, plan([
      { id: "s1", description: "read the offers again", kind: "direct" },
      { id: "s2", description: "check the pricing", kind: "delegate", agent: "researcher" },
      { id: "s3", description: "check the licensing", kind: "delegate", agent: "researcher" },
    ]));

    const first = await execute();
    expect(first.output).toMatch(/YOURS TO DO[\s\S]*s1/);
    const stored = await loadTurnPlan(SESSION);
    expect(stored?.outcomes?.find((o) => o.id === "s2")?.result).toContain("clipped: 16000 of 30000 characters shown; the rest covers: Fees)");

    const second = await execute({ completed: ["s1"] });
    expect(second.metadata?.["pending"]).toBe(0);
    expect(second.output).toContain("clipped: 16000 of 30000 characters shown; the rest covers: Fees)");
    expect(second.output).toContain("clipped: 16000 of 30000 characters shown; the rest covers: Terms)");
    expect(second.metadata?.["planCreatedAt"]).toBe(new Date(0).toISOString());
  });

  it("fits what it stores into the plan store, with room for the plan itself", () => {
    expect(PLAN_VALUE_MAX).toBeGreaterThanOrEqual(REPORTED_RESULTS_TOTAL_CHARS * 1.5);
    expect(PLAN_REPORT_MAX_CHARS).toBeGreaterThanOrEqual(REPORTED_RESULTS_TOTAL_CHARS + 6_000);
  });
});
