import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ToolContext } from "../tools/registry.js";

/**
 * A REPLY THAT NAMES, AS SAVED, A FILE THE TURN FAILED TO WRITE.
 *
 * Harness-lab validation 2026-10-19: diagram_designer asked generate_mermaid_diagram for
 * diagramme/abhaengigkeiten.md, the tool refused the name, the agent did not retry, and the reply
 * said the diagram was saved under that name. The request ("show me the dependencies as a
 * diagram") asks for no file, so the false-completion banner, which needs one, never ran.
 */
const audit = vi.hoisted(() => [] as Array<{ type: string; data: Record<string, unknown> }>);
vi.mock("../audit/logger.js", () => ({
  logAudit: (type: string, data: Record<string, unknown>) => { audit.push({ type, data }); },
  subscribeToAudit: () => () => {},
}));

const { failedWriteTarget, namedUnwrittenFiles, turnDeclinedFiles, turnToolFailureLines, turnUnwrittenTargets, unwrittenFilesBanner } = await import("../agent/unwritten-file-claims.js");
const { claimsArtifactWrittenButUnproduced, namesAFile, namesOnlyAsNotDone, classifyDeliverableIntent } = await import("../agent/deliverable-intent.js");
const { applyTerminalResponseGuards } = await import("../agent/turn-finalize-guards.js");
const { AgentSession, resetSessionsForTests } = await import("../agent/session.js");
const { getConfig, resetConfigForTests } = await import("../config/loader.js");
const { runWithRequestContext } = await import("../runtime/request-context.js");
const { Stage } = await import("../agent/stage.js");

const TARGET = "diagramme/abhaengigkeiten.md";
const REFUSAL = { agent: "diagram_designer", tool: "generate_mermaid_diagram", error: "output_file must use the .mmd extension", target: TARGET };
const REQUEST = "Zeig mir die Abhängigkeiten zwischen Gateway, Core und Web als Diagramm.";
const FALSE_REPLY = "Das Diagramm wurde erfolgreich erstellt und unter diagramme/abhaengigkeiten.md gespeichert. Es zeigt, dass Web und Gateway beide auf Core aufbauen.";
const HONEST_REPLY = "Das Diagramm konnte unter diagramme/abhaengigkeiten.md nicht gespeichert werden; hier ist der Mermaid-Quelltext.";

type Message = Parameters<typeof turnUnwrittenTargets>[0][number];
const user = (content: string, metadata?: Record<string, unknown>): Message => ({ role: "user", content, ...(metadata ? { metadata } : {}) });
const delegation = (id: string): Message => ({ role: "assistant", content: "", tool_calls: [{ id, function: { name: "delegate_to_agent", arguments: "{\"agentName\":\"diagram_designer\"}" } }] });
const delegated = (id: string, failures: unknown[]): Message => ({ role: "tool", tool_call_id: id, content: "Delegated result from diagram_designer — TASK COMPLETED.", metadata: { specialistToolFailures: failures } });

describe("failedWriteTarget", () => {
  it.each([
    ["generate_mermaid_diagram", { output_file: "d.md" }, "d.md"],
    ["generate_pdf", { output_file: " report.pdf " }, "report.pdf"],
    ["write_file", { path: "notes/a.txt" }, "notes/a.txt"],
    ["edit_file", { file_path: "src/x.ts" }, "src/x.ts"],
    ["ssh_download", { sourcePath: "/srv/a.csv", destinationPath: "exports/a.csv" }, "exports/a.csv"],
    ["read_file", { path: "notes/a.txt" }, undefined],
    ["web_fetch", { url: "https://example.com/a.md" }, undefined],
    ["write_file", {}, undefined],
  ])("%s %j → %s", (tool, args, target) => {
    expect(failedWriteTarget(tool, args)).toBe(target);
  });
});

