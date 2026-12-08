/**
 * Model profiles: how to talk to one model, resolved from built-in knowledge and `models.profiles`.
 *
 * Before this, every per-model decision was a substring test on the id, spread over the provider
 * and a few tools: `includes("qwen")` for sampling, a version regex for graded effort,
 * `includes("gemma")` for the system-role fold, a regex for the embedding query instruction. A
 * selector id such as `qwen` hides the model behind it, so when the cluster swapped Qwen3.6 for
 * Qwen4 the code kept treating it as 3.6, and nothing short of a code change could say otherwise.
 *
 * Now the same knowledge is data. BUILTIN_MODEL_PROFILES reproduces exactly what the id tests used
 * to decide (the existing thinking and sampling tests pin that), and `models.profiles` in config
 * can edit a built-in by name or add a profile for any id, glob or regex. The provider asks
 * resolveModelProfile(id) and reads the answer; it no longer looks at the id itself.
 *
 * Precedence: every profile whose match fits applies, built-ins first in their listed order, then
 * configured ones in the order they are written; a later one wins field by field, a null removes,
 * and a profile naming `thinking.mechanism` replaces the thinking block whole. See
 * docs/model-profiles.md and config/schemas/models.ts.
 */
import { peekConfig } from "../config/loader.js";
import {
  parseRegexPattern,
  type ModelProfile,
  type ModelSamplingMode,
  type ModelThinkingProfile,
  type ToolCallPrefillSyntax,
} from "../config/schemas/models.js";
import { childLogger } from "../logger.js";

const log = childLogger("model-profiles");

export interface BuiltinModelProfile extends ModelProfile {
  name: string;
  match: string[];
}

/** The toggle Qwen (up to 3.7), GLM and Gemma 4 share. Why each field is what it is:
 *  lmstudio.ts resolveThinkingControls, the "toggle" branch. */
const ENABLE_THINKING_TOGGLE: ModelThinkingProfile = {
  mechanism: "toggle",
  toggleKey: "enable_thinking",
  sendOff: true,
  offEffort: "none",
  vetoLevels: ["medium", "high", "xhigh"],
};

/**
 * What the provider used to decide from the id, as profiles. ORDER MATTERS: a later profile wins
 * field by field, which reproduces the old precedence (gpt-oss over deepseek over graded-effort
 * Qwen over the enable_thinking toggle). Every pattern here is the old test, unchanged, except
 * "qwen4", which no id test ever decided: before it, a Qwen4 id fell under "qwen" (on/off only).
 */
