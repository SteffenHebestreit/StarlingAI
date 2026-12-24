// One temp folder per test run, removed when the run ends.
//
// Why this exists: vitest.setup.ts makes up to three folders per test file, and most tests that
// call mkdtemp(tmpdir()) leave theirs behind as well. Nothing ever removed them, and after five
// months a developer's temp folder held 1.4 million (found 2026-12-24): little data, but enough
// entries to make every listing of it crawl. os.tmpdir() reads these variables on each call and
// the workers inherit this process's environment, so everything lands below one folder.
//
// A run that was killed cannot clean up after itself; a later one removes what is two days old.
// The runs share a parent folder, so looking for old ones never lists the temp folder itself.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A temp folder on Linux is everybody's, and a parent one user made is closed to the next, so there
// it carries the user's id. Windows has a temp folder per user.
export const TEST_RUNS_DIR = typeof process.getuid === "function" ? `sai-tests-${process.getuid()}` : "sai-tests";
const RUN_PREFIX = "run-";
const KEEP_KILLED_RUNS_MS = 48 * 60 * 60 * 1000;
const TEMP_VARS = ["TMPDIR", "TEMP", "TMP"] as const;

function remove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // Something still holds a file open; a later run takes the folder.
  }
}

export default function setup(): () => void {
  const parent = join(tmpdir(), TEST_RUNS_DIR);
  mkdirSync(parent, { recursive: true });
  for (const name of readdirSync(parent)) {
    const dir = join(parent, name);
    const age = Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (name.startsWith(RUN_PREFIX) && age > KEEP_KILLED_RUNS_MS) remove(dir);
  }

  const own = mkdtempSync(join(parent, RUN_PREFIX));
  const before = TEMP_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of TEMP_VARS) process.env[name] = own;
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    remove(own);
  };
}
