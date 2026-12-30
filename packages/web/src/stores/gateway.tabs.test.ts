import { afterEach, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { createPinia, disposePinia, setActivePinia, type Pinia } from "pinia";
import { loginModalState } from "@/composables/loginModal";

/** Two tabs of one browser share what is stored in it: the sign-in, but not which chat is on screen. */
const browser = vi.hoisted(() => {
  class Storage {
    readonly stored = new Map<string, string>();
    getItem(key: string) { return this.stored.get(key) ?? null; }
    setItem(key: string, value: string) { this.stored.set(key, value); }
    removeItem(key: string) { this.stored.delete(key); }
  }
  class StorageEvent extends Event {
    constructor(type: string, init: object) { super(type); Object.assign(this, init); }
  }
  const localStorage = new Storage();
  const { stored } = localStorage;
  const window = Object.assign(new EventTarget(), { localStorage, sessionStorage: new Storage(), location: { protocol: "https:", host: "starling.invalid" } });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible", createElement: () => ({}) });
  Object.assign(globalThis, { window, document, localStorage, Storage, StorageEvent });
  return {
    window,
    /** A tab opens, or goes on with what it had stored itself: it was reloaded. */
    tab: (own = new Storage()) => { window.sessionStorage = own; return own; },
    /** The other tab writes, and the browser tells this one. */
    fromOtherTab(key: string, newValue: string) {
      const event = new StorageEvent("storage", { key, newValue, oldValue: stored.get(key) ?? null, storageArea: localStorage });
      stored.set(key, newValue);
      window.dispatchEvent(event);
    },
  };
});

/** A gateway that greets with its chats, and replies with what was said in one. */
let chats: Array<{ id: string; archivedAt?: string; resumable?: boolean }> = [];
type Sent = { id: string; method: string; params?: Record<string, unknown> };
let sent: Sent[] = [];
/** The sign-in each connection was opened with. */
let signIns: Array<string | null> = [];
let connection: Socket;
let reachable = true;
class Socket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  readyState = Socket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(url: URL) {
    signIns.push(url.searchParams.get("token"));
    connection = this;
    queueMicrotask(() => {
      if (!reachable) {
        this.readyState = 3;
        this.onclose?.({ code: 1006 });
        return;
      }
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "hello-ok", data: { sessions: chats } }) });
    });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as Sent;
    sent.push(frame);
    if (frame.method === "notifications.subscribe") {
      queueMicrotask(() => { this.onmessage?.({ data: JSON.stringify({ type: "rpc.response", id: frame.id, ok: true, payload: { subscribed: true, at: "2026-01-01T08:00:00Z" } }) }); });
    }
    if (frame.method === "chat.send") queueMicrotask(() => { this.onmessage?.({ data: JSON.stringify({ type: "rpc.response", id: frame.id, ok: true, payload: { accepted: true } }) }); });
    if (frame.method !== "session.get") return;
    const session = chats.find(({ id }) => id === frame.params?.["sessionId"]);
    const payload = { session, transcript: [{ id: "ask", role: "user", content: "Wann ist die Probe?", timestamp: "2026-01-01T00:00:00Z" }], totalMessages: 1, activeTurn: false };
    queueMicrotask(() => { this.onmessage?.({ data: JSON.stringify({ type: "rpc.response", id: frame.id, ok: true, payload }) }); });
  }
  close(): void {}
}
/** Those that are open: each of them hears of what another writes. */
const pages: Pinia[] = [];
const close = (): void => { for (const page of pages.splice(0)) disposePinia(page); };
afterEach(() => { close(); vi.unstubAllGlobals(); });

const { useGatewayStore } = await import("./gateway");
/** The store as a page that just loaded has it. */
function loaded() {
  const page = createPinia();
  pages.push(page);
  setActivePinia(page);
  return useGatewayStore();
}