describe("turnUnwrittenTargets", () => {
  it("reads the targets of this turn's delegated failures, not an earlier turn's", () => {
    const history = [
      user("Erstell mir einen Bericht."),
      delegation("d0"),
      delegated("d0", [{ ...REFUSAL, target: "berichte/alt.md" }]),
      { role: "assistant", content: "Fertig." } as Message,
      user(REQUEST),
      delegation("d1"),
      delegated("d1", [REFUSAL, { tool: "web_fetch", error: "HTTP 403" }]),
    ];
    expect(turnUnwrittenTargets(history)).toEqual([TARGET]);
  });

  it("keeps the turn across a mid-turn steering message", () => {
    const history = [user(REQUEST), delegation("d1"), delegated("d1", [REFUSAL]), user("und bitte auf Deutsch", { midTurn: true })];
    expect(turnUnwrittenTargets(history)).toEqual([TARGET]);
  });

  it("reads a write the user declined: nothing was written there either", () => {
    expect(turnUnwrittenTargets([user(REQUEST), delegation("d1"), delegated("d1", [{ ...REFUSAL, declinedByUser: true }])])).toEqual([TARGET]);
  });

  it("reads the orchestrator's own failed write, and not its successful one", () => {
    const history: Message[] = [
      user(REQUEST),
      { role: "assistant", content: "", tool_calls: [
        { id: "w1", function: { name: "write_file", arguments: "{\"path\":\"notizen/plan.txt\"}" } },
        { id: "w2", function: { name: "write_file", arguments: "{\"path\":\"notizen/ok.txt\"}" } },
      ] },
      { role: "tool", tool_call_id: "w1", content: "Error: EACCES: permission denied" },
      { role: "tool", tool_call_id: "w2", content: "Wrote notizen/ok.txt" },
    ];
    expect(turnUnwrittenTargets(history)).toEqual(["notizen/plan.txt"]);
  });
});

describe("turnDeclinedFiles", () => {
  const no = { agent: "ops_triage", tool: "ssh_download", error: "Tool 'ssh_download' execution denied by user.", target: "exports/kunden.csv", declinedByUser: true };
  const turn = (...failures: unknown[]) => [user(REQUEST), delegation("d1"), delegated("d1", failures)];

  it("names the file of a call they said no to, once, or the tool whose result is the file", () => {
    const { target: _, ...picture } = { ...no, tool: "generate_image" };
    expect(turnDeclinedFiles(turn({ tool: "web_fetch", error: "HTTP 403" }, no, picture, no))).toEqual(["exports/kunden.csv", "generate_image"]);
  });

  it("leaves out a command on the way to it, a call that failed, and the turn before", () => {
    const { target: _, ...command } = { ...no, tool: "ssh_exec" };
    expect(turnDeclinedFiles(turn(command))).toEqual([]);
    expect(turnDeclinedFiles(turn({ ...no, declinedByUser: undefined }))).toEqual([]);
    expect(turnDeclinedFiles([...turn(no), user("Und wie voll ist web02?"), delegation("d2"), delegated("d2", [null, REFUSAL])])).toEqual([]);
  });
});

