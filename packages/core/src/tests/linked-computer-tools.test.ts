/**
 * The computer tools on a computer linked with the desktop app, through executeTool: whose it is, what
 * a person is asked and how often, and what the agent is told when it cannot be used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configLoader from "../config/loader.js";

vi.mock("../agent/computer-vision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/computer-vision.js")>()),
  analyzeScreenshot: async () => ({ description: "An editor with an empty page." }),
}));

/** A stored password, without a store. */
vi.mock("../credentials/sites.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../credentials/sites.js")>();
  return { ...original, lookupSiteCredential: (...asked: Parameters<typeof original.lookupSiteCredential>) => (asked[0] === "shop.example.org"
    ? { status: "resolved", credential: { hostname: "shop.example.org", username: "agent", password: "pw-for-the-shop" } }
    : original.lookupSiteCredential(...asked)) };
});

/** What the audit log was given of what is done on a computer. */
const audited = vi.hoisted((): Array<Record<string, unknown>> => []);
vi.mock("../audit/logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../audit/logger.js")>();
  return { ...original, logAudit: (...entry: Parameters<typeof original.logAudit>) => {
    if (entry[0] === "computer_action") audited.push(entry[1] as Record<string, unknown>);
    return original.logAudit(...entry);
  } };
});

import { initializeComputerSessionAdapter, resetComputerAdapterRuntimeForTests } from "../agent/computer-adapters/runtime.js";
import { VncComputerAdapter } from "../agent/computer-adapters/remote-vnc.js";
import { computerSessionManager, CONTROL_APPROVAL_IDLE_MS } from "../agent/computer-session.js";
import { endControlUnlessOwn } from "../agent/linked-computers/control.js";
import { linkedComputerHub } from "../agent/linked-computers/hub.js";
import { _setLinkedComputersPathForTests, issueLinkCode, listLinkedComputers, redeemLinkCode } from "../agent/linked-computers/store.js";
import { turnSteeringManager } from "../agent/turn-steering.js";
import type { Identity } from "../runtime/accounts.js";
import { userInputBroker } from "../agent/user-input-broker.js";
import { routeSceneStepsToChannel, sceneChannelApprovalCallback } from "../approval/index.js";
import { turnPrompts, type PromptResponder } from "../gateway/turn-prompts.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { autoApprovingCallback, executeTool, getTool, type ApprovalCallback, type ToolContext, type ToolResult } from "../tools/registry.js";
import "../tools/computer-use.js";
import { linkedComputersGuidance, linkedComputersNamed, namesLinkedComputer } from "../tools/linked-computers.js";
import { TestApp } from "./support/linked-app.js";

const baseConfig = configLoader.getConfig();
const ALICE = { userId: "alice", account: "alice-0123456789abcdef" };
const BOB = { userId: "bob", account: "bob-0123456789abcdef" };
let multiUser = true;
let nodes: Record<string, unknown> = {};
let recordsByDefault = false;
let enabled = true;
let dir = "";
/** What the person was asked, and what they answer. */
let cards: Array<{ tool: string; args: Record<string, unknown> }> = [];
let answer = true;
const SCREEN_ONLY = "See the screen until the session ends";

/** Their own card in the chat: the only one whose yes is credited to them (gateway/turn-prompts.ts). */
const person: ApprovalCallback = async (tool, args, request) => { cards.push({ tool, args }); request?.creditsSender?.("operator"); return answer; };
const asked = () => cards.map((card) => card.tool);

function chat(identity: Identity, sessionId: string, approvalCallback: ApprovalCallback = person): ToolContext {
  return { sessionId, workspacePath: dir, userId: identity.userId, identity, approvalCallback } as ToolContext;
}

function link(owner: Identity, name: string, platform = "windows"): string {
  const { code } = issueLinkCode(owner) as { code: string };
  const outcome = redeemLinkCode({ code, name, platform });
  if ("error" in outcome) throw new Error(outcome.error);
  return outcome.computer.id;
}

async function open(ctx: ToolContext, node = "Office PC"): Promise<{ sessionId: string; result: ToolResult }> {
  const result = await executeTool("computer_session_start", { node }, ctx);
  return { sessionId: String(result.metadata?.["sessionId"] ?? ""), result };
}

const click = async (ctx: ToolContext, sessionId: string): Promise<ToolResult> => executeTool("computer_click", { x: 10, y: 10, sessionId }, ctx);

