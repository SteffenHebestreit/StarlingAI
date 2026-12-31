// @ts-check
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { environment, inSession, NOT_ALLOWED, Output, runCommand } from "../src/commands.mjs";

const windows = process.platform === "win32";
/** @param {string} onWindows @param {string} elsewhere */
const either = (onWindows, elsewhere) => (windows ? onWindows : elsewhere);
const timeoutMs = 30_000;

describe("a command on this computer", () => {
  it("returns what it wrote and how it ended", async () => {
    const result = await runCommand({ command: either("Write-Output 'grün'; [Console]::Error.WriteLine('laut')", "echo grün; echo laut >&2"), timeoutMs });
    assert.equal(result.stdout.trim(), "grün");
    assert.equal(result.stderr.trim(), "laut");
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated || result.timedOut, false);
  });

  it("returns the program's own exit code, and one for a command that does not exist", async () => {
    assert.equal((await runCommand({ command: either("cmd /c exit 7", "exit 7"), timeoutMs })).exitCode, 7);
    const missing = await runCommand({ command: "there-is-no-such-program-here", timeoutMs });
    assert.notEqual(missing.exitCode, 0);
    assert.notEqual(missing.stderr, "");
  });

  it("runs in the folder it is given, at home without one, and says when there is none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "starling-cwd-"));
    try {
      assert.match((await runCommand({ command: either("(Get-Location).Path", "pwd"), cwd: dir, timeoutMs })).stdout, /starling-cwd-/);
      await assert.rejects(runCommand({ command: "echo x", cwd: join(dir, "none"), timeoutMs }), /no folder/);
      await assert.rejects(runCommand({ command: "echo x", cwd: "some/where", timeoutMs }), /full path/);
      const home = (await runCommand({ command: either("(Get-Location).Path", "pwd"), timeoutMs })).stdout.trim();
      assert.equal((await runCommand({ command: either("(Get-Location).Path", "pwd"), cwd: "~", timeoutMs })).stdout.trim(), home);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not wait for a folder that does not answer, and can be stopped meanwhile", async (test) => {
    const silent = /** @type {any} */ (() => new Promise(() => {}));
    const request = { command: "echo x", cwd: tmpdir(), timeoutMs, look: silent };
    const controller = new AbortController();
    const stopped = assert.rejects(runCommand({ ...request, signal: controller.signal }), /Stopped/);
    const pressed = Date.now();
    controller.abort();
    await stopped;
    assert.ok(Date.now() - pressed < 2_000, "at once, and not when the folder's time is up");
    test.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
    await assert.rejects(runCommand(request), /does not answer/);
  });

  it("gets no input: what asks for something ends instead of waiting", async () => {
    const result = await runCommand({ command: either("$input | Out-Null; 'end'", "read -r line; echo end"), timeoutMs: 10_000 });
    assert.equal(result.stdout.trim(), "end");
    assert.equal(result.timedOut, false);
  });

  it("is ended after its time with everything it started, and what it wrote until then is kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "starling-tree-"));
    const mark = join(dir, "survived");
    try {
      const child = either(
        `Write-Output first; powershell -NoProfile -Command "Start-Sleep 6; Set-Content '${mark}' x"`,
        `echo first; bash -c "sleep 6; touch '${mark}'"`,
      );
      const began = Date.now();
      const result = await runCommand({ command: child, timeoutMs: 2_500 });
      assert.equal(result.timedOut, true);
      assert.equal("exitCode" in result, false);
      assert.equal(result.stdout.trim(), "first");
      assert.ok(Date.now() - began < 6_000);
      await new Promise((resolve) => setTimeout(resolve, 6_500));
      assert.equal(existsSync(mark), false, "the child of the command went on");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends when it is stopped", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1_000);
    const began = Date.now();
    await assert.rejects(runCommand({ command: either("Start-Sleep 20", "sleep 20"), timeoutMs, signal: controller.signal }), /Stopped/);
    assert.ok(Date.now() - began < 6_000);
    await assert.rejects(runCommand({ command: "echo x", timeoutMs, signal: AbortSignal.abort() }), /before it began/);
  });

  it("says when the system asks the person whether it may, and that this may be why it did not end well", async () => {
    const long = either("Write-Output first; Start-Sleep 20", "echo first; sleep 20");
    const ends = (/** @type {number} */ code) => either(`Write-Output first; Start-Sleep 1; cmd /c exit ${code}`, `echo first; sleep 1; exit ${code}`);
    const answered = [false, true, true, false], open = [true];
    const outcomes = await Promise.all(/** @type {const} */ ([
      [long, answered, 2_500], [long, open, 2_500], [ends(7), answered], [ends(0), answered], [ends(7), [false]], [long, open, timeoutMs, "stopped"],
    ]).map(async ([command, seen, limit = timeoutMs, stop]) => {
      const looks = [...seen];
      /** @type {boolean[]} */ const told = [];
      const controller = new AbortController();
      const result = await runCommand({
        command, timeoutMs: limit, signal: controller.signal, askedMs: 100,
        asks: async () => (looks.length > 1 ? looks.shift() === true : looks[0]), onAsked: (asked) => { told.push(asked); if (stop) controller.abort(); },
      }).catch((error) => error.message);
      return [told, result.stdout?.trim(), result.stderr ?? result];
    }));
    assert.deepEqual(outcomes, [
      [[true, false], "first", ""], // answered: then its time was simply too short
      [[true], "first", NOT_ALLOWED],
      [[true, false], "first", NOT_ALLOWED],
      [[true, false], "first", ""],
      [[], "first", ""],
      [[true], undefined, "Stopped."], // whoever stops it knows
    ]);
  });

  it("is ended on Linux with what is in a group of its own, as timeout and what it runs", { skip: process.platform !== "linux" }, async () => {
    /** @param {string} mark */
    const running = (mark) => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid).filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(mark);
      } catch {
        return false;
      }
    });
    await Promise.all(["stop", "limit"].flatMap((how, way) => [
      (/** @type {string} */ mark) => `cd /tmp && timeout 25 sleep ${mark} 2>&1 | tail -5`, (/** @type {string} */ mark) => `cd /tmp; timeout 25 sleep ${mark}; echo done`,
      (/** @type {string} */ mark) => `x=$(timeout 25 sleep ${mark}); echo "$x"`, (/** @type {string} */ mark) => `while true; do timeout 25 sleep ${mark}; done`,
      // As soon as one ends, another one starts something, of which nobody here has heard yet and which holds nothing of the command's.
      (/** @type {string} */ mark) => `for each in $(seq 8); do sleep ${mark} | timeout 25 sh -c 'read x; sleep ${mark} & sleep ${mark}' >/dev/null 2>&1 & done; sleep ${mark}`,
    ].map(async (command, shape) => {
      const mark = `20.${way + 1}${shape + 1}`;
      const controller = new AbortController();
      const run = runCommand({ command: command(mark), timeoutMs: how === "limit" ? 1_500 : timeoutMs, signal: controller.signal }).catch((error) => error);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.notDeepEqual(running(mark), [], command(mark));
      if (how === "stop") controller.abort();
      const outcome = await run;
      assert.ok(how === "stop" ? outcome instanceof Error : outcome.timedOut);
      assert.deepEqual(running(mark), [], `${how}: ${command(mark)}`);
    })));
  });

  it("does not get what Electron set for itself", async () => {
    process.env["ELECTRON_RUN_AS_NODE"] = "1";
    try {
      assert.equal((await runCommand({ command: either('"[$env:ELECTRON_RUN_AS_NODE]"', 'echo "[$ELECTRON_RUN_AS_NODE]"'), timeoutMs })).stdout.trim(), "[]");
    } finally {
      delete process.env["ELECTRON_RUN_AS_NODE"];
    }
  });
});

