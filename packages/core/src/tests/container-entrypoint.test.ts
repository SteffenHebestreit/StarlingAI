import { afterEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * THE CONTAINERIZED RUNNER CARRIES THE SAME HISTORY BOUND AS THE IN-PROCESS ONE.
 *
 * `agents.defaultContainerized` defaults true and 22 workspace agents declare no container
 * flag, so this entrypoint — not agent/sub-agent.ts — is where most delegated runs actually
 * execute. It composed `[{role:"system"}, ...history]` and called provider.complete directly,
 * so neither the batched digest nor the overflow drop/clamp ever ran there: a 25,929-char
 * read_file result slid under MAX_TOOL_RESULT_CHARS untouched and was re-sent verbatim for
 * the rest of the run (run 3959f3ac, 13 completions, 238,357 cumulative prompt tokens).
 *
 * The assertion is on the WIRE: what the provider stub received on each call.
 */

interface RecordedCall {
  messages: Array<{ role: string; content: unknown }>;
}

const recordedCalls: RecordedCall[] = [];
const responseQueue: unknown[] = [];

vi.mock("../providers/index.js", () => ({
  createChatProvider: () => ({
    async complete(messages: unknown) {
      // Deep copy: trimSubAgentHistory rewrites the SAME message objects in place, so a
      // shallow record would show every earlier call already carrying the digest.
      recordedCalls.push({ messages: JSON.parse(JSON.stringify(messages)) as RecordedCall["messages"] });
      return responseQueue.shift();
    },
  }),
}));

const BIG_READ_CHARS = 45_000;
/** A page keeps up to 8,000 chars of its text, so one page crosses the batch threshold from 48K on. */
const BIG_PAGE_CHARS = 50_000;
/** One stale result big enough to cross DIGEST_BATCH_MIN_CHARS (40_000) on its own. */
const bigResult = (chars: number) => "// line of a big source file that the agent has already acted on.\n"
  .repeat(Math.ceil(chars / 66)).slice(0, chars);

function toolCallResponse(id: string, path: string, tool = "read_file") {
  return {
    content: null,
    tool_calls: [{ id, name: tool, arguments: { path } }],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: "tool_calls",
  };
}

describe("container entrypoint applies the sub-agent history bound", () => {
  afterEach(async () => {
    recordedCalls.length = 0;
    responseQueue.length = 0;
    delete process.env["SAI_CONFIG_PATH"];
    vi.restoreAllMocks();
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
  });

  /** Runs the entrypoint over three tool turns — the first answered with the big result by `bigTool`
   *  — and an answer; returns the big result as each of the four requests carried it. */
  async function runBigResult(bigTool: "read_file" | "web_fetch"): Promise<string[]> {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-container-entrypoint-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({ workspacePath: tempDir }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const { registerTool, unregisterTool } = await import("../tools/registry.js");
    const readSpy = vi.fn((path: string) => path === "src/small_b.ts"
      ? { success: false, output: "It holds bytes, not text.", error: `Cannot read ${path}.` }
      : { success: true, output: path === "src/big.ts" ? bigResult(bigTool === "web_fetch" ? BIG_PAGE_CHARS : BIG_READ_CHARS) : `contents of ${path}` });
    for (const name of ["read_file", "web_fetch"]) {
      registerTool({
        name,
        description: name === "web_fetch" ? "Fetch a page." : "Read a file.",
        parameters: { type: "object", properties: {} },
        async execute(args) {
          return readSpy(String(args["path"] ?? "")) as never;
        },
      });
    }

    // Three tool-calling turns, then the answer. FRESH_TOOL_TURNS is 2, so the first turn's
    // result only goes stale in front of the FOURTH call — which is where the digest belongs.
    responseQueue.push(
      toolCallResponse("t1", "src/big.ts", bigTool),
      toolCallResponse("t2", "src/small_a.ts"),
      toolCallResponse("t3", "src/small_b.ts"),
      {
        content: "Final answer built from what was read.",
        tool_calls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      },
    );

    const payload = {
      agentName: "containerized_probe",
      task: "Read the sources and answer.",
      parentSessionId: "parent-container-entrypoint",
      userId: "u1",
      workspacePath: tempDir,
      agentConfig: {
        description: "Probe specialist that runs in a container.",
        systemPrompt: "Read what you need, then answer.",
        tools: ["read_file", "web_fetch"],
        maxIterations: 6,
      },
      resolvedModelConfig: {
        provider: "lmstudio",
        primary: "lmstudio/probe-model",
        contextWindow: 131_072,
      },
      providerBaseUrl: "http://127.0.0.1:1234/v1",
      providerApiKey: "",
    };

    const stdin = new Readable({ read() { /* pushed below */ } });
    const realStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", { value: stdin, configurable: true });

    let resultLine = "";
    let resolveResult: () => void = () => {};
    const finished = new Promise<void>((resolve) => { resolveResult = resolve; });
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
      resultLine += chunk;
      resolveResult();
      return true;
    }) as never);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`entrypoint called process.exit(${code})`);
    }) as never);

    try {
      await import("../agent/container-entrypoint.js");
      stdin.push(JSON.stringify(payload));
      stdin.push(null);
      await finished;

      expect(JSON.parse(resultLine)).toMatchObject({ success: true, result: "Final answer built from what was read." });
      expect(readSpy).toHaveBeenCalledTimes(3);
      expect(recordedCalls).toHaveLength(4);

      const bigOn = (call: RecordedCall) =>
        call.messages.find((m) => m.role === "tool" && String(m.content).startsWith("// line of a big source file"));

      // The fresh window is what the agent is working from and is never rewritten.
      const freshResults = recordedCalls[3]!.messages.filter((m) => m.role === "tool" && String(m.content).includes("src/small_"));
      expect(freshResults.map((m) => String(m.content))).toEqual(["contents of src/small_a.ts", "Error: Cannot read src/small_b.ts.\nIt holds bytes, not text."]);
      // The head is still the system prompt, and the task statement is still pinned at history[0].
      expect(recordedCalls[3]!.messages[0]).toEqual({ role: "system", content: expect.stringContaining("Read what you need, then answer.") });
      expect(String(recordedCalls[3]!.messages[1]!.content)).toContain("Read the sources and answer.");
      expect(exitSpy).not.toHaveBeenCalled();
      expect(writeSpy).toHaveBeenCalledTimes(1);
      return recordedCalls.map((call) => String(bigOn(call)?.content ?? ""));
    } finally {
      unregisterTool("read_file");
      unregisterTool("web_fetch");
      Object.defineProperty(process, "stdin", realStdin);
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  it("digests a stale oversized tool result once the batch threshold is crossed", async () => {
    const big = await runBigResult("read_file");
    // Calls 2 and 3: the read is still inside the fresh window — verbatim, untouched.
    expect(big[1]).toHaveLength(BIG_READ_CHARS);
    expect(big[2]).toHaveLength(BIG_READ_CHARS);
    // Call 4: two tool turns on, the agent has acted on it. Head+tail digest, on the wire.
    expect(big[3]!.length).toBeLessThan(2_000);
    expect(big[3]).toContain("chars elided");
    expect(big[3]).toContain("Re-read the source");
  }, 20_000);

  it("keeps a stale web page to the page bound, without pointing at read_file", async () => {
    // A page is not on disk (agent/sub-agent-history.ts STALE_PAGE_TEXT_CHARS): the container
    // runner passes the same web-tool rule as the in-process one.
    const big = await runBigResult("web_fetch");
    expect(big[2]).toHaveLength(BIG_PAGE_CHARS);
    expect(big[3]!.length).toBeGreaterThan(2_000);
    expect(big[3]!.length).toBeLessThanOrEqual(8_000);
    expect(big[3]).toContain("chars of this page elided");
    expect(big[3]).not.toContain("read_file");
  }, 20_000);
});
