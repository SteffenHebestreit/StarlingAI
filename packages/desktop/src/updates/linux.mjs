// @ts-check
/**
 * Updates of the system on Ubuntu and Debian: what there is to install, and its installation.
 *
 * What needs root is done by the programs in helpers/updates. polkit asks the person for the password before one of them
 * begins, and it knows them only where the .deb puts them. The installation is a service of its own that outlives this app,
 * so all there is to do here is to start it and to read how far it is.
 *
 * What it says when it cannot is read by the assistant, so it is in English and says what to do instead.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execute, Following } from "./following.mjs";

/**
 * @typedef {import("./following.mjs").Found} Found
 * @typedef {import("./following.mjs").Run} Run
 * @typedef {import("./following.mjs").Ended} Ended
 * @typedef {import("./following.mjs").Execute} Execute
 */

/** Where the .deb puts the programs (electron-builder.yml), and polkit knows them. */
const PROGRAMS = "/opt/StarlingAI/resources/updates";
/** What they write down. */
const KEPT = "/var/lib/starlingai-desktop";
const PYTHON = "/usr/bin/python3";

const LOOK_MS = 60_000;
/** Many sources, a slow line. */
const FETCH_MS = 3 * 60_000;
/** So long the password can be typed. */
const PASSWORD_MS = 10 * 60_000;

/** pkexec's own exit codes: the dialog was closed; not allowed, or there was nobody to ask. */
const CLOSED = 126;
const NOT_ALLOWED = 127;