it("keeps the chat it shows when another tab opens a different one, through a reload too", async () => {
  const thisTab = browser.tab();
  const gateway = loaded();
  gateway.currentSessionId = "chat-of-this-tab";
  await nextTick();

  browser.fromOtherTab("gc_token", "signed-in-there");
  browser.fromOtherTab("gc_current_session_id", "chat-of-the-other-tab");
  await nextTick();
  expect(gateway.token).toBe("signed-in-there");
  expect(gateway.currentSessionId).toBe("chat-of-this-tab");

  browser.tab(thisTab);
  expect(loaded().currentSessionId).toBe("chat-of-this-tab");
  // A tab that opens begins with the last chat opened in any.
  browser.tab();
  expect(loaded().currentSessionId).toBe("chat-of-the-other-tab");
});

it("hands the chat it opened to a tab that opens later", async () => {
  browser.tab();
  loaded().currentSessionId = "opened-here-last";
  await nextTick();
  browser.tab();
  expect(loaded().currentSessionId).toBe("opened-here-last");
});

/** This tab had chat-x on screen and is reloaded; the gateway has these chats by now. */
async function reloadedAt(now: typeof chats) {
  const thisTab = browser.tab();
  loaded().currentSessionId = "chat-x";
  await nextTick();
  close();
  browser.tab(thisTab);
  chats = now;
  sent = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async () => new Response("{}"));
  const gateway = loaded();
  gateway.token = "t0k";
  gateway.connect();
  await vi.waitFor(() => expect(gateway.connected).toBe(true));
  return gateway;
}

it.each([
  ["put away in another tab", [{ id: "chat-x", archivedAt: "2026-01-01T00:00:00Z" }, { id: "chat-y" }]],
  ["deleted there", [{ id: "chat-y" }]],
])("does not come back to a chat that was %s: it would take no message", async (_what, open) => {
  const gateway = await reloadedAt(open);
  expect(gateway.currentSessionId).toBeNull();
  gateway.disconnect();
});

it("still tells of a Stop that waited for the connection when it was reloaded meanwhile, unless somebody else has signed in", async () => {
  const keyOf = (sub: string, as: string): string => `head.${btoa(JSON.stringify({ sub }))}.${as}`;
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async () => { throw new TypeError("Failed to fetch"); });
  const thisTab = browser.tab();
  chats = [{ id: "chat-x" }];
  sent = [];
  browser.window.localStorage.setItem("gc_token", keyOf("mira", "first-signature"));
  const gateway = loaded();
  gateway.currentSessionId = "chat-x";
  gateway.connect();
  await vi.waitFor(() => expect(gateway.connected).toBe(true));
  void gateway.sendMessage("Räum das Archiv auf").catch(() => undefined);
  await vi.waitFor(() => expect(sent.map(({ method }) => method)).toContain("chat.send"));
  await nextTick();
  const turn = sent.find(({ method }) => method === "chat.send")!.params!["requestId"];
  reachable = false;
  Object.assign(connection, { readyState: 3 }).onclose?.({ code: 1006 });
  await gateway.cancelTurn();
  expect(gateway.stopUnheard).toBe(true);
  await nextTick();
  expect([...thisTab.stored.values()].join(), "whose it is stands beside it, and no key").not.toContain("signature");
  gateway.disconnect();
  close();
  reachable = true;
  for (const [who, signsInOnThePage, told] of [["kai", false, []], ["mira", false, [turn]], ["mira", true, [turn]]] as const) {
    const tab = browser.tab();
    for (const [key, value] of thisTab.stored) tab.setItem(key, value);
    const key = keyOf(who, "second-signature");
    if (signsInOnThePage) browser.window.localStorage.removeItem("gc_token");
    else browser.window.localStorage.setItem("gc_token", key);
    sent = [];
    const page = loaded();
    if (signsInOnThePage) { page.token = key; await nextTick(); }
    page.connect();
    await vi.waitFor(() => expect(sent.map(({ method }) => method)).toContain("session.get"));
    expect(sent.filter(({ method }) => method === "chat.cancel").map(({ params }) => params!["requestId"]), who).toEqual(told);
    page.disconnect();
    close();
  }
  browser.window.localStorage.removeItem("gc_token");
});

