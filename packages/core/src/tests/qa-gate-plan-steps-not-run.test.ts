import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../tools/registry.js";

/**
 * THE QA GATE ON A TURN WHOSE PLAN DID NOT FINISH (session 7afef123, 2026-12-05).
 *
 * Driven through applyTerminalResponseGuards: the plan the turn recorded is in the plan slot, the
 * gate is the test's, and what is checked is what the gate is told and what the answer ships with.
 */
const audit = vi.hoisted(() => [] as Array<{ type: string; data: Record<string, unknown> }>);
vi.mock("../audit/logger.js", () => ({
  logAudit: (type: string, data: Record<string, unknown>) => { audit.push({ type, data }); },
  subscribeToAudit: () => () => {},
}));

const { applyTerminalResponseGuards } = await import("../agent/turn-finalize-guards.js");
const { classifyDeliverableIntent } = await import("../agent/deliverable-intent.js");
const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
const { getConfig, resetConfigForTests } = await import("../config/loader.js");
const { persistTurnPlan } = await import("../agent/turn-plan.js");
const { warmTextLanguageDetector } = await import("../agent/text-language.js");

beforeAll(async () => { await warmTextLanguageDetector(); });

const REQUEST = "Analysiere den angehängten Restaurierungsplan des Boots und prüfe die Zahlen.";
const ANSWER = [
  "## Analyse des Restaurierungsplans",
  "",
  "Der Plan sieht drei Abschnitte vor: Rumpf, Rigg und Motor. Für den Rumpf sind 36 neue Bronzeschrauben eingeplant,",
  "für das Rigg neue Wanten aus Edelstahl und für den Motor neue Kolbenringe und ein Impeller.",
  "Die Kosten summieren sich laut Plan auf 7.400 Euro; die Zahlen sind verifiziert.",
].join("\n");

type GateArgs = { plannedWorkNotRun?: boolean };

function turn(gateStatus: "pass" | "fail", history: Array<Record<string, unknown>> = []) {
  const session = new AgentSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "You are a test agent." });
  session.addMessage({ role: "user", content: REQUEST });
  for (const message of history) session.addMessage(message as never);
  const gateCalls: GateArgs[] = [];
  const ctx = {
    signal: new AbortController().signal,
    session,
    provider: {} as never,
    userMessage: REQUEST,
    toolContext: { sessionId: session.id, workspacePath: "/workspace" } as ToolContext,
    deliverableIntent: classifyDeliverableIntent(REQUEST),
    initialDynamicGuidance: null,
    rawResponse: ANSWER,
    iterationCount: 6,
    effectiveToolIterations: 6,
    terminalFinishReason: "tool_streak_across_iterations",
    toolCallsRequested: 5,
    turnStartedAtMs: Date.now() - 60_000,
    currentTurnHasExecutableOrchestration: true,
    forcedSynthesisFired: true,
    consecutiveDelegationFailures: 0,
    turnToolCallCounts: new Map<string, number>([["search_documents", 3], ["record_plan", 1]]),
    turnShareFindingCount: 0,
    turnKnowledgeBaseSourceUrls: new Set<string>(),
    workflowRunCompletedThisTurn: false,
    releasedWithoutResearchEvidence: false,
    autoResearchAnswer: null,
    outputScan: { safe: true, redacted: ANSWER } as never,
    getTurnDelegationCount: () => 0,
    getQaCorrectiveBuildUsed: () => false,
    incrementDelegationCount: () => undefined,
    guardrailEvents: [] as Array<{ type: string; details: string }>,
    finalizeUserFacingAssistantResponse: async (raw: string) => raw,
    forceSynthesis: async () => null,
    collectTurnArtifactAttachments: () => [],
    elsewhere: { fileIsMissing: async (_answer: string, wantsFile: boolean) => wantsFile, nothingToBuildHere: async () => false },
    runQaDeliveryGate: async (
      _session: unknown, _provider: unknown, _signal: unknown, answer: string, _criteria: string[], _maxRounds: number,
      _escalate?: unknown, _requireEvidence?: boolean, plannedWorkNotRun?: boolean,
    ) => {
      gateCalls.push({ plannedWorkNotRun });
      return {
        answer, changed: false, rounds: 0, passed: gateStatus === "pass", status: gateStatus,
        artifactProbeStatus: "not_requested" as const, artifactProbeCount: 0, escalated: false, unverified: false,
        ...(gateStatus === "fail" && plannedWorkNotRun ? { repairSkipped: "plan_steps_not_run" as const } : {}),
      };
    },
    runDeliverableConsistencyGate: async () => { throw new Error("deliverableConsistencyQa is off"); },
    runCorrectiveBuild: async () => null,
    runCorrectiveReroute: async () => null,
    logWarn: () => undefined,
  };
  return { session, ctx, gateCalls };
}

