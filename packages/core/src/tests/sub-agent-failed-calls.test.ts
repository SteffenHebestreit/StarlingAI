import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_SERVICE_READS, RETRIED_SERVICE_CALLS } from "../agent/live-service-reads.js";
import type { ApprovalCallback, ToolContext } from "../tools/registry.js";

/**
 * WHAT BECOMES OF A CALL THAT FAILED, driven through the real sub-agent loop (agent/sub-agent.ts) with a
 * scripted model and stub tools. Two rules of the loop decide it, and both kept a corrected call from going out:
 *
 *  - the failure budget (PER_TOOL_FAILURE_CAP) withdraws a tool that keeps failing. Counted call by call, one
 *    response used it up: four mails were to go into four folders nobody had made yet, and the four corrected moves
 *    were refused, so no mail was moved. Counted by responses alone, one response had no end: twelve reads of a
 *    mail server that did not answer took up the whole run;
 *  - the cache for consecutive duplicates gave a failed call its old error again, so a move into a folder that had
 *    been made since was told a second time that the folder is not there.
 *
 * The scripted model never gives up on its own, so a run that ends early was ended by the loop.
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

vi.mock("../audit/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../audit/logger.js")>()),
  logAudit: vi.fn((type: string, data: Record<string, unknown>) => {
    audit.rows.push({ type, data });
  }),
}));

type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
type Answer = { success: boolean; output: string; error?: string; metadata?: Record<string, unknown> };
type Stub = { name: string; run: (args: Record<string, unknown>, context: ToolContext) => Answer };

const MAX_ITERATIONS = 24;

let callSeq = 0;
function call(name: string, args: Record<string, unknown>): ToolCall {
  callSeq += 1;
  return { id: `call-${callSeq}`, name, arguments: args };
}

/**
 * One run: `script` holds one response's calls per entry, then `after` is asked for ever, or until it has none.
 * Without it, and under tool_choice "none" (the synthesis after a stop), the model answers in text. Returns what
 * ran, which tools a person was asked about and with what reason, the tool messages the last model call saw, how
 * many model calls there were, and the failures the run handed back. `callback` wraps the person's.
 */
