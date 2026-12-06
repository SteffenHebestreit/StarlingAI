/**
 * What a model server says about a model, read without side effects: its OpenAI model list, and,
 * on llama.cpp, each loaded instance's `/props` (context per slot, chat template, model file,
 * modalities). The facts feed the model profile page, `sai models info`, the probe's suggestion
 * and the fingerprint that notices a different model behind the same id.
 *
 * NEVER LOADS A MODEL. Behind llama-swap, `/upstream/<id>/props` starts a model that is not
 * running — and on a shared cluster that can evict another one. So props are read only for an
 * instance llama-swap itself lists as loaded, and a selector (one id over several stations) is
 * read through its loaded targets. A server that is not llama.cpp gets its model list read and
 * nothing else.
 */
import { createHash } from "node:crypto";

export type ModelServerKind = "llama-swap" | "llama-server" | "openai-compatible" | "unreachable";

/** What a chat template reveals, read structurally. A hint for the operator and the probe, never
 *  applied on its own: the probe measures what the template only declares. */
export interface ChatTemplateFacts {
  /** sha256 of the template, first 16 hex characters. */
  hash: string;
  length: number;
  /** "qwen-xml": `<function=…>` / `<parameter=…>` (Qwen3-Coder XML; takes the qwen-xml opener).
   *  "json": a `<tool_call>` block with JSON inside. */
  toolCallSyntax?: "qwen-xml" | "json";
  /** The template variable that switches thinking, when it reads one. */
  thinkingToggle?: string;
  reasoningEffort?: {
    /** The values the template accepts, when it lists them (it raises on anything else). */
    accepted?: string[];
    /** Its level when none is sent. */
    default?: string;
    /** It raises when the toggle and a graded level are sent together. */
    conflictsWithToggle: boolean;
  };
  /** The inline tag reasoning is written in. */
  reasoningTag?: "think" | "thought";
  /** "unsupported": the template raises on a system message (Gemma style). */
  systemRole: "supported" | "unsupported" | "unknown";
}

/** One running llama.cpp instance behind the id. */
export interface ModelInstanceInfo {
  /** The instance's own id (a selector's target, or the id itself). */
  id: string;
  /** Context window per slot. */
  nCtx?: number;
  totalSlots?: number;
  /** The model file's name, without its directory. */
  modelFile?: string;
  build?: string;
  vision?: boolean;
  template?: ChatTemplateFacts;
  /** Model file + template: changes when a different model or template is served under the id. */
  fingerprint?: string;
  /** Why the props could not be read. */
  error?: string;
}

export interface ModelServerInfo {
  model: string;
  kind: ModelServerKind;
  /** Whether the server's model list names the id (or an alias of it). */
  listed: boolean;
  /** llama-swap: "model", "selector" or "peer". */
  entryType?: string;
  /** llama-swap: "loaded" / "unloaded" / … for the id itself. */
  status?: string;
  /** llama-swap selector: the instances it routes to. */
  targets?: string[];
  /** Context length the model list itself reports, when it does. */
  listedContextLength?: number;
  /** The loaded instances whose props were read. */
  instances: ModelInstanceInfo[];
  /** Instances skipped because they are not loaded (reading them would start them). */
  notLoaded: string[];
  /** All instance fingerprints, sorted and joined; undefined when no instance was read. */
  fingerprint?: string;
  errors: string[];
}

export interface ReadModelServerInfoInput {
  baseUrl: string;
  apiKey?: string;
  /** The id as the server receives it (no provider prefix). */
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface ListedModel {
  id: string;
  owned_by?: string;
  status?: { value?: string };
  context_length?: number;
  meta?: { n_ctx?: number; llamaswap?: { type?: string; targets?: string[]; aliases?: string[]; peerID?: string } };
}

export async function readModelServerInfo(input: ReadModelServerInfoInput): Promise<ModelServerInfo> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 15_000;
  const base = input.baseUrl.replace(/\/+$/, "");
  const root = base.replace(/\/v1$/, "");
  const headers: Record<string, string> = input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {};
  const info: ModelServerInfo = { model: input.model, kind: "unreachable", listed: false, instances: [], notLoaded: [], errors: [] };

  const getJson = async (url: string): Promise<{ status: number; body: unknown }> => {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: undefined };
    }
  };

  let listedModels: ListedModel[];
  try {
    const { status, body } = await getJson(`${base}/models`);
    if (status >= 400) {
      info.errors.push(`model list answered HTTP ${status}`);
      return info;
    }
    listedModels = Array.isArray((body as { data?: unknown })?.data) ? (body as { data: ListedModel[] }).data : [];
  } catch (err) {
    info.errors.push(`model list unreachable: ${shortError(err)}`);
    return info;
  }

  const isSwap = listedModels.some((entry) => entry.owned_by === "llama-swap" || entry.meta?.llamaswap !== undefined);
  const isLlamaServer = !isSwap && listedModels.some((entry) => entry.owned_by === "llamacpp");
  info.kind = isSwap ? "llama-swap" : isLlamaServer ? "llama-server" : "openai-compatible";

  const wanted = input.model.toLowerCase();
  const entry = listedModels.find((candidate) => candidate.id.toLowerCase() === wanted)
    ?? listedModels.find((candidate) => (candidate.meta?.llamaswap?.aliases ?? []).some((alias) => alias.toLowerCase() === wanted));
  info.listed = entry !== undefined;
  if (!entry) return info;
  info.entryType = entry.meta?.llamaswap?.type;
  info.status = entry.status?.value;
  const listedCtx = entry.context_length ?? entry.meta?.n_ctx;
  if (typeof listedCtx === "number") info.listedContextLength = listedCtx;

  if (info.kind === "llama-server") {
    info.instances.push(await readProps(`${root}/props`, entry.id, getJson));
  } else if (info.kind === "llama-swap") {
    const swap = entry.meta?.llamaswap;
    const targets = swap?.type === "selector" && Array.isArray(swap.targets) && swap.targets.length > 0 ? swap.targets : [entry.id];
    if (swap?.type === "selector") info.targets = [...targets];
    for (const target of targets) {
      const targetEntry = target === entry.id ? entry : listedModels.find((candidate) => candidate.id === target);
      // Only what llama-swap reports loaded: /upstream/<id>/props starts a model that is not.
      if (targetEntry?.status?.value !== "loaded") {
        info.notLoaded.push(target);
        continue;
      }
      info.instances.push(await readProps(`${root}/upstream/${target}/props`, target, getJson));
    }
  }

  for (const instance of info.instances) if (instance.error) info.errors.push(`${instance.id}: ${instance.error}`);
  const prints = info.instances.map((instance) => instance.fingerprint).filter((print): print is string => Boolean(print)).sort();
  if (prints.length > 0) info.fingerprint = prints.join("+");
  return info;
}

