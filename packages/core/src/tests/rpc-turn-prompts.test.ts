import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { RunTurnOptions, TurnOutput } from "../agent/turn-types.js";
import type { AuthenticatedUser } from "../gateway/auth.js";
import type { ApprovalRequest } from "../tools/registry.js";
import { testAccount, testAccountId } from "./support/test-account.js";

const runTurnMock = vi.hoisted(() => vi.fn<(opts: RunTurnOptions) => Promise<TurnOutput>>());
const logAuditMock = vi.hoisted(() => vi.fn<(type: string, data: Record<string, unknown>, meta?: { severity?: string; sessionId?: string; userId?: string }) => void>());
/** The role the account store holds now for a signed-in caller, where a test changed it; null: the account is gone. */
const liveRoles = vi.hoisted(() => new Map<string, string | null>());

// The turn is stubbed: it asks through the callbacks chat.send hands it, as its tools would.
vi.mock("../agent/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/runtime.js")>()),
  runTurn: runTurnMock,
}));
vi.mock("../audit/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../audit/logger.js")>()),
  logAudit: logAuditMock,
}));
vi.mock("../gateway/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/auth.js")>();
  return {
    ...actual,
    revalidateAuthenticatedUser: (user: AuthenticatedUser) => {
      const role = liveRoles.get(user.username);
      return role === null ? null : { ...user, role: role ?? user.role };
    },
  };
});

const FILE_DIR = mkdtempSync(join(tmpdir(), "sai-rpc-turn-prompts-"));
const CONFIG_PATH = join(FILE_DIR, "starlingai.json");
const TURN_BUDGET_MS = 30_000;
const TURN_TIMEOUT_SYNTHESIS_GRACE_MS = 65_000;
const WITHDRAWN = (tool: string) => `Tool '${tool}' approval was withdrawn: its run was stopped or had ended before the person decided`;

function writeConfig(extra: Record<string, unknown> = {}): void {
  writeFileSync(CONFIG_PATH, JSON.stringify({ gateway: { jwtSecret: "t".repeat(32), turnTimeoutMs: TURN_BUDGET_MS }, workspacePath: FILE_DIR, ...extra }), "utf8");
}

async function loadModules() {
  writeConfig();
  process.env["SAI_CONFIG_PATH"] = CONFIG_PATH;
  process.env["SAI_SESSION_STORE"] = join(FILE_DIR, "sessions.json");
  const { RpcConnection } = await import("../gateway/rpc.js");
  const { turnPrompts } = await import("../gateway/turn-prompts.js");
  const { registerLongRunningRoutes } = await import("../gateway/long-running-routes.js");
  const { createToken } = await import("../gateway/auth.js");
  const { userInputBroker, whilePersonDecides } = await import("../agent/user-input-broker.js");
  const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
  const { turnSteeringManager } = await import("../agent/turn-steering.js");
  const sessions = await import("../agent/session.js");
  const notifications = await import("../runtime/notifications.js");
  const routed = await import("../approval/routed.js");
  const store = await import("../approval/store.js");
  const loader = await import("../config/loader.js");
  return { RpcConnection, turnPrompts, registerLongRunningRoutes, createToken, userInputBroker, whilePersonDecides, longRunningGenerationManager, turnSteeringManager, sessions, notifications, routed, store, loader };
}

let mods: Awaited<ReturnType<typeof loadModules>>;
beforeAll(async () => { mods = await loadModules(); }, 60_000);
afterAll(async () => {
  await mods.sessions.flushSessionStore();
  mods.loader.resetConfigForTests();
  delete process.env["SAI_CONFIG_PATH"];
  delete process.env["SAI_SESSION_STORE"];
  rmSync(FILE_DIR, { recursive: true, force: true });
});

/** Several people sign in: a role decides what a page may do, and a chat is somebody's by account. */
let withAccounts = false;
function severalAccounts(): void {
  withAccounts = true;
  writeConfig({ auth: { enabled: true, users: [testAccount("mira").record, testAccount("root", "admin").record] } });
  mods.loader.resetConfigForTests();
}
const signedIn = (username: string, role: string): AuthenticatedUser => ({ username, role, account: testAccountId(username) });

const endTurns: Array<() => void> = [];
beforeEach(() => { logAuditMock.mockClear(); });
afterEach(async () => {
  // Each turn ends as a finished one does, so none is left for the next test.
  for (const end of endTurns.splice(0)) end();
  await settle();
  vi.useRealTimers();
  runTurnMock.mockReset();
  liveRoles.clear();
  mods.userInputBroker.resetForTests();
  mods.longRunningGenerationManager.resetForTests();
  mods.turnSteeringManager.resetForTests();
  mods.notifications.resetNotificationsForTests();
  mods.sessions.resetSessionsForTests();
  if (withAccounts) {
    withAccounts = false;
    writeConfig();
    mods.loader.resetConfigForTests();
  }
});

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const turnOutput = (): TurnOutput => ({
  response: "Done.", toolCallsExecuted: 0, guardrailEvents: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, blocked: false,
});

type Data = Record<string, unknown>;

/** A page: one WebSocket connection of a signed-in person. */
function page(userId: string | undefined, role = "operator", liveUser?: AuthenticatedUser) {
  const sent: Array<{ id?: string; type?: string; ok?: boolean; payload?: Data; data?: Data }> = [];
  const ws = { readyState: 1, send: (raw: string) => { sent.push(JSON.parse(raw) as (typeof sent)[number]); }, close: () => { ws.readyState = 3; } };
  const conn = new mods.RpcConnection(ws as never, userId, role, liveUser);
  let calls = 0;
  const call = async (method: string, params: Data) => {
    const id = `${method}-${++calls}`;
    await conn.handleMessage(JSON.stringify({ id, method, params }));
    return sent.find((message) => message.id === id)!;
  };
  return {
    call,
    /** The page goes away: reloaded, closed, or its network dropped. */
    leave: () => { ws.readyState = 3; conn.close(); },
    /** Its socket closes, and the gateway has not heard of it yet. */
    drop: () => { ws.readyState = 3; },
    /** Whether the gateway shut its connection. */
    shut: () => ws.readyState === 3,
    /** What waited when the page connected. */
    listed: () => sent.find((message) => message.type === "hello-ok")!.data!["openPrompts"] as Array<{ type: string; data: Data }>,
    /** Load a chat, as the page does when it opens or after a reload. */
    open: async (sessionId: string) => (await call("session.get", { sessionId })).payload!,
    eventsOf: (type: string) => sent.filter((message) => message.type === type).map((message) => message.data!),
    approve: async (approvalId: unknown, approved = true) => (await call("approval.respond", { approvalId, approved })).payload,
  };
}
type Page = ReturnType<typeof page>;

