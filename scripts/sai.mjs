#!/usr/bin/env node
/**
 * StarlingAI CLI — unified entry point for project management.
 *
 * Usage:
 *   sai setup                              Check prerequisites, generate .env secrets
 *   sai start [--pentest] ...              Build config + start Docker services
 *   sai stop  [--volumes]                  Stop services (--volumes also wipes DB volumes incl. engram RAG, flat-file memory, and uploaded files)
 *   sai wipe  --yes                        Wipe runtime data in place (all DBs), keep containers
 *   sai config build                       Merge config/ + workspace/ → starlingai.json
 *   sai config split [--from <file>]       Decompose monolithic config into two zones
 *   sai token [--user X] [--role X] [--ttl X]  Generate dashboard JWT
 *   sai migrate-account-ids [flags]        Account storage migration (dry run unless --apply)
 *   sai health                             Check service health endpoints
 *   sai dev [gateway|web]                  Start development mode
 */
import { execFileSync, execSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BUILD_REVISION_LABEL, oldImagesWarning, stampBuildRevision } from "./build-provenance.mjs";
import { PRODUCT } from "./product.mjs";
import { COMPANIONS_FILE, companionCompose, readCompanionStacks, servicesToKeepRunning } from "./companion-stacks.mjs";
import { BASE_COMPOSE_FILE, OLLAMA_COMPOSE_FILE, OVERRIDE_COMPOSE_FILE, composeFileArgs, stackNames } from "./compose-files.mjs";
import { backfillInternalTokens } from "./internal-tokens.mjs";
import { workspaceMountSource, workspaceMountSourceWarning, wslFolderWarning } from "./workspace-mount-warning.mjs";
import { removeStates } from "./remove-state.mjs";

// The environment `sai` was started with, before loadDotEnv adds this stack's .env to it. A companion
// stack's compose reads its own .env, and a variable of ours of the same name would override it.
const HOST_ENV = { ...process.env };

const BOLD = "\x1b[1m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";

const ok   = (msg) => console.log(`${GREEN}✓${RESET} ${msg}`);
const warn = (msg) => console.log(`${YELLOW}⚠${RESET} ${msg}`);
const fail = (msg) => { console.error(`${RED}✗${RESET} ${msg}`); process.exitCode = 1; };
const info = (msg) => console.log(`${CYAN}ℹ${RESET} ${msg}`);
const hdr  = (msg) => console.log(`\n${BOLD}${msg}${RESET}`);

// Resolve repo root (scripts/ lives one level below)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(repoRoot);

/**
 * Built-in command names. Extension commands are only ever consulted for a name
 * NOT in this set, so a fork can never shadow a core command — the same rule the
 * extension SDK applies to routes and tool tiers. Keep in sync with main()'s switch.
 */
const BUILTIN_COMMANDS = new Set([
  "setup", "start", "stop", "wipe", "config", "memory",
  "env-check", "token", "health", "dev", "help", "--help", "-h",
  "migrate-account-ids", "models",
]);

/**
 * Discover fork-owned CLI subcommands at
 * `packages/core/src/extensions/<ext>/cli/<command>.{mjs,js,ts}`.
 *
 * Mirrors the extension loader's conventions (SAI_EXTENSIONS_DIR override,
 * "_"/"."-prefixed directories skipped, compiled output preferred over source)
 * so a fork adds a file instead of editing this upstream script.
 */
function discoverExtensionCommands() {
  const fromEnv = process.env["SAI_EXTENSIONS_DIR"]?.trim();
  const extensionsDir = fromEnv
    ? resolve(repoRoot, fromEnv)
    : resolve(repoRoot, "packages/core/src/extensions");
  if (!existsSync(extensionsDir)) return new Map();

  const found = new Map();
  for (const ext of readdirSync(extensionsDir)) {
    if (ext.startsWith("_") || ext.startsWith(".")) continue;
    const cliDir = resolve(extensionsDir, ext, "cli");
    if (!existsSync(cliDir) || !statSync(cliDir).isDirectory()) continue;

    for (const file of readdirSync(cliDir)) {
      const match = /^(.+)\.(mjs|js|ts)$/.exec(file);
      if (!match) continue;
      const [, name, ext2] = match;
      if (BUILTIN_COMMANDS.has(name)) {
        // Loud, not silent: otherwise a future upstream command with this name
        // would quietly start winning and the fork's command would vanish.
        warn(`Extension "${ext}" declares CLI command "${name}", which is built in — ignoring.`);
        continue;
      }
      const existing = found.get(name);
      // Compiled output wins over source, matching the extension loader.
      const rank = { mjs: 0, js: 1, ts: 2 }[ext2];
      if (!existing || rank < existing.rank) {
        found.set(name, { ext, path: resolve(cliDir, file), rank, isTs: ext2 === "ts" });
      }
    }
  }
  return found;
}

async function runExtensionCommand(entry) {
  // .ts needs tsx; compiled output runs on plain node.
  const runner = entry.isTs ? ["npx", "tsx"] : ["node"];
  await run([...runner, JSON.stringify(entry.path), ...restArgs]);
}

const command = process.argv[2];
const subCommand = process.argv[3];
const restArgs = process.argv.slice(3);

