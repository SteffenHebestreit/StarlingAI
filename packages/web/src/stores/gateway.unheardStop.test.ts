import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { useGatewayStore } from "./gateway";
import { useNotificationStore } from "./notifications";

/**
 * A Stop that nobody could be told of. The page said "cancelled by user" all the same, and the turn went on:
 * with the assistant at work on somebody's computer, that is the one thing the page must not get wrong.
 */

type Data = Record<string, unknown>;
type Sent = { id: string; method: string; params?: Data };
const CHAT = "sess-invented-0001";
const OTHER = "sess-invented-0002";

/** The network is there; without the first the page's connection comes to nothing, without the second no other request. */
let online = { socket: true, web: true };
/** Each new connection gives out before it has answered anything. */
let givesOut = false;
/** How long one takes until it is there. */
let opensAfter = 0;
/** The turn that runs, those the gateway remembers, and what is in the transcript. */
let running: string | null = null;
let remembered: string[] = [];
let saved: Data[] = [];
let posts: string[] = [];
let sockets: Socket[] = [];
/** What the gateway says to a Stop instead: no, or nothing at all. */
let stopIs: "taken" | "refused" | "lost" = "taken";
/** A request over the web that finds nobody hangs, until it is let go. */
let hanging: Array<() => void> | null = null;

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
    const begin = (): void => {
      if (this.readyState === Socket.CLOSED) return;
      if (!online.socket) {
        this.drop();
        return;
      }
      this.readyState = Socket.OPEN;
      this.onopen?.();
      this.push({ type: "hello-ok", data: { sessions: [session, { ...session, id: OTHER }], serverNow: Date.now() } });
    };
    if (opensAfter > 0) setTimeout(begin, opensAfter);
    else queueMicrotask(begin);
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as Sent;
    this.sent.push(frame);
    const stop = frame.method === "chat.cancel";
    if (this.dead || (stop && stopIs === "lost")) return;
    const answer = stop && stopIs === "refused" ? { ok: false, error: "Forbidden: chat.cancel requires role operator" } : { ok: true, payload: replyTo(frame) };
    queueMicrotask(() => this.push({ type: "rpc.response", id: frame.id, ...answer }));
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
  if (method === "session.get" && params!["sessionId"] === OTHER) return { session: { ...session, id: OTHER }, transcript: [], totalMessages: 0, serverNow: Date.now(), activeTurn: false };
  if (method === "session.get") return { session, transcript: saved, totalMessages: saved.length, serverNow: Date.now(), activeTurn: running !== null, ...(running ? { activeTurnRequestId: running } : {}) };
  return method === "gateway.status" ? { activeTurn: running !== null } : {};
}

