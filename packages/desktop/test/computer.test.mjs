// @ts-check
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { GOES_ON } from "../src/commands.mjs";
import { Computer } from "../src/computer.mjs";

const PNG = Buffer.from("png");

/** Everything around the rules, noted in one list in the order it happened. */
function world() {
  /** @type {string[]} */ const did = [];
  /** @type {any[]} */ const log = [];
  const notes = { id: "1", pid: 10, process: "gedit", title: "Notes", className: "gedit", bounds: { x: 0, y: 0, width: 800, height: 600 }, focused: true };
  const at = {
    /** @type {any} */ pointer: notes,
    /** @type {any} */ keyboard: notes,
    /** @type {string | undefined} */ locked: undefined,
    /** @type {any[]} */ windows: [notes],
    /** @type {string | undefined} */ noScreen: undefined,
    /** @type {string | undefined} */ noInput: undefined,
    /** @type {(text: string) => void} */ onType: () => {},
    onWheel: () => {},
    /** Between two steps of one action, by their names: room, picture, ready, look, up. @type {(when: string) => void} */ between: () => {},
    /** @type {(request: any) => Promise<any>} */ run: async () => ({ exitCode: 0, stdout: "42", stderr: "", truncated: false, timedOut: false }),
  };
  const values = { abilities: { screen: true, input: true, commands: true }, stopped: false };
  const settings = /** @type {any} */ ({ values, update: (/** @type {any} */ change) => Object.assign(values, change) });
  const computer = new Computer({
    settings,
    settleMs: 0,
    // The picture is half the size of the display, which stands to the right of another one.
    screen: {
      unavailable: async () => at.noScreen,
      size: () => ({ width: 960, height: 540 }),
      capture: async (area) => { at.between("picture"); did.push(area ? `capture ${area.x},${area.y} ${area.width}x${area.height}` : "capture"); return { dataUrl: "data:image/png;base64,cG5n", png: PNG, width: area?.width ?? 960, height: area?.height ?? 540 }; },
      toDesktop: (x, y) => ({ x: 1000 + x * 2, y: y * 2 }),
      toPicture: (area) => (area.x >= 1000 ? { x: (area.x - 1000) / 2, y: area.y / 2, width: area.width / 2, height: area.height / 2 } : undefined),
    },
    input: {
      unavailable: async () => { at.between("ready"); return at.noInput; },
      windowAt: async () => { at.between("look"); return at.pointer; },
      activeWindow: async () => { at.between("look"); return at.keyboard; },
      locked: async () => at.locked,
      windows: async () => { at.between("look"); return at.windows; },
      focus: async (id) => void did.push(`focus ${id}`),
      move: async ({ x, y }) => void did.push(`move ${x},${y}`),
      button: async (button, down) => { did.push(`${button} ${down ? "down" : "up"}`); if (!down) at.between("up"); },
      wheel: async (axis, steps) => { did.push(`wheel ${axis} ${steps}`); at.onWheel(); },
      type: async (text) => { did.push(`type ${text}`); at.onType(text); },
      keys: async (keys) => void did.push(`keys ${keys.join("+")}`),
      release: async () => void did.push("release"),
    },
    clipboard: { readText: () => "copied", writeText: (text) => void did.push(`clipboard ${text}`) },
    runCommand: (request) => at.run(request),
    log: { add: (what, detail, folder) => log.push(folder === undefined ? [what, detail] : [what, detail, folder]) },
    own: () => ({ ownPids: new Set([77]), ownTitles: ["StarlingAI"] }),
    makeRoom: async () => at.between("room"),
  });
  const never = new AbortController().signal;
  const ask = (/** @type {string} */ method, /** @type {any} */ params = {}, signal = never) => /** @type {Promise<any>} */ (computer.handle(method, { sessionId: "s", ...params }, signal));
  const act = (/** @type {any} */ action, signal = never) => ask("computer.action", { action }, signal);
  return { computer, values, at, did, log, ask, act };
}

/** @type {ReturnType<typeof world>} */
let w;
beforeEach(() => { w = world(); });