const chatOf = (userId?: string, extra: Data = {}) => mods.sessions.createSession({ channel: "webchat", ...(userId ? { userId } : {}), ...extra });

let turnsSent = 0;
/** Send a message, and hold the turn it starts: it asks what a test makes it ask, until it is ended. */
async function send(from: Page, sessionId: string, message = "Schick dem Chor die Einladung zur Probe.") {
  let opts: RunTurnOptions | undefined;
  runTurnMock.mockImplementationOnce((given) => {
    opts = given;
    return new Promise((resolve) => { endTurns.push(() => { resolve(turnOutput()); }); });
  });
  const requestId = `turn-${++turnsSent}`;
  expect((await from.call("chat.send", { sessionId, requestId, message })).ok).toBe(true);
  await vi.waitFor(() => expect(opts).toBeDefined());
  const end = endTurns[endTurns.length - 1]!;
  /** A call that needs an approval, as executeTool puts it to the turn; `is()` says how it ended. */
  const asksApproval = (toolName: string, args: Data = {}, request: ApprovalRequest = { humanInLoopStep: false }) => {
    let outcome: unknown = "open";
    void opts!.approvalCallback!(toolName, args, request).then((yes) => { outcome = yes; }, (err: unknown) => { outcome = (err as Error).message; });
    return { is: async () => { await settle(); return outcome; } };
  };
  const asksQuestion = (question: string, choices?: string[], signal?: AbortSignal) => {
    let answer: unknown = "open";
    void opts!.inputCallback!(question, choices, 600_000, signal).then((given) => { answer = given; });
    return { is: async () => { await settle(); return answer; } };
  };
  /** The same from the run of a specialist or a workflow, the way the tools ask (whilePersonDecides). */
  const as = (run: string, windDownSignal?: AbortSignal) => {
    const asking = { sessionId: run, ...(windDownSignal ? { windDownSignal } : {}) };
    const outcomeOf = (ask: (stopped: AbortSignal) => Promise<unknown>) => {
      let outcome: unknown = "open";
      void mods.whilePersonDecides(asking, ask).then((given) => { outcome = given; }, (err: unknown) => { outcome = (err as Error).message; });
      return { is: async () => { await settle(); return outcome; } };
    };
    return {
      asksApproval: (toolName: string) => outcomeOf((signal) => opts!.approvalCallback!(toolName, {}, { humanInLoopStep: false, signal })),
      asksQuestion: (question: string) => outcomeOf((signal) => opts!.inputCallback!(question, undefined, 600_000, signal)),
    };
  };
  return { requestId, opts: opts!, end: async () => { end(); await settle(); }, asksApproval, asksQuestion, as };
}

