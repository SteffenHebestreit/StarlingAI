// @ts-check
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import { withDot } from "../src/badge.mjs";
import { Companion } from "../src/companion.mjs";
import { pageOf, permitted } from "../src/navigation.mjs";
import { beside, figureIn, middleOf, overlap, standAt } from "../src/place.mjs";
import { SignInNotice } from "../src/signin.mjs";
import { Undisturbed } from "../src/undisturbed.mjs";
import { figureHere, onWayland, unusedFor } from "../src/wayland.mjs";

/** @typedef {import("../src/companion.mjs").CompanionEvent} CompanionEvent @typedef {import("../src/computer.mjs").Area} Area */

const screen = { x: 0, y: 0, width: 1920, height: 1040 };

describe("where the figure stands", () => {
  it("begins in the corner next to the clock, with its cards towards the middle", () => {
    const { bounds, side } = standAt(screen, undefined);
    assert.equal(side, "right");
    assert.deepEqual(bounds, { x: 1496, y: 240, width: 424, height: 800 });
    assert.deepEqual(figureIn(bounds, side), { x: 1700, y: 1028 });
  });

  it("stays where it was put, at whichever side of its window it is", () => {
    for (const figure of [{ x: 300, y: 1000 }, { x: 1300, y: 1000 }, { x: 12, y: 1028 }, { x: 1700, y: 1028 }, { x: 855, y: 900 }, { x: 857, y: 900 }]) {
      const { bounds, side } = standAt(screen, figure);
      assert.equal(side, figure.x + 104 < 960 ? "left" : "right");
      assert.deepEqual(figureIn(bounds, side), figure);
    }
  });

  it("is never out of the display, and has room for a card wherever it stands", () => {
    const second = { x: 1920, y: -200, width: 1280, height: 984 };
    for (const figure of [{ x: -900, y: -900 }, { x: 9_000, y: 9_000 }, { x: 2_100, y: -150 }]) {
      const { bounds, side } = standAt(second, figure);
      assert.ok(bounds.x >= second.x && bounds.x + bounds.width <= second.x + second.width, JSON.stringify(bounds));
      assert.ok(bounds.y >= second.y && bounds.y + bounds.height <= second.y + second.height, JSON.stringify(bounds));
      assert.ok(bounds.height >= 480);
      const at = figureIn(bounds, side);
      assert.ok(at.x >= second.x + 12 && at.x + 208 <= second.x + second.width - 12);
      assert.equal(side, figure.x === 9_000 ? "right" : "left");
    }
    assert.deepEqual(standAt({ x: 0, y: 0, width: 500, height: 900 }, { x: 140, y: 880 }).bounds, { x: 76, y: 92, width: 424, height: 800 });
    assert.deepEqual(standAt({ x: 0, y: 0, width: 400, height: 300 }, undefined).bounds, { x: 0, y: 0, width: 400, height: 300 });
  });

  it("grows with the page's zoom", () => {
    const { bounds, side } = standAt(screen, { x: 1000, y: 1000 }, 1.25);
    assert.deepEqual([bounds.width, bounds.height], [530, 1000]);
    assert.deepEqual(figureIn(bounds, side, 1.25), { x: 1000, y: 1000 });
    assert.deepEqual(middleOf({ x: 1000, y: 1000 }, 1.25), { x: 1130, y: 870 });
  });
});