it("comes back to a chat the gateway only parked, as after a turn that ran out of time: the next message continues it", async () => {
  const gateway = await reloadedAt([{ id: "chat-x", archivedAt: "2026-01-01T00:00:00Z", resumable: true }, { id: "chat-y" }]);
  await vi.waitFor(() => expect(gateway.messages.map(({ content }) => content)).toEqual(["Wann ist die Probe?"]));
  expect(gateway.currentSessionId).toBe("chat-x");
  void gateway.sendMessage("Und wo?").catch(() => undefined);
  await vi.waitFor(() => expect(sent.find(({ method }) => method === "chat.send")?.params).toMatchObject({ sessionId: "chat-x", message: "Und wo?" }));
  gateway.disconnect();
});

it("keeps one that is put away while it is on screen", async () => {
  browser.tab();
  chats = [{ id: "chat-x", archivedAt: "2026-01-01T00:00:00Z" }];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async () => new Response("{}"));
  const gateway = loaded();
  gateway.token = "t0k";
  gateway.currentSessionId = "chat-x";
  await gateway.appendPendingUserMessage("Wann ist die Probe?");
  gateway.connect();
  await vi.waitFor(() => expect(gateway.connected).toBe(true));
  expect(gateway.currentSessionId).toBe("chat-x");
  expect(gateway.messages).toHaveLength(1);
  gateway.disconnect();
});

it("goes on with the newer sign-in of another tab when its own has run out, and is signed out only without one", async () => {
  const gateway = await reloadedAt([]);
  signIns = [];
  browser.fromOtherTab("gc_token", "signed-in-anew");
  await nextTick();
  connection.onclose!({ code: 4401 });
  await vi.waitFor(() => expect(gateway.connected).toBe(true));
  expect([signIns, gateway.token, gateway.authFailed]).toEqual([["signed-in-anew"], "signed-in-anew", false]);
  connection.onclose!({ code: 4401 });
  await nextTick();
  expect([signIns.length, gateway.token, gateway.authFailed, gateway.connected]).toEqual([1, "", true, false]);
});

it("ends its connection when another tab takes the sign-in away, and goes on with the next one from there", async () => {
  const gateway = await reloadedAt([{ id: "chat-x" }]);
  const { authFailed, accessDenied } = gateway;
  const signInShows = () => loginModalState({ requested: false, authFailed, accessDenied, connected: gateway.connected, connecting: gateway.connecting, reconnecting: gateway.reconnecting }).visible;
  expect(signInShows()).toBe(false);
  void gateway.sendMessage("Und wo?").catch(() => undefined);
  await vi.waitFor(() => expect(sent.some(({ method }) => method === "chat.send")).toBe(true));
  signIns = [];
  // It has run out, and the other one was the first to be refused.
  browser.fromOtherTab("gc_token", "");
  await nextTick();
  expect([gateway.connected, signInShows()]).toEqual([false, true]);
  // What it was at is not given up, and nothing is tried without a sign-in.
  expect([gateway.isLoading, gateway.messages.some(({ content }) => content.includes("recovering the active turn"))]).toEqual([true, true]);
  expect(signIns).toEqual([]);
  browser.fromOtherTab("gc_token", "signed-in-there");
  await vi.waitFor(() => expect(gateway.connected).toBe(true));
  expect([signIns, signInShows()]).toEqual([["signed-in-there"], false]);
  // A newer one in place of it changes nothing for a connection that is open.
  browser.fromOtherTab("gc_token", "and-anew");
  await nextTick();
  expect([signIns.length, gateway.connected]).toEqual([1, true]);
  // Nor does it connect a page that somebody has disconnected.
  gateway.disconnect();
  browser.fromOtherTab("gc_token", "and-once-more");
  await nextTick();
  expect([signIns.length, gateway.connecting]).toEqual([1, false]);
  gateway.connect();
  await vi.waitFor(() => expect(gateway.connected).toBe(true));
  // Between two attempts there is no connection to end, but a next attempt.
  connection.onclose!({ code: 1006 });
  expect(gateway.reconnecting).toBe(true);
  browser.fromOtherTab("gc_token", "");
  await nextTick();
  expect([gateway.reconnecting, signInShows()]).toEqual([false, true]);
  gateway.disconnect();
});

