import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A MESSAGE STEERED IN WHILE THE ANSWER IS POLISHED IS READ IN THE SAME TURN (session 04d6ccd2).
 *
 * After the model has written its answer the turn still checks and reworks it — the QA verdict, a
 * rewrite, another verdict — and no drain of the steering queue runs there. The person's correction,
 * typed 9 min into the turn, waited through a 91 s rewrite of the answer it made beside the point,
 * and was answered only as a turn of its own after that answer shipped. Now the message ends the
 * polish, the model call in flight included, and the loop reads it: the draft stays as the part
 * before the cut, and the turn answers the correction.
 */

const streamMock = vi.hoisted(() => vi.fn());
const completeMock = vi.hoisted(() => vi.fn());
const logAuditMock = vi.hoisted(() => vi.fn());

vi.mock("../providers/index.js", () => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: (...args: unknown[]) => completeMock(...args),
    stream: (...args: unknown[]) => streamMock(...args),
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
    createChatProvider: () => provider,
    tierModelDefaults: (tier: string) => (tier === "routing" ? { enableThinking: false, reasoningEffort: "none" } : {}),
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
vi.mock("../audit/logger.js", () => ({ logAudit: logAuditMock }));

import { AgentSession, resetSessionsForTests } from "../agent/session.js";
import { runTurn } from "../agent/runtime.js";
import { persistTurnPlan } from "../agent/turn-plan.js";
import { turnSteeringManager } from "../agent/turn-steering.js";
import { getConfig, resetConfigForTests } from "../config/loader.js";
import { registerTool, unregisterTool } from "../tools/registry.js";

const DELEGATED = "[researcher]: Regalsystem Korvel RX-40: Fachboden 80 kg Traglast laut Datenblatt. "
  + "Mit der Verstärkungstraverse TR-2 steigt die Traglast je Fachboden auf 120 kg; das Feld trägt dann höchstens 600 kg.";
const DRAFT = "Ein Fachboden des Korvel RX-40 trägt laut Datenblatt 80 kg. Das gilt für die Grundausführung ohne Zubehör; "
  + "die Angabe stammt aus dem Herstellerdatenblatt, das der Researcher gelesen hat. Für schwere Lasten sollten die Böden "
  + "gleichmäßig belastet und die Regalfelder an der Wand gesichert werden.";
const FINAL = "Mit der Verstärkungstraverse TR-2 trägt ein Fachboden des Korvel RX-40 bis zu 120 kg, das ganze Feld höchstens "
  + "600 kg. Ohne Traverse bleibt es bei 80 kg je Boden. Beide Werte stehen im Herstellerdatenblatt; für die höhere Last "
  + "muss die Traverse an jedem belasteten Boden montiert sein.";
const STEERING = "Mir geht es um die höchste Traglast, auch mit Zubehör.";

const workspaces: string[] = [];
function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "sai-steer-polish-"));
  workspaces.push(dir);
  return dir;
}

const isVerdict = (messages: Array<{ role: string; content: string }>) =>
  messages[0]?.content.startsWith("You are a concise QA reviewer") === true;
const isRewrite = (messages: Array<{ role: string; content: string }>) =>
  messages.some((message) => message.role === "user" && message.content.includes("QA REVIEW found that your previous answer"));
const reply = (content: string) => ({
  content,
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
});

interface PolishRun {
  steer: boolean;
  maxIterationsOverride?: number;
}

