/**
 * Whole turns whose work is on another machine (agent/work-elsewhere.ts): the main assistant is told which computers
 * the person linked, and a turn that has worked on one takes "no file here" neither for a false report nor for a
 * reason to build something here. The model is scripted; the specialist reports the tools it called.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const COMPUTERS = "THE USER'S OWN COMPUTERS";
const REPORT = "The new line stands in notiz.txt and the file is saved.";
const DONE = "Die Zeile steht jetzt in der Datei notiz.txt, die Datei ist gespeichert.";

type Messages = Array<{ role: string; content?: unknown }>;
const model = vi.hoisted(() => ({
  /** What each streamed call of the main assistant was sent. */
  sent: [] as Messages[],
  stream: undefined as undefined | ((call: number) => AsyncGenerator<unknown>),
  /** What it answers where a guard has it word the answer anew. */
  anew: "",
}));
const specialist = vi.hoisted(() => ({ ran: [] as string[], tools: [] as string[] }));
const audited = vi.hoisted(() => [] as unknown[]);

vi.mock("../providers/index.js", async (importOriginal) => {
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const complete = async () => ({ content: model.anew, tool_calls: [], usage, finishReason: "stop" });
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete,
    completeViaStream: complete,
    stream: (messages: Messages) => model.stream!(model.sent.push([...messages])),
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
vi.mock("../audit/logger.js", () => ({ logAudit: (_event: string, data?: { type?: unknown }) => { audited.push(data?.type); } }));
vi.mock("../agent/sub-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/sub-agent.js")>()),
  runSubAgentWithStats: async ({ agentName }: { agentName: string }) => {
    specialist.ran.push(agentName);
    const tools = agentName === "computer_use_agent" ? specialist.tools : [];
    return {
      output: agentName === "computer_use_agent" ? REPORT : "I could not build it.",
      stats: {
        agentName, sessionId: `sub:${agentName}`, promptChars: 0, userContentChars: 0, toolCount: tools.length, toolNames: tools, iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, maxIterations: 4, model: "mock", capabilities: [], terminalState: "completed", outcome: "success",
      },
    };
  },
}));

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
async function* answer(text: string) {
  yield { type: "text_delta", content: text };
  yield { type: "done", finishReason: "stop", usage };
}
async function* delegate() {
  yield { type: "tool_call_start", toolCallId: "call_1", toolName: "delegate_to_agent" };
  yield { type: "tool_call_delta", toolCallId: "call_1", argumentsDelta: JSON.stringify({ agentName: "computer_use_agent", task: "Write a new line below the text in the editor with notiz.txt and save the file.", deliverable: "file" }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}

let dir = "";
async function person(computers: Array<{ name: string; platform: string; online?: true }>) {
  dir = mkdtempSync(join(tmpdir(), "sai-work-elsewhere-"));
  const agent = (description: string, tools: string[]) => ({ description, systemPrompt: "Work the task.", tools, maxIterations: 4 });
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    agents: { mainAssistant: { toolMode: "orchestration_only" } },
    computerUse: { enabled: true },
    subAgents: {
      computer_use_agent: agent("Works on the screen of a computer with mouse and keyboard.", ["computer_session_start", "computer_type", "computer_hotkey", "computer_snapshot"]),
      web_coder: agent("Builds web pages and small apps.", ["write_file", "verify_page"]),
      content_writer: agent("Writes documents and pages.", ["write_file"]),
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const [{ AgentSession }, { runTurn }, store, { TestApp }] = await Promise.all([
    import("../agent/session.js"), import("../agent/runtime.js"), import("../agent/linked-computers/store.js"), import("./support/linked-app.js"),
  ]);
  store._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
  const session = new AgentSession({ channel: "test", workspacePath: dir, systemPrompt: "You are a test agent.", userId: "alice", account: "alice-0123456789abcdef" });
  for (const { name, platform, online } of computers) {
    const { code } = store.issueLinkCode(session.identity()!) as { code: string };
    const linked = store.redeemLinkCode({ code, name, platform });
    if ("error" in linked) throw new Error(linked.error);
    if (online) new TestApp(linked.computer.id);
  }
  return (userMessage: string, options: { maxIterationsOverride?: number; allowedAgents?: string[] } = {}) => runTurn({ session, userMessage, userWords: userMessage, ...options });
}

// The whole runtime is loaded here once, so that no test's own time limit has to cover it.
beforeAll(async () => { await import("../agent/runtime.js"); }, 180_000);

afterEach(async () => {
  (await import("../agent/linked-computers/store.js"))._setLinkedComputersPathForTests(null);
  delete process.env["SAI_CONFIG_PATH"];
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  rmSync(dir, { recursive: true, force: true });
  model.sent.length = specialist.ran.length = audited.length = 0;
  model.anew = "";
  specialist.tools = [];
});

const textOf = (messages: Messages): string[] => messages.map(({ content }) => (typeof content === "string" ? content : ""));
/** "Rechner" is a word for an app too: the word lists take such a request for one that wants an app built. */
const WRITE = "Auf meinem Rechner ist ein Editor mit der Datei notiz.txt offen. Schreib dort unter den Text eine neue Zeile und speichere die Datei.";
const ON_THE_COMPUTER = ["computer_session_start", "computer_snapshot", "computer_type", "computer_hotkey"];

describe("the main assistant", () => {
  it("is told whose computers there are and who works on them, behind the history, on every call", async () => {
    const say = await person([{ name: "werkstatt", platform: "linux", online: true }, { name: "Laptop", platform: "windows" }]);
    specialist.tools = ON_THE_COMPUTER;
    model.stream = (call) => (call === 1 ? delegate() : answer(DONE));
    await say(WRITE);
    expect(model.sent).toHaveLength(2);
    for (const messages of model.sent) {
      const texts = textOf(messages), at = texts.findIndex((text) => text.includes(COMPUTERS));
      expect(at).toBeGreaterThan(messages.map(({ role }) => role !== "system").lastIndexOf(true));
      expect(texts[at]).toContain("'werkstatt' (Linux), 'Laptop' (Windows, not connected now)");
      expect(texts[at]).toContain("computer_use_agent");
    }
  });

  it("reads nothing about it where nobody linked one, or where the turn may not use the agent for them", async () => {
    model.stream = () => answer("Ein Schaltjahr hat 366 Tage.");
    await (await person([]))("Wie viele Tage hat ein Schaltjahr?");
    await (await person([{ name: "werkstatt", platform: "linux", online: true }]))("Wie viele Tage hat ein Schaltjahr?", { allowedAgents: ["content_writer"] });
    expect(model.sent).toHaveLength(2);
    for (const messages of model.sent) expect(textOf(messages).join("\n")).not.toContain(COMPUTERS);
  });
});

describe("a turn that worked on another machine", () => {
  it.each([
    ["taken for an app", WRITE],
    ["taken for a document", "Schreib auf meinem Laptop im offenen Editor eine neue Zeile in die Datei notiz.txt und speichere sie."],
  ])("ships its report as it is, and builds nothing here: a request %s", async (_, request) => {
    const say = await person([]);
    specialist.tools = ON_THE_COMPUTER;
    model.stream = (call) => (call === 1 ? delegate() : answer(DONE));
    model.anew = "Ich habe die Datei nicht geändert, weil in diesem Schritt nichts geschrieben wurde.";
    expect((await say(request)).response).toBe(DONE);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });

  it.each([
    ["computer_type", DONE], ["ssh_exec", DONE], ["ansible_task", DONE],
    ["computer_snapshot", "Der Editor ist dort offen, die Zeile fehlt noch."], ["vscode_diff", "Der Editor ist dort offen, die Zeile fehlt noch."],
  ])("builds nothing here either when its steps run out: %s", async (tool, reply) => {
    const say = await person([]);
    specialist.tools = [tool];
    model.stream = () => delegate();
    model.anew = reply;
    expect((await say(WRITE, { maxIterationsOverride: 1 })).response).toBe(reply);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });

  it("is held to its words all the same when the agent there only looked", async () => {
    const say = await person([]);
    specialist.tools = ["computer_session_start", "computer_snapshot"];
    model.stream = (call) => (call === 1 ? delegate() : answer(DONE));
    model.anew = "Ich habe die Zeile nicht geschrieben: Auf dem Rechner wurde nur nachgesehen.";
    expect((await say(WRITE)).response).toBe(model.anew);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });

  it("is no turn that worked here: there the build that is missing is still made", async () => {
    const say = await person([]);
    model.stream = () => answer("So könnte die Seite aussehen: oben ein Titel, darunter die Tasten von null bis neun und ein Feld für das Ergebnis.");
    await say("Erstelle eine App als Taschenrechner für den Browser.");
    expect(specialist.ran).toEqual(["web_coder"]);

    specialist.ran.length = 0;
    model.stream = () => delegate();
    model.anew = "So könnte die Seite aussehen: oben ein Titel, darunter die Tasten von null bis neun und ein Feld für das Ergebnis.";
    await say("Erstelle eine App als Taschenrechner für den Browser.", { maxIterationsOverride: 1 });
    expect(specialist.ran).toEqual(["computer_use_agent", "web_coder"]);
  });
});

describe("a turn about a linked computer that did nothing there", () => {
  it.each([
    ["the request", "Erstelle auf dem Rechner werkstatt im Editor die Datei notiz.txt.", "Der Rechner ist gerade nicht verbunden. Starte dort die App, dann mache ich es."],
    ["the answer", "Erstelle auf meinem Rechner im Editor die Datei notiz.txt.", "werkstatt ist gerade nicht verbunden. Starte dort die App, dann mache ich es."],
  ])("ships its answer where %s names it, and builds nothing here", async (_, request, reply) => {
    const say = await person([{ name: "werkstatt", platform: "linux" }]);
    model.stream = () => answer(reply);
    expect((await say(request)).response).toBe(reply);
    expect(specialist.ran).toEqual([]);

    // The same when its steps run out: the agent for it was asked, and found the computer off.
    model.stream = () => delegate();
    model.anew = reply;
    expect((await say(request, { maxIterationsOverride: 1 })).response).toBe(reply);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });

  it("hands the request on instead of building when the answer claims work nobody did", async () => {
    const say = await person([{ name: "werkstatt", platform: "linux", online: true }]);
    model.stream = () => answer("Ich habe die Zeile in die Datei notiz.txt geschrieben und die Datei gespeichert.");
    await say("Ich brauche auf werkstatt eine neue Zeile in der Datei notiz.txt.");
    expect(audited).toContain("fabricated_zero_work_reroute_delegated");
    expect(audited).not.toContain("final_qa_corrective_build_delegated");
  });
});
