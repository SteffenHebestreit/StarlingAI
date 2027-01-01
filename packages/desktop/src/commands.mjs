// @ts-check
/**
 * A command, run as the person who is signed in here: PowerShell on Windows, bash elsewhere. It has no
 * terminal and no input, so whatever would ask for a password fails instead of waiting for one.
 */
import { execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { withoutMount } from "./appimage.mjs";

/** Of a longer output this much of its beginning and of its end is kept, for each of the two streams. */
export const KEPT_BYTES = 50_000;

/**
 * @typedef {{ exitCode?: number, stdout: string, stderr: string, truncated: boolean, timedOut: boolean }} CommandResult
 */

/** Keeps the beginning and the end of a stream. */
export class Output {
  /** @type {Buffer[]} */ #head = [];
  /** @type {Buffer[]} */ #tail = [];
  #headBytes = 0;
  #tailBytes = 0;
  #left = 0;

  /** @param {number} [kept] */
  constructor(kept = KEPT_BYTES) {
    this.kept = kept;
  }

  /** @param {Buffer} chunk */
  add(chunk) {
    const free = this.kept - this.#headBytes;
    if (free > 0) {
      this.#head.push(chunk.subarray(0, free));
      this.#headBytes += Math.min(free, chunk.length);
      chunk = chunk.subarray(free);
    }
    if (chunk.length === 0) return;
    this.#tail.push(chunk);
    this.#tailBytes += chunk.length;
    while (this.#tail.length > 1 && this.#tailBytes - this.#tail[0].length >= this.kept) {
      const dropped = /** @type {Buffer} */ (this.#tail.shift());
      this.#tailBytes -= dropped.length;
      this.#left += dropped.length;
    }
  }

  get truncated() {
    return this.#left > 0 || this.#tailBytes > this.kept;
  }

  toString() {
    const head = Buffer.concat(this.#head).toString("utf8");
    const tail = Buffer.concat(this.#tail);
    if (!this.truncated) return Buffer.concat([...this.#head, tail]).toString("utf8");
    const cut = tail.length - this.kept;
    const missing = this.#left + Math.max(0, cut);
    return `${head}\n[… ${missing} bytes left out …]\n${tail.subarray(Math.max(0, cut)).toString("utf8")}`;
  }
}

/** What Electron sets for itself, or a developer for it, is not the command's business. @param {NodeJS.ProcessEnv} env */
export const environment = (env) => Object.fromEntries(Object.entries(withoutMount(env))
  .filter(([name]) => !/^(ELECTRON_|NODE_OPTIONS$|CHROME_DESKTOP$|APPIMAGE$|APPDIR$|ARGV0$)/i.test(name)));

/** By its full path: for a bare name, Windows looks into the folder a command runs in before its own.
 *  @param {string} path in System32 */
export const windowsProgram = (path) => win32.join(process.env["SystemRoot"] || "C:\\Windows", "System32", path);
export const POWERSHELL = windowsProgram("WindowsPowerShell\\v1.0\\powershell.exe");

/** @param {string} command @param {NodeJS.Platform} platform @returns {[string, string[]]} */
export function shellFor(command, platform) {
  if (platform !== "win32") return ["bash", ["-c", command]];
  // The console speaks UTF-8, so programs that write to it do too. The exit code is the last program's
  // where that is what failed: PowerShell alone would turn every one of them into a 1.
  const script = [
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding; $ProgressPreference = 'SilentlyContinue'",
    command,
    "if ($?) { exit 0 } elseif ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }",
  ].join("\n");
  return [POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]];
}

/**
 * Everybody who belongs to a command on Linux. `timeout`, and what it runs, are in a group of their own, but still in
 * its session: that one a program leaves only on purpose.
 * @param {number} leader @param {string} [proc] @returns {number[]} those that still run
 */
export function inSession(leader, proc = "/proc") {
  return readdirSync(proc).filter((name) => /^\d+$/.test(name)).filter((pid) => {
    try {
      const about = readFileSync(join(proc, pid, "stat"), "utf8");
      // Counted from behind the program's name, which can hold spaces and brackets.
      const [state, , , session] = about.slice(about.lastIndexOf(")") + 2).split(" ");
      return state !== "Z" && Number(session) === leader;
    } catch {
      return false; // it has ended meanwhile
    }
  }).map(Number);
}

/** For the assistant, which would otherwise start it a second time. Behind what the command wrote, when its time was over. */
export const GOES_ON = "Not all of it could be ended: what runs as another user, with sudo for example, goes on. Check whether it has finished before you start it again.";

/** So often it is looked whether Windows asks the person something while a command runs. */
const ASKED_MS = 5_000;

/** Whether Windows asks the person here just now if a program may change the computer. What asks is a program of its own,
 *  which runs until it is answered. @returns {Promise<boolean>} */
const windowsAsks = () => new Promise((resolve) => {
  execFile(windowsProgram("tasklist.exe"), ["/FI", "IMAGENAME eq consent.exe", "/NH"], { windowsHide: true, timeout: ASKED_MS },
    (_, found) => resolve(found.includes("consent.exe")));
});

/**
 * For the assistant, too: what winget says then is a number, and it recommended a setting of this app that there is not.
 * With winget, that question stays in the taskbar while the person works in another window. One that lies in front is taken
 * back after two minutes. A yes to a command that has been ended does nothing.
 */
export const NOT_ALLOWED = "While it ran, Windows asked the person there whether a program may change the computer. If they said no, or nobody answered in time, "
  + "that is why it ended like this. The question does not always come to the front: then a shield blinks in the taskbar, and a click on it opens the question. "
  + "Tell them so and STOP: it can be started again once they are there to answer. No setting spares them that question.";

/**
 * Ends the command and everything it has started.
 * @param {import("node:child_process").ChildProcess} child @param {NodeJS.Platform} platform
 * @returns {Promise<boolean>} whether some of it goes on all the same, where that can be seen
 */
async function killTree(child, platform) {
  if (child.pid === undefined) return false;
  if (platform === "win32") {
    spawn(windowsProgram("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    return false;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
  if (platform !== "linux") return false;
  for (const until = Date.now() + ENDED_MS; Date.now() < until; await pause(50)) {
    const left = inSession(child.pid);
    // Until a look finds nobody: between one and its signals, somebody may have started another.
    if (left.length === 0) return false;
    for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has ended meanwhile, or is another user's.
      }
    }
  }
  return inSession(child.pid).length > 0;
}

/** What goes on after its time limit or a stop is heard for so long and so much. What never ends by itself, a log it follows for example, ends then. */
const HEARD_MS = 6 * 60 * 60_000;
const HEARD_BYTES = 200_000_000;

/**
 * Its output goes on being read: what still runs would end at a closed pipe, in the middle of an installation for example.
 * @param {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>} child
 */
function hearOut({ stdout, stderr }) {
  if (stdout.destroyed && stderr.destroyed) return; // nothing goes on
  let left = HEARD_BYTES;
  const close = () => { for (const stream of [stdout, stderr]) stream.destroy(); };
  setTimeout(close, HEARD_MS).unref();
  for (const stream of [stdout, stderr]) stream.on("data", (chunk) => { if ((left -= chunk.length) < 0) close(); });
}

/** So long a folder has to answer. */
const FOLDER_MS = 10_000;
/** So long what was started has to be gone, and then the answer is given all the same. */
const ENDED_MS = 2_500;
const GIVEN_UP_MS = 3_000;

/**
 * One on a server that is away keeps the system waiting for minutes: it is waited for here, where the stop
 * key goes on working, and not by the system's call.
 * @param {unknown} asked @param {AbortSignal} given up @param {typeof stat} look @returns {Promise<string>}
 */
async function folderOf(asked, given, look) {
  const folder = typeof asked === "string" && asked.trim() ? asked.trim() : homedir();
  const path = folder === "~" ? homedir() : /^~[\\/]/.test(folder) ? join(homedir(), folder.slice(2)) : folder;
  if (!isAbsolute(path)) throw new Error(`The working directory has to be a full path: ${folder}`);
  const there = await new Promise((resolve) => {
    const late = AbortSignal.any([given, AbortSignal.timeout(FOLDER_MS)]);
    late.addEventListener("abort", () => resolve(undefined), { once: true });
    if (late.aborted) resolve(undefined);
    look(path).then((found) => resolve(found.isDirectory()), () => resolve(false));
  });
  if (given.aborted) throw new Error("Stopped before it began.");
  if (there === undefined) throw new Error(`The folder ${path} does not answer. It may be on a computer that is off.`);
  if (!there) throw new Error(`There is no folder ${path} on this computer.`);
  return path;
}

/**
 * @param {{ command: string, cwd?: unknown, timeoutMs: number, signal?: AbortSignal, platform?: NodeJS.Platform, look?: typeof stat,
 *   onAsked?: (asked: boolean) => void, asks?: () => Promise<boolean>, askedMs?: number }} request
 *   onAsked: called when Windows begins to ask the person something, and when it no longer does
 * @returns {Promise<CommandResult>}
 */
export async function runCommand({
  command, cwd, timeoutMs, signal, platform = process.platform, look = stat, onAsked, asks = platform === "win32" ? windowsAsks : undefined, askedMs = ASKED_MS,
}) {
  const folder = await folderOf(cwd, signal ?? new AbortController().signal, look);
  const [program, args] = shellFor(command, platform);
  const stdout = new Output();
  const stderr = new Output();
  return new Promise((resolve, reject) => {
    // Its own process group (not on Windows, where that would open a console window): ended as a whole.
    const child = spawn(program, args, {
      cwd: folder, env: environment(process.env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: platform !== "win32",
    });
    let timedOut = false;
    let stopped = false;
    /** @type {NodeJS.Timeout | undefined} */
    let giveUp;
    let goesOn = Promise.resolve(false);
    const end = () => {
      goesOn = killTree(child, platform).catch((error) => {
        console.error("What a command has started could not be looked for:", error);
        return false;
      });
      // A process that survives this, or one that went out of reach with our pipes open, does not hold the answer.
      giveUp = setTimeout(() => finish(null), GIVEN_UP_MS);
    };
    const timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
    const onAbort = () => { stopped = true; end(); };
    signal?.addEventListener("abort", onAbort, { once: true });

    let done = false;
    let asked = false;
    let wasAsked = false;
    /** @type {NodeJS.Timeout | undefined} */
    let nextLook;
    const lookLater = () => {
      nextLook = asks && setTimeout(async () => {
        const now = await asks();
        if (done || stopped || timedOut) return;
        if (now !== asked) onAsked?.(asked = now);
        wasAsked ||= now;
        lookLater();
      }, askedMs);
    };
    lookLater();
    /** @param {number | null} code */
    const finish = async (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(giveUp);
      clearTimeout(nextLook);
      signal?.removeEventListener("abort", onAbort);
      // One that goes on after its answer can also run out of time, and that is not for a no.
      const notAllowed = !stopped && (timedOut ? asked : code !== 0 && wasAsked);
      const more = (await goesOn) ? GOES_ON : notAllowed ? NOT_ALLOWED : "";
      if (stopped || timedOut) hearOut(child);
      if (stopped) reject(new Error(`Stopped. ${more}`.trim()));
      else {
        resolve({
          ...(code !== null && !timedOut ? { exitCode: code } : {}),
          stdout: String(stdout), stderr: [String(stderr), more].filter(Boolean).join("\n"), truncated: stdout.truncated || stderr.truncated, timedOut,
        });
      }
    };
    child.stdout.on("data", (chunk) => stdout.add(chunk));
    child.stderr.on("data", (chunk) => stderr.add(chunk));
    child.on("error", (error) => {
      // One that has begun has a number. It says this when it may not be ended: with pkexec it has become root's.
      if (done || child.pid !== undefined) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(nextLook);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`${program} could not be started: ${error.message}`));
    });
    // The command itself has ended. What it left running in the background may hold the pipes: a moment
    // for the last of the output, then the answer. Its time limit does not concern what it left.
    child.on("exit", (code) => {
      clearTimeout(timer);
      setTimeout(() => finish(code), 500);
    });
    child.on("close", (code) => finish(code));
  });
}
