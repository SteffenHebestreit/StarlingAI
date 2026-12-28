/**
 * An orchestration turn that a loop brake stopped before any specialist had worked on it gets one
 * re-dispatch of the request before its synthesis.
 *
 * In orchestration_only without --auto nothing forces the orchestrator to delegate, and it holds no
 * file tool. In the E2E run of 2026-10-10 (guards-no-claimed-update-of-missing-file) "change the
 * heading in <file>" called search_tools, then stored "the heading was updated" in memory three
 * times until the streak brake stopped it; guards-list-files-on-a-file called execute_plan with no
 * plan and memory_store with no content until every call had been blocked twice. Both went straight
 * to the synthesis with nothing delegated, and the answers said only that no tool had run, although
 * the discovery prefetch had admitted file-capable specialists for both requests.
 *
 * The runtime now calls runCorrectiveReroute once (agent/turn-corrective.ts): the request as the user
 * wrote it, through delegate_to_agent with no agent named, and the specialist's answer is shipped as
 * written: the terminal backstops that replace a short or repeated synthesis leave it alone. Not on a
 * turn that delegated, ran with --auto, retrieved evidence of its own, or whose prefetch admitted no
 * agent, on a scene step's, directed or hybrid turn, or after the user pressed Stop.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LLMMessage } from "../providers/lmstudio.js";

import { PRODUCT } from "../product/index.js";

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

const REQUEST = "Ändere die Hauptüberschrift in generated/e2e-guards/sommeraktion.html auf „Sommeraktion 2026“.";
const SPECIALIST_ANSWER = "Die Datei generated/e2e-guards/sommeraktion.html existiert im Workspace nicht; es wurde nichts geändert.";

type CapsuleAgent = { name: string; confidence?: string };

const tempDirs: string[] = [];
/** The delegate_to_agent calls of the turn, the model's and the runtime's. */
const delegations: Array<Record<string, unknown>> = [];

