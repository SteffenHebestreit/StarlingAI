import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutcomeEntry } from "../agent/outcomes.js";
import type { ToolResult } from "../tools/registry.js";
import { PRODUCT } from "../product/index.js";

/**
 * A computer that is switched off is not the agent's failure (measured 2026-12-28: after three
 * requests for one, computer_use_agent was left out of every search and never came back). These are
 * real in-process sub-agent runs against a stubbed model and stubbed tools.
 */

const completeMock = vi.fn();

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal) {
      return completeMock(messages, tools, signal);
    }
  },
}));

const AGENT = "desk_probe";
const USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const OFF: ToolResult = { success: false, output: "", error: "RDP host 192.0.2.44:3389 is not reachable (TCP connect timed out after 8s)", metadata: { machine: "office-pc", unreachable: true } };
const NO_SESSION: ToolResult = { success: false, output: "", error: "No active computer session" };
const NO_BROWSER: ToolResult = { success: false, output: "", error: "getaddrinfo ENOTFOUND browser-vnc" };
const NO_LOGIN: ToolResult = { success: false, output: "", error: "Permission denied (publickey).", metadata: { machine: "office-pc", unreachable: false } };
const DONE: ToolResult = { success: true, output: "Computer session started.", metadata: { machine: "office-pc" } };
const OTHER: ToolResult = { success: true, output: "Computer session started.", metadata: { machine: "desktop" } };

/** A command that ended badly on a machine that answered. */
const printed = (text: string): ToolResult => ({ success: false, output: text, error: `The command ended with exit code 1 on 'office-pc'.\n${text}`, metadata: { machine: "office-pc", unreachable: false, exitCode: 1 } });

let dir = "";
/** What the last run says went wrong. */
let failures: unknown[] | undefined;
/** What the stubbed tools answer, in call order. */
let results: ToolResult[] = [];

/** One run of the probe: it makes the calls in order, one a step, then reports how it went. */
async function run(calls: Array<[tool: string, result: ToolResult]>, status: "failure" | "partial" | "success" = "failure"): Promise<OutcomeEntry> {
  const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
  results = calls.map(([, result]) => result);
  let step = 0;
  completeMock.mockImplementation(() => {
    const call = calls[step++];
    return call
      ? { content: null, tool_calls: [{ id: `call-${step}`, name: call[0], arguments: { n: step } }], usage: USAGE, finishReason: "tool_calls" }
      : { content: `<final_answer status="${status}">This is what the probe has to report about the desk.</final_answer>`, tool_calls: [], usage: USAGE, finishReason: "stop" };
  });
  ({ toolFailures: failures } = await runSubAgentWithStats({ agentName: AGENT, task: "Open the editor on the office computer.", parentSessionId: `parent-${Math.random().toString(36).slice(2)}`, workspacePath: dir, approvalCallback: async () => true }));
  expect(results, "every call ran").toHaveLength(0);
  const file = join(dir, PRODUCT.stateDirName, "agent_outcomes.ndjson");
  const entries = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as OutcomeEntry) : [];
  return entries.at(-1)!;
}

const TOOLS = ["computer_session_start", "computer_snapshot", "browser_navigate"];

async function deploy(): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "unreachable-machine-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    subAgents: {
      [AGENT]: {
        description: "Works on the office computer.", systemPrompt: "You are a probe.", maxIterations: 6, turnTimeoutMs: 60_000,
        tools: TOOLS,
      },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  // The runtime loads the real browser tools while a run starts: before the stubs, not over them.
  await import("../tools/multimodal.js");
  const { registerTool } = await import("../tools/registry.js");
  for (const name of TOOLS) {
    registerTool({ name, description: "Stub.", parameters: { type: "object", properties: { n: { type: "number" } } }, execute: async () => results.shift()! });
  }
}

