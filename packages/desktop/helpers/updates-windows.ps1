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
  # For this person and administrators: anybody else who is signed in could take the one place there is, and it would wait for ever.
  $forWhom = New-Object IO.Pipes.PipeSecurity
  foreach ($who in [Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.Principal.SecurityIdentifier]'S-1-5-32-544') {
    $forWhom.AddAccessRule((New-Object IO.Pipes.PipeAccessRule $who, 'FullControl', 'Allow'))
  }
  $pipe = New-Object IO.Pipes.NamedPipeServerStream $name, 'InOut', 1, 'Byte', 'Asynchronous', 0, 0, $forWhom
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

# Microsoft's, in the folder that only the system writes to. The name `winget` leads through a folder of the person's, and a package
# called like this one can be somebody else's.
$MICROSOFT = '8wekyb3d8bbwe'
function Find-Winget {
  $root = "$((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Appx').PackageRoot)\"
  $found = Get-AppxPackage Microsoft.DesktopAppInstaller |
    Where-Object { $_.PublisherId -eq $MICROSOFT -and "$($_.InstallLocation)".StartsWith($root, 'OrdinalIgnoreCase') -and (Test-Path "$($_.InstallLocation)\winget.exe") } |
    Sort-Object { [version]$_.Version } | Select-Object -Last 1
  if ($found) { "$($found.InstallLocation)\winget.exe" }
}

