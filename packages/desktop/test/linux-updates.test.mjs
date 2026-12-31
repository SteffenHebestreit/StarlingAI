// @ts-check
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LinuxUpdates } from "../src/updates/linux.mjs";

const HELPERS = fileURLToPath(new URL("../helpers/updates/", import.meta.url));
const FOUND = { plan: "p1", packages: [{ name: "libc6", from: "2.39-1", to: "2.39-2", security: true }], keptBack: [] };

/** @type {string} */ let folder;
/** @type {{ program: string, args: string[] }[]} */ let ran;
/** What the programs answer, by their name. @type {Record<string, { code?: number, stdout?: string, stderr?: string }>} */ let answers;
/** @type {boolean} */ let alive;
/** @type {LinuxUpdates[]} */ let made;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sai-updates-"));
  mkdirSync(join(folder, "programs"));
  writeFileSync(join(folder, "programs", "install"), "");
  ran = []; made = []; alive = true;
  answers = { refresh: { code: 0, stdout: "{}" }, look: { code: 0, stdout: JSON.stringify(FOUND) }, install: { code: 0, stdout: '{"started": true, "total": 1}' } };
});
afterEach(() => {
  for (const each of made) each.close();
  rmSync(folder, { recursive: true, force: true });
});

/** @param {Partial<ConstructorParameters<typeof LinuxUpdates>[0]>} [parts] */
function updates(parts = {}) {
  const it = new LinuxUpdates({
    own: "/own", programs: join(folder, "programs"), kept: folder, possible: true, alive: () => alive, followMs: 5,
    execute: async (program, args) => {
      ran.push({ program, args });
      const name = program === "pkexec" ? String(args[1]).split(/[\\/]/).at(-1) : String(args[2]);
      const { code, stdout = "", stderr = "" } = answers[String(name)] ?? { code: 1 };
      return { code, stdout, stderr };
    },
    ...parts,
  });
  made.push(it);
  return it;
}
const tasks = () => ran.map(({ program, args }) => (program === "pkexec" ? String(args[1]).split(/[\\/]/).at(-1) : args[2]));
/** @param {Record<string, unknown>} run */
const write = (run) => writeFileSync(join(folder, "updates.json"), JSON.stringify({ plan: "p1", startedAt: "2026-01-01T00:00:00Z", total: 1, ...run }));
const allowed = () => { mkdirSync(join(folder, "updates-allowed"), { recursive: true }); writeFileSync(join(folder, "updates-allowed", String(process.getuid?.())), ""); };

describe("looking for updates", () => {
  it("fetches the lists first, as root, and looks through them as who is signed in", async () => {
    assert.deepEqual(await updates().look(), FOUND);
    assert.deepEqual(ran, [
      { program: "pkexec", args: ["--disable-internal-agent", join(folder, "programs", "refresh")] },
      { program: "/usr/bin/python3", args: ["-IB", join("/own", "updates.py"), "look"] },
    ]);
  });

  it("goes on with the lists there are when they could not be fetched, and says so", async () => {
    for (const [answer, problem] of /** @type {const} */ ([
      [{ code: 0, stdout: '{"problem": "E: no route to archive.example.org"}' }, /no route/],
      [{ code: 127, stderr: "Not authorized" }, /only who sits at that computer/],
      [{ code: undefined }, /its time was up/],
      [{ code: 1, stderr: "Traceback\nKeyError: 'PKEXEC_UID'" }, /could not fetch the lists: KeyError/],
    ])) {
      answers["refresh"] = answer;
      const found = await updates().look();
      assert.match(String(found.problem), problem);
      assert.equal(found.plan, "p1");
    }
  });

  it("does without root where the programs for that are not installed", async () => {
    rmSync(join(folder, "programs", "install"));
    assert.equal(updates().installs, false);
    await updates().look();
    assert.deepEqual(tasks(), ["look"]);
  });

  it("says what is wrong with the packages there", async () => {
    answers["look"] = { code: 0, stdout: '{"error": "broken", "detail": "E: Unmet dependencies."}' };
    await assert.rejects(updates().look(), /put in order first[^]*Unmet dependencies/);
  });
});

