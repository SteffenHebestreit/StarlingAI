import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "../runtime/accounts.js";

/**
 * A WARM-UP READS THE TURN'S OWN PROMPT, ON THE WIRE (agent/cache-warmer.ts).
 *
 * The other tests of the warm-keeper compare what it and the turn hand the provider. That was the same, and
 * the turns were cold all the same: the warm-ups asked for no thinking, and Qwen4's chat template opens the
 * prompt with the thinking level. So this compares the request bodies the real provider (LMStudioProvider)
 * sends for a turn and for the warm-ups, as the model server turns them into a prompt. Only the SDK's client
 * is replaced.
 */
type Body = Record<string, unknown> & { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }>; stream?: boolean };

const wire = vi.hoisted(() => ({ bodies: [] as unknown[], callers: [] as unknown[], answered: 0, hold: undefined as Promise<void> | undefined }));

vi.mock("openai", () => {
  async function* answer() {
    yield { choices: [{ index: 0, delta: { content: "It leaves at nine." }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  }
  class FakeOpenAI {
    chat = {
      completions: {
        create: async (body: Body) => {
          wire.bodies.push(body);
          if (body.stream) return answer();
          wire.callers.push((await import("../runtime/request-context.js")).currentIdentity());
          await wire.hold;
          wire.answered += 1;
          return { choices: [{ message: { content: "ok", tool_calls: [] }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
        },
      },
    };
    models = { list: async () => ({ data: [] }) };
    embeddings = { create: async () => ({ data: [] }) };
  }
  return { default: FakeOpenAI, OpenAI: FakeOpenAI };
});
const claudeCalls = vi.hoisted(() => vi.fn());
vi.mock("../providers/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/anthropic.js")>()),
  AnthropicProvider: class {
    async complete(...args: unknown[]) {
      claudeCalls(...args);
      return { content: "ok", tool_calls: [], usage: { promptTokens: 0, completionTokens: 1, totalTokens: 1 }, finishReason: "stop" };
    }
  },
}));
vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../guardrails/moderation.js", () => ({
  moderateInputText: vi.fn(async () => null),
  moderateToolResultText: vi.fn(async () => null),
}));

const QUESTION = "When does the bus leave?";
/** Names an artifact, so the turn carries the orchestration module behind the base prompt. */
const BUILD = "Create a short presentation about the bus timetable";

let dir: string | undefined;

/** The keeper and the runtime of a gateway that has just been started with this model. */
async function gateway(primary: string, { disabledTools = [], ...more }: { disabledTools?: string[]; auth?: { enabled: boolean }; effort?: { default: string } } = {}) {
  dir = mkdtempSync(join(tmpdir(), "sai-warm-wire-"));
  const configPath = join(dir, "starlingai.json");
  const configure = (keeper: boolean) => writeFileSync(configPath, JSON.stringify({
    agents: {
      defaults: { model: { primary, promptCache: true, enableThinking: true } },
      mainAssistant: { toolMode: "orchestration_only" },
      performance: { splitOrchestrationPrompt: true, promptCacheWarmKeeper: keeper, promptCacheWarmForcedHeads: true },
    },
    orchestration: { stableToolBlock: "freeze" },
    tools: { disabledTools },
    subAgents: { probe_agent: { description: "Finds things.", systemPrompt: "You find things.", tools: ["read_file"] } },
    workspacePath: dir,
    ...more,
  }), "utf8");
  configure(true);
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();
  await import("../tools/register-builtins.js");
  // One after the other: these modules import each other.
  const warmer = await import("../agent/cache-warmer.js");
  const { AgentSession } = await import("../agent/session.js");
  const { runTurn } = await import("../agent/runtime.js");
  const { Stage } = await import("../agent/stage.js");
  /** The first request of a turn in a new conversation. */
  async function firstRequest(userMessage: string, stage?: "stage", who: Identity = {}): Promise<Body> {
    const from = wire.bodies.length;
    await runTurn({ session: new AgentSession({ channel: "test", workspacePath: dir!, ...who }), userMessage, ...(stage ? { stage: new Stage() } : {}) });
    const first = (wire.bodies.slice(from) as Body[]).find(({ stream, tools }) => stream && (tools?.length ?? 0) > 10);
    expect(first, "the turn made no main call").toBeDefined();
    return first!;
  }
  async function switchOff(): Promise<void> {
    configure(false);
    (await import("../config/loader.js")).resetConfigForTests();
  }
  /** Somebody gives their assistant a name of their own. */
  async function callIt(name: string, who: Identity): Promise<void> {
    const { runWithRequestContext } = await import("../runtime/request-context.js");
    const { setMainAssistantName } = await import("../personality/service.js");
    runWithRequestContext({ identity: who }, () => setMainAssistantName(name, "user"));
  }
  return { warmer, firstRequest, switchOff, callIt };
}

