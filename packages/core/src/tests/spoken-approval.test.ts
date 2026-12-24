import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ConsentGateOutcome } from "../guardrails/consent-check.js";
import type { ApprovalCallback, ApprovalRequest, ToolContext, ToolHandler } from "../tools/registry.js";

/**
 * Which approvals a spoken yes may give (guardrails/spoken-approval.ts), and what executeTool says of a
 * call to the person who is asked. The gateway's side is in rpc-spoken-approval.test.ts.
 */
const mail = vi.hoisted(() => {
  const state = { accounts: [{ id: "a1" }], calendars: [{ url: "https://dav.example/cal/1/", displayName: "Familie" }] as unknown, slow: false };
  const answer = (path: string) => (path === "/api/accounts" ? state.accounts : path.endsWith("/calendars") ? state.calendars : { uid: "evt-1" });
  return { state, callMailService: vi.fn(async (path: string) => (state.slow ? new Promise<never>(() => {}) : { status: 200, body: answer(path) })) };
});
vi.mock("../tools/mail-service-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/mail-service-client.js")>()), callMailService: mail.callMailService,
}));
const consent = vi.hoisted(() => ({ outcome: { kind: "proceed" } as ConsentGateOutcome }));
vi.mock("../guardrails/consent-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../guardrails/consent-check.js")>()), consentGate: async () => consent.outcome,
}));
vi.mock("../runtime/scheduled-task-runner.js", () => ({ addAndActivateScheduledTask: vi.fn(), removeScheduledTask: vi.fn(() => true) }));

import { requesterApprovalCallback } from "../approval/routed.js";
import { getConfig } from "../config/loader.js";
import { getToolTier } from "../guardrails/tool-tiers.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { spokenApprovalOf, WantedDifferently } from "../guardrails/spoken-approval.js";
import { autoApprovingCallback, executeTool, getTool } from "../tools/registry.js";

const NOW = new Date("2026-11-12T14:00:00Z"); // 15:00 in Berlin
const EVENT = { accountId: "a1", calendarUrl: "https://dav.example/cal/1", title: "Probe", start: "2026-11-13T18:00:00+01:00", end: "2026-11-13T20:00:00+01:00" };
const REMINDER = { kind: "once", label: "Probe", task: "Erinnere an die Probe.", at: "2026-11-13T09:00" };
const inBerlin = <T>(fn: () => T): T => runWithRequestContext({ userTimeZone: "Europe/Berlin" }, fn);

beforeAll(async () => {
  await import("../tools/schedule.js");
  await import("../tools/calendar.js");
  await import("../tools/http-request.js");
  await import("../tools/ask-user.js");
});
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  mail.state.calendars = [{ url: "https://dav.example/cal/1/", displayName: "Familie" }];
});
afterEach(() => { vi.useRealTimers(); });

const readOut = (tool: string, args: Record<string, unknown>) => inBerlin(() => spokenApprovalOf(getTool(tool)!, args));