describe("installing them", () => {
  it("asks for the password, except where it is allowed without", async () => {
    assert.deepEqual(await updates().install("p1", { unasked: false }), { started: true, total: 1 });
    assert.deepEqual(ran.at(-1)?.args, ["--disable-internal-agent", join(folder, "programs", "install"), "p1"]);
    answers["install-allowed"] = answers["install"];
    await updates().install("p1", { unasked: true });
    assert.deepEqual(tasks(), ["install", "install-allowed"]);
  });

  it("asks for it after all when the system no longer allows it without", async () => {
    for (const answer of [{ code: 0, stdout: '{"error": "not_allowed"}' }, { code: 127, stderr: "Not authorized" }]) {
      ran = [];
      answers["install-allowed"] = answer;
      assert.equal((await updates().install("p1", { unasked: true })).started, true);
      assert.deepEqual(tasks(), ["install-allowed", "install"]);
    }
  });

  it("says that the list has changed, that there was no password, and why else nothing was begun", async () => {
    answers["install"] = { code: 0, stdout: '{"error": "changed"}' };
    assert.deepEqual(await updates().install("p1", { unasked: false }), { started: false, changed: true });
    for (const [code, password] of /** @type {const} */ ([[126, "closed"], [127, "refused"], [undefined, "late"]])) {
      answers["install"] = { code };
      assert.deepEqual(await updates().install("p1", { unasked: false }), { started: false, password });
    }
    for (const [answer, told] of /** @type {const} */ ([
      [{ code: -1, stderr: "pkexec: ENOENT" }, /could not install updates: pkexec: ENOENT/],
      [{ code: 0, stdout: '{"error": "running"}' }, /already/],
      [{ code: 0, stdout: '{"error": "busy"}' }, /Another program/],
      [{ code: 0, stdout: '{"error": "space", "path": "/usr", "neededBytes": 1500000000, "freeBytes": 20000000}' }, /1\.5 GB are needed for \/usr, 20 MB are free/],
    ])) {
      answers["install"] = answer;
      await assert.rejects(updates().install("p1", { unasked: false }), told);
    }
  });

  it("knows one that had begun when the answer was given up", async () => {
    answers["install"] = { code: undefined };
    write({ state: "running" });
    assert.deepEqual(await updates().install("p1", { unasked: false }), { started: true, total: 1 });
    write({ state: "running", plan: "another" });
    assert.deepEqual(await updates().install("p1", { unasked: false }), { started: false, password: "late" });
  });

  it("is followed to its end, and one whose program is gone was cut off", async () => {
    write({ state: "running", pid: 1, step: "install", percent: 10 });
    const it = updates();
    let steps = 0;
    it.on("progress", () => { steps += 1; write(steps < 3 ? { state: "running", step: "install", percent: 10 + steps } : { state: "done", failed: [] }); });
    const ended = new Promise((resolve) => it.on("ended", resolve));
    it.follow();
    it.follow();
    assert.equal(/** @type {any} */ (await ended).state, "done");
    assert.equal(steps, 3);
    write({ state: "running", pid: 1 });
    assert.equal(it.last?.state, "running");
    assert.equal(Object.hasOwn(it.last ?? {}, "pid"), false);
    alive = false;
    assert.equal(it.last?.state, "interrupted");
    writeFileSync(join(folder, "updates.json"), "{ cut");
    assert.equal(it.last, undefined);
  });
});

it("is allowed without the password once, by the password, and taken back without it", async () => {
  for (const [code, outcome] of /** @type {const} */ ([[0, "allowed"], [126, "closed"], [127, "refused"], [undefined, "refused"]])) {
    answers["allow"] = { code };
    assert.equal(await updates().allow(), outcome);
  }
  ran = [];
  await updates().disallow();
  assert.deepEqual(ran, [], "there is nothing to take back");
  allowed();
  assert.equal(updates().allowed, true);
  await updates().disallow();
  assert.deepEqual(tasks(), ["disallow"]);
});

describe("the programs that polkit knows", () => {
  const policy = readFileSync(join(HELPERS, "starlingai.desktop.updates.policy"), "utf8");

  it("each have one action, by the path the .deb gives them, and ask for the password where something is installed or allowed", () => {
    const actions = [...policy.matchAll(/<action id="starlingai\.desktop\.updates\.([a-z-]+)">([^]*?)<\/action>/g)];
    assert.deepEqual(actions.map(([, name]) => name).sort(), ["allow", "disallow", "install", "install-allowed", "refresh"]);
    for (const [, name, action] of actions) {
      assert.ok(existsSync(join(HELPERS, name)), name);
      assert.ok(action.includes(`<annotate key="org.freedesktop.policykit.exec.path">/opt/StarlingAI/resources/updates/${name}</annotate>`), name);
      const who = ["any", "inactive", "active"].map((each) => new RegExp(`<allow_${each}>(\\w+)<`).exec(action)?.[1]);
      assert.deepEqual(who, name === "install" || name === "allow" ? ["auth_admin", "auth_admin", "auth_admin"] : ["no", "no", "yes"], name);
      assert.equal(action.match(/xml:lang="de"/g)?.length, 2, `${name} is said in German, too`);
    }
  });

  it("each start their own task, and hand on nothing but the plan", () => {
    for (const name of ["allow", "disallow", "install", "install-allowed", "refresh"]) {
      const program = readFileSync(join(HELPERS, name), "utf8");
      assert.ok(program.startsWith("#!/usr/bin/python3 -IB\n"), name);
      assert.match(program, new RegExp(`\\nupdates\\.main\\("${name}"${name.startsWith("install") ? ", \\*sys\\.argv\\[1:2\\]" : ""}\\)\\n$`), name);
    }
  });
});