function Invoke-Winget([string[]]$Arguments, [int]$TimeoutMs = 120000) {
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.Arguments = ($Arguments | ForEach-Object { if ($_ -match '[\s"]') { "`"$($_ -replace '"')`"" } else { $_ } }) -join ' '
  $start.UseShellExecute = $false; $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = $utf8; $start.StandardErrorEncoding = $utf8
  # It can be among the programs. Renewed, it is put in its place once nobody uses the old one any more, somewhere else, and
  # for a dozen seconds there is none.
  for ($n = 1; ; $n++) {
    try { $start.FileName = Find-Winget; $process = [Diagnostics.Process]::Start($start); break } catch { if ($n -ge 20) { throw }; Start-Sleep -Seconds 2 }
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

# What stands in each column of the screen. A Chinese, Japanese or Korean character takes two, and has nothing in the second.
$WIDE = '^([\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]|[\uD83C-\uD83E\uD840-\uD8BF])'
function Get-Columns([string]$Line) {
  $each = [Globalization.StringInfo]::GetTextElementEnumerator($Line)
  while ($each.MoveNext()) { $each.Current; if ($each.Current -match $WIDE) { '' } }
}
function Test-Begins($Columns, [int]$At) { $Columns[$At] -and $Columns[$At] -ne ' ' -and $Columns[$At - 1] -eq ' ' }

# It has no other output for what it finds than tables, in the language of the system. So nothing here goes by its words: a table
# is known by the line beneath its header, a row by its id, and what did not fit into its column ends like this.
$A_RULE = '^-{10,}$'
$AN_ID = '^[^\s.\\/:*?"<>|\u2026]+(\.[^\s.\\/:*?"<>|\u2026]+)+$'
$CUT_SHORT = '\u2026$'

# The rows of the table with this line, and which line is the last of them.
function Read-Table([string[]]$Lines, [int]$Rule) {
  $header = @(Get-Columns $Lines[$Rule - 1])
  $table = @{ rows = @(); last = $Rule }
  for ($n = $Rule + 1; $n -lt $Lines.Count -and $Lines[$n] -notmatch $A_RULE; $n++) {
    $row = @(Get-Columns $Lines[$n])
    # Where the header and the first row that can be read both begin something. A title alone can have two words.
    if ($table.rows.Count -eq 0) { $starts = @(1..$header.Count | Where-Object { (Test-Begins $header $_) -and (Test-Begins $row $_) } | Select-Object -First 3) }
    if (@($starts | Where-Object { Test-Begins $row $_ }).Count -lt 3) { continue }
    $from = @(0) + $starts; $to = $starts + $row.Count
    $name, $id, $old, $new = 0..3 | ForEach-Object { (-join $row[$from[$_]..($to[$_] - 1)]).Trim() }
    if ($id -match $AN_ID -or $id -match $CUT_SHORT) { $table.rows += @{ name = $name; id = $id; from = $old; to = $new }; $table.last = $n }
  }
  $table
}

# The programs it renews, those it renews only when somebody names them, whether that is all of them, and whether it knows of new
# versions only from before: when it cannot fetch its list it goes on with the one it has.
function Read-Programs([string[]]$Lines) {
  $rules = @(1..$Lines.Count | Where-Object { $Lines[$_] -match $A_RULE })
  # It says so before everything else, and in every language that ends with the name of the source.
  $first = @($Lines | Select-Object -First $(if ($rules) { $rules[0] - 1 } else { $Lines.Count }))
  $list = @{ programs = @(); byName = @(); whole = $true; old = @($first -match '(^|\s)winget$').Count -gt 0 }
  $count = $null
  foreach ($rule in $rules) {
    $table = Read-Table $Lines $rule
    # Behind the first ones stands how many it has listed in all: in the first line without an id, which a row that could not be
    # read has as well. When it tells how many others there are, it names an option for them.
    $behind = "$($Lines | Select-Object -Skip ($table.last + 1) | Where-Object { $_ -notmatch '\S\.\S' } | Select-Object -First 1)"
    $counted = $null -eq $count -and $behind -notmatch '--include-' -and $behind -match '(?<![\w.])(\d{1,6})(?!\w|\.\w)'
    if ($counted) { $count = [int]$Matches[1] }
    if ($counted -or $rule -eq 1) { $list.programs = $table.rows } else { $list.byName += $table.rows }
    if ($table.rows.Count -eq 0) { $list.whole = $false }
  }
  if ($null -ne $count -and $count -ne $list.programs.Count + $list.byName.Count) { $list.whole = $false }
  $list
}

# The programs winget can renew: those of the whole computer, or those only this person has.
function Find-Programs([string]$Scope) {
  $asked = Invoke-Winget @('upgrade', '--source', 'winget', '--scope', $Scope, '--disable-interactivity')
  # The one that comes with Windows 11 (1.6), and that cannot renew itself without administrator rights either.
  if ($asked.code -eq $ACCESS_DENIED -and $Scope -eq 'machine') { throw 'The winget there is too old to say which programs of the whole computer have updates. The Microsoft Store there renews it, as App Installer, and then a new look finds them.' }
  if ($asked.code -ne 0 -and $asked.code -ne $NOTHING_FOUND) { throw "winget: $(($asked.lines | Select-Object -Last 3) -join ' ') ($($asked.code))" }
  $list = Read-Programs $asked.lines
  @{
    programs = @($list.programs | Where-Object { $_.id -notmatch $CUT_SHORT -and $_.to -notmatch $CUT_SHORT } | ForEach-Object { @{ scope = $Scope; id = $_.id; name = $_.name; from = $_.from; to = $_.to } })
    # What did not fit into its column names nothing.
    unnamed = @($list.programs | Where-Object { $_.id -match $CUT_SHORT -or $_.to -match $CUT_SHORT } | ForEach-Object { $_.name })
    keptBack = @($list.byName | ForEach-Object { $_.name }); whole = $list.whole; old = $list.old
  }
}

# Those of the whole computer and the person's own, and what kept it from seeing them all: what it sees can be renewed all the same.
function Find-AllPrograms {
  $none = @{ programs = @(); unnamed = @(); keptBack = @(); whole = $true; old = $false }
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

# Nothing, when it looked in the last days. A computer that was off for weeks does not know yet what there is.
function Get-OldLook {
  $at = (New-Object -ComObject Microsoft.Update.AutoUpdate).Results.LastSearchSuccessDate
  if ($at -gt [DateTime]::UtcNow.AddDays(-3)) { return }
  "Windows $(if ($at.Year -gt 2000) { "last looked for updates of its own on $($at.ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture))" } else { 'has never looked for updates of its own' }). The user can have it look on its page for them, in the settings there."
}

function Test-Restart { [bool](New-Object -ComObject Microsoft.Update.SystemInfo).RebootRequired }

# ── The tasks ────────────────────────────────────────────────────────────────

# The same program can be there twice: for the whole computer, and for this person.
function Get-Key($Program) { "$($Program.scope) $($Program.id)" }

# Renews one program after the other, and tells before each which one it is and after each what became of it.
function Update-Programs($Programs, [scriptblock]$Tell) {
  foreach ($each in $Programs) {
    & $Tell @{ begins = Get-Key $each }
    try {
      $ended = Invoke-Winget @('upgrade', '--id', $each.id, '--exact', '--source', 'winget', '--scope', $each.scope, '--version', $each.to,
        '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity') -TimeoutMs $ONE_PROGRAM_MS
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
  $kept = "$folder\updates.json"
  $write = {
    param([string]$Text)
    [IO.File]::WriteAllText("$folder\updates.new", $Text, $utf8)
    # Somebody may be reading it: the app, or a virus scanner.
    for ($n = 0; $n -lt 30; $n++) {
      try { if (Test-Path $kept) { [IO.File]::Replace("$folder\updates.new", $kept, [NullString]::Value) } else { [IO.File]::Move("$folder\updates.new", $kept) }; break } catch { Start-Sleep -Milliseconds 100 }
    }
  }
  try {
    $wanted = ConvertFrom-Json $asked.only
    New-Item -ItemType Directory -Force $folder | Out-Null
    # Held for as long as this runs. The app sees by it that this goes on, also when it was started anew in the meantime.
    try { $lock = [IO.File]::Open("$folder\updates.lock", 'OpenOrCreate', 'ReadWrite', 'None') } catch { Send-To $app @{ error = 'running' }; return }
    $before = if (Test-Path $kept) { [IO.File]::ReadAllText($kept, $utf8) }
    # One that was cut off says that it still goes on. That would be taken for this one, for as long as Windows asks.
    if ("$before".Contains('"state":"running"')) { $before = $before.Replace('"state":"running"', '"state":"interrupted"'); & $write $before }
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
  # Written down before the app is answered, which then follows it. It was stopped there when it does not say so: then it stays as it was.
  & $write (ConvertTo-Json $run -Compress -Depth 6)
  try { Send-To $app @{ started = $true; total = $programs.Count; startedAt = $run.startedAt } } catch { }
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
    # Somebody else can have said yes, with an account of their own. One that has never signed in there has neither winget nor its list
    # of programs, and may not use those of others. Windows has both already, and gives them to an account that asks for them by name.
    foreach ($each in 'Microsoft.DesktopAppInstaller', 'Microsoft.Winget.Source') {
      if (-not (Get-AppxPackage $each)) { try { Add-AppxPackage -RegisterByFamilyName -MainPackage "$($each)_$MICROSOFT" } catch { } }
    }
    if (-not (Find-Winget)) { Send-To $caller @{ error = 'not_started'; detail = 'The account that confirmed it has no winget.' }; return }
    $programs = @((Find-Programs 'machine').programs | Where-Object { $there = $_; @($wanted | Where-Object { $_.id -eq $there.id -and $_.from -eq $there.from -and $_.to -eq $there.to }).Count -gt 0 })
    if ($programs.Count -eq 0 -or $programs.Count -ne $wanted.Count) { Send-To $caller @{ error = 'changed' }; return }
    Send-To $caller @{ ready = $true }
  } catch { Send-To $caller @{ error = 'not_started'; detail = "$_" }; return }
  if ((Read-From $caller) -ne 'go') { return }
  # When nobody is there any more to be told, it ends with the program it is at.
  Update-Programs $programs { param($news) Send-To $caller $news }
}

function Invoke-Look {
  $found = Find-AllPrograms
  $all = $found.machine; $own = $found.user; $problem = $found.problem
  $unnamed = @($all.unnamed + $own.unnamed)
  if ($unnamed.Count -gt 0) { $problem += "winget did not print the whole id of $($unnamed -join ', ')." }
  if (-not ($all.whole -and $own.whole)) { $problem += 'Not every program on the list of winget could be read.' }
  if ($all.old -or $own.old) { $problem += 'winget could not fetch its list of new versions there and goes by the one from before.' }
  $ofWindows = @(); $restart = $false
  try { $ofWindows = Find-OfWindows; $restart = Test-Restart; $problem += @(Get-OldLook) } catch { $problem += "Windows does not say which updates of its own it has: $_" }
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
