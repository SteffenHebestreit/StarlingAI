// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { startAgain } from "../src/again.mjs";
import { ownFile } from "../src/appimage.mjs";

const folder = mkdtempSync(join(tmpdir(), "sai-desktop-again-"));
after(() => rmSync(folder, { recursive: true, force: true }));
const mount = join(folder, ".mount_Starling");
const program = join(mount, "starlingai-desktop");
for (const each of [mount, join(folder, ".mount_Star"), join(folder, ".mount_Editor")]) mkdirSync(each);
writeFileSync(program, "");
const APPIMAGE = "/home/u/StarlingAI-1.0.AppImage";

describe("what starts this app", () => {
  it("is the AppImage's own file, not the program in it: that is somewhere else at the next start", () => {
    assert.equal(ownFile({ env: { APPIMAGE, APPDIR: mount }, program }), APPIMAGE);
  });

  it("is the program where there is no AppImage, or another program's, from whose terminal it was started", () => {
    for (const env of [{}, { APPIMAGE }, { APPDIR: mount }, { APPIMAGE, APPDIR: join(folder, ".mount_Editor") }, { APPIMAGE, APPDIR: join(folder, ".mount_Star") }, { APPIMAGE, APPDIR: join(folder, "gone") }]) {
      assert.equal(ownFile({ env, program }), program, JSON.stringify(env));
    }
  });
});

describe("starting once more", () => {
  function noted() {
    /** @type {any[]} */ const calls = [];
    const child = { unref: () => void calls.push("unref") };
    return { calls, app: { relaunch: (/** @type {any} */ how) => void calls.push(["relaunch", how]) }, start: /** @type {any} */ ((/** @type {any[]} */ ...given) => { calls.push(given); return child; }) };
  }

  it("is Electron's own on Windows", () => {
    const { calls, app, start } = noted();
    startAgain(app, ["--settings"], { start, platform: "win32" });
    assert.deepEqual(calls, [["relaunch", { args: ["--settings"] }]]);
  });

  it("is not on Linux, where everything after it could get no more rights", () => {
    const { calls, app, start } = noted();
    startAgain(app, ["--settings", "a b"], { start, platform: "linux", env: { APPIMAGE, APPDIR: mount }, program, pid: 4711 });
    const [[shell, [, , ...given], options], last] = calls;
    assert.equal(shell, "bash");
    assert.deepEqual(given, ["4711", APPIMAGE, "--settings", "a b"]);
    assert.deepEqual([options.detached, options.stdio, last], [true, "ignore", "unref"]);
  });

  it("goes without the folders of the AppImage that ends: somebody else could put something there then", () => {
    const { calls, app, start } = noted();
    const at = "/tmp/.mount_Starling";
    startAgain(app, [], { start, platform: "linux", env: { APPDIR: at, PATH: `${at}/usr/sbin:${at}2/bin:/usr/bin`, LD_LIBRARY_PATH: `${at}/usr/lib:`, HOME: "/home/u" }, program });
    assert.deepEqual(calls[0][2].env, { APPDIR: at, PATH: `${at}2/bin:/usr/bin`, HOME: "/home/u" });
  });

  it("comes when the one before is gone, with nothing of what that had open", { skip: process.platform !== "linux" }, async () => {
    const report = join(folder, "report");
    const next = join(folder, "the next one.sh");
    writeFileSync(next, `#!/bin/bash\nexec > '${report}.tmp'\necho "$@"\nls /proc/$$/fd\nkill -0 $BEFORE 2>/dev/null && grep State /proc/$BEFORE/status\nmv '${report}.tmp' '${report}'\n`, { mode: 0o755 });
    /** Electron marks few of its files as its own. @type {any} */
    const start = (/** @type {string} */ file, /** @type {string[]} */ args, /** @type {any} */ options) => spawn("bash", ["-c", 'exec 7</etc/hostname 45</etc/hostname 1023</tmp; exec "$0" "$@"', file, ...args], options);
    // Of the end of the one nobody ever takes note.
    const unnoticed = spawn("bash", ["-c", "sleep 0.5 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    const pid = await new Promise((resolve) => unnoticed.stdout.once("data", (line) => resolve(Number(line))));
    for (const [before, left] of /** @type {const} */ ([[pid, "State:\tZ (zombie)\n"], [Number(spawn("sleep", ["1"]).pid), ""]])) {
      const began = Date.now();
      startAgain({ relaunch: () => assert.fail("not on Linux") }, ["a b", "$HOME"], { start, platform: "linux", env: { ...process.env, BEFORE: String(before) }, program: next, pid: before });
      while (!existsSync(report) && Date.now() - began < 9_000) await new Promise((resolve) => setTimeout(resolve, 50));
      // 255 is the shell's own: the script it reads.
      assert.equal(readFileSync(report, "utf8"), `a b $HOME\n0\n1\n2\n255\n${left}`);
      rmSync(report);
    }
    unnoticed.kill();
  });
});