/** @param {number} bytes */
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`);

export class LinuxUpdates extends Following {
  /**
   * @param {object} [parts]
   * @param {string} [parts.own] the programs this app brings along: those that need no root
   * @param {string} [parts.programs]
   * @param {string} [parts.kept]
   * @param {Execute} [parts.execute]
   * @param {boolean} [parts.possible]
   * @param {(run: Run & { pid?: number }) => boolean} [parts.alive]
   * @param {number} [parts.followMs]
   */
  constructor({
    own = PROGRAMS, programs = PROGRAMS, kept = KEPT, execute: run = execute, alive = isAlive, followMs,
    possible = process.platform === "linux" && existsSync("/usr/bin/apt-get") && existsSync(PYTHON),
  } = {}) {
    super(followMs);
    this.own = own;
    this.programs = programs;
    this.kept = kept;
    this.execute = run;
    this.alive = alive;
    /** Whether this system's updates are something the app knows. */
    this.possible = possible;
  }

  /** Whether they can be installed from here: not by the AppImage, whose programs polkit does not know. */
  get installs() {
    return existsSync(join(this.programs, "install"));
  }

  get allows() {
    return this.installs;
  }

  /** Whether somebody with administrator rights allowed it to who is signed in, without the password. */
  get allowed() {
    return existsSync(join(this.kept, "updates-allowed", String(process.getuid?.())));
  }

  /** @returns {(Run & { pid?: number }) | undefined} */
  read() {
    try {
      return JSON.parse(readFileSync(join(this.kept, "updates.json"), "utf8"));
    } catch {
      return undefined;
    }
  }

  /** @param {Run & { pid?: number }} run */
  goesOn(run) {
    return this.alive(run);
  }

  /** What there is to install now. The lists are fetched first, where that is allowed. @param {AbortSignal} [signal] @returns {Promise<Found>} */
  async look(signal) {
    const problem = this.installs ? await this.#fetch(signal) : undefined;
    const found = this.#answer(await this.execute(PYTHON, ["-IB", join(this.own, "updates.py"), "look"], { signal, timeoutMs: LOOK_MS }), "look for updates");
    return problem ? { ...found, problem } : found;
  }

  /** @param {AbortSignal} [signal] @returns {Promise<string | undefined>} what did not work: what is there already can be looked through all the same */
  async #fetch(signal) {
    const ended = await this.#asRoot("refresh", [], FETCH_MS, signal);
    if (ended.code === NOT_ALLOWED || ended.code === CLOSED) return "The lists were not fetched anew: only who sits at that computer may do that.";
    try {
      return this.#answer(ended, "fetch the lists").problem;
    } catch (error) {
      return /** @type {Error} */ (error).message;
    }
  }

  /**
   * Install the plan. Resolves when it has begun, with `changed` when there is something else to install by now, or with
   * why there was no `password`: the dialog was closed, the system refused what was typed or has none here, or it was too late.
   * @param {string} plan @param {import("./following.mjs").How} how
   * @returns {Promise<import("./following.mjs").Begun>}
   */
  async install(plan, { unasked, only, signal }) {
    if (only) throw new Error("On that computer the updates belong together: all of them are installed, or none.");
    const before = this.last?.startedAt;
    const itsRun = () => (this.last?.plan === plan && this.last.startedAt !== before ? this.last : undefined);
    let ended = unasked ? await this.#asRoot("install-allowed", [plan], LOOK_MS, signal) : undefined;
    // Not allowed any more, or not by whoever works from afar: then the password decides.
    if (!ended || ended.code === NOT_ALLOWED || /"not_allowed"/.test(ended.stdout)) ended = await this.#asRoot("install", [plan], PASSWORD_MS, signal);
    // Stopped after the password was typed it still comes to its end, where it looks whether anybody waits for it. It can have
    // begun the moment before.
    if (ended.code === undefined && !itsRun()) await sleep(this.followMs);
    const begun = ended.code === undefined ? itsRun() : undefined;
    const password = begun ? undefined : ended.code === undefined ? "late" : ended.code === CLOSED ? "closed" : ended.code === NOT_ALLOWED ? "refused" : undefined;
    if (password) return { started: false, password };
    const answer = begun ?? this.#answer(ended, "install updates");
    if (answer.error === "changed") return { started: false, changed: true };
    this.follow(true);
    return { started: true, total: answer.total, startedAt: answer.startedAt };
  }

  /** From now on without the password. The system asks for it once. @returns {Promise<"allowed" | "closed" | "refused">} */
  async allow() {
    const { code } = await this.#asRoot("allow", [], PASSWORD_MS);
    return code === 0 ? "allowed" : code === CLOSED ? "closed" : "refused";
  }

  async disallow() {
    if (this.allowed) await this.#asRoot("disallow", [], LOOK_MS);
    return !this.allowed;
  }

  /** @param {string} task @param {string[]} args @param {number} timeoutMs @param {AbortSignal} [signal] */
  #asRoot(task, args, timeoutMs, signal) {
    // Without a dialog of the desktop it would ask in the terminal the app was started from.
    return this.execute("pkexec", ["--disable-internal-agent", join(this.programs, task), ...args], { signal, timeoutMs });
  }

  /** @param {Ended} ended @param {string} what @returns {any} what the program answered. Throws why it did nothing, except that the plan has changed */
  #answer({ code, stdout, stderr }, what) {
    if (code === undefined) throw new Error(`That computer did not ${what}: its time was up, or it was stopped there.`);
    /** @type {any} */
    let answer;
    try {
      answer = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    } catch {
      throw new Error(`That computer could not ${what}: ${stderr.trim().split("\n").at(-1) || `exit code ${code}`}`);
    }
    switch (answer.error) {
      case "running": throw new Error("Updates are being installed there already.");
      case "busy": throw new Error("Another program is installing something there right now, the system's own updates for example. Until it is through, updates can neither be looked for there nor installed. Try again in a few minutes.");
      case "space": throw new Error(`There is too little room for it on that computer: ${size(answer.neededBytes)} are needed for ${answer.path}, ${size(answer.freeBytes)} are free. Nothing was installed.`);
      case "broken": throw new Error(`The packages on that computer have to be put in order first, which the person does there. It says:\n${answer.detail}`);
      case "not_started": throw new Error(`The installation did not begin. The system there says:\n${answer.detail}`);
      default: return answer;
    }
  }
}

/** @param {{ pid?: number }} run */
function isAlive({ pid }) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("updates.py");
  } catch {
    return false;
  }
}
