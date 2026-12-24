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

  it("is where this run's own tests make theirs", () => {
    expect(basename(dirname(base))).toMatch(/^run-/);
    expect(basename(dirname(dirname(base)))).toBe(TEST_RUNS_DIR);
  });

  it("takes what the tests leave behind with it when the run ends", () => {
    const teardown = setup();
    const own = tmpdir();
    expect(dirname(own)).toBe(join(base, TEST_RUNS_DIR));
    const left = mkdtempSync(join(tmpdir(), "sai-test-audit-"));
    writeFileSync(join(left, "audit.jsonl"), "{}\n");
    expect(left.startsWith(own)).toBe(true);

    teardown();
    expect(existsSync(own)).toBe(false);
    expect(tmpdir()).toBe(base);
  });

  it("removes a killed run after two days, and nothing else", () => {
    const parent = join(base, TEST_RUNS_DIR);
    const aged = (name: string, days: number): void => {
      const dir = join(parent, name);
      mkdirSync(join(dir, "inner"), { recursive: true });
      const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      utimesSync(dir, then, then);
    };
    aged("run-killed", 3);
    aged("run-still-going", 1);
    aged("notes", 30);

    const teardown = setup();
    const own = basename(tmpdir());
    expect(readdirSync(parent).sort()).toEqual(["notes", "run-still-going", own].sort());
    teardown();
    expect(readdirSync(parent).sort()).toEqual(["notes", "run-still-going"]);
  });
});
