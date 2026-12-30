// @ts-check
/** Mouse, keyboard and windows on Windows, through a helper that stays open (helpers/input-windows.ps1). */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { POWERSHELL } from "../commands.mjs";
import { windowsKey } from "../keys.mjs";

/** @typedef {import("../computer.mjs").Input} Input @typedef {import("../computer.mjs").Window} Window */

const ANSWER_MS = 15_000;
/** The helper is compiled when it starts. */
const START_MS = 60_000;

/** @param {string} text */
const encode = (text) => Buffer.from(text, "utf8").toString("base64");
/** @param {string} text the helper puts a "=" before each, so that an empty one is not a missing one */
const decode = (text) => Buffer.from(text.slice(1), "base64").toString("utf8");

/** @param {string} line @returns {Window | undefined} */
export function readWindow(line) {
  const fields = line.trim().split(",");
  if (fields.length !== 11) return undefined;
  const [id, pid, process, className, title, x, y, width, height, focused, elevated] = fields;
  return {
    id, pid: Number(pid), process: decode(process), className: decode(className), title: decode(title),
    bounds: { x: Number(x), y: Number(y), width: Number(width), height: Number(height) }, focused: focused === "1", elevated: elevated === "1",
    // Where Windows puts a minimised window.
    away: Number(x) <= -30_000,
  };
}

/** @param {string} script */
const startHelper = (script) => spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true });

/** @implements {Input} */
export class WindowsInput {
  /** @type {import("node:child_process").ChildProcessWithoutNullStreams | null} */ #helper = null;
  /** @type {Promise<void> | null} */ #ready = null;
  /** @type {Map<string, { resolve: (answer: string) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }>} */ #waiting = new Map();
  #count = 0;
  /** How often everything was let go. */
  #released = 0;

  /** @param {string} script the helper's file @param {(script: string) => import("node:child_process").ChildProcessWithoutNullStreams} [start] */
  constructor(script, start = startHelper) {
    this.script = script;
    this.start = start;
  }

  async unavailable() {
    try {
      const desktop = decode(await this.#ask("desktop"));
      return desktop === "Default" ? undefined
        : "The computer is locked, or Windows shows a question that only a person may answer (a password, or the permission for an administrator). Tell the person; do not try again by yourself.";
    } catch (error) {
      return `Mouse and keyboard cannot be used on that computer: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  #start() {
    const helper = this.start(this.script);
    this.#helper = helper;
    let complaint = "";
    helper.stderr.on("data", (chunk) => { complaint = `${complaint}${String(chunk)}`.slice(0, 600); });
    helper.stdin.on("error", () => { /* it ended; its exit says so */ });
    const ended = () => {
      if (this.#helper !== helper) return;
      this.#helper = null;
      this.#ready = null;
      const error = new Error(`the input helper ended${complaint ? `: ${complaint.trim()}` : ""}`);
      for (const { reject, timer } of this.#waiting.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.#waiting.clear();
    };
    helper.on("error", ended);
    helper.on("exit", ended);
    createInterface({ input: helper.stdout }).on("line", (line) => {
      const [id, outcome, ...rest] = line.split(" ");
      const waiting = this.#waiting.get(id);
      if (!waiting) return;
      this.#waiting.delete(id);
      clearTimeout(waiting.timer);
      if (outcome === "ok") waiting.resolve(rest.join(" "));
      else waiting.reject(new Error(decode(rest[0] ?? "=")));
    });
    // Its first line, before any request.
    this.#ready = this.#expect("0", START_MS).then(() => undefined);
    this.#ready.catch(() => { /* told to whoever waits for it */ });
  }

  /** @param {string} id @param {number} timeoutMs @returns {Promise<string>} */
  #expect(id, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // It hangs: the next request gets a new one.
        reject(new Error("the input helper did not answer"));
        this.#waiting.delete(id);
        this.#helper?.kill();
      }, timeoutMs);
      this.#waiting.set(id, { resolve, reject, timer });
    });
  }

  /** @param {...(string | number)} words @returns {Promise<string>} */
  async #ask(...words) {
    if (!this.#helper) this.#start();
    await this.#ready;
    const helper = this.#helper;
    if (!helper) throw new Error("the input helper ended");
    const id = String(++this.#count);
    const answer = this.#expect(id, ANSWER_MS);
    helper.stdin.write(`${[id, ...words].join(" ")}\n`);
    return answer;
  }

  /** @param {import("../computer.mjs").Point} point */
  async windowAt({ x, y }) {
    return readWindow(await this.#ask("at", Math.round(x), Math.round(y)));
  }

  async activeWindow() {
    return readWindow(await this.#ask("active"));
  }

  /** It is a desktop of its own here (unavailable). */
  async lockScreen() {
    return false;
  }

  async windows() {
    return (await this.#ask("windows")).split(" ").flatMap((line) => readWindow(line) ?? []);
  }

  /** @param {string} id */
  async focus(id) {
    if (!/^\d+$/.test(id)) throw new Error("no such window");
    await this.#ask("focus", id);
  }

  /** @param {import("../computer.mjs").Point} point */
  async move({ x, y }) {
    await this.#ask("move", Math.round(x), Math.round(y));
  }

  /** @param {"left" | "right" | "middle"} button @param {boolean} down */
  async button(button, down) {
    await this.#ask("button", button, down ? "down" : "up");
  }

  /** @param {"vertical" | "horizontal"} axis @param {number} steps */
  async wheel(axis, steps) {
    await this.#ask("wheel", axis, steps);
  }

  /** @param {string} text */
  async type(text) {
    await this.#ask("text", encode(text));
  }

  /** @param {string[]} keys */
  async keys(keys) {
    const codes = keys.map(windowsKey);
    const released = this.#released;
    try {
      for (const code of codes) {
        // Without the ones before it, which were let go, it would be another key.
        if (this.#released !== released) break;
        await this.#ask("key", code, "down");
      }
    } finally {
      for (const code of codes.toReversed()) await this.#ask("key", code, "up");
    }
  }

  async release() {
    this.#released += 1;
    if (this.#helper) await this.#ask("release");
  }

  close() {
    this.#helper?.stdin.end();
  }
}
