// @ts-check
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { basename, sep } from "node:path";
import { describe, it } from "node:test";
import { PassThrough } from "node:stream";
import { fileOf, isOfEar, PAGE } from "../src/ear-files.mjs";
import { LockedScreen, onBus, signalsIn } from "../src/locked.mjs";
import { Microphones } from "../src/microphones.mjs";
import { ALL_TEXTS } from "../src/texts.mjs";
import { refusalOf, SENSITIVITY, WAKE_WORD, WakeWord, wordOf } from "../src/wakeword.mjs";

/** @typedef {import("../src/wakeword.mjs").Order} Order @typedef {import("../src/settings.mjs").Values} Values */

const settled = () => new Promise((resolve) => setImmediate(resolve));
const sound = { samples: new Float32Array(4), rate: 16_000, word: 1.5, clear: true };

/** One that is switched on, with its page there. @param {Partial<Values>} [chosen] */
async function wakeWord(chosen = { wakeWord: true }) {
  const done = /** @type {(string | Order)[]} */ ([]);
  const called = /** @type {string[]} */ ([]);
  const about = { values: /** @type {Partial<Values>} */ (chosen), possible: true, signedIn: /** @type {boolean | undefined} */ (true), inSight: false, talking: false, locked: false, comes: Promise.resolve(true), states: 0 };
  const word = new WakeWord({
    ear: { open: () => done.push("open"), close: () => done.push("close"), tell: (order) => done.push(order), heard: async () => { done.push("heard"); return sound; } },
    values: () => /** @type {Values} */ (about.values), possible: () => about.possible, signedIn: () => about.signedIn, inSight: () => about.inSight, talking: () => about.talking, locked: () => about.locked,
    call: (what) => { called.push(what); return about.comes; }, onState: () => { about.states += 1; },
  });
  word.update();
  if (chosen.wakeWord) await word.told({ type: "ready" });
  const orders = () => done.splice(0).filter((each) => typeof each === "object");
  return { word, done, called, about, orders };
}

