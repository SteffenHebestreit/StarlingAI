// @ts-check
/**
 * What the gateway may have done on this computer. Every request is checked here, against switches only
 * the person at this computer sets: whoever got hold of the gateway gets no further than these.
 *
 * What it answers when it says no is read by the assistant, so it is in English and says what to do instead.
 */
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { GOES_ON } from "./commands.mjs";
import { LOCKED, refusal } from "./guard.mjs";
import { parseKeys } from "./keys.mjs";

/** How long a window takes to show what a click did. */
const SETTLE_MS = 500;
/** Typed in pieces of this length: in between, the window that has the keyboard is looked at again. */
const TYPED_AT_ONCE = 20;
/** Steps of the wheel, likewise. */
const SCROLLED_AT_ONCE = 5;
const MAX_TEXT = 20_000;
const MAX_COMMANDS_AT_ONCE = 3;
const MAX_COMMAND_MS = 15 * 60_000;
/** Whoever sits here gets this long to save their work, or to say stop. */
export const RESTART_MS = 60_000;

/**
 * @typedef {{ x: number, y: number }} Point on the desktop, in the system's own pixels
 * @typedef {{ dataUrl: string, png: Buffer, width: number, height: number }} Picture
 * @typedef {{ x: number, y: number, width: number, height: number }} Area
 *
 * @typedef {object} Screen
 * @property {() => Promise<string | undefined>} unavailable why the screen cannot be shown here
 * @property {() => { width: number, height: number }} size of the picture that is shown
 * @property {(area?: Area) => Promise<Picture>} capture
 * @property {(x: number, y: number) => Point} toDesktop from the picture's pixels
 * @property {(area: Area) => Area | undefined} toPicture undefined for what lies on another display
 *
 * @typedef {import("./guard.mjs").Target & { id: string, bounds: Area, focused: boolean, away?: boolean }} Window away: minimised, or on another virtual desktop
 *
 * @typedef {object} Input
 * @property {() => Promise<string | undefined>} unavailable why mouse and keyboard cannot be used here now
 * @property {(point: Point) => Promise<Window | undefined>} windowAt asked when the pointer is there
 * @property {() => Promise<Window | undefined>} activeWindow
 * @property {() => Promise<string | undefined>} locked why what is open here is for nobody but the person now. Not all of it is in `unavailable`
 * @property {() => Promise<Window[]>} windows
 * @property {(id: string) => Promise<void>} focus
 * @property {(point: Point) => Promise<void>} move
 * @property {(button: "left" | "right" | "middle", down: boolean) => Promise<void>} button
 * @property {(axis: "vertical" | "horizontal", steps: number) => Promise<void>} wheel positive is up, or right
 * @property {(text: string) => Promise<void>} type
 * @property {(keys: string[]) => Promise<void>} keys
 * @property {() => Promise<void>} release every key and button this app holds down
 *
 * @typedef {{ readText: () => string | Promise<string>, writeText: (text: string) => void | Promise<void> }} Clipboard
 * @typedef {(request: { command: string, cwd?: unknown, timeoutMs: number, signal?: AbortSignal, onAsked?: (asked: boolean) => void }) => Promise<import("./commands.mjs").CommandResult>} RunCommand
 * @typedef {{ add: (what: string, detail?: string, folder?: string) => void }} Log
 * @typedef {Pick<import("./updates/linux.mjs").LinuxUpdates, "possible" | "installs" | "allowed" | "last" | "look" | "install" | "others"> & { openSettings?: () => unknown }} SystemUpdates
 */

/** @param {AbortSignal} signal its reason is what the assistant is told, where there is more to say than that it was stopped */
function unlessStopped(signal) {
  if (signal.aborted) throw new Error(typeof signal.reason === "string" ? signal.reason : "Stopped.");
}

/** @param {number} ms @param {AbortSignal} [signal] */
const pause = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve(undefined);
  }
  signal?.addEventListener("abort", done, { once: true });
});

/**
 * Whether a title has the words of a pattern, for one that is written as an expression ("report.*final", "mail|inbox").
 * It is never run as one: a few characters can keep an expression busy for hours, and the stop key with it.
 * @param {string} pattern @param {string} title both in small letters
 */
