import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, createSSRApp, effectScope, nextTick, reactive, ref, type EffectScope, type Ref } from "vue";
import { renderToString } from "vue/server-renderer";
import type { CompanionBridge, CompanionEvent } from "@/desktop/bridge";
import { useNotificationStore } from "@/stores/notifications";
import { CALLED_MS, CONVERSATION_MS, ELSEWHERE_MS, NEWS_MS } from "./companionModel";

/** The figure's rules with everything around them invented: the conversation, the app, and the clock. */

const world = vi.hoisted(() => ({ stage: null as unknown, onSend: () => {} , updates: 0 }));
vi.mock("../stage/useStage", () => ({ useStage: ({ onSend }: { onSend: () => void }) => { world.onSend = onSend; return world.stage; } }));
vi.mock("../composables/appUpdate", async () => {
  const { ref: made } = await import("vue");
  return { appUpdatePending: made(false), applyAppUpdate: () => { world.updates += 1; } };
});
const { useCompanion } = await import("./useCompanion");
const { appUpdatePending } = await import("../composables/appUpdate") as unknown as { appUpdatePending: Ref<boolean> };

function invent() {
  const calls: string[] = [];
  const gateway = reactive({
    waitsForMe: [] as string[], sessionUserInputs: [] as Array<{ inputId: string }>, isLoading: false, connected: true, token: "t", modelUnreachable: false, accessDenied: false,
    messages: [] as Array<{ timestamp: Date }>, currentSessionId: null as string | null,
    leaveSession: () => { calls.push("leave session"); Object.assign(gateway, { currentSessionId: null, messages: [], isLoading: false, waitsForMe: [] }); },
    switchSession: async (id: string) => { if (id === "gone") throw new Error("gone"); calls.push(`switch ${id}`); gateway.currentSessionId = id; },
    closeUserInputForm: () => calls.push("close form"), connect: () => calls.push("connect"),
  });
  const talking = ref(false);
  const scene = ref({ shown: [] as unknown[], standing: [] as string[], fresh: [] as string[], caption: "", more: false, asked: "" });
  const stage = {
    gateway, lang: "de" as const, now: ref(Date.now()), needsSignIn: computed(() => !gateway.token), scene, caption: computed(() => scene.value.caption || "Ich arbeite daran."),
    imageSettings: ref<unknown>(null), draft: ref(""), startAnew: async () => { calls.push("new"); }, talking, phase: ref("off"), activity: ref<string | null>(null), canTalk: ref(true),
    voice: { stopSpeaking: () => calls.push("quiet"), toggleConversation: async () => { talking.value = !talking.value; calls.push(talking.value ? "talk" : "talk ends"); } },
  };
  world.stage = stage;
  const app = { here: [] as boolean[], told: [] as Array<{ signedIn: boolean; unread: number }>, opened: [] as unknown[], idleS: 0, tell: (_event: CompanionEvent) => {} };
  const bridge: CompanionBridge = {
    show: (here) => app.here.push(here), shape: () => {}, moveBy: () => {}, moved: () => {}, open: (where) => app.opened.push(where),
    tell: (state) => app.told.push(state), idle: async () => app.idleS, onEvent: (listener) => { app.tell = listener; },
  };
  let focused = 0;
  const scope: EffectScope = effectScope();
  const it: ReturnType<typeof useCompanion> = scope.run(() => useCompanion({ bridge, focusField: () => { focused += 1; } }))!;
  /** Time goes by, a second at a time as on the page. */
  const pass = async (ms: number): Promise<void> => {
    for (let gone = 0; gone < ms; gone += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      stage.now.value = Date.now();
      await nextTick(); await nextTick();
    }
  };
  const call = async (by: "hand" | "word" = "hand") => { app.tell({ type: "called", by }); app.tell({ type: "visible", visible: true }); await nextTick(); await nextTick(); };
  /** A turn from the person's words to the answer. */
  const turn = async (answer: string, ms = 3_000) => {
    world.onSend();
    gateway.currentSessionId ??= "s1";
    gateway.isLoading = true; await nextTick(); await pass(ms);
    scene.value = { ...scene.value, caption: answer, asked: "?" };
    gateway.messages.push({ timestamp: new Date() });
    gateway.isLoading = false; await nextTick(); await nextTick();
  };
  const news = async (id: string, more: Record<string, unknown> = {}) => { useNotificationStore().pushLocalNotification({ id, title: id, message: "fertig", targetPath: "/jobs", ...more }); await nextTick(); await nextTick(); };
  return { it, stage, gateway, app, calls, pass, call, turn, news, focused: () => focused, end: () => scope.stop() };
}