describe("the word that calls the assistant", () => {
  it("is what somebody typed, as long as one could say it", () => {
    assert.equal(wordOf("  Guten\n  Morgen  Lena "), "Guten Morgen Lena");
    for (const nothing of [undefined, null, true, 7, "", "   ", "12", "!?"]) assert.equal(wordOf(nothing), WAKE_WORD, String(nothing));
    for (const word of ["Юля", "Computer zwei", "Guten Morgen, lieber Computer!"]) assert.equal(wordOf(word), word);
    assert.equal(wordOf(`${"a".repeat(39)} bc`), "a".repeat(39));
  });

  it("is the usual one instead of what would be missed too often, and who types that is told why", () => {
    for (const [typed, why] of /** @type {const} */ ([
      ["Computer 2", "wakePhraseDigits"], ["Юля 7", "wakePhraseDigits"], ["Hey you up there, please listen now", "wakePhraseWords"], [" Computer \n", undefined], ["Hey you up there, please listen", undefined], ["", undefined], ["!?", undefined], [undefined, undefined],
    ])) {
      assert.equal(refusalOf(typed), why, typed);
      if (why) assert.equal(wordOf(typed), WAKE_WORD, typed);
    }
  });

  it("listens only once it is switched on, and gives the microphone back when it is switched off", async () => {
    const { word, done, called, about } = await wakeWord({});
    assert.deepEqual([word.on, word.state, done], [false, "off", []]);
    await word.told({ type: "called" });
    word.again();
    assert.deepEqual([done, called], [[], []]);
    about.signedIn = false;
    assert.equal(word.state, "off", "nobody asked for it, so there is nothing to explain");
    about.signedIn = true;
    about.values = { wakeWord: true };
    word.update();
    assert.deepEqual(done.splice(0), ["open", { listen: true, word: WAKE_WORD, sensitivity: 0.5 }]);
    await word.told({ type: "ready" });
    const { states } = about;
    await word.told({ type: "state", state: "listening" });
    assert.equal(about.states, states + 1, "the settings say so");
    assert.deepEqual([word.state, done.splice(0)], ["listening", [{ listen: true, word: WAKE_WORD, sensitivity: 0.5 }]], "a page that is there anew knows nothing yet");
    word.update();
    assert.deepEqual(done, [], "nothing has changed");
    about.values = { wakeWord: true, wakePhrase: "Computer", wakeSensitivity: "high" };
    word.update();
    assert.deepEqual(done.splice(0), [{ listen: true, word: "Computer", sensitivity: 0.65 }]);
    // Written into the file by hand.
    about.values = /** @type {any} */ ({ wakeWord: true, wakeSensitivity: "loud" });
    word.update();
    assert.deepEqual(done.splice(0), [{ listen: true, word: WAKE_WORD, sensitivity: 0.5 }]);
    about.values = { wakeWord: false };
    word.update();
    assert.deepEqual([word.state, done.splice(0)], ["off", ["close"]]);
    // No figure that could come: nothing to listen for.
    about.values = { wakeWord: true };
    about.possible = false;
    word.update();
    assert.deepEqual([word.state, done], ["off", []]);
    about.possible = true;
    word.update();
    assert.equal(word.state, "off", "the page has yet to say how it is");
  });

  it("does not listen while nobody is signed in, on a locked screen, or beside a talk", async () => {
    const { word, about, orders } = await wakeWord();
    orders();
    for (const [change, state] of /** @type {const} */ ([[{ signedIn: false }, "signedOut"], [{ signedIn: undefined }, "away"], [{ locked: true }, "locked"], [{ talking: true }, "talking"]])) {
      Object.assign(about, change);
      word.update();
      assert.equal(word.state, state);
      assert.deepEqual(orders().map(({ listen }) => listen), [false], state);
      Object.assign(about, { signedIn: true, locked: false, talking: false });
      word.update();
      assert.deepEqual(orders().map(({ listen }) => listen), [true], state);
    }
  });

  it("calls the assistant by the word, and only while it listens", async () => {
    const { word, called, about } = await wakeWord({ wakeWord: true, wakePhrase: "Computer" });
    assert.deepEqual([word.called], [undefined]);
    const { states } = about;
    await word.told({ type: "called" });
    assert.deepEqual(called, ["Computer"]);
    assert.ok(Date.now() - (word.called?.at ?? 0) < 1_000);
    assert.equal(word.called?.inVain, false);
    assert.ok(about.states > states, "the settings say that it was heard");
    await word.heard();
    // It had already been told to stop.
    about.locked = true;
    await word.told({ type: "called" });
    assert.deepEqual(called, ["Computer"]);
  });

  it("listens on until the page that was called has the sound, and hands it over once", async () => {
    const { word, done, called, about, orders } = await wakeWord();
    orders();
    assert.equal(await word.heard(), null, "nobody was called: no page hears what is said here");
    assert.deepEqual(done, []);
    await word.told({ type: "called" });
    about.talking = true;
    word.update();
    await word.told({ type: "called" });
    assert.deepEqual([called.length, orders()], [1, []], "said once more, it is still the same call");
    assert.deepEqual(await Promise.all([word.heard(), word.heard(), word.heard()]), [sound, null, null], "also when it is asked for three times at once");
    assert.deepEqual([done.splice(0), word.state], [["heard", { listen: false, word: WAKE_WORD, sensitivity: 0.5 }], "talking"]);
    assert.equal(await word.heard(), null);
  });

  it("says that the assistant could not come", async () => {
    const { word, about } = await wakeWord();
    about.comes = Promise.resolve(false);
    const calling = word.told({ type: "called" });
    assert.equal(word.called?.inVain, false);
    const { states } = about;
    await calling;
    assert.deepEqual([word.called?.inVain, about.states], [true, states + 1]);
    about.comes = Promise.resolve(true);
    await word.told({ type: "called" });
    assert.equal(word.called?.inVain, false);
  });

  it("can be called again as soon as the assistant was sent away, and not while it is on its way", async () => {
    const { word, called, about } = await wakeWord();
    /** @param {boolean} inSight */
    const sight = (inSight) => {
      about.inSight = inSight;
      word.update();
    };
    await word.told({ type: "called" });
    word.update();
    await word.told({ type: "called" });
    assert.equal(called.length, 1, "it is not there yet");
    sight(true);
    await word.told({ type: "called" });
    assert.equal(called.length, 1, "it is there, and has yet to open its microphone");
    sight(false);
    assert.equal(await word.heard(), null, "it has gone: what is said now is not for it");
    await word.told({ type: "called" });
    assert.equal(called.length, 2);
    // It stood there already when it was called.
    sight(true);
    await word.heard();
    await word.told({ type: "called" });
    sight(false);
    await word.told({ type: "called" });
    assert.equal(called.length, 4);
  });

  it("hands over the sound of the last call, and only that, when it was called again meanwhile", async () => {
    const { word, about } = await wakeWord();
    await word.told({ type: "called" });
    about.inSight = true;
    word.update();
    const first = word.heard();
    about.inSight = false;
    word.update();
    await word.told({ type: "called" });
    await first;
    assert.equal(await word.heard(), sound, "the call before does not end the next one");
  });

  it("does not wait for a page that does not come, or never asks for the sound", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { word, called, about, orders } = await wakeWord();
    about.comes = Promise.resolve(false);
    await word.told({ type: "called" });
    assert.equal(await word.heard(), null);
    about.comes = Promise.resolve(true);
    await word.told({ type: "called" });
    about.talking = true;
    word.update();
    orders();
    t.mock.timers.tick(9_000);
    assert.deepEqual(orders(), []);
    t.mock.timers.tick(1_000);
    assert.deepEqual(orders().map(({ listen }) => listen), [false]);
    assert.deepEqual([called.length, await word.heard()], [2, null]);
  });

  it("waits as long for each page, however the call before ended", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { word } = await wakeWord();
    for (const ended of [() => word.heard(), () => word.again()]) {
      await word.told({ type: "called" });
      t.mock.timers.tick(6_000);
      await ended();
      await word.told({ type: "called" });
      t.mock.timers.tick(6_000);
      assert.equal(await word.heard(), sound);
    }
  });

  it("opens the microphone anew after the computer slept", async () => {
    const { word, done, about } = await wakeWord();
    await word.told({ type: "state", state: "listening" });
    await word.told({ type: "called" });
    done.length = 0;
    word.again();
    assert.deepEqual([done.splice(0), word.state], [["open"], "off"]);
    about.talking = true;
    await word.told({ type: "ready" });
    assert.deepEqual(done.splice(0), [{ listen: false, word: WAKE_WORD, sensitivity: 0.5 }], "the call from before is over");
  });

  it("says how it is in both languages", () => {
    for (const texts of Object.values(ALL_TEXTS)) {
      for (const state of /** @type {const} */ (["off", "starting", "listening", "lost", "missing", "refused", "failed", "away", "signedOut", "talking", "locked", "called", "inVain"])) assert.ok(texts[`wake_${state}`], state);
      for (const how of /** @type {const} */ (["low", "middle", "high"])) assert.ok(texts[`wakeSensitivity_${how}`]);
    }
    assert.ok(SENSITIVITY.low < SENSITIVITY.middle && SENSITIVITY.middle < SENSITIVITY.high);
  });
});