export const BUILTIN_MODEL_PROFILES: readonly BuiltinModelProfile[] = Object.freeze([
  {
    name: "qwen",
    description: "Qwen hybrid-thinking models (Qwen3 up to 3.7): an on/off toggle and the card's sampling per mode.",
    match: ["*qwen*"],
    thinking: ENABLE_THINKING_TOGGLE,
    sampling: {
      thinking: { temperature: 0.6, topP: 0.95 },
      nonThinking: { temperature: 0.7, topP: 0.8 },
    },
    vision: { disableThinking: true },
  },
  {
    name: "glm",
    description: "GLM-4.x: the enable_thinking toggle.",
    match: ["*glm*"],
    thinking: ENABLE_THINKING_TOGGLE,
  },
  {
    name: "gemma",
    description: "Gemma has no system role: the instructions go into the first user message.",
    match: ["*gemma*"],
    messages: { systemMessages: "in-first-user" },
  },
  {
    name: "gemma-4",
    description: "Gemma 4: the enable_thinking toggle (unreliable on the larger sizes under llama.cpp).",
    match: ["*gemma-4*"],
    thinking: ENABLE_THINKING_TOGGLE,
    vision: { disableThinking: true },
  },
  {
    name: "qwen-effort",
    description: "Qwen 3.8 and later: graded reasoning_effort (none|low|medium|xhigh, no high) and thinking-mode temperature 1.0.",
    match: ["/qwen-?3\\.(?:[89]|\\d{2,})/i"],
    thinking: {
      mechanism: "effort",
      levels: { none: "none", low: "low", medium: "medium", high: "xhigh", xhigh: "xhigh" },
      toggleOn: "medium",
      toggleOff: "none",
    },
    sampling: {
      thinking: { temperature: 1.0, topP: 0.95 },
      nonThinking: { temperature: 0.7, topP: 0.8 },
    },
  },
  {
    // Qwen4-35B-A3B, served on llama.cpp from 2026-12-04. Its chat template takes reasoning_effort
    // xhigh|high|low|off with high as its default, answers "medium" with HTTP 400 and the toggle
    // together with a level with 500, so only reasoning_effort goes out. "low" is never sent: on
    // this version low reasoning has issues, and high is the level it is meant to run at, so every
    // thinking call goes out at "high" (xhigh stays xhigh). Off is sent as "none": the server
    // renders it exactly as the template's own "off" (same prompt_tokens, 0 reasoning, measured
    // 2026-12-07), and the provider recognises an off call by "none". vetoLevels keeps an unvetoed
    // off-switch off: the low effort tier's { enableThinking: false, reasoningEffort: "low" } sends "none".
    // Sampling: none of its own, so the "qwen" values hold (thinking 0.6 / 0.95, non-thinking
    // 0.7 / 0.8). The card's (thinking 1.0 / top_k 20, non-thinking top_k 20 / presence_penalty 1.5)
    // was measured in the Phase 4 lab A/B against them: no check passed more often, and it cost
    // about 10% more turn time, more tokens and more research detours (docs/model-profiles.md).
    name: "qwen4",
    description: "Qwen4: reasoning_effort high by default and never low (xhigh|high|off); the qwen sampling.",
    match: ["/qwen-?4(?!\\d)/i"],
    thinking: {
      mechanism: "effort",
      levels: { none: "none", low: "high", medium: "high", high: "high", xhigh: "xhigh" },
      toggleOn: "high",
      toggleOff: "none",
      vetoLevels: ["medium", "high", "xhigh"],
    },
  },
  {
    name: "deepseek",
    description: "DeepSeek hybrid models: chat_template_kwargs.thinking, never sent as false (it corrupts the answer).",
    match: ["*deepseek*"],
    thinking: { mechanism: "toggle", toggleKey: "thinking", sendOff: false },
  },
  {
    name: "gpt-oss",
    description: "gpt-oss: reasoning_effort low|medium|high, also as a 'Reasoning: <level>' system line (LM Studio ignores the field).",
    match: ["*gpt-oss*", "*gpt_oss*"],
    thinking: {
      mechanism: "effort",
      levels: { none: "low", low: "low", medium: "medium", high: "high", xhigh: "high" },
      toggleOn: "high",
      toggleOff: "low",
      systemLine: "Reasoning: {effort}",
    },
  },
  {
    name: "gemma-4-e4b-it",
    description: "The small Gemma 4: a compact-execution block in sub-agent prompts.",
    match: ["*gemma-4-e4b-it*"],
    promptGuidance: "compact-specialist",
  },
  {
    name: "qwen3-embedding",
    description: "Qwen3-Embedding is asymmetric: retrieval queries carry an instruction, documents stay bare.",
    match: ["/qwen\\d*[-.]?\\d*-?embedding/i"],
    embedding: { queryInstruction: "Given a web search query, retrieve relevant passages that answer the query" },
  },
] satisfies BuiltinModelProfile[]);

const BUILTIN_BY_NAME = new Map(BUILTIN_MODEL_PROFILES.map((profile) => [profile.name, profile]));

export type ThinkingMechanism = "none" | "toggle" | "effort";

/** One model's profile, every field settled. */
export interface ResolvedModelProfile {
  /** The id it was resolved for. */
  modelId: string;
  /** The profiles that applied, in the order they were laid on ("builtin:qwen", "config:qwen4"). */
  applied: string[];
  thinking: ModelThinkingProfile & { mechanism: ThinkingMechanism };
  /** The card's sampling per mode; undefined = no recommendation (the agent's pin, or 0.3). */
  sampling: { thinking?: ModelSamplingMode; nonThinking?: ModelSamplingMode } | undefined;
  systemMessages: "head" | "in-first-user";
  chatTemplateKwargs: Record<string, unknown> | undefined;
  toolCallPrefill: ToolCallPrefillSyntax | undefined;
  promptGuidance: "compact-specialist" | undefined;
  visionDisableThinking: boolean;
  embeddingQueryInstruction: string | undefined;
  /** Which profile set each field: dotted path ("thinking.offEffort") -> "builtin:qwen" | "config:<name>". */
  sources: Record<string, string>;
}

/** The fields a profile lays on; match, extends and description describe the profile itself. */
const LAYERED_KEYS = ["thinking", "sampling", "messages", "chatTemplateKwargs", "toolCalls", "promptGuidance", "vision", "embedding"] as const;

interface Layer {
  source: string;
  profile: ModelProfile;
}

