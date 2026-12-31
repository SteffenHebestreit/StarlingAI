// @ts-check
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { POWERSHELL } from "../src/commands.mjs";
import { execute } from "../src/updates/following.mjs";
import { WindowsUpdates } from "../src/updates/windows.mjs";

const HELPER = fileURLToPath(new URL("../helpers/updates-windows.ps1", import.meta.url));

/** @type {string} */ let folder;
/** @type {WindowsUpdates[]} */ let made;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sai-winget-"));
  made = [];
});
afterEach(() => {
  for (const each of made) each.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
/** @param {Partial<ConstructorParameters<typeof WindowsUpdates>[0]>} [parts] */
function updates(parts = {}) {
  const it = new WindowsUpdates({ script: HELPER, kept: folder, openSettings: () => {}, possible: true, followMs: 5, ...parts });
  made.push(it);
  return it;
}
/** @param {Record<string, unknown>} run */
const write = (run) => writeFileSync(join(folder, "updates.json"), JSON.stringify({ plan: "p", startedAt: "2026-01-01T00:00:00Z", total: 1, ...run }));

describe("the app's side of updates on Windows", () => {
  /** A helper that ends like this, and what it was started with. @param {Partial<import("../src/updates/following.mjs").Ended>} ended */
  function helper(ended) {
    const about = { args: /** @type {string[]} */ ([]), given: /** @type {string | undefined} */ (undefined) };
    const it = updates({
      execute: async (_, args, { given }) => {
        Object.assign(about, { args: args.slice(args.indexOf(HELPER) + 1), given });
        return { code: 0, stdout: "", stderr: "", ...ended };
      },
    });
    return { it, about };
  }

  it("tells what there is in the words of the protocol, and what the helper complains of", async () => {
    const { it, about } = helper({ stdout: '{"plan":"a-b","packages":[{"id":"7zip.7zip","name":"7-Zip","from":"26.06","to":"26.07","forAll":true}],"keptBack":[],"ofWindows":[]}\r\n' });
    assert.deepEqual(await it.look(), {
      plan: "a-b", packages: [{ id: "7zip.7zip", name: "7-Zip", from: "26.06", to: "26.07", forAll: true }], keptBack: [], ofWindows: [], unfinished: false, tooSmall: null, snapshot: null,
    });
    assert.deepEqual(about.args, ["look"]);
    await assert.rejects(helper({ code: 1, stderr: "Zeile 3: kaputt\n  at x" }).it.look(), /could not look for updates: Zeile 3: kaputt$/);
    await assert.rejects(helper({ stdout: "Das ist kein JSON\n" }).it.look(), /could not look for updates: Das ist kein JSON/);
    await assert.rejects(helper({ code: undefined }).it.look(), /its time was up, or it was stopped/);
  });

  it("hands over which programs are wanted", async () => {
    const { it, about } = helper({ stdout: '{"started":true,"total":2}\r\n' });
    assert.deepEqual(await it.install("a-b", { only: ["7zip.7zip", "Zoom.Zoom"] }), { started: true, total: 2 });
    assert.deepEqual([about.args, about.given], [["install", folder, "a-b"], '["7zip.7zip","Zoom.Zoom"]']);
    await it.install("a-b", {});
    assert.equal(about.given, "null");
  });

  it("says why nothing has begun", async () => {
    /** @param {Parameters<typeof helper>[0]} ended */
    const answered = (ended) => helper(ended).it.install("p", {});
    assert.deepEqual(await answered({ stdout: '{"error":"changed"}\n' }), { started: false, changed: true });
    assert.deepEqual(await answered({ stdout: '{"error":"closed"}\n' }), { started: false, password: "closed" });
    assert.deepEqual(await answered({ code: undefined }), { started: false, password: "late" });
    await assert.rejects(answered({ stdout: '{"error":"running"}\n' }), /already/);
    await assert.rejects(answered({ stdout: '{"error":"not_started","detail":"no winget"}\n' }), /did not begin.*\nno winget/);
    // Stopped in the moment in which it had already said so.
    assert.deepEqual(await answered({ code: undefined, stdout: '{"started":true,"total":1}\n' }), { started: true, total: 1 });
  });

  it("tells the end of an installation that was over before its answer was here", async () => {
    const { it } = helper({ stdout: '{"started":true,"total":1}\n' });
    const ended = new Promise((resolve) => it.once("ended", resolve));
    write({ state: "done", plan: "a-b", failed: [] });
    await it.install("a-b", {});
    assert.deepEqual(await ended, { state: "done", plan: "a-b", failed: [], startedAt: "2026-01-01T00:00:00Z", total: 1 });
  });

  // Windows takes the file away for a moment while it is replaced.
  it("goes on looking where the first look found nothing written down", async () => {
    const { it } = helper({ stdout: '{"started":true,"total":1}\n' });
    const ended = new Promise((resolve) => it.once("ended", resolve));
    await it.install("a-b", {});
    await sleep(50);
    write({ state: "done", failed: [] });
    assert.equal(/** @type {any} */ (await ended).state, "done");
  });

  it("goes by the file the helper holds, not by what it wrote down, whether an installation goes on", { skip: process.platform !== "win32" }, async () => {
    const it = updates();
    assert.deepEqual([it.last], [undefined]);
    write({ state: "running", percent: 10 });
    assert.equal(it.last?.state, "interrupted");
    const holder = spawn(POWERSHELL, ["-NoProfile", "-Command", `$f = [IO.File]::Open('${join(folder, "updates.lock")}', 'OpenOrCreate', 'ReadWrite', 'None'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`]);
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    assert.equal(it.last?.state, "running");
    // Cut off while it is written anew: what was read before holds.
    writeFileSync(join(folder, "updates.json"), "{ cut");
    assert.deepEqual([it.last?.state, it.last?.percent], ["running", 10]);
    write({ state: "done", failed: [] });
    assert.equal(it.last?.state, "done");
    holder.stdin.end("\n");
    await new Promise((resolve) => holder.once("close", resolve));
  });
});

/** The helper itself, with a winget that only says what is written down for it, and without a question of Windows. */
describe("the helper for updates on Windows", { skip: process.platform !== "win32" }, () => {
  /** @type {string} */ let program;
  before(() => {
    program = mkdtempSync(join(tmpdir(), "sai-winget-program-"));
    // It writes down what it was called with. The first line of a text of its is its exit code, and how long it takes.
    writeFileSync(join(program, "winget.cs"), `using System; using System.IO; using System.Text; using System.Threading; class P { static int Main(string[] a) {
      Console.OutputEncoding = new UTF8Encoding(false); string at = Environment.GetEnvironmentVariable("SAI_WINGET");
      File.AppendAllText(Path.Combine(at, "calls.txt"), string.Join(" ", a) + "\\n");
      int id = Array.IndexOf(a, "--id"), scope = Array.IndexOf(a, "--scope");
      string file = Path.Combine(at, (id < 0 ? "list-" : a[id + 1] + "-") + a[scope + 1] + ".txt");
      string[] text = File.ReadAllText(file, Encoding.UTF8).Split(new[] { '\\n' }, 2), first = text[0].Split(' ');
      if (first.Length > 1) Thread.Sleep(int.Parse(first[1]));
      if (first.Length > 2) File.WriteAllText(Path.Combine(at, "gone"), first[2]);
      Console.Write(text[1]); return int.Parse(first[0]); } }`);
    execFileSync(join(process.env["SystemRoot"] ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", `/out:${join(program, "winget.exe")}`, join(program, "winget.cs")]);
  });
  after(() => rmSync(program, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  /** What winget prints: its table is as wide as the longest of each column. @param {[string, string, string, string][]} rows @param {string} [more] */
  const table = (rows, more = "") => {
    const all = [["Name", "ID", "Version", "Verfügbar"], ...rows];
    const width = (/** @type {string} */ cell) => [...cell].reduce((sum, c) => sum + (c > "⺀" ? 2 : 1), 0);
    const wide = [0, 1, 2].map((n) => Math.max(...all.map((row) => width(row[n]))) + 1);
    const line = (/** @type {string[]} */ row) => row.map((cell, n) => (n < 3 ? cell + " ".repeat(wide[n] - width(cell)) : cell)).join("");
    return `0\n\r   - \r   \\ \r${[line(all[0]), "-".repeat(line(all[0]).length + 8), ...rows.map(line), `${rows.length} Aktualisierungen verfügbar.`].join("\r\n")}\r\n${more}`;
  };
  const NONE = "-1978335212\nEs wurde kein installiertes Paket gefunden, das den Eingabekriterien entspricht.\r\n";
  const WELL = "0 300\nErfolgreich installiert\r\n";
  /** @param {Record<string, string>} files */
  const says = (files) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, `${name}.txt`), text); };
  const installed = () => readFileSync(join(folder, "calls.txt"), "utf8").trim().split("\n").filter((each) => each.includes("--id")).map((each) => each.replace(/ --silent.*/, ""));

  /**
   * Its stand-ins for the system, which the copies it starts of itself know as well.
   * @param {{ refuses?: string, late?: string, restart?: boolean, ofWindows?: string, winget?: string }} [there] refuses: what is thrown instead of
   *   starting something with administrator rights. late: the question of Windows stands open until there is this file. There is no winget
   *   for the moment as long as there is a file `gone` with a number in it: so many times it is not found
   */
  const system = ({ refuses, late, restart = false, ofWindows = "", winget = program } = {}) => `
    $env:SAI_WINGET = '${folder}'
    function Get-AppxPackage { Add-Content '${folder}\\modules.txt' $env:PSModulePath
      if (Test-Path '${folder}\\gone') { $left = [int](Get-Content '${folder}\\gone') - 1; if ($left -lt 1) { Remove-Item '${folder}\\gone' } else { Set-Content '${folder}\\gone' $left }; return }
      [pscustomobject]@{ InstallLocation = '${winget}'; Version = '1.30.0.0' } }
    function New-Object { param([Parameter(Position=0)][string]$TypeName, [Parameter(Position=1)][object[]]$ArgumentList, [string]$ComObject)
      if ($ComObject -like '*SystemInfo') { return [pscustomobject]@{ RebootRequired = $${restart} } }
      if ($ComObject) { $found = [pscustomobject]@{ Updates = @(${ofWindows}) }; $searcher = [pscustomobject]@{ Online = $true }
        $searcher | Add-Member ScriptMethod Search { $found }.GetNewClosure(); $session = [pscustomobject]@{}; $session | Add-Member ScriptMethod CreateUpdateSearcher { $searcher }.GetNewClosure(); return $session }
      Microsoft.PowerShell.Utility\\New-Object @PSBoundParameters }
    function Start-Process { param($FilePath, $Verb, $WindowStyle, $ArgumentList)
      if ($Verb) {
        Add-Content '${folder}\\asked.txt' "$Verb $ArgumentList"
        ${late ? `while (-not (Test-Path '${late}') -and (Test-Path '${folder}')) { Start-Sleep -Milliseconds 50 }` : ""}
        ${refuses ? `throw "Dieser Befehl kann nicht ausgeführt werden: ${refuses}."` : ""}
      }
      $call = ($ArgumentList -split '-File ')[1] -replace '"', "'"
      $started = Microsoft.PowerShell.Management\\Start-Process $FilePath -WindowStyle Hidden -PassThru -ArgumentList "-NoProfile -ExecutionPolicy Bypass -Command . '${folder}\\system.ps1'; & $call"
      if ($Verb) { Set-Content '${folder}\\machine.pid' $started.Id } }`;
  const SAYS_NO = "$((New-Object ComponentModel.Win32Exception 1223).Message)";
  /** The same call of PowerShell, with the stand-ins. @param {string[]} args */
  const withStandIns = (args) => {
    const file = args.indexOf("-File");
    return [...args.slice(0, file), "-Command", `. '${join(folder, "system.ps1")}'; & ${args.slice(file + 1).map((each) => `'${each}'`).join(" ")}`];
  };
  /** @param {Parameters<typeof system>[0]} [there] */
  function real(there) {
    writeFileSync(join(folder, "system.ps1"), `\u{feff}${system(there)}`);
    return updates({ execute: (file, args, options) => execute(file, withStandIns(args), options) });
  }
  /** @param {WindowsUpdates} it @returns {Promise<any>} */
  const toItsEnd = (it) => new Promise((resolve) => it.once("ended", resolve));

  it("reads winget's table in any language, with names twice as wide, and what it leaves alone", async () => {
    says({
      "list-machine": table([["7-Zip 26.06 (x64)", "7zip.7zip", "26.06", "26.07"], ["百度网盘", "Baidu.BaiduNetdisk", "< 7.1", "7.60.5"], ["Nsight", "Nvidia.Nsight", "7.2.5 (51704)", "7.3.0 (55624)"], ["Edge", "Microsoft.Edg…", "1", "2"]],
        `1 Paket(e) haben Versionsnummern, die nicht bestimmt werden können.\r\n\r\nFür die folgenden Pakete ist ein Upgrade verfügbar, sie müssen aber ausdrücklich genannt werden:\r\n${table([["Teams", "Microsoft.Teams", "1.0", "2.0"]]).slice(2)}`),
      "list-user": NONE,
    });
    const found = await real({ restart: true, ofWindows: `[pscustomobject]@{ Title = 'Kumulatives Update'; AutoSelectOnWebSites = $true; Categories = @() }, [pscustomobject]@{ Title = 'Treiber'; AutoSelectOnWebSites = $false; Categories = @() },
      [pscustomobject]@{ Title = 'Security Intelligence-Update'; AutoSelectOnWebSites = $true; Categories = @([pscustomobject]@{ CategoryID = 'e0789628-ce08-4437-be74-2495b842f43b' }) }` }).look();
    assert.deepEqual(found.packages, [
      { id: "7zip.7zip", name: "7-Zip 26.06 (x64)", from: "26.06", to: "26.07", forAll: true },
      { id: "Baidu.BaiduNetdisk", name: "百度网盘", from: "< 7.1", to: "7.60.5", forAll: true },
      { id: "Nvidia.Nsight", name: "Nsight", from: "7.2.5 (51704)", to: "7.3.0 (55624)", forAll: true },
    ]);
    assert.deepEqual([found.keptBack, found.restart, found.problem], [["Teams"], { needed: true, for: [] }, "winget did not print the whole id of Edge."]);
    assert.deepEqual(found.ofWindows, [{ title: "Kumulatives Update", optional: false }, { title: "Treiber", optional: true }]);
  });

  it("renews the wanted ones, each to the version on the list, and only those of the whole computer with other rights", async () => {
    says({
      "list-machine": table([["7-Zip", "7zip.7zip", "26.06", "26.07"], ["Git", "Git.Git", "2.55", "2.56"], ["OBS", "OBSProject.OBSStudio", "30", "33"]]),
      "list-user": table([["Zoom", "Zoom.Zoom", "7.2", "7.3"], ["Git (User)", "Git.Git", "2.54", "2.56"], ["uv", "astral-sh.uv", "0.13", "0.14"], ["Deno", "DenoLand.Deno", "2.5", "2.6"], ["Bun", "Oven-sh.Bun", "1.2", "1.3"]]),
      "Git.Git-user": WELL, "7zip.7zip-machine": WELL, "Git.Git-machine": "-1978334967 300\nStarten Sie den PC neu, um die Installation abzuschließen.\n", "DenoLand.Deno-user": "-1978334966 300\nStarten Sie den PC neu, und versuchen Sie es dann noch einmal.\n",
      "Zoom.Zoom-user": "-1978334975 300\nDownload läuft\nDie Anwendung wird derzeit ausgeführt.\nBeenden Sie sie und versuchen Sie es noch einmal.\n", "astral-sh.uv-user": WELL,
    });
    const it = real();
    const { plan } = await it.look();
    /** @type {(number | undefined)[]} */ const percents = [];
    it.on("progress", () => percents.push(it.last?.percent));
    const ended = toItsEnd(it);
    assert.deepEqual(await it.install(plan, { only: ["7zip.7zip", "Git.Git", "Zoom.Zoom", "astral-sh.uv", "DenoLand.Deno"] }), { started: true, total: 6 });
    const { startedAt, endedAt, ...run } = await ended;
    assert.ok(Date.parse(endedAt) >= Date.parse(startedAt));
    assert.deepEqual(run, {
      state: "failed", plan, total: 6,
      packages: [
        { id: "7zip.7zip", name: "7-Zip", from: "26.06", to: "26.07" }, { id: "Git.Git", name: "Git", from: "2.55", to: "2.56" },
        { id: "Zoom.Zoom", name: "Zoom", from: "7.2", to: "7.3" }, { id: "Git.Git", name: "Git (User)", from: "2.54", to: "2.56" }, { id: "astral-sh.uv", name: "uv", from: "0.13", to: "0.14" }, { id: "DenoLand.Deno", name: "Deno", from: "2.5", to: "2.6" },
      ],
      // The one that is there twice, for the whole computer and for the person, is told apart.
      failed: ["Zoom", "Deno"], perhapsOpen: ["Zoom"], restart: { needed: true, for: ["Git", "Deno"] },
      detail: "Zoom: Die Anwendung wird derzeit ausgeführt. Beenden Sie sie und versuchen Sie es noch einmal.\nDeno: Starten Sie den PC neu, und versuchen Sie es dann noch einmal.",
    });
    assert.deepEqual(installed(), [
      "upgrade --id 7zip.7zip --exact --source winget --scope machine --version 26.07",
      "upgrade --id Git.Git --exact --source winget --scope machine --version 2.56",
      "upgrade --id Zoom.Zoom --exact --source winget --scope user --version 7.3",
      "upgrade --id Git.Git --exact --source winget --scope user --version 2.56",
      "upgrade --id astral-sh.uv --exact --source winget --scope user --version 0.14",
      "upgrade --id DenoLand.Deno --exact --source winget --scope user --version 2.6",
    ]);
    assert.deepEqual(percents.filter((each) => each !== 100), [0, 16, 33, 50, 66, 83]);
    assert.match(readFileSync(join(folder, "asked.txt"), "utf8"), /^RunAs .*-File "[^"]*updates-windows\.ps1" machine [0-9a-f]{32}\r?\n$/);
    // Nothing is loaded from a folder that the person, and so every program of theirs, can write to.
    assert.match(readFileSync(join(folder, "modules.txt"), "utf8"), /^([a-z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\Modules\r?\n)+$/i);
    assert.equal(it.last?.state, "failed");
  });

  it("asks nobody for programs only this person has", async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": table([["uv", "astral-sh.uv", "0.13", "0.14"]]), "astral-sh.uv-user": WELL });
    const it = real({ refuses: SAYS_NO, restart: true });
    const { plan } = await it.look();
    const ended = toItsEnd(it);
    assert.deepEqual(await it.install(plan, { only: ["astral-sh.uv"] }), { started: true, total: 1 });
    const { state, restart } = await ended;
    // No program wanted the restart: Windows itself waits for one.
    assert.deepEqual([state, restart], ["done", { needed: true, for: [] }]);
    assert.equal(existsSync(join(folder, "asked.txt")), false);
    // The others need the confirmation, which nobody gives here.
    assert.deepEqual(await it.install(plan, {}), { started: false, password: "closed" });
    assert.equal(installed().length, 1);
  });

  it("does not take every fault for a no of the person", async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": NONE });
    const it = real({ refuses: "Der Dienst kann nicht gestartet werden" });
    await assert.rejects(it.install((await it.look()).plan, {}), /did not begin.*\nDieser Befehl kann nicht ausgeführt werden: Der Dienst kann nicht gestartet werden/);
  });

  it("goes on with the rest when the part with administrator rights is gone in the middle", async () => {
    says({
      "list-machine": table([["7-Zip", "7zip.7zip", "26.06", "26.07"], ["Git", "Git.Git", "2.55", "2.56"], ["OBS", "OBSProject.OBSStudio", "30", "33"]]), "list-user": table([["uv", "astral-sh.uv", "0.13", "0.14"]]),
      "7zip.7zip-machine": WELL, "Git.Git-machine": "0 3000\nErfolgreich\n", "astral-sh.uv-user": WELL,
    });
    const it = real();
    const ended = toItsEnd(it);
    await it.install((await it.look()).plan, {});
    while (!installed().some((each) => each.includes("Git.Git"))) await sleep(50);
    process.kill(Number(readFileSync(join(folder, "machine.pid"), "utf8")));
    const { state, failed, detail } = await ended;
    assert.deepEqual([state, failed, detail], ["failed", ["Git", "OBS"], "Git: It was not reached.\nOBS: It was not reached."]);
    assert.deepEqual(installed().map((each) => each.split(" ")[2]), ["7zip.7zip", "Git.Git", "astral-sh.uv"]);
  });

  // As it was on a real one: the editor was open, and the other one needs something for the whole computer that is not there.
  it("says which of them can have failed because they were open", async () => {
    says({
      "list-machine": NONE, "list-user": table([["Code", "Microsoft.VisualStudioCode", "1.149.1", "1.151.1"], ["fd", "sharkdp.fd", "10.5.0", "10.5.2"]]),
      "Microsoft.VisualStudioCode-user": "-1978335226\nInstallation fehlgeschlagen mit Exitcode: 1\n", "sharkdp.fd-user": "-1978334972\nFehler beim Verarbeiten der Paketabhängigkeiten.\n",
    });
    const it = real();
    const ended = toItsEnd(it);
    await it.install((await it.look()).plan, {});
    const { failed, perhapsOpen } = await ended;
    assert.deepEqual([failed, perhapsOpen], [["Code", "fd"], ["Code"]]);
  });

  it("goes on when the app ends", async () => {
    says({ "list-machine": NONE, "list-user": table([["uv", "astral-sh.uv", "0.13", "0.14"], ["Deno", "DenoLand.Deno", "2.5", "2.6"]]), "astral-sh.uv-user": "0 5000\nErfolgreich\n", "DenoLand.Deno-user": WELL });
    const it = real();
    const { plan } = await it.look();
    const app = spawn(process.execPath, ["--input-type=module", "--eval", `
      import { execute } from ${JSON.stringify(new URL("../src/updates/following.mjs", import.meta.url).href)};
      const { stdout } = await execute(${JSON.stringify(POWERSHELL)}, ${JSON.stringify(withStandIns(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER, "install", folder, plan]))}, { timeoutMs: 60000, given: "null" });
      process.stdout.write(stdout, () => process.exit());`], { stdio: ["ignore", "pipe", "inherit"] });
    let said = "";
    app.stdout.setEncoding("utf8").on("data", (chunk) => { said += chunk; });
    await new Promise((resolve) => app.once("close", resolve));
    assert.deepEqual(JSON.parse(said), { started: true, total: 2 });
    assert.deepEqual([it.last?.state, it.last?.percent], ["running", 0]);
    // While it goes on there is no second one.
    await assert.rejects(it.install(plan, {}), /being installed there already/);
    // Started anew in the meantime, the app tells its end all the same.
    const ended = toItsEnd(it);
    it.follow();
    assert.equal((await ended).state, "done");
    assert.equal(installed().length, 2);
  });

  for (const before of ["the one before", undefined]) it(`installs nothing when it was stopped before somebody confirmed it, ${before ? "and keeps what was written down" : "the first time as well"}`, async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": NONE, "Git.Git-machine": WELL });
    const late = join(folder, "confirmed");
    const it = real({ late });
    if (before) write({ state: "done", plan: before, failed: [] });
    const { plan } = await it.look();
    const stop = new AbortController();
    const answer = it.install(plan, { signal: stop.signal });
    while (!existsSync(join(folder, "asked.txt"))) await sleep(50);
    stop.abort();
    assert.deepEqual(await answer, { started: false, password: "late" });
    // Windows does not take its question back, and somebody says yes to it.
    writeFileSync(late, "");
    while (it.goesOn()) await sleep(50);
    assert.deepEqual(installed(), []);
    assert.deepEqual([it.last?.plan, it.last?.state], before ? [before, "done"] : [undefined, undefined]);
  });

  it("installs nothing when there is something else by now", async () => {
    says({ "list-machine": NONE, "list-user": table([["uv", "astral-sh.uv", "0.13", "0.14"]]) });
    const it = real();
    const { plan } = await it.look();
    says({ "list-user": table([["uv", "astral-sh.uv", "0.13", "0.15"]]) });
    assert.deepEqual(await it.install(plan, {}), { started: false, changed: true });
    assert.deepEqual([installed(), it.last], [[], undefined]);
  });

  // What the person confirmed is one version, and the list can change while the question of Windows stands open.
  it("looks once more with administrator rights, and installs no other version than the one that was confirmed", async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": NONE, "Git.Git-machine": WELL });
    const late = join(folder, "confirmed");
    const it = real({ late });
    const answer = it.install((await it.look()).plan, {});
    while (!existsSync(join(folder, "asked.txt"))) await sleep(50);
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.57"]]) });
    writeFileSync(late, "");
    assert.deepEqual(await answer, { started: false, changed: true });
    assert.deepEqual([installed(), it.last], [[], undefined]);
  });

  // As on every new Windows 11, until its winget is renewed.
  it("renews what it sees where winget cannot list the programs of the whole computer, and waits where winget itself is renewed", async () => {
    says({
      "list-machine": "-2147024891\n0x80070005 : Zugriff verweigert\n", "list-user": table([["App Installer", "Microsoft.AppInstaller", "1.21", "1.30"], ["uv", "astral-sh.uv", "0.13", "0.14"]]),
      "Microsoft.AppInstaller-user": "0 100 2\nErfolgreich installiert\n", "astral-sh.uv-user": WELL,
    });
    const it = real();
    const { plan, packages, problem } = await it.look();
    assert.deepEqual([packages.map(({ id }) => id), problem], [["Microsoft.AppInstaller", "astral-sh.uv"], "The winget there is too old to say which programs of the whole computer have updates. The Microsoft Store there renews it, as App Installer, and then a new look finds them."]);
    const ended = toItsEnd(it);
    assert.deepEqual(await it.install(plan, {}), { started: true, total: 2 });
    assert.deepEqual([(await ended).state, installed().length, existsSync(join(folder, "gone"))], ["done", 2, false]);
  });

  it("says what winget complains of, and that there is none", async () => {
    says({ "list-machine": "-1978335230\nUnbekannter Parameter\n", "list-user": "-1978335230\nNoch einer\n" });
    const it = real();
    assert.equal((await it.look()).problem, "winget: Unbekannter Parameter (-1978335230) winget: Noch einer (-1978335230)");
    await assert.rejects(it.install("p", {}), /did not begin.*\nwinget: Unbekannter Parameter/);
    const none = real({ winget: join(folder, "nowhere") });
    const { packages, problem } = await none.look();
    assert.deepEqual([packages, problem], [[], "winget is not installed there. It comes with the App Installer from the Microsoft Store."]);
    await assert.rejects(none.install("p", {}), /did not begin.*\nwinget is not installed there/);
  });
});