it("signed out right here, it does not speak of a connection that was lost", async () => {
  const gateway = await reloadedAt([{ id: "chat-x" }]);
  void gateway.sendMessage("Und wo?").catch(() => undefined);
  await vi.waitFor(() => expect(sent.some(({ method }) => method === "chat.send")).toBe(true));
  gateway.disconnect();
  gateway.token = "";
  await nextTick();
  expect(gateway.messages.map(({ content }) => content)).not.toContainEqual(expect.stringContaining("Connection lost"));
});

it("asks for the notices it has missed on a page that is to miss none, and on the others for the coming ones only", async () => {
  const asked = () => sent.filter(({ method }) => method === "notifications.subscribe").map(({ params }) => params);
  const gateway = await reloadedAt([]);
  expect(asked()).toEqual([undefined]);
  let since: string | undefined;
  gateway.catchUpOnNotices({ since: () => since, until: (time) => { since = time; } });
  gateway.disconnect();
  gateway.connect();
  await vi.waitFor(() => expect(since).toBe("2026-01-01T08:00:00Z"));
  gateway.disconnect();
  gateway.connect();
  await vi.waitFor(() => expect(asked()).toEqual([undefined, undefined, { since: "2026-01-01T08:00:00Z" }]));
  gateway.disconnect();
});

it("tells the gateway of a stage on screen, with each connection, and of none in a chat or where it may not", async () => {
  const told = () => sent.filter(({ method }) => method === "stage.open").length;
  const gateway = await reloadedAt([]);
  await nextTick();
  expect(told()).toBe(0);
  // From the chat to the stage, on the same connection.
  gateway.stageOnScreen = true;
  await nextTick();
  expect(told()).toBe(1);
  gateway.disconnect();
  await nextTick();
  gateway.connect();
  await vi.waitFor(() => expect(told()).toBe(2));
  gateway.stageOnScreen = false;
  await nextTick();
  expect(told()).toBe(2);
  gateway.allowedMethods = ["session.get"];
  gateway.stageOnScreen = true;
  await nextTick();
  expect(told()).toBe(2);
  gateway.disconnect();
});

it("shows the dashboard where the browser is told to keep nothing for the site", () => {
  const refuse = () => { throw new DOMException("Access is denied for this document.", "SecurityError"); };
  const kept = Object.getOwnPropertyDescriptors(browser.window);
  Object.defineProperty(browser.window, "sessionStorage", { configurable: true, get: refuse });
  Object.defineProperty(browser.window, "localStorage", { configurable: true, get: refuse });
  try {
    const gateway = loaded();
    gateway.currentSessionId = "chat-x";
    expect(gateway.currentSessionId).toBe("chat-x");
  } finally {
    Object.defineProperties(browser.window, { sessionStorage: kept["sessionStorage"], localStorage: kept["localStorage"] });
  }
});

it("comes back without a chat when it showed none, whatever the others show", async () => {
  const thisTab = browser.tab();
  const gateway = loaded();
  gateway.currentSessionId = null;
  await nextTick();
  browser.fromOtherTab("gc_current_session_id", "chat-of-the-other-tab");
  browser.tab(thisTab);
  expect(loaded().currentSessionId).toBeNull();
});
