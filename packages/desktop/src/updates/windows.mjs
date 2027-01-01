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
import { setTimeout as sleep } from "node:timers/promises";
import { POWERSHELL, windowsProgram } from "../commands.mjs";
import { execute, Following } from "./following.mjs";

/**
 * @typedef {import("./following.mjs").Found} Found
 * @typedef {import("./following.mjs").Run} Run
 */

const LOOK_MS = 3 * 60_000;
/** Windows takes its question back after two minutes. Before and after it the helper looks what there is. */
const CONFIRM_MS = 10 * 60_000;
/** The gateway waits twice as long for an answer. */
const OTHERS_MS = 10_000;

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
    // Nothing there: it is being written just now, and what was read before holds.
    this.#read = this.#written() ?? this.#read;
    return this.#read;
  }

  /** @returns {Run | undefined} */
  #written() {
    try {
      return JSON.parse(readFileSync(join(this.kept, "updates.json"), "utf8"));
    } catch {
      return undefined;
    }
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

  /** Somebody else who is signed in has a desktop of their own, also while it is not the one in front. */
  async others() {
    const { stdout } = await this.execute(windowsProgram("tasklist.exe"), ["/FO", "CSV", "/NH"], { timeoutMs: OTHERS_MS });
    // "explorer.exe","7564","Console","1","182.344 K"
    const running = stdout.split("\n").map((line) => line.split('","'));
    const here = running.find(([, pid]) => pid === String(process.pid))?.[3];
    if (here === undefined) throw new Error("It could not be found out whether somebody else is signed in at that computer, whose programs a restart would close. It does not start anew. Try it once more.");
    return running.some(([name, , , session]) => name.toLowerCase() === '"explorer.exe' && session !== here);
  }

  /** @param {AbortSignal} [signal] @returns {Promise<Found>} */
  async look(signal) {
    const { answer: found } = await this.#ask(["look"], "look for updates", { signal, timeoutMs: LOOK_MS });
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
    const { answer, cut } = await this.#ask(["install", this.kept, plan], "install updates", { given: only, signal, timeoutMs: CONFIRM_MS });
    if (!answer) return { started: false, password: "late" };
    switch (answer.error) {
      case undefined: break;
      case "changed": return { started: false, changed: true };
      case "closed": return { started: false, password: "closed" };
      case "running": throw new Error("Updates are being installed there already, or Windows still waits there for the answer to its question from before.");
      default: throw new Error(`The installation did not begin. The system there says:\n${answer.detail}`);
    }
    if (cut) {
      // Ended in the moment of its answer: where it did not come to say go, what was written down before is there again.
      await sleep(this.followMs);
      if (!this.goesOn()) {
        this.#read = this.#written();
        if (this.#read?.startedAt !== answer.startedAt) return { started: false, password: "late" };
      }
    }
    this.follow(true);
    return { started: true, total: answer.total, startedAt: answer.startedAt };
  }

  /**
   * What the helper answers, in one line. @param {string[]} args @param {string} what
   * @param {{ given?: unknown, signal?: AbortSignal, timeoutMs: number }} how given: what it reads from its input
   * @returns {Promise<{ answer?: any, cut?: boolean }>} cut: its time was up, or it was stopped. It can have answered before
   */
  async #ask(args, what, { given = null, signal, timeoutMs }) {
    const { code, stdout, stderr } = await this.execute(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.script, ...args],
      { signal, timeoutMs, given: JSON.stringify(given) });
    const cut = code === undefined;
    try {
      return { answer: JSON.parse(stdout), cut };
    } catch {
      if (cut) return { cut };
      throw new Error(`That computer could not ${what}: ${(stdout.trim() || stderr.trim()).split("\n")[0] || `exit code ${code}`}`);
    }
  }
}
