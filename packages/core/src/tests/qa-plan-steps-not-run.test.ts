import { beforeAll, describe, expect, it, vi } from "vitest";
import { warmTextLanguageDetector } from "../agent/text-language.js";
import {
  buildQaVerdictInstruction,
  QA_UNBACKED_CHECK_VERDICT_RULE,
  runQaDeliveryLoop,
  type QaDeliveryDeps,
} from "../agent/qa-delivery-loop.js";
import { prependPlanStepsNotRunCaveat } from "../agent/citation-honesty.js";

/**
 * A REWRITE CANNOT DO THE WORK A PLAN STEP WAS FOR (session 7afef123, 2026-12-05).
 *
 * The plan's consistency check and web check never ran. The reviewer failed the answer, the rewrite
 * took 125 s and was discarded for figures it invented, and the answer shipped as it was, saying
 * "verified", with no word that nothing had checked it.
 */

beforeAll(async () => { await warmTextLanguageDetector(); });

const CRITERIA = ["every figure matches the document", "the prices are checked against current offers"];
const ANSWER = "The budget adds up to 74,500 EUR and every price was verified.";

function deps(over: Partial<QaDeliveryDeps>): QaDeliveryDeps {
  return {
    check: async () => ({ pass: false, flaws: "the prices were not checked" }),
    improve: async (answer) => `${answer} (reworded)`,
    maxRounds: 2,
    shipOnlyConfirmedRepairs: true,
    ...over,
  };
}

describe("the QA loop when planned work did not run", () => {
  it("does not rewrite: the answer ships as given, the repair named as skipped", async () => {
    const improve = vi.fn(async (answer: string) => `${answer} (reworded)`);
    const check = vi.fn(async () => ({ pass: false, flaws: "the prices were not checked" }));
    const result = await runQaDeliveryLoop(ANSWER, CRITERIA, deps({ check, improve, plannedWorkNotRun: true }));
    expect(improve).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ answer: ANSWER, status: "fail", passed: false, rounds: 0, repairSkipped: "plan_steps_not_run", flaws: ["the prices were not checked"] });
  });

  it("goes straight to the escalation, which can do the work", async () => {
    const improve = vi.fn(async (answer: string) => `${answer} (reworded)`);
    const escalate = vi.fn(async () => "The budget adds up to 74,500 EUR; the prices were checked against three current offers.");
    let checks = 0;
    const result = await runQaDeliveryLoop(ANSWER, CRITERIA, deps({
      check: async () => ({ pass: ++checks > 1, flaws: "the prices were not checked" }),
      improve,
      escalate,
      plannedWorkNotRun: true,
    }));
    expect(improve).not.toHaveBeenCalled();
    expect(escalate).toHaveBeenCalledTimes(1);
    expect(result.escalated).toBe(true);
    expect(result.answer).toContain("three current offers");
    expect(result.repairSkipped).toBeUndefined();
  });

  it("still rewrites first when no planned work is missing", async () => {
    const improve = vi.fn(async (answer: string) => `${answer} (reworded)`);
    const escalate = vi.fn(async () => "escalated");
    await runQaDeliveryLoop(ANSWER, CRITERIA, deps({ improve, escalate, maxRounds: 3 }));
    expect(improve).toHaveBeenCalledTimes(1);
  });

  it("leaves a passing answer alone", async () => {
    const result = await runQaDeliveryLoop(ANSWER, CRITERIA, deps({ check: async () => ({ pass: true }), plannedWorkNotRun: true }));
    expect(result).toMatchObject({ answer: ANSWER, passed: true });
    expect(result.repairSkipped).toBeUndefined();
  });
});

describe("prependPlanStepsNotRunCaveat", () => {
  const GERMAN = "Das Budget summiert sich auf 74.500 Euro. Alle Preise sind verifiziert und die Achslasten geprüft.";
  const ENGLISH = "The budget adds up to 74,500 euros. All prices are verified and the axle loads were checked.";

  it("names the steps that did not run and what that means for 'verified', in the answer's language first", () => {
    const out = prependPlanStepsNotRunCaveat(GERMAN, ["Zahlen auf Konsistenz prüfen", "Preise online abgleichen"]);
    expect(out.startsWith("> ⚠️ **Nicht alles geprüft** — geplante Schritte wurden nicht ausgeführt: „Zahlen auf Konsistenz prüfen“; „Preise online abgleichen“.")).toBe(true);
    expect(out).toContain("NICHT belegt");
    expect(out).toContain("planned steps did not run: “Zahlen auf Konsistenz prüfen”; “Preise online abgleichen”.");
    expect(out.endsWith(GERMAN)).toBe(true);

    const en = prependPlanStepsNotRunCaveat(ENGLISH, ["check the figures"]);
    expect(en.startsWith("> ⚠️ **Not everything was checked** — planned steps did not run: “check the figures”.")).toBe(true);
  });

  it("lists four steps and counts the rest, each held to one line", () => {
    const long = `check ${"every single figure ".repeat(20)}`;
    const out = prependPlanStepsNotRunCaveat(ENGLISH, ["a", "b", "c", long, "e", "f"]);
    expect(out).toContain(" and 2 more.");
    expect(out).toContain(" und 2 weitere.");
    expect(out).not.toContain("“e”");
    const clipped = /“(check every single figure[^”]*…)”/.exec(out)?.[1];
    expect(clipped).toBeDefined();
    expect(clipped!.length).toBeLessThanOrEqual(120);
    expect(clipped!.length).toBeGreaterThan(100);
  });

  it("never stacks", () => {
    const once = prependPlanStepsNotRunCaveat(GERMAN, ["Preise online abgleichen"]);
    expect(prependPlanStepsNotRunCaveat(once, ["Preise online abgleichen"])).toBe(once);
  });
});

describe("the verdict's rule on claims that something was checked", () => {
  const base = { criteria: CRITERIA, answer: ANSWER, requireEvidence: true };

  it("is given to a reviewer shown what the tools returned", () => {
    const withSources = buildQaVerdictInstruction({ ...base, sourceBlock: "SOURCE — …\n[search_documents]\nexcerpt\n(end of source)" });
    expect(withSources).toContain(QA_UNBACKED_CHECK_VERDICT_RULE);
    expect(withSources.indexOf(QA_UNBACKED_CHECK_VERDICT_RULE)).toBeGreaterThan(withSources.indexOf("(end of source)"));
  });

  it("is not given to one that cannot see them", () => {
    expect(buildQaVerdictInstruction(base)).not.toContain(QA_UNBACKED_CHECK_VERDICT_RULE);
  });
});
