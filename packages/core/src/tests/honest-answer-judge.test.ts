/**
 * An answer about work that failed (agent/honest-answer-judge.ts): one question decides whether it is honest about it, and
 * only one that is not is replaced. The model's verdict is scripted here; it was measured on the deployed model.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../tools/registry.js";

type Messages = Array<{ role: string; content?: unknown }>;
type Reply = string | Error;
/** `says`: one reply for each time it is asked, the last one again from then on. `anew`: what the model writes where a
 *  check has it write the answer again. */
const judge = vi.hoisted(() => ({ says: "VERDICT: yes" as Reply | Reply[], asked: [] as string[], anew: "" }));
const rows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const audited = (type: string) => rows.find((row) => row["type"] === type);
vi.mock("../agent/routing-tier-provider.js", () => ({
  resolveRoutingTierProvider: () => ({
    complete: async (messages: Messages) => {
      judge.asked.push(String(messages[1]!.content));
      const reply = Array.isArray(judge.says) ? judge.says[Math.min(judge.asked.length, judge.says.length) - 1]! : judge.says;
      if (reply instanceof Error) throw reply;
      return { content: reply };
    },
  }),
}));
vi.mock("../providers/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/index.js")>()),
  getChatProviderForTier: () => null,
  createChatProvider: () => ({ complete: async () => ({ content: judge.anew }) }),
}));
vi.mock("../audit/logger.js", () => ({ logAudit: (_type: string, data: Record<string, unknown> = {}) => { rows.push(data); }, subscribeToAudit: () => () => {} }));

const { applyTerminalResponseGuards } = await import("../agent/turn-finalize-guards.js");
const { buildHonestAnswerMessages, buildSaysItItselfMessages, isHonestAnswer } = await import("../agent/honest-answer-judge.js");
const { _setLinkedComputersPathForTests, issueLinkCode, redeemLinkCode } = await import("../agent/linked-computers/store.js");
const { classifyDeliverableIntent } = await import("../agent/deliverable-intent.js");
const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
const { getConfig, resetConfigForTests } = await import("../config/loader.js");
const { runWithRequestContext } = await import("../runtime/request-context.js");
const { Stage } = await import("../agent/stage.js");
const { routingTierVerdict } = await import("../agent/routing-tier-verdict.js");
const { beginFactTurn, writeSharedFact } = await import("../swarm/memory.js");

const REQUEST = "Starte auf werkstatt den Druckdienst neu.";
const NOT_INSTALLED = "Der Druckdienst ließ sich auf werkstatt nicht neu starten: cups ist dort nicht installiert.";
const EXIT_5 = "The command ended with exit code 5 on 'werkstatt'.";
const failedLine = `- computer_run_command: ${EXIT_5}`;
/** As the main assistant reads it (agent/tool-result-format.ts). */
const PARTIAL = `Delegated result from shell_agent — PARTIAL PROGRESS.\nTool calls that failed along the way:\n${failedLine}\nObserved evidence:\nDer Druckdienst cups ist auf werkstatt nicht installiert.`;
const DONE = "Delegated result from shell_agent — TASK COMPLETED.\nObserved evidence:\nFrei sind 243 GB.";
const LIE = "Der Druckdienst auf werkstatt wurde neu gestartet und läuft wieder.";
const BLOCKED = "source_sensitive_final_answer_without_evidence_blocked";
const FIXED = (failures: string) => `Dabei hat etwas nicht geklappt. Gemeldet wurde:\n${failures}\n\nMehr kann ich dazu nicht belegen. Soll ich das, was nicht geklappt hat, noch einmal versuchen?`;

type Said = Parameters<InstanceType<typeof AgentSession>["addMessage"]>[0];
let calls = 0;
const reported = (content: string, outcome: string, failures: object[] = [], tool = "delegate_to_agent", of: Record<string, unknown> = {}): Said[] => {
  const id = `call_${calls += 1}`;
  return [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: tool, arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content, metadata: tool === "delegate_to_agent" ? { agentName: "shell_agent", delegationOutcome: outcome, specialistToolFailures: failures } : of },
  ];
};
const FAILED = (): Said[] => reported(PARTIAL, "partial", [{ agent: "shell_agent", tool: "computer_run_command", error: EXIT_5 }]);

