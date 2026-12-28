#!/usr/bin/env bash
# StarlingAI — one-click launcher (macOS / Linux).
#
# The ONLY prerequisite is Docker. No Node, no pnpm, no manual config: the
# guided setup wizard runs inside a throwaway Docker container on first run,
# then the whole stack is built, started, and the dashboard opens.
set -euo pipefail
cd "$(dirname "$0")"

cyan="\033[36m"; green="\033[32m"; yellow="\033[33m"; gray="\033[2m"; reset="\033[0m"
section() { printf "\n${cyan}=== %s ===${reset}\n" "$1"; }
ok()      { printf "${green}OK  %s${reset}\n" "$1"; }
warn()    { printf "${yellow}!!  %s${reset}\n" "$1"; }

printf "\n  StarlingAI launcher\n"

open_url() {
  if command -v open >/dev/null 2>&1; then open "$1"            # macOS
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$1"  # Linux
  else printf "Open this in your browser: %s\n" "$1"; fi
}

# ── 1. Docker present + running ──────────────────────────────────────────────
section "Checking Docker"
if ! command -v docker >/dev/null 2>&1; then
  warn "Docker is not installed."
  echo "Install Docker Desktop / Docker Engine, then run this again: https://www.docker.com/products/docker-desktop/"
  open_url "https://www.docker.com/products/docker-desktop/" || true
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  warn "Docker is installed but not running. Start Docker, then run this again."
  exit 1
fi
ok "Docker is ready"

# ── 2. Port preflight — name conflicts up front instead of a raw bind error ───
# Non-fatal: a busy port is expected if StarlingAI is already running.
section "Checking ports"
# A successful TCP connect to the port means something is already listening.
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in 3001 3002 8765; do
  if port_busy "$p"; then
    warn "Port $p is already in use — if StarlingAI isn't already running, free it (or set the matching port) or the stack can't bind."
  fi
done

# ── 3. First-run guided setup (inside Docker — no host Node needed) ───────────
configured=1
[ -f .env ] || configured=""
# An .env the setup has not written, copied from .env.example, say, on a machine that never started.
if [ ! -f starlingai.json ] && [ -r .env ] && ! grep -q '^SAI_MODEL_BACKEND=' .env; then configured=""; fi
if [ -z "$configured" ]; then
  section "First-run setup"
  echo "Launching the guided setup wizard..."
  # It asks the model server what it has: on Linux only this option gives it the name of this computer.
  docker run --rm -it --add-host=host.docker.internal:host-gateway -v "$PWD:/work" -w /work node:26-alpine node scripts/setup-wizard.mjs
  if [ ! -f .env ]; then
    warn "Setup did not complete. Run the launcher again to retry."
    exit 1
  fi
else
  ok "Already configured (.env present) — skipping setup"
fi
# On Linux an .env from a setup before v0.54.1 is root's, and nobody else can read it.
if [ ! -r .env ]; then
  docker run --rm -v "$PWD:/work" -w /work node:26-alpine node scripts/folder-owner.mjs
fi
if [ ! -r .env ]; then
  warn "You cannot read .env: it belongs to another user, and so does this folder. Run this, then start again:  sudo chown \"$(id -un)\" .env"
  exit 1
fi
# A service added since the setup needs its token, or it restarts without end.
docker run --rm -v "$PWD:/work" -w /work node:26-alpine node scripts/internal-tokens.mjs
# starlingai.json, from config/ and workspace/, on every start: an update brings its configuration along.
docker run --rm --add-host=host.docker.internal:host-gateway -v "$PWD:/work" -w /work node:26-alpine node scripts/launcher-config.mjs

# ── 4. Compose file stack (Ollama overlay + opt-in RAG/GPU) ───────────────────
backend="$(sed -n 's/^SAI_MODEL_BACKEND=//p' .env | head -n1 | tr -d '[:space:]')"
compose_files=(-f docker-compose.yml)
profile_args=()
if [ "$backend" = "ollama" ]; then
  compose_files+=(-f docker-compose.ollama.yml)
  ok "Local model backend (Ollama) — model is pulled automatically on first start"