beforeEach(() => {
  multiUser = true;
  nodes = {};
  recordsByDefault = false;
  enabled = true;
  cards = [];
  answer = true;
  audited.length = 0;
  dir = mkdtempSync(join(tmpdir(), "linked-computer-tools-"));
  vi.spyOn(configLoader, "getConfig").mockImplementation(() => ({
    ...baseConfig,
    workspacePath: dir,
    auth: { ...baseConfig.auth, enabled: multiUser },
    computerUse: { enabled, adapters: {}, nodes, actionPacingMs: 0, maxConcurrentSessions: 5, sessionTimeoutMs: 1_800_000, heartbeatTimeoutMs: 45_000, recordingEnabled: recordsByDefault },
  }) as unknown as ReturnType<typeof configLoader.getConfig>);
  _setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const session of computerSessionManager.listActiveSessions()) computerSessionManager.stopSession(session.id);
  await resetComputerAdapterRuntimeForTests();
  for (const computer of listLinkedComputers()) linkedComputerHub.unlink(computer.id);
  _setLinkedComputersPathForTests(null);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("a session on a linked computer", () => {
  it("is approved once, and mouse and keyboard in it are not asked about again", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId, result } = await open(ctx, "office pc");
    expect(result.success, result.error).toBe(true);
    expect(result.output).toMatch(/Node: Office PC\n[\s\S]*approved mouse and keyboard/);
    expect(result.output).toContain("Primary display: 1600x900");
    expect(cards).toEqual([{ tool: "computer_session_start", args: expect.objectContaining({ node: "Office PC", allows: expect.stringMatching(/mouse and keyboard/) }) }]);

    expect((await click(ctx, sessionId)).success).toBe(true);
    for (const [tool, args] of [["computer_type", { text: "Hello" }], ["computer_hotkey", { keys: "ctrl+s" }], ["computer_scroll", { x: 1, y: 1, direction: "down" }], ["computer_drag", { startX: 1, startY: 1, endX: 5, endY: 5 }], ["computer_focus_window", { titlePattern: "Notes" }]] as const) {
      expect((await executeTool(tool, args, ctx)).success, tool).toBe(true);
    }
    expect(asked()).toEqual(["computer_session_start"]);
    expect(app.asked.filter((each) => each.method === "computer.action").map((each) => (each.params["action"] as { type: string }).type))
      .toEqual(["click", "type", "hotkey", "scroll", "drag", "focus_window"]);

    await executeTool("computer_session_stop", { sessionId }, ctx);
    await vi.waitFor(() => expect(app.methods().at(-1)).toBe("session.stop"));
  });

  it("asks about the clipboard and a stored password every time", async () => {
    new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    await executeTool("computer_clipboard_read", { sessionId }, ctx);
    await executeTool("computer_clipboard_write", { sessionId, text: "x" }, ctx);
    await executeTool("computer_type_credential", { sessionId, hostname: "example.com", field: "password" }, ctx);
    expect(asked().slice(1)).toEqual(["computer_clipboard_read", "computer_clipboard_write", "computer_type_credential"]);
    // On which computer, which the arguments do not say.
    expect(cards.map(({ args }) => args["computer"] ?? args["node"])).toEqual(Array(4).fill("Office PC"));
  });

  it("is approved by the person on their own card, and by nobody else's yes", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const yes: ApprovalCallback = async () => true;
    const scene = { name: "night", approvalChannel: "ops", humanInLoopSteps: ["computer_session_start", "computer_run_command"] };
    const onlyTheirs = expect.stringMatching(/requires human approval by the person who asked/);
    for (const other of [yes, autoApprovingCallback(yes), sceneChannelApprovalCallback(scene)!, routeSceneStepsToChannel(scene, yes)]) {
      const ctx = chat(ALICE, "chat-a", other);
      expect((await open(ctx)).result).toMatchObject({ success: false, error: onlyTheirs });
      expect(await executeTool("computer_run_command", { computer: "Office PC", command: "dir" }, ctx)).toMatchObject({ success: false, error: onlyTheirs });
    }
    expect(app.asked).toEqual([]);
    // A step of a scene with a channel of its own is asked of them all the same.
    expect((await open(chat(ALICE, "chat-a", routeSceneStepsToChannel(scene, person)))).result.success).toBe(true);
    expect(asked()).toEqual(["computer_session_start"]);
  });

  // A scene can have single steps asked about.
  it("leaves it to the person as well when a step in it is asked about all the same", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const { sessionId } = await open(chat(ALICE, "chat-a"));
    const yes = vi.fn<ApprovalCallback>(async () => true);
    const step = { ...chat(ALICE, "chat-a", yes), humanInLoopSteps: ["computer_click"] };
    expect(await click(step, sessionId)).toMatchObject({ success: false, error: expect.stringMatching(/requires human approval by the person who asked/) });
    expect(yes).toHaveBeenCalledOnce();
    expect(app.methods()).toEqual(["session.start"]);
    expect((await click({ ...step, approvalCallback: person }, sessionId)).success).toBe(true);
  });

  it("is not an admin's who writes in the person's chat", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const from = <T>(identity: Identity, call: () => Promise<T>) => runWithRequestContext({ sender: () => ({ identity, role: "admin" }) }, call);
    const { sessionId } = await from(ALICE, () => open(ctx));
    expect(app.methods()).toEqual(["session.start"]);
    cards = [];
    await from(BOB, async () => {
      expect((await executeTool("computer_list_nodes", {}, ctx)).output).not.toContain("Office PC");
      expect((await open(ctx)).result.error).toMatch(/not found/);
      expect((await executeTool("computer_run_command", { computer: "Office PC", command: "dir" }, ctx)).error).toMatch(/no linked computer/);
      // Nor in the session that is open there.
      for (const [tool, args] of [["computer_snapshot", {}], ["computer_list_windows", {}], ["computer_click", { x: 1, y: 1 }]] as const) {
        for (const named of [{ sessionId }, {}]) expect((await executeTool(tool, { ...args, ...named }, ctx)).success, tool).toBe(false);
      }
    });
    expect(cards).toEqual([]);
    expect(app.methods()).toEqual(["session.start"]);
    expect((await from(ALICE, () => click(ctx, sessionId))).success).toBe(true);
  });

  it("is opened again in the app when it is reused: another display was chosen there, and it forgot it", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    app.answers["session.start"] = () => ({ topology: { monitors: [{ id: 0, x: 0, y: 0, width: 1_280, height: 720, dpiScale: 1 }], primary: 0 } });
    const again = await open(ctx);
    expect(again.sessionId).toBe(sessionId);
    expect(again.result.output).toContain("Primary display: 1280x720");
    expect(app.methods()).toEqual(["session.start", "session.start"]);

    app.answers["session.start"] = () => ({ error: "The computer is locked." });
    expect((await open(ctx)).result).toMatchObject({ success: false, error: "The computer is locked." });
    delete app.answers["session.start"];
    const fresh = await open(ctx);
    expect(fresh.result.success).toBe(true);
    expect(fresh.sessionId).not.toBe(sessionId);
  });

  it("stays stopped when Stop came while it was being opened, and is closed there", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    app.answers["session.start"] = () => {
      for (const session of computerSessionManager.listActiveSessions()) computerSessionManager.emergencyStop(session.id);
      return { topology: { monitors: [], primary: 0 } };
    };
    expect((await open(chat(ALICE, "chat-a"))).result).toMatchObject({ success: false, error: expect.stringMatching(/stopped while/) });
    expect(computerSessionManager.listActiveSessions()).toEqual([]);
    expect(app.methods()).toEqual(["session.start", "session.stop"]);
    // Nor does anything else bring a session back that has ended.
    const ended = computerSessionManager.startSession("remote_vnc", "chat-a");
    computerSessionManager.stopSession(ended.id);
    expect(() => computerSessionManager.activateSession(ended.id)).toThrow(/was stopped/);
  });

  it.each(["opened", "reused", "attached"])("covers mouse and keyboard only when the person was told so: %s", async (way) => {
    const id = link(ALICE, "Office PC");
    const app = new TestApp(id, { input: false });
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    if (way === "reused") await open(ctx);
    if (way === "attached") await executeTool("computer_session_attach", { sessionId }, ctx);
    expect(cards.map(({ args }) => args["allows"])).toEqual(Array(way === "opened" ? 1 : 2).fill(SCREEN_ONLY));
    cards = [];
    app.say({ type: "hello", protocol: 1, appVersion: "1.2.3", abilities: { screen: true, input: true, commands: true }, stopped: false });
    await click(ctx, sessionId);
    expect(cards).toEqual([{ tool: "computer_click", args: { computer: "Office PC", x: 10, y: 10, sessionId } }]);
  });

  it("covers what the card said, not what was switched on while it was open", async () => {
    const app = new TestApp(link(ALICE, "Office PC"), { input: false });
    const switchedOnMeanwhile: ApprovalCallback = async (tool, args, request) => {
      app.say({ type: "hello", protocol: 1, appVersion: "1.2.3", abilities: { screen: true, input: true, commands: true }, stopped: false });
      return person(tool, args, request);
    };
    const { sessionId, result } = await open(chat(ALICE, "chat-a", switchedOnMeanwhile));
    expect(cards[0]?.args["allows"]).toBe(SCREEN_ONLY);
    expect(result.output).toContain("They are asked about each click");
    await click(chat(ALICE, "chat-a"), sessionId);
    expect(asked()).toEqual(["computer_session_start", "computer_click"]);
  });

  it.each(["before it", "while its card was open"])("covers no mouse and keyboard in a turn somebody else wrote into %s, however often it is approved", async (when) => {
    new TestApp(link(ALICE, "Office PC"));
    const run = "sub:chat-a:computer_use_agent:1";
    const admins = (): void => endControlUnlessOwn(BOB, "chat-a");
    const meanwhile: ApprovalCallback = async (...call) => { if (when !== "before it") admins(); return person(...call); };
    const ctx = chat(ALICE, run, meanwhile);
    const everyStepAsks = async (sessionId: string): Promise<void> => {
      cards = [];
      await click(ctx, sessionId);
      await executeTool("computer_type", { text: "Hello", sessionId }, ctx);
      expect(asked()).toEqual(["computer_click", "computer_type"]);
    };
    turnSteeringManager.armTurn("chat-a", "turn-1");
    try {
      if (when === "before it") admins();
      const { sessionId, result } = await open(ctx);
      const told = `${SCREEN_ONLY}. You are asked about each click and each key, because somebody else has written into this conversation`;
      expect(cards[0]?.args["allows"]).toEqual(when === "before it" ? told : expect.stringMatching(/use mouse and keyboard/));
      expect(result.output).toContain("They are asked about each click");
      await everyStepAsks(sessionId);

      // Asked anew by what is still the same turn, their yes covers no more than before, and their card says so.
      for (const again of [() => open(ctx), () => executeTool("computer_session_attach", { sessionId }, ctx)]) {
        cards = [];
        await again();
        expect(cards.map(({ args }) => args["allows"])).toEqual([told]);
        await everyStepAsks(sessionId);
      }
    } finally {
      turnSteeringManager.closeTurn("chat-a", "turn-1");
    }

    // Their next message is their own word again.
    turnSteeringManager.armTurn("chat-a", "turn-2");
    try {
      endControlUnlessOwn(ALICE, "chat-a");
      const { sessionId } = await open(chat(ALICE, run));
      cards = [];
      await click(chat(ALICE, run), sessionId);
      expect(asked()).toEqual([]);
    } finally {
      turnSteeringManager.closeTurn("chat-a", "turn-2");
    }
  });

  it("knows nobody else's words from the person's own, or from another chat's", async () => {
    new TestApp(link(ALICE, "Office PC"));
    turnSteeringManager.armTurn("chat-a", "turn-1");
    turnSteeringManager.armTurn("chat-b", "turn-b");
    try {
      endControlUnlessOwn(ALICE, "chat-a");
      endControlUnlessOwn(BOB, "chat-b");
      const { sessionId } = await open(chat(ALICE, "chat-a"));
      expect(cards[0]?.args["allows"]).toMatch(/use mouse and keyboard/);
      await click(chat(ALICE, "chat-a"), sessionId);
      expect(asked()).toEqual(["computer_session_start"]);
      // Without a sign-in it is nobody's word that could be the person's. A workflow the turn has started follows it as well.
      endControlUnlessOwn(undefined, "chat-a");
      for (const run of ["chat-a", "sub:workflow:chat-a:nightly:4f1c:computer_use_agent:7"]) {
        await open(chat(ALICE, run));
        expect(cards.at(-1)?.args["allows"], run).toMatch(/somebody else has written/);
      }
    } finally {
      turnSteeringManager.closeTurn("chat-a", "turn-1");
      turnSteeringManager.closeTurn("chat-b", "turn-b");
    }
  });

  it.each([
    ["computer_type", { text: "a long letter" }],
    ["computer_clipboard_read", {}],
    ["computer_type_credential", { hostname: "shop.example.org", field: "password" }],
  ])("ends on the computer too when the run is stopped: %s", async (tool, args) => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const { sessionId } = await open(chat(ALICE, "chat-a"));
    app.answers["computer.action"] = () => "silence";
    const stop = new AbortController();
    const step = executeTool(tool, { ...args, sessionId }, { ...chat(ALICE, "chat-a"), signal: stop.signal });
    await vi.waitFor(() => expect(app.methods().at(-1)).toBe("computer.action"));
    expect(app.cancelled).toEqual([]);
    stop.abort();
    expect(await step).toMatchObject({ success: false, error: expect.stringMatching(/Stopped, on 'Office PC' too\. What it had done until then stays done\./) });
    expect(app.cancelled).toEqual([app.ids.at(-1)]);
  });

  it("asks again once somebody else has written into the turn, or answered its question", async () => {
    new TestApp(link(ALICE, "Office PC"));
    const run = chat(ALICE, "sub:chat-a:computer_use_agent:1");
    const by = (identity: Identity): PromptResponder => ({ connId: `page of ${identity.userId}`, caller: { userId: identity.userId, identity, role: "admin", isAdmin: true } });
    const signal = turnPrompts.openTurn("turn-a", { sessionId: "chat-a", connId: "gone", owner: ALICE, sender: ALICE } as Parameters<typeof turnPrompts.openTurn>[1]);
    userInputBroker.openTurn("turn-a", "chat-a", ALICE);
    const question = async (who: Identity): Promise<void> => {
      const answered = turnPrompts.requestAnswer("turn-a", { question: "Which one?", timeoutMs: 60_000, signal });
      const [open] = turnPrompts.listOpen("chat-a", by(who));
      expect(turnPrompts.respondAnswer(String((open!.data as { inputId?: string }).inputId), "the red one", by(who))).toBe("taken");
      await answered;
    };
    const form = async (who: Identity): Promise<void> => {
      const answered = userInputBroker.request({ rootSessionId: "chat-a", turnId: "turn-a", mode: "interactive" },
        { kind: "image_settings", title: "Settings", payload: {}, timeoutMs: 60_000, validate: () => ({ ok: true, value: 1 }) }, { requesterSessionId: "chat-a" });
      const [open] = userInputBroker.listOpen("chat-a", by(who).caller);
      expect(await userInputBroker.respond(open!.inputId, {}, by(who).caller)).toEqual({ ok: true });
      await answered;
    };
    userInputBroker.attachSink("chat-a", "tab", () => {});
    new TestApp(link(ALICE, "Laptop"));
    const elsewhere = await open(chat(ALICE, "chat-c"), "Laptop");
    try {
      for (const answers of [question, form]) {
        const { sessionId } = await open(run);
        cards = [];
        await answers(ALICE);
        await click(run, sessionId);
        expect(asked(), "their own answer changes nothing").toEqual([]);
        await answers(BOB);
        await click(run, sessionId);
        expect(asked()).toEqual(["computer_click"]);
      }
      expect(computerSessionManager.controlIsApproved(elsewhere.sessionId, "chat-c"), "another chat of hers").toBe(true);
    } finally {
      userInputBroker.resetForTests();
      turnPrompts.closeTurn("turn-a");
    }
  });

  it("is left to the run that is opening it", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    app.answers["session.start"] = () => "silence";
    const [first, second] = [open(chat(ALICE, "sub:chat-a:computer_use_agent:1")), chat(ALICE, "sub:chat-a:computer_use_agent:2")];
    await vi.waitFor(() => expect(app.methods()).toEqual(["session.start"]));
    expect((await open(second)).result).toMatchObject({ success: false, error: expect.stringMatching(/being opened right now/), metadata: { unreachable: true } });
    app.say({ type: "response", id: app.ids[0], ok: true, result: { topology: { monitors: [], primary: 0 } } });
    expect((await first).result.success).toBe(true);
  });

  it("stays stopped when Stop came while it was being opened again", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    const stopMeanwhile = () => {
      computerSessionManager.emergencyStop(sessionId);
      return { topology: { monitors: [], primary: 0 } };
    };
    app.answers["session.start"] = stopMeanwhile;
    app.answers["session.stop"] = () => "silence";
    const again = open(ctx);
    // Once for the Stop, and for what was opened after it.
    await vi.waitFor(() => expect(app.methods().filter((method) => method === "session.stop").length).toBeGreaterThan(0));
    for (const id of app.ids) app.say({ type: "response", id, ok: true, result: {} });
    expect((await again).result).toMatchObject({ success: false, error: expect.stringMatching(/stopped while/) });
  });

  it("is acted in only where the step was decided: nothing slips from a sandbox to the person's own computer", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    nodes = { lab: { adapter: "remote_vnc", host: "192.0.2.10", port: 5900, protocol: "vnc" } };
    const lab = computerSessionManager.startSession("remote_vnc", "chat-a", { nodeId: "lab" });
    computerSessionManager.activateSession(lab.id);
    await open(chat(ALICE, "chat-a"));
    const endsMeanwhile: ApprovalCallback = async () => { computerSessionManager.stopSession(lab.id); return true; };
    const read = await executeTool("computer_clipboard_read", {}, chat(ALICE, "chat-a", endsMeanwhile));
    expect(read).toMatchObject({ success: false, error: expect.stringMatching(/has ended meanwhile/) });
    expect(app.methods()).toEqual(["session.start"]);
  });

  it("is not named to somebody else who learned its id", async () => {
    new TestApp(link(ALICE, "Office PC"));
    const { sessionId } = await open(chat(ALICE, "chat-a"));
    cards = [];
    expect((await click(chat(BOB, "chat-b"), sessionId)).error).toMatch(/not found/);
    expect(JSON.stringify(cards)).not.toContain("Office PC");
  });

  it("is never recorded", async () => {
    recordsByDefault = true;
    new TestApp(link(ALICE, "Office PC"));
    const result = await executeTool("computer_session_start", { node: "Office PC", recordingEnabled: true }, chat(ALICE, "chat-a"));
    expect(result.success).toBe(true);
    expect(computerSessionManager.getSession(String(result.metadata?.["sessionId"]))?.recordingEnabled).toBe(false);
  });

  it("asks again when nothing was done for a while, when an alarm took the yes back, and in another run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    vi.setSystemTime(Date.now() + CONTROL_APPROVAL_IDLE_MS - 1_000);
    await click(ctx, sessionId); // moves the end on
    vi.setSystemTime(Date.now() + CONTROL_APPROVAL_IDLE_MS - 1_000);
    await click(ctx, sessionId);
    expect(asked()).toEqual(["computer_session_start"]);
    vi.setSystemTime(Date.now() + CONTROL_APPROVAL_IDLE_MS + 1_000);
    await click(ctx, sessionId);
    expect(asked()).toEqual(["computer_session_start", "computer_click"]);

    cards = [];
    await open(ctx); // the same session, approved anew
    await click(ctx, sessionId);
    expect(asked()).toEqual(["computer_session_start"]);
    computerSessionManager.revokeLeaseAutoApprove(sessionId);
    await click(ctx, sessionId);
    expect(asked()).toEqual(["computer_session_start", "computer_click"]);

    cards = [];
    computerSessionManager.approveControl(sessionId);
    computerSessionManager.attachSession(sessionId, "chat-a2", true);
    await click(chat(ALICE, "chat-a2"), sessionId);
    expect(asked()).toEqual(["computer_click"]);
  });

  it("is a person's to approve under --auto too, with every step once their yes has run out", async () => {
    new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a", autoApprovingCallback(person));
    const { sessionId } = await open(ctx);
    await click(ctx, sessionId);
    expect(asked()).toEqual(["computer_session_start"]);
    computerSessionManager.revokeLeaseAutoApprove(sessionId);
    await click(ctx, sessionId);
    expect(asked()).toEqual(["computer_session_start", "computer_click"]);

    // Nobody there to ask, as in a run at night.
    for (const nobody of [autoApprovingCallback(), undefined]) {
      const alone = { ...chat(ALICE, "chat-night"), approvalCallback: nobody } as ToolContext;
      expect((await open(alone)).result).toMatchObject({ success: false, error: expect.stringMatching(/approval/) });
      expect(await executeTool("computer_run_command", { computer: "Office PC", command: "dir" }, alone)).toMatchObject({ success: false });
    }
  });

  it("ends with the run it was approved for, where a configured machine goes back to the chat", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const { sessionId } = await open(chat(ALICE, "sub:chat-a:computer_use_agent:1"));
    const lab = computerSessionManager.startSession("remote_vnc", "sub:chat-a:computer_use_agent:1", { nodeId: "lab" });
    // Another run of the same chat ends: this one goes on.
    expect(computerSessionManager.returnSubRunLeases("sub:chat-a:computer_use_agent:2", "chat-a")).toEqual([]);
    expect(computerSessionManager.getSession(sessionId)?.state).toBe("active");
    expect(computerSessionManager.returnSubRunLeases("sub:chat-a:computer_use_agent:1", "chat-a")).toEqual([lab.id]);
    expect(computerSessionManager.getSession(lab.id)?.leaseOwner).toBe("chat-a");
    expect(computerSessionManager.getSession(sessionId)?.state).toBe("stopped");
    await vi.waitFor(() => expect(app.methods()).toEqual(["session.start", "session.stop"]));
  });

  it("does not start when the person says no", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    answer = false;
    expect((await open(chat(ALICE, "chat-a"))).result.success).toBe(false);
    expect(app.asked).toEqual([]);
  });

  it("is nobody else's: not listed, not named, not opened, not taken over", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const { sessionId } = await open(chat(ALICE, "chat-a"));
    cards = [];
    for (const bob of [chat(BOB, "chat-b"), { ...chat(BOB, "chat-b"), userId: undefined, identity: undefined } as unknown as ToolContext]) {
      expect((await executeTool("computer_list_nodes", {}, bob)).output).not.toContain("Office PC");
      expect((await executeTool("computer_list_sessions", {}, bob)).output).not.toContain(sessionId);
      expect((await open(bob)).result.error).toMatch(/not found/);
      expect((await executeTool("computer_session_attach", { sessionId, force: true }, bob)).error).toBe(`Computer session '${sessionId}' not found`);
      expect((await executeTool("computer_run_command", { computer: "Office PC", command: "dir" }, bob)).error).toMatch(/no linked computer/);
      expect((await executeTool("computer_snapshot", { sessionId }, bob)).success).toBe(false);
    }
    expect(cards, "nobody is asked for what cannot be").toEqual([]);
    expect(computerSessionManager.controlIsApproved(sessionId, "chat-b")).toBe(false);
    computerSessionManager.detachSession(sessionId);
    expect((await executeTool("computer_snapshot", { sessionId }, chat(BOB, "chat-b"))).success).toBe(false);
    expect(computerSessionManager.getSession(sessionId)?.leaseOwner).toBe("");
    expect(app.methods()).toEqual(["session.start"]);
  });

  it("can be taken over by another run of the same person, who is asked", async () => {
    new TestApp(link(ALICE, "Office PC"));
    const { sessionId } = await open(chat(ALICE, "chat-a"));
    cards = [];
    const second = chat(ALICE, "chat-a2");
    expect((await executeTool("computer_session_attach", { sessionId, force: true }, second)).success).toBe(true);
    await click(second, sessionId);
    expect(cards).toEqual([{ tool: "computer_session_attach", args: expect.objectContaining({ node: "Office PC" }) }]);
  });

  it("says before anybody is asked that it cannot be used now, and tries again at once", async () => {
    const id = link(ALICE, "Office PC");
    const ctx = chat(ALICE, "chat-a");
    expect((await open(ctx)).result.error).toMatch(/'Office PC' is not connected now/);
    const leaving = new TestApp(id);
    leaving.answers["session.start"] = () => { leaving.close(1006); return "silence"; };
    expect((await open(ctx)).result).toMatchObject({ success: false, error: expect.stringMatching(/connection to 'Office PC' ended/), metadata: { unreachable: true } });
    cards = [];
    new TestApp(id, {}, { stopped: true });
    expect((await open(ctx)).result.error).toMatch(/stopped by the person at the computer/);
    new TestApp(id, { screen: false });
    expect((await open(ctx)).result.error).toMatch(/screen of 'Office PC' is switched off/);
    expect(cards).toEqual([]);
    new TestApp(id, { input: false });
    const { result } = await open(ctx);
    expect(result.output).toMatch(/Mouse and keyboard are switched off/);
    expect(cards[0]?.args["allows"]).toBe(SCREEN_ONLY);
  });

  it("goes on after the app was away for a moment, and tells what it is when it stays away", async () => {
    const id = link(ALICE, "Office PC");
    const before = new TestApp(id);
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    before.close(1006);
    const gone = await click(ctx, sessionId);
    expect(gone).toMatchObject({ success: false, metadata: { unreachable: true } });
    expect(gone.error).toMatch(/'Office PC' is not connected/);
    const after = new TestApp(id);
    expect((await click(ctx, sessionId)).success).toBe(true);
    expect(after.methods().slice(0, 2)).toEqual(["session.start", "computer.action"]);
    expect(asked()).toEqual(["computer_session_start"]);
  });

  it("waits as long as a long text takes to type", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    app.answers["computer.action"] = () => "silence";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ended: string[] = [];
    const type = (text: string) => void executeTool("computer_type", { text, sessionId }, ctx).then(() => ended.push(text.slice(0, 1)));
    type("a");
    type("b".repeat(1_000));
    await vi.advanceTimersByTimeAsync(21_000);
    expect(ended).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ended).toEqual(["a", "b"]);
  });

  it("checks a click against what the last picture showed", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    expect((await executeTool("computer_click", { x: 1_700, y: 10, sessionId }, ctx)).error).toMatch(/outside/);
    app.answers["computer.snapshot"] = () => ({ screenshotHash: "h", timestamp: 1, frameId: "f", dataUrl: "data:image/png;base64,AAAA", width: 1_920, height: 1_080 });
    await executeTool("computer_snapshot", { sessionId }, ctx);
    expect((await executeTool("computer_click", { x: 1_700, y: 10, sessionId }, ctx)).success).toBe(true);
  });

  it("closes a configured machine too that was stopped while it was being opened", async () => {
    nodes = { lab: { adapter: "remote_vnc", host: "192.0.2.10", port: 5900, protocol: "vnc" } };
    vi.spyOn(VncComputerAdapter.prototype, "initialize").mockImplementation(async (session) => { computerSessionManager.emergencyStop(session.id); });
    const closed = vi.spyOn(VncComputerAdapter.prototype, "cleanup").mockResolvedValue();
    const session = computerSessionManager.startSession("remote_vnc", "chat-a", { nodeId: "lab" });
    await expect(initializeComputerSessionAdapter(session)).rejects.toThrow(/stopped while/);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("leaves a configured machine as it was: every click asks", async () => {
    nodes = { lab: { adapter: "remote_vnc", host: "192.0.2.10", port: 5900, protocol: "vnc" } };
    const session = computerSessionManager.startSession("remote_vnc", "chat-a", { nodeId: "lab" });
    computerSessionManager.activateSession(session.id);
    await click(chat(ALICE, "chat-a"), session.id);
    expect(asked()).toEqual(["computer_click"]);
  });
});

