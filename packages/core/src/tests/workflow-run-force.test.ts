import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// Mock the chat provider so we can script the orchestrator's tool-call sequence.
const streamMock = vi.hoisted(() => vi.fn());
const completeMock = vi.hoisted(() => vi.fn(async () => ({
  content: "done",
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
})));

vi.mock("../providers/index.js", () => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: (...args: Parameters<typeof completeMock>) => completeMock(...args),
    stream: (...args: Parameters<typeof streamMock>) => streamMock(...args),
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    // Identity: no model preset is active in tests, so the turn's context window
    // stays the one the config declares.
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
  };
});

vi.mock("../guardrails/rate-limiter.js", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("../guardrails/input.js", () => ({
  checkInput: vi.fn(() => ({ allowed: true, detectedPatterns: [] })),
  checkToolOutput: vi.fn(() => ({ allowed: true })),
}));

vi.mock("../guardrails/moderation.js", () => ({
  moderateInputText: vi.fn(async () => null),
  moderateToolResultText: vi.fn(async () => null),
}));

vi.mock("../guardrails/output.js", () => ({
  scanOutput: vi.fn((text: string) => ({ safe: true, redacted: text })),
}));

vi.mock("../audit/logger.js", () => ({
  logAudit: vi.fn(),
}));

import { AgentSession, resetSessionsForTests } from "../agent/session.js";
import { logAudit } from "../audit/logger.js";
import { runTurn } from "../agent/runtime.js";
import { resetConfigForTests } from "../config/loader.js";
import { registerTool, unregisterTool } from "../tools/registry.js";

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

function auditCalls(type: string) {
  return vi.mocked(logAudit).mock.calls.filter(
    (call) => (call[1] as { type?: string } | undefined)?.type === type,
  );
}

// Each test's own workspace: a turn reads the workspace's memory and probes the files it names there.
let workspacePath = "";
beforeEach(() => {
  workspacePath = mkdtempSync(join(tmpdir(), "sai-workflow-force-"));
});

afterEach(() => {
  rmSync(workspacePath, { recursive: true, force: true });
  unregisterTool("search_workflows");
  unregisterTool("run_workflow");
  unregisterTool("parallel_delegate");
  unregisterTool("swarm_delegate");
  streamMock.mockReset();
  completeMock.mockClear();
  vi.mocked(logAudit).mockClear();
  resetConfigForTests();
  resetSessionsForTests();
});

describe("workflow-run force-after-search", () => {
  it("deterministically rewrites a 2nd non-workflow orchestration into run_workflow on a strong match", async () => {
    const STRONG_MATCH = {
      name: "sourced_presentation",
      workflowType: "scene" as const,
      score: 0.74,
      matchedTerms: ["presentation", "bilder", "quellen"],
    };
    const userMessage = "Erstelle eine Präsentation über Dresden mit Bildern und verifizierten Quellen.";

    const runWorkflowExecute = vi.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: `Workflow ${String(args["name"])} [scene] completed.\n\nThe sourced deck was built with verified local images.`,
      metadata: {
        workflowName: String(args["name"]),
        workflowType: "scene",
        blocked: false,
        // The scene's artifacts must ride up so the parent turn surfaces them
        // (and the auto-build does not re-fire with guessed hotlinks).
        artifacts: [
          { outputPath: "presentation/index.html", filename: "index.html", sourceTool: "delegate_to_agent" },
        ],
      },
    }));
    const parallelDelegateExecute = vi.fn(async () => ({
      success: true,
      output: "delegated (should never run — the force rewrites this away)",
      metadata: { delegationOutcome: "success" },
    }));

    registerTool({
      name: "search_workflows",
      description: "search",
      parameters: { type: "object", properties: {} },
      execute: async () => ({
        success: true,
        output: "Found sourced_presentation [scene].",
        metadata: { workflowMatches: [STRONG_MATCH] },
      }),
    });
    registerTool({
      name: "run_workflow",
      description: "run",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowExecute,
    });
    registerTool({
      name: "parallel_delegate",
      description: "parallel delegate",
      parameters: { type: "object", properties: {} },
      execute: parallelDelegateExecute,
    });

    let call = 0;
    streamMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return toolCallStream("s1", "search_workflows", { query: "presentation" });
      if (call === 2) return toolCallStream("p1", "parallel_delegate", { tasks: [{ agentName: "researcher", task: "research dresden" }] });
      if (call === 3) return toolCallStream("p2", "parallel_delegate", { tasks: [{ agentName: "researcher", task: "research dresden again" }] });
      return textStream("Die belegte Präsentation wurde erstellt.");
    });

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "test" });
    const result = await runTurn({ session, userMessage });

    expect(result.blocked).toBe(false);

    // The forced run_workflow ran exactly once, targeting the strong match,
    // with the ORIGINAL user request threaded through as context.
    expect(runWorkflowExecute).toHaveBeenCalledTimes(1);
    const forcedArgs = runWorkflowExecute.mock.calls[0]![0];
    expect(forcedArgs["name"]).toBe("sourced_presentation");
    expect(forcedArgs["workflowType"]).toBe("scene");
    expect(String(forcedArgs["context"])).toContain("Dresden");

    // The model's parallel_delegate never actually executed — the first one was
    // nudged (continue) and the second was rewritten into run_workflow.
    expect(parallelDelegateExecute).not.toHaveBeenCalled();

    // The force was audited, and the soft release path was NOT taken.
    expect(auditCalls("workflow_run_required_after_search")).toHaveLength(1);
    const forced = vi.mocked(logAudit).mock.calls.filter(
      (c) => (c[1] as { reason?: string } | undefined)?.reason === "workflow_run_forced_after_search",
    );
    expect(forced).toHaveLength(1);
    expect(auditCalls("workflow_run_released_after_search")).toHaveLength(0);
  });

  it("forces the workflow run when the model bypasses the gate via swarm_delegate (audit b8e3b68f)", async () => {
    // swarm_delegate is NOT in ORCHESTRATION_LAUNCHER_TOOL_NAMES, so before the fix the
    // model used it to run research directly — that forced synthesis BEFORE the late
    // run_workflow force could fire, and the deck shipped guessed images. The force must
    // treat swarm_delegate as a non-workflow launcher and rewrite it before it executes.
    const STRONG_MATCH = {
      name: "sourced_presentation",
      workflowType: "scene" as const,
      score: 0.74,
      matchedTerms: ["presentation", "bilder", "quellen"],
    };
    const userMessage = "Erstelle eine Präsentation über Dresden mit Bildern und verifizierten Quellen.";

    const runWorkflowExecute = vi.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: `Workflow ${String(args["name"])} [scene] completed.`,
      metadata: {
        workflowName: String(args["name"]),
        workflowType: "scene",
        blocked: false,
        artifacts: [{ outputPath: "presentation/index.html", filename: "index.html", sourceTool: "delegate_to_agent" }],
      },
    }));
    const swarmDelegateExecute = vi.fn(async () => ({
      success: true,
      output: "researched directly (should never run — the force rewrites this away)",
      metadata: { delegationOutcome: "partial", terminalState: "timeout" },
    }));

    registerTool({
      name: "search_workflows",
      description: "search",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ success: true, output: "found", metadata: { workflowMatches: [STRONG_MATCH] } }),
    });
    registerTool({
      name: "run_workflow",
      description: "run",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowExecute,
    });
    registerTool({
      name: "swarm_delegate",
      description: "swarm delegate",
      parameters: { type: "object", properties: {} },
      execute: swarmDelegateExecute,
    });

    let call = 0;
    streamMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return toolCallStream("s1", "search_workflows", { query: "presentation" });
      if (call === 2) return toolCallStream("d1", "swarm_delegate", { task: "research dresden" });
      if (call === 3) return toolCallStream("d2", "swarm_delegate", { task: "research dresden again" });
      return textStream("Die belegte Präsentation wurde erstellt.");
    });

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "test" });
    const result = await runTurn({ session, userMessage });

    expect(result.blocked).toBe(false);
    // The bypass research delegation never executed — it was rewritten into run_workflow.
    expect(swarmDelegateExecute).not.toHaveBeenCalled();
    expect(runWorkflowExecute).toHaveBeenCalledTimes(1);
    expect(runWorkflowExecute.mock.calls[0]![0]["name"]).toBe("sourced_presentation");
    expect(String(runWorkflowExecute.mock.calls[0]![0]["context"])).toContain("Dresden");
    const forced = vi.mocked(logAudit).mock.calls.filter(
      (c) => (c[1] as { reason?: string } | undefined)?.reason === "workflow_run_forced_after_search",
    );
    expect(forced).toHaveLength(1);
  });

  it("releases (does not force again) if the model keeps avoiding the workflow after one forced run", async () => {
    const STRONG_MATCH = {
      name: "sourced_presentation",
      workflowType: "scene" as const,
      score: 0.74,
      matchedTerms: ["presentation", "bilder", "quellen"],
    };

    // run_workflow fails here, so workflowRunCompletedThisTurn stays false and the
    // model is free to pivot back to delegation on the next miss.
    const runWorkflowExecute = vi.fn(async () => ({
      success: false,
      output: "",
      error: "Workflow sourced_presentation [scene] blocked.",
      metadata: { workflowName: "sourced_presentation", workflowType: "scene", blocked: true },
    }));
    const parallelDelegateExecute = vi.fn(async () => ({
      success: true,
      output: "Researched Dresden directly after the workflow failed.",
      metadata: { delegationOutcome: "success" },
    }));

    registerTool({
      name: "search_workflows",
      description: "search",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ success: true, output: "found", metadata: { workflowMatches: [STRONG_MATCH] } }),
    });
    registerTool({
      name: "run_workflow",
      description: "run",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowExecute,
    });
    registerTool({
      name: "parallel_delegate",
      description: "parallel delegate",
      parameters: { type: "object", properties: {} },
      execute: parallelDelegateExecute,
    });

    let call = 0;
    streamMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return toolCallStream("s1", "search_workflows", { query: "presentation" });
      if (call === 2) return toolCallStream("p1", "parallel_delegate", { tasks: [{ agentName: "researcher", task: "a" }] });
      // call 3 → forced into run_workflow (which fails).
      if (call === 3) return toolCallStream("p2", "parallel_delegate", { tasks: [{ agentName: "researcher", task: "b" }] });
      // call 4 → model tries delegation again; already forced once → released → executes.
      if (call === 4) return toolCallStream("p3", "parallel_delegate", { tasks: [{ agentName: "researcher", task: "c" }] });
      return textStream("Ich habe direkt recherchiert, nachdem der Workflow blockiert war.");
    });

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "test" });
    const result = await runTurn({ session, userMessage: "Erstelle eine Präsentation über Dresden mit Bildern und Quellen." });

    expect(result.blocked).toBe(false);
    // Forced exactly once.
    expect(runWorkflowExecute).toHaveBeenCalledTimes(1);
    // After the forced run failed and the model pivoted, the release let the
    // delegation run rather than dead-ending or force-looping.
    expect(parallelDelegateExecute).toHaveBeenCalledTimes(1);
    expect(auditCalls("workflow_run_released_after_search")).toHaveLength(1);
  });
});

