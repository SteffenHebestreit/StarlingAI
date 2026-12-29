/**
 * The computer tools on a computer linked with the desktop app, through executeTool: whose it is, what
 * a person is asked and how often, and what the agent is told when it cannot be used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configLoader from "../config/loader.js";

vi.mock("../agent/computer-vision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/computer-vision.js")>()),
  analyzeScreenshot: async () => ({ description: "An editor with an empty page." }),
}));

import { resetComputerAdapterRuntimeForTests } from "../agent/computer-adapters/runtime.js";
import { computerSessionManager, CONTROL_APPROVAL_IDLE_MS } from "../agent/computer-session.js";
import { linkedComputerHub } from "../agent/linked-computers/hub.js";
import { _setLinkedComputersPathForTests, issueLinkCode, listLinkedComputers, redeemLinkCode } from "../agent/linked-computers/store.js";
import type { Identity } from "../runtime/accounts.js";
import { autoApprovingCallback, executeTool, type ApprovalCallback, type ToolContext, type ToolResult } from "../tools/registry.js";
import "../tools/computer-use.js";
import { TestApp } from "./support/linked-app.js";

const baseConfig = configLoader.getConfig();
const ALICE = { userId: "alice", account: "alice-0123456789abcdef" };
const BOB = { userId: "bob", account: "bob-0123456789abcdef" };
let multiUser = true;
let nodes: Record<string, unknown> = {};
let dir = "";
/** What the person was asked, and what they answer. */
let cards: Array<{ tool: string; args: Record<string, unknown> }> = [];
let answer = true;

const person: ApprovalCallback = async (tool, args) => { cards.push({ tool, args }); return answer; };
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
  cards = [];
  answer = true;
  dir = mkdtempSync(join(tmpdir(), "linked-computer-tools-"));
  vi.spyOn(configLoader, "getConfig").mockImplementation(() => ({
    ...baseConfig,
    workspacePath: dir,
    auth: { ...baseConfig.auth, enabled: multiUser },
    computerUse: { enabled: true, adapters: {}, nodes, actionPacingMs: 0, maxConcurrentSessions: 5, sessionTimeoutMs: 1_800_000, heartbeatTimeoutMs: 45_000, recordingEnabled: false },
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
    expect(computerSessionManager.returnSubRunLeases("chat-a").map((each) => each.sessionId)).toEqual([lab.id]);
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
    expect(cards[0]?.args["allows"]).toBe("See the screen until the session ends");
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

  it("checks a click against what the last picture showed", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    const { sessionId } = await open(ctx);
    expect((await executeTool("computer_click", { x: 1_700, y: 10, sessionId }, ctx)).error).toMatch(/outside/);
    app.answers["computer.snapshot"] = () => ({ screenshotHash: "h", timestamp: 1, frameId: "f", dataUrl: "data:image/png;base64,AAAA", width: 1_920, height: 1_080 });
    await executeTool("computer_snapshot", { sessionId }, ctx);
    expect((await executeTool("computer_click", { x: 1_700, y: 10, sessionId }, ctx)).success).toBe(true);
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

  it("says how to link a computer when none is set up", async () => {
    const { output } = await executeTool("computer_list_nodes", {}, chat(ALICE, "chat-a"));
    expect(output).toMatch(/No computer is set up.*StarlingAI desktop app.*\/computers.*computerUse\.nodes/);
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
      { tool: "computer_run_command", args: { computer: "Office PC", runsWith: "PowerShell", command: "Get-PSDrive C", workingDirectory: "C:\\Data", timeoutSeconds: 5_000 } },
      { tool: "computer_run_command", args: { computer: "Office PC", runsWith: "PowerShell", command: "Get-PSDrive C" } },
    ]);
    expect(app.asked.filter((each) => each.method === "command.run").map((each) => each.params)).toEqual([
      { command: "Get-PSDrive C", cwd: "C:\\Data", timeoutMs: 900_000 },
      { command: "Get-PSDrive C", timeoutMs: 60_000 },
    ]);
  });

  it("reports a command that failed, was cut off or never got there for what it is", async () => {
    const app = new TestApp(link(ALICE, "Office PC"));
    const ctx = chat(ALICE, "chat-a");
    app.answers["command.run"] = () => ({ exitCode: 2, stdout: "", stderr: "no such drive", truncated: false, timedOut: false });
    expect(await run(ctx)).toMatchObject({ success: false, error: expect.stringMatching(/exit code 2 on 'Office PC'[\s\S]*no such drive/), metadata: { unreachable: false } });
    app.answers["command.run"] = () => ({ stdout: "half", stderr: "", truncated: true, timedOut: true });
    expect(await run(ctx)).toMatchObject({ success: false, output: expect.stringMatching(/half[\s\S]*was longer/), error: expect.stringMatching(/not ended after 60 seconds/) });
    app.answers["command.run"] = () => { app.close(1006); return "silence"; };
    expect(await run(ctx)).toMatchObject({ success: false, dispatchUncertain: true, metadata: { unreachable: true } });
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
    const late: ApprovalCallback = async () => { new TestApp(id, { commands: false }); return true; };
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
