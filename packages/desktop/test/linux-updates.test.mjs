// @ts-check
import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { execute } from "../src/updates/following.mjs";
import { LinuxUpdates } from "../src/updates/linux.mjs";

const HELPERS = fileURLToPath(new URL("../helpers/updates/", import.meta.url));
const BEGAN = "2026-01-01T00:10:00Z";
const FOUND = { plan: "p1", packages: [{ name: "libc6", from: "2.39-1", to: "2.39-2", security: true }], keptBack: [] };

/** @type {string} */ let folder;
/** @type {{ program: string, args: string[] }[]} */ let ran;
/** What the programs answer, by their name, and what they do before. @type {Record<string, { code?: number, stdout?: string, stderr?: string, first?: () => void }>} */ let answers;
/** @type {boolean} */ let alive;
/** @type {LinuxUpdates[]} */ let made;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sai-updates-"));
  mkdirSync(join(folder, "programs"));
  writeFileSync(join(folder, "programs", "install"), "");
  ran = []; made = []; alive = true;
  answers = { refresh: { code: 0, stdout: "{}" }, look: { code: 0, stdout: JSON.stringify(FOUND) }, install: { code: 0, stdout: `{"started": true, "total": 1, "startedAt": "${BEGAN}"}` } };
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
      const { code, stdout = "", stderr = "", first } = answers[String(name)] ?? { code: 1 };
      first?.();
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
const right = () => join(folder, "updates-allowed", String(process.getuid?.()));
const allowed = () => { mkdirSync(join(folder, "updates-allowed"), { recursive: true }); writeFileSync(right(), ""); };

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

  it("says what is wrong with the packages there, and that another program is at them", async () => {
    answers["look"] = { code: 0, stdout: '{"error": "broken", "detail": "E: Unmet dependencies."}' };
    await assert.rejects(updates().look(), /put in order first[^]*Unmet dependencies/);
    answers["look"] = { code: 0, stdout: '{"error": "busy"}' };
    await assert.rejects(updates().look(), /Another program is installing something.*Try again in a few minutes/);
  });
});

