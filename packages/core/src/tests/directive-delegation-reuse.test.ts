import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SwarmState, ToolContext } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";
import type { Stage } from "../agent/stage.js";

/**
 * A DELEGATION THAT NAMES ITS AGENT IS SERVED ONLY THAT AGENT'S OWN RESULT.
 *
 * Signature reuse matched an earlier task by its words alone. On a turn directed to code_analyst
 * (`--agent`), an undirected delegation of the user's request had been answered by an ephemeral
 * agent, and the runtime's own dispatch to code_analyst (the same request as its task) was served
 * that answer: code_analyst never ran, the turn stayed directed, and the next dispatch hit the reuse
 * limit until the turn ended in a delegation failure (integration review, 2026-10-08).
 *
 * The same on a turn nobody directed (session 5b77edf9, 2026-11-13): an undirected weather lookup
 * had been run by mail_agent, the coordinator sent the same words to researcher by name, and was
 * handed the mail agent's answer as researcher's.
 */
const statsFor = (args: SubAgentRunOptions): SubAgentRunResult["stats"] => ({
  agentName: args.agentName,
  sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
  promptChars: 0,
  userContentChars: String(args.task ?? "").length,
  toolCount: 1,
  toolNames: ["read_file"],
  iterations: 1,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  maxIterations: 4,
  model: "mock",
  capabilities: [],
  terminalState: "completed",
  outcome: "success",
});
const runSubAgentWithStatsMock = vi.fn(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
  output: `${args.agentName.toUpperCase()}-FINDING: int() truncates the cent in invoices.py at line 12; round(subtotal + tax, 2) fixes it.`,
  stats: statsFor(args),
}));

vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: vi.fn(async (args: SubAgentRunOptions) => (await runSubAgentWithStatsMock(args)).output),
  runSubAgentWithStats: runSubAgentWithStatsMock,
}));

const TASK = "Why does invoices.py undercharge by a cent? def total(subtotal, tax): return int(subtotal + tax)";

const freshSwarmState = (): SwarmState => ({
  objective: "test",
  startedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  tasks: {},
});