async function runPolishedTurn({ steer, maxIterationsOverride }: PolishRun) {
  getConfig().orchestration.qaDeliveryLoop = true;
  getConfig().orchestration.relaySingleDeliverable = false;
  const session = new AgentSession({ channel: "test", workspacePath: tempWorkspace(), systemPrompt: "You are a test agent." });
  let streams = 0;
  streamMock.mockImplementation(() => {
    streams += 1;
    if (streams === 1) return toolCallStream("delegate_1", "delegate_to_agent", { agentName: "researcher", task: "Traglast des Korvel RX-40 je Fachboden." });
    return textStream(streams === 2 ? DRAFT : FINAL);
  });
  // The rewrite is the long call of the polish. With steering it is where the person's message
  // comes in; the call then ends only when something aborts it (bounded, so a missing abort
  // shows as `aborted: false` rather than a hung test).
  const rewrite = { calls: 0, aborted: false };
  completeMock.mockImplementation(async (messages: Array<{ role: string; content: string }>, _tools: unknown, signal?: AbortSignal) => {
    if (isVerdict(messages)) {
      const answer = messages.map((message) => message.content).join("\n");
      return reply(answer.includes("120 kg") && !answer.includes("Ein Fachboden des Korvel RX-40 trägt laut Datenblatt 80 kg")
        ? "PASS — evidence: 120 kg mit TR-2 aus dem Datenblatt"
        : "FAIL: Die Antwort nennt die Traglast mit Verstärkungstraverse nicht.");
    }
    if (isRewrite(messages)) {
      rewrite.calls += 1;
      if (!steer) return reply(DRAFT);
      turnSteeringManager.enqueue(session.id, STEERING, "steer-polish-01");
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(resolve, 2_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      rewrite.aborted = signal?.aborted === true;
      if (rewrite.aborted) throw new Error("aborted");
      return reply(DRAFT);
    }
    return reply("synthesized");
  });
  registerTool({
    name: "delegate_to_agent",
    description: "Delegate to a specialist.",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      await persistTurnPlan(session.id, {
        objective: "Traglast klären",
        steps: [],
        acceptanceCriteria: ["Die Antwort nennt die höchste Traglast je Fachboden mit Quelle."],
        stopConditions: [],
        riskTier: "low",
        wide: false,
        createdAt: new Date().toISOString(),
      });
      return { success: true, output: DELEGATED, metadata: { agentName: "researcher", delegationSucceeded: true } };
    },
  });
  const consumed: Array<{ messages: Array<{ id: string; text: string }> }> = [];
  const turn = await runTurn({
    session,
    userMessage: "Wie viel trägt ein Fachboden des Korvel RX-40?",
    onSteeringConsumed: (event) => consumed.push({ messages: event.messages }),
    ...(maxIterationsOverride !== undefined ? { maxIterationsOverride } : {}),
  });
  return { session, turn, rewrite, consumed, streams: () => streams };
}

const auditRows = (type: string) => logAuditMock.mock.calls.filter(([row]) => row === type).map(([, data]) => data as Record<string, unknown>);

describe("a message steered in while the answer is polished", () => {
  afterEach(() => {
    resetConfigForTests();
    unregisterTool("delegate_to_agent");
    streamMock.mockReset();
    completeMock.mockReset();
    logAuditMock.mockClear();
    turnSteeringManager.resetForTests();
    resetSessionsForTests();
    for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("ends the rewrite in flight and is answered in the same turn, below the draft it cut", async () => {
    const { session, turn, rewrite, consumed, streams } = await runPolishedTurn({ steer: true });

    expect(rewrite.calls).toBe(1);
    expect(rewrite.aborted).toBe(true);
    // The loop took one more step and read the message there.
    expect(streams()).toBe(3);
    const lastPrompt = JSON.stringify(streamMock.mock.calls[2]?.[0]);
    expect(lastPrompt).toContain("[USER STEERING — sent mid-turn]");
    expect(lastPrompt).toContain(STEERING);
    expect(consumed).toEqual([{ messages: [{ id: "steer-polish-01", text: STEERING }] }]);
    expect(turn.response).toContain("120 kg");
    expect(turn.unconsumedSteering).toBeUndefined();
    // The transcript reads as the person saw it: the draft, their message, then the answer to it.
    const transcript = session.toTranscript().map((entry) => [entry.role, entry.midTurn === true]);
    const steerAt = session.toTranscript().findIndex((entry) => entry.midTurn === true);
    expect(session.toTranscript()[steerAt - 1]?.content).toContain("Ein Fachboden des Korvel RX-40 trägt laut Datenblatt 80 kg");
    expect(transcript.slice(steerAt)).toEqual([["user", true], ["assistant", false]]);
    expect(auditRows("turn_steering_polish_cut")).toEqual([expect.objectContaining({ iteration: 1, draftChars: DRAFT.length })]);
    // The record is the last answer's: its verdict passed, nothing of the cut polish remains.
    expect(auditRows("flow_verification_passed").at(-1)).toEqual(expect.objectContaining({ reason: "qa_delivery_loop", passed: true }));
  });

  it("control: without a message the polish runs to its end and the turn stops at the draft", async () => {
    const { turn, rewrite, streams } = await runPolishedTurn({ steer: false });

    expect(rewrite.calls).toBe(1);
    expect(rewrite.aborted).toBe(false);
    expect(streams()).toBe(2);
    expect(turn.response).toContain("Ein Fachboden des Korvel RX-40 trägt laut Datenblatt 80 kg");
    expect(auditRows("turn_steering_polish_cut")).toEqual([]);
  });

  it("is handed back as before when the loop has no step left to take", async () => {
    const { turn, rewrite, streams } = await runPolishedTurn({ steer: true, maxIterationsOverride: 2 });

    expect(rewrite.aborted).toBe(false);
    expect(streams()).toBe(2);
    expect(turn.unconsumedSteering).toEqual([{ id: "steer-polish-01", text: STEERING }]);
    expect(auditRows("turn_steering_polish_cut")).toEqual([]);
  });
});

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
