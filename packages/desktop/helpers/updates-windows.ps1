# Updates on Windows for the StarlingAI app (src/updates/windows.mjs): the programs that winget can renew, and which updates
# Windows itself still has to install, which it does in its own settings.
#
#   look                     what there is, as one line of JSON
#   install <folder> <plan>  has the programs named on its input renewed, and says in one line whether that has begun
#   run <pipe>               renews them, started by the one before. It goes on without the app, which ends what it started
#                            itself, and writes down in <folder> how far it is
#   machine <pipe>           renews those of the whole computer, started by `run` with administrator rights, for which Windows
#                            asks the person. It looks for itself what there is and installs nothing else
#
# Every program is renewed to the version on the list, so what somebody approved is what comes.
param([string]$Task, [string]$Where, [string]$Plan)

# With administrator rights nothing may be loaded from a folder everybody can write to, and Documents is one.
$env:PSModulePath = "$PSHOME\Modules"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8

$NOTHING_FOUND = -1978335212
$ACCESS_DENIED = -2147024891
$RESTART_TO_FINISH = -1978334967
$RESTART_TO_BEGIN = -1978334966
# Its installer failed, which is often all it says when the program is open. The program is in use, a file of it is, another
# program uses it. The installer was cancelled.
$PERHAPS_OPEN = -1978335226, -1978334975, -1978334973, -1978334959, -1978334964
# An installer that waits for an answer nobody sees would wait for ever.
$ONE_PROGRAM_MS = 45 * 60 * 1000

function Write-Line($Answer) { [Console]::Out.WriteLine((ConvertTo-Json $Answer -Compress -Depth 6)); [Console]::Out.Flush() }

# ── The copies of this file, which talk through a pipe, one line of JSON at a time ─────────────────

# Starts one, and hands it what it needs.
function Start-Copy([string]$Task, $Given, [hashtable]$How = @{}) {
  $name = [guid]::NewGuid().ToString('N')
  $pipe = New-Object IO.Pipes.NamedPipeServerStream $name, 'InOut', 1, 'Byte', 'Asynchronous'
  Start-Process "$PSHOME\powershell.exe" @How -WindowStyle Hidden -ArgumentList "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$PSCommandPath`" $Task $name"
  if (-not $pipe.WaitForConnectionAsync().Wait(60000)) { throw "The part of it that does this ($Task) did not answer." }
  $other = Open-Ends $pipe
  Send-To $other $Given
  $other
}

function Connect-Caller([string]$Name) {
  # Whoever holds the other end must not be able to act with the rights of this one.
  $pipe = New-Object IO.Pipes.NamedPipeClientStream '.', $Name, 'InOut', 'None', 'Anonymous'
  $pipe.Connect(20000)
  Open-Ends $pipe
}

function Open-Ends($Pipe) { @{ pipe = $Pipe; reader = New-Object IO.StreamReader $Pipe, $utf8; writer = New-Object IO.StreamWriter $Pipe, $utf8 } }
function Send-To($Other, $News) { $Other.writer.WriteLine((ConvertTo-Json $News -Compress -Depth 6)); $Other.writer.Flush() }
# Nothing, when the other one is there no more.
function Read-From($Other) { try { $line = $Other.reader.ReadLine() } catch { }; if ($line) { ConvertFrom-Json $line } }

# ── winget ───────────────────────────────────────────────────────────────────

# Its own folder is one only the system writes to. The name `winget` leads through a folder of the person's.
function Find-Winget([switch]$ForAll) {
  $found = Get-AppxPackage Microsoft.DesktopAppInstaller -AllUsers:$ForAll | Where-Object { Test-Path "$($_.InstallLocation)\winget.exe" } | Sort-Object { [version]$_.Version } | Select-Object -Last 1
  if ($found) { "$($found.InstallLocation)\winget.exe" }
}