const signedIn = (sub: string, as = "signature"): string => `head.${btoa(JSON.stringify({ sub }))}.${as}`;
const pass = async (ms: number): Promise<void> => { for (let gone = 0; gone <= ms; gone += 500) { await vi.advanceTimersByTimeAsync(Math.min(500, ms - gone)); await nextTick(); } };

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setActivePinia(createPinia());
  [online, running, remembered, saved, posts, sockets, stopIs, hanging, opensAfter] = [{ socket: true, web: true }, null, [], [], [], [], "taken", null, 0];
  vi.stubGlobal("navigator", { language: "en" });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
    if (hanging && String(url).endsWith("/stop")) await new Promise<void>((done) => { hanging!.push(done); });
    if (!online.web) throw new TypeError("Failed to fetch");
    if (init?.method === "POST") posts.push(String(url));
    // The turn itself goes on: its specialists are asked to hand back what they have (core: gateway/index.ts).
    const body = String(url).endsWith("/stop") ? { stopping: running !== null, active: running !== null, mode: "graceful" } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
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

  it("dials at once: the network can be back, and the page's own next try half a minute away", async () => {
    const { gateway, turn, told } = await working();
    online = { socket: false, web: false };
    sockets.at(-1)!.drop();
    await pass(60_000);
    online = { socket: true, web: true };
    void gateway.cancelTurn();
    await pass(100);
    expect([told(), running, gateway.isLoading]).toEqual([[turn], null, false]);
  });

  it("dials once, however long that takes", async () => {
    const { gateway, turn, told } = await working();
    online = { socket: false, web: false };
    sockets.at(-1)!.drop();
    await pass(60_000);
    [online, opensAfter] = [{ socket: true, web: false }, 3_000];
    const before = sockets.length;
    void gateway.cancelTurn();
    await pass(4_000);
    expect([sockets.length - before, told(), running, gateway.isLoading]).toEqual([1, [turn], null, false]);
  });

  it("is told just the same when nobody had noticed yet that the line is dead", async () => {
    const { gateway, turn, told } = await working();
    sockets.at(-1)!.dead = true;
    void gateway.cancelTurn();
    // Half a minute without an answer, and the line is looked at at once: of a turn that is only silent nobody asks for up to two.
    await pass(42_000);
    expect([told(), running, gateway.isLoading, gateway.stopUnheard]).toEqual([[turn, turn], null, false, false]);
  });

  it("waits as well where the gateway can still be asked over the web, which only tells the turn's specialists", async () => {
    const { gateway, turn, back, says } = await working();
    online = { socket: false, web: true };
    sockets.at(-1)!.drop();
    await pass(500);
    await gateway.cancelTurn();
    expect([posts, gateway.stopUnheard, gateway.isLoading, running]).toEqual([[expect.stringMatching(/\/stop$/)], true, true, turn]);
    expect(says()).not.toMatch(/cancelled|angehalten/i);
    await back();
    expect([gateway.stopUnheard, gateway.isLoading, running]).toEqual([false, false, null]);
    expect(says()).toMatch(/Von dir angehalten/);
  });

  it("waits for nothing when the gateway says over the web that no turn runs there", async () => {
    const { gateway, turn, back, says } = await working();
    online = { socket: false, web: true };
    sockets.at(-1)!.drop();
    await pass(500);
    running = null;
    saved.push({ id: "m-2", role: "assistant", content: "Das Archiv ist aufgeräumt.", requestId: turn, timestamp: new Date().toISOString() });
    await gateway.cancelTurn();
    expect(gateway.stopUnheard).toBe(false);
    await back();
    expect([says(), gateway.isLoading]).toEqual([expect.stringMatching(/Das Archiv ist aufgeräumt\.(?!.*(cancelled|angehalten))/i), false]);
  });

  it("goes out on a connection that is back before the request over the web has come to nothing", async () => {
    const { gateway, turn, told } = await working();
    hanging = [];
    sockets.at(-1)!.drop();
    await pass(500);
    const stop = gateway.cancelTurn();
    await pass(10_000);
    expect([hanging.length, gateway.connected, gateway.isLoading, running, told()]).toEqual([1, true, false, null, [turn]]);
    online = { socket: true, web: false };
    hanging[0]!();
    await stop;
    await pass(5_000);
    expect([gateway.stopUnheard, told()]).toEqual([false, [turn]]);
  });

  it("is not forgotten when another conversation is opened before anybody has noticed that the line is dead", async () => {
    const { gateway, turn, back, told } = await working();
    sockets.at(-1)!.dead = true;
    online = { socket: false, web: false };
    void gateway.cancelTurn();
    await pass(3_000);
    void gateway.switchSession(OTHER).catch(() => undefined);
    await pass(3_000);
    sockets.at(-1)!.drop();
    await pass(1_000);
    const before = told().length;
    await back();
    expect([told().slice(before), running]).toEqual([[turn], null]);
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

  it("is asked for once more when only its answer is lost, over the connection that is there", async () => {
    const { gateway, turn, told, says } = await working();
    stopIs = "lost";
    void gateway.cancelTurn();
    await pass(29_000);
    expect([told(), gateway.stopUnheard, running]).toEqual([[turn], false, turn]);
    stopIs = "taken";
    await pass(3_000);
    expect([told(), running, gateway.isLoading, gateway.stopUnheard, sockets.length]).toEqual([[turn, turn], null, false, false, 1]);
    expect(says()).toMatch(/Von dir angehalten/);
  });

  it("waits for no connection when the gateway refuses it, at once or later: whoever pressed it hears why", async () => {
    const { gateway, turn, stopWithout, back, told } = await working();
    stopIs = "refused";
    await expect(gateway.cancelTurn()).rejects.toThrow("Forbidden: chat.cancel requires role operator");
    expect([gateway.stopUnheard, gateway.isLoading, running]).toEqual([false, true, turn]);
    expect(useNotificationStore().items, "the page says it where they pressed").toEqual([]);
    await stopWithout();
    expect(gateway.stopUnheard).toBe(true);
    const before = told().length;
    await back();
    expect([told().slice(before), gateway.stopUnheard, gateway.isLoading, running]).toEqual([[turn], false, true, turn]);
    // By then they may be looking elsewhere.
    expect(useNotificationStore().items).toEqual([expect.objectContaining({ title: "Not stopped: the turn goes on", message: expect.stringContaining("chat.cancel requires role operator"), sticky: true })]);
  });

  it("tells of no refusal for a turn that is not theirs to follow any more", async () => {
    const { gateway, turn, stopWithout, back } = await working();
    stopIs = "refused";
    await stopWithout();
    await gateway.sendMessage("Lass es doch").catch(() => undefined);
    await back();
    expect([running, useNotificationStore().items.filter(({ title }) => title.startsWith("Not stopped"))]).toEqual([turn, []]);
  });

  it.each(["at once", "later"])("changes nothing for what was added to the turn when it is refused %s: that goes out once the turn has ended by itself", async (when) => {
    const { gateway, turn, stopWithout, back } = await working();
    void gateway.steerRunningTurn("Und den Keller auch");
    await pass(500);
    stopIs = "refused";
    if (when === "later") {
      await stopWithout();
      await back();
    } else await expect(gateway.cancelTurn()).rejects.toThrow("Forbidden");
    running = null;
    saved.push({ id: "m-2", role: "assistant", content: "Das Archiv ist aufgeräumt.", requestId: turn, timestamp: new Date().toISOString() });
    sockets.at(-1)!.push({ type: "status", data: { status: "ok", requestId: turn, response: "Das Archiv ist aufgeräumt." } });
    await pass(10_000);
    expect(sockets.flatMap(({ sent }) => sent.flatMap(({ method, params }) => (method === "chat.send" ? [params!["message"]] : [])))).toEqual(["Räum das Archiv auf", "Und den Keller auch"]);
  });

  it("goes to its conversation for a turn that another gateway runs, and is said to have been heard there", async () => {
    const { gateway, says } = await working();
    gateway.disconnect();
    // The page is loaded anew, and follows the turn by reading.
    setActivePinia(createPinia());
    [posts, sockets, remembered] = [[], [], []];
    const later = useGatewayStore();
    Object.assign(later, { token: signedIn("mira"), wsUrl: "ws://gw.invalid/ws" });
    later.connect();
    await pass(500);
    await later.switchSession(CHAT);
    expect(later.isLoading).toBe(true);
    await later.cancelTurn();
    expect([posts, later.isLoading, later.stopUnheard]).toEqual([[expect.stringMatching(/\/stop$/)], false, false]);
    expect(later.messages.at(-1)!.content).toMatch(/angehalten/);
    expect(says()).not.toMatch(/angehalten/);
    later.disconnect();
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
    expect([told().slice(before), running], "their sign-in had run out in between").toEqual([[turn], null]);
  });
});