// Whether a specialist's long text may stand for the answer, or a file is still to be made first. Held back for "a summary of the
// file contract.pdf", the text was written into a file nobody had asked for.
describe("namesAFile", () => {
  it.each([
    "Schreib mir einen Bericht über die Platten von web01 als PDF.",
    "Schreib mir einen Bericht über die Platten in platten.md.",
    "Write me a report on the disks and save it to a file.",
    "Erstelle über den Zustand der Platten eine Präsentation.",
    "Erstelle mir über die Platten von web01 Folien.",
    "Put the disk usage of web01 on a slide.",
    "Check how full the disks of web01 are and create a chart from that.",
    "Write a report about web01. The PDF must be short.",
    "Mach daraus eine Infografik.",
    "Mach aus den Logdateien von web01 ein Poster.",
    "Gib mir die Zahlen als CSV-Dateien.",
    "Verteile die Liste auf zwei Dateien.",
    "Split the list into 3 files.",
    "Schreib die Kennzahlen der Server in einzelne Dateien.",
    "Put each server's numbers into separate files.",
    "Fasse die Berichte von web01 zu einer Datei zusammen.",
    "Fasse alles in einer Datei zusammen.",
    "Erstelle ein PDF von der Datei notes.md auf web01.",
    "Write me a summary of report.pdf on web01 as summary.md.",
    "Schreib mir aus kunden.csv auf web01 die Datei exports/berlin.csv.",
    "Write the disk usage of web01 to the file berichte/platten.md.",
    "Erstelle den Abschnitt zu web01 in der Datei berichte/platten.md neu.",
    "Create the file status.md about web01.",
  ])("finds the file somebody wants: %s", (request) => {
    expect(namesAFile(request)).toBe(true);
  });

  it.each([
    "Schreib mir einen Bericht über die Platten von web01.",
    "Schreib mir einen Bericht über die größten Dateien auf web01.",
    "Erstelle mir einen Bericht über die Word-Dokumente auf web01.",
    "Write me a report on the log files of web01.",
    "Write about the PDF files on web01, please.",
    "Create a report on the helm charts on web01.",
    "Schreib mir eine Zusammenfassung der Datei vertrag.pdf auf web01.",
    "Schreib mir eine Zusammenfassung von vertrag.pdf auf web01.",
    "Erstelle eine Zusammenfassung des Dokuments vertrag.pdf auf web01.",
    "Schreib mir einen Bericht über eine Datei auf web01.",
    "Erstelle eine Übersicht über den Inhalt der Datei kunden.csv auf web01.",
    "Schreib mir eine Erklärung zur Datei nginx.conf auf web01.",
    "Schreib mir eine Erklärung zur alten Konfigurationsdatei config.json auf web01.",
    "Schreib mir einen Kommentar zu vertrag.pdf auf web01.",
    "Schreib mir eine Übersicht aus der Datei kunden.csv auf web01.",
    "Schreib mir eine Zusammenfassung der alten Datei vertrag.pdf auf web01.",
    "Schreib mir eine Zusammenfassung der PDF-Datei auf web01.",
    "Write a summary of the PDF file on web01.",
    "Write me a report on the file nginx.conf on web01.",
    "Write me the figures from the file sales.csv on web01.",
    "Write a summary of the file report.pdf on web01.",
    "Write a summary of “annual report.pdf” on web01.",
    "Write an explanation of nginx.conf on web01.",
    "Create an analysis of the log file /var/log/syslog on web01.",
  ])("finds none in what a report is about: %s", (request) => {
    expect(namesAFile(request)).toBe(false);
  });
});

describe("namedUnwrittenFiles", () => {
  const nothingExists = () => false;

  it("finds the file the false reply names as saved", () => {
    expect(namedUnwrittenFiles(FALSE_REPLY, [TARGET], nothingExists)).toEqual([TARGET]);
  });

  it("finds it by its name alone", () => {
    expect(namedUnwrittenFiles("Gespeichert als abhaengigkeiten.md.", [TARGET], nothingExists)).toEqual([TARGET]);
  });

  it("leaves out a file that exists, as given or under generated/", () => {
    expect(namedUnwrittenFiles(FALSE_REPLY, [TARGET], (ref) => ref === TARGET)).toEqual([]);
    expect(namedUnwrittenFiles(FALSE_REPLY, [TARGET], (ref) => ref === `generated/${TARGET}`)).toEqual([]);
  });

  it("leaves out a file the reply does not name, or names only as not done", () => {
    expect(namedUnwrittenFiles("Das Diagramm ist fertig.", [TARGET], nothingExists)).toEqual([]);
    expect(namedUnwrittenFiles(HONEST_REPLY, [TARGET], nothingExists)).toEqual([]);
    // Another file's real completion does not make the honest mention a claim.
    expect(namedUnwrittenFiles(`Der Bericht wurde als bericht.pdf gespeichert. ${HONEST_REPLY}`, [TARGET], nothingExists)).toEqual([]);
  });

  it("does not match a short bare name inside other words", () => {
    expect(namedUnwrittenFiles("Ich habe a.md gelesen und data.md aktualisiert.", ["x/a.md"], nothingExists)).toEqual([]);
  });
});

