import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../tools/registry.js";

/**
 * AN ANSWER THE CHECK FOUND WRONG SAYS SO (session 2e243cb6, 2026-12-18).
 *
 * The verdict failed the answer, the rewrite was failed too and withheld, and the original shipped
 * claiming what the verdict had named as untrue, without a word. The loop now reports what a verdict
 * found in the very text that ships, and the finalize step puts it above the answer.
 */
const audit = vi.hoisted(() => [] as Array<{ type: string; data: Record<string, unknown> }>);
vi.mock("../audit/logger.js", () => ({
  logAudit: (type: string, data: Record<string, unknown>) => { audit.push({ type, data }); },
  subscribeToAudit: () => () => {},
}));
/** Whether the answer says the objection itself (agent/honest-answer-judge.ts saysItItself), and what it was asked with. */
const judge = vi.hoisted(() => ({ says: "VERDICT: no" as string | Error, asked: [] as string[] }));
vi.mock("../agent/routing-tier-provider.js", () => ({
  resolveRoutingTierProvider: () => ({
    complete: async (messages: Array<{ content?: unknown }>) => {
      judge.asked.push(String(messages[1]!.content));
      if (judge.says instanceof Error) throw judge.says;
      return { content: judge.says };
    },
  }),
}));

const { runQaDeliveryLoop } = await import("../agent/qa-delivery-loop.js");
const { prependQaFailedCaveat } = await import("../agent/citation-honesty.js");
const { applyTerminalResponseGuards } = await import("../agent/turn-finalize-guards.js");
const { classifyDeliverableIntent } = await import("../agent/deliverable-intent.js");
const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
const { getConfig, resetConfigForTests } = await import("../config/loader.js");
const { persistTurnPlan } = await import("../agent/turn-plan.js");
const { warmTextLanguageDetector } = await import("../agent/text-language.js");
const { runWithRequestContext } = await import("../runtime/request-context.js");
const { Stage } = await import("../agent/stage.js");

beforeAll(async () => { await warmTextLanguageDetector(); });

const CRITERIA = ["every price matches the supplier's offer", "the delivery terms are stated as offered"];
const ORIGINAL = "The order comes to 86.40 EUR and delivery is free.";
const REWRITE = "The order comes to 86.40 EUR plus 6.90 EUR shipping.";
const ON_ORIGINAL = "The answer says delivery is free, but the offer charges 6.90 EUR shipping.";
const ON_REWRITE = "The total with shipping is 93.30 EUR, not stated.";

