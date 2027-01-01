// @ts-check
/**
 * What is the same about updates on every system (linux.mjs, windows.mjs): the installation is a process of its own that
 * outlives this app. It writes down how far it is, and here that is read.
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { environment } from "../commands.mjs";

/**
 * The shapes are those of packages/core/src/agent/linked-computers/protocol.ts.
 * @typedef {{ name: string, id?: string, from?: string, to: string, security?: boolean, forAll?: boolean }} Package
 * @typedef {{ needed: boolean, for: string[] }} Restart for: the packages that ask for it
 * @typedef {object} Found
 * @property {string} plan names exactly this list
 * @property {Package[]} packages
 * @property {string[]} keptBack
 * @property {boolean} unfinished an installation was cut off before
 * @property {number} [downloadBytes]
 * @property {{ path: string, neededBytes: number, freeBytes: number } | null} tooSmall
 * @property {Restart} restart
 * @property {string | null} snapshot
 * @property {string} [listsAt]
 * @property {string} [problem] some of the lists could not be fetched
 * @property {{ title: string, optional: boolean }[]} [ofWindows]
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
 * @property {string[]} [perhapsOpen] which of those can have failed because they were open
 * @property {string} [error]
 * @property {string} [detail]
 * @property {Restart} [restart]
 *
 * @typedef {{ unasked?: boolean, only?: string[], signal?: AbortSignal }} How unasked: without asking the person here, where they
 *   allowed that. only: the ids of what is to be installed of the plan, where one goes without the others
 * @typedef {{ started: true, total: number, startedAt: string } | { started: false, changed: true } | { started: false, password: "closed" | "refused" | "late" }} Begun
 *   startedAt: that of its Run. password: why the person here did not allow it
 *
 * @typedef {{ code: number | undefined, stdout: string, stderr: string }} Ended code: undefined when its time was up, or it was stopped.
 *   One that has become root cannot be ended from here. It goes on then, and nobody hears its answer
 * @typedef {(program: string, args: string[], options: { signal?: AbortSignal, timeoutMs: number, given?: string }) => Promise<Ended>} Execute
 *   given: what the program reads from its input
 */

const FOLLOW_MS = 2_000;

/** Never rejects. @type {Execute} */
export const execute = (program, args, { signal, timeoutMs, given = "" }) => new Promise((resolve) => {
  const child = execFile(program, args, { signal, timeout: timeoutMs, maxBuffer: 20_000_000, windowsHide: true, env: environment(process.env) }, (error, stdout, stderr) => {
    const { code, killed, syscall } = /** @type {{ code?: unknown, killed?: boolean, syscall?: string }} */ (error ?? { code: 0 });
    if (killed || signal?.aborted || syscall === "kill") resolve({ code: undefined, stdout, stderr });
    // Not even begun: the program is not there, for example.
    else resolve(typeof code === "number" ? { code, stdout, stderr } : { code: -1, stdout, stderr: `${program}: ${code}` });
  });
  child.stdin?.on("error", () => { /* it ended without reading it */ }).end(given);
});

/** Emits `progress` when the installation gets on, and `ended` with the Run once it is over. Nothing can be allowed for good here: see linux.mjs. */
export class Following extends EventEmitter {
  /** @type {NodeJS.Timeout | undefined} */ #following;

  /** @param {number} [followMs] */
  constructor(followMs = FOLLOW_MS) {
    super();
    this.followMs = followMs;
  }

  /** Whether the person here can allow updates for good, so that the system does not ask them each time. */
  get allows() {
    return false;
  }

  /** Whether they did. */
  get allowed() {
    return false;
  }

  /** @returns {Promise<"allowed" | "closed" | "refused">} closed: the person closed the dialog of the system */
  async allow() {
    return "refused";
  }

  /** @returns {Promise<boolean>} false: it could not be taken back */
  async disallow() {
    return true;
  }

  /** Whether a restart would end what somebody else has open, who is signed in as well. Ubuntu looks for itself, and asks for an administrator then. */
  async others() {
    return false;
  }

  /** What the installation wrote down last. @returns {(Run & { pid?: number }) | undefined} */
  read() {
    return undefined;
  }

  /** Whether the process of an installation is still there. @param {Run & { pid?: number }} run */
  goesOn(run) {
    return run.state === "running";
  }

  /** The installation that goes on, or the one before. @returns {Run | undefined} */
  get last() {
    let run = this.read();
    if (run?.state === "running" && !this.goesOn(run)) {
      // It can have ended since it was read: what it wrote down at its end is what counts.
      run = this.read();
      if (run?.state === "running") run = { ...run, state: "interrupted" };
    }
    if (!run) return undefined;
    const { pid: _, ...told } = run;
    return told;
  }

  /**
   * Tell of the installation that goes on, if one does, until it is over.
   * @param {boolean} [begun] it was begun just now. A short one can be over already, and its end is told all the same
   */
  follow(begun = false) {
    if (this.#following || !(begun || this.last?.state === "running")) return;
    let told = "";
    this.#following = setInterval(() => {
      const run = this.last;
      // Nothing to read: it is written anew in this very moment.
      if (!run) return;
      if (run.state === "running") {
        const now = `${run.step} ${run.percent}`;
        if (now !== told) this.emit("progress");
        told = now;
        return;
      }
      this.close();
      this.emit("ended", run);
    }, this.followMs);
  }

  /** Nobody is told any more. The installation goes on. */
  close() {
    clearInterval(this.#following);
    this.#following = undefined;
  }
}
