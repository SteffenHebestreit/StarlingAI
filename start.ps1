# StarlingAI - one-click launcher (Windows).
#
# The ONLY prerequisite is Docker Desktop. This script needs no Node, no pnpm,
# and no manual config: it runs the guided setup wizard inside a throwaway
# Docker container on first run, then builds and starts the whole stack and
# opens the dashboard. Double-click start.bat, or run:  powershell -File start.ps1
#
# Only ASCII in this file: Windows PowerShell 5.1 reads it in the system's code page,
# where a byte of a dash is a closing quote, and then runs nothing of it.
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

function Section($m) { Write-Host "`n=== $m ===" -ForegroundColor Cyan }
function Ok($m)      { Write-Host "OK  $m" -ForegroundColor Green }
function Warn($m)    { Write-Host "!!  $m" -ForegroundColor Yellow }
# A program's output redirected in Windows PowerShell 5.1: each line it writes to stderr (a warning
# of docker info, say) becomes an error of this script and ends it under "Stop".
function Succeeds([scriptblock]$Command) { $ErrorActionPreference = "Continue"; & $Command *> $null; return $LASTEXITCODE -eq 0 }
function OutputOf([scriptblock]$Command) { $ErrorActionPreference = "Continue"; return (& $Command 2>$null | Out-String).Trim() }

Write-Host "`n  StarlingAI launcher" -ForegroundColor White

# -- 1. Docker present + running ----------------------------------------------
Section "Checking Docker"
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Warn "Docker is not installed."
  Write-Host "Install Docker Desktop, then run this again: https://www.docker.com/products/docker-desktop/"
  Start-Process "https://www.docker.com/products/docker-desktop/"
  Read-Host "Press Enter to close"; exit 1
}
if (-not (Succeeds { docker info })) {
  Warn "Docker is installed but not running. Start Docker Desktop, wait for it to go green, then run this again."
  Read-Host "Press Enter to close"; exit 1
}
Ok "Docker is ready"

# Host path for sandbox/sub-container bind mounts (mirrors scripts/sai.mjs).
$env:SAI_WORKSPACE_MOUNT_SOURCE = $PSScriptRoot
# The docker-socket-proxy takes a bind only from a drive or a Linux path (scripts/workspace-mount-warning.mjs).
if ($PSScriptRoot -match '^\\\\') {
  Warn "This folder is on a network path ($PSScriptRoot), and the gateway runs no container with a folder from there: every shell command, script, git call and served app fails. Move it to a local drive such as C:. To keep it inside WSL, start it there, with a Docker Engine that is installed there too."
}

# -- 2. Port preflight - name conflicts up front instead of a raw bind error ---
# Non-fatal: a busy port is expected if StarlingAI is already running.
Section "Checking ports"
foreach ($p in 3001, 3002, 8765) {
  $busy = $false
  try { if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) { $busy = $true } } catch {}
  if ($busy) { Warn "Port $p is already in use - if StarlingAI isn't already running, free it or the stack can't bind." }
}

# -- 3. First-run guided setup (inside Docker - no host Node needed) -----------
$configured = Test-Path ".env"
# An .env the setup has not written, copied from .env.example, say, on a machine that never started.
if ($configured -and -not (Test-Path "starlingai.json") -and -not (Select-String -Path ".env" -Pattern '^SAI_MODEL_BACKEND=' -Quiet)) { $configured = $false }
if (-not $configured) {
  Section "First-run setup"
  Write-Host "Launching the guided setup wizard..."
  & docker run --rm -it --add-host=host.docker.internal:host-gateway -v "${PSScriptRoot}:/work" -w /work node:22-alpine node scripts/setup-wizard.mjs
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path ".env")) {
    Warn "Setup did not complete. Run the launcher again to retry."
    Read-Host "Press Enter to close"; exit 1
  }
} else {
  Ok "Already configured (.env present) - skipping setup"
  # A service added since the setup needs its token, or it restarts without end.
  & docker run --rm -v "${PSScriptRoot}:/work" -w /work node:22-alpine node scripts/internal-tokens.mjs
}
# starlingai.json, from config/ and workspace/, on every start: an update brings its configuration along.
& docker run --rm --add-host=host.docker.internal:host-gateway -v "${PSScriptRoot}:/work" -w /work node:22-alpine node scripts/launcher-config.mjs
if ($LASTEXITCODE -ne 0) {
  Warn "Without a configuration nothing can start. Correct what is named above, then run the launcher again."
  Read-Host "Press Enter to close"; exit 1
}