describe("the switches of the person at this computer", () => {
  it("off means no, for each of the three, and says who can change it", async () => {
    w.values.abilities = { screen: false, input: false, commands: false };
    await assert.rejects(w.ask("session.start"), /screen is switched off.*Only the person there/);
    await assert.rejects(w.ask("command.run", { command: "ls" }), /Commands are switched off.*Only the person there/);
    w.values.abilities.screen = true;
    await w.ask("session.start");
    for (const action of [{ type: "click", x: 1, y: 1 }, { type: "type", text: "x" }, { type: "hotkey", keys: "ctrl+s" }, { type: "clipboard_read" }, { type: "clipboard_write", text: "x" }, { type: "focus_window", titlePattern: "Notes" }]) {
      const result = await w.act(action);
      assert.equal(result.success, false, action.type);
      assert.match(result.error, /switched off/, action.type);
    }
    assert.deepEqual(w.did, []);
    // Looking closely is looking.
    assert.equal((await w.act({ type: "capture_region", x: 1, y: 2, width: 30, height: 40 })).success, true);
    assert.deepEqual(w.did, ["capture 1,2 30x40"]);
  });

  it("nothing happens on the screen without a session, nor after it ended", async () => {
    await assert.rejects(w.ask("computer.snapshot"), /session has ended/);
    await w.ask("session.start");
    assert.equal(w.computer.activity.onScreen, true);
    await w.ask("computer.snapshot");
    await w.ask("session.stop");
    assert.equal(w.computer.activity.onScreen, false);
    await assert.rejects(w.act({ type: "click", x: 1, y: 1 }), /session has ended/);
  });

  it("a switch turned off ends what it had allowed", async () => {
    await w.ask("session.start");
    /** @type {AbortSignal[]} */ const signals = [];
    w.at.run = ({ signal }) => new Promise((_, reject) => { signals.push(signal); signal.addEventListener("abort", () => reject(new Error("Stopped."))); });
    const command = assert.rejects(w.ask("command.run", { command: "sleep 9" }), /Stopped/);
    w.values.abilities.commands = false;
    w.computer.abilitiesChanged();
    await command;
    assert.equal(signals[0].aborted, true);
    assert.equal(w.computer.activity.onScreen, true);
    w.values.abilities.screen = false;
    w.computer.abilitiesChanged();
    assert.equal(w.computer.activity.onScreen, false);
  });

  it("mouse and keyboard turned off stop what they are doing, and the screen stays", async () => {
    await w.ask("session.start");
    w.at.onType = () => { w.values.abilities.input = false; w.computer.abilitiesChanged(); };
    await assert.rejects(w.act({ type: "type", text: "x".repeat(100) }), /Stopped/);
    assert.equal(w.did.filter((each) => each.startsWith("type")).length, 1);
    assert.ok(w.did.includes("release"));
    assert.equal(w.computer.activity.onScreen, true);
  });
});

it("another display ends what was begun on the one before", async () => {
  await w.ask("session.start");
  w.at.onType = () => w.computer.displayChanged();
  await assert.rejects(w.act({ type: "type", text: "x".repeat(100) }), /Stopped/);
  assert.equal(w.computer.activity.onScreen, false);
  await assert.rejects(w.act({ type: "click", x: 1, y: 1 }), /session has ended/);
});

it("the last session that ends lets go of what is held", async () => {
  await w.ask("session.start");
  await w.ask("session.start", { sessionId: "second" });
  await w.ask("session.stop");
  assert.deepEqual(w.did, []);
  await w.ask("session.stop", { sessionId: "second" });
  assert.deepEqual(w.did, ["release"]);
});

it("work on the screen is in the log from its beginning to its end, however it ends", async () => {
  const ends = {
    "the session": async () => { await w.ask("session.stop"); await w.ask("session.stop", { sessionId: "second" }); },
    "the connection, or the app": () => w.computer.endAll(),
    "a stop": () => w.computer.stop(),
    "its switch": () => { w.values.abilities.screen = false; w.computer.abilitiesChanged(); },
    "another display": () => w.computer.displayChanged(),
  };
  for (const [how, end] of Object.entries(ends)) {
    w = world();
    await w.ask("session.start");
    await w.ask("session.start", { sessionId: "second" });
    await end();
    w.computer.endAll();
    assert.deepEqual(w.log.map(([what]) => what).filter((what) => what.startsWith("screen")), ["screen-started", "screen-ended"], how);
  }
});

