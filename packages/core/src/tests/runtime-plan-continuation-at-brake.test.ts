/**
 * A loop brake does not end a plan that still has specialist steps to run (session 7afef123,
 * 2026-12-05).
 *
 * The plan's first step was the orchestrator's own reading of the attachment; a consistency check
 * and a web check by specialists waited on it. The orchestrator searched the document round after
 * round without reporting the step done, the streak brake forced the answer, and neither check ran.
 * The runtime now makes the execute_plan call at the brake itself, once, marking the
 * orchestrator's step done, and hands the dispatched steps what the turn read from the documents.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LLMMessage } from "../providers/lmstudio.js";

const streamMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());
const completeMock = vi.hoisted(() => vi.fn(async (_messages: LLMMessage[]) => ({
  content: "Synthesized from the turn's own results.",
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
})));

vi.mock("../providers/index.js", () => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: (...args: Parameters<typeof completeMock>) => completeMock(...args),
    stream: (...args: unknown[]) => streamMock(...args),
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    applyActiveModelPreset: (model: unknown) => model,
    getActiveModelPreset: () => undefined,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
    createChatProvider: () => provider,
    tierModelDefaults: () => ({}),
  };
});

vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../guardrails/input.js", () => ({
  checkInput: vi.fn(() => ({ allowed: true, detectedPatterns: [] })),
  checkToolOutput: vi.fn(() => ({ allowed: true })),
}));
vi.mock("../guardrails/moderation.js", () => ({
  moderateInputText: vi.fn(async () => null),
  moderateToolResultText: vi.fn(async () => null),
}));
vi.mock("../guardrails/output.js", () => ({ scanOutput: vi.fn((text: string) => ({ safe: true, redacted: text })) }));
vi.mock("../audit/logger.js", () => ({
  logAudit: (...args: unknown[]) => auditMock(...args),
  subscribeToAudit: () => () => {},
}));

const REQUEST = "Analysiere den angehängten Restaurierungsplan des Boots und prüfe die Zahlen.";
const FINAL = "Die Analyse des Restaurierungsplans: Rumpf, Rigg und Motor sind eingeplant; die Prüfung der Zahlen steht im Bericht oben.";
const STEPS = [
  { id: "s1", description: "read the attached restoration plan", kind: "direct" },
  { id: "s2", description: "check the plan's figures for consistency", kind: "delegate", agent: "quality_supervisor", dependsOn: ["s1"] },
  { id: "s3", description: "check the part prices on the web", kind: "delegate", agent: "researcher", dependsOn: ["s1"] },
  { id: "s4", description: "write the analysis", kind: "direct", dependsOn: ["s2", "s3"] },
];

const tempDirs: string[] = [];
const executePlanCalls: Array<{ args: Record<string, unknown>; documents?: string }> = [];
const delegations: Array<Record<string, unknown>> = [];

afterEach(() => {
  streamMock.mockReset();
  auditMock.mockReset();
  completeMock.mockClear();
  executePlanCalls.length = 0;
  delegations.length = 0;
  delete process.env["SAI_CONFIG_PATH"];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function load(options: { planCreatedAt?: () => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sai-plan-continuation-"));
  tempDirs.push(dir);
  const workspacePath = join(dir, "workspace");
  mkdirSync(join(workspacePath, ".starlingai"), { recursive: true });
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath,
    agents: { mainAssistant: { toolMode: "orchestration_only" }, performance: { leanContextInjection: true } },
    orchestration: { discoveryPrefetch: false, planFirst: false, qaDeliveryLoop: false, riskGatedQA: false, finalResponseQaGate: false },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
  const { runTurn } = await import("../agent/runtime.js");
  await import("../tools/sub-agent.js");
  // Loaded before the test's own execute_plan is registered, so the runtime's import of it later
  // does not register the real one over it.
  await import("../tools/plan-executor.js");
  const { registerTool } = await import("../tools/registry.js");
  const { persistTurnPlan } = await import("../agent/turn-plan.js");
  resetSessionsForTests();
  const recordPlan = async (sessionId: string, createdAt: string) => persistTurnPlan(sessionId, {
    objective: "analyse the restoration plan",
    steps: STEPS as never,
    acceptanceCriteria: ["every figure is checked"],
    stopConditions: [],
    riskTier: "low",
    wide: false,
    createdAt,
    // As execute_plan left it when record_plan folded the plan in: the reading is the
    // orchestrator's, and the checks wait on it.
    outcomes: [{ id: "s1", status: "manual" }, { id: "s2", status: "pending" }, { id: "s3", status: "pending" }],
  });
  registerTool({
    name: "record_plan",
    description: "record a plan",
    parameters: { type: "object", properties: { objective: { type: "string" } } },
    execute: async (_args: Record<string, unknown>, ctx: { sessionId: string }) => {
      await recordPlan(ctx.sessionId, options.planCreatedAt?.() ?? new Date().toISOString());
      return { success: true, output: "Plan recorded. s1 is YOURS TO DO; s2 and s3 wait on it." };
    },
  });
  registerTool({
    name: "execute_plan",
    description: "run the recorded plan",
    parameters: { type: "object", properties: { completed: { type: "array", items: { type: "string" } } } },
    execute: async (args: Record<string, unknown>, ctx: { delegationDocuments?: string }) => {
      executePlanCalls.push({ args, ...(ctx.delegationDocuments ? { documents: ctx.delegationDocuments } : {}) });
      return { success: true, output: "s2 done: the figures add up. s3 done: two part prices changed.", metadata: { planExecution: true, done: 2 } };
    },
  });
  registerTool({
    name: "delegate_to_agent",
    description: "delegate a task",
    parameters: { type: "object", properties: { agentName: { type: "string" }, task: { type: "string" } } },
    execute: async (args: Record<string, unknown>) => {
      delegations.push(args);
      return { success: true, output: "delegated" };
    },
  });
  let search = 0;
  registerTool({
    name: "search_documents",
    description: "search the user's documents",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    execute: async () => {
      search += 1;
      return { success: true, output: `Top 1 excerpt(s):\n\n[1] (boat-plan.md, score 0.900)\nSECTION-${search}: the hull needs ${search * 12} new bronze screws.`, metadata: { hits: 1 } };
    },
  });
  const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
  return { session, runTurn };
}

function toolCallStream(callId: string, toolName: string, args: Record<string, unknown>) {
  return (async function* () {
    yield { type: "tool_call_start", toolCallId: callId, toolName };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield { type: "done", finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}
function textStream(text: string) {
  return (async function* () {
    yield { type: "text_delta", content: text };
    yield { type: "done", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}

/** A model that records the plan (when asked to), then searches the document on every call; once
 *  the plan's report is in front of it, it answers, unless `keepSearching`. */