const hasTheWordsOf = (pattern, title) => pattern.replace(/\\[a-z]/g, " ").split("|").some((either) => {
  const words = either.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length > 0 && words.every((word) => title.includes(word));
});

/**
 * Emits `activity` when something begins or ends here, `changed` when stop or allow was pressed, `keys` before the
 * assistant presses some, with their names, and once it has, `restart` when the computer is to start anew now, and
 * `no-restart` when it does not after all, with why: "restartUpdates" or "restartOthers".
 */
export class Computer extends EventEmitter {
  /** @type {Set<string>} */ #sessions = new Set();
  /** @type {Map<AbortController, { command: string, asked: boolean }>} asked: Windows waits for the person to allow something */ #commands = new Map();
  /** Ends what is being done on the screen. */
  #screenWork = new AbortController();
  /** @type {Promise<unknown>} One thing at a time happens on the screen. */
  #turn = Promise.resolve();
  /** Ends the wait for the password. @type {AbortController | undefined} */ #installing;
  /** @type {{ at: number, timer: NodeJS.Timeout } | undefined} */ #restart;

  /**
   * @param {object} parts
   * @param {import("./settings.mjs").Settings} parts.settings
   * @param {Screen} parts.screen
   * @param {Input} parts.input
   * @param {Clipboard} parts.clipboard
   * @param {RunCommand} parts.runCommand
   * @param {SystemUpdates} parts.updates
   * @param {Log} parts.log
   * @param {() => { ownPids: ReadonlySet<number>, ownTitles: readonly string[] }} parts.own this app's own windows
   * @param {() => Promise<void>} [parts.makeRoom] called before every look at the screen: this app's window steps aside
   * @param {number} [parts.settleMs]
   */
  constructor({ settings, screen, input, clipboard, runCommand, updates, log, own, makeRoom = async () => undefined, settleMs = SETTLE_MS }) {
    super();
    this.settings = settings;
    this.screen = screen;
    this.input = input;
    this.clipboard = clipboard;
    this.runCommand = runCommand;
    this.updates = updates;
    this.log = log;
    this.own = own;
    this.makeRoom = makeRoom;
    this.settleMs = settleMs;
  }

  /** What is going on here now, for the bar on the screen and the stop key. */
  get activity() {
    const { last } = this.updates;
    return {
      onScreen: this.#sessions.size > 0, commands: [...this.#commands.values()].map(({ command }) => command), asked: [...this.#commands.values()].some(({ asked }) => asked),
      ...(last?.state === "running" ? { updating: last } : {}), ...(this.#restart ? { restartsAt: this.#restart.at } : {}),
    };
  }

  /** What the gateway is told it may ask for (protocol.ts). */
  get abilities() {
    const { screen, input, commands } = this.settings.values.abilities;
    return { screen, input, commands, updates: this.updateMode };
  }

  /**
   * What may be done about updates of the system.
   * @returns {"unsupported" | "off" | "look" | "ask" | "unasked"} look: this copy of the app cannot install them. ask: with the password
   */
  get updateMode() {
    const { updates, updatesUnasked } = this.settings.values.abilities;
    if (!this.updates.possible) return "unsupported";
    if (!updates) return "off";
    if (!this.updates.installs) return "look";
    return updatesUnasked && this.updates.allowed ? "unasked" : "ask";
  }

  /**
   * One request of the gateway.
   * @param {string} method @param {Record<string, unknown>} params @param {AbortSignal} signal
   * @returns {Promise<unknown>}
   */
  async handle(method, params, signal) {
    // How an installation went that somebody asked for is told all the same: it goes on to its end after a stop, too.
    if (method !== "session.stop" && method !== "updates.state") this.#unlessStopped();
    switch (method) {
      case "session.start": return this.#startSession(String(params["sessionId"]));
      case "session.stop": return this.#endSession(String(params["sessionId"]));
      case "computer.snapshot": return this.#onScreen(params, signal, async () => this.#snapshot(await this.screen.capture()));
      case "computer.windows": return this.#onScreen(params, signal, async () => ({ windows: await this.#windows() }));
      case "computer.action": return this.#onScreen(params, signal, (both) => this.#act(/** @type {any} */ (params["action"] ?? {}), both));
      case "command.run": return this.#command(params, signal);
      case "updates.check": return this.#lookForUpdates(signal);
      case "updates.install": return this.#installUpdates(String(params["plan"]), params["only"], signal);
      case "updates.open": return this.#openUpdates();
      case "updates.state": return { last: this.updates.last };
      case "computer.restart": return this.#startAnew(signal);
      default: throw new Error(`This version of the app does not know "${method}". It has to be updated on that computer.`);
    }
  }

  #unlessStopped() {
    if (this.settings.values.stopped) throw new Error("The person at this computer pressed stop. Nothing is done here until they allow the assistant again in the app. Tell them so.");
  }

