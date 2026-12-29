import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useGatewayStore } from "./gateway";
import { useNotificationStore } from "./notifications";

/**
 * What a turn waits for from the person, on the page (composables/turnPrompts.ts). In session
 * 2cb4f4db the page reloaded two seconds after the message was sent; the approval the run asked for a
 * minute later never showed, and it ran out after five minutes.
 */

type Data = Record<string, unknown>;
type Sent = { id: string; method: string; params?: Data };

const CHAT = "sess-invented-0001";
const OTHER_CHAT = "sess-invented-0002";
const TURN = "turn-invented-1";
const FIVE_MINUTES = 300_000;

/** What the gateway holds: its clock against the page's, what waits, and the turn that runs in the chat. */
let gatewayAhead = 0;
let waiting: Array<{ type: string; data: Data }> = [];
let running: string | null = null;
let answerWith: Data = { ok: true };
/** What it says to a message. */
let sendReply: Data = { accepted: true };
/** Why it does not take an answer from this account, when it does not. */
let refusal: string | null = null;
/** The chat was deleted from another page. */
let chatGone = false;
/** The gateway put the chat away itself, as after a turn that ran out of time. */
let parked = false;
/** The network is there. */
let online = true;
/** What the turn that runs has done so far, in the transcript. */
let done: Data[] = [];
/** How long a transcript takes over a slow line, in ms; what the gateway sends after it waits for it. */
let transcriptTakes = 0;
/** It says of a turn that has ended that none runs. */
let tellsOfTurn = false;
/** An older gateway keeps no list of what waits. */
let keepsList = true;
/** What happens there right after it greeted a connection. */
let afterGreeting = (): void => undefined;
let sockets: FakeSocket[] = [];

const gatewayNow = () => Date.now() + gatewayAhead;

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: Sent[] = [];
  /** The network is gone and nobody has said so: nothing gets through, and nothing comes back. */
  dead = false;
  busyUntil = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: URL | string) {
    sockets.push(this);
    queueMicrotask(() => {
      if (!online) {
        this.drop();
        return;
      }
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
      this.push("hello-ok", { sessions: [session(CHAT), session(OTHER_CHAT)], ...(keepsList ? { openPrompts: waiting.filter(({ data }) => data["askedOf"] === undefined) } : {}), serverNow: gatewayNow() });
      afterGreeting();
    });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as Sent;
    this.sent.push(frame);
    const refused = refusal !== null && frame.method.endsWith(".respond") ? refusal : chatGone && (frame.method === "session.get" || frame.method === "chat.send") ? "Session not found" : null;
    const reply = () => (refused !== null ? { ok: false, error: refused } : { ok: true, payload: replyTo(frame) });
    const arrives = () => { this.onmessage?.({ data: JSON.stringify({ type: "rpc.response", id: frame.id, ...reply() }) }); };
    if (this.dead) return;
    if (transcriptTakes === 0) {
      queueMicrotask(arrives);
      return;
    }
    this.busyUntil = Math.max(this.busyUntil, Date.now()) + (frame.method === "session.get" ? transcriptTakes : 50);
    setTimeout(() => { if (this.readyState === FakeSocket.OPEN) arrives(); }, this.busyUntil - Date.now());
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
  }
  /** The network goes. */
  drop(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: 1006 });
  }
  push(type: string, data: Data): void {
    this.onmessage?.({ data: JSON.stringify({ type, data }) });
  }
}

const session = (id: string) => ({
  id, channel: "webchat", createdAt: "", updatedAt: "", turns: 1, messageCount: 1,
  ...(parked && id === CHAT ? { archivedAt: new Date(0).toISOString(), resumable: true } : {}),
});

function replyTo(frame: Sent): unknown {
  if (frame.method === "session.get") {
    const sessionId = String(frame.params?.["sessionId"]);
    return {
      session: session(sessionId),
      transcript: [{ id: `ask-${sessionId}`, role: "user", content: "Schick dem Chor die Einladung.", timestamp: new Date(0).toISOString() }, ...(sessionId === CHAT ? done : [])],
      totalMessages: 1,
      openUserInputs: waiting.filter(({ type, data }) => type === "agent.user_input_pending" && data["sessionId"] === sessionId).map(({ data }) => ({ ...data, payload: {} })),
      ...(running && sessionId === CHAT ? { activeTurn: true, activeTurnRequestId: running, activeTurnStartedAt: gatewayNow() } : tellsOfTurn ? { activeTurn: false } : {}),
      ...(keepsList ? { openPrompts: waiting.filter(({ data }) => data["sessionId"] === sessionId) } : {}),
      serverNow: gatewayNow(),
    };
  }
  if (frame.method.endsWith(".respond")) {
    if (answerWith["ok"] === true) over(frame.params?.["approvalId"] ?? frame.params?.["inputId"]);
    return answerWith;
  }
  if (frame.method === "chat.send") return sendReply;
  if (frame.method === "gateway.status" && tellsOfTurn) return { activeTurn: running !== null };
  return {};
}

const idOf = ({ data }: { data: Data }): unknown => data["approvalId"] ?? data["inputId"];
/** It waits no longer. */
const over = (id: unknown): void => { waiting = waiting.filter((asked) => idOf(asked) !== id); };

const approval = (approvalId: string, more: Data = {}): { type: string; data: Data } => ({
  type: "agent.approval_needed",
  data: {
    requestId: TURN, sessionId: CHAT, approvalId, toolName: "mail_send_draft", args: { to: "chor" },
    timeoutMs: FIVE_MINUTES, expiresAt: new Date(gatewayNow() + FIVE_MINUTES).toISOString(), ...more,
  },
});
const question = (inputId: string, more: Data = {}): { type: string; data: Data } => ({
  type: "agent.input_needed",
  data: {
    requestId: TURN, sessionId: CHAT, inputId, question: "Welcher Raum?", choices: ["Saal", "Foyer"],
    timeoutMs: FIVE_MINUTES, expiresAt: new Date(gatewayNow() + FIVE_MINUTES).toISOString(), ...more,
  },
});

/** That a card with settings waits; the card itself goes to the pages of its chat. */
const settings = (inputId: string, more: Data = {}): { type: string; data: Data } => ({
  type: "agent.user_input_pending",
  data: {
    requestId: TURN, sessionId: CHAT, inputId, kind: "image_settings", title: "Poster",
    timeoutMs: FIVE_MINUTES, expiresAt: new Date(gatewayNow() + FIVE_MINUTES).toISOString(), ...more,
  },
});
const cardOf = ({ data }: { data: Data }): { type: string; data: Data } => ({ type: "agent.user_input_needed", data: { ...data, payload: {} } });

