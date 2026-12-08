import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelConfig } from "../config/schema.js";
import type { LLMMessage, LLMToolDef, StreamCallOptions, StreamChunk } from "../providers/lmstudio.js";

vi.mock("../audit/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/logger.js")>();
  return { ...actual, logAudit: vi.fn() };
});
vi.mock("../logger.js", () => {
  const stub: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) stub[level] = () => undefined;
  stub["child"] = () => stub;
  return { logger: stub, childLogger: () => stub };
});

const { LMStudioProvider, _resetToolCallPrefillRefusalsForTests, salvageToolCallArguments } = await import("../providers/lmstudio.js");

/**
 * THE NAMED PREFILL'S MISSING BRACE.
 *
 * Measured 2026-12-07 on llama-server serving Qwen4 (qwen-xml tool calls): with
 * `<tool_call>\n<function=delegate_to_agent>\n` as the trailing assistant message, the stream's
 * first tool-call chunk carries the name and no arguments, and the arguments then stream as
 * `"task":"…","agentName":"…"}` — without the `{` that the bare opener, no prefill and a
 * non-streamed call all deliver. Every forced --agent delegation of the Phase 4 lab failed to
 * parse on it. The chunk sequences below are that server's, as recorded.
 */

const config: ModelConfig = {
  primary: "lmstudio/qwen",
  contextWindow: 8192,
  maxTokens: 256,
  toolCallPrefill: "qwen-xml",
} as ModelConfig;

const messages: LLMMessage[] = [
  { role: "system", content: "You route work to agents." },
  { role: "user", content: "Ask code_analyst what the function returns." },
];
const tools: LLMToolDef[] = [
  {
    name: "delegate_to_agent",
    description: "Hand a task to a named agent.",
    parameters: { type: "object", properties: { agentName: { type: "string" }, task: { type: "string" } }, required: ["task"] },
  },
  {
    name: "web_search",
    description: "Search the web.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
];

const NAMED: StreamCallOptions = { toolChoice: "required", prefillToolCall: { tool: "delegate_to_agent" } };
const BARE: StreamCallOptions = { toolChoice: "required", prefillToolCall: {} };

type ToolCallDelta = { index: number; id?: string; type?: string; function: { name?: string; arguments?: string } };

/** The recorded named-prefill stream: a name-only header, then the arguments without their `{`. */
const NAMED_SERVER_CHUNKS: ToolCallDelta[] = [
  { index: 0, id: "call_a", type: "function", function: { name: "delegate_to_agent" } },
  { index: 0, function: { arguments: "\"task\":\"" } },
  { index: 0, function: { arguments: "Return {} when empty?" } },
  { index: 0, function: { arguments: "\"" } },
  { index: 0, function: { arguments: ",\"agentName\":\"" } },
  { index: 0, function: { arguments: "code_analyst" } },
  { index: 0, function: { arguments: "\"" } },
  { index: 0, function: { arguments: "}" } },
];

/** The same call as the bare opener / no prefill streams it: the `{` rides on the header chunk. */
const WITH_BRACE_CHUNKS: ToolCallDelta[] = [
  { index: 0, id: "call_a", type: "function", function: { name: "delegate_to_agent", arguments: "{" } },
  ...NAMED_SERVER_CHUNKS.slice(1),
];

const EXPECTED_ARGS = { task: "Return {} when empty?", agentName: "code_analyst" };

function streamingProvider(chunks: ToolCallDelta[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new LMStudioProvider("http://localhost:1234/v1", "test", config, { maxRetries: 0 });
  (provider as unknown as { client: unknown }).client = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          bodies.push(body);
          return (async function* () {
            for (const tc of chunks) yield { choices: [{ delta: { tool_calls: [tc] }, finish_reason: null }] };
            yield {
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
            };
          })();
        },
      },
    },
  };
  return { provider, bodies };
}

/** The arguments exactly as stream() hands them on, per call id: what the runtime accumulates. */
async function streamedArguments(provider: InstanceType<typeof LMStudioProvider>, options: StreamCallOptions): Promise<Map<string, string>> {
  const args = new Map<string, string>();
  for await (const chunk of provider.stream(messages, tools, undefined, options) as AsyncGenerator<StreamChunk>) {
    if (chunk.type === "tool_call_start") args.set(chunk.toolCallId!, "");
    if (chunk.type === "tool_call_delta") args.set(chunk.toolCallId!, (args.get(chunk.toolCallId!) ?? "") + (chunk.argumentsDelta ?? ""));
  }
  return args;
}

