/**
 * Whole turns whose work is on another machine (agent/work-elsewhere.ts): the main assistant is told which computers
 * the person linked, and where no file has come up here, one question tells whether one is still to be made. The model
 * is scripted, that question's answer too; the specialist's run says what it did.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SwarmTaskAttempt } from "../tools/registry.js";
import type { ChatProvider } from "../providers/index.js";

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
  /** What it says when it is asked whether a file is still to be made here, what it was asked with, and what it was told of the workspace. */
  verdict: "VERDICT: no",
  asked: [] as string[],
  told: [] as string[],
}));
/** `run`: what the specialist's run hands back beside its report, or in its place. `wrote`: the files that are on record as written by
 *  it (agent/artifact-writers.ts). `sentOut`: how often it called other agents itself. `typed`: what the person writes into the chat
 *  meanwhile. */
const specialist = vi.hoisted(() => ({ name: "computer_use_agent", ran: [] as string[], tools: [] as string[], run: {} as { workedElsewhere?: true; artifacts?: Array<Record<string, unknown>>; output?: string; toolFailures?: Array<Record<string, unknown>> }, wrote: [] as string[], sentOut: {} as Record<string, number>, typed: "" }));
const audited = vi.hoisted(() => [] as unknown[]);

vi.mock("../providers/index.js", async (importOriginal) => {
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const complete = async (messages: Messages) => {
    const { STILL_TO_BE_MADE_SYSTEM } = await import("../agent/work-elsewhere.js");
    const [first, second] = STILL_TO_BE_MADE_SYSTEM.split("\n") as [string, string], told = String(messages[0]?.content).split("\n");
    if (told[0] !== first) return { content: model.anew, tool_calls: [], usage, finishReason: "stop" };
    model.asked.push(String(messages[1]!.content));
    if (told[1] !== second) model.told.push(told[1]!.slice(told[1]!.indexOf("send. ") + 6));
    return { content: model.verdict, tool_calls: [], usage, finishReason: "stop" };
  };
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
  runSubAgentWithStats: async ({ agentName, parentSessionId, _turnAgentCounts }: { agentName: string; parentSessionId: string; _turnAgentCounts: Map<string, number> }) => {
    specialist.ran.push(agentName);
    if (specialist.typed) (await import("../agent/turn-steering.js")).turnSteeringManager.enqueue(parentSessionId, specialist.typed);
    specialist.typed = "";
    const { artifactConversationOf, noteArtifactWriter } = await import("../agent/artifact-writers.js");
    for (const file of specialist.wrote) noteArtifactWriter(artifactConversationOf(parentSessionId), join(dir, file), agentName);
    for (const [name, calls] of Object.entries(specialist.sentOut)) _turnAgentCounts.set(name, calls);
    const tools = agentName === specialist.name ? specialist.tools : [];
    return {
      output: "I could not build it.",
      ...(agentName === specialist.name ? { output: REPORT, ...specialist.run } : {}),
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
async function* delegate(agentName = specialist.name) {
  yield { type: "tool_call_start", toolCallId: "call_1", toolName: "delegate_to_agent" };
  yield { type: "tool_call_delta", toolCallId: "call_1", argumentsDelta: JSON.stringify({ agentName, task: "Write a new line below the text in the editor with notiz.txt and save the file.", deliverable: "file" }) };
  yield { type: "done", finishReason: "tool_calls", usage };
}

let dir = "";
async function person(computers: Array<{ name: string; platform: string; online?: true }>, earlierSummary?: string) {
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
      ...(specialist.name === "ops_triage" ? { ops_triage: agent("Looks after servers.", ["ssh_exec", "write_file"]) } : {}),
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const [{ AgentSession }, { runTurn }, store, { TestApp }] = await Promise.all([
    import("../agent/session.js"), import("../agent/runtime.js"), import("../agent/linked-computers/store.js"), import("./support/linked-app.js"),
  ]);
  store._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
  const session = new AgentSession({ channel: "test", workspacePath: dir, systemPrompt: "You are a test agent.", userId: "alice", account: "alice-0123456789abcdef", ...(earlierSummary ? { earlierSummary } : {}) });
  for (const { name, platform, online } of computers) {
    const { code } = store.issueLinkCode(session.identity()!) as { code: string };
    const linked = store.redeemLinkCode({ code, name, platform });
    if ("error" in linked) throw new Error(linked.error);
    if (online) new TestApp(linked.computer.id);
  }
  shown = () => ((session.getHistory().at(-1)!.metadata?.["attachments"] ?? []) as Array<{ relativePath: string }>).map(({ relativePath }) => relativePath);
  const { turnSteeringManager } = await import("../agent/turn-steering.js");
  /** `more`: what they send right behind the message, before the first model call. */
  return (userMessage: string, { more, ...options }: { maxIterationsOverride?: number; allowedAgents?: string[]; userWords?: string; more?: string } = {}) => {
    if (more) { turnSteeringManager.armTurn(session.id, "turn"); turnSteeringManager.enqueue(session.id, more); }
    return runTurn({ session, userMessage, userWords: userMessage, ...(more ? { steeringToken: "turn" } : {}), ...options });
  };
}
/** What the chat shows below the last answer. */
let shown: () => string[];

// The whole runtime is loaded here once, so that no test's own time limit has to cover it.
beforeAll(async () => { await import("../agent/runtime.js"); }, 180_000);

afterEach(async () => {
  (await import("../agent/linked-computers/store.js"))._setLinkedComputersPathForTests(null);
  delete process.env["SAI_CONFIG_PATH"];
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  rmSync(dir, { recursive: true, force: true });
  model.sent.length = model.asked.length = model.told.length = specialist.ran.length = audited.length = 0;
  model.anew = "";
  model.verdict = "VERDICT: no";
  specialist.name = "computer_use_agent";
  specialist.tools = [];
  specialist.run = {};
  specialist.wrote = [];
  specialist.sentOut = {};
  specialist.typed = "";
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

const PAGE = "So könnte die Seite aussehen: oben ein Titel, darunter die Tasten von null bis neun und ein Feld für das Ergebnis.";
const APP = "Erstelle eine App als Taschenrechner für den Browser.";

describe("a turn that worked on another machine", () => {
  it.each([
    ["taken for an app", WRITE],
    ["taken for a document", "Schreib auf meinem Laptop im offenen Editor eine neue Zeile in die Datei notiz.txt und speichere sie."],
  ])("ships its report as it is, and builds nothing here: a request %s", async (_, request) => {
    const say = await person([]);
    specialist.tools = ON_THE_COMPUTER;
    specialist.run = { workedElsewhere: true };
    model.stream = (call) => (call === 1 ? delegate() : answer(DONE));
    model.anew = "Ich habe die Datei nicht geändert, weil in diesem Schritt nichts geschrieben wurde.";
    expect((await say(request)).response).toBe(DONE);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
    // Two guards need the answer, and it is one question.
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]!.startsWith(`Message:\n${request}`)).toBe(true);
    expect(model.asked[0]).toContain("- computer_use_agent, on another machine (completed): Write a new line");
  });

  // "Ja bitte" asks for what the assistant has just offered. Read alone, the deployed model never saw a file in it.
  it("is asked about with what was said before it", async () => {
    const summary = "Summary: the user looks after web01 and web02.";
    const say = await person([], summary);
    const asks = "Wie voll sind die Platten von web01?", offers = "Die Platte /var ist fast voll. Ich kann dir daraus einen Bericht als Datei machen. Soll ich?";
    model.stream = () => answer(offers);
    expect((await say(asks)).response).toBe(offers);
    expect(model.asked).toEqual([]);
    specialist.tools = ON_THE_COMPUTER;
    specialist.run = { workedElsewhere: true };
    model.verdict = "VERDICT: yes";
    model.stream = (call) => (call === 2 ? delegate() : answer("Der Bericht wurde erstellt und als bericht.html gespeichert."));
    model.anew = "Den Bericht gibt es noch nicht als Datei.";
    expect((await say("Ja bitte.")).response).toBe(model.anew);
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]!.startsWith(`Earlier in this conversation:\n${summary}\n\nUser: ${asks}\n\nAssistant: ${offers}\n\nMessage:\nJa bitte.\n\n`)).toBe(true);
  });

  // The web chat puts what it read out of a picture in front of the typed words, and somebody can paste pages in front of
  // the request. Of the message's first 1,500 characters the question held none of either, and the app was not built.
  it.each([
    ["a picture's description", (request: string) => `Image analysis (skizze.jpg): ${"a drawing of a grey calculator with sixteen round buttons ".repeat(40)}\n\n${request}`, APP],
    ["a pasted text", (request: string) => `${"In der Sitzung wurde über die Preise des nächsten Jahres gesprochen. ".repeat(40)}\n\n${request}`, undefined],
  ])("is asked about with the request in sight, behind %s as well", async (_, message, typed) => {
    const say = await person([]);
    model.verdict = "VERDICT: yes";
    model.stream = () => answer(PAGE);
    await say(message(APP), typed ? { userWords: typed } : {});
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]).toContain(`${APP}\n\nWhat the helpers did:`);
    if (typed) expect(model.asked[0]).toContain(`Message:\n${typed}`);
    expect(specialist.ran).toEqual(["web_coder"]);
  });

  // Shown clipped in its middle, as a short quote of it elsewhere is, a long request lost the very wish it was asked about.
  it("is asked about with all of a long request, whose wish can stand in its middle", async () => {
    const say = await person([]);
    const around = "In der Sitzung wurde über die Preise des nächsten Jahres gesprochen. ".repeat(14);
    const request = `${around}${APP} ${around}`.trim();
    model.stream = () => answer(PAGE);
    await say(request);
    expect(model.asked[0]!.startsWith(`Message:\n${request}\n\n`)).toBe(true);
  });

  it("is asked about again when the person adds to the request while it runs", async () => {
    const { turnElsewhere } = await import("../agent/work-elsewhere.js");
    let words = WRITE;
    const asked: string[] = [];
    const elsewhere = turnElsewhere({
      ctx: {}, earlier: () => "", personsWords: () => words, workedElsewhere: () => true, pictures: () => 0, filesWritten: () => [], filesDeclined: () => [], signal: new AbortController().signal,
      provider: () => ({ complete: async (messages: Messages) => { asked.push(String(messages[1]!.content)); return { content: words === WRITE ? "VERDICT: no" : "VERDICT: yes" }; } }) as never,
    });
    expect(await elsewhere.fileIsMissing(DONE, true)).toBe(false);
    expect(await elsewhere.nothingToBuildHere(DONE)).toBe(true);
    expect(asked).toHaveLength(1);
    words = `${WRITE}\n(added mid-turn) Und mach mir hier noch eine PDF daraus.`;
    expect(await elsewhere.fileIsMissing(DONE, true)).toBe(true);
    expect(await elsewhere.nothingToBuildHere(DONE)).toBe(false);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain(`Message:\n${words}`);
  });

  it("is asked about with what the person wrote while an agent worked there", async () => {
    const say = await person([]);
    specialist.tools = ON_THE_COMPUTER;
    specialist.run = { workedElsewhere: true };
    specialist.typed = "Und bau mir hier noch einen Taschenrechner als App.";
    model.verdict = "VERDICT: yes";
    model.stream = (call) => (call === 1 ? delegate() : answer(PAGE));
    await say(WRITE);
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]).toContain(`Message:\n${WRITE}\n(added mid-turn) Und bau mir hier noch einen Taschenrechner als App.\n\nWhat the helpers did:`);
    expect(specialist.ran).toEqual(["computer_use_agent", "web_coder"]);
  });

  it.each([["computer_type", DONE], ["computer_snapshot", "Der Editor ist dort offen, die Zeile fehlt noch."]])("builds nothing here either when its steps run out: %s", async (tool, reply) => {
    const say = await person([]);
    specialist.tools = [tool];
    if (tool === "computer_type") specialist.run = { workedElsewhere: true };
    model.stream = () => delegate();
    model.anew = reply;
    expect((await say(WRITE, { maxIterationsOverride: 1 })).response).toBe(reply);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });

  it("may report the same state twice: an answer given before is no file that is missing, and nothing is asked", async () => {
    const say = await person([]);
    const report = "Auf dem Laptop laufen gerade drei Programme: Firefox mit sieben Tabs, Thunderbird mit dem Posteingang und der Editor mit der Datei notiz.txt. "
      + "Der Prozessor ist zu 12 Prozent ausgelastet, frei sind 9,4 von 16 GB Speicher.";
    specialist.tools = ["computer_snapshot"];
    specialist.run = { workedElsewhere: true };
    model.verdict = "VERDICT: yes";
    model.stream = (call) => (call % 2 === 1 ? delegate() : answer(report));
    model.anew = "Ich habe die Datei nicht erstellt, dafür müsste sie jemand hier im Arbeitsbereich anlegen.";
    for (let time = 0; time < 2; time += 1) expect((await say("Was läuft auf dem Laptop gerade?")).response).toBe(report);
    expect(specialist.ran).toHaveLength(2);
    expect(model.asked).toEqual([]);
  });

  it("is held to its words where the report was to be made here, and there it is still built", async () => {
    const say = await person([]);
    const request = "Schau auf dem Webserver nach, wie voll die Platten sind, und bau mir daraus ein Dashboard.";
    specialist.tools = ["ssh_exec"];
    specialist.run = { workedElsewhere: true };
    model.verdict = "VERDICT: yes";
    model.stream = (call) => (call === 1 ? delegate() : answer("Das Dashboard wurde erstellt und gespeichert."));
    model.anew = "Die Platten sind zu 82 Prozent voll. Das Dashboard ist noch nicht gebaut.";
    expect((await say(request)).response).not.toContain("wurde erstellt");
    expect(audited).toContain("artifact_completion_claim_unbacked_suppressed");
    expect(specialist.ran).toEqual(["computer_use_agent", "web_coder"]);
  });

  it.each([
    ["held to its words", "VERDICT: yes", "Die Platte ist zu 66 % belegt. Den Bericht habe ich noch nicht angelegt."],
    ["believed where nothing is missing here", "VERDICT: no", "Die Platte ist zu 66 % belegt. Der Bericht wurde als berichte/platte.md gespeichert."],
  ])("is %s as well when no list knows the verb of the request", async (_, verdict, shipped) => {
    const say = await person([]);
    const request = "Sieh auf dem Webserver nach, wie voll die Platte ist, und leg mir einen kurzen Bericht als Datei berichte/platte.md an.";
    const { classifyDeliverableIntent } = await import("../agent/deliverable-intent.js");
    expect(classifyDeliverableIntent(request).wantsArtifactMutation).toBe(false);
    specialist.tools = ["ssh_exec"];
    specialist.run = { workedElsewhere: true };
    model.verdict = verdict;
    model.stream = (call) => (call === 1 ? delegate() : answer("Die Platte ist zu 66 % belegt. Der Bericht wurde als berichte/platte.md gespeichert."));
    model.anew = "Die Platte ist zu 66 % belegt. Den Bericht habe ich noch nicht angelegt.";
    expect((await say(request)).response).toBe(shipped);
    expect(model.asked).toHaveLength(1);
  });

  // What a run did elsewhere is reported; that it brought a file here or changed one is not. The disk tells it: a finished
  // copy was denied, and the person asked whether the file should be made now.
  describe("and says that a file is here", () => {
    const FETCH = "Hol mir von web01 die Kundenliste und lege sie hier als Datei exports/kunden-juni.csv an.";
    const NAMED = "Die Kundenliste wurde als exports/kunden-juni.csv gespeichert.";
    const denied = "Die Kundenliste habe ich noch nicht hier abgelegt.";
    /** What goes out where the file was written so many seconds before the answer. */
    const turn = async (request: string, text: string, file: string, secondsAgo: number, elsewhere = true) => {
      const say = await person([]);
      specialist.tools = ["ssh_exec"];
      specialist.run = elsewhere ? { workedElsewhere: true } : {};
      model.verdict = "VERDICT: yes";
      model.anew = denied;
      model.stream = (call) => {
        if (call === 1) return delegate();
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), "Name;Ort", "utf8");
        const at = Date.now() / 1000 - secondsAgo;
        utimesSync(join(dir, file), at, at);
        return answer(text);
      };
      return (await say(request)).response;
    };

    it.each([
      ["by its name", FETCH, NAMED, true],
      ["beside the one it was made from", FETCH, "Die Datei kunden.csv wurde von web01 geholt und als exports/kunden-juni.csv gespeichert.", true],
      ["in a sentence of its own", FETCH, "Die Kundenliste wurde von web01 geholt und als Datei gespeichert. Sie heißt exports/kunden-juni.csv.", true],
      ["by its name alone", FETCH, "Die Kundenliste wurde als kunden-juni.csv gespeichert.", true],
      ["with its folder behind it", FETCH, "Die Datei kunden-juni.csv wurde gespeichert (Ordner: exports/).", true],
      ["that was changed here", "Ändere in der Datei exports/kunden-juni.csv die Spalte Ort.", "In der Datei exports/kunden-juni.csv wurde die Spalte Ort aktualisiert.", false],
    ])("is believed where it was just written: %s", async (_, request, text, elsewhere) => {
      specialist.wrote = ["exports/kunden-juni.csv"];
      expect(await turn(request, text, "exports/kunden-juni.csv", 0, elsewhere)).toBe(text);
      expect(model.asked).toEqual([]);
    });

    it.each([
      ["was there before", NAMED, 3_600],
      ["of that name was there before", "Die Kundenliste wurde als kunden-juni.csv gespeichert.", 3_600],
      ["is not the one it names", "Die Kundenliste wurde als exports/kunden-juli.csv gespeichert.", 0],
      ["is only one of two", `${NAMED} Der Bericht wurde als exports/bericht.pdf gespeichert.`, 0],
    ])("is held to its words where the file %s", async (_, text, secondsAgo) => {
      // An agent of an earlier turn wrote it.
      specialist.wrote = ["exports/kunden-juni.csv"];
      expect(await turn(FETCH, text, "exports/kunden-juni.csv", secondsAgo)).toBe(denied);
      expect(model.asked).toHaveLength(1);
    });
  });

  // One was edited there, the other fetched to here, and the answer says both in sentences of their own. That no file had come up
  // here was told to the model all the same, and a true "saved" became "noch nicht abgelegt".
  it.each([
    ["Eine Kopie wurde als exports/kunden-juni.csv hier gespeichert.", "exports/kunden-juni.csv"],
    ["Eine Kopie der Datei wurde hier gespeichert.", "exports/kunden-juni.csv"],
    ["Eine Kopie wurde als exports/juni.csv hier gespeichert.", "exports/juni.csv"],
  ])("is asked about with the files that were written here, as the message or the answer names them: %s", async (copy, file) => {
    const say = await person([]);
    specialist.tools = ["ssh_exec", "ssh_download"];
    specialist.run = { workedElsewhere: true };
    const reply = `Die Datei kunden.csv wurde auf web01 aktualisiert. ${copy}`;
    const put = (name: string, secondsAgo: number) => {
      mkdirSync(join(dir, "exports"), { recursive: true });
      writeFileSync(join(dir, name), "Name;Ort", "utf8");
      utimesSync(join(dir, name), new Date(Date.now() - secondsAgo * 1000), new Date(Date.now() - secondsAgo * 1000));
    };
    model.stream = (call) => { if (call === 2) { put(file, 0); put("exports/alt.csv", 3600); } return call === 1 ? delegate() : answer(reply); };
    expect((await say("Trage auf web01 in der Datei kunden.csv die neue Adresse ein und lege mir danach eine Kopie als exports/kunden-juni.csv hier an, neben exports/alt.csv.")).response).toBe(reply);
    expect(model.told).toEqual([`Written in the workspace: ${file}. No other file was made there.`]);
  });

  // Told of the files alone, the model called for a report that stood among them: the wording is measured, with files and without.
  it("is asked whether everything it asks for stands among the files that were written here, where any were", async () => {
    const { buildStillToBeMadeMessages, STILL_TO_BE_MADE_SYSTEM } = await import("../agent/work-elsewhere.js");
    const system = (written: string[], declined: string[] = []) => String(buildStillToBeMadeMessages({ earlier: "", personsWords: WRITE, computers: "", runs: [], pictures: 0, written, declined, answer: DONE })[0]!.content);
    expect(system([])).toBe(STILL_TO_BE_MADE_SYSTEM);
    const lines = STILL_TO_BE_MADE_SYSTEM.split("\n"), changed = system(["exports/juni.csv", "$&.md"]).split("\n");
    expect(changed[1]).toBe(lines[1]!.replace("No file was made in the workspace.", () => "Written in the workspace: exports/juni.csv, $&.md. No other file was made there."));
    expect(changed[4]).toBe(lines[4]!.replace("or when nothing is to be made.", "when nothing is to be made, or when everything it asks for stands among the files written in the workspace."));
    expect(changed.filter((line, at) => line !== lines[at])).toHaveLength(2);
  });

  // Not told of it, the model called the list that somebody did not want copied a missing one. The two wordings are measured as well.
  it.each([
    ["nothing was written", [], "No file was made in the workspace.", "the file it asks for is the one that was not approved"],
    ["something was written", ["bericht.md"], "Written in the workspace: bericht.md. No other file was made there.", "everything it asks for stands among the files written in the workspace or was not approved"],
  ])("is told which file was not approved, and that it is not missing: %s", async (_, written, wrote, settled) => {
    const { buildStillToBeMadeMessages, STILL_TO_BE_MADE_SYSTEM } = await import("../agent/work-elsewhere.js");
    const told = String(buildStillToBeMadeMessages({ earlier: "", personsWords: WRITE, computers: "", runs: [], pictures: 0, written, declined: ["exports/juni.csv", "$&.md"], answer: DONE })[0]!.content);
    expect(told).toBe(STILL_TO_BE_MADE_SYSTEM
      .replace("No file was made in the workspace.", () => `${wrote} Not approved by the person, and so not to be made: exports/juni.csv, $&.md.`)
      .replace("or when nothing is to be made.", () => `when nothing is to be made, or when ${settled}.`));
  });

  // Of the customer list somebody did not want fetched, a build could only make one up.
  it("builds nothing the person declined, when its steps run out", async () => {
    specialist.name = "ops_triage";
    const request = "Erstelle mir aus der Kundenliste auf web01 die Datei exports/kunden-juni.csv.";
    const no = { agent: "ops_triage", tool: "ssh_download", error: "Tool 'ssh_download' execution denied by user.", target: "exports/kunden-juni.csv" };
    for (const [declinedByUser, built] of [[true, []], [undefined, ["content_writer"]]] as const) {
      const say = await person([]);
      specialist.tools = ["ssh_exec", "ssh_download"];
      specialist.run = { workedElsewhere: true, output: "Die Liste hat 4.812 Zeilen. Kopiert ist sie nicht.", toolFailures: [{ ...no, declinedByUser }] };
      model.verdict = "VERDICT: yes";
      model.stream = () => delegate();
      model.anew = "Die Liste hat 4.812 Zeilen. Kopiert habe ich sie nicht.";
      await say(request, { maxIterationsOverride: 1 });
      expect(specialist.ran.splice(0)).toEqual(["ops_triage", ...built]);
    }
  });

  // A specialist's long answer goes out as it stands, before any of the checks that look for the file.
  describe("whose agent answered at length", () => {
    const LONG = [
      "# Platten auf web01", "", "| Gerät | Größe | Belegt | Frei | Eingehängt |", "|---|---|---|---|---|",
      ...Array.from({ length: 14 }, (_, at) => `| /dev/sd${"abcdefghijklmn"[at]}1 | ${at + 20} GB | ${at + 6} GB | 14 GB | /srv/daten/${at + 1} |`),
      "", "Am vollsten ist /srv/daten/14. Dort liegen vor allem alte Sicherungen, die laut Dateidatum aus dem Frühjahr stammen und die niemand mehr öffnet.",
    ].join("\n");
    const REQUEST = "Sieh auf web01 nach, wie voll die Platten sind, und leg mir das als Tabelle im Arbeitsbereich an.";
    const said = "Die Platten sind zu etwa zwei Dritteln voll. Die Tabelle fehlt noch.";
    /** `made`: the file the run made. `fetched`: one it only has on the disk to show for it, and `unrecorded` not even on record
     *  (a command wrote it). `failures`: its calls that failed. `writer`: the assistant then has the writer make one. `only`: the
     *  agents the turn may use. `typed`: the words somebody typed, where more than that was sent. `more`: what they sent right behind. */
    const turn = async (output: string, verdict: string, request = REQUEST, { made, fetched, unrecorded = false, failures, writer = false, only, typed, more }: { made?: string; fetched?: string; unrecorded?: boolean; failures?: Array<Record<string, unknown>>; writer?: boolean; only?: string[]; typed?: string; more?: string } = {}) => {
      specialist.name = "ops_triage";
      specialist.wrote = fetched && !unrecorded ? [fetched] : [];
      model.sent.length = model.asked.length = model.told.length = 0;
      const say = await person([]);
      if (made) writeFileSync(join(dir, made), LONG, "utf8");
      specialist.tools = ["ssh_exec"];
      specialist.run = { workedElsewhere: true, output, ...(made ? { artifacts: [{ outputPath: made }] } : {}), ...(failures ? { toolFailures: failures } : {}) };
      model.verdict = verdict;
      model.stream = (call) => {
        if (call === 1 && fetched) { mkdirSync(dirname(join(dir, fetched)), { recursive: true }); writeFileSync(join(dir, fetched), "Name;Ort", "utf8"); }
        return call === 1 ? delegate() : call === 2 && writer ? delegate("content_writer") : answer(said);
      };
      return (await say(request, { ...(only ? { allowedAgents: only } : {}), ...(typed ? { userWords: typed } : {}), ...(more ? { more } : {}) })).response;
    };
    /** What the assistant is told when that text is held back. */
    const toldToMakeIt = (): string => /One exception: .*/.exec(textOf(model.sent[1]!).join("\n"))?.[0] ?? "";

    it("does not put its text in the place of a file that is still missing here, and has that one made first", async () => {
      const { withNoFileNote } = await import("../agent/delegated-run-record.js");
      expect(await turn(withNoFileNote(LONG), "VERDICT: yes", REQUEST, { writer: true })).toBe(said);
      expect(audited).toContain("single_deliverable_relay_suppressed_missing_file");
      expect(model.asked).toHaveLength(1);
      expect(toldToMakeIt()).toContain("the file the request asks for does not exist yet");
      expect(specialist.ran.slice(0, 2)).toEqual(["ops_triage", "content_writer"]);
      // Without that note where the words name a file themselves.
      for (const form of ["einen Bericht als PDF", "einen Bericht in platten.md", "einen Foliensatz", "ein Poster"]) {
        expect(await turn(LONG, "VERDICT: yes", `Sieh auf web01 nach, wie voll die Platten sind, und erstelle mir daraus ${form}.`), form).not.toContain("/dev/sda1");
      }
    });

    // What was fetched or edited is no attachment. Held back, the assistant was told that the file does not exist yet, and had one
    // written over it. Whether it is all they wanted the model reads out of the request, and it is told of that file.
    it.each([
      ["fetched", "Hol mir von web01 die Kundenliste, erstelle daraus die Datei exports/kunden-juni.csv und erkläre mir, was drinsteht.", "Die vollständige Liste liegt jetzt im Arbeitsbereich."],
      ["edited", "Schreib den Zustand der Platten von web01 in die Datei berichte/platten.md.", "Die Tabelle in berichte/platten.md steht auf dem Stand von heute."],
    ])("sends it as it stands beside a file that was %s, where that is all they wanted", async (_, request, last) => {
      const file = /[\w/-]+\.(?:csv|md)/.exec(request)![0], output = `${LONG}\n\n${last}`;
      expect(await turn(output, "VERDICT: no", request, { fetched: file })).toBe(output);
      expect(model.told).toEqual([`Written in the workspace: ${file}. No other file was made there.`]);
      // Where it is not, the rest is still made, and that one is left as it is.
      expect(await turn(output, "VERDICT: yes", `${request} Mach mir dazu ein Poster.`, { fetched: file, writer: true })).toBe(said);
      expect(model.told).toEqual([`Written in the workspace: ${file}. No other file was made there.`]);
      expect(toldToMakeIt()).toContain("a file the request asks for does not exist yet");
      expect(toldToMakeIt()).toContain(` ${file} is there already: leave it as it is.`);
      expect(specialist.ran.slice(-2)).toEqual(["ops_triage", "content_writer"]);
    });

    it("asks with the files that were written here, where the request names none", async () => {
      const file = "exports/kunden-juni.csv", request = "Hol mir von web01 die Kundenliste, erstelle daraus eine CSV-Datei und erkläre mir, was drinsteht.";
      const output = `${LONG}\n\nDie Liste liegt als kunden-juni.csv im Arbeitsbereich.`;
      expect(await turn(output, "VERDICT: no", request, { fetched: file })).toBe(output);
      expect(model.told).toEqual([`Written in the workspace: ${file}. No other file was made there.`]);
      expect(await turn(output, "VERDICT: yes", request, { fetched: file })).toBe(said);
      expect(toldToMakeIt()).toContain(` ${file} is there already: leave it as it is.`);
    });

    it("tells of a file that only its text names whole as well", async () => {
      const file = "exports/kunden-juni.csv", request = "Hol mir von web01 die Kundenliste, erstelle daraus die Datei kunden-juni.csv und erkläre mir, was drinsteht.";
      const output = `${LONG}\n\nDie Liste liegt als ${file} im Arbeitsbereich.`;
      expect(await turn(output, "VERDICT: no", request, { fetched: file, unrecorded: true })).toBe(output);
      expect(model.told).toEqual([`Written in the workspace: ${file}. No other file was made there.`]);
    });

    // In front of the typed words stands what the web chat read out of a picture they sent, with that picture's name.
    it("looks for a file in the words somebody typed, those they sent right behind as well", async () => {
      const typed = "Schreib mir einen Bericht über den Zustand von web01.";
      expect(await turn(LONG, "VERDICT: yes", `Image analysis (schrank.png): a rack with four servers\n\n${typed}`, { typed })).toBe(LONG);
      expect(model.asked).toEqual([]);
      expect(await turn(LONG, "VERDICT: yes", typed, { more: "Bitte als PDF." })).toBe(said);
      expect(model.asked).toHaveLength(1);
    });

    const NO = { agent: "ops_triage", tool: "ssh_download", error: "Tool 'ssh_download' execution denied by user.", target: "exports/kunden-juni.csv", declinedByUser: true };
    const FETCH = "Hol mir von web01 die Kundenliste und lege sie hier als Datei exports/kunden-juni.csv an.";

    it("sends it as it stands after a no to the file, and orders that one from nobody else", async () => {
      const { withNoFileNote } = await import("../agent/delegated-run-record.js");
      const output = `${LONG}\n\nKopiert habe ich die Liste nicht, das hast du abgelehnt.`;
      expect(await turn(withNoFileNote(output), "VERDICT: no", FETCH, { failures: [NO] })).toBe(output);
      expect(model.told).toEqual([`No file was made in the workspace. Not approved by the person, and so not to be made: ${NO.target}.`]);
      expect([model.sent.length, model.asked.length]).toEqual([1, 1]);
    });

    // They did not want the list copied. The presentation is another file, and a no to anything ended the work on it.
    it("still has another file made after such a no, and says which one was declined", async () => {
      for (const request of ["Hol mir von web01 die Kundenliste und erstelle mir daraus eine Präsentation.", "Hol mir von web01 die Datei kunden-juni.csv und erstelle mir daraus eine Präsentation."]) {
        expect(await turn(`${LONG}\n\nKopiert habe ich die Liste nicht, das hast du abgelehnt.`, "VERDICT: yes", request, { failures: [NO], writer: true }), request).toBe(said);
        expect(toldToMakeIt(), request).toContain(` ${NO.target} was not approved: do not have that one made.`);
        expect(specialist.ran.slice(-2), request).toEqual(["ops_triage", "content_writer"]);
      }
    });

    it("sends it where the turn may not use the agent that would make the file", async () => {
      const request = "Sieh auf web01 nach, wie voll die Platten sind, und erstelle mir daraus einen Bericht als PDF.";
      expect(await turn(LONG, "VERDICT: yes", request, { only: ["ops_triage"] })).toBe(LONG);
      expect(await turn(LONG, "VERDICT: yes", request, { only: ["ops_triage", "content_writer"] })).toBe(said);
    });

    // Told to have it made, the assistant ran into the limit of the turn, and wrote the whole text out a second time.
    it("sends it where that agent has had its calls of the turn", async () => {
      const request = "Sieh auf web01 nach, wie voll die Platten sind, und erstelle mir daraus einen Bericht als PDF.";
      specialist.sentOut = { content_writer: 2 };
      expect(await turn(LONG, "VERDICT: yes", request)).toBe(LONG);
      expect(model.asked).toEqual([]);
      specialist.sentOut = { content_writer: 1 };
      expect(await turn(LONG, "VERDICT: yes", request)).toBe(said);
    });

    // It returns before the check that flags such a claim in a short answer.
    it.each([["declined", NO], ["failed", { ...NO, error: "scp ended with exit code 1.", declinedByUser: undefined }]])("puts the not-saved box above it where it claims a file whose copy %s", async (_, failure) => {
      const { unwrittenFilesBanner } = await import("../agent/unwritten-file-claims.js");
      const output = `${LONG}\n\nDie vollständige Liste wurde als exports/kunden-juni.csv im Arbeitsbereich gespeichert.`;
      expect(await turn(output, "VERDICT: no", FETCH, { failures: [failure] })).toBe(unwrittenFilesBanner([NO.target]) + output);
      expect(audited).toContain("unwritten_file_claimed_bannered");
      expect(await turn(output, "VERDICT: no", FETCH, { failures: [failure], fetched: NO.target })).toBe(output);
    });

    it("sends the text as it stands where nothing is missing, without what the run says to the assistant alone", async () => {
      const { withNoFileNote } = await import("../agent/delegated-run-record.js");
      expect(await turn(withNoFileNote(LONG), "VERDICT: no")).toBe(LONG);
      expect(audited).not.toContain("single_deliverable_relay_suppressed_missing_file");

      for (const request of ["Wie voll sind die Platten auf web01?", "Welche Platten stehen auf web01 in der Datei /etc/fstab?"]) {
        expect(await turn(LONG, "VERDICT: yes", request), request).toBe(LONG);
        expect(model.asked, request).toEqual([]);
      }

      // What is short the assistant puts into its own words, and no file is spoken of where none was wanted.
      expect(await turn("Auf web01 sind die Platten im Schnitt zu zwei Dritteln voll.", "VERDICT: no", "Wie voll sind die Platten auf web01?")).toBe(said);
      expect(textOf(model.sent[1]!).join("\n")).toContain("[SYNTHESIS REQUIRED]");
      expect(textOf(model.sent[1]!).join("\n")).not.toContain("the file the request asks for");
    });

    // A report is the text itself. Held back, the assistant was asked about it and wrote all of it out a second time.
    it.each(["Schreib mir einen Bericht über den Zustand von web01.", "Schreib mir einen Bericht über die Webseite auf web01."])("sends it at once where a report was all somebody wanted: %s", async (request) => {
      const { classifyDeliverableIntent } = await import("../agent/deliverable-intent.js");
      expect(classifyDeliverableIntent(request).wantsArtifact).toBe(true);
      expect(await turn(LONG, "VERDICT: yes", request)).toBe(LONG);
      expect([model.sent.length, model.asked.length]).toEqual([1, 0]);
    });

    it.each([["platten.md", "einen Bericht als Datei platten.md"], ["platten.csv", "eine CSV-Datei"]])("sends it as it stands beside the file it was to make: %s", async (made, form) => {
      expect(await turn(LONG, "VERDICT: yes", `Sieh auf web01 nach, wie voll die Platten sind, und erstelle mir daraus ${form}.`, { made })).toBe(LONG);
      expect(model.asked).toEqual([]);
      expect(shown()).toEqual([made]);
    });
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
    model.verdict = "VERDICT: yes";
    model.stream = () => answer(PAGE);
    await say(APP);
    expect(specialist.ran).toEqual(["web_coder"]);

    specialist.ran.length = 0;
    model.stream = () => delegate();
    model.anew = PAGE;
    await say(APP, { maxIterationsOverride: 1 });
    expect(specialist.ran).toEqual(["computer_use_agent", "web_coder"]);
  });

  it("asks before a build that no machine stands in the way of as well: a word list calls many a request one", async () => {
    const say = await person([]);
    model.stream = () => answer("Dafür fehlt mir der Zugang zu web01. Mit welchem Namen melde ich mich dort an?");
    await say("Erstelle auf dem Server web01 einen neuen Benutzer und starte die App neu.");
    expect(model.asked).toHaveLength(1);
    expect(specialist.ran).toEqual([]);
  });
});