const warmUps = (): Body[] => (wire.bodies as Body[]).filter(({ stream, messages }) => !stream && messages.at(-1)?.content === ".");
const settled = async (count: number): Promise<void> => {
  await vi.waitFor(() => expect(warmUps().length).toBeGreaterThanOrEqual(count), { timeout: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 30));
};
const hasStage = ({ tools }: Body): boolean => tools!.some((tool) => tool.function.name === "show_on_stage");
const systemOf = ({ messages }: Body): string => String(messages.filter(({ role }) => role === "system").at(-1)?.content ?? "");
/** Which head it is: the chat's or the stage's, and whether the module follows the base prompt. */
const kind = (body: Body): string => `${hasStage(body) ? "stage" : "chat"}${systemOf(body).includes("## Orchestration Strategy") ? "+module" : ""}`;

/** The prompt as a chat template writes it: the thinking level where it stands in front, the tools, the messages. */
const promptOf = (body: Body, messages = body.messages): string => [
  JSON.stringify([body["reasoning_effort"], body["chat_template_kwargs"]]), JSON.stringify(body.tools),
  ...messages.map(({ role, content }) => `<${role}>${String(content)}`),
].join("\n");
/** What a warm-up leaves in the server's cache for others: its prompt up to its own user message. */
const readAhead = (body: Body): string => promptOf(body, body.messages.slice(0, -1));
/** How many characters of the turn's prompt one of the warm-ups has read. */
const found = (turn: Body, warm: readonly Body[]): number =>
  Math.max(0, ...warm.map(readAhead).filter((head) => promptOf(turn).startsWith(head)).map(({ length }) => length));

afterEach(async () => {
  vi.useRealTimers();
  wire.bodies.length = 0;
  wire.callers.length = 0;
  wire.answered = 0;
  wire.hold = undefined;
  claudeCalls.mockReset();
  delete process.env["SAI_CONFIG_PATH"];
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  if (dir) { rmSync(dir, { recursive: true, force: true }); dir = undefined; }
});

describe("a warm-up's prompt is the beginning of the turn's", () => {
  it.each([
    ["Qwen4, whose prompt opens with the thinking level", "lmstudio/qwen4-35b-a3b"],
    ["gpt-oss, whose level is a system line", "lmstudio/gpt-oss-20b"],
    ["Qwen3.6, whose switch stands behind the last message", "lmstudio/qwen3.6-35b-a3b"],
  ])("on %s", async (_which, primary) => {
    const { warmer, firstRequest } = await gateway(primary);
    warmer.startCacheWarmer();
    warmer.markStageOpen();
    await settled(4);
    warmer.stopCacheWarmer();
    const warm = warmUps();
    expect(warm.map(kind)).toEqual(["chat", "chat+module", "stage", "stage+module"]);
    expect(warm.map((body) => body["max_tokens"])).toEqual([1, 1, 1, 1]);

    const turns = [await firstRequest(QUESTION), await firstRequest(BUILD), await firstRequest(QUESTION, "stage"), await firstRequest(BUILD, "stage")];
    expect(turns.map(kind)).toEqual(["chat", "chat+module", "stage", "stage+module"]);
    for (const [index, turn] of turns.entries()) {
      // All of it that every such turn has: the tools and the system text up to the date.
      expect(found(turn, warm), kind(turn)).toBe(readAhead(warm[index]!).length);
    }
    // What the server found before: the chat's heads only, and on Qwen4 none that any turn sends.
    const before = warm.filter((body) => !hasStage(body)).map((body) => ({ ...body, reasoning_effort: "none" }));
    if (primary.includes("qwen4")) expect(turns.map((turn) => found(turn, before))).toEqual([0, 0, 0, 0]);
    expect(turns.slice(2).map((turn) => found(turn, warm.filter((body) => !hasStage(body))))).toEqual([0, 0]);
  }, 60_000);
});

