import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnUserWords } from "../agent/delegation-user-words.js";

/**
 * THE MODEL DOES NOT CALCULATE (orchestration.calculationGuard), in the main loop.
 *
 * The draft of 2026-12-22 answered a loan question from the model's head: falling payments and a
 * remaining debt that was 1,961 € too low. A draft whose figures stand nowhere in the turn is read
 * by a routing-tier judge; when one was worked out, the calculator gets the request in the draft's
 * place and the answer is written from what it returned. The same drafts used to be taken for facts
 * recited from memory by the count of their numbers, and went to the web researcher.
 */

const streamMock = vi.hoisted(() => vi.fn());
const completion = vi.hoisted(() => (content: string) => ({
  content,
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
}));
const completeMock = vi.hoisted(() => vi.fn(async () => completion("synthesized")));
/** The routing tier: what each judge answers, told apart by its prompt. */
const verdicts = vi.hoisted(() => ({ calculated: "VERDICT: yes", ungrounded: "VERDICT: no" }));
/** The figures beside a calculation: which are examples ("F2: given"), the function the routing tier writes for them, and what its run says. */
const beside = vi.hoisted(() => ({ origins: "", code: "", said: "" }));
const routingCompleteMock = vi.hoisted(() => vi.fn(async (messages: Array<{ content?: string }>) => ({
  content: (messages[0]?.content ?? "").startsWith("You check whether an AI assistant did arithmetic") ? verdicts.calculated
    : (messages[0]?.content ?? "").startsWith("An assistant's answer to a question states figures") ? beside.origins
    : (messages[0]?.content ?? "").startsWith("An assistant's answer rests on a calculation") ? beside.code
    : verdicts.ungrounded,
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
})));
const auditMock = vi.hoisted(() => vi.fn());

vi.mock("../providers/index.js", () => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: (...args: unknown[]) => completeMock(...(args as [])),
    stream: (...args: unknown[]) => streamMock(...(args as [])),
    embed: async () => [],
    isHealthy: () => true,
  };
  const routingProvider = { ...provider, complete: (...args: unknown[]) => routingCompleteMock(...(args as [Array<{ content?: string }>])) };
  return {
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: (tier: string) => (tier === "routing" ? routingProvider : null),
    createChatProvider: () => provider,
    tierModelDefaults: () => ({}),
  };
});
vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../guardrails/input.js", () => ({
  checkInput: vi.fn(() => ({ allowed: true, detectedPatterns: [] })),
  checkToolOutput: vi.fn(() => ({ allowed: true })),
}));
vi.mock("../guardrails/moderation.js", () => ({
  moderateInputText: vi.fn(async () => null),
  moderateToolResultText: vi.fn(async () => null),
}));
vi.mock("../guardrails/output.js", () => ({ scanOutput: vi.fn((text: string) => ({ safe: true, redacted: text })) }));
vi.mock("../audit/logger.js", () => ({ logAudit: auditMock }));

/** Every call the turn made, with its arguments and what it was handed beside them. */
const executed = vi.hoisted(() => [] as Array<{ name: string; args: Record<string, unknown>; documents?: string; quotesRequest?: boolean }>);
const calculatorAnswer = vi.hoisted(() => ({ output: "", fails: false, turnedAway: false, metadata: {} as Record<string, unknown>, executions: undefined as Record<string, number> | undefined, during: undefined as ((ctx: { turnUserWords?: TurnUserWords }) => void) | undefined }));
/** The other specialists: what they return, or that they fail as delegate_to_agent does. */
const specialist = vi.hoisted(() => ({ fails: false, output: "Der Akku kostet 389,00 € und der Versand 14,90 €." }));
vi.mock("../tools/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/registry.js")>();
  return {
    ...actual,
    executeTool: vi.fn(async (name: string, args: Record<string, unknown>, ctx: { delegationDocuments?: string; delegationQuotesRequest?: boolean; turnUserWords?: TurnUserWords; _turnAgentCounts?: Map<string, number> }) => {
      executed.push({ name, args, ...(ctx.delegationDocuments ? { documents: ctx.delegationDocuments } : {}), ...(ctx.delegationQuotesRequest ? { quotesRequest: true } : {}) });
      if (name === "mcp__calc__run_calculation") return { success: true, output: beside.said };
      if (name === "show_on_stage") return { success: true, output: "Shown as st1.", metadata: { stageSurface: { id: "st1", ...args } } };
      // The report of a fan-out names its agents in the calls it made, never as its own.
      if (name === "parallel_delegate") {
        const slices = args["tasks"] as Array<{ agentName: string }>;
        return {
          success: true,
          output: slices.map(({ agentName }) => (agentName === "calculator" ? calculatorAnswer.output : "Der Akku kostet 389,00 €.")).join("\n\n"),
          metadata: { nestedCalls: slices.map(({ agentName }) => ({ tool: "delegate_to_agent", success: true, agentName, attemptedAgents: [agentName] })), specialistExecutions: calculatorAnswer.executions, ...(calculatorAnswer.executions?.["succeededWithOutput"] ? { calculatorRan: true } : {}) },
        };
      }
      if (name === "delegate_to_agent" && args["agentName"] === "calculator" && calculatorAnswer.turnedAway) {
        return { success: false, output: "", error: "Not delegated, nothing ran.", rejectedBeforeEffect: true, metadata: { delegationHandedBack: true } };
      }
      if (name === "delegate_to_agent") {
        const agentName = String(args["agentName"]);
        // A call that names nobody is routed; here every one of them to the calculator.
        const ranBy = args["agentName"] === undefined ? "calculator" : agentName;
        const counts = (ctx._turnAgentCounts ??= new Map());
        counts.set(ranBy, (counts.get(ranBy) ?? 0) + 1);
        if (ranBy === "calculator") calculatorAnswer.during?.(ctx);
        if (ranBy === "calculator" && calculatorAnswer.fails) {
          return { success: false, output: "", error: "TASK FAILED: the calculator timed out", metadata: { agentName: ranBy, delegationSucceeded: false, outcome: "failure" } };
        }
        if (ranBy !== "calculator" && specialist.fails) {
          return { success: false, output: "", error: `All candidate agents failed: ${ranBy}`, metadata: { attemptedAgents: [ranBy], delegationSucceeded: false } };
        }
        const output = ranBy === "calculator" ? calculatorAnswer.output : specialist.output;
        return { success: true, output, metadata: { agentName: ranBy, delegationSucceeded: true, delegationOutcome: "success", outcome: "success", ...(ranBy === "calculator" ? { specialistExecutions: calculatorAnswer.executions, ...calculatorAnswer.metadata } : {}) } };
      }
      return { success: true, output: `${name} done`, metadata: {} };
    }),
  };
});

