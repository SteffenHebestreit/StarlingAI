import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A CALL THAT MAY HAVE CHANGED FILES WITHOUT SAYING WHICH (agent/unreported-file-changes.ts).
 *
 * A sandbox command, a checkout or a delegation changes files and reports no path. The read after it
 * was answered from memory with the bytes from before. These tests drive the real sub-agent loop with
 * a scripted model and stub tools, the real turn-loop post-processing, and the offline loop replay.
 * They also hold the loop brake where it was: the command's own repeat is still answered and refused.
 */

const completeMock = vi.fn();
const audit = vi.hoisted(() => ({ rows: [] as Array<{ type: string; data: Record<string, unknown> }> }));

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal, options?: unknown) {
      return completeMock(messages, tools, signal, options);
    }
  },
}));

vi.mock("../audit/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/logger.js")>();
  return {
    ...actual,
    logAudit: vi.fn((type: string, data: Record<string, unknown>) => {
      audit.rows.push({ type, data });
    }),
  };
});

vi.mock("../guardrails/moderation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../guardrails/moderation.js")>()),
  moderateToolResultText: vi.fn(async () => null),
}));

type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
type Message = { role: string; content?: string | null; tool_call_id?: string };

function toolTurn(calls: ToolCall[]) {
  return { content: "", tool_calls: calls, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "tool_calls" };
}