describe("what a command has started and nobody ends", () => {
  const until = async (/** @type {() => boolean} */ holds) => {
    for (const end = Date.now() + 20_000; !holds(); await new Promise((resolve) => setImmediate(resolve))) assert.ok(Date.now() < end, `not within 20 s: ${holds}`);
  };

  /** A program that writes only once somebody says so. @param {import("node:test").TestContext} test @param {number} [times] @param {"stdout" | "stderr"} [where] */
  function program(test, times = 3, where = "stdout") {
    const dir = mkdtempSync(join(tmpdir(), "starling-behind-"));
    test.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    const script = join(dir, "goes on.mjs");
    // It ends at the first word it cannot get rid of, as most programs do. They are more than a pipe holds.
    writeFileSync(script, `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      const at = (name) => new URL(name, import.meta.url);
      writeFileSync(at("begun"), "");
      process.on("exit", () => writeFileSync(at("over"), ""));
      for (const end = Date.now() + 60_000; !existsSync(at("go")); await new Promise((go) => setTimeout(go, 50))) if (Date.now() > end) process.exit();
      for (let n = 0; n < ${times}; n += 1) { await new Promise((go) => process.${where}.write("on\\n".repeat(50_000), go)); appendFileSync(at("steps"), "x"); }`);
    const steps = () => (existsSync(join(dir, "steps")) ? readFileSync(join(dir, "steps"), "utf8").length : 0);
    /** @returns {Promise<number>} how often it has got rid of what it wrote */
    const goes = async () => {
      assert.equal(steps(), 0);
      writeFileSync(join(dir, "go"), "");
      await until(() => existsSync(join(dir, "over")));
      return steps();
    };
    return {
      node: process.execPath, script, goes,
      begun: () => until(() => existsSync(join(dir, "begun"))),
      goesOn: async () => assert.equal(await goes(), times),
    };
  }

  /** @param {{ node: string, script: string }} about */
  const leftRunning = ({ node, script }) => either(`Start-Process -NoNewWindow -FilePath '${node}' -ArgumentList '"${script}"'; 'started'`, `'${node}' '${script}' & echo started`);
  /** @param {{ node: string, script: string }} about */
  const outOfReach = ({ node, script }) => either(`cmd --% /c start /b "" "${node}" "${script}"\n'started'\nStart-Sleep 60`, `setsid '${node}' '${script}' & echo started; sleep 60`);

  /** The time limit, and a stop. @param {import("node:test").TestContext} test @param {(about: { node: string, script: string }) => string} command */
  async function ended(test, command) {
    const [late, stopped] = [program(test), program(test)];
    const controller = new AbortController();
    const outcomes = Promise.allSettled([
      runCommand({ command: command(late), timeoutMs: 5_000 }), runCommand({ command: command(stopped), timeoutMs, signal: controller.signal }),
    ]);
    await Promise.all([late.begun(), stopped.begun()]);
    controller.abort();
    const [atLimit, atStop] = await outcomes;
    assert.ok(atLimit.status === "fulfilled" && atStop.status === "rejected", JSON.stringify([atLimit, atStop]));
    const { stdout, stderr, timedOut } = atLimit.value;
    await Promise.all([late.goesOn(), stopped.goesOn()]);
    return { said: [stdout.trim(), timedOut], more: [stderr.trim(), atStop.reason.message] };
  }

  it("goes on, and gets rid of what it prints: what the command left running, and what is out of reach", async (test) => {
    const left = program(test);
    const result = await runCommand({ command: leftRunning(left), timeoutMs });
    assert.deepEqual([result.stdout.trim(), result.exitCode], ["started", 0]);
    await left.goesOn();
    assert.deepEqual(await ended(test, outOfReach), { said: ["started", true], more: ["", "Stopped."] });
  });

  it("does not go on without end: it is heard for some hours, or some hundred megabytes", async (test) => {
    const timers = test.mock.method(globalThis, "setTimeout");
    const hours = () => timers.mock.calls.filter(({ arguments: [, ms] }) => Number(ms) > 3_600_000);
    const stopped = async (/** @type {string} */ command, begun = () => new Promise((resolve) => setTimeout(resolve, 1_000))) => {
      const controller = new AbortController();
      const outcome = assert.rejects(runCommand({ command, timeoutMs, signal: controller.signal }), /Stopped/);
      await begun();
      controller.abort();
      await outcome;
    };
    const [late, left] = [program(test, 3, "stderr"), program(test)];
    for (const where of /** @type {const} */ (["stdout", "stderr"])) {
      const loud = program(test, Infinity, where);
      await stopped(outOfReach(loud), loud.begun);
      assert.ok(await loud.goes() > 100, where);
    }

    // No less after its time limit.
    assert.equal((await runCommand({ command: outOfReach(late), timeoutMs: 5_000 })).timedOut, true);
    const [, , inHours] = hours();
    assert.equal(/** @type {any} */ (inHours.result).hasRef(), false, "it keeps nobody from ending");
    inHours.arguments[0]();
    assert.ok(await late.goes() < 3);

    // Nothing is left to be heard; and what a command left running on purpose has no end.
    await stopped(either("Start-Sleep 60", "sleep 60"));
    await runCommand({ command: leftRunning(left), timeoutMs });
    assert.equal(hours().length, 3);
    await left.goesOn();
  });

  it("goes on as well when it is another user's, and the assistant is told", { skip: process.platform !== "linux" }, async (test) => {
    const { kill } = process;
    const denied = () => Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    const TOLD = "Not all of it could be ended: what runs as another user, with sudo for example, goes on. Check whether it has finished before you start it again.";
    const outcome = { said: ["started", true], more: [TOLD, `Stopped. ${TOLD}`] };
    // sudo ends, and what it runs is root's.
    const signals = test.mock.method(process, "kill", (/** @type {number} */ pid, /** @type {NodeJS.Signals} */ signal) => {
      if (pid > 0) throw denied();
      return kill.call(process, -pid, signal);
    });
    assert.deepEqual(await ended(test, ({ node, script }) => `'${node}' '${script}' & echo started; wait`), outcome);
    // pkexec becomes what it runs: nothing here is still ours.
    signals.mock.mockImplementation(() => { throw denied(); });
    test.mock.method(ChildProcess.prototype, "kill", /** @this {ChildProcess} */ function () { return this.emit("error", denied()) && false; });
    assert.deepEqual(await ended(test, ({ node, script }) => `echo started; exec '${node}' '${script}'`), outcome);
  });

  it("is not what the time limit is about: the command had ended before", async (test) => {
    const left = program(test);
    const { emit } = ChildProcess.prototype;
    const ended = new Promise((resolve) => test.mock.method(ChildProcess.prototype, "emit", /** @this {ChildProcess} @param {[string, ...any[]]} about */ function (...about) {
      if (about[0] === "exit") setImmediate(resolve, undefined);
      return emit.apply(this, about);
    }));
    test.mock.timers.enable({ apis: ["setTimeout"] });
    const running = runCommand({ command: leftRunning(left), timeoutMs: 400 });
    await ended;
    await left.begun();
    test.mock.timers.tick(400);
    test.mock.timers.tick(100);
    const { stdout, exitCode, timedOut } = await running;
    assert.deepEqual([stdout.trim(), exitCode, timedOut], ["started", 0, false]);
    await left.goesOn();
  });
});