describe("what the page that listens may read", () => {
  it("is its own files and the library's", () => {
    for (const [path, name] of [["ui/ear.html", "ear.html"], ["ui/ear.js", "ear.js"], ["src/index.js", "index.js"], ["src/worker.js?x=1", "worker.js"], ["src/index%2ejs", "index.js"], ["assets/base.safetensors", "base.safetensors"], ["assets/engine.wasm", "engine.wasm"]]) {
      const file = fileOf(`starlingai-ear://app/${path}`);
      assert.ok(file && basename(file) === name && existsSync(file), `${path} ${file}`);
    }
    assert.ok(existsSync(fileOf(PAGE) ?? ""));
  });

  it("is nothing else", () => {
    for (const path of ["", "ui", "ui/", "ui/settings.html", "ui/icon.png", "ui/x/ear.js", "ui/../main.mjs", "ui/..%2fmain.mjs", "ui/%2e%2e%2fmain.mjs", "ui/..%5cmain.mjs", "ui/x/../../main.mjs", "main.mjs", "package.json", "constructor/x", "test/ear.test.js", "assets/../package.json", "src/..%2fpackage.json", "assets/%2e%2e%2fpackage.json", "src/..%2fsrc-of-others/x.js", ...(sep === "\\" ? ["src/..%5cpackage.json"] : [])]) {
      assert.equal(fileOf(`starlingai-ear://app/${path}`), undefined, path);
    }
    for (const address of ["starlingai-ear://other/ui/ear.html", "https://app/ui/ear.html", "file:///ui/ear.html"]) assert.equal(fileOf(address), undefined, address);
  });

  it("has the microphone, and nobody else in its session", () => {
    assert.deepEqual([PAGE, "starlingai-ear://app/", "starlingai-ear://app"].map(isOfEar), [true, true, true]);
    assert.deepEqual([undefined, "", "app", "https://starling.example.org/", "starlingai-ear://apple/", "null"].map(isOfEar), [false, false, false, false, false, false]);
  });
});