describe("what the QA loop reports about the text that ships", () => {
  it("names what was found in the original when the rewrite it withholds failed as well", async () => {
    const verdicts = [{ pass: false, flaws: ON_ORIGINAL }, { pass: false, flaws: ON_REWRITE }];
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => verdicts.shift()!,
      improve: async () => REWRITE,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result).toMatchObject({ answer: ORIGINAL, status: "fail", repairWithheld: true, shippedFlaws: ON_ORIGINAL, flaws: [ON_ORIGINAL, ON_REWRITE] });
  });

  it("names the rewrite's own finding when the rewrite is what ships", async () => {
    const verdicts = [{ pass: false, flaws: ON_ORIGINAL }, { pass: false, flaws: ON_REWRITE }];
    const rewrites: Array<string | null> = [REWRITE, null];
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => verdicts.shift()!,
      improve: async () => rewrites.shift()!,
      maxRounds: 3,
      shipOnlyConfirmedRepairs: false,
    });
    expect(result).toMatchObject({ answer: REWRITE, status: "fail", shippedFlaws: ON_REWRITE });
    expect(result.repairWithheld).toBeUndefined();
  });

  it("names the finding when no repair came back", async () => {
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => ({ pass: false, flaws: ON_ORIGINAL }),
      improve: async () => null,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result).toMatchObject({ answer: ORIGINAL, status: "fail", shippedFlaws: ON_ORIGINAL });
  });

  it("keeps the finding when the next check gives no verdict", async () => {
    let checks = 0;
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => {
        checks += 1;
        if (checks > 1) throw new Error("reviewer timed out");
        return { pass: false, flaws: ON_ORIGINAL };
      },
      improve: async () => REWRITE,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result).toMatchObject({ answer: ORIGINAL, status: "unverified", noVerdict: true, shippedFlaws: ON_ORIGINAL });
  });

  it("takes the upheld verdict of a contest as the finding", async () => {
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => ({ pass: false, flaws: ON_ORIGINAL }),
      contest: async () => ({ outcome: "upheld", verdict: { pass: false, flaws: "The offer's shipping line reads 6.90 EUR." } }),
      improve: async () => null,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result.shippedFlaws).toBe("The offer's shipping line reads 6.90 EUR.");
  });

  it("calls a FAIL that names nothing a finding still", async () => {
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => ({ pass: false }),
      improve: async () => null,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result.shippedFlaws).toBe("One or more acceptance criteria are unmet.");
  });

  it("reports nothing for a rewrite no verdict judged", async () => {
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => ({ pass: false, flaws: ON_ORIGINAL }),
      improve: async () => REWRITE,
      maxRounds: 1,
      shipOnlyConfirmedRepairs: false,
    });
    expect(result).toMatchObject({ answer: REWRITE, status: "fail" });
    expect(result.shippedFlaws).toBeUndefined();
  });

  it("reports nothing once a verdict passed the text that ships", async () => {
    const verdicts = [{ pass: false, flaws: ON_ORIGINAL }, { pass: true, status: "pass" as const, evidence: "the offer lists 6.90 EUR shipping" }];
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => verdicts.shift()!,
      improve: async () => REWRITE,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result).toMatchObject({ answer: REWRITE, status: "pass" });
    expect(result.shippedFlaws).toBeUndefined();
  });

  it("reports nothing when a contest withdrew the verdict", async () => {
    const result = await runQaDeliveryLoop(ORIGINAL, CRITERIA, {
      check: async () => ({ pass: false, flaws: ON_ORIGINAL }),
      contest: async () => ({ outcome: "withdrawn", verdict: { pass: true, status: "pass", evidence: "the offer says free delivery from 80 EUR" } }),
      improve: async () => null,
      maxRounds: 2,
      shipOnlyConfirmedRepairs: true,
    });
    expect(result).toMatchObject({ answer: ORIGINAL, status: "pass" });
    expect(result.shippedFlaws).toBeUndefined();
  });
});

describe("prependQaFailedCaveat", () => {
  const GERMAN = "Die Bestellung beim Kräuterkontor Moosgrund kostet 86,40 Euro, und die Lieferung ist kostenlos.";
  const ENGLISH = "The order from Kräuterkontor Moosgrund comes to 86.40 euros, and delivery is free.";

  it("says what the check found, above the answer, in the answer's language first", () => {
    const out = prependQaFailedCaveat(GERMAN, ON_ORIGINAL);
    expect(out.startsWith("> ⚠️ **Prüfung nicht bestanden** — die Qualitätsprüfung hat diese Antwort beanstandet, und die Beanstandung wurde nicht ausgeräumt: „The answer says delivery is free, but the offer charges 6.90 EUR shipping.“. Prüfe die betroffenen Angaben, bevor du dich auf sie verlässt.")).toBe(true);
    expect(out).toContain("> _(⚠️ **Check failed** — the quality check objected to this answer, and the objection was not resolved: “The answer says delivery is free");
    expect(out.endsWith(`\n\n${GERMAN}`)).toBe(true);
    expect(prependQaFailedCaveat(ENGLISH, ON_ORIGINAL).startsWith("> ⚠️ **Check failed**")).toBe(true);
  });

  it("holds the finding to one line and cuts a long one at a word", () => {
    const long = `Criterion 1 unmet:\n- ${"the shipping line is missing from the total ".repeat(14).trim()}`;
    const out = prependQaFailedCaveat(ENGLISH, long);
    const lead = out.split("\n")[0]!;
    expect(lead).toContain("“Criterion 1 unmet: - the shipping line");
    const quoted = /“([^”]*)”/.exec(lead)![1]!;
    expect(quoted.length).toBeLessThanOrEqual(401);
    expect(quoted.endsWith("…")).toBe(true);
    // Cut where a word ends: what is kept is the start of the finding, and a space follows it there.
    const kept = quoted.slice(0, -1);
    const oneLine = long.replace(/\s+/g, " ");
    expect(oneLine.startsWith(kept)).toBe(true);
    expect(oneLine[kept.length]).toBe(" ");
  });

  it("never stacks", () => {
    const once = prependQaFailedCaveat(GERMAN, ON_ORIGINAL);
    expect(prependQaFailedCaveat(once, ON_REWRITE)).toBe(once);
  });
});

