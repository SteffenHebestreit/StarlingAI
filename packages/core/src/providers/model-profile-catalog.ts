/**
 * The model profiles as the dashboard's Models page and `sai models` see them.
 *
 * Reads: which models the config names and who uses each, the profile each resolves to with the
 * source of every field (a built-in, the config files, or the runtime overlay), and what a profile
 * edit would change for each model before it is saved.
 *
 * Writes (the page's admin actions, through updateConfig): save a profile to the runtime overlay,
 * take the overlay's copy back off so the config files' version is in force again, and export the
 * overlay's profiles as text to paste into a config file. A profile change applies on the next
 * model call: the resolver is cached per configured set, and a write reloads the config.
 */
import { getConfig, previewConfigUpdate, readConfigLayers, updateConfig } from "../config/loader.js";
import type { Config } from "../config/schema.js";
import { MODEL_PROFILE_NAME_RE, ModelProfileSchema, type ModelProfile } from "../config/schemas/models.js";
import type { ModelEndpointTarget } from "./endpoint-policy.js";
import { resolveEmbeddingEndpoint, resolveProviderEndpointForModel } from "./index.js";
import { BUILTIN_MODEL_PROFILES, resolveModelProfile, type ResolvedModelProfile } from "./model-profiles.js";

export type ConfiguredModelUse = "chat" | "vision" | "embedding";

export interface ConfiguredModel {
  /** The id as config names it (`lmstudio/qwen`). */
  id: string;
  /** What the config uses it for: an agent's chat model, image analysis, embeddings. */
  uses: ConfiguredModelUse[];
  /** Who names it: "default", "fallback", "tier:fast", "preset:claude", a sub-agent's name, "vision", "embeddings". */
  usedBy: string[];
}

/** Where a configured profile is written: the config files, the runtime overlay, or both (the overlay edits the files' profile). */
export type ProfileOrigin = "files" | "runtime" | "files+runtime";

/** One field of a resolved profile, with the profile that set it ("builtin:qwen", "config:qwen4") or "default". */
export interface ProfileFieldRow {
  path: string;
  value: unknown;
  source: string;
}

export interface ProfileFieldChange {
  path: string;
  before: unknown;
  after: unknown;
}

const PROFILES_PATH = ["models", "profiles"] as const;

/**
 * Every model the config names, with what uses it. Agents' chat models (defaults, fallbacks, tiers,
 * presets, sub-agents), the image-analysis model and the embedding model. Sorted by id.
 */