let w: ReturnType<typeof invent>;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setActivePinia(createPinia());
  world.updates = 0;
  appUpdatePending.value = false;
  w = invent();
});
afterEach(() => { w.end(); vi.useRealTimers(); });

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
    await w.call();
    world.onSend(); w.gateway.isLoading = true; await nextTick();
    await w.pass(CALLED_MS + 60_000);
    expect(w.it.here.value).toBe(true);
    w.it.putAwayNow(); await nextTick();
    expect(w.it.here.value).toBe(false);
    expect(w.calls).toContain("quiet");
    // Called once more, the turn counts again: it stays longer than a call alone.
    await w.call(); await w.pass(CALLED_MS + 5_000);
    expect(w.it.here.value).toBe(true);
    w.it.putAwayNow(); await nextTick();
    w.stage.scene.value = { ...w.stage.scene.value, caption: "Drei Rechnungen sind offen." };
    w.gateway.messages.push({ timestamp: new Date() });
    w.gateway.isLoading = false; await nextTick(); await nextTick();
    expect([w.it.here.value, w.it.words.value]).toEqual([true, "Drei Rechnungen sind offen."]);
    await w.pass(11_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(5_000);
    expect(w.it.here.value).toBe(false);
  });

  it("stays longer for a card with a table, and as long as the answer is read aloud", async () => {
    const table = { id: "st1", kind: "table", title: "", columns: ["a"], rows: Array.from({ length: 30 }, () => ["x"]), at: new Date() };
    await w.call(); w.stage.scene.value = { ...w.stage.scene.value, shown: [table], standing: ["st1"], fresh: ["st1"] };
    await w.turn("Hier."); await w.pass(65_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(10_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); w.stage.scene.value = { ...w.stage.scene.value, fresh: [] };
    await w.turn("Ja."); w.stage.activity.value = "speaking"; await w.pass(200_000);
    expect(w.it.here.value).toBe(true);
    w.stage.activity.value = null; await nextTick(); await nextTick();
    expect(w.it.here.value).toBe(false);
    w.stage.activity.value = "speaking"; await nextTick();
    expect(w.it.here.value).toBe(false);
  });

  it("leaves a turn of another page to that page, and its question for a while too", async () => {
    w.gateway.currentSessionId = "s1"; w.gateway.isLoading = true; await nextTick();
    w.gateway.waitsForMe = ["a1"]; await nextTick();
    await w.pass(ELSEWHERE_MS - 2_000);
    expect(w.it.here.value).toBe(false);
    await w.pass(3_000);
    expect(w.it.here.value).toBe(true);
    // Put away, the same question does not bring it back; the next one does.
    w.it.putAwayNow(); await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    expect(w.app.told.at(-1)).toEqual({ signedIn: true, unread: 1 });
    w.gateway.waitsForMe = ["a2"]; await w.pass(ELSEWHERE_MS + 1_000);
    expect(w.it.here.value).toBe(true);
    w.gateway.waitsForMe = []; w.gateway.isLoading = false; await nextTick(); await nextTick();
    expect(w.it.here.value).toBe(false);
  });

  it("gives each question its own time", async () => {
    w.gateway.waitsForMe = ["a1"]; await w.pass(10_000);
    w.gateway.waitsForMe = ["a1", "a2"]; await w.pass(6_000);
    expect(w.it.here.value).toBe(true);
    w.gateway.waitsForMe = []; await nextTick();
    w.gateway.waitsForMe = ["a1"]; await nextTick(); await nextTick();
    expect(w.it.here.value).toBe(false);
  });

  it("asks at once in its own turn", async () => {
    await w.call(); world.onSend(); w.gateway.isLoading = true; await nextTick();
    w.it.putAwayNow(); await nextTick();
    w.gateway.waitsForMe = ["a1"]; await nextTick(); await nextTick();
    expect(w.it.here.value).toBe(true);
  });

  it("does not go while somebody writes, or has the pointer on it", async () => {
    await w.call();
    w.stage.draft.value = "Schreib"; await nextTick();
    await w.pass(CALLED_MS + 30_000);
    expect(w.it.here.value).toBe(true);
    await w.pass(60_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); w.stage.draft.value = "Doch nicht"; await nextTick(); w.stage.draft.value = ""; await nextTick();
    await w.pass(CALLED_MS + 1_000);
    expect(w.it.here.value).toBe(false);
    await w.call(); w.it.over.value = true;
    await w.pass(CALLED_MS + 30_000);
    expect(w.it.here.value).toBe(true);
    // Taken off the screen, it has no pointer on it any more.
    w.app.tell({ type: "visible", visible: false }); await nextTick();
    expect(w.it.here.value).toBe(false);
  });

  it("goes when it is sent away, with a draft or in the middle of a talk, and is touched as before when it is back", async () => {
    await w.call(); w.stage.draft.value = "halb"; await nextTick();
    w.it.putAwayNow(); await nextTick(); await nextTick();
    expect(w.it.here.value).toBe(false);
    w.stage.draft.value = "";
    await w.call("word"); w.stage.phase.value = "listening"; await nextTick();
    w.it.putAwayNow(); await nextTick(); await nextTick();
    expect([w.it.here.value, w.stage.talking.value]).toEqual([false, false]);
    await w.news("Bericht"); await w.pass(10_000); w.it.touch();
    await w.pass(30_000);
    expect(w.it.here.value).toBe(true);
  });

  it("called by voice it listens, and stops listening when nobody says anything", async () => {
    await w.call("word");
    expect([w.stage.talking.value, w.focused()]).toEqual([true, 0]);
    expect(w.it.words.value).toBe("Ich höre.");
    await w.call("word");
    expect(w.stage.talking.value).toBe(true);
    await w.pass(30_000); w.stage.phase.value = "speech"; await nextTick();
    await w.pass(38_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, true]);
    await w.pass(3_000);
    expect([w.it.here.value, w.stage.talking.value]).toEqual([false, false]);
    w.stage.canTalk.value = false; await w.call("word");
    expect([w.it.here.value, w.stage.talking.value]).toEqual([true, false]);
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
    await w.pass(CONVERSATION_MS); w.gateway.waitsForMe = ["q"]; await nextTick(); await w.call();
    expect(w.calls).not.toContain("leave session");
    w.gateway.waitsForMe = []; await nextTick(); await w.call();
    expect(w.calls).toContain("leave session");
  });

  it("takes a new version of its page only while nobody looks and nothing runs", async () => {
    appUpdatePending.value = true;
    await w.call(); w.stage.draft.value = "halb"; await nextTick(); w.it.putAwayNow(); await nextTick(); await nextTick();
    expect(world.updates).toBe(0);
    w.stage.draft.value = ""; await w.call(); w.gateway.isLoading = true; await nextTick(); w.it.putAwayNow(); await nextTick(); await nextTick();
    expect(world.updates).toBe(0);
    w.gateway.isLoading = false; await w.call(); w.it.putAwayNow(); await nextTick(); await nextTick();
    expect(world.updates).toBe(1);
  });
});

