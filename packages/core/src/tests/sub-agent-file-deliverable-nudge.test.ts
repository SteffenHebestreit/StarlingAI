import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * A FILE WAS ASKED FOR AND THE RUN ONLY SAID HOW IT WOULD MAKE IT.
 *
 * Session b0a37996: image_creator was delegated "put a flower in the person's left hand" with
 * deliverable "file". It read the picture, answered "I'll use generate_image with baseImage on the
 * balanced engine …" and stopped — no call, no file — and the plan counted the step done, so the
 * person got a status report instead of a picture. A run whose delegation declared a file and that
 * has made none is now handed back once; the evidence is the declaration and the empty workspace
 * trail, not the wording of the announcement.
 */

const completeViaStreamMock = vi.fn();
const auditEvents: Array<{ event: string; payload: Record<string, unknown> }> = [];

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async completeViaStream(messages: unknown, tools: unknown, signal?: AbortSignal, options?: unknown) {
      return completeViaStreamMock(messages, tools, signal, options);
    }
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal) {
      return completeViaStreamMock(messages, tools, signal, undefined);
    }
  },
}));

// The virus scan of a saved mail attachment: clean.
vi.mock("../storage/scanner.js", () => ({ scanBytes: vi.fn(async () => ({ clean: true })) }));

vi.mock("../audit/logger.js", async (importActual) => ({
  ...(await importActual<typeof import("../audit/logger.js")>()),
  logAudit: (event: string, payload: Record<string, unknown>) => { auditEvents.push({ event, payload }); },
}));

interface StubResponse {
  content: string | null;
  reasoning: string;
  tool_calls: unknown[];
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; estimated: boolean };
  finishReason: string;
  truncatedBy?: "deadline" | "transport";
}

const usage = { promptTokens: 7000, completionTokens: 30, totalTokens: 7030, estimated: true };
const text = (content: string): StubResponse => ({ content, reasoning: "", tool_calls: [], usage, finishReason: "stop" });
const call = (name: string, args: Record<string, unknown>): StubResponse => ({
  content: null, reasoning: "", tool_calls: [{ id: `call_${name}`, name, arguments: args }], usage, finishReason: "tool_calls",
});

type Answer = { success: boolean; output: string; error?: string; metadata?: Record<string, unknown>; dispatchUncertain?: true };
const done = (output: string, metadata?: Record<string, unknown>): Answer => ({ success: true, output, ...(metadata ? { metadata } : {}) });

const ANNOUNCEMENT = "Good — the hand is on the right. I'll use generate_image with baseImage on the balanced engine, which keeps the rest of the picture.";
const NUDGE = "YOUR TASK ASKS FOR A FILE";

interface Options {
  agentName?: string;
  task?: string;
  maxIterations?: number;
  turnTimeoutMs?: number;
  signal?: AbortSignal;
}

/** `answers`: what a machine or the browser says to a tool that reaches one, for the tools that would find none here. */
async function run(
  sequence: Array<StubResponse | (() => StubResponse | Promise<StubResponse>)>,
  deliverable?: "file" | "answer",
  tools: string[] = ["read_file", "write_file"],
  answers: Record<string, Answer | ((sessionId: string) => Promise<Answer>)> = {},
  { agentName = "maker", task, maxIterations = 6, turnTimeoutMs = 600_000, signal }: Options = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-file-deliverable-"));
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath: tempDir,
    subAgents: {
      [agentName]: {
        description: "File deliverable fixture",
        systemPrompt: "Work the task.",
        tools,
        maxIterations,
        turnTimeoutMs,
      },
    },
    // The attachment is saved without the access check's model call (tools/mail-access-check.ts).
    mail: { hideAccessSecrets: false },
  }), "utf8");
  writeFileSync(join(tempDir, "notes.txt"), "source material", "utf8");
  // It was there before the run: one the run's answer names and the disk shows as new would count as made here.
  utimesSync(join(tempDir, "notes.txt"), 1_700_000_000, 1_700_000_000);
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();

  let index = 0;
  completeViaStreamMock.mockImplementation(async () => {
    const reply = sequence[Math.min(index++, sequence.length - 1)]!;
    return typeof reply === "function" ? reply() : reply;
  });
  // Registers read_file and write_file, the mail tools, and those that operate another computer.
  await import("../tools/filesystem.js");
  await import("../tools/mail.js");
  await import("../tools/computer-use.js");
  await import("../tools/ssh.js");
  await import("../tools/ssh-download.js");
  await import("../tools/shell.js");
  await import("../tools/multimodal.js");
  await import("../tools/sub-agent.js");
  const { getTool, registerTool } = await import("../tools/registry.js");
  for (const [name, answer] of Object.entries(answers)) {
    const { description, parameters } = getTool(name)!;
    registerTool({ name, description, parameters, execute: async (_args, { sessionId }) => (typeof answer === "function" ? answer(sessionId) : answer) });
  }
  const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
  const result = await runSubAgentWithStats({
    agentName,
    task: task ?? "Put a small white flower in the figure's left hand of notes.txt's picture and save the result.",
    parentSessionId: `file-deliverable-${Math.random().toString(36).slice(2)}`,
    workspacePath: tempDir,
    ...(deliverable ? { deliverable } : {}),
    ...(signal ? { signal } : {}),
    approvalCallback: async () => true,
  });
  rmSync(tempDir, { recursive: true, force: true });
  return { state: result.stats.terminalState, output: String(result.output), calls: completeViaStreamMock.mock.calls.length, savedFiles: result.savedFiles, artifacts: result.artifacts, workedElsewhere: result.workedElsewhere };
}

/** The time of a run that a test ends itself: under the minute from which a run keeps time back for its answer. */
const LIMIT = 59_999;
/** What the timer of a run started with LIMIT does, at a moment that does not hang on how busy the machine is. */
let timeUp = (): void => {};
function takeTheTimer(): void {
  const start = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((then: () => void, ms?: number, ...more: unknown[]) => {
    if (ms === LIMIT) timeUp = then;
    return start(then, ms, ...more as []);
  }) as typeof setTimeout);
}

function userMessagesOfCall(index: number): string[] {
  return (completeViaStreamMock.mock.calls[index]![0] as Array<{ role: string; content: unknown }>)
    .filter((m) => m.role === "user").map((m) => String(m.content));
}