/** "Stop now" on a run's row in the operator dock. */
async function stopInDock(runSessionId: string): Promise<void> {
  const { longRunningGenerationManager: dock } = mods;
  dock.notifyLongRunning({ agentName: "researcher", runSessionId, reason: "long", elapsedMs: 200_000, completionTokens: 9_000, iterations: 4 });
  const request = dock.listPending().find((row) => row.runSessionId === runSessionId)!;
  const app = new Hono();
  mods.registerLongRunningRoutes(app);
  const answered = await app.request(`/api/long-running/${request.id}/respond`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await mods.createToken("mira", { role: "operator" })}`, "Content-Type": "application/json" },
    body: JSON.stringify({ outcome: "stop" }),
  });
  expect(answered.status).toBe(200);
}

const audited = (type: string) => logAuditMock.mock.calls.filter(([row]) => row === type).map(([, data, meta]) => ({ ...data, by: meta?.userId, sessionId: meta?.sessionId }));

/**
 * What a turn asks belongs to the turn, not to the socket its message came over (gateway/turn-prompts.ts).
 * In session 2cb4f4db the page reloaded two seconds after the message was sent. The approval the run
 * needed a minute later went to the closed socket: nobody saw it, it ran out after five minutes, and
 * the next one could not be answered either.
 */
describe("an approval and the page that reloads", () => {
  it("asks the page that loaded the chat after the one that sent the message was gone", async () => {
    const chat = chatOf("mira");
    const first = page("mira");
    const turn = await send(first, chat.id);
    first.leave();
    const reloaded = page("mira");
    await reloaded.open(chat.id);

    const call = turn.asksApproval("mail_send_draft", { draft: "probe" });
    const [card] = reloaded.eventsOf("agent.approval_needed");
    expect(card).toMatchObject({ requestId: turn.requestId, sessionId: chat.id, toolName: "mail_send_draft", args: { draft: "probe" }, timeoutMs: 300_000 });

    expect(await reloaded.approve(card!["approvalId"])).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
    expect(reloaded.eventsOf("agent.approval_resolved")).toEqual([{ requestId: turn.requestId, sessionId: chat.id, approvalId: card!["approvalId"], outcome: "approved" }]);
  });

  it("shows one that was open already, and takes one answer for every page", async () => {
    const chat = chatOf("mira");
    const first = page("mira");
    const turn = await send(first, chat.id);
    const call = turn.asksApproval("mail_send_draft", { draft: "probe" });
    const [card] = first.eventsOf("agent.approval_needed");
    first.leave();
    expect(await call.is()).toBe("open");

    const [reloaded, phone] = [page("mira"), page("mira")];
    // The very event that announced it, deadline included.
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual([{ type: "agent.approval_needed", data: card }]);
    await phone.open(chat.id);
    expect(await phone.approve(card!["approvalId"], false)).toEqual({ ok: true });
    expect(await call.is()).toBe("Tool approval explicitly denied by user");
    expect(reloaded.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ approvalId: card!["approvalId"], outcome: "denied" })]);

    // The yes on the other page comes after the no: it did not count, and says so.
    expect(await reloaded.approve(card!["approvalId"])).toEqual({ ok: true, expired: true });
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual([]);
  });

  it("asks for a scene's step in an --auto turn there too", async () => {
    const chat = chatOf("mira");
    const first = page("mira");
    const turn = await send(first, chat.id, "Schick die Einladung --auto");
    expect(turn.opts.autoApprove).toBe(true);
    first.leave();
    const reloaded = page("mira");
    await reloaded.open(chat.id);
    const call = turn.asksApproval("mail_send_draft", {}, { humanInLoopStep: true });
    expect(await reloaded.approve(reloaded.eventsOf("agent.approval_needed")[0]?.["approvalId"])).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
  });

  it("keeps two that are open at once apart", async () => {
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    const [draft, reminder] = [turn.asksApproval("mail_send_draft"), turn.asksApproval("schedule_task")];
    const cards = (await page("mira").open(chat.id))["openPrompts"] as Array<{ data: Data }>;
    expect(cards.map((card) => card.data["toolName"])).toEqual(["mail_send_draft", "schedule_task"]);
    await tab.approve(cards[1]!.data["approvalId"]);
    expect([await draft.is(), await reminder.is()]).toEqual(["open", true]);
    await tab.approve(cards[0]!.data["approvalId"], false);
    expect(await draft.is()).toBe("Tool approval explicitly denied by user");
  });
});

describe("an ask_user question and the page that reloads", () => {
  it("is asked, listed and answered there, and closed on the other pages", async () => {
    const chat = chatOf("mira");
    const first = page("mira");
    const turn = await send(first, chat.id);
    first.leave();
    const [reloaded, phone] = [page("mira"), page("mira")];
    await phone.open(chat.id);
    const question = turn.asksQuestion("Welcher Raum?", ["Aula", "Musiksaal"]);
    const [asked] = phone.eventsOf("agent.input_needed");
    expect(asked).toMatchObject({ requestId: turn.requestId, sessionId: chat.id, question: "Welcher Raum?", choices: ["Aula", "Musiksaal"], timeoutMs: 600_000 });
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual([{ type: "agent.input_needed", data: asked }]);

    expect((await reloaded.call("input.respond", { inputId: asked!["inputId"], answer: "Aula" })).payload).toEqual({ ok: true });
    expect(await question.is()).toBe("Aula");
    expect(phone.eventsOf("agent.input_resolved")).toEqual([{ requestId: turn.requestId, sessionId: chat.id, inputId: asked!["inputId"], outcome: "answered" }]);
    expect((await phone.call("input.respond", { inputId: asked!["inputId"], answer: "Musiksaal" })).payload).toEqual({ ok: false, errors: [{ field: "inputId", message: "expired" }] });
  });
});

describe("a structured question, whose card is the broker's", () => {
  /** As a tool of a specialist asks it (agent/user-input-broker.ts). */
  async function asksSettings(turn: { requestId: string }, chatId: string) {
    let outcome: unknown = "open";
    void mods.userInputBroker.request(
      { mode: "interactive", turnId: turn.requestId, rootSessionId: chatId },
      {
        kind: "image_settings", title: "A picture of the hall", payload: { prompt: "the hall at night" }, timeoutMs: 120_000, holdTimeoutMs: 600_000,
        validate: (answer) => ({ ok: true, outcome: "configured", value: answer }),
      },
      { requesterSessionId: `sub:${chatId}:image_creator:1` },
    ).then((given) => { outcome = given; });
    await settle();
    return { is: async () => { await settle(); return outcome; } };
  }

  it("is said to wait on every page of the person, and shown on those that have its chat", async () => {
    const chat = chatOf("mira");
    const desktop = page("mira");
    const turn = await send(desktop, chat.id);
    const phone = page("mira");
    await phone.open(chatOf("mira").id);
    const question = await asksSettings(turn, chat.id);

    const [card] = desktop.eventsOf("agent.user_input_needed");
    const { payload, ...waiting } = card!;
    expect(payload).toEqual({ prompt: "the hall at night" });
    expect(phone.eventsOf("agent.user_input_needed")).toEqual([]);
    for (const tab of [desktop, phone]) expect(tab.eventsOf("agent.user_input_pending")).toEqual([waiting]);

    expect((await phone.call("userInput.respond", { inputId: waiting["inputId"], answer: { choice: "auto" } })).payload).toEqual({ ok: true });
    expect(await question.is()).toMatchObject({ outcome: "configured" });
    // Once on each, whether it had the card or not.
    for (const tab of [desktop, phone]) {
      expect(tab.eventsOf("agent.user_input_resolved")).toEqual([{ requestId: turn.requestId, sessionId: chat.id, inputId: waiting["inputId"], outcome: "configured" }]);
    }
  });

  it("is in the list of a page that connects later, with the time it has by then, until its turn ends", async () => {
    const chat = chatOf("mira");
    const desktop = page("mira");
    const turn = await send(desktop, chat.id);
    const question = await asksSettings(turn, chat.id);
    const reloaded = page("mira");
    const [waiting] = desktop.eventsOf("agent.user_input_pending");
    expect(reloaded.listed()).toEqual([{ type: "agent.user_input_pending", data: waiting }]);
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual(reloaded.listed());
    // The full form is open on the desktop, which gives them longer.
    const { expiresAt } = (await desktop.call("userInput.hold", { inputId: waiting!["inputId"] })).payload!;
    expect(expiresAt).not.toBe(waiting!["expiresAt"]);
    const phone = page("mira");
    expect(phone.listed()).toEqual([{ type: "agent.user_input_pending", data: { ...waiting, expiresAt } }]);

    await turn.end();
    expect(await question.is()).toMatchObject({ outcome: "cancelled" });
    for (const tab of [reloaded, phone]) expect(tab.eventsOf("agent.user_input_resolved")).toEqual([expect.objectContaining({ inputId: waiting!["inputId"], outcome: "cancelled" })]);
    expect(page("mira").listed()).toEqual([]);
  });

  it("goes with its chat when that is put away, and none is asked there after it", async () => {
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    const question = await asksSettings(turn, chat.id);
    expect((await page("mira").call("session.archive", { sessionId: chat.id })).ok).toBe(true);
    expect(await question.is()).toMatchObject({ outcome: "cancelled" });
    // Its turn runs on.
    expect(await (await asksSettings(turn, chat.id)).is()).toMatchObject({ outcome: "cancelled" });
    expect(tab.eventsOf("agent.user_input_pending")).toHaveLength(1);
    expect(page("mira").listed()).toEqual([]);
  });

  it("of somebody else's, is said to an admin only where they have the chat, and whose it is", async () => {
    severalAccounts();
    const signIn = (username: string, role: string) => page(username, role, signedIn(username, role));
    const chat = chatOf("mira", { account: testAccountId("mira") });
    const turn = await send(signIn("mira", "operator"), chat.id);
    const [admin, watching] = [signIn("root", "admin"), signIn("root", "admin")];
    await watching.open(chat.id);
    await asksSettings(turn, chat.id);
    expect(admin.eventsOf("agent.user_input_pending")).toEqual([]);
    expect(watching.eventsOf("agent.user_input_pending")).toEqual([expect.objectContaining({ title: "A picture of the hall", askedOf: "mira" })]);
  });

  it("is not said on a page whose role may not answer it, though it is the person's own", async () => {
    severalAccounts();
    const signIn = (role: string) => page("mira", role, signedIn("mira", role));
    const chat = chatOf("mira", { account: testAccountId("mira") });
    const turn = await send(signIn("operator"), chat.id);
    const reading = signIn("viewer");
    await asksSettings(turn, chat.id);
    expect(reading.eventsOf("agent.user_input_pending")).toEqual([]);
    expect((await reading.open(chat.id))["openPrompts"]).toEqual([]);
    expect(signIn("viewer").listed()).toEqual([]);
    expect(signIn("operator").listed()).toHaveLength(1);
  });
});

describe("who may answer what a turn asks", () => {
  it("the chat's owner and an admin, and nobody else, who is told no more than that it is not open", async () => {
    const chat = chatOf("mira");
    const turn = await send(page("mira"), chat.id);
    const call = turn.asksApproval("mail_send_draft");
    const [open] = (await page("mira").open(chat.id))["openPrompts"] as Array<{ data: Data }>;
    const approvalId = open!.data["approvalId"];

    const other = page("otto");
    expect((await other.call("session.get", { sessionId: chat.id })).ok).toBe(false);
    expect(await other.approve(approvalId)).toEqual({ ok: true, expired: true });
    expect((await other.call("approval.respond", { approvalId, approved: false, spoken: true })).payload).toEqual({ ok: false, errors: [{ field: "approvalId", message: "expired" }] });
    expect(await call.is()).toBe("open");
    expect(audited("rbac_denied")).toEqual([expect.objectContaining({ surface: "turn_prompt", id: approvalId, by: "otto" }), expect.anything()]);

    // An admin is told whose it is.
    const admin = page("root", "admin");
    expect((await admin.open(chat.id))["openPrompts"]).toEqual([{ ...open, data: { ...open!.data, askedOf: "mira" } }]);
    expect(await admin.approve(approvalId)).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
  });

  it("only the person who sent the message, where the yes is credited to them", async () => {
    // An admin asks in Mira's chat, for a tool with an approval policy: the yes is recorded as the admin's.
    const chat = chatOf("mira");
    const admin = page("root", "admin");
    const owner = page("mira");
    await owner.open(chat.id);
    const turn = await send(admin, chat.id);
    const creditedAs = vi.fn();
    const call = turn.asksApproval("records_export", {}, { humanInLoopStep: false, creditsSender: creditedAs });
    const [card] = admin.eventsOf("agent.approval_needed");
    expect(owner.eventsOf("agent.approval_needed")).toEqual([]);
    expect((await owner.open(chat.id))["openPrompts"]).toEqual([]);
    expect(await owner.approve(card!["approvalId"])).toEqual({ ok: true, expired: true });
    // Another admin may answer for the chat, but not in this one's name.
    const secondAdmin = page("ruth", "admin");
    expect((await secondAdmin.open(chat.id))["openPrompts"]).toEqual([]);
    expect(await secondAdmin.approve(card!["approvalId"])).toEqual({ ok: true, expired: true });
    expect(await call.is()).toBe("open");

    admin.leave();
    const reloaded = page("root", "admin");
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual([{ type: "agent.approval_needed", data: card }]);
    expect(creditedAs).not.toHaveBeenCalled();
    await reloaded.approve(card!["approvalId"]);
    expect(await call.is()).toBe(true);
    // With the role of the page that gave it: the call's policy is about that one.
    expect(creditedAs.mock.calls).toEqual([["admin"]]);
  });

  it("the page the message came from, whoever is behind it", async () => {
    // A connection whose token names nobody may drive a chat of somebody's: it answers its own turn, as it always did.
    const nameless = page(undefined);
    const turn = await send(nameless, chatOf("mira").id);
    const call = turn.asksApproval("mail_send_draft");
    const [card] = nameless.eventsOf("agent.approval_needed");
    expect(await nameless.approve(card!["approvalId"])).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
    // Another one like it does not.
    turn.asksApproval("schedule_task");
    expect(await page(undefined).approve(nameless.eventsOf("agent.approval_needed")[1]!["approvalId"])).toEqual({ ok: true, expired: true });
  });

  it("the person who sent the message, in a chat that names no owner", async () => {
    const chat = chatOf();
    const first = page("mira");
    const turn = await send(first, chat.id);
    first.leave();
    const [other, reloaded] = [page("otto"), page("mira")];
    await other.open(chat.id);
    await reloaded.open(chat.id);
    const call = turn.asksApproval("mail_send_draft");
    const [card] = reloaded.eventsOf("agent.approval_needed");
    expect(other.eventsOf("agent.approval_needed")).toEqual([]);
    expect(await other.approve(card!["approvalId"])).toEqual({ ok: true, expired: true });
    expect(await reloaded.approve(card!["approvalId"])).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
  });

  it("as the role they hold when it is asked, not the one the page was opened with", async () => {
    const chat = chatOf("mira");
    const turn = await send(page("mira"), chat.id);
    const watching = page("root", "admin", { username: "root", role: "admin", account: "acct-root" });
    await watching.open(chat.id);
    turn.asksApproval("mail_send_draft");
    expect(watching.eventsOf("agent.approval_needed")).toHaveLength(1);
    liveRoles.set("root", "operator");
    turn.asksApproval("schedule_task");
    expect(watching.eventsOf("agent.approval_needed")).toHaveLength(1);
  });
});

describe("an approval ends with its turn, and nobody is said to have declined it", () => {
  const openCard = async () => {
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    const call = turn.asksApproval("mail_send_draft");
    expect(tab.eventsOf("agent.approval_needed")).toHaveLength(1);
    return { chat, tab, turn, call };
  };
  const expectWithdrawn = async ({ tab, turn, call }: Awaited<ReturnType<typeof openCard>>) => {
    expect(await call.is()).toBe(WITHDRAWN("mail_send_draft"));
    expect(tab.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ requestId: turn.requestId, outcome: "cancelled" })]);
    // What the run still asks after it is not put to anybody.
    expect(await turn.asksApproval("schedule_task").is()).toBe(WITHDRAWN("schedule_task"));
    expect(await turn.asksQuestion("Welcher Raum?").is()).toBe("");
    expect(tab.eventsOf("agent.approval_needed")).toHaveLength(1);
    expect(tab.eventsOf("agent.input_needed")).toEqual([]);
  };

  it("on a Stop, from another page as well", async () => {
    const open = await openCard();
    await page("mira").call("chat.cancel", { requestId: open.turn.requestId });
    await expectWithdrawn(open);
  });

  it("on a Stop of the chat that is to end it wherever it runs", async () => {
    const open = await openCard();
    mods.turnPrompts.stopSession(open.chat.id);
    await expectWithdrawn(open);
  });

  it.each(["session.archive", "session.delete", "session.end"])("when the chat is put away with %s, after which nobody can open it to answer", async (method) => {
    const open = await openCard();
    const question = open.turn.asksQuestion("Welcher Raum?");
    expect((await page("mira").call(method, { sessionId: open.chat.id })).ok).toBe(true);
    expect(await question.is()).toBe("");
    expect(open.tab.eventsOf("agent.input_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    expect(await open.call.is()).toBe(WITHDRAWN("mail_send_draft"));
    expect(await open.turn.asksApproval("schedule_task").is()).toBe(WITHDRAWN("schedule_task"));
  });

  it("with the run that asked, when that is stopped and the turn goes on", async () => {
    // A plan step that is dropped, a specialist the person stops: its call will never run.
    const { tab, turn } = await openCard();
    const run = new AbortController();
    const call = turn.asksApproval("records_export", {}, { humanInLoopStep: false, signal: run.signal });
    const question = turn.asksQuestion("Welcher Raum?", undefined, run.signal);
    const card = tab.eventsOf("agent.approval_needed")[1]!;
    run.abort();
    expect(await call.is()).toBe(WITHDRAWN("records_export"));
    expect(await question.is()).toBe("");
    expect(tab.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ approvalId: card["approvalId"], outcome: "cancelled" })]);
    expect(tab.eventsOf("agent.input_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    // What it asks after that is put to nobody. What another run of the turn asks still is.
    expect(await turn.asksApproval("records_export", {}, { humanInLoopStep: false, signal: run.signal }).is()).toBe(WITHDRAWN("records_export"));
    expect(await turn.asksQuestion("Und wann?", undefined, run.signal).is()).toBe("");
    expect(tab.eventsOf("agent.input_needed")).toHaveLength(1);
    turn.asksApproval("schedule_task");
    expect(tab.eventsOf("agent.approval_needed").map((asked) => asked["toolName"])).toEqual(["mail_send_draft", "records_export", "schedule_task"]);
    expect(page("mira").listed().map((asked) => asked.data["toolName"])).toEqual(["mail_send_draft", "schedule_task"]);
  });

  it("when a new message replaces the turn", async () => {
    const open = await openCard();
    await send(page("mira"), open.chat.id, "Lass es, frag erst Otto.");
    await expectWithdrawn(open);
  });

  it("when the turn ends without it", async () => {
    const open = await openCard();
    await open.turn.end();
    await expectWithdrawn(open);
  });

  it("when the gateway shuts the connection's turns down", async () => {
    const chat = chatOf("mira");
    const ws = { readyState: 1, send: () => {} };
    const conn = new mods.RpcConnection(ws as never, "mira", "operator");
    let opts: RunTurnOptions | undefined;
    runTurnMock.mockImplementationOnce((given) => { opts = given; return new Promise(() => {}); });
    await conn.handleMessage(JSON.stringify({ id: "send", method: "chat.send", params: { sessionId: chat.id, requestId: "turn-shutdown", message: "Schick die Einladung." } }));
    await vi.waitFor(() => expect(opts).toBeDefined());
    const call = opts!.approvalCallback!("mail_send_draft", {}, { humanInLoopStep: false });
    conn.close({ abortInFlightTurns: true });
    await expect(call).rejects.toThrow(WITHDRAWN("mail_send_draft"));
  });

  it("when the turn runs out of time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    const call = turn.asksApproval("mail_send_draft");
    await vi.advanceTimersByTimeAsync(TURN_BUDGET_MS + TURN_TIMEOUT_SYNTHESIS_GRACE_MS + 1_000);
    expect(await call.is()).toBe(WITHDRAWN("mail_send_draft"));
    expect(tab.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
  });

  it("and is said to have run out when nobody answers it in its time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // Long past any turn budget: only the approval's own deadline is measured here.
    mods.turnPrompts.openTurn("turn-alone", { sessionId: "chat-alone", connId: "gone", owner: { userId: "mira" } });
    const call = mods.turnPrompts.requestApproval("turn-alone", { toolName: "mail_send_draft", args: {}, timeoutMs: 300_000 });
    const failed = expect(call).rejects.toThrow("Tool 'mail_send_draft' approval timed out (no response within 5 min)");
    await vi.advanceTimersByTimeAsync(300_000);
    await failed;
    expect(audited("approval_resolved")).toEqual([expect.objectContaining({ outcome: "timeout", waitedMs: 300_000 })]);
    mods.turnPrompts.closeTurn("turn-alone");
  });
});

/** Such a stop is read by the runs it names between their steps, and one that waits for a person has none. */
describe("a graceful stop ends the wait of the runs it names", () => {
  const start = async () => {
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    const workflow = `sub:workflow:${chat.id}:weekly_report:7c1e:researcher:1798000000000`;
    const specialist = `sub:${chat.id}:mail_agent:1798000000001`;
    const cards = () => tab.eventsOf("agent.approval_needed").map((card) => card["toolName"]);
    return { chat, tab, turn, cards, inWorkflow: turn.as(workflow), workflow, bySpecialist: turn.as(specialist), byTurn: turn.as(chat.id) };
  };

  it("of a workflow's, when its row in the dock is stopped, and the chat's turn goes on asking", async () => {
    const { tab, cards, inWorkflow, workflow, bySpecialist, byTurn } = await start();
    const [stopped, question, beside] = [inWorkflow.asksApproval("records_export"), inWorkflow.asksQuestion("Welcher Raum?"), bySpecialist.asksApproval("mail_send_draft")];
    expect(cards()).toEqual(["records_export", "mail_send_draft"]);
    await stopInDock(workflow);
    expect(await stopped.is()).toBe(WITHDRAWN("records_export"));
    expect(await question.is()).toBe("");
    expect(tab.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    expect(tab.eventsOf("agent.input_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    // What the stopped workflow still asks is put to nobody.
    expect(await inWorkflow.asksApproval("records_export").is()).toBe(WITHDRAWN("records_export"));
    expect(await inWorkflow.asksQuestion("Und wann?").is()).toBe("");
    // The turn was not stopped. What it asked is still up, and what it asks next comes up.
    const next = byTurn.asksApproval("schedule_task");
    expect(cards()).toEqual(["records_export", "mail_send_draft", "schedule_task"]);
    for (const { approvalId } of tab.eventsOf("agent.approval_needed").slice(1)) await tab.approve(approvalId);
    expect([await beside.is(), await next.is()]).toEqual([true, true]);
    byTurn.asksQuestion("Welcher Raum?");
    expect(tab.eventsOf("agent.input_needed")).toHaveLength(2);
  });

  it("of the turn's specialists, when the row of one is stopped, and what the assistant itself asks is still asked", async () => {
    // A reminder asked for beside a long research: "Stop now" on the research withdrew its approval before anybody saw it.
    const { chat, tab, cards, bySpecialist, byTurn } = await start();
    const [stopped, beside] = [bySpecialist.asksApproval("mail_send_draft"), byTurn.asksApproval("calendar_create_event")];
    await stopInDock(`sub:${chat.id}:researcher:1798000000002`);
    expect(await stopped.is()).toBe(WITHDRAWN("mail_send_draft"));
    const [next, question] = [byTurn.asksApproval("schedule_task"), byTurn.asksQuestion("Welcher Raum?")];
    expect(cards()).toEqual(["mail_send_draft", "calendar_create_event", "schedule_task"]);
    for (const { approvalId } of tab.eventsOf("agent.approval_needed").slice(1)) await tab.approve(approvalId);
    expect([await beside.is(), await next.is(), await question.is()]).toEqual([true, true, "open"]);
    expect(await bySpecialist.asksApproval("records_export").is()).toBe(WITHDRAWN("records_export"));
    // Then the chat is stopped, too.
    mods.longRunningGenerationManager.requestStop(chat.id, "user_cancel:mira", "mira");
    expect(await question.is()).toBe("");
    expect(await byTurn.asksApproval("records_export").is()).toBe(WITHDRAWN("records_export"));
  });

  it("of all the chat's, when the chat is stopped: its specialists and the workflow it started", async () => {
    const { chat, cards, inWorkflow, bySpecialist, byTurn } = await start();
    const waiting = [inWorkflow, bySpecialist, byTurn].map((run) => run.asksApproval("mail_send_draft"));
    // Another chat's, at the same time.
    const other = chatOf("mira");
    const elsewhere = (await send(page("mira"), other.id)).as(other.id).asksApproval("schedule_task");
    mods.longRunningGenerationManager.requestStop(chat.id, "user_cancel:mira", "mira");
    for (const call of waiting) expect(await call.is()).toBe(WITHDRAWN("mail_send_draft"));
    for (const run of [inWorkflow, bySpecialist, byTurn]) expect(await run.asksApproval("records_export").is()).toBe(WITHDRAWN("records_export"));
    expect(cards()).toEqual(["mail_send_draft", "mail_send_draft", "mail_send_draft", "schedule_task"]);
    expect(await elsewhere.is()).toBe("open");
  });

  it("and no longer once the turn builds from what it has: what the build asks is asked", async () => {
    // A specialist stopped in the dock is "build now from what we have" (tools/sub-agent.ts): the stop is lifted for it.
    const { chat, tab, cards, bySpecialist } = await start();
    const stopped = bySpecialist.asksApproval("mail_send_draft");
    await stopInDock(`sub:${chat.id}:researcher:1798000000002`);
    expect(await stopped.is()).toBe(WITHDRAWN("mail_send_draft"));
    mods.longRunningGenerationManager.clearStopRequested(chat.id);
    const build = bySpecialist.asksApproval("serve_app");
    expect(cards()).toEqual(["mail_send_draft", "serve_app"]);
    await tab.approve(tab.eventsOf("agent.approval_needed")[1]!["approvalId"]);
    expect(await build.is()).toBe(true);
  });

  it("nor of a run its caller asked to wrap up, whose card held the whole turn", async () => {
    const { chat, tab, turn, cards, bySpecialist } = await start();
    const wrapUp = new AbortController();
    const step = turn.as(`sub:${chat.id}:document_editor:1798000000003`, wrapUp.signal);
    const [call, question, beside] = [step.asksApproval("records_export"), step.asksQuestion("Welcher Raum?"), bySpecialist.asksApproval("mail_send_draft")];
    wrapUp.abort();
    expect(await call.is()).toBe(WITHDRAWN("records_export"));
    expect(await question.is()).toBe("");
    expect(await step.asksApproval("records_export").is()).toBe(WITHDRAWN("records_export"));
    expect(cards()).toEqual(["records_export", "mail_send_draft"]);
    expect(tab.eventsOf("agent.approval_resolved")).toHaveLength(1);
    expect(await beside.is()).toBe("open");
  });
});

describe("a run that did not get its approval", () => {
  it("knows it as that, however it ended: not as work that failed", async () => {
    const { isApprovalGateFailure } = await import("../agent/sub-agent.js");
    const { looksLikeApprovalBlockedWorkflowOutput } = await import("../tools/workflow-catalog.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { turnPrompts } = mods;
    const by = { connId: "a-page", caller: { userId: "mira", isAdmin: false } };
    turnPrompts.openTurn("turn-alone", { sessionId: "chat-alone", connId: by.connId });
    const failed = () => turnPrompts.requestApproval("turn-alone", { toolName: "mail_send_draft", args: {}, timeoutMs: 300_000 })
      .then(() => "given", (err: unknown) => (err as Error).message);
    const [declined, late] = [failed(), failed()];
    const [first] = turnPrompts.listOpen("chat-alone", by);
    turnPrompts.respondApproval(String(first!.data["approvalId"]), { approved: false, spoken: false, differently: false }, by);
    await vi.advanceTimersByTimeAsync(300_000);
    const withdrawn = failed();
    turnPrompts.closeTurn("turn-alone");
    const texts = [await declined, await late, await withdrawn];
    expect(texts).toEqual([
      "Tool approval explicitly denied by user",
      "Tool 'mail_send_draft' approval timed out (no response within 5 min)",
      WITHDRAWN("mail_send_draft"),
    ]);
    for (const text of texts) {
      expect(isApprovalGateFailure(text), text).toBe(true);
      expect(looksLikeApprovalBlockedWorkflowOutput(`Status: ${text}`), text).toBe(true);
    }
  }, 60_000);
});

describe("a call that waits for another approver", () => {
  const routedCall = (turn: Awaited<ReturnType<typeof send>>, sessionId: string) => mods.routed.requestRoutedApproval({
    toolName: "records_export", args: {}, sessionId, requester: { userId: "mira" }, requesterRole: "operator",
    approverRoles: ["admin"], timeoutMs: 600_000, onPending: turn.opts.onApprovalPending!,
  });

  it("is said on the reloaded page too, and cleared there when it is decided", async () => {
    const chat = chatOf("mira");
    const first = page("mira");
    const turn = await send(first, chat.id);
    const result = routedCall(turn, chat.id);
    const [notice] = first.eventsOf("agent.approval_pending");
    // How long it has, for a page whose clock is off.
    expect(notice!["timeoutMs"]).toBeGreaterThan(590_000);
    expect(notice!["timeoutMs"]).toBeLessThanOrEqual(600_000);
    first.leave();
    const reloaded = page("mira");
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual([{ type: "agent.approval_pending", data: notice }]);
    // There is nothing to answer in it.
    expect(await reloaded.approve(notice!["approvalId"])).toEqual({ ok: true, expired: true });
    expect(mods.store.resolveApproval(String(notice!["approvalId"]), true, { role: "admin", identity: { userId: "root" } })).toBe(true);
    expect((await result).outcome).toBe("approved");
    expect(reloaded.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ approvalId: notice!["approvalId"], outcome: "approved" })]);
    expect((await reloaded.open(chat.id))["openPrompts"]).toEqual([]);
  });

  it("is withdrawn from the approvers when the chat is put away, and not put to them after it", async () => {
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    const waiting = routedCall(turn, chat.id);
    expect(mods.store.listPendingApprovals()).toHaveLength(1);
    await tab.call("session.archive", { sessionId: chat.id });
    expect((await waiting).outcome).toBe("cancelled");
    expect(tab.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    expect((await routedCall(turn, chat.id)).outcome).toBe("cancelled");
    expect(mods.store.listPendingApprovals()).toEqual([]);
    expect(tab.eventsOf("agent.approval_pending")).toHaveLength(1);
  });
});

describe("which pages hear of it", () => {
  it("all of the person's, whichever chat they show, and how it ends", async () => {
    const [chat, shown] = [chatOf("mira"), chatOf("mira")];
    // The page the message came from may be gone without the gateway knowing: its connection stays open.
    const first = page("mira");
    const turn = await send(first, chat.id);
    const [reloaded, phone] = [page("mira"), page("mira")];
    await reloaded.open(shown.id);
    await phone.open(chat.id);

    const call = turn.asksApproval("mail_send_draft");
    turn.asksQuestion("Welcher Raum?");
    const [card] = first.eventsOf("agent.approval_needed");
    const [asked] = first.eventsOf("agent.input_needed");
    expect(card).toMatchObject({ sessionId: chat.id, toolName: "mail_send_draft" });
    // Once each, the page that has the chat open as well.
    for (const tab of [first, reloaded, phone]) {
      expect(tab.eventsOf("agent.approval_needed")).toEqual([card]);
      expect(tab.eventsOf("agent.input_needed")).toEqual([asked]);
    }

    expect(await reloaded.approve(card!["approvalId"])).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
    for (const tab of [first, reloaded, phone]) {
      expect(tab.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ approvalId: card!["approvalId"], outcome: "approved" })]);
    }
    // The pages say it themselves, in the person's language, and take it down when it is over.
    expect(mods.notifications.listRecentNotifications()).toEqual([]);
  });

  it("one that connects later, as a list, whichever chat it shows", async () => {
    const chat = chatOf("mira");
    const first = page("mira");
    const turn = await send(first, chat.id);
    const call = turn.asksApproval("mail_send_draft");
    turn.asksQuestion("Welcher Raum?");
    first.leave();
    const reloaded = page("mira");
    expect(reloaded.listed()).toEqual([
      { type: "agent.approval_needed", data: first.eventsOf("agent.approval_needed")[0] },
      { type: "agent.input_needed", data: first.eventsOf("agent.input_needed")[0] },
    ]);
    expect(reloaded.eventsOf("hello-ok")[0]!["serverNow"]).toBeTypeOf("number");
    await page("mira").approve(reloaded.listed()[0]!.data["approvalId"]);
    expect(await call.is()).toBe(true);
    expect(reloaded.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ sessionId: chat.id, outcome: "approved" })]);
  });

  it("of somebody else's, an admin's that has the chat, and it says whose it is", async () => {
    const chat = chatOf("mira");
    const turn = await send(page("mira"), chat.id);
    const [watching, elsewhere, other] = [page("root", "admin"), page("ruth", "admin"), page("otto")];
    await watching.open(chat.id);
    await elsewhere.open(chatOf("ruth").id);
    const call = turn.asksApproval("mail_send_draft");
    expect(watching.eventsOf("agent.approval_needed")).toEqual([expect.objectContaining({ askedOf: "mira", toolName: "mail_send_draft" })]);
    // An admin may answer it, but it does not wait for them.
    for (const late of [page("root", "admin"), page("otto")]) expect(late.listed()).toEqual([]);

    const mine = page("mira");
    const [open] = mine.listed();
    expect(open!.data).not.toHaveProperty("askedOf");
    await mine.approve(open!.data["approvalId"]);
    expect(await call.is()).toBe(true);
    expect(watching.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ outcome: "approved" })]);
    for (const tab of [elsewhere, other]) {
      expect([...tab.eventsOf("agent.approval_needed"), ...tab.eventsOf("agent.approval_resolved")]).toEqual([]);
    }
  });

  it("an admin's own, for what they asked in somebody's chat, and those of the person whose chat it is", async () => {
    const chat = chatOf("mira");
    const first = page("root", "admin");
    const turn = await send(first, chat.id);
    first.leave();
    const [admin, owner] = [page("root", "admin"), page("mira")];
    await admin.open(chatOf("root").id);
    turn.asksApproval("mail_send_draft");
    for (const tab of [admin, owner, page("root", "admin")]) {
      const [card] = [...tab.eventsOf("agent.approval_needed"), ...tab.listed().map((open) => open.data)];
      expect(card).toMatchObject({ sessionId: chat.id, toolName: "mail_send_draft" });
      expect(card).not.toHaveProperty("askedOf");
    }
  });

  it("not one whose account signs in no longer: its connection is shut instead", async () => {
    const chat = chatOf("mira");
    const turn = await send(page("mira"), chat.id);
    const signedOut = page("mira", "operator", signedIn("mira", "operator"));
    turn.asksApproval("mail_send_draft");
    expect(signedOut.eventsOf("agent.approval_needed")).toHaveLength(1);
    liveRoles.set("mira", null);
    turn.asksApproval("schedule_task");
    expect(signedOut.eventsOf("agent.approval_needed")).toHaveLength(1);
    expect(signedOut.shut()).toBe(true);
  });

  it("not one whose role may not answer, though it is the person's own", async () => {
    severalAccounts();
    const chat = chatOf("mira", { account: testAccountId("mira") });
    const turn = await send(page("mira", "operator", signedIn("mira", "operator")), chat.id);
    const [reading, working] = [page("mira", "viewer", signedIn("mira", "viewer")), page("mira", "operator", signedIn("mira", "operator"))];
    await reading.open(chat.id);
    const call = turn.asksApproval("mail_send_draft");
    turn.asksQuestion("Welcher Raum?");
    expect([...reading.eventsOf("agent.approval_needed"), ...reading.eventsOf("agent.input_needed")]).toEqual([]);
    expect((await reading.open(chat.id))["openPrompts"]).toEqual([]);
    expect(page("mira", "viewer", signedIn("mira", "viewer")).listed()).toEqual([]);

    expect(page("mira", "operator", signedIn("mira", "operator")).listed()).toHaveLength(2);
    const [card] = working.eventsOf("agent.approval_needed");
    expect(await working.approve(card!["approvalId"])).toEqual({ ok: true });
    expect(await call.is()).toBe(true);
    // There is nothing to answer in a notice.
    void mods.routed.requestRoutedApproval({
      toolName: "records_export", args: {}, sessionId: chat.id, requester: { userId: "mira", account: testAccountId("mira") }, requesterRole: "operator",
      approverRoles: ["admin"], timeoutMs: 600_000, onPending: turn.opts.onApprovalPending!,
    });
    expect(reading.eventsOf("agent.approval_pending")).toEqual([expect.objectContaining({ toolName: "records_export" })]);
  });

  it("how it ended, each that was shown it, also one whose role may answer it no longer", async () => {
    severalAccounts();
    const chat = chatOf("mira", { account: testAccountId("mira") });
    const signIn = (username: string, role: string) => page(username, role, signedIn(username, role));
    const first = signIn("mira", "operator");
    const turn = await send(first, chat.id);
    const [announced, watching] = [signIn("mira", "operator"), signIn("root", "admin")];
    await watching.open(chat.id);
    const call = turn.asksApproval("mail_send_draft");
    const listed = signIn("mira", "operator");
    expect([announced.eventsOf("agent.approval_needed"), listed.listed(), watching.eventsOf("agent.approval_needed")].map((shown) => shown.length)).toEqual([1, 1, 1]);
    // Lowered while the card is on their screens: it stayed there, with buttons that did nothing.
    liveRoles.set("mira", "viewer");
    liveRoles.set("root", "operator");
    const neverShown = signIn("mira", "viewer");

    await turn.end();
    expect(await call.is()).toBe(WITHDRAWN("mail_send_draft"));
    for (const tab of [first, announced, listed]) {
      expect(tab.eventsOf("agent.approval_resolved")).toEqual([{ requestId: turn.requestId, sessionId: chat.id, approvalId: expect.any(String) as unknown, outcome: "cancelled" }]);
    }
    expect(watching.eventsOf("agent.approval_resolved")).toEqual([expect.objectContaining({ outcome: "cancelled", askedOf: "mira" })]);
    expect(neverShown.eventsOf("agent.approval_resolved")).toEqual([]);
  });

  it("in a turn that names nobody, the one operator's; among several accounts, an admin's that has the chat", async () => {
    const ask = () => {
      mods.turnPrompts.openTurn("turn-alone", { sessionId: chat.id, connId: "gone" });
      void mods.turnPrompts.requestApproval("turn-alone", { toolName: "mail_send_draft", args: {}, timeoutMs: 300_000 }).catch(() => undefined);
    };
    endTurns.push(() => mods.turnPrompts.closeTurn("turn-alone"));
    const chat = chatOf();
    const operator = page("mira");
    ask();
    expect(operator.eventsOf("agent.approval_needed")).toHaveLength(1);
    expect(page("mira").listed()).toHaveLength(1);
    mods.turnPrompts.closeTurn("turn-alone");
    operator.leave();

    severalAccounts();
    const [admin, watching] = [page("root", "admin", signedIn("root", "admin")), page("root", "admin", signedIn("root", "admin"))];
    await watching.open(chat.id);
    ask();
    expect(admin.eventsOf("agent.approval_needed")).toEqual([]);
    expect(page("root", "admin", signedIn("root", "admin")).listed()).toEqual([]);
    expect(watching.eventsOf("agent.approval_needed")).toEqual([expect.objectContaining({ toolName: "mail_send_draft", askedOf: "" })]);
  });
});

describe("the audit log", () => {
  it("holds who was asked and who answered, and never what the call is about", async () => {
    const chat = chatOf("mira");
    const tab = page("mira");
    const turn = await send(tab, chat.id);
    // `pages` are the person's own that took it: neither the admin's who looks in, nor one whose socket is closed.
    const lookingIn = page("root", "admin");
    await lookingIn.open(chat.id);
    page("mira").drop();
    logAuditMock.mockClear();
    turn.asksApproval("mail_send_draft", { to: "chor@example.test" });
    const approvalId = tab.eventsOf("agent.approval_needed")[0]!["approvalId"];
    await page("root", "admin").approve(approvalId);
    tab.leave();
    turn.asksApproval("schedule_task");
    turn.asksQuestion("Welcher Raum?");
    await turn.end();

    const card = { approvalId: expect.any(String) as string, kind: "card", sessionId: chat.id };
    expect(lookingIn.eventsOf("agent.approval_needed")).toHaveLength(2);
    expect(audited("approval_requested")).toEqual([
      { ...card, approvalId, toolName: "mail_send_draft", timeoutMs: 300_000, pages: 1, by: undefined },
      { ...card, toolName: "schedule_task", timeoutMs: 300_000, pages: 0, by: undefined },
    ]);
    expect(audited("approval_resolved")).toEqual([
      { ...card, approvalId, toolName: "mail_send_draft", outcome: "approved", waitedMs: expect.any(Number) as number, by: "root" },
      { ...card, toolName: "schedule_task", outcome: "cancelled", waitedMs: expect.any(Number) as number, by: undefined },
    ]);
    expect(audited("user_input_requested")).toEqual([expect.objectContaining({ kind: "ask_user", pages: 0 })]);
    expect(audited("user_input_resolved")).toEqual([expect.objectContaining({ kind: "ask_user", outcome: "cancelled" })]);
    expect(JSON.stringify(logAuditMock.mock.calls)).not.toMatch(/chor@example|Welcher Raum/);
  });
});