describe("news", () => {
  it("bring it, are read, and are gone with it", async () => {
    await w.news("Bericht");
    expect(w.app.told.at(-1), "not before the app shows it").toEqual({ signedIn: true, unread: 1 });
    w.app.tell({ type: "visible", visible: true }); await nextTick();
    expect(w.app.here).toEqual([false, true]);
    await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.it.news.value.length]).toEqual([false, 0]);
    expect(w.app.told.at(-1)).toEqual({ signedIn: true, unread: 0 });
  });

  it("wait for somebody who is away, and are counted when nobody was let see them", async () => {
    w.app.idleS = 600;
    await w.news("Bericht"); w.app.tell({ type: "visible", visible: true });
    await w.pass(10 * 60_000);
    expect(w.it.here.value).toBe(true);
    w.app.idleS = 0; await w.pass(NEWS_MS + 6_000);
    expect(w.it.here.value).toBe(false);
    // Not to be disturbed: the app does not show it.
    w.app.tell({ type: "visible", visible: false });
    await w.news("Zweiter"); await w.pass(NEWS_MS + 1_000);
    expect([w.it.here.value, w.app.told.at(-1)]).toEqual([false, { signedIn: true, unread: 1 }]);
    await w.call();
    expect(w.it.news.value.map(({ id }) => id)).toEqual(["Zweiter"]);
    w.it.putAwayNow(); await nextTick(); await nextTick();
    expect(w.app.told.at(-1)).toEqual({ signedIn: true, unread: 0 });
    // Sent away by the app before it was let show anything.
    w.app.tell({ type: "visible", visible: false });
    await w.news("Dritter"); w.app.tell({ type: "leave" }); await nextTick(); await nextTick();
    expect([w.it.here.value, w.app.told.at(-1)]).toEqual([false, { signedIn: true, unread: 1 }]);
    expect(w.calls).toContain("leave session");
    // Called by voice from across the room, it has told them all the same.
    w.app.idleS = 600; await w.call("word"); await w.pass(CALLED_MS + 5_000);
    expect([w.it.here.value, w.app.told.at(-1)]).toEqual([false, { signedIn: true, unread: 0 }]);
  });

  it("are kept up to a number", async () => {
    for (let count = 0; count < 25; count += 1) await w.news(`n${count}`);
    expect([w.it.news.value.length, w.it.news.value[0]!.id]).toEqual([20, "n24"]);
  });

  it("that were sent away do not come back with the next, and the same matter told anew does", async () => {
    await w.news("Bericht", { sticky: true }); w.app.tell({ type: "visible", visible: true }); await nextTick();
    w.it.putAwayNow(); await nextTick(); await nextTick();
    await w.news("Zweiter", { sticky: true });
    expect(w.it.news.value.map(({ id }) => id)).toEqual(["Zweiter"]);
    w.it.putAwayNow(); await nextTick(); await nextTick();
    await w.pass(1_000); await w.news("Bericht", { message: "neu", sticky: true });
    expect([w.it.here.value, w.it.news.value.map(({ message }) => message)]).toEqual([true, ["neu"]]);
    await w.pass(1_000); await w.news("Bericht", { message: "noch neuer", sticky: true });
    expect(w.it.news.value.map(({ message }) => message)).toEqual(["noch neuer"]);
  });

  it("of a question in another chat come later, not beside its own card, and end with it", async () => {
    w.gateway.waitsForMe = ["here"]; await nextTick();
    await w.news("prompt:here", { sticky: true }); await w.news("prompt:there", { sticky: true });
    expect([w.it.news.value.map(({ id }) => id), w.it.here.value]).toEqual([["prompt:there"], false]);
    w.gateway.waitsForMe = []; await nextTick();
    await w.pass(ELSEWHERE_MS + 1_000);
    expect(w.it.here.value).toBe(true);
    useNotificationStore().dismiss("prompt:there"); await nextTick(); await nextTick();
    expect(w.it.news.value.map(({ id }) => id)).not.toContain("prompt:there");
  });

  it("closed by hand take the figure with them, but not a conversation", async () => {
    await w.news("Bericht"); await w.news("Zweiter");
    w.it.touch(); w.it.over.value = true; w.it.dismiss(w.it.news.value[0]!); await nextTick();
    expect(w.it.here.value).toBe(true);
    w.it.touch(); w.it.over.value = true; w.it.dismiss(w.it.news.value[0]!); await nextTick();
    expect(w.it.here.value).toBe(false);
    await w.call(); await w.news("Dritter"); w.it.dismiss(w.it.news.value[0]!); await nextTick();
    expect(w.it.here.value).toBe(true);
    expect(useNotificationStore().items).toEqual([]);
    const done = vi.fn();
    await w.news("Vierter", { action: { label: "Nochmal", run: done } }); w.it.run(w.it.news.value[0]!);
    expect([done.mock.calls.length, w.it.news.value]).toEqual([1, []]);
  });

  it("lead to their conversation right here, and to everything else in the window", async () => {
    await w.news("a", { sessionId: "s7", targetPath: "/" }); await w.it.open(w.it.news.value[0]!);
    expect([w.gateway.currentSessionId, w.it.composing.value, w.app.opened]).toEqual(["s7", true, []]);
    await w.news("b", { sessionId: "job", targetPath: "/jobs" }); await w.it.open(w.it.news.value[0]!);
    await w.news("c", { sessionId: "gone", targetPath: "/" }); await w.it.open(w.it.news.value[0]!);
    expect(w.app.opened).toEqual([{ path: "/jobs" }, { path: "/" }]);
  });
});