function Invoke-Winget([string[]]$Arguments, [switch]$ForAll, [int]$TimeoutMs = 120000) {
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.Arguments = ($Arguments | ForEach-Object { if ($_ -match '[\s"]') { "`"$($_ -replace '"')`"" } else { $_ } }) -join ' '
  $start.UseShellExecute = $false; $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = $utf8; $start.StandardErrorEncoding = $utf8
  # It can be among the programs. Renewed, it is put in its place once nobody uses the old one any more, somewhere else, and
  # for a dozen seconds there is none.
  for ($n = 1; ; $n++) {
    try { $start.FileName = Find-Winget -ForAll:$ForAll; $process = [Diagnostics.Process]::Start($start); break } catch { if ($n -ge 20) { throw }; Start-Sleep -Seconds 2 }
  }
  $output = $process.StandardOutput.ReadToEndAsync(); $errors = $process.StandardError.ReadToEndAsync()
  $ended = $process.WaitForExit($TimeoutMs)
  if (-not $ended) { try { $process.Kill() } catch { } }
  # A program that it started can hold these open after its end.
  $said = foreach ($each in $output, $errors) { if ($each.Wait(5000)) { $each.Result } }
  # What it draws over again and again, a bar or a wheel, is one line with returns in it: the last of it stands.
  $lines = @(($said -join "`n") -split "`n" | ForEach-Object { ($_.TrimEnd("`r") -split "`r")[-1].TrimEnd() } | Where-Object { $_ })
  @{ code = $(if ($ended) { $process.ExitCode }); lines = $lines }
}

# The tables in what it prints, each a list of rows with name, id, version and the version to be had. It has no other
# output for them, and its words are in the language of the system, so the columns are found by the line beneath the header.
function Read-Tables([string[]]$Lines) {
  $tables = New-Object Collections.ArrayList
  $columns = $null; $rows = $null
  for ($n = 0; $n -lt $Lines.Count; $n++) {
    $line = $Lines[$n]
    if ($n -gt 0 -and $line -match '^-{10,}$') {
      $columns = @([regex]::Matches($Lines[$n - 1], '(?<!\S)\S+') | ForEach-Object { $_.Index })
      $rows = New-Object Collections.ArrayList
      [void]$tables.Add($rows)
      continue
    }
    if (-not $columns -or $columns.Count -lt 4) { continue }
    # A name in Chinese or Japanese is twice as wide as it is long, so the columns behind it stand further left.
    for ($shift = 0; $shift -le 40; $shift++) {
      $at = @($columns[1..3] | ForEach-Object { $_ - $shift })
      if (@($at | Where-Object { $_ -lt 2 -or $_ -ge $line.Length -or $line[$_] -eq ' ' -or $line[$_ - 1] -ne ' ' }).Count -eq 0) { break }
    }
    if ($shift -gt 40) { continue }
    $end = if ($columns.Count -gt 4 -and $columns[4] - $shift -lt $line.Length) { $columns[4] - $shift } else { $line.Length }
    [void]$rows.Add(@{
      name = $line.Substring(0, $at[0]).Trim(); id = $line.Substring($at[0], $at[1] - $at[0]).Trim()
      from = $line.Substring($at[1], $at[2] - $at[1]).Trim(); to = $line.Substring($at[2], $end - $at[2]).Trim()
    })
  }
  , $tables
}

# The programs winget can renew: those of the whole computer, or those only this person has.
function Find-Programs([string]$Scope, [switch]$ForAll) {
  $asked = Invoke-Winget @('upgrade', '--source', 'winget', '--scope', $Scope, '--disable-interactivity') -ForAll:$ForAll
  $tables = Read-Tables $asked.lines
  # The one that comes with Windows 11 (1.6), and that cannot renew itself without administrator rights either.
  if ($asked.code -eq $ACCESS_DENIED -and $Scope -eq 'machine') { throw 'The winget there is too old to say which programs of the whole computer have updates. The Microsoft Store there renews it, as App Installer, and then a new look finds them.' }
  if ($asked.code -ne 0 -and $asked.code -ne $NOTHING_FOUND) { throw "winget: $(($asked.lines | Select-Object -Last 3) -join ' ') ($($asked.code))" }
  $first = if ($tables.Count -gt 0) { $tables[0] } else { @() }
  $whole = '^[\w.+-]+$'
  @{
    programs = @($first | Where-Object { $_.id -match $whole } | ForEach-Object { @{ scope = $Scope; id = $_.id; name = $_.name; from = $_.from; to = $_.to } })
    # An id that did not fit into its column names nothing.
    unnamed = @($first | Where-Object { $_.id -notmatch $whole } | ForEach-Object { $_.name })
    # The tables behind it are of programs that are only renewed when somebody names them.
    keptBack = @($tables | Select-Object -Skip 1 | ForEach-Object { $_ } | ForEach-Object { $_.name })
  }
}

# Those of the whole computer and the person's own, and what kept it from seeing them all: what it sees can be renewed all the same.
function Find-AllPrograms {
  $none = @{ programs = @(); unnamed = @(); keptBack = @() }
  if (-not (Find-Winget)) { return @{ machine = $none; user = $none; problem = @('winget is not installed there. It comes with the App Installer from the Microsoft Store.') } }
  $found = @{ problem = @() }
  foreach ($scope in 'machine', 'user') { try { $found[$scope] = Find-Programs $scope } catch { $found[$scope] = $none; $found.problem += "$_" } }
  $found
}

# Names exactly this list, whatever order it came in.
function Get-Plan($Programs) {
  $text = (@($Programs | ForEach-Object { "$($_.scope) $($_.id) $($_.from) $($_.to)" }) | Sort-Object -Culture '') -join "`n"
  $hash = [Security.Cryptography.SHA256]::Create().ComputeHash($utf8.GetBytes($text))
  -join ($hash | ForEach-Object { $_.ToString('x2') })
}

# ── Windows itself ───────────────────────────────────────────────────────────

# What it found the last time it looked, which it does every day: to have it look now takes two minutes. What its virus
# scanner fetches by itself several times a day is left out.
$VIRUS_LISTS = 'e0789628-ce08-4437-be74-2495b842f43b'
function Find-OfWindows {
  $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
  $searcher.Online = $false
  @($searcher.Search('IsInstalled=0 and IsHidden=0').Updates | Where-Object { @($_.Categories | ForEach-Object { $_.CategoryID }) -notcontains $VIRUS_LISTS } |
    ForEach-Object { @{ title = [string]$_.Title; optional = -not $_.AutoSelectOnWebSites } })
}

function Test-Restart { [bool](New-Object -ComObject Microsoft.Update.SystemInfo).RebootRequired }

# ── The tasks ────────────────────────────────────────────────────────────────

# The same program can be there twice: for the whole computer, and for this person.
function Get-Key($Program) { "$($Program.scope) $($Program.id)" }

# Renews one program after the other, and tells before each which one it is and after each what became of it.
function Update-Programs($Programs, [scriptblock]$Tell, [switch]$ForAll) {
  foreach ($each in $Programs) {
    & $Tell @{ begins = Get-Key $each }
    try {
      $ended = Invoke-Winget @('upgrade', '--id', $each.id, '--exact', '--source', 'winget', '--scope', $each.scope, '--version', $each.to,
        '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity') -ForAll:$ForAll -TimeoutMs $ONE_PROGRAM_MS
      $said = if ($null -eq $ended.code) { 'It did not end within 45 minutes.' } else { ($ended.lines | Select-Object -Last 2) -join ' ' }
    } catch { $ended = @{ code = $null }; $said = "$_" }
    & $Tell @{ ended = Get-Key $each; well = $ended.code -in 0, $RESTART_TO_FINISH; restart = $ended.code -in $RESTART_TO_FINISH, $RESTART_TO_BEGIN; perhapsOpen = $ended.code -in $PERHAPS_OPEN; said = $said }
  }
}

# What the app started, and ends when it is stopped there. Nothing is installed before the app has its answer.
function Invoke-Install {
  # A list within a list of PowerShell's comes out as something else, so the one on its input is handed on as the text it is.
  $run = Start-Copy 'run' @{ folder = $Where; plan = $Plan; only = [Console]::In.ReadToEnd() }
  $answer = Read-From $run
  if (-not $answer) { $answer = @{ error = 'not_started'; detail = 'The part of it that installs ended without a word.' } }
  Write-Line $answer
  if ($answer.started) { Send-To $run 'go'; $run.pipe.WaitForPipeDrain() }
}

function Invoke-Run {
  $app = Connect-Caller $Where
  $asked = Read-From $app
  $folder = $asked.folder; $machine = $null
  try {
    $wanted = ConvertFrom-Json $asked.only
    New-Item -ItemType Directory -Force $folder | Out-Null
    # Held for as long as this runs. The app sees by it that this goes on, also when it was started anew in the meantime.
    try { $lock = [IO.File]::Open("$folder\updates.lock", 'OpenOrCreate', 'ReadWrite', 'None') } catch { Send-To $app @{ error = 'running' }; return }
    $found = Find-AllPrograms
    $all = @($found.machine.programs); $own = @($found.user.programs)
    if ($all.Count + $own.Count -eq 0 -and $found.problem) { throw ($found.problem -join ' ') }
    if ((Get-Plan ($all + $own)) -ne $asked.plan) { Send-To $app @{ error = 'changed' }; return }
    $forAll = @($all | Where-Object { $null -eq $wanted -or $_.id -in $wanted }); $forOne = @($own | Where-Object { $null -eq $wanted -or $_.id -in $wanted })
    if ($forAll.Count -gt 0) {
      try { $machine = Start-Copy 'machine' @($forAll | ForEach-Object { @{ id = $_.id; from = $_.from; to = $_.to } }) @{ Verb = 'RunAs' } } catch {
        # The words of the system for it, in its language: that is all Start-Process hands on.
        if ("$_".Contains((New-Object ComponentModel.Win32Exception 1223).Message)) { Send-To $app @{ error = 'closed' }; return }
        throw
      }
      $first = Read-From $machine
      if (-not $first.ready) { Send-To $app $(if ($first.error) { $first } else { @{ error = 'not_started'; detail = 'The part of it with administrator rights ended without a word.' } }); return }
    }
  } catch { Send-To $app @{ error = 'not_started'; detail = "$_" }; return }

  $programs = $forAll + $forOne
  $run = @{
    state = 'running'; plan = $asked.plan; startedAt = [DateTime]::UtcNow.ToString('o'); total = $programs.Count; percent = 0; step = 'install'
    packages = @($programs | ForEach-Object { @{ id = $_.id; name = $_.name; from = $_.from; to = $_.to } })
  }
  $kept = "$folder\updates.json"
  $write = {
    param([string]$Text)
    [IO.File]::WriteAllText("$folder\updates.new", $Text, $utf8)
    # Somebody may be reading it: the app, or a virus scanner.
    for ($n = 0; $n -lt 30; $n++) {
      try { if (Test-Path $kept) { [IO.File]::Replace("$folder\updates.new", $kept, [NullString]::Value) } else { [IO.File]::Move("$folder\updates.new", $kept) }; break } catch { Start-Sleep -Milliseconds 100 }
    }
  }
  # Written down before the app is answered, which then follows it. It was stopped there when it does not say so: then it stays as it was.
  $before = if (Test-Path $kept) { [IO.File]::ReadAllText($kept, $utf8) }
  & $write (ConvertTo-Json $run -Compress -Depth 6)
  try { Send-To $app @{ started = $true; total = $programs.Count } } catch { }
  if ((Read-From $app) -ne 'go') { if ($before) { & $write $before } else { Remove-Item $kept -Force }; return }

  $names = @{}; $programs | ForEach-Object { $names[(Get-Key $_)] = $_.name }
  $at = @{ through = 0; failed = @(); perhapsOpen = @(); said = @(); restartFor = @() }
  $tell = {
    param($news)
    if ($news.begins) { $run.package = $names[$news.begins] }
    if ($news.ended) {
      $at.through += 1
      $run.percent = [int][math]::Floor(100 * $at.through / $run.total)
      if (-not $news.well) { $at.failed += $names[$news.ended]; $at.said += "$($names[$news.ended]): $($news.said)" }
      if ($news.perhapsOpen) { $at.perhapsOpen += $names[$news.ended] }
      if ($news.restart) { $at.restartFor += $names[$news.ended] }
    }
    & $write (ConvertTo-Json $run -Compress -Depth 6)
  }
  if ($machine) {
    try { Send-To $machine 'go' } catch { }
    while ($news = Read-From $machine) { & $tell $news }
    # It ended before its time: what it did not come to is not renewed.
    foreach ($each in $forAll | Select-Object -Skip $at.through) { & $tell @{ ended = Get-Key $each; well = $false; said = 'It was not reached.' } }
  }
  Update-Programs $forOne $tell

  $needed = $at.restartFor.Count -gt 0
  try { $needed = $needed -or (Test-Restart) } catch { }
  foreach ($each in 'package', 'percent', 'step') { $run.Remove($each) }
  $run.state = if ($at.failed.Count -gt 0) { 'failed' } else { 'done' }
  $run.failed = $at.failed; $run.perhapsOpen = $at.perhapsOpen; $run.endedAt = [DateTime]::UtcNow.ToString('o'); $run.restart = @{ needed = $needed; for = $at.restartFor }
  if ($at.said.Count -gt 0) { $run.detail = $at.said -join "`n" }
  & $write (ConvertTo-Json $run -Compress -Depth 6)
  $lock.Close()
}

function Invoke-Machine {
  $caller = Connect-Caller $Where
  try {
    $wanted = Read-From $caller
    if (-not (Find-Winget -ForAll)) { Send-To $caller @{ error = 'not_started'; detail = 'The account that confirmed it has no winget.' }; return }
    $programs = @((Find-Programs 'machine' -ForAll).programs | Where-Object { $there = $_; @($wanted | Where-Object { $_.id -eq $there.id -and $_.from -eq $there.from -and $_.to -eq $there.to }).Count -gt 0 })
    if ($programs.Count -eq 0 -or $programs.Count -ne $wanted.Count) { Send-To $caller @{ error = 'changed' }; return }
    Send-To $caller @{ ready = $true }
  } catch { Send-To $caller @{ error = 'not_started'; detail = "$_" }; return }
  if ((Read-From $caller) -ne 'go') { return }
  # When nobody is there any more to be told, it ends with the program it is at.
  Update-Programs $programs { param($news) Send-To $caller $news } -ForAll
}

function Invoke-Look {
  $found = Find-AllPrograms
  $all = $found.machine; $own = $found.user; $problem = $found.problem
  $unnamed = @($all.unnamed + $own.unnamed)
  if ($unnamed.Count -gt 0) { $problem += "winget did not print the whole id of $($unnamed -join ', ')." }
  $ofWindows = @(); $restart = $false
  try { $ofWindows = Find-OfWindows; $restart = Test-Restart } catch { $problem += "Windows does not say which updates of its own it has: $_" }
  $answer = @{
    plan = Get-Plan ($all.programs + $own.programs)
    packages = @($all.programs + $own.programs | ForEach-Object { @{ id = $_.id; name = $_.name; from = $_.from; to = $_.to; forAll = $_.scope -eq 'machine' } })
    keptBack = @($all.keptBack + $own.keptBack); ofWindows = @($ofWindows)
    restart = @{ needed = $restart; for = @() }
  }
  if ($problem.Count -gt 0) { $answer.problem = $problem -join ' ' }
  Write-Line $answer
}

switch ($Task) {
  'look' { Invoke-Look }
  'install' { Invoke-Install }
  'run' { Invoke-Run }
  'machine' { Invoke-Machine }
  default { throw "There is no task '$Task'." }
}