  /** The person here ends everything, and nothing begins again before allow(). */
  stop() {
    this.log.add("stopped");
    this.settings.update({ stopped: true, stoppedAt: Date.now() });
    this.endAll();
    this.emit("changed");
  }

  allow() {
    this.log.add("allowed");
    this.settings.update({ stopped: false });
    this.emit("changed");
  }

  /** What is allowed here has changed: what no longer is ends now. */
  abilitiesChanged() {
    const { abilities } = this.settings.values;
    if (!abilities.screen) this.#endScreen();
    else if (!abilities.input) this.#interruptScreen();
    if (!abilities.commands) for (const controller of this.#commands.keys()) controller.abort();
    if (!abilities.updates) this.#endUpdates();
    this.emit("activity");
  }

  /** Everything the gateway began here ends: stop was pressed, or the connection is gone. Except for updates that are
   *  being installed: cut off half-way, they would leave the system damaged. */
  endAll() {
    this.#endScreen();
    for (const controller of this.#commands.keys()) controller.abort();
    this.#endUpdates();
    this.emit("activity");
  }

  /** What has not begun yet of an installation, and of a restart. */
  #endUpdates() {
    this.#installing?.abort();
    if (!this.#restart) return;
    clearTimeout(this.#restart.timer);
    this.#restart = undefined;
    this.log.add("restart-stopped");
  }

  /** The screen is locked now, or dark, which is not always to be told apart: what is under way ends, and the session stays. */
  screenLocked() {
    this.#interruptScreen(LOCKED);
  }

  /** Another display is shown now: coordinates of the pictures so far mean nothing there. */
  displayChanged() {
    this.#endScreen();
    this.emit("activity");
  }

  /** Resolves when no command runs any more, at the latest after `ms`. @param {number} ms */
  async idle(ms) {
    const until = Date.now() + ms;
    while (this.#commands.size > 0 && Date.now() < until) await pause(50);
  }

  #endScreen() {
    if (this.#sessions.size > 0) this.log.add("screen-ended");
    this.#sessions.clear();
    this.#interruptScreen();
  }

  /** @param {string} [reason] what the assistant is told, instead of that it was stopped */
  #interruptScreen(reason) {
    this.#screenWork.abort(reason);
    this.#screenWork = new AbortController();
    this.input.release().catch(() => { /* there is nothing to hold down any more */ });
  }

  // ── The screen ─────────────────────────────────────────────────────────────

  /** @param {string} sessionId */
  async #startSession(sessionId) {
    if (!this.settings.values.abilities.screen) throw new Error("The screen is switched off in the app on this computer. Only the person there can switch it on.");
    const reason = await this.screen.unavailable();
    if (reason) throw new Error(reason);
    if (this.#sessions.size === 0) this.log.add("screen-started");
    this.#sessions.add(sessionId);
    this.emit("activity");
    const { width, height } = this.screen.size();
    return { topology: { monitors: [{ id: 0, x: 0, y: 0, width, height, dpiScale: 1 }], primary: 0 } };
  }

  /** @param {string} sessionId */
  #endSession(sessionId) {
    if (this.#sessions.has(sessionId)) {
      if (this.#sessions.size === 1) this.#endScreen();
      else this.#sessions.delete(sessionId);
      this.emit("activity");
    }
    return {};
  }

  /**
   * @template T
   * @param {Record<string, unknown>} params @param {AbortSignal} signal @param {(signal: AbortSignal) => Promise<T>} work
   * @returns {Promise<T>}
   */
  #onScreen(params, signal, work) {
    const run = this.#turn.then(async () => {
      if (!this.#sessions.has(String(params["sessionId"]))) throw new Error("This session has ended on the computer. Start a new one.");
      const both = AbortSignal.any([signal, this.#screenWork.signal]);
      unlessStopped(both);
      await this.makeRoom();
      const result = await work(both);
      unlessStopped(both);
      return result;
    });
    this.#turn = run.catch(() => undefined);
    return run;
  }

  /** @param {Picture} picture */
  #snapshot({ dataUrl, png, width, height }) {
    return { dataUrl, width, height, timestamp: Date.now(), frameId: randomUUID(), screenshotHash: createHash("sha256").update(png).digest("hex").slice(0, 16) };
  }

  /** What is open or was copied before the screen was locked is not told then, nor changed. */
  async #unlessLocked() {
    const reason = await this.input.locked();
    if (reason) throw new Error(reason);
  }

  async #windows() {
    await this.#unlessLocked();
    const { ownPids } = this.own();
    const windows = (await this.input.windows()).filter((window) => window.title && !ownPids.has(window.pid));
    return windows.map((window) => {
      const bounds = window.away ? undefined : this.screen.toPicture(window.bounds);
      return {
        title: bounds ? window.title : `${window.title} (${window.away ? "minimized: focus it to see it" : "on a display that is not shown"})`,
        processName: window.process, bounds: bounds ?? { x: 0, y: 0, width: 0, height: 0 }, isFocused: window.focused,
      };
    });
  }