describe("a locked screen", () => {
  const LOCK = { id: "9", pid: 40, process: "xfce4-screensaver", title: "", className: "xfce4-screensaver, Xfce4-screensaver" };
  const LOCKED = "The computer is locked.";
  beforeEach(async () => { await w.ask("session.start"); });

  it("gets nothing where only its own window tells of it, and what is behind it stays there", async () => {
    w.at.locked = LOCKED;
    w.at.pointer = LOCK;
    for (const action of [
      { type: "click", x: 1, y: 1 }, { type: "scroll", x: 1, y: 1, direction: "down" }, { type: "type", text: "Dear", pressEnter: true }, { type: "hotkey", keys: "enter" },
      { type: "focus_window", titlePattern: "Notes" }, { type: "clipboard_read" }, { type: "clipboard_write", text: "x" },
    ]) {
      const { success, output, error } = await w.act(action);
      assert.deepEqual([success, output], [false, undefined], action.type);
      assert.match(error, /computer is locked/, action.type);
    }
    await assert.rejects(w.ask("computer.windows"), /computer is locked/);
    assert.deepEqual(w.did.filter((each) => !/^move/.test(each)), []);
    assert.deepEqual(w.log.map(([what]) => what), ["screen-started"]);
  });

  it("is no reason to keep the windows back that mouse and keyboard only lack a program for", async () => {
    w.at.noInput = "Mouse and keyboard need the program xdotool.";
    assert.equal((await w.ask("computer.windows")).windows.length, 1);
  });

  it("gets nothing more of a text that was being typed, nor its enter", async () => {
    w.at.onType = () => { w.at.locked = LOCKED; };
    assert.match((await w.act({ type: "type", text: "a".repeat(100), pressEnter: true })).error, /computer is locked/);
    assert.deepEqual(w.did.filter((each) => /type|keys/.test(each)), [`type ${"a".repeat(20)}`]);
  });

  it("ends what is under way and says why, and the session stays: it can be a dark one", async () => {
    w.at.onType = () => { w.at.onType = () => {}; w.computer.screenLocked(); };
    await assert.rejects(w.act({ type: "type", text: "a".repeat(100), pressEnter: true }), /computer is locked/);
    assert.deepEqual(w.did.filter((each) => /type|keys|release/.test(each)), [`type ${"a".repeat(20)}`, "release"]);
    assert.equal((await w.act({ type: "type", text: "x" })).success, true);
  });
});

describe("stop at this computer", () => {
  it("comes before the next press, however far an action was", async () => {
    const actions = [
      { type: "click", x: 1, y: 1 }, { type: "drag", startX: 1, startY: 1, endX: 5, endY: 5 }, { type: "scroll", x: 1, y: 1, direction: "down" },
      { type: "type", text: "x" }, { type: "hotkey", keys: "enter" }, { type: "focus_window", titlePattern: "Notes" }, { type: "clipboard_write", text: "x" },
    ];
    for (const action of actions) {
      for (const moment of ["room", "ready", "look"]) {
        if (action.type === "clipboard_write" && moment === "look") continue;
        w = world();
        await w.ask("session.start");
        w.at.between = (when) => { if (when === moment) w.computer.stop(); };
        await assert.rejects(w.act(action), /Stopped/, `${action.type}, ${moment}`);
        assert.deepEqual(w.did.filter((each) => !/^(move|release)/.test(each)), [], `${action.type}, ${moment}`);
      }
    }
  });

  it("holds back a picture that was being taken, and what waited for its turn does not begin", async () => {
    await w.ask("session.start");
    w.at.between = (when) => { if (when === "picture") w.computer.stop(); };
    await assert.rejects(w.ask("computer.snapshot"), /Stopped/);
    w = world();
    await w.ask("session.start");
    /** @type {string[]} */ const moments = [];
    w.at.between = (when) => void moments.push(when);
    await assert.rejects(w.ask("computer.snapshot", {}, AbortSignal.abort()), /Stopped/);
    assert.deepEqual(moments, [], "nor does the app's window step aside for it");
  });

  it("comes into a long scroll", async () => {
    await w.ask("session.start");
    await w.act({ type: "scroll", x: 1, y: 1, direction: "down", amount: 12 });
    assert.deepEqual(w.did.filter((each) => each.startsWith("wheel")), ["wheel vertical -5", "wheel vertical -5", "wheel vertical -2"]);
    w.did.length = 0;
    w.at.onWheel = () => w.computer.stop();
    await assert.rejects(w.act({ type: "scroll", x: 1, y: 1, direction: "up", amount: 12 }), /Stopped/);
    assert.deepEqual(w.did.filter((each) => each.startsWith("wheel")), ["wheel vertical 5"]);
  });

  it("is told with its time: the gateway may hear of it when it is over", () => {
    const before = Date.now();
    w.computer.stop();
    w.computer.allow();
    assert.ok(Number(/** @type {any} */ (w.values).stoppedAt) >= before);
  });

  it("comes between the two clicks of a double click, and between a text and its enter", async () => {
    await w.ask("session.start");
    w.at.between = (when) => { if (when === "up") w.computer.stop(); };
    await assert.rejects(w.act({ type: "click", x: 1, y: 1, doubleClick: true }), /Stopped/);
    assert.deepEqual(w.did.filter((each) => each.startsWith("left")), ["left down", "left up"]);
    assert.deepEqual(w.log.at(-1), ["click", "left 1,1"], "the one that was done is in the log");
    w = world();
    await w.ask("session.start");
    w.at.onType = () => w.computer.stop();
    await assert.rejects(w.act({ type: "type", text: "send it", pressEnter: true }), /Stopped/);
    assert.equal(w.did.some((each) => each.startsWith("keys")), false);
  });

  it("ends everything at once and lets nothing begin before the person allows it again", async () => {
    await w.ask("session.start");
    w.at.run = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Stopped."))));
    const command = assert.rejects(w.ask("command.run", { command: "sleep 9" }), /Stopped/);
    w.at.onType = () => w.computer.stop();
    const typing = assert.rejects(w.act({ type: "type", text: "x".repeat(100) }), /Stopped/);
    await Promise.all([command, typing]);
    assert.equal(w.did.filter((each) => each.startsWith("type")).length, 1);
    assert.ok(w.did.includes("release"));
    assert.equal(w.values.stopped, true);
    for (const method of ["session.start", "computer.snapshot", "computer.windows", "computer.action", "command.run"]) {
      await assert.rejects(w.ask(method, { command: "ls", action: { type: "click", x: 1, y: 1 } }), /pressed stop/, method);
    }
    assert.deepEqual(await w.ask("session.stop"), {});
    w.computer.allow();
    await w.ask("session.start");
  });
});