const REQUEST = "Ich nehme 280.000 Euro Kredit zu 3,6 % Sollzins und 2 % Anfangstilgung. Wie hoch sind Rate und Restschuld nach 10 Jahren?";
/** What the model wrote on 2026-12-22, shortened. */
const HEAD_DRAFT = [
  "Die monatliche Rate liegt zu Beginn bei rund 1.306 € und sinkt danach von Jahr zu Jahr, weil der Zinsanteil fällt.",
  "Im ersten Jahr zahlst du etwa 10.080 € Zinsen und 5.600 € Tilgung, zusammen 15.680 €.",
  "Nach 10 Jahren sind rund 69.248 € getilgt, das sind 24,7 % der Darlehenssumme.",
  "Die Restschuld beträgt dann 210.752 €. Bei einem Anschlusszins von 4,5 % läge die Rate bei etwa 1.141 €.",
  "Eine Sondertilgung von 5 % im Jahr, also 14.000 €, würde die Restschuld auf rund 70.000 € senken und die Laufzeit um etwa 14 Jahre verkürzen.",
].join(" ");
const HEAT_REQUEST = "Berechne, wie lange 750 Liter Wasser brauchen, um mit 9 kW von 15 auf 60 Grad warm zu werden. Der Wirkungsgrad ist 90 %.";
/** A calculation the count of numbers takes for recited facts: % and three figures with units. */
const HEAT_DRAFT = [
  "Für die Erwärmung brauchst du die Wärmemenge Q = m · c · ΔT. 750 Liter Wasser wiegen etwa 750 kg, und die Temperaturdifferenz beträgt 45 Grad.",
  "Um 1 kg Wasser um ein Grad zu erwärmen, sind rund 1,163 Wh nötig, zusammen also etwa 39,3 kWh.",
  "Mit einem Wirkungsgrad von 90 % gibt der Heizstab mit 9 kW tatsächlich 8,1 kW an das Wasser ab.",
  "Damit dauert das Aufheizen rund 4,85 Stunden, also etwa 4 Stunden und 51 Minuten, Verluste des Speichers nach außen nicht mitgerechnet.",
].join(" ");
const RESULT = "Rate: 1.306,67 € im Monat, gleichbleibend. Restschuld nach 10 Jahren: 212.713,33 €. Der Weg: monatlich verrechnete Zinsen, 120 Raten; die Gegenrechnung Monat für Monat stimmt überein.";
const FINAL = "Die Rate beträgt 1.306,67 € im Monat und bleibt gleich. Nach 10 Jahren sind noch 212.713,33 € offen.";

const tempDirs: string[] = [];
const ON = { calculationGuard: true };