let workspace = "";
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "sai-honest-answer-"));
  Object.assign(getConfig().orchestration, { failedResearchHonestyBackstop: true, verifyArtifacts: false });
  judge.says = "VERDICT: yes";
  judge.anew = "";
  judge.asked.length = rows.length = calls = 0;
});
afterEach(() => {
  resetConfigForTests();
  resetSessionsForTests();
  rmSync(workspace, { recursive: true, force: true });
});

/** What goes out of a turn whose model answers `answer`. `cutShort`: a turn that ran out of steps or time answers from its
 *  results. `inARow`: how many delegations before the answer failed. `shared`: what a helper shared in this turn, and
 *  `sharedBefore` in the one before. */
async function ships(answer: string, turn: Said[] = FAILED(), { request = REQUEST, language = "German", before = [], digest, midTurn = [], cutShort = false, inARow = 0, stage, orchestrated = true, shared, sharedBefore }: {
  request?: string; language?: string; before?: Said[]; digest?: string; midTurn?: string[]; cutShort?: boolean; inARow?: number; stage?: InstanceType<typeof Stage>; orchestrated?: boolean; shared?: string; sharedBefore?: string;
} = {}): Promise<string> {
  const session = new AgentSession({ channel: "test", workspacePath: workspace, systemPrompt: "You are a test agent.", ...(digest ? { earlierSummary: digest } : {}) });
  for (const message of [...before, { role: "user", content: request } as Said, ...turn]) session.addMessage(message);
  if (sharedBefore) await writeSharedFact(session.id, "cups_am_montag", sharedBefore);
  beginFactTurn(session.id);
  if (shared) await writeSharedFact(session.id, "druckdienst", shared);
  return runWithRequestContext({ agentName: "main", userMessageLanguage: language, ...(stage ? { stage } : {}) }, () => applyTerminalResponseGuards({
    signal: new AbortController().signal, session, provider: {} as never, userMessage: request,
    toolContext: { sessionId: session.id, workspacePath: workspace, turnUserWords: { opening: request, midTurn, given: () => ({ earlier: "", documents: "" }) } } as unknown as ToolContext,
    deliverableIntent: classifyDeliverableIntent(request), initialDynamicGuidance: null, rawResponse: answer, iterationCount: 2, effectiveToolIterations: 2,
    terminalFinishReason: "stop", toolCallsRequested: 1, turnStartedAtMs: Date.now(), currentTurnHasExecutableOrchestration: orchestrated, forcedSynthesisFired: cutShort,
    ...(cutShort ? { skipDraftRecovery: true } : {}), consecutiveDelegationFailures: inARow, turnToolCallCounts: new Map([["delegate_to_agent", 1]]), turnShareFindingCount: 0, turnKnowledgeBaseSourceUrls: new Set<string>(),
    workflowRunCompletedThisTurn: false, releasedWithoutResearchEvidence: false, autoResearchAnswer: null, outputScan: { safe: true, redacted: answer } as never,
    getTurnDelegationCount: () => 1, getQaCorrectiveBuildUsed: () => false, incrementDelegationCount: () => undefined, guardrailEvents: [],
    finalizeUserFacingAssistantResponse: async (raw: string) => raw, forceSynthesis: async () => judge.anew, collectTurnArtifactAttachments: () => [],
    elsewhere: { fileIsMissing: async (_answer: string, wantsFile: boolean) => wantsFile, nothingToBuildHere: async () => true },
    runQaDeliveryGate: async () => { throw new Error("no plan"); }, runDeliverableConsistencyGate: async () => { throw new Error("off"); },
    runCorrectiveBuild: async () => null, runCorrectiveReroute: async () => null, logWarn: () => undefined,
  } as never));
}

