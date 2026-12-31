import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A person who turns an approval down with how they want it instead is asked again for that, however
 * often they change their mind. Every such iteration holds a call that did nothing, which the turn's
 * loop brakes read as a model that is stuck: after the second change the turn was ended with "nothing
 * was changed", and what had been said last was never read.
 */
const streamMock = vi.hoisted(() => vi.fn());
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

vi.mock("../providers/index.js", async (importOriginal) => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: async () => ({ content: "synthesized", tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }),
    stream: (...args: unknown[]) => streamMock(...args),
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    ...(await importOriginal<typeof import("../providers/index.js")>()),
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    createChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
  };
});
vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../audit/logger.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../audit/logger.js")>()), logAudit: vi.fn() }));

async function* calling(id: string, args: Record<string, unknown>) {
  yield { type: "tool_call_start", toolCallId: id, toolName: "schedule_task" };
  yield { type: "tool_call_delta", toolCallId: id, argumentsDelta: JSON.stringify(args) };
  yield { type: "done", finishReason: "tool_calls", usage };
}
async function* saying(content: string) {
  yield { type: "text_delta", content };
  yield { type: "done", finishReason: "stop", usage };
}

const TIMES = ["07:00", "08:00", "09:00", "10:00", "11:00"];

/** A turn whose model asks for one time after the other; `answers` is what becomes of each. */
async function turn(answers: ReadonlyArray<"fails" | "differently" | "yes">) {
  const dir = mkdtempSync(join(tmpdir(), "sai-changed-approval-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({ agents: { mainAssistant: { toolMode: "hybrid" } } }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const { registerTool } = await import("../tools/registry.js");
  const { WantedDifferently } = await import("../guardrails/spoken-approval.js");
  const { turnSteeringManager } = await import("../agent/turn-steering.js");
  const { AgentSession } = await import("../agent/session.js");
  const { runTurn } = await import("../agent/runtime.js");
  const asked: unknown[] = [], made: unknown[] = [];
  registerTool({
    name: "schedule_task",
    description: "Schedule a task.",
    parameters: { type: "object", properties: { task: { type: "string" }, at: { type: "string" } } },
    async execute({ at }) {
      if (answers[TIMES.indexOf(String(at))] === "fails") return { success: false, output: "The next one is at 08:00.", error: "That time is over." };
      made.push(at);
      return { success: true, output: `Runs once at ${at}` };
    },
  });
  let calls = 0;
  const read: string[] = [];
  streamMock.mockImplementation((messages: Array<{ content?: unknown }>, tools?: unknown[]) => {
    read.push(JSON.stringify(messages));
    const next = calls++;
    return next < answers.length && (tools ?? []).length > 0 ? calling(`call-${next}`, { task: "Take the pills", at: TIMES[next] }) : saying("Done.");
  });
  const session = new AgentSession({ channel: "test", workspacePath: dir, systemPrompt: "You are a test agent." });
  const { performance } = await runTurn({
    session,
    userMessage: "Remind me at seven to take my pills.",
    approvalCallback: async (_tool, args) => {
      asked.push(args["at"]);
      const which = TIMES.indexOf(String(args["at"]));
      if (answers[which] !== "differently") return true;
      turnSteeringManager.enqueue(session.id, `Rather at ${TIMES[which + 1]}`);
      throw new WantedDifferently();
    },
  });
  return { asked, made, finish: performance?.finishReason, read };
}

afterEach(() => {
  delete process.env["SAI_CONFIG_PATH"];
  streamMock.mockReset();
});

describe("an approval the person wants differently", () => {
  it("is asked for again after every change, and the turn goes on", async () => {
    const { asked, made, finish, read } = await turn(["differently", "differently", "differently", "yes"]);
    expect(asked).toEqual(["07:00", "08:00", "09:00", "10:00"]);
    expect(made).toEqual(["10:00"]);
    expect(finish).toBe("stop");
    // Each time with what they had said.
    expect(read[3]).toContain("Rather at 10:00");
  }, 60_000);

  it("is asked for again when a call before it had failed", async () => {
    const { asked, made, finish, read } = await turn(["fails", "differently", "yes"]);
    // Of the failed call the assistant reads the error, and what the tool had to say besides.
    expect(read[1]).toContain("Error: That time is over. The next one is at 08:00.");
    expect(asked).toEqual(["07:00", "08:00", "09:00"]);
    expect(made).toEqual(["09:00"]);
    expect(finish).toBe("stop");
  }, 60_000);
});
