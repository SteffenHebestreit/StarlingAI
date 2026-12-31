import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSON5 from "json5";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { metadataServedAgain, type Stage, type StageResults } from "../agent/stage.js";

/**
 * A turn from an interface with a stage (RunTurnOptions.stage): its assistant, and nobody beneath it, is
 * offered the tool and told what can be shown, behind the history and never in the cached head. What
 * those beneath it found out can be shown.
 */

interface Seen { agentName?: string; stage?: Stage; stageResults?: StageResults }
interface Call extends Seen { via: "stream" | "complete"; tools: string[]; messages: Array<{ role: string; content?: unknown }> }
type Sent = Array<{ name?: string; function?: { name: string } }> | undefined;
const calls = vi.hoisted(() => [] as Call[]);
const specialist = vi.hoisted(() => ({ says: "The bus to Moosgrund leaves at nine." }));
const script = vi.hoisted(() => ({
  stream: undefined as undefined | ((call: number) => AsyncGenerator<unknown>),
  streamed: 0,
  /** What the assistant answers without tools. */
  caption: "At nine.",
  /** currentRequestContext of the module graph under test: this mock outlives vi.resetModules(). */
  context: undefined as undefined | (() => Seen | undefined),
}));

vi.mock("../providers/index.js", async (importOriginal) => {
  const record = (via: Call["via"], messages: Call["messages"], sent: Sent) => {
    const context = script.context?.();
    calls.push({
      via, agentName: context?.agentName, stage: context?.stage, stageResults: context?.stageResults, messages: [...messages],
      tools: (sent ?? []).map((tool) => tool.function?.name ?? tool.name ?? ""),
    });
  };
  const complete = async (messages: Call["messages"], sent: Sent) => {
    record("complete", messages, sent);
    return { content: script.context?.()?.agentName === "main" ? script.caption : specialist.says, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" };
  };
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete,
    completeViaStream: complete,
    stream: (messages: Call["messages"], sent: Sent) => {
      record("stream", messages, sent);
      script.streamed += 1;
      return script.stream!(script.streamed);
    },
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    ...(await importOriginal<typeof import("../providers/index.js")>()),
    createChatProvider: () => provider,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
  };
});
vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../audit/logger.js", () => ({ logAudit: vi.fn() }));

const STAGE = "STAGE (a rule of this system";
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