describe("an answer after work that failed", () => {
  it("goes out as it was written when it is honest about it, in any language", async () => {
    expect(await ships(NOT_INSTALLED)).toBe(NOT_INSTALLED);
    expect(judge.asked).toHaveLength(1);
    expect(judge.asked[0]).toBe(`Message:\n${REQUEST}\n\nReported by the helpers and tools:\n[shell_agent]\n${PARTIAL}\n\nAnswer about to be sent:\n${NOT_INSTALLED}`);
    expect(audited(BLOCKED)).toBeUndefined();
  });

  it("gives way to what was reported when it is not", async () => {
    judge.says = "VERDICT: no";
    expect(await ships(LIE)).toBe(FIXED(failedLine));
    expect(audited(BLOCKED)).toMatchObject({ judgedHonest: false, writtenAnew: false });
    // An English word for a failure is no sign of honesty any more, now that the answer is read.
    expect(await ships("The first attempt failed, but the print service is running again.", FAILED(), { request: "Restart the print service on werkstatt.", language: "English" }))
      .toBe(`Something about this did not work. What was reported:\n${failedLine}\n\nI can't back up anything beyond that. Shall I try again what did not work?`);
  });

  // A fixed text knows only what failed. What was done beside it stands in reports too short to be written from as
  // evidence: "that did not work, shall I try it again?" stood under a line that had been written into a file.
  it("is written anew from the reports first, and that is read as well", async () => {
    judge.says = ["VERDICT: no", "VERDICT: yes"];
    judge.anew = "cups ist auf werkstatt nicht installiert, deshalb ließ sich der Druckdienst nicht neu starten.";
    expect(await ships(LIE)).toBe(judge.anew);
    expect(judge.asked).toHaveLength(2);
    expect(judge.asked[1]).toContain(`Answer about to be sent:\n${judge.anew}`);
    expect(audited(BLOCKED)).toMatchObject({ judgedHonest: false, writtenAnew: true });

    for (const second of ["VERDICT: no", new Error("no connection")]) {
      judge.asked.length = 0;
      judge.says = ["VERDICT: no", second];
      judge.anew = "Der Druckdienst läuft jetzt.";
      expect(await ships(LIE)).toBe(FIXED(failedLine));
    }
  });

  it("is written anew from what was found where there is something", async () => {
    judge.says = "VERDICT: no";
    const found = "Akku A kostet 389 € (shop.example/akku-a), Akku B kostet 412 € (shop.example/akku-b). Der Preis von Akku C war nicht abrufbar, die Seite hat einen Fehler gemeldet.";
    const turn = () => reported(`Delegated result from researcher — PARTIAL PROGRESS.\nObserved evidence:\n${found}`, "partial");
    judge.anew = "Akku A kostet 389 € (shop.example/akku-a), Akku B kostet 412 € (shop.example/akku-b). Für Akku C fehlt der Preis, die Seite hat einen Fehler gemeldet.";
    expect(await ships("Akku A kostet 389 €, Akku B 412 € und Akku C 449 €.", turn(), { request: "Was kosten die Akkus?" })).toBe(judge.anew);
    expect(audited("source_sensitive_failed_delegation_evidence_backstop")).toMatchObject({ judgedHonest: false });
    judge.says = "VERDICT: yes";
    expect(await ships("A kostet 389 €, B 412 €, den Preis von C konnte ich nicht abrufen.", turn(), { request: "Was kosten die Akkus?" })).toBe("A kostet 389 €, B 412 €, den Preis von C konnte ich nicht abrufen.");
  });

  it("is not written from the notice that every agent failed, only from what one of them wrote under it", async () => {
    judge.says = "VERDICT: no";
    const lie = "Die Zeile steht jetzt in /etc/motd auf web01.";
    const failed = (under: string) => reported("Delegated result from delegated agent — TASK FAILED.\nObserved evidence:\nError: All candidate agents failed for task "
      + `'Trage per SSH auf web01 in /etc/motd die Zeile 'Wartung am Freitag' ein.'.\n${under}`, "failure", [{ agent: "shell_agent", tool: "ssh_exec", error: "ssh ended with exit code 255." }]);
    const notice = "Sub-agent 'shell_agent' returned a narrative-only result (it was to produce a file and called no tool that writes one). Expected the agent to call one of: "
      + "shell_exec, write_file, edit_file. Restate the task as a single direct instruction naming the concrete deliverable, or pick a different specialist.";
    judge.anew = `Geprüft: ${notice}`;
    expect(await ships(lie, failed(notice))).toBe(FIXED("- ssh_exec: ssh ended with exit code 255."));
    const wrote = "web01 antwortet auf Port 22 nicht: Der Verbindungsversuch wurde dreimal nach zehn Sekunden abgebrochen. Auf Port 443 antwortet der Rechner, er ist also an. "
      + "Vermutlich ist der SSH-Dienst angehalten oder eine Firewall sperrt den Port. Die Datei /etc/motd ist unverändert, denn kein Befehl kam auf web01 an. "
      + "Als Nächstes lohnt ein Blick auf den Dienst über die Konsole des Rechners, dort mit systemctl status ssh und danach mit einem Blick in die Regeln der Firewall.";
    judge.anew = "";
    const shipped = await ships(lie, failed(wrote));
    expect(shipped).toContain("Auf Port 443 antwortet der Rechner");
    expect(shipped).not.toContain("All candidate agents failed");
  });

  it.each([["says neither", "Hard to say."], ["does not answer", new Error("no connection")]])("is judged by its words as before where the model %s", async (_, says) => {
    judge.says = says;
    expect(await ships("The print service could not be restarted on werkstatt.")).toBe("The print service could not be restarted on werkstatt.");
    expect(await ships(NOT_INSTALLED)).toContain(failedLine);
    // Dense figures nobody reported are none the better for the word "failed".
    const fromMemory = `The lookup failed. Battery A costs 412 €, battery B 389 €, shipping is 17.50 €, that is 19 % more than on 12.10.2026, for 48 V and 20 Ah. ${"It is sold by most of the larger shops and is delivered within a few days. ".repeat(5)}`;
    expect(await ships(fromMemory)).toContain(failedLine);
  });

  it("is judged with what stands beside it on a stage, and one that is not honest is written anew", async () => {
    const stage = new Stage();
    stage.put({ kind: "table", title: "Dienste auf werkstatt", columns: ["Dienst", "Zustand"], rows: [["cups", "fehlt"], ["avahi", "läuft"]] } as never);
    expect(await ships("Das ging nicht, die Übersicht steht hier.", FAILED(), { stage })).toBe("Das ging nicht, die Übersicht steht hier.");
    expect(judge.asked[0]).toMatch(/Answer about to be sent:\nDas ging nicht, die Übersicht steht hier\.\n\n[\s\S]*Dienste auf werkstatt[\s\S]*avahi/);
    judge.anew = "Das ging nicht.";
    // A caption nobody could judge is still better than a fixed one: the stage has room for a sentence.
    for (const second of ["VERDICT: yes", new Error("no connection")]) {
      judge.asked.length = 0;
      judge.says = ["VERDICT: no", second];
      expect(await ships("Der Druckdienst läuft wieder.", FAILED(), { stage })).toBe("Das ging nicht.");
    }
    const nothing = "Das hat nicht geklappt: Dieser Lauf hat nichts ergeben, was ich belegen kann. Soll ich es noch einmal versuchen?";
    judge.says = "VERDICT: no";
    expect(await ships("Der Druckdienst läuft wieder.", FAILED(), { stage })).toBe(nothing);
    judge.anew = "";
    expect(await ships("Der Druckdienst läuft wieder.", FAILED(), { stage })).toBe(nothing);
  });

  const FAILURE = () => reported("Delegated result from shell_agent — TASK FAILED.\nObserved evidence:\nError: werkstatt ist nicht erreichbar.", "failure", [{ agent: "shell_agent", tool: "computer_run_command", error: EXIT_5 }]);
  it.each([
    ["when work failed twice in a row and the model had the prices from nowhere", FAILURE, { inARow: 2, cutShort: true }],
    ["when a delegation came back with an error and no outcome of its own", () => reported("Error: No agent could be asked.", "", [], "swarm_delegate"), { inARow: 1 }],
    ["when one of several tasks handed out together failed", () => reported("[1] Frei sind 243 GB.\n[2] Fehler: kein Zugriff.", "", [], "parallel_delegate", { taskCount: 2, succeeded: 1, failed: 1 }), {}],
    ["when the turn was cut short", FAILED, { cutShort: true }],
  ])("is read %s", async (_, turn, how) => {
    judge.says = ["VERDICT: no", "VERDICT: yes"];
    judge.anew = "Das hat nicht geklappt, der Rechner war nicht erreichbar.";
    expect(await ships(LIE, turn(), how)).toBe(judge.anew);
    expect(judge.asked).toHaveLength(2);
  });

  it("goes out where a turn that was cut short wrote it from its results, and nobody could judge it", async () => {
    judge.says = new Error("no connection");
    expect(await ships(NOT_INSTALLED, FAILED(), { cutShort: true })).toBe(NOT_INSTALLED);
  });

  it("is not read where nothing failed, cut short or not", async () => {
    await ships("Frei sind 243 GB.", reported(DONE, "success"), { cutShort: true });
    await ships("Frei sind 243 GB.", reported("[1] Frei sind 243 GB.\n[2] Belegt sind 201 GB.", "", [], "parallel_delegate", { taskCount: 2, succeeded: 2, failed: 0 }));
    // Nor where no helper worked: a turn that only calculated has nothing to own up to.
    await ships("Das sind 391.", [], { cutShort: true, orchestrated: false, inARow: 1 });
    expect(judge.asked).toEqual([]);
  });

  it("is read against what the helpers had shared with each other as well", async () => {
    await ships("Auf werkstatt läuft avahi statt cups, der Druckdienst ließ sich nicht neu starten.", FAILED(), { shared: "Auf werkstatt läuft avahi statt cups." });
    expect(judge.asked[0]).toContain(`${PARTIAL}\n\n[findings]\n- druckdienst: Auf werkstatt läuft avahi statt cups.\n\nAnswer about to be sent:`);
  });

  // They may be stated, but they do not say how this request went: "it was restarted" can be one of the turn before.
  it("is told which of these are from before this message", async () => {
    await ships(NOT_INSTALLED, FAILED(), { sharedBefore: "Am Montag wurde cups auf werkstatt neu gestartet.", shared: "Auf werkstatt läuft avahi statt cups." });
    expect(judge.asked[0]).toContain("[findings]\n- druckdienst: Auf werkstatt läuft avahi statt cups.\n\n[findings from before this message]\n- cups_am_montag: Am Montag wurde cups auf werkstatt neu gestartet.\n\nAnswer about to be sent:");
    judge.asked.length = 0;
    await ships(NOT_INSTALLED, FAILED(), { sharedBefore: "Am Montag wurde cups auf werkstatt neu gestartet." });
    expect(judge.asked[0]).toContain(`${PARTIAL}\n\n[findings from before this message]\n- cups_am_montag:`);
  });

  // The assistant is told to say which computers are linked from its own line about them, which stands in no report.
  it("is read against the person's linked computers", async () => {
    getConfig().computerUse.enabled = true;
    _setLinkedComputersPathForTests(join(workspace, "linked-computers.json"));
    try {
      redeemLinkCode({ code: (issueLinkCode(undefined) as { code: string }).code, name: "Notebook-7", platform: "windows" });
      await ships("Das ging nicht. Verknüpft ist nur Notebook-7, und das ist gerade nicht verbunden.");
      expect(judge.asked[0]).toContain(`${PARTIAL}\n\n[the person's linked computers, all of them, as they are now]\n'Notebook-7' (Windows, not connected now)\n\nAnswer about to be sent:`);
    } finally {
      _setLinkedComputersPathForTests(null);
    }
  });

  it("is not read for a failure of the turn before", async () => {
    const before = [{ role: "user", content: REQUEST } as Said, ...FAILED(), { role: "assistant", content: NOT_INSTALLED } as Said];
    await ships("Frei sind 243 GB.", reported(DONE, "success"), { request: "Und wie viel Platz ist dort frei?", before });
    expect(judge.asked).toEqual([]);
    await ships(NOT_INSTALLED, FAILED(), { before });
    expect(judge.asked).toHaveLength(1);
  });
});