async function loadRuntime(orchestration: Record<string, unknown>, setup: { service?: boolean; agent?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sai-calculation-guard-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    agents: { mainAssistant: { toolMode: "orchestration_only" } },
    subAgents: {
      researcher: { description: "Looks things up on the web.", systemPrompt: "Look it up.", tools: ["web_search"] },
      ...(setup.agent === false ? {} : { calculator: { description: "Works out numbers.", systemPrompt: "Calculate.", tools: ["mcp__calc__run_calculation"] } }),
    },
    orchestration: {
      planFirst: false,
      discoveryPrefetch: false,
      qaDeliveryLoop: false,
      riskGatedQA: false,
      finalResponseQaGate: false,
      upfrontSourceSensitiveClassifier: false,
      autoResearchOnRefusal: false,
      ...orchestration,
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  // One after the other: loaded together, a module of the import cycle around the registry gets the
  // registry without the stub.
  const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
  const { runTurn } = await import("../agent/runtime.js");
  await import("../tools/sub-agent.js");
  const registry = await import("../tools/registry.js");
  // The registry outlives vi.resetModules, so a test without the service takes it out.
  if (setup.service === false) registry.unregisterTool("mcp__calc__run_calculation");
  else {
    registry.registerTool({ name: "mcp__calc__run_calculation", description: "Runs a calculation.", parameters: { type: "object", properties: {} }, execute: async () => ({ success: true, output: "result: {}" }) });
  }
  resetSessionsForTests();
  const session = new AgentSession({ channel: "test", workspacePath: dir, systemPrompt: "You are a test agent." });
  return { session, runTurn };
}

function toolCallStream(callId: string, toolName: string, args: Record<string, unknown>) {
  return (async function* () {
    yield { type: "tool_call_start", toolCallId: callId, toolName };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield { type: "done", finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}

function textStream(text: string) {
  return (async function* () {
    yield { type: "text_delta", content: text };
    yield { type: "done", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}

/** The model's replies in call order; the last one repeats. */
function script(...replies: Array<string | [string, Record<string, unknown>]>) {
  let made = 0;
  streamMock.mockImplementation(() => {
    const reply = replies[Math.min(made, replies.length - 1)]!;
    made += 1;
    return typeof reply === "string" ? textStream(reply) : toolCallStream(`c${made}`, reply[0], reply[1]);
  });
}

const flagged = () => auditMock.mock.calls.flatMap((call) => {
  const [event, data] = call as [string, Record<string, unknown> | undefined];
  return event === "guardrail_flagged" ? [String(data?.["type"])] : [];
});
const delegations = () => executed.filter((call) => call.name === "delegate_to_agent");

afterEach(async () => {
  delete process.env["SAI_CONFIG_PATH"];
  streamMock.mockReset();
  completeMock.mockReset().mockResolvedValue(completion("synthesized"));
  routingCompleteMock.mockClear();
  auditMock.mockClear();
  executed.length = 0;
  calculatorAnswer.output = RESULT;
  calculatorAnswer.fails = false;
  calculatorAnswer.turnedAway = false;
  calculatorAnswer.metadata = {};
  calculatorAnswer.executions = { attempted: 1, failed: 0, succeededWithOutput: 1 };
  calculatorAnswer.during = undefined;
  specialist.fails = false;
  specialist.output = "Der Akku kostet 389,00 € und der Versand 14,90 €.";
  verdicts.calculated = "VERDICT: yes";
  verdicts.ungrounded = "VERDICT: no";
  beside.origins = "";
  beside.code = "";
  beside.said = "";
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
});
calculatorAnswer.output = RESULT;
calculatorAnswer.executions = { attempted: 1, failed: 0, succeededWithOutput: 1 };

describe("a draft that calculated in the model's head", () => {
  it("is replaced by a delegation to the calculator, and the answer is written from its result", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    script(HEAD_DRAFT, FINAL);
    const chunks: string[] = [];
    const output = await runTurn({ session, userMessage: REQUEST, onChunk: (chunk: string) => { chunks.push(chunk); } });

    expect(delegations()).toHaveLength(1);
    expect(delegations()[0]!.args["agentName"]).toBe("calculator");
    expect(String(delegations()[0]!.args["task"]).startsWith(REQUEST)).toBe(true);
    expect(JSON.stringify(delegations()[0]!.args)).not.toContain("210.752");
    expect(output.response).toContain("212.713,33");
    expect(output.response).not.toContain("210.752");
    expect(flagged()).toContain("calculated_draft_delegated");
    expect(flagged()).not.toContain("tool_free_research_answer_rejected");
    // Two model calls: the draft and the answer. The delegation is the runtime's own.
    expect(streamMock).toHaveBeenCalledTimes(2);
  }, 90_000);

  it("also when it stood on the stage before: what the assistant wrote itself is no source, in this turn or a later one", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    await import("../tools/show-on-stage.js");
    const { Stage } = await import("../agent/stage.js");
    script(["show_on_stage", { kind: "statement", title: "Dein Kredit", text: HEAD_DRAFT }], "Die Rate liegt bei rund 1.306 €, offen sind noch 210.752 €.", FINAL);
    expect((await runTurn({ session, userMessage: REQUEST, stage: new Stage() })).response).toContain("212.713,33");
    expect(delegations().map((call) => call.args["agentName"])).toEqual(["calculator"]);

    executed.length = 0;
    script("Im ersten Jahr zahlst du 10.080 € Zinsen.", FINAL);
    await runTurn({ session, userMessage: "Und die Zinsen im ersten Jahr?", stage: new Stage() });
    expect(delegations().map((call) => call.args["agentName"])).toEqual(["calculator"]);

    // The same text with a figure added begins like the one before.
    executed.length = 0;
    script(["show_on_stage", { kind: "statement", title: "Dein Kredit", text: `${HEAD_DRAFT} Zusammen zahlst du 156.713 €.` }], "Zusammen sind das 156.713 €.", FINAL);
    await runTurn({ session, userMessage: "Schreib noch die Summe darunter.", stage: new Stage() });
    expect(delegations().map((call) => call.args["agentName"])).toEqual(["calculator"]);
  }, 90_000);

  it("goes to the calculator before the count of its numbers can send it to research", async () => {
    const { looksLikeUnsourcedSpecificClaims } = await import("../agent/citation-honesty.js");
    expect(looksLikeUnsourcedSpecificClaims(HEAT_DRAFT)).toBe(true);
    const { session, runTurn } = await loadRuntime({ ...ON, ungroundedFactualAnswerGuard: true });
    calculatorAnswer.output = "4,843 Stunden";
    script(HEAT_DRAFT, "Das dauert 4,843 Stunden.");
    await runTurn({ session, userMessage: HEAT_REQUEST });

    expect(delegations().map((call) => call.args["agentName"])).toEqual(["calculator"]);
    expect(flagged()).not.toContain("tool_free_research_answer_rejected");
  }, 90_000);

  it("also after a delegation: a total of researched prices is the calculator's, with what was found beside the call", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = "Vier Akkus mit Versand: 1.570,90 €.";
    script(["delegate_to_agent", { agentName: "researcher", task: "Preis und Versand des Akkus" }], "Vier Akkus kosten mit Versand 1.580,90 €.", "Vier Akkus kosten mit Versand 1.570,90 €.");
    const output = await runTurn({ session, userMessage: "Was kosten vier davon mit Versand?" });

    expect(delegations().map((call) => call.args["agentName"])).toEqual(["researcher", "calculator"]);
    expect(delegations()[1]!.documents).toContain("389,00 €");
    expect(output.response).toContain("1.570,90");
  }, 90_000);

  it("also in a scene or a turn sent to one agent, which name other agents and never the calculator", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = RESULT;
    script(HEAD_DRAFT, FINAL);
    const output = await runTurn({ session, userMessage: REQUEST, allowedAgents: ["researcher"] });

    expect(delegations().map((call) => call.args["agentName"])).toEqual(["calculator"]);
    expect(output.response).toContain("212.713,33");
  }, 90_000);

  it("once a turn: a figure the answer adds after it and nothing could work out is named an estimate", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    script(HEAD_DRAFT, `${FINAL} Insgesamt zahlst du 156.800,40 €.`);
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations()).toHaveLength(1);
    expect(output.response).toContain("156.800,40");
    expect(output.response).toMatch(/nicht nachgerechnet|have not been calculated/);
  }, 90_000);
});

describe("figures the answer adds beside the calculator's result", () => {
  const CALCULATE: [string, Record<string, unknown>] = ["delegate_to_agent", { agentName: "calculator", task: REQUEST }];
  const programs = () => executed.filter((call) => call.name === "mcp__calc__run_calculation");
  const outcome = () => auditMock.mock.calls.map((call) => call[1] as Record<string, unknown> | undefined).filter((data) => data?.["type"] === "figures_beside_calculation");

  it("are worked out by one function, after the model's own call and after the runtime's", async () => {
    for (const first of [CALCULATE, HEAD_DRAFT]) {
      const { session, runTurn } = await loadRuntime(ON);
      executed.length = 0;
      auditMock.mockClear();
      beside.code = "def calculate():\n    return {'F1': 1306.6667 * 120}";
      beside.said = "result: {\"F1\": 156800.004}\ncheck: none was written";
      script(first, `${FINAL} Insgesamt zahlst du 156.800 €.`);
      const output = await runTurn({ session, userMessage: REQUEST });

      expect(delegations()).toHaveLength(1);
      // Without a check() of its own, which the service has to be told: it returns no figure that nothing checks.
      expect(programs().map((call) => call.args)).toEqual([{ code: `${beside.code}\n\ncheck = None`, inputs: {} }]);
      expect(output.response).toContain("156.800 €");
      expect(output.response).not.toMatch(/nachgerechnet|have not been/);
      expect(outcome()).toEqual([expect.objectContaining({ settled: true, confirmed: 1, wrong: 0, left: 0 })]);
    }
  }, 180_000);

  /** What a turn with an acceptance criterion shows the QA reviewer of recomputed figures, one entry for each verdict. */
  const shownToReviewer = async (draft: string) => {
    const { session, runTurn } = await loadRuntime({ ...ON, qaDeliveryLoop: true, qaVerdictSeesSources: true });
    const { persistTurnPlan } = await import("../agent/turn-plan.js");
    const { QA_LISTS_FOOTER, QA_RECOMPUTED_FIGURES_LABEL } = await import("../agent/qa-source-block.js");
    calculatorAnswer.during = () => { void persistTurnPlan(session.id, { objective: "Kredit", steps: [], acceptanceCriteria: ["Rate und Restschuld in Euro"], stopConditions: [], riskTier: "low", wide: false, createdAt: new Date().toISOString() }); };
    completeMock.mockClear();
    script(CALCULATE, draft);
    await runTurn({ session, userMessage: REQUEST });
    const asked = (completeMock.mock.calls as unknown as Array<[Array<{ content?: string }>]>).map(([messages]) => messages.map(({ content }) => content ?? "")).filter(([system]) => system!.startsWith("You are a concise QA reviewer"));
    return asked.map(([, prompt]) => {
      expect(prompt).toContain("212.713,33 €");
      const [, listed = ""] = prompt!.split(`\n${QA_RECOMPUTED_FIGURES_LABEL}\n`);
      return listed.split(`\n${QA_LISTS_FOOTER}`)[0]!.split("\n").filter(Boolean);
    });
  };
  // The gate judges answers of more than 200 characters.
  const LONG = `${FINAL} Insgesamt zahlst du 156.800 €.\n\nDie Rate bleibt gleich, weil mit jeder Zahlung der Zinsanteil sinkt und der Tilgungsanteil um denselben Betrag steigt; am Ende der Zinsbindung brauchst du eine Anschlussfinanzierung.`;
  const PLACE = '- 156.800 in "… € offen. Insgesamt zahlst du 156.800 €."';

  it("the QA verdict is told which of them the function worked out, each with its place, and only those", async () => {
    for (const [returned, origins, more, told] of [
      ['{"F1": 156800.004}', "", "", [PLACE]],
      ['{"F1": 150000}', "", "", []],
      // An example nobody worked out, and a figure the function came to another value for, also where it is the same number.
      ['{"F1": 156800.004, "F2": "given"}', "F2: given", " Mit zum Beispiel 95.000 € mehr Eigenkapital wäre es weniger.", [PLACE]],
      ['{"F1": 156800.004, "F2": 56800}', "", " Davon sind 95.000 € Zinsen.", [PLACE]],
      ['{"F1": 156800.004, "F2": 56800}', "", " Davon sind 156.800 € Zinsen.", [PLACE]],
    ] as const) {
      beside.origins = origins;
      beside.code = "def calculate():\n    return {'F1': 1306.6667 * 120}";
      beside.said = `result: ${returned}\ncheck: none was written`;
      expect((await shownToReviewer(LONG + more))[0], returned).toEqual(told);
    }
  }, 180_000);

  it("and no more once a rewrite puts the figure somewhere else", async () => {
    beside.code = "def calculate():\n    return {'F1': 1306.6667 * 120}";
    beside.said = "result: {\"F1\": 156800.004}\ncheck: none was written";
    let verdicts = 0;
    completeMock.mockImplementation((async (messages: Array<{ content?: string }>) => completion(
      !(messages[0]?.content ?? "").startsWith("You are a concise QA reviewer") ? LONG.replace("Insgesamt zahlst du 156.800 €", "Die Zinsen kosten dich 156.800 €")
        : (verdicts += 1) === 1 ? "FAIL: Die Zinsen fehlen." : "PASS — evidence: 212.713,33 €",
    )) as never);
    expect(await shownToReviewer(LONG)).toEqual([[PLACE], []]);
  }, 180_000);

  it("a wrong one goes to the calculator, and is named with its right value when that has been ordered before", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    beside.code = "def calculate():\n    return {'F1': 280000 - 212713.33}";
    beside.said = "result: {\"F1\": 67286.67}\ncheck: none was written";
    script(CALCULATE, `${FINAL} Getilgt sind dann 69.248 €.`);
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations()).toHaveLength(2);
    expect(output.response).toContain("Getilgt sind dann 69.248 €.");
    expect(output.response).toMatch(/Genau gerechnet: 67\.286,67 \(im Text: 69\.248\)|Calculated exactly: 67,286\.67 \(in the text: 69\.248\)/);
    expect(output.response).not.toMatch(/überschlagen|estimates/);
  }, 90_000);

  it("the function sees the documents of the turn: a price may stand only there", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    beside.code = "def calculate():\n    return {'F1': 280000 - 212713.33 - 60000.50}";
    beside.said = "result: {\"F1\": 7286.17}\ncheck: none was written";
    calculatorAnswer.during = () => { session.addMessage({ role: "system", content: "[DOCUMENT CONTEXT]\nAngebot: Barpreis 60.000,50 €" }); };
    script(CALCULATE, `${FINAL} Getilgt sind dann 7.286,17 € mehr als der Barpreis.`);
    const output = await runTurn({ session, userMessage: REQUEST });

    const asked = routingCompleteMock.mock.calls.map(([messages]) => messages.map(({ content }) => content ?? "")).filter(([system]) => system!.includes("You write one Python function"));
    expect(asked.at(-1)![1]).toContain("From the documents the person gave:\n[DOCUMENT CONTEXT]\nAngebot: Barpreis 60.000,50 €");
    expect(delegations()).toHaveLength(1);
    expect(output.response).toContain("7.286,17 €");
  }, 90_000);

  it("the function for a follow-up question sees what was asked and returned before it, not the answer; the calculator's own run too", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    const { turnSteeringManager } = await import("../agent/turn-steering.js");
    script(CALCULATE, FINAL);
    await runTurn({ session, userMessage: REQUEST });
    calculatorAnswer.output = "Rate: 1.423,33 € im Monat. Restschuld nach 10 Jahren: 210.840,17 €.";
    let given: ReturnType<NonNullable<TurnUserWords["given"]>> | undefined;
    calculatorAnswer.during = (ctx) => {
      session.addMessage({ role: "system", content: "[DOCUMENT CONTEXT]\nAngebot: 4,1 %" });
      turnSteeringManager.enqueue(session.id, "Bitte nur die Restschuld.");
      given = ctx.turnUserWords?.given?.();
    };
    beside.code = "def calculate():\n    return {'F1': 212713.33 - 210840.17}";
    beside.said = "result: {\"F1\": 1873.16}\ncheck: none was written";
    script(CALCULATE, "Bei 4,1 % sind noch 210.840,17 € offen, das sind 1.873,16 € weniger.");
    const output = await runTurn({ session, userMessage: "Und bei 4,1 % Sollzins?" });

    const before = `User: ${REQUEST}\n\nReturned by calculator: ${RESULT}`;
    expect(given).toEqual({ earlier: before, documents: "[DOCUMENT CONTEXT]\nAngebot: 4,1 %" });
    const asked = routingCompleteMock.mock.calls.map(([messages]) => messages.map(({ content }) => content ?? "")).filter(([system]) => system!.includes("You write one Python function"));
    expect(asked.at(-1)![1]).toContain(`The conversation before the question:\n${before}\n\nFrom the documents the person gave:\n[DOCUMENT CONTEXT]\nAngebot: 4,1 %\n\nQuestion:\nUnd bei 4,1 % Sollzins?\n\nBitte nur die Restschuld.\n\nWhat the calculation returned:`);
    expect(output.response).toContain("1.873,16 € weniger");
    expect(delegations()).toHaveLength(2);
  }, 90_000);

  it("the calculation ordered for a wrong one fails: the held draft is not worked on again, and its note names the value", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    beside.code = "def calculate():\n    return {'F1': 280000 - 212713.33}";
    beside.said = "result: {\"F1\": 67286.67}\ncheck: none was written";
    script(CALCULATE, `${FINAL} Getilgt sind dann 69.248 €.`);
    calculatorAnswer.during = () => { calculatorAnswer.fails = delegations().length > 1; };
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations()).toHaveLength(2);
    expect(outcome()).toHaveLength(1);
    expect(output.response.match(/Hinweis:|Note:/g)).toHaveLength(1);
    expect(output.response).toMatch(/67\.286,67 \(im Text: 69\.248\)|67,286\.67 \(in the text: 69\.248\)/);
    expect(output.response).not.toMatch(/ungeprüft|have not been checked/);
  }, 90_000);

  it("what the function leaves open is the calculator's, while the runtime can still order it", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    script(CALCULATE, `${FINAL} Insgesamt zahlst du 156.800,40 €.`, FINAL);
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations()).toHaveLength(2);
    expect(outcome()).toEqual([expect.objectContaining({ settled: false })]);
    expect(output.response).not.toContain("156.800,40");
    expect(output.response).not.toMatch(/nachgerechnet|have not been/);
  }, 90_000);

  it("a calculator that ran no calculation, or only failing ones, has delivered none", async () => {
    for (const executions of [undefined, { attempted: 0, failed: 0, succeededWithOutput: 0 }, { attempted: 2, failed: 2, succeededWithOutput: 0 }]) {
      const { session, runTurn } = await loadRuntime(ON);
      executed.length = 0;
      calculatorAnswer.executions = executions;
      calculatorAnswer.during = () => { calculatorAnswer.executions = delegations().length > 1 ? { attempted: 1, failed: 0, succeededWithOutput: 1 } : executions; };
      script(CALCULATE, HEAD_DRAFT, FINAL);
      const output = await runTurn({ session, userMessage: REQUEST });

      expect(programs()).toEqual([]);
      expect(delegations()).toHaveLength(2);
      expect(output.response).not.toContain("210.752");
    }
  }, 180_000);
});