// Dispatch is invoked at the BOTTOM of this file (see `await main()`), not here.
// A top-level `await cmd…()` would run while module evaluation is still suspended,
// before the module-scope `const`s further down (e.g. MEMORY_FLATFILE_ZONES) have
// been initialized — those consts would be in their TDZ and any command that touches
// them throws "Cannot access 'X' before initialization". Running main() last
// guarantees every declaration in this module is initialized first.
async function main() {
  switch (command) {
    case "setup":   await cmdSetup(); break;
    case "start":   await cmdStart(); break;
    case "stop":    await cmdStop(); break;
    case "wipe":    await cmdWipe(); break;
    case "config":  await cmdConfig(); break;
    case "memory":  await cmdMemory(); break;
    case "models":  await cmdModels(); break;
    case "env-check": await cmdEnvCheck(); break;
    case "token":   await cmdToken(); break;
    case "migrate-account-ids": await cmdMigrateAccountIds(); break;
    case "health":  await cmdHealth(); break;
    case "dev":     await cmdDev(); break;
    case "help": case "--help": case "-h": case undefined:
      printHelp(); break;
    default: {
      // Only reached for a name no built-in claimed, so an extension can never
      // shadow a core command.
      const extensionCommand = discoverExtensionCommands().get(command);
      if (extensionCommand) {
        await runExtensionCommand(extensionCommand);
        break;
      }
      fail(`Unknown command: ${command}`);
      printHelp();
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Commands
// ─────────────────────────────────────────────────────────────────────────────

async function cmdSetup() {
  // Delegate to the existing setup script
  await run("node", ["scripts/setup.mjs"]);
}

async function cmdStart() {
  const { values } = parseArgs({
    args: restArgs,
    options: {
      build:             { type: "boolean", default: false },
      "no-cache":        { type: "boolean", default: false },
      fresh:             { type: "boolean", default: false },
      pentest:           { type: "boolean", default: false },
      "computer-desktop":{ type: "boolean", default: false },
      rag:               { type: "boolean", default: false },
      laya:              { type: "boolean", default: false },
      comfyui:           { type: "boolean", default: false },
      blender:           { type: "boolean", default: false },
      "harness-lab":     { type: "boolean", default: false },
      companions:        { type: "boolean", default: false },
      all:               { type: "boolean", default: false },
    },
    strict: false,
  });

  const wantBuild   = values.build || values["no-cache"] || values.fresh;
  const companionsFlag = values.companions || values.all;
  const noCache     = values["no-cache"] || values.fresh;
  const wipeVolumes = values.fresh;
  const pentest     = values.pentest || values.all;
  const desktop     = values["computer-desktop"] || values.all;
  const ragFlag     = values.rag || values.all;
  const layaFlag    = values.laya || values.all;
  const labFlag     = values["harness-lab"] || values.all;

  hdr(`${PRODUCT.name} — Starting up`);

  // Prerequisites
  ensureCommand("docker", "Docker not found. Install Docker Desktop first.");
  ensureCommand("docker compose version", "Docker Compose plugin not found.");
  ensureDockerDaemon();
  ok("Docker available (daemon reachable)");

  // Workspace mount source. First, because on a network path cmd.exe runs none of the scripts below in
  // this folder.
  const desktopFromWsl = isDockerDesktopFromWsl();
  process.env.SAI_WORKSPACE_MOUNT_SOURCE = workspaceMountSource(process.cwd(), desktopFromWsl);
  if (desktopFromWsl) process.env.SAI_PROXY_WORKSPACE_SOURCE = process.cwd();
  const workspaceWarning = workspaceMountSourceWarning(process.env.SAI_WORKSPACE_MOUNT_SOURCE) ?? wslFolderWarning(process.cwd(), desktopFromWsl);
  if (workspaceWarning) warn(workspaceWarning);

  // First-run .env
  if (!existsSync(".env")) {
    warn(".env not found — running first-time setup...");
    await run("node", ["scripts/setup.mjs"]);
  }
  ensureInternalSecrets(); // backfill compose-required tokens into a pre-existing .env
  loadDotEnv();

  for (const key of ["SAI_JWT_SECRET", "SAI_MASTER_KEY", "POSTGRES_PASSWORD"]) {
    if (!process.env[key]) { fail(`${key} missing from .env — run: sai setup`); return; }
  }
  ok(".env secrets present");

  // Build config
  hdr("Building configuration...");
  await run("node", ["scripts/config-layout.mjs", "build"]);

  if (!existsSync(PRODUCT.configFileName)) { fail(`${PRODUCT.configFileName} not found after config build.`); return; }
  ok(`${PRODUCT.configFileName} generated`);

  // Preflight: warn loudly about config "$VAR" references that .env does not
  // satisfy, so a stored site/channel/webhook does not silently turn into
  // "not found" at runtime. Warn-only — optional integrations may be unset.
  await run("node", ["scripts/check-env-refs.mjs"]);

  // Compose file stack: overlays this run adds; composeFileArgs below puts docker-compose.yml in
  // front and docker-compose.override.yml, when there is one, last.
  const composeOverlays = [];
  // The setup's local model, as in the launchers: without it the gateway asked a server that nobody had started.
  if (process.env.SAI_MODEL_BACKEND === "ollama") {
    composeOverlays.push(OLLAMA_COMPOSE_FILE);
    ok("Local model backend (Ollama) — the model is pulled at the first start");
  }

  // Document-RAG stack (engram + reranker) is behind the `rag` profile, OFF by
  // default so a plain start works on any machine (the reranker reserves an NVIDIA
  // GPU). Opt in with `sai start --rag` or persist SAI_ENABLE_RAG=1 in .env.
  const wantRag = ragFlag || /^(1|true|yes|on)$/i.test(process.env.SAI_ENABLE_RAG || "");
  // The Laya decision sidecar (docker/laya) behind the `laya` profile, OFF by default: it downloads
  // ~2 GB of checkpoints and wants the GPU. Opt in with `sai start --laya` or SAI_ENABLE_LAYA=1 in .env.
  // Running it is what tells the gateway where it is (SAI_LAYA_URL), so the decision layer is
  // inert exactly when the sidecar is not there.
  const wantLaya = layaFlag || /^(1|true|yes|on)$/i.test(process.env.SAI_ENABLE_LAYA || "");
  if (wantLaya) process.env.SAI_LAYA_URL = process.env.SAI_LAYA_URL || "http://laya:8080";
  const profileArgs = [];
  if (pentest) profileArgs.push("--profile", "pentest");
  if (desktop) profileArgs.push("--profile", "computer-desktop");
  if (wantLaya) profileArgs.push("--profile", "laya");
  // The harness lab's nightly timer (the `harness-lab` service), OFF by default: it runs real lab
  // turns on the model server every night. Opt in with `sai start --harness-lab` or
  // SAI_ENABLE_HARNESS_LAB=1 in .env; it also needs selfImprovement.harnessLab.enabled.
  const wantLab = labFlag || /^(1|true|yes|on)$/i.test(process.env.SAI_ENABLE_HARNESS_LAB || "");
  if (wantLab) profileArgs.push("--profile", "harness-lab");
  // The reranker, the Laya sidecar and ComfyUI only get the GPU when a host NVIDIA GPU is present
  // (or forced via SAI_GPU=1). Otherwise they run on CPU. SAI_GPU=0 forces CPU.
  const gpuForced = /^(1|true|yes|on)$/i.test(process.env.SAI_GPU || "");
  const gpuOff = /^(0|false|no|off)$/i.test(process.env.SAI_GPU || "");
  let gpuPresent;
  const gpuAvailable = () => (gpuPresent ??= gpuForced || (!gpuOff && hasNvidiaGpu()));
  // ComfyUI (docker/comfyui) behind the `comfyui` profile, OFF by default: it is of use only on an
  // NVIDIA GPU and downloads ~18 GB of models at its first start. Opt in with `sai start --comfyui`
  // or SAI_ENABLE_COMFYUI=1 in .env; --all takes it only where there is a GPU. Running it is what
  // hands the gateway its address, so the comfyui_* tools are off exactly when it is not there.
  const wantComfy = values.comfyui
    || /^(1|true|yes|on)$/i.test(process.env.SAI_ENABLE_COMFYUI || "")
    || (values.all && gpuAvailable());
  if (wantComfy) {
    process.env.SAI_COMFYUI_URL = process.env.SAI_COMFYUI_URL || "http://comfyui:8188";
    process.env.SAI_COMFYUI_EDITOR_URL = process.env.SAI_COMFYUI_EDITOR_URL || `http://localhost:${process.env.SAI_COMFYUI_PORT || "8188"}`;
    profileArgs.push("--profile", "comfyui");
  }
  // The headless Blender worker (docker/blender-worker) behind the `blender` profile: CPU only, so
  // --all takes it everywhere. Running it is what hands the gateway its address, so the model3d_*
  // tools are off exactly when it is not there.
  const wantBlender = values.blender || values.all || /^(1|true|yes|on)$/i.test(process.env.SAI_ENABLE_BLENDER || "");
  if (wantBlender) {
    process.env.SAI_BLENDER_URL = process.env.SAI_BLENDER_URL || "http://blender-worker:8095";
    profileArgs.push("--profile", "blender");
  }
  // Where the gateway's /workspace is on this computer, so model3d_open_in_blender can hand the
  // Blender open here a path it can read.
  process.env.SAI_HOST_PROJECT_DIR = process.env.SAI_HOST_PROJECT_DIR || process.cwd();
  const useGpu = (wantRag || wantLaya || wantComfy) && gpuAvailable();
  if (useGpu) composeOverlays.push("docker-compose.gpu.yml");
  if (wantRag) {
    profileArgs.push("--profile", "rag");
    ok(process.env.SAI_RERANKER_REMOTE_MODEL
      ? `RAG enabled (engram + reranker) — reranking on the model server (${process.env.SAI_RERANKER_REMOTE_MODEL}), no model on this machine`
      : useGpu
        ? "RAG enabled (engram + reranker) — GPU detected, reranker on GPU"
        : "RAG enabled (engram + reranker) — no GPU, reranker on CPU");
  }
  if (wantLab) {
    ok(`Harness lab nightly timer enabled: every day at ${process.env.SAI_HARNESS_LAB_AT || "02:30"} (${process.env.SAI_HARNESS_LAB_TZ || "UTC"})`);
  }
  if (wantLaya) {
    ok(useGpu
      ? "Laya decision sidecar enabled — GPU detected, decisions in milliseconds"
      : "Laya decision sidecar enabled — no GPU, it runs on CPU (tens to hundreds of ms per decision)");
  }
  if (wantBlender) ok("Blender worker enabled — 3D model repair, print export (3MF/STL) and previews, on the CPU");
  const wantOwnBlender = /^(1|true|yes|on)$/i.test(process.env.SAI_BLENDER_DESKTOP || "");
  if (wantOwnBlender) {
    ok(`Blender on this computer connected through its MCP add-on (port ${process.env.SAI_BLENDER_DESKTOP_PORT || "9876"}); its tools are the admin's alone`);
  }
  if (wantComfy) {
    if (useGpu) ok(`ComfyUI enabled — GPU detected; editor at ${process.env.SAI_COMFYUI_EDITOR_URL}`);
    else warn("ComfyUI enabled without an NVIDIA GPU — it runs on the CPU, far too slow for real work");
  }

  const composeFiles = composeFileArgs(composeOverlays);
  noteComposeOverride(composeFiles);
  const dc = (...args) => ["docker", "compose", ...composeFiles, ...profileArgs, ...args];

  // Wipe volumes + host flat-file state if --fresh (a true clean slate, mirroring
  // `sai stop --volumes`): `down -v` clears the DB volumes, but the flat-file
  // memory/skills/audit and uploaded files live on the host bind mount and survive
  // it, so sweep those too — otherwise --fresh silently leaves stale .starlingai data.
  if (wipeVolumes) {
    // A companion's container on the gateway's network keeps `down` from removing it; its own data
    // is not this stack's to wipe, so it goes down without its volumes.
    await stopCompanionStacks(composeFiles);
    hdr("Wiping existing volumes...");
    let volumesGone = true;
    try {
      execSync(dc("down", "-v").join(" "), { stdio: "inherit" });
      ok("Volumes wiped");
    } catch {
      volumesGone = false;
      warn("Could not remove the volumes — see what docker compose said above");
    }
    hdr("Clearing flat-file agent state (memory, skills, learning history, audit log)...");
    const memoryGone = await wipeFlatFileMemory();
    hdr("Clearing uploaded attachment files (document-RAG source files)...");
    const uploadsGone = await wipeUploadedFiles();
    reportWipe(volumesGone && memoryGone && uploadsGone, "Clean slate: DB volumes, flat-file memory + audit log, and uploaded files removed (credentials preserved).");
  }

  // HEAD and whether the tree has uncommitted changes, as SAI_BUILD_SHA / SAI_BUILD_DIRTY for the
  // compose build args that label the gateway image (scripts/build-provenance.mjs). The e2e harness
  // compares the running image's revision with the commit it tests: twice (2026-09-05, 2026-10-06)
  // the stack ran an image older than the code under test.
  stampBuildRevision(process.env, gitOutput);

  const stack = readStack(composeFiles);
  let oldImages = null;
  // The server for the Blender open on this computer is one more image that only the gateway starts.
  const buildOwnBlender = (...buildArgs) => run(["docker", "compose", ...composeFiles, "--profile", "blender", "build", ...buildArgs, "blender-mcp"]);

  // Build images
  if (wantBuild) {
    hdr(`Building images${noCache ? " (no cache)" : ""}...`);
    const buildArgs = noCache ? ["--no-cache"] : [];
    await run(dc("build", ...buildArgs));
    // Build-only profile services (e.g. agent-worker) are skipped by the default
    // build pass because they're profile-gated. Build them explicitly so the
    // gateway can spawn them on demand.
    await run(["docker", "compose", ...composeFiles, "--profile", "build-only", "build", ...buildArgs]);
    if (wantOwnBlender && !wantBlender) await buildOwnBlender(...buildArgs);
    ok("Images built");
  } else {
    const revision = imageRevision(stack.gatewayImage);
    if (revision === null || imageRevision(stack.agentWorkerImage) === null) {
      hdr("First run — building images...");
      await run(dc("build"));
      await run(["docker", "compose", ...composeFiles, "--profile", "build-only", "build"]);
      ok("Images built");
    } else {
      oldImages = oldImagesWarning(revision, gitOutput);
      if (oldImages) warn(oldImages);
    }
    if (wantOwnBlender && imageRevision(stack.blenderMcpImage) === null) {
      hdr("Building the image for the Blender on this computer...");
      await buildOwnBlender();
    }
  }

  // Companion stacks go first: their joined services need the gateway's network, which the
  // containers' creation makes, and the gateway connects its MCP servers once, at boot, so a
  // companion it reaches that way has to be up by then. One that fails leaves the stack starting.
  const companions = companionsFlag ? loadCompanionStacks() : [];
  if (companions.length > 0) {
    hdr("Starting companion stacks...");
    await run(dc("up", "--no-start"));
    for (const companion of companions) {
      const exitCode = process.exitCode;
      try {
        // Built first, without the network override it does not need, then started without a build.
        if (wantBuild) await runCompanion(companion, stack.internalNetwork, ["build"], { override: false });
        // With a restart policy on what keeps running, it comes back with the stack after Docker restarts.
        const keepRunning = companionServicesToKeepRunning(companion);
        await runCompanion(companion, stack.internalNetwork, ["up", "-d", "--wait"], { keepRunning });
        ok(`${companion.name} up${companion.join ? ` — the gateway reaches its ${companion.join.service} as ${companion.join.alias}` : ""}${keepRunning.length ? `; ${keepRunning.join(", ")} restart with Docker` : ""}`);
      } catch (err) {
        process.exitCode = exitCode;
        warn(`${companion.name} did not start (${err instanceof Error ? err.message : String(err)}); the stack starts without it`);
      }
    }
  }

  // Start
  hdr("Starting services...");
  await run(dc("up", "-d"));
  ok("Containers started");

  // Health check
  await waitForHealth();

  // Generate and show token
  hdr("Dashboard login token");
  try {
    const token = execSync("node scripts/gen-token.mjs", { encoding: "utf-8" }).trim();
    if (token) {
      console.log(`\n  ${BOLD}Copy this token into the dashboard login modal:${RESET}`);
      console.log(`  ${CYAN}${token}${RESET}\n`);
    }
  } catch {
    info("Generate a token manually: sai token");
  }

  // Summary
  hdr(`${PRODUCT.name} is up`);
  console.log(`
  ${BOLD}Dashboard${RESET}     →  ${CYAN}http://localhost:3001${RESET}
  ${BOLD}Tutorials${RESET}     →  ${CYAN}http://localhost:3002${RESET}
  ${BOLD}Gateway API${RESET}   →  ${CYAN}http://localhost:8765/api${RESET}
  ${BOLD}Health${RESET}        →  ${CYAN}http://localhost:8765/healthz${RESET}

  ${BOLD}Useful commands:${RESET}
    sai stop                      Stop all services
    sai stop --volumes            Stop + wipe all data (DB volumes incl. engram RAG, flat-file memory/skills, uploaded files)
    sai start --build             Force rebuild
    sai start --pentest           Start with Kali pentest service
    sai health                    Check service health
    docker compose logs -f        Follow logs
`);
  // Once more, where it is still to be seen after the wait.
  if (oldImages) warn(oldImages);
}

// Flat-file agent state that lives on the host bind mount (NOT in a docker
// volume), so `docker compose down -v` never removes it. `sai stop --volumes`,
// `sai start --fresh`, and `sai wipe` clear these for a true clean slate. The
// DB-backed memory (Redis session facts, MemGraph knowledge graph, Postgres agent
// store + embeddings, QuestDB research notes) is already gone with the volumes.
// The audit log (audit.jsonl) is wiped too. Only the credentials (credentials.enc
// + .salt, .jwt_secret, token) are PRESERVED so a clean slate does not force a
// re-auth / token re-mint — `rm -rf .starlingai` by hand for a full factory reset
// incl. credentials. State now centralizes at the repo-root .starlingai (the
// gateway's cwd zone, where audit + credentials live); the legacy workspace and
// packages/core zones are still swept to clear residue from older layouts.
const MEMORY_FLATFILE_TARGETS = [
  "memory",                            // durable memory store
  "skills",                            // learned procedural skills
  "flow_memory.ndjson",                // decision-flow memory
  "agent_outcomes.ndjson",             // per-agent outcome history
  "promoted_agents.json",              // promoted ephemeral agents
  "config_assistant_proposals.json",   // pending self-improvement proposals
  "audit.jsonl",                       // audit log — wiped for a clean slate (creds kept)
];
const MEMORY_FLATFILE_ZONES = [
  PRODUCT.stateDirName,                // gateway cwd zone
  `workspace/${PRODUCT.stateDirName}`, // workspace zone (durable memory store)
  `packages/core/${PRODUCT.stateDirName}`, // residue from running vitest / sai memory in packages/core
  `packages/core/workspace/${PRODUCT.stateDirName}`,
];

/** Removes each of `targets` and says so; `clean` is what it says when none of them was there. False when one is still there. */
async function wipeFromDisk(targets, clean) {
  const { found, gone } = await removeStates(repoRoot, targets, {
    removed: (rel) => ok(`Removed ${rel}`),
    kept: (rel, err) => warn(`Could not remove ${rel} — ${(err?.message || "error").slice(0, 120)}`),
  });
  if (found === 0) info(clean);
  return gone;
}

/** The last line of a wipe: `done`, unless something on the disk could not be removed. */
function reportWipe(gone, done) {
  if (gone) ok(done);
  else warn("No clean slate: what could not be removed is named above. Close what holds it open and wipe again, or delete it by hand.");
}

function wipeFlatFileMemory() {
  return wipeFromDisk(
    MEMORY_FLATFILE_ZONES.flatMap((zone) => MEMORY_FLATFILE_TARGETS.map((target) => `${zone}/${target}`)),
    "No flat-file memory found on disk (already clean).",
  );
}

// Files attached to chats are persisted under the workspace `uploads/` bind mount
// (NOT a docker volume), then ingested into the engram document-RAG store. The
// engram store itself lives in the engram-data volume (removed by
// `down -v`), but these original files survive on the host — wipe them too so a
// clean slate doesn't leave orphaned document content behind.
const UPLOAD_ZONES = [
  "workspace/uploads",
  "packages/core/workspace/uploads", // test/dev residue
];

function wipeUploadedFiles() {
  return wipeFromDisk(UPLOAD_ZONES, "No uploaded attachment files found on disk (already clean).");
}

async function cmdStop() {
  const { values } = parseArgs({
    args: restArgs,
    options: {
      volumes: { type: "boolean", default: false },
    },
    strict: false,
  });

  // Ollama's file always: without its container `down` cannot remove the network. With --volumes its models go too.
  const composeOverlays = [OLLAMA_COMPOSE_FILE];
  const allProfiles = ["--profile", "pentest", "--profile", "computer-desktop", "--profile", "rag", "--profile", "laya", "--profile", "comfyui", "--profile", "blender", "--profile", "harness-lab"];
  // The e2e test services (`pnpm e2e:env up`) run in this project on the stack's networks;
  // `down` has to remove them too, or it cannot remove those networks.
  if (existsSync("docker-compose.e2e.yml")) {
    composeOverlays.push("docker-compose.e2e.yml");
    allProfiles.push("--profile", "e2e");
  }
  // docker-compose.override.yml as well, when there is one: `sai start` started its services.
  const composeFiles = composeFileArgs(composeOverlays);

  hdr(`Stopping ${PRODUCT.name}...`);
  noteComposeOverride(composeFiles);
  ensureDockerDaemon();
  ensureInternalSecrets(); // compose `down` interpolates the same `${VAR:?}` tokens
  // First the companion stacks: one on the gateway's network keeps `down` from removing it. Their
  // data is their own, so --volumes leaves it.
  await stopCompanionStacks(composeFiles);
  const downArgs = values.volumes ? ["down", "-v"] : ["down"];
  await run(["docker", "compose", ...composeFiles, ...allProfiles, ...downArgs]);

  if (values.volumes) {
    // `down -v` cleared the DB-backed memory (Redis session facts, MemGraph
    // knowledge graph, Postgres agent store + pgvector embeddings, QuestDB research
    // notes) AND the document-RAG store (engram's engram-data volume) +
    // the reranker model cache. The flat-file durable memory + learned skills and
    // the uploaded attachment files survive on the host bind mount, so wipe those
    // here for a real clean slate.
    hdr("Clearing flat-file agent memory (memory store, skills, learning history)...");
    const memoryGone = await wipeFlatFileMemory();
    hdr("Clearing uploaded attachment files (document-RAG source files)...");
    const uploadsGone = await wipeUploadedFiles();
    reportWipe(memoryGone && uploadsGone, "Clean slate: containers, networks, DB volumes (incl. engram RAG + reranker cache), the models Ollama downloaded, flat-file memory + audit log, and uploaded files removed.");
    info(`Preserved: credentials, JWT secret, dashboard token — delete ${PRODUCT.stateDirName} by hand for a full factory reset.`);
  } else {
    ok("All containers and networks removed. Data volumes preserved.");
  }
}

async function cmdWipe() {
  const { values } = parseArgs({
    args: restArgs,
    options: { yes: { type: "boolean", default: false } },
    strict: false,
  });
  loadDotEnv();

  hdr(`Wipe ${PRODUCT.name} runtime data (containers stay up; config + credentials untouched)`);
  info("Clears: Redis (sessions/swarm/ephemeral), Postgres (audit, agent data, scene jobs, vector embeddings = pgvector RAG), QuestDB (telemetry + research notes), MemGraph (knowledge graph), engram (document-RAG store) + its uploaded source files, and the audit-log mirror.");
  if (!values.yes) {
    warn("This permanently deletes that data. Re-run to proceed:  pnpm sai wipe --yes");
    warn("For a full clean slate (volumes + flat-file memory/skills) use:  pnpm sai stop --volumes");
    return;
  }
  ensureDockerDaemon();

  // No `-f` in these calls: without one, Compose reads docker-compose.yml and a
  // docker-compose.override.yml next to it on its own.
  let skipped = 0;
  const dcExec = (label, service, shellCmd) => {
    try {
      execSync(`docker compose exec -T ${service} ${shellCmd}`, { stdio: ["ignore", "pipe", "pipe"] });
      ok(label);
    } catch (err) {
      const detail = (err.stderr?.toString() || err.message || "").split("\n").find(Boolean) || "unavailable";
      warn(`${label} — skipped (${detail.slice(0, 120)})`);
      skipped += 1;
    }
  };

  // Redis — sessions, swarm shared memory, locks, ephemeral KV.
  dcExec("Redis flushed", "redis", "redis-cli FLUSHALL");

  // Postgres — split into two TRUNCATEs so a missing pgvector table (deferred
  // init) does not abort wiping the always-present core tables.
  dcExec(
    "Postgres core tables truncated",
    "postgres",
    `psql -U starlingai -d starlingai -c "TRUNCATE TABLE audit_events, agent_data_store, scene_jobs RESTART IDENTITY"`,
  );
  dcExec(
    "Postgres vector store truncated",
    "postgres",
    `psql -U starlingai -d starlingai -c "TRUNCATE TABLE vector_embeddings RESTART IDENTITY"`,
  );

  // QuestDB — routed through the gateway, which has network access + an HTTP
  // client; dropped tables are recreated on the next write.
  for (const tbl of ["llm_usage", "tool_latency", "sub_agent_run", "research_notes"]) {
    dcExec(`QuestDB ${tbl} dropped`, "gateway", `sh -lc "wget -qO- 'http://questdb:9000/exec?query=DROP%20TABLE%20IF%20EXISTS%20${tbl}' || curl -s 'http://questdb:9000/exec?query=DROP%20TABLE%20IF%20EXISTS%20${tbl}'"`);
  }

  // MemGraph — drop every node + relationship.
  dcExec("MemGraph cleared", "memgraph", `sh -lc "echo 'MATCH (n) DETACH DELETE n;' | mgconsole"`);

  // engram — under the embedded engramdb backend (STORE_BACKEND=engramdb) the store
  // is an in-process vector+BM25+graph snapshotted to a single pickle at ENGRAMDB_PATH
  // inside the engram-data volume — there is NO engram-neo4j service. (The old
  // cypher-shell wipe targeted that non-existent service, so dcExec always swallowed
  // the error and engram was silently never cleared.) Delete the snapshot and restart
  // engram so it reloads an empty store; the in-memory store would otherwise re-snapshot
  // the still-populated data back to disk. If engram isn't running (the `rag` profile is
  // off by default) both steps skip cleanly — there is nothing to clear.
  const engramDbPath = process.env.ENGRAM_ENGRAMDB_PATH || "/data/engramdb.pkl";
  dcExec("engram store snapshot removed", "engram", `sh -lc "rm -f '${engramDbPath}'"`);
  try {
    execSync("docker compose restart engram", { stdio: ["ignore", "pipe", "pipe"] });
    ok("engram document-RAG store cleared (reloaded empty)");
  } catch (err) {
    const detail = (err.stderr?.toString() || err.message || "").split("\n").find(Boolean) || "not running";
    warn(`engram document-RAG store — reload skipped (${detail.slice(0, 120)})`);
    skipped += 1;
  }

  // On-disk audit-log mirror on the gateway data volume.
  dcExec("Audit log mirror cleared", "gateway", `sh -lc ": > /data/audit.jsonl"`);

  // Uploaded attachment files (document-RAG source files) on the workspace bind mount.
  hdr("Clearing uploaded attachment files...");
  const uploadsGone = await wipeUploadedFiles();

  reportWipe(uploadsGone, skipped > 0 ? "Runtime data wiped, but for what is named as skipped above." : "Runtime data wiped.");
  info("Schemas are recreated lazily on next use; no restart required.");
}

async function cmdConfig() {
  if (subCommand === "build") {
    await run("node", ["scripts/config-layout.mjs", "build"]);
  } else if (subCommand === "split") {
    // Forward any source file + flags (e.g. --force) to the layout script.
    const args = ["scripts/config-layout.mjs", "split", ...restArgs.slice(1)];
    await run("node", args);
  } else {
    fail("Usage: sai config <build|split>");
  }
}

async function cmdMemory() {
  if (subCommand !== "export" && subCommand !== "import") {
    fail("Usage: sai memory <export|import> [--vault <path>] [--no-sessions]");
    return;
  }
  const workspace = process.env.SAI_WORKSPACE_CONFIG_PATH?.trim()
    ? resolve(process.env.SAI_WORKSPACE_CONFIG_PATH)
    : resolve(repoRoot, "workspace");
  // restArgs = [subCommand, ...flags]; pass the flags through to the tsx CLI.
  const passThrough = restArgs.slice(1);
  await run("pnpm", [
    "--filter", "@starlingai/core", "exec",
    "tsx", "src/cli/memory-vault.ts", subCommand,
    "--workspace", workspace,
    ...passThrough,
  ]);
}

// The model profiles from the host (packages/core/src/cli/models.ts): list the configured models,
// read what their server says about one, or probe it and print a suggested profile. Reads the
// compiled config and .env from the repo root; writes nothing. Model servers only, no gateway.
async function cmdModels() {
  loadDotEnv();
  await run(["npx", "tsx", "packages/core/src/cli/models.ts", ...restArgs.map((arg) => JSON.stringify(arg))], undefined, {
    env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL || "error" },
  });
}

async function cmdEnvCheck() {
  hdr("Env reference check");
  // Pass through flags (e.g. --strict) after "env-check".
  await run("node", ["scripts/check-env-refs.mjs", ...restArgs]);
}

async function cmdToken() {
  loadDotEnv();
  // Pass through all args after "token"
  await run("node", ["scripts/gen-token.mjs", ...restArgs]);
}

// The account migration (packages/core/src/runtime/account-migration.ts): per-account storage moves
// from the username's segment to the account's immutable id where an admin names the pair. This is
// a thin client of POST /api/admin/account-migration on the running gateway. The route takes a
// bootstrap token only, minted here from the JWT secret in .env as `sai token` mints one, so running
// it needs the host. The dry run is the default and writes nothing; --apply --plan <hash> runs only
// against a gateway restarted with SAI_MAINTENANCE=account-migration.
async function cmdMigrateAccountIds() {
  loadDotEnv();
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(3),
      options: {
        adopt: { type: "string", multiple: true },
        "adopt-legacy-records": { type: "boolean" },
        "archive-unmapped": { type: "boolean" },
        hold: { type: "string", multiple: true },
        "adopt-retired": { type: "string", multiple: true },
        "oidc-issuer-alias": { type: "string" },
        reset: { type: "boolean" },
        "purge-retired": { type: "string" },
        apply: { type: "boolean" },
        plan: { type: "string" },
        json: { type: "boolean" },
        url: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err.message);
    return;
  }
  const pair = (value, flag) => {
    const at = value.indexOf("=");
    if (at <= 0 || at === value.length - 1) throw new Error(`${flag} takes <a>=<b>, got '${value}'`);
    return [value.slice(0, at), value.slice(at + 1)];
  };
  const body = {};
  try {
    if (values.adopt?.length) body.adopt = values.adopt;
    if (values["adopt-legacy-records"]) body.adoptLegacyRecords = true;
    if (values["archive-unmapped"]) body.archiveUnmapped = true;
    if (values.hold?.length) body.hold = values.hold;
    if (values["adopt-retired"]?.length) {
      body.adoptRetired = values["adopt-retired"].map((value) => {
        const [archive, id] = pair(value, "--adopt-retired");
        return { archive, id };
      });
    }
    if (values["oidc-issuer-alias"]) {
      const [from, to] = pair(values["oidc-issuer-alias"], "--oidc-issuer-alias");
      body.oidcIssuerAlias = { from, to };
    }
    if (values.reset) body.reset = true;
    if (values["purge-retired"]) body.purgeRetired = values["purge-retired"];
    if (values.apply) {
      if (!values.plan) throw new Error("--apply needs --plan <hash>, the hash the dry run printed");
      body.apply = true;
      body.plan = values.plan;
    }
  } catch (err) {
    fail(err.message);
    return;
  }

  // A bootstrap token (the `bst` claim), short-lived; never printed.
  let token;
  try {
    token = execFileSync(process.execPath, ["scripts/gen-token.mjs", "--ttl", "15m"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    fail("Could not mint a bootstrap token: is SAI_JWT_SECRET set in .env?");
    return;
  }
  const base = (values.url ?? process.env["SAI_GATEWAY_URL"] ?? `http://localhost:${process.env["SAI_GATEWAY_PORT"] ?? "8765"}`).replace(/\/+$/, "");
  let response;
  try {
    response = await fetch(`${base}/api/admin/account-migration`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30 * 60_000),
    });
  } catch (err) {
    fail(`The gateway at ${base} did not answer: ${err?.message ?? err}`);
    return;
  }
  const payload = await response.json().catch(() => ({}));
  if (values.json) {
    console.log(JSON.stringify(payload, null, 2));
    if (!response.ok) process.exitCode = 1;
    return;
  }
  if (!response.ok) {
    fail(`${response.status}: ${payload.error ?? "the account migration was refused"}`);
    if (payload.plan) printMigrationPlan(payload.plan, null);
    return;
  }
  printMigrationPlan(payload.plan, payload.applied ?? null);
  if (payload.applied && !payload.applied.ok) process.exitCode = 1;
}

function printMigrationPlan(plan, applied) {
  if (!plan) return;
  hdr(`Account migration (${plan.mode}${applied ? ", applied" : ", dry run"})`);
  for (const problem of plan.problems ?? []) warn(`${problem.source}: ${problem.reason}${problem.blocking ? " (nothing can be applied)" : ""}`);
  for (const identity of plan.identities ?? []) {
    const who = identity.username ?? `(${identity.segment})`;
    const target = identity.account ? ` ${identity.account}` : "";
    const extra = [identity.assignId ? "gets its id" : "", identity.activate ? "turns active" : "", identity.graph !== "none" ? `graph -> ${identity.graph}` : "", identity.stampRecords ? "older records get its owner" : ""].filter(Boolean).join(", ");
    console.log(`  ${BOLD}${who}${RESET}  ${identity.kind}  ${identity.data}${target}${extra ? `  (${extra})` : ""}`);
    if (identity.refused) console.log(`    ${RED}refused:${RESET} ${identity.refused}`);
    const stored = identity.stored ?? {};
    const parts = [
      stored.buckets?.length ? `directories in ${stored.buckets.join(", ")}` : "",
      stored.stamps ? `${stored.stamps} ledger entries` : "",
      stored.sessions ? `${stored.sessions} sessions` : "",
      stored.jobs ? `${stored.jobs} jobs` : "",
      stored.missions ? `${stored.missions} missions` : "",
      stored.schedules ? `${stored.schedules} schedules` : "",
      stored.knowledgeBases ? `${stored.knowledgeBases} knowledge bases` : "",
      stored.documents ? `${stored.documents} documents` : "",
    ].filter(Boolean);
    if (parts.length) console.log(`    stored: ${parts.join(", ")}`);
    for (const note of identity.notes ?? []) console.log(`    ${note}`);
    if (identity.idLine) console.log(`    ${CYAN}${identity.idLine}${RESET}`);
  }
  for (const move of plan.moves ?? []) console.log(`  move ${move.base}: users/${move.from} -> users/${move.to}`);
  for (const restore of plan.restores ?? []) console.log(`  restore users/.retired/${restore.archive} -> users/${restore.account}${restore.refused ? ` (refused: ${restore.refused})` : ""}`);
  if (plan.issuerAlias) console.log(`  issuer ${plan.issuerAlias.from} -> ${plan.issuerAlias.to} (${plan.issuerAlias.entries} accounts)`);
  if (plan.purge) {
    const removes = plan.purge.removes;
    console.log(`  purge ${plan.purge.account}${plan.purge.username ? ` (${plan.purge.username})` : ""}: directories in ${removes.directories.join(", ") || "none"}, ${removes.archives.length} archives, ${removes.stamps} ledger entries, ${removes.sessions} sessions, ${removes.knowledgeBases} knowledge bases, ${removes.documents} documents, ${removes.aliases} aliases`);
    if (plan.purge.refused) console.log(`    ${RED}refused:${RESET} ${plan.purge.refused}`);
    for (const kept of plan.purge.keeps ?? []) console.log(`    kept: ${kept}`);
  }
  for (const conflict of plan.conflicts ?? []) warn(conflict);
  for (const note of plan.flagNotes ?? []) info(note);
  if (applied) {
    for (const result of applied.results ?? []) {
      const steps = Object.entries(result.steps ?? {}).map(([step, outcome]) => `${step} ${outcome}`).join("; ");
      (result.ok ? ok : warn)(`${result.username ?? result.segment}${result.account ? ` -> ${result.account}` : ""}: ${steps}`);
    }
    if (applied.ok) ok("Applied. Run the dry run again: it should have nothing left to migrate.");
    else warn("Some steps failed; the accounts they belong to cannot sign in yet. Fix the cause and run the dry run and the apply again.");
    return;
  }
  console.log(`\n  plan ${BOLD}${plan.hash}${RESET}`);
  if (plan.nothingToMigrate) {
    ok("Nothing to migrate.");
  } else {
    info(`To apply: add SAI_MAINTENANCE=account-migration to .env and restart the gateway, then run this command again with the same flags and --apply --plan ${plan.hash}. Afterwards remove the line and restart the gateway again.`);
  }
}

async function cmdHealth() {
  hdr("Service Health");
  const endpoints = [
    ["Gateway",   "http://localhost:8765/healthz"],
    ["Web UI",    "http://localhost:3001"],
    ["Tutorials", "http://localhost:3002"],
  ];

  for (const [name, url] of endpoints) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (resp.ok) ok(`${name} (${url})`);
      else warn(`${name} responded with ${resp.status}`);
    } catch {
      warn(`${name} not reachable (${url})`);
    }
  }
}

