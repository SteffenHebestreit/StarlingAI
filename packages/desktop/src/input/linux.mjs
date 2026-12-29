// @ts-check
/** Mouse, keyboard and windows on X11, through xdotool, xprop and xwininfo. */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { xKey } from "../keys.mjs";

/** @typedef {import("../computer.mjs").Input} Input @typedef {import("../computer.mjs").Window} Window */

const BUTTONS = { left: "1", middle: "2", right: "3" };
const MAX_WINDOWS = 60;

/** @param {string} program @param {string[]} args @param {string} [stdin] @returns {Promise<string>} */
function run(program, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error(stderr.trim() || error.message), { code: error.code }));
      else resolve(stdout);
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

/** @param {string} text @param {RegExp} form of a line: its name, its value @returns {Map<string, string>} */
const valuesIn = (text, form) => new Map(text.split("\n").flatMap((line) => {
  const hit = form.exec(line.trim());
  return hit ? [[hit[1], hit[2]]] : [];
}));
/** What xprop says: "NAME(TYPE) = value", or "NAME(WINDOW): window id # value". */
const PROPERTY = /^(\w+)(?:\(\w+\))?(?:: window id #| =) ?(.*)$/;
/** What xwininfo says: "Name: value". */
const FACT = /^([\w -]+): +(.*)$/;
/** On every desktop. */
const EVERYWHERE = 0xffffffff;

/** xprop writes a string in quotation marks, with a backslash before those inside. @param {string | undefined} value */
const text = (value) => (value ?? "").replace(/^"|"$/g, "").replace(/\\(["\\])/g, "$1");

/** @implements {Input} */
export class LinuxInput {
  /** @type {Set<string>} */ #held = new Set();

  /** @param {{ run?: typeof run, env?: NodeJS.ProcessEnv }} [options] */
  constructor({ run: runProgram = run, env = process.env } = {}) {
    this.run = runProgram;
    this.env = env;
  }

  async unavailable() {
    if (this.env["XDG_SESSION_TYPE"] === "wayland" || (this.env["WAYLAND_DISPLAY"] && !this.env["DISPLAY"])) {
      return "This desktop runs on Wayland, which the app does not operate yet. Commands work (computer_run_command); for screen, mouse and keyboard the person signs in to an X11 session (\"Xorg\" on the sign-in screen) where the system has one.";
    }
    try {
      await this.run("xdotool", ["getmouselocation"]);
      await this.run("xprop", ["-root", "_NET_ACTIVE_WINDOW"]);
      return undefined;
    } catch (error) {
      return /** @type {{ code?: unknown }} */ (error).code === "ENOENT"
        ? "Mouse and keyboard need the programs xdotool and xprop on that computer: sudo apt install xdotool x11-utils. The person there has to install them."
        : `Mouse and keyboard cannot be used on that computer: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** @param {string} id @param {{ active?: string, desktop?: number }} now @returns {Promise<Window & { unmanaged: boolean } | undefined>} */
  async #window(id, { active, desktop }) {
    try {
      const [properties, geometry] = await Promise.all([
        this.run("xprop", ["-id", id, "WM_CLASS", "_NET_WM_PID", "_NET_WM_NAME", "WM_NAME", "_NET_WM_STATE", "_NET_WM_DESKTOP"]),
        // xdotool's own answer is off by the window's frame.
        this.run("xwininfo", ["-id", id]),
      ]);
      const [about, place] = [valuesIn(properties, PROPERTY), valuesIn(geometry, FACT)];
      const on = Number(about.get("_NET_WM_DESKTOP") ?? desktop);
      const pid = Number(about.get("_NET_WM_PID") ?? 0) || 0;
      const className = (about.get("WM_CLASS") ?? "").replaceAll('"', "");
      return {
        id, pid, className, title: text(about.get("_NET_WM_NAME") ?? about.get("WM_NAME")),
        process: programOf(pid) ?? className.split(",")[0].trim(),
        bounds: { x: Number(place.get("Absolute upper-left X")), y: Number(place.get("Absolute upper-left Y")), width: Number(place.get("Width")), height: Number(place.get("Height")) },
        // Some desktops keep a minimised window mapped, somewhere below the others.
        away: place.get("Map State") !== "IsViewable" || (about.get("_NET_WM_STATE") ?? "").includes("_NET_WM_STATE_HIDDEN") || (desktop !== undefined && on !== desktop && on !== EVERYWHERE),
        focused: active !== undefined && Number(active) === Number(id),
        unmanaged: place.get("Override Redirect State") === "yes",
      };
    } catch {
      return undefined; // closed meanwhile
    }
  }

  async #root() {
    const root = valuesIn(await this.run("xprop", ["-root", "_NET_CLIENT_LIST_STACKING", "_NET_CLIENT_LIST", "_NET_ACTIVE_WINDOW", "_NET_CURRENT_DESKTOP"]), PROPERTY);
    /** @param {string} name */
    const ids = (name) => (root.get(name) ?? "").match(/0x[0-9a-f]+/gi) ?? [];
    const active = ids("_NET_ACTIVE_WINDOW").find((id) => Number(id) !== 0);
    const stacked = ids("_NET_CLIENT_LIST_STACKING");
    const desktop = root.has("_NET_CURRENT_DESKTOP") ? Number(root.get("_NET_CURRENT_DESKTOP")) : undefined;
    return { now: { active, desktop }, windows: stacked.length > 0 ? stacked : ids("_NET_CLIENT_LIST") };
  }

  async activeWindow() {
    const { now } = await this.#root();
    if (now.active) return this.#window(now.active, now);
    // Without a window manager: the one that has the input focus.
    const focus = (await this.run("xdotool", ["getwindowfocus"]).catch(() => "")).trim();
    return Number(focus) > 1 ? this.#window(focus, { active: focus }) : undefined;
  }

  async windows() {
    const { now, windows } = await this.#root();
    const found = await Promise.all(windows.slice(-MAX_WINDOWS).map((id) => this.#window(id, now)));
    // The list is from the bottom to the top of the pile.
    return found.filter((window) => window !== undefined).reverse();
  }

  /** The window the pointer is over, which is at this point. @param {import("../computer.mjs").Point} point */
  async windowAt({ x, y }) {
    // Menus, lock screens and this app's own bar lie on top of everything, and are in no window manager's list.
    const under = /^WINDOW=(\d+)$/m.exec(await this.run("xdotool", ["getmouselocation", "--shell"]))?.[1];
    const over = under && await this.#window(under, {});
    if (over && over.unmanaged) return over;
    return (await this.windows()).find(({ away, bounds: b }) => !away && x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height);
  }

  /** @param {string} id */
  async focus(id) {
    await this.run("xdotool", ["windowactivate", "--sync", String(Number(id))]);
  }

  /** @param {import("../computer.mjs").Point} point */
  async move({ x, y }) {
    await this.run("xdotool", ["mousemove", String(Math.round(x)), String(Math.round(y))]);
  }

  /** @param {"left" | "right" | "middle"} button @param {boolean} down */
  async button(button, down) {
    if (down) this.#held.add(button);
    await this.run("xdotool", [down ? "mousedown" : "mouseup", BUTTONS[button]]);
    if (!down) this.#held.delete(button);
  }

  /** @param {"vertical" | "horizontal"} axis @param {number} steps */
  async wheel(axis, steps) {
    const button = axis === "vertical" ? (steps > 0 ? "4" : "5") : (steps > 0 ? "7" : "6");
    await this.run("xdotool", ["click", "--repeat", String(Math.abs(steps)), "--delay", "30", button]);
  }

  /** @param {string} typed */
  async type(typed) {
    for (const part of typed.split(/([\n\t])/)) {
      // As characters, programs do not take these two for the keys.
      if (part === "\n" || part === "\t") await this.run("xdotool", ["key", "--clearmodifiers", part === "\n" ? "Return" : "Tab"]);
      // By its input, not as an argument: whoever lists the processes would read it there.
      else if (part) await this.run("xdotool", ["type", "--clearmodifiers", "--delay", "12", "--file", "-"], part);
    }
  }

  /** @param {string[]} keys */
  async keys(keys) {
    await this.run("xdotool", ["key", "--clearmodifiers", keys.map(xKey).join("+")]);
  }

  async release() {
    if (this.#held.size === 0) return;
    const held = [...this.#held];
    this.#held.clear();
    for (const button of held) await this.run("xdotool", ["mouseup", BUTTONS[/** @type {keyof typeof BUTTONS} */ (button)]]);
  }

  close() {
    // Nothing stays open: each step is a program of its own.
  }
}

/** @param {number} pid */
function programOf(pid) {
  if (!pid) return undefined;
  try {
    // The whole name: /proc/<pid>/comm is cut after 15 characters.
    const [program] = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    // An interpreter says nothing about the window: gnome-terminal and others are scripts in part.
    const name = program.split("/").pop() ?? "";
    return name && !/^(python|perl|bash|sh)[\d.]*$/.test(name) ? name : undefined;
  } catch {
    return undefined; // another user's, or ended
  }
}