describe("a locked screen", () => {
  /** @param {string} platform */
  function lockedScreen(platform) {
    const asked = { state: /** @type {"active" | "locked"} */ ("active") };
    const monitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => asked.state });
    const seen = /** @type {boolean[]} */ ([]);
    /** @type {import("../src/locked.mjs").Tell | undefined} */ let bus;
    const screen = new LockedScreen({ monitor: /** @type {any} */ (monitor), onChange: () => seen.push(screen.now), platform, bus: (tell) => { bus = tell; } });
    return { screen, monitor, asked, seen, bus: () => bus };
  }

  it("is told of by Windows and macOS, once for each change", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    for (const platform of ["win32", "darwin"]) {
      const { screen, monitor, seen, bus } = lockedScreen(platform);
      assert.equal(screen.now, false);
      for (const event of ["lock-screen", "lock-screen", "unlock-screen", "unlock-screen"]) {
        monitor.emit(event);
        await settled();
      }
      assert.deepEqual(seen, [true, false]);
      assert.equal(bus(), undefined);
    }
  });

  it("is told of by a Linux desktop on its bus", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { screen, seen, bus } = lockedScreen("linux");
    const line = signalsIn(bus() ?? assert.fail("it does not listen on the bus"));
    /** @param {string} from @param {string} [member] */
    const signal = (from, member = "ActiveChanged") => line(`signal time=1.5 sender=:1.35 -> destination=(null destination) serial=1234 path=/org/x; interface=${from}; member=${member}`);
    signal("org.gnome.ScreenSaver");
    line("   boolean true");
    assert.equal(screen.now, true);
    await settled();
    signal("org.freedesktop.ScreenSaver");
    line("   boolean false");
    // Others have a signal of that name, too, and the same desktop has others.
    signal("org.example.Player");
    line("   boolean true");
    signal("org.gnome.ScreenSaver", "WakeUpScreen");
    line("   boolean true");
    await settled();
    assert.deepEqual([screen.now, seen], [false, [true, false]]);
  });

  it("is listened for anew when the one that listened on the bus has ended, and is open where nobody can", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const told = /** @type {boolean[]} */ ([]);
    const started = /** @type {(EventEmitter & { stdout: PassThrough, kill: () => void })[]} */ ([]);
    onBus((locked) => told.push(locked), /** @type {any} */ (() => started[started.push(Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => undefined })) - 1]));
    const atExit = process.listenerCount("exit");
    t.mock.timers.tick(3_600_000);
    started[0].emit("exit", 1);
    assert.deepEqual([started.length, told], [2, []], "it stays as it was told last");
    // There is no bus any more.
    t.mock.timers.tick(100);
    started[1].emit("exit", 1);
    assert.deepEqual([started.length, told], [2, [false]]);
    assert.equal(process.listenerCount("exit"), atExit - 1);
  });

  it("is listened for by nobody any more once the app has ended, though it is still there for a moment", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    let started = 0, ended = 0;
    onBus(() => assert.fail("nobody asks any more"), /** @type {any} */ (() => {
      started += 1;
      const bus = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => { ended += 1; bus.emit("exit", null); } });
      return bus;
    }));
    t.mock.timers.tick(3_600_000);
    // Electron tells its end this way.
    process.listeners("exit").at(-1)?.(0);
    assert.deepEqual([started, ended], [1, 1]);
  });

  it("is asked for as well: it was locked before the app began, or nobody tells", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { monitor, asked, seen } = lockedScreen("win32");
    asked.state = "locked";
    t.mock.timers.tick(2_000);
    await settled();
    assert.deepEqual(seen, [true]);
    // The system still says "locked" as it tells that it no longer is.
    monitor.emit("unlock-screen");
    asked.state = "active";
    t.mock.timers.tick(2_000);
    t.mock.timers.tick(2_000);
    await settled();
    assert.deepEqual(seen, [true, false]);
  });

  it("is news for all of them once one has asked, however soon it is over again", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { screen, asked, seen } = lockedScreen("linux");
    for (const [state, locked] of /** @type {const} */ ([["locked", true], ["active", false], ["locked", true]])) {
      asked.state = state;
      const before = seen.length;
      assert.equal(screen.now, locked);
      assert.equal(screen.now, locked);
      assert.equal(seen.length, before, "not while whoever asked is still at it");
      await settled();
    }
    assert.deepEqual(seen, [true, false, true]);
    t.mock.timers.tick(2_000);
    await settled();
    assert.equal(seen.length, 3);
  });
});

describe("the pages that have the microphone", () => {
  it("are known until each has given it back, or is gone", () => {
    let changes = 0;
    const microphones = new Microphones(() => { changes += 1; });
    const [one, other] = [new EventEmitter(), new EventEmitter()].map((page) => /** @type {EventEmitter & import("../src/microphones.mjs").Page} */ (/** @type {any} */ (page)));
    assert.equal(microphones.inUse, false);
    microphones.tell(one, false);
    assert.equal(changes, 0);
    microphones.tell(one, true);
    microphones.tell(one, true);
    microphones.tell(other, true);
    microphones.tell(one, false);
    assert.deepEqual([microphones.inUse, changes], [true, 3]);
    for (const end of ["did-navigate", "render-process-gone", "destroyed"]) {
      microphones.tell(other, true);
      other.emit(end);
      assert.equal(microphones.inUse, false, end);
    }
    // However often one talks there, it is listened to once.
    for (let talk = 0; talk < 20; talk += 1) for (const open of [true, false]) microphones.tell(one, open);
    assert.equal(one.listenerCount("destroyed"), 1);
  });
});