describe("a window that would lie where the figure comes", () => {
  const settings = { width: 680, height: 780, minWidth: 380 };

  it("opens beside it on every common screen, as large as there is room for", () => {
    for (const [width, height] of [[1024, 768], [1280, 720], [1366, 768], [1440, 900], [1463, 914], [1504, 1003], [1536, 864], [1600, 900], [1680, 1050], [1920, 1080]]) {
      const area = { x: 100, y: 30, width, height: height - 48 };
      const inside = (/** @type {Area} */ one) => one.x >= area.x && one.y >= area.y && one.x + one.width <= area.x + area.width && one.y + one.height <= area.y + area.height;
      for (const figure of [undefined, { x: area.x + 12, y: area.y + area.height - 12 }, { x: area.x + width / 2 - 250, y: area.y + height - 200 }]) {
        const { bounds: taken } = standAt(area, figure);
        const place = beside(area, settings, taken) ?? { x: area.x + (width - 680) / 2, y: area.y, width: 680, height: Math.min(780, area.height) };
        const what = `${width} ${figure?.x} ${JSON.stringify(place)}`;
        assert.ok(inside(place) && place.width >= settings.minWidth, what);
        if (width > 1024 || figure?.x !== area.x + width / 2 - 250) assert.ok(!overlap(place, taken), what);
      }
    }
  });

  it("stays in the middle where that is free, or no side has room", () => {
    const area = { x: 0, y: 0, width: 1920, height: 1040 };
    assert.equal(beside(area, settings, standAt(area, undefined).bounds), undefined);
    assert.deepEqual(beside(area, settings, { x: 1200, y: 240, width: 424, height: 800 }), { x: 256, y: 130, width: 680, height: 780 });
    assert.deepEqual(beside(area, settings, { x: 300, y: 240, width: 424, height: 800 }), { x: 986, y: 130, width: 680, height: 780 });
    assert.deepEqual(beside({ ...area, width: 1000, height: 700 }, settings, { x: 0, y: 0, width: 424, height: 700 }), { x: 432, y: 0, width: 568, height: 700 });
    assert.equal(beside({ ...area, width: 1000 }, settings, { x: 380, y: 240, width: 424, height: 800 }), undefined);
    assert.deepEqual(beside({ ...area, width: 812 }, settings, { x: 388, y: 240, width: 424, height: 800 }), { x: 0, y: 130, width: 380, height: 780 });
  });
});

/** @param {{ kept?: { x: number, y: number }, zoom?: number, readyMs?: number, signedIn?: boolean }} [how] signedIn: false leaves its page away */
function companion({ kept, zoom = 1, readyMs = 20, signedIn = true } = {}) {
  const calls = /** @type {any[]} */ ([]);
  const told = /** @type {CompanionEvent[]} */ ([]);
  const about = { quiet: false, inFront: false, inTheWay: true, locked: false, covers: (/** @type {Area} */ _bounds) => false, area: screen, keptAt: kept };
  const it = new Companion({
    face: {
      show: ({ active }) => calls.push(active ? "show active" : "show"), hide: () => calls.push("hide"),
      shape: (areas) => calls.push({ shape: areas }), place: (bounds) => calls.push({ place: bounds }), zoom: () => zoom, tell: (event) => told.push(event),
    },
    areaAt: (near) => { calls.push({ near }); return about.area; },
    inTheWay: () => about.inTheWay, covers: (bounds) => about.covers(bounds), locked: () => about.locked, kept: () => about.keptAt, keep: (place) => { about.keptAt = place; },
    quiet: () => about.quiet, windowInFront: () => about.inFront, openWindow: (where) => calls.push({ open: where }), onState: () => calls.push("state"), readyMs, goneMs: 0,
  });
  /** What was done, without what only leads there. */
  const seen = () => calls.splice(0).filter((call) => typeof call === "string" && call !== "state");
  const sights = () => told.flatMap((event) => (event.type === "sight" ? [event.sight] : []));
  if (signedIn) {
    it.forPage.tell({ signedIn: true, unread: 0 });
    calls.length = 0;
    told.length = 0;
  }
  return { it, calls, told, about, seen, sights };
}

