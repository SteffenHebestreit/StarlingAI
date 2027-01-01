// @ts-check
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const BEGAN = "2026-01-01T00:10:00.1234567Z";
  const STARTED = `{"started":true,"total":1,"startedAt":"${BEGAN}"}\r\n`;
  /**
   * A helper that ends like this, and what it was started with.
   * @param {Partial<import("../src/updates/following.mjs").Ended>} ended @param {() => void} [first] what it does before
   */
  function helper(ended, first) {
    const about = { program: "", args: /** @type {string[]} */ ([]), given: /** @type {string | undefined} */ (undefined) };
    const it = updates({
      execute: async (program, args, { given }) => {
        Object.assign(about, { program, args: args.slice(args.indexOf(HELPER) + 1), given });
        first?.();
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
    const { it, about } = helper({ stdout: STARTED });
    assert.deepEqual(await it.install("a-b", { only: ["7zip.7zip", "Zoom.Zoom"] }), { started: true, total: 1, startedAt: BEGAN });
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
  });

  // It answers, and then it says go to the one that installs. In between it can be ended.
  it("that was stopped in the moment of its answer has begun only where that one goes on, or came to its end since", async () => {
    /** @type {[then: () => void, last: string | undefined, started: boolean][]} */
    const cases = [
      [() => write({ state: "done", failed: [] }), "done", false],
      [() => rmSync(join(folder, "updates.json")), undefined, false],
      [() => write({ state: "done", failed: [], startedAt: BEGAN }), "done", true],
    ];
    for (const [then, last, started] of cases) {
      const { it } = helper({ code: undefined, stdout: STARTED }, () => {
        write({ state: "running", startedAt: BEGAN });
        // The bar looks at it meanwhile.
        void it.last;
        setTimeout(then, 1);
      });
      it.followMs = 50;
      assert.deepEqual(await it.install("p", {}), started ? { started, total: 1, startedAt: BEGAN } : { started, password: "late" }, String(then));
      assert.equal(it.last?.state, last, String(then));
      it.close();
    }
    // For a moment there is nothing to read while it writes how far it is.
    const { it } = helper({ code: undefined, stdout: STARTED }, () => {
      write({ state: "running", startedAt: BEGAN });
      setTimeout(() => rmSync(join(folder, "updates.json")), 1);
    });
    it.followMs = 50;
    it.goesOn = () => true;
    assert.equal((await it.install("p", {})).started, true);
  });

  it("knows who else is signed in by the desktop each of them has", async () => {
    const row = (/** @type {[string, number, string, number]} */ [name, pid, where, session]) => `"${name}","${pid}","${where}","${session}","182.344 K"\r\n`;
    const others = async (/** @type {[string, number, string, number][]} */ ...rows) => {
      const { it, about } = helper({ stdout: rows.map(row).join("") });
      const answer = await it.others();
      assert.match(about.program, /System32\\tasklist\.exe$/);
      return answer;
    };
    /** @type {[string, number, string, number][]} */
    const mine = [["System Idle Process", 0, "Services", 0], ["StarlingAI.exe", process.pid, "Console", 3], ["explorer.exe", 7564, "Console", 3], ["explorer.exe", 7570, "Console", 3]];
    assert.equal(await others(...mine), false);
    assert.equal(await others(...mine, ["winlogon.exe", 900, "", 4], ["svchost.exe", 901, "Services", 0]), false, "nobody has signed in there yet");
    assert.equal(await others(...mine, ["Explorer.EXE", 8100, "", 4]), true, "in the background, as after a change of users");
    assert.equal(await others(["explorer.exe", 30, "RDP-Tcp#1", 13], ...mine), true);
    await assert.rejects(others(), /could not be found out/, "its time was up, or Windows does not let it be asked");
  });

  it("tells the end of an installation that was over before its answer was here", async () => {
    const { it } = helper({ stdout: STARTED });
    const ended = new Promise((resolve) => it.once("ended", resolve));
    write({ state: "done", plan: "a-b", failed: [] });
    await it.install("a-b", {});
    assert.deepEqual(await ended, { state: "done", plan: "a-b", failed: [], startedAt: "2026-01-01T00:00:00Z", total: 1 });
  });

  // Windows takes the file away for a moment while it is replaced.
  it("goes on looking where the first look found nothing written down", async () => {
    const { it } = helper({ stdout: STARTED });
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

/** winget's own words for its lists, from its source: name, id, version, what is to be had, how many there are, which want to be named, and which it cannot tell of. */
const WORDS = {
  English: ["Name", "Id", "Version", "Available", "{0} upgrades available.", "The following packages have an upgrade available, but require explicit targeting for upgrade:", "{0} package(s) have version numbers that cannot be determined. Use --include-unknown to see all results."],
  German: ["Name", "ID", "Version", "Verfügbar", "{0} Aktualisierungen verfügbar.", "Für die folgenden Pakete ist ein Upgrade verfügbar, für das Upgrade ist jedoch eine explizite Zielgruppenadressierung erforderlich:", "Mindestens {0} Paket verfügt über Versionsnummern, die nicht ermittelt werden können. Verwenden Sie „--include-unknown“, um alle Ergebnisse anzuzeigen."],
  Russian: ["Имя", "ИД", "Версия", "Доступно", "Доступны обновления: {0}.", "Для следующих пакетов доступно обновление, но для обновления требуется явный выбор целевого объекта.", "Несколько ({0}) пакетов содержат номера версий, которые невозможно определить. Используйте параметр --include-unknown для просмотра всех результатов."],
  Japanese: ["名前", "ID", "バージョン", "利用可能", "{0} アップグレードを利用できます。", "次のパッケージにはアップグレードを適用可能ですが、アップグレードには明示的対象化が必要です:", "{0} 個のパッケージのバージョン番号を判別できません。すべての結果を表示するには、--include-unknown を使用してください。"],
  Korean: ["이름", "장치 ID", "버전", "사용 가능", "{0} 업그레이드를 사용할 수 있습니다.", "다음 패키지에는 업그레이드를 사용할 수 있지만 업그레이드를 위해 명시적 대상 지정이 필요합니다.", "{0} 패키지에 확인할 수 없는 버전 번호가 있습니다. 모든 결과를 보려면 --include-unknown 사용하세요."],
  "simplified Chinese": ["名称", "ID", "版本", "可用", "{0} 升级可用。", "以下程序包有可用的升级，但需要显式目标才能进行升级：", "{0} 程序包的版本号无法确定。使用 --include-unknown 查看所有结果。"],
  "traditional Chinese": ["名稱", "識別碼", "版本", "可用", "{0} 個升級可供使用。", "以下套件有可用的升級，但需要升級的明確顯示目標:", "{0} 套件具有無法確認的版本號碼。使用--include-unknown (包含未知項目) 來看到所有結果。"],
};
/** @typedef {[name: string, id: string, from: string, to: string]} Row */
/**
 * What it prints, as its source does it (TableOutput.cpp, WorkflowBase.cpp): each column as wide as the longest in it, and a wide character as two.
 * @param {Row[]} rows @param {{ words?: string[], byName?: Row[], unknown?: number }} [others] byName: those it renews only when they are named
 */
function printed(rows, { words = WORDS.German, byName = [], unknown = 0 } = {}) {
  const width = (/** @type {string} */ cell) => [...cell].reduce((sum, c) => sum + (c > "⺀" ? 2 : 1), 0);
  const table = (/** @type {Row[]} */ these) => {
    if (these.length === 0) return [];
    const wide = [0, 1, 2, 3].map((n) => Math.max(...[words, ...these].map((row) => width(row[n]))));
    const line = (/** @type {string[]} */ row) => row.slice(0, 4).map((cell, n) => (n < 3 ? cell + " ".repeat(wide[n] - width(cell) + 1) : cell)).join("");
    return [line(words), "-".repeat(wide.reduce((sum, each) => sum + each, 3)), ...these.map(line)];
  };
  const said = (/** @type {number} */ which, /** @type {number} */ n) => (n > 0 ? [words[which].replace("{0}", String(n))] : []);
  return [...table(rows), ...said(4, rows.length && rows.length + byName.length), ...said(5, byName.length), ...table(byName), ...said(6, unknown)];
}

describe("the lists that winget prints", { skip: process.platform !== "win32" }, () => {
  /** What the helper reads in them. @param {string[][]} lists @returns {{ programs: { name: string, id: string, from: string, to: string }[], byName: { name: string }[], whole: boolean, old: boolean }[]} */
  function read(lists) {
    const itsPart = readFileSync(HELPER, "utf8").split(/^# ── .*$/m).find((part) => part.includes("function Read-Programs"));
    writeFileSync(join(folder, "lists.json"), JSON.stringify(lists));
    writeFileSync(join(folder, "read.ps1"), `\u{feff}${itsPart}
      [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
      $lists = ConvertFrom-Json ([IO.File]::ReadAllText('${join(folder, "lists.json")}'))
      foreach ($each in $lists) { ConvertTo-Json (Read-Programs $each) -Compress -Depth 5 }`);
    return execFileSync(POWERSHELL, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(folder, "read.ps1")], { encoding: "utf8" }).trim().split("\n").map((line) => JSON.parse(line));
  }
  /** @type {Row[]} */ const SOME = [["7-Zip 26.05 (x64 edition)", "7zip.7zip", "26.05", "26.07"], ["百度网盘", "Baidu.BaiduNetdisk", "< 7.1", "7.60.5"], ["Nsight", "Nvidia.Nsight", "7.2.5 (51704)", "7.3.0 (55624)"], ["Notepad++", "Notepad++.Notepad++", "8.8", "8.9"]];
  /** @type {Row[]} */ const NAMED = [["Teams", "Microsoft.Teams", "1.0", "2.0"]];
  const cells = (/** @type {{ name: string, id: string, from: string, to: string }[]} */ rows) => rows.map(({ name, id, from, to }) => [name, id, from, to]);

  it("are read in every language, by where the columns stand, and what it says beside them is no program", () => {
    const languages = Object.entries(WORDS);
    const cases = languages.flatMap(([language, words]) => [
      { language, rows: SOME, others: { words, byName: NAMED, unknown: 2 } }, { language, rows: SOME.slice(0, 1), others: { words } },
      // Its second word begins where the second word of a title in Korean does.
      { language, rows: /** @type {Row[]} */ ([["Probe", "Example.Probe", "9.9 (1)", "10.0 (5)"]]), others: { words } },
      // Nothing else: then those that want to be named come first.
      { language, rows: [], others: { words, byName: NAMED, unknown: 1 } }, { language, rows: [], others: { words, unknown: 3 } },
    ]);
    const found = read(cases.map(({ rows, others }) => printed(rows, others)));
    cases.forEach(({ language, rows, others }, n) => {
      const { programs, byName, whole } = found[n];
      assert.deepEqual([cells(programs), byName.map(({ name }) => name), whole], [rows, ("byName" in others ? others.byName ?? [] : []).map(([name]) => name), true], `${language} ${n}`);
    });
  });

  const counted = (/** @type {ReturnType<typeof read>} */ found) => found.map(({ programs, byName, whole }) => [programs.length, byName.length, whole]);

  it("are not taken for all there is when a line of them cannot be read", () => {
    const lines = printed(SOME, { byName: NAMED });
    const close = (/** @type {string[]} */ these) => these.map((line) => line.replace(/ {2,}/g, " "));
    // The first one, one in the middle, and the last one.
    const shifted = ["7-Zip 26.05 (x64 edition) ", "Nsight ", "Notepad++ "].map((name) => lines.map((line) => line.replace(name, `${name} `)));
    const found = read([lines, ...shifted, close(lines), close(printed([], { byName: NAMED }))]);
    assert.deepEqual(counted(found), [[4, 1, true], [3, 1, false], [3, 1, false], [3, 1, false], [0, 0, false], [0, 0, false]]);
    [0, 2, 3].forEach((missing, n) => assert.deepEqual(cells(found[n + 1].programs), SOME.filter((_, at) => at !== missing)));
  });

  it("are told apart from what stands around them", () => {
    const lines = printed(SOME);
    // By chance its words begin where the columns do.
    const sentence = lines[2].replace("7zip.7zip", "verfügbar");
    assert.deepEqual(counted(read([["Die Quelle konnte nicht aktualisiert werden: winget", ...lines], [...lines, sentence], lines.slice(0, -1)])), [[4, 0, true], [4, 0, true], [4, 0, true]]);
  });

  // Without the network it goes on with the list it has. One line says so, and its exit code says that all went well.
  it("are not taken for new ones when it says first that it could not fetch its own, in whatever language", () => {
    const COMPLAINTS = ["Failed in attempting to update the source: winget", "Fehler beim Versuch, die Quelle zu aktualisieren: winget", "ソースを更新できませんでした: winget", "원본을 업데이트하지 못했습니다. winget", "尝试更新源失败： winget"];
    const NOTHING = "Es wurde kein installiertes Paket gefunden, das den Eingabekriterien entspricht.";
    const old = (/** @type {string[][]} */ ...lists) => read(lists).map((each) => each.old);
    assert.deepEqual(old(...COMPLAINTS.flatMap((line) => [[line, ...printed(SOME)], [line, NOTHING]])), COMPLAINTS.flatMap(() => [true, true]));
    // Its own name can be that of a program, or stand in what it says behind.
    assert.deepEqual(old(printed(SOME), printed([["App Installer", "Microsoft.AppInstaller", "1.6", "winget"]]), [...printed(SOME), "Das ist winget"], [NOTHING], ["Das ist nicht.winget", NOTHING]), [false, false, false, false, false]);
  });
});

/** The helper itself, with a winget that only says what is written down for it, and without a question of Windows. */
describe("the helper for updates on Windows", { skip: process.platform !== "win32" }, () => {
  /** The folder of the system for what comes from its store, and in it winget's own. @type {string} */ let apps, /** @type {string} */ program;
  /** Newer ones that are called like it: somebody else's, and one that only says it is Microsoft's. */
  const strangers = () => [join(apps, "stranger"), `${apps}-elsewhere`];
  before(() => {
    apps = mkdtempSync(join(tmpdir(), "sai-winget-apps-"));
    program = join(apps, "winget");
    for (const each of [program, ...strangers()]) mkdirSync(each);
    // It writes down what it was called with, and which one it is. The first line of a text of its is its exit code, and how long it takes.
    writeFileSync(join(program, "winget.cs"), `using System; using System.IO; using System.Text; using System.Threading; class P { static int Main(string[] a) {
      Console.OutputEncoding = new UTF8Encoding(false); string at = Environment.GetEnvironmentVariable("SAI_WINGET");
      File.AppendAllText(Path.Combine(at, "calls.txt"), string.Join(" ", a) + "\\n");
      File.AppendAllText(Path.Combine(at, "which.txt"), AppDomain.CurrentDomain.BaseDirectory + "\\n");
      int id = Array.IndexOf(a, "--id"), scope = Array.IndexOf(a, "--scope");
      string file = Path.Combine(at, (id < 0 ? "list-" : a[id + 1] + "-") + a[scope + 1] + ".txt");
      string[] text = File.ReadAllText(file, Encoding.UTF8).Split(new[] { '\\n' }, 2), first = text[0].Split(' ');
      if (first.Length > 1) Thread.Sleep(int.Parse(first[1]));
      if (first.Length > 2) File.WriteAllText(Path.Combine(at, "gone"), first[2]);
      Console.Write(text[1]); return int.Parse(first[0]); } }`);
    execFileSync(join(process.env["SystemRoot"] ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", `/out:${join(program, "winget.exe")}`, join(program, "winget.cs")]);
    for (const each of strangers()) copyFileSync(join(program, "winget.exe"), join(each, "winget.exe"));
  });
  after(() => { for (const each of [apps, strangers()[1]]) rmSync(each, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

  /** The whole output, with its exit code first and the wheel it turns meanwhile. @param {Row[]} rows @param {Parameters<typeof printed>[1]} [others] */
  const table = (rows, others) => `0\n\r   - \r   \\ \r${printed(rows, others).join("\r\n")}\r\n`;
  const NONE = "-1978335212\nEs wurde kein installiertes Paket gefunden, das den Eingabekriterien entspricht.\r\n";
  const WELL = "0 300\nErfolgreich installiert\r\n";
  /** @param {Record<string, string>} files */
  const says = (files) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, `${name}.txt`), text); };
  const installed = () => readFileSync(join(folder, "calls.txt"), "utf8").trim().split("\n").filter((each) => each.includes("--id")).map((each) => each.replace(/ --silent.*/, ""));

  /**
   * Its stand-ins for the system, which the copies it starts of itself know as well.
   * @param {{ refuses?: string, late?: string, newcomer?: "welcome" | "turned away", restart?: boolean, ofWindows?: string, looked?: string, winget?: string, culture?: string }} [there]
   *   refuses: what is thrown instead of starting something with administrator rights. late: the question of Windows stands open until there is this file.
   *   newcomer: an account answers it that never signed in there, so it has no package before it asks for one, and does it get that? looked: when Windows
   *   looked for updates of its own. culture: how dates are written there. There is no winget for the moment as long as there is a file `gone` with a number
   *   in it: so many times it is not found
   */
  const system = ({ refuses, late, newcomer, restart = false, ofWindows = "", looked = "[DateTime]::UtcNow.AddDays(-1)", winget = program, culture } = {}) => `
    $env:SAI_WINGET = '${folder}'
    ${culture ? `[Threading.Thread]::CurrentThread.CurrentCulture = '${culture}'` : ""}
    function Get-ItemProperty { [pscustomobject]@{ PackageRoot = '${apps}' } }
    function Add-AppxPackage { param([switch]$RegisterByFamilyName, $MainPackage) ${newcomer === "turned away" ? "throw 'no'" : `Add-Content '${folder}\\registered.txt' $MainPackage`} }
    function Get-AppxPackage { param($Name) Add-Content '${folder}\\modules.txt' $env:PSModulePath
      if ($env:SAI_NEWCOMER -and -not ((Test-Path '${folder}\\registered.txt') -and (Select-String -Quiet -SimpleMatch $Name '${folder}\\registered.txt'))) { return }
      if (Test-Path '${folder}\\gone') { $left = [int](Get-Content '${folder}\\gone') - 1; if ($left -lt 1) { Remove-Item '${folder}\\gone' } else { Set-Content '${folder}\\gone' $left }; return }
      [pscustomobject]@{ PublisherId = '8wekyb3d8bbwe'; InstallLocation = '${winget}'; Version = '1.30.0.0' }
      [pscustomobject]@{ PublisherId = 'abcdefghjkmnp'; InstallLocation = '${strangers()[0]}'; Version = '99.0.0.0' }
      [pscustomobject]@{ PublisherId = '8wekyb3d8bbwe'; InstallLocation = '${strangers()[1]}'; Version = '98.0.0.0' } }
    function New-Object { param([Parameter(Position=0)][string]$TypeName, [Parameter(Position=1)][object[]]$ArgumentList, [string]$ComObject)
      if ($TypeName -like '*NamedPipeServerStream') { $pipe = Microsoft.PowerShell.Utility\\New-Object @PSBoundParameters
        $pipe.GetAccessControl().GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { Add-Content '${folder}\\pipes.txt' "$($_.IdentityReference) $($_.PipeAccessRights)" }; return $pipe }
      if ($ComObject -like '*SystemInfo') { return [pscustomobject]@{ RebootRequired = $${restart} } }
      if ($ComObject -like '*AutoUpdate') { return [pscustomobject]@{ Results = [pscustomobject]@{ LastSearchSuccessDate = ${looked} } } }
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
      if ($Verb) { $env:SAI_NEWCOMER = '${newcomer ?? ""}' }
      $started = Microsoft.PowerShell.Management\\Start-Process $FilePath -WindowStyle Hidden -PassThru -ArgumentList "-NoProfile -ExecutionPolicy Bypass -Command . '${folder}\\system.ps1'; & $call"
      if ($Verb) { $env:SAI_NEWCOMER = ''; Set-Content '${folder}\\machine.pid' $started.Id } }`;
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

  it("tells what winget finds, what it leaves alone, and what Windows itself has to install", async () => {
    says({
      "list-machine": table([["7-Zip 26.06 (x64)", "7zip.7zip", "26.06", "26.07"], ["百度网盘", "Baidu.BaiduNetdisk", "< 7.1", "7.60.5"], ["Nsight", "Nvidia.Nsight", "7.2.5 (51704)", "7.3.0 (55624)"], ["Edge", "Microsoft.Edg…", "1", "2"]],
        { byName: [["Teams", "Microsoft.Teams", "1.0", "2.0"]], unknown: 1 }),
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
    const begun = await it.install(plan, { only: ["7zip.7zip", "Git.Git", "Zoom.Zoom", "astral-sh.uv", "DenoLand.Deno"] });
    const { startedAt, endedAt, ...run } = await ended;
    // By this the gateway knows which installation it was that somebody asked for.
    assert.deepEqual(begun, { started: true, total: 6, startedAt });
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
    // Of all that call themselves winget there, only Microsoft's own is started, and nobody else can listen to what its parts say to each other.
    assert.deepEqual(new Set(readFileSync(join(folder, "which.txt"), "utf8").trim().split("\n")), new Set([`${program}\\`]));
    const me = execFileSync(join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).trim().split(",").at(-1)?.replaceAll('"', "");
    assert.deepEqual(readFileSync(join(folder, "pipes.txt"), "utf8").trim().split(/\r?\n/).sort(), [me, "S-1-5-32-544", me, "S-1-5-32-544"].map((who) => `${who} FullControl`).sort());
    assert.equal(it.last?.state, "failed");
    assert.equal(existsSync(join(folder, "registered.txt")), false, "this account has what it needs");
  });

  // Who is no administrator there, a child for example, has one come, who types another name and password into the question.
  it("can be confirmed by an account that never signed in there, and has no winget of its own yet", async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": NONE, "Git.Git-machine": WELL });
    const it = real({ newcomer: "welcome" });
    const { plan } = await it.look();
    const ended = toItsEnd(it);
    assert.equal((await it.install(plan, {})).started, true);
    assert.equal((await ended).state, "done");
    assert.equal(readFileSync(join(folder, "registered.txt"), "utf8"), "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\r\nMicrosoft.Winget.Source_8wekyb3d8bbwe\r\n");
    rmSync(join(folder, "registered.txt"));
    await assert.rejects(real({ newcomer: "turned away" }).install(plan, {}), /did not begin.*\nThe account that confirmed it has no winget\./);
  });

  it("asks nobody for programs only this person has", async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": table([["uv", "astral-sh.uv", "0.13", "0.14"]]), "astral-sh.uv-user": WELL });
    const it = real({ refuses: SAYS_NO, restart: true });
    const { plan } = await it.look();
    const ended = toItsEnd(it);
    assert.equal((await it.install(plan, { only: ["astral-sh.uv"] })).started, true);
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
    assert.deepEqual(JSON.parse(said), { started: true, total: 2, startedAt: it.last?.startedAt });
    assert.deepEqual([it.last?.state, it.last?.percent], ["running", 0]);
    // While it goes on there is no second one.
    await assert.rejects(it.install(plan, {}), /being installed there already/);
    // Started anew in the meantime, the app tells its end all the same.
    const ended = toItsEnd(it);
    it.follow();
    assert.equal((await ended).state, "done");
    assert.equal(installed().length, 2);
  });

  // The computer went off in the middle of that one, and what it wrote down last is that it goes on. Nobody has said yes to this one yet.
  for (const before of ["running", "done", undefined]) it(`installs nothing when it was stopped before somebody confirmed it, and ${before ? `keeps what the one before wrote down (${before})` : "the first time nothing is written down"}`, async () => {
    says({ "list-machine": table([["Git", "Git.Git", "2.55", "2.56"]]), "list-user": NONE, "Git.Git-machine": WELL });
    const late = join(folder, "confirmed");
    const it = real({ late });
    if (before) write({ state: before, plan: "the one before", failed: [] });
    const was = before === "running" ? "interrupted" : before;
    assert.equal(it.last?.state, was);
    const { plan } = await it.look();
    const stop = new AbortController();
    const answer = it.install(plan, { signal: stop.signal });
    while (!existsSync(join(folder, "asked.txt"))) await sleep(50);
    assert.deepEqual([it.goesOn(), it.last?.state], [true, was], "while Windows asks nothing is being installed");
    stop.abort();
    assert.deepEqual(await answer, { started: false, password: "late" });
    // Windows does not take its question back, and somebody says yes to it.
    writeFileSync(late, "");
    while (it.goesOn()) await sleep(50);
    assert.deepEqual(installed(), []);
    assert.deepEqual([it.last?.plan, it.last?.state], before ? ["the one before", was] : [undefined, undefined]);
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
    assert.equal((await it.install(plan, {})).started, true);
    assert.deepEqual([(await ended).state, installed().length, existsSync(join(folder, "gone"))], ["done", 2, false]);
  });

  // A computer that was off for weeks does not know yet what there is.
  it("says when Windows itself has not looked for a while", async () => {
    says({ "list-machine": NONE, "list-user": NONE });
    const problem = async (/** @type {string} */ looked) => (await real({ looked }).look()).problem;
    const page = "The user can have it look on its page for them, in the settings there.";
    assert.equal(await problem("[DateTime]::UtcNow.AddDays(-2)"), undefined);
    assert.equal(await problem("[DateTime]'2026-01-02'"), `Windows last looked for updates of its own on 2026-01-02. ${page}`);
    // In Thailand that is the year 2569.
    assert.match(String((await real({ looked: "[DateTime]'2026-01-02'", culture: "th-TH" }).look()).problem), / on 2026-01-02\./);
    for (const never of ["$null", "[DateTime]'1899-12-30'"]) assert.equal(await problem(never), `Windows has never looked for updates of its own. ${page}`);
  });

  it("says what winget complains of, that it could not read all of it, and that there is none", async () => {
    const it = real();
    says({ "list-machine": NONE, "list-user": table([["Zoom", "Zoom.Zoom", "7.2", "7.3"], ["uv", "astral-sh.uv", "0.13", "0.14"]]).replace("uv  ", "uv ") });
    const some = await it.look();
    assert.deepEqual([some.packages.map(({ id }) => id), some.problem], [["Zoom.Zoom"], "Not every program on the list of winget could be read."]);
    const listed = table([["Zoom", "Zoom.Zoom", "7.2", "7.3"]]).replace("Name", "Fehler beim Versuch, die Quelle zu aktualisieren: winget\r\nName");
    for (const lists of [{ "list-machine": NONE, "list-user": listed }, { "list-machine": listed, "list-user": NONE }]) {
      says(lists);
      const before = await it.look();
      assert.deepEqual([before.packages.map(({ id }) => id), before.problem], [["Zoom.Zoom"], "winget could not fetch its list of new versions there and goes by the one from before."]);
    }
    says({ "list-machine": "-1978335230\nUnbekannter Parameter\n", "list-user": "-1978335230\nNoch einer\n" });
    assert.equal((await it.look()).problem, "winget: Unbekannter Parameter (-1978335230) winget: Noch einer (-1978335230)");
    await assert.rejects(it.install("p", {}), /did not begin.*\nwinget: Unbekannter Parameter/);
    const none = real({ winget: join(folder, "nowhere") });
    const { packages, problem } = await none.look();
    assert.deepEqual([packages, problem], [[], "winget is not installed there. It comes with the App Installer from the Microsoft Store."]);
    await assert.rejects(none.install("p", {}), /did not begin.*\nwinget is not installed there/);
  });
});
