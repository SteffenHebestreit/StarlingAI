import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import { dialogOpen, focusTrapTarget, nextPlaceTarget, useFocusTrap } from "./useFocusTrap";

// Stops stand in for elements: their number is their place in the document.
const stops = [10, 20, 30];

it("is given back to the chat's field when the connection was away for a moment, unless something else has it by then", () => {
  const chat = readFileSync(new URL("../pages/Chat.vue", import.meta.url), "utf8");
  expect(chat).toMatch(/watch\(\(\) => gateway\.connected, \(connected\) => \{\s*if \(!connected\) wasTyping = document\.activeElement === composerTextareaEl\.value;\s*else if \(wasTyping && document\.activeElement === document\.body\) void nextTick\(\(\) => composerTextareaEl\.value\?\.focus\(/);
});

describe("focusTrapTarget", () => {
  it("turns round at the ends", () => {
    expect(focusTrapTarget(stops, 30, false)).toBe(10);
    expect(focusTrapTarget(stops, 10, true)).toBe(30);
  });

  it("leaves the steps in between to the browser", () => {
    expect(focusTrapTarget(stops, 10, false)).toBeNull();
    expect(focusTrapTarget(stops, 20, false)).toBeNull();
    expect(focusTrapTarget(stops, 20, true)).toBeNull();
    expect(focusTrapTarget(stops, 30, true)).toBeNull();
  });

  it("pulls a focus from outside the dialog back to an end", () => {
    expect(focusTrapTarget(stops, null, false)).toBe(10);
    expect(focusTrapTarget(stops, undefined, true)).toBe(30);
    // Something focused that is no stop, and nothing known about where it is.
    expect(focusTrapTarget(stops, 99, false)).toBe(10);
    expect(focusTrapTarget(stops, 99, true)).toBe(30);
  });

  it("keeps a single stop on itself, both ways", () => {
    expect(focusTrapTarget([10], 10, false)).toBe(10);
    expect(focusTrapTarget([10], 10, true)).toBe(10);
    expect(focusTrapTarget([10], null, true)).toBe(10);
  });

  it("has nowhere to go without stops", () => {
    expect(focusTrapTarget([], null, false)).toBeNull();
    expect(focusTrapTarget([], 10, true)).toBeNull();
  });

  describe("from a spot inside the dialog that is no stop", () => {
    const from = (place: number) => (stop: number) => place < stop;

    it("lets the browser step on while a stop lies that way", () => {
      expect(focusTrapTarget(stops, 15, false, from(15))).toBeNull();
      expect(focusTrapTarget(stops, 15, true, from(15))).toBeNull();
    });

    it("turns round where none does", () => {
      // After the last stop, going on; before the first, going back.
      expect(focusTrapTarget(stops, 35, false, from(35))).toBe(10);
      expect(focusTrapTarget(stops, 5, true, from(5))).toBe(30);
    });

    it("from the dialog's own frame: forward into it, backward to its last stop", () => {
      // The frame comes before everything in it.
      expect(focusTrapTarget(stops, 0, false, from(0))).toBeNull();
      expect(focusTrapTarget(stops, 0, true, from(0))).toBe(30);
    });
  });
});

describe("nextPlaceTarget", () => {
  // The dialog, and two cards in front of it that ask something.
  const places = [stops, [40, 50], [60]];

  it("goes from the end of one place into the next, and round, both ways", () => {
    expect([nextPlaceTarget(places, 0, 30, false), nextPlaceTarget(places, 1, 50, false), nextPlaceTarget(places, 2, 60, false)]).toEqual([40, 60, 10]);
    expect([nextPlaceTarget(places, 0, 10, true), nextPlaceTarget(places, 2, 60, true), nextPlaceTarget(places, 1, 40, true)]).toEqual([60, 50, 30]);
  });

  it("leaves the steps inside one to the browser, also from a spot that is no stop", () => {
    expect([nextPlaceTarget(places, 0, 10, false), nextPlaceTarget(places, 1, 40, false), nextPlaceTarget(places, 1, 50, true)]).toEqual([null, null, null]);
    expect(nextPlaceTarget(places, 1, 45, false, (stop) => stop > 45)).toBeNull();
    expect(nextPlaceTarget(places, 1, 55, false, (stop) => stop > 55)).toBe(60);
  });

  it("goes into the dialog from anywhere else", () => {
    expect([nextPlaceTarget(places, -1, null, false), nextPlaceTarget(places, -1, 99, true)]).toEqual([10, 30]);
  });

  it("is the dialog's own round where nothing lies in front of it", () => {
    expect([nextPlaceTarget([stops], 0, 30, false), nextPlaceTarget([stops], 0, 10, true), nextPlaceTarget([[10]], 0, 10, false), nextPlaceTarget([], -1, null, false)]).toEqual([10, 30, 10, null]);
  });
});

/** Stands in for an element: what lies in it, and where it stands on the screen and in the document. */
class Spot {
  isConnected = true;
  constructor(readonly place: number, readonly inside: Spot[] = []) {}
  getClientRects = () => [{}];
  getAttribute = () => null;
  matches = () => false;
  closest = () => null;
  contains = (other: unknown) => other === this || this.inside.includes(other as Spot);
  querySelectorAll = () => this.inside;
  compareDocumentPosition = (other: Spot) => (other.place > this.place ? 4 : 2);
  getBoundingClientRect = () => ({ left: this.place - 2, top: 0, width: 4, height: 0 });
  focus = () => { page.activeElement = this; };
}
const page = { activeElement: null as Spot | null, cards: [] as Spot[], covered: [] as Spot[] };

describe("useFocusTrap", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("goes round through the dialog and what lies in front of it and asks, and leaves out a card that lies behind it", () => {
    let press = (_event: unknown): void => {};
    vi.stubGlobal("window", { addEventListener: (_type: string, listener: typeof press) => { press = listener; }, removeEventListener: () => { press = () => {}; } });
    vi.stubGlobal("HTMLElement", Spot);
    vi.stubGlobal("HTMLInputElement", class {});
    vi.stubGlobal("Node", { DOCUMENT_POSITION_FOLLOWING: 4 });
    vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
    const [close, save, approve, deny] = [new Spot(1), new Spot(2), new Spot(11), new Spot(12)];
    const [dialog, card] = [new Spot(0, [close, save]), new Spot(10, [approve, deny])];
    Object.assign(page, { activeElement: close, cards: [card], covered: [] });
    vi.stubGlobal("document", {
      get activeElement() { return page.activeElement; },
      querySelectorAll: (what: string) => (what.includes("[data-asks]") && what.includes("[role='alertdialog']:not([aria-modal='true'])") ? page.cards : []),
      elementFromPoint: (x: number) => (page.covered.some(({ place }) => place === x) ? dialog : page.cards.find(({ place }) => place === x) ?? dialog),
    });
    /** Tab, so often: where it goes each time. The browser takes the steps in between. */
    const order = [close, save, approve, deny];
    const tab = (times: number, shiftKey = false) => Array.from({ length: times }, () => {
      const preventDefault = vi.fn();
      const from = order.indexOf(page.activeElement!);
      press({ key: "Tab", shiftKey, preventDefault });
      if (preventDefault.mock.calls.length === 0) page.activeElement = order[from + (shiftKey ? -1 : 1)]!;
      return page.activeElement;
    });
    const scope = effectScope();
    const element = ref<unknown>(null);
    scope.run(() => useFocusTrap(element as never));
    expect(dialogOpen.value).toBe(false);
    scope.stop();

    const opened = effectScope();
    opened.run(() => useFocusTrap(dialog as never));
    expect(dialogOpen.value).toBe(true);
    expect(tab(4)).toEqual([save, approve, deny, close]);
    expect(tab(4, true)).toEqual([deny, approve, save, close]);
    // Behind the dialog it cannot be read, let alone answered.
    page.covered = [card];
    expect(tab(3)).toEqual([save, close, save]);
    // One that has nothing to stop at just now, both its buttons being off, is passed over.
    Object.assign(page, { activeElement: deny, cards: [card, new Spot(20)], covered: [] });
    expect(tab(1)).toEqual([close]);
    // In a dialog of its own kind, a key is for what is driven there.
    const driven = Object.assign(new Spot(30), { closest: () => driven });
    page.activeElement = driven;
    const preventDefault = vi.fn();
    press({ key: "Tab", shiftKey: false, preventDefault });
    expect([page.activeElement, preventDefault.mock.calls.length]).toEqual([driven, 0]);
    opened.stop();
    expect(dialogOpen.value).toBe(false);
  });
});
