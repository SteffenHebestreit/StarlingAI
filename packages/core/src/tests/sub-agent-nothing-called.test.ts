import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A RUN THAT ANSWERS WITHOUT HAVING CALLED ANYTHING.
 *
 * On a real Ubuntu (2026-12-31) the person said yes to a restart, and the agent for linked computers answered that
 * computer_restart "is not available in this session". It held it, and had tried nothing. Of 1,340 recorded runs of that
 * agent ten ended without a single call, and what they said was untrue each time. So such a run is asked once, and its answer
 * goes out as it wrote it when it needs no call.
 */
const complete = vi.fn();
const audited: Array<Record<string, unknown>> = [];

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async completeViaStream(messages: unknown) { return complete(messages); }
    async complete(messages: unknown) { return complete(messages); }
  },
}));
vi.mock("../audit/logger.js", async (importActual) => ({
  ...(await importActual<typeof import("../audit/logger.js")>()),
  logAudit: (event: string, payload: Record<string, unknown>) => { if (payload["verdict"] === "nothing_called") audited.push({ event, ...payload }); },
}));

const usage = { promptTokens: 7000, completionTokens: 30, totalTokens: 7030, estimated: true };
const text = (content: string) => ({ content, reasoning: "", tool_calls: [], usage, finishReason: "stop" });
const call = (name: string, args: Record<string, unknown> = {}) => ({ content: null, reasoning: "", tool_calls: [{ id: `call_${name}`, name, arguments: args }], usage, finishReason: "tool_calls" });

const RESTART = call("computer_restart", { computer: "werkstatt" });
const NOT_THERE = "The restart was not begun, because the tool \u201ecomputer_restart\u201d is not available in this session.";
const TASK = "Restart the computer of the user.";
const TOOLS = ["computer_list_nodes", "computer_run_command", "computer_restart"];

