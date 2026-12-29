// @ts-check
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import { withDot } from "../src/badge.mjs";
import { Companion } from "../src/companion.mjs";
import { pageOf, permitted } from "../src/navigation.mjs";
import { figureIn, middleOf, standAt } from "../src/place.mjs";
import { figureHere, onWayland } from "../src/wayland.mjs";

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

/** @param {{ kept?: { x: number, y: number }, zoom?: number, readyMs?: number }} [how] */
function companion({ kept, zoom = 1, readyMs = 20 } = {}) {
  const calls = /** @type {any[]} */ ([]);
  const told = /** @type {CompanionEvent[]} */ ([]);
  const about = { quiet: false, inFront: false, inTheWay: true, area: screen, keptAt: kept };
  const it = new Companion({
    face: {
      show: ({ active }) => calls.push(active ? "show active" : "show"), hide: () => calls.push("hide"),
      shape: (areas) => calls.push({ shape: areas }), place: (bounds) => calls.push({ place: bounds }), zoom: () => zoom, tell: (event) => told.push(event),
    },
    areaAt: (near) => { calls.push({ near }); return about.area; },
    inTheWay: () => about.inTheWay, kept: () => about.keptAt, keep: (place) => { about.keptAt = place; },
    quiet: () => about.quiet, windowInFront: () => about.inFront, openWindow: (where) => calls.push({ open: where }), onState: () => calls.push("state"), readyMs, goneMs: 0,
  });
  /** What was done, without what only leads there. */
  const seen = () => calls.splice(0).filter((call) => typeof call === "string" && call !== "state");
  const visible = () => told.filter(({ type }) => type === "visible").map((event) => /** @type {{ visible: boolean }} */ (event).visible);
  return { it, calls, told, about, seen, visible };
}