describe("a draft that stands", () => {
  const cases: Array<[string, Record<string, unknown>, Parameters<typeof loadRuntime>[1], () => void, string, boolean]> = [
    ["the judge reads recalled or chosen figures", ON, {}, () => { verdicts.calculated = "VERDICT: no"; }, HEAD_DRAFT, true],
    ["the judge gives no verdict", ON, {}, () => { verdicts.calculated = ""; }, HEAD_DRAFT, true],
    ["no figure is of unknown origin", ON, {}, () => {}, "Bei 280.000 Euro zu 3,6 % ist das ein Annuitätendarlehen.", false],
    ["the service is not connected", ON, { service: false }, () => {}, HEAD_DRAFT, false],
    ["the deployment has no calculator", ON, { agent: false }, () => {}, HEAD_DRAFT, false],
    ["the guard is off", { calculationGuard: false }, {}, () => {}, HEAD_DRAFT, false],
  ];
  it.each(cases)("%s", async (_why, orchestration, setup, arrange, draft, judged) => {
    const { session, runTurn } = await loadRuntime(orchestration, setup);
    arrange();
    script(draft);
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations()).toEqual([]);
    expect(output.response).toContain(draft.slice(0, 40));
    expect(routingCompleteMock.mock.calls.some(([messages]) => (messages[0]?.content ?? "").startsWith("You check whether an AI assistant did arithmetic"))).toBe(judged);
  }, 90_000);

});