function textTurn() {
  return { content: "Done.", tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" };
}

let callSeq = 0;
function call(name: string, args: Record<string, unknown>): ToolCall {
  callSeq += 1;
  return { id: `call-${callSeq}`, name, arguments: args };
}

function scriptModel(script: Array<ToolCall[] | "text">, after: () => ToolCall[] | "text" = () => "text"): void {
  const queue = [...script];
  completeMock.mockImplementation(async (_messages: unknown, _tools: unknown, _signal: unknown, options?: { toolChoice?: string }) => {
    if (options?.toolChoice === "none") return textTurn();
    const next = queue.length > 0 ? queue.shift()! : after();
    return next === "text" ? textTurn() : toolTurn(next);
  });
}

type Stub = { name: string; run: (args: Record<string, unknown>) => { success: boolean; output: string; metadata?: Record<string, unknown> } };

async function runAgent(stubs: Stub[]) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-unreported-change-"));
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath: tempDir,
    subAgents: {
      change_agent: {
        description: "Unreported file change test agent",
        systemPrompt: "Do the task with your tools.",
        tools: stubs.map((stub) => stub.name),
        maxIterations: 30,
        model: { contextWindow: 131_072 },
      },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();
  const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
  // The real tools load first, so none of them replaces a stub mid-run.
  await Promise.all([import("../tools/filesystem.js"), import("../tools/shell.js"), import("../tools/git.js")]);
  const { registerTool, unregisterTool } = await import("../tools/registry.js");
  const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
  for (const stub of stubs) {
    registerTool({
      name: stub.name,
      description: `Stub ${stub.name}.`,
      parameters: { type: "object", properties: {} },
      async execute(args) {
        executed.push({ tool: stub.name, args: args as Record<string, unknown> });
        return stub.run(args as Record<string, unknown>);
      },
    });
  }
  try {
    const result = await runSubAgentWithStats({
      agentName: "change_agent",
      task: "Fix the script and check it.",
      parentSessionId: `unreported-change-${callSeq}`,
      workspacePath: tempDir,
      approvalCallback: async () => true,
    });
    return { result, executed };
  } finally {
    for (const stub of stubs) unregisterTool(stub.name);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const count = (executed: Array<{ tool: string }>, tool: string) => executed.filter((entry) => entry.tool === tool).length;
const toolMessages = () => completeMock.mock.calls.flatMap((args) => args[0] as Message[]).filter((m) => m.role === "tool").map((m) => String(m.content));
const loopStops = () => audit.rows.filter((row) => row.type === "sub_agent_tool_loop_detected" && row.data["reason"] === "all_tool_calls_blocked");
const refusals = () => audit.rows.filter((row) => row.type === "sub_agent_tool_loop_enforced" && row.data["action"] === "refuse");

/** A file the stub commands change, and a read_file that returns it as it is now. */
function workspaceFile(initial: string) {
  const file = { text: initial };
  const readFile: Stub = { name: "read_file", run: () => ({ success: true, output: file.text }) };
  return { file, readFile };
}

describe("a sandbox command in the sub-agent loop", () => {
  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    completeMock.mockReset();
    audit.rows.length = 0;
    vi.resetModules();
    const configLoader = await import("../config/loader.js");
    configLoader.resetConfigForTests();
  });

  it("a read after the command reads the file again and sees the change", async () => {
    const { file, readFile } = workspaceFile("print('helo')");
    scriptModel([
      [call("read_file", { path: "check.py" })],
      [call("shell_exec", { command: "sed -i 's/helo/hello/' check.py" })],
      [call("read_file", { path: "check.py" })],
      "text",
    ]);
    const { executed } = await runAgent([
      readFile,
      { name: "shell_exec", run: () => { file.text = "print('hello')"; return { success: true, output: "" }; } },
    ]);
    expect(count(executed, "read_file")).toBe(2);
    expect(toolMessages().filter((text) => text.startsWith("print('hello')"))).toHaveLength(1);
    expect(toolMessages().some((text) => /cached result/.test(text))).toBe(false);
  });

  it("so does a read after a failed command: a script that crashed may have written half its files", async () => {
    const { file, readFile } = workspaceFile("rows: 0");
    scriptModel([
      [call("read_file", { path: "out.txt" })],
      [call("run_script", { path: "fill.py" })],
      [call("read_file", { path: "out.txt" })],
      "text",
    ]);
    const { executed } = await runAgent([
      readFile,
      { name: "run_script", run: () => { file.text = "rows: 12"; return { success: false, output: "Traceback: KeyError at row 13 (exit 1)" }; } },
    ]);
    expect(count(executed, "read_file")).toBe(2);
    expect(toolMessages()).toContain("rows: 12");
  });

  it("a check another tool ran before the command runs again (the consecutive cache too)", async () => {
    let verdict = "FAIL: SyntaxError at line 3";
    scriptModel([
      [call("verify_page", { path: "app.html" })],
      [call("shell_exec", { command: "python fix_app.py" })],
      [call("verify_page", { path: "app.html" })],
      "text",
    ]);
    const { executed } = await runAgent([
      { name: "verify_page", run: () => ({ success: true, output: verdict }) },
      { name: "shell_exec", run: () => { verdict = "PASS"; return { success: true, output: "patched" }; } },
    ]);
    expect(count(executed, "verify_page")).toBe(2);
    expect(toolMessages()).toContain("PASS");
  });

  it("a read of the web keeps its answer: a file change cannot make it stale", async () => {
    scriptModel([
      [call("web_search", { query: "python sed in place" })],
      [call("shell_exec", { command: "ls" })],
      [call("web_search", { query: "python sed in place" })],
      "text",
    ]);
    const { executed } = await runAgent([
      { name: "web_search", run: () => ({ success: true, output: "1. sed -i edits a file in place." }) },
      { name: "shell_exec", run: () => ({ success: true, output: "check.py" }) },
    ]);
    expect(count(executed, "web_search")).toBe(1);
  });

  it("the command keeps its own answer: one command repeated is still braked and stopped", async () => {
    scriptModel([], () => [call("shell_exec", { command: "python check.py" })]);
    const { result, executed } = await runAgent([
      { name: "shell_exec", run: () => ({ success: true, output: "3 failed, 9 passed" }) },
    ]);
    expect(count(executed, "shell_exec")).toBe(1);
    expect(refusals().map((row) => row.data["repeats"])).toEqual([4, 5]);
    expect(loopStops()).toHaveLength(1);
    expect(result.loopEnforced?.tool).toBe("shell_exec");
  });

  it("a read and a command alternating with nothing changing is still stopped", async () => {
    let flip = 0;
    scriptModel([], () => [flip++ % 2 === 0 ? call("read_file", { path: "check.py" }) : call("shell_exec", { command: "python check.py" })]);
    const { executed } = await runAgent([
      { name: "read_file", run: () => ({ success: true, output: "print('hello')" }) },
      { name: "shell_exec", run: () => ({ success: true, output: "hello" }) },
    ]);
    // The command ran once; its repeats were answered from its own entry, so nothing dropped the read
    // again after the second read.
    expect(count(executed, "shell_exec")).toBe(1);
    expect(count(executed, "read_file")).toBe(2);
    expect(loopStops()).toHaveLength(1);
    expect(completeMock.mock.calls.length).toBeLessThanOrEqual(14);
  });
});

describe("the turn loop's remembered answers", () => {
  type Sig = Map<string, { args: string; result: string; metadata?: Record<string, unknown>; success?: boolean }>;

  async function postProcess(lastToolCallSig: Sig, name: string, result: { success: boolean; output: string; metadata?: Record<string, unknown> }) {
    const { postProcessToolResult } = await import("../agent/turn-tool-execution.js");
    await postProcessToolResult(result.output, {
      toolCall: { id: `t-${name}`, name, arguments: {} },
      result,
      intervention: null,
      argsSig: "{}",
      session: { id: "turn-session" } as never,
      guardrailEvents: [],
      lastToolCallSig,
      toolResultMessages: [],
    });
  }

  function remembered(): Sig {
    return new Map([
      ["read_file", { args: '{"path":"report.md"}', result: "Draft 1", success: true }],
      ["list_files", { args: '{"path":"."}', result: "report.md", success: true }],
      ["search_agents", { args: '{"query":"writer"}', result: "content_writer", success: true }],
      ["web_fetch", { args: '{"url":"https://example.org"}', result: "Example", success: true }],
    ]);
  }

  it("a delegation drops the workspace reads and keeps the reads outside it and its own entry", async () => {
    const sig = remembered();
    await postProcess(sig, "delegate_to_agent", { success: true, output: "content_writer revised report.md." });
    expect([...sig.keys()].sort()).toEqual(["delegate_to_agent", "search_agents", "web_fetch"]);
  });

  it("a write the turn made itself does the same", async () => {
    const sig = remembered();
    await postProcess(sig, "generate_docx", { success: true, output: "Wrote report.docx.", metadata: { outputPath: "generated/report.docx" } });
    expect(sig.has("read_file")).toBe(false);
    expect(sig.has("list_files")).toBe(false);
    expect(sig.has("generate_docx")).toBe(true);
  });

  it("a failed write and a call that changes nothing drop nothing", async () => {
    const sig = remembered();
    await postProcess(sig, "write_file", { success: false, output: "Error: path outside the workspace." });
    await postProcess(sig, "grep_files", { success: true, output: "report.md:3: total" });
    expect(sig.has("read_file")).toBe(true);
    expect(sig.has("list_files")).toBe(true);
  });
});

describe("the sets behind the rule", () => {
  it("reads outside the workspace are tools the sub-agent caches, and none is a command", async () => {
    const { READS_OUTSIDE_THE_WORKSPACE, UNREPORTED_FILE_CHANGE_TOOLS } = await import("../agent/unreported-file-changes.js");
    const { IDEMPOTENT_TOOLS } = await import("../agent/sub-agent.js");
    for (const tool of READS_OUTSIDE_THE_WORKSPACE) expect(IDEMPOTENT_TOOLS.has(tool), tool).toBe(true);
    for (const tool of UNREPORTED_FILE_CHANGE_TOOLS) expect(IDEMPOTENT_TOOLS.has(tool), tool).toBe(false);
    // The workspace reads stay out of it.
    for (const tool of ["read_file", "list_files", "grep_files", "glob_files", "workspace_search", "extract_file_content", "spreadsheet_read"]) {
      expect(READS_OUTSIDE_THE_WORKSPACE.has(tool), tool).toBe(false);
    }
  });

  it("a visible write is the sub-agent loop's: its path writers, or an outputPath, and only on success", async () => {
    const { writtenVisibly } = await import("../agent/unreported-file-changes.js");
    const { STAGED_BUILD_REQUIRED_TOOLS } = await import("../agent/sub-agent-prompt-guidance.js");
    for (const tool of STAGED_BUILD_REQUIRED_TOOLS) {
      expect(writtenVisibly(tool, true, undefined), tool).toBe(true);
      expect(writtenVisibly(tool, false, undefined), tool).toBe(false);
    }
    expect(writtenVisibly("generate_docx", true, { outputPath: "generated/a.docx" })).toBe(true);
    expect(writtenVisibly("generate_docx", true, { outputPath: "" })).toBe(false);
    expect(writtenVisibly("shell_exec", true, { artifacts: [{ outputPath: "out.csv" }] })).toBe(false);
  });

  it("the delegation tools the coordinators use are all in it", async () => {
    const { UNREPORTED_FILE_CHANGE_TOOLS } = await import("../agent/unreported-file-changes.js");
    const { PRODUCTIVE_COORDINATOR_TOOLS } = await import("../tools/delegation-artifact-classification.js");
    for (const tool of PRODUCTIVE_COORDINATOR_TOOLS) expect(UNREPORTED_FILE_CHANGE_TOOLS.has(tool), tool).toBe(true);
  });
});

describe("the offline loop replay follows the same rule", () => {
  const T0 = Date.parse("2026-12-08T10:00:00.000Z");
  let rowId = 0;
  type Row = { id: string; timestamp: string; type: string; sessionId: string; data: Record<string, unknown> };
  const row = (type: string, session: string, atS: number, data: Record<string, unknown>): Row => {
    rowId += 1;
    return { id: `u${rowId}`, timestamp: new Date(T0 + atS * 1000).toISOString(), type, sessionId: session, data };
  };
  /** One iteration: the model call, then the done row of its one tool call. */
  const step = (session: string, atS: number, tool: string, args: Record<string, unknown>, preview: string, cached = false): Row[] => [
    row("provider_model_call", session, atS, { callSite: "sub_agent", toolCount: 8, durationMs: 1_000 }),
    row("sub_agent_tool_call", session, atS + 0.1, {
      agentName: "coder", tool, phase: "done", args, success: true, resultPreview: preview, ...(cached ? { cachedResult: true } : {}),
    }),
  ];
  const run = (session: string, body: Row[]): Row[] => [
    row("sub_agent_started", session, 0, { agentName: "coder" }),
    ...body,
    row("sub_agent_completed", session, 200, { agentName: "coder", outcome: "partial" }),
  ];
  const read = (session: string, atS: number, cached: boolean) => step(session, atS, "read_file", { path: "check.py" }, "print('hello')", cached);
  /** Four reads of one file, each after one call of `between`. */
  const readsAfter = (session: string, between: (atS: number, i: number) => Row[], readsCached: boolean) => run(session, [
    ...read(session, 10, false),
    ...[1, 2, 3, 4].flatMap((i) => [...between(10 + i * 10 - 5, i), ...read(session, 10 + i * 10, readsCached)]),
  ]);

  it("a read after each command that ran is a check of the change, not a loop", async () => {
    const { replayLoopBrake } = await import("../agent/loop-replay.js");
    const s = "sub:turn-u1:coder:1";
    const rows = readsAfter(s, (atS, i) => step(s, atS, "shell_exec", { command: `python fix_${i}.py` }, `fixed ${i}`), false);
    expect(replayLoopBrake(rows as never).runs[0]!.refusal.firstAt).toBeNull();
  });

  it("the same reads around a web search, which changes nothing, are refused at the 4th", async () => {
    const { replayLoopBrake } = await import("../agent/loop-replay.js");
    const s = "sub:turn-u2:coder:2";
    const rows = readsAfter(s, (atS, i) => step(s, atS, "web_search", { query: `sed in place ${i}` }, `result ${i}`), true);
    expect(replayLoopBrake(rows as never).runs[0]!.refusal.firstAt).toMatchObject({ tool: "read_file" });
  });

  it("a command answered from its own entry did not run, so the reads after it still count", async () => {
    const { replayLoopBrake } = await import("../agent/loop-replay.js");
    const s = "sub:turn-u3:coder:3";
    const rows = readsAfter(s, (atS, i) => step(s, atS, "shell_exec", { command: "python check.py" }, "hello", i > 1), true);
    // Only the first command ran and dropped the read's count. The command is refused at its 4th
    // identical call, and the read at its 4th since that first command.
    const { refusal } = replayLoopBrake(rows as never).runs[0]!;
    expect(refusal.firstAt).toMatchObject({ tool: "shell_exec" });
    expect(refusal.refusals).toBe(2);
  });
});
