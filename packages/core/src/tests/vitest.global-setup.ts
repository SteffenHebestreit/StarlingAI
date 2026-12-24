// One temp folder per test run, removed when the run ends.
//
// Why this exists: vitest.setup.ts makes up to three folders per test file, and most tests that
// call mkdtemp(tmpdir()) leave theirs behind as well. Nothing ever removed them, and after five
// months a developer's temp folder held 1.4 million (found 2026-12-24): little data, but enough
// entries to make every listing of it crawl. os.tmpdir() reads these variables on each call and
// the workers inherit this process's environment, so everything lands below one folder. Vitest
// picks the folder for its transformed modules (10 to 100 MB) before it calls this file, so that
// one is moved here.
//
// A run that was killed cannot clean up after itself; a later one removes what is two days old and
// belongs to no live process (a watch session may sit idle for longer than that).
// The runs share a parent folder, so looking for old ones never lists the temp folder itself.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// A temp folder on Linux is everybody's, and a parent one user made is closed to the next, so there
// it carries the user's id. Windows has a temp folder per user.
export const TEST_RUNS_DIR = typeof process.getuid === "function" ? `sai-tests-${process.getuid()}` : "sai-tests";
const KEEP_KILLED_RUNS_MS = 48 * 60 * 60 * 1000;
const TEMP_VARS = ["TMPDIR", "TEMP", "TMP"] as const;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // alive, but another user's
  }
}

// Entry by entry: rmSync gives up at the first folder some process still works in and leaves all
// it has not reached, and its maxRetries do not help there.
function remove(dir: string): boolean {
  try {
    for (const name of readdirSync(dir)) {
      try {
        rmSync(join(dir, name), { recursive: true, force: true });
      } catch {
        // In use; the others go all the same.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Something in it is in use, or another run was faster.
  }
  return !existsSync(dir);
}

export default function setup(project: { tmpDir: string }): () => Promise<void> {
  const parent = join(tmpdir(), TEST_RUNS_DIR);
  mkdirSync(parent, { recursive: true });
  for (const name of readdirSync(parent)) {
    const dir = join(parent, name);
    const age = Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    const pid = Number(/^run-(\d+)-/.exec(name)?.[1]);
    if (name.startsWith("run-") && age > KEEP_KILLED_RUNS_MS && !(pid && isRunning(pid))) remove(dir);
  }

  const own = mkdtempSync(join(parent, `run-${process.pid}-`));
  const before = TEMP_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of TEMP_VARS) process.env[name] = own;
  project.tmpDir = join(own, "vitest");
  return async () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    // What a process still holds after these 1.5 s stays, and a later run takes it.
    for (let wait = 100; !remove(own) && wait <= 800; wait *= 2) await sleep(wait);
  };
}
