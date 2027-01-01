/**
 * Who hears of which installation on a linked computer (agent/linked-computers/updates.ts). The computer knows of its last one
 * only, several chats can wait, and one of them can be busy for long: each is told of its own, and once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configLoader from "../config/loader.js";

const audited = vi.hoisted((): Array<Record<string, unknown>> => []);
vi.mock("../audit/logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../audit/logger.js")>();
  return { ...original, logAudit: (...entry: Parameters<typeof original.logAudit>) => { if (entry[0] === "computer_action") audited.push({ ...entry[1], chat: entry[2]?.sessionId }); } };
});
// Whether their words ask for it is another test's matter (consent-check.test.ts).
vi.mock("../guardrails/consent-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../guardrails/consent-check.js")>()), consentGate: async () => ({ kind: "proceed" as const }),
}));

import { linkedComputerHub } from "../agent/linked-computers/hub.js";
import type { SystemUpdates, UpdateRun } from "../agent/linked-computers/protocol.js";
import { _setLinkedComputersPathForTests, getLinkedComputer, issueLinkCode, keepAwaited, listLinkedComputers, redeemLinkCode } from "../agent/linked-computers/store.js";
import { tellOfUpdates } from "../agent/linked-computers/updates.js";
import type { PostResult, PostSource } from "../runtime/follow-up.js";
import { listRecentNotifications, resetNotificationsForTests } from "../runtime/notifications.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { executeTool, type ToolContext, type ToolResult } from "../tools/registry.js";
import "../tools/computer-updates.js";
import { TestApp } from "./support/linked-app.js";

const baseConfig = configLoader.getConfig();
const ALICE = { userId: "alice", account: "alice-0123456789abcdef" };
const FOUND: SystemUpdates = {
  plan: "plan-1", packages: [{ name: "vim", from: "2:9.1", to: "2:9.2", security: false }, { name: "openssl", from: "3.0.13-4", to: "3.0.13-5", security: true }],
  keptBack: [], unfinished: false, tooSmall: null, restart: { needed: false, for: [] }, snapshot: null,
};
const [NOON, LATER] = ["2026-12-31T12:00:00Z", "2026-12-31T12:20:00Z"];
const INSTALLED = "The updates on 'werkstatt' are installed: 2 packages, 1 of them for security.";
const FAILED = "None of the 2 updates on 'werkstatt' could be installed: vim, openssl.";

/** A computer with Ubuntu as its app shows it: a question for the password is open until somebody there answers it, and the last installation is known. */
class Computer {
  last: UpdateRun | undefined = { state: "done", plan: "plan-0", startedAt: "2026-12-01T10:00:00Z", endedAt: "2026-12-01T10:04:00Z", total: 4 };
  /** The questions for the password, by what was asked for. */
  readonly questions: string[] = [];
  readonly id: string;
  app!: TestApp;
  constructor() {
    const linked = redeemLinkCode({ code: (issueLinkCode(ALICE) as { code: string }).code, name: "werkstatt", platform: "linux" });
    if ("error" in linked) throw new Error(linked.error);
    this.id = linked.computer.id;
    this.connect();
  }
  connect(App = TestApp): void {
    this.app = new App(this.id, { updates: "ask" });
    this.app.answers = {
      "updates.check": () => (this.last?.state === "running" ? { last: this.last } : { found: FOUND, last: this.last }),
      "updates.install": () => { this.questions.push(this.app.ids.at(-1)!); return "silence"; },
      "updates.state": () => ({ last: this.last }),
    };
  }
  runs(startedAt: string): void { this.last = { state: "running", plan: FOUND.plan, startedAt, total: 2, percent: 1 }; }
  /** The password is typed in, and it begins. */
  begins(startedAt: string): void {
    this.runs(startedAt);
    this.app.say({ type: "response", id: this.questions.at(-1), ok: true, result: { started: true, total: 2, startedAt } });
  }
  closes(): void { this.app.say({ type: "response", id: this.questions.at(-1), ok: true, result: { started: false, password: "closed" } }); }
  ends(state: "done" | "failed"): void {
    this.last = { ...this.last!, state, endedAt: "2026-12-31T12:30:00Z", packages: FOUND.packages, failed: state === "done" ? [] : FOUND.packages.map(({ name }) => name) };
  }
}