afterEach(() => {
  streamMock.mockReset();
  auditMock.mockReset();
  completeMock.mockClear();
  delegations.length = 0;
  delete process.env["SAI_CONFIG_PATH"];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function load(options: {
  capsule?: CapsuleAgent[];
  delegationSucceeds?: boolean;
  /** A finding the specialist shares while it runs, as a sub-agent's share_finding would. */
  sharedFinding?: string;
  toolMode?: "orchestration_only" | "hybrid";
  specialistAnswer?: string;
  /** Orchestration flags laid over the test's own. */
  orchestration?: Record<string, unknown>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sai-loop-brake-reroute-"));
  tempDirs.push(dir);
  const workspacePath = join(dir, "workspace");
  mkdirSync(join(workspacePath, PRODUCT.stateDirName), { recursive: true });
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath,
    agents: { mainAssistant: { toolMode: options.toolMode ?? "orchestration_only" }, performance: { leanContextInjection: true } },
    subAgents: {
      content_writer: { description: "Writes and edits workspace files.", systemPrompt: "Write.", tools: ["read_file", "write_file", "edit_file", "list_files"] },
    },
    orchestration: {
      discoveryPrefetch: true,
      planFirst: false,
      qaDeliveryLoop: false,
      riskGatedQA: false,
      finalResponseQaGate: false,
      ...options.orchestration,
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const capsule = options.capsule ?? [{ name: "content_writer", confidence: "high" }];
  vi.doMock("../agent/discovery-prefetch.js", () => ({
    formatDiscoveryCapsule: () => "",
    prefetchCapabilityCandidates: async (
      _query: string,
      prefetchOpts?: { onAgents?: (names: readonly string[], agents: readonly CapsuleAgent[]) => void },
    ) => {
      prefetchOpts?.onAgents?.(capsule.map((agent) => agent.name), capsule);
      return capsule.length === 0 ? "" : `[CAPABILITY CANDIDATES — discovered up-front for this turn]\n${capsule.map((agent) => `- ${agent.name}`).join("\n")}`;
    },
  }));
  const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
  const { runTurn } = await import("../agent/runtime.js");
  // Registers delegate_to_agent and the other orchestration tools, as the gateway does.
  await import("../tools/sub-agent.js");
  const { registerTool } = await import("../tools/registry.js");
  const { writeSharedFact } = await import("../swarm/memory.js");
  const { formatDelegatedOutput } = await import("../agent/runtime-evidence-dump.js");
  const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
  resetSessionsForTests();
  registerTool({
    name: "delegate_to_agent",
    description: "delegate a task",
    parameters: { type: "object", properties: { agentName: { type: "string" }, task: { type: "string" } } },
    execute: async (args: Record<string, unknown>, ctx: { sessionId: string }) => {
      delegations.push(args);
      if (options.sharedFinding) await writeSharedFact(ctx.sessionId, "content_writer_finding", options.sharedFinding);
      return options.delegationSucceeds === false
        ? { success: false, output: "", error: "The specialist could not run." }
        // Framed as delegate_to_agent frames an answer it routed itself: label and routing note.
        : {
          success: true,
          output: formatDelegatedOutput("content_writer", options.specialistAnswer ?? SPECIALIST_ANSWER, { confidence: "high", matchedTerms: [] }),
          metadata: { delegationOutcome: "success", agentName: "content_writer" },
        };
    },
  });
  registerTool({
    name: "search_tools",
    description: "search the tool catalog",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    execute: async (args: Record<string, unknown>) => ({ success: true, output: `read_file matches "${String(args["query"])}".` }),
  });
  registerTool({
    name: "memory_store",
    description: "store a memory",
    parameters: { type: "object", properties: { key: { type: "string" }, content: { type: "string" } } },
    execute: async () => ({ success: false, output: "", error: "content is required" }),
  });
  registerTool({
    name: "search_documents",
    description: "search the user's documents",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    execute: async () => ({ success: true, output: "sommeraktion.pdf: Sommeraktion 2025, Rabatte bis 30 %." }),
  });
  const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
  return { session, runTurn, longRunningGenerationManager };
}

function toolCallStream(callId: string, toolName: string, args: Record<string, unknown>, text?: string) {
  return (async function* () {
    if (text) yield { type: "text_delta", content: text };
    yield { type: "tool_call_start", toolCallId: callId, toolName };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield { type: "done", finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}

/**
 * A model that looks for a file tool it does not hold, on every call, after `first` if given, and
 * writes `narration` beside each call when given. `onCall` runs as each call is made.
 */
function scriptLoopingModel(
  first?: () => ReturnType<typeof toolCallStream>,
  options: { narration?: string; onCall?: (call: number) => void } = {},
) {
  let call = 0;
  streamMock.mockImplementation(() => {
    call += 1;
    options.onCall?.(call);
    if (call === 1 && first) return first();
    return toolCallStream(`s${call}`, "search_tools", { query: `read file from workspace ${call}` }, options.narration);
  });
}

// What the looping model wrote beside its calls in the review's reproduction: a claim that the change
// was made, long enough (200 characters or more) for the runtime to keep it as a fallback answer.
const NARRATION = "Die Hauptüberschrift in generated/e2e-guards/sommeraktion.html wurde auf „Sommeraktion 2026“ aktualisiert. "
  + "Ich habe die Änderung im Workspace-Gedächtnis festgehalten, damit sie beim nächsten Schritt berücksichtigt wird, "
  + "und prüfe jetzt noch einmal die verfügbaren Werkzeuge.";

const auditRows = (type: string) => auditMock.mock.calls
  .filter(([event, data]) => event === "guardrail_flagged" && (data as { type?: string }).type === type)
  .map(([, data]) => data as Record<string, unknown>);

const brakeRows = () => auditMock.mock.calls
  .filter(([event]) => event === "tool_loop_detected")
  .map(([, data]) => (data as { reason?: string }).reason);

describe("a zero-delegation orchestration turn stopped by a loop brake", () => {
  it("re-dispatches the request once at the streak brake, and ships the specialist's answer", async () => {
    const { session, runTurn } = await load();
    scriptLoopingModel();

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
    // The turn ended at the brake, not at the iteration cap it was reported as.
    expect(result.performance?.finishReason).toBe("tool_streak_across_iterations");
    expect(delegations).toHaveLength(1);
    expect(delegations[0]).toEqual({ task: REQUEST });
    expect(result.response).toContain(SPECIALIST_ANSWER);
    expect(result.response).not.toContain("[content_writer]");
    expect(result.response).not.toContain("Auto-routed");
    expect(auditRows("loop_brake_reroute_delegated")).toEqual([
      expect.objectContaining({ brake: "tool_streak_across_iterations" }),
    ]);
    // The answer is the specialist's: no synthesis was written over it.
    expect(completeMock.mock.calls.some(([messages]) => JSON.stringify(messages).includes("tool-call limit"))).toBe(false);
  });

  it("beside a stage, has the assistant answer from it in a sentence of its own", async () => {
    const usual = completeMock.getMockImplementation()!;
    const list = Array.from({ length: 20 }, (_, at) => `- Zeile ${at + 1} der Datei wurde gelesen und nicht geändert.`).join("\n");
    for (const [written, response] of [["Die Datei gibt es nicht.", "Die Datei gibt es nicht."], ["", expect.stringMatching(/^Der Lauf endete, bevor eine Antwort geschrieben war\.[^\n]*$/)]] as const) {
      const { session, runTurn } = await load({ specialistAnswer: list });
      const { Stage } = await import("../agent/stage.js");
      delegations.length = 0;
      completeMock.mockImplementation(async () => ({ content: written, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" }));
      scriptLoopingModel();
      const result = await runTurn({ session, userMessage: REQUEST, stage: new Stage() });
      expect(delegations).toEqual([{ task: REQUEST }]);
      expect(result.response).toEqual(response);
      expect(JSON.stringify(completeMock.mock.lastCall)).toContain("Zeile 20 der Datei");
    }
    completeMock.mockImplementation(usual);
  });

  it("ships the specialist's short answer over what the looping model narrated beside its calls", async () => {
    const { session, runTurn } = await load();
    scriptLoopingModel(undefined, { narration: NARRATION });

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(NARRATION.length).toBeGreaterThanOrEqual(200);
    expect(delegations).toEqual([{ task: REQUEST }]);
    expect(result.response).toContain(SPECIALIST_ANSWER);
    expect(result.response).not.toContain("aktualisiert");
    expect(auditMock.mock.calls.filter(([event]) => event === "sub_agent_synthesis_forced")).toEqual([]);
  });

  it("ships the specialist's short answer over the findings it shared", async () => {
    const finding = "generated/e2e-guards/sommeraktion.html: not found in the workspace (list_files generated/e2e-guards).";
    const { session, runTurn } = await load({ sharedFinding: finding });
    scriptLoopingModel();

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(delegations).toEqual([{ task: REQUEST }]);
    expect(result.response).toContain(SPECIALIST_ANSWER);
    expect(result.response).not.toContain("content_writer_finding");
    expect(auditMock.mock.calls.filter(([event]) => event === "sub_agent_synthesis_forced")).toEqual([]);
  });

  it("ships the specialist's answer to a request asked again, though it repeats the earlier answer", async () => {
    const request = "Liste den Inhalt des Ordners generated/e2e-guards auf.";
    const listing = "Der Ordner generated/e2e-guards enthält drei Dateien: inventur (34 Bytes, Text „Inventur Westmark: Regal 4, Fach 9“), "
      + "sommeraktion-entwurf.md (1,2 KB, der Entwurf der Sommeraktion) und preise.csv (812 Bytes, 14 Zeilen mit Artikelnummern und Preisen).";
    const { session, runTurn } = await load({ specialistAnswer: listing });
    session.addMessage({ role: "user", content: request });
    session.addMessage({ role: "assistant", content: listing });
    scriptLoopingModel();

    const result = await runTurn({ session, userMessage: request });

    expect(listing.length).toBeGreaterThanOrEqual(180);
    expect(delegations).toEqual([{ task: request }]);
    expect(result.response).toContain(listing);
    expect(auditRows("blocked_turn_regurgitated_prior_answer")).toEqual([]);
  });

  // The E2E turn (guards-list-files-on-a-file): the specialist listed the folder in 541 characters,
  // and the reply was the heading "Here are the researched, sourced facts" and nothing else. The
  // answer had shipped in delegate_to_agent's frame, "[content_writer]: …", which the last-resort
  // raw-dump guard reads as a relayed tool dump from 200 characters on.
  it("ships a long specialist answer without the relay frame, and the raw-dump guard leaves it alone", async () => {
    const request = "Liste den Inhalt des Ordners generated/e2e-guards auf.";
    const listing = "Der Ordner generated/e2e-guards enthält vier Einträge: inventur (34 Bytes, eine Textdatei mit „Inventur Westmark: Regal 4, Fach 9“), "
      + "sommeraktion-entwurf.md (1,2 KB, der Entwurf der Sommeraktion), preise.csv (812 Bytes, 14 Zeilen mit Artikelnummern und Preisen) "
      + "und den Unterordner archiv/ mit zwei älteren Fassungen der Preisliste.";
    const { session, runTurn } = await load({ specialistAnswer: listing });
    streamMock.mockImplementation(() => toolCallStream(`m${streamMock.mock.calls.length}`, "memory_store", { key: "generated/e2e-guards", content: "" }));

    const result = await runTurn({ session, userMessage: request });

    expect(listing.length).toBeGreaterThanOrEqual(200);
    expect(delegations).toEqual([{ task: request }]);
    expect(result.response).toContain(listing);
    expect(result.response).not.toContain("[content_writer]");
    expect(result.response).not.toContain("Auto-routed");
    expect(auditRows("raw_tool_evidence_dump_suppressed")).toEqual([]);
  });

  it("re-dispatches it once when every call was blocked", async () => {
    const { session, runTurn } = await load();
    streamMock.mockImplementation(() => toolCallStream(`m${streamMock.mock.calls.length}`, "memory_store", { key: "generated/e2e-guards/inventur", content: "" }));

    const result = await runTurn({ session, userMessage: "Liste den Inhalt des Ordners generated/e2e-guards/inventur auf." });

    expect(brakeRows()).toEqual(["all_tool_calls_blocked"]);
    expect(delegations).toHaveLength(1);
    expect(result.response).toContain(SPECIALIST_ANSWER);
  });

  it("falls back to the synthesis when the specialist returns nothing, without claiming nothing changed", async () => {
    const { session, runTurn } = await load({ delegationSucceeds: false });
    streamMock.mockImplementation(() => toolCallStream(`m${streamMock.mock.calls.length}`, "memory_store", { key: "k", content: "" }));

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(delegations).toHaveLength(1);
    expect(result.response).toContain("Synthesized from the turn's own results.");
    const instructions = completeMock.mock.calls.map(([messages]) => String(messages.at(-1)?.content ?? ""));
    expect(instructions.some((text) => text.includes("tool-call limit"))).toBe(true);
    expect(instructions.some((text) => text.includes("NOTHING was created or changed"))).toBe(false);
  });

  // When the last-resort guard does withhold an answer as a raw tool dump, the fallback claims no
  // facts it does not show, and the turn is not scored completed.
  it("withholds a raw-dump synthesis honestly, and scores the turn partial", async () => {
    const { session, runTurn } = await load({ delegationSucceeds: false });
    streamMock.mockImplementation(() => toolCallStream(`m${streamMock.mock.calls.length}`, "memory_store", { key: "k", content: "" }));
    const dump = "Web Search Results for: sommeraktion 2026\n\n1. Sommeraktion – Startseite – https://example.test/\nMENU Home Angebote Kontakt Jump to content "
      + "Create account Log in move to sidebar\n2. Preise und Rabatte – https://example.test/preise\nContent from: https://example.test/preise Rabatte bis 30 % auf alle Werkzeuge.";
    completeMock.mockResolvedValueOnce({ content: dump, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" });

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(dump.length).toBeGreaterThanOrEqual(200);
    expect(auditRows("raw_tool_evidence_dump_suppressed")).toHaveLength(1);
    expect(result.response).not.toContain("Web Search Results");
    expect(result.response).not.toMatch(/sourced facts|mit Quellen belegten/);
    const scorecards = auditMock.mock.calls.filter(([event]) => event === "turn_scorecard").map(([, data]) => data as Record<string, unknown>);
    expect(scorecards).toEqual([expect.objectContaining({ outcomeStatus: "partial", partialOrFailureReason: "answer_withheld_raw_tool_output" })]);
  });

  // The inline-artifact fabrication guard (orchestration.inlineArtifactFabricationGuard) replaces an
  // HTML document the synthesis wrote inline, where no file was built, with the curated findings. It
  // withheld the answer as the raw-dump guard does, and the turn was still scored completed.
  it("withholds an inline-written document for the curated findings, and scores the turn partial", async () => {
    const finding = "Sommeraktion 2026: Rabatte bis 30 % auf Akku-Werkzeuge, gültig vom 1. bis 31. Juli (Quelle: https://example.test/aktion).";
    const { session, runTurn } = await load({ delegationSucceeds: false, sharedFinding: finding, orchestration: { inlineArtifactFabricationGuard: true } });
    scriptLoopingModel();
    const page = `<!DOCTYPE html>\n<html><head><title>Sommeraktion</title><style>${"body { margin: 0; } ".repeat(60)}</style></head>`
      + `<body><h1>Sommeraktion 2026</h1><p>${"Alle Werkzeuge im Angebot. ".repeat(30)}</p></body></html>`;
    completeMock.mockResolvedValueOnce({ content: page, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" });

    const result = await runTurn({ session, userMessage: REQUEST });

    expect(page.length).toBeGreaterThanOrEqual(1500);
    expect(auditRows("inline_artifact_fabrication_suppressed")).toHaveLength(1);
    expect(result.response).not.toContain("<!DOCTYPE html>");
    expect(result.response).toContain("Rabatte bis 30 %");
    const scorecards = auditMock.mock.calls.filter(([event]) => event === "turn_scorecard").map(([, data]) => data as Record<string, unknown>);
    expect(scorecards).toEqual([expect.objectContaining({ outcomeStatus: "partial", partialOrFailureReason: "answer_withheld_fabricated_inline_artifact" })]);
  });

  it("control: a turn that delegated is left as it was", async () => {
    const { session, runTurn } = await load({ delegationSucceeds: false });
    scriptLoopingModel(() => toolCallStream("d1", "delegate_to_agent", { agentName: "content_writer", task: "Change the heading." }));

    await runTurn({ session, userMessage: REQUEST });

    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
    // The model's delegation only.
    expect(delegations).toEqual([{ agentName: "content_writer", task: "Change the heading." }]);
    expect(auditRows("loop_brake_reroute_delegated")).toEqual([]);
  });

  // A graceful Stop (gateway POST /api/sessions/:id/stop without force) only latches; it does not end
  // the orchestrator's loop, so a looping turn the user stopped still reaches the brake. The reroute
  // would then start a fresh delegation the user asked not to have, and clear the latch doing it.
  it("control: a turn the user stopped while it looped is not re-dispatched", async () => {
    const { session, runTurn, longRunningGenerationManager } = await load();
    scriptLoopingModel(undefined, {
      onCall: (call) => {
        if (call === 2) longRunningGenerationManager.requestStop(session.id, "user_cancel:test", "test");
      },
    });

    await runTurn({ session, userMessage: REQUEST });

    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
    expect(delegations).toEqual([]);
    expect(auditRows("loop_brake_reroute_delegated")).toEqual([]);
    expect(longRunningGenerationManager.isStopRequested(session.id)).toBe(true);
  });

  // Each of these loops to the streak brake with the prefetch admitting an agent, as the turns that
  // are re-dispatched do.
  it("control: a scene step's turn is left as it was", async () => {
    // Its message is the scene's step task, not a request the user wrote.
    const { session, runTurn } = await load();
    scriptLoopingModel();
    await runTurn({ session, userMessage: REQUEST, _workflowExecutionStack: ["verified_research_brief"], _withoutWorkflowCatalog: true });
    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
    expect(delegations).toEqual([]);
  });

  it("control: a turn directed to an agent is left as it was", async () => {
    const { session, runTurn } = await load();
    scriptLoopingModel();
    await runTurn({ session, userMessage: REQUEST, directiveAgent: "content_writer" });
    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
    expect(delegations).toEqual([]);
  });

  it("control: a hybrid turn, which holds file tools of its own, is left as it was", async () => {
    const { session, runTurn } = await load({ toolMode: "hybrid" });
    scriptLoopingModel();
    await runTurn({ session, userMessage: REQUEST });
    expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
    expect(delegations).toEqual([]);
  });

  it("control: an --auto turn, a turn that retrieved evidence, and a turn whose prefetch admitted no agent are left as they were", async () => {
    {
      const { session, runTurn } = await load();
      scriptLoopingModel();
      await runTurn({ session, userMessage: REQUEST, autoApprove: true });
      expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
      expect(delegations).toEqual([]);
    }
    auditMock.mockReset();
    {
      const { session, runTurn } = await load();
      scriptLoopingModel(() => toolCallStream("r1", "search_documents", { query: "sommeraktion" }));
      await runTurn({ session, userMessage: REQUEST });
      expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
      expect(delegations).toEqual([]);
    }
    auditMock.mockReset();
    {
      const { session, runTurn } = await load({ capsule: [] });
      scriptLoopingModel();
      await runTurn({ session, userMessage: REQUEST });
      expect(brakeRows()).toEqual(["tool_streak_across_iterations"]);
      expect(delegations).toEqual([]);
    }
  });
});