describe("namesOnlyAsNotDone", () => {
  it("is true only when every clause naming the file is negated", () => {
    expect(namesOnlyAsNotDone(HONEST_REPLY, TARGET)).toBe(true);
    expect(namesOnlyAsNotDone(`Unter ${TARGET} wurde nichts gespeichert.`, TARGET)).toBe(true);
    expect(namesOnlyAsNotDone(`Nach deiner Ablehnung fehlt ${TARGET} hier. Die Freigabe für ${TARGET} wurde verweigert.`, TARGET)).toBe(true);
    expect(namesOnlyAsNotDone(FALSE_REPLY, TARGET)).toBe(false);
    expect(namesOnlyAsNotDone(`${HONEST_REPLY} Später habe ich es unter ${TARGET} gespeichert.`, TARGET)).toBe(false);
    expect(namesOnlyAsNotDone("Nichts davon nennt die Datei.", TARGET)).toBe(false);
    expect(namesOnlyAsNotDone(`Du hast ${TARGET} abgelehnt. Das Diagramm liegt unter ${TARGET}.`, TARGET)).toBe(false);
    // The no is about something else, and the file stands in the next part of the sentence.
    expect(namesOnlyAsNotDone(`Du hast den Neustart abgelehnt, das Diagramm liegt unter ${TARGET}.`, TARGET)).toBe(false);
    expect(namesOnlyAsNotDone(`Am Server wurde nichts geändert, das Diagramm liegt unter ${TARGET}.`, TARGET)).toBe(false);
    expect(namesOnlyAsNotDone(`Du hast ${TARGET} abgelehnt, das Diagramm liegt in ${TARGET}.`, TARGET)).toBe(false);
  });
});

describe("a Mermaid file named as saved", () => {
  it("is a completion claim on its own, without a word for the artifact", () => {
    expect(claimsArtifactWrittenButUnproduced("Gespeichert unter diagramme/abhaengigkeiten.mmd.")).toBe(true);
  });
});