describe("the figure on the desktop", () => {
  it("comes with news without taking the keyboard, and goes when its page says so", () => {
    const { it, calls, told, seen, sights } = companion();
    it.forPage.show({ here: true });
    assert.deepEqual(calls.find((call) => call.place), { place: { x: 1496, y: 240, width: 424, height: 800 } });
    assert.ok(calls.findIndex((call) => call.place) < calls.indexOf("show"), "it is in its place before it is seen");
    assert.deepEqual(told[0], { type: "side", side: "right" });
    assert.ok(!calls.some((call) => call.shape), "no shape before the page has named one: an empty one is the whole window");
    assert.deepEqual(seen(), ["show"]);
    it.forPage.show({ here: true });
    it.update();
    assert.deepEqual(seen(), []);
    it.forPage.show({ here: false });
    assert.deepEqual(seen(), ["hide"]);
    assert.deepEqual(sights(), ["shown", "hidden"]);
    it.forPage.show({ here: "true" });
    it.forPage.show();
    assert.deepEqual(seen(), [], "only a plain true");
  });

  it("comes when it is called, with the keyboard only by hand", async () => {
    const { it, calls, told, seen } = companion({ readyMs: 60_000 });
    assert.equal(await it.call(), true, "at once, when its page is there");
    assert.deepEqual(told, [{ type: "side", side: "right" }, { type: "called", by: "hand" }]);
    it.forPage.show({ here: true });
    assert.deepEqual(seen(), ["show active"]);
    it.update();
    assert.deepEqual(seen(), [], "it takes the keyboard once");
    // Called once more while it is there: it gets the keyboard back, and stays where it is.
    calls.length = 0;
    await it.call();
    assert.deepEqual(calls.splice(0), ["show active"]);
    it.leave();
    assert.deepEqual(told.at(-1), { type: "leave" });
    it.forPage.show({ here: false });
    await it.call({ word: "Hey Starling" });
    it.forPage.show({ here: true });
    assert.deepEqual(seen(), ["hide", "show"]);
    assert.deepEqual(told.filter(({ type }) => type === "called").at(-1), { type: "called", by: "word", word: "Hey Starling" });
  });

  it("is not there while the screen is locked, whatever it was there for, and comes back after that", async () => {
    const { it, about, seen, sights } = companion();
    it.forPage.show({ here: true });
    await it.call();
    about.locked = true;
    it.update();
    assert.equal(it.inSight, false, "its page neither listens nor speaks");
    about.locked = false;
    it.update();
    // Making room for work on that screen is no other matter.
    await it.makeRoom();
    about.locked = true;
    it.update();
    about.locked = false;
    it.update();
    assert.deepEqual(sights(), ["shown", "hidden", "shown", "aside", "hidden", "aside"]);
    assert.deepEqual(seen(), ["show", "show active", "hide", "show", "hide"]);
  });

  it("is not there to be called before somebody is signed in, or while the gateway does not answer", async () => {
    const { it, told } = companion({ readyMs: 30, signedIn: false });
    assert.equal(await it.call(), false, "no page within the time");
    it.forPage.tell({ signedIn: false, unread: 0 });
    assert.equal(await it.call(), false);
    assert.ok(!told.some(({ type }) => type === "called"));
    it.gone({ away: false });
    const called = it.call();
    // Loaded once more meanwhile, it is still waited for.
    it.gone({ away: false });
    await Promise.resolve();
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.equal(await called, true, "the page came in time");
  });

  it("says at once that it cannot come when its page is known to be away", async () => {
    const { it, calls } = companion({ readyMs: 60_000, signedIn: false });
    const called = it.call();
    it.gone({ away: true });
    assert.equal(await called, false);
    assert.equal(await it.call(), false);
    assert.deepEqual(calls.splice(0), ["state"]);
    assert.equal(it.signedIn, undefined);
    it.gone({ away: false });
    const again = it.call();
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.equal(await again, true, "and comes at once when the page is there");
    assert.deepEqual(calls.filter((call) => call === "state"), ["state", "state"]);
  });

  it("does not come by itself when the person wants no disturbance, or has the window before them", async () => {
    for (const what of /** @type {const} */ (["quiet", "inFront"])) {
      const { it, about, seen, sights } = companion();
      about[what] = true;
      it.forPage.show({ here: true });
      assert.deepEqual(seen(), []);
      // The window shows the same news. What was held back, nobody has seen.
      assert.deepEqual(sights(), what === "inFront" ? ["window"] : [], what);
      assert.equal(it.inSight, false);
      await it.call();
      assert.deepEqual(seen(), ["show active"], "called, it comes all the same");
      it.forPage.show({ here: false });
      it.forPage.show({ here: true });
      assert.deepEqual(seen(), ["hide"], "the call is over");
      about[what] = false;
      it.update();
      assert.deepEqual(seen(), ["show"]);
    }
  });

  it("answers what it was asked beside the window as well, which does not tell that", () => {
    const { it, about, seen, sights } = companion();
    about.inFront = true;
    it.forPage.show({ here: true, own: true });
    assert.deepEqual(seen(), ["show"]);
    it.forPage.show({ here: true, own: false });
    assert.deepEqual(seen(), ["hide"]);
    assert.deepEqual(sights(), ["shown", "window"]);
    about.quiet = true;
    it.update();
    assert.equal(sights().at(-1), "window", "which tells them that all the same");
    it.forPage.show({ here: true, own: true });
    assert.deepEqual([seen(), sights().at(-1)], [[], "hidden"], "but not to somebody who is not to be disturbed");
  });

  it("stays with the person who uses it, as if they had called it, and only while it is there", () => {
    const { it, about, seen } = companion();
    it.touched();
    it.forPage.show({ here: true });
    about.quiet = true;
    it.update();
    assert.deepEqual(seen(), ["show", "hide"], "what was clicked before does not count");
    about.quiet = false;
    it.update();
    it.touched();
    about.quiet = true;
    about.inFront = true;
    it.update();
    assert.deepEqual(seen(), ["show"]);
    it.forPage.show({ here: false });
    it.forPage.show({ here: true });
    assert.deepEqual(seen(), ["hide"], "that is over with it");
  });

  it("never lies over a question or a switch of the app's own, whoever wants it there", async () => {
    const { it, about, seen, sights, calls } = companion();
    const settings = { x: 1300, y: 200, width: 680, height: 780 };
    it.forPage.show({ here: true });
    about.covers = (bounds) => overlap(settings, bounds);
    it.update();
    assert.deepEqual([seen(), sights()], [["show", "hide"], ["shown", "hidden"]]);
    it.needed();
    it.touched();
    assert.equal(await it.call(), false, "the window comes instead");
    assert.deepEqual(seen(), []);
    // It is moved away: the figure is back.
    settings.x = 200;
    it.update();
    assert.deepEqual(seen(), ["show"]);
    calls.length = 0;
    // Dragged towards it, by the hand or by its page, it stops before it.
    it.forPage.moveBy({ x: -700, y: 0 });
    assert.deepEqual(calls, []);
    it.forPage.moveBy({ x: -500, y: 0 });
    assert.deepEqual(calls, [{ place: { x: 996, y: 240, width: 424, height: 800 } }]);
    // Let go left of the middle, its cards open to the other side, over the settings: then it is gone.
    settings.x = 3000;
    it.forPage.moveBy({ x: -356, y: 0 });
    settings.x = 1100;
    it.update();
    assert.deepEqual(seen(), []);
    it.forPage.moved();
    assert.deepEqual(seen(), ["hide"]);
    about.covers = () => false;
    it.standAgain();
    assert.deepEqual(seen(), ["show"]);
  });

  it("says where it would stand before it has come, without going there", async () => {
    const { it, about, calls } = companion({ kept: { x: 30, y: 1000 } });
    const { bounds } = standAt(screen, { x: 30, y: 1000 });
    assert.deepEqual(it.place, bounds);
    about.keptAt = undefined;
    assert.deepEqual(it.place, standAt(screen, undefined).bounds);
    assert.ok(!calls.some((call) => call.place));
    it.forPage.show({ here: true });
    it.forPage.moveBy({ x: -300, y: -40 });
    assert.deepEqual(it.place, { x: 1196, y: 200, width: 424, height: 800 }, "where it is being dragged to");
  });

  it("goes when nobody is signed in any more", () => {
    const { it, seen, calls } = companion();
    it.forPage.show({ here: true });
    seen();
    it.forPage.tell({ signedIn: false, unread: 0 });
    assert.ok(calls.includes("state"));
    assert.deepEqual(seen(), ["hide"]);
    assert.equal(it.signedIn, false);
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.deepEqual(seen(), ["show"]);
  });

  it("gets the keyboard only right after the call", async () => {
    const { it, seen, about } = companion();
    // The assistant works on the screen: the figure cannot come at once.
    it.forPage.show({ here: true });
    await it.makeRoom();
    await it.call();
    seen();
    const { now } = performance;
    performance.now = () => now.call(performance) + 6_000;
    try {
      it.done();
    } finally {
      performance.now = now;
    }
    assert.deepEqual(seen(), ["show"], "by then the person types somewhere else");
    // Nothing came of the call: what comes next, comes by itself.
    it.forPage.show({ here: false });
    about.quiet = true;
    await it.call();
    it.forPage.show({ here: false });
    about.quiet = false;
    it.forPage.show({ here: true });
    assert.deepEqual(seen(), ["hide", "show"]);
  });

  it("is not in the pictures of the screen, comes back for a question, and when the work is done", async () => {
    const { it, about, seen, sights } = companion();
    it.forPage.show({ here: true });
    await it.makeRoom();
    await it.makeRoom();
    assert.deepEqual(seen(), ["show", "hide"]);
    it.needed();
    assert.deepEqual(seen(), ["show"]);
    await it.makeRoom();
    assert.deepEqual(seen(), ["hide"]);
    it.done();
    assert.deepEqual(seen(), ["show"]);
    assert.deepEqual(sights(), ["shown", "aside", "shown", "aside", "shown"]);
    about.inTheWay = false;
    await it.makeRoom();
    assert.deepEqual(seen(), [], "on another display it is in nobody's way");
    about.inTheWay = true;
    it.update();
    assert.equal(it.inSight, true, "the bar tells of the work: who talks with it goes on");
    it.forPage.show({ here: false });
    assert.equal(it.inSight, false);
  });

  it("says that it listens where nobody sees it: while it has made room, and as soon as it does", async () => {
    const { it, calls } = companion();
    const changed = () => calls.splice(0).includes("state");
    it.forPage.show({ here: true });
    it.forPage.tell({ signedIn: true, unread: 0, listens: true });
    assert.equal(it.listensUnseen, false, "one sees it");
    changed();
    const room = it.makeRoom();
    assert.deepEqual([it.listensUnseen, changed()], [true, true]);
    await room;
    for (const listens of [false, "yes", undefined]) {
      it.forPage.tell({ signedIn: true, unread: 0, listens });
      assert.deepEqual([it.listensUnseen, changed()], [false, true]);
    }
    it.forPage.tell({ signedIn: true, unread: 0, listens: true });
    assert.equal(it.listensUnseen, true);
    changed();
    it.needed();
    assert.deepEqual([it.listensUnseen, changed()], [false, true]);
    it.update();
    assert.equal(changed(), false, "nothing is new");
  });

  it("is gone from the picture before the work goes on", async () => {
    const { it } = companion();
    it.goneMs = 60;
    it.forPage.show({ here: true });
    const began = performance.now();
    await it.makeRoom();
    assert.ok(performance.now() - began >= 50);
    const again = performance.now();
    await it.makeRoom();
    assert.ok(performance.now() - again < 40, "it waits only once");
  });

  it("consists of what its page names, in the pixels of its window, and never of the whole window", () => {
    const { it, calls } = companion({ zoom: 1.25 });
    const shapes = () => calls.splice(0).filter((call) => call.shape).map((call) => call.shape);
    it.forPage.shape([{ x: 11, y: 10, width: 30, height: 5 }, { x: "a", y: 0, width: 1, height: 1 }, null, { x: 0, y: 0, width: 0, height: 9 }, { x: 0, y: 0, width: Infinity, height: 9 }]);
    assert.deepEqual(shapes(), [[{ x: 13, y: 12, width: 39, height: 7 }]]);
    for (const nothing of [[], "x", [{ x: 0, y: 0, width: -1, height: 5 }]]) it.forPage.shape(nothing);
    assert.deepEqual(shapes(), []);
    it.forPage.shape(Array.from({ length: 2_000 }, () => ({ x: 0, y: 0, width: 1, height: 1 })));
    assert.equal(shapes()[0].length, 400);
    // On a display with other pixels it has to be given again.
    it.forPage.show({ here: true });
    assert.equal(shapes().length, 1);
  });

  it("moves with the hand that drags it, and stays where it is let go", () => {
    const { it, calls, told, about } = companion();
    it.forPage.show({ here: true });
    calls.length = 0;
    for (let step = 0; step < 100; step += 1) it.forPage.moveBy({ x: -14.4, y: 1 });
    it.forPage.moveBy({ x: "1", y: 0 });
    it.forPage.moveBy();
    assert.deepEqual(calls.at(-1), { place: { x: 96, y: 340, width: 424, height: 800 } }, "never another size");
    calls.length = 0;
    it.update();
    assert.equal(calls.length, 0, "whatever else happens, it stays in the hand");
    it.forPage.moved();
    // Dragged below the edge, it stands on it.
    assert.deepEqual(about.keptAt, { x: 300, y: 1028 });
    assert.deepEqual(calls.find((call) => call.near), { near: { x: 404, y: 1024 } });
    assert.deepEqual(told.at(-1), { type: "side", side: "left" });
    it.forPage.show({ here: false });
    calls.length = 0;
    it.forPage.show({ here: true });
    assert.deepEqual(calls.find((call) => call.place).place, { x: 288, y: 240, width: 424, height: 800 });
  });

  it("goes when it is let go on the display the assistant works on, and looks for its place when the displays change", async () => {
    const { it, calls, about, seen } = companion();
    about.inTheWay = false;
    it.forPage.show({ here: true });
    await it.makeRoom();
    seen();
    about.inTheWay = true;
    it.forPage.moved();
    assert.deepEqual(seen(), ["hide"]);
    it.standAgain();
    assert.deepEqual(seen(), [], "not while the assistant works there");
    it.done();
    calls.splice(0);
    about.area = { x: 0, y: 0, width: 1280, height: 680 };
    it.standAgain();
    assert.deepEqual(calls.find((call) => call.place).place, { x: 856, y: 0, width: 424, height: 680 });
  });

  it("opens the window with a conversation or a page, and counts what is new", () => {
    const { it, calls } = companion();
    it.forPage.open({ session: "s1", path: 7 });
    it.forPage.open();
    assert.deepEqual(calls, [{ open: { session: "s1" } }, { open: {} }]);
    assert.equal(it.unread, 0);
    it.forPage.tell({ signedIn: true, unread: 3 });
    assert.equal(it.unread, 3);
    it.forPage.tell({ signedIn: true, unread: -1.5 });
    assert.equal(it.unread, 0);
    it.forPage.tell({ signedIn: true, unread: 3 });
    it.gone({ away: false });
    assert.equal(it.unread, 0);
  });

  it("is gone with its page, which is told again when it is back", async () => {
    const { it, about, seen, sights } = companion();
    it.forPage.show({ here: true });
    it.gone({ away: true });
    assert.deepEqual(seen(), ["show", "hide"]);
    it.forPage.show({ here: true });
    assert.deepEqual(seen(), [], "not before it is known who is signed in");
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.deepEqual(sights(), ["shown", "hidden", "shown"]);
    // Loaded anew while it is there, a page knows nothing of that.
    it.forPage.tell({ signedIn: true, unread: 0 });
    it.forPage.show({ here: true });
    assert.deepEqual(sights(), ["shown", "hidden", "shown", "shown"]);
    await it.call();
    it.gone({ away: false });
    seen();
    about.quiet = true;
    it.forPage.tell({ signedIn: true, unread: 0 });
    it.forPage.show({ here: true });
    assert.deepEqual(seen(), [], "the call is over with the page it was for");
  });
});

