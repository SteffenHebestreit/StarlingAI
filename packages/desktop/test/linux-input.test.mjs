// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LinuxInput } from "../src/input/linux.mjs";

/** A desktop as xprop, xwininfo and xdotool describe it. menus: windows in no list. under: the one the pointer is over. */
function desktop({ root = {}, windows = {}, menus = {}, under = "" } = {}) {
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
    if (args[0] === "getmouselocation") return `X=5\nY=5\nSCREEN=0\nWINDOW=${under || 543}\n`;
    if (program === "xprop" && args[0] === "-root") return args.slice(1).map((name) => (properties[name] ? `${name}${properties[name]}` : `${name}:  no such atom on any window.`)).join("\n");
    const window = /** @type {Record<string, { is?: Record<string, string>, at?: number[], map?: string, override?: boolean }>} */ ({ ...windows, ...menus })[args[1]];
    if (!window && program !== "xdotool") throw Object.assign(new Error("BadWindow"), { code: 1 });
    if (program === "xprop") return args.slice(2).map((name) => (window.is?.[name] ? `${name}${window.is[name]}` : `${name}:  not found.`)).join("\n");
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
    assert.deepEqual(first, { id: "0x2", pid: 0, className: "mousepad, Mousepad", title: 'Grüße "neu" - Mousepad', process: "mousepad", bounds: { x: 480, y: 217, width: 640, height: 480 }, away: false, focused: true, unmanaged: false });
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

  it("under the pointer are also the ones no window manager knows: menus, lock screens, this app's bar", async () => {
    const windows = { "0x2": { ...EDITOR, at: [0, 0, 1000, 1000] } };
    const bar = { is: { WM_CLASS: '(STRING) = "starlingai-desktop", "StarlingAI"', _NET_WM_PID: "(CARDINAL) = 4000000" }, at: [0, 0, 700, 44] };
    const over = desktop({ windows, menus: { 77: { ...bar, override: true } }, under: "77" });
    assert.equal((await over.input.windowAt({ x: 5, y: 5 }))?.pid, 4000000);
    // The frame a window manager draws around a window is no window of its own.
    const frame = desktop({ windows, menus: { 78: { at: [0, 0, 1000, 1000], is: { WM_CLASS: '(STRING) = "mutter-x11-frames", "mutter-x11-frames"' } } }, under: "78" });
    assert.equal((await frame.input.windowAt({ x: 5, y: 5 }))?.id, "0x2");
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
    assert.deepEqual(ran.filter(([, what]) => what === "key").map((words) => words.at(-1)), ["Return", "Tab"]);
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
      ran.push(args[0]);
      if (args[0] === "type") await new Promise((resolve) => { through = () => resolve(undefined); });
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
    assert.match(String(await system("", "LockedHint=yes").unavailable()), /locked/);
  });

  it("do not take a window they could not look at for one that is not there", async () => {
    for (const code of ["ENOENT", null, 1]) {
      const input = new LinuxInput({ env: {}, run: async (program, args) => {
        if (program === "xwininfo") throw Object.assign(new Error("no answer"), { code });
        return args[0] === "-root" ? "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2" : "WINDOW=2\n";
      } });
      await assert.rejects(input.windowAt({ x: 1, y: 1 }), /no answer/);
      await assert.rejects(input.activeWindow(), /no answer/);
    }
  });
});
