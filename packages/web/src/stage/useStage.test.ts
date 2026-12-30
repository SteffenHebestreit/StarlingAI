import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";

/** What becomes of what is typed on the stage or into the figure, with the real store and an invented gateway: its socket, and its web address. */
vi.mock("vue", async (original) => ({ ...await original<typeof import("vue")>(), onMounted: (run: () => void) => run(), onUnmounted: () => {}, onBeforeUnmount: () => {} }));
vi.mock("@/speech/useVoice", () => ({ useVoice: () => ({ conversation: ref(false), phase: ref("off"), activity: ref(null), notice: ref(""), approvalBySpeech: ref(false), spokenMark: () => undefined, stopSpeaking: () => {} }) }));
const { useStage } = await import("./useStage");
const { useGatewayStore } = await import("@/stores/gateway");

type Sent = { id: string; method: string; params?: Record<string, unknown> };
/** How long the gateway takes for an answer, what it refuses, and whether it can be reached at all. */
let takes = 50;
let refuses: string[] = [];
let online = true;
/** The conversations it has made. */
let made: string[] = [];
let asked: Sent[] = [];
let socket: Socket;
class Socket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = Socket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    socket = this;
    queueMicrotask(() => {
      if (!online) {
        this.drop();
        return;
      }
      this.readyState = Socket.OPEN;
      this.onopen?.();
      this.push({ type: "hello-ok", data: { sessions: made.map(session), openPrompts: [], serverNow: Date.now() } });
    });
  }
  send(raw: string) {
    const frame = JSON.parse(raw) as Sent;
    asked.push(frame);
    setTimeout(() => {
      this.push({ type: "rpc.response", id: frame.id, ...(refuses.includes(frame.method) ? { ok: false, error: "The disk is full" } : { ok: true, payload: replyTo(frame) }) });
    }, takes);
  }
  push(message: unknown) { if (this.readyState === Socket.OPEN) this.onmessage?.({ data: JSON.stringify(message) }); }
  close() { this.readyState = 3; }
  /** The network goes. */
  drop() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
}
const session = (id: string) => ({ id, channel: "webchat", createdAt: "", updatedAt: "", turns: 1, messageCount: 1 });
function replyTo({ method, params }: Sent): unknown {
  if (method === "session.create") { made.push(`invented-${made.length + 1}`); return { sessionId: made.at(-1) }; }
  if (method === "session.list") return made.map(session);
  if (method === "session.get") return { session: session(String(params!["sessionId"])), transcript: [], totalMessages: 0, serverNow: Date.now() };
  if (method === "chat.cancel") return { cancelled: true, known: true };
  if (method.endsWith(".respond")) return { ok: true };
  return method === "chat.send" ? { accepted: true } : {};
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setActivePinia(createPinia());
  [takes, refuses, online, made, asked] = [50, [], true, [], []];
  const target = { addEventListener: () => undefined, removeEventListener: () => undefined, visibilityState: "visible" };
  const answered = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url: string, init?: { body?: string }) => {
    if (!online) throw new TypeError("Failed to fetch");
    if (!String(url).endsWith("/steer")) return answered(502, {});
    await new Promise((resolve) => { setTimeout(resolve, takes); });
    return refuses.includes("steer") ? answered(502, { error: "Bad gateway" }) : answered(200, { steered: true, active: true, id: (JSON.parse(init!.body!) as { clientMessageId: string }).clientMessageId });
  };
  vi.stubGlobal("document", target);
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval, fetch, location: { protocol: "http:", host: "gw.invalid", origin: "http://gw.invalid" }, ...target });
  vi.stubGlobal("fetch", fetch);
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("navigator", { language: "de" });
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
const scope = { stop: () => {} };
afterEach(() => { scope.stop(); useGatewayStore().disconnect(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function open(how: { beginAtOnce?: boolean; goOnWith?: string } = {}) {
  const gateway = useGatewayStore();
  Object.assign(gateway, { token: "t0k", wsUrl: "ws://gw.invalid/ws" });
  const lives = effectScope();
  scope.stop = () => lives.stop();
  const onSend = vi.fn();
  const stage = lives.run(() => useStage({ beginAtOnce: false, onSend, ...how }))!;
  gateway.connect();
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await nextTick(); };
  await pass(1_000);
  return {
    gateway, stage, onSend, pass,
    /** Typed, and Enter. */
    type: (words: string) => { stage.draft.value = words; void stage.submit(); },
    /** Whatever runs is stopped, and the next message begins a turn. */
    stop: async () => { void stage.stop(); await pass(1_000); },
    /** What the gateway was asked to begin, in this order. */
    begun: () => asked.filter(({ method }) => method === "session.create" || method === "chat.send").map(({ params }) => params!["message"] ?? "a conversation"),
    /** The conversations they went into. */
    into: () => asked.filter(({ method }) => method === "chat.send").map(({ params }) => params!["sessionId"]),
    onPage: () => gateway.messages.filter(({ role }) => role === "user").map(({ content, steer }) => (steer ? `${content} (${steer.state})` : content)),
  };
}

describe("a message", () => {
  it("is on its way from the Enter until the gateway has it, or it is back in the field", async () => {
    const { stage, pass, type, stop, onSend } = await open();
    expect(stage.sending.value).toBe(false);
    for (const refused of [[], ["chat.send"]]) {
      refuses = refused;
      type("Wie wird das Wetter?");
      expect([stage.sending.value, onSend.mock.calls.length]).toEqual([true, 1]);
      await pass(40);
      expect(stage.sending.value).toBe(true);
      await pass(1_000);
      expect([stage.sending.value, stage.draft.value]).toEqual([false, refused.length > 0 ? "Wie wird das Wetter?" : ""]);
      onSend.mockClear();
      await stop();
    }
  });

  it("typed while a conversation is being made for the one before goes into it, after that one", async () => {
    const { stage, pass, type, begun, onPage } = await open();
    takes = 100;
    type("Wie wird das Wetter?");
    await pass(20);
    type("Morgen, meine ich.");
    await pass(70);
    expect([begun(), onPage(), stage.sending.value]).toEqual([["a conversation"], [], true]);
    await pass(20);
    expect([begun(), onPage()], "it waits for the turn of the first to begin, and for nothing else").toEqual([["a conversation", "Wie wird das Wetter?"], ["Wie wird das Wetter?", "Morgen, meine ich. (queued)"]]);
    await pass(1_000);
    expect([begun(), made.length, stage.sending.value]).toEqual([["a conversation", "Wie wird das Wetter?"], 1, false]);
  });

  it("typed while the page's own conversation is still being made is the first one in it, and makes no other", async () => {
    takes = 3_000;
    const { pass, type, begun, into } = await open({ beginAtOnce: true });
    type("Wie wird das Wetter?");
    await pass(20_000);
    expect([begun(), into(), made.length]).toEqual([["a conversation", "Wie wird das Wetter?"], ["invented-1"], 1]);
  });

  it("typed while a new conversation is being made goes into that one, or back into the field when that comes to nothing", async () => {
    const { stage, pass, type, stop, into } = await open();
    type("Hallo"); await pass(1_000); await stop();
    for (const refused of [["session.create"], []]) {
      refuses = refused;
      void stage.startAnew();
      type("Wie wird das Wetter?");
      await pass(1_000);
      expect([into().slice(1), stage.draft.value]).toEqual(refused.length > 0 ? [[], "Wie wird das Wetter?"] : [["invented-2"], ""]);
    }
  });

  it("typed while a new conversation is being made is not for the turn that goes on in the one before", async () => {
    const { stage, pass, type, into, onPage } = await open();
    type("Hallo"); await pass(1_000);
    takes = 500;
    void stage.startAnew(); await pass(20);
    type("Wie wird das Wetter?"); await pass(3_000);
    expect([into(), onPage()]).toEqual([["invented-1", "invented-2"], ["Wie wird das Wetter?"]]);
  });

  it("waits for no reply to words that were added to the turn before", async () => {
    const { stage, pass, type, stop, begun } = await open();
    type("Hallo"); await pass(1_000);
    takes = 60_000;
    type("Und bitte kurz."); await pass(10);
    takes = 50;
    expect(stage.sending.value, "they stand in the conversation").toBe(false);
    await stop();
    type("Wie wird das Wetter?"); await pass(100);
    expect([begun().at(-1), stage.sending.value]).toEqual(["Wie wird das Wetter?", false]);
  });

  it("goes back into the field with the one before when that one did not get there", async () => {
    const { stage, pass, type, begun } = await open();
    refuses = ["session.create"];
    type("Wie wird das Wetter?");
    await pass(20);
    type("Morgen, meine ich.");
    await pass(1_000);
    expect([stage.draft.value, begun(), stage.sending.value]).toEqual(["Wie wird das Wetter? Morgen, meine ich.", ["a conversation"], false]);
    expect(stage.note.value).toContain("The disk is full");
    refuses = [];
    void stage.submit(); await pass(1_000);
    expect(begun().slice(1)).toEqual(["a conversation", "Wie wird das Wetter? Morgen, meine ich."]);
  });

  it("that did not get there goes behind what they have typed since when it stands nowhere else", async () => {
    const { stage, pass, type, onPage } = await open();
    refuses = ["session.create"];
    type("Wie wird das Wetter?");
    stage.draft.value = "Und wie spät ist es?";
    await pass(1_000);
    expect([stage.draft.value, onPage()]).toEqual(["Und wie spät ist es? Wie wird das Wetter?", []]);
  });

  it("that did not get there is offered in its conversation when the field has something else by then, and only then", async () => {
    const { stage, pass, type, stop, onPage } = await open();
    type("Hallo"); await pass(1_000); await stop();
    refuses = ["chat.send"];
    type("Wie wird das Wetter?");
    stage.draft.value = "Und wie spät";
    await pass(1_000);
    expect([onPage().at(-1), stage.draft.value]).toEqual(["Wie wird das Wetter? (undelivered)", "Und wie spät"]);
    type("Und in Graz?"); await pass(1_000);
    expect([onPage().at(-1), stage.draft.value]).toEqual(["Und in Graz?", "Und in Graz?"]);
  });

  it("typed into a turn stands there at once, however long the gateway takes for the one that began it", async () => {
    const { pass, type, stop, onPage } = await open();
    type("Hallo"); await pass(1_000);
    await stop();
    takes = 5_000;
    type("Wie wird das Wetter?");
    await pass(20);
    type("Morgen, meine ich.");
    await pass(20);
    expect(onPage().slice(-2)).toEqual(["Wie wird das Wetter?", "Morgen, meine ich. (queued)"]);
  });

  it("that no turn has read is told of like any other when it is sent once more", async () => {
    const { gateway, stage, pass, type, onPage, onSend } = await open();
    type("Wie wird das Wetter?"); await pass(1_000);
    refuses = ["steer"];
    type("Morgen, meine ich."); await pass(1_000);
    expect(onPage().at(-1)).toBe("Morgen, meine ich. (undelivered)");
    refuses = []; onSend.mockClear();
    await Promise.all([stage.resend(gateway.messages.find(({ steer }) => steer)!.id), pass(1_000)]);
    expect([onPage().at(-1), onSend.mock.calls.length]).toEqual(["Morgen, meine ich. (queued)", 1]);
    for (const page of ["Stage", "Companion"]) {
      expect(readFileSync(new URL(`../pages/${page}.vue`, import.meta.url), "utf8"), page).toContain('@click="resend(message.id)"');
    }
  });
});

it("takes no answer for the question that stood below an approval in the moment that one is answered", async () => {
  const { gateway, stage, pass, type } = await open();
  type("Schick dem Chor die Einladung"); await pass(1_000);
  const turn = { requestId: asked.find(({ method }) => method === "chat.send")!.params!["requestId"], sessionId: gateway.currentSessionId };
  socket.push({ type: "agent.approval_needed", data: { ...turn, approvalId: "a1", toolName: "mail_send_draft", args: { to: "chor" } } });
  socket.push({ type: "agent.input_needed", data: { ...turn, inputId: "q1", question: "Welcher Raum?", choices: ["Saal", "Foyer"] } });
  await pass(1_000);
  expect([stage.approvalReady.value, stage.questionReady.value]).toEqual([true, true]);
  await Promise.all([stage.approve(true), pass(200)]);
  // The question has moved up, and here comes the second click of a double click.
  await Promise.all([stage.answerQuestion("Saal"), pass(200)]);
  expect([gateway.pendingApproval, gateway.pendingInputRequest?.inputId, asked.some(({ method }) => method === "input.respond")]).toEqual([null, "q1", false]);
  await pass(400);
  await Promise.all([stage.answerQuestion("Saal"), pass(200)]);
  expect(asked.filter(({ method }) => method.endsWith(".respond")).map(({ params }) => params)).toEqual([{ approvalId: "a1", approved: true }, { inputId: "q1", answer: "Saal" }]);
});

it("says what becomes of words for the running turn until that is over, and of words that did not get there until the next ones", async () => {
  const { stage, pass, type, stop } = await open();
  type("Wie wird das Wetter?"); await pass(1_000);
  type("Morgen, meine ich."); await pass(1_000);
  expect(stage.note.value).toBe("Eingereiht — fließt beim nächsten Schritt in die laufende Aufgabe ein.");
  await stop();
  expect(stage.note.value).toBe("");
  type("Und übermorgen?"); await pass(1_000);
  refuses = ["steer"];
  type("In Köln."); await pass(1_000);
  await stop();
  expect(stage.note.value).toContain("Nicht zugestellt");
});

it("opened for a conversation goes there with the next connection when the one it asked over broke, and asks no second time for one that is gone", async () => {
  for (const gone of [false, true]) {
    setActivePinia(createPinia());
    [asked, made, refuses, takes] = [[], ["invented-1", "invented-2"], gone ? ["session.get"] : [], gone ? 50 : 5_000];
    const { gateway, pass } = await open({ goOnWith: "invented-2" });
    [refuses, takes] = [[], 50];
    socket.drop();
    await pass(10_000);
    expect([gateway.currentSessionId, asked.filter(({ method }) => method === "session.get").length]).toEqual(gone ? [null, 1] : ["invented-2", 2]);
    scope.stop(); gateway.disconnect();
  }
});

it("says why a Stop was refused, and that the turn can be stopped once more", async () => {
  const { gateway, stage, pass, type } = await open();
  type("Räum das Archiv auf"); await pass(1_000);
  vi.spyOn(gateway, "cancelTurn").mockRejectedValueOnce(new Error("Forbidden: chat.cancel requires role operator"));
  await stage.stop();
  expect([stage.note.value, stage.stopping.value, gateway.isLoading]).toEqual(["Kein Zugriff — chat.cancel requires role operator", false, true]);
});

it("is not stopping any more once the turn is over, however long the gateway takes for the Stop itself", async () => {
  const { gateway, stage, pass, type } = await open();
  type("Räum das Archiv auf"); await pass(1_000);
  takes = 60_000;
  void stage.stop(); await pass(20);
  expect(stage.stopping.value).toBe(true);
  socket.push({ type: "status", data: { status: "ok", requestId: asked.find(({ method }) => method === "chat.send")!.params!["requestId"], response: "Das Archiv ist aufgeräumt." } });
  await pass(100);
  expect([gateway.isLoading, stage.stopping.value]).toEqual([false, false]);
});

it("says that an answer to what is asked did not get through, and takes it once more", async () => {
  const { gateway, stage, pass, type } = await open();
  type("Schick dem Chor die Einladung"); await pass(1_000);
  const turn = { requestId: asked.find(({ method }) => method === "chat.send")!.params!["requestId"], sessionId: gateway.currentSessionId };
  socket.push({ type: "agent.approval_needed", data: { ...turn, approvalId: "a1", toolName: "mail_send_draft", args: { to: "chor" } } });
  await pass(1_000);
  refuses = ["approval.respond"];
  await Promise.all([stage.approve(true), pass(200)]);
  expect([stage.note.value, stage.approvalReady.value, gateway.pendingApproval?.approvalId]).toEqual([expect.stringMatching(/nicht erreicht/), true, "a1"]);
});

it("says in the language of the turn that it was stopped", async () => {
  const { gateway, stage, pass, type, stop } = await open();
  type("Räum das Archiv auf"); await pass(1_000);
  await stop();
  expect([gateway.messages.at(-1)?.content, stage.caption.value]).toEqual(["⚠️ Von dir angehalten.", "Von dir angehalten."]);
  type("Please clean up the archive for me"); await pass(1_000);
  await stop();
  expect(gateway.messages.at(-1)?.content).toBe("⚠️ Turn cancelled by user.");
});

it("says of a Stop that nobody could be told of that it waits for the connection, for as long as it does, and then what it said before", async () => {
  const { gateway, stage, pass, type } = await open();
  type("Räum das Archiv auf"); await pass(1_000);
  stage.note.value = "Ist notiert.";
  online = false;
  socket.drop();
  await pass(10);
  await stage.stop();
  expect([stage.note.value, stage.stopping.value, gateway.isLoading]).toEqual(["Die Aufgabe wird gestoppt, sobald die Verbindung wieder da ist. Bis dahin läuft sie weiter.", false, true]);
  online = true;
  await pass(60_000);
  expect([stage.note.value, gateway.isLoading, asked.filter(({ method }) => method === "chat.cancel").length]).toEqual(["Ist notiert.", false, 1]);
});