describe("a question of the app's own", () => {
  /** @param {{ visible?: boolean }} [how] */
  function opened({ visible = true } = {}) {
    const window = {
      visible, gone: false, active: 0,
      isVisible: () => window.visible, isDestroyed: () => window.gone, hide: () => { window.visible = false; },
      showInactive: () => { assert.ok(!window.gone); window.visible = true; window.active += 1; },
    };
    return window;
  }

  it("has nothing of a page over it until it is answered, except the window it is about", () => {
    const [over, about, minimised] = [opened(), opened(), opened({ visible: false })];
    const asked = /** @type {boolean[][]} */ ([]);
    const questions = new Undisturbed({ windows: () => [over, about, minimised], onAsking: () => asked.push([questions.asks, over.visible]) });
    assert.equal(questions.asks, false);
    const answered = questions.begin(about);
    assert.deepEqual([over.visible, about.visible], [false, true]);
    answered();
    assert.deepEqual([over.visible, about.visible, minimised.visible, minimised.active, questions.asks], [true, true, false, 0, false]);
    assert.deepEqual(asked, [[true, false], [false, true]], "the figure is told before and after");
  });

  it("stays alone while another one comes and goes", () => {
    const [one, two] = [opened(), opened()];
    const questions = new Undisturbed({ windows: () => [one, two], onAsking: () => undefined });
    const first = questions.begin();
    const second = questions.begin();
    second();
    assert.deepEqual([questions.asks, one.visible, two.visible], [true, false, false]);
    // Its page has closed it meanwhile.
    two.gone = true;
    first();
    assert.deepEqual([questions.asks, one.visible, two.visible], [false, true, false]);
    questions.begin()();
    assert.equal(one.active, 2);
    // Put away by the person since: it was not hidden for a question.
    one.visible = false;
    questions.begin()();
    assert.equal(one.visible, false);
  });
});

