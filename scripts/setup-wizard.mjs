#!/usr/bin/env node
/**
 * StarlingAI guided setup wizard — Docker-only first-run.
 *
 * Runs inside a bare `node:22-alpine` container (no pnpm, no dependency
 * install) with the repo mounted, so the *only* host prerequisite is Docker.
 * It uses Node built-ins exclusively (its sibling modules folder-owner.mjs,
 * master-key.mjs and product.mjs do too).
 *
 * What it does:
 *   1. Generates the core secrets (JWT, master key, Postgres password); a
 *      JWT secret or master key still set to a template placeholder is
 *      replaced as well.
 *   2. Asks which model backend to use:
 *        A) a model you provide  — Anthropic API key, or any OpenAI-compatible
 *           endpoint (LM Studio, vLLM, llama.cpp, OpenAI, …)
 *        B) a local model via Ollama — no API key, pulled automatically
 *   3. Optionally wires one chat channel (Telegram) now.
 *   4. Writes everything to `.env`, bootstraps `starlingai.json` from the
 *      shipped example (the gateway re-parses it as JSON5), and mints a
 *      dashboard login token so the browser opens already signed in.
 *
 * Flags:
 *   --defaults   Non-interactive. Uses sensible defaults (OpenAI-compatible
 *                LM Studio at host.docker.internal) — used by CI and the
 *                launchers' unattended path. Env overrides honoured:
 *                SAI_SETUP_BACKEND=byo-openai|byo-anthropic|ollama,
 *                SAI_SETUP_MODEL, SAI_SETUP_URL, SAI_SETUP_API_KEY.
 */