const elsewhere = (approvalId: string, more: Data = {}): { type: string; data: Data } => ({
  type: "agent.approval_pending",
  data: {
    requestId: TURN, sessionId: CHAT, approvalId, toolName: "records_export", approverRoles: ["admin"], distinctApprover: true,
    timeoutMs: FIVE_MINUTES, expiresAt: new Date(gatewayNow() + FIVE_MINUTES).toISOString(), ...more,
  },
});

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  gatewayAhead = 0;
  waiting = [];
  running = null;
  answerWith = { ok: true };
  sendReply = { accepted: true };
  refusal = null;
  chatGone = false;
  parked = false;
  online = true;
  done = [];
  transcriptTakes = 0;
  tellsOfTurn = false;
  keepsList = true;
  afterGreeting = () => undefined;
  sockets = [];
  vi.stubGlobal("navigator", { language: "en" });
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
});

afterEach(() => {
  useGatewayStore().disconnect();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A page that opens, or was reloaded: with a chat on screen, or on another page of the dashboard. */
async function openPage(chat = CHAT, { chatOnScreen = true } = {}) {
  const gateway = useGatewayStore();
  gateway.token = "t0k";
  gateway.wsUrl = "ws://gw.invalid/ws";
  gateway.currentSessionId = chat;
  gateway.chatOnScreen = chatOnScreen;
  gateway.connect();
  await settle();
  const notifications = useNotificationStore();
  const notices = () => notifications.items.map(({ id, title, message, sessionId, targetPath, sticky, level }) => ({ id, title, message, sessionId, targetPath, sticky: sticky === true, level }));
  const event = async ({ type, data }: { type: string; data: Data }) => { sockets.at(-1)!.push(type, data); await settle(); };
  return {
    gateway, notices, event,
    /** The gateway asks, and tells the page. */
    asks: async (prompt: { type: string; data: Data }) => { waiting = [...waiting, prompt]; await event(prompt); },
    /** It waits no longer, and the page is told. */
    ends: async (id: string, outcome = "approved") => {
      const asked = waiting.find((one) => idOf(one) === id)!;
      over(id);
      const { requestId, sessionId, approvalId, inputId } = asked.data;
      const type = asked.type === "agent.user_input_pending" ? "agent.user_input_resolved" : inputId ? "agent.input_resolved" : "agent.approval_resolved";
      await event({ type, data: { requestId, sessionId, ...(inputId ? { inputId } : { approvalId }), outcome } });
    },
    /** What the chat says went wrong. */
    failures: () => gateway.messages.map(({ content }) => content).filter((content) => /connection/i.test(content)),
    noticeIds: () => notices().map(({ id }) => id),
    status: () => gateway.messages.find((message) => message.id === "streaming")?.statusText,
    answers: () => sockets.flatMap((socket) => socket.sent).filter((frame) => frame.method.endsWith(".respond")).map((frame) => frame.params),
  };
}
type Page = Awaited<ReturnType<typeof openPage>>;

/** A page whose own message started the turn. */
async function ownTurn() {
  const opened = await openPage();
  const sending = opened.gateway.sendMessage("Schick dem Chor die Einladung.");
  await settle();
  await sending;
  const requestId = String(sockets.at(-1)!.sent.find((frame) => frame.method === "chat.send")!.params!["requestId"]);
  running = requestId;
  await opened.event({ type: "status", data: { status: "accepted", requestId } });
  return { ...opened, requestId };
}

describe("an approval and the page that reloads", () => {
  it("stands on the reloaded page when it was asked before, and is answered there", async () => {
    running = TURN;
    waiting = [approval("a1", { reason: "Nobody asked for this mail." })];
    const { gateway, answers } = await openPage();
    expect(gateway.pendingApproval).toMatchObject({ approvalId: "a1", toolName: "mail_send_draft", args: { to: "chor" }, reason: "Nobody asked for this mail." });
    expect(await gateway.respondApproval("a1", true)).toBe(true);
    expect(answers()).toEqual([{ approvalId: "a1", approved: true }]);
    expect(gateway.pendingApproval).toBeNull();
  });

  it("comes up there when it is asked later, also for a turn the page does not know", async () => {
    running = TURN;
    const { gateway, asks, notices } = await openPage();
    await asks(approval("a1"));
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
    expect(notices()).toEqual([{
      id: "prompt:a1", title: "Approval Required", message: "The agent is waiting for your approval to run mail_send_draft.",
      sessionId: CHAT, targetPath: "/", sticky: true, level: "warn",
    }]);
    await asks(approval("a2", { requestId: "turn-of-another-tab" }));
    expect(gateway.pendingApprovals.map((open) => open.approvalId)).toEqual(["a1", "a2"]);
  });

  it("and so does a question of the agent's", async () => {
    waiting = [question("q1")];
    const { gateway, asks, ends, notices, answers } = await openPage();
    expect(gateway.pendingInputRequest).toMatchObject({ inputId: "q1", question: "Welcher Raum?", choices: ["Saal", "Foyer"] });
    expect(await gateway.respondInput("q1", "Saal")).toBe(true);
    expect(answers()).toEqual([{ inputId: "q1", answer: "Saal" }]);
    expect(gateway.pendingInputRequest).toBeNull();

    await asks(question("q2"));
    // Its card is in front of them: a word in the corner, and no more.
    expect(notices()).toEqual([expect.objectContaining({ id: "prompt:q2", message: "The agent is waiting for your answer before it goes on.", sticky: false, level: "info" })]);
    await ends("q2", "answered");
    expect(gateway.pendingInputRequest).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("stays through a lost connection, and goes if it ended meanwhile", async () => {
    running = TURN;
    waiting = [approval("a1"), approval("a2")];
    const { gateway } = await openPage();
    const shown = gateway.pendingApproval;
    sockets.at(-1)!.drop();
    await settle();
    expect(gateway.connected).toBe(false);
    expect(gateway.pendingApprovals).toHaveLength(2);
    waiting = [approval("a1")];
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(gateway.pendingApprovals).toHaveLength(1);
    // The same card, not a new one in its place.
    expect(gateway.pendingApproval).toBe(shown);
  });

  it("counts its time by the page's own clock, however far apart the two are, and goes by it while the gateway cannot say that it is over", async () => {
    for (const ahead of [-600_000, 600_000]) {
      setActivePinia(createPinia());
      gatewayAhead = ahead;
      waiting = [approval("a1")];
      await vi.advanceTimersByTimeAsync(60_000);
      const { gateway, asks } = await openPage();
      expect(gateway.pendingApproval!.deadline! - Date.now(), String(ahead)).toBeCloseTo(240_000, -2);
      await asks(approval("a2"));
      expect(gateway.pendingApprovals[1]!.deadline! - Date.now()).toBe(FIVE_MINUTES);
      await vi.advanceTimersByTimeAsync(235_000);
      online = false;
      sockets.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(7_000);
      expect(gateway.pendingApprovals.map((open) => open.approvalId)).toEqual(["a1", "a2"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(gateway.pendingApprovals.map((open) => open.approvalId)).toEqual(["a2"]);
      gateway.disconnect();
      sockets = [];
      online = true;
    }
  });

  it("stays as long as the gateway waits for it, whatever the page's clock says", async () => {
    running = TURN;
    const { gateway, asks, event, ends } = await openPage();
    await asks(approval("a1"));
    await asks(question("q1"));
    await asks(settings("s1"));
    await event(cardOf(settings("s1")));
    const open = () => [gateway.pendingApproval?.approvalId, gateway.pendingInputRequest?.inputId, ...gateway.sessionUserInputs.map(({ inputId }) => inputId)];
    expect(open()).toEqual(["a1", "q1", "s1"]);
    // The laptop slept for an hour. Its clock ran on, and the gateway's timers did not.
    vi.setSystemTime(Date.now() + 3_600_000);
    gateway.chatOnScreen = false;
    await settle();
    gateway.chatOnScreen = true;
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES + 10_000);
    expect(open()).toEqual(["a1", "q1", "s1"]);
    // Read again, the chat lists them still.
    await gateway.switchSession(OTHER_CHAT);
    await gateway.switchSession(CHAT);
    await settle();
    expect(open()).toEqual(["a1", "q1", "s1"]);
    for (const id of ["a1", "q1"]) await ends(id, "timeout");
    await ends("s1", "auto");
    expect(open()).toEqual([undefined, undefined]);
  });
});

describe("two approvals at once", () => {
  it("are both asked, the first one first", async () => {
    const { gateway, asks, noticeIds } = await openPage();
    await asks(approval("a1"));
    await asks(approval("a2", { toolName: "schedule_task" }));
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
    expect(gateway.pendingApprovals).toHaveLength(2);
    await gateway.respondApproval("a1", true);
    await settle();
    expect(gateway.pendingApproval).toMatchObject({ approvalId: "a2", toolName: "schedule_task" });
    expect(noticeIds()).toEqual(["prompt:a2"]);
  });

  it("end each on its own, by an answer from another page as well", async () => {
    const { gateway, asks, ends } = await openPage();
    await asks(approval("a1"));
    await asks(approval("a2"));
    await ends("a2");
    expect(gateway.pendingApprovals.map((open) => open.approvalId)).toEqual(["a1"]);
  });
});

describe("an approval of a chat that is not on screen", () => {
  it("is said in the corner, and stands on its card once that chat is opened", async () => {
    const { gateway, asks, ends, notices } = await openPage(OTHER_CHAT);
    await asks(approval("a1"));
    expect(gateway.pendingApproval).toBeNull();
    const fromAnotherChat = {
      id: "prompt:a1", title: "Approval Required", message: "Another chat is waiting for your approval to run mail_send_draft.",
      sessionId: CHAT, targetPath: "/", sticky: true, level: "warn",
    };
    expect(notices()).toEqual([fromAnotherChat]);

    await gateway.switchSession(CHAT);
    await settle();
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
    expect(notices()).toEqual([]);
    // Left open: it is called for again from the next chat.
    await gateway.switchSession(OTHER_CHAT);
    await settle();
    expect(gateway.pendingApproval).toBeNull();
    expect(notices()).toEqual([fromAnotherChat]);
    await ends("a1", "timeout");
    expect(notices()).toEqual([]);
  });

  it("is known to a page that was reloaded with another chat on screen", async () => {
    waiting = [approval("a1"), question("q1")];
    const { gateway, notices } = await openPage(OTHER_CHAT);
    expect(gateway.pendingApproval).toBeNull();
    expect(notices()).toEqual([
      expect.objectContaining({ id: "prompt:q1", message: "Another chat is waiting for your answer to a question.", sticky: true, level: "warn" }),
      expect.objectContaining({ id: "prompt:a1", sessionId: CHAT }),
    ]);
  });

  it("goes with its chat when that is put away, by a gateway that says nothing of it", async () => {
    for (const put of ["archiveSession", "deleteSession"] as const) {
      setActivePinia(createPinia());
      sockets = [];
      waiting = [approval("a1"), question("q1"), approval("b1", { sessionId: OTHER_CHAT, requestId: "turn-there" })];
      const { gateway, noticeIds } = await openPage(OTHER_CHAT);
      expect(noticeIds().sort()).toEqual(["prompt:a1", "prompt:b1", "prompt:q1"]);
      await gateway[put](CHAT);
      await settle();
      expect(noticeIds(), put).toEqual(["prompt:b1"]);
      expect(gateway.openQuestions).toEqual([]);
      gateway.disconnect();
    }
  });
});

describe("a settings card of a chat that is not on screen", () => {
  const fromAnotherChat = expect.objectContaining({ id: "prompt:s1", message: "Another chat is waiting for your answer to a question.", sessionId: CHAT, targetPath: "/", sticky: true, level: "warn" });

  it("is called for in the corner, by a page that was reloaded as well, until it is settled", async () => {
    const opened = await openPage(OTHER_CHAT);
    await opened.asks(settings("s1"));
    expect(opened.notices()).toEqual([fromAnotherChat]);
    await opened.ends("s1", "auto");
    expect(opened.notices()).toEqual([]);
    opened.gateway.disconnect();

    setActivePinia(createPinia());
    sockets = [];
    running = TURN;
    waiting = [settings("s1")];
    const { gateway, notices } = await openPage(OTHER_CHAT);
    expect(notices()).toEqual([fromAnotherChat]);
    // Opened from there, its card is in front of them.
    await gateway.switchSession(CHAT);
    await settle();
    expect(gateway.sessionUserInputs.map(({ inputId }) => inputId)).toEqual(["s1"]);
    expect(notices()).toEqual([]);
    gateway.chatOnScreen = false;
    await settle();
    expect(notices()).toEqual([expect.objectContaining({ id: "prompt:s1", message: "The agent is waiting for your answer before it goes on.", sticky: true })]);
    gateway.chatOnScreen = true;
    expect(await gateway.respondUserInput("s1", { choice: "auto" })).toEqual({ ok: true });
    await settle();
    expect(gateway.sessionUserInputs).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it("is called for by an older gateway's word, which is the card itself", async () => {
    keepsList = false;
    const { event, notices } = await openPage(OTHER_CHAT);
    await event(cardOf(settings("s1")));
    expect(notices()).toEqual([fromAnotherChat]);
    await event({ type: "agent.user_input_resolved", data: { requestId: TURN, sessionId: CHAT, inputId: "s1", outcome: "auto", reason: "timeout" } });
    expect(notices()).toEqual([]);
  });

  it("does not call an admin who only has the chat open", async () => {
    const { asks, event, notices } = await openPage();
    await event(cardOf(settings("s1")));
    await asks(settings("s1", { askedOf: "mira" }));
    expect(notices()).toEqual([]);
  });
});

/** Where the card is not on screen, the corner speaks for it. */
describe("a card whose page is not on screen", () => {
  const leaveChat = async ({ gateway }: Page) => { gateway.chatOnScreen = false; await settle(); };
  const openChat = async ({ gateway }: Page) => { gateway.chatOnScreen = true; await settle(); };

  it("is stood in for by a notice that stays, on every other page of the dashboard, and by none once they are there", async () => {
    const page = await openPage(CHAT, { chatOnScreen: false });
    await page.asks(question("q1"));
    const notice = expect.objectContaining({ id: "prompt:q1", message: "The agent is waiting for your answer before it goes on.", sticky: true, level: "warn", sessionId: CHAT, targetPath: "/" });
    expect(page.notices()).toEqual([notice]);
    await openChat(page);
    expect(page.gateway.pendingInputRequest?.inputId).toBe("q1");
    expect(page.notices()).toEqual([]);
    await leaveChat(page);
    expect(page.notices()).toEqual([notice]);
    await page.ends("q1", "answered");
    expect(page.notices()).toEqual([]);
  });

  it("gets its notice back when they leave the chat page, however they had come to the card", async () => {
    const page = await openPage(OTHER_CHAT);
    await page.asks(approval("a1"));
    await page.gateway.switchSession(CHAT);
    await settle();
    expect(page.notices()).toEqual([]);
    await leaveChat(page);
    expect(page.notices()).toEqual([expect.objectContaining({ id: "prompt:a1", message: "The agent is waiting for your approval to run mail_send_draft.", sticky: true, level: "warn" })]);
  });
});

describe("an approval that is somebody else's to give", () => {
  it("stands on the card of an admin who has the chat open, and does not follow them to other chats", async () => {
    waiting = [approval("a1", { askedOf: "mira" })];
    const { gateway, asks, notices } = await openPage();
    expect(gateway.pendingApproval).toMatchObject({ approvalId: "a1", askedOf: "mira" });
    expect(gateway.waitsForMe).toEqual([]);
    await gateway.switchSession(OTHER_CHAT);
    await asks(approval("a2", { askedOf: "mira" }));
    expect(notices()).toEqual([]);
  });

  it("is said to wait for an approver, with nothing to answer, on the page of its chat only", async () => {
    const notice = expect.objectContaining({ id: "prompt:r1", title: "Waiting for approval", message: "Records export: waiting for approval by admin…", level: "info", sticky: true });
    for (const opened of [CHAT, OTHER_CHAT]) {
      setActivePinia(createPinia());
      sockets = [];
      waiting = [];
      const { gateway, asks, notices } = await openPage(opened);
      await asks(elsewhere("r1"));
      expect(gateway.pendingApproval).toBeNull();
      expect(notices(), opened).toEqual(opened === CHAT ? [notice] : []);
      // It is there again each time they come back: no card says it.
      for (const chat of [OTHER_CHAT, CHAT, OTHER_CHAT, CHAT]) {
        await gateway.switchSession(chat);
        await settle();
        expect(notices(), `${opened}, then ${chat}`).toEqual(chat === CHAT ? [notice] : []);
      }
      gateway.disconnect();
    }
  });

  it("is what the running turn says of itself, until it is given", async () => {
    running = TURN;
    waiting = [elsewhere("r1")];
    const waits = "Records export: wartet auf die Freigabe durch admin …";
    // Picked up by a page that was reloaded, whose turn sends its events elsewhere.
    const { ends, asks, status } = await openPage();
    expect(status()).toBe(waits);
    await asks(elsewhere("r2", { toolName: "records_delete" }));
    expect(status()).toBe("Records delete: wartet auf die Freigabe durch admin …");
    await ends("r2");
    // The other one still waits.
    expect(status()).toBe(waits);
    await ends("r1");
    expect(status()).toBe("Läuft noch auf dem Server — die Antwort erscheint hier, sobald sie fertig ist.");
  });

  it("is said of the turn this page started as well, through a lost connection, and then that the call runs", async () => {
    const { gateway, asks, ends, event, status, requestId } = await ownTurn();
    await event({ type: "agent.tool_start", data: { requestId, toolCallId: "c1", name: "records_export", args: {} } });
    const runs = status();
    await asks(elsewhere("r1", { requestId }));
    const waits = "Records export: wartet auf die Freigabe durch admin …";
    expect(status()).toBe(waits);
    expect(gateway.awaitedApprover).toMatchObject({ approvalId: "r1", approverRoles: ["admin"] });
    // Decided: no event comes until the call is done, and its line stood there until then.
    await ends("r1");
    expect(status()).toBe(runs);
    expect(gateway.awaitedApprover).toBeNull();

    await asks(elsewhere("r2", { requestId }));
    sockets.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(status()).toBe(waits);
  });
});

describe("an answer that is not taken", () => {
  it("closes the card and says so when it came too late", async () => {
    waiting = [approval("a1"), approval("a2"), question("q1")];
    const { gateway, notices } = await openPage();
    const said = () => notices().filter(({ id }) => !id.startsWith("prompt:")).map(({ title, message }) => `${title}: ${message}`);
    answerWith = { ok: true, expired: true };
    expect(await gateway.respondApproval("a1", true)).toBe(false);
    expect(said()).toEqual(["That answer came too late: The approval had run out, or was answered already."]);
    // Spoken, the voice bar says it.
    answerWith = { ok: false, errors: [{ field: "approvalId", message: "expired" }] };
    expect(await gateway.respondApproval("a2", true, { spoken: true })).toBe(false);
    expect(gateway.pendingApproval).toBeNull();
    expect(said()).toHaveLength(1);
    answerWith = { ok: false, errors: [{ field: "inputId", message: "expired" }] };
    expect(await gateway.respondInput("q1", "Saal")).toBe(false);
    expect(gateway.pendingInputRequest).toBeNull();
    expect(said()[0]).toBe("That answer came too late: The agent had already gone on without it.");
  });

  it("remembers how each was answered, which a voice asks for: by a click here, or anywhere", async () => {
    waiting = [approval("a1"), approval("a2"), approval("a3"), approval("a4")];
    const { gateway, event } = await openPage();
    const ended = (approvalId: string, outcome: string) => event({ type: "agent.approval_resolved", data: { requestId: TURN, sessionId: CHAT, approvalId, outcome } });
    expect(gateway.approvalAnswer("a1")).toBeNull();
    await gateway.respondApproval("a1", false);
    expect(gateway.approvalAnswer("a1")).toEqual({ approved: false, clicked: true });
    // The gateway tells every page, the one it was clicked on, too.
    await ended("a1", "denied");
    expect(gateway.approvalAnswer("a1")).toEqual({ approved: false, clicked: true });
    await gateway.respondApproval("a2", true, { spoken: true });
    await ended("a2", "approved");
    expect(gateway.approvalAnswer("a2")).toEqual({ approved: true, clicked: false });
    // The click before last is not forgotten.
    expect(gateway.approvalAnswer("a1")).toEqual({ approved: false, clicked: true });
    await ended("a3", "timeout");
    expect(gateway.approvalAnswer("a3")).toBeNull();
    // Somebody else was quicker: what they said counts, whether the page hears of it before the reply or not at all.
    answerWith = { ok: false, expired: true };
    const click = gateway.respondApproval("a4", false);
    void ended("a4", "approved");
    expect(await click).toBe(false);
    expect(gateway.approvalAnswer("a4")).toEqual({ approved: true, clicked: false });
    await gateway.respondApproval("a5", false);
    expect(gateway.approvalAnswer("a5")).toBeNull();
    refusal = "Forbidden";
    await expect(gateway.respondApproval("a6", false)).rejects.toThrow("Forbidden");
    expect(gateway.approvalAnswer("a6")).toBeNull();
  });

  it("leaves the card where a spoken yes needs a click", async () => {
    waiting = [approval("a1")];
    const { gateway } = await openPage();
    answerWith = { ok: false, errors: [{ field: "spoken", message: "needs_click" }] };
    expect(await gateway.respondApproval("a1", true, { spoken: true })).toBe(false);
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
  });
});

describe("a connection that goes while something waits", () => {
  const WARN = 20_000;
  const RECOVER = 45_000;
  const PROBE = 8_000;
  const CALL = 30_000;
  const MOMENT = 10;
  const answersOver = (socket: FakeSocket) => socket.sent.filter((frame) => frame.method === "approval.respond").map((frame) => frame.params?.["approvalId"]);

  it("is replaced although nobody says that it is dead, and the same card is answered over the new one", async () => {
    const { gateway, asks, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    const shown = gateway.pendingApproval;
    sockets[0]!.dead = true;
    // The turn sends nothing while it waits, so its silence says nothing: the connection is asked.
    await vi.advanceTimersByTimeAsync(WARN + PROBE);
    expect(gateway.turnLikelyStalled).toBe(true);
    await vi.advanceTimersByTimeAsync(RECOVER - WARN + MOMENT);
    await settle();
    expect(sockets).toHaveLength(2);
    expect(gateway.connected).toBe(true);
    expect(gateway.pendingApproval).toBe(shown);
    expect(await gateway.respondApproval("a1", true)).toBe(true);
    expect(sockets.map(answersOver)).toEqual([[], ["a1"]]);
  });

  it("is looked at as soon as an answer does not get through, and the card stays", async () => {
    const answers: Array<[string, (page: Page) => Promise<unknown>]> = [
      ["approval", (page) => page.gateway.respondApproval("a1", true)],
      ["question", (page) => page.gateway.respondInput("q1", "Saal")],
      // This card says itself what went wrong.
      ["settings", async (page) => { throw new Error((await page.gateway.respondUserInput("s1", { choice: "auto" })).errors?.[0]?.message); }],
    ];
    for (const [name, answer] of answers) {
      setActivePinia(createPinia());
      sockets = [];
      waiting = [];
      const page = await ownTurn();
      // A step that runs is given two minutes of silence before the turn is looked into.
      await page.event({ type: "agent.tool_start", data: { requestId: page.requestId, toolCallId: "c1", name: "mail_send_draft", args: {} } });
      await page.asks(approval("a1", { requestId: page.requestId }));
      await page.asks(question("q1", { requestId: page.requestId }));
      await page.event({ type: "agent.user_input_needed", data: {
        requestId: page.requestId, sessionId: CHAT, inputId: "s1", kind: "image_settings", title: "Poster", payload: {},
        timeoutMs: FIVE_MINUTES, expiresAt: new Date(gatewayNow() + FIVE_MINUTES).toISOString(),
      } });
      sockets[0]!.dead = true;
      const failed = expect(answer(page), name).rejects.toThrow("RPC timeout");
      await vi.advanceTimersByTimeAsync(CALL);
      await failed;
      expect(sockets, name).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(PROBE + MOMENT);
      await settle();
      expect(sockets, name).toHaveLength(2);
      expect(page.gateway.pendingApproval?.approvalId, name).toBe("a1");
      expect(page.gateway.pendingInputRequest?.inputId, name).toBe("q1");
      page.gateway.disconnect();
    }
  });

  it("is left alone when the gateway refuses the answer: it did get through", async () => {
    const { gateway, asks, status, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    const said = status();
    refusal = "Forbidden: approval.respond requires role operator";
    await expect(gateway.respondApproval("a1", true)).rejects.toThrow(refusal);
    await settle();
    expect(sockets).toHaveLength(1);
    expect(gateway.connected).toBe(true);
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
    // The turn waits on. It is not said to be at work.
    expect(status()).toBe(said);
  });

  it("brings what was asked before the turn's own state is read again", async () => {
    const { gateway, requestId } = await ownTurn();
    sockets[0]!.drop();
    await settle();
    // Asked after the new connection was greeted, and its event went the way of the old one.
    afterGreeting = () => { waiting = [approval("a1", { requestId })]; };
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
  });

  /** A turn that waits for an approval, picked up by a page that was reloaded: it is followed by reading its chat. */
  async function pickedUp() {
    running = TURN;
    waiting = [approval("a1")];
    // A call that runs is given two minutes of silence before the turn is looked into.
    done = [{ id: "step-1", role: "assistant", content: "", timestamp: new Date(0).toISOString(), requestId: TURN, toolCalls: [{ id: "c1", name: "delegate_to_agent", args: {} }] }];
    const opened = await openPage();
    expect(opened.gateway.isLoading).toBe(true);
    const intact = () => ({ card: opened.gateway.pendingApproval?.approvalId, runs: opened.gateway.isLoading, failures: opened.failures() });
    return { ...opened, intact };
  }
  const INTACT = { card: "a1", runs: true, failures: [] };

  it("tells nothing of the turn when it closes under a read, after a sleep of the device", async () => {
    const { gateway, intact } = await pickedUp();
    sockets[0]!.dead = true;
    vi.setSystemTime(Date.now() + 120_000);
    // The next read goes out, and then the browser closes the socket.
    await vi.advanceTimersByTimeAsync(5_000);
    sockets[0]!.drop();
    await settle();
    expect(intact()).toEqual(INTACT);
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(intact()).toEqual(INTACT);
  });

  it("is replaced when a read gets no reply, and the turn is not given up", async () => {
    const { intact } = await pickedUp();
    sockets[0]!.dead = true;
    await vi.advanceTimersByTimeAsync(5_000 + CALL + PROBE + MOMENT);
    await settle();
    expect(sockets).toHaveLength(2);
    expect(intact()).toEqual(INTACT);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(intact()).toEqual(INTACT);
  });

  it("is lost now and then, and the turn is not given up for that: a read in between begins the count anew", async () => {
    const { intact } = await pickedUp();
    for (let i = 0; i < 8; i += 1) {
      sockets.at(-1)!.dead = true;
      await vi.advanceTimersByTimeAsync(5_000 + CALL + PROBE + MOMENT);
      await settle();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(intact()).toEqual(INTACT);
      expect(sockets).toHaveLength(i + 2);
    }
  });

  it("breaks before any read has come through, for minutes, as on a train: the turn is followed until it has landed", async () => {
    const { gateway, intact } = await pickedUp();
    transcriptTakes = 10_000;
    for (let connections = 1; connections < 40; connections += 1) {
      await vi.advanceTimersByTimeAsync(4_000);
      sockets.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(intact()).toEqual(INTACT);
    }
    expect(sockets).toHaveLength(40);
    transcriptTakes = 0;
    waiting = [];
    running = null;
    tellsOfTurn = true;
    done = [{ id: "a-1", role: "assistant", content: "Die Einladung ist raus.", timestamp: new Date(0).toISOString() }];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gateway.isLoading).toBe(false);
    expect(gateway.messages.at(-1)?.content).toBe("Die Einladung ist raus.");
  });

  it("goes while the turn runs out of time: the next message continues its chat, which the gateway only parked", async () => {
    const { gateway, requestId } = await ownTurn();
    sockets[0]!.drop();
    running = null;
    tellsOfTurn = true;
    parked = true;
    done = [{ id: "a-1", role: "assistant", content: "Das hat zu lange gedauert.", timestamp: new Date(0).toISOString(), requestId }];
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(gateway.isLoading).toBe(false);
    expect(gateway.messages.at(-1)?.content).toBe("Das hat zu lange gedauert.");
    void gateway.sendMessage("Mach weiter.").catch(() => undefined);
    await settle();
    const messages = sockets.at(-1)!.sent.filter(({ method }) => method === "chat.send").map(({ params }) => params);
    expect(messages).toEqual([expect.objectContaining({ sessionId: CHAT, message: "Mach weiter." })]);
  });

  it.each([5_000, 5 * 60_000])("goes because the sign-in has run out: the turn is followed to its end once they have signed in again, %d ms later", async (later) => {
    const { gateway, failures } = await ownTurn();
    const refuse = (status: number) => { vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status, headers: { "content-type": "application/json" } }))); };
    refuse(401);
    await gateway.authorizedFetch("/api/multimodal/stt", { method: "POST" }).catch(() => undefined);
    await settle();
    expect([gateway.token, gateway.authFailed, gateway.connected, gateway.isLoading]).toEqual(["", true, false, true]);
    await vi.advanceTimersByTimeAsync(later);
    expect(sockets).toHaveLength(1);
    refuse(200);
    running = null;
    tellsOfTurn = true;
    done = [{ id: "a-1", role: "assistant", content: "Die Einladung ist raus.", timestamp: new Date(0).toISOString() }];
    gateway.token = "signed-in-anew";
    gateway.connect();
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect([gateway.isLoading, gateway.messages.at(-1)?.content]).toEqual([false, "Die Einladung ist raus."]);
    expect(failures()).toEqual([expect.stringContaining("Reconnecting")]);
  });

  /** The person's own turn, when the connection has just come back over such a line. */
  async function backOverSlowLine(seconds: number) {
    const opened = await ownTurn();
    tellsOfTurn = true;
    transcriptTakes = seconds * 1_000;
    sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    return opened;
  }

  it.each([35, 60])("is not cut off again and again by a transcript that needs %d seconds over a slow line", async (seconds) => {
    const { gateway, failures } = await backOverSlowLine(seconds);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(gateway.isLoading).toBe(true);
    expect(gateway.connected).toBe(true);
    const connections = sockets.length;
    expect(connections).toBeLessThan(4);
    // The turn lands, and the next read brings what it said.
    running = null;
    done = [{ id: "a-1", role: "assistant", content: "Die Einladung ist raus.", timestamp: new Date(0).toISOString() }];
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(gateway.isLoading).toBe(false);
    expect(gateway.messages.at(-1)?.content).toBe("Die Einladung ist raus.");
    expect(sockets).toHaveLength(connections);
    expect(failures()).toEqual([expect.stringContaining("Reconnecting")]);
  });

  it("ends what it cannot find out over a line on which no transcript ever gets through", async () => {
    const { gateway } = await backOverSlowLine(3_600);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(gateway.isLoading).toBe(false);
    const connections = sockets.length;
    expect(connections).toBeLessThan(10);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sockets).toHaveLength(connections);
  });

  it("is not what is wrong when the gateway refuses the read: the turn is given up, its chat is gone", async () => {
    const { gateway, failures } = await pickedUp();
    chatGone = true;
    await vi.advanceTimersByTimeAsync(55_000);
    expect(gateway.isLoading).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(gateway.isLoading).toBe(false);
    expect(failures()).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  });

  it("does not leave a line about it behind when an answer had to be given twice", async () => {
    const { gateway, status } = await pickedUp();
    const runs = status();
    sockets[0]!.dead = true;
    const failed = expect(gateway.respondApproval("a1", true)).rejects.toThrow("RPC timeout");
    await vi.advanceTimersByTimeAsync(CALL);
    await failed;
    await vi.advanceTimersByTimeAsync(PROBE + 3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(await gateway.respondApproval("a1", true)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(status()).toBe(runs);
  });

  it("leaves the line that says what a picked-up turn does, as the audit log tells it, through the reads that follow", async () => {
    const { gateway, event, ends, status } = await pickedUp();
    await ends("a1");
    const runs = status();
    const log = (type: string, data: Data) => event({ type: "audit.event", data: { id: `e-${type}`, type, sessionId: CHAT, timestamp: new Date(0).toISOString(), data } });
    await log("tool_call_requested", { tool: "web_search", args: {} });
    const works = status();
    expect(works).not.toBe(runs);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status()).toBe(works);
    // Whom it waits for goes before that.
    waiting = [elsewhere("r1")];
    await event(waiting[0]!);
    const waits = status();
    expect(waits).toContain("admin");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status()).toBe(waits);
    // It says nothing of the turn after it.
    waiting = [];
    running = null;
    tellsOfTurn = true;
    done = [{ id: "a-1", role: "assistant", content: "Die Einladung ist raus.", timestamp: new Date(0).toISOString() }];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gateway.isLoading).toBe(false);
    running = "turn-of-another-tab";
    await gateway.switchSession(OTHER_CHAT);
    await gateway.switchSession(CHAT);
    await settle();
    expect(gateway.isLoading).toBe(true);
    expect(status()).toBe(runs);
  });

  it("does not let that line name a call that has ended", async () => {
    const { event, ends, status } = await pickedUp();
    await ends("a1");
    const runs = status();
    const log = async (type: string, data: Data, sessionId = CHAT) => {
      await event({ type: "audit.event", data: { id: `e-${type}`, type, sessionId, timestamp: new Date(0).toISOString(), data } });
      return status();
    };
    const begins = (tool: string) => log("tool_call_requested", { tool, args: {} });
    const nextRead = async () => { await vi.advanceTimersByTimeAsync(6_000); return status(); };
    // Two side by side: the end of one says nothing of the other.
    const searches = await begins("web_search");
    const fetches = await begins("web_fetch");
    await log("tool_call_completed", { tool: "web_search" });
    expect(await nextRead()).toBe(fetches);
    await log("tool_call_failed", { tool: "web_fetch", error: "404" });
    expect(await nextRead()).toBe(runs);
    // The same one again, before the next read.
    await begins("web_search");
    await log("tool_call_completed", { tool: "web_search" });
    await begins("web_search");
    expect(await nextRead()).toBe(searches);
    await log("tool_call_completed", { tool: "web_search" });
    // What a specialist does, until the call that asked it has ended.
    await begins("delegate_to_agent");
    const works = await log("sub_agent_started", { agentName: "researcher", task: "Preise" }, `sub:${CHAT}:researcher:1`);
    expect(await nextRead()).toBe(works);
    expect(new Set([runs, searches, fetches, works]).size).toBe(4);
    await log("sub_agent_completed", { agentName: "researcher" }, `sub:${CHAT}:researcher:1`);
    await log("tool_call_completed", { tool: "delegate_to_agent" });
    expect(await nextRead()).toBe(runs);
  });

  it("does not let it name a call whose end may have come while nobody listened here", async () => {
    const { gateway, event, ends, status } = await pickedUp();
    await ends("a1");
    const runs = status();
    const log = (type: string) => event({ type: "audit.event", data: { id: `e-${type}`, type, sessionId: CHAT, timestamp: new Date(0).toISOString(), data: { tool: "web_search", args: {} } } });
    const nextRead = async () => { await vi.advanceTimersByTimeAsync(6_000); return status(); };
    await log("tool_call_requested");
    const searches = await nextRead();
    expect(searches).not.toBe(runs);
    // The connection was gone.
    sockets.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await nextRead()).toBe(runs);
    await log("tool_call_requested");
    expect(await nextRead()).toBe(searches);
    // Another chat was on screen.
    await gateway.switchSession(OTHER_CHAT);
    await log("tool_call_completed");
    await gateway.switchSession(CHAT);
    await settle();
    expect(gateway.isLoading).toBe(true);
    expect(status()).toBe(runs);
    expect(await nextRead()).toBe(runs);
  });

  it("does not take the card of somebody else's question with it, nor what an admin has typed there", async () => {
    waiting = [question("q1", { askedOf: "mira" })];
    const { gateway } = await openPage();
    const shown = gateway.pendingInputRequest;
    expect(shown?.askedOf).toBe("mira");
    sockets[0]!.drop();
    await settle();
    // The greeting lists only what waits for this person. The chat, read after it, lists the rest.
    let atGreeting: unknown;
    afterGreeting = () => { atGreeting = gateway.pendingInputRequest; };
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(atGreeting).toBe(shown);
    expect(gateway.pendingInputRequest).toBe(shown);
  });

  it("is made anew with the notices of the gateway, although the page closed the old one itself", async () => {
    const { gateway } = await openPage();
    sockets[0]!.dead = true;
    await vi.advanceTimersByTimeAsync(25_000 + PROBE + 3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(sockets.map((socket) => socket.sent.filter((frame) => frame.method === "notifications.subscribe").length)).toEqual([1, 1]);
  });
});

describe("a chat in which nothing runs", () => {
  const shown = ({ gateway }: Page) => ({ chat: gateway.currentSessionId, says: gateway.messages.map(({ content }) => content) });
  const THERE = { chat: CHAT, says: ["Schick dem Chor die Einladung."] };

  it("stays on screen when each connection breaks before it was read again", async () => {
    const page = await openPage();
    transcriptTakes = 10_000;
    for (let connections = 1; connections < 6; connections += 1) {
      sockets.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(3_000 + 4_000);
      expect(page.gateway.connected).toBe(true);
      expect(shown(page)).toEqual(THERE);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown(page)).toEqual(THERE);
  });

  it("goes when the gateway does not have it any more", async () => {
    const page = await openPage();
    chatGone = true;
    sockets.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(shown(page)).toEqual({ chat: null, says: [] });
  });

  it("is read to the end over a slow line: whether the connection is there is not asked meanwhile", async () => {
    transcriptTakes = 29_000;
    const page = await openPage();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(shown(page)).toEqual(THERE);
    transcriptTakes = 35_000;
    sockets.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(3_000 + 60_000);
    expect(shown(page)).toEqual(THERE);
    expect(sockets).toHaveLength(2);
  });
});

/** The page can be newer than the gateway it speaks to. */
describe("a gateway that lists nothing", () => {
  it("leaves the card where it is when the chat is read again", async () => {
    keepsList = false;
    const { gateway, asks, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    await vi.advanceTimersByTimeAsync(1_000);
    await gateway.switchSession(OTHER_CHAT);
    await gateway.switchSession(CHAT);
    await settle();
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
  });

  it("does not have a settings card put back whose time is up by the page's clock: it never says that one ran out", async () => {
    keepsList = false;
    running = TURN;
    waiting = [settings("s1")];
    const { gateway } = await openPage();
    expect(Object.keys(gateway.sessionUserInputs)).toHaveLength(1);
    // The device sleeps longer than the card's time, and then the chat is read again every few seconds.
    vi.setSystemTime(Date.now() + 2 * FIVE_MINUTES);
    await vi.advanceTimersByTimeAsync(5_000);
    let shown = 0;
    for (let second = 0; second < 30; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      shown += gateway.sessionUserInputs.length;
    }
    expect(shown).toBe(0);
  });

  it("keeps a settings card through a lost connection, and the corner says so for as long as it waits", async () => {
    keepsList = false;
    const { gateway, event, noticeIds } = await openPage(CHAT, { chatOnScreen: false });
    const reconnect = async () => {
      sockets.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(3_000);
      await settle();
      expect(gateway.connected).toBe(true);
    };
    running = TURN;
    waiting = [settings("s1")];
    await event(cardOf(waiting[0]!));
    const said = noticeIds();
    expect(said).toHaveLength(1);
    await reconnect();
    expect(gateway.sessionUserInputs).toHaveLength(1);
    expect(noticeIds()).toEqual(said);
    await gateway.switchSession(OTHER_CHAT);
    await settle();
    expect(noticeIds()).toEqual(said);
    await gateway.switchSession(CHAT);
    // Answered on another page while this one had no connection.
    waiting = [];
    await reconnect();
    expect(gateway.sessionUserInputs).toHaveLength(0);
    expect(noticeIds()).toEqual([]);
  });

  it("ended what waited with the connection it was asked on", async () => {
    keepsList = false;
    const { gateway, asks, notices, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(gateway.connected).toBe(true);
    expect(gateway.pendingApproval).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("does not say either that one ran out: the page takes it down by its own clock", async () => {
    keepsList = false;
    const { gateway, asks, event, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    await event(cardOf(settings("s1", { requestId })));
    const open = () => [gateway.pendingApproval?.approvalId, ...gateway.sessionUserInputs.map(({ inputId }) => inputId)];
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES - 1_000);
    expect(open()).toEqual(["a1", "s1"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gateway.connected).toBe(true);
    expect(open()).toEqual([undefined]);
  });
});

/** Its attachments took a moment to read, and a notice in the corner called them to another chat in it. */
describe("a message written in a chat that is not on screen any more", () => {
  const PICTURE = { filename: "saal.jpg", contentType: "image/jpeg", previewMode: "image" as const, relativePath: "uploads/saal.jpg", dataUrl: "data:image/jpeg;base64,AA==" };
  const send = ({ gateway }: Pick<Page, "gateway">) => gateway.sendIntoLeftChat(CHAT, "Image analysis (saal.jpg): an empty hall.\n\nMach es heller.", undefined, "📎 saal.jpg\nMach es heller.", [PICTURE]);
  const frames = (method: string) => sockets.flatMap(({ sent }) => sent).filter((frame) => frame.method === method).map(({ params }) => params!);

  it("goes out there, leaves the turn on screen as it is, and is followed once they go back", async () => {
    const page = await openPage(OTHER_CHAT);
    const { gateway, asks, event, notices } = page;
    await gateway.sendMessage("Wie viele Plätze hat der Saal?");
    const shown = JSON.stringify(gateway.messages);
    await send(page);
    expect(frames("chat.send")).toHaveLength(2);
    const { requestId, ...sent } = frames("chat.send")[1]!;
    expect(sent).toMatchObject({
      sessionId: CHAT, message: "Image analysis (saal.jpg): an empty hall.\n\nMach es heller.", displayContent: "📎 saal.jpg\nMach es heller.",
      attachments: [{ filename: "saal.jpg", contentType: "image/jpeg", previewMode: "image", relativePath: "uploads/saal.jpg" }],
    });
    expect(gateway.currentSessionId).toBe(OTHER_CHAT);
    expect(gateway.isLoading).toBe(true);
    expect(JSON.stringify(gateway.messages)).toBe(shown);

    running = String(requestId);
    await asks(approval("a1", { requestId }));
    expect(notices()).toEqual([expect.objectContaining({ id: "prompt:a1", sessionId: CHAT, message: "Another chat is waiting for your approval to run mail_send_draft." })]);
    await gateway.switchSession(CHAT);
    await settle();
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
    // Its events come here, so nothing has to be read again and again until it lands.
    const reads = frames("session.get").length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(frames("session.get")).toHaveLength(reads);
    await event({ type: "status", data: { status: "ok", requestId, response: "Es ist jetzt heller." } });
    expect(gateway.messages.at(-1)?.content).toBe("Es ist jetzt heller.");
    expect(gateway.isLoading).toBe(false);
  });

  it("is shown there what the turn it replaced never read", async () => {
    const page = await openPage(OTHER_CHAT);
    sendReply = { accepted: true, unreadSteering: [{ id: "c1", text: "Nur die linke Seite.", requestId: "turn-of-another-tab" }] };
    await send(page);
    expect(page.gateway.messages.some(({ content }) => content === "Nur die linke Seite.")).toBe(false);
    await page.gateway.switchSession(CHAT);
    await settle();
    expect(page.gateway.messages.find(({ content }) => content === "Nur die linke Seite.")?.steer?.state).toBe("undelivered");
  });

  it("says when it did not go out: the chat was deleted, or the gateway refused it", async () => {
    const page = await openPage(OTHER_CHAT);
    chatGone = true;
    await expect(send(page)).rejects.toThrow("Session not found");
    chatGone = false;
    sendReply = { accepted: false };
    await expect(send(page)).rejects.toThrow("did not take the message");
  });
});

describe("the turn that asks", () => {
  it("takes its approvals and questions with it when it ends, and leaves another turn's", async () => {
    const { gateway, event, requestId } = await ownTurn();
    await event(approval("a1", { requestId }));
    await event(question("q1", { requestId }));
    await event(approval("b1", { requestId: "turn-of-another-tab" }));
    await event({ type: "status", data: { status: "ok", requestId, response: "Done." } });
    expect(gateway.pendingApprovals.map((open) => open.approvalId)).toEqual(["b1"]);
    expect(gateway.pendingInputRequest).toBeNull();
  });

  it("takes them with it when it ends while another chat is on screen", async () => {
    const { gateway, asks, event, noticeIds, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    await gateway.switchSession(OTHER_CHAT);
    await settle();
    expect(noticeIds()).toEqual(["prompt:a1"]);
    await event({ type: "status", data: { status: "blocked", requestId, response: "Request cancelled" } });
    expect(noticeIds()).toEqual([]);
  });

  it("is followed from there by a page that did not know that it runs", async () => {
    const { gateway, asks } = await openPage();
    expect(gateway.isLoading).toBe(false);
    running = "turn-of-another-tab";
    await asks(approval("a1", { requestId: running }));
    // What they say or type now goes into the turn. As a new message it would have replaced it.
    expect(gateway.isLoading).toBe(true);
    expect(gateway.pendingApproval?.approvalId).toBe("a1");
  });

  it("is not taken for stalled while it waits, nor said to be at work", async () => {
    const { gateway, asks, status, requestId } = await ownTurn();
    await asks(approval("a1", { requestId }));
    const said = status();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(gateway.turnLikelyStalled).toBe(false);
    expect(sockets).toHaveLength(1);
    expect(status()).toBe(said);
  });

  it("is heard from a gateway that does not name the chat", async () => {
    const { gateway, event, requestId } = await ownTurn();
    await event(approval("x1", { requestId: "turn-of-another-tab", sessionId: undefined }));
    await event(approval("a1", { requestId, sessionId: undefined }));
    expect(gateway.pendingApprovals.map((open) => open.approvalId)).toEqual(["a1"]);
  });
});

describe("what waits for the person at this page", () => {
  it("is every kind of question of the chat on screen, and not what another person decides", async () => {
    const { gateway, asks, ends } = await openPage();
    await asks(approval("a1"));
    await asks(question("q1"));
    await asks(settings("s1"));
    await asks(elsewhere("e1"));
    await asks(approval("a2", { sessionId: OTHER_CHAT }));
    expect(gateway.waitsForMe).toEqual(["a1", "q1", "s1"]);
    await ends("a1");
    expect(gateway.waitsForMe).toEqual(["q1", "s1"]);
  });
});