// A scene or job step runs a workflow that is already running. Its own task names that workflow,
// so a search there finds it; the after-search check then dropped the step's delegation with "Call
// run_workflow now" and the model ran another scene in place of the agents the scene's author named
// (E2E 2026-10-08, verified_research_brief). The step turn's session is on channel "workflow".
describe("the after-search check on a scene or job step", () => {
  const RUNNING_SCENE_MATCH = {
    name: "verified_research_brief",
    workflowType: "scene" as const,
    score: 0.81,
    matchedTerms: ["verified_research_brief"],
  };
  const stepTask = "Use researcher for broad source discovery, evidence_analyst to weigh the findings, and summarizer for the final brief.";

  function registerCatalog(runWorkflowExecute: Mock<Parameters<typeof registerTool>[0]["execute"]>) {
    registerTool({
      name: "search_workflows",
      description: "search",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ success: true, output: "Found verified_research_brief [scene].", metadata: { workflowMatches: [RUNNING_SCENE_MATCH] } }),
    });
    registerTool({
      name: "run_workflow",
      description: "run",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowExecute,
    });
  }

  it("lets the step delegate to its agents after a search, and runs no workflow in their place", async () => {
    const runWorkflowExecute = vi.fn(async () => ({ success: true, output: "ran", metadata: {} }));
    const swarmDelegateExecute = vi.fn(async () => ({
      success: true,
      output: "researcher, evidence_analyst and summarizer returned the brief.",
      metadata: { delegationOutcome: "success" },
    }));
    registerCatalog(runWorkflowExecute);
    registerTool({
      name: "swarm_delegate",
      description: "swarm delegate",
      parameters: { type: "object", properties: {} },
      execute: swarmDelegateExecute,
    });

    let call = 0;
    streamMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return toolCallStream("s1", "search_workflows", { query: "verified_research_brief" });
      if (call === 2) return toolCallStream("d1", "swarm_delegate", { task: "research, weigh and summarize" });
      if (call === 3) return toolCallStream("d2", "swarm_delegate", { task: "research, weigh and summarize again" });
      return textStream("The brief is done.");
    });

    const session = new AgentSession({ channel: "workflow", workspacePath, systemPrompt: "test" });
    await runTurn({
      session,
      userMessage: stepTask,
      allowedAgents: ["researcher", "evidence_analyst", "summarizer"],
      _workflowExecutionStack: ["scene:verified_research_brief"],
    });

    expect(swarmDelegateExecute).toHaveBeenCalled();
    expect(runWorkflowExecute).not.toHaveBeenCalled();
    expect(auditCalls("workflow_run_required_after_search")).toHaveLength(0);
    const forced = vi.mocked(logAudit).mock.calls.filter(
      (c) => (c[1] as { reason?: string } | undefined)?.reason === "workflow_run_forced_after_search",
    );
    expect(forced).toHaveLength(0);
  });

  it("does not reject the step's tool-free answer after a search", async () => {
    const runWorkflowExecute = vi.fn(async () => ({ success: true, output: "ran", metadata: {} }));
    registerCatalog(runWorkflowExecute);

    let call = 0;
    streamMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return toolCallStream("s1", "search_workflows", { query: "verified_research_brief" });
      return textStream("The brief: the facts the step's agents already shared.");
    });

    const session = new AgentSession({ channel: "workflow", workspacePath, systemPrompt: "test" });
    await runTurn({
      session,
      userMessage: stepTask,
      allowedAgents: ["researcher", "evidence_analyst", "summarizer"],
      _workflowExecutionStack: ["scene:verified_research_brief"],
    });

    expect(auditCalls("tool_free_workflow_run_rejected")).toHaveLength(0);
    expect(runWorkflowExecute).not.toHaveBeenCalled();
  });

  it("control: a chat turn's tool-free answer after a strong match is still rejected", async () => {
    const runWorkflowExecute = vi.fn(async () => ({ success: true, output: "ran", metadata: {} }));
    registerCatalog(runWorkflowExecute);

    let call = 0;
    streamMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return toolCallStream("s1", "search_workflows", { query: "verified_research_brief" });
      return textStream("The brief: the facts the step's agents already shared.");
    });

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "test" });
    await runTurn({ session, userMessage: stepTask });

    expect(auditCalls("tool_free_workflow_run_rejected")).toHaveLength(1);
  });
});