async function cmdDev() {
  const target = subCommand ?? "gateway";
  const filterMap = { gateway: "@starlingai/core", web: "@starlingai/web" };
  const filter = filterMap[target];
  if (!filter) { fail(`Unknown dev target: ${target}. Use: gateway, web`); return; }
  await run("pnpm", ["--filter", filter, "dev"]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function printHelp() {
  console.log(`
${BOLD}StarlingAI CLI${RESET}

${BOLD}Usage:${RESET} sai <command> [options]

${BOLD}Commands:${RESET}
  setup                              Check prerequisites, generate .env secrets
  start [flags]                      Build config + start Docker services
    --build                            Force rebuild images
    --no-cache                         Rebuild without Docker cache
    --fresh                            Wipe volumes + rebuild (clean slate)
    --rag                              Include document-RAG stack (engram + reranker);
                                       uses the GPU when one is present, else CPU.
                                       Persist with SAI_ENABLE_RAG=1 in .env
    --laya                             Include the Laya decision sidecar (fast local
                                       decisions; GPU when present). Persist with
                                       SAI_ENABLE_LAYA=1 in .env
    --blender                          Include the headless Blender worker (3D model
                                       repair, 3MF/STL print export, previews; CPU).
                                       Persist with SAI_ENABLE_BLENDER=1 in .env
    --harness-lab                      Include the harness lab's nightly timer (a night
                                       of lab runs at SAI_HARNESS_LAB_AT in
                                       SAI_HARNESS_LAB_TZ). Persist with
                                       SAI_ENABLE_HARNESS_LAB=1 in .env
    --pentest                          Include Kali pentest service
    --computer-desktop                 Include VNC desktop container
    --companions                       Also start the companion stacks declared in
                                       docker/companions.local.jsonc (own compose projects,
                                       reachable from the gateway under their alias)
    --all                              Include all remaining optional services and
                                       the companion stacks
                                     start and stop also load docker-compose.override.yml
                                     when it exists, last, after docker-compose.yml
  stop  [--volumes]                  Stop services and companion stacks (--volumes wipes DB volumes incl. engram RAG, flat-file memory, uploaded files; companions keep their data)
  wipe  --yes                        Wipe runtime DATA in place (Redis, Postgres
                                     incl. pgvector, QuestDB, MemGraph, audit log)
                                     while containers keep running; config kept
  config build                       Merge config/ + workspace/ → starlingai.json
  config split [source.json]         Decompose into two-zone layout
  memory export [--vault <path>]     Mirror durable memory → Obsidian-style Markdown vault
    [--no-sessions]                    (skip recent-session summaries)
  memory import [--vault <path>]     Re-ingest edited managed vault notes into the store
  models list                        Configured chat models, their profiles and thinking family
  models info <id> [--json]          What the model server says (context per slot, template,
                                     model file; never loads a model) + the profile in force
  models probe <id> [--parts thinking,tools,json,vision] [--repeats N] [--json]
                                     Measure the model and print a suggested profile with
                                     its diff (nothing is written; adopt it in config)
  env-check [--strict]               Report config $VAR refs not satisfied by .env
  token [--user X] [--role X]        Generate dashboard JWT
  migrate-account-ids [flags]        Move per-account storage to account ids (a dry run
                                     unless --apply --plan <hash>; apply needs a gateway
                                     restarted with SAI_MAINTENANCE=account-migration)
    --adopt <user>[=<id>]              Move what <user> stored to that account (repeatable)
    --adopt-legacy-records             Adopt for every roster record without an id
    --hold <user>                      Keep a deleted account's directories in place
    --archive-unmapped                 Archive directories nobody can be mapped to
    --adopt-retired <archive>=<id>     Restore an archived directory into an account
    --oidc-issuer-alias <old>=<new>    Rename an identity provider's issuer
    --reset                            Every account starts empty (archives the old data)
    --purge-retired <id>               Remove what a deleted/retired account left
    --json                             Print the gateway's answer as JSON
  health                             Check service health endpoints
  dev [gateway|web]                  Start development mode
`);

  // A fork's own commands, so `sai help` documents the whole CLI it actually has.
  const extensionCommands = discoverExtensionCommands();
  if (extensionCommands.size > 0) {
    console.log(`${BOLD}Extension commands:${RESET}`);
    for (const [name, entry] of [...extensionCommands].sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`  ${name.padEnd(35)}Provided by the "${entry.ext}" extension`);
    }
    console.log("");
  }
}

function ensureCommand(cmd, errMsg) {
  try { execSync(cmd, { stdio: "ignore" }); }
  catch { fail(errMsg); process.exit(1); }
}

// `ensureCommand("docker", …)` only proves the CLI binary exists — it never contacts
// the daemon, so with Docker Desktop stopped the preflight prints "✓ Docker available"
// and the run dies minutes later inside `docker compose` with a raw npipe stack trace.
// `docker info` actually round-trips to the engine, so a stopped daemon fails HERE,
// immediately, with an actionable message.
function ensureDockerDaemon() {
  try { execSync("docker info --format {{.ServerVersion}}", { stdio: "ignore" }); }
  catch {
    fail("Docker daemon is not reachable — start Docker Desktop, wait until the engine shows 'running', then retry.");
    process.exit(1);
  }
}

// Best-effort host NVIDIA-GPU probe so `sai start --rag` only adds the GPU overlay
// (docker-compose.gpu.yml) when a GPU is actually present — otherwise the reranker's
// device reservation would abort the whole `up` on a GPU-less machine. nvidia-smi
// exists wherever the NVIDIA driver is installed (Linux + Windows/Docker Desktop).
function hasNvidiaGpu() {
  try { execSync("nvidia-smi -L", { stdio: "ignore" }); return true; }
  catch { return false; }
}

/** git's trimmed output in the repo root, or null when git failed or is missing. */
function gitOutput(args) {
  try { return execFileSync("git", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim(); }
  catch { return null; }
}

function loadDotEnv() {
  if (!existsSync(".env")) return;
  const lines = readFileSync(".env", "utf-8").split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2];
    }
  }
}