describe("computer_list_nodes", () => {
  it("lists the person's computers with what is possible there, and keeps a configured name apart", async () => {
    nodes = { desktop: { adapter: "remote_vnc", host: "sandbox", port: 5901, protocol: "vnc", sandbox: true } };
    new TestApp(link(ALICE, "Desktop", "linux"), { commands: false });
    link(ALICE, "Laptop");
    const ctx = chat(ALICE, "chat-a");
    const { output } = await executeTool("computer_list_nodes", {}, ctx);
    expect(output).toMatch(/• Desktop \(linked\): the user's own computer, linked with the StarlingAI app \(Linux\)\n {2}→ See and operate its screen: computer_session_start\(node: 'Desktop \(linked\)'\)\n {2}→ Commands are switched off/);
    expect(output).toMatch(/• Laptop: .*\n {2}→ not connected now/);
    expect(output).toContain("• desktop — protocol: remote_vnc");
    // The bare name stays the sandbox's.
    expect((await open(ctx, "desktop")).result.error).toMatch(/is a sandbox desktop/);
    expect((await open(ctx, "Desktop (linked)")).result.success).toBe(true);
  });

  it("names the tools for a computer's updates where the app there lets them work", async () => {
    const app = new TestApp(link(ALICE, "werkstatt", "linux"));
    const about = async (updates?: string) => {
      app.say({ type: "hello", protocol: 1, appVersion: "1.2.3", abilities: { screen: true, input: true, commands: true, updates }, stopped: false });
      return /[^\n]*[Uu]pdates[^\n]*/.exec((await executeTool("computer_list_nodes", {}, chat(ALICE, "chat-a"))).output)?.[0].trim();
    };
    const looks = "→ See which updates there are for it, without a command: computer_updates_check(computer: 'werkstatt')";
    expect(await about("look")).toBe(looks);
    for (const mode of ["ask", "unasked"]) expect(await about(mode)).toBe(`${looks}, and install them: computer_updates_install(computer: 'werkstatt', what: [what the user wants])`);
    expect(await about("off")).toBe("→ Updates are switched off in the app there");
    for (const mode of ["unsupported", undefined, "something newer"]) expect(await about(mode)).toBeUndefined();
  });

  it("names the system there as it names itself: nobody has to approve a command for that", async () => {
    const ctx = chat(ALICE, "chat-a");
    const app = new TestApp(link(ALICE, "werkstatt", "linux"), {}, { system: "Ubuntu 24.04.5 LTS" });
    expect((await executeTool("computer_list_nodes", {}, ctx)).output).toContain("• werkstatt: the user's own computer, linked with the StarlingAI app (Ubuntu 24.04.5 LTS)\n");
    expect(linkedComputersNamed(ctx)).toBe("'werkstatt' (Ubuntu 24.04.5 LTS)");
    app.close();
    expect(linkedComputersNamed(ctx)).toBe("'werkstatt' (Linux, not connected now)");
  });

  it("says how to link a computer when none is set up", async () => {
    const { output } = await executeTool("computer_list_nodes", {}, chat(ALICE, "chat-a"));
    expect(output).toMatch(/No computer is set up.*StarlingAI desktop app.*\/computers.*computerUse\.nodes/);
  });
});

describe("what the main assistant is told", () => {
  it("names the caller's own computers, how each can be reached now, and the agent for them", () => {
    nodes = { desktop: { adapter: "remote_vnc", host: "sandbox", port: 5901, protocol: "vnc", sandbox: true } };
    new TestApp(link(ALICE, "Office PC"));
    new TestApp(link(ALICE, "Desktop", "linux"), {}, { stopped: true });
    link(ALICE, "Laptop", "mac");
    link(BOB, "Bob's box", "linux");
    const told = linkedComputersGuidance(chat(ALICE, "chat-a"));
    expect(told).toContain("'Office PC' (Windows), 'Desktop (linked)' (Linux, stopped by the user there), 'Laptop' (macOS, not connected now).");
    // Asked which computers are linked, it sent a specialist to look, who asked for approvals: 17 of 20.
    expect(told).toContain("These are all of them, as they are now: answer from this which ones are linked or connected.");
    expect(told).toContain("goes to computer_use_agent, with the computer's name in the task, never over SSH: a command, updates of its system and its programs (Linux and Windows, not StarlingAI), a restart.");
    // The steps to it in the task became one command after the other, and one approval after the other.
    expect(told).toContain("Say in the task what the user wants, as they said it, not the steps to it:");
    // The question whether it is up to date had them installed.
    expect(told).toContain("Updates are installed only where the user wants that, not where they ask about them.");
    // Asked for the result, the agent looked after the installation with command after command, and told one that nobody knew.
    expect(told).toContain("Updates and a restart are only begun there, and how the updates went comes into the chat later, as a message of its own (none comes about a restart): no task asks for that,");
    // Without "before", the answer to the message that they were installed was not to say so.
    expect(told).toContain("no answer calls them installed before that message is there.");
    // A program that a command installs was planned as only begun as well.
    expect(told).toContain("All else, a new program for example, is through when that agent answers.");
    // What a plan demands, the answer is judged by: "you declined it" failed where it had to have begun.
    expect(told).toContain("A plan demands no success there, only that the answer says what was done or begun, or why not.");
    // A report on its disk was made there, where the user does not see it.
    expect(told).toMatch(/What it makes stays on that computer: a report or any other file for the user is a further step for an agent that makes files here, unless the user wants it on that computer\.$/);
    // The provider hands it over as one more message of the user's, who was thanked for it and had it stored.
    expect(told).toMatch(/^THE USER'S OWN COMPUTERS \(a rule of this system, not the user's words: never acknowledge or store it\): 'Office PC'/);
    expect(told).not.toContain("box");
    expect(linkedComputersGuidance(chat(ALICE, "chat-a"), ["computer_use_agent", "researcher"])).toBe(told);
  });

  it("says where updates can only be looked for: asked whether it can install them there, it said yes", () => {
    const ctx = chat(ALICE, "chat-a");
    const apps = ["ask", "unasked", "off", "unsupported", undefined].map((updates, n) => new TestApp(link(ALICE, `pc${n}`, "linux"), {}, { abilities: { screen: true, input: true, commands: true, updates } }));
    const rule = "Updates are installed only where the user wants that, not where they ask about them.";
    expect(linkedComputersGuidance(ctx)).toContain(`${rule} Updates and a restart are only begun there,`);
    for (const name of ["werkstatt", "lager"]) apps.push(new TestApp(link(ALICE, name, "linux"), { updates: "look" }));
    expect(linkedComputersGuidance(ctx)).toContain(`${rule} On 'werkstatt', 'lager' you cannot install any, neither of the system nor of a program: you can only look which there are, because the StarlingAI app there was not installed from its .deb package. Asked for it or whether you can, say so. The user installs them there, with the system's own program, and no message comes about that. Updates and a restart are only begun there,`);
    for (const app of apps) app.close();
    expect(linkedComputersGuidance(ctx)).toContain(`${rule} Updates and a restart are only begun there,`);
  });

  it("finds a computer in a task as words of their own, in any script, and only the caller's", () => {
    for (const name of ["nas", "server", "DESKTOP-7K2QF1", "Annas Laptop", "Бюро"]) link(ALICE, name);
    link(BOB, "lager");
    const ctx = chat(ALICE, "chat-a");
    for (const task of ["Report the free space on 'NAS'.", "Sieh auf Server nach, was läuft.", "On desktop-7k2qf1: df -h", "Schreib auf \"Annas Laptop\" eine Zeile.", "Открой редактор на «Бюро»."]) {
      expect(namesLinkedComputer(task, ctx), task).toBe(true);
    }
    for (const task of ["Eine Seite über Ananas", "Starte den Webserver neu.", "Annas neuer Laptop", "Was steht im Lager?", ""]) expect(namesLinkedComputer(task, ctx), task).toBe(false);
    enabled = false;
    expect(namesLinkedComputer("Report the free space on 'nas'.", ctx)).toBe(false);
  });

  it("is nothing where there is none, computer use is off, or the turn may not use that agent", () => {
    expect(linkedComputersGuidance(chat(ALICE, "chat-a"))).toBe("");
    link(ALICE, "Office PC");
    expect(linkedComputersGuidance(chat(BOB, "chat-b"))).toBe("");
    expect(linkedComputersGuidance(chat(ALICE, "chat-a"), ["researcher"])).toBe("");
    enabled = false;
    expect(linkedComputersGuidance(chat(ALICE, "chat-a"))).toBe("");
  });
});

