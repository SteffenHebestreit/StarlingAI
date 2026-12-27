import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunTurnOptions, TurnOutput } from "../agent/turn-types.js";
import type { ApprovalRequest } from "../tools/registry.js";

const runTurnMock = vi.hoisted(() => vi.fn<(opts: RunTurnOptions) => Promise<TurnOutput>>());
const logAuditMock = vi.hoisted(() => vi.fn<(type: string, data: Record<string, unknown>, meta?: { severity?: string; sessionId?: string }) => void>());
vi.mock("../agent/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/runtime.js")>()),
  runTurn: runTurnMock,
}));
vi.mock("../audit/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../audit/logger.js")>()),
  logAudit: logAuditMock,
}));

/**
 * approval.respond for an answer that was spoken: a yes counts only where the call said so before it was
 * asked (guardrails/spoken-approval.ts), a no always. The turn is stubbed; its approval callback is
 * called as executeTool would.
 */
describe("a spoken answer to an approval", () => {
  let tempDir: string;
  type Sent = Array<{ id?: string; payload?: unknown; type?: string; data?: Record<string, unknown> }>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-rpc-spoken-approval-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({ gateway: { jwtSecret: "t".repeat(32), turnTimeoutMs: 30_000 }, workspacePath: tempDir }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
  });

  afterEach(async () => {
    runTurnMock.mockReset();
    const [session, configLoader] = await Promise.all([import("../agent/session.js"), import("../config/loader.js")]);
    for (const active of session.getAllSessions()) session.endSession(active.id);
    configLoader.resetConfigForTests();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  const REMINDER: ApprovalRequest = { humanInLoopStep: false, spokenApproval: { kind: "once", task: "Erinnere an die Probe.", at: "2026-11-13T08:00:00.000Z" } };

  /** A turn that waits for this approval, and what the page can answer it with. */
  async function waiting(toolName: string, request: ApprovalRequest) {
    const [{ RpcConnection }, session] = await Promise.all([import("../gateway/rpc.js"), import("../agent/session.js")]);
    const chat = session.createSession({ channel: "webchat", userId: "mira" });
    let opts: RunTurnOptions | undefined;
    runTurnMock.mockImplementation((given) => { opts = given; return new Promise(() => {}); });
    const sent: Sent = [];
    const connection = new RpcConnection({ readyState: 1, send: (payload: string) => { sent.push(JSON.parse(payload) as Sent[number]); } } as never, "mira", "operator");
    await connection.handleMessage(JSON.stringify({ id: "send-1", method: "chat.send", params: { sessionId: chat.id, requestId: "req-1", message: "Erinnere mich morgen an die Probe." } }));
    await vi.waitFor(() => expect(opts).toBeDefined());

    let outcome: unknown = "open";
    void opts!.approvalCallback!(toolName, { label: "Probe" }, request).then((yes) => { outcome = yes; }, (err: unknown) => { outcome = err; });
    await vi.waitFor(() => expect(sent.some((event) => event.type === "agent.approval_needed")).toBe(true));
    const card = sent.find((event) => event.type === "agent.approval_needed")!.data!;
    let calls = 0;
    const respond = async (params: Record<string, unknown>) => {
      const id = `respond-${++calls}`;
      await connection.handleMessage(JSON.stringify({ id, method: "approval.respond", params: { approvalId: card["approvalId"], ...params } }));
      await new Promise((resolve) => setImmediate(resolve));
      return sent.find((message) => message.id === id)?.payload;
    };
    const audited = () => logAuditMock.mock.calls.filter(([type]) => type === "approval_resolved").map(([, data, meta]) => ({ ...data, severity: meta?.severity, sessionId: meta?.sessionId === chat.id }));
    logAuditMock.mockClear();
    return { card, respond, outcome: () => outcome, audited, resolved: () => sent.filter((event) => event.type === "agent.approval_resolved") };
  }

  it("tells the page what to read out, and takes the yes", async () => {
    const turn = await waiting("schedule_task", REMINDER);
    expect(turn.card["spokenApproval"]).toEqual(REMINDER.spokenApproval);
    expect(await turn.respond({ approved: true, spoken: true })).toEqual({ ok: true });
    expect(turn.outcome()).toBe(true);
    expect(turn.audited()).toEqual([{ approvalId: turn.card["approvalId"], toolName: "schedule_task", kind: "card", outcome: "approved", waitedMs: expect.any(Number) as number, spoken: true, severity: "info", sessionId: true }]);
  });

  it("does not take a yes to anything else: the approval stays open for the click", async () => {
    const turn = await waiting("mail_send_draft", { humanInLoopStep: false });
    expect(turn.card).not.toHaveProperty("spokenApproval");
    expect(await turn.respond({ approved: true, spoken: true })).toEqual({ ok: false, errors: [{ field: "spoken", message: "needs_click" }] });
    expect(turn.outcome()).toBe("open");
    expect(turn.resolved()).toEqual([]);
    expect(turn.audited()).toEqual([expect.objectContaining({ toolName: "mail_send_draft", outcome: "needs_click", severity: "warn" })]);
    expect(await turn.respond({ approved: true })).toEqual({ ok: true });
    expect(turn.outcome()).toBe(true);
  });

  it("takes a no to any of them", async () => {
    const turn = await waiting("mail_send_draft", { humanInLoopStep: false });
    expect(await turn.respond({ approved: false, spoken: true })).toEqual({ ok: true });
    expect(turn.outcome()).toEqual(new Error("Tool approval explicitly denied by user"));
    expect(turn.audited()).toEqual([expect.objectContaining({ outcome: "denied", spoken: true, severity: "info" })]);
  });

  it("passes on that they want it differently", async () => {
    const turn = await waiting("schedule_task", REMINDER);
    await turn.respond({ approved: false, spoken: true, differently: true });
    const { WantedDifferently } = await import("../guardrails/spoken-approval.js");
    expect(turn.outcome()).toBeInstanceOf(WantedDifferently);
  });

  it("says so when it comes too late, as a click never had to", async () => {
    const turn = await waiting("schedule_task", REMINDER);
    await turn.respond({ approved: false });
    expect(await turn.respond({ approved: true, spoken: true })).toEqual({ ok: false, errors: [{ field: "approvalId", message: "expired" }] });
    // A click reads ok, as it always did, and is told beside it that it did not count.
    expect(await turn.respond({ approved: true })).toEqual({ ok: true, expired: true });
    // Only the no is on record: it was the answer.
    expect(turn.audited()).toEqual([expect.objectContaining({ toolName: "schedule_task", outcome: "denied", severity: "info" })]);
    expect(turn.audited()[0]).not.toHaveProperty("spoken");
  });
});