describe("a turn about a linked computer that did nothing there", () => {
  it.each([
    ["it is off", undefined, "werkstatt ist gerade nicht verbunden. Starte dort die App, dann mache ich es."],
    ["the assistant asks back", true, "Welcher Text soll in die Datei?"],
  ] as const)("ships its answer and builds nothing here: %s", async (_, online, reply) => {
    const request = "Erstelle auf dem Rechner werkstatt im Editor die Datei notiz.txt.";
    const say = await person([{ name: "werkstatt", platform: "linux", ...(online ? { online } : {}) }]);
    model.stream = () => answer(reply);
    expect((await say(request)).response).toBe(reply);
    expect(specialist.ran).toEqual([]);
    expect(model.asked.at(-1)).toContain(`The person's own computers the helpers can work on: 'werkstatt' (Linux${online ? "" : ", not connected now"})`);

    // The same when its steps run out: the agent for it was asked, and did nothing.
    model.stream = () => delegate();
    model.anew = reply;
    expect((await say(request, { maxIterationsOverride: 1 })).response).toBe(reply);
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });

  it("still builds the app that was asked for, whatever the computer is called", async () => {
    const say = await person([{ name: "Laptop", platform: "windows" }]);
    model.verdict = "VERDICT: yes";
    model.stream = () => answer(PAGE);
    await say("Erstelle eine App als Taschenrechner, die auf Laptop und Handy gut aussieht.");
    expect(specialist.ran).toEqual(["web_coder"]);
  });

  it("hands the request on instead of building when the answer claims work nobody did", async () => {
    const say = await person([{ name: "werkstatt", platform: "linux", online: true }]);
    model.stream = () => answer("Ich habe die Zeile in die Datei notiz.txt geschrieben und die Datei gespeichert.");
    await say("Ich brauche auf werkstatt eine neue Zeile in der Datei notiz.txt.");
    expect(audited).toContain("fabricated_zero_work_reroute_delegated");
    expect(audited).not.toContain("final_qa_corrective_build_delegated");
  });
});

