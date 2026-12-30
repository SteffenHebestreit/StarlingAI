// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LinuxInput } from "../src/input/linux.mjs";

/** The number of the whole screen's own window. */
const ROOT = 543;

/**
 * A desktop as xprop, xwininfo and xdotool describe it. windows: those a window manager looks after. menus: those that lie
 * right on the screen, from top to bottom, and are in no list. under: what xdotool names where the pointer is, at 5,5.
 */
function desktop({ root = {}, windows = {}, menus = {}, under = ROOT } = {}) {
  /** @type {string[][]} */ const ran = [];
  /** @type {string[]} */ const typed = [];
  const properties = /** @type {Record<string, string>} */ ({
    _NET_CLIENT_LIST_STACKING: `(WINDOW): window id # ${Object.keys(windows).join(", ")}`,
    _NET_ACTIVE_WINDOW: "(WINDOW): window id # 0x2", _NET_CURRENT_DESKTOP: "(CARDINAL) = 0", ...root,
  });
  /** @param {string} program @param {string[]} args @param {string} [stdin] */
  const run = async (program, args, stdin) => {
    ran.push([program, ...args]);
    if (stdin !== undefined) typed.push(stdin);
    if (args[0] === "getmouselocation") return `X=5\nY=5\nSCREEN=0\nWINDOW=${under}\n`;
    if (args[0] === "-root" && args[1] === "-children") {
      const lines = Object.entries(/** @type {Record<string, any>} */ (menus)).map(([id, { title = "", is = {}, at: [x, y, width, height] = [0, 0, 100, 100] }]) => {
        const names = /= (".*"), (".*")/.exec(is.WM_CLASS ?? "");
        return `     0x${Number(id).toString(16)} ${title ? `"${title}"` : "(has no name)"}: (${names ? `${names[1]} ${names[2]}` : ""})  ${width}x${height}+${x}+${y}  +${x}+${y}`;
      });
      const itself = `0x${ROOT.toString(16)} (the root window) (has no name)`;
      return `\nxwininfo: Window id: ${itself}\n\n  Root window id: ${itself}\n  Parent window id: 0x0 (none)\n     ${lines.length + 1} children:\n     0x9 (has no name): () \n${lines.join("\n")}\n\n`;
    }
    if (args[0] === "-id" && Number(args[1]) === 0) throw Object.assign(new Error("xprop: error: Invalid window id format: 0."), { code: 1 });
    if (program === "xprop" && args[0] === "-root") return args.slice(1).map((name) => (properties[name] ? `${name}${properties[name]}` : `${name}:  no such atom on any window.`)).join("\n");
    /** @param {object} those */
    const oneOf = (those) => Object.entries(/** @type {Record<string, { is?: Record<string, string>, at?: number[], map?: string, override?: boolean }>} */ (those)).find(([id]) => Number(id) === Number(args[1]))?.[1];
    const known = oneOf(windows) ?? oneOf(menus);
    if (!known && program !== "xdotool") throw Object.assign(new Error("BadWindow"), { code: 1 });
    const window = known ?? {};
    if (program === "xprop") {
      const managed = oneOf(windows) ? "(WM_STATE):\n\t\twindow state: Normal\n\t\ticon window: 0x0" : undefined;
      return args.slice(2).map((name) => `${name}${window.is?.[name] ?? (name === "WM_STATE" && managed || ":  not found.")}`).join("\n");
    }
    if (program === "xwininfo") {
      const [x, y, width, height] = window.at ?? [0, 0, 100, 100];
      return `\nxwininfo: Window id: ${args[1]} "a window"\n\n  Absolute upper-left X:  ${x}\n  Absolute upper-left Y:  ${y}\n  Relative upper-left X:  1\n  Width: ${width}\n  Height: ${height}\n  Border width: 0\n  Map State: ${window.map ?? "IsViewable"}\n  Override Redirect State: ${window.override ? "yes" : "no"}\n`;
    }
    return "";
  };
  return { ran, typed, input: new LinuxInput({ run, env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" } }) };
}

const EDITOR = { is: { WM_CLASS: '(STRING) = "mousepad", "Mousepad"', _NET_WM_NAME: '(UTF8_STRING) = "Grüße \\"neu\\" - Mousepad"', WM_NAME: '(STRING) = "old"' }, at: [480, 217, 640, 480] };

describe("windows on X11", () => {
  it("are read with their title, program and place", async () => {
    const { input } = desktop({ windows: { "0x1": { is: { WM_CLASS: '(STRING) = "xterm", "XTerm"' }, at: [0, 0, 50, 50] }, "0x2": EDITOR } });
    const [first, second] = await input.windows();
    assert.deepEqual(first, { id: "0x2", pid: 0, className: "mousepad, Mousepad", title: 'Grüße "neu" - Mousepad', process: "mousepad", bounds: { x: 480, y: 217, width: 640, height: 480 }, away: false, focused: true, managed: true, unmanaged: false });
    assert.equal(second.title, "", "a property that is not there is no title");
    assert.equal((await input.activeWindow())?.id, "0x2");
  });

  it("that lie on top are the ones under the pointer, not the minimised ones and those of another desktop", async () => {
    const all = [0, 0, 1000, 1000];
    const { input } = desktop({ windows: {
      "0x2": { ...EDITOR, at: all },
      "0x3": { at: all, map: "IsUnMapped" },
      "0x4": { at: all, is: { _NET_WM_STATE: "(ATOM) = _NET_WM_STATE_HIDDEN, _NET_WM_STATE_DEMANDS_ATTENTION" } },
      "0x5": { at: all, is: { _NET_WM_DESKTOP: "(CARDINAL) = 1" } },
    } });
    assert.equal((await input.windowAt({ x: 5, y: 5 }))?.id, "0x2");
    assert.deepEqual((await input.windows()).map(({ id, away }) => [id, away]), [["0x5", true], ["0x4", true], ["0x3", true], ["0x2", false]]);
    assert.equal(await input.windowAt({ x: 1000, y: 5 }), undefined);
    const everywhere = desktop({ windows: { "0x2": { at: all, is: { _NET_WM_DESKTOP: "(CARDINAL) = 4294967295" } } } });
    assert.equal((await everywhere.input.windowAt({ x: 5, y: 5 }))?.id, "0x2");
  });

  const windows = { "0x2": { ...EDITOR, at: [0, 0, 1000, 1000] } };
  const bar = { is: { WM_CLASS: '(STRING) = "starlingai-desktop", "StarlingAI"', _NET_WM_PID: "(CARDINAL) = 4000000" }, at: [0, 0, 700, 44], override: true };
  const menu = { is: { WM_CLASS: '(STRING) = "menu", "Tk"' }, at: [0, 0, 60, 90], override: true };

  it("under the pointer are also the ones no window manager knows: menus, lock screens, this app's bar", async () => {
    const over = desktop({ windows, menus: { 77: bar }, under: 77 });
    assert.equal((await over.input.windowAt({ x: 5, y: 5 }))?.pid, 4000000);
    assert.equal(over.ran.filter(([, , id]) => id === "0x2").length, 0, "the other windows are not asked for");
    // The figure lies above it and lets the pointer through: xdotool knows, and is believed.
    const through = desktop({ windows, menus: { 70: { ...bar, at: [0, 0, 300, 300] }, 71: menu }, under: 71 });
    assert.equal((await through.input.windowAt({ x: 5, y: 5 }))?.process, "menu");
  });

  it("under the pointer are found where xdotool names something inside of them, or nothing", async () => {
    // What lies above it is not shown, or somewhere else.
    const menus = { 70: { ...bar, map: "IsUnMapped" }, 71: { ...bar, at: [200, 0, 700, 44] }, 72: menu, 73: bar };
    for (const under of [0, 99]) {
      const { input } = desktop({ windows, menus, under });
      assert.equal((await input.windowAt({ x: 5, y: 5 }))?.process, "menu", String(under));
    }
  });

  it("are not the frame a window manager draws around them, whatever it says of itself, nor the empty screen", async () => {
    const around = { at: [0, 0, 1000, 1000], is: { WM_CLASS: '(STRING) = "mutter-x11-frames", "mutter-x11-frames"' } };
    for (const [frame, under] of /** @type {const} */ ([[around, 78], [{ ...around, override: true }, 2]])) {
      const { input } = desktop({ windows, menus: { 78: frame }, under });
      assert.equal((await input.windowAt({ x: 5, y: 5 }))?.id, "0x2", String(under));
    }
    const empty = desktop({ windows: { "0x2": EDITOR }, menus: { 70: bar } });
    assert.equal(await empty.input.windowAt({ x: 5, y: 5 }), undefined, "the figure lets the pointer through to it");
  });
});

describe("a lock screen on X11", () => {
  const lock = { is: { WM_CLASS: '(STRING) = "xfce4-screensaver", "Xfce4-screensaver"' }, at: [0, 0, 1000, 1000], override: true };
  const waiting = { ...lock, at: [10, 10, 10, 10], map: "IsUnMapped", override: false };

  it("is found wherever the pointer is, and under it", async () => {
    const { input } = desktop({ windows: { "0x2": EDITOR }, menus: { 70: waiting, 71: lock }, under: 0 });
    assert.match(String(await input.locked()), /locked/);
    assert.equal((await input.windowAt({ x: 5, y: 5 }))?.process, "xfce4-screensaver");
    assert.match(String(await desktop({ menus: { 71: { ...lock, at: [2000, 0, 1000, 1000] } } }).input.locked()), /locked/);
  });

  it("is not the window one keeps at hand, nor any other that lies there", async () => {
    const menus = { 70: waiting, 71: { is: { WM_CLASS: '(STRING) = "gedit", "Gedit"' }, title: 'a": ("i3lock" "i3lock")  1x1+0+0  +0+0', override: true }, 72: { override: true } };
    assert.equal(await desktop({ windows: { "0x2": EDITOR }, menus }).input.locked(), undefined);
  });
});

describe("mouse and keyboard on X11", () => {
  it("type by the program's input, never by its arguments", async () => {
    const { input, ran, typed } = desktop();
    await input.type("geheim");
    assert.deepEqual(typed, ["geheim"]);
    assert.ok(!ran.flat().join(" ").includes("geheim"));
  });

  it("press the key for the end of a line and for a tab", async () => {
    const { input, ran, typed } = desktop();
    await input.type("eins\n\tzwei");
    assert.deepEqual(typed, ["eins", "zwei"]);
    assert.deepEqual(ran.filter((words) => words.includes("key")).map((words) => words.at(-1)), ["Return", "Tab"]);
  });

  it("let go of what the person holds before every piece, in the same step, and so press nothing of it again", async () => {
    const { input, ran } = desktop();
    await input.type("eins\nzwei");
    await input.keys(["ctrl", "s"]);
    const before = ["xdotool", "keyup", "--delay", "0", "ctrl", "shift", "alt", "super", "105", "62"];
    assert.deepEqual(ran.map((words) => [words.slice(0, before.length), words[before.length]]), ["type", "key", "type", "key"].map((what) => [before, what]));
  });

  it("let go of what is held, once", async () => {
    const { input, ran } = desktop();
    await input.button("left", true);
    await input.release();
    await input.release();
    assert.deepEqual(ran, [["xdotool", "mousedown", "1"], ["xdotool", "mouseup", "1"]]);
  });

  it("let go of the keys a person held for the stop key, once what was being typed is through", async () => {
    /** @type {string[]} */ const ran = [];
    /** @type {() => void} */ let through = () => {};
    const input = new LinuxInput({ env: {}, run: async (_program, args) => {
      const types = args.includes("type");
      ran.push(types ? "type" : args[0]);
      if (types) await new Promise((resolve) => { through = () => resolve(undefined); });
      return "";
    } });
    const typing = input.type("abc");
    const released = input.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ran, ["type"]);
    through();
    await Promise.all([typing, released]);
    await input.release();
    assert.deepEqual(ran, ["type", "keyup"]);
  });

  it("say what is missing", async () => {
    assert.match(String(await new LinuxInput({ env: { XDG_SESSION_TYPE: "wayland" } }).unavailable()), /Wayland/);
    const missing = new LinuxInput({ env: {}, run: async () => { throw Object.assign(new Error("spawn xdotool"), { code: "ENOENT" }); } });
    assert.match(String(await missing.unavailable()), /apt install xdotool/);
    /** @param {string} lacking @param {string} [locked] */
    const system = (lacking, locked = "LockedHint=no") => new LinuxInput({ env: {}, run: async (program) => {
      if (program === lacking) throw Object.assign(new Error(`spawn ${program}`), { code: "ENOENT" });
      return program === "loginctl" ? `${locked}\n` : "";
    } });
    for (const program of ["xdotool", "xprop", "xwininfo"]) assert.match(String(await system(program).unavailable()), /xwininfo/, program);
    assert.equal(await system("").unavailable(), undefined);
    assert.equal(await system("loginctl").unavailable(), undefined);
    for (const why of /** @type {const} */ (["unavailable", "locked"])) assert.match(String(await system("", "LockedHint=yes")[why]()), /locked/);
  });

  it("do not take a window they could not look at for one that is not there", async () => {
    for (const code of ["ENOENT", null, 1]) {
      const input = new LinuxInput({ env: {}, run: async (program, args) => {
        if (program === "xwininfo") throw Object.assign(new Error("no answer"), { code });
        return args[0] === "-root" ? "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2" : "WINDOW=2\n";
      } });
      await assert.rejects(input.windowAt({ x: 1, y: 1 }), /no answer/);
      await assert.rejects(input.activeWindow(), /no answer/);
      await assert.rejects(input.locked(), /no answer/);
    }
  });
});