const EMPTY_PROFILES: Readonly<Record<string, ModelProfile>> = Object.freeze({});

let _testProfiles: Record<string, ModelProfile> | undefined;
let _cacheFor: object | undefined;
const _cache = new Map<string, ResolvedModelProfile>();
const _warnedCycles = new Set<string>();

/** Test-only: resolve against these configured profiles instead of the loaded config's; undefined
 *  restores. Swaps the set only: the cache notices the new object, as it does on a config reload. */
export function _setModelProfilesForTests(profiles: Record<string, ModelProfile> | undefined): void {
  _testProfiles = profiles;
}

/** The configured profiles in force: the loaded config's `models.profiles`, never loading one. */
export function configuredModelProfiles(): Readonly<Record<string, ModelProfile>> {
  if (_testProfiles) return _testProfiles;
  return peekConfig()?.models?.profiles ?? EMPTY_PROFILES;
}

/**
 * The profile for one model id. `profiles` defaults to the configured ones in force; pass them to
 * resolve against a candidate set (a UI preview, a test). Cached per configured set, so the
 * provider can ask on every call: a config reload yields a new object and starts a fresh cache.
 */
export function resolveModelProfile(modelId: string, profiles?: Readonly<Record<string, ModelProfile>>): ResolvedModelProfile {
  if (profiles) return computeModelProfile(modelId, profiles);
  const configured = configuredModelProfiles();
  if (configured !== _cacheFor) {
    _cache.clear();
    _cacheFor = configured;
  }
  let resolved = _cache.get(modelId);
  if (!resolved) {
    resolved = computeModelProfile(modelId, configured);
    if (_cache.size > 500) _cache.clear();
    _cache.set(modelId, resolved);
  }
  return resolved;
}

function computeModelProfile(modelId: string, configured: Readonly<Record<string, ModelProfile>>): ResolvedModelProfile {
  const layers: Layer[] = [];
  for (const builtin of BUILTIN_MODEL_PROFILES) {
    const edit = own(configured, builtin.name);
    const match = edit?.match ?? builtin.match;
    if (!matchesAny(match, modelId)) continue;
    layers.push({ source: `builtin:${builtin.name}`, profile: builtin });
    if (edit) layers.push(...layersOfConfigured(builtin.name, edit, configured, new Set([builtin.name])));
  }
  for (const [name, profile] of Object.entries(configured)) {
    if (BUILTIN_BY_NAME.has(name)) continue;
    if (!profile.match || !matchesAny(profile.match, modelId)) continue;
    layers.push(...layersOfConfigured(name, profile, configured, new Set([name])));
  }

  const merged: Record<string, unknown> = {};
  const sources: Record<string, string> = {};
  for (const layer of layers) layOn(merged, layer.profile, layer.source, sources);

  const thinking = (merged["thinking"] ?? {}) as ModelThinkingProfile;
  const sampling = merged["sampling"] as ResolvedModelProfile["sampling"];
  const messages = merged["messages"] as { systemMessages?: "head" | "in-first-user" } | undefined;
  const toolCalls = merged["toolCalls"] as { prefill?: ToolCallPrefillSyntax } | undefined;
  const vision = merged["vision"] as { disableThinking?: boolean } | undefined;
  const embedding = merged["embedding"] as { queryInstruction?: string } | undefined;
  const kwargs = merged["chatTemplateKwargs"] as Record<string, unknown> | undefined;
  return {
    modelId,
    applied: [...new Set(layers.map((layer) => layer.source))],
    thinking: { ...thinking, mechanism: thinking.mechanism ?? "none" },
    sampling: sampling && (sampling.thinking || sampling.nonThinking) ? sampling : undefined,
    systemMessages: messages?.systemMessages ?? "head",
    chatTemplateKwargs: kwargs && Object.keys(kwargs).length > 0 ? kwargs : undefined,
    toolCallPrefill: toolCalls?.prefill ?? undefined,
    promptGuidance: (merged["promptGuidance"] as "compact-specialist" | undefined) ?? undefined,
    visionDisableThinking: vision?.disableThinking === true,
    embeddingQueryInstruction: embedding?.queryInstruction ?? undefined,
    sources,
  };
}

function own(profiles: Readonly<Record<string, ModelProfile>>, name: string): ModelProfile | undefined {
  return Object.prototype.hasOwnProperty.call(profiles, name) ? profiles[name] : undefined;
}