# -- 4. Compose file stack (Ollama overlay + opt-in RAG/GPU) -------------------
$backend = ""
$m = Select-String -Path ".env" -Pattern '^SAI_MODEL_BACKEND=(.*)$' -ErrorAction SilentlyContinue
if ($m) { $backend = $m.Matches[0].Groups[1].Value.Trim() }
$composeFiles = @("-f", "docker-compose.yml")
$profileArgs = @()
if ($backend -eq "ollama") {
  $composeFiles += @("-f", "docker-compose.ollama.yml")
  Ok "Local model backend (Ollama) - model is pulled automatically on first start"
}
# Document-RAG (engram + reranker) is opt-in - the reranker reserves a GPU, so it
# is OFF unless SAI_ENABLE_RAG is set. Add the GPU overlay only when a GPU exists.
$rag = ""
$rm = Select-String -Path ".env" -Pattern '^SAI_ENABLE_RAG=(.*)$' -ErrorAction SilentlyContinue
if ($rm) { $rag = $rm.Matches[0].Groups[1].Value.Trim() }
if ($rag -match '^(1|true|yes|on)$') {
  $profileArgs += @("--profile", "rag")
  $hasGpu = $false
  if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { $hasGpu = Succeeds { nvidia-smi -L } }
  if ($hasGpu) { $composeFiles += @("-f", "docker-compose.gpu.yml"); Ok "Document-RAG enabled - GPU detected (reranker on GPU)" }
  else { Ok "Document-RAG enabled - no GPU, reranker on CPU" }
}
# A docker-compose.override.yml goes last (as in scripts/compose-files.mjs): Compose reads it on
# its own only when it is given no -f.
if (Test-Path -LiteralPath "docker-compose.override.yml" -PathType Leaf) {
  $composeFiles += @("-f", "docker-compose.override.yml")
  Ok "docker-compose.override.yml found - loaded last, after docker-compose.yml"
}

# -- 5. Build + start ---------------------------------------------------------
Section "Building and starting StarlingAI"
Write-Host "First run builds the images and can take several minutes. Subsequent starts are fast." -ForegroundColor DarkGray
# The gateway starts these two itself, on demand, so "up" builds neither.
& docker compose @composeFiles --profile build-only build agent-worker sandbox
# The server for the Blender open on this computer (docs/blender.md) is a third one.
if ($LASTEXITCODE -eq 0 -and (Select-String -Path ".env" -Pattern '^SAI_BLENDER_DESKTOP=\s*(1|true|yes|on)\s*$' -Quiet)) {
  & docker compose @composeFiles --profile blender build blender-mcp
}
if ($LASTEXITCODE -eq 0) { & docker compose @composeFiles @profileArgs up -d --build }
if ($LASTEXITCODE -ne 0) {
  Warn "Startup failed. Scroll up for the error, fix it, then run the launcher again."
  Read-Host "Press Enter to close"; exit 1
}
Ok "All services are starting"

# -- 6. Wait for the gateway to be healthy BEFORE opening the browser ---------
Section "Waiting for the gateway"
Write-Host "First start can take a minute while images build and services come up." -ForegroundColor DarkGray
$ready = $false
for ($i = 0; $i -lt 80; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "http://localhost:8765/healthz" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    if ($r.StatusCode -eq 200) { $ready = $true; break }
  } catch {}
  Write-Host "." -NoNewline; Start-Sleep -Seconds 3
}
Write-Host ""
if ($ready) { Ok "Gateway is healthy" } else { Warn "Gateway not healthy yet (~4 min). It may still be coming up - check: docker compose logs -f gateway" }

# -- 7. Open the dashboard (auto-signed-in via a freshly-minted token) --------
# Re-mint every start so a returning user is never locked out by an expired token.
Section "Dashboard login"
$token = ""
try { $token = OutputOf { docker run --rm -v "${PSScriptRoot}:/work" -w /work node:22-alpine node scripts/gen-token.mjs --ttl 30d } } catch {}
$url = if ($token) { "http://localhost:3001/?token=$token" } else { "http://localhost:3001" }
Write-Host $url
Start-Process $url
Write-Host "`nStarlingAI is up.  Dashboard: http://localhost:3001  |  Tutorials: http://localhost:3002" -ForegroundColor Green
Write-Host "To stop it later:  docker compose down`n" -ForegroundColor DarkGray