describe("a sign-in that has ended", () => {
  /** @param {{ notNow?: () => boolean }} [how] */
  const invent = ({ notNow = () => false } = {}) => {
    const it = { told: 0, notice: new SignInNotice({ tell: () => { it.told += 1; }, notNow, afterMs: 15 }) };
    return it;
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 40));

  it("is told once, and again only after somebody was signed in", async () => {
    const it = invent();
    it.notice.update(undefined);
    await wait();
    assert.equal(it.told, 0, "nobody knows yet");
    it.notice.update(false);
    it.notice.update(false);
    assert.equal(it.told, 0, "not in the same moment: the page may just be signing in");
    await wait();
    assert.equal(it.told, 1);
    it.notice.update(undefined);
    it.notice.update(false);
    await wait();
    assert.equal(it.told, 1, "a page that is loaded anew says it once more");
    it.notice.update(true);
    it.notice.update(false);
    await wait();
    assert.equal(it.told, 2);
  });

  it("is not told to somebody who signs in just now, or has the window before them", async () => {
    let before = true;
    const it = invent({ notNow: () => before });
    it.notice.update(false);
    await wait();
    assert.equal(it.told, 0);
    before = false;
    it.notice.update(false);
    it.notice.update(true);
    await wait();
    assert.equal(it.told, 0);
    it.notice.update(false);
    before = true;
    it.notice.update(false);
    await wait();
    assert.equal(it.told, 0);
    before = false;
    it.notice.update(false);
    await wait();
    assert.equal(it.told, 1);
  });
});