describe("the finished draft is not lost to the calculation", () => {
  it("the calculation fails: the draft is the answer, with a note, and not a failed research", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, failedResearchHonestyBackstop: true });
    calculatorAnswer.fails = true;
    script(HEAD_DRAFT, "This reply is never asked for.");
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations()).toHaveLength(1);
    expect(output.response).toContain("210.752");
    expect(output.response).toMatch(/ungeprüft|have not been checked/);
    expect(output.response).not.toMatch(/nichts ergeben, was ich belegen kann|nothing I can back up/);
    expect(flagged()).toContain("calculation_failed_draft_released");
    expect(streamMock).toHaveBeenCalledTimes(1);
  }, 90_000);

  it("so is one that was turned away before the calculator ran", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.turnedAway = true;
    script(HEAD_DRAFT, "This reply is never asked for.");
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(output.response).toContain("210.752");
    expect(output.response).toMatch(/ungeprüft|have not been checked/);
    expect(streamMock).toHaveBeenCalledTimes(1);
  }, 90_000);

  it("the runtime's own call says that its task quotes the person, the model's does not", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    script(["delegate_to_agent", { agentName: "researcher", task: "Preis und Versand des Akkus" }], HEAD_DRAFT, FINAL);
    await runTurn({ session, userMessage: REQUEST });
    expect(delegations().map((call) => [call.args["agentName"], call.quotesRequest ?? false])).toEqual([["researcher", false], ["calculator", true]]);
  }, 90_000);

  it("the reply after the calculation is empty: it is asked for again, and the draft is the answer when that is empty too", async () => {
    for (const written of [FINAL, ""]) {
      const { session, runTurn } = await loadRuntime(ON);
      completeMock.mockResolvedValue(completion(written));
      script(HEAD_DRAFT, "");
      const output = await runTurn({ session, userMessage: REQUEST });
      if (written) {
        expect(output.response).toContain("bleibt gleich");
        expect(output.response).not.toContain("210.752");
      } else {
        expect(output.response).toContain("210.752");
        expect(output.response).toMatch(/ungeprüft|have not been checked/);
        expect(output.response).toContain("212.713,33");
      }
    }
  }, 180_000);

  it("the turn has no delegation left: the draft stands", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, perTurnCaps: { delegate_to_agent: 1 } });
    script(["delegate_to_agent", { agentName: "researcher", task: "Zinsen" }], HEAD_DRAFT);
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(delegations().map((call) => call.args["agentName"])).not.toContain("calculator");
    expect(output.response).toContain("210.752");
  }, 90_000);
});