/** One run of an agent whose model answers `sequence`; the last answer again when it is asked for more. `linked`: a computer of the person's. */
async function run(sequence: unknown[], { task = TASK, tools = TOOLS, linked, deliverable, maxIterations = 6 }: { task?: string; tools?: string[]; linked?: string; deliverable?: "file"; maxIterations?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starlingai-nothing-called-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    computerUse: { enabled: true },
    subAgents: { helper: { description: "Works on computers.", systemPrompt: "Work the task.", tools, maxIterations, turnTimeoutMs: 600_000 } },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  complete.mockReset();
  audited.length = 0;
  let at = 0;
  complete.mockImplementation(async () => sequence[Math.min(at++, sequence.length - 1)]);
  await import("../tools/computer-use.js");
  await import("../tools/filesystem.js");
  const { getTool, registerTool } = await import("../tools/registry.js");
  const ran: string[] = [];
  for (const name of tools) {
    const { description, parameters } = getTool(name)!;
    registerTool({ name, description, parameters, execute: async () => { ran.push(name); return { success: true, output: "It went through." }; } });
  }
  if (linked) {
    const { issueLinkCode, redeemLinkCode } = await import("../agent/linked-computers/store.js");
    redeemLinkCode({ code: (issueLinkCode({}) as { code: string }).code, name: linked, platform: "linux" });
  }
  const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
  const { output } = await runSubAgentWithStats({
    agentName: "helper", task, parentSessionId: `nothing-called-${Math.random().toString(36).slice(2)}`, workspacePath: dir,
    ...(deliverable ? { deliverable } : {}), approvalCallback: async () => true,
  });
  rmSync(dir, { recursive: true, force: true });
  /** What the model was told last before its answer number `n`. */
  const told = (n: number) => String((complete.mock.calls[n]![0] as Array<{ role: string; content: unknown }>).filter((m) => m.role === "user").at(-1)!.content);
  return { output: String(output).trim(), calls: complete.mock.calls.length, ran, told };
}

describe("a run that called nothing", () => {
  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
  });

  it("is asked where its answer speaks of a tool it holds, and does what it was sent for", async () => {
    const { output, calls, ran, told } = await run([text(NOT_THERE), RESTART, text("It restarts now.")]);
    expect(told(1)).toMatch(/^YOU HAVE CALLED NO TOOL IN THIS RUN[^]*must be the tool call that begins it[^]*can be called now, computer_restart too\.\nOnly if [^]*reply with just KEEP/);
    expect([calls, ran, output]).toEqual([3, ["computer_restart"], "It restarts now."]);
    expect(audited).toEqual([expect.objectContaining({ event: "progress_verifier_intervened", action: "corrected", agentName: "helper" })]);
  });

  it("is asked as well where it names no tool and the task is about a computer the person linked", async () => {
    const opened = [text("The page with the updates is open now."), call("computer_run_command", { computer: "werkstatt", command: "uptime" }), text("Up for two days.")];
    const there = await run(opened, { task: "Look how long werkstatt has been running.", linked: "werkstatt" });
    expect(there.told(1)).toMatch(/All your tools are there and can be called now\.\nOnly if /);
    expect([there.ran, there.output]).toEqual([["computer_run_command"], "Up for two days."]);

    // Another computer, or an agent that cannot work on one.
    expect((await run(opened, { task: "Look how long the server has been running.", linked: "werkstatt" })).calls).toBe(1);
    expect((await run(opened, { task: "Look how long werkstatt has been running.", linked: "werkstatt", tools: ["read_file"] })).calls).toBe(1);
  });

  it.each([
    ["keeps its answer", "KEEP", NOT_THERE],
    ["says nothing", "", NOT_THERE],
    ["says it once more in other words", "I hold no such tool.", "I hold no such tool."],
  ])("is asked once only, and that is its answer when it %s", async (_, reply, answer) => {
    const { output, calls, ran } = await run([text(NOT_THERE), text(reply), RESTART]);
    expect([calls, ran, output]).toEqual([2, [], answer]);
  });

  it("does not come back to what it could not do once it has done something", async () => {
    const { output, ran } = await run([text(NOT_THERE), RESTART, text(""), text("It restarts now.")]);
    expect([ran, output]).toEqual([["computer_restart"], "It restarts now."]);
    // Nor where it runs out of passes behind it.
    const cut = await run([text(NOT_THERE), RESTART], { maxIterations: 3 });
    expect(cut.ran).toEqual(["computer_restart"]);
    expect(cut.output).toContain("It went through.");
    expect(cut.output).not.toContain("not available");
  });

  it("is not asked in its last pass", async () => {
    expect((await run([text(NOT_THERE), RESTART], { maxIterations: 1 })).calls).toBe(1);
  });

  // A train's departure on werkstatt: told to begin all the same, the real model ran 18 commands there.
  it("hands a task back for facts it cannot reach", async () => {
    const back = '<final_answer status="failure">The task needs the departure of the next train.</final_answer>';
    expect(await run([text(back), RESTART], { task: "Write the next departure into zug.txt on werkstatt.", linked: "werkstatt" })).toMatchObject({ calls: 1, output: back });
  });

  it("is left alone where it speaks of no tool, or has called one", async () => {
    expect((await run([text("A restart takes about a minute."), RESTART])).calls).toBe(1);
    // Not a name of its own, nor a part of one, nor one that is a word.
    expect((await run([text("Use computer_restarting or computer_click there."), RESTART])).calls).toBe(1);
    const { toolsNamedIn } = await import("../agent/answer-question.js");
    expect(toolsNamedIn("Read `mail_read`, then calculate it.", ["calculate", "mail_read", "mail"])).toEqual(["mail_read"]);
    expect((await run([RESTART, text("computer_restart has begun it."), RESTART])).calls).toBe(2);
  });

  it("is asked for the file alone where one was declared", async () => {
    const { calls, told } = await run([text("I would call write_file now."), text("I cannot call write_file here.")], { tools: ["write_file"], deliverable: "file" });
    expect(calls).toBe(2);
    expect(told(1)).toContain("YOUR TASK ASKS FOR A FILE");
    expect(audited).toEqual([]);
  });
});
