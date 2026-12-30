import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { useGatewayStore, type ChatAttachment } from "./gateway";

/**
 * Words of theirs that came to nothing. The page took them away with the next read of the conversation, and said nothing:
 * they are offered to be sent again, and never stand there beside the turn they opened after all.
 */

type Data = Record<string, unknown>;
type Sent = { id: string; method: string; params: Data };
const CHAT = "sess-invented-0001";
const OTHER = "sess-invented-0002";

/** The turn that runs, what the gateway has of each conversation, and every message that was to open a turn as it got there. */
let running: string | null = null;
let saved: Record<string, Data[]> = {};
let opened: Data[] = [];
/** What becomes of a message that is to open a turn. */
let fate: "taken" | "refused" | "lost with the connection" | "taken, and the reply lost" | "taken, and no reply" | "no reply" = "taken";
let web = true;
/** The gateway's transcript gets the message only once its turn has been running for a while. */
let savesLate = false;
/** How long it takes for an answer, by what it is asked for. */
let takes: Record<string, number> = {};
/** The conversations it has made, and one it still takes its time for. */
let made = 0;
let making: Array<() => void> | null = null;
let socket: Socket;

class Socket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = Socket.CONNECTING;
  /** Nothing gets there any more, and nobody has said that the network is gone. */
  dead = false;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    socket = this;
    queueMicrotask(() => {
      this.readyState = Socket.OPEN;
      this.onopen?.();
      this.push({ type: "hello-ok", data: { sessions: [session(CHAT), session(OTHER)], serverNow: Date.now() } });
    });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as Sent;
    const what = frame.method === "chat.send" ? fate : "taken";
    if (this.dead || what === "no reply") return;
    const answer = what.startsWith("taken") ? { ok: true, payload: replyTo(frame) } : { ok: false, error: "The disk is full" };
    if (what === "taken, and no reply") return;
    const reply = (): void => {
      if (what === "lost with the connection" || what === "taken, and the reply lost") this.drop();
      else this.push({ type: "rpc.response", id: frame.id, ...answer });
    };
    if (making && frame.method === "session.create") making.push(reply);
    else if (takes[frame.method]) setTimeout(reply, takes[frame.method]);
    else queueMicrotask(reply);
  }
  close(): void { this.readyState = Socket.CLOSED; }
  drop(): void { this.readyState = Socket.CLOSED; this.onclose?.({ code: 1006 }); }
  push(message: unknown): void { if (this.readyState === Socket.OPEN) this.onmessage?.({ data: JSON.stringify(message) }); }
}

const session = (id: string) => ({ id, channel: "webchat", createdAt: "", updatedAt: "", turns: 1, messageCount: 1 });
const keep = (chat: string, more: Data): void => { (saved[chat] ??= []).push({ id: `m-${Object.values(saved).flat().length + 1}`, timestamp: new Date().toISOString(), ...more }); };
function replyTo({ method, params }: Sent): unknown {
  const chat = String(params?.["sessionId"]);
  if (method === "chat.send") {
    running = String(params["requestId"]);
    opened.push(params);
    if (!savesLate) keep(chat, { role: "user", content: params["displayContent"] ?? params["message"], requestId: running });
    return { accepted: true };
  }
  if (method === "session.create") return { sessionId: `sess-invented-000${2 + ++made}` };
  if (method === "session.list") return [session(CHAT), session(OTHER), ...Array.from({ length: made }, (_, at) => session(`sess-invented-000${3 + at}`))];
  if (method === "chat.cancel") return { cancelled: false, known: false };
  if (method === "gateway.status") return { activeTurn: running !== null && params?.["requestId"] === running };
  if (method !== "session.get") return {};
  const active = chat === CHAT ? running : null;
  return { session: session(chat), transcript: saved[chat] ?? [], totalMessages: (saved[chat] ?? []).length, serverNow: Date.now(), activeTurn: active !== null, ...(active ? { activeTurnRequestId: active } : {}) };
}

