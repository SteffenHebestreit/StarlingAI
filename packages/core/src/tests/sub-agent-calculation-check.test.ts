import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnUserWords } from "../agent/delegation-user-words.js";
import type { ToolResult } from "../tools/registry.js";

const completeMock = vi.fn();

const judgeMock = vi.hoisted(() => vi.fn(async () => true as boolean | undefined));
const service = vi.hoisted(() => ({ connected: true }));
/** The routing tier, which writes the function for figures beside a run's result; none by default. */
const routing = vi.hoisted(() => ({ code: undefined as string | undefined, asked: [] as string[] }));
vi.mock("../providers/index.js", async (importActual) => {
  const actual = await importActual<typeof import("../providers/index.js")>();
  return {
    ...actual,
    getChatProviderForTier: (...args: Parameters<typeof actual.getChatProviderForTier>) => (args[0] === "routing" && routing.code !== undefined
      ? { complete: async (messages: Array<{ content: string }>) => (routing.asked.push(messages[1]!.content), { content: routing.code, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" }) }
      : actual.getChatProviderForTier(...args)),
  };
});
vi.mock("../agent/calculation-guard.js", async (importActual) => ({
  ...(await importActual<typeof import("../agent/calculation-guard.js")>()),
  judgeCalculatedDraft: judgeMock,
  calculationServiceConnected: () => service.connected,
}));

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal) {
      return completeMock(messages, tools, signal);
    }
  },
}));

/**
 * orchestration.calculationGuard in the sub-agent loop: a specialist that holds the calculation
 * service and answers with a figure it worked out itself is sent back to it once.
 */
type Message = { role: string; content?: string | null };

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const TOOL = "mcp__calc__run_calculation";
const call = (id: string, name: string, args: Record<string, unknown>) =>
  ({ content: "", tool_calls: [{ id, name, arguments: args }], usage, finishReason: "tool_calls" });
const answer = (content: string) => ({ content, tool_calls: [], usage, finishReason: "stop" });
const TASK = "Wie lange brauchen 750 Liter Wasser mit 9 kW und 90 % Wirkungsgrad von 15 auf 60 Grad?";
const RUN = call("c1", TOOL, { code: "def calculate(kg, kw):\n    return {'hours': 4.843}", inputs: { kg: 750, kw: 9, heat_capacity: 4186 } });
const RAN: ToolResult = { success: true, output: "result: {\"hours\": 4.843}\ncheck: passed", metadata: { programOutputChars: 40 } };
const HEAD = "Das dauert etwa 4,36 Stunden, also rund 262 Minuten, wenn man die 90 % berücksichtigt.";
const DONE = "Das dauert 4,843 Stunden. Angenommen: 4186 J je Kilogramm und Grad.";