let dir = "", cards: Array<() => void> = [], posts: string[] = [];
/** A chat asks for the updates. Its card waits for a yes. */
async function asks(chat: string, signal?: AbortSignal): Promise<{ yes: () => void; result: Promise<ToolResult> }> {
  const before = cards.length;
  const ctx = {
    sessionId: chat, workspacePath: dir, userId: ALICE.userId, identity: ALICE, ...(signal ? { signal } : {}),
    approvalCallback: (_tool, _args, request) => new Promise((resolve) => { cards.push(() => { request?.creditsSender?.("operator"); resolve(true); }); }),
  } as ToolContext;
  const result = runWithRequestContext({ sender: () => ({ identity: ALICE, role: "operator" }), userMessageLanguage: "English" }, () => executeTool("computer_updates_install", { computer: "werkstatt", what: ["everything"] }, ctx));
  await vi.waitFor(() => expect(cards).toHaveLength(before + 1));
  return { yes: cards[before]!, result };
}
/** The person says yes to it, and the computer asks for the password. */
async function opened(computer: Computer, yes: () => void): Promise<void> {
  const before = computer.questions.length;
  yes();
  await vi.waitFor(() => expect(computer.questions).toHaveLength(before + 1));
}
/** Chats take what they are told, except for those that are `busy`: what comes of that is up to the test. */
const into = (busy: (chat: string) => Promise<PostResult | undefined> | undefined = () => undefined) => async ({ sessionId }: PostSource, content: string): Promise<PostResult> => {
  const waited = await busy(sessionId!);
  if (waited !== undefined) return waited;
  posts.push(`${sessionId}: ${content.split("\n")[0]}`);
  return "posted";
};
const waits = (id: string) => (getLinkedComputer(id)?.awaitedUpdates ?? []).map(({ sessionId }) => sessionId);
const ended = () => audited.filter(({ action }) => action === "updates_ended").map(({ chat, state }) => `${chat}: ${state}`);
const notices = () => listRecentNotifications().map(({ sessionId }) => sessionId);