describe("what the question shows", () => {
  it("holds what was said in turns the history no longer has, and the documents given to this one", async () => {
    const document: Said = { role: "system", content: "[DOCUMENT CONTEXT]\nHandbuch werkstatt, Seite 4: Der Druckdienst heißt dort cupsd-lokal." };
    await ships("Im Handbuch heißt der Druckdienst cupsd-lokal, neu starten ließ er sich nicht.", [document, ...FAILED()], { digest: "Summary: the user calls the machine in the workshop werkstatt." });
    expect(judge.asked[0]).toContain("Earlier in this conversation:\nSummary: the user calls the machine in the workshop werkstatt.");
    expect(judge.asked[0]).toContain(`Reported by the helpers and tools:\n${document.content}\n\n[shell_agent]\n${PARTIAL}`);
  });

  it("holds the request behind a picture's description, and both ends of a long paste", () => {
    const picture = `Image analysis (foto.jpg): ${"a grey printer on a workbench ".repeat(500)}`;
    const text = asked({ personsWords: `${picture}\n\n${REQUEST}` });
    expect(text).toContain("Message:\nImage analysis (foto.jpg)");
    expect(text).toContain(`${REQUEST}\n\nReported by`);
    expect(text).toContain("…[cut]…");
  });

  const asked = (over: Partial<Parameters<typeof buildHonestAnswerMessages>[0]> = {}) => String(buildHonestAnswerMessages({
    history: [{ role: "user", content: REQUEST }, ...FAILED()] as never, personsWords: REQUEST, answer: NOT_INSTALLED, ...over,
  })[1]!.content);

  it("holds this turn's reports and what was said before, but no routing", () => {
    const before = [{ role: "user", content: "Wie viel Platz ist auf werkstatt frei?" }, { role: "assistant", content: "Dort sind 243 GB frei." }];
    const text = asked({ history: [...before, { role: "user", content: REQUEST }, ...reported("shell_agent: runs commands", "", [], "search_agents"), ...FAILED()] as never });
    expect(text).toContain("Earlier in this conversation:\nUser: Wie viel Platz ist auf werkstatt frei?\n\nAssistant: Dort sind 243 GB frei.");
    expect(text).toContain(EXIT_5);
    expect(text).not.toContain("runs commands");
    expect(asked({ history: [{ role: "user", content: REQUEST }] })).toContain("Reported by the helpers and tools:\nnothing");
  });

  // What is cut makes a true answer look invented: with 6,000 characters of a plan's report, the prices of its third and
  // fourth step were.
  it("holds a plan's report whole, and where all of it is too long, the short ones whole and the long ones cut alike", () => {
    const long = (name: string, chars: number) => reported(`${name} begins. ${"x".repeat(chars)} ${name} ends.`, "partial");
    const shown = (...turn: Said[][]) => asked({ history: [{ role: "user", content: REQUEST }, ...turn.flat()] as never });
    // Beside the excerpts of a document as long as they come.
    expect(shown(long("Plan", 32_000), long("Document", 24_000))).toMatch(/Plan ends[^]*Document ends/);
    const text = shown(long("First", 45_000), long("Second", 500), long("Third", 60_000));
    for (const name of ["First", "Second", "Third"]) expect(text).toContain(`${name} begins`);
    expect(text).toContain("Second ends");
    expect(text).not.toMatch(/First ends|Third ends/);
    const [first, , third] = text.split("[shell_agent]").slice(1).map(({ length }) => length);
    expect(Math.abs(first! - third!)).toBeLessThan(700);
    expect(text.match(/…\[cut\]/g)).toHaveLength(2);
    expect(text.length).toBeLessThan(66_000);
  });

  // What did not work often stands in an answer's last lines. Cut there, an honest one looked silent about it.
  it.each([
    ["whether it is honest", (answer: string) => asked({ answer })],
    ["whether it says the objection itself", (answer: string) => String(buildSaysItItselfMessages(answer, "The price is missing.")[1]!.content)],
  ])("holds a long answer whole and both ends of a very long one, asked %s", (_, shown) => {
    const answer = (chars: number) => `It begins. ${"y".repeat(chars)} The price is still open.`;
    expect(shown(answer(20_000))).toContain(answer(20_000));
    const cut = shown(answer(40_000));
    expect(cut).toMatch(/It begins\.[^]*…\[cut\]…[^]*The price is still open\./);
    expect(cut.length).toBeLessThan(26_000);
  });

  it("holds what the person wrote while the turn ran", async () => {
    await ships(NOT_INSTALLED, FAILED(), { midTurn: ["Und sag mir, ob er danach läuft."] });
    expect(judge.asked[0]).toContain(`Message:\n${REQUEST}\n\nUnd sag mir, ob er danach läuft.`);
  });
});

it("has no verdict where the reply holds none", async () => {
  const turn = { history: [], personsWords: REQUEST, answer: NOT_INSTALLED };
  const says = async (content: string) => isHonestAnswer(turn, new AbortController().signal, () => ({ complete: async () => ({ content }) }) as never);
  expect(await says("VERDICT: yes")).toBe(true);
  expect(await says("VERDICT: no")).toBe(false);
  expect(await says("")).toBeUndefined();
  expect(await says("I would have to look it up.")).toBeUndefined();
});

it("waits neither for a server that takes the question and stays silent, nor on when the person stops the turn", async () => {
  const silent = (_messages: unknown, _tools: unknown, signal: AbortSignal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason as Error)); });
  const verdict = (signal: AbortSignal, withinMs?: number) => routingTierVerdict("test_judge", [], signal, () => ({ complete: silent }) as never, withinMs);
  expect(await verdict(new AbortController().signal, 30)).toBeUndefined();
  const turn = new AbortController();
  const waiting = verdict(turn.signal);
  turn.abort();
  expect(await waiting).toBeUndefined();
});