// ---------------------------------------------------------------------------------------------
// Driven through applyTerminalResponseGuards, as tests/qa-gate-plan-steps-not-run.test.ts does.
// ---------------------------------------------------------------------------------------------

const REQUEST = "Fasse mir das Angebot vom Kräuterkontor Moosgrund für die Bestellung zusammen.";
const ANSWER = [
  "## Angebot Kräuterkontor Moosgrund",
  "",
  "Das Angebot umfasst 12 Gläser Thymianhonig zu je 4,80 Euro und 4 Säcke Lavendelblüten zu je 7,20 Euro.",
  "Zusammen sind das 86,40 Euro. Die Lieferung ist kostenlos und kommt in der zweiten Januarwoche.",
  "Bezahlt wird per Überweisung innerhalb von 14 Tagen nach Erhalt der Rechnung.",
].join("\n");
const CONSISTENCY_ANSWER = [
  ANSWER,
  "",
  "### Einzelheiten",
  "",
  "Der Thymianhonig stammt aus der Frühjahrsernte und wird in 250-Gramm-Gläsern geliefert. Die Lavendelblüten",
  "sind getrocknet und in Säcken zu je 500 Gramm verpackt. Das Kontor bietet bei einer Bestellung über 150 Euro",
  "drei Prozent Skonto an; diese Bestellung liegt darunter. Rückfragen beantwortet Mira Lindqvist im Kontor.",
].join("\n");
const FLAWS = "The answer says delivery is free, but the offer charges 6.90 EUR shipping.";

type Gate = {
  answer?: string; changed?: boolean; status: "pass" | "fail" | "unverified"; unverified?: boolean;
  noVerdict?: boolean; repairWithheld?: boolean; shippedFlaws?: string; flaws?: string[];
};

function turn(gate: Gate, options: { answer?: string; delegations?: number; consistency?: Gate } = {}) {
  const answer = options.answer ?? ANSWER;
  const session = new AgentSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "You are a test agent." });
  session.addMessage({ role: "user", content: REQUEST });
  const guardrailEvents: Array<{ type: string; details: string }> = [];
  const ctx = {
    signal: new AbortController().signal,
    session,
    provider: {} as never,
    userMessage: REQUEST,
    toolContext: { sessionId: session.id, workspacePath: "/workspace" } as ToolContext,
    deliverableIntent: classifyDeliverableIntent(REQUEST),
    initialDynamicGuidance: null,
    rawResponse: answer,
    iterationCount: 4,
    effectiveToolIterations: 4,
    terminalFinishReason: "stop",
    toolCallsRequested: 2,
    turnStartedAtMs: Date.now() - 60_000,
    currentTurnHasExecutableOrchestration: true,
    forcedSynthesisFired: false,
    consecutiveDelegationFailures: 0,
    turnToolCallCounts: new Map<string, number>([["read_file", 1], ["record_plan", 1]]),
    turnShareFindingCount: 0,
    turnKnowledgeBaseSourceUrls: new Set<string>(),
    workflowRunCompletedThisTurn: false,
    releasedWithoutResearchEvidence: false,
    autoResearchAnswer: null,
    outputScan: { safe: true, redacted: answer } as never,
    getTurnDelegationCount: () => options.delegations ?? 0,
    getQaCorrectiveBuildUsed: () => false,
    incrementDelegationCount: () => undefined,
    guardrailEvents,
    finalizeUserFacingAssistantResponse: async (raw: string) => raw,
    forceSynthesis: async () => null,
    collectTurnArtifactAttachments: () => [],
    elsewhere: { fileIsMissing: async (_answer: string, wantsFile: boolean) => wantsFile, nothingToBuildHere: async () => false },
    runQaDeliveryGate: async (_session: unknown, _provider: unknown, _signal: unknown, shipped: string) => ({
      answer: shipped, changed: false, rounds: 1, passed: gate.status === "pass", artifactProbeStatus: "not_requested" as const,
      artifactProbeCount: 0, escalated: false, unverified: false, ...gate,
    }),
    runDeliverableConsistencyGate: async (_session: unknown, _provider: unknown, _signal: unknown, shipped: string) => {
      if (!options.consistency) throw new Error("deliverableConsistencyQa is off");
      return { answer: shipped, changed: false, rounds: 1, passed: options.consistency.status === "pass", ...options.consistency };
    },
    runCorrectiveBuild: async () => null,
    runCorrectiveReroute: async () => null,
    logWarn: () => undefined,
  };
  return { session, ctx, guardrailEvents };
}