describe("what may be approved by voice", () => {
  it("is a single later run, at its instant and with its whole task", async () => {
    expect(await readOut("schedule_task", REMINDER)).toEqual({ kind: "once", task: "Erinnere an die Probe.", at: "2026-11-13T08:00:00.000Z" });
    expect(await readOut("schedule_task", { ...REMINDER, at: undefined, inMinutes: 20 }))
      .toEqual({ kind: "once", task: "Erinnere an die Probe.", at: "2026-11-12T14:20:00.000Z", inMinutes: 20 });
  });

  it("is no run that repeats, none at a time in an unknown zone, and none that cannot be read", async () => {
    expect(await readOut("schedule_task", { kind: "repeat", cron: "0 8 * * *", label: "Probe", task: "Erinnere an die Probe." })).toBeUndefined();
    expect(await readOut("schedule_task", { kind: "watch", cron: "0 8 * * *", until: "es ist da", label: "Probe", task: "Sieh nach." })).toBeUndefined();
    expect(await readOut("schedule_task", { ...REMINDER, at: "irgendwann" })).toBeUndefined();
    expect(await spokenApprovalOf(getTool("schedule_task")!, REMINDER)).toBeUndefined();
  });

  it("is a calendar entry, with all that is written into it", async () => {
    expect(await readOut("calendar_create_event", EVENT)).toEqual({ kind: "event", calendar: "Familie", title: "Probe", start: EVENT.start, end: EVENT.end, allDay: false });
    expect(await readOut("calendar_create_event", { ...EVENT, location: "Halle 3", description: "Noten mitbringen", attendees: [] }))
      .toEqual({ kind: "event", calendar: "Familie", title: "Probe", start: EVENT.start, end: EVENT.end, allDay: false, location: "Halle 3", description: "Noten mitbringen" });
    // What it is anyway when nothing is said of it.
    expect(await readOut("calendar_create_event", { ...EVENT, status: "Confirmed", rrule: "" })).toMatchObject({ kind: "event" });
    expect(await readOut("calendar_create_event", { ...EVENT, start: "2026-11-13", end: "2026-11-14", allDay: true })).toMatchObject({ kind: "event", allDay: true });
  });

  it("names the calendar the entry goes into, and its account when there are several", async () => {
    mail.state.accounts = [{ id: "a1" }, { id: "verein" }];
    mail.state.calendars = [{ url: "https://dav.example/cal/1", displayName: "Privat" }, { url: "https://dav.example/cal/Team/", displayName: " Vorstand " }];
    onTestFinished(() => { mail.state.accounts = [{ id: "a1" }]; });
    expect(await readOut("calendar_create_event", { ...EVENT, accountId: "verein", calendarUrl: "https://dav.example/cal/team" })).toMatchObject({ calendar: "Vorstand", account: "verein" });
  });

  it("asks for that name once for all entries made soon after", async () => {
    const listed = () => mail.callMailService.mock.calls.filter(([path]) => path === "/api/calendar/a2/calendars").length;
    mail.state.calendars = [{ url: "https://dav.example/cal/2", displayName: "Privat" }];
    await executeTool("calendar_list_calendars", { accountId: "a2" }, { sessionId: "chat-1", workspacePath: "/workspace" });
    expect(await readOut("calendar_create_event", { ...EVENT, accountId: "a2", calendarUrl: "https://dav.example/cal/2" })).toMatchObject({ calendar: "Privat" });
    expect(listed()).toBe(1);
    // It may have been given another one since.
    vi.setSystemTime(NOW.getTime() + 11 * 60_000);
    mail.state.calendars = [{ url: "https://dav.example/cal/2", displayName: "Familie" }];
    expect(await readOut("calendar_create_event", { ...EVENT, accountId: "a2", calendarUrl: "https://dav.example/cal/2" })).toMatchObject({ calendar: "Familie" });
    expect(listed()).toBe(2);
  });

  it("is no entry in a calendar that cannot be named, or not in time", async () => {
    const entry = { ...EVENT, accountId: "a3" };
    mail.state.calendars = [{ url: "https://dav.example/cal/1", displayName: "" }];
    expect(await readOut("calendar_create_event", entry)).toBeUndefined();
    mail.state.calendars = [{ url: "https://dav.example/cal/9", displayName: "Privat" }];
    expect(await readOut("calendar_create_event", { ...entry, accountId: "a4" })).toBeUndefined();
    // Two of that name: the person could not tell which one is meant.
    mail.state.calendars = [{ url: "https://dav.example/cal/1", displayName: "Privat" }, { url: "https://dav.example/cal/2", displayName: "privat " }];
    expect(await readOut("calendar_create_event", { ...entry, accountId: "a7" })).toBeUndefined();
    mail.state.calendars = { error: "no" };
    expect(await readOut("calendar_create_event", { ...entry, accountId: "a5" })).toBeUndefined();
    // The timers too this time: faked a second time without this, only the date would be.
    vi.useRealTimers();
    vi.useFakeTimers({ now: NOW });
    mail.state.slow = true;
    onTestFinished(() => { mail.state.slow = false; });
    let told = "nothing yet";
    void readOut("calendar_create_event", { ...entry, accountId: "a6" }).then((approval) => { told = String(approval); });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(told).toBe("nothing yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(told).toBe("undefined");
  });

  it.each([
    ["invites somebody", { attendees: [{ email: "kim@example.org" }] }],
    ["repeats", { rrule: "FREQ=DAILY" }],
    ["is only pencilled in", { status: "TENTATIVE" }],
    ["holds something nobody would hear of", { alarm: "10m" }],
    ["holds a title that is no text", { title: { text: "Probe" } }],
    ["holds a place that is no text", { location: ["Halle 3"] }],
    ["has a time without its zone", { start: "2026-11-13T18:00:00" }],
    ["has a date where a time belongs", { start: "2026-11-13" }],
    ["ends before it begins", { end: "2026-11-13T17:00:00+01:00" }],
  ])("is no entry that %s", async (_what, args) => {
    expect(await readOut("calendar_create_event", { ...EVENT, ...args })).toBeUndefined();
  });

  it("is nothing else, whatever the tool says of itself, and nothing when the tool fails to say", async () => {
    const own = (name: string, spokenApproval: ToolHandler["spokenApproval"]) => ({ name, description: "", parameters: {}, execute: vi.fn(), spokenApproval }) as unknown as ToolHandler;
    const said = { kind: "once", task: "Wische die Platte.", at: "2026-11-13T08:00:00.000Z" } as const;
    for (const name of ["mail_send_draft", "shell_exec", "plugin_reminder", "schedule_remove"]) {
      expect(await spokenApprovalOf(own(name, () => said), {}), name).toBeUndefined();
    }
    expect(await spokenApprovalOf(own("schedule_task", () => said), {})).toEqual(said);
    expect(await spokenApprovalOf(own("schedule_task", () => { throw new Error("no"); }), {})).toBeUndefined();
  });
});

describe("the request the person is asked with", () => {
  /** What the callback was told of the call. */
  async function asked(tool: string, args: Record<string, unknown>, context: Partial<ToolContext> = {}): Promise<ApprovalRequest | undefined> {
    const approvalCallback = vi.fn<ApprovalCallback>(async () => false);
    await inBerlin(() => executeTool(tool, args, { sessionId: "chat-1", workspacePath: "/workspace", approvalCallback, ...context }));
    expect(approvalCallback).toHaveBeenCalledTimes(1);
    const { signal, ...request } = approvalCallback.mock.calls[0]![2]!;
    expect(signal).toBeInstanceOf(AbortSignal);
    return request;
  }

  it("says what to read out for a call a spoken yes may approve, and nothing of the kind for others", async () => {
    expect(await asked("schedule_task", REMINDER)).toEqual({ humanInLoopStep: false, spokenApproval: { kind: "once", task: "Erinnere an die Probe.", at: "2026-11-13T08:00:00.000Z" } });
    expect(await asked("calendar_create_event", EVENT)).toEqual({ humanInLoopStep: false, spokenApproval: expect.objectContaining({ kind: "event", title: "Probe" }) });
    expect(await asked("http_request", { url: "https://example.com/healthz" })).toEqual({ humanInLoopStep: false });
  });

  it("leaves a step that a scene wants approved to the screen", async () => {
    expect(await asked("schedule_task", REMINDER, { humanInLoopSteps: ["schedule_task"] })).toEqual({ humanInLoopStep: true });
  });

  it("leaves one to the screen that no message of theirs covers", async () => {
    consent.outcome = { kind: "ask_person", question: "Nobody asked for this." };
    onTestFinished(() => { consent.outcome = { kind: "proceed" }; });
    expect(await asked("schedule_task", REMINDER)).toEqual({ humanInLoopStep: true, reason: "Nobody asked for this." });
  });

  it("leaves one to the screen whose effect on others demands the approval", async () => {
    const tool = getTool("schedule_task")!, { guardrails } = getConfig(), before = guardrails.effectContracts;
    tool.effect = { domain: "messaging", reversibility: "irreversible" } as ToolHandler["effect"];
    guardrails.effectContracts = "enforce";
    onTestFinished(() => { delete tool.effect; guardrails.effectContracts = before; });
    expect(await asked("schedule_task", REMINDER)).toEqual({ humanInLoopStep: false });
  });

  it("leaves one to the screen with a policy on who may approve it", async () => {
    const tier = getToolTier("schedule_task"), told: Array<ApprovalRequest | undefined> = [];
    tier.approval = { approverRoles: ["operator"] };
    onTestFinished(() => { delete tier.approval; });
    const sender = { identity: { userId: "mira" }, role: "operator" };
    await runWithRequestContext({ userTimeZone: "Europe/Berlin", sender: () => sender }, () => executeTool("schedule_task", REMINDER, {
      sessionId: "chat-1", workspacePath: "/workspace", userId: "mira",
      approvalCallback: requesterApprovalCallback(async (_tool: string, _args: unknown, request?: ApprovalRequest) => { told.push(request); return false; }),
    }));
    // And it is asked as one whose yes counts as theirs, so nobody else may give it.
    expect(told).toEqual([{ humanInLoopStep: false, creditsSender: expect.any(Function) as unknown, signal: expect.any(AbortSignal) as unknown }]);
  });

  it("says nothing to read out to a turn that approves its own calls: nobody hears it", async () => {
    const approvalCallback = autoApprovingCallback(), told: unknown[] = [];
    const { spokenApproval } = getTool("schedule_task")!;
    getTool("schedule_task")!.spokenApproval = (args) => { told.push(args); return undefined; };
    onTestFinished(() => { getTool("schedule_task")!.spokenApproval = spokenApproval; });
    await inBerlin(() => executeTool("schedule_task", REMINDER, { sessionId: "chat-1", workspacePath: "/workspace", approvalCallback }));
    expect(told).toEqual([]);
  });

  it("tells the turn that the person is asked by one that approves its own calls when it passes this one on", async () => {
    const onPersonAsked = vi.fn(), approvalCallback = autoApprovingCallback(async () => false);
    await inBerlin(() => executeTool("schedule_task", REMINDER, { sessionId: "chat-1", workspacePath: "/workspace", approvalCallback, onPersonAsked, humanInLoopSteps: ["schedule_task"] }));
    expect(onPersonAsked).toHaveBeenCalledTimes(1);
  });

  it("tells the turn that the person is asked, and does not when it approves its own calls", async () => {
    const onPersonAsked = vi.fn();
    await asked("schedule_task", REMINDER, { onPersonAsked });
    expect(onPersonAsked).toHaveBeenCalledTimes(1);
    await inBerlin(() => executeTool("schedule_task", REMINDER, { sessionId: "chat-1", workspacePath: "/workspace", approvalCallback: autoApprovingCallback(), onPersonAsked }));
    expect(onPersonAsked).toHaveBeenCalledTimes(1);
    // A question of the turn's is asked of them just the same.
    await executeTool("ask_user", { question: "Welche Probe?" }, { sessionId: "chat-1", workspacePath: "/workspace", inputCallback: async () => "Die am Freitag", onPersonAsked });
    expect(onPersonAsked).toHaveBeenCalledTimes(2);
  });
});

describe("a refusal", () => {
  const refusedWith = async (error: Error) => (await inBerlin(() => executeTool("schedule_task", REMINDER, {
    sessionId: "chat-1", workspacePath: "/workspace", approvalCallback: () => Promise.reject(error),
  }))).error;

  it("that says how it is to be instead sends the model to those words", async () => {
    const error = await refusedWith(new WantedDifferently());
    // Those who read a denial out of it would take the tool away or offer help (sub-agent.ts, interventions.ts).
    expect(error).not.toMatch(/approval|denied/i);
    expect(error).toContain("What is to be different they have said in a message that follows this result");
    expect(error).not.toContain("Do not ask for it again");
  });

  it.each([
    ["a workflow's turn", "workflow:chat-1:morning:0b7c"],
    ["a specialist in a workflow", "sub:workflow:chat-1:morning:0b7c:calendar_agent:17"],
  ])("of %s says that its caller has those words: they go to the chat", async (_what, sessionId) => {
    const refused = (id: string) => inBerlin(() => executeTool("schedule_task", REMINDER, {
      sessionId: id, workspacePath: "/workspace", approvalCallback: () => Promise.reject(new WantedDifferently()),
    }));
    expect((await refused(sessionId)).error).toContain("whoever gave you this task has their words");
    // A specialist of the chat's own turn reads them itself.
    expect((await refused("sub:chat-1:calendar_agent:17")).error).toContain("in a message that follows this result");
  });

  it("of a piece of a fan-out sends it to its caller, who has those words", async () => {
    const { error } = await inBerlin(() => executeTool("schedule_task", REMINDER, {
      sessionId: "chat-1", workspacePath: "/workspace", approvalCallback: () => Promise.reject(new WantedDifferently()), _steeringCheckpointOwned: true,
    }));
    expect(error).toContain("whoever gave you this task has their words");
    expect(error).not.toContain("in a message that follows this result");
  });

  it("that says no more than no ends it", async () => {
    expect(await refusedWith(new Error("Tool approval explicitly denied by user"))).toContain("Do not ask for it again in this turn");
  });
});
