/**
 * The model settings of an installation that setup wired to a model server.
 *
 * The configuration in config/ + workspace/ names the models of the cluster it was written on: a model
 * for progress messages, one for facts, one for vectors, three for pictures, one for small decisions.
 * SAI_PRIMARY_MODEL replaces the main model alone, so everything else went on asking somebody else's
 * server for models it does not have. Setup asks the server what it has and writes the answer into a
 * shard of its own, which the configuration build lays over the shipped ones: a model the server has is
 * left alone, one it does not have is switched off, and whatever named the main model names the new one.
 *
 * Node built-ins and the copy of json5 only: the wizard and the launchers run this in a bare
 * node:22-alpine container.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mergeShards } from "./config-build.mjs";
import { PRODUCT } from "./product.mjs";
import JSON5 from "./vendor/json5.mjs";

/** The shard, in a folder of its installation. Git-ignored, like every *.local.jsonc. */
export const SETUP_SHARD = join("workspace", "agents", "01-setup.local.jsonc");

/** The context window counted on where the server does not say what it has. docker-compose.ollama.yml sets the same. */
export const DEFAULT_CONTEXT = 32_768;
/** Below this, instructions, tools and an answer do not fit side by side. */
const TIGHT_CONTEXT = 16_384;
/** The schema's floor (packages/core/src/config/schema.ts, contextWindow). */
const SMALLEST_CONTEXT = 2_048;

/** In a shard written without the server's list: the launcher asks again on its next start. */
const ASK_AGAIN = "The server did not say which models it has when this was written";

/** The id as a server knows it, without the prefix of the provider it is reached through. */
const bare = (id) => id.replace(/^(lmstudio|primary|local)\//, "");

async function getJson(url, apiKey, { timeoutMs = 6_000, body } = {}) {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: response.ok ? await response.json().catch(() => undefined) : undefined };
  } catch {
    return { status: 0, body: undefined };
  }
}

const withoutSlash = (url) => url.replace(/\/+$/, "");
const entriesOf = (body) => (Array.isArray(body?.data) ? body.data.filter((entry) => typeof entry?.id === "string") : []);

/** The models an OpenAI-compatible server lists. Never throws: one that is away (status 0) or refuses lists none. */
export async function askServer(baseUrl, apiKey) {
  const { status, body } = await getJson(`${withoutSlash(baseUrl)}/models`, apiKey);
  const entries = entriesOf(body);
  return { status, answered: status >= 200 && status < 300, entries, models: entries.map((entry) => entry.id) };
}

/** The context window the server runs `model` with; undefined where it does not say. */
async function contextOf(baseUrl, apiKey, model, entries) {
  const listed = entries.find((entry) => entry.id === model);
  // OpenRouter and llama-swap; vLLM; llama.cpp.
  const said = [listed?.context_length, listed?.max_model_len, listed?.meta?.n_ctx];
  const root = withoutSlash(baseUrl).replace(/\/v1$/, "");
  if (!said.some(Number.isFinite)) {
    const [lmStudio, llamaCpp] = await Promise.all([
      getJson(`${root}/api/v0/models`, apiKey),
      listed?.owned_by === "llamacpp" ? getJson(`${root}/props`, apiKey) : {},
    ]);
    said.push(entriesOf(lmStudio.body).find((entry) => entry.id === model)?.loaded_context_length);
    said.push(llamaCpp.body?.default_generation_settings?.n_ctx);
  }
  return said.find((tokens) => Number.isFinite(tokens) && tokens > 0);
}

/** The first of `candidates` the server makes a vector with. A list alone does not tell: some leave them out of it. */
async function firstEmbedding(baseUrl, apiKey, candidates) {
  for (const id of candidates) {
    const { body } = await getJson(`${withoutSlash(baseUrl)}/embeddings`, apiKey, { timeoutMs: 30_000, body: { model: bare(id), input: "test" } });
    if (Array.isArray(body?.data?.[0]?.embedding) || typeof body?.data?.[0]?.embedding === "string") return id;
  }
  return "";
}

/** What setup knows about the server behind `env`. Only an OpenAI-compatible one is asked: the other two are known. */
async function learnServer(env, embeddings) {
  // Where .env names the embedding model, or none, that is the answer.
  const open = env.SAI_EMBEDDING_MODEL === undefined;
  const nothing = { answered: true, models: [], embedding: open ? "" : undefined };
  if (env.SAI_MODEL_BACKEND !== "openai-compatible") return nothing;
  const { SAI_PRIMARY_MODEL_URL: url, SAI_PRIMARY_MODEL_KEY: key } = env;
  const { status, answered, entries, models } = await askServer(url, key);
  if (!answered) return { ...nothing, answered, status };
  const candidates = [...new Set([...embeddings.filter(Boolean), ...models.filter((id) => /embed/i.test(id)).slice(0, 4).map((id) => `lmstudio/${id}`)])];
  const [context, embedding] = await Promise.all([
    contextOf(url, key, bare(env.SAI_PRIMARY_MODEL), entries),
    open ? firstEmbedding(url, key, candidates) : undefined,
  ]);
  return { answered, models, context, embedding, llamaCpp: entries.some((entry) => /^llama-?(cpp|swap)$/.test(entry.owned_by ?? "")) };
}

/**
 * The settings for `env`'s server over the `shipped` configuration.
 *
 * `server.models` are the ids it lists, `server.context` its window, `server.embedding` the model it
 * makes vectors with ("" for none, undefined where .env decides that).
 */