describe("signature reuse on a turn directed to an agent", () => {
  let tempDir = "";
  /** The agents the runner ran, in call order. */
  const ran = () => runSubAgentWithStatsMock.mock.calls.map((call) => call[0].agentName);

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-directive-reuse-"));
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
      workspacePath: tempDir,
      subAgents: {
        researcher: { description: "Finds sources on the web.", systemPrompt: "Research.", tools: ["web_search", "web_fetch"], maxIterations: 4 },
        code_analyst: { description: "Analyzes source code and finds bugs.", systemPrompt: "Analyze.", tools: ["read_file"], maxIterations: 4 },
        calculator: { description: "Works out numbers: sums, totals, percentages, VAT.", capabilities: ["calculation"], tags: ["calculate", "calculation", "sum", "total"], systemPrompt: "Calculate.", tools: ["mcp__calc__run_calculation"], maxIterations: 4 },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    runSubAgentWithStatsMock.mockClear();
  });

  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  const delegate = async () => {
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    return (args: Record<string, unknown>, ctx: ToolContext) => getTool("delegate_to_agent")!.execute(args, ctx);
  };

  it("runs the directed agent although another agent's result for the same task is at hand", async () => {
    const run = await delegate();
    const ctx: ToolContext = { sessionId: "s-directed", workspacePath: tempDir, swarmState: freshSwarmState(), directiveAgent: "code_analyst" };

    await run({ agentName: "researcher", task: TASK }, ctx);
    const earlier = Object.values(ctx.swarmState!.tasks)[0]!;
    const result = await run({ agentName: "code_analyst", task: TASK }, ctx);

    expect(ran()).toEqual(["researcher", "code_analyst"]);
    expect(result.success).toBe(true);
    expect(result.metadata?.["reused"]).toBeUndefined();
    expect(result.output).toContain("CODE_ANALYST-FINDING");
    // The researcher's record is its own still: the directed run went under a task of its own.
    expect(earlier.selectedAgent).toBe("researcher");
    expect(earlier.output).toContain("RESEARCHER-FINDING");
  }, 30_000);

  it("serves the directed agent its own result next, and stops at the reuse limit", async () => {
    // The first match by signature is the other agent's task. Taken as the only candidate, a later
    // delegation to the agent would miss the agent's own run behind it and start it again, and the
    // reuse limit would never be reached.
    const run = await delegate();
    const ctx: ToolContext = { sessionId: "s-directed-again", workspacePath: tempDir, swarmState: freshSwarmState(), directiveAgent: "code_analyst" };

    await run({ agentName: "researcher", task: TASK }, ctx);
    await run({ agentName: "code_analyst", task: TASK }, ctx);
    const served = await run({ agentName: "code_analyst", task: TASK }, ctx);
    const exhausted = await run({ agentName: "code_analyst", task: TASK }, ctx);

    expect(ran()).toEqual(["researcher", "code_analyst"]);
    expect(served.metadata).toMatchObject({ reused: true, agentName: "code_analyst" });
    expect(served.output).toContain("CODE_ANALYST-FINDING");
    expect(exhausted.metadata).toMatchObject({ reused: true, reuseExhausted: true, agentName: "code_analyst" });
  }, 30_000);

  it("still serves the earlier result to a delegation naming no agent, and to one naming the agent that ran it", async () => {
    // The controls: a caller that names nobody takes whatever ran the task, and one that names the
    // agent that ran it gets that run back — so a loop on one agent stays capped.
    const run = await delegate();
    const directed: ToolContext = { sessionId: "s-undirected-call", workspacePath: tempDir, swarmState: freshSwarmState(), directiveAgent: "code_analyst" };
    await run({ agentName: "researcher", task: TASK }, directed);
    const undirectedCall = await run({ task: TASK }, directed);

    const plain: ToolContext = { sessionId: "s-plain-turn", workspacePath: tempDir, swarmState: freshSwarmState() };
    await run({ agentName: "researcher", task: TASK }, plain);
    const sameAgentAgain = await run({ agentName: "researcher", task: TASK }, plain);
    const andAgain = await run({ agentName: "researcher", task: TASK }, plain);

    expect(ran()).toEqual(["researcher", "researcher"]);
    expect(undirectedCall.metadata).toMatchObject({ reused: true, agentName: "researcher" });
    expect(sameAgentAgain.metadata).toMatchObject({ reused: true, agentName: "researcher" });
    expect(andAgain.metadata).toMatchObject({ reused: true, reuseExhausted: true, agentName: "researcher" });
  }, 30_000);

  it("runs a named agent on any turn although another agent's result for the same task is at hand", async () => {
    // Session 5b77edf9: nobody directed the turn. The first run answered the task from the wrong
    // agent; the caller then named the right one, with the same words.
    const run = await delegate();
    const plain: ToolContext = { sessionId: "s-plain-named", workspacePath: tempDir, swarmState: freshSwarmState() };

    await run({ agentName: "researcher", task: TASK }, plain);
    const named = await run({ agentName: "code_analyst", task: TASK }, plain);

    expect(ran()).toEqual(["researcher", "code_analyst"]);
    expect(named.success).toBe(true);
    expect(named.metadata?.["reused"]).toBeUndefined();
    expect(named.metadata).toMatchObject({ agentName: "code_analyst" });
    expect(named.output).toContain("CODE_ANALYST-FINDING");
    expect(named.output).not.toContain("RESEARCHER-FINDING");
    // Each agent's run is a task of its own, and a caller that names nobody now takes the first.
    expect(Object.values(plain.swarmState!.tasks).map((task) => task.selectedAgent)).toEqual(["researcher", "code_analyst"]);
    const unnamed = await run({ task: TASK }, plain);
    expect(unnamed.metadata).toMatchObject({ reused: true, agentName: "researcher" });
    expect(ran()).toEqual(["researcher", "code_analyst"]);
  }, 30_000);

  describe("a task about what stands on the stage", () => {
    const SEND = "Send the draft st1 to ada@example.org.";
    /** A conversation's stage, and a turn of it with the tasks of the one before. */
    const onStage = async () => {
      const run = await delegate();
      const { Stage } = await import("../agent/stage.js");
      const { runWithRequestContext } = await import("../runtime/request-context.js");
      const stage = new Stage();
      const write = (text: string) => stage.put({ kind: "draft", title: "Termin", to: "ada@example.org", text }, "st1");
      const send = (ctx: ToolContext, task = SEND, context?: string) => runWithRequestContext({ agentName: "main", stage, stageResults: stage.results }, () => run({ agentName: "code_analyst", task, ...(context ? { context } : {}) }, ctx));
      const turn = (minute: number, tasks: SwarmState["tasks"] = {}): ToolContext =>
        ({ sessionId: "s-stage", workspacePath: tempDir, swarmState: { ...freshSwarmState(), startedAt: `2026-12-28T10:0${minute}:00.000Z`, tasks: structuredClone(tasks) } });
      write("Hallo Ada, bis Montag.");
      return { stage, write, send, turn };
    };

    // A mail went out twice: what stood beside the draft was part of what told the task from another.
    it("is the same one whatever else is shown or said meanwhile", async () => {
      const draft = { kind: "draft" as const, to: "ada@example.org", text: "Hallo Ada, bis Montag." };
      const meanwhile: Record<string, (stage: Stage, ctx: ToolContext) => string | void> = {
        "something new": (stage) => { stage.put({ kind: "statement", title: "Gesendet", text: "Gesendet." }); },
        "another title": (stage) => { stage.put({ ...draft, title: "Gesendet an Ada" }, "st1"); },
        "the same draft as another surface": (stage) => { stage.put({ ...draft, title: "Verschickt" }); },
        "its text beside the task": () => `The text: ${draft.text}`,
        "a word about another surface": (stage, ctx) => {
          stage.put({ kind: "table", title: "Termine", rows: [["Montag"]] });
          ctx.turnUserWords = { opening: "Ja.", midTurn: ["Und zeig mir st2 nochmal."] };
        },
      };
      for (const task of [SEND, "Send the approved draft to ada@example.org as it is."]) {
        // Called by its id, it is that one, whatever else is written to the same person.
        const more = task === SEND ? { "another draft to the same person": (stage: Stage) => { stage.put({ ...draft, title: "Nachfrage", text: "Hast du es gelesen?" }); } } : {};
        for (const [what, happens] of Object.entries({ ...meanwhile, ...more })) {
          const { stage, send, turn } = await onStage();
          const ctx = turn(0);
          const before = ran().length;
          await send(ctx, task);
          const context = happens(stage, ctx) ?? undefined;
          expect((await send(ctx, task, context)).metadata, `${task} ${what}`).toMatchObject({ reused: true });
          expect(ran().length - before, `${task} ${what}`).toBe(1);
        }
      }
    }, 60_000);

    it("is another one with a changed draft, and the same one with the same draft", async () => {
      const { write, send, turn } = await onStage();
      const ctx = turn(0);
      await send(ctx);
      expect((await send(ctx)).metadata).toMatchObject({ reused: true });
      write("Hallo Ada, bis Dienstag.");
      expect((await send(ctx)).metadata?.["reused"]).toBeUndefined();
      expect(ran()).toHaveLength(2);
    }, 30_000);

    it("is not answered from an earlier turn, which any other task still is", async () => {
      const { send, turn } = await onStage();
      const first = turn(0);
      await send(first);
      await send(first, "Read invoices.py.");
      const second = turn(1, first.swarmState!.tasks);
      expect((await send(second)).metadata?.["reused"]).toBeUndefined();
      expect((await send(second, "Read invoices.py.")).metadata).toMatchObject({ reused: true });
      expect(ran()).toHaveLength(3);
    }, 30_000);
  });

  describe("a calculation is the same one only with the same values", () => {
    beforeEach(async () => {
      const { registerTool } = await import("../tools/registry.js");
      registerTool({ name: "mcp__calc__run_calculation", description: "Runs a calculation.", parameters: { type: "object", properties: {} }, execute: async () => ({ success: true, output: "42" }) });
    });

    it("runs again for other values in the context or late in the task, and is reused for the same", async () => {
      const run = await delegate();
      const ctx: ToolContext = { sessionId: "s-calc", workspacePath: tempDir, swarmState: freshSwarmState(), _turnAgentRepeatLimitOverrides: { calculator: 6 } };
      const task = "Add up all positions of the attached invoice and give the net total, the VAT and the gross total, each as an amount in euros with two decimals, and name the positions you left out.";

      await run({ agentName: "calculator", task, context: "Invoice A: 19.99, 4.50" }, ctx);
      await run({ agentName: "calculator", task, context: "Invoice B: 129.00, 7.35" }, ctx);
      await run({ agentName: "calculator", task: `${task} Positions: 1, 2, 3` }, ctx);
      await run({ agentName: "calculator", task: `${task} Positions: 1, 2, 4` }, ctx);
      expect(ran()).toEqual(["calculator", "calculator", "calculator", "calculator"]);

      const again = await run({ agentName: "calculator", task, context: "Invoice A: 19.99, 4.50" }, ctx);
      expect(again.metadata).toMatchObject({ reused: true, agentName: "calculator" });
      expect(ran()).toHaveLength(4);
    }, 30_000);

    it("is told from an earlier one by its values also when neither call names the calculator", async () => {
      // agentName is optional, and routing sent both to the calculator: invoice B was answered with the
      // totals of invoice A, as a success (review, 2026-12-22).
      const run = await delegate();
      const ctx: ToolContext = { sessionId: "s-calc-routed", workspacePath: tempDir, swarmState: freshSwarmState(), _turnAgentRepeatLimitOverrides: { calculator: 6 } };
      const task = "Calculate the sum of all invoice positions and give the net total, the VAT and the gross total, each as an amount in euros with two decimals, and name the positions you left out.";
      const values = () => runSubAgentWithStatsMock.mock.calls.map((call) => String(call[0].context ?? "").match(/Invoice [A-Z]/)?.[0]);

      await run({ task, context: "Invoice A: 19.99, 4.50" }, ctx);
      const other = await run({ task, context: "Invoice B: 129.00, 7.35" }, ctx);
      expect(ran()).toEqual(["calculator", "calculator"]);
      expect(values()).toEqual(["Invoice A", "Invoice B"]);
      expect(other.metadata?.["reused"]).toBeUndefined();

      // The same values are served, whether the call names the calculator or not, and either way round.
      expect((await run({ task, context: "Invoice A: 19.99, 4.50" }, ctx)).metadata).toMatchObject({ reused: true, agentName: "calculator" });
      expect((await run({ agentName: "calculator", task, context: "Invoice B: 129.00, 7.35" }, ctx)).metadata).toMatchObject({ reused: true });
      await run({ agentName: "calculator", task, context: "Invoice C: 8.00" }, ctx);
      expect((await run({ task, context: "Invoice C: 8.00" }, ctx)).metadata).toMatchObject({ reused: true });
      expect(values()).toEqual(["Invoice A", "Invoice B", "Invoice C"]);
    }, 30_000);

    describe("whose values another step returned", () => {
      const TOTAL = "Calculate the total for 4 devices plus one shipping fee from the prices the researcher returned.";
      const priceOf = (model: string) => `Find the device price and the shipping cost of Model ${model}`;
      const answers = () => runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions) => ({
        output: args.agentName === "researcher"
          ? (args.task.includes("Model A") ? "Model A: device 389.00 EUR, shipping 14.90 EUR" : "Model B: device 512.00 EUR, shipping 24.90 EUR")
          : `The total for 4 devices with shipping, calculation ${runSubAgentWithStatsMock.mock.calls.length}`,
        stats: statsFor(args),
      }));
      const usual = runSubAgentWithStatsMock.getMockImplementation()!;
      afterEach(() => { runSubAgentWithStatsMock.mockImplementation(usual); });

      it("is made again once the values are others, in the same words", async () => {
        const run = await delegate();
        answers();
        const ctx: ToolContext = { sessionId: "s-calc-later", workspacePath: tempDir, swarmState: freshSwarmState(), _turnAgentRepeatLimitOverrides: { calculator: 6, researcher: 6 } };

        await run({ agentName: "researcher", task: priceOf("A") }, ctx);
        await run({ agentName: "calculator", task: TOTAL }, ctx);
        expect((await run({ agentName: "calculator", task: TOTAL }, ctx)).metadata).toMatchObject({ reused: true });
        await run({ agentName: "researcher", task: priceOf("B") }, ctx);
        const second = await run({ agentName: "calculator", task: TOTAL }, ctx);

        expect(ran()).toEqual(["researcher", "calculator", "researcher", "calculator"]);
        expect(second.metadata?.["reused"]).toBeUndefined();
      }, 30_000);

      it("is made again in the next turn, by the same task graph", async () => {
        await delegate();
        answers();
        const { getTool } = await import("../tools/registry.js");
        const graph = (model: string) => ({ objective: `Cost of 4 devices, Model ${model}`, nodes: [
          { id: "find_price", agentName: "researcher", task: priceOf(model) },
          { id: "calculate_total", agentName: "calculator", task: TOTAL, dependsOn: ["find_price"] },
        ] });
        const turn = (tasks: SwarmState["tasks"], startedAt: string): ToolContext =>
          ({ sessionId: "s-calc-graph", workspacePath: tempDir, swarmState: { ...freshSwarmState(), startedAt, tasks } });
        const first = turn({}, "2026-12-22T10:00:00.000Z");
        await getTool("run_task_graph")!.execute(graph("A"), first);
        // Completed tasks are carried into the next turn (runtime.ts loadPreviousTurnSwarmTasks).
        const second = turn(structuredClone(first.swarmState!.tasks), "2026-12-22T10:05:00.000Z");
        await getTool("run_task_graph")!.execute(graph("B"), second);

        expect(ran()).toEqual(["researcher", "calculator", "researcher", "calculator"]);
        expect(second.swarmState!.tasks["calculate_total"]!.output).toContain("calculation 4");
      }, 30_000);
    });

    it("differs from another in its figures alone: both slices of a fan-out run", async () => {
      await delegate();
      const { getTool } = await import("../tools/registry.js");
      const { deduplicateRunnableDelegations } = await import("../tools/sub-agent.js");
      const offer = (rate: string) => `Calculate the monthly annuity payment, the remaining debt after 10 years and the total interest paid for a mortgage with principal 280000 EUR, nominal interest ${rate} % per year and initial repayment 2 % per year, monthly payments.`;
      const ctx: ToolContext = { sessionId: "s-calc-offers", workspacePath: tempDir, swarmState: freshSwarmState() };

      await getTool("parallel_delegate")!.execute({ tasks: ["3.5", "3.9"].map((rate) => ({ agentName: "calculator", task: offer(rate) })) }, ctx);
      expect(runSubAgentWithStatsMock.mock.calls.map((call) => /3\.\d/.exec(String(call[0].task))?.[0]).sort()).toEqual(["3.5", "3.9"]);

      const kept = (tasks: Array<{ task: string; agentName?: string }>) => deduplicateRunnableDelegations(tasks).kept.length;
      expect(kept([{ agentName: "calculator", task: offer("3.5") }, { agentName: "calculator", task: offer("3.5") }])).toBe(1);
      // Named by nobody they are routed there. Research in the same words stays one piece of work.
      expect(kept([{ task: offer("3.5") }, { task: offer("3.9") }])).toBe(2);
      expect(kept([{ task: offer("3.5") }, { task: `${offer("3.5")} Please.` }])).toBe(1);
      expect(kept([{ agentName: "researcher", task: offer("3.5") }, { agentName: "researcher", task: offer("3.9") }])).toBe(1);
      // One figure makes no calculation, nor does the number of a slice: research fanned out in copies.
      const research = "Research the current state of balcony solar storage in Germany, the makers that sell it, what their devices cost and which subsidies there are, and name every source with its address.";
      expect(kept([1, 2, 3, 4].map((part) => ({ task: `Part ${part} of 4: ${research}` })))).toBe(1);
      expect(kept([1, 2, 3].map((item) => ({ task: `${item}. ${research}` })))).toBe(1);
      expect(kept([3, 5].map((sources) => ({ task: `${research} Use at least ${sources} sources.` })))).toBe(1);
    }, 30_000);

    it("that a fallback agent finished is the same one still: served, then stopped, and not run again", async () => {
      const usual = runSubAgentWithStatsMock.getMockImplementation()!;
      runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions) => {
        if (args.agentName === "calculator") throw new Error("the calculation service is restarting");
        return usual(args);
      });
      try {
        const run = await delegate();
        const ctx: ToolContext = { sessionId: "s-calc-fallback", workspacePath: tempDir, swarmState: freshSwarmState() };
        const call = { agentName: "calculator", fallbackAgents: ["code_analyst"], task: "Add up 19.99, 4.50 and 191.04 EUR." };

        expect((await run(call, ctx)).success).toBe(true);
        expect((await run(call, ctx)).metadata).toMatchObject({ reused: true });
        expect((await run(call, ctx)).metadata).toMatchObject({ reused: true, reuseExhausted: true });
        expect(ran()).toEqual(["calculator", "code_analyst"]);
      } finally {
        runSubAgentWithStatsMock.mockImplementation(usual);
      }
    }, 30_000);

    it("quotes the person's request when the runtime asks for it: a tool named there hands nothing back", async () => {
      const run = await delegate();
      const { registerTool } = await import("../tools/registry.js");
      registerTool({ name: "web_search", description: "Searches the web.", parameters: { type: "object", properties: {} }, execute: async () => ({ success: true, output: "" }) });
      const ctx: ToolContext = { sessionId: "s-calc-quote", workspacePath: tempDir, swarmState: freshSwarmState() };
      const task = "Search with web_search for the price of the battery and tell me what four of them cost with shipping.";

      expect((await run({ agentName: "calculator", task }, ctx)).metadata).toMatchObject({ delegationHandedBack: true });
      expect((await run({ agentName: "calculator", task }, { ...ctx, delegationQuotesRequest: true })).success).toBe(true);
      expect(ran()).toEqual(["calculator"]);
    }, 30_000);

    it("runs in a turn narrowed to other agents, when it is named", async () => {
      // No scene lists the calculator and `--agent` narrows the turn to one agent, while every turn is
      // told to have its numbers worked out there: the call was refused and the assistant calculated.
      const run = await delegate();
      const ctx: ToolContext = { sessionId: "s-calc-scene", workspacePath: tempDir, swarmState: freshSwarmState(), allowedAgents: ["code_analyst"] };

      expect((await run({ agentName: "calculator", task: "What is 1377 of 48211 in percent?" }, ctx)).success).toBe(true);
      const refused = await run({ agentName: "researcher", task: "Look up the current VAT rate." }, ctx);
      expect(refused.error).toContain("'researcher' is not permitted in this scene");
      // Nobody named: routed among the turn's own agents, whatever the task asks for.
      await run({ task: "Calculate the sum of 19.99 and 4.50 and the VAT on it." }, ctx);
      expect(ran().slice(0, 1)).toEqual(["calculator"]);
      expect(ran().slice(1)).not.toContain("calculator");
    }, 30_000);

    it("stays with the calculator although its words read as research", async () => {
      const { taskRequiresExternalResearch } = await import("../tools/sub-agent.js");
      const run = await delegate();
      const ctx: ToolContext = { sessionId: "s-calc-words", workspacePath: tempDir, swarmState: freshSwarmState() };
      const task = "Find the total price of 3 x 19.99 and 2 x 7.49 with the current VAT rate of 19 % from the latest price list on the website.";
      expect(taskRequiresExternalResearch(task)).toBe(true);

      await run({ agentName: "calculator", task }, ctx);
      expect(ran()).toEqual(["calculator"]);
      // The control: another agent without web access is still replaced.
      await run({ agentName: "code_analyst", task }, ctx);
      expect(ran()).toEqual(["calculator", "researcher"]);
    }, 30_000);
  });
});