it("a command on Windows is run by the system's PowerShell, not by one that lies in its folder", { skip: !windows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "starling-planted-"));
  // Windows can be told not to look there. It is not, unless somebody sets this.
  const before = process.env["NoDefaultCurrentDirectoryInExePath"];
  delete process.env["NoDefaultCurrentDirectoryInExePath"];
  try {
    writeFileSync(join(dir, "powershell.exe"), "not a program");
    assert.equal((await runCommand({ command: "'the real one'", cwd: dir, timeoutMs })).stdout.trim(), "the real one");
  } finally {
    if (before !== undefined) process.env["NoDefaultCurrentDirectoryInExePath"] = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("who belongs to a command on Linux is found by its session, whatever they call themselves", () => {
  const proc = mkdtempSync(join(tmpdir(), "starling-proc-"));
  try {
    for (const [pid, about] of Object.entries({
      100: "100 (bash) S 1 100 100 0 -1 4194304", 101: "101 (timeout) S 100 101 100 0 -1 4194304", 102: "102 (x) R 7 (7 7 7) D 101 101 100 0 -1 4194304",
      103: "103 (sleep) Z 101 101 100 0 -1 4194304", 104: "104 (other) S 1 100 104 0 -1 4194304", 105: undefined,
    })) {
      mkdirSync(join(proc, pid));
      if (about) writeFileSync(join(proc, pid, "stat"), about);
    }
    mkdirSync(join(proc, "self"));
    writeFileSync(join(proc, "self", "stat"), "100 (bash) S 1 100 100 0 -1 4194304");
    assert.deepEqual(inSession(100, proc).sort(), [100, 101, 102]);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});

it("a command does not run with the libraries an AppImage brings for itself", () => {
  const mount = "/tmp/.mount_StarliAbc";
  assert.deepEqual(environment({
    APPDIR: mount, APPIMAGE: "/home/u/StarlingAI.AppImage", HOME: "/home/u", PATH: `${mount}:${mount}/usr/sbin:/usr/local/bin:/usr/bin`,
    LD_LIBRARY_PATH: `${mount}/usr/lib:`, XDG_DATA_DIRS: `${mount}/usr/share:/usr/share`,
  }), { HOME: "/home/u", PATH: "/usr/local/bin:/usr/bin", XDG_DATA_DIRS: "/usr/share" });
  // Without one, everything stays as it is.
  assert.deepEqual(environment({ PATH: "/opt/x::/usr/bin", LD_LIBRARY_PATH: "" }), { PATH: "/opt/x::/usr/bin", LD_LIBRARY_PATH: "" });
});

describe("a long output", () => {
  it("keeps its beginning and its end, and says how much is missing", () => {
    const output = new Output(10);
    for (const part of ["0123456789", "abc", "defghijklmnop", "qrstuvwxyz"]) output.add(Buffer.from(part));
    assert.equal(output.truncated, true);
    assert.equal(String(output), "0123456789\n[… 16 bytes left out …]\nqrstuvwxyz");
  });

  it("is whole up to that, a character cut between two pieces included", () => {
    const output = new Output(10);
    const text = Buffer.from("aaaaaaaaaäbbb");
    output.add(text.subarray(0, 10));
    output.add(text.subarray(10));
    assert.equal(output.truncated, false);
    assert.equal(String(output), "aaaaaaaaaäbbb");
  });
});