export function modelSettings(shipped, env, server) {
  const model = shipped.agents?.defaults?.model ?? {};
  const chosen = env.SAI_PRIMARY_MODEL;
  const ownServer = env.SAI_MODEL_BACKEND === "openai-compatible";
  const kept = (id) => {
    if (id === model.primary) return chosen;
    return ownServer && server.models.includes(bare(id)) ? id : "";
  };
  const picture = shipped.multimodal?.imageGeneration ?? {};
  const pictures = Object.fromEntries(["model", "qualityModel", "balancedModel"].filter((key) => picture[key]).map((key) => [key, kept(picture[key])]));
  const tiers = Object.fromEntries(Object.entries(model.tiers ?? {})
    .filter(([tier]) => tier !== "routing" || env.SAI_ROUTING_MODEL === undefined)
    .map(([tier, id]) => [tier, kept(id)]));
  const window = env.SAI_MODEL_BACKEND === "anthropic" ? undefined
    : Math.max(SMALLEST_CONTEXT, Math.min(server.context ?? DEFAULT_CONTEXT, model.contextWindow ?? DEFAULT_CONTEXT));
  return {
    agents: {
      defaults: {
        model: {
          ...(window ? { contextWindow: window } : {}),
          ...(server.embedding === undefined ? {} : { embeddingModel: server.embedding }),
          tiers,
          // The effort was measured on the model it is meant for.
          ...(tiers.distillation === "" ? { tierReasoningEffort: { distillation: "none" } } : {}),
          // A field of llama.cpp's own, which reuses its cache without it too; other servers may refuse the request over it.
          ...(ownServer && !server.llamaCpp ? { promptCache: false } : {}),
        },
      },
    },
    computerUse: { visionModel: kept(shipped.computerUse?.visionModel ?? "") || chosen },
    decisions: { systemOne: { model: kept(shipped.decisions?.systemOne?.model ?? "") } },
    multimodal: { files: { visionModel: kept(shipped.multimodal?.files?.visionModel ?? "") || chosen }, imageGeneration: pictures },
  };
}

function shardText(settings, answered) {
  return `// Written by setup for the model server it was given: "" switches off what that server has no model for.
// Setup writes it anew when it runs again. To have the server asked again, delete this file and run the
// launcher. Settings of your own go into workspace/zz-own.local.jsonc, which is read last.
${answered ? "" : `// ${ASK_AGAIN}: the launcher asks it again on every start until it does.\n`}${JSON.stringify(settings, null, 2)}
`;
}

/** Whether the launcher has to write the shard: there is none, or the server was away when it was written. */
export function needsSetupShard(folder) {
  const path = join(folder, SETUP_SHARD);
  return !existsSync(path) || readFileSync(path, "utf8").includes(ASK_AGAIN);
}

const parsed = (path) => { try { return JSON5.parse(readFileSync(path, "utf8")); } catch { return undefined; } };

/**
 * Asks the server in `env` and writes the shard into `folder`, over the configuration in `repo`.
 * Returns what to tell the person, one line each: { ok } or { warn }.
 *
 * An installation from before there was such a shard ran without accounts, on a configuration file that
 * did not know them. Its chats and its memory are stored that way, and with accounts switched on nobody
 * would reach them (QUICKSTART.md, "Upgrading to account ids"): it stays without. It also keeps its
 * embedding model where the server still has it, because the vectors it has stored are that model's.
 */
export async function writeSetupShard({ repo, folder, env }) {
  const path = join(folder, SETUP_SHARD);
  const earlier = parsed(path);
  const current = parsed(join(folder, PRODUCT.configFileName));
  const auth = earlier ? earlier.auth : current && current.auth?.enabled !== true ? { enabled: false } : undefined;
  const shipped = mergeShards(repo, { except: join(repo, SETUP_SHARD) }) ?? {};
  const server = await learnServer(env, [current?.agents?.defaults?.model?.embeddingModel, shipped.agents?.defaults?.model?.embeddingModel]);
  const settings = { ...(auth ? { auth } : {}), ...modelSettings(shipped, env, server) };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, shardText(settings, server.answered));
  return report(settings, env, server);
}

function report(settings, env, server) {
  const lines = [];
  if (!server.answered) {
    lines.push({ warn: `The model server did not say which models it has (${server.status ? `HTTP ${server.status}` : "no answer"}). Until it does, everything runs on the main model alone; the launcher asks again on its next start.` });
  }
  if (env.SAI_MODEL_BACKEND !== "openai-compatible") return lines;
  const { contextWindow, embeddingModel } = settings.agents.defaults.model;
  if (server.context === undefined) {
    lines.push({ warn: `The server does not say how much text the model takes at once. StarlingAI counts on ${DEFAULT_CONTEXT} tokens: load the model with at least that, better 65536 (LM Studio: Context Length; Ollama: OLLAMA_CONTEXT_LENGTH; llama.cpp: -c).` });
  } else if (server.context < TIGHT_CONTEXT) {
    lines.push({ warn: `The server runs the model with ${server.context} tokens of context, too few to work with. Load it with ${DEFAULT_CONTEXT} or more (LM Studio: Context Length; Ollama: OLLAMA_CONTEXT_LENGTH; llama.cpp: -c), then delete ${SETUP_SHARD.replaceAll("\\", "/")} and run the launcher.` });
  } else {
    lines.push({ ok: `Context window: ${contextWindow} tokens` });
  }
  if (embeddingModel) lines.push({ ok: `Search by meaning: ${bare(embeddingModel)}` });
  else if (server.answered && embeddingModel === "") lines.push({ warn: "The server has no embedding model, so memory and documents are searched by words, not by meaning. Load one, then enter it in the dashboard: Agent tuning, Model Routing, Embedding Model." });
  return lines;
}
