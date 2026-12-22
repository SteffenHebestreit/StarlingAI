import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SpokenTurn } from "../agent/spoken-turn.js";

/**
 * A spoken turn's prompt (RunTurnOptions.spoken): every call that can write the answer carries the
 * guidance, behind the history and never in the cached head, and nothing a sub-agent or a nested turn
 * writes is taken for something the person hears.
 */

interface Call { via: "stream" | "complete"; agentName?: string; callSite?: string; spoken?: SpokenTurn; messages: Array<{ role: string; content?: unknown }> }
const calls = vi.hoisted(() => [] as Call[]);
const script = vi.hoisted(() => ({
  stream: undefined as undefined | ((call: number) => AsyncGenerator<unknown>),
  streamed: 0,
  /** currentRequestContext of the module graph under test: this mock outlives vi.resetModules(). */
  context: undefined as undefined | (() => { agentName?: string; callSite?: string; spoken?: SpokenTurn } | undefined),
}));

vi.mock("../providers/index.js", async (importOriginal) => {
  const record = (via: Call["via"], messages: Call["messages"]) => {
    const context = script.context?.();
    calls.push({ via, agentName: context?.agentName, callSite: context?.callSite, spoken: context?.spoken, messages: [...messages] });
  };
  const complete = async (messages: Call["messages"]) => {
    record("complete", messages);
    return { content: "The bus to Moosgrund leaves at nine.", tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" };
  };
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete,
    completeViaStream: complete,
    stream: (messages: Call["messages"]) => {
      record("stream", messages);
      script.streamed += 1;
      return script.stream!(script.streamed);
    },
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    ...(await importOriginal<typeof import("../providers/index.js")>()),
    createChatProvider: () => provider,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
  };
});
vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../audit/logger.js", () => ({ logAudit: vi.fn() }));

const SPOKEN = "SPOKEN CONVERSATION";
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

async function* answer(text: string) {
  yield { type: "text_delta", content: text };
  yield { type: "done", finishReason: "stop", usage };
}
async function* delegate() {
  yield { type: "tool_call_start", toolCallId: "call_1", toolName: "delegate_to_agent" };
  yield { type: "tool_call_delta", toolCallId: "call_1", argumentsDelta: JSON.stringify({ agentName: "timetable_reader", task: "Read when the bus to Moosgrund leaves." }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}

async function loadRuntime() {
  const dir = mkdtempSync(join(tmpdir(), "sai-spoken-turn-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    agents: { mainAssistant: { toolMode: "orchestration_only" } },
    subAgents: { timetable_reader: { description: "Reads timetables.", systemPrompt: "You read timetables.", tools: [], maxIterations: 2 } },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const [{ AgentSession }, { runTurn, forceSynthesis }, { runWithRequestContext, currentRequestContext }] = await Promise.all([
    import("../agent/session.js"), import("../agent/runtime.js"), import("../runtime/request-context.js"),
  ]);
  script.context = currentRequestContext;
  const session = new AgentSession({ channel: "test", workspacePath: dir, systemPrompt: "You are a test agent." });
  return { session, runTurn, forceSynthesis, runWithRequestContext };
}

const text = (message: { content?: unknown }): string => (typeof message.content === "string" ? message.content : "");
/** Where the guidance stands in a prompt, and where the history ends. */
const placeOf = (call: Call) => ({
  guidance: call.messages.findIndex((message) => text(message).includes(SPOKEN)),
  lastHistory: call.messages.reduce((last, message, at) => (message.role === "system" ? last : at), -1),
});
const mainCalls = () => calls.filter((call) => call.via === "stream" && call.agentName === "main");

// The whole runtime is loaded here once, so that no test's own time limit has to cover it.
beforeAll(async () => { await import("../agent/runtime.js"); }, 180_000);

afterEach(async () => {
  calls.length = 0;
  script.streamed = 0;
  delete process.env["SAI_CONFIG_PATH"];
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
});

const MESSAGE = "When does the bus to Moosgrund leave?";

describe("a spoken turn", () => {
  it("carries the guidance on every call of the loop, behind the history, and hands none of it to the sub-agent", async () => {
    const { session, runTurn } = await loadRuntime();
    script.stream = (call) => (call === 1 ? delegate() : answer("At nine."));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, spoken: { heardReply: "The bus to" } });

    const main = mainCalls();
    expect(main.length).toBeGreaterThanOrEqual(2);
    for (const call of main) {
      const { guidance, lastHistory } = placeOf(call);
      expect(guidance).toBeGreaterThan(lastHistory);
      expect(text(call.messages[guidance]!)).toContain('ends with: "The bus to"');
      expect(call.messages.filter((message) => text(message).includes(SPOKEN))).toHaveLength(1);
    }
    const specialist = calls.filter((call) => call.agentName === "timetable_reader");
    expect(specialist.length).toBeGreaterThan(0);
    for (const call of specialist) {
      expect(call.spoken).toBeUndefined();
      expect(call.messages.map(text).join("\n")).not.toContain(SPOKEN);
    }
  });

  it("is not taken over by a turn nested in it, a workflow's step", async () => {
    const { session, runTurn, runWithRequestContext } = await loadRuntime();
    script.stream = () => answer("At nine.");
    await runWithRequestContext({ callSite: "main_turn", spoken: { heardReply: "The bus to" } }, () => runTurn({ session, userMessage: MESSAGE }));
    expect(mainCalls().length).toBeGreaterThan(0);
    for (const call of mainCalls()) {
      expect(call.spoken).toBeUndefined();
      expect(placeOf(call).guidance).toBe(-1);
    }
  });

  it("leaves a typed turn's prompt without it", async () => {
    const { session, runTurn } = await loadRuntime();
    script.stream = () => answer("At nine.");
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE });
    expect(mainCalls().length).toBeGreaterThan(0);
    expect(mainCalls().map((call) => placeOf(call).guidance).every((at) => at === -1)).toBe(true);
  });
});

describe("a forced synthesis", () => {
  const synthesize = async (spoken: SpokenTurn | undefined): Promise<string> => {
    const { session, forceSynthesis, runWithRequestContext } = await loadRuntime();
    session.addMessage({ role: "user", content: MESSAGE });
    session.addMessage({ role: "assistant", content: "…" });
    session.addMessage({ role: "tool", content: "evidence: line 4 to Moosgrund, 09:00" });
    await runWithRequestContext(spoken ? { spoken } : {}, () =>
      forceSynthesis(session, {} as never, new AbortController().signal, "Write the final answer."));
    return text(calls.at(-1)!.messages.at(-1)!);
  };

  it("carries the same guidance beside the reply-language line", async () => {
    const instruction = await synthesize({ heardReply: "The bus to" });
    const { spokenTurnGuidance } = await import("../agent/spoken-turn.js");
    expect(instruction).toContain("Reply in the language the user asked for");
    expect(instruction.endsWith(spokenTurnGuidance({ heardReply: "The bus to" }))).toBe(true);
  });

  it("has none on a typed turn", async () => {
    expect(await synthesize(undefined)).not.toContain(SPOKEN);
  });
});