describe("whose prompt is read ahead", () => {
  const INES: Identity = { userId: "ines", account: "ines-0123456789abcdef" };
  const TARIK: Identity = { userId: "tarik", account: "tarik-0123456789abcdef" };
  const named = (body: Body): string | undefined => /Aurora|Borealis/.exec(systemOf(body))?.[0];

  it("the one of whoever opened the stage, with the name they gave their assistant", async () => {
    const { warmer, firstRequest, callIt } = await gateway("lmstudio/qwen4-35b-a3b", { auth: { enabled: true } });
    await callIt("Aurora", INES);
    warmer.startCacheWarmer();
    await settled(2);
    // Nobody is known as the gateway starts.
    expect(warmUps().map(named)).toEqual([undefined, undefined]);
    warmer.markStageOpen(INES);
    await settled(4);
    warmer.stopCacheWarmer();
    const warm = warmUps();
    expect(warm.map(named)).toEqual([undefined, undefined, "Aurora", "Aurora"]);
    // Read, not asked: the calls go out in nobody's name, and count against nobody.
    expect(wire.callers).toEqual([undefined, undefined, undefined, undefined]);

    const hers = await firstRequest(QUESTION, "stage", INES);
    expect(named(hers)).toBe("Aurora");
    expect(found(hers, warm)).toBe(readAhead(warm[2]!).length);
    // Somebody without a name for it begins with the other prompt.
    expect(found(hers, warm.slice(0, 2))).toBe(0);
  }, 60_000);

  it("and after a pause the one of whoever wrote last, a job of the runtime's in between not counted", async () => {
    const { warmer, firstRequest, callIt } = await gateway("lmstudio/qwen4-35b-a3b", { auth: { enabled: true } });
    await callIt("Aurora", INES);
    await callIt("Borealis", TARIK);
    warmer.startCacheWarmer();
    await settled(2);
    await firstRequest(QUESTION, undefined, INES);
    await firstRequest(QUESTION, undefined, TARIK);
    const from = warmUps().length;
    vi.useFakeTimers();
    warmer.markOrchestratorActivity();
    warmer.markOrchestratorIdle({ userId: "nightly", principal: "synthetic" });
    warmer.markOrchestratorActivity();
    warmer.markOrchestratorIdle();
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    warmer.stopCacheWarmer();
    expect(warmUps().slice(from).map(named)).toEqual(["Borealis", "Borealis"]);
  }, 60_000);

  it.each(["low", "medium", "high"])("at the level of a turn nobody chose one for, with %s as the default", async (level) => {
    const { warmer, firstRequest } = await gateway("lmstudio/qwen4-35b-a3b", { effort: { default: level } });
    warmer.startCacheWarmer();
    await settled(2);
    warmer.stopCacheWarmer();
    const warm = warmUps();
    const turn = await firstRequest(QUESTION);
    expect([warm[0]!["reasoning_effort"], warm[0]!["chat_template_kwargs"]]).toEqual([turn["reasoning_effort"], turn["chat_template_kwargs"]]);
    expect(found(turn, warm)).toBe(readAhead(warm[0]!).length);
  }, 60_000);
});

describe("the chat's prompt and the stage's", () => {
  it("differ from the first tool on, so that a model server keeps both", async () => {
    const { warmer, firstRequest } = await gateway("lmstudio/qwen4-35b-a3b");
    warmer.startCacheWarmer();
    warmer.markStageOpen();
    await settled(4);
    warmer.stopCacheWarmer();
    const bodies = [...warmUps(), await firstRequest(QUESTION), await firstRequest(QUESTION, "stage")];
    for (const body of bodies) {
      expect(body.tools!.map((tool) => tool.function.name).indexOf("show_on_stage")).toBe(hasStage(body) ? 0 : -1);
    }
    const [chat, stage] = bodies.slice(-2).map((body) => promptOf(body));
    let shared = 0;
    while (chat![shared] === stage![shared]) shared += 1;
    expect(shared).toBeLessThan(200);
    // What they share otherwise is nearly all of it.
    expect(chat!.length).toBeGreaterThan(20_000);
  }, 60_000);
});