afterEach(() => {
  _resetToolCallPrefillRefusalsForTests();
});

describe("a named-prefilled stream whose server leaves out the opening brace", () => {
  it("stream() hands on arguments that parse as the object the model wrote", async () => {
    const { provider, bodies } = streamingProvider(NAMED_SERVER_CHUNKS);
    const args = await streamedArguments(provider, NAMED);

    // The request did go out named: the case this repair is for.
    const wire = bodies[0]!["messages"] as Array<Record<string, unknown>>;
    expect(wire[wire.length - 1]).toEqual({ role: "assistant", content: "<tool_call>\n<function=delegate_to_agent>\n" });
    // The raw string itself, not a salvage of it: JSON.parse is what a strict consumer runs.
    expect(JSON.parse(args.get("call_a")!)).toEqual(EXPECTED_ARGS);
  });

  it("completeViaStream() returns the call with those arguments", async () => {
    const { provider } = streamingProvider(NAMED_SERVER_CHUNKS);
    const response = await provider.completeViaStream(messages, tools, undefined, NAMED);
    expect(response.tool_calls).toEqual([{ id: "call_a", name: "delegate_to_agent", arguments: EXPECTED_ARGS }]);
  });

  it("a server that does stream the brace is left as it is: no second one", async () => {
    const { provider } = streamingProvider(WITH_BRACE_CHUNKS);
    const args = await streamedArguments(provider, NAMED);
    expect(args.get("call_a")!.startsWith("{\"task\"")).toBe(true);
    expect(JSON.parse(args.get("call_a")!)).toEqual(EXPECTED_ARGS);
  });

  it("a blank first delta decides nothing: the first real one says whether the brace is owed", async () => {
    const blank: ToolCallDelta = { index: 0, function: { arguments: "\n" } };
    // Then the arguments without their brace: it goes in before them.
    const { provider: lacking } = streamingProvider([NAMED_SERVER_CHUNKS[0]!, blank, ...NAMED_SERVER_CHUNKS.slice(1)]);
    expect(JSON.parse((await streamedArguments(lacking, NAMED)).get("call_a")!)).toEqual(EXPECTED_ARGS);
    // Then the arguments WITH their brace: judged on the blank, a second `{` would have gone in.
    const { provider: carrying } = streamingProvider([NAMED_SERVER_CHUNKS[0]!, blank, { index: 0, function: { arguments: "{" } }, ...NAMED_SERVER_CHUNKS.slice(1)]);
    expect(JSON.parse((await streamedArguments(carrying, NAMED)).get("call_a")!)).toEqual(EXPECTED_ARGS);
  });

  it("only the call the prefill opened is owed the brace: a second call is handed on as streamed", async () => {
    const second: ToolCallDelta[] = [
      { index: 1, id: "call_b", type: "function", function: { name: "web_search" } },
      { index: 1, function: { arguments: "\"query\":\"x\"}" } },
    ];
    const { provider } = streamingProvider([...NAMED_SERVER_CHUNKS, ...second]);
    const args = await streamedArguments(provider, NAMED);
    expect(JSON.parse(args.get("call_a")!)).toEqual(EXPECTED_ARGS);
    expect(args.get("call_b")).toBe("\"query\":\"x\"}");
  });

  it("without a named prefill nothing is added, even to arguments that lack the brace", async () => {
    for (const options of [BARE, { toolChoice: "required" } as StreamCallOptions]) {
      const { provider } = streamingProvider(NAMED_SERVER_CHUNKS);
      const args = await streamedArguments(provider, options);
      expect(args.get("call_a")!.startsWith("\"task\"")).toBe(true);
    }
  });
});

describe("salvageToolCallArguments on an object that lost only its opening brace", () => {
  it("restores the object rather than lifting a `{…}` out of a string value", () => {
    // Before the repair, the balanced extraction began at the `{` inside the task text and
    // returned {} as the call's arguments.
    expect(salvageToolCallArguments("\"task\":\"Return {} when empty?\",\"agentName\":\"code_analyst\"}")).toEqual(EXPECTED_ARGS);
    expect(salvageToolCallArguments("\"task\":\"no braces here\"}")).toEqual({ task: "no braces here" });
  });

  it("leaves what it could not restore to the paths it had", () => {
    // Not a lost brace: prose, then an object, still found by the balanced extraction.
    expect(salvageToolCallArguments("Here you go: {\"task\":\"x\"}")).toEqual({ task: "x" });
    // A quoted string that is no object even with a brace before it.
    expect(salvageToolCallArguments("\"just a string\"")).toBeNull();
  });
});
