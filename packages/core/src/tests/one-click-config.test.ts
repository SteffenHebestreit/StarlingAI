/**
 * THE ONE-CLICK LAUNCHERS START THE SAME CONFIGURATION `SAI START` DOES, FIT TO THE MODEL SERVER.
 *
 * Setup used to copy starlingai.example.json, a dump of the configuration that had fallen months behind
 * (30 agents of 50, no jobs, no mail), and no update ever reached the copy. The launchers now build
 * starlingai.json from config/ + workspace/ on every start (scripts/launcher-config.mjs). The shipped
 * shards name the models of the cluster they were written on, so setup asks the person's own server
 * what it has and writes the difference into a shard (scripts/setup-models.mjs).
 *
 * The scripts run here as the launchers run them: node with no package to import, in a folder of its own.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config/schema.js";
import { PRODUCT } from "../product/index.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (file: string): string => readFileSync(join(REPO, file), "utf8").replace(/\r\n/g, "\n");
const SHARD = join("workspace", "agents", "01-setup.local.jsonc");
const OWN = "somebody/own-model-7b";

let folder = "";
let server: Server | undefined;
let savedEnv: NodeJS.ProcessEnv = {};

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sai-one-click-"));
  savedEnv = { ...process.env };
  // The shards that ship: not this machine's own, nor what agents left in the workspace.
  const shipped = (path: string) => !/\.local\.jsonc$/.test(path) && basename(path) !== "node_modules";
  for (const part of ["scripts", "config", "workspace/agents", "workspace/hooks", "workspace/jobs", "workspace/scenes", "product.json"]) {
    if (existsSync(join(REPO, part))) cpSync(join(REPO, part), join(folder, part), { recursive: true, filter: shipped });
  }
  mkdirSync(join(folder, PRODUCT.stateDirName));
});

afterEach(async () => {
  (await import("../config/loader.js")).resetConfigForTests();
  process.env = savedEnv;
  vi.resetModules();
  await new Promise<void>((done) => { if (server) server.close(() => done()); else done(); });
  server = undefined;
  rmSync(folder, { recursive: true, force: true });
});

/** An OpenAI-compatible server that has `models` and makes vectors with those named *embed*. Its address. */
async function modelServer(models: string[], entry: Record<string, unknown> = {}): Promise<string> {
  const started = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += String(chunk); });
    request.on("end", () => {
      const answer = (status: number, body: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.url === "/v1/models") return answer(200, { data: models.map((id) => ({ id, ...entry })) });
      const asked = request.url === "/v1/embeddings" ? (JSON.parse(text) as { model: string }).model : "";
      if (/embed/.test(asked) && models.includes(asked)) return answer(200, { data: [{ index: 0, embedding: [0.1, 0.2] }] });
      return answer(404, { error: { message: "no such model" } });
    });
  });
  await new Promise<void>((done) => { started.listen(0, "127.0.0.1", done); });
  server = started;
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}/v1`;
}

/** An address nothing listens on. */
const NOBODY = "http://127.0.0.1:9/v1";

async function runScript(script: string, args: string[] = [], env: Record<string, string> = {}): Promise<{ status: number | null; output: string }> {
  const home = join(folder, "home");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ...env };
  delete childEnv["SAI_CRED_STORE"];
  const child = spawn(process.execPath, [join(folder, "scripts", script), ...args], { cwd: folder, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const status = await new Promise<number | null>((done) => { child.on("close", done); });
  return { status, output };
}

/** Setup without questions, then the launcher's build. */
async function install(setup: Record<string, string>): Promise<string> {
  // The object store's credential file lies in the repository; its secret is there already, so setup leaves it.
  writeFileSync(join(folder, ".env"), `SAI_S3_SECRET_ACCESS_KEY=${"s".repeat(48)}\n`);
  const wizard = await runScript("setup-wizard.mjs", ["--defaults"], { SAI_SETUP_IAM: "builtin", ...setup });
  expect(wizard.status, wizard.output).toBe(0);
  return wizard.output + await start();
}

async function start(): Promise<string> {
  const build = await runScript("launcher-config.mjs");
  expect(build.status, build.output).toBe(0);
  return build.output;
}

/** The configuration as the gateway of this installation reads it: the built file, with .env over it. */
async function gatewayConfig(): Promise<Config> {
  for (const line of readFileSync(join(folder, ".env"), "utf8").split("\n")) {
    const [, name, value] = /^([A-Z0-9_]+)=(.*)$/.exec(line) ?? [];
    if (name) process.env[name] = value;
  }
  process.env["SAI_CONFIG_PATH"] = join(folder, PRODUCT.configFileName);
  process.env["SAI_WORKSPACE_CONFIG_PATH"] = join(folder, "workspace");
  process.env["SAI_MUTABLE_CONFIG_PATH"] = join(folder, "runtime.json");
  vi.resetModules();
  return (await import("../config/loader.js")).loadConfig();
}

/** Every model the configuration would ask the main model server for, by where it is named. */
function modelsAsked(config: Config): Record<string, string> {
  const { model } = config.agents.defaults;
  const image = config.multimodal.imageGeneration;
  const named: Record<string, string | undefined> = {
    primary: model.primary,
    fallback: model.fallback,
    embedding: model.embeddingModel,
    ...Object.fromEntries(Object.entries(model.tiers ?? {}).map(([tier, id]) => [`tier ${tier}`, id])),
    "file vision": config.multimodal.files.visionModel,
    "screen vision": config.computerUse?.["visionModel"] as string | undefined,
    decisions: config.decisions.systemOne.model,
    ...(image?.baseUrl ? { picture: image.model, "fine picture": image.qualityModel, "balanced picture": image.balancedModel } : {}),
    ...Object.fromEntries(Object.entries(config.subAgents).map(([name, agent]) => [`agent ${name}`, agent.model?.primary])),
  };
  return Object.fromEntries(Object.entries(named).filter((entry): entry is [string, string] => Boolean(entry[1])));
}

const compiled = (): Record<string, unknown> => JSON.parse(readFileSync(join(folder, PRODUCT.configFileName), "utf8")) as Record<string, unknown>;
const names = (config: Config): string[] => [...new Set(Object.values(modelsAsked(config)))].sort();

describe("a new one-click installation", () => {
  it("has every agent, job and workflow that ships, and asks its server for no model it does not have", async () => {
    const url = await modelServer([OWN]);
    const output = await install({ SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_URL: url, SAI_SETUP_MODEL: OWN });
    const built = await runScript("config-layout.mjs", ["build"]);
    expect(built.status, built.output).toBe(0);
    const config = await gatewayConfig();
    expect(Object.keys(config.subAgents).length).toBeGreaterThan(40);
    expect(Object.keys(config.jobs).length).toBeGreaterThan(0);
    expect(names(config)).toEqual([`lmstudio/${OWN}`]);
    expect(modelsAsked(config)["tier routing"]).toBe(`lmstudio/${OWN}`);
    expect(config.multimodal.imageGeneration?.baseUrl).toBe("");
    // Accounts as they ship: nothing is stored yet that would be lost sight of.
    expect(config.auth.enabled).toBe(true);
    expect(config.agents.defaults.model).toMatchObject({ contextWindow: 32_768, promptCache: false });
    expect(output).toContain("The server does not say how much text the model takes at once.");
    expect(output).toContain("The server has no embedding model");
  });

  it("keeps the shipped models its server has, and takes the window it states", async () => {
    const shippedModel = (JSON.parse(JSON.stringify(await shippedConfig())) as Config).agents.defaults.model;
    const id = (name: string | undefined): string => (name ?? "").replace(/^lmstudio\//, "");
    const url = await modelServer(
      [OWN, "image", id(shippedModel.embeddingModel), id(shippedModel.tiers?.distillation)],
      { owned_by: "llamacpp", context_length: 20_000 },
    );
    await install({ SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_URL: url, SAI_SETUP_MODEL: OWN });
    const config = await gatewayConfig();
    expect(modelsAsked(config)).toMatchObject({
      primary: `lmstudio/${OWN}`,
      embedding: shippedModel.embeddingModel,
      "tier distillation": shippedModel.tiers?.distillation,
      picture: "image",
    });
    expect(modelsAsked(config)).not.toHaveProperty("tier narration");
    expect(modelsAsked(config)).not.toHaveProperty("fine picture");
    expect(config.agents.defaults.model).toMatchObject({
      contextWindow: 20_000,
      promptCache: true,
      tierReasoningEffort: shippedModel.tierReasoningEffort,
    });
  });

  it("finds an embedding model of another name by asking for a vector", async () => {
    const url = await modelServer([OWN, "text-embedding-of-theirs"]);
    const output = await install({ SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_URL: url, SAI_SETUP_MODEL: OWN });
    expect(modelsAsked(await gatewayConfig())["embedding"]).toBe("lmstudio/text-embedding-of-theirs");
    expect(output).toContain("Search by meaning: text-embedding-of-theirs");
  });

  it.each([
    ["ollama", "qwen2.5:7b", "lmstudio/qwen2.5:7b", 32_768],
    ["byo-anthropic", "claude-of-choice", "anthropic/claude-of-choice", 65_536],
  ])("with %s asks for the one model there is", async (backend, model, primary, window) => {
    await install({ SAI_SETUP_BACKEND: backend, SAI_SETUP_MODEL: model, SAI_SETUP_API_KEY: "a-key" });
    const config = await gatewayConfig();
    expect(names(config)).toEqual([primary]);
    expect(config.agents.defaults.model.contextWindow).toBe(window);
  });

  it("is told when its server gives the model too little room", async () => {
    const url = await modelServer([OWN], { max_model_len: 4096 });
    const output = await install({ SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_URL: url, SAI_SETUP_MODEL: OWN });
    expect(output).toContain("The server runs the model with 4096 tokens of context, too few to work with.");
  });
});

describe("the next start", () => {
  it("asks a server again that was away during setup, and settles nothing anew once it has answered", async () => {
    await install({ SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_URL: NOBODY, SAI_SETUP_MODEL: OWN });
    expect(names(await gatewayConfig())).toEqual([`lmstudio/${OWN}`]);
    const url = await modelServer([OWN, "image"]);
    const envFile = join(folder, ".env");
    writeFileSync(envFile, readFileSync(envFile, "utf8").replace(NOBODY, url));
    await start();
    const config = await gatewayConfig();
    expect(modelsAsked(config)["picture"]).toBe("image");
    expect(config.auth.enabled).toBe(true);
    const shard = readFileSync(join(folder, SHARD), "utf8");
    writeFileSync(join(folder, SHARD), shard.replace("32768", "30000"));
    await start();
    expect((await gatewayConfig()).agents.defaults.model.contextWindow).toBe(30_000);
  });

  it("brings what changed in the shards", async () => {
    await install({ SAI_SETUP_BACKEND: "ollama" });
    writeFileSync(join(folder, "workspace", "agents", "05-new.jsonc"), `{ "subAgents": { "newcomer": { "description": "New in this version." } } }`);
    await start();
    expect(compiled()).toHaveProperty("subAgents.newcomer");
  });

  it("stops at a mistake in a shard, and says in which file", async () => {
    await install({ SAI_SETUP_BACKEND: "ollama" });
    const before = readFileSync(join(folder, PRODUCT.configFileName));
    writeFileSync(join(folder, "workspace", "zz-own.local.jsonc"), `{ "agents": { `);
    const build = await runScript("launcher-config.mjs");
    expect(build.status).toBe(1);
    expect(build.output).toMatch(/could not be built: workspace[\\/]zz-own\.local\.jsonc: JSON5: invalid end of input/);
    expect(build.output).not.toContain("    at ");
    expect(readFileSync(join(folder, PRODUCT.configFileName)).equals(before)).toBe(true);
  });
});

describe("an installation from before", () => {
  const EMBEDDING = "text-embedding-nomic-embed-text-v1.5";
  const old = { agents: { defaults: { model: { primary: "lmstudio/old", embeddingModel: `lmstudio/${EMBEDDING}` } } }, subAgents: { only_one: { description: "Old." } } };
  const file = (): string => join(folder, PRODUCT.configFileName);
  /** As setup left it: .env with its server, and the example as the configuration. */
  const setUp = (url: string): void => {
    writeFileSync(join(folder, ".env"), `SAI_PRIMARY_MODEL_URL=${url}\nSAI_PRIMARY_MODEL=lmstudio/${OWN}\nSAI_MODEL_BACKEND=openai-compatible\n`);
    writeFileSync(file(), JSON.stringify(old));
  };

  it("gets the whole configuration, stays without accounts and keeps its embedding model", async () => {
    // The server has the shipped embedding model too; the stored vectors are the other one's.
    const url = await modelServer([OWN, String((await shippedConfig()).agents.defaults.model.embeddingModel).replace("lmstudio/", ""), EMBEDDING]);
    setUp(url);
    // The example as it was published is known by its digest; the digest of a build stands in for it here.
    writeFileSync(join(folder, PRODUCT.stateDirName, "config-build.sha256"), createHash("sha256").update(JSON.stringify(old)).digest("hex"));
    await start();
    const config = await gatewayConfig();
    expect(Object.keys(config.subAgents).length).toBeGreaterThan(40);
    expect(config.auth.enabled).toBe(false);
    expect(names(config)).toEqual([`lmstudio/${OWN}`, `lmstudio/${EMBEDDING}`].sort());
  });

  it("keeps a file somebody has written into, says how to move on, and is still without accounts after that", async () => {
    setUp(await modelServer([OWN]));
    const output = await start();
    expect(output).toContain(`${PRODUCT.configFileName} has changes made by hand, so it stays as it is`);
    expect(output).toContain("workspace/zz-own.local.jsonc");
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual(old);
    // What the message asks for: the changes in a file of their own, which wins over every other.
    writeFileSync(join(folder, "workspace", "zz-own.local.jsonc"), `{ "agents": { "defaults": { "model": { "contextWindow": 24000 } } } }`);
    rmSync(file());
    expect(await start()).not.toContain("changes made by hand");
    const config = await gatewayConfig();
    expect(config.auth.enabled).toBe(false);
    expect(config.agents.defaults.model.contextWindow).toBe(24_000);
  });

  it("whose .env setup never wrote gets the configuration as it ships", async () => {
    writeFileSync(join(folder, ".env"), "SAI_PRIMARY_MODEL_URL=http://127.0.0.1:9/v1\n");
    await start();
    expect(existsSync(join(folder, SHARD))).toBe(false);
    expect(compiled()).toEqual(JSON.parse(JSON.stringify(await shippedConfig())));
  });
});

describe("the launchers", () => {
  it.each([
    ["start.sh", /if \[ ! -f starlingai\.json \] && \[ -r \.env \] && ! grep -q '\^SAI_MODEL_BACKEND=' \.env; then configured=""; fi/],
    ["start.ps1", /-not \(Test-Path "starlingai\.json"\) -and -not \(Select-String -Path "\.env" -Pattern '\^SAI_MODEL_BACKEND=' -Quiet\)/],
  ])("%s builds the configuration on every start, after setup and before the images", (launcher, onlyUnlessSetUp) => {
    const code = read(launcher).split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    const build = code.search(/^&? ?docker run [^\n]*--add-host=host\.docker\.internal:host-gateway [^\n]*node scripts\/launcher-config\.mjs$/m);
    expect(build).toBeGreaterThan(code.indexOf("node scripts/setup-wizard.mjs"));
    expect(build).toBeGreaterThan(code.indexOf("node scripts/internal-tokens.mjs"));
    expect(build).toBeLessThan(code.indexOf("--profile build-only build"));
    // Without starlingai.json alone, setup ran again and replaced the model's address, its key and the sign-on.
    expect(code).toMatch(onlyUnlessSetUp);
  });

  it("give Ollama the context window setup writes down", () => {
    const [, tokens] = /^export const DEFAULT_CONTEXT = ([\d_]+);$/m.exec(read("scripts/setup-models.mjs")) ?? [];
    expect(read("docker-compose.ollama.yml")).toContain(`- OLLAMA_CONTEXT_LENGTH=${tokens?.replaceAll("_", "")}\n`);
  });
});

it("the copy of json5 is the installed one", () => {
  const installed = createRequire(join(REPO, "package.json")).resolve("json5/package.json");
  const published = readFileSync(join(installed, "..", "dist", "index.mjs"), "utf8").replace(/\r\n/g, "\n");
  const copy = read("scripts/vendor/json5.mjs");
  expect(copy.endsWith(published)).toBe(true);
  expect(copy).toContain(`json5 ${(JSON.parse(readFileSync(installed, "utf8")) as { version: string }).version} `);
});

/** The shipped shards merged, without anybody's own. */
async function shippedConfig(): Promise<Config> {
  // @ts-expect-error — plain .mjs, no types
  const { mergeShards } = await import("../../../../scripts/config-build.mjs") as { mergeShards: (root: string, options: { except: string }) => Config };
  return mergeShards(folder, { except: join(folder, SHARD) });
}
