import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, createSSRApp, effectScope, nextTick, reactive, ref, type EffectScope, type Ref } from "vue";
import { renderToString } from "vue/server-renderer";
import type { CompanionBridge, CompanionEvent, HeardSound, Sight } from "@/desktop/bridge";
import type { SpokenCall } from "@/speech/useVoice";
import { useNotificationStore } from "@/stores/notifications";
import { ChannelInMemory } from "./channel.fixture";
import { CALL_WAITS_MS, CALLED_MS, CONVERSATION_MS, ELSEWHERE_MS, LATELY_MS, NEWS_MS, WINDOW_TELLS_MS } from "./companionModel";
import type { Told } from "./told";

/** The figure's rules with everything around them invented: the conversation, the app, and the clock. */

type Known = { since(): string | undefined; until(time: string): void };
const world = vi.hoisted(() => ({ stage: null as unknown, onSend: () => {}, heard: { value: true }, updates: 0, holding: (): boolean => false, known: null as unknown }));
vi.mock("../stage/useStage", () => ({ useStage: ({ onSend, heard }: { onSend: () => void; heard: { value: boolean } }) => { Object.assign(world, { onSend, heard }); return world.stage; } }));
vi.mock("../composables/appUpdate", async () => {
  const { ref: made } = await import("vue");
  return { appUpdatePending: made(false), applyAppUpdate: () => { world.updates += 1; }, holdAppUpdate: (holding: () => boolean) => { world.holding = holding; } };
});
const { useCompanion } = await import("./useCompanion");
const { appUpdatePending } = await import("../composables/appUpdate") as unknown as { appUpdatePending: Ref<boolean> };

/** A sign-in as the gateway gives it, of which the page reads only whose it is. */
const signIn = (sub: string, turn = 1): string => `head.${btoa(JSON.stringify({ sub, iat: turn }))}.signature`;
const settle = async (): Promise<void> => { for (let step = 0; step < 4; step += 1) await nextTick(); };
const AT = "2027-01-15T08:00:00.000Z";

function invent({ token = signIn("mira") } = {}) {
  const calls: string[] = [];
  let speechAsked = 0;
  const gateway = reactive({
    waitsForMe: [] as string[], sessionUserInputs: [] as Array<{ inputId: string }>, isLoading: false, token, modelUnreachable: false,
    connected: true, connecting: false, reconnecting: false, authFailed: false, accessDenied: false,
    messages: [] as Array<{ timestamp: Date; steer?: { state: "queued" | "held" | "undelivered" | "consumed" } }>, currentSessionId: null as string | null,
    leaveSession: () => { calls.push("leave session"); Object.assign(gateway, { currentSessionId: null, messages: [], isLoading: false, waitsForMe: [] }); },
    switchSession: async (id: string) => { if (id === "gone") throw new Error("gone"); calls.push(`switch ${id}`); gateway.currentSessionId = id; gateway.messages = [{ timestamp: new Date(Date.now() - 3 * CONVERSATION_MS) }]; },
    closeUserInputForm: () => calls.push("close form"), connect: () => calls.push("connect"), disconnect: () => { calls.push("disconnect"); gateway.connected = false; },
    catchUpOnNotices: (known: Known) => { world.known = known; },
  });
  const talking = ref(false);
  /** The wake word that has begun a talk, the last one first. */
  const answered: SpokenCall[] = [];
  const scene = ref({ shown: [] as unknown[], standing: [] as string[], fresh: [] as string[], caption: "", more: false, asked: "" });
  const stage = {
    gateway, lang: "de" as const, now: ref(Date.now()), needsSignIn: computed(() => !gateway.token), scene, caption: computed(() => scene.value.caption || "Ich arbeite daran."),
    imageSettings: ref<unknown>(null), draft: ref(""), note: ref(""), sending: ref(false), voiceNotice: ref(""), startAnew: async () => { calls.push("new"); }, talking, phase: ref("off"), activity: ref<string | null>(null), canTalk: ref(true),
    lookForSpeech: () => { speechAsked += 1; },
    voice: {
      quietTurn: () => calls.push("quiet turn"),
      hush: () => { calls.push("hush"); talking.value = false; },
      toggleConversation: async () => { talking.value = !talking.value; calls.push(talking.value ? "talk" : "talk ends"); },
      answerCall: async (called: SpokenCall) => { if (!talking.value) { talking.value = true; answered.unshift(called); } },
    },
  };
  world.stage = stage;
  /** The page in the app's window, which tells what somebody has had before them there (told.ts). */
  const other = new ChannelInMemory("sai_told");
  const heard: Told[] = [];
  other.onmessage = ({ data }) => { heard.push(data as Told); };
  /** The app, as packages/desktop/src/companion.mjs decides what is seen. */
  const app = {
    here: [] as boolean[], own: false, told: [] as Array<{ signedIn: boolean; unread: number; listens: boolean }>, opened: [] as unknown[], sight: "hidden" as Sight,
    /** Seconds nobody has used the computer for: always these, or since they left. */
    idleS: 0 as number | null, leftAt: undefined as number | undefined,
    /** It does not answer for so long. */
    hangs: undefined as Promise<void> | undefined,
    toldInWindow: async (matter: string, done = false) => { other.postMessage({ matter, done }); await settle(); }, windowHeard: heard,
    sound: { samples: new Float32Array(3), rate: 16_000, word: 1.5, clear: true } satisfies HeardSound as HeardSound,
    /** So often it was asked for that: only then it listens for the word again. */
    fetched: 0,
    /** Do not disturb; the app's window in front; the assistant works on this screen; a question of the app lies in its place; it was called. */
    quiet: false, window: false, works: false, asks: false, called: false, tell: (_event: CompanionEvent) => {},
    async update(change: { quiet?: boolean; window?: boolean; works?: boolean; asks?: boolean; called?: boolean } = {}) {
      Object.assign(app, change);
      const window = app.window && !app.called && !app.own;
      const sight = !app.here.at(-1) || app.asks ? "hidden" : window ? "window" : app.quiet && !app.called ? "hidden" : app.works ? "aside" : "shown";
      if (sight !== app.sight) app.tell({ type: "sight", sight: app.sight = sight });
      await settle();
    },
  };
  const bridge: CompanionBridge = {
    show: (here, own) => {
      if (here !== app.here.at(-1)) app.here.push(here);
      app.own = own;
      app.called &&= here;
      queueMicrotask(() => { void app.update(); });
    },
    shape: () => {}, moveBy: () => {}, moved: () => {}, open: (where) => app.opened.push(where), heard: async () => { app.fetched += 1; return app.sound; },
    tell: (state) => app.told.push(state), idle: async () => { await app.hangs; return app.leftAt === undefined ? app.idleS : (Date.now() - app.leftAt) / 1_000; }, onEvent: (listener) => { app.tell = listener; },
  };
  let focused = 0;
  const scope: EffectScope = effectScope();
  const it: ReturnType<typeof useCompanion> = scope.run(() => useCompanion({ bridge, focusField: () => { focused += 1; }, startOver: () => calls.push("start over") }))!;
  /** Time goes by, a second at a time as on the page. */
  const pass = async (ms: number): Promise<void> => {
    for (let gone = 0; gone < ms; gone += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      stage.now.value = Date.now();
      await settle();
    }
  };
  const call = async (by: "hand" | "word" = "hand") => { app.called = true; app.tell({ type: "called", ...(by === "hand" ? { by } : { by, word: "Hey Starling" }) }); await app.update(); await settle(); };
  /** Nobody said anything after the wake word, or could have. */
  const nobodyCame = async (cannotHear = false) => { talking.value = false; answered[0]!.inVain({ cannotHear }); await settle(); };
  /** A message of theirs is on its way, and then its turn runs. */
  const send = async () => { stage.sending.value = true; world.onSend(); await settle(); };
  const arrive = async (session = "s1") => { gateway.currentSessionId ??= session; gateway.isLoading = true; stage.sending.value = false; await settle(); };
  const ask = async (session = "s1") => { world.onSend(); gateway.currentSessionId ??= session; gateway.isLoading = true; await settle(); };
  /** What they add to the turn that runs, and how it fares there. */
  const add = async (state: "queued" | "undelivered") => {
    gateway.messages.push({ timestamp: new Date(), steer: { state } }); await settle();
    const { steer } = gateway.messages.at(-1)!;
    return async (next: "held" | "undelivered" | "consumed") => { steer!.state = next; await settle(); };
  };
  const reply = async (words: string) => {
    scene.value = { ...scene.value, caption: words, asked: "?" };
    gateway.messages.push({ timestamp: new Date() });
    gateway.isLoading = false; await settle(); await settle();
  };
  /** A turn from the person's words to the answer. */
  const turn = async (words: string, ms = 3_000) => { await ask(); await pass(ms); await reply(words); };
  const news = async (id: string, more: Record<string, unknown> = {}) => { useNotificationStore().pushLocalNotification({ id, title: id, message: "fertig", targetPath: "/jobs", ...more }); await settle(); await settle(); };
  const ofTheGateway = async (id: string, createdAt = AT) => { useNotificationStore().pushServerNotification({ id, title: id, message: "fertig", createdAt, targetPath: "/jobs" }); await settle(); await settle(); };
  const unread = () => app.told.at(-1)!.unread;
  const ids = (list: ReadonlyArray<{ id: string }>) => list.map(({ id }) => id);
  return {
    it, stage, gateway, app, calls, pass, call, answered, nobodyCame, send, arrive, ask, add, reply, turn, news, ofTheGateway, unread, ids,
    focused: () => focused, speechAsked: () => speechAsked, known: () => world.known as Known, end: () => { scope.stop(); other.close(); },
  };
}