describe("a turn whose agent took a picture of its browser", () => {
  const PICTURE = { outputPath: "generated/mcp/playwright_browser_screenshot_1.png", contentType: "image/png", screenshot: true };

  it("shows it beside the answer, and takes it for no file that was made", async () => {
    const say = await person([]);
    specialist.tools = ["browser_navigate", "browser_screenshot"];
    specialist.run = { artifacts: [PICTURE] };
    model.verdict = "VERDICT: yes";
    model.stream = (call) => (call === 1 ? delegate() : answer(PAGE));
    await say("Sieh dir die Seite example.org an und baue mir eine ähnliche App.");
    expect(specialist.ran).toEqual(["computer_use_agent", "web_coder"]);
    expect(model.asked[0]).toContain("- One picture of web pages taken");
    expect(shown()).toEqual([PICTURE.outputPath]);
  });

  it("takes one the answer names for no file that was written here either", async () => {
    const say = await person([]);
    specialist.tools = ["browser_navigate", "browser_screenshot"];
    specialist.run = { artifacts: [PICTURE] };
    model.verdict = "VERDICT: yes";
    model.stream = (call) => {
      if (call === 1) return delegate();
      mkdirSync(dirname(join(dir, PICTURE.outputPath)), { recursive: true });
      writeFileSync(join(dir, PICTURE.outputPath), "png", "utf8");
      return answer(`${PAGE} So sieht example.org aus: ${PICTURE.outputPath}.`);
    };
    await say("Sieh dir die Seite example.org an und baue mir eine ähnliche App.");
    expect([model.asked.length, model.told]).toEqual([1, []]);
  });

  it("may say that the picture was saved where that was all somebody wanted", async () => {
    const say = await person([]);
    specialist.tools = ["browser_navigate", "browser_screenshot"];
    specialist.run = { artifacts: [PICTURE] };
    model.stream = (call) => (call === 1 ? delegate() : answer("Der Screenshot der Seite wurde als Datei gespeichert."));
    expect((await say("Erstelle bitte einen Screenshot der Webseite example.org und speichere ihn als Datei.")).response).toBe("Der Screenshot der Seite wurde als Datei gespeichert.");
    expect(specialist.ran).toEqual(["computer_use_agent"]);
  });
});