// The internal sidecar tokens are mandatory in docker-compose (`${VAR:?}`), so a
// value must exist in .env before ANY compose command — otherwise interpolation
// fails and even `down`/`logs` abort. First-run setup writes them, but a .env
// that predates these vars (upgrade path) needs a backfill. Generate any that
// are missing or empty; never overwrite an existing value. These are opaque
// bearer tokens the gateway and each sidecar both read from the same .env, so a
// freshly generated value stays in sync across containers on the next start.
function ensureInternalSecrets() {
  const added = backfillInternalTokens(".env");
  for (const { key, value } of added) process.env[key] = value;
  if (added.length) ok(`Generated missing internal service token(s): ${added.map(({ key }) => key).join(", ")}`);
}

/** Whether this runs inside WSL and its Docker is Docker Desktop, whose engine is not in that Linux. */
function isDockerDesktopFromWsl() {
  if (process.platform !== "linux" || !/microsoft/i.test(release())) return false;
  return execFileSync("docker", ["info", "--format", "{{.OperatingSystem}}"], { encoding: "utf8" }).trim() === "Docker Desktop";
}

/** The names of this stack's images and of the gateway's network, as Compose reads its files. */
function readStack(composeFiles) {
  const config = execFileSync("docker", ["compose", ...composeFiles, "--profile", "build-only", "--profile", "blender", "config", "--format", "json"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024,
  });
  return stackNames(JSON.parse(config));
}

