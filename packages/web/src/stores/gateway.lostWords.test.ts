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
let fate: "taken" | "refused" | "lost with the connection" | "taken, and the reply lost" | "no reply" = "taken";
let web = true;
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
    const answer = what === "taken" || what === "taken, and the reply lost" ? { ok: true, payload: replyTo(frame) } : { ok: false, error: "The disk is full" };
    queueMicrotask(() => {
      if (what === "lost with the connection" || what === "taken, and the reply lost") this.drop();
      else this.push({ type: "rpc.response", id: frame.id, ...answer });
    });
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
    keep(chat, { role: "user", content: params["displayContent"] ?? params["message"], requestId: running });
    return { accepted: true };
  }
  if (method === "session.create") return { sessionId: "sess-invented-0003" };
  if (method === "session.list") return [session(CHAT), session(OTHER)];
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
  [running, saved, opened, fate, web, steered] = [null, {}, [], "taken", true, []];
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
    return gateway.messages.filter(({ role }) => role === "user").map(({ content, steer }) => (steer ? `${content} (${steer.state})` : content));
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

  it("are not offered beside the turn they opened when only the reply was lost", async () => {
    const w = await page();
    await w.say(TRIP); await w.add(TRAIN);
    fate = "taken, and the reply lost";
    await w.ends(steered); await pass(10_000);
    expect([w.shown(), w.got(), w.gateway.isLoading]).toEqual([[TRIP, TRAIN], [TRIP, TRAIN], true]);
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

  it("is not offered beside its own turn when it gets there late, on this page or while another conversation is open", async () => {
    for (const elsewhere of [false, true]) {
      setActivePinia(createPinia());
      saved = {};
      const w = await lost();
      const { requestId } = w.gateway.messages.find(({ steer }) => steer)!;
      const late = (): void => { keep(CHAT, { role: "user", content: ASKED, requestId }); keep(CHAT, { role: "assistant", content: "Ein Mittagessen.", requestId }); };
      if (elsewhere) await w.away(() => { void w.gateway.switchSession(OTHER); late(); });
      else { late(); socket.drop(); await pass(10_000); }
      expect(w.shown()).toEqual([ASKED]);
      w.gateway.disconnect();
    }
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

  it("wait for whoever wrote them: the next one who signs in here gets none of them", async () => {
    for (const [who, there] of [["kai", false], ["mira", true]] as const) {
      setActivePinia(createPinia());
      saved = {};
      const w = await unread();
      w.gateway.token = ""; await pass(500);
      w.gateway.token = signedIn(who); await pass(5_000);
      await w.away(() => w.gateway.switchSession(OTHER));
      expect(w.shown().includes(`${TRAIN} (undelivered)`), who).toBe(there);
      w.gateway.disconnect();
    }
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

it("a message with a file that is put on the page while a new conversation is being made belongs to that one", async () => {
  const { gateway } = await page();
  void gateway.createSession();
  const put = gateway.appendPendingUserMessage("Was steht auf dem Beleg?", []);
  await pass(500);
  expect([gateway.currentSessionId, gateway.messages.map(({ id }) => id)]).toEqual(["sess-invented-0003", [await put]]);
});
