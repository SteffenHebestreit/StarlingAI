import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
}

const usage = { promptTokens: 7000, completionTokens: 30, totalTokens: 7030, estimated: true };
const text = (content: string): StubResponse => ({ content, reasoning: "", tool_calls: [], usage, finishReason: "stop" });
const call = (name: string, args: Record<string, unknown>): StubResponse => ({
  content: null, reasoning: "", tool_calls: [{ id: `call_${name}`, name, arguments: args }], usage, finishReason: "tool_calls",
});

const ANNOUNCEMENT = "Good — the hand is on the right. I'll use generate_image with baseImage on the balanced engine, which keeps the rest of the picture.";
const NUDGE = "YOUR TASK ASKS FOR A FILE";

async function run(sequence: StubResponse[], deliverable?: "file" | "answer", tools: string[] = ["read_file", "write_file"]) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-file-deliverable-"));
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath: tempDir,
    subAgents: {
      maker: {
        description: "File deliverable fixture",
        systemPrompt: "Work the task.",
        tools,
        maxIterations: 6,
        turnTimeoutMs: 600_000,
      },
    },
    // The attachment is saved without the access check's model call (tools/mail-access-check.ts).
    mail: { hideAccessSecrets: false },
  }), "utf8");
  writeFileSync(join(tempDir, "notes.txt"), "source material", "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();

  let index = 0;
  completeViaStreamMock.mockImplementation(() => Promise.resolve(sequence[Math.min(index++, sequence.length - 1)]!));
  // Registers read_file and write_file, the mail tools, and those that operate another computer.
  await import("../tools/filesystem.js");
  await import("../tools/mail.js");
  await import("../tools/computer-use.js");
  const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
  const result = await runSubAgentWithStats({
    agentName: "maker",
    task: "Put a small white flower in the figure's left hand of notes.txt's picture and save the result.",
    parentSessionId: `file-deliverable-${Math.random().toString(36).slice(2)}`,
    workspacePath: tempDir,
    ...(deliverable ? { deliverable } : {}),
  });
  rmSync(tempDir, { recursive: true, force: true });
  return { output: String(result.output), calls: completeViaStreamMock.mock.calls.length, savedFiles: result.savedFiles };
}

function userMessagesOfCall(index: number): string[] {
  return (completeViaStreamMock.mock.calls[index]![0] as Array<{ role: string; content: unknown }>)
    .filter((m) => m.role === "user").map((m) => String(m.content));
}

describe("a delegation that declared a file", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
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
    expect(output).toContain("no image tool");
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

  it("asks no run for the call again that may have made the file on another machine", async () => {
    // Asked again, it would type the line a second time.
    const tools = ["computer_type", "computer_snapshot"];
    const typed = await run([call("computer_type", { text: "a new line" }), text("The new line stands in notes.txt over there."), text("Typed once more.")], "file", tools);
    expect(typed.calls).toBe(2);
    expect(typed.output).toContain("stands in notes.txt over there");

    completeViaStreamMock.mockReset();
    const looked = await run([call("computer_snapshot", {}), text(ANNOUNCEMENT), text("The editor is closed.")], "file", tools);
    expect(looked.calls).toBe(3);
    expect(userMessagesOfCall(2).at(-1)).toContain(NUDGE);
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