fi
# Document-RAG (engram + reranker) is opt-in — the reranker reserves a GPU, so it
# is OFF unless SAI_ENABLE_RAG is set. Add the GPU overlay only when a GPU exists.
rag="$(sed -n 's/^SAI_ENABLE_RAG=//p' .env | head -n1 | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
case "$rag" in
  1|true|yes|on)
    profile_args+=(--profile rag)
    if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
      compose_files+=(-f docker-compose.gpu.yml); ok "Document-RAG enabled — GPU detected (reranker on GPU)"
    else
      ok "Document-RAG enabled — no GPU, reranker on CPU"
    fi
    ;;
esac
# A docker-compose.override.yml goes last (as in scripts/compose-files.mjs): Compose reads it on
# its own only when it is given no -f.
if [ -f docker-compose.override.yml ]; then
  compose_files+=(-f docker-compose.override.yml)
  ok "docker-compose.override.yml found — loaded last, after docker-compose.yml"
fi

# Host path for sandbox/sub-container bind mounts (mirrors scripts/sai.mjs).
export SAI_WORKSPACE_MOUNT_SOURCE="$PWD"
# Inside WSL, Docker Desktop's engine has another name for this folder than its command line
# (scripts/workspace-mount-warning.mjs).
if grep -qi microsoft /proc/version 2>/dev/null && [ "$(docker info --format '{{.OperatingSystem}}')" = "Docker Desktop" ]; then
  export SAI_PROXY_WORKSPACE_SOURCE="$PWD"
  case "$PWD" in
    /mnt/[a-z]/*) export SAI_WORKSPACE_MOUNT_SOURCE="/run/desktop/mnt/host/${PWD#/mnt/}" ;;
    *) warn "This folder is in the file system of WSL ($PWD), and Docker Desktop's engine cannot see it there: every shell command, script, git call and served app fails. Move it to a Windows drive (/mnt/c/...), or install a Docker Engine in WSL and use that." ;;
  esac
fi
# The gateway runs no container with a folder from there (scripts/workspace-mount-warning.mjs).
case "$PWD/" in
  /etc/*|/root/*|/proc/*|/sys/*|/boot/*|/dev/*)
    warn "This folder is in a system directory of the host ($PWD), and the gateway runs no container with a folder from there: every shell command, script, git call and served app fails. Move it out of /etc, /root, /proc, /sys, /boot and /dev." ;;
esac

# ── 5. Build + start ─────────────────────────────────────────────────────────
section "Building and starting StarlingAI"
printf "${gray}First run builds the images and can take several minutes. Later starts are fast.${reset}\n"
# The gateway starts these two itself, on demand, so `up` builds neither.
docker compose "${compose_files[@]}" --profile build-only build agent-worker sandbox
# The server for the Blender open on this computer (docs/blender.md) is a third one.
case "$(sed -n 's/^SAI_BLENDER_DESKTOP=//p' .env | head -n1 | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on) docker compose "${compose_files[@]}" --profile blender build blender-mcp ;;
esac
# profile_args is empty by default, and the Bash macOS ships (3.2) takes an empty list for an unset
# variable, which `set -u` ends the script at.
docker compose "${compose_files[@]}" ${profile_args[@]+"${profile_args[@]}"} up -d --build
ok "All services are starting"

# ── 6. Wait for the gateway to be healthy BEFORE opening the browser ─────────
# (Opening immediately shows a connection-refused/blank page for the first minute.)
section "Waiting for the gateway"
printf "${gray}First start can take a minute while images build and services come up.${reset}\n"
ready=""
for _ in $(seq 1 80); do
  if curl -sf http://localhost:8765/healthz >/dev/null 2>&1; then ready=1; break; fi
  printf "."; sleep 3
done
printf "\n"
if [ -n "$ready" ]; then ok "Gateway is healthy"; else warn "Gateway not healthy yet (~4 min). It may still be coming up — check: docker compose logs -f gateway"; fi

# ── 7. Open the dashboard (auto-signed-in via a freshly-minted token) ────────
# Re-mint every start so a returning user is never locked out by an expired token.
section "Dashboard login"
token="$(docker run --rm -v "$PWD:/work" -w /work node:26-alpine node scripts/gen-token.mjs --ttl 30d 2>/dev/null | tr -d '[:space:]' || true)"
url="http://localhost:3001"
[ -n "$token" ] && url="http://localhost:3001/?token=$token"
echo "$url"
open_url "$url" || true
printf "\n${green}StarlingAI is up.${reset}  Dashboard: http://localhost:3001  ·  Tutorials: http://localhost:3002\n"
printf "${gray}To stop it later:  docker compose down${reset}\n\n"