describe("whether a file is still to be made here", () => {
  const RUN: SwarmTaskAttempt = { agentName: "computer_use_agent", status: "completed", startedAt: "2026-12-30T18:00:10.000Z", toolNames: ["computer_snapshot"] };
  /** The two questions of a turn, with the model's reply, and how often it was asked. `evenSo`: no list knows its verb. */
  const turn = async ({ says = "VERDICT: no", fails = false, run, worked = false, pictures = 0, declined = false }: { says?: string; fails?: boolean; run?: SwarmTaskAttempt; worked?: boolean; pictures?: number; declined?: boolean }) => {
    const { turnElsewhere } = await import("../agent/work-elsewhere.js");
    let asked = 0;
    const provider = { complete: async () => { asked += 1; if (fails) throw new Error("no connection"); return { content: says }; } } as unknown as ChatProvider;
    const { fileIsMissing, nothingToBuildHere } = turnElsewhere({
      ctx: { userId: "alice", swarmState: { objective: "", startedAt: "2026-12-30T18:00:00.000Z", updatedAt: "", tasks: run ? { t: { id: "t", title: "Look at the editor", status: "completed", dependsOn: [], attempts: [run] } } : {} } } as never,
      earlier: () => "", personsWords: () => WRITE, workedElsewhere: () => worked, pictures: () => pictures, filesWritten: () => [], filesDeclined: () => (declined ? ["notiz.txt"] : []), signal: new AbortController().signal, provider: () => provider,
    });
    return { missing: await fileIsMissing(DONE, true), evenSo: await fileIsMissing(DONE, false), nothing: await nothingToBuildHere(DONE), asked };
  };

  it("is asked once for both questions, and a claim only where somebody can have made it true", async () => {
    expect(await turn({ worked: true })).toEqual({ missing: false, evenSo: false, nothing: true, asked: 1 });
    expect(await turn({ pictures: 1 })).toEqual({ missing: false, evenSo: false, nothing: true, asked: 1 });
    expect(await turn({ worked: true, says: "VERDICT: yes" })).toEqual({ missing: true, evenSo: true, nothing: false, asked: 1 });
    expect(await turn({})).toEqual({ missing: true, evenSo: false, nothing: true, asked: 1 });
    // A no to the file ends every build, and makes no "saved" true.
    expect(await turn({ worked: true, says: "VERDICT: yes", declined: true })).toEqual({ missing: true, evenSo: true, nothing: true, asked: 1 });
  });

  it("is asked again when a file has come up here meanwhile, or is named for the first time", async () => {
    const { turnElsewhere } = await import("../agent/work-elsewhere.js");
    const there: string[] = [], told: string[] = [];
    const elsewhere = turnElsewhere({
      ctx: {}, earlier: () => "", personsWords: () => WRITE, workedElsewhere: () => true, pictures: () => 0, filesWritten: (text) => there.filter((file) => text.includes(file)), filesDeclined: () => [],
      signal: new AbortController().signal,
      provider: () => ({ complete: async (messages: Messages) => { told.push(/(?:No file was made|Written) in the workspace[^\n]*/.exec(String(messages[0]!.content))![0]); return { content: "VERDICT: no" }; } }) as never,
    });
    await elsewhere.fileIsMissing(DONE, true);
    there.push("kopie.txt", "notiz.txt");
    await elsewhere.fileIsMissing(DONE, true);
    await elsewhere.nothingToBuildHere(DONE);
    await elsewhere.fileIsMissing(`${DONE} Eine Kopie liegt als kopie.txt hier.`, true);
    expect(told).toEqual(["No file was made in the workspace.", "Written in the workspace: notiz.txt. No other file was made there.", "Written in the workspace: kopie.txt, notiz.txt. No other file was made there."]);
  });

  it("is asked again when a file was declined meanwhile", async () => {
    const { turnElsewhere } = await import("../agent/work-elsewhere.js");
    const declined: string[] = [], told: string[] = [];
    const elsewhere = turnElsewhere({
      ctx: {}, earlier: () => "", personsWords: () => WRITE, workedElsewhere: () => true, pictures: () => 0, filesWritten: () => [], filesDeclined: () => declined,
      signal: new AbortController().signal,
      provider: () => ({ complete: async (messages: Messages) => { told.push(String(messages[0]!.content)); return { content: declined.length > 0 ? "VERDICT: no" : "VERDICT: yes" }; } }) as never,
    });
    expect(await elsewhere.fileIsMissing(DONE, true)).toBe(true);
    declined.push("notiz.txt");
    expect(await elsewhere.fileIsMissing(DONE, true)).toBe(false);
    expect(told.map((system) => system.includes("Not approved by the person, and so not to be made: notiz.txt."))).toEqual([false, true]);
  });

  it.each([["an answer that decides nothing", { says: "Hard to say." }], ["no answer", { fails: true }]])("goes by the signs after %s: no work elsewhere is denied, and nothing built where one points there", async (_, none) => {
    expect(await turn({ ...none })).toEqual({ missing: true, evenSo: false, nothing: false, asked: 1 });
    expect(await turn({ ...none, worked: true, run: { ...RUN, toolNames: ["computer_type"] } })).toEqual({ missing: false, evenSo: false, nothing: true, asked: 1 });
    // A picture alone makes no report true.
    expect(await turn({ ...none, pictures: 1 })).toMatchObject({ missing: true, evenSo: false, nothing: true });
    expect(await turn({ ...none, worked: true, pictures: 1 })).toMatchObject({ missing: false, evenSo: false });
    expect(await turn({ ...none, run: RUN })).toMatchObject({ missing: true, evenSo: false, nothing: true });
    expect(await turn({ ...none, run: { ...RUN, toolNames: ["grafana_dashboard_apply"] } })).toMatchObject({ nothing: true });
    expect(await turn({ ...none, run: { ...RUN, toolNames: ["write_file"] } })).toMatchObject({ nothing: false });
    // Of the turn before, which stands in the same record.
    expect(await turn({ ...none, run: { ...RUN, startedAt: "2026-12-30T17:50:00.000Z" } })).toMatchObject({ nothing: false });
    // A linked computer nobody turned to: it may be off.
    await person([{ name: "Laptop", platform: "windows" }]);
    expect(await turn({ ...none })).toEqual({ missing: true, evenSo: false, nothing: true, asked: 1 });
  });
});