describe("what the figure needs of the desktop", () => {
  it("on Wayland it starts once more as a program for X11, where there is one", () => {
    const wayland = { platform: "linux", env: { XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" } };
    assert.equal(figureHere(["app", "--hidden"], wayland), "startAgain");
    assert.equal(figureHere(["app", "--ozone-platform=x11"], wayland), "possible");
    assert.equal(figureHere(["app", "--ozone-platform=wayland"], wayland), "impossible", "what the person gave it stays");
    assert.equal(figureHere([], { platform: "linux", env: { XDG_SESSION_TYPE: "wayland" } }), "impossible");
    assert.equal(figureHere([], { platform: "linux", env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" } }), "possible");
    assert.equal(figureHere([], { platform: "win32", env: {} }), "possible");
    assert.deepEqual([onWayland(wayland), onWayland({ ...wayland, platform: "win32" })], [true, false]);
  });

  it("somebody is there while they use the computer, and nobody behind a lock screen or where it cannot be told", () => {
    const monitor = { getSystemIdleTime: () => 7 };
    const windows = { platform: "win32", env: {} };
    const wayland = { platform: "linux", env: { XDG_SESSION_TYPE: "wayland" } };
    assert.deepEqual([unusedFor(monitor, false, windows), unusedFor(monitor, true, windows)], [7, Infinity]);
    assert.deepEqual([unusedFor(monitor, false, wayland), unusedFor(monitor, true, wayland)], [null, Infinity]);
  });

  it("the window it opens shows the gateway's own pages only", () => {
    const gateway = "https://starling.example.org";
    assert.equal(pageOf(gateway), `${gateway}/stage`);
    assert.equal(pageOf(gateway, { session: "a&b" }), `${gateway}/stage?session=a%26b`);
    assert.equal(pageOf(gateway, { path: "/jobs?id=1" }), `${gateway}/jobs?id=1`);
    for (const path of ["https://evil.example/x", "//evil.example/x", "javascript:alert(1)", "file:///etc/passwd", "http://["]) assert.equal(pageOf(gateway, { path }), `${gateway}/stage`, path);
  });

  it("the system tells of news only where the figure does not", () => {
    const asked = { permission: "notifications", origin: "https://starling.example.org", gateway: "https://starling.example.org" };
    assert.equal(permitted(asked), true);
    assert.equal(permitted({ ...asked, figureTells: true }), false);
    assert.equal(permitted({ ...asked, permission: "fullscreen", figureTells: true }), true);
  });

  it("its page listens only while somebody sees it", () => {
    const asked = { permission: "media", origin: "https://starling.example.org", gateway: "https://starling.example.org", media: ["audio"] };
    assert.equal(permitted({ ...asked, inSight: true }), true);
    assert.equal(permitted({ ...asked, inSight: false }), false);
    assert.equal(permitted({ ...asked, permission: "fullscreen", inSight: false }), true);
  });

  it("two places overlap only where they have something in common", () => {
    const one = { x: 0, y: 0, width: 10, height: 10 };
    for (const [x, y, common] of /** @type {const} */ ([[9, 9, true], [10, 0, false], [0, 10, false], [-10, 0, false], [0, -10, false], [0, -9, true], [2, 2, true]])) {
      assert.equal(overlap(one, { x, y, width: 10, height: 10 }), common, `${x}/${y}`);
    }
  });

  it("marks the icon next to the clock with a dot, and leaves the rest of it", () => {
    const plain = Buffer.alloc(16 * 16 * 4, 7);
    const marked = withDot(plain);
    const at = (/** @type {number} */ x, /** @type {number} */ y) => [...marked.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
    assert.deepEqual(at(12, 3), [0xff, 0xa9, 0x3a, 0xff]);
    assert.deepEqual(at(3, 12), [7, 7, 7, 7]);
    assert.deepEqual(at(12, 8), [0, 0, 0, 0], "the gap");
    assert.ok(plain.every((value) => value === 7));
  });
});

describe("what a page gets of the app", () => {
  const source = readFileSync(new URL("../src/preload-page.cjs", import.meta.url), "utf8");
  /** @param {{ origin?: string, more?: string[] }} [where] */
  function load({ origin = "https://starling.example.org", more = [] } = {}) {
    const given = /** @type {Record<string, any>} */ ({});
    const sent = /** @type {unknown[][]} */ ([]);
    const listeners = /** @type {Record<string, (event: unknown, what: unknown) => void>} */ ({});
    const electron = {
      contextBridge: { exposeInMainWorld: (/** @type {string} */ name, /** @type {unknown} */ what) => { given[name] = what; } },
      ipcRenderer: {
        invoke: (/** @type {unknown[]} */ ...all) => { sent.push(all); return Promise.resolve(7); },
        on: (/** @type {string} */ name, /** @type {any} */ listener) => { listeners[name] = listener; },
      },
    };
    vm.runInNewContext(source, { require: (/** @type {string} */ name) => (name === "electron" ? electron : createRequire(import.meta.url)(name)), process: { argv: ["app", "--gateway=https://starling.example.org", ...more] }, location: { origin } });
    return { given, sent, listeners };
  }

  it("the figure's own part only in the figure's window, and nothing on another site", () => {
    assert.equal(load().given["starlingDesktop"].companion, undefined);
    assert.ok(load({ more: ["--companion"] }).given["starlingDesktop"].companion);
    assert.deepEqual(load({ origin: "https://id.example.org", more: ["--companion"] }).given, {});
  });

  it("a notice of the app's in place of its own", () => {
    const { given, sent } = load();
    const notice = { id: "1", title: "Report", message: "It is ready." };
    given["starlingDesktop"].notify(notice);
    assert.deepEqual(sent, [["page", "notify", notice]]);
  });

  it("passes on what the page says and what the app tells", async () => {
    const { given, sent, listeners } = load({ more: ["--companion"] });
    const { companion: figure } = given["starlingDesktop"];
    figure.show(true, false);
    figure.shape([1]);
    figure.moveBy(3, 4);
    figure.moved();
    figure.open({ path: "/jobs" });
    figure.tell({ unread: 1 });
    assert.equal(await figure.idle(), 7);
    assert.equal(
      JSON.stringify(sent),
      JSON.stringify([["companion", "show", { here: true, own: false }], ["companion", "shape", [1]], ["companion", "moveBy", { x: 3, y: 4 }], ["companion", "moved", undefined], ["companion", "open", { path: "/jobs" }], ["companion", "tell", { unread: 1 }], ["companion", "idle"]]),
    );
    const heard = /** @type {unknown[]} */ ([]);
    figure.onEvent((/** @type {unknown} */ event) => heard.push(event));
    listeners["companion"]({ sender: "not for the page" }, { type: "leave" });
    assert.deepEqual(heard, [{ type: "leave" }]);
  });
});