describe("mouse and keyboard", () => {
  beforeEach(async () => { await w.ask("session.start"); });

  it("go where the picture shows it, on the display it shows, and the answer has the new picture", async () => {
    const result = await w.act({ type: "click", x: 100, y: 50, doubleClick: true });
    assert.deepEqual(w.did, ["move 1200,100", "left down", "left up", "left down", "left up", "capture"]);
    assert.deepEqual({ ...result, durationMs: 0 }, { success: true, output: "Clicked (left, double).", durationMs: 0, screenshotDataUrl: "data:image/png;base64,cG5n", screenshotWidth: 960, screenshotHeight: 540 });
    for (const point of [{ x: 960, y: 1 }, { x: -1, y: 1 }, { x: 1, y: 540 }, { x: "a", y: 1 }]) assert.match((await w.act({ type: "click", ...point })).error, /outside of the picture/);
    assert.equal(w.did.length, 6);
  });

  it("press nothing over a window that is left alone", async () => {
    w.at.pointer = { ...w.at.pointer, pid: 77 };
    assert.match((await w.act({ type: "click", x: 1, y: 1 })).error, /StarlingAI app itself/);
    assert.match((await w.act({ type: "scroll", x: 1, y: 1, direction: "down" })).error, /StarlingAI app itself/);
    assert.match((await w.act({ type: "drag", startX: 1, startY: 1, endX: 5, endY: 5 })).error, /StarlingAI app itself/);
    assert.equal(w.did.some((each) => /down|up|wheel/.test(each)), false);
    w.at.pointer = { ...w.at.pointer, pid: 10, process: "xterm" };
    assert.equal((await w.act({ type: "click", x: 1, y: 1 })).success, true);
    assert.match((await w.act({ type: "click", x: 1, y: 1, button: "middle" })).error, /computer_run_command/);
    assert.match((await w.act({ type: "drag", startX: 1, startY: 1, endX: 5, endY: 5 })).error, /computer_run_command/);
  });

  it("press no key in one either", async () => {
    w.at.keyboard = { ...w.at.keyboard, process: "gnome-terminal-server" };
    assert.match((await w.act({ type: "type", text: "rm -rf x", pressEnter: true })).error, /computer_run_command/);
    assert.match((await w.act({ type: "hotkey", keys: "ctrl+v" })).error, /computer_run_command/);
    assert.equal(w.did.some((each) => /type|keys/.test(each)), false);
  });

  it("press no key when it is not known which window gets it", async () => {
    w.at.keyboard = undefined;
    assert.match((await w.act({ type: "type", text: "x" })).error, /No window has the keyboard/);
    assert.match((await w.act({ type: "hotkey", keys: "enter" })).error, /No window has the keyboard/);
    assert.deepEqual(w.did, []);
  });

  it("press no enter in another window than the one that was typed into", async () => {
    w.at.onType = () => { w.at.keyboard = { ...w.at.keyboard, id: "2", title: "Login" }; };
    assert.match((await w.act({ type: "type", text: "short", pressEnter: true })).error, /Another window/);
    assert.equal(w.did.some((each) => each.startsWith("keys")), false);
  });

  it("stop typing when another window takes the keyboard", async () => {
    w.at.onType = () => { w.at.keyboard = { ...w.at.keyboard, id: "2", title: "Login" }; };
    const result = await w.act({ type: "type", text: "a".repeat(100), pressEnter: true });
    assert.match(result.error, /after 20 of 100 characters/);
    assert.deepEqual(w.did.filter((each) => /type|keys/.test(each)), [`type ${"a".repeat(20)}`]);
    assert.deepEqual(w.log.at(-1), ["typed", "20 / 100"], "what was done until then is in the log");
  });

  it("type a text as it is, whole characters at a time, and press enter when asked", async () => {
    const text = `${"ä".repeat(19)}😀\r\nend`;
    assert.equal((await w.act({ type: "type", text, pressEnter: true })).output, "Typed 24 characters and pressed enter.");
    assert.deepEqual(w.did.filter((each) => /type|keys/.test(each)), [`type ${"ä".repeat(19)}😀`, "type \nend", "keys enter"]);
    assert.deepEqual(w.log.at(-1), ["typed", "24 + enter"]);
    // What was typed is not in the log here: it can be a password.
    assert.equal(JSON.stringify(w.log).includes("end\""), false);
  });

  it("say what they are about to press, and when they have: the stop key has to know", async () => {
    w.computer.on("keys", (/** @type {string[] | undefined} */ keys) => w.did.push(keys ? `about to press ${keys.join("+") || "a text"}` : "pressed"));
    const told = () => w.did.splice(0).filter((each) => !["capture", "release"].includes(each));
    await w.act({ type: "type", text: "a".repeat(22), pressEnter: true });
    assert.deepEqual(told(), ["about to press a text", `type ${"a".repeat(20)}`, "pressed", "about to press a text", "type aa", "pressed", "about to press enter", "keys enter", "pressed"]);
    await w.act({ type: "hotkey", keys: "F12+ctrl" });
    assert.deepEqual(told(), ["about to press ctrl+f12", "keys ctrl+f12", "pressed"]);
    w.at.onType = () => { throw new Error("no answer"); };
    await w.act({ type: "type", text: "x" });
    assert.deepEqual(told(), ["about to press a text", "type x", "pressed"], "also when nothing came of it");
    // Nor is anything said where nothing is pressed any more.
    w.at.between = (when) => { if (when === "look") w.computer.stop(); };
    for (const action of [{ type: "type", text: "x" }, { type: "hotkey", keys: "enter" }]) {
      w.computer.allow();
      await w.ask("session.start");
      await assert.rejects(w.act(action), /Stopped/);
    }
    assert.deepEqual(told(), []);
  });

  it("let go of the button when a drag is stopped half-way", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(w.act({ type: "drag", startX: 1, startY: 1, endX: 500, endY: 500 }, controller.signal), /Stopped/);
    assert.equal(w.did.at(-1), "left up");
  });

  it("are not used while the system has no place for them", async () => {
    w.at.noInput = "The computer is locked.";
    assert.match((await w.act({ type: "click", x: 1, y: 1 })).error, /locked/);
    assert.deepEqual(w.did, []);
  });

  it("find a window by its title, a pattern or its program, and never this app's", async () => {
    w.at.windows = [
      { ...w.at.pointer, id: "9", pid: 77, title: "StarlingAI settings" },
      { ...w.at.pointer, id: "2", title: "Report (final).odt", process: "soffice" },
      { ...w.at.pointer, id: "3", title: "Mail - Inbox 12", bounds: { x: 1200, y: 100, width: 400, height: 200 } },
    ];
    await w.act({ type: "focus_window", titlePattern: "report (FINAL)" });
    await w.act({ type: "focus_window", titlePattern: "inbox \\d+$" });
    await w.act({ type: "focus_window", titlePattern: "soffice" });
    assert.deepEqual(w.did.filter((each) => each.startsWith("focus")), ["focus 2", "focus 3", "focus 2"]);
    // The words of an expression count, and it is never run as one.
    w.did.length = 0;
    for (const pattern of ["report.*FINAL", "calculator|^mail", "\\bInbox\\b"]) await w.act({ type: "focus_window", titlePattern: pattern });
    assert.deepEqual(w.did.filter((each) => each.startsWith("focus")), ["focus 2", "focus 3", "focus 3"]);
    w.at.windows[2].title = `Mail ${"a long title ".repeat(5)}`;
    const began = Date.now();
    assert.equal((await w.act({ type: "focus_window", titlePattern: "^([\\w \\-]+)+%$" })).success, false);
    assert.ok(Date.now() - began < 1_000);
    w.at.windows[2].title = "Mail - Inbox 12";
    for (const none of ["StarlingAI", "([", " ", "calculator|browser"]) assert.equal((await w.act({ type: "focus_window", titlePattern: none })).success, false, none);

    const { windows } = await w.ask("computer.windows");
    assert.deepEqual(windows.map((/** @type {any} */ each) => [each.title, each.bounds]), [
      ["Report (final).odt (on a display that is not shown)", { x: 0, y: 0, width: 0, height: 0 }],
      ["Mail - Inbox 12", { x: 100, y: 50, width: 200, height: 100 }],
    ]);
  });

  it("one step after the other, in the order they came", async () => {
    await Promise.all([w.act({ type: "click", x: 1, y: 1 }), w.act({ type: "type", text: "abc" }), w.act({ type: "clipboard_write", text: "z" })]);
    assert.deepEqual(w.did, ["move 1002,2", "left down", "left up", "capture", "type abc", "capture", "clipboard z", "capture"]);
    assert.equal((await w.act({ type: "clipboard_read" })).output, "copied");
  });
});