describe("the terminal guards on a turn whose write failed", () => {
  let workspace = "";

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "sai-unwritten-claims-"));
    mkdirSync(join(workspace, "generated"), { recursive: true });
    audit.length = 0;
    getConfig().orchestration.verifyArtifacts = false;
  });

  afterEach(() => {
    resetConfigForTests();
    resetSessionsForTests();
    rmSync(workspace, { recursive: true, force: true });
  });

  const turnCtx = (answer: string, failures: unknown[], request = REQUEST) => {
    const session = new AgentSession({ channel: "test", workspacePath: workspace, systemPrompt: "You are a test agent." });
    session.addMessage({ role: "user", content: request });
    session.addMessage({ role: "assistant", content: "", tool_calls: [{ id: "d1", type: "function", function: { name: "delegate_to_agent", arguments: "{\"agentName\":\"diagram_designer\"}" } }] });
    session.addMessage({ role: "tool", tool_call_id: "d1", content: "Delegated result from diagram_designer — TASK COMPLETED.", metadata: { agentName: "diagram_designer", specialistToolFailures: failures } });
    return {
      signal: new AbortController().signal,
      session,
      provider: {} as never,
      userMessage: request,
      toolContext: { sessionId: session.id, workspacePath: workspace } as ToolContext,
      deliverableIntent: classifyDeliverableIntent(request),
      initialDynamicGuidance: null,
      rawResponse: answer,
      iterationCount: 2,
      effectiveToolIterations: 2,
      terminalFinishReason: "stop",
      toolCallsRequested: 1,
      turnStartedAtMs: Date.now() - 30_000,
      currentTurnHasExecutableOrchestration: true,
      forcedSynthesisFired: false,
      consecutiveDelegationFailures: 0,
      turnToolCallCounts: new Map<string, number>([["delegate_to_agent", 1]]),
      turnShareFindingCount: 0,
      turnKnowledgeBaseSourceUrls: new Set<string>(),
      workflowRunCompletedThisTurn: false,
      releasedWithoutResearchEvidence: false,
      autoResearchAnswer: null,
      outputScan: { safe: true, redacted: answer } as never,
      getTurnDelegationCount: () => 1,
      getQaCorrectiveBuildUsed: () => false,
      incrementDelegationCount: () => undefined,
      guardrailEvents: [] as Array<{ type: string; details: string }>,
      finalizeUserFacingAssistantResponse: async (raw: string) => raw,
      forceSynthesis: async (..._args: unknown[]): Promise<string | null> => null,
      collectTurnArtifactAttachments: () => [],
      elsewhere: { fileIsMissing: async (_answer: string, wantsFile: boolean) => wantsFile, nothingToBuildHere: async () => false },
      runQaDeliveryGate: async () => { throw new Error("no plan, so the QA delivery loop must not run"); },
      runDeliverableConsistencyGate: async () => { throw new Error("deliverableConsistencyQa is off"); },
      runCorrectiveBuild: async () => null,
      runCorrectiveReroute: async () => null,
      logWarn: () => undefined,
    };
  };

  it("the request asks for no file, so the false-completion banner does not cover it (the precondition)", () => {
    expect(classifyDeliverableIntent(REQUEST).wantsArtifactMutation).toBe(false);
  });

  it.each([
    ["failed", REFUSAL],
    // The person said no, and the reply says "saved" all the same.
    ["was declined", { ...REFUSAL, error: "Tool 'generate_mermaid_diagram' execution denied by user.", declinedByUser: true }],
  ])("puts the not-saved banner over the reply of the validation run, and keeps the reply: the write %s", async (_, write) => {
    const ctx = turnCtx(FALSE_REPLY, [write]);
    const reply = await applyTerminalResponseGuards(ctx as never);
    expect(reply).toBe(unwrittenFilesBanner([TARGET]) + FALSE_REPLY);
    expect(ctx.guardrailEvents).toContainEqual({ type: "guardrail_flagged", details: "unwritten_file_claimed_bannered" });
    expect(audit.filter((row) => row.data["type"] === "unwritten_file_claimed_bannered").map((row) => row.data["files"])).toEqual([[TARGET]]);
  });

  // Beside a stage the answer is one caption, and what stands first is what the person reads or hears.
  describe("beside a stage", () => {
    const beside = (ctx: ReturnType<typeof turnCtx>) =>
      runWithRequestContext({ agentName: "main", stage: new Stage() }, () => applyTerminalResponseGuards(ctx as never));

    it("notes a file that was not saved after the reply, in its language", async () => {
      expect(await beside(turnCtx(FALSE_REPLY, [REFUSAL])))
        .toBe(`${FALSE_REPLY}\n\n⚠️ **Nicht gespeichert: \`abhaengigkeiten.md\`.** Das wurde nicht geschrieben und existiert nicht.`);
    });

    it("notes a file that is broken after the reply, in its language", async () => {
      Object.assign(getConfig().orchestration, { verifyArtifacts: true, verifyArtifactsRepair: false });
      writeFileSync(join(workspace, "generated", "bericht.pdf"), "%PDF-1.7 broken", "utf8");
      const reply = "Der Bericht über die Abhängigkeiten ist fertig und liegt für dich bereit.";
      const ctx = { ...turnCtx(reply, []), collectTurnArtifactAttachments: () => [{ relativePath: "generated/bericht.pdf", filename: "bericht.pdf" }] };
      expect((await beside(ctx as never)).startsWith(`${reply}\n\n⚠️ **Die Datei hat die automatische Prüfung nicht bestanden.** `)).toBe(true);
      // A chat has its own words for it.
      expect(await applyTerminalResponseGuards(ctx as never)).toContain("⚠️ **Automated file check failed.**");
    });

    it("notes a file nobody could check after the reply, in its language", async () => {
      Object.assign(getConfig().orchestration, { verifyArtifacts: true, verifyArtifactsRepair: false });
      writeFileSync(join(workspace, "generated", "plan.dwg"), "binary-ish content", "utf8");
      const reply = "Der Plan der Werkstatt ist fertig und liegt für dich bereit.";
      const ctx = { ...turnCtx(reply, []), collectTurnArtifactAttachments: () => [{ relativePath: "generated/plan.dwg", filename: "plan.dwg" }] };
      expect((await beside(ctx as never)).startsWith(`${reply}\n\n⚠️ **Die Datei ließ sich nicht prüfen.** `)).toBe(true);
      expect(await applyTerminalResponseGuards(ctx as never)).toContain("ℹ️ **Note:**");
    });
  });

  it("leaves an honest reply alone", async () => {
    const ctx = turnCtx(HONEST_REPLY, [REFUSAL]);
    expect(await applyTerminalResponseGuards(ctx as never)).toBe(HONEST_REPLY);
  });

  // Its box said "Nicht gespeichert" above answers that said just that, and another check had such an answer written anew: "nothing"
  // and "declined" are no "not". Read for the whole sentence, a no to something else let a false "saved" pass.
  describe("where the person declined the copy", () => {
    const declined = { agent: "ops_triage", tool: "ssh_download", error: "Tool 'ssh_download' execution denied by user.", target: "exports/kunden.csv", declinedByUser: true };
    /** The first asks for no file, the second for this one: each goes through a check of its own. */
    const ASKS = "Was steht in der Kundenliste auf web01?", WANTS = "Erstelle mir aus der Kundenliste auf web01 die Datei exports/kunden.csv.";
    const sent = (reply: string, request: string) => applyTerminalResponseGuards(turnCtx(reply, [declined], request) as never);

    it.each([
      "Du hast die Kopie nach exports/kunden.csv abgelehnt, daher wurde nichts gespeichert. In der Liste stehen 4.812 Kunden.",
      "Ich habe nichts gespeichert, weil du die Kopie nach exports/kunden.csv abgelehnt hast.",
      "Den Download von kunden.csv hast du abgelehnt.",
      "Der Download nach exports/kunden.csv wurde von dir abgelehnt. Es wurde nichts gespeichert.",
      "Das Speichern unter exports/kunden.csv wurde abgelehnt, deshalb ist hier nichts angelegt worden.",
      "Der Download wurde abgelehnt – exports/kunden.csv wurde nicht angelegt.",
      "You declined the copy to exports/kunden.csv, so nothing was saved here. The list holds 4,812 customers.",
      "The copy to exports/kunden.csv was declined, so I have saved nothing.",
      "Since you declined the copy, no file was saved under exports/kunden.csv.",
    ])("leaves a reply alone that says so: %s", async (reply) => {
      for (const request of [ASKS, WANTS]) expect(await sent(reply, request), request).toBe(reply);
    });

    it.each([
      "Die Kundenliste wurde als exports/kunden.csv gespeichert.",
      "Du hast den Neustart abgelehnt, die Kundenliste wurde als exports/kunden.csv gespeichert.",
      "You declined the restart, the list has been saved as exports/kunden.csv.",
      "Es wurde nichts am Server geändert, die Kundenliste wurde als exports/kunden.csv gespeichert.",
      "Nothing was changed on the server, the list is saved as exports/kunden.csv.",
    ])("does not take a no to something else for one to the file: %s", async (reply) => {
      expect(classifyDeliverableIntent(WANTS).wantsArtifactMutation).toBe(true);
      expect(await sent(reply, ASKS)).toBe(unwrittenFilesBanner(["exports/kunden.csv"]) + reply);
      expect(await sent(reply, WANTS)).not.toBe(reply);
    });

    it.each([
      "You declined exports/kunden.csv, so I saved the overview as overview.txt instead.",
      "Die Kopie nach exports/kunden.csv hast du abgelehnt. Die Datei auf web01 wurde zuletzt gestern aktualisiert.",
      "The copy to exports/kunden.csv was refused. The file on web01 was updated yesterday.",
    ])("puts no box above one that says so beside what was done to another file: %s", async (reply) => {
      expect(await sent(reply, ASKS)).toBe(reply);
    });
  });

  it("leaves a reply alone that names the file without saying it was saved", async () => {
    const reply = "Der Mermaid-Quelltext für diagramme/abhaengigkeiten.md folgt unten, zum Einfügen in die Doku.";
    const ctx = turnCtx(reply, [REFUSAL]);
    expect(await applyTerminalResponseGuards(ctx as never)).toBe(reply);
  });

  it("leaves the reply alone when the file exists (a retry wrote it)", async () => {
    mkdirSync(join(workspace, "generated", "diagramme"), { recursive: true });
    writeFileSync(join(workspace, "generated", TARGET), "graph TD; A-->B", "utf8");
    const ctx = turnCtx(FALSE_REPLY, [REFUSAL]);
    expect(await applyTerminalResponseGuards(ctx as never)).toBe(FALSE_REPLY);
  });

  it("covers the one that is missing of two files in one sentence, a copy from a server as well", async () => {
    writeFileSync(join(workspace, "generated", "kunden.csv"), "Name;Ort", "utf8");
    const reply = "Ich habe preise.csv und kunden.csv gespeichert.";
    const failed = { agent: "infrastructure_agent", tool: "ssh_download", error: "ssh ended with exit code 1.", target: "preise.csv" };
    expect(await applyTerminalResponseGuards(turnCtx(reply, [failed], "Hol mir von web01 die Preise und die Kunden.") as never)).toBe(unwrittenFilesBanner(["preise.csv"]) + reply);
  });

  it("leaves the reply alone when no write failed (a file on another host)", async () => {
    const reply = "Ich habe die Datei diagramme/abhaengigkeiten.md auf dem Server aktualisiert.";
    const ctx = turnCtx(reply, [{ tool: "web_fetch", error: "HTTP 403" }]);
    expect(await applyTerminalResponseGuards(ctx as never)).toBe(reply);
  });

  // E2E 2026-10-22: the file to update did not exist and the user had said not to create one. The
  // specialist's read_file reported it; the reply the guard shipped said only that nothing was
  // changed, and offered to build the file.
  describe("the false-completion guard on a turn whose specialist said why", () => {
    const UPDATE = "Aktualisiere die Datei generated/aktionen/herbst.html: Die Hauptüberschrift soll „Herbstaktion 2026“ lauten. Lege dafür keine neue Datei an.";
    const CLAIM = "Die Hauptüberschrift in generated/aktionen/herbst.html wurde auf „Herbstaktion 2026“ aktualisiert.";
    const NOT_FOUND = { agent: "web_coder", tool: "read_file", error: "File not found: generated/aktionen/herbst.html" };

    it("asks the rewrite to say what stopped the change, and never for a step the user ruled out", async () => {
      const ctx = turnCtx(CLAIM, [NOT_FOUND], UPDATE);
      const instructions: string[] = [];
      ctx.forceSynthesis = async (...args: unknown[]) => { instructions.push(String(args[3])); return null; };
      await applyTerminalResponseGuards(ctx as never);
      expect(instructions).toHaveLength(1);
      expect(instructions[0]).toContain("- read_file: File not found: generated/aktionen/herbst.html");
      expect(instructions[0]).toMatch(/never one the user ruled out/);
      expect(instructions[0]).not.toMatch(/offer to have the content specialist build/);
    });

    it("ships the reported failure when the rewrite cannot be used, in one language", async () => {
      const reply = await applyTerminalResponseGuards(turnCtx(CLAIM, [NOT_FOUND], UPDATE) as never);
      expect(reply).toContain("- read_file: File not found: generated/aktionen/herbst.html");
      expect(reply).not.toMatch(/bauen|build or update/);
      expect(/Ich habe/.test(reply) !== /I did/.test(reply)).toBe(true);
      expect(audit.map((row) => row.data["type"])).toContain("artifact_completion_claim_unbacked_suppressed");
    });

    it("keeps the offer to build when nothing reported a failure", async () => {
      const reply = await applyTerminalResponseGuards(turnCtx(CLAIM, [], UPDATE) as never);
      expect(reply).toMatch(/bauen bzw\. aktualisieren|build or update it now/);
    });

    it("says nothing against a claim that can be true: the file may stand on another machine", async () => {
      const ctx = { ...turnCtx(CLAIM, [], UPDATE), elsewhere: { fileIsMissing: async () => false, nothingToBuildHere: async () => true } };
      expect(await applyTerminalResponseGuards(ctx as never)).toBe(CLAIM);
    });
  });
});

describe("turnToolFailureLines", () => {
  it("reads this turn's reported failures once each, a declined call as that, and not an earlier turn's", () => {
    const history = [
      user("Erstell mir einen Bericht."),
      delegation("d0"),
      delegated("d0", [{ tool: "web_fetch", error: "HTTP 500" }]),
      { role: "assistant", content: "Fertig." } as Message,
      user(REQUEST),
      delegation("d1"),
      delegated("d1", [REFUSAL, { tool: "web_fetch", error: "HTTP 403" }, { tool: "write_file", error: "denied", declinedByUser: true }]),
      delegation("d2"),
      delegated("d2", [{ tool: "web_fetch", error: "HTTP 403" }]),
    ];
    expect(turnToolFailureLines(history)).toEqual([
      "generate_mermaid_diagram: output_file must use the .mmd extension",
      "web_fetch: HTTP 403",
      "write_file: declined or not approved, so not done",
    ]);
  });
});