describe("the calculation check on a specialist's final answer", () => {
  let tempDir = "";

  const writeConfig = (guard: boolean, framed: boolean) => {
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
      workspacePath: tempDir,
      orchestration: { calculationGuard: guard },
      guardrails: { untrustedContentFrame: framed },
      subAgents: {
        calculator: { description: "Works out numbers.", systemPrompt: "Calculate.", tools: [TOOL], maxIterations: 6 },
        analyst: { description: "Interprets evidence.", systemPrompt: "Interpret.", tools: [TOOL, "web_fetch"], maxIterations: 6 },
        writer: { description: "Writes text.", systemPrompt: "Write.", tools: ["web_fetch"], maxIterations: 6 },
        lead: { description: "Coordinates specialists.", systemPrompt: "Coordinate.", tools: [TOOL, "delegate_to_agent"], maxIterations: 6 },
        brief: { description: "Works out numbers, briefly.", systemPrompt: "Calculate.", tools: [TOOL], maxIterations: 2 },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
  };

  const useGuard = async (guard: boolean, framed = false) => {
    writeConfig(guard, framed);
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-calculation-check-"));
    judgeMock.mockResolvedValue(true);
    await useGuard(true);
  });

  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    completeMock.mockReset();
    judgeMock.mockReset();
    routing.code = undefined;
    routing.asked.length = 0;
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  /** What the last run logged of the calculation check. */
  let rows: Array<Record<string, unknown>> = [];
  const run = async (agentName: string, replies: unknown[], opts: { service?: boolean; result?: ToolResult; results?: (args: Record<string, unknown>) => ToolResult; delegated?: ToolResult; context?: string; turnUserWords?: TurnUserWords } = {}) => {
    const { registerTool } = await import("../tools/registry.js");
    const fake = (name: string, result: ToolResult | ((args: Record<string, unknown>) => ToolResult)) => registerTool({ name, description: `Fake ${name}.`, parameters: { type: "object", properties: {} }, execute: async (args) => (typeof result === "function" ? result(args) : result) });
    fake("web_fetch", { success: true, output: "Eine Seite ohne Zahlen." });
    fake(TOOL, opts.results ?? opts.result ?? RAN);
    const { getTool } = await import("../tools/registry.js");
    const delegate = getTool("delegate_to_agent");
    if (opts.delegated) fake("delegate_to_agent", opts.delegated);
    service.connected = opts.service !== false;
    let made = 0;
    completeMock.mockImplementation(async () => replies[Math.min(made++, replies.length - 1)]);
    rows = [];
    const { subscribeToAudit } = await import("../audit/logger.js");
    const unsubscribe = subscribeToAudit((event) => { if (event.type === "guardrail_flagged") rows.push(event.data as Record<string, unknown>); });
    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({ agentName, task: TASK, ...(opts.context ? { context: opts.context } : {}), ...(opts.turnUserWords ? { turnUserWords: opts.turnUserWords } : {}), parentSessionId: `parent-${agentName}`, workspacePath: tempDir, approvalCallback: async () => true });
    unsubscribe();
    if (opts.delegated && delegate) registerTool(delegate);
    return { output: result.output, nudged: rows.filter((row) => row["type"] === "sub_agent_calculated_in_head").length, calls: completeMock.mock.calls.length };
  };
  const nudge = async () => (await import("../agent/calculation-guard.js")).CALCULATION_NUDGE;
  const lastUser = (n: number) => [...(completeMock.mock.calls[n]![0] as Message[])].reverse().find((message) => message.role === "user")?.content ?? "";

  it("the calculator answers without a run: sent back, unjudged, and answers from the run", async () => {
    const result = await run("calculator", [answer(HEAD), RUN, answer(DONE)]);
    expect(result).toEqual({ output: DONE, nudged: 1, calls: 3 });
    expect(String(lastUser(1))).toContain(await nudge());
    expect(judgeMock).not.toHaveBeenCalled();
  }, 90_000);

  it("figures the run returned, and the constants it was given, are accounted for", async () => {
    expect(await run("calculator", [RUN, answer(DONE)])).toEqual({ output: DONE, nudged: 0, calls: 2 });
  }, 90_000);

  it("a figure beside the run's result is not: sent back", async () => {
    const result = await run("calculator", [RUN, answer(`${DONE} Das kostet 11,77 Euro.`), answer(DONE)]);
    expect(result).toEqual({ output: DONE, nudged: 1, calls: 3 });
  }, 90_000);

  it("a figure beside the run's result that one function works out stays, and for a wrong one the calculator is sent back", async () => {
    routing.code = "def calculate():\n    return {'F1': 4.843 * 60}";
    const known: ToolResult = { ...RAN };
    const ran: ToolResult = { ...RAN, output: "result: {\"F1\": 290.58}\ncheck: none was written" };
    const results = ({ code }: Record<string, unknown>) => (String(code).startsWith(routing.code!) ? ran : known);
    const right = `${DONE} Das sind 290,6 Minuten.`;
    expect(await run("calculator", [RUN, answer(right)], { results })).toEqual({ output: right, nudged: 0, calls: 2 });
    expect(rows).toEqual([expect.objectContaining({ type: "figures_beside_calculation", settled: true, confirmed: 1, assumed: 0 })]);
    completeMock.mockClear();
    expect(await run("calculator", [RUN, answer(`${DONE} Das sind 262,0 Minuten.`), answer(DONE)], { results })).toEqual({ output: DONE, nudged: 1, calls: 3 });
  }, 90_000);

  it("the function is written from the order, the person's words and what was returned before, and from nothing else the assistant wrote", async () => {
    routing.code = "def calculate():\n    return {'F1': 4.843 * 60}";
    const ran: ToolResult = { ...RAN, output: "result: {\"F1\": 290.58}\ncheck: none was written" };
    const results = ({ code }: Record<string, unknown>) => (String(code).startsWith(routing.code!) ? ran : RAN);
    const { shareFinding } = await import("../tools/memory.js");
    await shareFinding("parent-calculator", "heater_offer", "Der Heizstab kostet laut Angebot 389 €.");
    const context = "Assistant: Mit 6 kW waren es 7,264 Stunden.";
    const right = `${DONE} Das sind 290,6 Minuten.`;
    const turnUserWords = {
      opening: "Mein Speicher ist auf 18 Grad.",
      midTurn: ['(asked "Mit 9 kW kostet das 11,77 €. Soll ich mit Nachtstrom rechnen?") Ja, 21,5 Cent', "Der Strom kostet 28 Cent."],
      given: () => ({ earlier: "User: Und mit 12 kW?\n\nReturned by calculator: 3,632 Stunden", documents: "[DOCUMENT CONTEXT]\nHeizstab 9 kW" }),
    };
    expect(await run("calculator", [RUN, answer(right)], { results, context, turnUserWords })).toEqual({ output: right, nudged: 0, calls: 2 });
    expect(routing.asked).toHaveLength(2);
    for (const asked of routing.asked) {
      expect(asked.startsWith(`The conversation before the question:\nUser: Und mit 12 kW?\n\nReturned by calculator: 3,632 Stunden\n\nFrom the documents the person gave:\n[DOCUMENT CONTEXT]\nHeizstab 9 kW\n\nQuestion:\n${TASK}\n\nMein Speicher ist auf 18 Grad.\n\nDer Strom kostet 28 Cent.\n\n`)).toBe(true);
      expect(asked).not.toMatch(/7,264|389 €|11,77/);
    }

    // Words the order repeats stand there once.
    routing.asked.length = 0;
    completeMock.mockClear();
    expect(await run("calculator", [RUN, answer(right)], { results, turnUserWords: { opening: TASK, midTurn: [] } })).toEqual({ output: right, nudged: 0, calls: 2 });
    expect(routing.asked[1]!.startsWith(`Question:\n${TASK}\n\nWhat the calculation returned:`)).toBe(true);
  }, 90_000);

  it.each([false, true])("nor from a value a failed check refuted (results in a frame: %s)", async (framed) => {
    await useGuard(true, framed);
    routing.code = "def calculate():\n    return {'F1': 4.843 * 60}";
    const ran: ToolResult = { ...RAN, output: "result: {\"F1\": 290.58}\ncheck: none was written" };
    const refuted: ToolResult = { success: false, output: "", error: "No result. The check failed. calculate() had returned: {\"hours\": 4.359}", metadata: { programOutputChars: 0 } };
    const results = ({ code }: Record<string, unknown>) => (String(code).startsWith(routing.code!) ? ran : String(code).includes("4.843") ? RAN : refuted);
    const wrong = call("c0", TOOL, { code: "def calculate(kg, kw):\n    return {'hours': 0}", inputs: { kg: 750, kw: 9 } });
    const right = `${DONE} Das sind 290,6 Minuten.`;
    expect(await run("calculator", [wrong, RUN, answer(right)], { results })).toEqual({ output: right, nudged: 0, calls: 3 });
    expect(routing.asked[1]).toContain("4.843");
    expect(routing.asked[1]).not.toContain("4.359");
  }, 90_000);

  it("without a run of its own the calculator is sent back, not helped", async () => {
    routing.code = "def calculate():\n    return {'F1': 4.843 * 60}";
    expect((await run("calculator", [answer(HEAD), RUN, answer(DONE)])).nudged).toBe(1);
  }, 90_000);

  it("another holder is judged first, and only a worked-out figure sends it back", async () => {
    expect(await run("analyst", [answer(HEAD), RUN, answer(DONE)])).toEqual({ output: DONE, nudged: 1, calls: 3 });
    expect(judgeMock).toHaveBeenCalledTimes(1);
  }, 90_000);

  it.each([["recalled figures", false], ["no verdict", undefined]])("another holder with %s: the answer stands", async (_what, verdict) => {
    judgeMock.mockResolvedValue(verdict);
    expect(await run("analyst", [answer(HEAD)])).toEqual({ output: HEAD, nudged: 0, calls: 1 });
  }, 90_000);

  it("once a run", async () => {
    const again = `${HEAD} Genauer: 4,41 Stunden.`;
    expect(await run("calculator", [answer(HEAD), answer(again)])).toEqual({ output: again, nudged: 1, calls: 2 });
  }, 90_000);

  it("a run that ends without a real answer after it returns the first one", async () => {
    const result = await run("calculator", [answer(HEAD), answer("")]);
    expect(result.nudged).toBe(1);
    expect(result.output).toBe(HEAD);
  }, 90_000);

  it.each([
    ["an agent without the service", "writer", {}],
    ["the service not connected", "calculator", { service: false }],
    ["no room for a run and an answer", "brief", {}],
  ])("%s: the answer stands", async (_what, agentName, opts) => {
    expect(await run(agentName, [answer(HEAD)], opts)).toEqual({ output: HEAD, nudged: 0, calls: 1 });
  }, 90_000);

  it("the guard off: the answer stands", async () => {
    await useGuard(false);
    expect(await run("calculator", [answer(HEAD)])).toEqual({ output: HEAD, nudged: 0, calls: 1 });
  }, 90_000);

  it("a researcher whose only calculation failed keeps the dates and roundings of its answer", async () => {
    const failed: ToolResult = { success: false, output: "", error: "No result. NameError", metadata: { programOutputChars: 0 } };
    judgeMock.mockResolvedValue(false);
    const text = "Am 14.11.2026 kostete es rund 1.307 €; 30 Minuten bei 180 °C.";
    expect(await run("analyst", [RUN, answer(text)], { result: failed })).toEqual({ output: text, nudged: 0, calls: 2 });
  }, 90_000);

  it("the value a failed check names backs no answer", async () => {
    const refuted: ToolResult = { success: false, output: "", error: "No result. The check failed. calculate() had returned: {\"rest\": 214961.33}", metadata: { programOutputChars: 0 } };
    const text = "Die Restschuld beträgt 214.961,33 €.";
    expect((await run("calculator", [RUN, answer(text)], { result: refuted })).output).toContain("[not observed]");
    // Another holder is asked about it like about any figure it made up.
    expect((await run("analyst", [RUN, answer(text), answer(DONE)], { result: refuted })).nudged).toBe(1);
  }, 90_000);

  describe("a figure the service held back, since the program's check() does not cover it", () => {
    const NOTE = "left out: cost_eur. check() also passes with a wrong value there. If the answer needs it, let check() reach it another way too, from the given values, and run it again; do not state it otherwise.";

    it("is not the run's because a comment or check() names it", async () => {
      const code = "def calculate(kg, kw):\n    water = 4186\n    return {'hours': 4.843, 'cost_eur': kg / kw}  # about 13.34\n\ndef check(\n    result, kg, kw,\n):\n    assert 13.34 > 13";
      const program = call("c1", TOOL, { code, inputs: { kg: 750, kw: 9 } });
      const text = "Das dauert 4,843 Stunden und kostet 13,34 €. Angenommen: 4186 J je Kilogramm und Grad.";
      expect(await run("calculator", [program, answer(text), answer(DONE)], { result: { ...RAN, output: `${RAN.output}\n${NOTE}` } })).toEqual({ output: DONE, nudged: 1, calls: 3 });
    }, 90_000);

    it("is named to that run only, and not in the finding shared from it", async () => {
      const figures = JSON.stringify(Object.fromEntries(["heat_kwh", "grid_kwh", "hours", "minutes", "useful_kw", "litres_per_hour", "kelvin", "mass_kg", "heat_joule"].map((name, at) => [name, 39.24375 + at])));
      await run("calculator", [RUN, answer(DONE)], { result: { ...RAN, output: `result: ${figures}\ncheck: passed\n${NOTE}` } });
      expect(JSON.stringify(completeMock.mock.calls[1]![0])).toContain("left out: cost_eur");
      const shared = JSON.stringify(await (await import("../swarm/memory.js")).readAllFacts("parent-calculator"));
      expect(shared).toContain("39.24375");
      expect(shared).not.toContain("left out");
    }, 90_000);
  });

  it("a result written with its cents, as a German date or rounded is the run's", async () => {
    const ran: ToolResult = { success: true, output: "result: {\"vat_eur\": 925.3, \"end\": \"2027-03-22\", \"hours\": 4.843}", metadata: { programOutputChars: 60 } };
    const text = "Das sind 925,30 €, fällig am 22.03.2027, nach rund 4,8 Stunden.";
    expect(await run("calculator", [RUN, answer(text)], { result: ran })).toEqual({ output: text, nudged: 0, calls: 2 });
  }, 90_000);

  it("such a result with a figure masked keeps the forms of what the run was given", async () => {
    const failed: ToolResult = { success: false, output: "", error: "No result. Line 1: NameError", metadata: { programOutputChars: 0 } };
    const { output } = await run("calculator", [RUN, answer("Für 750,00 Liter und 0,9 Wirkungsgrad: 4,36 Stunden.")], { result: failed });
    expect(output).toContain("Für 750,00 Liter");
    expect(output).toContain("[not observed] Stunden");
  }, 90_000);

  describe("a coordinator that has the calculator work", () => {
    const DELEGATE = call("d1", "delegate_to_agent", { agentName: "calculator", task: "Heizzeit" });
    const delegated = (output: string, specialistExecutions: Record<string, number>): ToolResult =>
      ({ success: true, output, metadata: { agentName: "calculator", attemptedAgents: ["calculator"], delegationSucceeded: true, specialistExecutions } });

    it("is not masked for runs of the calculator that failed", async () => {
      judgeMock.mockResolvedValue(false);
      const text = "Die Heizzeit ließ sich nicht berechnen. Üblich sind 35 bis 45 Grad im Vorlauf.";
      const result = await run("lead", [DELEGATE, answer(text)], { delegated: delegated("[calculator]: The calculation failed.", { attempted: 3, failed: 3, succeededWithOutput: 0 }) });
      expect(result).toEqual({ output: text, nudged: 0, calls: 2 });
    }, 90_000);

    it("is not sent back for rounding what the calculator returned", async () => {
      const text = "Das dauert rund 4,8 Stunden, also etwa 290 Minuten.";
      const result = await run("lead", [DELEGATE, answer(text)], { delegated: delegated("[calculator]: 4.843 Stunden, 290,58 Minuten.", { attempted: 1, failed: 0, succeededWithOutput: 1 }) });
      expect(result).toEqual({ output: text, nudged: 0, calls: 2 });
      expect(judgeMock).not.toHaveBeenCalled();
    }, 90_000);
  });

  it("a run whose code never completed is masked, not sent back", async () => {
    const failed: ToolResult = { success: false, output: "", error: "No result. Line 1: NameError", metadata: { programOutputChars: 0 } };
    const result = await run("calculator", [RUN, answer(HEAD)], { result: failed });
    expect(result.nudged).toBe(0);
    expect(result.output).toContain("[not observed]");
  }, 90_000);
});