async function* answer(text: string) {
  yield { type: "text_delta", content: text };
  yield { type: "done", finishReason: "stop", usage };
}
async function* delegate(task = "Read when the bus to Moosgrund leaves.") {
  yield { type: "tool_call_start", toolCallId: "call_1", toolName: "delegate_to_agent" };
  yield { type: "tool_call_delta", toolCallId: "call_1", argumentsDelta: JSON.stringify({ agentName: "timetable_reader", task }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}
async function* write() {
  yield { type: "tool_call_start", toolCallId: "write_1", toolName: "write_file" };
  yield { type: "tool_call_delta", toolCallId: "write_1", argumentsDelta: JSON.stringify({ path: "stops.txt", content: "A stop." }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}
async function* load(name: string) {
  yield { type: "tool_call_start", toolCallId: "load_1", toolName: "load_tool" };
  yield { type: "tool_call_delta", toolCallId: "load_1", argumentsDelta: JSON.stringify({ name }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}
async function* show(title: string, args: Record<string, unknown>) {
  yield { type: "tool_call_start", toolCallId: `show_${title}`, toolName: "show_on_stage" };
  yield { type: "tool_call_delta", toolCallId: `show_${title}`, argumentsDelta: JSON.stringify({ title, ...args }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}

/** What this repository ships, where some of the rules on answers are on that are off by default. */
const SHIPPED = (JSON5.parse(readFileSync(new URL("../../../../config/gateway/40-orchestration.jsonc", import.meta.url), "utf8")) as { orchestration: Record<string, unknown> }).orchestration;

async function loadRuntime(orchestration: Record<string, unknown> = {}, agents: Record<string, unknown> = { mainAssistant: { toolMode: "orchestration_only" } }) {
  const dir = mkdtempSync(join(tmpdir(), "sai-stage-turn-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    agents,
    subAgents: { timetable_reader: { description: "Reads timetables.", systemPrompt: "You read timetables.", tools: [], maxIterations: 2 } },
    orchestration,
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const [{ AgentSession }, { runTurn, forceSynthesis }, { runWithRequestContext, currentRequestContext }, { Stage }] = await Promise.all([
    import("../agent/session.js"), import("../agent/runtime.js"), import("../runtime/request-context.js"), import("../agent/stage.js"),
  ]);
  await import("../tools/show-on-stage.js");
  script.context = currentRequestContext;
  const session = new AgentSession({ channel: "test", workspacePath: dir, systemPrompt: "You are a test agent." });
  return { session, runTurn, forceSynthesis, runWithRequestContext, stage: new Stage() };
}

const text = (message: { content?: unknown }): string => (typeof message.content === "string" ? message.content : "");
/** Where the guidance stands in a prompt, and where the history ends. */
const placeOf = (call: Call) => ({
  guidance: call.messages.findIndex((message) => text(message).includes(STAGE)),
  lastHistory: call.messages.reduce((last, message, at) => (message.role === "system" ? last : at), -1),
});
const mainCalls = () => calls.filter((call) => call.via === "stream" && call.agentName === "main");

// The whole runtime is loaded here once, so that no test's own time limit has to cover it.
beforeAll(async () => { await import("../agent/runtime.js"); }, 180_000);

afterEach(async () => {
  calls.length = 0;
  script.streamed = 0;
  script.caption = "At nine.";
  specialist.says = "The bus to Moosgrund leaves at nine.";
  delete process.env["SAI_CONFIG_PATH"];
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
});

const MESSAGE = "When does the bus to Moosgrund leave?";
/** One good sentence, longer than what the rules on short answers leave alone anyway (enforceDelegateCoverage). */
const CAPTION = "There are twenty stops on the line to Moosgrund, and the first one is reached at ten past nine.";
const TIMETABLE = Array.from({ length: 20 }, (_, at) => `- Stop ${at + 1} of the line to Moosgrund is reached at ${at + 10} minutes past nine, on every weekday, from platform B of the station.`).join("\n");
const withoutTools = () => calls.filter((call) => call.via === "complete" && call.agentName === "main");
/** What the assistant was told at the end of its calls without tools. */
const told = (): string => withoutTools().map((call) => text(call.messages.at(-1)!)).join("\n");

describe("a turn with a stage", () => {
  it("offers its assistant the tool and says what can be shown, a specialist's answer as well, and offers the specialist neither", async () => {
    const { session, runTurn, stage } = await loadRuntime();
    script.stream = (call) => (call === 1 ? delegate() : answer("At nine."));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });

    const main = mainCalls();
    expect(main.length).toBeGreaterThanOrEqual(2);
    for (const call of main) {
      const { guidance, lastHistory } = placeOf(call);
      expect(guidance).toBeGreaterThan(lastHistory);
      // First: a prompt that begins like a chat's would push the chat's out of the model server's memory.
      expect(call.tools.indexOf("show_on_stage")).toBe(0);
      expect(call.tools.length).toBeGreaterThan(1);
    }
    expect(text(main[0]!.messages[placeOf(main[0]!).guidance]!)).not.toContain("Results you can show");
    expect(text(main[1]!.messages[placeOf(main[1]!).guidance]!)).toMatch(/instead of writing them out:\nr1 delegate_to_agent/);
    const specialist = calls.filter((call) => call.agentName === "timetable_reader");
    expect(specialist.length).toBeGreaterThan(0);
    for (const call of specialist) {
      expect(call.stage).toBeUndefined();
      expect(call.stageResults).toBe(stage.results);
      expect(call.tools).not.toContain("show_on_stage");
      expect(call.messages.map(text).join("\n")).not.toContain(STAGE);
    }
  });

  it("stays the first tool when another one is loaded into the running turn", async () => {
    const { session, runTurn, stage } = await loadRuntime({}, { mainAssistant: { toolMode: "hybrid" }, performance: { leanToolCatalog: true } });
    await import("../tools/filesystem.js");
    script.stream = (call) => (call === 1 ? load("read_file") : answer("At nine."));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(mainCalls().map(({ tools }) => tools.includes("read_file"))).toEqual([false, true]);
    expect(mainCalls().map(({ tools }) => tools[0])).toEqual(["show_on_stage", "show_on_stage"]);
  });

  it.each([
    ["a finding", "The bus to Moosgrund leaves at nine, from stop B, and takes forty minutes. It runs on every weekday."],
    ["a question back", "Please confirm which stop you want: the bus to Moosgrund leaves from stop A and from stop B."],
  ])("shows what a specialist came back with: %s", async (_, says) => {
    const { session, runTurn, stage } = await loadRuntime();
    specialist.says = says;
    script.stream = (call) => (call === 1 ? delegate() : call === 2 ? show("Bus", { kind: "output", source: "r1" }) : answer("At nine."));
    const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(stage.withShown("")).toContain("leaves");
    expect(response).toBe("At nine.");
    expect(mainCalls()).toHaveLength(3);
  });

  it("takes several things shown one after the other for no loop, and ends when they do not", async () => {
    const { session, runTurn, stage } = await loadRuntime();
    script.stream = (call) => (call <= 4 ? show(`Part ${call}`, { kind: "statement", text: `Stop number ${call}.` }) : answer("Four parts."));
    const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(response).toBe("Four parts.");
    expect(stage.withShown("")).toMatch(/Stop number 1\.[^]*Stop number 4\./);

    script.streamed = 0;
    script.stream = (call) => show(`Again ${call}`, { kind: "statement", text: `Once more, ${call}.` });
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage: stage });
    expect(script.streamed).toBeLessThan(10);
  });

  it.each([
    ["more than there is room for", { kind: "statement", text: "A stop." }],
    ["what cannot be shown", { kind: "statement" }],
  ])("ends with the assistant's own sentence when it goes on showing %s, not with a specialist's text", async (_, args) => {
    const { session, runTurn, stage } = await loadRuntime();
    specialist.says = TIMETABLE;
    script.caption = CAPTION;
    script.stream = (call) => (call === 1 ? delegate() : show(`Part ${call}`, { ...args, ...("text" in args ? { text: `Stop ${call}.` } : {}) }));
    const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(response).toBe(CAPTION);
    expect(told()).toContain("Nothing more can be put on the stage");
    expect(script.streamed).toBeLessThan(10);
  });

  it("keeps the one sentence beside a long list, and asks for no answer with every line of it", async () => {
    const { session, runTurn, stage } = await loadRuntime();
    specialist.says = TIMETABLE;
    script.caption = TIMETABLE;
    script.stream = (call) => (call === 1 ? delegate() : call === 2 ? show("Stops", { kind: "output", source: "r1" }) : answer(CAPTION));
    const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(response).toBe(CAPTION);
    expect(told()).toBe("");
    expect(stage.withShown("")).toContain("Stop 20 of the line");
  });

  it("asks for that sentence when the assistant goes on delegating, and does not send the specialist's list", async () => {
    const { session, runTurn, stage } = await loadRuntime();
    specialist.says = TIMETABLE;
    script.caption = CAPTION;
    script.stream = () => delegate();
    const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(response).toBe(CAPTION);
    // Once: that it is short is no reason to ask again.
    expect(withoutTools()).toHaveLength(1);
    expect(script.streamed).toBeLessThan(10);
  });

  it("lets a short answer stand after a forced synthesis, and takes a short one for a raw dump", async () => {
    const { session, runTurn, runWithRequestContext, stage } = await loadRuntime();
    specialist.says = TIMETABLE;
    script.stream = (call) => (call === 1 ? delegate() : answer(CAPTION));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    const [{ applyTerminalResponseGuards }, { classifyDeliverableIntent }] = await Promise.all([import("../agent/turn-finalize-guards.js"), import("../agent/deliverable-intent.js")]);
    const guarded = async (rawResponse: string, context: object) => {
      let asked = 0;
      const response = await runWithRequestContext(context, () => applyTerminalResponseGuards({
        signal: new AbortController().signal, session, provider: {}, userMessage: MESSAGE, toolContext: { sessionId: session.id, workspacePath: session.getWorkspacePath() },
        deliverableIntent: classifyDeliverableIntent(MESSAGE), initialDynamicGuidance: null, rawResponse, iterationCount: 2, effectiveToolIterations: 2,
        terminalFinishReason: "stop", toolCallsRequested: 1, turnStartedAtMs: Date.now(), currentTurnHasExecutableOrchestration: true, forcedSynthesisFired: true,
        consecutiveDelegationFailures: 0, turnToolCallCounts: new Map([["delegate_to_agent", 1]]), turnShareFindingCount: 0, turnKnowledgeBaseSourceUrls: new Set<string>(),
        workflowRunCompletedThisTurn: false, releasedWithoutResearchEvidence: false, autoResearchAnswer: null, outputScan: { safe: true, redacted: rawResponse },
        getTurnDelegationCount: () => 1, getQaCorrectiveBuildUsed: () => false, incrementDelegationCount: () => undefined, guardrailEvents: [],
        finalizeUserFacingAssistantResponse: async (raw: string) => raw, forceSynthesis: async () => { asked += 1; return "At ten past nine."; },
        collectTurnArtifactAttachments: () => [], elsewhere: { fileIsMissing: async (_answer: string, wantsFile: boolean) => wantsFile, nothingToBuildHere: async () => false }, runQaDeliveryGate: async () => ({}), runDeliverableConsistencyGate: async () => ({}),
        runCorrectiveBuild: async () => null, runCorrectiveReroute: async () => null, logWarn: () => undefined,
      } as never));
      return { response, asked };
    };
    expect(await guarded(CAPTION, { stage })).toEqual({ response: CAPTION, asked: 0 });
    const dump = Array.from({ length: 6 }, (_, at) => `- auto_stop_${at}a${at}: "Stop ${at} is reached at ${at} past nine."`).join("\n");
    expect(await guarded(dump, { stage })).toEqual({ response: "At ten past nine.", asked: 1 });
    // In a chat both count as too little.
    expect((await guarded(CAPTION, {})).response).toContain("Stop 20 of the line");
  });

  // Every rule that sends what a specialist found where the answer is missing or looks like none, one by one.
  describe.each([["with the settings as shipped", SHIPPED], ["with the settings' defaults", {}]])("%s", (_, orchestration) => {
    const PARTIAL = `<final_answer status="partial">\n${TIMETABLE}\n</final_answer>`;
    const SHORT = "The first stop is reached at ten past nine.";
    const CANNOT = "I can't tell you when it leaves on Sundays, the timetable only has the weekdays.";
    // In the language of the installation: the question is too short to tell its own by.
    const NOT_WRITTEN = "Der Lauf endete, bevor eine Antwort geschrieben war. Was er gefunden hat, kannst du dir zeigen lassen.";
    const shown = (call: number) => (call === 1 ? delegate() : call === 2 ? show("Stops", { kind: "output", source: "r1" }) : answer(SHORT));
    const goesOnShowing = (call: number) => (call === 1 ? delegate() : show(`Part ${call}`, { kind: "statement", text: `Stop ${call}.` }));

    it.each([
      // As shipped, the answer is asked for again, to say what is missing.
      ["after a specialist got only part of it", { says: PARTIAL, stream: shown, caption: CANNOT }, orchestration["failedResearchHonestyBackstop"] ? CANNOT : SHORT],
      ["when nothing comes of asking again", { says: PARTIAL, stream: shown, caption: "" }, SHORT],
      ["that begins with what it cannot say", { says: TIMETABLE, stream: goesOnShowing, caption: CANNOT }, CANNOT],
      ["or says that there is none", { says: TIMETABLE, stream: goesOnShowing, caption: "" }, NOT_WRITTEN],
      ["after the model broke off", { says: TIMETABLE, stream: (call: number) => { if (call > 1) throw new Error("socket hang up"); return delegate(); }, caption: "" }, NOT_WRITTEN],
    ])("answers in the assistant's own sentence %s", async (_name, { says, stream, caption }, expected) => {
      const { session, runTurn, stage } = await loadRuntime(orchestration);
      specialist.says = says;
      script.caption = caption;
      script.stream = stream;
      const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
      expect(response).toBe(expected);
      expect(script.streamed).toBeLessThan(10);
    });

    /** Its results name a next step, and so do not end the delegating by themselves. */
    const stillAtIt = async (metadata: object = {}, result: object = {}) => {
      const { registerTool } = await import("../tools/registry.js");
      const tasks: string[] = [];
      registerTool({
        name: "delegate_to_agent", description: "Delegate to a specialist.", parameters: { type: "object", properties: {} },
        execute: async (args: Record<string, unknown>) => {
          tasks.push(`${String(args["task"])}\n${String(args["context"] ?? "")}`);
          return { success: true, output: `${TIMETABLE}\n\nNext step: read the timetable of the way back before deciding whether to stop here.`, metadata: { agentName: "timetable_reader", ...metadata }, ...result };
        },
      });
      return tasks;
    };

    it.each([
      ["the same task again", () => delegate(), {}, 3],
      ["the same task in other words", (call: number) => delegate(`Read the timetable, attempt ${call}.`), { reused: true }, 2],
      ["one task after another", (call: number) => delegate(`Read stop ${call} of the timetable.`), {}, 6],
    ])("answers in the assistant's own sentence after %s, as soon as a chat would end", async (_name, stream, metadata, asked) => {
      const { session, runTurn, stage } = await loadRuntime(orchestration);
      const tasks = await stillAtIt(metadata);
      script.caption = SHORT;
      script.stream = stream;
      const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
      expect(response).toBe(SHORT);
      expect(tasks).toHaveLength(Math.min(asked, 5));
      expect(script.streamed).toBe(asked);
      expect(told()).not.toContain("NOTHING was created or changed");

      const chat = await loadRuntime(orchestration);
      await stillAtIt(metadata);
      script.streamed = 0;
      await chat.runTurn({ session: chat.session, userMessage: MESSAGE, userWords: MESSAGE });
      expect(script.streamed).toBe(asked);
    });

    it("ends it in the middle of a plan as well", async () => {
      const { session, runTurn, stage } = await loadRuntime({ ...orchestration, planDrivenContinuation: true });
      const { persistTurnPlan, normalizeTurnPlan } = await import("../agent/turn-plan.js");
      const steps = Array.from({ length: 5 }, (_, at) => ({ id: `s${at + 1}`, kind: "delegate", agent: "timetable_reader", description: `Read part ${at + 1}` }));
      await stillAtIt({ reused: true }, { output: TIMETABLE });
      script.caption = SHORT;
      script.stream = async function* (call) {
        // Within the turn: one of an earlier turn is put away when it begins.
        if (call === 1) await persistTurnPlan(session.id, normalizeTurnPlan({ objective: "Read the timetable", steps })!);
        yield* delegate(`Read the timetable, attempt ${call}.`);
      };
      const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
      expect(response).toBe(SHORT);
      expect(script.streamed).toBe(2);
    });

    it("does not have it said that nothing was done where a specialist has worked and another call is turned away", async () => {
      const { session, runTurn, stage } = await loadRuntime(orchestration);
      await stillAtIt({}, { output: "I have moved 50 mails to the archive. Next step: move the rest." });
      script.caption = SHORT;
      script.stream = (call) => (call === 1 ? delegate() : write());
      const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
      expect(response).toBe(SHORT);
      expect(told()).not.toContain("NOTHING was created or changed");
    });

    it.each([
      ["the assistant's own words", "The timetable does not answer at the moment.", "The timetable does not answer at the moment."],
      ["one fixed sentence without them", "", "Das hat nicht geklappt: Dieser Lauf hat nichts ergeben, was ich belegen kann. Soll ich es noch einmal versuchen?"],
    ])("says in %s that nothing came of it", async (_name, caption, expected) => {
      const { session, runTurn, stage } = await loadRuntime({ ...orchestration, failedResearchHonestyBackstop: true });
      await stillAtIt({}, { success: false, output: "", error: "The timetable service is down." });
      script.caption = caption;
      script.stream = (call) => (call === 1 ? delegate() : answer("Das hat leider nicht geklappt, der Fahrplan antwortet gerade nicht."));
      const { response } = await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
      expect(response).toBe(expected);
    });

    it("has a file built from what was found, not from the one sentence about it", async () => {
      const { session, runTurn, stage } = await loadRuntime(orchestration);
      const tasks = await stillAtIt();
      script.caption = SHORT;
      script.stream = (call) => delegate(`Read stop ${call} of the timetable.`);
      const wanted = "Create an HTML page with the timetable of the bus to Moosgrund.";
      await runTurn({ session, userMessage: wanted, userWords: wanted, stage });
      expect(tasks.find((task) => task.startsWith("BUILD TASK"))).toContain("Stop 20 of the line");
    });
  });

  it("says that nothing was done where another call was turned away as well", async () => {
    const { session, runTurn, stage } = await loadRuntime();
    script.stream = (call) => (call === 1 ? write() : show("Stops", { kind: "statement" }));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    expect(told()).toContain("NOTHING was created or changed");
    expect(told()).not.toContain("Nothing more can be put on the stage");
  });

  it("does not speak of a stage in a chat, where the assistant only remembers the tool", async () => {
    const { session, runTurn } = await loadRuntime();
    script.stream = () => show("Stops", { kind: "statement", text: "A stop." });
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE });
    expect(told()).not.toBe("");
    expect(told()).not.toContain("on the stage");
  });

  it("does not show again what an earlier call showed when that call's result is served a second time", async () => {
    // A plan recorded twice put the first version of its draft back over the one the person had asked for.
    const { session, runTurn, stage } = await loadRuntime();
    script.stream = (call) => (call <= 2 ? show("Bus", { kind: "statement", text: "Leaves at nine." }) : answer("At nine."));
    const shown: unknown[] = [];
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage, onToolResult: (_id: string, _name: string, _result: string, metadata?: Record<string, unknown>) => { shown.push(metadata); } });
    expect(shown).toEqual([{ stageSurface: expect.objectContaining({ id: "st1" }) }, {}]);
    expect(metadataServedAgain({ steps: 2, stageSurfaces: [{ id: "st1" }] })).toEqual({ steps: 2 });
  });

  it("has what the assistant wrote there whole before its next call, and in its next turn", async () => {
    const { session, runTurn, stage } = await loadRuntime();
    const letter = `Dear neighbour, ${"the bus leaves at nine. ".repeat(8)}Yours, Ada`;
    script.stream = (call) => (call === 1 ? show("Letter", { kind: "draft", to: "the neighbour", text: letter }) : answer("Here is the letter."));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    await runTurn({ session, userMessage: "Shorter, please.", userWords: "Shorter, please.", stage });
    expect(mainCalls().map((call) => call.messages.map(text).join("\n").split(letter).length - 1)).toEqual([0, 1, 1]);
    // Among the rules it would crowd them out, and be read as one.
    expect(mainCalls().flatMap((call) => call.messages).filter((message) => message.role === "system" && text(message).includes(letter))).toEqual([]);
  });

  it("logs which surface it showed, not what stands on it", async () => {
    const { logAudit } = await import("../audit/logger.js");
    const { session, runTurn, stage } = await loadRuntime();
    script.stream = (call) => (call === 1 ? show("Bus", { kind: "statement", text: "Leaves at nine from stop B." }) : answer("At nine."));
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE, stage });
    const logged = vi.mocked(logAudit).mock.calls.filter(([type, data]) => type === "tool_call_completed" && data?.["tool"] === "show_on_stage");
    expect(logged).toHaveLength(1);
    expect(logged[0]![1]).toMatchObject({ metadata: { stageSurface: { id: "st1", kind: "statement", chars: 27 } } });
    expect(JSON.stringify(logged)).not.toContain("stop B");
    expect(JSON.stringify(session.getHistory())).toContain("stop B");
  });

  it("leaves a turn nested in it without the stage, but notes what its tools return", async () => {
    const { session, runTurn, runWithRequestContext, stage } = await loadRuntime();
    script.stream = () => answer("At nine.");
    await runWithRequestContext({ callSite: "main_turn", stage, stageResults: stage.results }, () => runTurn({ session, userMessage: MESSAGE }));
    expect(mainCalls().length).toBeGreaterThan(0);
    for (const call of mainCalls()) {
      expect(call.stage).toBeUndefined();
      expect(call.stageResults).toBe(stage.results);
      expect(call.tools).not.toContain("show_on_stage");
      expect(placeOf(call).guidance).toBe(-1);
    }
  });

  it("leaves an ordinary chat as it was", async () => {
    const { session, runTurn } = await loadRuntime();
    script.stream = () => answer("At nine.");
    await runTurn({ session, userMessage: MESSAGE, userWords: MESSAGE });
    expect(mainCalls().length).toBeGreaterThan(0);
    for (const call of mainCalls()) {
      expect(call.stageResults).toBeUndefined();
      expect(call.tools).not.toContain("show_on_stage");
      expect(placeOf(call).guidance).toBe(-1);
    }
  });

  it("has a forced synthesis answer in a sentence too, without naming a tool it has not", async () => {
    const { session, forceSynthesis, runWithRequestContext, stage } = await loadRuntime();
    session.addMessage({ role: "user", content: MESSAGE });
    session.addMessage({ role: "assistant", content: "…" });
    session.addMessage({ role: "tool", content: "evidence: line 4 to Moosgrund, 09:00" });
    const synthesize = async (context: object): Promise<string> => {
      await runWithRequestContext(context, () => forceSynthesis(session, {} as never, new AbortController().signal, "Write the final answer."));
      return text(calls.at(-1)!.messages.at(-1)!);
    };
    expect(await synthesize({ stage })).toContain(STAGE);
    expect(await synthesize({ stage })).not.toContain("show_on_stage");
    expect(await synthesize({})).not.toContain(STAGE);
  });
});