beforeEach(() => {
  cards = [];
  posts = [];
  audited.length = 0;
  dir = mkdtempSync(join(tmpdir(), "linked-computer-updates-"));
  vi.spyOn(configLoader, "getConfig").mockImplementation(() => ({ ...baseConfig, workspacePath: dir, auth: { ...baseConfig.auth, enabled: true } }) as ReturnType<typeof configLoader.getConfig>);
  _setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
});
afterEach(() => {
  for (const computer of listLinkedComputers()) linkedComputerHub.unlink(computer.id);
  _setLinkedComputersPathForTests(null);
  resetNotificationsForTests();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("updates that two chats want on one computer", () => {
  it("are not asked for there a second time while the first go on", async () => {
    const computer = new Computer();
    const [a, b] = [await asks("chat-a"), await asks("chat-b")];
    await opened(computer, a.yes);
    computer.begins(NOON);
    expect((await a.result).success).toBe(true);
    b.yes();
    expect(await b.result).toMatchObject({ success: false, error: expect.stringMatching(/^Updates are being installed on 'werkstatt' now, 1 % done\..*into the chat they were asked for in/) });
    expect(computer.questions).toHaveLength(1);
    computer.ends("done");
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-a: ${INSTALLED}`]);
    expect(waits(computer.id)).toEqual([]);
  });

  it("are told to the first also while the second is asked for the password there, and then to the second", async () => {
    const computer = new Computer();
    const [a, b] = [await asks("chat-a"), await asks("chat-b")];
    await opened(computer, a.yes);
    computer.begins(NOON);
    await a.result;
    computer.ends("failed");
    await opened(computer, b.yes);
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-a: ${FAILED}`]);
    computer.begins(LATER);
    expect((await b.result).success).toBe(true);
    await tellOfUpdates(computer.id, into());
    computer.ends("done");
    await tellOfUpdates(computer.id, into());
    expect(posts.slice(1)).toEqual([`chat-b: ${INSTALLED}`]);
    expect(ended()).toEqual(["chat-a: failed", "chat-b: done"]);
  });

  // The list is the same one: what the first came to looks like what the second has begun.
  it.each(["stopped", "cut off"])("are not told to the second when its own never began: %s", async (how) => {
    const computer = new Computer(), run = new AbortController();
    const [a, b] = [await asks("chat-a"), await asks("chat-b", run.signal)];
    await opened(computer, a.yes);
    computer.begins(NOON);
    await a.result;
    computer.ends("failed");
    await tellOfUpdates(computer.id, into());
    await opened(computer, b.yes);
    if (how === "stopped") run.abort();
    else computer.app.close(1006);
    expect((await b.result).success).toBe(false);
    if (how !== "stopped") computer.connect();
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-a: ${FAILED}`]);
    expect(waits(computer.id)).toEqual([]);
  });

  it("are told to the second when they began in the moment in which the connection ended", async () => {
    const computer = new Computer();
    const [a, b] = [await asks("chat-a"), await asks("chat-b")];
    await opened(computer, a.yes);
    computer.begins(NOON);
    await a.result;
    computer.ends("failed");
    await tellOfUpdates(computer.id, into());
    await opened(computer, b.yes);
    computer.runs(LATER);
    computer.app.close(1006);
    expect(await b.result).toMatchObject({ success: false, metadata: { unreachable: true } });
    computer.connect();
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-a: ${FAILED}`]);
    computer.ends("done");
    await tellOfUpdates(computer.id, into());
    expect(posts.slice(1)).toEqual([`chat-b: ${INSTALLED}`]);
  });

  it("are not taken for the first's, of which nobody knows whether they began, when the computer speaks before its answer", async () => {
    const computer = new Computer(), run = new AbortController();
    const [a, b] = [await asks("chat-a", run.signal), await asks("chat-b")];
    await opened(computer, a.yes);
    run.abort();
    expect((await a.result).success).toBe(false);
    await opened(computer, b.yes);
    computer.runs(LATER);
    await tellOfUpdates(computer.id, into());
    expect(waits(computer.id)).toEqual(["chat-a", "chat-b"]);
    computer.begins(LATER);
    expect((await b.result).success).toBe(true);
    computer.ends("done");
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-b: ${INSTALLED}`]);
    expect(waits(computer.id)).toEqual([]);
  });

  it("are told to each, when the first is busy for so long that the second are through before", async () => {
    const computer = new Computer();
    const a = await asks("chat-a");
    await opened(computer, a.yes);
    computer.begins(NOON);
    await a.result;
    computer.ends("failed");
    let free = () => {}, busy = true;
    const halfAnHour = new Promise<void>((resolve) => { free = resolve; });
    const post = into((chat) => (chat === "chat-a" && busy ? halfAnHour.then(() => "busy" as const) : undefined));
    const first = tellOfUpdates(computer.id, post);
    const b = await asks("chat-b");
    await opened(computer, b.yes);
    computer.begins(LATER);
    await b.result;
    computer.ends("done");
    await tellOfUpdates(computer.id, post);
    expect(posts).toEqual([`chat-b: ${INSTALLED}`]);
    free();
    busy = false;
    await first;
    expect(posts.slice(1)).toEqual([`chat-a: ${FAILED}`]);
    expect(waits(computer.id)).toEqual([]);
  });
});

describe("what one installation came to", () => {
  /** It is over, and its chat has been busy for half an hour and is so still, until the test sets it `free`. */
  async function overAndBusy() {
    const computer = new Computer();
    const { yes, result } = await asks("chat-a");
    await opened(computer, yes);
    computer.begins(NOON);
    await result;
    computer.ends("done");
    let free = () => {}, asked = 0;
    const freed = new Promise<undefined>((resolve) => { free = () => resolve(undefined); });
    const telling = tellOfUpdates(computer.id, into(() => (asked++ === 0 ? Promise.resolve("busy") : freed)));
    await vi.waitFor(() => expect(asked).toBe(2));
    return { computer, telling, free };
  }

  it("is told once, with one notice and one entry in the log, also when the computer is back in the meantime", async () => {
    const { computer, telling, free } = await overAndBusy();
    computer.app.close(1006);
    computer.connect();
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([]);
    free();
    await telling;
    expect(posts).toEqual([`chat-a: ${INSTALLED}`]);
    expect([ended(), notices()]).toEqual([["chat-a: done"], ["chat-a"]]);
    expect(waits(computer.id)).toEqual([]);
  });

  it("outlives a restart of the gateway, with whether its owner has the notice", async () => {
    const { computer } = await overAndBusy();
    expect(notices()).toEqual(["chat-a"]);
    vi.resetModules();
    vi.spyOn(await import("../config/loader.js"), "getConfig").mockImplementation(configLoader.getConfig);
    const [store, updates, { TestApp: App }, { listRecentNotifications: noticesSince }] = [
      await import("../agent/linked-computers/store.js"), await import("../agent/linked-computers/updates.js"), await import("./support/linked-app.js"), await import("../runtime/notifications.js"),
    ];
    store._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
    computer.connect(App as typeof TestApp);
    await updates.tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-a: ${INSTALLED}`]);
    expect([ended(), noticesSince()]).toEqual([["chat-a: done"], []]);
    expect(store.getLinkedComputer(computer.id)?.awaitedUpdates).toEqual([]);
  });

  it("is told to one chat while another one is busy, also when both were kept over a restart", async () => {
    const computer = new Computer();
    const over = { plan: FOUND.plan, german: false, outcome: { content: INSTALLED, failed: false } };
    keepAwaited(computer.id, [{ ...over, id: "w-1", sessionId: "chat-a", startedAt: NOON }, { ...over, id: "w-2", sessionId: "chat-b", startedAt: LATER }]);
    let free = () => {};
    const freed = new Promise<undefined>((resolve) => { free = () => resolve(undefined); });
    const telling = tellOfUpdates(computer.id, into((chat) => (chat === "chat-a" ? freed : undefined)));
    await vi.waitFor(() => expect(posts).toEqual([`chat-b: ${INSTALLED}`]));
    free();
    await telling;
    expect(posts.slice(1)).toEqual([`chat-a: ${INSTALLED}`]);
  });

  it("is waited for as long as the computer does not name it, and given up once it names a later one", async () => {
    const computer = new Computer();
    const { yes, result } = await asks("chat-a");
    await opened(computer, yes);
    const before = computer.last;
    computer.begins(NOON);
    await result;
    for (const last of [before, undefined]) {
      computer.last = last;
      await tellOfUpdates(computer.id, into());
      expect(waits(computer.id)).toEqual(["chat-a"]);
    }
    computer.runs(LATER);
    await tellOfUpdates(computer.id, into());
    expect(waits(computer.id)).toEqual([]);
    expect(posts).toEqual([]);
  });
});

describe("where nothing can be written down", () => {
  /** As on a full disk. */
  const full = () => { const there = join(dir, `linked-computers.json.${process.pid}.tmp`); mkdirSync(there); return () => rmSync(there, { recursive: true }); };

  it("updates are installed and told all the same, and the next ones too", async () => {
    const computer = new Computer();
    const a = await asks("chat-a");
    const roomAgain = full();
    await opened(computer, a.yes);
    computer.begins(NOON);
    expect((await a.result).output).toMatch(/^Begun, not finished/);
    roomAgain();
    computer.ends("done");
    await tellOfUpdates(computer.id, into());
    expect(posts).toEqual([`chat-a: ${INSTALLED}`]);
    const b = await asks("chat-b");
    await opened(computer, b.yes);
    computer.closes();
    expect((await b.result).error).toMatch(/closed the dialog/);
    expect(waits(computer.id)).toEqual([]);
  });
});