  /** @param {Record<string, any>} action @param {AbortSignal} signal */
  async #act(action, signal) {
    const began = Date.now();
    try {
      const output = await this.#perform(action, signal);
      if (action["type"] === "clipboard_read") return { success: true, output, durationMs: Date.now() - began };
      await pause(this.settleMs, signal);
      unlessStopped(signal);
      const area = action["type"] === "capture_region" ? { x: Number(action["x"]), y: Number(action["y"]), width: Number(action["width"]), height: Number(action["height"]) } : undefined;
      const picture = await this.screen.capture(area);
      return { success: true, output, durationMs: Date.now() - began, screenshotDataUrl: picture.dataUrl, screenshotWidth: picture.width, screenshotHeight: picture.height };
    } catch (error) {
      unlessStopped(signal);
      return { success: false, error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - began };
    }
  }

  /** @param {Record<string, any>} action @param {AbortSignal} signal @returns {Promise<string>} what was done, in words */
  async #perform(action, signal) {
    if (action["type"] === "capture_region") return "Captured the region.";
    if (!this.settings.values.abilities.input) throw new Error("Mouse and keyboard are switched off in the app on this computer: you can look, not operate it. Only the person there can switch them on.");
    const reason = await this.input.unavailable();
    if (reason) throw new Error(reason);

    switch (action["type"]) {
      case "click": {
        const button = action["button"] === "right" || action["button"] === "middle" ? action["button"] : "left";
        const point = this.#pointOf(action["x"], action["y"]);
        await this.#pointAt(point, button !== "left", signal);
        let clicks = 0;
        try {
          for (; clicks < (action["doubleClick"] ? 2 : 1); clicks += 1) {
            unlessStopped(signal);
            await this.input.button(button, true);
            await this.input.button(button, false);
          }
        } finally {
          if (clicks > 0) this.log.add("click", `${button}${clicks > 1 ? ", double" : ""} ${Math.round(Number(action["x"]))},${Math.round(Number(action["y"]))}`);
        }
        return `Clicked (${button}${action["doubleClick"] ? ", double" : ""}).`;
      }
      case "drag": {
        const from = this.#pointOf(action["startX"], action["startY"]);
        const to = this.#pointOf(action["endX"], action["endY"]);
        // Where it lands matters as much as where it begins.
        await this.#pointAt(to, true, signal);
        await this.#pointAt(from, false, signal);
        await this.input.button("left", true);
        try {
          const steps = 12;
          for (let n = 1; n <= steps && !signal.aborted; n += 1) {
            await this.input.move({ x: Math.round(from.x + ((to.x - from.x) * n) / steps), y: Math.round(from.y + ((to.y - from.y) * n) / steps) });
            await pause(15, signal);
          }
        } finally {
          await this.input.button("left", false);
        }
        this.log.add("drag");
        return "Dragged.";
      }
      case "scroll": {
        const direction = String(action["direction"]);
        const steps = Math.min(30, Math.max(1, Math.round(Number(action["amount"] ?? 3)) || 3));
        await this.#pointAt(this.#pointOf(action["x"], action["y"]), false, signal);
        for (let left = steps; left > 0; left -= SCROLLED_AT_ONCE) {
          unlessStopped(signal);
          const now = Math.min(left, SCROLLED_AT_ONCE);
          await this.input.wheel(direction === "left" || direction === "right" ? "horizontal" : "vertical", direction === "up" || direction === "right" ? now : -now);
        }
        this.log.add("scroll", direction);
        return `Scrolled ${direction}.`;
      }
      case "type": return this.#type(String(action["text"] ?? ""), action["pressEnter"] === true, signal);
      case "hotkey": {
        const keys = parseKeys(action["keys"]);
        await this.#withKeyboard(signal);
        await this.#press(keys, () => this.input.keys(keys));
        this.log.add("keys", keys.join("+"));
        return `Pressed ${keys.join("+")}.`;
      }
      case "focus_window": return this.#focus(String(action["titlePattern"] ?? ""), signal);
      case "clipboard_read":
        await this.#unlessLocked();
        this.log.add("clipboard-read");
        return (await this.clipboard.readText()).slice(0, 100_000);
      case "clipboard_write":
        await this.#unlessLocked();
        unlessStopped(signal);
        await this.clipboard.writeText(String(action["text"] ?? ""));
        this.log.add("clipboard-written");
        return "Written to the clipboard.";
      default: throw new Error(`This version of the app cannot do "${String(action["type"])}".`);
    }
  }

  /** @param {unknown} x @param {unknown} y */
  #pointOf(x, y) {
    const { width, height } = this.screen.size();
    const [px, py] = [Number(x), Number(y)];
    if (!(px >= 0 && py >= 0 && px < width && py < height)) throw new Error(`The point ${String(x)},${String(y)} lies outside of the picture, which is ${width}x${height}.`);
    return this.screen.toDesktop(px, py);
  }

  /** The last thing before anything is pressed: is that window the assistant's to operate, and has nobody
   *  said stop while it was looked at?
   *  @param {Window | undefined} target @param {{ keyboard: boolean, pastes?: boolean }} how @param {AbortSignal} signal */
  #allowed(target, how, signal) {
    if (!target && how.keyboard) throw new Error("No window has the keyboard. Bring one to the front with computer_focus_window, or click into it.");
    const reason = refusal(target, { ...this.own(), ...how });
    if (reason) throw new Error(reason);
    unlessStopped(signal);
  }

  /**
   * The window that has the keyboard, where something may be typed into it. A lock screen takes the keyboard for itself,
   * and the window manager goes on naming the window below it.
   * @param {AbortSignal} signal
   */
  async #withKeyboard(signal) {
    const [window] = await Promise.all([this.input.activeWindow(), this.#unlessLocked()]);
    this.#allowed(window, { keyboard: true }, signal);
    return window;
  }

  /** The pointer goes there, then the window it is over is looked at: nothing has been pressed yet.
   *  @param {Point} point @param {boolean} pastes @param {AbortSignal} signal */
  async #pointAt(point, pastes, signal) {
    unlessStopped(signal);
    await this.input.move(point);
    this.#allowed(await this.input.windowAt(point), { keyboard: false, pastes }, signal);
  }

  /** Every key goes this way: the stop key has to know (stopkey.mjs). @param {readonly string[]} keys none for a text @param {() => Promise<void>} press */
  async #press(keys, press) {
    this.emit("keys", keys);
    try {
      await press();
    } finally {
      this.emit("keys");
    }
  }

  /** @param {string} text @param {boolean} pressEnter @param {AbortSignal} signal */
  async #type(text, pressEnter, signal) {
    if (text.length > MAX_TEXT) throw new Error(`The text is too long to type (${text.length} characters, at most ${MAX_TEXT}).`);
    const first = await this.input.activeWindow();
    let typed = 0;
    // By characters, not by halves of one: an emoji is two units of a string.
    const characters = [...text.replace(/\r\n?/g, "\n")];
    const look = async () => {
      const now = await this.#withKeyboard(signal);
      if (now?.id !== first?.id) throw new Error(`Another window took the keyboard after ${typed} of ${characters.length} characters; the rest was not typed. Look at the screen first.`);
    };
    let entered = false;
    try {
      while (typed < characters.length) {
        await look();
        const piece = characters.slice(typed, typed + TYPED_AT_ONCE);
        await this.#press([], () => this.input.type(piece.join("")));
        typed += piece.length;
      }
      if (pressEnter) {
        await look();
        await this.#press(["enter"], () => this.input.keys(["enter"]));
        entered = true;
      }
    } finally {
      // Also what was typed before something ended it.
      if (typed > 0 || entered) this.log.add("typed", `${typed}${typed < characters.length ? ` / ${characters.length}` : ""}${entered ? " + enter" : ""}`);
    }
    return `Typed ${characters.length} characters${pressEnter ? " and pressed enter" : ""}.`;
  }

  /** @param {string} pattern @param {AbortSignal} signal */
  async #focus(pattern, signal) {
    if (!pattern.trim()) throw new Error("Name the window by a part of its title.");
    await this.#unlessLocked();
    const { ownPids } = this.own();
    const windows = (await this.input.windows()).filter((window) => window.title && !ownPids.has(window.pid));
    const wanted = pattern.toLowerCase();
    const window = windows.find(({ title, process }) => title.toLowerCase().includes(wanted) || process.toLowerCase() === wanted)
      ?? windows.find(({ title }) => hasTheWordsOf(wanted, title.toLowerCase()));
    if (!window) throw new Error(`No open window has "${pattern}" in its title.`);
    unlessStopped(signal);
    await this.input.focus(window.id);
    this.log.add("window", window.title);
    return `Brought "${window.title}" to the front.`;
  }

  // ── Commands ───────────────────────────────────────────────────────────────

  /** @param {Record<string, unknown>} params @param {AbortSignal} signal */
  async #command(params, signal) {
    if (!this.settings.values.abilities.commands) throw new Error("Commands are switched off in the app on this computer. Only the person there can switch them on.");
    const command = String(params["command"] ?? "").trim();
    if (!command) throw new Error("There is no command.");
    if (this.#commands.size >= MAX_COMMANDS_AT_ONCE) throw new Error("Other commands are still running on this computer. Wait for them first.");
    const asked = Number(params["timeoutMs"]);
    const timeoutMs = Math.min(MAX_COMMAND_MS, asked > 0 ? asked : 60_000);
    const controller = new AbortController();
    const running = { command, asked: false };
    this.#commands.set(controller, running);
    // Without one it runs at home. What is no folder's name is none, here and there.
    const cwd = typeof params["cwd"] === "string" ? params["cwd"].trim() : "";
    this.log.add("command", command, cwd || "~");
    this.emit("activity");
    try {
      const result = await this.runCommand({
        command, cwd, timeoutMs, signal: AbortSignal.any([signal, controller.signal]),
        onAsked: (asked) => { running.asked = asked; this.emit("activity"); },
      });
      const ended = result.timedOut ? "timeout" : `exit ${result.exitCode ?? "?"}`;
      this.log.add("command-ended", result.stderr?.endsWith(GOES_ON) ? `${ended}. ${GOES_ON}` : ended);
      return result;
    } catch (error) {
      this.log.add("command-ended", error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.#commands.delete(controller);
      this.emit("activity");
    }
  }

  // ── Updates of the system ──────────────────────────────────────────────────

  #updatesAllowed() {
    const mode = this.updateMode;
    if (mode === "unsupported") throw new Error("On this system the app cannot look for updates or install them yet. The person does that with the system's own program.");
    if (mode === "off") throw new Error("Updates are switched off in the app on this computer. Only the person there can switch them on.");
    return mode;
  }

  /** @param {AbortSignal} signal */
  async #lookForUpdates(signal) {
    this.#updatesAllowed();
    const { last } = this.updates;
    if (last?.state === "running") return { last };
    this.log.add("updates-looked");
    const found = await this.updates.look(signal);
    return { found, ...(last ? { last } : {}) };
  }

  /** @param {string} plan @param {unknown} only the programs of it that are wanted; missing: all @param {AbortSignal} signal */
  async #installUpdates(plan, only, signal) {
    const mode = this.#updatesAllowed();
    if (mode === "look") throw new Error("This copy of the app can only look for updates. The one that is installed from the .deb can install them, too. Until then the person does that with the system's own program.");
    // It becomes an argument of a program.
    if (!/^[0-9a-f]{64}$/.test(plan)) throw new Error("There is no such list of updates on that computer. Look for updates first.");
    if (this.updates.last?.state === "running") throw new Error("Updates are being installed there already.");
    if (this.#restart) throw new Error("That computer starts anew in a moment, so nothing is installed now. Look for updates once it is back.");
    if (this.#installing) throw new Error("The system there is asking the person already whether it may. They have to answer that first.");
    const installing = (this.#installing = new AbortController());
    this.log.add("updates-asked");
    try {
      const begun = await this.updates.install(plan, {
        unasked: mode === "unasked", signal: AbortSignal.any([signal, installing.signal]), ...(Array.isArray(only) ? { only: only.map(String) } : {}),
      });
      if (begun.started) this.log.add("updates-started", String(begun.total));
      else if ("password" in begun) this.log.add("updates-without-password");
      return begun;
    } catch (error) {
      this.log.add("updates-not-started", error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.#installing = undefined;
      this.emit("activity");
    }
  }

  /** The page of the system for updates of its own, where somebody here has them installed. */
  #openUpdates() {
    this.#updatesAllowed();
    if (!this.updates.openSettings) throw new Error("There is no such page on that computer.");
    this.updates.openSettings();
    return {};
  }

  /** @param {AbortSignal} signal */
  async #startAnew(signal) {
    this.#updatesAllowed();
    if (await this.updates.others()) throw new Error("Somebody else is signed in at that computer as well, and a restart would close what they have open. It can start anew once they have signed out there.");
    // That took a moment, in which somebody can have said no.
    this.#unlessStopped();
    this.#updatesAllowed();
    unlessStopped(signal);
    if (this.updates.last?.state === "running") throw new Error("Updates are being installed there. It can start anew once they are through.");
    if (this.#installing) throw new Error("The system there is asking the person whether updates may be installed. It can start anew once that is answered, and they are through.");
    if (!this.#restart) {
      this.log.add("restart-asked");
      const timer = setTimeout(() => void this.#restartNow(), RESTART_MS);
      this.#restart = { at: Date.now() + RESTART_MS, timer };
      this.emit("activity");
    }
    return { inSeconds: Math.round((this.#restart.at - Date.now()) / 1000) };
  }

  /** Its minute is over, in which somebody else can have signed in, or had updates installed. */
  async #restartNow() {
    const restart = this.#restart;
    // Nobody was there a minute ago, which holds where it cannot be found out any more.
    const others = await this.updates.others().catch(() => false);
    // Stopped while that was looked at.
    if (this.#restart !== restart) return;
    const against = this.updates.last?.state === "running" ? "restartUpdates" : others && "restartOthers";
    if (against) {
      this.#endUpdates();
      this.emit("no-restart", against);
      this.emit("activity");
      return;
    }
    this.#restart = undefined;
    this.log.add("restart");
    this.emit("restart");
  }
}