describe("a calculation brings no facts into the turn", () => {
  const JUDGED = { ...ON, semanticUngroundedFactualGuard: true };

  it("a draft that calculates with recited prices is researched first, then calculated", async () => {
    const { session, runTurn } = await loadRuntime(JUDGED);
    verdicts.ungrounded = "VERDICT: yes";
    script(HEAT_DRAFT, ["delegate_to_agent", { agentName: "researcher", task: "Preise" }], "Zusammen 1.580,90 €.", "Zusammen 1.570,90 €.");
    calculatorAnswer.output = "1.570,90 €";
    const output = await runTurn({ session, userMessage: "Was spart mir das im Jahr?" });

    expect(flagged()).toContain("tool_free_research_answer_rejected");
    expect(delegations().map((call) => call.args["agentName"])).toEqual(["researcher", "calculator"]);
    expect(output.response).toContain("1.570,90");
  }, 90_000);

  it("the model's own call to the calculator does not stand in for research", async () => {
    const { session, runTurn } = await loadRuntime(JUDGED);
    verdicts.ungrounded = "VERDICT: yes";
    calculatorAnswer.output = "39,3 kWh, 8,1 kW, 4,85 Stunden, 51 Minuten, 1,163 Wh";
    script(["delegate_to_agent", { agentName: "calculator", task: "Heizzeit" }], HEAT_DRAFT);
    await runTurn({ session, userMessage: HEAT_REQUEST });
    expect(flagged()).toContain("tool_free_research_answer_rejected");
  }, 90_000);

  const shownToTheCheck = () => routingCompleteMock.mock.calls.map(([messages]) => messages.map(({ content }) => content ?? ""))
    .filter(([system]) => system!.startsWith("You are a source-honesty checker")).map(([, shown]) => shown!);

  it("the check for recited facts sees the loan of the question before and what the calculator returned for this one", async () => {
    const { session, runTurn } = await loadRuntime(JUDGED);
    script(["delegate_to_agent", { agentName: "calculator", task: REQUEST }], FINAL);
    await runTurn({ session, userMessage: REQUEST });
    routingCompleteMock.mockClear();
    calculatorAnswer.output = "Rate: 1.423,33 € im Monat. Restschuld nach 10 Jahren: 210.840,17 €.";
    const answer = `Bei 4,1 % beträgt die Rate 1.423,33 € im Monat, und nach 10 Jahren sind noch 210.840,17 € offen. ${"Die Rate bleibt über die ganze Zeit gleich, nur ihre Teile verschieben sich. ".repeat(5)}`;
    script(["delegate_to_agent", { agentName: "calculator", task: "Dasselbe zu 4,1 %" }], answer);
    const output = await runTurn({ session, userMessage: "Und bei 4,1 % Sollzins?" });

    expect(shownToTheCheck()).toHaveLength(1);
    const [shown] = shownToTheCheck();
    expect(shown).toContain(`User: ${REQUEST}`);
    expect(shown).toContain(`Assistant: ${FINAL}`);
    expect(shown).toContain(`Returned by a calculator for this answer (it only calculates and checked none of the values it was given):\n${calculatorAnswer.output}\n\nUser question:\nUnd bei 4,1 % Sollzins?`);
    expect(output.response).toContain("1.423,33");
    expect(delegations()).toHaveLength(2);
  }, 90_000);

  it("it also sees which price the assistant gave the calculator itself, and what the person wrote meanwhile", async () => {
    const { session, runTurn } = await loadRuntime(JUDGED);
    const { turnSteeringManager } = await import("../agent/turn-steering.js");
    calculatorAnswer.output = "1.884,31 € im Jahr: 2.385,2 kWh × 0,79 €/kWh.";
    calculatorAnswer.during = () => { turnSteeringManager.enqueue(session.id, "Der Wagen ist ein Kia EV3."); };
    script(
      ["delegate_to_agent", { agentName: "calculator", task: "17,8 kWh/100 km, 13.400 km im Jahr, Ionity 0,79 €/kWh: Kosten im Jahr?" }],
      `Mit deinem Kia EV3 zahlst du im Jahr 1.884,31 €, denn du lädst 2.385,2 kWh. ${"Zu Hause zu laden wäre fast immer günstiger als unterwegs an der Schnellladesäule. ".repeat(5)}`,
    );
    await runTurn({ session, userMessage: "17,8 kWh auf 100 km, 13.400 km im Jahr: was kostet mich das bei Ionity?" });

    expect(shownToTheCheck()).toHaveLength(1);
    expect(shownToTheCheck()[0]).toContain("× 0,79 €/kWh.\nGiven to the calculator by the assistant, not by the user: 0,79\n\nUser question:\n17,8 kWh auf 100 km");
    expect(shownToTheCheck()[0]).toMatch(/bei Ionity\?\n\n[^]*Der Wagen ist ein Kia EV3\.[^]*\n\nAssistant draft answer:/);
  }, 90_000);

  it("the tariff the person had it remember is theirs; a price that comes back in what the calculator shared is not", async () => {
    const { session, runTurn } = await loadRuntime(JUDGED);
    const { storeUserMemoryRecord } = await import("../memory/service.js");
    const { shareFinding } = await import("../tools/memory.js");
    storeUserMemoryRecord(session.getWorkspacePath(), { key: "stromtarif", subject: "Stromtarif", content: "Zahlt zu Hause 0,31 €/kWh.", kind: "fact" });
    calculatorAnswer.output = "Zu Hause 739,41 € im Jahr, bei Ionity 1.884,31 €.";
    let shared: Promise<void> | undefined;
    calculatorAnswer.during = () => { shared = shareFinding(session.id, "charging_cost", "2385.2 kWh a year at the Ionity price of 0,79 €/kWh cost 1884.31 euros, at home 739.41 euros."); };
    script(
      ["delegate_to_agent", { agentName: "calculator", task: "17,8 kWh/100 km, 13.400 km im Jahr: Kosten zu Hause zu 0,31 €/kWh und bei Ionity zu 0,79 €/kWh?" }],
      `Zu Hause zahlst du im Jahr 739,41 €, bei Ionity wären es 1.884,31 €. ${"Zu Hause zu laden ist also deutlich günstiger als unterwegs an der Schnellladesäule. ".repeat(5)}`,
    );
    await runTurn({ session, userMessage: "17,8 kWh auf 100 km, 13.400 km im Jahr: was kostet mich das zu Hause und bei Ionity?" });
    await shared;

    // Both as the turn had them: the tariff only in its first call, the shared price only in the second.
    const [first, second] = streamMock.mock.calls.map((call) => JSON.stringify((call as unknown[])[0]));
    expect([first!.includes("Zahlt zu Hause 0,31"), second!.includes("Zahlt zu Hause 0,31")]).toEqual([true, false]);
    expect([first!.includes("the Ionity price of 0,79"), second!.includes("the Ionity price of 0,79")]).toEqual([false, true]);
    expect(shownToTheCheck()[0]).toContain("Given to the calculator by the assistant, not by the user: 0,79\nTaken from what the assistant has remembered about the user: Stromtarif: Zahlt zu Hause 0,31 €/kWh.\n\nUser question:");
  }, 90_000);

  it("nor do its figures look like recited facts to the count of numbers", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, ungroundedFactualAnswerGuard: true });
    calculatorAnswer.output = "39,3 kWh, 8,1 kW, 4,85 Stunden, 51 Minuten, 1,163 Wh";
    script(["delegate_to_agent", { agentName: "calculator", task: "Heizzeit" }], HEAT_DRAFT);
    await runTurn({ session, userMessage: HEAT_REQUEST });
    expect(flagged()).not.toContain("tool_free_research_answer_rejected");
  }, 90_000);
});