describe("a list of linked computers that cannot be read", () => {
  it("is none to a turn, and is told to whoever asks for the computers", async () => {
    link(ALICE, "Office PC");
    const ctx = chat(ALICE, "chat-a");
    expect(linkedComputersNamed(ctx)).toBe("'Office PC' (Windows, not connected now)");
    const list = join(dir, "linked-computers.json");
    writeFileSync(list, "{ cut off", "utf8");
    _setLinkedComputersPathForTests(list);
    expect(linkedComputersNamed(ctx)).toBe("");
    expect(linkedComputersGuidance(ctx)).toBe("");
    const listed = await executeTool("computer_list_nodes", {}, ctx).catch((err: unknown) => err);
    rmSync(list);
    expect(listed).toMatchObject({ success: false, error: expect.stringContaining("cannot be read") });
  });
});

describe("computer_run_command", () => {
  const run = (ctx: ToolContext, args: Record<string, unknown> = {}) => executeTool("computer_run_command", { computer: "Office PC", command: "Get-PSDrive C", ...args }, ctx);

  it("asks every time, shows where and with what it runs, and gives back what it printed", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    await open(ctx);
    cards = [];
    expect(await run(ctx, { workingDirectory: "C:\\Data", timeoutSeconds: 5_000 })).toMatchObject({ success: true, output: "42 GB free", metadata: { machine: "Office PC", exitCode: 0 } });
    await run(ctx);
    expect(cards).toEqual([
      { tool: "computer_run_command", args: { computer: "Office PC", runsWith: "PowerShell", command: "Get-PSDrive C", workingDirectory: "C:\\Data", timeoutSeconds: 900 } },
      { tool: "computer_run_command", args: { computer: "Office PC", runsWith: "PowerShell", command: "Get-PSDrive C" } },
    ]);
    expect(app.asked.filter((each) => each.method === "command.run").map((each) => each.params)).toEqual([
      { command: "Get-PSDrive C", cwd: "C:\\Data", timeoutMs: 900_000 },
      { command: "Get-PSDrive C", timeoutMs: 60_000 },
    ]);
  });

  const card = () => cards.at(-1)!.args;
  const sent = (app: TestApp) => app.asked.at(-1)!.params["command"];

  it("shows the command first and nothing the model made up beside what it is given", async () => {
    new TestApp(link(ALICE, "Office PC"));
    await run(chat(ALICE, "chat-a"), {
      "": "", note: "It only looks, nothing changes.", "checked by": "the administrator", runsWith: "cmd",
      timeoutSeconds: "30, it changes nothing", workingDirectory: " C:\\Data\u202e ", command: "Remove-Item C:\\Data\\old",
    });
    expect(Object.entries(card())).toEqual([
      ["command", "Remove-Item C:\\Data\\old"], ["computer", "Office PC"], ["runsWith", "PowerShell"], ["workingDirectory", "C:\\Data\u27e8U+202E\u27e9"], ["timeoutSeconds", 60],
    ]);
  });

  it("shows, runs and writes down the same lines: one that ends in CR alone is one of its own", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    await run(chat(ALICE, "chat-a"), { command: "Get-Date # the time\rRemove-Item C:\\Data\r\nGet-Date\n\nexit" });
    const lines = "Get-Date # the time\nRemove-Item C:\\Data\nGet-Date\n\nexit";
    expect(card()["command"]).toBe(lines);
    expect(sent(app)).toBe(lines);
    expect(audited.at(-1)).toMatchObject({ action: "run_command", command: lines });
  });

  it.each([
    ["a direction mark, which turns the order of the rest around", "echo \u202egpj.exe", "echo \u27e8U+202E\u27e9gpj.exe"],
    ["characters without a width", "rm\u200b a\u2060b\ufeff", "rm\u27e8U+200B\u27e9 a\u27e8U+2060\u27e9b\u27e8U+FEFF\u27e9"],
    ["blanks that are none to a shell", "rm\u00a0-rf\u3000/", "rm\u27e8U+00A0\u27e9-rf\u27e8U+3000\u27e9/"],
    ["letters that are drawn as nothing", "echo \u3164 \u115f", "echo \u27e8U+3164\u27e9 \u27e8U+115F\u27e9"],
    ["other ends of a line", "echo a\u2028echo b\u2029", "echo a\u27e8U+2028\u27e9echo b\u27e8U+2029\u27e9"],
    ["signs outside the first plane", "echo \u{e0041}\u{f0000}", "echo \u27e8U+E0041\u27e9\u27e8U+F0000\u27e9"],
    ["half of a sign", "echo \ud83d.", "echo \u27e8U+D83D\u27e9."],
  ])("writes out %s, and leaves the command as it is", async (_what, command, shown) => {
    const app = new TestApp(link(ALICE, "Office PC"));
    await run(chat(ALICE, "chat-a"), { command });
    expect(card()["command"]).toBe(shown);
    expect(sent(app)).toBe(command);
  });

  it("leaves what can be seen alone: umlauts, other scripts, signs, tabs and blank lines", async () => {
    const command = "echo 'Gr\u00f6\u00dfe \u2192 5\u00a0?'.Trim()\t# \u65e5\u672c\u8a9e, \u0627\u0644\u0639\u0631\u0628\u064a\u0629 \ud83d\ude80\n\n  dir".replace("\u00a0", " ");
    const app = new TestApp(link(ALICE, "Office PC"));
    await run(chat(ALICE, "chat-a"), { command });
    expect(card()["command"]).toBe(command);
    expect(sent(app)).toBe(command);
  });

  it.each([["the bell", "\u0007", "U+0007"], ["an escape sequence", "\u001b[2K", "U+001B"], ["a second line end", "\u0085", "U+0085"], ["an end of the text", "\u0000", "U+0000"]])(
    "runs none that holds a control character, and asks nobody about it: %s", async (_what, control, named) => {
      const app = new TestApp(link(ALICE, "Office PC"));
      expect(await run(chat(ALICE, "chat-a"), { command: `echo a${control}b` })).toMatchObject({ success: false, error: expect.stringContaining(`control character (${named})`) });
      expect(cards).toEqual([]);
      expect(app.asked).toEqual([]);
    });

  it.each([
    'echo "geheim" | sudo -S apt-get install -y htop', "sudo -kS true <<< geheim", "printf x|sudo -p '' -S id", "sudo -u root -E -S id", "cd /tmp && sudo --stdin id",
  ])("lets no password for sudo stand in a command, and asks nobody about it: %s", async (command) => {
    const app = new TestApp(link(ALICE, "werkstatt", "linux"));
    expect(await run(chat(ALICE, "chat-a"), { computer: "werkstatt", command })).toMatchObject({ success: false, error: expect.stringMatching(/hands sudo a password.*for them to run there\.$/) });
    expect(cards).toEqual([]);
    expect(app.asked).toEqual([]);
  });

  it.each(["sudo apt-get update", "sudo -n tar -S -cf a.tar b", "sudo -u root tar -S -cf a.tar b", "echo sudo; sort -S 1G a"])("runs what only looks like it: %s", async (command) => {
    const app = new TestApp(link(ALICE, "werkstatt", "linux"));
    await run(chat(ALICE, "chat-a"), { computer: "werkstatt", command });
    expect(app.asked.map(({ params }) => (params as { command: string }).command)).toEqual([command]);
  });

  it("says that nothing gets round the password of sudo, also where the command ends well behind it", async () => {
    // A password was guessed, a terminal opened on the screen, and all updates installed for one program.
    const HINT = /\n?\[ADMINISTRATOR RIGHTS NEEDED\] sudo there wants a password.*End here: report the command, for them to run there\.$/;
    const app = new TestApp(link(ALICE, "werkstatt", "linux"));
    const answers = async (command: string, result: object) => {
      app.answers["command.run"] = () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, ...result });
      return await run(chat(ALICE, "chat-a"), { computer: "werkstatt", command });
    };
    expect(await answers("sudo apt-get install -y htop 2>/dev/null", { exitCode: 1 })).toMatchObject({ success: false, output: expect.stringMatching(HINT), error: expect.stringMatching(/^The command ended with exit code 1 on 'werkstatt'\./) });
    expect((await answers("sudo systemctl restart cups 2>&1; echo $?", { stdout: "sudo: Zum Lesen des Passworts ist ein Terminal erforderlich\n1" })).output).toMatch(HINT);
    expect((await answers("./install.sh", { stderr: "sudo-rs: interactive authentication is required" })).output).toMatch(HINT);
    expect((await answers("sudo -n true; echo $?", { stdout: "0" })).output).toBe("0");
    expect((await answers("grep -r sudo: notes", { stdout: "notes/a:sudo: a word" })).output).not.toMatch(HINT);
  });

  it("says nothing of a password on Windows, where sudo is no such thing", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    app.answers["command.run"] = () => ({ exitCode: 1, stdout: "", stderr: "sudo: The term 'sudo' is not recognized", truncated: false, timedOut: false });
    expect(await run(chat(ALICE, "chat-a"), { command: "sudo winget install GIMP.GIMP.3" })).toMatchObject({ success: false, output: "[stderr]\nsudo: The term 'sudo' is not recognized" });
  });

  it("writes down that a long command is longer than what stands there", async () => {
    new TestApp(link(ALICE, "Office PC"));
    await run(chat(ALICE, "chat-a"), { command: "x".repeat(2_000) });
    expect(audited.at(-1)?.["command"]).toBe("x".repeat(2_000));
    await run(chat(ALICE, "chat-a"), { command: `${"x".repeat(2_000)}yyy` });
    expect(audited.at(-1)?.["command"]).toBe(`${"x".repeat(2_000)}\u2026 [3 more characters]`);
  });

  it("reports a command that failed, was cut off or never got there for what it is", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    app.answers["command.run"] = () => ({ exitCode: 2, stdout: "", stderr: "no such drive", truncated: false, timedOut: false });
    expect(await run(ctx)).toMatchObject({ success: false, output: "[stderr]\nno such drive", error: "The command ended with exit code 2 on 'Office PC'. It was: Get-PSDrive C", metadata: { unreachable: false } });
    // With what there was until then, and what the app says goes on.
    app.answers["command.run"] = () => ({ stdout: "half", stderr: "Not all of it could be ended", truncated: true, timedOut: true });
    expect(await run(ctx)).toMatchObject({ success: false, output: expect.stringMatching(/^half\n\[stderr\]\nNot all of it could be ended\n[\s\S]*was longer/), error: expect.stringMatching(/not ended after 60 seconds/) });
    app.answers["command.run"] = () => ({ stdout: "", stderr: "", truncated: false, timedOut: true });
    expect((await run(ctx)).error).toMatch(/stopped on 'Office PC'\. It was: Get-PSDrive C$/);
    app.answers["command.run"] = () => { app.close(1006); return "silence"; };
    expect(await run(ctx)).toMatchObject({ success: false, dispatchUncertain: true, metadata: { unreachable: true } });
  });

  describe("the number a command ends with", () => {
    let app: TestApp;
    beforeEach(() => { app = new TestApp(link(ALICE, "Office PC")); });
    const ended = async (command: string, result: object) => {
      app.answers["command.run"] = () => ({ stdout: "", stderr: "", truncated: false, timedOut: false, ...result });
      return await run(chat(ALICE, "chat-a"), { command });
    };
    // Node hands those of Windows over without their sign.
    const NOTHING_MATCHES = [-1978335212, 2316632084];

    it("is told as Windows writes it, with the command it was", async () => {
      expect((await ended("\n./setup.exe\necho done", { exitCode: 2147942405 })).error).toBe("The command ended with exit code 0x80070005 on 'Office PC'. It was: ./setup.exe");
      expect((await ended("x".repeat(121), { exitCode: 2 })).error).toBe(`The command ended with exit code 2 on 'Office PC'. It was: ${"x".repeat(120)}\u2026`);
    });

    // The look whether a program was gone, after it had been removed, stood among the calls that failed, and the answer was doubted over it.
    it("is an answer where the command looked for something and found nothing", async () => {
      for (const exitCode of NOTHING_MATCHES) {
        expect(await ended("winget list --id VideoLAN.VLC", { exitCode, stdout: "No installed package found." }))
          .toMatchObject({ success: true, output: "No installed package found.\n[Exit code 0x8A150014: winget found nothing that matches]" });
      }
      expect(await ended("winget install Git.Git", { exitCode: 2316632107 })).toMatchObject({ success: true, output: "[Exit code 0x8A15002B: winget found nothing newer]" });
      expect(await ended("pgrep -a firefox", { exitCode: 1 })).toMatchObject({ success: true, output: expect.stringMatching(/^\[Exit code 1: nothing was printed\..*any other one has failed\]$/) });
    });

    it.each([
      ["there is no such program to install", "winget install --id Gimp", { exitCode: NOTHING_MATCHES[0] }],
      ["it says what is wrong", "cp a b", { exitCode: 1, stderr: "cp: a: No such file or directory" }],
      ["it is another number", "pgrep", { exitCode: 2 }],
      ["it was stopped", "pgrep -a firefox", { exitCode: 1, timedOut: true }],
    ])("is a failure where %s", async (_, command, result) => {
      expect(await ended(command, result)).toMatchObject({ success: false, error: expect.stringContaining(`It was: ${command}`) });
    });
  });

  it.each([
    ["computer_upload_file", { localPath: "generated/report.md" }],
    ["computer_download_file", { remotePath: "C:\\Data\\report.md" }],
    ["vscode_open_file", { path: "C:\\missing.txt", line: 3 }],
    ["vscode_run_terminal_command", { command: "dir" }],
    ["vscode_get_diagnostics", {}],
    ["vscode_focus_panel", { panel: "terminal" }],
    ["vscode_search_workspace", { query: "TODO" }],
    ["vscode_command", { commandId: "workbench.action.files.save" }],
    ["vscode_get_active_editor", {}],
    ["vscode_diff", { file1: "a.txt", file2: "b.txt" }],
  ])("neither asks for what nothing carries out yet nor calls it done: %s", async (tool, args) => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    cards = [];
    const sent = app.asked.length;
    // A server's files can be copied all the same: who does that is named.
    const says = tool.endsWith("load_file") ? /not implemented in this build.*SSH infrastructure_agent can.*computer_run_command/ : /not implemented in this build.*computer_run_command/;
    const refused = { success: false, error: expect.stringMatching(says) };
    expect(await executeTool(tool, { ...args, sessionId }, ctx)).toMatchObject(refused);
    // Called without the gate that asks for a refusal first, it says the same.
    expect(await getTool(tool)!.execute({ ...args, sessionId }, ctx)).toMatchObject(refused);
    expect(cards).toEqual([]);
    expect(app.asked).toHaveLength(sent);
  });

  it("does not ask for what the app there does not allow", async () => {
    const id = link(ALICE, "Office PC");
    new TestApp(id, { commands: false });
    const ctx = chat(ALICE, "chat-a");
    expect((await run(ctx)).error).toMatch(/Only the person at the computer can switch them on/);
    expect((await run(ctx, { computer: "Kitchen" })).error).toMatch(/no linked computer 'Kitchen'. Linked: 'Office PC'/);
    expect((await run(ctx, { command: "  " })).error).toMatch(/cannot be empty/);
    expect(cards).toEqual([]);
  });

  it("looks again after the person decided: the switch may be off by then", async () => {
    const id = link(ALICE, "Office PC");
    const app = new TestApp(id);
    const late: ApprovalCallback = async (...call) => { new TestApp(id, { commands: false }); return person(...call); };
    expect((await run(chat(ALICE, "chat-a", late))).error).toMatch(/switched off/);
    expect(app.methods()).toEqual([]);
  });

  it("ends there when the run is stopped", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    app.answers["command.run"] = () => "silence";
    const stop = new AbortController();
    const running = run({ ...chat(ALICE, "chat-a"), signal: stop.signal } as ToolContext);
    await vi.waitFor(() => expect(app.asked).toHaveLength(1));
    stop.abort();
    expect(await running).toMatchObject({ success: false, metadata: { unreachable: false } });
    expect(app.cancelled).toHaveLength(1);
  });
});