async function recordPlan(sessionId: string) {
  await persistTurnPlan(sessionId, {
    objective: "analyse the restoration plan",
    steps: [
      { id: "s1", description: "read the attached restoration plan", kind: "direct" },
      { id: "s2", description: "Zahlen des Plans auf Konsistenz prüfen", kind: "delegate", agent: "quality_supervisor", dependsOn: ["s1"] },
      { id: "s3", description: "Teilepreise online abgleichen", kind: "delegate", agent: "researcher", dependsOn: ["s1"] },
      { id: "s4", description: "write the analysis", kind: "direct", dependsOn: ["s2", "s3"] },
    ],
    acceptanceCriteria: ["every figure is checked against the plan", "the part prices are checked against current offers"],
    stopConditions: [],
    riskTier: "low",
    wide: false,
    createdAt: new Date().toISOString(),
    outcomes: [{ id: "s1", status: "manual" }, { id: "s2", status: "pending" }, { id: "s3", status: "pending" }],
  });
}

const qaRow = () => audit.find((row) => row.type === "flow_verification_passed" && row.data["reason"] === "qa_delivery_loop")?.data;

describe("the QA gate on a turn whose plan did not run its checks", () => {
  afterEach(() => {
    audit.length = 0;
    resetConfigForTests();
    resetSessionsForTests();
  });

  const enable = () => {
    getConfig().orchestration.qaDeliveryLoop = true;
    getConfig().orchestration.qaDeliveryLoopEscalateToCoordinator = false;
  };

  it("tells the gate, and ships the failed answer saying which checks did not run", async () => {
    enable();
    const { session, ctx, gateCalls } = turn("fail");
    await recordPlan(session.id);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(gateCalls).toEqual([{ plannedWorkNotRun: true }]);
    expect(response).toContain("**Nicht alles geprüft** — geplante Schritte wurden nicht ausgeführt: „Zahlen des Plans auf Konsistenz prüfen“; „Teilepreise online abgleichen“.");
    expect(response).toContain("Die Kosten summieren sich laut Plan auf 7.400 Euro");
    expect(response.indexOf("Nicht alles geprüft")).toBeLessThan(response.indexOf("Analyse des Restaurierungsplans"));
    expect(qaRow()).toMatchObject({ planStepsNotRun: ["s2", "s3"], repairSkipped: "plan_steps_not_run", status: "fail" });
  });

  it("adds nothing when the verdict passed", async () => {
    enable();
    const { session, ctx, gateCalls } = turn("pass");
    await recordPlan(session.id);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(gateCalls).toEqual([{ plannedWorkNotRun: true }]);
    expect(response).not.toContain("Nicht alles geprüft");
  });

  it("control: checks the orchestrator ran by hand count as run", async () => {
    enable();
    const call = (id: string, agentName: string) => ({
      role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "delegate_to_agent", arguments: JSON.stringify({ agentName, task: "check" }) } }],
    });
    const result = (id: string, agentName: string) => ({ role: "tool", tool_call_id: id, content: `[${agentName}]: checked.`, metadata: { agentName } });
    const { session, ctx, gateCalls } = turn("fail", [call("d1", "quality_supervisor"), result("d1", "quality_supervisor"), call("d2", "researcher"), result("d2", "researcher")]);
    await recordPlan(session.id);

    const response = await applyTerminalResponseGuards(ctx as never);

    expect(gateCalls).toEqual([{ plannedWorkNotRun: false }]);
    expect(response).not.toContain("Nicht alles geprüft");
    expect(qaRow()?.["planStepsNotRun"]).toBeUndefined();
  });
});
