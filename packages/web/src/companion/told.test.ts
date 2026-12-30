import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import { useNotificationStore } from "@/stores/notifications";
import { ChannelInMemory } from "./channel.fixture";
import { matterOf, Noticed, onDashboard, questionsOf, toastsBeside, useToldHere, type Told } from "./told";

describe("what somebody has had before them", () => {
  let page: Noticed;
  beforeEach(() => { page = new Noticed(); });

  it("is what stood there while they used the page, and is said once", () => {
    page.show(["a"], 0);
    expect([1_000, 2_500, 3_000, 4_000].map((now) => page.used(now))).toEqual([[], [], ["a"], []]);
  });

  it("is not what came and went while they were away, and what still stands there only from then on", () => {
    page.show(["a", "b"], 0);
    page.used(0);
    page.show(["b"], 40_000);
    expect([50_000, 51_000, 52_000].map((now) => page.used(now))).toEqual([[], [], ["b"]]);
  });

  it("is also what has gone since, when it stood there long enough", () => {
    page.show(["long", "short"], 0);
    page.used(0);
    page.show(["long"], 1_500);
    page.show([], 8_000);
    // They have read it, and only then moved the hand.
    expect(page.used(20_000)).toEqual(["long"]);
    expect(page.used(21_000)).toEqual([]);
  });

  it("begins anew when they come back from another window, and for the same thing told again", () => {
    page.show(["a"], 0);
    page.used(0);
    page.left();
    expect([10_000, 12_000].map((now) => page.used(now))).toEqual([[], ["a"]]);
    page.show([], 13_000);
    page.used(13_000);
    page.show(["a"], 14_000);
    expect([15_000, 16_000].map((now) => page.used(now))).toEqual([[], ["a"]]);
  });
});

it("is the same on both pages for a notice of the gateway and for a question, and not for what a page tells of itself", () => {
  const at = "2027-01-15T08:00:00.000Z";
  expect(matterOf({ id: "job:1", createdAt: at, source: "server" })).toBe(`job:1 ${at}`);
  expect(matterOf({ id: "prompt:a1", createdAt: at, source: "local" })).toBe("prompt:a1");
  expect(matterOf({ id: "draft", createdAt: at, source: "local" })).toBeUndefined();
  expect(questionsOf({ waitsForMe: ["a1"], sessionUserInputs: [{ inputId: "i1" }] })).toEqual(["a1", "i1"]);
});

it("is on the dashboard what one sees of it: the toasts above its edge, what is no toast because it is there already, and the cards of the chat only with the chat", () => {
  const createdAt = "2027-01-15T08:00:00.000Z";
  const toasts = Array.from({ length: 7 }, (_, at) => ({ id: `n${at}`, title: "Bericht", message: "fertig", level: "info" as const, createdAt, source: "server" as const }));
  const gateway = { chatOnScreen: true, waitsForMe: ["a1"], sessionUserInputs: [{ inputId: "i1" }] };
  const five = [0, 1, 2, 3, 4].map((at) => `n${at} ${createdAt}`);
  expect(onDashboard(toasts, toasts, gateway, false)).toEqual([...five, "prompt:a1", "prompt:i1"]);
  expect(onDashboard(toasts, toasts, { ...gateway, chatOnScreen: false }, false)).toEqual(five);
  expect(onDashboard(toasts, toasts, gateway, true)).toEqual([]);
  const hand = { ...toasts[0]!, id: "browser-assist:s1" };
  expect(onDashboard([hand, ...toasts], toasts, { ...gateway, chatOnScreen: false }, false)).toEqual([`browser-assist:s1 ${createdAt}`, ...five]);
});

it("is no toast of an approval whose card is on the page: it lay on the very words that are to be judged", () => {
  const items = ["prompt:a1", "prompt:elsewhere", "prompt:q1", "job:1"].map((id) => ({ id, title: "Freigabe", message: "wartet", level: "warn" as const, createdAt: "2027-01-15T08:00:00.000Z", source: "local" as const }));
  const beside = (chatOnScreen: boolean) => toastsBeside(items, { chatOnScreen, pendingApprovals: [{ approvalId: "a1" }] }, []).map(({ id }) => id);
  expect(beside(true)).toEqual(["prompt:elsewhere", "prompt:q1", "job:1"]);
  expect(beside(false), "all there is of it on the other pages").toEqual(items.map(({ id }) => id));
  const dashboard = readFileSync(new URL("../App.vue", import.meta.url), "utf8");
  expect(dashboard).toContain('v-for="item in toasts"');
  expect(dashboard).toContain("const toasts = computed(() => toastsBeside(notifications.items, gateway, needAHand.value));");
});