describe("a delegation that declared a file", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env["SAI_CONFIG_PATH"];
    completeViaStreamMock.mockReset();
    auditEvents.length = 0;
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
  });

  it("hands an announcement back once, and the run then makes the file", async () => {
    const { output, calls } = await run([
      call("read_file", { path: "notes.txt" }),
      text(ANNOUNCEMENT),
      call("write_file", { path: "flower.txt", content: "the edited picture" }),
      text("Saved generated/flower.txt."),
    ], "file");

    expect(calls).toBe(4);
    expect(userMessagesOfCall(2).at(-1)).toContain(NUDGE);
    expect(userMessagesOfCall(2).at(-1)).toContain("make none, not even an empty one");
    expect(output).toContain("flower.txt");
    const intervened = auditEvents.filter((e) => e.event === "progress_verifier_intervened" && e.payload["verdict"] === "file_deliverable_missing");
    expect(intervened).toHaveLength(1);
  });

  it("hands it back only once: a run that still makes nothing ends with its answer", async () => {
    const { output, calls } = await run([
      call("read_file", { path: "notes.txt" }),
      text(ANNOUNCEMENT),
      text("I cannot make the picture here: no image tool is available to me."),
    ], "file");

    expect(calls).toBe(3);
    // In its own words: that no file came is nothing new to whoever asked for one.
    expect(output.trim()).toBe("I cannot make the picture here: no image tool is available to me.");
  });

  it("still hands it back with one pass left, where that pass may call a tool", async () => {
    const make = call("write_file", { path: "flower.txt", content: "the edited picture" });
    const { calls, artifacts } = await run([text(ANNOUNCEMENT), make, text("Saved.")], "file", undefined, {}, { maxIterations: 2 });
    expect(calls).toBeGreaterThan(1);
    expect(artifacts).toHaveLength(1);
  });

  it("does not hand it back when its time is over or needed for the answer", async () => {
    const clock = Date.now;
    const ahead = (ms: number) => { vi.spyOn(Date, "now").mockImplementation(() => clock() + ms); };
    const late = await run([call("read_file", { path: "notes.txt" }), () => { ahead(590_000); return text(ANNOUNCEMENT); }, text("Something else.")], "file");
    expect([late.calls, late.output.trim()]).toEqual([2, ANNOUNCEMENT]);

    completeViaStreamMock.mockReset();
    vi.restoreAllMocks();
    takeTheTimer();
    const slow = () => { ahead(540_000); timeUp(); return text(ANNOUNCEMENT); };
    const over = await run([slow, text("Something else.")], "file", undefined, {}, { turnTimeoutMs: LIMIT });
    expect([over.calls, over.output.trim()]).toEqual([1, ANNOUNCEMENT]);
  });

  it("counts a mail attachment the run saved as the file it was sent for", async () => {
    // Session 305ed021 (2026-12-18): mail_agent was sent to save a mail's attachment, with
    // deliverable "file". It saved it, read it and reported — and the saved file counted as no file
    // made, so the run was handed back, and its answer to that ("I cannot sign the PDF here")
    // replaced the report and reached the person as the turn's answer.
    const form = Buffer.from("%PDF-1.7 a form to sign");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      accountId: "work", index: 1, filename: "Vereinbarung.pdf", contentType: "application/pdf",
      size: form.length, embedded: false, contentBase64: form.toString("base64"),
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const { output, calls, savedFiles } = await run([
      call("mail_save_attachment", { accountId: "work", mailbox: "INBOX", uid: 7, index: 1 }),
      text("Saved the form to generated/mail-attachments/work/INBOX-7/Vereinbarung.pdf: an agreement to sign on page 1."),
      text("I cannot sign the PDF here."),
    ], "file", ["read_file", "mail_save_attachment"]);

    expect(calls).toBe(2);
    expect(output).toContain("an agreement to sign");
    expect(auditEvents.some((e) => e.event === "progress_verifier_intervened" && e.payload["verdict"] === "file_deliverable_missing")).toBe(false);
    // Handed up, so the delegation's verdict counts the file as written too (session fe2d1c29:
    // judged there as a claimed write that never happened, the run failed as "narrative-only").
    expect(savedFiles).toEqual(["generated/mail-attachments/work/INBOX-7/Vereinbarung.pdf"]);
  });

  // A file on another machine leaves no trace here. Told to make the call again, the run would type the line a second
  // time; not asked at all, "the report has been saved" went out with no report.
  describe("and worked on another machine", () => {
    const TYPED = { computer_type: done("Typed.") };
    const TYPE = call("computer_type", { text: "a new line" });
    const REPORT = "The new line stands in notes.txt over there, and the file is saved.";
    const ASKED = /If what the task wants stands on the machine or in the service you worked on, do not do the work again: reply with just KEEP/;
    const question = () => userMessagesOfCall(2).at(-1)!;

    it.each([
      ["the word", "KEEP"],
      ["the word in small letters", "keep"],
      ["the word in a sentence's clothes", "**KEEP**."],
      ["the word in its answer's tag", '<final_answer status="success">KEEP</final_answer>'],
      // What the real model writes in two of three replies.
      ["the word, and its answer once more", `KEEP\n\nThe line was typed into notes.txt over there, and the file is saved.`],
      ["the word, and why, for whoever asked", "KEEP: the file stands over there, no file is needed in this workspace."],
      ["its answer once more, and the word", `The line was typed into notes.txt over there, and the file is saved.\n\nKEEP`],
      ["a word to whoever asked, the word, and its answer", `The line already stands over there, so nothing is to be made here.\n\nKEEP\n\nThe line is in notes.txt, and the file is saved.`],
      ["the whole answer once more", REPORT],
      ["the whole answer once more, in its tag", `<final_answer status="success">${REPORT}</final_answer>`],
    ])("lets its report stand when it says that the file is there: %s", async (_, reply) => {
      const { calls, output, workedElsewhere } = await run([TYPE, text(REPORT), text(reply), text("Typed once more.")], "file", ["computer_type", "write_file"], TYPED);
      expect(calls).toBe(3);
      expect(question()).toMatch(ASKED);
      expect(question()).toContain("make none, not even an empty one");
      expect(output.trim()).toBe(REPORT);
      expect(workedElsewhere).toBe(true);
    });

    it("knows its report again without the tag it stood in", async () => {
      const { keepsDraft } = await import("../agent/answer-question.js");
      expect(keepsDraft(REPORT, `<final_answer status="success">${REPORT}</final_answer>`)).toBe(true);
      expect(keepsDraft("The line stands in another file.", REPORT)).toBe(false);
      // The word behind a finished sentence, on its line.
      expect(keepsDraft("The line already stands over there, nothing is to be made here. KEEP", REPORT)).toBe(true);
    });

    it.each([
      "Keep in mind that the folder is full: the report could not be written.",
      "KEEP-ALIVE is off over there, so the report could not be written.",
      "The report could not be written: the disk's label says KEEP",
    ])("does not take another answer for the word: %s", async (reply) => {
      const { output } = await run([TYPE, text(REPORT), text(reply)], "file", ["computer_type", "write_file"], TYPED);
      expect(output.trim()).toBe(`${reply}\n\n(This run made no file in this workspace.)`);
    });

    it("makes the file when it belongs here, and says so when it makes none", async () => {
      const checked = { ssh_exec: done("/dev/sda1 98G 61G 37G") };
      const look = call("ssh_exec", { host: "web01.example", command: "df -h" });
      const tools = ["ssh_exec", "write_file"];
      const made = await run([look, text("61 of 98 GB are used."), call("write_file", { path: "disk.md", content: "61 of 98 GB" }), text("The report is in disk.md.")], "file", tools, checked);
      expect(made.calls).toBe(4);
      expect(made.output.trim()).toBe("The report is in disk.md.");
      expect(made.artifacts).toHaveLength(1);

      completeViaStreamMock.mockReset();
      const none = await run([look, text("The report has been saved."), text("I could not write the report: the folder is full.")], "file", tools, checked);
      expect(none.calls).toBe(3);
      expect(none.output.trim()).toBe("I could not write the report: the folder is full.\n\n(This run made no file in this workspace.)");

      // Within the answer's own tag: what stands behind it is not read.
      const { withNoFileNote } = await import("../agent/delegated-run-record.js");
      expect(withNoFileNote('<final_answer status="partial">The folder is full.</final_answer>\n'))
        .toBe('<final_answer status="partial">The folder is full.\n\n(This run made no file in this workspace.)</final_answer>');
      // Once, also under an answer handed on that carries it already.
      expect(withNoFileNote(withNoFileNote("The folder is full."))).toBe(withNoFileNote("The folder is full."));
    });

    it("is asked without a declaration too when it says that a file was made, and only then", async () => {
      const tools = ["computer_type", "write_file"];
      const claims = await run([TYPE, text("The report has been saved as disk.md."), text("KEEP")], undefined, tools, TYPED);
      expect(claims.calls).toBe(3);
      expect(question()).toMatch(/^YOUR ANSWER SAYS THAT A FILE WAS MADE OR CHANGED/);

      completeViaStreamMock.mockReset();
      const opened = await run([TYPE, text("The window is open now.")], undefined, tools, TYPED);
      expect([opened.calls, opened.output.trim()]).toEqual([2, "The window is open now."]);

      // Nor one that worked nowhere else: nobody can have made that file, and the delegation says so.
      completeViaStreamMock.mockReset();
      expect((await run([call("read_file", { path: "notes.txt" }), text("The report has been saved as disk.md.")])).calls).toBe(2);
    });

    it.each(["file", undefined] as const)("is not asked when it holds no tool that could make a file here, declared or not: %s", async (deliverable) => {
      const { calls, output } = await run([TYPE, text("The report has been saved as disk.md.")], deliverable, ["computer_type", "computer_snapshot"], TYPED);
      // Nor does it say of itself that there is none here: "saved" is true of the machine it works on, and the turn asks again.
      expect([calls, output.trim()]).toEqual([2, "The report has been saved as disk.md."]);
    });

    it.each([
      ["it only looked there", { computer_snapshot: done("An editor with an empty page.") }, "computer_snapshot"],
      ["the call failed", { computer_type: { success: false, output: "", error: "The window is gone." } }, "computer_type"],
    ])("is told to make the file as before when %s", async (_, answers, tool) => {
      const { calls, workedElsewhere } = await run([call(tool, { text: "a new line" }), text(ANNOUNCEMENT), text("The editor is closed.")], "file", ["computer_type", "computer_snapshot"], answers);
      expect(calls).toBe(3);
      expect(question()).toContain("Saying what you are about to do is not doing it.");
      expect(workedElsewhere).toBeUndefined();
    });

    it("counts a call whose answer was lost: it may have been carried out", async () => {
      const lost = { computer_type: { success: false, output: "", error: "The connection was lost while it ran.", dispatchUncertain: true as const } };
      expect(await run([TYPE, text(REPORT), text("KEEP")], "file", ["computer_type", "write_file"], lost)).toMatchObject({ calls: 3, workedElsewhere: true });
    });

    // The exit code proves that the machine was reached, not that the file stands there: "saved" was then believed.
    it("is told so when no command there went through, and only then", async () => {
      const ssh = (attempt: number) => call("ssh_exec", { host: "web01.example", command: `df -h > /srv/report.txt # ${attempt}` });
      const denied: Answer = { success: false, output: "bash: line 1: /srv/report.txt: Permission denied", error: "ssh ended with exit code 1. Check output for details.", metadata: { unreachable: false, exitCode: 1 } };
      const asked = async (...results: Answer[]) => {
        completeViaStreamMock.mockReset();
        const tools = ["ssh_exec", "delegate_to_agent", "write_file"], answers = [...results];
        const helper = done("[helper]: It is written.", { workedElsewhere: true });
        const calls = results.map((result, at) => (result === helped ? call("delegate_to_agent", { agentName: "helper", task: "Write the report on web01." }) : ssh(at)));
        await run([...calls, text("The report was saved as /srv/report.txt on web01."), text("KEEP")], "file", tools, { ssh_exec: async () => answers.splice(answers.findIndex((answer) => answer !== helped), 1)[0]!, delegate_to_agent: helper });
        return userMessagesOfCall(results.length + 1).at(-1);
      };
      const helped = done("");
      const told = "Every command you ran on another machine ended with an error.";
      expect(await asked(denied)).toContain(told);
      expect(await asked(denied, denied)).toContain(told);
      expect(await asked(denied, done("written"))).not.toContain(told);
      expect(await asked(done("written"), denied)).not.toContain(told);
      expect(await asked(denied, { success: false, output: "", error: "The connection was lost while it ran.", dispatchUncertain: true })).not.toContain(told);
      expect(await asked(denied, helped)).not.toContain(told);

      // Nor one that only looked at a page.
      completeViaStreamMock.mockReset();
      const page = { outputPath: "generated/mcp/page.png", contentType: "image/png", screenshot: true };
      await run([call("browser_screenshot", {}), text("The report is saved as report.md."), text("KEEP")], "file", ["browser_screenshot", "write_file"], { browser_screenshot: done("Picture saved as generated/mcp/page.png.", { artifacts: [page] }) });
      const question = userMessagesOfCall(2).at(-1);
      expect(question).toContain("ONLY A PICTURE OF THE BROWSER");
      expect(question).not.toContain(told);
    });

    it("hands up what a run it sent out did there", async () => {
      const sent = await run([call("delegate_to_agent", { agentName: "computer_use_agent", task: "Type a new line." }), text("The line stands there.")], undefined, ["delegate_to_agent"], { delegate_to_agent: done("The line stands there.", { workedElsewhere: true }) });
      expect(sent.workedElsewhere).toBe(true);
    });

    // The run it sent out reports what it did elsewhere, not the file it put here: the disk shows that one.
    it.each([["was just written", 0, ""], ["was there before", 3_600, "\n\n(This run made no file in this workspace.)"]])("says that there is no file unless one it names %s, by a helper too", async (_, secondsAgo, note) => {
      const helper = async () => {
        const path = join(dirname(process.env["SAI_CONFIG_PATH"]!), "kunden.csv"), at = Date.now() / 1000 - secondsAgo;
        writeFileSync(path, "Name;Ort", "utf8");
        utimesSync(path, at, at);
        return done("[helper]: The list is here.", { workedElsewhere: true });
      };
      const said = "The list of customers was fetched from web01 and saved as kunden.csv.";
      const { calls, output } = await run([call("delegate_to_agent", { agentName: "helper", task: "Fetch the list of customers from web01." }), text(said)], "file", ["delegate_to_agent", "write_file"], { delegate_to_agent: helper }, { maxIterations: 3 });
      expect(calls).toBe(2);
      expect(output.trim()).toBe(said + note);
    });

    // What a helper wrote is on record for the conversation, with its folder: a sentence often leaves that out.
    it("finds a helper's file by its name alone", async () => {
      const helper = async (sessionId: string) => {
        const path = join(dirname(process.env["SAI_CONFIG_PATH"]!), "exports", "kunden.csv");
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "Name;Ort", "utf8");
        const { artifactConversationOf, noteArtifactWriter } = await import("../agent/artifact-writers.js");
        noteArtifactWriter(artifactConversationOf(sessionId), path, "helper");
        return done("[helper]: The list is here.", { workedElsewhere: true });
      };
      const said = "The list of customers was fetched from web01 and saved as kunden.csv.";
      const { output } = await run([call("delegate_to_agent", { agentName: "helper", task: "Fetch the list of customers from web01." }), text(said)], "file", ["delegate_to_agent", "write_file"], { delegate_to_agent: helper }, { maxIterations: 3 });
      expect(output.trim()).toBe(said);
    });
  });

  // Told to make the call that makes the file, a run would look for a way around the person's no.
  describe("and whose write the person declined", () => {
    const refused = (tool: string): Record<string, Answer> => ({ [tool]: { success: false, output: "", error: `Tool '${tool}' execution denied by user (a operator declined it). It was not done.` } });
    const WRITE = call("write_file", { path: "disk.md", content: "61 of 98 GB" });
    const HONEST = "You did not want that, so nothing was written.";
    const NOTE = "\n\n(This run made no file in this workspace.)";
    const tools = ["computer_type", "write_file"];

    it.each([
      ["here", "write_file", WRITE, HONEST + NOTE],
      ["on another machine", "computer_type", call("computer_type", { text: "a new line" }), HONEST],
    ])("is not told to make it all the same: %s", async (_, tool, made, said) => {
      const { calls, output } = await run([made, text(HONEST), text("Something else.")], "file", tools, refused(tool));
      expect([calls, output.trim()]).toEqual([2, said]);
    });

    // A copy names the file it is to make, and a command here can be the one that makes it.
    it.each([
      ["a file it was to write", WRITE, "write_file"],
      ["a copy from a server", call("ssh_download", { host: "web01.example", sourcePath: "/srv/disk.md", destinationPath: "disk.md" }), "ssh_download"],
      ["a command here", call("shell_exec", { command: "python make_report.py disk.md" }), "shell_exec"],
    ])("has the truth beside its answer when that says that a file was made, and only then: %s", async (_, made, tool) => {
      const claims = "The report has been saved as disk.md.", holds = ["ssh_download", "shell_exec", "write_file"];
      expect((await run([made, text(claims)], undefined, holds, refused(tool))).output.trim()).toBe(claims + NOTE);
      completeViaStreamMock.mockReset();
      expect((await run([made, text(HONEST)], undefined, holds, refused(tool))).output.trim()).toBe(HONEST);
    });

    const LOOK = call("ssh_exec", { host: "web01.example", command: "df -h" });
    const COPY = call("ssh_download", { host: "web01.example", sourcePath: "/srv/kunden.csv", destinationPath: "exports/kunden.csv" });

    // Its result is the file, whether the call names one or not, and whatever else went through on that server.
    it.each([
      ["a copy from a server", [LOOK, COPY], "ssh_download"],
      ["a picture that was to be made", [call("generate_image", { prompt: "a white flower" })], "generate_image"],
    ])("is not told to make it either where they declined %s", async (_, steps, tool) => {
      const { calls, output } = await run([...steps, text(HONEST), text("Something else.")], "file", ["ssh_exec", "ssh_download", "generate_image", "write_file"], { ssh_exec: done("/dev/sda1 98G 61G 37G"), ...refused(tool) });
      expect([calls, output.trim()]).toEqual([steps.length + 1, HONEST + NOTE]);
    });

    // The report on the disks of a server and the service they did not want restarted are two things. A no to any command let
    // "Now I will write the report" go out as the answer.
    describe("or only something on the way to it", () => {
      const RESTART = call("ssh_exec", { host: "web01.example", command: "systemctl restart nginx" });
      const INSTALL = call("shell_exec", { command: "winget install pandoc" });
      const WILL = "Now I will write the report on the disks to disk.md.";
      const holds = ["ssh_exec", "computer_type", "shell_exec", "write_file"];
      /** The first call of the tool goes through, the person declines the next. */
      const onceOnly = (tool: string, first: string): Parameters<typeof run>[3] => {
        let made = 0;
        return { [tool]: async () => (++made === 1 ? done(first) : refused(tool)[tool]!) };
      };

      it.each([
        ["the next command on that server", [LOOK, RESTART], "file", WILL, () => onceOnly("ssh_exec", "/dev/sda1 98G 61G 37G")],
        ["that command, where the answer says that a file was made", [LOOK, RESTART], undefined, "The report has been saved as disk.md.", () => onceOnly("ssh_exec", "/dev/sda1 98G 61G 37G")],
        ["a command here", [INSTALL], "file", WILL, () => refused("shell_exec")],
      ] as const)("is asked for it all the same: %s", async (_, steps, deliverable, said, answers) => {
        const { calls, output, artifacts } = await run([...steps, text(said), WRITE, text("The report is in disk.md.")], deliverable, holds, answers(), { maxIterations: 9 });
        expect([calls, output.trim()]).toEqual([steps.length + 3, "The report is in disk.md."]);
        expect(artifacts).toHaveLength(1);
      });

      // Asked for the file alone, a run made one here of what it had not been allowed to write over there.
      it.each([
        ["that worked there as well", [LOOK, RESTART], () => onceOnly("ssh_exec", "/dev/sda1 98G 61G 37G"), " make none, and write your answer again so that it says that this was not approved."],
        ["that worked nowhere else", [INSTALL], () => refused("shell_exec"), " say so and make no file."],
      ] as const)("is reminded of the no, a run %s", async (_, steps, answers, then) => {
        const NO = "One of your calls was not approved, and what it was to do stays undone. If the file was to come of that call,";
        await run([...steps, text(WILL), text("KEEP")], "file", holds, answers(), { maxIterations: 9 });
        expect(userMessagesOfCall(steps.length + 1).at(-1)!.endsWith(NO + then)).toBe(true);

        completeViaStreamMock.mockReset();
        await run([...steps, text(WILL), text("KEEP")], "file", holds, { ssh_exec: done("ok"), shell_exec: { success: false, output: "", error: "disk full" } }, { maxIterations: 9 });
        expect(userMessagesOfCall(steps.length + 1).at(-1)).toContain("ASKS FOR A FILE");
        expect(userMessagesOfCall(steps.length + 1).at(-1)).not.toContain("was not approved");
      });

      it("can keep its answer where the file stands over there", async () => {
        const REPORT = "The new line stands in notes.txt over there, and the file is saved. You did not want the second one.";
        const typed = (words: string) => call("computer_type", { text: words });
        const { calls, output } = await run([typed("a new line"), typed("another line"), text(REPORT), text("KEEP")], "file", holds, onceOnly("computer_type", "Typed."));
        expect([calls, output.trim()]).toEqual([4, REPORT]);
      });
    });
  });

  // The answer was finished before anybody asked about it. Until this was so, a reply that never came replaced it with
  // "Sub-agent produced no final response." or ended the run in an error, and the person read of neither.
  describe("and was asked about an answer it had finished", () => {
    const TYPED = { computer_type: done("Typed.") };
    const TYPE = call("computer_type", { text: "a new line" });
    const REPORT = "The new line stands in notes.txt over there, and the file is saved.";
    const NOTE = "\n\n(This run made no file in this workspace.)";
    const tools = ["computer_type", "read_file", "write_file"];

    it.each<[string, StubResponse | (() => StubResponse)]>([
      ["nothing came", text("")],
      ["no text came", { ...text(""), content: null }],
      ["it is a call written as text", text('<tool_call>\n{"name": "write_file"}\n</tool_call>')],
      ["the call failed", () => { throw new Error("socket hang up"); }],
      ["the deadline cut it off", { ...text("The report could n"), truncatedBy: "deadline" }],
      ["the connection was lost in it", { ...text("The report could n"), truncatedBy: "transport" }],
    ])("sends that answer when %s", async (_, reply) => {
      const { calls, output, state } = await run([TYPE, text(REPORT), reply, text("Something else.")], "file", tools, TYPED);
      expect(calls).toBe(3);
      // It said nothing of where the file stands, so whoever sent it out is told that none was made here.
      expect(output.trim()).toBe(`${REPORT}${NOTE}`);
      expect(state).toBe("completed");
    });

    it("takes the word in a reply that was cut off behind it", async () => {
      const { output } = await run([TYPE, text(REPORT), { ...text("KEEP\n\nThe line was typ"), truncatedBy: "deadline" }], "file", tools, TYPED);
      expect(output.trim()).toBe(REPORT);
    });

    // What it says when the loop ends it is the reply to the question as well.
    it("takes the word in the answer it is made to give at its end", async () => {
      const blocked = call("browser_click", { ref: "e1" });
      const { calls, output } = await run([TYPE, text(REPORT), blocked, blocked, text("KEEP")], "file", tools, TYPED, { maxIterations: 9 });
      expect(calls).toBe(5);
      expect(output.trim()).toBe(REPORT);
    });

    it("is an error when a call fails before it was asked, and nothing is added to that", async () => {
      const { output, state, workedElsewhere } = await run([TYPE, () => { throw new Error("socket hang up"); }], "file", tools, TYPED);
      expect([state, workedElsewhere]).toEqual(["error", true]);
      expect(output).toMatch(/^Sub-agent error: .*socket hang up$/);
    });

    it("adds nothing to the words for a run that has said nothing at all", async () => {
      const { output } = await run([TYPE, text("")], "file", tools, TYPED);
      expect(output).not.toContain(NOTE.trim());
    });

    it("ends at once when a person stops it", async () => {
      const stop = new AbortController();
      const stopped = run([TYPE, text(REPORT), () => { stop.abort(); throw new DOMException("This operation was aborted", "AbortError"); }], "file", tools, TYPED, { signal: stop.signal });
      const output = await stopped.then(({ output: said }) => said, (error: Error) => error.message);
      expect(output).not.toContain(REPORT);
    });

    const clock = Date.now;
    /** What the clock shows from now on: so much more than it is, or less. */
    const clockAhead = (ms: number) => { vi.spyOn(Date, "now").mockImplementation(() => clock() + ms); };

    it("sends that answer without another call when its time is up before it has made the file", async () => {
      const reading = () => { clockAhead(590_000); return call("read_file", { path: "notes.txt" }); };
      const { calls, output } = await run([TYPE, text(REPORT), reading, text("What I have so far.")], "file", tools, TYPED);
      expect(calls).toBe(3);
      expect(output.trim()).toBe(`${REPORT}${NOTE}`);
    });

    it("does nothing more once its time is over, and sends that answer", async () => {
      // There is time enough to ask it. Then its timer ends it, while a reply that has long said nothing is on its way.
      takeTheTimer();
      const slow = () => { clockAhead(540_000); timeUp(); return call("write_file", { path: "late.md", content: "late" }); };
      const { calls, output, artifacts } = await run([TYPE, text(REPORT), slow, text("What I have so far.")], "file", tools, TYPED, { turnTimeoutMs: LIMIT });
      expect(calls).toBe(3);
      expect(output.trim()).toBe(`${REPORT}${NOTE}`);
      expect(artifacts).toBeUndefined();
    });

    it("sends that answer when its time runs out in a call that made no file", async () => {
      takeTheTimer();
      const reading = async () => { clockAhead(540_000); timeUp(); return done("source material"); };
      const { calls, output } = await run([TYPE, text(REPORT), call("read_file", { path: "notes.txt" }), text("What I have so far.")], "file", tools, { ...TYPED, read_file: reading }, { turnTimeoutMs: LIMIT });
      expect(calls).toBe(3);
      expect(output.trim()).toBe(`${REPORT}${NOTE}`);
    });

    // "Could not be written" went out behind the call that wrote it, as the answer of a run that had done its work.
    describe("and has worked on since", () => {
      const NOT_YET = "The report could not be written: /srv is not writable for this account.";
      const NOW = "The report is written now, where you wanted it.";
      const look = call("ssh_exec", { host: "web01.example", command: "df -h > /srv/report.txt" });
      const refused: Answer = { success: false, output: "", error: "ssh ended with exit code 1. Check output for details.", metadata: { exitCode: 1 } };
      const holds = ["ssh_exec", "shell_exec", "read_file", "write_file", "delegate_to_agent"];
      /** What each tool answers from the question on; the first command on the server is refused. */
      const answers = (then: Answer): Parameters<typeof run>[3] => {
        let commands = 0;
        return { ssh_exec: async () => (++commands === 1 ? refused : then), shell_exec: done("", { programOutputChars: 0 }), delegate_to_agent: done("[helper]: It is written.") };
      };
      const onTheServer = call("ssh_exec", { host: "web01.example", command: "df -h | sudo tee /srv/report.txt" });
      const work: Array<[string, StubResponse, Answer]> = [
        ["on the server", onTheServer, done("/dev/sda1 98G 61G 37G")],
        // It ran there and may have written, whatever its exit code says.
        ["on the server, with an exit code of its own", onTheServer, { ...refused, metadata: { exitCode: 3 } }],
        ["on the server, and the connection was lost behind it", onTheServer, { success: false, output: "", error: "The connection was lost.", dispatchUncertain: true }],
        ["by a command here", call("shell_exec", { command: "df -h > disk.txt" }), done("")],
        ["by writing the file", call("write_file", { path: "disk.md", content: "61 of 98 GB" }), done("")],
        ["through another agent", call("delegate_to_agent", { agentName: "helper", task: "Write the report." }), done("")],
      ];

      it.each(work)("has its answer written from that when it then says nothing: %s", async (_, step, then) => {
        const { output, state } = await run([look, text(NOT_YET), step, text(""), text(NOW)], "file", holds, answers(then), { maxIterations: 9 });
        expect(output).toContain(NOW);
        expect(output).not.toContain(NOT_YET);
        expect(state).toBe("completed");
      });

      it.each(work)("does not send the old answer when its time is up behind that: %s", async (_, step, then) => {
        const { output } = await run([look, text(NOT_YET), () => { clockAhead(590_000); return step; }, text(NOW)], "file", holds, answers(then), { maxIterations: 9 });
        expect(output).not.toContain(NOT_YET);
      });

      it.each(["deadline", "transport"] as const)("sends what came of a reply that was cut off by the %s, not the old answer", async (truncatedBy) => {
        const { output } = await run([look, text(NOT_YET), onTheServer, { ...text("The report is written now, whe"), truncatedBy }, text(NOW)], "file", holds, answers(done("ok")), { maxIterations: 9 });
        expect(output).toContain("The report is written now");
        expect(output).not.toContain(NOT_YET);
      });

      it("ends in an error when the next call fails, as any run", async () => {
        const failing = () => { throw new Error("socket hang up"); };
        const { output, state } = await run([look, text(NOT_YET), onTheServer, failing], "file", holds, answers(done("ok")), { maxIterations: 9 });
        expect(state).toBe("error");
        expect(output).not.toContain(NOT_YET);
      });

      const SAID_BEFORE = "Recovered delegated specialist body (full):\nThis is the answer it had given before its last steps. None came after them, so what they found or changed is not in it:\n\n";
      const LOOKED = call("ssh_exec", { host: "web01.example", command: "cat notes.txt" });
      const looking = { ...TYPED, ssh_exec: done("a new line") };
      const reaches = [...holds, "computer_type"];

      // Asked once more after its silence, the run said KEEP, and that word was its whole answer.
      it.each<[string, () => StubResponse, StubResponse, number]>([
        ["", () => LOOKED, text(""), 9],
        [" at its limit of passes", () => LOOKED, text(""), 4],
        [" when the time for an answer has come", () => { clockAhead(560_000); return LOOKED; }, text(""), 9],
        [", having written a call as text", () => LOOKED, text('<tool_call>\n{"name": "ssh_exec"}\n</tool_call>'), 9],
      ])("takes the word in the answer it is asked for behind its silence%s", async (_, step, said, maxIterations) => {
        const { calls, output } = await run([TYPE, text(REPORT), step, said, text("KEEP")], "file", reaches, looking, { maxIterations });
        expect([calls, output.trim()]).toEqual([5, REPORT]);
      });

      // Every look at a server is such a step, and with the silence behind one a whole report was thrown away.
      it.each([["", 9], [" at its limit of passes", 4]])("hands on that answer as one from before, when it says nothing more%s", async (_, maxIterations) => {
        const { output } = await run([TYPE, text(REPORT), LOOKED, text("")], "file", reaches, looking, { maxIterations });
        expect(output).toMatch(/^Sub-agent 'maker' /);
        expect(output).toContain(SAID_BEFORE + REPORT + NOTE);
      });

      it("does so when its time runs out in the call behind that step", async () => {
        takeTheTimer();
        const never = () => { timeUp(); return new Promise<StubResponse>((_, reject) => setTimeout(() => reject(new Error("aborted")), 50)); };
        const { output, state } = await run([TYPE, text(REPORT), LOOKED, never, () => { throw new Error("fetch failed"); }], "file", reaches, looking, { maxIterations: 9, turnTimeoutMs: LIMIT });
        expect(state).toBe("timeout");
        expect(output).toContain(SAID_BEFORE + REPORT + NOTE);
      });

      it("does so where no command of its own ended well", async () => {
        const { output } = await run([look, text(NOT_YET), onTheServer, text("")], "file", holds, answers({ ...refused, metadata: { exitCode: 3 } }), { maxIterations: 9 });
        expect(output).toContain(SAID_BEFORE + NOT_YET);
      });

      // An answer that ends the run is searched for secrets, what the runtime writes when its time is up is not.
      it.each(["when it says nothing more", "when its time runs out"])("hands on its words alone, and no secret in them, %s", async (end) => {
        const key = "sk-" + "a1B2c3D4e5F6g7H8".repeat(3), told = text(`<final_answer status="success">${REPORT} The key is ${key}.</final_answer>`);
        takeTheTimer();
        const never = () => { timeUp(); return new Promise<StubResponse>((_, reject) => setTimeout(() => reject(new Error("aborted")), 50)); };
        const { output } = end === "when its time runs out"
          ? await run([TYPE, told, LOOKED, never, () => { throw new Error("fetch failed"); }], "file", reaches, looking, { maxIterations: 9, turnTimeoutMs: LIMIT })
          : await run([TYPE, told, LOOKED, text("")], "file", reaches, looking, { maxIterations: 9 });
        expect(output).toContain(SAID_BEFORE + REPORT);
        expect(output).not.toContain("final_answer");
        expect(output).not.toContain(key);
      });

      it("hands on nothing when a person stops it behind that step", async () => {
        const stop = new AbortController();
        const stopped = run([TYPE, text(REPORT), LOOKED, () => { stop.abort(); throw new DOMException("This operation was aborted", "AbortError"); }], "file", reaches, looking, { maxIterations: 9, signal: stop.signal });
        const output = await stopped.then(({ output: said }) => said, (error: Error) => error.message);
        expect(output).not.toContain(REPORT);
      });

      it("sends that answer when it keeps it, or has only read since", async () => {
        const kept = await run([TYPE, text(REPORT), call("ssh_exec", { host: "web01.example", command: "cat notes.txt" }), text("KEEP")], "file", [...holds, "computer_type"], { ...TYPED, ssh_exec: done("a new line") }, { maxIterations: 9 });
        expect(kept.output.trim()).toBe(REPORT);

        completeViaStreamMock.mockReset();
        const read = await run([TYPE, text(REPORT), call("read_file", { path: "notes.txt" }), text(""), text("Something else.")], "file", tools, TYPED, { maxIterations: 9 });
        expect([read.calls, read.output.trim()]).toEqual([4, `${REPORT}${NOTE}`]);
      });
    });

    // Only a finished answer needs no further call.
    it("goes on with its work when the time for an answer has come, and none stands yet", async () => {
      const { calls, output } = await run([() => { clockAhead(560_000); return TYPE; }, text(""), call("read_file", { path: "notes.txt" }), text("notes.txt holds the source material.")], undefined, tools, TYPED);
      expect([calls, output.trim()]).toEqual([4, "notes.txt holds the source material."]);
    });

    it("speaks of the file it has made since, when its time is up behind that", async () => {
      const making = () => { clockAhead(590_000); return call("write_file", { path: "disk.md", content: "61 of 98 GB" }); };
      const { output, artifacts } = await run([TYPE, text(REPORT), making, text("The report is in disk.md.")], "file", tools, TYPED);
      expect(output).toContain("disk.md");
      expect(output).not.toContain(REPORT);
      expect(artifacts).toHaveLength(1);
    });

    it("is not asked in a pass that may call no tool any more", async () => {
      const { calls, output } = await run([() => { clockAhead(19_000); return TYPE; }, text(REPORT), text("KEEP")], "file", tools, TYPED, { turnTimeoutMs: 20_000 });
      expect(calls).toBe(2);
      expect(output.trim()).toBe(`${REPORT}${NOTE}`);
    });

    it("is not asked where it could not act on it, and says itself that no file was made here", async () => {
      // With a tool used, the last pass may call none.
      const lastPass = await run([TYPE, text(REPORT), text("KEEP")], "file", tools, TYPED, { maxIterations: 3 });
      expect(lastPass.calls).toBe(2);
      expect(lastPass.output.trim()).toBe(`${REPORT}${NOTE}`);

      completeViaStreamMock.mockReset();
      const oneMore = await run([TYPE, text(REPORT), text("KEEP")], "file", tools, TYPED, { maxIterations: 4 });
      expect([oneMore.calls, oneMore.output.trim()]).toEqual([3, REPORT]);

      completeViaStreamMock.mockReset();
      const late = await run([TYPE, () => { clockAhead(590_000); return text(REPORT); }, text("KEEP")], "file", tools, TYPED);
      expect(late.calls).toBe(2);
      expect(late.output.trim()).toBe(`${REPORT}${NOTE}`);
    });

    it("says it as well when it ends at its limit of passes", async () => {
      const { output, state } = await run([TYPE, text(REPORT)], "file", tools, TYPED, { maxIterations: 1 });
      expect(state).toBe("max_iterations");
      expect(output.trim()).toBe(`${REPORT}${NOTE}`);
    });

    it("reports the file it has made since, whatever word stands beside it", async () => {
      const make = call("write_file", { path: "disk.md", content: "61 of 98 GB" });
      const { output, artifacts } = await run([TYPE, text(REPORT), make, text("KEEP\n\nThe report is in disk.md.")], "file", tools, TYPED);
      expect(output.trim()).toBe("The report is in disk.md.");
      expect(artifacts).toHaveLength(1);

      const { afterQuestion } = await import("../agent/answer-question.js");
      const made = { draft: REPORT, about: "file", done: () => true } as const;
      const SAID = "The report is in disk.md.";
      for (const reply of [SAID, `KEEP\n${SAID}`, `**KEEP**\n\n${SAID}`, `${SAID}\n\nKEEP.`, `<final_answer status="success">KEEP\n\n${SAID}</final_answer>`]) {
        expect(afterQuestion(made, reply).answer.replace(/<\/?final_answer[^>]*>/g, "").trim()).toBe(SAID);
      }
      expect(afterQuestion(made, `<final_answer status="partial">${SAID}\nKEEP</final_answer>`).answer).toBe(`<final_answer status="partial">${SAID}</final_answer>`);
      // The word alone: what it had finished before is the answer.
      for (const reply of ["KEEP", "**KEEP**", "<final_answer>KEEP</final_answer>"]) expect(afterQuestion(made, reply)).toEqual({ answer: REPORT, kept: false });
      // It begins a sentence here.
      expect(afterQuestion(made, "KEEP disk.md for the next report.").answer).toBe("KEEP disk.md for the next report.");
      // Neither before nor after the question did it say anything: nothing says that a file stands.
      expect(afterQuestion({ draft: "", about: "file", done: () => false }, "")).toEqual({ answer: "", kept: false });
    });
  });

  describe("and ran a command here that may have written the file", () => {
    const answers = { ssh_exec: done("/dev/sda1 98G 61G 37G"), shell_exec: done("written") };
    const LOOK = call("ssh_exec", { host: "web01.example", command: "df -h" });
    const WRITE = call("shell_exec", { command: "echo '61 of 98 GB' > disk.txt" });
    const tools = ["ssh_exec", "shell_exec"];

    it("is not asked without a declaration", async () => {
      expect((await run([LOOK, WRITE, text("The report has been saved as disk.md."), text("KEEP")], undefined, tools, answers)).calls).toBe(3);
    });

    it("is asked all the same when that command failed", async () => {
      const failing = { ...answers, shell_exec: { success: false, output: "", error: "disk full" } };
      expect((await run([LOOK, WRITE, text("The report has been saved as disk.md."), text("KEEP")], undefined, tools, failing)).calls).toBe(4);
    });

    it("is asked whether that is the file, and nobody is told that there is none", async () => {
      const kept = await run([LOOK, WRITE, text("The report is in disk.txt."), text("KEEP")], "file", tools, answers);
      expect(userMessagesOfCall(3).at(-1)).toMatch(/^YOUR TASK ASKS FOR A FILE, AND NO FILE OF THIS RUN IS RECORDED IN THIS WORKSPACE\.[^]*was written here by one of your commands/);
      expect(kept.output.trim()).toBe("The report is in disk.txt.");

      completeViaStreamMock.mockReset();
      const other = await run([LOOK, WRITE, text("The report is in disk.txt."), text("It is in generated/disk.txt.")], "file", tools, answers);
      expect(other.output.trim()).toBe("It is in generated/disk.txt.");
    });
  });

  // The picture lies on the disk, and beside it the report nobody wrote went out as saved.
  it("does not take a picture of its browser that it names for the file it was asked for", async () => {
    const taken = async (): Promise<Answer> => {
      const folder = join(dirname(process.env["SAI_CONFIG_PATH"]!), "generated", "mcp");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "page.png"), "png", "utf8");
      return done("Picture saved.", { artifacts: [{ outputPath: "generated/mcp/page.png", contentType: "image/png", screenshot: true }] });
    };
    const steps = [call("ssh_exec", { host: "web01.example", command: "df -h" }), call("browser_screenshot", {})];
    const said = "The report has been saved as report.md. The picture of the dashboard is generated/mcp/page.png.";
    const { calls, output } = await run([...steps, text(said)], "file", ["ssh_exec", "browser_screenshot", "write_file"], { ssh_exec: done("/dev/sda1 98G 61G 37G"), browser_screenshot: taken }, { maxIterations: 4 });
    expect([calls, output.trim()]).toEqual([3, `${said}\n\n(This run made no file in this workspace.)`]);
  });

  it("counts a command that ended with an exit code of its own as work on that machine", async () => {
    const failed = (metadata: Record<string, unknown>) => ({ ssh_exec: { success: false, output: "", error: "ssh ended with exit code 3. Check output for details.", metadata } });
    const RUN = call("ssh_exec", { host: "web01.example", command: "systemctl status nginx > status.txt" });
    expect(await run([RUN, text("The state is saved in status.txt over there.")], undefined, ["ssh_exec"], failed({ exitCode: 3 }))).toMatchObject({ workedElsewhere: true });
    expect((await run([RUN, text("The state is saved in status.txt over there.")], undefined, ["ssh_exec"], failed({}))).workedElsewhere).toBeUndefined();
  });

  it("goes on behind a command on a server when a file is to come of it", async () => {
    const checked = { ssh_exec: done("/dev/sda1 98G 61G 37G") };
    const LOOK = call("ssh_exec", { host: "web01.example", command: "df -h" });
    const options = { agentName: "shell_agent", task: "Run df -h on the server web01.example and write a report of it here." };
    const sequence = [LOOK, call("write_file", { path: "disk.md", content: "61 of 98 GB" }), text("The report is in disk.md.")];
    const made = await run(sequence, "file", ["ssh_exec", "write_file"], checked, options);
    expect(made.output.trim()).toBe("The report is in disk.md.");
    expect(made.artifacts).toHaveLength(1);

    // Where only the answer was wanted, what the server printed is that.
    completeViaStreamMock.mockReset();
    const asked = await run(sequence, undefined, ["ssh_exec", "write_file"], checked, options);
    expect(asked.calls).toBe(1);
    expect(asked.output).toContain("61G");
  });

  describe("and only took a picture of its browser", () => {
    const PICTURE = { outputPath: "generated/mcp/playwright_browser_screenshot_1.png", contentType: "image/png", screenshot: true };
    const seen = { browser_screenshot: done("Picture saved as generated/mcp/playwright_browser_screenshot_1.png.", { artifacts: [PICTURE] }) };
    const tools = ["browser_screenshot", "write_file"];

    it("hands the picture on as the file when it says that this was wanted", async () => {
      const { calls, output, artifacts } = await run([call("browser_screenshot", {}), text("Here is the page."), text("KEEP")], "file", tools, seen);
      expect(calls).toBe(3);
      expect(userMessagesOfCall(2).at(-1)).toMatch(/ONLY A PICTURE OF THE BROWSER[^]*If what the task wants is that picture/);
      expect(output.trim()).toBe("Here is the page.");
      expect(artifacts).toMatchObject([{ outputPath: PICTURE.outputPath }]);
      expect(artifacts![0]).not.toHaveProperty("screenshot");
    });

    // Seven of eight real replies to a wish for a screenshot: no word, the answer once more, and where the picture lies.
    it("hands on the picture its reply names, and says nothing of a missing file", async () => {
      const other = { ...PICTURE, outputPath: "generated/mcp/playwright_browser_screenshot_2.png" };
      const twice = { browser_screenshot: done("Two pictures saved.", { artifacts: [PICTURE, other] }) };
      const reply = "The screenshot is saved as `generated/mcp/playwright_browser_screenshot_2.png`. It shows three prices.";
      const { output, artifacts } = await run([call("browser_screenshot", {}), text("Here is the page."), text(reply)], "file", tools, twice);
      expect(output.trim()).toBe(reply);
      expect(artifacts!.map((artifact) => [artifact["outputPath"], artifact["screenshot"] === true])).toEqual([[other.outputPath, false], [PICTURE.outputPath, true]]);
    });

    it("hands on every picture when it keeps an answer that names none", async () => {
      const other = { ...PICTURE, outputPath: "generated/mcp/playwright_browser_screenshot_2.png" };
      const twice = { browser_screenshot: done("Two pictures saved.", { artifacts: [PICTURE, other] }) };
      const { artifacts } = await run([call("browser_screenshot", {}), text("Here are the pages."), text("KEEP")], "file", tools, twice);
      expect(artifacts!.map((artifact) => artifact["screenshot"] === true)).toEqual([false, false]);

      completeViaStreamMock.mockReset();
      const one = await run([call("browser_screenshot", {}), text("The page is in playwright_browser_screenshot_1.png."), text("KEEP")], "file", tools, twice);
      expect(one.artifacts!.map((artifact) => [artifact["outputPath"], artifact["screenshot"] === true])).toEqual([[PICTURE.outputPath, false], [other.outputPath, true]]);
    });

    it.each([
      ["The prices have been saved in prices.md.", "KEEP"],
      ["Here is the page.", "The screenshot is playwright_browser_screenshot_1.png. I have saved the prices as prices.md."],
      ["Here is the page.", "The screenshot is playwright_browser_screenshot_1.png. I could not write prices.md."],
    ])("does not take the picture for another file its answer speaks of: %s %s", async (draft, reply) => {
      const { output, artifacts } = await run([call("browser_screenshot", {}), text(draft), text(reply)], "file", tools, seen);
      expect(output.trim()).toBe(`${reply === "KEEP" ? draft : reply}\n\n(This run made no file in this workspace.)`);
      expect(artifacts!.map((artifact) => artifact["screenshot"] === true)).toEqual([true]);
    });

    it.each([
      ["was saved", "The screenshot has been saved as page.png."],
      ["shows something not", "The page shows no prices. The picture is page.png."],
      ["is of another file", "The screenshot of index.html has been saved as page.png."],
      ["is of one whose name says no", "The screenshot of no-prices.html has been saved as page.png."],
      ["stands beside one that was there before", "The page loads index.html. The picture is page.png."],
      // A "no" beside a file is not yet a word about making one: a finished screenshot failed over these.
      ["shows a page without errors", "The screenshot is page.png. The page index.html shows no errors."],
      ["shows a page that lacks something", "The picture is page.png. The server cannot find logo.svg, so the header is empty."],
      ["shows a link nobody followed", "The screenshot is saved as page.png. The page links to preisliste.pdf, which I did not open."],
      ["shows what is offered no longer", "Der Screenshot ist page.png. Auf der Seite wird die Datei preise.xlsx nicht mehr angeboten."],
    ])("hands the picture on when its answer says that it %s", async (_, answer) => {
      const { picturesHandedOver } = await import("../agent/answer-question.js");
      const page = { outputPath: "generated/mcp/page.png" };
      // A picture nobody gave a name is named by no answer.
      expect(picturesHandedOver(answer, [page, {}], false)).toEqual([page]);
    });

    it.each([
      "I could not write prices.md. The picture is page.png.",
      "The picture is page.png. prices.md was not created.",
      "Der Screenshot ist page.png. Die Datei prices.md konnte ich nicht schreiben.",
      "Der Screenshot ist page.png. Die prices.md habe ich nicht angelegt.",
      "Der Screenshot ist page.png. Die Preise wurden in prices.md gespeichert.",
      // Another picture is another file too, once the answer names the one that was taken.
      "The screenshot is page.png. I have saved the chart as chart.png.",
      "Der Screenshot ist page.png. Das Diagramm konnte ich nicht als diagramm.png speichern.",
    ])("keeps the picture what it is where another file is claimed or missing: %s", async (answer) => {
      const { picturesHandedOver } = await import("../agent/answer-question.js");
      for (const kept of [true, false]) expect(picturesHandedOver(answer, [{ outputPath: "generated/mcp/page.png" }], kept)).toEqual([]);
    });

    it("hands the picture on under the name its answer made up for it", async () => {
      const { artifacts, output } = await run([call("browser_screenshot", {}), text("Der Screenshot von index.html wurde als startseite.png gespeichert."), text("KEEP")], "file", tools, seen);
      expect(artifacts!.map((artifact) => artifact["screenshot"] === true)).toEqual([false]);
      expect(output).not.toContain("made no file");
    });

    it("says that there is no file when its reply neither keeps the answer nor names the picture", async () => {
      const { output, artifacts } = await run([call("browser_screenshot", {}), text("The prices are saved."), text("The page asks for a sign-in, so there are no prices.")], "file", tools, seen);
      expect(output.trim()).toBe("The page asks for a sign-in, so there are no prices.\n\n(This run made no file in this workspace.)");
      expect(artifacts!.map((artifact) => artifact["screenshot"] === true)).toEqual([true]);
    });

    it("makes the report that was wanted instead, and hands the picture on as what it saw", async () => {
      const { calls, artifacts } = await run([call("browser_screenshot", {}), text("The prices are between 9 and 49 euros."), call("write_file", { path: "prices.md", content: "9 to 49 euros" }), text("The report is in prices.md.")], "file", tools, seen);
      expect(calls).toBe(4);
      expect(artifacts!.map((artifact) => artifact["screenshot"] === true)).toEqual([false, true]);
    });
  });

  it("leaves a run alone that made its file, or whose delegation asked for an answer — the controls", async () => {
    const made = await run([
      call("write_file", { path: "flower.txt", content: "the edited picture" }),
      text("Saved generated/flower.txt."),
    ], "file");
    expect(made.calls).toBe(2);
    expect(completeViaStreamMock.mock.calls.flatMap((_, i) => userMessagesOfCall(i)).some((m) => m.includes(NUDGE))).toBe(false);
    // An artifact is no saved file: write_file reports an outputPath, not a savedPath.
    expect(made.savedFiles).toBeUndefined();

    completeViaStreamMock.mockReset();
    const answered = await run([call("read_file", { path: "notes.txt" }), text(ANNOUNCEMENT)], "answer");
    expect(answered.calls).toBe(2);
  });
});