import { randomBytes, createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { homedir } from "node:os";
import { handToFolderOwner } from "./folder-owner.mjs";
import { decideMasterKey, findSealedStores, isPlaceholderSecret, keepReplacedKey, stateRoots } from "./master-key.mjs";
import { PRODUCT } from "./product.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const CWD = process.cwd();
const ENV_FILE = join(CWD, ".env");
const CONFIG_FILE = join(CWD, PRODUCT.configFileName);
const EXAMPLE_CONFIG = join(REPO_ROOT, PRODUCT.exampleConfigFileName);
const TOKEN_DIR = join(CWD, PRODUCT.stateDirName);
const TOKEN_FILE = join(TOKEN_DIR, "dashboard-token.txt");

const NON_INTERACTIVE = process.argv.includes("--defaults") || !input.isTTY;

// ── tiny ANSI helpers (mirrors scripts/setup.mjs) ───────────────────────────
const BOLD = "\x1b[1m", GREEN = "\x1b[32m", YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m", DIM = "\x1b[2m", RESET = "\x1b[0m";
const log = (m = "") => console.log(m);
const ok = (m) => console.log(`${GREEN}✓${RESET} ${m}`);
const warn = (m) => console.log(`${YELLOW}⚠${RESET} ${m}`);
const info = (m) => console.log(`${CYAN}ℹ${RESET} ${m}`);

// ── .env read/merge/write (order-preserving, never clobbers existing keys) ───
function readEnv() {
  const env = {};
  if (!existsSync(ENV_FILE)) return env;
  for (const line of readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}
function writeEnv(env) {
  const body = Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  writeFileSync(ENV_FILE, body, { mode: 0o600 });
}
/** Keep the bundled SeaweedFS's own credential file in sync with the gateway's rotated S3
 *  env, so the object store isn't left on the shipped `starlingai-dev-secret` default. The
 *  committed file keeps that dev default as a template; this rewrites the LOCAL copy. */
function syncSeaweedfsS3Config(accessKey, secretKey) {
  const p = join(REPO_ROOT, "docker", "seaweedfs", "s3-config.json");
  if (!existsSync(p)) return;
  const cfg = { identities: [{ name: "starlingai", credentials: [{ accessKey, secretKey }], actions: ["Admin", "Read", "Write", "List", "Tagging"] }] };
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
}

// ── HS256 JWT minting (mirrors scripts/gen-token.mjs) ────────────────────────
// A bootstrap token (`bst`), as gen-token.mjs mints: under multi-user auth an instance credential,
// never an account, so it keeps working once accounts exist.
function b64url(value) {
  return Buffer.from(value).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function mintToken(secret, { userId = "admin", role = "admin", ttlSeconds = 30 * 86400 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ sub: userId, role, bst: true, iat: now, exp: now + ttlSeconds }));
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64")
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${header}.${payload}.${sig}`;
}

// ── model-endpoint probe — validate the chosen model actually answers BEFORE
// declaring setup done, and list the loaded ids so the user picks a real one
// (no guessing). Best-effort: a failure never throws into setup.
async function probeOpenAi(baseUrl, apiKey) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return { reachable: true, models: [], status: res.status };
    const body = await res.json().catch(() => ({}));
    const models = Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter(Boolean) : [];
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  }
}

async function main() {
  log(`\n${BOLD}🐦 StarlingAI — guided setup${RESET}\n`);
  if (NON_INTERACTIVE) {
    if (process.argv.includes("--defaults")) info("Running non-interactively (--defaults).");
    // A double-clicked launcher that didn't allocate a TTY silently lands here —
    // make that loud so the user knows defaults (not their input) are being used.
    else warn("No interactive terminal detected — using DEFAULTS (local model at host.docker.internal:1234). Re-run `pnpm sai setup` in a real terminal to choose a backend.");
  }

  const env = readEnv();
  const rl = NON_INTERACTIVE ? null : createInterface({ input, output });
  const ask = async (q, def = "") => {
    if (!rl) return def;
    const a = (await rl.question(`${q}${def ? ` ${DIM}[${def}]${RESET}` : ""}: `)).trim();
    return a || def;
  };
  const choose = async (q, options, defIdx = 0) => {
    if (!rl) return defIdx;
    log(`\n${BOLD}${q}${RESET}`);
    options.forEach((o, i) => log(`  ${CYAN}${i + 1}${RESET}) ${o}`));
    const a = (await rl.question(`Choose ${DIM}[${defIdx + 1}]${RESET}: `)).trim();
    const n = Number.parseInt(a, 10);
    return Number.isInteger(n) && n >= 1 && n <= options.length ? n - 1 : defIdx;
  };

  try {
    // ── 1. secrets ──────────────────────────────────────────────────────────
    let changed = false;
    // A template JWT secret is public: anyone could sign an admin token with it. It signs tokens and
    // seals nothing, so replacing it only signs everyone out.
    if (!env.SAI_JWT_SECRET || env.SAI_JWT_SECRET.length < 32 || isPlaceholderSecret(env.SAI_JWT_SECRET)) {
      const placeholder = isPlaceholderSecret(env.SAI_JWT_SECRET);
      env.SAI_JWT_SECRET = randomBytes(48).toString("base64url"); changed = true;
      ok(placeholder
        ? "Replaced the template SAI_JWT_SECRET placeholder with a generated secret (restart the stack to sign tokens with it)"
        : "Generated SAI_JWT_SECRET");
    }
    // A template value (the placeholder .env.example used to ship) is public and seals nothing, so it
    // is replaced like a missing key, unless data is already sealed with it (scripts/master-key.mjs).
    const masterKey = decideMasterKey(env.SAI_MASTER_KEY, () => findSealedStores({
      cwd: CWD,
      roots: stateRoots({ cwd: CWD, home: homedir() }),
      stateDirNames: [".starlingai", PRODUCT.stateDirName, ...(PRODUCT.legacyStateDirNames ?? [])],
      credStore: env.SAI_CRED_STORE,
    }));
    if (masterKey.action === "generate") {
      // Keep the value being replaced, so a wrong "nothing is sealed" decision can be undone.
      const kept = env.SAI_MASTER_KEY ? keepReplacedKey({ dir: TOKEN_DIR, value: env.SAI_MASTER_KEY, reason: masterKey.reason }) : null;
      env.SAI_MASTER_KEY = randomBytes(48).toString("base64url"); changed = true;
      if (masterKey.reason === "placeholder") {
        ok("Replaced the template SAI_MASTER_KEY placeholder with a generated key (credential encryption)");
        // A gateway started before this run still holds the old key, and the credential store creates
        // its salt on the first write: a credential stored now would be sealed with the old key and be
        // unreadable after the next start.
        warn("If the stack is running, restart it now (`pnpm sai start`) before storing any credential: "
          + `the running gateway keeps the old key until it restarts. The old value is kept in ${kept}.`);
      } else {
        ok(`Generated SAI_MASTER_KEY (credential encryption)${kept ? `; the old value is kept in ${kept}` : ""}`);
      }
    } else if (masterKey.reason === "placeholder-sealed") {
      warn(`SAI_MASTER_KEY is still a template placeholder, which is public, and data is already sealed with it: ${masterKey.sealedStores.join(", ")}. `
        + "Kept it so that data stays readable. To rotate: stop the stack, move those files aside, empty SAI_MASTER_KEY in .env, "
        + "re-run `pnpm sai setup`, then enter the stored credentials again.");
    }
    if (!env.POSTGRES_PASSWORD) {
      env.POSTGRES_PASSWORD = randomBytes(24).toString("base64url"); changed = true; ok("Generated POSTGRES_PASSWORD");
    }
    // Internal sidecars must never start open merely because they share a
    // Docker network with another service. The gateway supplies these tokens
    // on every call; setup owns their lifecycle just like database credentials.
    // Fill only when empty — never rotate an operator's deliberately-set token,
    // which would desync the value from an already-running sidecar container.
    if (!env.SAI_MAIL_SERVICE_TOKEN) {
      env.SAI_MAIL_SERVICE_TOKEN = randomBytes(32).toString("base64url"); changed = true; ok("Generated SAI_MAIL_SERVICE_TOKEN");
    }
    if (!env.SAI_COMPUTER_REMOTE_TOKEN) {
      env.SAI_COMPUTER_REMOTE_TOKEN = randomBytes(32).toString("base64url"); changed = true; ok("Generated SAI_COMPUTER_REMOTE_TOKEN");
    }
    if (!env.SAI_PDF_MCP_TOKEN) {
      env.SAI_PDF_MCP_TOKEN = randomBytes(32).toString("base64url"); changed = true; ok("Generated SAI_PDF_MCP_TOKEN");
    }
    if (!env.SAI_CALC_MCP_TOKEN) {
      env.SAI_CALC_MCP_TOKEN = randomBytes(32).toString("base64url"); changed = true; ok("Generated SAI_CALC_MCP_TOKEN");
    }
    // Object-store (bundled SeaweedFS) secret — rotate off the shipped dev default and keep
    // SeaweedFS's own credential file in sync with the gateway's SAI_S3_* env.
    if (!env.SAI_S3_SECRET_ACCESS_KEY || env.SAI_S3_SECRET_ACCESS_KEY === "starlingai-dev-secret") {
      env.SAI_S3_ACCESS_KEY_ID = env.SAI_S3_ACCESS_KEY_ID || "starlingai";
      env.SAI_S3_SECRET_ACCESS_KEY = randomBytes(24).toString("base64url");
      syncSeaweedfsS3Config(env.SAI_S3_ACCESS_KEY_ID, env.SAI_S3_SECRET_ACCESS_KEY);
      changed = true; ok("Generated SAI_S3_SECRET_ACCESS_KEY (object store) + synced SeaweedFS creds");
    }
    if (!changed) info("Secrets already present — preserving them.");

    // ── 2. model backend ─────────────────────────────────────────────────────
    const backendChoice = NON_INTERACTIVE
      ? ({ "byo-openai": 0, "byo-anthropic": 1, ollama: 2 }[process.env.SAI_SETUP_BACKEND ?? "byo-openai"] ?? 0)
      : await choose("How should the swarm reach a language model?", [
          "Connect to an OpenAI-compatible provider (LM Studio, Ollama, vLLM, llama.cpp, LocalAI, OpenRouter, OpenAI…)",
          "Use Anthropic (Claude) with my API key",
          "Run a local model with Ollama — no API key, pulled + managed for me",
        ]);

    // Reset prior backend wiring so re-running cleanly switches backends. Includes
    // the model-tier overrides so a switch away from a backend that disabled them
    // (Anthropic/Ollama) restores the config defaults for the next backend.
    for (const k of ["SAI_MODEL_BACKEND", "SAI_OLLAMA_MODEL", "SAI_FALLBACK_MODEL", "SAI_EMBEDDING_MODEL", "SAI_ROUTING_MODEL"]) delete env[k];

    if (backendChoice === 1) {
      // Anthropic (Claude) — best for constrained hardware: zero local VRAM.
      let key = NON_INTERACTIVE ? (process.env.SAI_SETUP_API_KEY ?? "") : await ask("Anthropic API key (sk-ant-…)");
      // Refuse to finish this backend with no key — re-prompt once, else fall back.
      if (!NON_INTERACTIVE && !key) {
        warn("This backend needs an Anthropic key (or connect Claude later via the dashboard's Local↔Claude switch).");
        key = (await ask("Paste your Anthropic API key, or leave blank to skip")).trim();
      }
      const model = NON_INTERACTIVE ? (process.env.SAI_SETUP_MODEL ?? "claude-sonnet-4-6")
        : await ask("Default Claude model id", "claude-sonnet-4-6");
      if (key) { env.ANTHROPIC_API_KEY = key; ok("Anthropic key saved."); }
      else warn("No key entered — set ANTHROPIC_API_KEY in .env (or use the dashboard switch) before delegating.");
      env.SAI_PRIMARY_MODEL = `anthropic/${model}`;
      env.SAI_MODEL_BACKEND = "anthropic";
      // Anthropic serves no local embedding or small routing-tier model, and the
      // config defaults pin those to Qwen ids on the LM Studio endpoint — which
      // Anthropic can't serve. Disable both (empty) so document-RAG degrades to
      // keyword search and the fast-lane uses the full path, instead of erroring
      // every turn against a model that isn't there. (fallback follows primary.)
      env.SAI_EMBEDDING_MODEL = "";
      env.SAI_ROUTING_MODEL = "";
      ok(`Model backend: Anthropic (${env.SAI_PRIMARY_MODEL})`);
      warn("Vector document-RAG + the routing fast-lane are OFF for Anthropic (no local embedding/routing model). Point SAI_EMBEDDING_MODEL / SAI_ROUTING_MODEL in .env at a local endpoint to enable them.");
    } else if (backendChoice === 2) {
      // Local Ollama (overlay-managed). Provider stays "lmstudio" pointing at
      // Ollama's OpenAI-compatible endpoint; the served id is the pulled tag.
      // A small Qwen at Q4 runs on modest hardware (Ollama pulls Q4 by default).
      const tag = NON_INTERACTIVE ? (process.env.SAI_SETUP_MODEL ?? "qwen2.5:7b")
        : await ask("Ollama model tag to pull (smaller = lighter on RAM/VRAM; Q4 by default)", "qwen2.5:7b");
      env.SAI_MODEL_BACKEND = "ollama";
      env.SAI_OLLAMA_MODEL = tag;
      env.SAI_PRIMARY_MODEL_URL = "http://ollama:11434/v1";
      env.SAI_PRIMARY_MODEL_KEY = "ollama";
      env.SAI_PRIMARY_MODEL = `lmstudio/${tag}`;
      // The config defaults pin the embedding + routing tiers to specific Qwen ids
      // this fresh Ollama won't have pulled. Disable both (RAG → keyword, fast-lane
      // → full path) so they degrade gracefully instead of erroring; pull an
      // embedding model (e.g. nomic-embed-text) and set SAI_EMBEDDING_MODEL to
      // lmstudio/<tag> to turn vector RAG back on. (fallback follows primary.)
      env.SAI_EMBEDDING_MODEL = "";
      env.SAI_ROUTING_MODEL = "";
      ok(`Model backend: local Ollama (${tag}) — the launcher adds docker-compose.ollama.yml`);
      warn("Embedding + routing tiers disabled for Ollama (pinned Qwen ids aren't pulled). Set SAI_EMBEDDING_MODEL / SAI_ROUTING_MODEL in .env once you pull suitable models.");
    } else {
      // Primary provider — ANY OpenAI-compatible server. host.docker.internal reaches one on
      // THIS Docker host; a remote/homelab box needs its IP; hosted aggregators use their URL.
      const url = NON_INTERACTIVE ? (process.env.SAI_SETUP_URL ?? "http://host.docker.internal:1234/v1")
        : await ask("Primary provider /v1 URL  (LM Studio/vLLM on host -> :1234/v1 · Ollama -> :11434/v1 · OpenRouter -> https://openrouter.ai/api/v1 · remote box -> http://<ip>:1234/v1)", "http://host.docker.internal:1234/v1");
      const key = NON_INTERACTIVE ? (process.env.SAI_SETUP_API_KEY ?? "lm-studio")
        : await ask("API key  (LM Studio: any value · OpenRouter: your real sk-or-... key · Ollama: anything)", "lm-studio");

      // Probe the endpoint and offer the LOADED models so the user picks a real
      // id — your Qwen3 (3.5 / 3.6) models show up here automatically. Q4 quant
      // is recommended for a good size/VRAM balance.
      let model = NON_INTERACTIVE ? (process.env.SAI_SETUP_MODEL ?? "qwen/qwen3.6-35b-a3b") : "";
      if (!NON_INTERACTIVE) {
        info(`Checking ${url} …`);
        const probe = await probeOpenAi(url, key);
        if (probe.reachable && probe.models.length) {
          ok(`Reachable — ${probe.models.length} model(s) loaded.`);
          const idx = await choose("Which loaded model should the swarm use?", [...probe.models, "Type a different id…"], 0);
          model = idx < probe.models.length ? probe.models[idx] : (await ask("Model id", probe.models[0])).trim();
        } else if (probe.reachable) {
          warn("Reachable, but no model is loaded — load a Qwen3 model (3.5 or 3.6, Q4 quant) in your server.");
          model = await ask("Default model id to use once loaded", "qwen/qwen3.6-35b-a3b");
        } else {
          warn(`Not reachable at ${url} yet — start your model server and load a Qwen3 model (3.5/3.6, Q4). The stack connects once it's up.`);
          model = await ask("Default model id to use", "qwen/qwen3.6-35b-a3b");
        }
      }
      env.SAI_PRIMARY_MODEL_URL = url;
      env.SAI_PRIMARY_MODEL_KEY = key || "lm-studio";
      env.SAI_PRIMARY_MODEL = `lmstudio/${model}`;
      env.SAI_MODEL_BACKEND = "openai-compatible";
      ok(`Model backend: ${url} (${env.SAI_PRIMARY_MODEL})`);
      // The embedding + routing tiers keep their config defaults (Qwen ids on this
      // same endpoint) — correct for an LM Studio box running the Qwen stack, but
      // a generic provider may not serve them. Leave them as-is (don't guess) and
      // tell the operator how to override if their endpoint lacks those models.
      info("Embedding + routing tiers use the config defaults (Qwen: text-embedding-qwen3-embedding-0.6b / qwen3.5-9b). If this endpoint doesn't serve them, set SAI_EMBEDDING_MODEL / SAI_ROUTING_MODEL in .env (empty to disable) so RAG + the fast-lane don't error.");
    }

    // ── 2b. identity backend (built-in accounts vs OIDC/Keycloak SSO) ─────────
    for (const k of ["SAI_AUTH_PROVIDER", "SAI_OIDC_ISSUER", "SAI_OIDC_CLIENT_ID", "SAI_OIDC_CLIENT_SECRET", "SAI_OIDC_PUBLIC_URL"]) delete env[k];
    const iamChoice = NON_INTERACTIVE
      ? ({ builtin: 0, oidc: 1 }[process.env.SAI_SETUP_IAM ?? "builtin"] ?? 0)
      : await choose("How should users sign in?", [
          "Built-in accounts — username + password, managed in the dashboard (current default)",
          "Single sign-on via OpenID Connect (Keycloak or another IdP)",
        ], 0);
    if (iamChoice === 1) {
      env.SAI_AUTH_PROVIDER = "oidc";
      const issuer = NON_INTERACTIVE ? (process.env.SAI_SETUP_OIDC_ISSUER ?? "http://keycloak:8080/realms/starlingai")
        : await ask("OIDC issuer URL", "http://keycloak:8080/realms/starlingai");
      const clientId = NON_INTERACTIVE ? (process.env.SAI_SETUP_OIDC_CLIENT_ID ?? "starlingai")
        : await ask("OIDC client id", "starlingai");
      const clientSecret = NON_INTERACTIVE ? (process.env.SAI_SETUP_OIDC_CLIENT_SECRET ?? "")
        : await ask("OIDC client secret (leave blank for a public client)");
      const publicUrl = NON_INTERACTIVE ? (process.env.SAI_SETUP_OIDC_PUBLIC_URL ?? "http://localhost:3001")
        : await ask("This gateway's public base URL (for the OIDC redirect)", "http://localhost:3001");
      env.SAI_OIDC_ISSUER = issuer;
      env.SAI_OIDC_CLIENT_ID = clientId;
      if (clientSecret) env.SAI_OIDC_CLIENT_SECRET = clientSecret;
      env.SAI_OIDC_PUBLIC_URL = publicUrl;
      ok(`Identity: OIDC SSO (${issuer})`);
      if (issuer.includes("keycloak:8080")) {
        warn("Bundled Keycloak: run `docker compose --profile keycloak up`, and add `127.0.0.1 keycloak` to your hosts file so the browser + gateway share one issuer URL. Demo login: admin / admin (change it!).");
      }
      info("Map your IdP roles to admin/operator/viewer in config auth.oidc.roleMapping — the bundled Keycloak realm pre-creates realm roles named admin/operator/viewer.");
    } else {
      info("Identity: built-in accounts — enable multi-user auth and add users in the dashboard after first login.");
    }

    // ── 3. optional chat channel ─────────────────────────────────────────────
    if (!NON_INTERACTIVE) {
      const wantTg = (await ask("Wire a Telegram bot now? Paste a bot token, or leave blank to skip")).trim();
      if (wantTg) {
        env.TELEGRAM_BOT_TOKEN = wantTg;
        ok("Telegram channel wired.");
        warn("The bot answers everybody who finds it until you enter who may write to it: in the dashboard under Settings → Channels → Telegram, field Allowed User IDs.");
      } else {
        info("No chat channel wired — you can add Telegram/Slack/Discord later in the dashboard.");
      }
    }

    writeEnv(env);
    ok(`Wrote ${ENV_FILE}`);

    // ── 4. bootstrap starlingai.json (gateway parses JSON5) ──────────────────
    if (existsSync(CONFIG_FILE)) {
      info(`${PRODUCT.configFileName} already present — leaving it untouched.`);
    } else if (existsSync(EXAMPLE_CONFIG)) {
      copyFileSync(EXAMPLE_CONFIG, CONFIG_FILE);
      ok(`Bootstrapped ${PRODUCT.configFileName} from the shipped example.`);
    } else {
      warn(PRODUCT.exampleConfigFileName + " not found — run `node scripts/config-layout.mjs build` to generate " + PRODUCT.configFileName + ".");
    }

    // ── 5. dashboard login token (auto sign-in) ──────────────────────────────
    const token = mintToken(env.SAI_JWT_SECRET);
    mkdirSync(TOKEN_DIR, { recursive: true });
    writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
    ok("Minted a 30-day dashboard login token.");

    // ── done ──────────────────────────────────────────────────────────────
    log(`\n${BOLD}Setup complete.${RESET}`);
    log(`${DIM}The launcher now builds the images and starts the stack with Docker.${RESET}`);
    log(`Dashboard: ${CYAN}http://localhost:3001/?token=${token}${RESET}\n`);
  } finally {
    rl?.close();
    handToFolderOwner(CWD);
  }
}

main().catch((err) => {
  console.error(`\n${YELLOW}Setup failed:${RESET} ${err?.stack ?? err}`);
  process.exit(1);
});