it("is no toast of a browser that needs a hand while the page has it up: it lay on the buttons there", () => {
  const items = ["browser-assist:s1", "browser-assist:s2", "browser-assist:s1:over"].map((id) => ({ id, title: "The browser needs you", message: "Solve the captcha", level: "warn" as const, createdAt: "2027-01-15T08:00:00.000Z", source: "server" as const }));
  const beside = (hands: string[]) => toastsBeside(items, { chatOnScreen: true, pendingApprovals: [] }, hands).map(({ id }) => id);
  expect(beside(["s1"])).toEqual(["browser-assist:s2", "browser-assist:s1:over"]);
  expect(beside([])).toEqual(items.map(({ id }) => id));
});

describe("the page in the app's window", () => {
  const at = "2027-01-15T08:00:00.000Z";
  let hears: Map<string, () => void>;
  let focused: boolean;
  let figure: ChannelInMemory;
  let told: Told[];
  let scope: EffectScope;
  const standing = ref<Array<string | undefined>>([]);
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    setActivePinia(createPinia());
    hears = new Map();
    focused = true;
    vi.stubGlobal("BroadcastChannel", ChannelInMemory);
    vi.stubGlobal("window", { addEventListener: (kind: string, listener: () => void) => { hears.set(kind, listener); }, removeEventListener: (kind: string) => { hears.delete(kind); } });
    vi.stubGlobal("document", { hasFocus: () => focused, visibilityState: "visible" });
    figure = new ChannelInMemory("sai_told");
    told = [];
    figure.onmessage = ({ data }) => { told.push(data as Told); };
    scope = effectScope();
    standing.value = [];
  });
  afterEach(() => { scope.stop(); figure.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  const begin = (bridge: object | undefined) => {
    vi.stubGlobal("starlingDesktop", bridge);
    return scope.run(() => useToldHere(() => standing.value))!;
  };
  const push = (id: string) => { useNotificationStore().pushServerNotification({ id, title: id, message: "fertig", createdAt: at, sticky: true }); return useNotificationStore().items.find((item) => item.id === id)!; };

  it("tells the figure what they have had before them here, while it is the one they use", async () => {
    begin({});
    standing.value = ["a", undefined]; await nextTick();
    hears.get("pointermove")!(); vi.advanceTimersByTime(3_000);
    focused = false; hears.get("wheel")!();
    expect(told, "scrolled from another window").toEqual([]);
    focused = true; hears.get("keydown")!();
    expect(told).toEqual([{ matter: "a", done: false }]);
    standing.value = ["a", "b"]; await nextTick();
    vi.advanceTimersByTime(1_000); hears.get("blur")!(); vi.advanceTimersByTime(5_000); hears.get("pointerdown")!();
    expect(told, "they were elsewhere").toHaveLength(1);
    vi.advanceTimersByTime(2_000); hears.get("pointermove")!();
    expect(told.slice(1)).toEqual([{ matter: "b", done: false }]);
    scope.stop();
    expect([hears.size, [...ChannelInMemory.open]]).toEqual([0, [figure]]);
  });

  it("takes down what is done with, here and there", () => {
    const { takeDown } = begin({});
    takeDown(push("eins"));
    expect([told, useNotificationStore().items]).toEqual([[{ matter: `eins ${at}`, done: true }], []]);
    push("zwei"); push("drei");
    figure.postMessage({ matter: `zwei ${at}`, done: true });
    figure.postMessage({ matter: `drei ${at}`, done: false });
    expect(useNotificationStore().items.map(({ id }) => id)).toEqual(["drei"]);
    useNotificationStore().pushLocalNotification({ id: "eigene", title: "Entwurf", message: "gesendet", sticky: true });
    takeDown(useNotificationStore().items.find(({ id }) => id === "eigene")!);
    expect([told.length, useNotificationStore().items.length], "nobody else knows it").toEqual([1, 1]);
  });

  it("only takes its own down in a browser, and in the figure's window", () => {
    for (const bridge of [undefined, { companion: {} }]) {
      const { takeDown } = begin(bridge);
      takeDown(push("eins"));
      expect([told, useNotificationStore().items, hears.size, ChannelInMemory.open.size]).toEqual([[], [], 0, 1]);
    }
  });
});