export function configuredModels(config: Config = getConfig()): ConfiguredModel[] {
  const entries = new Map<string, { uses: Set<ConfiguredModelUse>; usedBy: Set<string> }>();
  const note = (id: string | undefined, use: ConfiguredModelUse, by: string) => {
    if (!id) return;
    let entry = entries.get(id);
    if (!entry) {
      entry = { uses: new Set(), usedBy: new Set() };
      entries.set(id, entry);
    }
    entry.uses.add(use);
    entry.usedBy.add(by);
  };
  const defaults = config.agents.defaults.model;
  note(defaults.primary, "chat", "default");
  note(defaults.fallback, "chat", "fallback");
  note(defaults.cloudFallback, "chat", "cloudFallback");
  for (const [tier, id] of Object.entries(defaults.tiers ?? {})) note(typeof id === "string" ? id : undefined, "chat", `tier:${tier}`);
  for (const [name, preset] of Object.entries(config.agents.defaults.modelPresets ?? {})) note(preset.primary, "chat", `preset:${name}`);
  for (const [name, agent] of Object.entries(config.subAgents ?? {})) {
    const model = (agent as { model?: { primary?: string; fallback?: string } }).model;
    note(model?.primary, "chat", name);
    note(model?.fallback, "chat", `${name} (fallback)`);
  }
  note(config.multimodal?.files?.visionModel, "vision", "vision");
  note(defaults.embeddingModel, "embedding", "embeddings");
  return [...entries.entries()]
    .map(([id, entry]) => ({ id, uses: [...entry.uses], usedBy: [...entry.usedBy] }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** The provider ids a model id may start with. */
function providerIds(config: Config): Set<string> {
  return new Set(["lmstudio", "anthropic", "ollama", ...Object.keys(config.providers.openaiCompatible ?? {})]);
}

/** The configured id for what someone typed: a known provider prefix is kept, anything else is lmstudio's. */
export function configuredModelId(raw: string, config: Config = getConfig()): string {
  const first = raw.split("/")[0] ?? "";
  return raw.includes("/") && providerIds(config).has(first) ? raw : `lmstudio/${raw}`;
}

export interface ModelEndpoint {
  providerId: string;
  baseUrl: string;
  apiKey: string | undefined;
  /** The id as the server receives it: the configured id without its provider prefix. */
  serverId: string;
  /** The endpoint as the model-endpoint policies judge it (providers/endpoint-policy.ts): the purpose
   *  the runtime calls it for, its provider, the configured id, its place in the default chain. No key. */
  target: ModelEndpointTarget;
}

/** The default chain's place of a model, for the policies: the most guarded one when it holds several
 *  (a model that is also the cloud fallback is judged as the cloud fallback). */
function chainPriority(usedBy: readonly string[]): ModelEndpointTarget["priority"] {
  if (usedBy.includes("cloudFallback")) return "cloudFallback";
  if (usedBy.includes("fallback")) return "fallback";
  if (usedBy.includes("default")) return "primary";
  return undefined;
}

/**
 * Where a configured model is served, as the runtime would call it: a chat use resolves as an
 * agent's model does; a model used only for image analysis takes the vision overrides; one used
 * only for embeddings takes the embedding endpoint.
 */
export function endpointForConfiguredModel(id: string, config: Config = getConfig()): ModelEndpoint {
  const entry = configuredModels(config).find((model) => model.id === id);
  const uses = entry?.uses ?? ["chat"];
  let providerId: string;
  let baseUrl: string;
  let apiKey: string | undefined;
  let purpose: ConfiguredModelUse;
  if (!uses.includes("chat") && uses.includes("embedding") && !uses.includes("vision")) {
    const endpoint = resolveEmbeddingEndpoint(config.agents.defaults.model, config);
    providerId = endpoint.providerId;
    baseUrl = endpoint.baseUrl;
    apiKey = endpoint.apiKey;
    purpose = "embedding";
  } else {
    const files = config.multimodal?.files;
    const visionOnly = !uses.includes("chat") && uses.includes("vision");
    const overrides = visionOnly ? { baseUrl: files?.visionBaseUrl, apiKey: files?.visionApiKey } : {};
    const endpoint = resolveProviderEndpointForModel(id, overrides, config);
    providerId = endpoint.providerId;
    baseUrl = endpoint.baseUrl;
    apiKey = endpoint.apiKey;
    purpose = visionOnly ? "vision" : "chat";
  }
  const prefix = `${providerId}/`;
  const priority = purpose === "chat" ? chainPriority(entry?.usedBy ?? []) : undefined;
  return {
    providerId,
    baseUrl,
    apiKey,
    serverId: id.startsWith(prefix) ? id.slice(prefix.length) : id,
    target: { purpose, baseUrl, providerId, model: id, ...(priority ? { priority } : {}) },
  };
}

/** The id the profile is resolved for: the server's id (a provider prefix matches either way). */
export function profileModelId(id: string, config: Config = getConfig()): string {
  const first = id.split("/")[0] ?? "";
  return id.includes("/") && providerIds(config).has(first) ? id.slice(first.length + 1) : id;
}

/** The resolved profile in the shape a profile is written in, every default filled in. */
function resolvedAsProfile(resolved: ResolvedModelProfile): Record<string, unknown> {
  return {
    thinking: resolved.thinking,
    ...(resolved.sampling ? { sampling: resolved.sampling } : {}),
    messages: { systemMessages: resolved.systemMessages },
    ...(resolved.chatTemplateKwargs ? { chatTemplateKwargs: resolved.chatTemplateKwargs } : {}),
    ...(resolved.toolCallPrefill ? { toolCalls: { prefill: resolved.toolCallPrefill } } : {}),
    ...(resolved.promptGuidance ? { promptGuidance: resolved.promptGuidance } : {}),
    vision: { disableThinking: resolved.visionDisableThinking },
    ...(resolved.embeddingQueryInstruction ? { embedding: { queryInstruction: resolved.embeddingQueryInstruction } } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Leaves by dotted path; arrays are leaves, as in the resolver's `sources`. */
function flatten(value: Record<string, unknown>, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(child)) flatten(child, path, out);
    else out[path] = child;
  }
  return out;
}

/** Every field of a resolved profile with the profile that set it; a value nobody set reads "default". */
export function profileFieldRows(resolved: ResolvedModelProfile): ProfileFieldRow[] {
  return Object.entries(flatten(resolvedAsProfile(resolved)))
    .map(([path, value]) => ({ path, value, source: resolved.sources[path] ?? "default" }));
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** What differs between two resolved profiles, field by field (undefined = not set). */
export function diffResolvedProfiles(before: ResolvedModelProfile, after: ResolvedModelProfile): ProfileFieldChange[] {
  const a = flatten(resolvedAsProfile(before));
  const b = flatten(resolvedAsProfile(after));
  const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return paths
    .filter((path) => !sameValue(a[path], b[path]))
    .map((path) => ({ path, before: a[path], after: b[path] }));
}

/** Where each configured profile is written. With no runtime layer of its own (one config file) every profile is "files". */
export function profileOrigins(): { origins: Record<string, ProfileOrigin>; separateRuntimeLayer: boolean } {
  const layers = readConfigLayers(PROFILES_PATH);
  const files = isPlainObject(layers.files) ? layers.files : {};
  const runtime = isPlainObject(layers.runtime) ? layers.runtime : {};
  const origins: Record<string, ProfileOrigin> = {};
  for (const name of Object.keys(getConfig().models?.profiles ?? {})) {
    const inFiles = Object.hasOwn(files, name) && isPlainObject(files[name]);
    const inRuntime = layers.separateRuntimeLayer && Object.hasOwn(runtime, name) && isPlainObject(runtime[name]);
    origins[name] = inFiles && inRuntime ? "files+runtime" : inRuntime ? "runtime" : "files";
  }
  return { origins, separateRuntimeLayer: layers.separateRuntimeLayer };
}

export interface ModelProfileCatalog {
  models: Array<ConfiguredModel & {
    provider: string;
    /** The profiles that applied, in order. */
    applied: string[];
    mechanism: ResolvedModelProfile["thinking"]["mechanism"];
    fields: ProfileFieldRow[];
  }>;
  builtins: Array<{ name: string; description?: string; match: string[]; profile: ModelProfile }>;
  configured: Array<{ name: string; origin: ProfileOrigin; editsBuiltin: boolean; profile: ModelProfile }>;
  /** False when the config is one file that a save writes whole: then nothing is "runtime" and a save edits that file. */
  separateRuntimeLayer: boolean;
}

/** Everything the Models page lists. Reads only. */
export function describeModelProfiles(config: Config = getConfig()): ModelProfileCatalog {
  const { origins, separateRuntimeLayer } = profileOrigins();
  const builtinNames = new Set(BUILTIN_MODEL_PROFILES.map((builtin) => builtin.name));
  return {
    models: configuredModels(config).map((model) => {
      const resolved = resolveModelProfile(profileModelId(model.id, config));
      const first = model.id.split("/")[0] ?? "";
      return {
        ...model,
        provider: model.id.includes("/") && providerIds(config).has(first) ? first : "lmstudio",
        applied: resolved.applied,
        mechanism: resolved.thinking.mechanism,
        fields: profileFieldRows(resolved),
      };
    }),
    builtins: BUILTIN_MODEL_PROFILES.map(({ name, description, match, ...profile }) => ({
      name,
      ...(description ? { description } : {}),
      match,
      profile: { ...(description ? { description } : {}), ...profile },
    })),
    configured: Object.entries(config.models?.profiles ?? {}).map(([name, profile]) => ({
      name,
      origin: origins[name] ?? "files",
      editsBuiltin: builtinNames.has(name),
      profile,
    })),
    separateRuntimeLayer,
  };
}

/** Keys the input has and the parsed value lost: zod drops an unknown key without a word, so a typo would vanish. */
function droppedKeys(input: unknown, parsed: unknown, path: string, out: string[]): void {
  if (!isPlainObject(input) || !isPlainObject(parsed)) return;
  for (const [key, value] of Object.entries(input)) {
    const childPath = path ? `${path}.${key}` : key;
    if (value === undefined) continue;
    if (!Object.hasOwn(parsed, key)) out.push(childPath);
    else droppedKeys(value, parsed[key], childPath, out);
  }
}

export type ProfileValidation =
  | { ok: true; profile: ModelProfile }
  | { ok: false; errors: string[] };

/** Check a profile name and body as the page sends them: the schema's rules, and no field the schema does not know. */
export function validateModelProfileInput(name: unknown, body: unknown): ProfileValidation {
  const errors: string[] = [];
  if (typeof name !== "string" || !MODEL_PROFILE_NAME_RE.test(name)) {
    errors.push("name: letters, digits, '.', '_' and '-', starting with a letter or digit, at most 64 characters");
  }
  if (!isPlainObject(body)) {
    errors.push("profile: must be a JSON object");
    return { ok: false, errors };
  }
  const parsed = ModelProfileSchema.safeParse(body);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) errors.push(`${issue.path.join(".") || "profile"}: ${issue.message}`);
    return { ok: false, errors };
  }
  const dropped: string[] = [];
  droppedKeys(body, parsed.data, "", dropped);
  for (const path of dropped) errors.push(`${path}: not a profile field`);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, profile: body as ModelProfile };
}

/** The configured profiles with one replaced (or added at the end), or removed when `profile` is null. */
function candidateProfiles(name: string, profile: ModelProfile | null, config: Config): Record<string, ModelProfile> {
  const current = config.models?.profiles ?? {};
  const next: Record<string, ModelProfile> = {};
  for (const [key, value] of Object.entries(current)) {
    if (key !== name) next[key] = value;
    else if (profile) next[key] = profile;
  }
  if (profile && !Object.hasOwn(next, name)) next[name] = profile;
  return next;
}

export interface ProfilePreviewModel {
  id: string;
  appliedBefore: string[];
  appliedAfter: string[];
  changes: ProfileFieldChange[];
}

/** What a profile edit (or, with null, its removal) would change for each configured model. Only models it changes are listed. */
export function previewModelProfileChange(name: string, profile: ModelProfile | null, config: Config = getConfig()): ProfilePreviewModel[] {
  const candidate = candidateProfiles(name, profile, config);
  const out: ProfilePreviewModel[] = [];
  for (const model of configuredModels(config)) {
    const id = profileModelId(model.id, config);
    const before = resolveModelProfile(id);
    const after = resolveModelProfile(id, candidate);
    const changes = diffResolvedProfiles(before, after);
    if (changes.length === 0 && sameValue(before.applied, after.applied)) continue;
    out.push({ id: model.id, appliedBefore: before.applied, appliedAfter: after.applied, changes });
  }
  return out;
}

function withProfiles(raw: Record<string, unknown>, edit: (profiles: Record<string, unknown>) => void): void {
  const models = isPlainObject(raw["models"]) ? raw["models"] : {};
  const profiles = isPlainObject(models["profiles"]) ? { ...models["profiles"] } : {};
  edit(profiles);
  raw["models"] = { ...models, profiles };
}

/**
 * Save a profile. With a runtime overlay the overlay holds it (as the difference from the config
 * files' profile of the same name, if there is one), so the files stay as the operator wrote them.
 * Throws when the whole config would not load with it.
 */
export function saveRuntimeModelProfile(name: string, profile: ModelProfile): Config {
  const mutate = (raw: Record<string, unknown>) => withProfiles(raw, (profiles) => { profiles[name] = structuredClone(profile); });
  previewConfigUpdate(mutate);
  return updateConfig(mutate);
}

/**
 * Take the runtime overlay's copy of a profile back off: the config files' profile of that name is
 * in force again, or none when the files have none. With one config file and no overlay this
 * deletes the profile from the file. False when there is nothing to take off.
 */
export function revertRuntimeModelProfile(name: string): boolean {
  const { origins, separateRuntimeLayer } = profileOrigins();
  const origin = origins[name];
  if (!origin) return false;
  if (separateRuntimeLayer && origin === "files") return false;
  const files = readConfigLayers(PROFILES_PATH).files;
  const fromFiles = separateRuntimeLayer && isPlainObject(files) && isPlainObject(files[name]) ? files[name] : undefined;
  updateConfig((raw) => withProfiles(raw, (profiles) => {
    if (fromFiles) profiles[name] = structuredClone(fromFiles);
    else delete profiles[name];
  }));
  return true;
}

/**
 * The runtime overlay's profiles as config text: each as it is in force (the files' fields with the
 * overlay's edits laid on), to replace the profile of that name in a config file or add it there.
 */
export function exportRuntimeModelProfiles(config: Config = getConfig()): { names: string[]; text: string } {
  const { origins } = profileOrigins();
  const profiles = config.models?.profiles ?? {};
  const names = Object.keys(profiles).filter((name) => origins[name] === "runtime" || origins[name] === "files+runtime");
  const picked = Object.fromEntries(names.map((name) => [name, profiles[name]]));
  const head = [
    "// Model profiles saved on the dashboard's Models page (the runtime overlay).",
    "// Each is the whole profile as it is in force: put it under models.profiles in a config file,",
    "// replacing a profile of the same name there, run `sai config build`, then take the runtime",
    "// copy off on the Models page so the file's version is the one in force.",
  ].join("\n");
  return { names, text: `${head}\n${JSON.stringify({ models: { profiles: picked } }, null, 2)}\n` };
}
