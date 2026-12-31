// @ts-check
/**
 * Updates on Windows: the programs that winget can renew, and what Windows itself still has to install, which is only told
 * of: that is done in its own settings.
 *
 * The work is done by helpers/updates-windows.ps1. It renews the person's own programs as who they are, and those of the
 * whole computer with administrator rights, for which Windows asks them. What is started here only answers whether that has
 * begun: the rest goes on without this app, and how far it is stands in a file.
 *
 * What is said here when something cannot be done is read by the assistant, as in linux.mjs.
 */
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { POWERSHELL } from "../commands.mjs";
import { execute, Following } from "./following.mjs";

/**
 * @typedef {import("./following.mjs").Found} Found
 * @typedef {import("./following.mjs").Run} Run
 */

const LOOK_MS = 3 * 60_000;
/** Windows takes its question back after two minutes. Before and after it the helper looks what there is. */
const CONFIRM_MS = 10 * 60_000;

export class WindowsUpdates extends Following {
  /** @type {Run | undefined} */ #read;

  /**
   * @param {object} parts
   * @param {string} parts.script
   * @param {string} parts.kept the folder it writes to
   * @param {() => unknown} parts.openSettings opens the page of Windows for its own updates
   * @param {import("./following.mjs").Execute} [parts.execute]
   * @param {boolean} [parts.possible]
   * @param {number} [parts.followMs]
   */
  constructor({ script, kept, openSettings, execute: run = execute, possible = process.platform === "win32", followMs }) {
    super(followMs);
    this.script = script;
    this.kept = kept;
    this.openSettings = openSettings;
    this.execute = run;
    this.possible = possible;
  }

  get installs() {
    return true;
  }

  /** @returns {Run | undefined} */
  read() {
    try {
      this.#read = JSON.parse(readFileSync(join(this.kept, "updates.json"), "utf8"));
    } catch { /* It is being written just now: what was read before holds. */ }
    return this.#read;
  }

  /** The helper holds this file open for as long as it runs, and then nobody else can open it. */
  goesOn() {
    try {
      closeSync(openSync(join(this.kept, "updates.lock"), "r+"));
      return false;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT";
    }
  }

  /** @param {AbortSignal} [signal] @returns {Promise<Found>} */
  async look(signal) {
    const found = await this.#ask(["look"], "look for updates", { signal, timeoutMs: LOOK_MS });
    if (!found) throw new Error("That computer did not look for updates: its time was up, or it was stopped there.");
    return { unfinished: false, tooSmall: null, snapshot: null, ...found };
  }

  /**
   * Renew programs of the plan. Resolves when it has begun, or with why it has not. Without any that belong to the whole
   * computer, nobody is asked there.
   * @param {string} plan @param {import("./following.mjs").How} how
   * @returns {Promise<import("./following.mjs").Begun>}
   */
  async install(plan, { only, signal }) {
    const answer = await this.#ask(["install", this.kept, plan], "install updates", { given: only, signal, timeoutMs: CONFIRM_MS });
    if (!answer) return { started: false, password: "late" };
    switch (answer.error) {
      case undefined: break;
      case "changed": return { started: false, changed: true };
      case "closed": return { started: false, password: "closed" };
      case "running": throw new Error("Updates are being installed there already, or Windows still waits there for the answer to its question from before.");
      default: throw new Error(`The installation did not begin. The system there says:\n${answer.detail}`);
    }
    this.follow(true);
    return { started: true, total: Number(answer.total) || 0 };
  }

  /**
   * What the helper answers, in one line. @param {string[]} args @param {string} what
   * @param {{ given?: unknown, signal?: AbortSignal, timeoutMs: number }} how given: what it reads from its input
   * @returns {Promise<any>} undefined when its time was up, or it was stopped, before it had answered
   */
  async #ask(args, what, { given = null, signal, timeoutMs }) {
    const { code, stdout, stderr } = await this.execute(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.script, ...args],
      { signal, timeoutMs, given: JSON.stringify(given) });
    try {
      return JSON.parse(stdout);
    } catch {
      if (code === undefined) return undefined;
      throw new Error(`That computer could not ${what}: ${(stdout.trim() || stderr.trim()).split("\n")[0] || `exit code ${code}`}`);
    }
  }
}