describe("what apt says", { skip: process.platform !== "linux" }, () => {
  /** Runs Python with apt's words in place of apt. @param {string} code @param {Record<string, string>} says */
  const python = (code, says = {}) => JSON.parse(execFileSync("python3", ["-IBc", `
import json, subprocess, sys
sys.path.insert(0, ${JSON.stringify(HELPERS)})
import updates
says = json.loads(sys.argv[1])
updates.call = lambda *command: subprocess.CompletedProcess(command, 0, next((said for start, said in says.items() if " ".join(command).startswith(start)), ""))
updates.os.listdir = lambda path: []
print(json.dumps(${code}))`, JSON.stringify(says)], { encoding: "utf8" }));

  it("becomes the list, with what is a security update and what is kept back", () => {
    const simulated = `Reading package lists...
The following upgrades have been deferred due to phasing:
  firefox
The following packages have been kept back:
  linux-generic nvidia-driver
  probe
The following packages will be upgraded:
  libblkid1 libc6
2 upgraded, 1 newly installed, 0 to remove and 4 not upgraded.
Inst probe-new (1 Ubuntu:24.04/noble-updates [all])
Inst libc6 [2.39-1] (2.39-2 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Conf libc6 (2.39-2 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Inst libblkid1:i386 [2.41-1] (2.41-2 Ubuntu:26.04/resolute-updates [i386]) [util-linux:amd64 on libblkid1:amd64] [util-linux:amd64 ]
`;
    const found = python("updates.plan()", { "apt-get -s": simulated, "dpkg-query": "ii \nii \nrc \n" });
    assert.deepEqual(found.packages, [
      { name: "probe-new", to: "1", security: false },
      { name: "libc6", from: "2.39-1", to: "2.39-2", security: true },
      { name: "libblkid1:i386", from: "2.41-1", to: "2.41-2", security: false },
    ]);
    assert.deepEqual(found.keptBack, ["firefox", "linux-generic", "nvidia-driver", "probe"]);
    assert.equal(found.unfinished, false);
    const again = python("updates.plan()", { "apt-get -s": simulated.split("\n").reverse().join("\n"), "dpkg-query": "" });
    assert.equal(again.plan, found.plan, "the order does not matter");
    const other = python("updates.plan()", { "apt-get -s": simulated.replace("(2.39-2", "(2.39-3"), "dpkg-query": "" });
    assert.notEqual(other.plan, found.plan);
    const cutOff = python("updates.plan()", { "apt-get -s": simulated, "dpkg-query": "ii \niF \n" });
    assert.deepEqual([cutOff.unfinished, cutOff.plan === found.plan], [true, false]);
  });

  it("holds the reason beside what is marked as an error", () => {
    const said = "Setting up probe (2) ...\nprobe: the device is not there\ndpkg: error processing package probe (--configure):\n installed probe package post-installation script subprocess returned error exit status 3\nProcessing triggers for man-db ...\nErrors were encountered while processing:\n probe\nE: Sub-process /usr/bin/dpkg returned an error code (1)\n";
    const told = python(`updates.complaints(${JSON.stringify(said)})`);
    assert.match(told, /the device is not there/);
    assert.match(told, /exit status 3/);
    assert.doesNotMatch(told, /man-db/);
    assert.equal(python('updates.complaints("one\\ntwo")'), "one\ntwo");
  });

  it("holds the sizes of what is to be downloaded", () => {
    const listed = "'http://archive.example.org/a_1.deb' a_1.deb 1000 SHA256:x\n'http://archive.example.org/b_1.deb' b_1.deb 234 SHA256:y\n";
    assert.equal(python("updates.download_bytes()", { "apt-get --print-uris": listed }), 1234);
  });
});