async function readProps(
  url: string,
  id: string,
  getJson: (url: string) => Promise<{ status: number; body: unknown }>,
): Promise<ModelInstanceInfo> {
  try {
    const { status, body } = await getJson(url);
    if (status >= 400 || !body || typeof body !== "object") return { id, error: `props answered HTTP ${status}` };
    return instanceFromProps(id, body as Record<string, unknown>);
  } catch (err) {
    return { id, error: `props unreachable: ${shortError(err)}` };
  }
}

/** One instance's facts from llama-server's `/props`. Exported for tests. */
export function instanceFromProps(id: string, props: Record<string, unknown>): ModelInstanceInfo {
  const settings = props["default_generation_settings"] as Record<string, unknown> | undefined;
  const nCtx = numberOf(settings?.["n_ctx"]) ?? numberOf(props["n_ctx"]);
  const totalSlots = numberOf(props["total_slots"]);
  const modelPath = typeof props["model_path"] === "string" ? props["model_path"] : undefined;
  const modelFile = modelPath ? modelPath.split(/[\\/]/).pop() : undefined;
  const modalities = props["modalities"] as { vision?: unknown } | undefined;
  const template = typeof props["chat_template"] === "string" && props["chat_template"] ? parseChatTemplate(props["chat_template"]) : undefined;
  const build = typeof props["build_info"] === "string" ? props["build_info"] : undefined;
  const instance: ModelInstanceInfo = {
    id,
    ...(nCtx !== undefined ? { nCtx } : {}),
    ...(totalSlots !== undefined ? { totalSlots } : {}),
    ...(modelFile ? { modelFile } : {}),
    ...(build ? { build } : {}),
    ...(typeof modalities?.vision === "boolean" ? { vision: modalities.vision } : {}),
    ...(template ? { template } : {}),
  };
  if (modelFile || template) instance.fingerprint = shortHash(`${modelFile ?? ""}\n${template?.hash ?? ""}`);
  return instance;
}

/** Read a chat template's declared conventions. Exported for tests. */
export function parseChatTemplate(template: string): ChatTemplateFacts {
  const facts: ChatTemplateFacts = { hash: shortHash(template), length: template.length, systemRole: "unknown" };

  if (template.includes("<function=") && template.includes("<parameter=")) facts.toolCallSyntax = "qwen-xml";
  else if (template.includes("<tool_call>")) facts.toolCallSyntax = "json";

  if (/\benable_thinking\b/.test(template)) facts.thinkingToggle = "enable_thinking";
  else if (/\bthinking\s+is\s+(?:defined|not\s+none)|\bif\s+thinking\b/.test(template)) facts.thinkingToggle = "thinking";

  if (/\breasoning_effort\b/.test(template)) {
    const listed = /reasoning_effort\s+(?:not\s+)?in\s*[([]([^)\]]*)[)\]]/.exec(template)?.[1];
    const accepted = listed ? [...listed.matchAll(/['"]([\w-]+)['"]/g)].map((m) => m[1]!) : undefined;
    const fallback = /reasoning_effort\s+if\s+reasoning_effort\s+is\s+not\s+none\s+else\s+['"]([\w-]+)['"]/.exec(template)?.[1]
      ?? /reasoning_effort\s*\|\s*default\(\s*['"]([\w-]+)['"]/.exec(template)?.[1];
    facts.reasoningEffort = {
      ...(accepted && accepted.length > 0 ? { accepted } : {}),
      ...(fallback ? { default: fallback } : {}),
      conflictsWithToggle: /raise_exception\([^)]*enable_thinking[^)]*reasoning_effort/i.test(template)
        || /Conflicting thinking settings/i.test(template),
    };
  }

  if (template.includes("<think>")) facts.reasoningTag = "think";
  else if (template.includes("<thought>")) facts.reasoningTag = "thought";

  if (/system role (?:is )?not supported|system messages? (?:are|is) not supported/i.test(template)) facts.systemRole = "unsupported";
  else if (/['"]system['"]/.test(template)) facts.systemRole = "supported";
  return facts;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function shortError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // An error message can carry the URL; keep the host out of anything that is shown or logged.
  return message.replace(/https?:\/\/\S+/g, "<url>").slice(0, 160);
}