/** The commit an image is labelled with, "" when it has no such label, null when there is no such image. */
function imageRevision(image) {
  try {
    return execFileSync("docker", ["image", "inspect", "--format", `{{with .Config.Labels}}{{index . "${BUILD_REVISION_LABEL}"}}{{end}}`, image], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

async function waitForHealth() {
  hdr("Waiting for services to become healthy...");
  const endpoints = [
    "http://localhost:8765/healthz",
    "http://localhost:3001",
    "http://localhost:3002",
  ];

  const maxWait = 180_000;
  const interval = 5_000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    let allOk = true;
    for (const url of endpoints) {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (!resp.ok) allOk = false;
      } catch { allOk = false; }
    }
    if (allOk) break;
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, interval));
  }
  console.log();

  const names = ["Gateway", "Web UI", "Tutorials"];
  for (let i = 0; i < endpoints.length; i++) {
    try {
      const resp = await fetch(endpoints[i], { signal: AbortSignal.timeout(3000) });
      if (resp.ok) ok(names[i]);
      else warn(`${names[i]} not yet responding`);
    } catch {
      warn(`${names[i]} not yet responding`);
    }
  }
}

/** The companion stacks of docker/companions.local.jsonc (scripts/companion-stacks.mjs) whose compose file exists. */
function loadCompanionStacks() {
  const { stacks, error } = readCompanionStacks();
  if (error) {
    warn(`${error} — no companion stack is started or stopped`);
    return [];
  }
  return stacks.filter((stack) => {
    if (existsSync(stack.compose)) return true;
    warn(`${COMPANIONS_FILE}: ${stack.name}'s compose file ${stack.compose} does not exist — skipped`);
    return false;
  });
}