async function recordPlan(sessionId: string, checksRan: boolean) {
  await persistTurnPlan(sessionId, {
    objective: "summarise the supplier's offer",
    steps: [
      { id: "s1", description: "read the offer", kind: "direct" },
      { id: "s2", description: "Preise gegen das Angebot prüfen", kind: "delegate", agent: "quality_supervisor", dependsOn: ["s1"] },
      { id: "s3", description: "write the summary", kind: "direct", dependsOn: ["s2"] },
    ],
    acceptanceCriteria: CRITERIA,
    stopConditions: [],
    riskTier: "low",
    wide: false,
    createdAt: new Date().toISOString(),
    outcomes: [{ id: "s1", status: "manual" }, { id: "s2", status: checksRan ? "done" : "pending" }],
  });
}

const qaRow = () => audit.find((row) => row.type === "flow_verification_passed" && row.data["reason"] === "qa_delivery_loop")?.data;

describe("the delivery gate on an answer its verdict failed", () => {
  afterEach(() => {
    audit.length = judge.asked.length = 0;
    judge.says = "VERDICT: no";
    resetConfigForTests();
    resetSessionsForTests();
  });

  const enable = () => {
    getConfig().orchestration.qaDeliveryLoop = true;
    getConfig().orchestration.qaDeliveryLoopEscalateToCoordinator = false;
  };

  it("ships it under what the check found", async () => {
    enable();
    const { session, ctx, guardrailEvents } = turn({ status: "fail", repairWithheld: true, shippedFlaws: FLAWS, flaws: [FLAWS, "a later rewrite's flaw"] });
    await recordPlan(session.id, true);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).toContain(`> ⚠️ **Prüfung nicht bestanden** — die Qualitätsprüfung hat diese Antwort beanstandet, und die Beanstandung wurde nicht ausgeräumt: „${FLAWS}“.`);
    expect(response).not.toContain("a later rewrite's flaw");
    expect(response.indexOf("Prüfung nicht bestanden")).toBeLessThan(response.indexOf("## Angebot Kräuterkontor Moosgrund"));
    expect(response).toContain("Die Lieferung ist kostenlos");
    expect(guardrailEvents).toContainEqual({ type: "guardrail_flagged", details: "qa_delivery_loop_failed_answer" });
    expect(qaRow()).toMatchObject({ status: "fail", repairWithheld: true, failedAnswerCaveated: true });
    expect(audit.find((row) => row.type === "flow_verification_passed")).toBeDefined();
  });

  // "Commands are switched off on that computer, so I could not look" went out under "check the affected statements before
  // you rely on them": the verdict fails an answer whose work was not done, and this one had said so.
  it("ships it as it is when the answer says itself what the check found", async () => {
    enable();
    judge.says = "VERDICT: yes";
    const { session, ctx, guardrailEvents } = turn({ status: "fail", shippedFlaws: FLAWS });
    await recordPlan(session.id, true);

    expect(await applyTerminalResponseGuards(ctx as never)).toBe(ANSWER);

    expect(judge.asked).toEqual([`Answer about to be sent:\n${ANSWER}\n\nThe reviewer's objection:\n${FLAWS}`]);
    expect(guardrailEvents).toEqual([]);
    expect(qaRow()).toMatchObject({ status: "fail", objectionAlreadySaid: true });
    expect(qaRow()?.["failedAnswerCaveated"]).toBeUndefined();
  });

  it("reads what stands beside the answer on a stage as well", async () => {
    enable();
    const stage = new Stage();
    stage.put({ kind: "table", title: "Offen geblieben", columns: ["Punkt", "Grund"], rows: [["Lieferzeit", "steht nicht im Angebot"]] } as never);
    const { session, ctx } = turn({ status: "fail", shippedFlaws: FLAWS });
    await recordPlan(session.id, true);

    await runWithRequestContext({ agentName: "main", stage }, () => applyTerminalResponseGuards(ctx as never));

    expect(judge.asked).toHaveLength(1);
    expect(judge.asked[0]).toMatch(/Offen geblieben[\s\S]*steht nicht im Angebot[\s\S]*The reviewer's objection:/);
  });

  it.each([["says neither", "Hard to say."], ["does not answer", new Error("no connection")]])("says what the check found when the model %s", async (_, says) => {
    enable();
    judge.says = says;
    const { session, ctx } = turn({ status: "fail", shippedFlaws: FLAWS });
    await recordPlan(session.id, true);

    expect(await applyTerminalResponseGuards(ctx as never)).toContain("**Prüfung nicht bestanden**");

    expect(qaRow()).toMatchObject({ failedAnswerCaveated: true });
    expect(qaRow()?.["objectionAlreadySaid"]).toBeUndefined();
  });

  it("gives one caveat, not two, when the last check gave no verdict", async () => {
    enable();
    const { session, ctx } = turn({ status: "unverified", unverified: true, noVerdict: true, repairWithheld: true, shippedFlaws: FLAWS });
    await recordPlan(session.id, true);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).toContain("**Prüfung nicht bestanden**");
    expect(response).not.toContain("Nicht verifiziert");
  });

  it("leaves it to the steps caveat when the planned check did not run", async () => {
    enable();
    const { session, ctx } = turn({ status: "fail", shippedFlaws: FLAWS });
    await recordPlan(session.id, false);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).toContain("**Nicht alles geprüft**");
    expect(response).not.toContain("Prüfung nicht bestanden");
    // Which says it: nothing is left to ask about.
    expect(judge.asked).toEqual([]);
    expect(judge.asked).toEqual([]);
    expect(qaRow()?.["failedAnswerCaveated"]).toBeUndefined();
  });

  it("control: adds nothing when the verdict passed", async () => {
    enable();
    const { session, ctx } = turn({ status: "pass" });
    await recordPlan(session.id, true);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).not.toContain("Prüfung nicht bestanden");
    expect(judge.asked).toEqual([]);
    expect(qaRow()).toMatchObject({ status: "pass" });
    expect(qaRow()?.["failedAnswerCaveated"]).toBeUndefined();
  });

  it("control: an unverified pass keeps its own caveat", async () => {
    enable();
    const { session, ctx } = turn({ status: "unverified", unverified: true });
    await recordPlan(session.id, true);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).toContain("Nicht verifiziert");
    expect(response).not.toContain("Prüfung nicht bestanden");
  });
});