const signedIn = (sub: string): string => `head.${btoa(JSON.stringify({ sub }))}.signature`;
const pass = async (ms: number): Promise<void> => { for (let gone = 0; gone <= ms; gone += 500) { await vi.advanceTimersByTimeAsync(Math.min(500, ms - gone)); await nextTick(); } };

let steered: Data[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setActivePinia(createPinia());
  [running, saved, opened, fate, web, savesLate, takes, steered, made, making] = [null, {}, [], "taken", true, false, {}, [], 0, null];
  vi.stubGlobal("navigator", { language: "en" });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
    if (!web) throw new TypeError("Failed to fetch");
    const words = String(url).endsWith("/steer") ? JSON.parse(init!.body!) as Data : null;
    if (words && running) steered.push(words);
    return new Response(JSON.stringify(words ? { steered: running !== null, active: running !== null, id: words["clientMessageId"] } : {}), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => { useGatewayStore().disconnect(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const TRIP = "Plane meine Reise nach Wien.";
const TRAIN = "Und bitte mit dem Zug.";

async function page() {
  const gateway = useGatewayStore();
  Object.assign(gateway, { token: signedIn("mira"), wsUrl: "ws://gw.invalid/ws", currentSessionId: CHAT });
  gateway.connect();
  await pass(500);
  const say = async (words: string): Promise<void> => { void gateway.sendMessage(words).catch(() => undefined); await pass(500); };
  return {
    gateway, say,
    add: async (words: string): Promise<void> => { void gateway.steerRunningTurn(words); await pass(500); },
    /** Its turn ends, and has read what was added to it, or tells what it has not. */
    ends: async (unread: Data[] = []): Promise<void> => {
      const requestId = running;
      running = null;
      keep(CHAT, { role: "assistant", content: "Der Plan steht.", requestId });
      socket.push({ type: "status", data: { status: "ok", requestId, response: "Der Plan steht.", ...(unread.length > 0 ? { unconsumedSteering: unread.map((one) => ({ id: one["clientMessageId"], text: one["message"] })) } : {}) } });
      await pass(500);
    },
    /** Another conversation is opened, or none, and then this one again. */
    away: async (go: () => unknown): Promise<string[]> => { void go(); await pass(500); const there = shown(); void gateway.switchSession(CHAT); await pass(500); return there; },
    sendAgain: async (): Promise<void> => { void gateway.resendSteer(gateway.messages.find(({ steer }) => steer?.state === "undelivered")!.id); await pass(500); },
    shown, got: () => opened.map(({ message }) => message),
  };
  function shown(): string[] {
    return gateway.messages.filter(({ role, steer }) => role === "user" || steer).map(({ content, steer }) => (steer ? `${content} (${steer.state})` : content));
  }
}
/** Words that no turn has read, with another turn after the one they were for. */
async function unread() {
  const w = await page();
  await w.say(TRIP);
  web = false; await w.add(TRAIN); web = true;
  await w.ends();
  await w.say("Was kostet das?"); await w.ends();
  expect(w.shown()).toEqual([TRIP, `${TRAIN} (undelivered)`, "Was kostet das?"]);
  return { ...w, id: w.gateway.messages.find(({ steer }) => steer)!.steer!.clientId };
}

describe("words that were to go out as the next turn", () => {
  it.each(["refused", "lost with the connection"] as const)("are offered to be sent again when they did not: %s", async (what) => {
    const w = await page();
    await w.say(TRIP); await w.add(TRAIN);
    fate = what;
    await w.ends(steered);
    expect(w.shown()).toEqual([TRIP, `${TRAIN} (undelivered)`]);
    expect(w.gateway.messages.find(({ steer }) => steer)!.steer!.error).toMatch(what === "refused" ? /The disk is full/ : /./);
    fate = "taken";
    socket.drop(); await pass(10_000);
    expect(w.shown(), "after another read of the conversation").toEqual([TRIP, `${TRAIN} (undelivered)`]);
    await w.sendAgain();
    expect([w.shown(), w.got()]).toEqual([[TRIP, TRAIN], [TRIP, TRAIN]]);
  });

  it("are not offered beside the turn they opened when only the reply was lost, also where the transcript gets them later", async () => {
    for (const late of [false, true]) {
      setActivePinia(createPinia());
      [saved, opened, steered, fate] = [{}, [], [], "taken"];
      const w = await page();
      await w.say(TRIP); await w.add(TRAIN);
      [fate, savesLate] = ["taken, and the reply lost", late];
      await w.ends(steered); await pass(10_000);
      expect([w.shown(), w.got(), w.gateway.isLoading], String(late)).toEqual([[TRIP, TRAIN], [TRIP, TRAIN], true]);
      if (late) keep(CHAT, { role: "user", content: TRAIN, requestId: running });
      socket.drop(); await pass(10_000);
      expect(w.shown(), "after another read of the conversation").toEqual([TRIP, TRAIN]);
      savesLate = false;
      w.gateway.disconnect();
    }
  });

  it("go out at once in their own conversation while another one is being made", async () => {
    const w = await page();
    await w.say(TRIP); await w.add(TRAIN);
    making = [];
    void w.gateway.createSession();
    await w.ends(steered);
    expect(opened.map(({ sessionId, message }) => [sessionId, message])).toEqual([[CHAT, TRIP], [CHAT, TRAIN]]);
    making[0]!(); await pass(500);
    expect([w.gateway.currentSessionId, opened.length]).toEqual(["sess-invented-0003", 2]);
  });
});

describe("a message over a line that is dead, which nobody has noticed", () => {
  const file: ChatAttachment = { type: "image", filename: "beleg.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" } as ChatAttachment;
  const [ASKED, FOR_THE_MODEL] = ["Was steht auf dem Beleg?", "Was steht auf dem Beleg?\n[beleg.png: a receipt]"];
  async function lost() {
    const w = await page();
    socket.dead = true;
    void w.gateway.sendMessage(FOR_THE_MODEL, undefined, ASKED, [file]).catch(() => undefined);
    await pass(60_000);
    expect([w.shown(), w.got()]).toEqual([[`${ASKED} (undelivered)`], []]);
    return w;
  }

  it("is offered to be sent again as it was, with its file; that waits for the end of a turn that runs", async () => {
    const w = await lost();
    await w.say(TRIP); await w.sendAgain();
    expect([w.shown(), w.got()]).toEqual([[TRIP, `${ASKED} (held)`], [TRIP]]);
    await w.ends();
    expect(w.shown()).toEqual([TRIP, ASKED]);
    expect(opened.at(-1)).toMatchObject({ message: FOR_THE_MODEL, displayContent: ASKED, attachments: [{ filename: "beleg.png" }] });
  });

  it("is offered again with its file when its conversation is left while it waits for the end of a turn", async () => {
    const w = await lost();
    await w.say(TRIP); await w.sendAgain();
    expect(await w.away(() => w.gateway.switchSession(OTHER))).toEqual([]);
    expect(w.shown()).toEqual([TRIP, `${ASKED} (undelivered)`]);
    expect(w.gateway.messages.at(-2)).toMatchObject({ forModel: FOR_THE_MODEL, attachments: [{ filename: "beleg.png" }], steer: { error: expect.stringMatching(/ended/) } });
  });

  it("goes out as one turn with what was added to the turn it waited for, with its file", async () => {
    const w = await lost();
    await w.say(TRIP);
    const runs = running;
    running = null; await w.add(TRAIN); running = runs;
    await w.sendAgain();
    expect(w.shown()).toEqual([TRIP, `${TRAIN} (held)`, `${ASKED} (held)`]);
    await w.ends();
    expect(opened.slice(1)).toEqual([expect.objectContaining({ message: `${TRAIN}\n\n${FOR_THE_MODEL}`, displayContent: `${TRAIN}\n\n${ASKED}`, attachments: [expect.objectContaining({ filename: "beleg.png" })] })]);
  });

  it("is not said to have never arrived when the gateway has it, or had said so: its turn ended without an answer", async () => {
    for (const [what, there] of [["taken, and no reply", true], ["taken", false]] as const) {
      setActivePinia(createPinia());
      saved = {};
      const w = await page();
      fate = what;
      await w.say(TRIP);
      running = null;
      if (!there) saved = {};
      socket.dead = true; await pass(120_000);
      expect([w.shown(), w.gateway.isLoading], what).toEqual([[TRIP], false]);
      w.gateway.disconnect();
    }
  });

  it("is offered beside what was added to it, which keeps the name that the gateway may still tell it by", async () => {
    const w = await page();
    socket.dead = true;
    void w.gateway.sendMessage(TRIP).catch(() => undefined); await pass(500);
    await w.add(TRAIN);
    const name = (): string => w.gateway.messages.find(({ content }) => content === TRAIN)!.steer!.clientId;
    const before = name();
    await pass(60_000);
    expect([w.shown(), name()]).toEqual([[`${TRIP} (undelivered)`, `${TRAIN} (undelivered)`], before]);
  });

  it("is offered as it was also when it stood on the page before it was sent", async () => {
    const w = await page();
    const userMessageId = await w.gateway.appendPendingUserMessage(ASKED, [file]);
    socket.dead = true;
    void w.gateway.sendMessage(FOR_THE_MODEL, undefined, ASKED, [file], { userMessageId }).catch(() => undefined);
    await pass(60_000);
    expect(w.shown()).toEqual([`${ASKED} (undelivered)`]);
    await w.sendAgain();
    expect(opened).toEqual([expect.objectContaining({ message: FOR_THE_MODEL, displayContent: ASKED })]);
  });

  it("is still offered when it was sent into another turn, and that one has not read it either", async () => {
    const w = await page();
    socket.dead = true;
    await w.say(TRAIN); await pass(60_000);
    await w.say(TRIP);
    web = false; await w.sendAgain(); web = true;
    await w.ends();
    socket.drop(); await pass(10_000);
    expect(w.shown(), "after another read of the conversation").toEqual([TRIP, `${TRAIN} (undelivered)`]);
    await w.away(() => w.gateway.switchSession(OTHER));
    expect(w.shown(), "after another conversation").toEqual([TRIP, `${TRAIN} (undelivered)`]);
  });

  it("is not offered beside its own turn when it gets there late, on this page or while another conversation is open", async () => {
    // Of a long turn only the end is read at first.
    for (const [elsewhere, long] of [[false, false], [true, false], [false, true], [true, true]]) {
      setActivePinia(createPinia());
      saved = {};
      const w = await lost();
      const { requestId } = w.gateway.messages.find(({ steer }) => steer)!;
      const late = (): void => { if (!long) keep(CHAT, { role: "user", content: ASKED, requestId }); keep(CHAT, { role: "assistant", content: "Ein Mittagessen.", requestId }); };
      if (elsewhere) await w.away(() => { void w.gateway.switchSession(OTHER); late(); });
      else { late(); socket.drop(); await pass(10_000); }
      expect(w.shown(), `${elsewhere} ${long}`).toEqual(long ? [] : [ASKED]);
      w.gateway.disconnect();
    }
  });
});

describe("a message that did not get there", () => {
  it("is offered where it stands when the page asks for that, and goes out once", async () => {
    const w = await page();
    await w.say(TRIP); await w.ends();
    socket.dead = true;
    let why = "";
    void w.gateway.sendMessage(TRAIN).catch((error: Error) => { why = error.message; w.gateway.offerUnsent(error); });
    await pass(500);
    socket.drop(); await pass(10_000);
    expect([w.shown(), w.gateway.messages.find(({ steer }) => steer)!.steer!.error]).toEqual([[TRIP, `${TRAIN} (undelivered)`], why]);
    await w.sendAgain();
    expect([w.shown(), w.got()]).toEqual([[TRIP, TRAIN], [TRIP, TRAIN]]);
  });

  it("is in the chat on the page only when it stands there itself: neither the same words of before, nor another one that failed", async () => {
    const w = await page();
    const failed: boolean[] = [];
    let last: unknown;
    const say = async (words: string): Promise<void> => { void w.gateway.sendMessage(words).catch((error) => { last = error; failed.push(w.gateway.unsentInChat(error)); }); await pass(500); };
    await say("Weiter"); await w.ends();
    fate = "refused"; await say("Und morgen?");
    expect(failed).toEqual([true]);
    // For whom a conversation is still being made, the one on the page is not theirs.
    [fate, making] = ["taken", []];
    void w.gateway.createSession().catch(() => undefined);
    await say("Weiter");
    socket.drop(); await pass(10_000);
    expect(failed).toEqual([true, false]);
    // And nothing is offered there in its place.
    w.gateway.offerUnsent(last);
    expect(w.shown()).toEqual(["Weiter"]);
    // Nor is one of a conversation that was left meanwhile.
    [fate, making] = ["no reply", null];
    await say("Und übermorgen?");
    void w.gateway.switchSession(OTHER); fate = "taken"; await pass(500);
    socket.drop(); await pass(10_000);
    expect(failed).toEqual([true, false, false]);
  });

  it("is not taken for the one before it that fails with it, or while it still waits for its conversation", async () => {
    const w = await page();
    await w.say(TRIP); await w.ends();
    [fate, making] = ["no reply", []];
    const failed: Record<string, unknown> = {};
    const say = async (words: string): Promise<void> => { void w.gateway.sendMessage(words).catch((error) => { failed[words] = w.gateway.unsentInChat(error); w.gateway.offerUnsent(error); }); await pass(500); };
    await say(TRAIN);
    void w.gateway.createSession().catch(() => undefined);
    await say("Und zurück?");
    socket.drop(); await pass(10_000);
    // The second stands nowhere: whoever sent it has to be told so.
    expect([failed, w.shown()]).toEqual([{ [TRAIN]: true, "Und zurück?": false }, [TRIP, `${TRAIN} (undelivered)`]]);
  });

  it("comes back with its conversation beside the others that did not", async () => {
    const w = await page();
    fate = "refused";
    for (const words of [TRIP, TRAIN]) { void w.gateway.sendMessage(words).catch((error) => { w.gateway.offerUnsent(error); }); await pass(500); }
    fate = "taken";
    await w.away(() => w.gateway.switchSession(OTHER));
    expect(w.shown()).toEqual([`${TRIP} (undelivered)`, `${TRAIN} (undelivered)`]);
  });
});

describe("words that no turn has read", () => {
  it("come back with their conversation, where they stood and only once, and until then no new build takes the page away", async () => {
    const w = await unread();
    const before = w.shown();
    for (const go of [() => w.gateway.switchSession(OTHER), () => w.gateway.leaveSession()]) {
      expect(await w.away(() => { void go(); }), "not in another one").toEqual([]);
      expect(w.shown()).toEqual(before);
    }
    w.gateway.leaveSession(); await pass(500);
    expect(w.gateway.reloadCosts).toBe(true);
    // Its turn had read them after all, and only the reply was lost.
    saved[CHAT]!.splice(1, 0, { id: "m-read", role: "user", content: TRAIN, midTurn: true, steeringId: w.id, requestId: saved[CHAT]![0]!["requestId"], timestamp: new Date().toISOString() });
    void w.gateway.switchSession(CHAT); await pass(500);
    expect([w.shown().filter((one) => one.startsWith(TRAIN)).length, w.gateway.reloadCosts]).toEqual([1, false]);
  });

  it("are offered as long as it has not, also while it runs, and no longer once it has", async () => {
    const w = await page();
    await w.say(TRIP);
    web = false; await w.add(TRAIN); web = true;
    const [offered, { steer, requestId }] = [[TRIP, `${TRAIN} (undelivered)`], w.gateway.messages.find(({ steer }) => steer)!];
    const reads = [["the connection was lost", async () => { socket.drop(); await pass(10_000); }], ["another conversation", () => w.away(() => w.gateway.switchSession(OTHER))]] as const;
    for (const [what, again] of reads) { await again(); expect([w.shown(), w.gateway.isLoading], what).toEqual([offered, true]); }
    saved[CHAT]!.push({ id: "m-read", role: "user", content: TRAIN, midTurn: true, steeringId: steer!.clientId, requestId, timestamp: new Date().toISOString() });
    for (const [what, again] of reads) { await again(); expect(w.shown(), what).toEqual([TRIP, `${TRAIN} (consumed)`]); }
  });

  it("stay as well when the turn they were for has ended while the connection was away", async () => {
    const w = await page();
    await w.say(TRIP);
    web = false; await w.add(TRAIN); web = true;
    socket.drop();
    keep(CHAT, { role: "assistant", content: "Der Plan steht.", requestId: running });
    running = null;
    await pass(10_000);
    expect([w.shown(), w.gateway.isLoading, w.gateway.messages.some(({ content }) => content === "Der Plan steht.")]).toEqual([[TRIP, `${TRAIN} (undelivered)`], false, true]);
  });

  it("wait for whoever wrote them: the next one who signs in here gets none of them, also of a conversation that is not open", async () => {
    for (const [who, there, open] of [["kai", false, true], ["mira", true, true], ["kai", false, false], ["mira", true, false]] as const) {
      setActivePinia(createPinia());
      saved = {};
      const w = await unread();
      if (!open) w.gateway.leaveSession();
      w.gateway.token = ""; await pass(500);
      w.gateway.token = signedIn(who); await pass(5_000);
      if (!open) expect(w.gateway.reloadCosts, who).toBe(there);
      await w.away(() => w.gateway.switchSession(OTHER));
      expect(w.shown().includes(`${TRAIN} (undelivered)`), who).toBe(there);
      w.gateway.disconnect();
    }
  });

  it("are still there for whoever goes elsewhere and is back before the gateway has answered", async () => {
    const w = await unread();
    const before = w.shown();
    takes = { "session.get": 700 };
    void w.gateway.switchSession(OTHER).catch(() => undefined); await pass(200);
    void w.gateway.switchSession(CHAT); await pass(3_000);
    expect(w.shown()).toEqual(before);
  });

  it.each(["deleteSession", "archiveSession"] as const)("are gone with their conversation, open or not, and keep no new build away: %s", async (how) => {
    for (const open of [true, false]) {
      setActivePinia(createPinia());
      saved = {};
      const w = await unread();
      if (!open) w.gateway.leaveSession();
      void w.gateway[how](CHAT); await pass(500);
      expect([w.shown(), w.gateway.reloadCosts]).toEqual([[], false]);
      w.gateway.disconnect();
    }
  });

  it("all come back, also those that the gateway tells of only when their conversation has been left", async () => {
    const w = await page();
    await w.say(TRIP);
    web = false; await w.add(TRAIN); await w.add("Und nicht so früh."); web = true;
    await w.add("Ein Hotel auch.");
    const told = steered;
    expect(await w.away(async () => { await w.gateway.switchSession(OTHER); await w.ends(told); })).toEqual([]);
    expect(w.shown()).toEqual([TRIP, `${TRAIN} (undelivered)`, "Und nicht so früh. (undelivered)", "Ein Hotel auch. (undelivered)"]);
  });

  it("are still there when they are sent again without a connection", async () => {
    const w = await unread();
    socket.drop();
    await w.sendAgain(); await pass(10_000);
    expect(w.shown()).toContain(`${TRAIN} (undelivered)`);
    await w.sendAgain();
    expect(w.got().at(-1)).toBe(TRAIN);
  });
});

it("a message that was stopped before the gateway said anything does not take the next turn with it", async () => {
  const w = await page();
  fate = "no reply";
  await w.say("Was steht heute an?");
  void w.gateway.cancelTurn(); await pass(500);
  fate = "taken";
  await w.say(TRIP); await pass(35_000);
  expect([w.got(), w.gateway.isLoading, running]).toEqual([[TRIP], true, opened[0]!["requestId"]]);
});

it("nor when the connection breaks before the gateway has said anything", async () => {
  const w = await page();
  fate = "no reply";
  await w.say("Was steht heute an?");
  void w.gateway.cancelTurn(); await pass(500);
  fate = "taken";
  await w.say(TRIP);
  socket.drop(); await pass(0);
  expect([w.gateway.isLoading, w.gateway.messages.filter(({ role }) => role === "assistant").map(({ content }) => content).join(" ")]).toEqual([true, expect.not.stringContaining("onnection closed")]);
  await pass(10_000);
  expect([w.got(), w.gateway.isLoading, running]).toEqual([[TRIP], true, opened[0]!["requestId"]]);
});

it("a message with a file typed after another one while a conversation is being made goes into that one, with its file", async () => {
  const { gateway } = await page();
  const file = { type: "image", filename: "beleg.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" } as ChatAttachment;
  void gateway.createSession();
  void gateway.sendMessage(TRIP).catch(() => undefined);
  void gateway.sendMessage("Hier ist der Beleg.", undefined, undefined, [file]).catch(() => undefined);
  await pass(1_000);
  expect(opened.map(({ sessionId, message, attachments }) => [sessionId, message, (attachments as unknown[] | undefined)?.length ?? 0])).toEqual([["sess-invented-0003", TRIP, 0], ["sess-invented-0003", "Hier ist der Beleg.", 1]]);
  // The next one that is made is another. Both are in the list.
  void gateway.createSession(); await pass(500);
  expect([gateway.currentSessionId, gateway.sessions.map(({ id }) => id)]).toEqual(["sess-invented-0004", expect.arrayContaining(["sess-invented-0003", "sess-invented-0004"])]);
});

it("words typed after a message while a conversation is being made are added to the turn that it opens there", async () => {
  const { gateway } = await page();
  void gateway.createSession();
  for (const words of [TRIP, TRAIN]) void gateway.sendMessage(words).catch(() => undefined);
  await pass(1_000);
  expect([opened.map(({ sessionId, message }) => [sessionId, message]), steered.map(({ message }) => message)]).toEqual([[["sess-invented-0003", TRIP]], [TRAIN]]);
});

it("a message with a file is for the conversation that was wanted when it was written: the new one that is being made, else the one on the page", async () => {
  const { gateway } = await page();
  expect(await gateway.chatToWriteIn()).toBe(CHAT);
  making = [];
  void gateway.createSession();
  const next = gateway.chatToWriteIn();
  // One whose file was read in the conversation on the page goes out there, whatever is being made by then.
  const put = await gateway.appendPendingUserMessage("Was steht auf dem Beleg?", []);
  expect([gateway.currentSessionId, gateway.messages.map(({ id }) => id)]).toEqual([CHAT, [put]]);
  making[0]!(); await pass(500);
  expect([await next, gateway.currentSessionId, made]).toEqual(["sess-invented-0003", "sess-invented-0003", 1]);
  // Where there is none, one is made for it.
  making = null;
  for (const [write, there] of [[() => gateway.chatToWriteIn(), 0], [() => gateway.appendPendingUserMessage("Hier ist er.", []), 1]] as const) {
    gateway.leaveSession();
    void write(); await pass(500);
    expect([gateway.currentSessionId, gateway.messages.length]).toEqual([`sess-invented-000${2 + made}`, there]);
  }
  expect(made).toBe(3);
});

it("a new conversation is there as soon as it is made: a message waits for no list of them all, and nothing fails with that", async () => {
  const { gateway, say } = await page();
  takes = { "session.list": 999_999 };
  const chat = gateway.createSession();
  await say(TRIP);
  expect([await chat, opened.map(({ sessionId, message }) => [sessionId, message])]).toEqual(["sess-invented-0003", [["sess-invented-0003", TRIP]]]);
  socket.drop(); await pass(500);
});

it("a conversation that is opened with a double click stands there once", async () => {
  const w = await page();
  await w.say(TRIP); await w.ends(); await w.say("Was kostet das?"); await w.ends();
  void w.gateway.switchSession(OTHER); await pass(500);
  takes = { "session.get": 600 };
  for (let click = 0; click < 2; click += 1) { void w.gateway.switchSession(CHAT).catch(() => undefined); await pass(150); }
  await pass(3_000);
  expect(w.gateway.messages.map(({ content }) => content)).toEqual([TRIP, "Der Plan steht.", "Was kostet das?", "Der Plan steht."]);
});
