import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { useGatewayStore } from "./gateway";

/**
 * A Stop that nobody could be told of. The page said "cancelled by user" all the same, and the turn went on:
 * with the assistant at work on somebody's computer, that is the one thing the page must not get wrong.
 */

type Data = Record<string, unknown>;
type Sent = { id: string; method: string; params?: Data };
const CHAT = "sess-invented-0001";

/** The network is there; without the first the page's connection comes to nothing, without the second no other request. */
let online = { socket: true, web: true };
/** Each new connection gives out before it has answered anything. */
let givesOut = false;
/** The turn that runs, those the gateway remembers, and what is in the transcript. */
let running: string | null = null;
let remembered: string[] = [];
let saved: Data[] = [];
let posts: string[] = [];
let sockets: Socket[] = [];

class Socket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = Socket.CONNECTING;
  sent: Sent[] = [];
  /** Nothing comes back, and nobody has said that the network is gone. */
  dead = givesOut;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    sockets.push(this);
    queueMicrotask(() => {
      if (!online.socket) {
        this.drop();
        return;
      }
      this.readyState = Socket.OPEN;
      this.onopen?.();
      this.push({ type: "hello-ok", data: { sessions: [session], serverNow: Date.now() } });
    });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as Sent;
    this.sent.push(frame);
    if (this.dead) return;
    const payload = replyTo(frame);
    queueMicrotask(() => this.push({ type: "rpc.response", id: frame.id, ok: true, payload }));
  }
  close(): void { this.readyState = Socket.CLOSED; }
  drop(): void { this.readyState = Socket.CLOSED; this.onclose?.({ code: 1006 }); }
  push(message: unknown): void { if (this.readyState === Socket.OPEN) this.onmessage?.({ data: JSON.stringify(message) }); }
}

const session = { id: CHAT, channel: "webchat", createdAt: "", updatedAt: "", turns: 1, messageCount: 1 };
function replyTo({ method, params }: Sent): unknown {
  if (method === "chat.send") {
    running = String(params!["requestId"]);
    remembered.push(running);
    saved = [{ id: "m-1", role: "user", content: params!["message"], requestId: running, timestamp: new Date().toISOString() }];
    return { accepted: true };
  }
  if (method === "chat.cancel") {
    const cancelled = running !== null && running === params!["requestId"] && remembered.includes(running);
    if (cancelled) running = null;
    return { cancelled, known: remembered.includes(String(params!["requestId"])) };
  }
  if (method === "session.get") return { session, transcript: saved, totalMessages: saved.length, serverNow: Date.now(), activeTurn: running !== null, ...(running ? { activeTurnRequestId: running } : {}) };
  return method === "gateway.status" ? { activeTurn: running !== null } : {};
}