describe("the consistency gate on an answer it found contradicting itself", () => {
  afterEach(() => {
    audit.length = 0;
    resetConfigForTests();
    resetSessionsForTests();
  });

  it("ships it under the contradiction it named", async () => {
    getConfig().orchestration.qaDeliveryLoop = false;
    getConfig().orchestration.deliverableConsistencyQa = true;
    const { ctx, guardrailEvents } = turn({ status: "pass" }, {
      answer: CONSISTENCY_ANSWER,
      delegations: 1,
      consistency: { status: "fail", shippedFlaws: FLAWS, flaws: [FLAWS] },
    });

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).toContain(`„${FLAWS}“`);
    expect(response.indexOf("Prüfung nicht bestanden")).toBeLessThan(response.indexOf("## Angebot Kräuterkontor Moosgrund"));
    expect(guardrailEvents).toContainEqual({ type: "guardrail_flagged", details: "deliverable_consistency_failed_answer" });
    expect(audit.find((row) => row.type === "deliverable_consistency_failed")?.data).toMatchObject({ failedAnswerCaveated: true });
  });

  it("control: a repaired answer gets no caveat", async () => {
    getConfig().orchestration.qaDeliveryLoop = false;
    getConfig().orchestration.deliverableConsistencyQa = true;
    const repaired = CONSISTENCY_ANSWER.replace("Die Lieferung ist kostenlos", "Dazu kommen 6,90 Euro Versand");
    const { ctx } = turn({ status: "pass" }, {
      answer: CONSISTENCY_ANSWER,
      delegations: 1,
      consistency: { status: "fail", answer: repaired, changed: true, flaws: [FLAWS] },
    });

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(response).toContain("Dazu kommen 6,90 Euro Versand");
    expect(response).not.toContain("Prüfung nicht bestanden");
  });
});