describe("when the heads are read ahead", () => {
  it("the stage's once a page with one is open, and only the first time", async () => {
    const { warmer } = await gateway("lmstudio/qwen4-35b-a3b");
    warmer.startCacheWarmer();
    await settled(2);
    expect(warmUps().map(kind)).toEqual(["chat", "chat+module"]);
    warmer.markStageOpen();
    await settled(4);
    expect(warmUps().slice(2).map(kind)).toEqual(["stage", "stage+module"]);
    // It comes back with every connection of the page.
    warmer.markStageOpen();
    await settled(4);
    expect(warmUps()).toHaveLength(4);
    warmer.stopCacheWarmer();
  }, 60_000);

  it("the stage's behind the chat's when it opens while those are still being read", async () => {
    const { warmer } = await gateway("lmstudio/qwen4-35b-a3b");
    let goOn = (): void => {};
    wire.hold = new Promise((resolve) => { goOn = resolve; });
    warmer.startCacheWarmer();
    await vi.waitFor(() => expect(warmUps()).toHaveLength(1));
    warmer.markStageOpen();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(warmUps()).toHaveLength(1);
    goOn();
    await settled(4);
    expect(warmUps().map(kind)).toEqual(["chat", "chat+module", "stage", "stage+module"]);
    warmer.stopCacheWarmer();
  }, 60_000);

  it("the stage's as well once a turn came from one", async () => {
    const { warmer, firstRequest } = await gateway("lmstudio/qwen4-35b-a3b");
    const labels = () => warmer.collectWarmHeads().map(({ label }) => label);
    await firstRequest(QUESTION);
    expect(labels()).toEqual(["full", "full_module"]);
    await firstRequest(QUESTION, "stage");
    expect(labels()).toEqual(["full", "full_module", "stage", "stage_module"]);
    // A chat beside it changes nothing about that.
    await firstRequest(QUESTION);
    expect(labels()).toEqual(["full", "full_module", "stage", "stage_module"]);
  }, 60_000);

  it("no second time for a stage whose tool is switched off: its turns send the chat's", async () => {
    const { warmer, firstRequest } = await gateway("lmstudio/qwen4-35b-a3b", { disabledTools: ["show_on_stage"] });
    warmer.startCacheWarmer();
    warmer.markStageOpen();
    await settled(2);
    expect(warmUps().map(kind)).toEqual(["chat", "chat+module"]);
    warmer.stopCacheWarmer();
    expect(kind(await firstRequest(QUESTION, "stage"))).toBe("chat");
  }, 60_000);

  it.each([["never on", 0], ["switched off while it ran", 2], ["stopped", 2]])("none for a stage that opens when the keeper was %s", async (how, before) => {
    const { warmer, switchOff } = await gateway("lmstudio/qwen4-35b-a3b");
    if (how === "never on") await switchOff();
    warmer.startCacheWarmer();
    await settled(before);
    if (how === "switched off while it ran") await switchOff();
    if (how === "stopped") warmer.stopCacheWarmer();
    warmer.markStageOpen();
    await settled(before);
    expect(warmUps()).toHaveLength(before);
    warmer.stopCacheWarmer();
  }, 60_000);

  it("again half an hour after the last turn and not sooner, with the stage's if it came from one", async () => {
    const { warmer } = await gateway("lmstudio/qwen4-35b-a3b");
    warmer.startCacheWarmer();
    await settled(2);
    vi.useFakeTimers();
    const minutes = async (count: number) => { await vi.advanceTimersByTimeAsync(count * 60_000); };
    warmer.markOrchestratorActivity();
    warmer.markOrchestratorIdle();
    await minutes(29);
    expect(warmUps()).toHaveLength(2);
    // The next turn begins the wait anew.
    warmer.markOrchestratorActivity({ stage: true });
    warmer.markOrchestratorIdle();
    await minutes(29);
    expect(warmUps()).toHaveLength(2);
    await minutes(2);
    expect(warmUps().slice(2).map(kind)).toEqual(["chat", "chat+module", "stage", "stage+module"]);
    await minutes(120);
    expect(warmUps()).toHaveLength(6);
    warmer.stopCacheWarmer();
  }, 60_000);

  it("never on a Claude model, where each would be paid for and gone in minutes", async () => {
    const { warmer } = await gateway("anthropic/claude-opus-5-6");
    warmer.startCacheWarmer();
    warmer.markStageOpen();
    await new Promise((resolve) => setTimeout(resolve, 100));
    warmer.stopCacheWarmer();
    expect(claudeCalls).not.toHaveBeenCalled();
    expect(warmUps()).toHaveLength(0);
  }, 60_000);
});
