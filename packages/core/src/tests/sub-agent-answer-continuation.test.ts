import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A SUB-AGENT'S ANSWER THE OUTPUT CAP CUT IS CONTINUED, NOT RELAYED HALF.
 *
 * A downstream fork, 2026-12-04: an anamnesis agent (thinking on, maxTokens 6144) ended its evaluation with
 * "auf W"; reasoning and answer share max_tokens, and the turn runtime continues only the main
 * assistant's answer (runtime.ts continueLengthLimitedResponse). The run now continues its own final
 * answer (agent/answer-continuation.ts) before anything reads it, thinking off, with tools withheld.
 */

const completeViaStreamMock = vi.fn();
const auditEvents: Array<{ event: string; payload: Record<string, unknown> }> = [];

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async completeViaStream(messages: unknown, tools: unknown, signal?: AbortSignal, options?: unknown) {
      return completeViaStreamMock(messages, tools, signal, options);
    }
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal) {
      return completeViaStreamMock(messages, tools, signal, undefined);
    }
  },
}));

vi.mock("../audit/logger.js", async (importActual) => ({
  ...(await importActual<typeof import("../audit/logger.js")>()),
  logAudit: (event: string, payload: Record<string, unknown>) => { auditEvents.push({ event, payload }); },
}));

interface StubResponse {
  content: string | null;
  reasoning: string;
  tool_calls: unknown[];
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; estimated: boolean };
  finishReason: string;
  truncatedBy?: string;
}

const usage = { promptTokens: 3000, completionTokens: 40, totalTokens: 3040, estimated: true };
const text = (content: string, finishReason = "stop", truncatedBy?: string): StubResponse =>
  ({ content, reasoning: "", tool_calls: [], usage, finishReason, ...(truncatedBy ? { truncatedBy } : {}) });

const CUT = "## Patientenanamnese\n\n### S (Subjektiv):\n- Kopfschmerzen seit drei Tagen, Übelkeit.\n\n### P (Plan):\n- Vorstellung beim Arzt auf W";
const REST = "auf Wunsch noch heute.";

async function run(sequence: Array<StubResponse | Error>) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-answer-continuation-"));
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath: tempDir,
    subAgents: {
      writer: {
        description: "Answer continuation fixture",
        systemPrompt: "Write the evaluation in your answer.",
        tools: ["read_file"],
        maxIterations: 4,
        turnTimeoutMs: 600_000,
      },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();

  let index = 0;
  completeViaStreamMock.mockImplementation(() => {
    const next = sequence[Math.min(index++, sequence.length - 1)]!;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  await import("../tools/filesystem.js");
  const { runSubAgent } = await import("../agent/sub-agent.js");
  const output = String(await runSubAgent({
    agentName: "writer",
    task: "Werte die Anamnese aus und schreib die Auswertung vollständig in deine Antwort.",
    parentSessionId: `answer-continuation-${Math.random().toString(36).slice(2)}`,
    workspacePath: tempDir,
  }));
  rmSync(tempDir, { recursive: true, force: true });
  return { output, calls: completeViaStreamMock.mock.calls.length };
}

function call(index: number) {
  const [messages, tools, , options] = completeViaStreamMock.mock.calls[index]! as [Array<{ role: string; content: unknown }>, unknown[], unknown, { toolChoice?: string } | undefined];
  return { messages, tools, options };
}

const continuedRows = () => auditEvents.filter((row) => row.event === "sub_agent_answer_continued");

describe("a sub-agent's final answer the output cap cut", () => {
  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    completeViaStreamMock.mockReset();
    auditEvents.length = 0;
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
  });

  it("is continued before it is returned, with tools withheld and the cut text as the model's own answer", async () => {
    const { output, calls } = await run([text(CUT, "length"), text(REST)]);
    expect(calls).toBe(2);
    expect(output).toContain("Vorstellung beim Arzt auf Wunsch noch heute.");
    expect(output).not.toMatch(/auf W\s*$/);
    const continuation = call(1);
    expect(continuation.options?.toolChoice).toBe("none");
    expect(continuation.messages.at(-2)).toEqual({ role: "assistant", content: CUT });
    expect(String(continuation.messages.at(-1)!.content)).toContain("cut off by the output limit");
    expect(continuedRows()).toHaveLength(1);
    expect(continuedRows()[0]!.payload).toMatchObject({ agentName: "writer", calls: 1, end: "complete" });
  });

  it("is continued at most twice", async () => {
    const { output, calls } = await run([text("Teil eins", "length"), text(" Teil zwei", "length"), text(" Teil drei", "length"), text(" nie")]);
    expect(calls).toBe(3);
    expect(output).toContain("Teil eins Teil zwei Teil drei");
    expect(output).not.toContain("nie");
    expect(continuedRows()[0]!.payload).toMatchObject({ calls: 2, end: "attempts" });
  });

  it("is not continued when the deadline cut it", async () => {
    const { calls } = await run([text(CUT, "length", "deadline"), text(REST)]);
    expect(completeViaStreamMock.mock.calls.slice(0, calls).some((_, i) => call(i).messages.at(-2)?.content === CUT && call(i).messages.at(-2)?.role === "assistant")).toBe(false);
    expect(continuedRows()).toHaveLength(0);
  });

  it("stands as it is when the continuation call fails", async () => {
    const { output } = await run([text(CUT, "length"), new Error("model unavailable")]);
    expect(output).toContain("Vorstellung beim Arzt auf W");
    expect(continuedRows()[0]!.payload).toMatchObject({ calls: 0, end: "failed" });
  });

  it("leaves an answer that finished on its own alone", async () => {
    const { output, calls } = await run([text("Vollständige Auswertung.")]);
    expect(calls).toBe(1);
    expect(output).toContain("Vollständige Auswertung.");
    expect(continuedRows()).toHaveLength(0);
  });
});