let w: ReturnType<typeof invent>;
/** The page is loaded anew: with the app around it, and what is stored. */
function load(how: Parameters<typeof invent>[0] = {}): void {
  w?.end();
  setActivePinia(createPinia());
  w = invent(how);
}
const stored = new Map<string, string>();
beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  stored.clear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } });
  vi.stubGlobal("BroadcastChannel", ChannelInMemory);
  world.updates = 0;
  appUpdatePending.value = false;
  load();
});
afterEach(() => {
  w.end();
  expect(ChannelInMemory.open.size, "closed with its page").toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("coming and going", () => {
  it("is not there at first, comes when it is called, and goes when nobody goes on", async () => {
    expect(w.app.here).toEqual([false]);
    await w.call();
    expect(w.app.here.at(-1)).toBe(true);
    expect([w.it.composing.value, w.focused(), w.it.words.value]).toEqual([true, 1, "Was kann ich für dich tun?"]);
    await w.pass(CALLED_MS - 2_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(3_000);
    expect(w.app.here).toEqual([false, true, false]);
    expect(w.it.composing.value).toBe(false);
  });

  it("stays while its turn runs, comes back with the answer when it was sent away, and stays until that is read", async () => {
    await w.call(); await w.ask();
    await w.pass(CALLED_MS + 60_000);
    expect(w.it.here.value).toBe(true);
    w.it.putAwayNow(); await settle();
    expect(w.it.here.value).toBe(false);
    // A line about the turn that was just being made does not bring it back.
    w.stage.activity.value = "speaking"; await settle();
    expect(w.it.here.value).toBe(false);
    w.stage.activity.value = null;
    expect(w.calls).toEqual(expect.arrayContaining(["hush", "quiet turn"]));
    // Called once more, the turn counts again: it stays longer than a call alone.
    await w.call(); await w.pass(CALLED_MS + 5_000);
    expect(w.it.here.value).toBe(true);
    w.it.putAwayNow(); await settle();
    await w.reply("Drei Rechnungen sind offen.");
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Drei Rechnungen sind offen."]);
    await w.pass(11_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(5_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
  });

  it("stays longer for a card with a table, and as long as the answer is read aloud", async () => {
    const table = { id: "st1", kind: "table", title: "", columns: ["a"], rows: Array.from({ length: 30 }, () => ["x"]), at: new Date() };
    await w.call(); w.stage.scene.value = { ...w.stage.scene.value, shown: [table], standing: ["st1"], fresh: ["st1"] };
    await w.turn("Hier."); await w.pass(65_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(10_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); w.stage.scene.value = { ...w.stage.scene.value, fresh: [] };
    // Also when it had been sent away meanwhile, and a question brought it back.
    await w.ask(); w.it.putAwayNow(); await settle(); w.gateway.waitsForMe = ["a1"]; await settle(); w.gateway.waitsForMe = [];
    await w.reply("Ja."); w.stage.activity.value = "speaking"; await w.pass(200_000);
    expect(w.it.here.value).toBe(true);
    w.stage.activity.value = null; await settle();
    expect(w.it.here.value).toBe(false);
    w.stage.activity.value = "speaking"; await settle();
    expect(w.it.here.value).toBe(false);
  });

  it("leaves a turn of another page to that page, and its question for a while too", async () => {
    w.gateway.currentSessionId = "s1"; w.gateway.isLoading = true; await settle();
    w.gateway.waitsForMe = ["a1"]; await settle();
    await w.pass(ELSEWHERE_MS - 2_000);
    expect(w.it.here.value).toBe(false);
    await w.pass(3_000);
    expect(w.it.here.value).toBe(true);
    // Put away, the same question does not bring it back; the next one does.
    w.it.putAwayNow(); await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    expect(w.app.told.at(-1)).toEqual({ signedIn: true, unread: 1, listens: false });
    w.gateway.waitsForMe = ["a2"]; await w.pass(ELSEWHERE_MS + 1_000);
    expect(w.it.here.value).toBe(true);
    w.gateway.waitsForMe = []; w.gateway.isLoading = false; await settle();
    expect(w.it.here.value).toBe(false);
  });

  it("gives each question its own time", async () => {
    w.gateway.waitsForMe = ["a1"]; await w.pass(10_000);
    w.gateway.waitsForMe = ["a1", "a2"]; await w.pass(6_000);
    expect(w.it.here.value).toBe(true);
    w.gateway.waitsForMe = []; await settle();
    w.gateway.waitsForMe = ["a1"]; await settle();
    expect(w.it.here.value).toBe(false);
  });

  it("asks at once in its own turn", async () => {
    await w.call(); await w.ask();
    w.it.putAwayNow(); await settle();
    w.gateway.waitsForMe = ["a1"]; await settle();
    expect(w.it.here.value).toBe(true);
  });

  it("does not go while somebody writes, or has the pointer on it", async () => {
    await w.call();
    w.stage.draft.value = "Schreib"; await settle();
    await w.pass(CALLED_MS + 30_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); w.stage.draft.value = "Doch nicht"; await settle(); w.stage.draft.value = ""; await settle();
    await w.pass(CALLED_MS + 1_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); w.it.over.value = true;
    await w.pass(CALLED_MS + 30_000);
    expect(w.it.here.value).toBe(true);
    // Taken off the screen, it has no pointer on it any more.
    await w.app.update({ works: true });
    expect([w.it.here.value, w.it.over.value]).toEqual([false, false]);
  });

  it("stays for a hand that moves on it, not for a pointer that lay there when it came", async () => {
    const [one, other, higher] = [{ screenX: 1_700, screenY: 900 }, { screenX: 1_701, screenY: 900 }, { screenX: 1_701, screenY: 899 }];
    await w.call(); w.it.pointed(one); w.it.pointed(one); await w.pass(CALLED_MS + 1_000);
    expect(w.it.here.value).toBe(false);
    // It has lain somewhere else before, and nobody has said that it left.
    await w.call(); w.it.pointed(other); await w.pass(CALLED_MS + 1_000);
    expect(w.it.here.value).toBe(false);
    for (const [from, to] of [[one, other], [other, higher]] as const) {
      w.it.putAwayNow(); await settle();
      await w.call(); w.it.pointed(from); w.it.pointed(to); w.it.pointed(to); await w.pass(CALLED_MS + 1_000);
      expect(w.it.here.value).toBe(true);
    }
    // The hand still moves when it has sent it away.
    w.it.putAwayNow(); w.it.pointed(one); w.it.pointed(other); await settle();
    expect(w.it.here.value).toBe(false);
    await w.call(); w.it.pointed(one); w.it.pointed(other); await w.pass(CALLED_MS + 1_000); w.it.pointed(); await settle();
    expect(w.it.here.value).toBe(false);
  });

  it("comes back without what it said of itself the last time, but still says why the words in the field were not sent", async () => {
    await w.call(); w.stage.voiceNotice.value = "Kein Mikrofon."; w.stage.note.value = "Nicht gesendet."; w.stage.draft.value = "Wie wird das Wetter?"; await settle();
    w.it.putAwayNow(); await settle();
    expect([w.stage.voiceNotice.value, w.stage.note.value]).toEqual(["", "Nicht gesendet."]);
    w.stage.draft.value = " "; await settle(); await w.call();
    expect(w.stage.note.value).toBe("Nicht gesendet.");
    w.it.putAwayNow(); await settle();
    expect(w.stage.note.value).toBe("");
  });

  it("goes when it is sent away, with a draft or in the middle of a talk, and is touched as before when it is back", async () => {
    await w.call(); w.stage.draft.value = "halb"; await settle();
    w.it.putAwayNow(); await settle();
    expect(w.it.here.value).toBe(false);
    w.stage.draft.value = "";
    await w.call("word"); w.stage.phase.value = "listening"; await settle();
    w.app.tell({ type: "leave" }); await settle();
    expect([w.it.here.value, w.stage.talking.value]).toEqual([false, false]);
    await w.news("Bericht"); await w.pass(10_000); w.it.touch();
    await w.pass(30_000);
    expect(w.it.here.value).toBe(true);
  });

  it("closed by the app, it comes back with the answer to what was asked", async () => {
    await w.call(); await w.ask();
    w.app.tell({ type: "leave" }); await settle();
    expect([w.it.here.value, w.gateway.currentSessionId]).toEqual([false, "s1"]);
    await w.reply("Ja.");
    expect(w.it.here.value).toBe(true);
  });

  it("says what keeps it from answering, and nothing of the conversation beside a piece of news", async () => {
    await w.call(); await w.turn("Ja.");
    expect(w.it.words.value).toBe("Ja.");
    await w.pass(60_000); await w.news("Bericht");
    expect([w.it.here.value, w.it.inTalk.value, w.it.words.value]).toEqual([true, false, ""]);
    w.gateway.modelUnreachable = true; w.gateway.accessDenied = true;
    expect(w.it.words.value).toBe("");
    await w.call();
    expect(w.it.words.value).toContain("kein Modell");
    w.gateway.modelUnreachable = false;
    expect(w.it.words.value).toContain("keinen Zugang");
  });

  it("goes on with the conversation for half an hour, and with one that waits for an answer", async () => {
    await w.call(); await w.turn("Ja."); await w.pass(60_000);
    await w.call();
    expect(w.calls).not.toContain("leave session");
    await w.pass(CONVERSATION_MS + 60_000); w.gateway.waitsForMe = ["q"]; await settle(); await w.call(); await w.pass(2_000);
    expect(w.calls).not.toContain("leave session");
    // They had it before them just now.
    w.gateway.waitsForMe = []; await settle(); await w.call();
    expect(w.calls).not.toContain("leave session");
    // To see a piece of news is not to have the conversation before them.
    await w.pass(CONVERSATION_MS + 60_000); await w.news("Bericht"); await w.pass(5_000); await w.call();
    expect(w.calls).toContain("leave session");
  });

  it("takes a new version of its page only when nothing would be lost with it", async () => {
    appUpdatePending.value = true; await settle();
    expect([world.updates, world.holding()]).toEqual([1, false]);
    appUpdatePending.value = false; world.updates = 0;
    const held = async (): Promise<boolean> => { appUpdatePending.value = true; await settle(); const holds = world.updates === 0 && world.holding(); appUpdatePending.value = false; await settle(); return holds; };
    await w.call();
    expect(await held(), "it is there").toBe(true);
    w.stage.draft.value = "halb"; await settle(); w.it.putAwayNow(); await settle();
    expect(await held(), "a draft").toBe(true);
    w.stage.draft.value = ""; await w.call(); await w.ask(); w.it.putAwayNow(); await settle();
    expect(await held(), "a turn that runs").toBe(true);
    await w.app.update({ quiet: true }); await w.reply("Ja.");
    w.it.putAwayNow(); await settle();
    expect(await held(), "an answer nobody saw").toBe(true);
    await w.call(); w.it.putAwayNow(); await settle(); await w.news("Bericht"); w.it.putAwayNow(); await settle();
    expect(await held(), "news nobody saw").toBe(true);
    await w.call(); w.it.putAwayNow(); await settle(); w.gateway.waitsForMe = ["a1"]; await settle();
    expect(await held(), "a question").toBe(true);
    w.gateway.waitsForMe = []; const fares = await w.add("undelivered");
    expect(await held(), "words that no turn has read").toBe(true);
    await fares("consumed");
    expect(await held()).toBe(false);
    expect(world.updates).toBe(1);
  });

  it("goes on, however late, with a conversation in which words of theirs still wait to be sent again: they stand nowhere else", async () => {
    await w.call(); await w.turn("Ja."); const fares = await w.add("undelivered"); await w.pass(2 * CONVERSATION_MS); await w.call();
    expect(w.calls).not.toContain("leave session");
    await fares("consumed"); await w.pass(2 * CONVERSATION_MS); await w.call();
    expect(w.calls).toContain("leave session");
  });
});

describe("the answer", () => {
  it("waits on the screen for somebody who has gone, and goes when they have read it", async () => {
    await w.call(); await w.ask(); w.app.idleS = 300; await w.pass(LATELY_MS); await w.reply("Drei Rechnungen sind offen.");
    await w.pass(3 * 60 * 60_000);
    expect(w.it.here.value).toBe(true);
    w.app.idleS = 0; await w.pass(12_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(4_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
    // It was read just now, so this still is the same conversation, however long ago it was given.
    await w.pass(10 * 60_000); await w.call();
    expect([w.it.words.value, w.calls.includes("leave session")]).toEqual(["Drei Rechnungen sind offen.", false]);
    await w.pass(CONVERSATION_MS + CALLED_MS); await w.call();
    expect(w.calls).toContain("leave session");
  });

  it("is not counted while it stands there", async () => {
    await w.call(); await w.turn("Ja.");
    expect([w.app.sight, w.unread()]).toEqual(["shown", 0]);
    await w.app.update({ asks: true });
    expect([w.app.sight, w.unread()]).toEqual(["hidden", 1]);
  });

  it("that was held back is counted, and is there when the figure is called, however late", async () => {
    await w.call(); await w.ask(); w.it.putAwayNow(); await settle();
    await w.app.update({ quiet: true }); await w.reply("Ja.");
    expect([w.app.sight, w.unread()]).toEqual(["hidden", 1]);
    await w.pass(2 * CONVERSATION_MS);
    expect(w.unread()).toBe(1);
    await w.call();
    expect([w.app.sight, w.it.words.value, w.unread(), w.calls.includes("leave session")]).toEqual(["shown", "Ja.", 0, false]);
    // Whoever calls it has seen it.
    await w.app.update({ called: false });
    expect([w.app.sight, w.unread()]).toEqual(["hidden", 0]);
  });

  it("that was held back comes by itself when they may be disturbed again", async () => {
    await w.call(); await w.ask(); w.it.putAwayNow(); await settle();
    await w.app.update({ quiet: true }); await w.reply("Ja."); await w.pass(60_000);
    await w.app.update({ quiet: false });
    expect([w.app.sight, w.it.words.value]).toEqual(["shown", "Ja."]);
    // Cut short, it begins anew.
    await w.pass(5_000); await w.app.update({ works: true }); await w.pass(60_000); await w.app.update({ works: false }); await w.pass(10_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(5_000);
    expect(w.it.here.value).toBe(false);
  });

  it("goes after its time where nobody knows whether somebody was there, and is counted on", async () => {
    await w.call(); await w.ask(); w.app.idleS = null; await w.pass(LATELY_MS + 1_000); await w.reply("Ja."); await w.pass(16_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 1]);
    // It is there again with the next piece of news, and for whoever then does something with it.
    await w.news("Bericht");
    expect(w.it.words.value).toBe("Ja.");
    w.it.touch(); await w.app.update({ quiet: true });
    expect(w.unread()).toBe(0);
    await w.app.update({ quiet: false }); w.it.putAwayNow(); await settle();
    // Who has typed or clicked here a moment ago is there.
    await w.call(); await w.turn("Nein."); await w.pass(16_000 + CALLED_MS);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
    await w.call(); await w.ask(); await w.pass(LATELY_MS + 1_000); await w.ask(); await w.reply("Doch."); await w.pass(16_000);
    expect([w.it.here.value, w.unread()], "or has said something").toEqual([false, 0]);
  });

  it("has its whole time for whoever turns to it late", async () => {
    await w.call(); await w.ask(); w.app.idleS = null; await w.pass(LATELY_MS + 1_000);
    await w.reply("Drei Rechnungen sind offen. ".repeat(50)); await w.pass(90_000);
    w.it.touch(); await w.pass(90_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(30_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
    // Read once, it does not keep the figure when that is called for something else.
    await w.call(); await w.pass(CALLED_MS + 1_000);
    expect(w.it.here.value).toBe(false);
    // Also when it had gone already.
    await w.call(); await w.ask(); await w.pass(LATELY_MS + 1_000);
    await w.reply("Drei Rechnungen sind offen. ".repeat(50)); await w.pass(105_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 1]);
    await w.call(); await w.pass(100_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(5_000);
    expect(w.it.here.value).toBe(false);
  });

  it("stays beside the app's window, which does not tell it", async () => {
    await w.call(); await w.ask(); w.it.putAwayNow(); await settle();
    await w.app.update({ window: true });
    await w.reply("Ja.");
    expect([w.app.own, w.app.sight]).toEqual([true, "shown"]);
  });

  it("of a turn that brought nothing is nothing to be read", async () => {
    await w.call(); await w.ask(); w.it.putAwayNow(); await settle(); await w.app.update({ quiet: true });
    w.gateway.isLoading = false; await settle();
    expect(w.unread()).toBe(0);
    // A card alone is something.
    const list = { id: "st1", kind: "list", title: "", items: ["a"], at: new Date() };
    await w.ask(); w.stage.scene.value = { ...w.stage.scene.value, shown: [list], standing: ["st1"], fresh: ["st1"] }; w.gateway.isLoading = false; await settle();
    expect(w.unread()).toBe(1);
  });

  it("is over with its conversation, and when that goes on in another place", async () => {
    await w.call(); await w.ask(); w.it.putAwayNow(); await settle(); await w.app.update({ quiet: true }); await w.reply("Ja.");
    w.gateway.currentSessionId = "s2"; await settle();
    expect(w.unread()).toBe(0);
    await w.ask(); await w.reply("Nein.");
    expect(w.unread()).toBe(1);
    w.gateway.isLoading = true; await settle();
    expect(w.unread()).toBe(0);
  });
});

describe("what they say", () => {
  it("has its answer told also when the figure was sent away right after the Enter, and no sooner", async () => {
    await w.call(); await w.send(); w.it.putAwayNow(); await settle();
    expect([w.it.here.value, world.holding()], "nor is the page loaded anew under it").toEqual([false, true]);
    await w.arrive(); w.stage.activity.value = "speaking"; await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    w.stage.activity.value = null; await w.reply("Morgen regnet es.");
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Morgen regnet es."]);
  });

  it("and did not get there, it comes back to say, for a while; the next turn of another page is not theirs for that", async () => {
    await w.call(); await w.send(); w.it.putAwayNow(); await settle();
    w.stage.note.value = "Nicht gesendet."; w.stage.draft.value = "Wie wird das Wetter?"; w.stage.sending.value = false; await settle();
    expect([w.it.here.value, w.stage.note.value, w.unread()]).toEqual([true, "Nicht gesendet.", 0]);
    w.stage.draft.value = ""; await w.pass(15_000);
    expect(w.it.here.value).toBe(false);
    w.gateway.isLoading = true; await settle(); await w.reply("Nein.");
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
  });

  it("into a turn that no longer read it, has a turn of its own, and one answer comes for both", async () => {
    await w.call(); await w.ask(); const fares = await w.add("queued"); w.it.putAwayNow(); await settle();
    await fares("held"); await w.reply("Morgen regnet es.");
    expect(w.it.here.value).toBe(false);
    w.gateway.messages = [{ timestamp: new Date() }]; w.gateway.isLoading = true; await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    await w.reply("Am Sonntag scheint die Sonne.");
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Am Sonntag scheint die Sonne."]);
  });

  it("into a turn that no longer read it, and did not go out after all, leaves them the answer that came", async () => {
    await w.call(); await w.ask(); const fares = await w.add("queued"); w.it.putAwayNow(); await settle();
    await fares("held"); await w.reply("Morgen regnet es.");
    expect(w.it.here.value).toBe(false);
    await fares("undelivered");
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Morgen regnet es."]);
  });

  it("and no turn has read yet keeps its conversation here, where alone it stands, whatever the window shows", async () => {
    await w.call(); await w.turn("Ja."); const fares = await w.add("undelivered");
    w.it.openWindow(); await settle();
    expect([w.app.opened, w.it.here.value, w.gateway.currentSessionId]).toEqual([[{ session: "s1" }], false, "s1"]);
    await w.news("a", { sessionId: "s7", targetPath: "/" }); await w.it.open(w.it.news.value[0]!); await settle();
    expect([w.app.opened.at(-1), w.gateway.currentSessionId]).toEqual([{ session: "s7" }, "s1"]);
    await fares("consumed"); w.it.openWindow(); await settle();
    expect([w.app.opened.at(-1), w.gateway.currentSessionId]).toEqual([{ session: "s1" }, null]);
  });

  it("is told here also when they go to the window while it is still on its way, or call the figure once more", async () => {
    await w.call(); await w.send(); w.it.openWindow(); await settle();
    expect([w.app.opened, w.it.here.value]).toEqual([[{}], false]);
    // The conversation is made, and the message not in it yet.
    w.gateway.currentSessionId = "s1"; await w.call(); w.it.openWindow(); await settle();
    expect([w.app.opened.at(-1), w.calls.includes("leave session")]).toEqual([{ session: "s1" }, false]);
    await w.arrive(); await w.reply("Morgen regnet es.");
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Morgen regnet es."]);
  });
});

describe("called", () => {
  it("by voice it listens, and stops listening when nobody says anything", async () => {
    await w.call("word");
    expect([w.stage.talking.value, w.focused()]).toEqual([true, 0]);
    expect(w.it.words.value).toBe("Ich höre.");
    await w.call("word");
    expect(w.stage.talking.value).toBe(true);
    expect(w.app.told.at(-1)!.listens).toBe(true);
    // One long sentence is no silence.
    await w.pass(30_000); w.stage.phase.value = "hearing"; await w.pass(60_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, true]);
    w.stage.phase.value = "listening"; await w.pass(38_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, true]);
    await w.pass(3_000);
    expect([w.it.here.value, w.stage.talking.value, w.app.told.at(-1)!.listens]).toEqual([false, false, false]);
  });

  it("by voice, what was said since is known, and it goes at once when nobody was there", async () => {
    await w.call("word");
    expect(w.answered[0]!.word).toBe("Hey Starling");
    expect(await w.answered[0]!.sound()).toBe(w.app.sound);
    await w.pass(15_000); await w.nobodyCame();
    expect([w.it.here.value, w.it.composing.value]).toEqual([false, false]);
    // Somebody has come to it meanwhile, by hand.
    await w.call("word"); await w.pass(5_000); w.it.touch(); await w.pass(10_000); await w.nobodyCame();
    expect(w.it.here.value).toBe(true);
    await w.pass(CALLED_MS);
    expect(w.it.here.value).toBe(false);
    // Why it could not hear them has its time from then on, whenever they have come to it.
    await w.call("word"); await w.pass(5_000); w.it.touch(); await w.pass(35_000); await w.nobodyCame(true); await w.pass(CALLED_MS - 1_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(2_000);
    expect(w.it.here.value).toBe(false);
    // Nor does it take anything else along that it is there for.
    await w.news("Bericht"); await w.call("word"); await w.pass(1_000); await w.nobodyCame();
    expect(w.it.here.value).toBe(true);
    await w.pass(NEWS_MS + 1_000);
    expect(w.it.here.value).toBe(false);
  });

  it("by hand before the talk they called for could begin, it begins none, and the word is listened for again", async () => {
    w.gateway.connected = false; await w.call("word"); await w.call("word");
    expect(w.app.fetched).toBe(0);
    await w.call();
    expect(w.app.fetched).toBe(1);
    w.gateway.connected = true; await w.pass(1_000);
    expect([w.answered.length, w.focused()]).toEqual([0, 1]);
    await w.call();
    expect(w.app.fetched).toBe(1);
    // The same when they turn to it in another way, or send it away.
    for (const other of [() => w.it.touch(), () => w.it.putAwayNow()]) {
      w.app.fetched = 0;
      w.gateway.connected = false; await w.call("word"); other();
      expect(w.app.fetched).toBe(1);
      w.gateway.connected = true; await w.pass(1_000);
      expect(w.answered).toEqual([]);
    }
    // Nobody has fetched it where the microphone was refused.
    w.app.fetched = 0; await w.call("word"); await w.nobodyCame(true);
    expect(w.app.fetched).toBe(1);
  });

  it("by a word nobody said, it does not leave a question on the screen that was sent away", async () => {
    w.gateway.waitsForMe = ["a1"]; await w.pass(ELSEWHERE_MS + 1_000);
    expect(w.it.here.value).toBe(true);
    w.it.putAwayNow(); await settle();
    await w.call("word"); await w.pass(15_000);
    expect(w.it.here.value).toBe(true);
    await w.nobodyCame();
    expect(w.it.here.value).toBe(false);
    // Where it cannot listen, it says so to whoever may be there, and goes as well.
    w.stage.canTalk.value = false; await w.call("word"); await w.pass(CALLED_MS - 1_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(2_000);
    expect(w.it.here.value).toBe(false);
    // The same without a microphone.
    w.stage.canTalk.value = true; await w.call("word"); await w.pass(35_000); await w.nobodyCame(true); await w.pass(CALLED_MS - 1_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(2_000);
    expect(w.it.here.value).toBe(false);
    // Whoever is there and has called has it again until it is answered.
    await w.call("word"); await w.pass(5_000); w.it.touch(); await w.nobodyCame(); await w.pass(CALLED_MS + 1_000);
    expect(w.it.here.value).toBe(true);
  });

  it("does not listen on when nobody goes on with the talk, whatever else it is there for", async () => {
    await w.call("word"); await w.ask(); w.stage.phase.value = "thinking"; w.app.leftAt = Date.now();
    await w.pass(170_000);
    expect(w.stage.talking.value, "they wait for what they have asked for").toBe(true);
    await w.reply("Drei Rechnungen sind offen."); w.stage.phase.value = "speaking"; await w.pass(60_000);
    expect(w.stage.talking.value, "it still reads that out").toBe(true);
    w.stage.phase.value = "listening"; await w.pass(38_000);
    expect(w.stage.talking.value).toBe(true);
    await w.pass(3_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, false]);
    await w.pass(60 * 60_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, false]);
    // The pointer left on it, a question that waits, a turn that takes very long.
    w.app.leftAt = undefined; await w.pass(20_000);
    for (const keep of [() => { w.it.over.value = true; }, () => { w.gateway.waitsForMe = ["a1"]; }]) {
      await w.call("word"); keep(); await w.pass(45_000);
      expect([w.it.here.value, w.stage.talking.value]).toEqual([true, false]);
    }
    w.it.over.value = false; w.gateway.waitsForMe = []; await settle();
    // What it says of its work meanwhile is no word of theirs.
    await w.call("word"); await w.ask(); w.stage.phase.value = "thinking";
    for (let line = 0; line < 5; line += 1) { await w.pass(27_000); w.stage.activity.value = "line"; await w.pass(3_000); w.stage.activity.value = null; }
    await w.pass(27_000);
    expect(w.stage.talking.value).toBe(true);
    w.stage.activity.value = "line"; await w.pass(4_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, false]);
    // A question comes up after so long: they have as long for it as for anything else.
    w.stage.activity.value = null; w.stage.phase.value = "off"; await w.call("word"); w.stage.phase.value = "thinking"; await w.pass(100_000);
    w.stage.phase.value = "listening"; await w.pass(38_000);
    expect(w.stage.talking.value).toBe(true);
    await w.pass(3_000);
    expect(w.stage.talking.value).toBe(false);
  });

  it("by voice where it cannot listen, it says so, and asks for the speech service with every call", async () => {
    w.stage.canTalk.value = false; await w.call("word");
    expect([w.it.here.value, w.stage.talking.value, w.speechAsked()]).toEqual([true, false, 1]);
    await w.pass(CALL_WAITS_MS + 1_000);
    expect(w.it.words.value).toBe("Ich kann gerade nicht zuhören. Schreib mir bitte.");
    w.stage.canTalk.value = true;
    expect(w.it.words.value).toBe("Was kann ich für dich tun?");
    w.stage.canTalk.value = false; await w.call();
    expect([w.it.words.value, w.speechAsked()], "called by hand, they may want to write").toEqual(["Was kann ich für dich tun?", 2]);
  });

  it("before the gateway answers, it says so, and does what it was called for as soon as it can", async () => {
    Object.assign(w.gateway, { connected: false, connecting: true });
    await w.call();
    expect([w.it.words.value, w.it.offline.value, w.focused()]).toEqual(["Einen Moment, ich verbinde mich …", "verbindet …", 0]);
    expect(w.calls).not.toContain("connect");
    w.gateway.connecting = false; await settle();
    expect(w.it.words.value).toBe("Ich erreiche den Server gerade nicht. Ich versuche es weiter.");
    await w.call();
    expect(w.calls).toContain("connect");
    w.gateway.connected = true; await settle();
    expect([w.focused(), w.it.offline.value, w.it.words.value]).toEqual([1, "", "Was kann ich für dich tun?"]);
    await w.pass(3_000);
    expect(w.focused(), "once").toBe(1);
    // Somebody who meanwhile clicks somewhere else in it does not lose the place they are at.
    w.gateway.connected = false; await w.call(); w.it.touch(); w.gateway.connected = true; await settle();
    expect(w.focused()).toBe(1);
  });

  it("by voice, it listens a little later as well, but not long after", async () => {
    w.stage.canTalk.value = false;
    await w.call("word"); await w.pass(CALL_WAITS_MS - 2_000); w.stage.canTalk.value = true; await settle();
    expect(w.stage.talking.value).toBe(true);
    w.it.putAwayNow(); await settle();
    w.gateway.connected = false; await w.call("word"); await w.pass(CALL_WAITS_MS + 2_000); w.gateway.connected = true; await settle();
    expect(w.stage.talking.value).toBe(false);
    // Sent away in the meantime.
    w.gateway.connected = false; await w.call("word"); w.it.putAwayNow(); await settle(); w.gateway.connected = true; await settle();
    expect(w.stage.talking.value).toBe(false);
  });

  it("while the app asks something in its place, it waits for that", async () => {
    await w.app.update({ asks: true }); await w.news("Bericht");
    await w.call();
    expect([w.app.sight, w.focused(), w.unread()]).toEqual(["hidden", 0, 1]);
    await w.app.update({ asks: false });
    expect([w.app.sight, w.focused(), w.unread()]).toEqual(["shown", 1, 0]);
    w.it.putAwayNow(); await settle();
    await w.app.update({ asks: true }); await w.call("word");
    expect([w.app.sight, w.stage.talking.value]).toEqual(["hidden", false]);
    await w.app.update({ asks: false });
    expect([w.app.sight, w.stage.talking.value]).toEqual(["shown", true]);
  });

  it("listens and speaks only for somebody who sees it", async () => {
    expect(world.heard.value).toBe(false);
    await w.call("word");
    expect(world.heard.value).toBe(true);
    // The bar says that the assistant works on the screen: one can still tell it to stop.
    await w.app.update({ works: true });
    expect(world.heard.value).toBe(true);
    w.app.called = false; await w.app.update({ quiet: true });
    expect(world.heard.value).toBe(false);
  });

  it("by hand while it has made room, it takes nothing for read that comes out with it long after", async () => {
    await w.call(); await w.ask(); await w.app.update({ works: true }); await w.call();
    expect(w.app.sight).toBe("aside");
    await w.pass(60_000); w.app.idleS = Infinity; await w.pass(180_000);
    await w.ofTheGateway("Bericht"); await w.app.update({ works: false }); await w.pass(120_000);
    expect([w.app.sight, w.it.news.value.map(({ seen }) => seen)]).toEqual(["shown", [false]]);
    w.gateway.isLoading = false; await settle();
    // Soon after, it is what they have called it for.
    w.app.idleS = 0; await w.pass(NEWS_MS + 1_000); w.app.idleS = null;
    await w.app.update({ works: true }); await w.ofTheGateway("Zweiter"); await w.call(); await w.pass(CALL_WAITS_MS - 2_000);
    await w.app.update({ works: false });
    expect(w.it.news.value.map(({ seen }) => seen)).toEqual([true]);
  });

  it("by a word nobody said, it takes nothing for read", async () => {
    w.app.idleS = 600;
    await w.app.update({ quiet: true }); await w.news("Bericht");
    expect(w.unread()).toBe(1);
    await w.call("word"); await w.pass(CALLED_MS + 5_000);
    w.app.called = false; await w.app.update();
    expect(w.unread()).toBe(1);
    // Somebody who speaks to it from across the room has seen it, without a key or the mouse.
    await w.call("word"); await w.ask(); await w.app.update({ called: false });
    expect([w.app.sight, w.unread()]).toEqual(["hidden", 0]);
    await w.app.update({ quiet: false }); await w.reply("Ja."); await w.pass(CALLED_MS + 1_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
  });
});

describe("news", () => {
  it("bring it, are read, and are gone with it", async () => {
    await w.news("Bericht");
    expect(w.app.told).toContainEqual({ signedIn: true, unread: 1, listens: false });
    expect(w.app.here).toEqual([false, true]);
    expect(w.unread(), "the figure tells it now").toBe(0);
    await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.it.news.value.length]).toEqual([false, 0]);
    expect(w.unread()).toBe(0);
  });

  it("wait for somebody who is away, and for the end of not to be disturbed", async () => {
    w.app.idleS = 600;
    await w.news("Bericht");
    await w.pass(10 * 60_000);
    expect(w.it.here.value).toBe(true);
    w.app.idleS = 0; await w.pass(NEWS_MS + 1_000);
    expect(w.it.here.value).toBe(false);
    await w.app.update({ quiet: true });
    await w.news("Zweiter"); await w.pass(10 * 60_000);
    expect([w.app.sight, w.unread()]).toEqual(["hidden", 1]);
    await w.app.update({ quiet: false });
    expect([w.app.sight, w.ids(w.it.news.value)]).toEqual(["shown", ["Zweiter"]]);
    await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
    // Sent away by the app before it was let show anything.
    await w.app.update({ quiet: true }); await w.news("Dritter"); w.app.tell({ type: "leave" }); await settle();
    expect([w.it.here.value, w.unread()]).toEqual([false, 1]);
    await w.call(); w.it.putAwayNow(); await settle();
    expect(w.unread()).toBe(0);
  });

  it("are left to the app's window in front, and come with the figure when nobody noticed them there", async () => {
    await w.app.update({ window: true });
    await w.ofTheGateway("Bericht");
    expect([w.app.own, w.app.sight, w.unread(), world.heard.value]).toEqual([false, "window", 0, false]);
    await w.pass(WINDOW_TELLS_MS - 2_000);
    expect(w.app.sight).toBe("window");
    await w.pass(3_000);
    expect([w.app.own, w.app.sight]).toEqual([true, "shown"]);
    // On show, it stays beside the window for its time.
    await w.pass(NEWS_MS - 5_000);
    expect(w.app.sight).toBe("shown");
    await w.pass(6_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
    // It is not in front any more: at once, and what is told by then is not cut short when it is again.
    await w.ofTheGateway("Zweiter"); await w.app.update({ window: false });
    expect(w.app.sight).toBe("shown");
    await w.pass(3_000); await w.app.update({ window: true });
    expect(w.app.sight).toBe("shown");
  });

  it("noticed in the app's window are not told once more, whichever page hears of them first", async () => {
    await w.app.update({ window: true });
    await w.ofTheGateway("Bericht"); await w.pass(3_000); await w.app.toldInWindow(`Bericht ${AT}`);
    await w.app.toldInWindow(`Zweiter ${AT}`); await w.ofTheGateway("Zweiter");
    await w.app.update({ window: false }); await w.pass(WINDOW_TELLS_MS + 1_000);
    expect([w.it.here.value, w.unread(), w.it.news.value]).toEqual([false, 0, []]);
    // What stands here by then stays until it is read.
    await w.ofTheGateway("Dritter"); await w.pass(2_000);
    await w.app.toldInWindow(`Dritter ${AT}`); w.app.idleS = 600; await w.pass(NEWS_MS - 4_000);
    expect([w.it.here.value, w.unread()]).toEqual([true, 0]);
    await w.pass(4_000);
    expect(w.it.here.value).toBe(false);
  });

  it("taken down in one place are done with in both", async () => {
    await w.ofTheGateway("Bericht"); await w.pass(1_000); await w.app.toldInWindow(`Bericht ${AT}`, true);
    expect([w.it.here.value, useNotificationStore().items]).toEqual([false, []]);
    await w.ofTheGateway("Zweiter"); w.it.dismiss(w.it.news.value[0]!);
    await w.ofTheGateway("Dritter"); w.it.nextNews();
    await w.news("eigene"); w.it.nextNews();
    expect(w.app.windowHeard).toEqual(["Zweiter", "Dritter"].map((id) => ({ matter: `${id} ${AT}`, done: true })));
  });

  it("that have waited are not the window's: it shows them no more", async () => {
    await w.app.update({ quiet: true }); await w.ofTheGateway("Bericht"); await w.pass(60 * 60_000);
    await w.app.update({ window: true });
    expect([w.app.sight, w.unread()]).toEqual(["hidden", 1]);
    await w.app.update({ quiet: false });
    expect([w.app.sight, w.unread()]).toEqual(["shown", 0]);
  });

  it("of its own page come beside the window, which knows nothing of them", async () => {
    await w.app.update({ window: true }); await w.news("Entwurf");
    expect(w.app.sight).toBe("shown");
  });

  it("a question is the window's once somebody has had it before them there, for as long as they have the window", async () => {
    await w.app.update({ window: true });
    w.gateway.waitsForMe = ["a1"]; await w.pass(ELSEWHERE_MS + WINDOW_TELLS_MS - 2_000);
    expect(w.app.sight).toBe("window");
    await w.app.toldInWindow("prompt:a1"); await w.pass(60_000);
    expect([w.app.sight, w.unread()]).toEqual(["window", 0]);
    // It stands on another of its pages now.
    await w.app.toldInWindow("prompt:a1"); await w.pass(60_000);
    expect(w.app.sight).toBe("window");
    await w.app.update({ window: false });
    expect(w.app.sight).toBe("shown");
    // One nobody saw there, and one of another conversation.
    w.gateway.waitsForMe = []; await w.app.update({ window: true });
    w.gateway.waitsForMe = ["a2"]; await w.pass(ELSEWHERE_MS + WINDOW_TELLS_MS + 1_000);
    expect(w.app.sight).toBe("shown");
    await w.app.toldInWindow("prompt:a2"); await w.pass(5_000);
    expect(w.app.sight, "come out with it, the figure does not go because somebody sees it there as well").toBe("shown");
    w.gateway.waitsForMe = []; await settle();
    await w.news("prompt:a3", { sticky: true }); await w.app.toldInWindow("prompt:a3"); await w.pass(60_000);
    expect([w.app.sight, w.ids(w.it.news.value)]).toEqual(["window", ["prompt:a3"]]);
    await w.app.toldInWindow("prompt:a3", true);
    expect(w.it.news.value).toEqual([]);
    // Whichever page hears of it first: it still waits.
    await w.app.toldInWindow("prompt:a4"); await w.news("prompt:a4", { sticky: true }); await w.pass(60_000);
    await w.app.update({ window: false });
    expect([w.app.sight, w.ids(w.it.news.value)]).toEqual(["shown", ["prompt:a4"]]);
  });

  it("that come when somebody has just left, or locked the computer, wait for them", async () => {
    w.app.leftAt = Date.now(); await w.pass(2_000);
    await w.news("Bericht"); await w.pass(5 * 60_000);
    expect([w.it.here.value, w.it.news.value.map(({ seen }) => seen)]).toEqual([true, [false]]);
    Object.assign(w.app, { leftAt: undefined, idleS: Infinity }); await w.pass(5 * 60_000);
    expect(w.it.news.value.map(({ seen }) => seen)).toEqual([false]);
    w.app.idleS = 0; await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
    // Typed, and gone at once: that they wrote just now says nothing of what comes after.
    await w.call(); await w.ask(); w.app.leftAt = Date.now(); await w.pass(2_000); await w.reply("Drei Rechnungen sind offen."); await w.pass(5 * 60_000);
    await w.app.update({ called: false, quiet: true });
    expect(w.unread()).toBe(1);
    w.app.leftAt = undefined; await w.app.update({ quiet: false }); await w.pass(60_000);
    expect(w.unread()).toBe(0);
    // However lately they have spoken with it: who does that needs no key, but sees nothing on a locked screen.
    w.app.idleS = 600; await w.call("word"); await w.ask(); await w.pass(5_000);
    await w.ofTheGateway("Zweiter"); await w.pass(NEWS_MS - 2_000);
    expect(w.it.news.value.map(({ seen }) => seen)).toEqual([true]);
    await w.ask(); w.stage.phase.value = "thinking"; await w.pass(5_000); w.app.idleS = Infinity;
    await w.ofTheGateway("Dritter"); await w.reply("Drei Rechnungen sind offen."); await w.pass(120_000);
    expect(w.it.news.value.filter(({ seen }) => !seen).map(({ id }) => id)).toEqual(["Dritter"]);
    expect(JSON.parse(stored.get("sai_companion")!).news.map(({ id }: { id: string }) => id)).toEqual(["answer:s1", "Dritter"]);
  });

  it("that came while it had made room are not read by speaking to it", async () => {
    await w.call("word"); await w.app.update({ works: true });
    await w.news("Bericht"); await w.news("Zweiter"); await w.ask();
    expect([w.app.sight, w.unread()]).toEqual(["aside", 2]);
    await w.app.update({ works: false }); w.it.touch(); await w.app.update({ works: true });
    expect(w.unread(), "now they were on show").toBe(0);
  });

  it("go after their time where nobody knows whether somebody was there, and are counted until the figure is called", async () => {
    w.app.idleS = null;
    await w.news("Bericht"); await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 1]);
    await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); await w.pass(CALLED_MS + 1_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
  });

  it("are not seen for the time a computer slept", async () => {
    await w.news("Bericht"); await w.pass(2_000);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000); w.stage.now.value = Date.now(); await settle();
    expect([w.it.here.value, w.it.news.value.map(({ seen }) => seen)]).toEqual([true, [false]]);
    await w.pass(NEWS_MS);
    expect(w.it.here.value).toBe(false);
  });

  it("are not seen for the time in which the app did not answer", async () => {
    let goesOn!: () => void;
    w.app.hangs = new Promise((resolve) => { goesOn = resolve; });
    await w.news("Bericht"); await w.pass(60_000); goesOn(); await settle();
    expect(w.it.news.value.map(({ seen }) => seen)).toEqual([false]);
    await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.unread()]).toEqual([false, 0]);
  });

  it("stay until all on show have had their time, when no others wait", async () => {
    await w.news("Bericht"); await w.pass(10_000); await w.news("Zweiter"); await w.pass(NEWS_MS - 5_000);
    expect(w.ids(w.it.newsShown.value)).toEqual(["Zweiter", "Bericht"]);
  });

  it("are kept up to a number, and shown three at a time until all have had theirs", async () => {
    for (let count = 0; count < 25; count += 1) await w.news(`n${count}`);
    expect([w.it.news.value.length, w.ids(w.it.newsShown.value)]).toEqual([20, ["n24", "n23", "n22"]]);
    w.it.nextNews(); await settle();
    expect(w.ids(w.it.newsShown.value)).toEqual(["n21", "n20", "n19"]);
    await w.pass(NEWS_MS + 1_000);
    expect([w.ids(w.it.newsShown.value), w.it.news.value.length]).toEqual([["n18", "n17", "n16"], 14]);
    // Sent away, those that were on show are read.
    w.it.putAwayNow(); await settle();
    expect(w.unread()).toBe(11);
    await w.pass(20 * NEWS_MS);
    expect(w.it.here.value).toBe(false);
    await w.call();
    expect(w.ids(w.it.newsShown.value)).toEqual(["n15", "n14", "n13"]);
    // And where nobody knows whether somebody is there, the others have their turn all the same.
    w.app.idleS = null; await w.pass(LATELY_MS); await w.pass(4 * NEWS_MS);
    expect(w.it.here.value).toBe(false);
  });

  it("that were sent away do not come back with the next, and the same matter told anew does", async () => {
    await w.news("Bericht", { sticky: true });
    w.it.putAwayNow(); await settle();
    await w.news("Zweiter", { sticky: true });
    expect(w.ids(w.it.news.value)).toEqual(["Zweiter"]);
    w.it.putAwayNow(); await settle();
    await w.pass(1_000); await w.news("Bericht", { message: "neu", sticky: true });
    expect([w.it.here.value, w.it.news.value.map(({ message }) => message)]).toEqual([true, ["neu"]]);
    await w.pass(1_000); await w.news("Bericht", { message: "noch neuer", sticky: true });
    expect(w.it.news.value.map(({ message }) => message)).toEqual(["noch neuer"]);
  });

  it("of a question in another chat come later, not beside its own card, and end with it", async () => {
    w.gateway.waitsForMe = ["here"]; await settle();
    await w.news("prompt:here", { sticky: true }); await w.news("prompt:there", { sticky: true });
    expect([w.ids(w.it.news.value), w.it.here.value]).toEqual([["prompt:there"], false]);
    w.gateway.waitsForMe = []; await settle();
    await w.pass(ELSEWHERE_MS + 1_000);
    expect(w.it.here.value).toBe(true);
    useNotificationStore().dismiss("prompt:there"); await settle();
    expect(w.ids(w.it.news.value)).not.toContain("prompt:there");
  });

  it("closed by hand take the figure with them, but not a conversation", async () => {
    await w.news("Bericht"); await w.news("Zweiter");
    w.it.touch(); w.it.over.value = true; w.it.dismiss(w.it.news.value[0]!); await settle();
    expect(w.it.here.value).toBe(true);
    w.it.touch(); w.it.over.value = true; w.it.dismiss(w.it.news.value[0]!); await settle();
    expect(w.it.here.value).toBe(false);
    await w.call(); await w.news("Dritter"); w.it.dismiss(w.it.news.value[0]!); await settle();
    expect(w.it.here.value).toBe(true);
    expect(useNotificationStore().items).toEqual([]);
    const done = vi.fn();
    await w.news("Vierter", { action: { label: "Nochmal", run: done } }); w.it.run(w.it.news.value[0]!);
    expect([done.mock.calls.length, w.it.news.value]).toEqual([1, []]);
  });

  it("lead to their conversation right here, and to everything else in the window", async () => {
    await w.news("a", { sessionId: "s7", targetPath: "/" }); await w.it.open(w.it.news.value[0]!);
    expect([w.gateway.currentSessionId, w.it.composing.value, w.app.opened]).toEqual(["s7", true, []]);
    w.stage.scene.value = { ...w.stage.scene.value, caption: "Drei Rechnungen sind offen.", asked: "?" };
    expect(w.it.words.value, "also when it is from this morning").toBe("Drei Rechnungen sind offen.");
    await w.news("b", { sessionId: "job", targetPath: "/jobs" }); await w.it.open(w.it.news.value[0]!); await settle();
    expect([w.it.here.value, w.gateway.currentSessionId], "what was talked about here is still here").toEqual([false, "s7"]);
    // It is gone, or cannot be read just now: the window looks for it, and says so when there is none.
    await w.news("c", { sessionId: "gone", targetPath: "/" }); await w.it.open(w.it.news.value[0]!);
    expect(w.app.opened).toEqual([{ path: "/jobs" }, { session: "gone" }]);
    // A browser that needs a hand has no page of its own (core/src/tools/browser-assist.ts): the stage brings it up, as every page does.
    await w.news("d", { sessionId: "s8", targetPath: undefined }); await w.it.open(w.it.news.value[0]!);
    expect([w.app.opened.at(-1), w.gateway.currentSessionId]).toEqual([{ path: "/stage" }, "s7"]);
  });

  it("opened in the window, do not take along the one that moves up into their place", async () => {
    const [job, gone, other] = [{}, { sessionId: "gone", targetPath: "/" }, { sessionId: "s7", targetPath: "/" }];
    for (const [where, opened] of [[job, { path: "/jobs" }], [gone, { session: "gone" }], [other, { session: "s7" }]] as const) {
      load();
      if (where === other) { await w.call(); await w.ask(); }
      await w.app.update({ quiet: true, called: false });
      for (const id of ["eins", "zwei", "drei", "vier"]) await w.news(id, where);
      await w.app.update({ quiet: false });
      expect(w.ids(w.it.newsShown.value)).toEqual(["vier", "drei", "zwei"]);
      await w.it.open(w.it.newsShown.value[0]!); await settle();
      expect([w.app.opened, w.it.here.value, w.ids(w.it.news.value), w.unread()]).toEqual([[opened], false, ["eins"], 1]);
    }
  });

  it("opened while a turn runs, leave the figure to its question", async () => {
    await w.call(); await w.ask();
    await w.news("a", { sessionId: "s7", targetPath: "/" }); await w.it.open(w.it.news.value[0]!);
    await w.news("b"); await w.it.open(w.it.news.value[0]!); await settle();
    expect([w.app.opened, w.gateway.currentSessionId, w.it.here.value]).toEqual([[{ session: "s7" }, { path: "/jobs" }], "s1", false]);
    await w.reply("Ja.");
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Ja."]);
  });
});

describe("over a reload and a lost connection", () => {
  const ofTheGateway = (id: string, createdAt: string) => w.ofTheGateway(id, createdAt);

  it("keeps the news nobody saw, for the account they are for", async () => {
    await w.app.update({ quiet: true });
    await ofTheGateway("eins", "2027-01-15T08:00:00.000Z"); await ofTheGateway("zwei", "2027-01-15T08:05:00.000Z");
    await w.news("eigene");
    load();
    expect([w.ids(w.it.news.value), w.known().since()]).toEqual([["zwei", "eins"], "2027-01-15T08:05:00.000Z"]);
    await ofTheGateway("dazu", "2027-01-15T08:04:00.000Z");
    load();
    expect([w.ids(w.it.news.value), w.known().since()]).toEqual([["dazu", "zwei", "eins"], "2027-01-15T08:05:00.000Z"]);
    await w.call(); w.it.putAwayNow(); await settle();
    load();
    expect([w.it.news.value, w.known().since()]).toEqual([[], "2027-01-15T08:05:00.000Z"]);
    await ofTheGateway("gelesen", "2027-01-15T08:30:00.000Z"); await w.pass(15_000);
    expect(w.ids(w.it.news.value)).toEqual(["gelesen"]);
    load();
    expect(w.it.news.value).toEqual([]);
    await w.app.update({ quiet: true }); await ofTheGateway("drei", "2027-01-15T09:00:00.000Z");
    load({ token: signIn("jonas") });
    expect([w.it.news.value, w.known().since()]).toEqual([[], undefined]);
  });

  it("keeps nothing of one person's for the next who signs in", async () => {
    await w.app.update({ quiet: true }); await ofTheGateway("eins", "2027-01-15T08:00:00.000Z");
    w.gateway.token = signIn("jonas"); await settle();
    await ofTheGateway("zwei", "2027-01-15T08:05:00.000Z");
    load({ token: signIn("jonas") });
    expect([w.it.news.value, w.known().since()]).toEqual([[], undefined]);
  });

  it("keeps an answer nobody saw, as a notice of its conversation", async () => {
    await w.call(); await w.ask("s1"); w.it.putAwayNow(); await settle(); await w.app.update({ quiet: true }); await w.reply("Drei Rechnungen sind offen.");
    load(); load();
    expect(w.it.news.value.map(({ title, message, sessionId }) => [title, message, sessionId])).toEqual([["Deine Antwort ist da", "Drei Rechnungen sind offen.", "s1"]]);
    expect([w.it.here.value, w.known().since()], "its time is of this page's own clock").toEqual([true, undefined]);
    await w.it.open(w.it.news.value[0]!); await settle();
    expect([w.gateway.currentSessionId, w.it.composing.value]).toEqual(["s1", true]);
    load();
    expect(w.it.news.value, "that was seen").toEqual([]);
    // With nothing but a card, and one they have read.
    const list = { id: "st1", kind: "list", title: "", items: ["a"], at: new Date() };
    w.app.idleS = 600; await w.call(); await w.ask(); w.stage.scene.value = { ...w.stage.scene.value, shown: [list], standing: ["st1"], fresh: ["st1"] }; w.gateway.isLoading = false; await settle();
    load();
    expect(w.it.news.value.map(({ message }) => message)).toEqual(["Es gibt etwas anzuschauen."]);
    w.it.nextNews(); await w.call(); await w.turn("Ja."); await w.pass(10_000);
    load();
    expect(w.it.news.value).toEqual([]);
  });

  it("called while the conversation still goes on, shows that answer itself, and not beside it once more", async () => {
    await w.call(); await w.ask("s1"); w.it.putAwayNow(); await settle(); await w.app.update({ quiet: true }); await w.reply("Drei Rechnungen sind offen.");
    /** The page as it is after a reload, back in its conversation, whose last word is so old. */
    const loadedAnew = async (ago: number) => {
      load(); await w.app.update({ quiet: true });
      w.gateway.currentSessionId = "s1"; w.gateway.messages = [{ timestamp: new Date(Date.now() - ago) }]; w.stage.scene.value = { ...w.stage.scene.value, caption: "Drei Rechnungen sind offen.", asked: "?" }; await settle();
      expect([w.ids(w.it.news.value), w.unread()]).toEqual([["answer:s1"], 1]);
    };
    await loadedAnew(5 * 60_000);
    w.app.idleS = 600; await w.app.update({ asks: true }); await w.call();
    // Not before their eyes yet: it is counted, and kept.
    expect([w.app.sight, w.it.news.value, w.unread()]).toEqual(["hidden", [], 1]);
    await loadedAnew(5 * 60_000);
    await w.call();
    expect([w.app.sight, w.it.news.value, w.it.words.value, w.unread()]).toEqual(["shown", [], "Drei Rechnungen sind offen.", 0]);
    load();
    expect(w.it.news.value, "they have it before them").toEqual([]);
  });

  it("called in one conversation, leaves the answer of another one a notice", async () => {
    await w.app.update({ quiet: true }); await w.news("answer:s1"); await w.news("answer:s2");
    w.gateway.currentSessionId = "s1"; w.gateway.messages = [{ timestamp: new Date() }]; await settle(); await w.call();
    expect(w.ids(w.it.news.value)).toEqual(["answer:s2"]);
  });

  it("called for something new, keeps the old answer as a notice", async () => {
    await w.call(); await w.ask("s1"); w.it.putAwayNow(); await settle(); await w.app.update({ quiet: true }); await w.reply("Drei Rechnungen sind offen.");
    load(); w.gateway.currentSessionId = "s1"; w.gateway.messages = [{ timestamp: new Date(Date.now() - 2 * CONVERSATION_MS) }]; await settle();
    await w.call();
    expect([w.gateway.currentSessionId, w.ids(w.it.newsShown.value)]).toEqual([null, ["answer:s1"]]);
  });

  it("tells the gateway up to when it knows them all", async () => {
    expect(w.known().since()).toBeUndefined();
    w.known().until("2027-01-15T08:00:00.000Z");
    await ofTheGateway("alt", "2027-01-15T07:00:00.000Z");
    expect(w.known().since()).toBe("2027-01-15T08:00:00.000Z");
    await ofTheGateway("neu", "2027-01-15T08:30:00.000Z");
    w.known().until("2027-01-15T08:20:00.000Z");
    expect(w.known().since()).toBe("2027-01-15T08:30:00.000Z");
    await w.news("eigene", { createdAt: "2027-01-15T10:00:00.000Z" });
    expect(w.known().since(), "the page's own clock may be another").toBe("2027-01-15T08:30:00.000Z");
  });

  it("goes on trying after the store has given up, but not where it is not let in", async () => {
    w.gateway.connected = false; w.gateway.reconnecting = true;
    await w.pass(60_000);
    expect(w.calls).not.toContain("connect");
    w.gateway.reconnecting = false; await w.pass(90_000);
    expect(w.calls.filter((made) => made === "connect")).toHaveLength(3);
    for (const state of ["connecting", "authFailed", "accessDenied"] as const) {
      w.calls.length = 0; w.gateway[state] = true; await w.pass(60_000);
      expect(w.calls, state).toEqual([]);
      w.gateway[state] = false;
    }
  });
});

describe("signing in and out, which is done in the window", () => {
  it("connects for whoever signs in first", async () => {
    load({ token: "" }); w.gateway.connected = false;
    expect(w.app.told.at(-1)).toEqual({ signedIn: false, unread: 0, listens: false });
    w.gateway.token = signIn("mira"); await settle();
    expect(w.calls).toEqual(["connect"]);
    expect(w.app.told.at(-1)).toEqual({ signedIn: true, unread: 0, listens: false });
  });

  it("connects for whoever has signed in while this page was still being loaded", async () => {
    // The app had looked for a sign-in before that, and this page was not there yet to hear of it.
    load(); w.gateway.connected = false;
    await w.pass(1_000);
    expect(w.calls).toEqual(["connect"]);
  });

  it("goes on when the same person is back", async () => {
    await w.call(); await w.turn("Ja."); await w.news("Bericht"); w.calls.length = 0;
    w.gateway.token = ""; w.gateway.connected = false; await settle();
    expect([w.calls, w.app.told.at(-1)!.signedIn]).toEqual([[], false]);
    w.gateway.token = signIn("mira", 2); await settle();
    expect([w.calls, w.app.told.at(-1)!.signedIn]).toEqual([["connect"], true]);
    expect([w.gateway.currentSessionId, w.ids(w.it.news.value)]).toEqual(["s1", ["Bericht"]]);
    // A newer sign-in of theirs while the connection stands.
    w.gateway.connected = true; w.gateway.token = signIn("mira", 3); await settle();
    expect(w.calls).toEqual(["connect"]);
  });

  it("begins anew for somebody else, who sees nothing of what was there", async () => {
    await w.call(); await w.turn("Ja."); w.calls.length = 0;
    w.gateway.token = signIn("jonas"); await settle();
    expect(w.calls).toEqual(["disconnect", "leave session", "start over"]);
    expect(w.app.told.at(-1)!.signedIn, "not shown again before that").toBe(false);
    load({ token: "a key of its own" }); w.gateway.token = "another key"; await settle();
    expect(w.calls).toContain("start over");
  });
});

describe("the window", () => {
  it("goes on with the conversation, which is then no longer held here", async () => {
    await w.call(); await w.turn("Ja.");
    w.it.openWindow(); await settle();
    expect(w.app.opened).toEqual([{ session: "s1" }]);
    expect([w.gateway.currentSessionId, w.it.here.value]).toEqual([null, false]);
    await w.call(); w.it.openWindow();
    expect(w.app.opened.at(-1)).toEqual({});
    // One that is over is not taken up again.
    await w.call(); await w.turn("Ja."); await w.pass(CONVERSATION_MS + 60_000); await w.news("Bericht"); w.it.openWindow();
    expect(w.app.opened.at(-1)).toEqual({});
    await w.call(); await w.ask("s2");
    w.it.openWindow(); await settle();
    expect([w.app.opened.at(-1), w.it.here.value]).toEqual([{ session: "s2" }, false]);
  });

  it("is offered beside the figure, a new conversation only where one goes on", async () => {
    const names = () => w.it.tools.value.map(({ name }) => name);
    await w.news("Bericht");
    expect(names()).toEqual(["window", "away"]);
    await w.call();
    expect(names()).toEqual(["window", "away"]);
    await w.turn("Ja.");
    expect(names()).toEqual(["window", "new", "away"]);
    w.app.tell({ type: "side", side: "left" });
    expect(w.it.side.value).toBe("left");
  });

  it("shows the settings of a picture, for which a card has no room", async () => {
    w.gateway.currentSessionId = "s1"; w.gateway.waitsForMe = ["i1"]; w.stage.imageSettings.value = {}; await settle();
    expect(w.calls).toContain("close form");
    expect(w.app.opened).toEqual([{ session: "s1" }]);
  });
});

it("shows only what belongs to the last answer", async () => {
  const table = (id: string) => ({ id, kind: "table", title: id, rows: [["a"]], columns: ["x"], at: new Date() });
  w.stage.scene.value = { shown: [table("st1"), table("st2"), table("st3"), table("st4")], standing: ["st1", "st2", "st3", "st4"], fresh: ["st2", "st3", "st4"], caption: "Hier.", more: false, asked: "?" };
  expect(w.it.surfaces.value.map(({ id }) => id)).toEqual(["st3", "st4"]);
  w.stage.scene.value = { ...w.stage.scene.value, fresh: [] };
  expect(w.it.surfaces.value).toEqual([]);
});

it("begins with an app around it as it does without one", async () => {
  const { gateway: _gateway, ...rest } = w.stage;
  world.stage = { ...rest, gateway: w.gateway };
  const drawn = await renderToString(createSSRApp({ setup: () => { const { here } = useCompanion({ bridge: undefined, focusField: () => {} }); return () => String(here.value); } }));
  expect(drawn).toBe("true");
});