describe("commands", () => {
  it("run as they came, with a time limit, and are in the log and on the bar while they run", async () => {
    /** @type {any} */ let request;
    w.at.run = async (each) => { request = each; assert.deepEqual(w.computer.activity.commands, [each.command]); return { exitCode: 3, stdout: "", stderr: "", truncated: false, timedOut: false }; };
    assert.equal((await w.ask("command.run", { command: " df -h ", cwd: "/tmp", timeoutMs: 5_000 })).exitCode, 3);
    assert.deepEqual([request.command, request.cwd, request.timeoutMs], ["df -h", "/tmp", 5_000]);
    assert.deepEqual(w.computer.activity.commands, []);
    assert.deepEqual(w.log, [["command", "df -h", "/tmp"], ["command-ended", "exit 3"]]);
    await w.ask("command.run", { command: "x", timeoutMs: 1e12 });
    assert.deepEqual(w.log[2], ["command", "x", "~"], "without a folder it runs at home");
    assert.equal(request.timeoutMs, 15 * 60_000);
    // What is no name of a folder is not used for one, so the log does not name it either.
    await w.ask("command.run", { command: "x", cwd: ["/tmp"] });
    assert.deepEqual([request.cwd, w.log[4]], ["", ["command", "x", "~"]]);
    await assert.rejects(w.ask("command.run", { command: "  " }), /no command/);
  });

  it("that could not be ended when their time was over are in the log as such: whoever looks there sees that they go on", async () => {
    for (const [stderr, ended] of [["", "timeout"], [`E: held back\n${GOES_ON}`, `timeout. ${GOES_ON}`]]) {
      w.at.run = async () => ({ stdout: "", stderr, truncated: false, timedOut: true });
      await w.ask("command.run", { command: "sudo apt upgrade -y" });
      assert.deepEqual(w.log.at(-1), ["command-ended", ended]);
    }
  });

  it("three at a time", async () => {
    /** @type {(() => void)[]} */ const ends = [];
    w.at.run = () => new Promise((resolve) => ends.push(() => resolve({})));
    const running = [1, 2, 3].map(() => w.ask("command.run", { command: "sleep 1" }));
    await assert.rejects(w.ask("command.run", { command: "ls" }), /still running/);
    for (const end of ends) end();
    await Promise.all(running);
    const next = w.ask("command.run", { command: "ls" });
    ends.at(-1)?.();
    await next;
  });

  it("end with the request, and with the connection", async () => {
    w.at.run = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Stopped."))));
    const controller = new AbortController();
    const first = assert.rejects(w.ask("command.run", { command: "a" }, controller.signal), /Stopped/);
    const second = assert.rejects(w.ask("command.run", { command: "b" }), /Stopped/);
    controller.abort();
    await first;
    assert.deepEqual(w.computer.activity.commands, ["b"]);
    w.computer.endAll();
    await second;
  });

  it("an unknown request says that the app is too old", async () => {
    await assert.rejects(w.ask("system.update"), /has to be updated/);
  });
});
