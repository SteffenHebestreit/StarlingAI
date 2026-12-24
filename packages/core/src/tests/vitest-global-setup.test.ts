import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import setup, { TEST_RUNS_DIR } from "./vitest.global-setup.js";

const VARS = ["TMPDIR", "TEMP", "TMP"] as const;

describe("the temp folder of a test run", () => {
  const before = VARS.map((name) => [name, process.env[name]] as const);
  let base = "";

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "sai-global-setup-"));
    for (const name of VARS) process.env[name] = base;
  });
  afterEach(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("is where this run's own tests make theirs, and where vitest keeps its modules", () => {
    const own = dirname(base);
    expect(basename(own)).toMatch(/^run-\d+-/);
    expect(basename(dirname(own))).toBe(TEST_RUNS_DIR);
    // Fails after a vitest upgrade? Then find out where it writes transformed modules now: a killed
    // run left them in the temp folder itself, where nothing removed them.
    expect(existsSync(join(own, "vitest"))).toBe(true);
  });

  it("takes what the tests leave behind with it when the run ends", async () => {
    const project = { tmpDir: join(base, "chosen-by-vitest") };
    const teardown = setup(project);
    const own = tmpdir();
    expect(dirname(own)).toBe(join(base, TEST_RUNS_DIR));
    expect(dirname(project.tmpDir)).toBe(own);
    const left = mkdtempSync(join(tmpdir(), "sai-test-audit-"));
    writeFileSync(join(left, "audit.jsonl"), "{}\n");
    expect(left.startsWith(own)).toBe(true);

    await teardown();
    expect(existsSync(own)).toBe(false);
    expect(tmpdir()).toBe(base);
  });

  it("removes the rest at once and waits for the folder a process still works in", async () => {
    const teardown = setup({ tmpDir: "" });
    const own = tmpdir();
    const held = mkdtempSync(join(own, "sai-held-"));
    const other = mkdtempSync(join(own, "sai-other-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: held, stdio: "ignore" });
    await once(child, "spawn");

    const done = teardown();
    expect(existsSync(other)).toBe(false);
    child.kill();
    await done;
    expect(existsSync(own)).toBe(false);
  });

  it("removes a killed run after two days, and nothing else", async () => {
    const parent = join(base, TEST_RUNS_DIR);
    const aged = (name: string, days: number): void => {
      const dir = join(parent, name);
      mkdirSync(join(dir, "inner"), { recursive: true });
      const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      utimesSync(dir, then, then);
    };
    const ended = spawnSync(process.execPath, ["--version"]).pid;
    const idleWatch = `run-${process.pid}-idle`;
    aged(`run-${ended}-killed`, 3);
    aged("run-killed", 3);
    aged(`run-${ended}-recent`, 1);
    aged(idleWatch, 3);
    aged("notes", 30);

    const teardown = setup({ tmpDir: "" });
    const own = basename(tmpdir());
    const kept = ["notes", `run-${ended}-recent`, idleWatch];
    expect(readdirSync(parent).sort()).toEqual([...kept, own].sort());
    await teardown();
    expect(readdirSync(parent).sort()).toEqual(kept.sort());
  });
});
