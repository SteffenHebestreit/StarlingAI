import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import setup, { TEST_RUNS_DIR } from "./vitest.global-setup.js";

const VARS = ["TMPDIR", "TEMP", "TMP"] as const;

// A test cannot make another account's folder: one that is named here says that it is.
const foreign = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const lstat = (path: string, options?: { throwIfNoEntry?: boolean }) => {
    const found = fs.lstatSync(path, options);
    return found && foreign.has(path) ? Object.assign(found, { uid: found.uid + 1 }) : found;
  };
  return { ...fs, lstatSync: lstat };
});

describe("the temp folder of a test run", () => {
  const before = VARS.map((name) => [name, process.env[name]] as const);
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
  let base = "";
  const aged = (name: string, days: number): string => {
    const dir = join(base, TEST_RUNS_DIR, name);
    mkdirSync(join(dir, "inner"), { recursive: true });
    const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    utimesSync(dir, then, then);
    return dir;
  };
  const withUserIds = (): void => { // Windows has none
    const { uid } = lstatSync(base);
    Object.defineProperty(process, "getuid", { value: () => uid, configurable: true });
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "sai-global-setup-"));
    for (const name of VARS) process.env[name] = base;
  });
  afterEach(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    foreign.clear();
    if (getuid) Object.defineProperty(process, "getuid", getuid);
    else delete process.getuid;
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

  // On a computer several people use, anybody could make the parent folder first and put such a link in it.
  it("leaves a link alone that is named like a killed run, and the folder behind it", async () => {
    const letters = join(base, "letters");
    mkdirSync(letters);
    writeFileSync(join(letters, "to-the-landlord.txt"), "Dear Ms Example\n");
    const killed = aged("run-killed", 3);
    const link = join(dirname(killed), "run-linked");
    symlinkSync(letters, link, "junction");
    const then = statSync(killed).mtime;
    utimesSync(letters, then, then);
    lutimesSync(link, then, then);

    await setup({ tmpDir: "" })();
    expect(readdirSync(letters)).toEqual(["to-the-landlord.txt"]);
    expect(readdirSync(dirname(killed))).toEqual(["run-linked"]);
  });

  it("removes no run of another account", async () => {
    withUserIds();
    aged("run-killed", 3);
    foreign.add(aged("run-killed-of-another", 3));

    await setup({ tmpDir: "" })();
    expect(readdirSync(join(base, TEST_RUNS_DIR))).toEqual(["run-killed-of-another"]);
  });

  it("stands beside a parent folder that another account made, says so and leaves that one as it is", async () => {
    withUserIds();
    const parent = dirname(aged("run-killed", 3));
    foreign.add(parent);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const teardown = setup({ tmpDir: "" });
    const own = tmpdir();
    expect(dirname(own)).toBe(base);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(`${parent} belongs to another account`)]]);
    warn.mockRestore();
    await teardown();
    expect(readdirSync(base)).toEqual([TEST_RUNS_DIR]);
    expect(readdirSync(parent)).toEqual(["run-killed"]);
  });

  it.skipIf(process.platform === "win32")("closes the parent folder to other accounts (Windows has a temp folder per user)", async () => {
    await setup({ tmpDir: "" })();
    expect(statSync(join(base, TEST_RUNS_DIR)).mode & 0o777).toBe(0o700);
  });
});
