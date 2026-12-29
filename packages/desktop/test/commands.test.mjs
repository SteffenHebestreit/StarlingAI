// @ts-check
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Output, runCommand } from "../src/commands.mjs";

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