describe("the window", () => {
  it("goes on with the conversation, which is then no longer held here", async () => {
    await w.call(); await w.turn("Ja.");
    w.it.openWindow(); await nextTick(); await nextTick();
    expect(w.app.opened).toEqual([{ session: "s1" }]);
    expect([w.gateway.currentSessionId, w.it.here.value]).toEqual([null, false]);
    await w.call(); w.it.openWindow();
    expect(w.app.opened.at(-1)).toEqual({});
    // One that is over is not taken up again.
    await w.call(); await w.turn("Ja."); await w.pass(CONVERSATION_MS); await w.news("Bericht"); w.it.openWindow();
    expect(w.app.opened.at(-1)).toEqual({});
    await w.call(); world.onSend(); w.gateway.currentSessionId = "s2"; w.gateway.isLoading = true; await nextTick();
    w.it.openWindow(); await nextTick(); await nextTick();
    expect([w.app.opened.at(-1), w.it.here.value]).toEqual([{ session: "s2" }, false]);
    // Sent away before, with its turn still running: what it left is over for it.
    await w.call(); world.onSend(); w.gateway.isLoading = true; await nextTick(); w.it.putAwayNow(); await nextTick(); await nextTick();
    w.app.tell({ type: "leave" }); await nextTick(); await nextTick();
    expect(w.it.here.value).toBe(false);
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
    w.gateway.currentSessionId = "s1"; w.gateway.waitsForMe = ["i1"]; w.stage.imageSettings.value = {}; await nextTick();
    expect(w.calls).toContain("close form");
    expect(w.app.opened).toEqual([{ session: "s1" }]);
  });

  it("is where one signs in: this page connects when that is done, and tells the app", async () => {
    w.gateway.token = ""; w.gateway.connected = false; await nextTick();
    expect(w.app.told.at(-1)).toEqual({ signedIn: false, unread: 0 });
    w.gateway.token = "t2"; await nextTick();
    expect(w.calls).toEqual(["connect"]);
    w.gateway.connected = true; w.gateway.token = "t3"; await nextTick();
    expect(w.calls).toEqual(["connect"]);
    expect(w.app.told.at(-1)).toEqual({ signedIn: true, unread: 0 });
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
