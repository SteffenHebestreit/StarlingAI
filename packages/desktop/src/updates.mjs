// @ts-check
/**
 * Updates of the system this computer runs, on Ubuntu and Debian: what there is to install, and its installation.
 *
 * What needs root is done by the programs in helpers/updates. polkit asks the person for the password before one of them
 * begins, and it knows them only where the .deb puts them. The installation is a service of its own that outlives this app,
 * so all there is to do here is to start it and to read how far it is.
 *
 * What it says when it cannot is read by the assistant, so it is in English and says what to do instead.
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { environment } from "./commands.mjs";

/**
 * The shapes are those of packages/core/src/agent/linked-computers/protocol.ts.
 * @typedef {{ name: string, from?: string, to: string, security: boolean }} Package
 * @typedef {{ needed: boolean, for: string[] }} Restart for: the packages that ask for it
 * @typedef {object} Found
 * @property {string} plan names exactly this list
 * @property {Package[]} packages
 * @property {string[]} keptBack
 * @property {boolean} unfinished an installation was cut off before
 * @property {number} downloadBytes
 * @property {{ path: string, neededBytes: number, freeBytes: number } | null} tooSmall
 * @property {Restart} restart
 * @property {string | null} snapshot
 * @property {string} [listsAt]
 * @property {string} [problem] some of the lists could not be fetched
 * @typedef {object} Run the installation that goes on, or the one before
 * @property {"running" | "done" | "failed" | "interrupted"} state
 * @property {string} plan
 * @property {string} startedAt
 * @property {string} [endedAt]
 * @property {number} total
 * @property {number} [percent]
 * @property {"download" | "install"} [step]
 * @property {string} [package]
 * @property {Package[]} [packages]
 * @property {string[]} [failed]
 * @property {string} [error]
 * @property {string} [detail]
 * @property {Restart} [restart]
 *
 * @typedef {{ code: number | undefined, stdout: string, stderr: string }} Ended code: undefined when its time was up, or it was stopped
 * @typedef {(program: string, args: string[], options: { signal?: AbortSignal, timeoutMs: number }) => Promise<Ended>} Execute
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
const FOLLOW_MS = 2_000;

/** pkexec's own exit codes: the dialog was closed; not allowed, or there was nobody to ask. */
const CLOSED = 126;
const NOT_ALLOWED = 127;

/** @type {Execute} */
const execute = (program, args, { signal, timeoutMs }) => new Promise((resolve) => {
  execFile(program, args, { signal, timeout: timeoutMs, maxBuffer: 20_000_000, env: environment(process.env) }, (error, stdout, stderr) => {
    const { code, killed } = /** @type {{ code?: unknown, killed?: boolean }} */ (error ?? { code: 0 });
    if (killed || signal?.aborted) resolve({ code: undefined, stdout, stderr });
    // Not even begun: the program is not there, for example.
    else resolve(typeof code === "number" ? { code, stdout, stderr } : { code: -1, stdout, stderr: `${program}: ${code}` });
  });
});

/** @param {number} bytes */
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`);

/** Emits `progress` when the installation gets on, and `ended` with the Run once it is over. */
export class Updates extends EventEmitter {
  /** @type {NodeJS.Timeout | undefined} */ #following;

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
    own = PROGRAMS, programs = PROGRAMS, kept = KEPT, execute: run = execute, alive = isAlive, followMs = FOLLOW_MS,
    possible = process.platform === "linux" && existsSync("/usr/bin/apt-get") && existsSync(PYTHON),
  } = {}) {
    super();
    this.own = own;
    this.programs = programs;
    this.kept = kept;
    this.execute = run;
    this.alive = alive;
    this.followMs = followMs;
    /** Whether this system's updates are something the app knows. */
    this.possible = possible;
  }

  /** Whether they can be installed from here: not by the AppImage, whose programs polkit does not know. */
  get installs() {
    return existsSync(join(this.programs, "install"));
  }

  /** Whether somebody with administrator rights allowed it to who is signed in, without the password. */
  get allowed() {
    return existsSync(join(this.kept, "updates-allowed", String(process.getuid?.())));
  }

  /** The installation that goes on, or the one before. @returns {Run | undefined} */
  get last() {
    /** @type {Run & { pid?: number }} */
    let run;
    try {
      run = JSON.parse(readFileSync(join(this.kept, "updates.json"), "utf8"));
    } catch {
      return undefined;
    }
    const { pid: _, ...told } = run;
    return run.state === "running" && !this.alive(run) ? { ...told, state: "interrupted" } : told;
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
   * @param {string} plan @param {{ unasked: boolean, signal?: AbortSignal }} how unasked: without the password, where that was allowed
   * @returns {Promise<{ started: true, total: number } | { started: false, changed: true } | { started: false, password: "closed" | "refused" | "late" }>}
   */
  async install(plan, { unasked, signal }) {
    let ended = unasked ? await this.#asRoot("install-allowed", [plan], LOOK_MS, signal) : undefined;
    // Not allowed any more, or not by whoever works from afar: then the password decides.
    if (!ended || ended.code === NOT_ALLOWED || /"not_allowed"/.test(ended.stdout)) ended = await this.#asRoot("install", [plan], PASSWORD_MS, signal);
    // Stopped in the moment in which it had already begun.
    const { last } = this;
    const begun = ended.code === undefined && last?.state === "running" && last.plan === plan ? last : undefined;
    const password = begun ? undefined : ended.code === undefined ? "late" : ended.code === CLOSED ? "closed" : ended.code === NOT_ALLOWED ? "refused" : undefined;
    if (password) return { started: false, password };
    const answer = begun ?? this.#answer(ended, "install updates");
    if (answer.error === "changed") return { started: false, changed: true };
    this.follow();
    return { started: true, total: Number(answer.total) || 0 };
  }

  /** From now on without the password. The system asks for it once. @returns {Promise<"allowed" | "closed" | "refused">} closed: the person closed its dialog */
  async allow() {
    const { code } = await this.#asRoot("allow", [], PASSWORD_MS);
    return code === 0 ? "allowed" : code === CLOSED ? "closed" : "refused";
  }

  async disallow() {
    if (this.allowed) await this.#asRoot("disallow", [], LOOK_MS);
  }

  /** Tell of the installation that goes on, if one does, until it is over. */
  follow() {
    if (this.#following || this.last?.state !== "running") return;
    let told = "";
    this.#following = setInterval(() => {
      const run = this.last;
      if (run?.state === "running") {
        const now = `${run.step} ${run.percent}`;
        if (now !== told) this.emit("progress");
        told = now;
        return;
      }
      this.close();
      if (run) this.emit("ended", run);
    }, this.followMs);
  }

  /** Nobody is told any more. The installation goes on. */
  close() {
    clearInterval(this.#following);
    this.#following = undefined;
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
      case "busy": throw new Error("Another program is installing something there right now, the system's own updates for example. Nothing was started. Try again in a few minutes.");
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