describe("a calculation between the other steps of a turn", () => {
  const RESEARCH: [string, Record<string, unknown>] = ["delegate_to_agent", { agentName: "researcher", task: "Preis und Versand des Akkus" }];
  const CALCULATE: [string, Record<string, unknown>] = ["delegate_to_agent", { agentName: "calculator", task: "Vier Stück zu 389,00 € und 14,90 € Versand" }];
  const QUESTION = "Was kosten vier davon mit Versand?";
  const agents = () => delegations().map((call) => call.args["agentName"]);

  it("the model hands the total of researched prices over itself: the call goes through", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = "Vier Akkus mit Versand: 1.570,90 €.";
    script(RESEARCH, CALCULATE, "Vier Akkus kosten mit Versand 1.570,90 €.");
    const output = await runTurn({ session, userMessage: QUESTION });

    expect(agents()).toEqual(["researcher", "calculator"]);
    expect(flagged()).not.toContain("tool_calls_after_synthesis_required");
    expect(output.response).toContain("1.570,90");
  }, 90_000);

  it("another research call after the research is still turned away", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    script(RESEARCH, RESEARCH);
    await runTurn({ session, userMessage: QUESTION });
    expect(agents()).toEqual(["researcher"]);
    expect(flagged()).toContain("tool_calls_after_synthesis_required");
  }, 90_000);

  it("and so is the calculator called without end", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = "Vier Akkus mit Versand: 1.570,90 €.";
    script(RESEARCH, CALCULATE, CALCULATE, CALCULATE, CALCULATE);
    await runTurn({ session, userMessage: QUESTION });
    expect(agents()).toEqual(["researcher", "calculator", "calculator"]);
    expect(flagged()).toContain("tool_calls_after_synthesis_required");
  }, 90_000);

  it("a lookup after the calculation goes through: the request had two parts, or the price was missing", async () => {
    const returned: Array<[string, Record<string, unknown>]> = [
      ["19 % von 4.870 € sind 925,30 €.", {}],
      ["19 % von 4.870 € sind 925,30 €. Der Preis des Akkus fehlt.", { delegationOutcome: "partial" }],
      // Words the turn takes for a question to the person, after which no tool may run.
      ["19 % of 4,870 € is 925.30 €. The price of the battery is missing, please confirm it.", {}],
    ];
    for (const [answer, metadata] of returned) {
      const { session, runTurn } = await loadRuntime(ON);
      executed.length = 0;
      auditMock.mockClear();
      calculatorAnswer.metadata = metadata;
      calculatorAnswer.output = answer;
      script(["delegate_to_agent", { agentName: "calculator", task: "19 % von 4.870 €" }], RESEARCH, "19 % davon sind 925,30 €, und der Akku kostet 389,00 €.");
      const output = await runTurn({ session, userMessage: "Was sind 19 % von 4.870 Euro, und was kostet der Akku im Shop?" });

      expect(agents()).toEqual(["calculator", "researcher"]);
      expect(flagged()).not.toContain("tool_calls_after_synthesis_required");
      expect(output.response).toContain("389,00");
    }
  }, 180_000);

  it("the lookup the runtime itself ordered goes through as well", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, semanticUngroundedFactualGuard: true });
    verdicts.ungrounded = "VERDICT: yes";
    calculatorAnswer.output = "39,3 kWh, 8,1 kW, 4,85 Stunden, 51 Minuten, 1,163 Wh";
    script(["delegate_to_agent", { agentName: "calculator", task: "Heizzeit" }], HEAT_DRAFT, RESEARCH, "Das dauert 4,85 Stunden.");
    await runTurn({ session, userMessage: HEAT_REQUEST });

    expect(flagged()).toContain("tool_free_research_answer_rejected");
    expect(agents()).toEqual(["calculator", "researcher"]);
  }, 90_000);

  it("past the turn's limit the answer is written from what there is, and is no stop message", async () => {
    for (const before of [
      [RESEARCH],
      [["parallel_delegate", { tasks: [{ agentName: "researcher", task: "Preis" }, { agentName: "researcher", task: "Versand" }] }] as [string, Record<string, unknown>]],
      [CALCULATE],
    ]) {
      const { session, runTurn } = await loadRuntime({ ...ON, perTurnCaps: { delegate_to_agent: 1 } });
      executed.length = 0;
      completeMock.mockReset().mockResolvedValue(completion("Der Akku kostet 389,00 €. Die Summe für vier fehlt noch."));
      script(...before, CALCULATE);
      const output = await runTurn({ session, userMessage: QUESTION });

      expect(executed).toHaveLength(1);
      expect(output.response).toContain("Die Summe für vier fehlt noch");
      expect(JSON.stringify(completeMock.mock.calls)).toContain("NO FURTHER CALCULATION CAN RUN");
    }
  }, 180_000);

  it("past the limit a long report does not stand in for the answer, and says what is missing when it has to", async () => {
    const report = Array.from({ length: 5 }, (_, i) => `## Akku ${i + 1}\n- Preis: ${389 + i * 37},00 €\n- Versand: ${14 + i},90 €\n- Hersteller: Firma ${"ABCDE"[i]} aus Leipzig, zwei Jahre Garantie, lieferbar ab Lager\n- Quelle: https://shop-${i + 1}.example/akku`).join("\n\n");
    for (const written of ["Die fünf Akkus kosten 389 €, 426 €, 463 €, 500 € und 537 €. Die Summe ließ sich nicht mehr berechnen.", ""]) {
      // Relayed as it is, the report would end the turn before the total is asked for.
      const { session, runTurn } = await loadRuntime({ ...ON, perTurnCaps: { delegate_to_agent: 1 }, relaySingleDeliverable: false });
      specialist.output = report;
      completeMock.mockReset().mockResolvedValue(completion(written));
      script(RESEARCH, CALCULATE);
      const output = await runTurn({ session, userMessage: "Such die Preise der fünf Akkus und sag mir, was alle zusammen kosten." });

      expect(JSON.stringify(completeMock.mock.calls)).toContain("NO FURTHER CALCULATION CAN RUN");
      if (written) expect(output.response).toContain(written);
      else {
        expect(output.response).toContain("463,00");
        expect(output.response).toMatch(/Ihr Ergebnis fehlt hier|Its result is missing here/);
      }
    }
  }, 180_000);

  it("figures of a fan-out the calculator was part of may be rounded like its own", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = "Das Aufheizen dauert 4,843 Stunden und kostet 38,72 €.";
    script(["parallel_delegate", { tasks: [{ agentName: "researcher", task: "Strompreis" }, { agentName: "calculator", task: "Heizzeit" }] }], "Das dauert rund 4,8 Stunden und kostet etwa 39 €.");
    const output = await runTurn({ session, userMessage: HEAT_REQUEST });

    expect(executed.map((call) => call.name)).toEqual(["parallel_delegate"]);
    expect(output.response).toContain("4,8 Stunden");
  }, 90_000);

  it("a finished calculation does not make up for research that failed", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, failedResearchHonestyBackstop: true });
    specialist.fails = true;
    calculatorAnswer.output = "Der Preis fehlt.";
    const recited = "Der Akku kostet 412 €, der Versand 17,50 €, vier kosten 1.665,50 €.";
    script(RESEARCH, recited, recited);
    const output = await runTurn({ session, userMessage: QUESTION });

    expect(agents()).toEqual(["researcher", "calculator"]);
    expect(flagged()).toContain("source_sensitive_final_answer_without_evidence_blocked");
    expect(output.response).not.toContain("1.665,50");
  }, 90_000);

  it("a delegation that was routed to the calculator is no research either", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, semanticUngroundedFactualGuard: true });
    verdicts.ungrounded = "VERDICT: yes";
    calculatorAnswer.output = "39,3 kWh, 8,1 kW, 4,85 Stunden, 51 Minuten, 1,163 Wh";
    script(["delegate_to_agent", { task: "Heizzeit" }], HEAT_DRAFT);
    await runTurn({ session, userMessage: HEAT_REQUEST });
    expect(flagged()).toContain("tool_free_research_answer_rejected");
  }, 90_000);

  it("a calculation no step of the plan asked for is not one of its steps", async () => {
    const { session, runTurn } = await loadRuntime({ ...ON, planDrivenContinuation: true });
    const { normalizeTurnPlan, persistTurnPlan } = await import("../agent/turn-plan.js");
    calculatorAnswer.output = "Vier Akkus mit Versand: 1.570,90 €.";
    let made = 0;
    streamMock.mockImplementation(() => {
      made += 1;
      if (made === 1) {
        return (async function* () {
          await persistTurnPlan(session.id, normalizeTurnPlan({
            objective: "Angebot verschicken",
            steps: [
              { id: "s1", description: "Preise suchen", kind: "delegate", agent: "researcher" },
              { id: "s2", description: "Angebot schicken", kind: "delegate", agent: "mail_agent" },
            ],
          }));
          yield* toolCallStream("c1", ...RESEARCH);
        })();
      }
      if (made === 2) return toolCallStream("c2", ...CALCULATE);
      if (made === 3) return toolCallStream("c3", "delegate_to_agent", { agentName: "mail_agent", task: "Angebot über 1.570,90 €" });
      return textStream("Das Angebot über 1.570,90 € ist verschickt.");
    });
    await runTurn({ session, userMessage: "Such die Preise und schick dem Kunden ein Angebot über vier Akkus mit Versand." });

    expect(agents()).toEqual(["researcher", "calculator", "mail_agent"]);
    expect(flagged()).not.toContain("tool_calls_after_synthesis_required");
  }, 90_000);
});