const signedIn = (sub: string, as = "signature"): string => `head.${btoa(JSON.stringify({ sub }))}.${as}`;
const pass = async (ms: number): Promise<void> => { for (let gone = 0; gone <= ms; gone += 500) { await vi.advanceTimersByTimeAsync(Math.min(500, ms - gone)); await nextTick(); } };

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setActivePinia(createPinia());
  [online, running, remembered, saved, posts, sockets] = [{ socket: true, web: true }, null, [], [], [], []];
  vi.stubGlobal("navigator", { language: "en" });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
    if (!online.web) throw new TypeError("Failed to fetch");
    const stop = String(url).endsWith("/stop");
    if (init?.method === "POST") posts.push(String(url));
    if (stop) running = null;
    return new Response(JSON.stringify(stop ? { stopping: true } : {}), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => { useGatewayStore().disconnect(); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** A page with a turn that runs. */
async function working() {
  const gateway = useGatewayStore();
  Object.assign(gateway, { token: signedIn("mira"), wsUrl: "ws://gw.invalid/ws", currentSessionId: CHAT });
  gateway.connect();
  await pass(500);
  void gateway.sendMessage("Räum das Archiv auf");
  await pass(500);
  const turn = running!;
  return {
    gateway, turn,
    /** Without a network, the Stop is pressed. */
    async stopWithout() {
      online = { socket: false, web: false };
      sockets.at(-1)!.drop();
      await pass(500);
      await gateway.cancelTurn();
    },
    /** The network is back; what the page asks over the first connection from then on. */
    async back(): Promise<Array<[string, unknown]>> {
      const known = sockets.length;
      online = { socket: true, web: true };
      await pass(60_000);
      return sockets.slice(known).find(({ sent }) => sent.length > 0)!.sent.map(({ method, params }) => [method, params?.["requestId"] ?? params?.["sessionId"]]);
    },
    told: () => sockets.flatMap(({ sent }) => sent.filter(({ method }) => method === "chat.cancel").map(({ params }) => params!["requestId"])),
    says: () => gateway.messages.map(({ content, statusText }) => content || statusText || "").join(" | "),
  };
}

describe("a Stop without a connection", () => {
  it("is said to wait, and stops the turn as soon as the connection is back, before the page reads anything", async () => {
    const { gateway, turn, stopWithout, back, says } = await working();
    await stopWithout();
    expect([gateway.stopUnheard, gateway.isLoading, running]).toEqual([true, true, turn]);
    expect(says()).not.toMatch(/cancelled|angehalten/i);
    const asked = await back();
    expect(asked[0]).toEqual(["chat.cancel", turn]);
    expect(asked.map(([method]) => method).indexOf("session.get")).toBeGreaterThan(0);
    expect([gateway.stopUnheard, gateway.isLoading, running]).toEqual([false, false, null]);
    expect(says()).toMatch(/Von dir angehalten/);
    expect(says(), "it is no turn that was lost").not.toMatch(/dropped|could not be recovered/);
    expect(posts.filter((url) => url.endsWith("/stop")), "whatever runs in the conversation by then may be another").toEqual([]);
  });

  it("is told just the same when nobody had noticed yet that the line is dead", async () => {
    const { gateway, turn, told } = await working();
    sockets.at(-1)!.dead = true;
    void gateway.cancelTurn();
    // Half a minute without an answer, and the line is looked at at once: of a turn that is only silent nobody asks for up to two.
    await pass(42_000);
    expect([told(), running, gateway.isLoading, gateway.stopUnheard]).toEqual([[turn, turn], null, false, false]);
  });

  it("stops the turn at once where the gateway can still be asked in another way", async () => {
    const { gateway, says } = await working();
    online = { socket: false, web: true };
    sockets.at(-1)!.drop();
    await pass(500);
    await gateway.cancelTurn();
    expect([gateway.stopUnheard, gateway.isLoading, running]).toEqual([false, false, null]);
    expect(says()).toMatch(/Von dir angehalten/);
  });

  it("waits for the next connection when the one it is told over is lost as well", async () => {
    const { gateway, turn, stopWithout, back, told } = await working();
    await stopWithout();
    [online, givesOut] = [{ socket: true, web: true }, true];
    await pass(10_000);
    expect([told(), running, gateway.connected]).toEqual([[turn], turn, true]);
    givesOut = false;
    sockets.at(-1)!.drop();
    await nextTick();
    expect([gateway.stopUnheard, gateway.isLoading]).toEqual([true, true]);
    await back();
    expect([told(), running, gateway.isLoading, gateway.stopUnheard]).toEqual([[turn, turn], null, false, false]);
  });

  it("does not take away an answer that came meanwhile", async () => {
    const { gateway, turn, stopWithout, back, says } = await working();
    await stopWithout();
    running = null;
    saved.push({ id: "m-2", role: "assistant", content: "Das Archiv ist aufgeräumt.", requestId: turn, timestamp: new Date().toISOString() });
    await back();
    expect(says()).toContain("Das Archiv ist aufgeräumt.");
    expect(says()).not.toMatch(/cancelled|angehalten/i);
    expect([gateway.isLoading, gateway.stopUnheard]).toEqual([false, false]);
  });

  it("shows a turn the gateway does not know as it is there: gone, or run by another one, where it can be stopped once more", async () => {
    for (const runs of [false, true]) {
      setActivePinia(createPinia());
      [posts, sockets, online] = [[], [], { socket: true, web: true }];
      const { gateway, stopWithout, back, says } = await working();
      await stopWithout();
      remembered = [];
      if (!runs) running = null;
      await back();
      expect([gateway.isLoading, gateway.stopUnheard, posts.filter((url) => url.endsWith("/stop"))]).toEqual([runs, false, []]);
      expect(says()).not.toMatch(/cancelled|angehalten/i);
      gateway.disconnect();
    }
  });

  it("is told all the same when another message has taken that turn's place on the page, which says nothing of waiting any more", async () => {
    const { gateway, turn, stopWithout, back, told } = await working();
    await stopWithout();
    await gateway.sendMessage("Lass es doch").catch(() => undefined);
    expect([gateway.stopUnheard, gateway.isLoading, running]).toEqual([false, false, turn]);
    const before = told().length;
    await back();
    expect([told().slice(before), running]).toEqual([[turn], null]);
  });

  it("is spoken of in the chat beside each of its two Stop buttons: the bay is folded away while a question waits", () => {
    const chat = readFileSync(new URL("../pages/Chat.vue", import.meta.url), "utf8");
    expect(chat).toContain('<p v-if="gateway.stopUnheard"');
    expect(chat).toMatch(/const composerNote = computed\(\(\) => \(gateway\.stopUnheard\s+\? \{ text: chatText\.stopWaits\(uiLanguage\)/);
    expect(chat).toContain(">{{ composerNote.text }}<");
  });

  it("is the wish of whoever pressed it: nobody else's sign-in stops anything, and a new one of their own still does", async () => {
    for (const [next, stops] of [[signedIn("kai"), false], [signedIn("mira", "renewed"), true]] as const) {
      setActivePinia(createPinia());
      [sockets, online] = [[], { socket: true, web: true }];
      const { gateway, turn, stopWithout, back, told } = await working();
      await stopWithout();
      const before = told().length;
      gateway.token = next;
      await pass(500);
      await back();
      expect([told().slice(before), running]).toEqual(stops ? [[turn], null] : [[], turn]);
      gateway.disconnect();
    }
    setActivePinia(createPinia());
    [sockets, online] = [[], { socket: true, web: true }];
    const { gateway, stopWithout, back, told, turn } = await working();
    await stopWithout();
    const before = told().length;
    gateway.token = "";
    await pass(500);
    gateway.token = signedIn("mira");
    await back();
    expect([told().slice(before), running], "signed out in between").toEqual([[], turn]);
  });
});