describe("a run that could not reach its machine", () => {
  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    completeMock.mockReset();
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is recorded as that, and leaves the agent on offer as before however often it happens", async () => {
    await deploy();
    const { resolveAgentRouting } = await import("../tools/agent-routing.js");
    const search = async () => {
      const { results: found, trippedAgents } = await resolveAgentRouting("open the editor on the office computer", { minConfidence: "low" });
      return { trippedAgents, score: found.find((candidate) => candidate.name === AGENT)?.score };
    };
    const before = await search();
    expect(before.score).toBeGreaterThan(0);
    for (let i = 0; i < 4; i += 1) {
      expect(await run([["computer_session_start", OFF]])).toMatchObject({ outcome: "failure", unreachable: true });
    }
    expect(await search()).toEqual({ ...before, trippedAgents: [] });
  });

  it("stays that when what followed failed for want of the machine or was other work, and when it is reported as partial", async () => {
    await deploy();
    expect(await run([["computer_session_start", OFF], ["browser_navigate", { success: true, output: "Page loaded." }]])).toMatchObject({ outcome: "failure", unreachable: true });
    expect(await run([["computer_session_start", OFF], ["computer_snapshot", NO_SESSION]])).toMatchObject({ outcome: "failure", unreachable: true });
    expect(await run([["computer_session_start", OFF]], "partial")).toMatchObject({ outcome: "partial", unreachable: true });
  });

  it("is the agent's own failure once a later attempt got through, or when no machine was out of reach", async () => {
    await deploy();
    const gotThrough = await run([["computer_session_start", OFF], ["computer_session_start", DONE], ["computer_snapshot", NO_SESSION]]);
    expect(gotThrough).toMatchObject({ outcome: "failure" });
    expect(gotThrough).not.toHaveProperty("unreachable");
    expect(await run([["computer_session_start", OFF], ["computer_session_start", NO_LOGIN]]), "it answered, and refused").not.toHaveProperty("unreachable");
    expect(await run([["computer_snapshot", NO_SESSION]])).not.toHaveProperty("unreachable");
  });

  it("stays that when the run went on to another machine", async () => {
    await deploy();
    expect(await run([["computer_session_start", OFF], ["computer_session_start", OTHER], ["computer_snapshot", NO_SESSION]])).toMatchObject({ outcome: "failure", unreachable: true });
  });

  it("goes by the tool where no machine is named, and a failure that says nothing of it changes nothing", async () => {
    await deploy();
    const gone: ToolResult = { success: false, output: "", error: "Playwright MCP server is not connected", metadata: { unreachable: true } };
    expect(await run([["browser_navigate", gone], ["browser_navigate", { success: false, output: "", error: "No url given" }]])).toMatchObject({ outcome: "failure", unreachable: true });
    expect(await run([["browser_navigate", gone], ["browser_navigate", { success: true, output: "Page loaded." }]])).not.toHaveProperty("unreachable");
  });

  it("is not one whose machine answered, whatever a program there printed about a connection or an approval", async () => {
    await deploy();
    const noDatabase = printed("Error: connect ECONNREFUSED 127.0.0.1:5432");
    // Every call still runs (run): the machine is not taken for gone.
    expect(await run([["computer_snapshot", noDatabase], ["computer_snapshot", noDatabase], ["computer_snapshot", noDatabase]])).not.toHaveProperty("unreachable");
    const gone: ToolResult = { success: false, output: "", error: "getaddrinfo ENOTFOUND computer-remote" };
    await run([["computer_snapshot", gone], ["computer_snapshot", noDatabase], ["computer_snapshot", gone], ["computer_snapshot", DONE]]);

    const waits = printed("deploy #41: approval timed out, asking again");
    await run([["computer_snapshot", waits], ["computer_snapshot", waits]]);
    // Its command failed: whoever sent it is told so, which a refused approval is not.
    expect(failures).toEqual([expect.objectContaining({ tool: "computer_snapshot" }), expect.objectContaining({ tool: "computer_snapshot" })]);
  });

  it("is a success when the run made one of it", async () => {
    await deploy();
    expect(await run([["computer_session_start", OFF]], "success")).not.toHaveProperty("unreachable");
  });

  it("counts a browser service that is down in the same way, until the service answers", async () => {
    await deploy();
    expect(await run([["browser_navigate", NO_BROWSER]])).toMatchObject({ outcome: "failure", unreachable: true });
    expect(await run([["browser_navigate", NO_BROWSER], ["browser_navigate", { success: true, output: "Page loaded." }]])).not.toHaveProperty("unreachable");
  });
});
