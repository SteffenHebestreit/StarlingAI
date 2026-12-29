// @ts-check
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { environment, Output, runCommand } from "../src/commands.mjs";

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

  it("does not get what Electron set for itself", async () => {
    process.env["ELECTRON_RUN_AS_NODE"] = "1";
    try {
      assert.equal((await runCommand({ command: either('"[$env:ELECTRON_RUN_AS_NODE]"', 'echo "[$ELECTRON_RUN_AS_NODE]"'), timeoutMs })).stdout.trim(), "[]");
    } finally {
      delete process.env["ELECTRON_RUN_AS_NODE"];
    }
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