async function runAgent(
  stubs: Stub[],
  script: ToolCall[][],
  opts: {
    after?: () => ToolCall[] | undefined;
    approve?: (tool: string) => boolean;
    callback?: (ask: ApprovalCallback) => Promise<ApprovalCallback>;
  } = {},
) {
  const text = { content: "Report from the evidence.", tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" };
  const queue = [...script];
  completeMock.mockImplementation(async (_messages: unknown, tools: unknown, _signal: unknown, options?: { toolChoice?: string }) => {
    if (options?.toolChoice === "none" || !Array.isArray(tools) || tools.length === 0) return text;
    const calls = queue.shift() ?? opts.after?.();
    return calls ? { ...text, content: "", tool_calls: calls, finishReason: "tool_calls" } : text;
  });
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-failed-calls-"));
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath: tempDir,
    subAgents: {
      retry_agent: {
        description: "Failed calls test agent",
        systemPrompt: "Do the task with your tools.",
        tools: stubs.map((stub) => stub.name),
        maxIterations: MAX_ITERATIONS,
        model: { contextWindow: 131_072 },
      },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();
  // The stubs are registered after the runner is loaded, so no import puts a real tool back over them.
  const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
  const { registerTool, unregisterTool } = await import("../tools/registry.js");
  const executed: Array<{ tool: string; args: Record<string, unknown>; success: boolean }> = [];
  const asked: string[] = [];
  const reasons: Array<string | undefined> = [];
  const ask: ApprovalCallback = async (tool, _args, request) => {
    asked.push(tool);
    reasons.push(request?.reason);
    return opts.approve?.(tool) ?? true;
  };
  for (const stub of stubs) {
    registerTool({
      name: stub.name,
      description: `Stub ${stub.name}.`,
      parameters: { type: "object", properties: {} },
      async execute(args, context) {
        const answer = stub.run(args as Record<string, unknown>, context);
        executed.push({ tool: stub.name, args: args as Record<string, unknown>, success: answer.success });
        return answer;
      },
    });
  }
  try {
    const { toolFailures } = await runSubAgentWithStats({
      agentName: "retry_agent",
      task: "Sort the mails and report.",
      parentSessionId: `failed-calls-${callSeq}`,
      workspacePath: tempDir,
      approvalCallback: opts.callback ? await opts.callback(ask) : ask,
    });
    const seen = completeMock.mock.calls.at(-1)![0] as Array<{ role: string; content?: string | null }>;
    return {
      executed,
      asked,
      reasons,
      toolFailures: toolFailures ?? [],
      answers: seen.filter((message) => message.role === "tool").map((message) => String(message.content)),
      modelCalls: completeMock.mock.calls.length,
    };
  } finally {
    for (const stub of stubs) unregisterTool(stub.name);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const loopStops = () => audit.rows.filter((row) => row.type === "sub_agent_tool_loop_detected" && row.data["reason"] === "all_tool_calls_blocked");
const ran = (executed: Array<{ tool: string }>, tool: string) => executed.filter((entry) => entry.tool === tool).length;

/** The mail service's answers to a move: a folder it does not have is an error until the call asks for it to be made. */
function mailbox(...folders: string[]): Stub & { folders: Set<string> } {
  const has = new Set(folders);
  return {
    name: "mail_move",
    folders: has,
    run: (args) => {
      const folder = String(args["destinationMailbox"]);
      if (args["createDestination"] === true) has.add(folder);
      return has.has(folder)
        ? { success: true, output: `Moved 1 message(s) to ${folder}.` }
        : { success: false, output: "", error: `The account work has no mailbox ${folder}, so message INBOX#${String(args["uid"])} was not moved. Name one it has, or set createDestination to have it made.` };
    },
  };
}
const move = (uid: number, folder: string, createDestination = false) =>
  call("mail_move", { uid, destinationMailbox: folder, ...(createDestination ? { createDestination } : {}) });

const cleanUp = async () => {
  delete process.env["SAI_CONFIG_PATH"];
  completeMock.mockReset();
  audit.rows.length = 0;
  vi.resetModules();
  const configLoader = await import("../config/loader.js");
  configLoader.resetConfigForTests();
};

describe("the failure budget of a tool", () => {
  afterEach(cleanUp);

  it("lets the corrected calls out after four of one response were rejected", async () => {
    const folders = ["Invoices", "Newsletters", "Travel", "Private"];
    const { executed } = await runAgent([mailbox()], [
      folders.map((folder, i) => move(i + 1, folder)),
      folders.map((folder, i) => move(i + 1, folder, true)),
    ]);
    expect(executed.map((entry) => entry.success)).toEqual([false, false, false, false, true, true, true, true]);
  });

  it("starts again after a success, so five such folders one after the other are no loop", async () => {
    const folders = ["Invoices", "Newsletters", "Travel", "Private", "Receipts"];
    const { executed } = await runAgent([mailbox()], folders.flatMap((folder, i) => [[move(i + 1, folder)], [move(i + 1, folder, true)]]));
    expect(executed.filter((entry) => entry.success).map((entry) => entry.args["destinationMailbox"])).toEqual(folders);
  });

  it.each([
    ["edit_file", { path: "app.html" }, { outputPath: "app.html", path: "app.html" }],
    ["shell_exec", { command: "sed" }, {}],
  ])("starts again whenever a check passes after a repair by %s, though it passes in the same words", async (repair, repairArgs, metadata) => {
    const verdicts = [1, 2, 3].flatMap((part) => [`FAIL: ReferenceError in part ${part}`, `FAIL: TypeError in part ${part}`, "PASS"]);
    const left = [...verdicts];
    const { executed } = await runAgent([
      { name: repair, run: (args) => ({ success: true, output: `Repair ${String(args["step"])} done.`, metadata }) },
      {
        name: "verify_page",
        run: () => {
          const verdict = left.shift()!;
          return verdict === "PASS" ? { success: true, output: verdict } : { success: false, output: "", error: verdict };
        },
      },
    ], verdicts.flatMap((_, step) => [[call(repair, { ...repairArgs, step })], [call("verify_page", { path: "app.html" })]]));
    expect(ran(executed, "verify_page")).toBe(verdicts.length);
  });

  it.each([1, 3])("withdraws a tool that has failed in four responses of %i calls, says so, and the run ends", async (callsPerResponse) => {
    let uid = 0;
    const { executed, answers, modelCalls } = await runAgent([mailbox()], [], {
      after: () => Array.from({ length: callsPerResponse }, () => move(++uid, `Folder ${uid}`)),
    });
    expect(executed).toHaveLength(4 * callsPerResponse);
    expect(answers.at(-1)).toMatch(/^Tool 'mail_move' failed in 4 responses of this run, without a new success in between, and is withdrawn/);
    expect(loopStops()).toHaveLength(1);
    // Four responses, two refused ones, the synthesis.
    expect(modelCalls).toBe(7);
  });

  it.each([
    ["taking turns with it", (turn: number) => (turn % 2 === 0 ? [move(1, "Missing")] : [move(2, "Invoices")])],
    ["before it in the same response", () => [move(2, "Invoices"), move(1, "Missing")]],
    ["after it in the same response", () => [move(1, "Missing"), move(2, "Invoices")]],
  ])("does not start again for the same good call sent once more, %s", async (_where, next) => {
    let turn = 0;
    const { answers, modelCalls } = await runAgent([mailbox("Invoices")], [], { after: () => next(turn++) });
    expect(loopStops()).toHaveLength(1);
    expect(modelCalls).toBeLessThan(MAX_ITERATIONS);
    expect(answers.at(-1)).toMatch(/^Tool 'mail_move' failed in 4 responses/);
  });
});

describe("calls of one tool that fail one after the other in one response", () => {
  afterEach(cleanUp);

  const leftOut = "in this response failed one after the other";
  const answersLeftOut = (answers: string[]) => answers.filter((answer) => answer.includes(leftOut)).length;

  it.each(["mail_read", "mail_delete"])("end after the fourth %s, and the rest can go out in the next response", async (tool) => {
    let responses = 0;
    const { executed, asked, answers } = await runAgent([{
      name: tool,
      run: ({ uid }) => responses === 1
        ? { success: false, output: "", error: `The mail server did not answer about message ${String(uid)}.` }
        : { success: true, output: `Message ${String(uid)} is done.` },
    }], [], {
      after: () => (++responses <= 2 ? Array.from({ length: 12 }, (_, i) => call(tool, { accountId: "work", uid: i + 1 })) : undefined),
    });
    expect(executed.map((entry) => entry.success)).toEqual([...Array(4).fill(false), ...Array(12).fill(true)]);
    expect(answers[4]).toContain(`Not run, nothing was done: the last 4 calls of '${tool}' that ran ${leftOut}.`);
    expect(answersLeftOut(answers)).toBe(8);
    expect(audit.rows.filter((row) => row.data["skippedReason"] === "failures_in_a_row")).toHaveLength(8);
    // Nobody is asked about a delete that is left out.
    expect(asked).toHaveLength(tool === "mail_delete" ? 16 : 0);
  });

  it("are counted from the last one that worked", async () => {
    const { executed } = await runAgent([mailbox("Invoices")], [
      ["A", "B", "C", "Invoices", "D", "E", "F", "G", "Invoices"].map((folder, i) => move(i + 1, folder)),
    ]);
    expect(executed.map((entry) => entry.args["uid"])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("do not count a file as written that was left out: sent once more on its own, it is written", async () => {
    let part = 0;
    const locked = () => call("write_file", { path: `locked/${++part}.md`, content: `Part ${part}.` });
    const notes = () => call("write_file", { path: "notes.md", content: "The notes." });
    const response = () => [locked(), locked(), locked(), locked(), notes()];
    const { executed, answers } = await runAgent([{
      name: "write_file",
      run: ({ path }) => path === "notes.md"
        ? { success: true, output: "Wrote notes.md.", metadata: { outputPath: "notes.md" } }
        : { success: false, output: "", error: `EACCES: permission denied, open '${String(path)}'` },
    }], [response(), response(), [notes()]]);
    expect(executed.map((entry) => entry.args["path"])).toEqual([...Array.from({ length: 8 }, (_, i) => `locked/${i + 1}.md`), "notes.md"]);
    expect(answers.at(-1)).toContain("Wrote notes.md.");
  });

  it("are not pictures the person skipped, nor pages that are being loaded already", async () => {
    const five = (tool: string, args: (i: number) => Record<string, unknown>) => Array.from({ length: 5 }, (_, i) => call(tool, args(i)));
    const { executed, answers } = await runAgent([
      { name: "generate_image", run: () => ({ success: false, output: "", error: "The user skipped this picture.", metadata: { declinedByUser: true } }) },
      { name: "web_fetch", run: ({ url }) => ({ success: false, output: "", error: `HTTP 404: ${String(url)}` }) },
      { name: "read_file", run: ({ path }) => ({ success: false, output: "", error: `File not found: ${String(path)}` }) },
    ], [[
      ...five("generate_image", (i) => ({ prompt: `The harbour, view ${i}` })),
      ...five("web_fetch", (i) => ({ url: `https://example.com/${i}` })),
      ...five("read_file", (i) => ({ path: `guess-${i}/plan.md` })),
    ]]);
    expect(["generate_image", "web_fetch", "read_file"].map((tool) => ran(executed, tool))).toEqual([5, 5, 4]);
    expect(answersLeftOut(answers)).toBe(1);
  });

  it("are a dead end where they are all delegations, the ones left out included", async () => {
    let part = 0;
    const { executed, modelCalls } = await runAgent([{
      name: "delegate_to_agent",
      run: () => ({ success: false, output: "", error: "Every candidate is itself a coordinator.", metadata: { delegationSucceeded: false } }),
    }], [], {
      after: () => Array.from({ length: 6 }, () => call("delegate_to_agent", { agentName: `specialist_${++part}`, task: `Build part ${part}.` })),
    });
    expect(executed).toHaveLength(8);
    expect(audit.rows.filter((row) => row.data["reason"] === "all_delegations_failed")).toHaveLength(1);
    // Two responses, the synthesis.
    expect(modelCalls).toBe(3);
  });
});

describe("the failed calls a run hands back", () => {
  afterEach(cleanUp);

  /** What a run hands back whose calls all fail: the file each one meant to write, else its first argument. */
  const handedBack = async (...script: ToolCall[][]) => {
    await cleanUp();
    const tools = [...new Set(script.flat().map((sent) => sent.name))];
    const { toolFailures } = await runAgent(
      tools.map((name) => ({ name, run: (args) => ({ success: false, output: "", error: String(Object.values(args)[0]) }) })),
      script,
    );
    return toolFailures.map((failure) => failure.target ?? failure.error);
  };

  it("are the last one for every file, then of every tool, then the most recent, in call order", async () => {
    const draw = call("generate_image", { prompt: "the harbour" });
    const write = (file: string) => call("write_file", { path: file, content: `Text of ${file}.` });
    const guess = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => call("read_file", { path: `guess-${from + i}.md` }));
    // A failed write that fell out of the list was a "saved" nobody could contradict.
    expect(await handedBack([draw], [write("plan.md")], [write("costs.md")], guess(1, 4), guess(5, 7)))
      .toEqual(["the harbour", "plan.md", "costs.md", "guess-5.md", "guess-6.md", "guess-7.md"]);
    const others = ["web_search", "web_table", "list_files", "grep_files", "read_file", "shell_exec"];
    expect(await handedBack([write("plan.md")], ...others.map((tool) => [call(tool, { about: `the ${tool} call` })])))
      .toEqual(["plan.md", ...others.slice(1).map((tool) => `the ${tool} call`)]);
    // Nor do many tries at one file push out the only failure of another tool.
    const edits = (from: number) => Array.from({ length: 4 }, (_, i) => call("edit_file", { path: "plan.md", old_string: `line ${from + i}`, new_string: "" }));
    expect(await handedBack([draw], edits(1), edits(5))).toEqual(["the harbour", ...Array(5).fill("plan.md")]);
  });
});

describe("what the agent reads of a call that failed", () => {
  const red = (output: string): Stub => ({ name: "run_test_suite", run: () => ({ success: false, output, error: "Test suite failed (exit 1). Output below." }) });

  it("is the error, and under it what the tool points at", async () => {
    const { answers, toolFailures } = await runAgent([red("30 x 8 %: expected 245.64, got 245.64000000000001")], [[call("run_test_suite", {})]]);
    expect(answers).toEqual(["Error: Test suite failed (exit 1). Output below.\n30 x 8 %: expected 245.64, got 245.64000000000001"]);
    // Whoever sent the agent out is told the first line, as before.
    expect(toolFailures).toMatchObject([{ tool: "run_test_suite", error: "Test suite failed (exit 1). Output below." }]);
  });

  it("keeps the end of a long output, where a test run counts what failed", async () => {
    const { answers } = await runAgent([red(`${"ok\n".repeat(30_000)}1 of 30000 failed`)], [[call("run_test_suite", {})]]);
    expect(answers[0]).toMatch(/^Error: Test suite failed[\s\S]*output truncated[\s\S]*1 of 30000 failed$/);
    expect(answers[0]!.length).toBeLessThan(40_000);
  });
});

describe("a failed call to the mail service, sent again", () => {
  afterEach(cleanUp);

  it("moves the mail once the folder has been made", async () => {
    const box = mailbox();
    const { executed, answers } = await runAgent([
      box,
      {
        name: "mail_create_mailbox",
        run: (args) => {
          box.folders.add(String(args["path"]));
          return { success: true, output: `Mailbox '${String(args["path"])}' is available.` };
        },
      },
    ], [[move(1, "Projects")], [call("mail_create_mailbox", { path: "Projects" })], [move(1, "Projects")]]);
    expect(executed.map((entry) => entry.tool)).toEqual(["mail_move", "mail_create_mailbox", "mail_move"]);
    expect(answers.at(-1)).toBe("Moved 1 message(s) to Projects.");
  });

  it("goes out for exactly the tools named, and only after a failure: a send and an event never go out twice", async () => {
    const lost = "The connection to the mail server was lost. Try again.";
    const others = ["mail_send_draft", "mail_prepare_draft", "calendar_create_event"];
    const names = [...RETRIED_SERVICE_CALLS, ...others];
    const failedOnce = new Set<string>();
    const stubs = names.map((name): Stub => ({
      name,
      run: () => {
        if (failedOnce.has(name)) return { success: true, output: `${name} is done.` };
        failedOnce.add(name);
        return { success: false, output: "", error: lost };
      },
    }));
    // Three responses with the same calls: they fail, the named ones go out again, then their success is remembered.
    const response = () => names.map((name) => call(name, { accountId: "work", id: 1 }));
    const { executed, asked, answers } = await runAgent(stubs, [response(), response(), response()]);
    expect(names.map((name) => [name, ran(executed, name)])).toEqual([
      ...[...RETRIED_SERVICE_CALLS].map((name) => [name, 2]),
      ...others.map((name) => [name, 1]),
    ]);
    const last = answers.slice(-names.length);
    for (const [i, name] of names.entries()) {
      expect(last[i]).toContain(RETRIED_SERVICE_CALLS.has(name) ? `${name} is done.` : lost);
      expect(last[i]).toMatch(/\[Note: This is a cached/);
    }
    // A person is asked before every try of a delete, and once about the send and the event.
    const counted = (name: string) => asked.filter((tool) => tool === name).length;
    expect(["mail_delete", "mail_delete_mailbox", "mail_send_draft", "calendar_create_event"].map(counted)).toEqual([2, 2, 1, 1]);
  });

  it("is over when the person says no to the second try of a delete", async () => {
    const remove = () => [call("mail_delete", { accountId: "work", uid: 1 })];
    let asks = 0;
    const { executed, asked } = await runAgent(
      [{ name: "mail_delete", run: () => ({ success: false, output: "", error: "The connection to the mail server was lost. Look in INBOX before trying again." }) }],
      [],
      { after: remove, approve: () => ++asks === 1 },
    );
    expect(executed).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(loopStops()).toHaveLength(1);
  });

  it("tells the person who is asked about the next try that the last one failed", async () => {
    const lost = "The connection to the mail server was lost. Look in INBOX before trying again.";
    // The first mail is lost once, goes out again and works; the second one works at once. Then both again.
    const deletesOf = async (kind: "asks the sender" | "answers by itself") => {
      let failed = false;
      let isOfThatKind: (callback: ApprovalCallback | undefined) => boolean = () => false;
      const kept: boolean[] = [];
      const { reasons } = await runAgent([{
        name: "mail_delete",
        run: ({ uid }, context) => {
          kept.push(isOfThatKind(context.approvalCallback));
          if (uid !== 1 || failed) return { success: true, output: `Moved message ${String(uid)} to Trash.` };
          failed = true;
          return { success: false, output: "", error: `${lost}\n    at the service` };
        },
      }], [1, 2, 1, 2, 1].map((uid) => [call("mail_delete", { accountId: "work", uid })]), {
        callback: async (ask) => {
          const { autoApprovingCallback, isAutoApprovingCallback } = await import("../tools/registry.js");
          const { isRequesterApprovalCallback, requesterApprovalCallback } = await import("../approval/routed.js");
          isOfThatKind = kind === "asks the sender" ? isRequesterApprovalCallback : isAutoApprovingCallback;
          return kind === "asks the sender" ? requesterApprovalCallback(ask) : autoApprovingCallback(ask);
        },
      });
      return { reasons, kept };
    };
    expect(await deletesOf("asks the sender")).toEqual({
      reasons: [undefined, undefined, `The last try of this call failed ("${lost}"). Allow another one?`, undefined, undefined],
      kept: Array(5).fill(true),
    });
    // One that answers by itself has nobody to tell, and the consent check has to know it for what it is.
    await cleanUp();
    expect(await deletesOf("answers by itself")).toEqual({ reasons: [], kept: Array(5).fill(true) });
  });

  it("ends with the failure budget where it keeps failing", async () => {
    const { executed } = await runAgent([mailbox()], [], { after: () => [move(1, "Missing")] });
    expect(executed).toHaveLength(4);
    expect(loopStops()).toHaveLength(1);
  });

  it("names tools there are, and none that a cache of its own or another rule already covers", async () => {
    await import("../tools/mail.js");
    const { getTool } = await import("../tools/registry.js");
    const { IDEMPOTENT_TOOLS } = await import("../agent/sub-agent.js");
    for (const name of RETRIED_SERVICE_CALLS) {
      expect(getTool(name)?.name).toBe(name);
      // The A→B→A cache answers its tools' failures too, whatever this set says.
      expect(IDEMPOTENT_TOOLS.has(name)).toBe(false);
      expect(LIVE_SERVICE_READS.has(name)).toBe(false);
    }
  });
});