/** A configured profile's layers: what it extends (recursively), then its own fields. */
function layersOfConfigured(
  name: string,
  profile: ModelProfile,
  configured: Readonly<Record<string, ModelProfile>>,
  seen: Set<string>,
): Layer[] {
  const base: Layer[] = [];
  const target = profile.extends;
  if (target) {
    if (seen.has(target)) {
      const key = [...seen, target].join(">");
      if (!_warnedCycles.has(key)) {
        _warnedCycles.add(key);
        log.warn({ profile: name, extends: target }, "Model profile extends itself through a cycle; that extends is ignored");
      }
    } else {
      const next = new Set(seen).add(target);
      const builtin = BUILTIN_BY_NAME.get(target);
      const configuredTarget = own(configured, target);
      if (builtin) {
        base.push({ source: `builtin:${target}`, profile: builtin });
        if (configuredTarget) base.push(...layersOfConfigured(target, configuredTarget, configured, next));
      } else if (configuredTarget) {
        base.push(...layersOfConfigured(target, configuredTarget, configured, next));
      } else if (!_warnedCycles.has(`missing:${name}>${target}`)) {
        _warnedCycles.add(`missing:${name}>${target}`);
        log.warn({ profile: name, extends: target }, "Model profile extends a profile that does not exist; that extends is ignored");
      }
    }
  }
  return [...base, { source: `config:${name}`, profile }];
}

/** Lay one profile's fields over the merged result: objects merge, null removes, the rest replaces. */
function layOn(target: Record<string, unknown>, profile: ModelProfile, source: string, sources: Record<string, string>): void {
  for (const key of LAYERED_KEYS) {
    const value = (profile as Record<string, unknown>)[key];
    if (value === undefined) continue;
    const replaceWhole = key === "thinking" && isPlainObject(value) && typeof value["mechanism"] === "string";
    layValue(target, key, value, key, source, sources, replaceWhole);
  }
}

function layValue(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  path: string,
  source: string,
  sources: Record<string, string>,
  replaceWhole = false,
): void {
  if (value === undefined) return;
  if (value === null) {
    delete target[key];
    dropSources(sources, path);
    return;
  }
  if (isPlainObject(value)) {
    if (replaceWhole || !isPlainObject(target[key])) {
      target[key] = {};
      dropSources(sources, path);
    }
    const child = target[key] as Record<string, unknown>;
    for (const [childKey, childValue] of Object.entries(value)) {
      layValue(child, childKey, childValue, `${path}.${childKey}`, source, sources);
    }
    return;
  }
  dropSources(sources, path);
  target[key] = Array.isArray(value) ? [...value] : value;
  sources[path] = source;
}

function dropSources(sources: Record<string, string>, path: string): void {
  for (const key of Object.keys(sources)) {
    if (key === path || key.startsWith(`${path}.`)) delete sources[key];
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─── Matching ────────────────────────────────────────────────────────────────

type Matcher = (modelId: string) => boolean;
const _matchers = new Map<string, Matcher>();

/** True when any of the patterns fits the id (ModelProfileSchema.match describes the forms). */
export function matchesAny(patterns: readonly string[], modelId: string): boolean {
  return patterns.some((pattern) => matcherFor(pattern)(modelId));
}

function matcherFor(pattern: string): Matcher {
  let matcher = _matchers.get(pattern);
  if (!matcher) {
    matcher = compileMatcher(pattern);
    if (_matchers.size > 1000) _matchers.clear();
    _matchers.set(pattern, matcher);
  }
  return matcher;
}

function compileMatcher(pattern: string): Matcher {
  const regex = parseRegexPattern(pattern);
  if (regex === null) return () => false;
  if (regex) {
    // A g or y flag would make test() stateful across calls; the pattern is a membership test.
    const stateless = new RegExp(regex.source, regex.flags.replace(/[gy]/g, ""));
    return (modelId) => stateless.test(modelId);
  }
  const lower = pattern.toLowerCase();
  const slash = lower.indexOf("/");
  const forms = slash > 0 ? [lower, lower.slice(slash + 1)] : [lower];
  const globs = forms.map(globToRegExp);
  return (modelId) => {
    const ids = idForms(modelId);
    return globs.some((glob) => ids.some((id) => glob.test(id)));
  };
}

/** The id and every suffix after a "/": "lmstudio/qwen/qwen3.6" -> itself, "qwen/qwen3.6", "qwen3.6". */
function idForms(modelId: string): string[] {
  const parts = modelId.toLowerCase().split("/");
  return parts.map((_, index) => parts.slice(index).join("/"));
}

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}