describe("installing them", () => {
  it("asks for the password, except where it is allowed without", async () => {
    assert.deepEqual(await updates().install("p1", { unasked: false }), { started: true, total: 1, startedAt: BEGAN });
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

  // As root it goes on when the app gives it up, and looks then whether anybody still waits.
  it("that was given up has begun only where a new run says so, a moment later as well", async () => {
    const before = "2026-01-01T00:00:00Z";
    for (const [first, started] of /** @type {const} */ ([
      [() => {}, false],
      [() => write({ state: "running", startedAt: BEGAN }), true],
      [() => void setTimeout(write, 1, { state: "running", startedAt: BEGAN }), true],
      [() => write({ state: "failed", startedAt: BEGAN, failed: [] }), true],
      [() => write({ state: "running", startedAt: BEGAN, plan: "another" }), false],
    ])) {
      for (const [task, unasked] of /** @type {const} */ ([["install", false], ["install-allowed", true]])) {
        write({ state: "failed", startedAt: before });
        ran = [];
        answers[task] = { code: undefined, first };
        const it = updates({ followMs: 50 });
        assert.deepEqual(await it.install("p1", { unasked }), started ? { started, total: 1, startedAt: BEGAN } : { started, password: "late" }, String(first));
        assert.deepEqual(tasks(), [task], "and nobody is asked for a password after a stop");
        it.close();
      }
    }
  });

  it("cannot be ended once it is root, which is not told as something that went wrong", async (test) => {
    test.mock.method(ChildProcess.prototype, "kill", /** @this {ChildProcess} */ function kill() {
      this.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
      return false;
    });
    const goesOn = ["-e", "setTimeout(() => {}, 1000)"];
    assert.equal((await execute(process.execPath, goesOn, { timeoutMs: 50 })).code, undefined);
    assert.equal((await execute(process.execPath, goesOn, { timeoutMs: 60_000, signal: AbortSignal.timeout(50) })).code, undefined);
    assert.deepEqual(await execute("/there/is/none", [], { timeoutMs: 60_000 }), { code: -1, stdout: "", stderr: "/there/is/none: ENOENT" });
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
  assert.equal(await updates().disallow(), true);
  assert.deepEqual(ran, [], "there is nothing to take back");
  allowed();
  assert.equal(updates().allowed, true);
  // The system can refuse that as well, and then it is still allowed.
  answers["disallow"] = { code: 127 };
  assert.equal(await updates().disallow(), false);
  answers["disallow"] = { code: 0, stdout: "{}", first: () => rmSync(right()) };
  assert.equal(await updates().disallow(), true);
  assert.deepEqual(tasks(), ["disallow", "disallow"]);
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
      // Taking back what was allowed is for every session: allowing it is as well, with the password.
      assert.deepEqual(who, name === "install" || name === "allow" ? ["auth_admin", "auth_admin", "auth_admin"] : name === "disallow" ? ["yes", "yes", "yes"] : ["no", "no", "yes"], name);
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
  /**
   * Runs the helper's own Python, with everything it keeps in the folder of the test.
   * @param {string} code its value is what comes back
   * @param {Record<string, string | { stdout?: string, stderr?: string, returncode?: number }>} [says] apt's words in place of apt, by how the command begins
   * @param {string} [before] what is defined for it
   */
  const python = (code, says, before = "") => JSON.parse(execFileSync("python3", ["-IBc", `
import json, os, subprocess, sys, time
sys.path.insert(0, ${JSON.stringify(HELPERS)})
import updates
folder, says, called = sys.argv[1], json.loads(sys.argv[2]), []
for name in ("FOLDER", "STATE", "ALLOWED", "INSTALLING", "LISTS", "FETCHED", "FETCHED_BY_SYSTEM"):
    setattr(updates, name, os.path.join(folder, os.path.basename(getattr(updates, name))))
def said(*command):
    called.append(" ".join(command))
    answer = next((answer for start, answer in says.items() if called[-1].startswith(start)), "")
    return subprocess.CompletedProcess(command, **{"returncode": 0, "stdout": "", "stderr": "", **(answer if isinstance(answer, dict) else {"stdout": answer})})
if says is not None:
    updates.call = said
    updates.os.listdir = lambda path: []
${before}
print(json.dumps(${code}))`, folder, JSON.stringify(says ?? null)], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" }));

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

  // dpkg warns at every call of a package somebody once built by hand. Read as an answer, that ended a good installation as a failed one.
  it("is not mixed with what it warns of beside it", () => {
    assert.deepEqual(python("[answer.stdout, answer.stderr]", undefined, 'answer = updates.call("sh", "-c", "echo answer; echo warning >&2")'), ["answer\n", "warning\n"]);
    const warned = { "dpkg --print": "amd64\n", "dpkg-query": { stdout: "ii \tlibc6:amd64\t2.39-2\n", stderr: "dpkg-query: warning: parsing file '/var/lib/dpkg/status' near line 9 package 'probe':\n missing 'Maintainer' field\n" } };
    assert.deepEqual(python('updates.versions(["libc6"])', warned), { libc6: "2.39-2" });
    assert.match(python("why()", { "apt-get -s": { returncode: 100, stdout: "Reading package lists...\n", stderr: "E: Unmet dependencies.\n" } }, `
def why():
    try:
        updates.plan()
    except updates.Refused as refusal:
        return refusal.answer["detail"]`), /Unmet dependencies/);
  });

  it("holds the sizes of what is to be downloaded", () => {
    const listed = "'http://archive.example.org/a_1.deb' a_1.deb 1000 SHA256:x\n'http://archive.example.org/b_1.deb' b_1.deb 234 SHA256:y\n";
    assert.equal(python("updates.download_bytes()", { "apt-get --print-uris": listed }), 1234);
  });

  it("while it fetches counts only when no list is missing, and then for five minutes", () => {
    const missing = { stdout: "Hit:1 http://archive.example.org noble InRelease\nErr:2 http://archive.example.org noble-updates InRelease\n  Connection failed\n", stderr: "W: Failed to fetch http://archive.example.org/dists/noble-updates/InRelease  Connection failed\nW: Some index files failed to download. They have been ignored, or old ones used instead.\n" };
    const twice = "[updates.refresh(), updates.refresh(), len(called)]";
    for (const [said, problem] of /** @type {const} */ ([[missing, /Connection failed/], [{ returncode: 100, stderr: "E: Could not get lock /var/lib/apt/lists/lock.\n" }, /Could not get lock/]])) {
      const [once, again, asked] = python(twice, { "apt-get -q": said });
      assert.match(once.problem, problem);
      assert.deepEqual([again, asked], [once, 2], "so it is tried again");
    }
    // Many systems have an old key, and hear of it each time for years. And a list can come at the second attempt.
    const old = { stdout: "Err:1 http://archive.example.org noble InRelease\nGet:1 http://archive.example.org noble InRelease [1 kB]\n", stderr: "W: http://archive.example.org/dists/noble/InRelease: Key is stored in legacy trusted.gpg keyring (/etc/apt/trusted.gpg), see the DEPRECATION section in apt-key(8) for details.\n" };
    assert.deepEqual(python(twice, { "apt-get -q": old }), [{}, {}, 1]);
  });

  it("is no news where the lists are old, which is said", () => {
    const said = (/** @type {string} */ since) => python("updates.look()", {}, since).problem;
    const at = (/** @type {string} */ stamp, /** @type {number} */ days) => `
open(updates.${stamp}, "w").close()
os.utime(updates.${stamp}, (time.time() - ${days} * 86400,) * 2)`;
    assert.match(said(""), /^Nobody knows when/);
    assert.match(said(at("FETCHED_BY_SYSTEM", 20)), /last fetched its lists of packages \d{4}-\d\d-\d\dT/);
    assert.equal(said(at("FETCHED_BY_SYSTEM", 1)), undefined);
    assert.equal(said(at("FETCHED_BY_SYSTEM", 20) + at("FETCHED", 0)), undefined);
  });

  // In the middle of it a package is unpacked and not set up yet, which is how an installation that was cut off looks as well.
  it("is not asked for while another program installs something", () => {
    const answer = python("answer", {}, `
def look():
    try:
        return updates.look()["unfinished"]
    except updates.Refused as refusal:
        return refusal.answer
answer = [look()]
open(updates.INSTALLING, "w").close()
answer.append(look())
holds = "import fcntl, sys; file = open(sys.argv[1], 'a'); fcntl.lockf(file, fcntl.LOCK_EX); print('mine', flush=True); sys.stdin.read()"
other = subprocess.Popen([sys.executable, "-c", holds, updates.INSTALLING], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
other.stdout.readline()
answer.append(look())
other.communicate()
answer.append(look())`);
    assert.deepEqual(answer, [false, false, { error: "busy" }, false]);
  });
});

describe("the installation as root", { skip: process.platform !== "linux" }, () => {
  /** @param {string} program what the helper's functions are tried with, and `answer`, which comes back */
  const python = (program) => JSON.parse(execFileSync("python3", ["-IBc", `
import json, os, subprocess, sys, time
sys.path.insert(0, ${JSON.stringify(HELPERS)})
import updates
folder = sys.argv[1]
for name in ("FOLDER", "STATE", "LOG", "ALLOWED", "LISTS"):
    setattr(updates, name, os.path.join(folder, os.path.basename(getattr(updates, name))))
for each in (updates.FOLDER, updates.LISTS):
    os.makedirs(each, exist_ok=True)
output = sys.stdout
${program}
print(json.dumps(answer), file=output)`, folder], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" }));

  // The number of an account that is removed goes to the next one that is made.
  it("without the password is for the account that it was allowed to, and not for the next one with its number", () => {
    const answer = python(`
import pwd
updates.install = lambda wanted: f"installs {wanted}"
names = ["anna"]
updates.pwd = type("Accounts", (), {"getpwuid": lambda number: type("Account", (), {"pw_name": names[-1]})})
os.environ["PKEXEC_UID"] = "1000"
answer = []
def asked():
    try:
        answer.append(updates.install_allowed("p1"))
    except updates.Refused as refusal:
        answer.append(refusal.answer["error"])
asked()
updates.allow()
asked()
for name in ("kim", "anna b", "ann", "nna"):
    names.append(name)
    asked()
names.append("anna")
asked()
updates.disallow()
updates.disallow()
asked()`);
    assert.deepEqual(answer, ["not_allowed", "installs p1", "not_allowed", "not_allowed", "not_allowed", "not_allowed", "installs p1", "not_allowed"]);
  });

  it("begins only while the app waits for its answer: after a stop, or the app's end, nobody does", () => {
    const tried = (/** @type {boolean} */ gone) => python(`
begun = []
def call(*command):
    begun.append([each for each in command if each.startswith("--unit=")])
    updates.write({"state": "running", "pid": 1})
    return subprocess.CompletedProcess(command, 0, "", "")
updates.call = call
updates.another_installs = lambda: False
updates.plan = lambda: {"plan": "p1", "packages": []}
updates.space = lambda packages, download: None
updates.download_bytes = lambda: 0
reads, writes = os.pipe()
sys.stdout = os.fdopen(writes, "w")
${gone ? "os.close(reads)" : ""}
try:
    said = updates.install("p1")
except updates.Refused as refusal:
    said = refusal.answer
answer = [said, begun, os.path.exists(updates.STATE)]
sys.stdout = output`);
    assert.deepEqual(tried(true), [{ error: "stopped" }, [], false]);
    const [{ startedAt, ...said }, [[unit]], written] = tried(false);
    assert.deepEqual([said, written], [{ started: true, total: 0 }, true]);
    assert.ok(Math.abs(Date.parse(startedAt) - Date.now()) < 60_000, startedAt);
    // What a package leaves running keeps the name of its installation.
    assert.match(unit, /^--unit=starlingai-updates-\d+$/);
  });

  it("compares what was approved, and installs it, while nobody can fetch other lists", () => {
    const order = python(`
answer = []
class Held:
    def __enter__(self): answer.append("held"); return self
    def __exit__(self, *_): answer.append("free")
class Awake:
    def communicate(self): answer.append("may sleep")
def plan():
    answer.append("compared")
    return {"plan": "p1", "packages": [], "unfinished": False}
def upgrade(state, unfinished, lists):
    answer.append("installed")
    return 0, ""
updates.hold_lists, updates.plan, updates.upgrade, updates.versions = Held, plan, upgrade, lambda names: {}
updates.subprocess = type("Subprocess", (), {"Popen": lambda *_, **__: Awake(), "PIPE": None})
updates.write({"state": "running", "plan": "p1", "startedAt": "2026-01-01T00:00:00Z", "total": 0})
updates.run("p1")
answer.append(updates.last()["state"])`);
    assert.deepEqual(order, ["held", "compared", "installed", "free", "may sleep", "done"]);
  });

  it("waits for whoever fetches lists right now, and holds them then", () => {
    // A lock is a process's own, so another one asks for it.
    const answer = python(`
asks = "import fcntl, sys; file = open(sys.argv[1], 'a'); fcntl.lockf(file, fcntl.LOCK_EX | fcntl.LOCK_NB)"
lock = os.path.join(updates.LISTS, "lock")
taken = lambda: subprocess.run([sys.executable, "-c", asks, lock], stderr=subprocess.DEVNULL).returncode != 0
other = subprocess.Popen([sys.executable, "-c", asks + "; print('mine', flush=True); sys.stdin.read()", lock], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
other.stdout.readline()
waited = []
updates.time = type("Time", (), {"sleep": lambda seconds: (waited.append(seconds), other.communicate())})
answer = [taken()]
with updates.hold_lists():
    answer += [len(waited), taken()]
answer.append(taken())`);
    assert.deepEqual(answer, [true, 1, true, false]);
  });

  it("finishes first what was cut off, waits for nothing that a package leaves running, and takes nothing away", () => {
    mkdirSync(join(folder, "bin"));
    const said = join(folder, "said");
    writeFileSync(join(folder, "bin", "dpkg"), `#!/bin/sh\necho "dpkg $*" >> ${said}\n/bin/sleep 20 &\necho configured\n`, { mode: 0o755 });
    writeFileSync(join(folder, "bin", "apt-get"), `#!/bin/sh\necho "apt-get $*" >> ${said}\necho unpacked\necho "E: no" >&2\nexit 100\n`, { mode: 0o755 });
    const began = Date.now();
    const [code, output] = python(`
updates.ENVIRONMENT["PATH"] = os.path.join(folder, "bin")
answer = updates.upgrade({"state": "running"}, True, updates.hold_lists())`);
    assert.ok(Date.now() - began < 10_000);
    assert.deepEqual([code, output], [100, "configured\nunpacked\nE: no\n"]);
    const [configured, upgraded] = readFileSync(said, "utf8").trim().split("\n");
    assert.match(configured, /^dpkg .*--configure -a$/);
    assert.match(upgraded, /^apt-get .*--fix-broken --no-remove --with-new-pkgs upgrade$/);
  });

  // The script of a package fetches lists while it is set up. Kept from that it failed, and the package stayed unfinished.
  it("lets others fetch lists once apt has read them, which is when it says how far it is", () => {
    mkdirSync(join(folder, "bin"));
    writeFileSync(join(folder, "bin", "apt-get"), `#!/usr/bin/python3
import fcntl, os, sys, time
def free():
    with open(${JSON.stringify(join(folder, "lists", "lock"))}, "a") as file:
        try:
            fcntl.lockf(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False
before = free()
status = next(int(each.split("=")[1]) for each in sys.argv if each.startswith("-oAPT::Status-Fd="))
os.write(status, b"pmstatus:dpkg-exec:0:Running dpkg\\n")
until = time.monotonic() + 5
while not free() and time.monotonic() < until:
    time.sleep(0.01)
print(before, free())
`, { mode: 0o755 });
    const answer = python(`
updates.ENVIRONMENT["PATH"] = os.path.join(folder, "bin")
answer = updates.upgrade({"state": "running"}, False, updates.hold_lists())`);
    assert.deepEqual(answer, [0, "False True\n"]);
  });

  it("tells of a failure only what belongs to it, and not what a package of the one before goes on printing", () => {
    mkdirSync(join(folder, "bin"));
    const program = join(folder, "bin", "apt-get");
    const go = join(folder, "go");
    // apt's own pipe, one of 3 to 9, is not for what a package starts.
    writeFileSync(program, `#!/bin/sh\necho first\n(while [ ! -e ${go} ]; do /bin/sleep 0.05; done; echo "E: from before"; /bin/touch ${go}ne) ${[3, 4, 5, 6, 7, 8, 9].map((each) => `${each}>&-`).join(" ")} &\n`, { mode: 0o755 });
    const [first, second] = python(`
updates.ENVIRONMENT["PATH"] = os.path.join(folder, "bin")
def installs():
    return updates.upgrade({"state": "running"}, False, updates.hold_lists())
answer = [installs()]
with open(${JSON.stringify(program)}, "w") as file:
    file.write("#!/bin/sh\\n/bin/touch ${go}\\nwhile [ ! -e ${go}ne ]; do /bin/sleep 0.05; done\\necho second\\nexit 1\\n")
answer.append(installs())`);
    assert.deepEqual([first, second], [[0, "first\n"], [1, "second\n"]]);
  });
});