function scriptModel(options: { recordsPlan: boolean; keepSearching?: boolean }) {
  let call = 0;
  streamMock.mockImplementation(() => {
    call += 1;
    if (call === 1 && options.recordsPlan) return toolCallStream("p1", "record_plan", { objective: "analyse" });
    if (executePlanCalls.length > 0 && !options.keepSearching) return textStream(FINAL);
    return toolCallStream(`q${call}`, "search_documents", { query: `restoration plan section ${call}` });
  });
}

const brakeRows = () => auditMock.mock.calls
  .filter(([event]) => event === "tool_loop_detected")
  .map(([, data]) => (data as { reason?: string }).reason);

const continuationRows = () => auditMock.mock.calls
  .filter(([event, data]) => event === "guardrail_flagged" && (data as { type?: string }).type === "plan_continued_at_loop_brake")
  .map(([, data]) => data as Record<string, unknown>);

describe("a loop brake on a turn whose plan still has specialist steps", () => {
  it("runs the plan on: marks the orchestrator's reading done and hands the checks what it read", async () => {
    const { session, runTurn } = await load();
    scriptModel({ recordsPlan: true });

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(continuationRows()).toEqual([expect.objectContaining({
      exit: "tool_streak_across_iterations",
      loopedTools: ["search_documents"],
      completed: ["s1"],
      dispatched: ["s2", "s3"],
    })]);
    expect(executePlanCalls).toHaveLength(1);
    expect(executePlanCalls[0]!.args).toEqual({ completed: ["s1"] });
    const documents = executePlanCalls[0]!.documents ?? "";
    expect(documents.startsWith("[WHAT THE TURN HAS READ FROM THE USER'S DOCUMENTS")).toBe(true);
    for (const n of [1, 2, 3]) expect(documents).toContain(`SECTION-${n}: the hull needs ${n * 12} new bronze screws.`);
    // The runtime made the call; no model call was spent on it: the plan, three searches, the answer.
    expect(streamMock).toHaveBeenCalledTimes(5);
    expect(delegations).toEqual([]);
    expect(result.response).toContain(FINAL);
    // The call is in the history like any other, with the plan's report as its result.
    const history = session.getHistory();
    const callMessage = history.find((m) => (m as { tool_calls?: Array<{ function: { name: string } }> }).tool_calls?.some((c) => c.function.name === "execute_plan"));
    expect(callMessage).toBeDefined();
    // The documents went to the steps, not into the call's arguments the history keeps.
    expect(JSON.stringify(callMessage)).not.toContain("SECTION-1");
  });

  it("does it once: a second brake ends the turn", async () => {
    const { session, runTurn } = await load();
    scriptModel({ recordsPlan: true, keepSearching: true });

    // Room for a second streak after the plan's report, so only the once-rule can stop a second run.
    await runTurn({ session, userMessage: REQUEST, maxIterationsOverride: 20 });

    // The first brake handed the plan on; the second, on the searches after its report, ended the turn.
    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);

    expect(continuationRows()).toHaveLength(1);
    expect(executePlanCalls).toHaveLength(1);
  });

  it("control: a plan that predates the turn is not run on", async () => {
    // The turn clears the slot when it starts; a plan dated before the turn that is in it anyway
    // was not made for this turn's request.
    const { session, runTurn } = await load({ planCreatedAt: () => new Date(Date.now() - 60_000).toISOString() });
    scriptModel({ recordsPlan: true });

    await runTurn({ session, userMessage: REQUEST });

    expect(continuationRows()).toEqual([]);
    expect(executePlanCalls).toEqual([]);
  });
});