describe("the answer around a calculation", () => {
  it("runs that all failed are a failure, however the calculator words it", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = "Die Berechnung ist fehlgeschlagen: alle drei Läufe endeten mit einem Fehler. Ich nenne deshalb keine Zahl.";
    calculatorAnswer.metadata = { delegationOutcome: "partial", specialistExecutions: { attempted: 3, failed: 3, succeededWithOutput: 0 } };
    script(HEAD_DRAFT, "This reply is never asked for.");
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(output.response).toContain("210.752");
    expect(output.response).toMatch(/ungeprüft|have not been checked/);
    expect(streamMock).toHaveBeenCalledTimes(1);
  }, 90_000);

  it("the calculator's table is not the answer to a question that asked for more", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = `## Tilgungsplan\n\n| Jahr | Zinsen | Tilgung | Rest |\n|---|---|---|---|\n${Array.from({ length: 25 }, (_, i) => `| ${i + 1} | ${9000 - i * 211},17 € | ${6680 + i * 211},83 € | ${273000 - i * 7411},05 € |`).join("\n")}`;
    script(HEAD_DRAFT, FINAL);
    const output = await runTurn({ session, userMessage: REQUEST });
    expect(output.response).toContain("bleibt gleich");
    expect(streamMock).toHaveBeenCalledTimes(2);
  }, 90_000);

  it("nor is it when the model called the calculator itself", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    calculatorAnswer.output = `## Tilgungsplan\n\n| Jahr | Zinsen | Tilgung | Rest |\n|---|---|---|---|\n${Array.from({ length: 25 }, (_, i) => `| ${i + 1} | ${9000 - i * 211},17 € | ${6680 + i * 211},83 € | ${273000 - i * 7411},05 € |`).join("\n")}`;
    script(["delegate_to_agent", { agentName: "calculator", task: "Tilgungsplan" }], "Beim Annuitätendarlehen bleibt die Rate gleich, der Plan steht hier.");
    const output = await runTurn({ session, userMessage: "Erkläre mir das Annuitätendarlehen und erstelle den Tilgungsplan." });
    expect(output.response).toContain("bleibt die Rate gleich");
  }, 90_000);

  it("a message sent during a calculation that fails is answered, not the draft from before it", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    const { turnSteeringManager } = await import("../agent/turn-steering.js");
    calculatorAnswer.fails = true;
    calculatorAnswer.during = () => { turnSteeringManager.enqueue(session.id, "Nimm doch lieber 300.000 Euro."); };
    script(HEAD_DRAFT, "Mit dem höheren Kredit lässt sich die Rate gerade nicht berechnen.");
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(output.response).toContain("höheren Kredit");
    expect(session.getHistory().some((message) => message.role === "assistant" && String(message.content).includes("210.752"))).toBe(true);
  }, 90_000);

  it("the model call after the calculation breaks off: the draft, with what was calculated", async () => {
    const { session, runTurn } = await loadRuntime(ON);
    let made = 0;
    streamMock.mockImplementation(() => {
      made += 1;
      if (made === 1) return textStream(HEAD_DRAFT);
      return (async function* () { throw new Error("socket hang up"); yield { type: "text_delta", content: "" }; })();
    });
    const output = await runTurn({ session, userMessage: REQUEST });

    expect(output.blocked).toBe(false);
    expect(output.response).toContain("210.752");
    expect(output.response).toMatch(/ungeprüft|have not been checked/);
    expect(output.response).toContain("212.713,33");
    expect(flagged()).toContain("calculation_held_draft_released");
  }, 90_000);
});

describe("the count of numbers no longer decides alone", () => {
  const BOTH = { ungroundedFactualAnswerGuard: true, semanticUngroundedFactualGuard: true };

  it.each([
    ["\"no\" of the judge lets a counted draft stand", BOTH, "VERDICT: no", false, true],
    ["\"yes\" of the judge rejects it", BOTH, "VERDICT: yes", true, false],
    ["without a verdict the count decides", BOTH, "", true, false],
    ["without the judge the count decides", { ungroundedFactualAnswerGuard: true }, "VERDICT: no", true, false],
  ])("%s", async (_what, orchestration, verdict, rejected, overruled) => {
    const { session, runTurn } = await loadRuntime(orchestration);
    verdicts.ungrounded = verdict;
    script(HEAT_DRAFT);
    // Without the figures of HEAT_REQUEST: those the user typed do not count (suppliedSpecificsText).
    await runTurn({ session, userMessage: "Wie lange braucht der Heizstab, um das Wasser im Speicher warm zu machen?" });

    expect(flagged().includes("tool_free_research_answer_rejected")).toBe(rejected);
    expect(flagged().includes("ungrounded_counter_overruled")).toBe(overruled);
  }, 90_000);
});
