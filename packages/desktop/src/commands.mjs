// @ts-check
/**
 * A command, run as the person who is signed in here: PowerShell on Windows, bash elsewhere. It has no
 * terminal and no input, so whatever would ask for a password fails instead of waiting for one.
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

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

/** Lists of folders an AppImage puts its own in front of: commands would run with this app's libraries. */
const FOLDERS = new Set(["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"]);

/** What Electron sets for itself, or a developer for it, is not the command's business. @param {NodeJS.ProcessEnv} env */
export function environment(env) {
  const mount = env["APPDIR"];
  return Object.fromEntries(Object.entries(env).flatMap(([name, value]) => {
    if (/^(ELECTRON_|NODE_OPTIONS$|CHROME_DESKTOP$|APPIMAGE$|APPDIR$|ARGV0$)/i.test(name)) return [];
    if (!mount || !value || !FOLDERS.has(name)) return [[name, value]];
    const others = value.split(":").filter((folder) => folder && folder !== mount && !folder.startsWith(`${mount}/`));
    return others.length > 0 ? [[name, others.join(":")]] : [];
  }));
}

/** By its full path: for a bare name, Windows looks into the folder a command runs in before its own.
 *  @param {string} path in System32 */
const windowsProgram = (path) => win32.join(process.env["SystemRoot"] || "C:\\Windows", "System32", path);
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

/** The command and everything it has started. @param {import("node:child_process").ChildProcess} child @param {NodeJS.Platform} platform */
function killTree(child, platform) {
  if (child.pid === undefined) return;
  if (platform === "win32") {
    spawn(windowsProgram("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** So long a folder has to answer. */
const FOLDER_MS = 10_000;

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
 * @param {{ command: string, cwd?: unknown, timeoutMs: number, signal?: AbortSignal, platform?: NodeJS.Platform, look?: typeof stat }} request
 * @returns {Promise<CommandResult>}
 */
export async function runCommand({ command, cwd, timeoutMs, signal, platform = process.platform, look = stat }) {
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
    const end = () => {
      killTree(child, platform);
      // A process that survives this, or one that left the group with our pipes open, does not hold the answer.
      giveUp = setTimeout(() => finish(null), 3_000);
    };
    const timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
    const onAbort = () => { stopped = true; end(); };
    signal?.addEventListener("abort", onAbort, { once: true });

    let done = false;
    /** @param {number | null} code */
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(giveUp);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      if (stopped) reject(new Error("Stopped."));
      else {
        resolve({
          ...(code !== null && !timedOut ? { exitCode: code } : {}),
          stdout: String(stdout), stderr: String(stderr), truncated: stdout.truncated || stderr.truncated, timedOut,
        });
      }
    };
    child.stdout.on("data", (chunk) => stdout.add(chunk));
    child.stderr.on("data", (chunk) => stderr.add(chunk));
    child.on("error", (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`${program} could not be started: ${error.message}`));
    });
    // The command itself has ended. What it left running in the background may hold the pipes: a moment
    // for the last of the output, then the answer.
    child.on("exit", (code) => { setTimeout(() => finish(code), 500); });
    child.on("close", (code) => finish(code));
  });
}