describe("the figure on the desktop", () => {
  it("comes with news without taking the keyboard, and goes when its page says so", () => {
    const { it, calls, told, seen, visible } = companion();
    it.forPage.show(true);
    assert.deepEqual(calls.find((call) => call.place), { place: { x: 1496, y: 240, width: 424, height: 800 } });
    assert.ok(calls.findIndex((call) => call.place) < calls.indexOf("show"), "it is in its place before it is seen");
    assert.deepEqual(told[0], { type: "side", side: "right" });
    assert.ok(!calls.some((call) => call.shape), "no shape before the page has named one: an empty one is the whole window");
    assert.deepEqual(seen(), ["show"]);
    it.forPage.show(true);
    it.update();
    assert.deepEqual(seen(), []);
    it.forPage.show(false);
    assert.deepEqual(seen(), ["hide"]);
    assert.deepEqual(visible(), [true, false]);
    it.forPage.show("true");
    assert.deepEqual(seen(), [], "only a plain true");
  });

  it("comes when it is called, with the keyboard only by hand", async () => {
    const { it, told, seen } = companion();
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.equal(await it.call("hand"), true);
    assert.deepEqual(told, [{ type: "called", by: "hand" }]);
    it.forPage.show(true);
    assert.deepEqual(seen(), ["show active"]);
    // Called once more while it is there: it gets the keyboard back.
    await it.call("hand");
    assert.deepEqual(seen(), ["show active"]);
    it.forPage.show(false);
    await it.call("word");
    it.forPage.show(true);
    assert.deepEqual(seen(), ["hide", "show"]);
  });

  it("is not there to be called before somebody is signed in, or while the gateway does not answer", async () => {
    const { it, told } = companion({ readyMs: 30 });
    assert.equal(await it.call("hand"), false, "no page within the time");
    it.forPage.tell({ signedIn: false, unread: 0 });
    assert.equal(await it.call("hand"), false);
    assert.deepEqual(told, []);
    it.gone({ away: false });
    const called = it.call("hand");
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.equal(await called, true, "the page came in time");
  });

  it("says at once that it cannot come when its page is known to be away", async () => {
    const { it, calls } = companion({ readyMs: 60_000 });
    const called = it.call("hand");
    it.gone({ away: true });
    assert.equal(await called, false);
    assert.equal(await it.call("hand"), false);
    assert.deepEqual(calls.splice(0), ["state"]);
    it.gone({ away: false });
    const again = it.call("hand");
    it.forPage.tell({ signedIn: true, unread: 0 });
    assert.equal(await again, true, "and comes at once when the page is there");
    assert.deepEqual(calls, ["state", "state"]);
  });

  it("does not come by itself when the person wants no disturbance, or has the window before them", async () => {
    for (const what of /** @type {const} */ (["quiet", "inFront"])) {
      const { it, about, seen, visible } = companion();
      about[what] = true;
      it.forPage.tell({ signedIn: true, unread: 2 });
      it.forPage.show(true);
      assert.deepEqual(seen(), []);
      // The window shows the same news. What was held back, nobody has seen.
      assert.deepEqual(visible(), what === "inFront" ? [true] : [], what);
      await it.call("hand");
      assert.deepEqual(seen(), ["show active"], "called, it comes all the same");
      it.forPage.show(false);
      it.forPage.show(true);
      assert.deepEqual(seen(), ["hide"], "the call is over");
      about[what] = false;
      it.update();
      assert.deepEqual(seen(), ["show"]);
    }
  });

  it("is not in the pictures of the screen, comes back for a question, and when the work is done", async () => {
    const { it, about, seen, visible } = companion();
    it.forPage.show(true);
    await it.makeRoom();
    await it.makeRoom();
    assert.deepEqual(seen(), ["show", "hide"]);
    it.needed();
    assert.deepEqual(seen(), ["show"]);
    await it.makeRoom();
    assert.deepEqual(seen(), ["hide"]);
    it.done();
    assert.deepEqual(seen(), ["show"]);
    assert.deepEqual(visible(), [true, false, true, false, true]);
    about.inTheWay = false;
    await it.makeRoom();
    assert.deepEqual(seen(), [], "on another display it is in nobody's way");
  });

  it("is gone from the picture before the work goes on", async () => {
    const { it } = companion();
    it.goneMs = 60;
    it.forPage.show(true);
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
    it.forPage.show(true);
    assert.equal(shapes().length, 1);
  });

  it("moves with the hand that drags it, and stays where it is let go", () => {
    const { it, calls, told, about } = companion();
    it.forPage.show(true);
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
    it.forPage.show(false);
    calls.length = 0;
    it.forPage.show(true);
    assert.deepEqual(calls.find((call) => call.place).place, { x: 288, y: 240, width: 424, height: 800 });
  });

  it("goes when it is let go on the display the assistant works on, and looks for its place when the displays change", async () => {
    const { it, calls, about, seen } = companion();
    about.inTheWay = false;
    it.forPage.show(true);
    await it.makeRoom();
    seen();
    about.inTheWay = true;
    it.forPage.moved();
    assert.deepEqual(seen(), ["hide"]);
    it.standAgain();
    assert.equal(calls.length, 0, "not while nobody sees it");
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
    const { it, about, seen, visible } = companion();
    it.forPage.show(true);
    it.gone({ away: true });
    assert.deepEqual(seen(), ["show", "hide"]);
    it.forPage.show(true);
    assert.deepEqual(visible(), [true, false, true]);
    it.forPage.tell({ signedIn: true, unread: 0 });
    await it.call("hand");
    it.gone({ away: false });
    seen();
    about.quiet = true;
    it.forPage.show(true);
    assert.deepEqual(seen(), [], "the call is over with the page it was for");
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

  it("passes on what the page says and what the app tells", async () => {
    const { given, sent, listeners } = load({ more: ["--companion"] });
    const { companion: figure } = given["starlingDesktop"];
    figure.show(true);
    figure.shape([1]);
    figure.moveBy(3, 4);
    figure.moved();
    figure.open({ path: "/jobs" });
    figure.tell({ unread: 1 });
    assert.equal(await figure.idle(), 7);
    assert.equal(
      JSON.stringify(sent),
      JSON.stringify([["companion", "show", true], ["companion", "shape", [1]], ["companion", "moveBy", { x: 3, y: 4 }], ["companion", "moved", undefined], ["companion", "open", { path: "/jobs" }], ["companion", "tell", { unread: 1 }], ["companion", "idle"]]),
    );
    const heard = /** @type {unknown[]} */ ([]);
    figure.onEvent((/** @type {unknown} */ event) => heard.push(event));
    listeners["companion"]({ sender: "not for the page" }, { type: "leave" });
    assert.deepEqual(heard, [{ type: "leave" }]);
  });
});