/**
 * `docker compose` on one companion stack, in the environment `sai` was started with (HOST_ENV) and
 * in its compose file's directory: run from this checkout, on another drive than the stack's build
 * context, compose's build failed before building anything ("failed to execute bake").
 */
function runCompanion(stack, network, args, { override = true, keepRunning = [] } = {}) {
  return run([...companionCompose(stack, network, { override, keepRunning }), ...args], undefined, { env: HOST_ENV, cwd: dirname(resolve(stack.compose)) });
}

/** Says so when the compose files include docker-compose.override.yml (scripts/compose-files.mjs). */
function noteComposeOverride(composeFiles) {
  if (composeFiles.includes(OVERRIDE_COMPOSE_FILE)) info(`${OVERRIDE_COMPOSE_FILE} found — loaded last, after ${BASE_COMPOSE_FILE}`);
}

/** The services of a companion stack to give a restart policy, read from its resolved compose config; none when it cannot be read. */
function companionServicesToKeepRunning(stack) {
  try {
    const output = execFileSync("docker", ["compose", "-p", stack.name, "-f", stack.compose, "config", "--format", "json"], {
      env: HOST_ENV,
      cwd: dirname(resolve(stack.compose)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return servicesToKeepRunning(JSON.parse(output));
  } catch (err) {
    const reason = err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err);
    warn(`${stack.name}: its compose config could not be read (${reason}) — started without restart policies`);
    return [];
  }
}

/** Takes the declared companion stacks down, without their volumes; one that fails is reported, not fatal. */
async function stopCompanionStacks(composeFiles) {
  const companions = loadCompanionStacks();
  if (companions.length === 0) return;
  const { internalNetwork } = readStack(composeFiles);
  for (const stack of companions) {
    const exitCode = process.exitCode;
    try {
      await runCompanion(stack, internalNetwork, ["down"]);
      ok(`${stack.name} stopped (its data kept)`);
    } catch (err) {
      process.exitCode = exitCode;
      warn(`${stack.name} did not stop: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Run a command. Accepts either:
 *   run("cmd", ["arg1", "arg2"])
 *   run(["cmd", "arg1", "arg2"])
 * `env` replaces the environment the command runs in, `cwd` its directory (default: this process's).
 */
function run(cmdOrParts, args, { env, cwd } = {}) {
  let parts;
  if (Array.isArray(cmdOrParts)) {
    parts = cmdOrParts;
  } else if (Array.isArray(args)) {
    parts = [cmdOrParts, ...args];
  } else {
    parts = [cmdOrParts];
  }
  // Use a single shell string to avoid Node DEP0190 warning
  // and ensure arguments are passed correctly on all platforms
  const shellCmd = parts.join(" ");
  return new Promise((resolve, reject) => {
    const child = spawn(shellCmd, [], { stdio: "inherit", shell: true, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) });
    child.on("close", (code) => {
      if (code !== 0) {
        process.exitCode = code ?? 1;
        reject(new Error(`Command exited with code ${code}: ${shellCmd}`));
      } else {
        resolve();
      }
    });
    child.on("error", reject);
  });
}

// Run the dispatcher only after every module-scope declaration above is initialized.
// Catch instead of letting the rejection escape: the child's own stderr already showed
// the real error (stdio: inherit), so the Node-internal stack trace is pure noise — and
// an explicit exit code makes `sai stop && sai start` chains short-circuit reliably.
await main().catch((err) => {
  fail(err?.message ?? String(err));
  process.exit(typeof process.exitCode === "number" && process.exitCode !== 0 ? process.exitCode : 1);
});
