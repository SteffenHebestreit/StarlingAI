import { z } from "zod";
import { productEnv } from "../product/index.js";
import { ACCOUNT_ID_RE, reservedAccountIdProblem } from "../runtime/accounts.js";
import { partialWithoutDefaults } from "./partial-schema.js";
import { ModelsSchema, ToolCallPrefillSyntaxSchema } from "./schemas/models.js";

// Domain sub-schemas extracted into config/schemas/* (pure relocation). They are
// re-exported here so the long-standing `from "../config/schema.js"` import path
// keeps resolving every moved schema/type for existing consumers.
export {
  ChannelWebChatSchema,
  ChannelTelegramSchema,
  ChannelSlackSchema,
  ChannelDiscordSchema,
  ChannelWhatsappSchema,
  ChannelEmailSchema,
  ChannelSignalSchema,
  ChannelsSchema,
} from "./schemas/channels.js";
export type {
  ChannelSlackConfig,
  ChannelDiscordConfig,
  ChannelWhatsappConfig,
  ChannelEmailConfig,
  ChannelSignalConfig,
} from "./schemas/channels.js";
export {
  MultimodalServiceSchema,
  MultimodalFileServiceSchema,
  MultimodalSpeechToTextSchema,
  MultimodalTextToSpeechSchema,
  MultimodalImageGenerationSchema,
  MultimodalWakeWordSchema,
  MultimodalSchema,
} from "./schemas/multimodal.js";
export type {
  MultimodalFileConfig,
  MultimodalSpeechToTextConfig,
  MultimodalTextToSpeechConfig,
} from "./schemas/multimodal.js";
export {
  RetrievalRerankerSchema,
  RetrievalSearchSchema,
  DocumentRagSchema,
  RetrievalSchema,
} from "./schemas/retrieval.js";
export type { DocumentRagConfig, RetrievalSearchConfig } from "./schemas/retrieval.js";
export { OrchestrationSchema } from "./schemas/orchestration.js";
export type { OrchestrationConfig } from "./schemas/orchestration.js";
export { DecisionModeSchema, DecisionPointSettingsSchema, DecisionsSchema } from "./schemas/decisions.js";
export type { DecisionMode, DecisionsConfig } from "./schemas/decisions.js";
export {
  EFFORT_TIERS,
  EffortTierSchema,
  EffortProfileSchema,
  EffortSchema,
} from "./schemas/effort.js";
export type { EffortProfile, EffortTier, EffortConfig } from "./schemas/effort.js";
export { BrowserSchema } from "./schemas/browser.js";
export {
  MODEL_PROFILE_NAME_RE,
  ModelProfileSchema,
  ModelsSchema,
  ModelSamplingModeSchema,
  ModelThinkingProfileSchema,
  REASONING_LEVELS,
  ReasoningLevelSchema,
  ToolCallPrefillSyntaxSchema,
} from "./schemas/models.js";
export type {
  ModelProfile,
  ModelsConfig,
  ModelSamplingMode,
  ModelThinkingProfile,
  ToolCallPrefillSyntax,
} from "./schemas/models.js";
export type { BrowserConfig } from "./schemas/browser.js";

// Value imports used to assemble ConfigSchema below.
import { ChannelsSchema } from "./schemas/channels.js";
import { MultimodalSchema } from "./schemas/multimodal.js";
import { RetrievalSchema } from "./schemas/retrieval.js";
import { RenderSchema } from "./schemas/render.js";
import { OrchestrationSchema } from "./schemas/orchestration.js";
import { EffortSchema } from "./schemas/effort.js";
import { DecisionsSchema } from "./schemas/decisions.js";
import { BrowserSchema } from "./schemas/browser.js";

export const LMStudioProviderSchema = z.object({
  baseUrl: z.string().url().default("http://host.docker.internal:1234/v1"),
  apiKey: z.string().default("lm-studio"),
  timeoutMs: z.number().int().min(5000).max(300000).default(30000),
  maxRetries: z.number().int().min(0).max(5).default(3),
});

export const OpenAICompatibleProviderSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().default("local-openai"),
  timeoutMs: z.number().int().min(5000).max(300000).default(30000),
  maxRetries: z.number().int().min(0).max(5).default(3),
});

export const OllamaProviderSchema = z.object({
  baseUrl: z.string().url().default("http://host.docker.internal:11434"),
  api: z.literal("ollama-native").default("ollama-native"),
  timeoutMs: z.number().int().min(5000).max(300000).default(30000),
});

export const AnthropicProviderSchema = z.object({
  /** Anthropic API key (`sk-ant-api...`, console.anthropic.com — pay-per-use).
   *  Supports `$ENV_VAR` refs. Auto-filled from ANTHROPIC_API_KEY. */
  apiKey: z.string().optional(),
  /** OAuth bearer token (`sk-ant-oat...`), e.g. minted by Claude Code's
   *  `claude setup-token` — bills the Claude Pro/Max subscription instead of
   *  API usage. Takes precedence over apiKey. Supports `$ENV_VAR` refs.
   *  Auto-filled from ANTHROPIC_AUTH_TOKEN / CLAUDE_CODE_OAUTH_TOKEN. */
  authToken: z.string().optional(),
  baseUrl: z.string().url().default("https://api.anthropic.com"),
  /** Model used by the implicit "claude" dashboard preset when no explicit
   *  modelPresets entry overrides it. Bare Anthropic model id (no provider prefix). */
  defaultModel: z.string().default("claude-sonnet-4-6"),
  timeoutMs: z.number().int().min(5000).max(300000).default(120000),
  maxRetries: z.number().int().min(0).max(5).default(2),
});

export const ProvidersSchema = z.object({
  lmstudio: LMStudioProviderSchema.optional(),
  openaiCompatible: z.record(z.string(), OpenAICompatibleProviderSchema).default({}),
  ollama: OllamaProviderSchema.optional(),
  anthropic: AnthropicProviderSchema.optional(),
});


export const ModelConfigSchema = z.object({
  primary: z.string().max(200).default("lmstudio/qwen/qwen3.6-35b-a3b"),
  fallback: z.string().max(200).optional(),
  cloudFallback: z.string().max(200).optional(),
  /** Override the provider's baseUrl for this specific model (e.g. a different LM Studio instance or vLLM endpoint). Falls back to the provider's configured baseUrl when omitted. */
  baseUrl: z.string().url().optional(),
  /** Override the provider's apiKey for this specific model endpoint. Falls back to the provider's configured apiKey when omitted. */
  apiKey: z.string().optional(),
  /** Context window the model is SERVED with. This is the only budget that is
   *  really scarce: prompt and completion share it. Raised from max(131072)
   *  because the configured value was already pinned at the schema maximum while
   *  the box serves 262144, i.e. half the real window was unreachable from config. */
  contextWindow: z.number().int().min(2048).max(1_048_576).default(32768),
  /** OPTIONAL. Unset means "the provider decides": Qwen gets its model card's per-mode
   *  sampling, anything else 0.3 (providers/lmstudio.ts DEFAULT_TEMPERATURE). The
   *  former `.default(0.3)` made every agent look pinned, so the provider could not tell
   *  a deliberate 0.2 from the default and discarded both on Qwen. A value set here is a
   *  PIN: honoured with thinking off, refused (one warning) with thinking on — Qwen's model
   *  cards document repetition loops at low temperature in thinking mode. */
  temperature: z.number().min(0).max(2).optional(),
  /** OPTIONAL hard pin on completion tokens.
   *
   *  Leave it UNSET. When unset the provider derives the budget per request as
   *  contextWindow − estimated prompt − reserve (providers/lmstudio.ts,
   *  computeOutputTokenBudget), which is the only number that is actually
   *  meaningful: max_tokens on the OpenAI-compatible wire is a SHARED
   *  reasoning+content budget, so a fixed value truncates mid-`<think>` and the
   *  model never reaches the point of emitting a tool call (measured:
   *  completionTokens == maxTokens EXACTLY, 0 tool calls, 46k-59k reasoning chars).
   *
   *  When set it is honoured as a CEILING (min with the derived budget), for the
   *  rare case of deliberately capping spend on a priced cloud model. The
   *  remaining .max() is a sanity bound against a typo, not a policy. */
  maxTokens: z.number().int().min(256).max(1_048_576).optional(),
  /** OPTIONAL per-agent ceiling on a SINGLE streaming call (ms).
   *
   *  Unset → the provider's 20-minute default (providers/lmstudio.ts
   *  MAX_STREAM_TOTAL_MS). The sub-agent runner sets it automatically: an agent
   *  holding a whole-file EMITTER tool (generate_document / generate_website /
   *  generate_presentation / generate_docx / generate_pptx / generate_pdf /
   *  render_pdf) gets BUILDER_MAX_STREAM_TOTAL_MS (45 min), because at the measured
   *  ~16.8 tok/s a ~30 KB artifact is ~9K tokens to emit plus the reasoning that
   *  precedes it — ~26 minutes for ONE legitimate pass. Holding write_file/edit_file
   *  does NOT qualify: 39 of the 49 shipped agents hold them, mostly to take notes.
   *  The runner also floors the cap above the agent's own turnTimeoutMs and above the
   *  deadline the run resolved, so the turn DEADLINE — which salvages and then
   *  resynthesizes — reaches the stream before this cap, which only salvages.
   *
   *  That ordering holds where a deadline EXISTS (it does not on a max-effort or
   *  "unbound" run) and where MAX_STREAM_TOTAL_CEILING_MS does not clip the floor
   *  (a turn budget above ~59 minutes does). See resolveAgentStreamCapMs.
   *
   *  Set it here to pin an agent explicitly — the intended route for an agent whose
   *  deliverable is a large file written through bare write_file, which no tool grant
   *  can distinguish from note-taking. The value is clamped into
   *  [60_000, MAX_STREAM_TOTAL_CEILING_MS] by the provider. This is a BACKSTOP for
   *  a call with no deadline signal, never the primary bound. */
  maxStreamTotalMs: z.number().int().min(60_000).max(3_600_000).optional(),
  topP: z.number().min(0).max(1).optional(),
  topK: z.number().int().min(1).max(200).optional(),
  minP: z.number().min(0).max(1).optional(),
  repeatPenalty: z.number().min(0.5).max(2).optional(),
  seed: z.number().int().optional(),
  embeddingModel: z.string().max(200).optional(),
  /** Optional dedicated endpoint for embeddings when they must run on a separate server from the main chat model. */
  embeddingBaseUrl: z.string().url().optional(),
  /** Optional API key for the dedicated embedding endpoint. */
  embeddingApiKey: z.string().optional(),
  /** Enable or disable extended reasoning for LM Studio chat models that support
   *  chat_template_kwargs.enable_thinking (for example Qwen3.5/3.6 and Gemma 4).
   *  Defaults to `false` — thinking off — because the newer Qwen builds default
   *  to thinking-ON in the model template, which makes simple tool-driven runs
   *  burn the entire completion budget on `<think>` blocks before producing
   *  the first tool call. Opt agents back in by setting `enableThinking: true`
   *  when the work genuinely needs multi-step reasoning (mission coordinators,
   *  source verifiers, evidence reconciliation).
   *  What goes on the wire is the model's profile (`models.profiles`,
   *  providers/model-profiles.ts, docs/model-profiles.md). With the built-in Qwen profile:
   *  true  → sends chat_template_kwargs: { enable_thinking: true } + Qwen
   *          recommended sampling (temp 0.6, top_p 0.95) unless explicitly overridden.
   *  false → sends chat_template_kwargs: { enable_thinking: false } + Qwen
   *          non-thinking sampling (temp 0.7, top_p 0.8) unless overridden.
   *
   *  NOTE FOR LITERAL CONSTRUCTION: this field is no longer optional in the
   *  parsed output type (`z.infer<typeof ModelConfigSchema>`). Code/tests that
   *  build a ModelConfig object inline (not via `.parse()`) MUST include
   *  `enableThinking` explicitly — the default only applies on schema parse. */
  enableThinking: z.boolean().default(false),
  /** Reasoning EFFORT for models with graded thinking, as an abstract level. The model's profile
   *  says what each level puts on the wire (`models.profiles.<name>.thinking.levels`,
   *  docs/model-profiles.md; resolveThinkingControls in providers/lmstudio.ts). The built-ins:
   *  - Qwen 3.8+ ("qwen-effort"): sent as a top-level `reasoning_effort`, which
   *    this family honors — levels none | low | medium | xhigh. This is the ONLY
   *    working control there: `enable_thinking` is silently ignored by the 3.8
   *    template (measured 2026-08-15), so `enableThinking:false` maps to "none".
   *    "high" folds to "xhigh" since 3.8 has no "high".
   *  - gpt-oss / o-series: low | medium | high, injected as a `Reasoning: <effort>`
   *    system line (the form LM Studio reads for that family) AND sent as
   *    `reasoning_effort`. "xhigh"/"none" fold to "high"/"low".
   *  - Qwen ≤3.6 / GLM / Gemma-4: on-off only via `enableThinking`; ignored here.
   *  Undefined → model/GUI default. */
  reasoningEffort: z.enum(["none", "low", "medium", "high", "xhigh"]).optional(),
  /** Reuse the provider's KV/prefix cache across calls. The ~22KB base system
   *  prompt + tool catalog is the stable first part of every call, so reusing a
   *  cached prefill skips re-prefilling it each iteration/turn — a large latency
   *  (and, on Anthropic, cost) win.
   *   - OpenAI-compatible (llama.cpp / LM Studio): sends `extra_body.cache_prompt:
   *     true`. OPT-IN (off when unset) because non-llama.cpp backends (some vLLM
   *     builds) reject unknown `extra_body` keys; enable it only for a provider
   *     you know supports prompt caching.
   *   - Anthropic: places `cache_control: ephemeral` breakpoints on the tool
   *     catalog and system prompt. ON by default there (caching is always
   *     supported and sub-minimum prefixes are silently uncached); set
   *     `promptCache: false` to disable.
   *  Optional so inline ModelConfig literals don't all have to set it. */
  promptCache: z.boolean().optional(),
  /** OPTIONAL, off when unset. Starts a FORCED tool call (tool_choice "required") inside the
   *  call: the OpenAI-compatible provider appends a trailing assistant message holding the
   *  opening of the model's tool-call syntax, and the server continues it. The only format is
   *  "qwen-xml", the Qwen3-Coder XML syntax Qwen3.5/3.6 use on llama.cpp (`<tool_call>` then
   *  `<function=`). Only callers that ask for it get it (CompletionCallOptions.prefillToolCall;
   *  today the orchestrator's forced --agent and build calls, agent/runtime.ts forcedCallPrefill),
   *  so every other request is unchanged.
   *
   *  Why: on the deployed llama.cpp (b11015), "required" only keeps the turn from ENDING until a
   *  call is complete, and prose before the call is allowed. A model that wants to answer itself
   *  writes until max_tokens with no call (forced_tool_call_burned_budget: 13,263 characters on
   *  2026-10-07). Prefilled, the call came 24 times in 24 against 10 in 24 on the same prompt,
   *  streamed and not, thinking on or off. A continuation closes the think block, so a prefilled
   *  call does not deliberate first.
   *
   *  Set it only on a model that serves that syntax through llama.cpp's Qwen3-Coder handler
   *  with --prefill-assistant (on by default): the opener must be a valid start of the server's
   *  tool-call grammar. Two forms:
   *  - a map from model id to syntax, `{ "lmstudio/qwen": "qwen-xml" }`: each endpoint of the
   *    config (primary, fallback, cloudFallback) gets the syntax its own id names, and an id
   *    the map does not name gets none. Use it on a model config whose ids can be replaced
   *    while the flag stays: agents.defaults.model, whose primary SAI_PRIMARY_MODEL, the
   *    dashboard's model settings, a later shard or a sub-agent's own model block can change.
   *    Written as one string there, the flag outlives the id: a wizard install pinned to
   *    `lmstudio/qwen2.5:7b` on Ollama would get the Qwen3.6 opener on every forced call;
   *  - one string: every endpoint of this config. For a config whose ids nothing else sets.
   *  A model preset that replaces the model (activeModelPreset) drops either form, as it drops
   *  the tiers and endpoint overrides: the syntax is the replaced model's. A prefilled request
   *  answered with an HTTP 4xx about the request is retried once without the prefill, and only
   *  when that retry is served is the endpoint remembered and its forced calls sent without one;
   *  a context overflow is not taken for a refusal. A server that continues the trailing
   *  assistant message instead of refusing it with a 4xx (Ollama, per the review of e7da7236) is
   *  not caught that way, which is why the syntax is named per id. Qwen3's JSON tool-call syntax
   *  needs a different opener and is not covered. The Anthropic provider ignores it. */
  toolCallPrefill: z.union([ToolCallPrefillSyntaxSchema, z.record(z.string().min(1).max(200), ToolCallPrefillSyntaxSchema)]).optional(),
  /** Optional model-tier ladder. When set, the orchestrator swaps in the
   *  tier-specific model for certain paths instead of `primary`:
   *   - `routing`   : lightweight classifier/picker calls (reserved — wired as
   *                   adopted, currently unused by the runtime)
   *   - `synthesis` : final user-facing rewrite + delegate-coverage resynthesis
   *                   (see runtime.forceSynthesis). Use a smaller, more
   *                   instruction-following model to reduce tail latency on
   *                   synthesis turns while keeping `primary` for reasoning.
   *  Each value is a provider-prefixed model name, same format as `primary`
   *  (e.g. "lmstudio/qwen3-7b-instruct"). Other ModelConfig fields
   *  (temperature, context window, sampling) are inherited from the base
   *  ModelConfig — only the model name is overridden. */
  tiers: z.object({
    routing: z.string().max(200).optional(),
    synthesis: z.string().max(200).optional(),
    /** `narration`: a small, fast model for the short messages a turn posts to the person while
     *  it works (agent/turn-progress.ts). Best on a model the turn's own work does not run on: the
     *  routing tier is often the task model itself, and under load it timed out on 10 of 13. Unset,
     *  those messages keep their fixed wording. */
    narration: z.string().max(200).optional(),
    /** `translation`: the model that renders a request into English before the catalogs are
     *  searched with it (orchestration.routingEnglish). Small and fast: a search waits on it.
     *  Unset, the narration tier does it, and without one the routing tier. */
    translation: z.string().max(200).optional(),
    /** `distillation`: the model that extracts the facts a specialist shares from each tool result
     *  it reads (orchestration.distillSharedFacts). It runs beside the specialist's own calls, and
     *  on the specialist's model it competes with them for the GPU and the prompt cache: in session
     *  e2b53b6f a researcher waited 76 s of a 271 s run for these extractions, and twice re-read a
     *  cached prompt they had evicted. Best on a model the specialist does not run on. Unset, the
     *  routing tier does it, as before. */
    distillation: z.string().max(200).optional(),
  }).optional(),
  /** The reasoning effort a tier's calls run at, where it is not off. Today only `distillation`:
   *  unset (or "none"), the extraction runs with thinking off, as every tier call does; set, it
   *  thinks at that effort, on the distillation tier's model or, without one, on the routing tier's.
   *  Lab 2026-12-15 (40 real extractions from the decision ledger, Qwen4): "high" kept every figure
   *  the thinking-off extraction held and found ~45 % more, missed no relevant page (thinking off
   *  dismissed 2 of 32), broke none of the extraction's rules; it took 13.7 s median per call
   *  instead of 9.1 (p90 28 s, none past DISTILL_CALL_DEADLINE_MS) and ~75 % more tokens. */
  tierReasoningEffort: z.object({
    distillation: z.enum(["none", "low", "medium", "high", "xhigh"]).optional(),
  }).optional(),
});

/** A named, runtime-switchable alternate for the default chat model (the
 *  dashboard "Local ⇄ Claude" switch). When active it overrides the model
 *  identity (primary/fallback) everywhere — orchestrator AND sub-agents —
 *  while behavioral fields (maxIterations, tool sets, prompts) stay untouched.
 *  The previously configured primary automatically becomes the fallback so a
 *  broken cloud preset degrades back to the local model. */
export const ModelPresetSchema = z.object({
  /** Display label for the dashboard switch (defaults to the preset key). */
  label: z.string().max(60).optional(),
  /** Provider-prefixed model, e.g. "anthropic/claude-sonnet-4-6". */
  primary: z.string().max(200),
  /** Explicit fallback; defaults to the regular configured primary. */
  fallback: z.string().max(200).optional(),
  /** Independent second cap: providers/index.ts overwrites the resolved
   *  ModelConfig unconditionally, so a preset ceiling here re-imposes itself on
   *  every agent (modelPresetScope defaults to "all"). Kept in step with
   *  ModelConfigSchema above. */
  maxTokens: z.number().int().min(256).max(1_048_576).optional(),
  contextWindow: z.number().int().min(2048).max(1_048_576).optional(),
});
export type ModelPreset = z.infer<typeof ModelPresetSchema>;

export const RateLimitSchema = z.object({
  requestsPerMinute: z.number().int().min(1).max(600).default(60),
  toolCallsPerTurn: z.number().int().min(1).max(50).default(20),
  concurrentSessions: z.number().int().min(1).max(100).default(10),
  windowMs: z.number().int().min(10_000).max(600_000).default(60_000),
});

/**
 * agents.mainAssistant.customInstructionSections: what an id and a section's text may be. An id
 * holds no ".", so configRemovals and the config assistant reach a section by its dot path.
 */
const CUSTOM_INSTRUCTION_SECTION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CUSTOM_INSTRUCTION_SECTION_LIMITS = { textChars: 8000, sections: 32, totalChars: 24000 } as const;
/** "#" and then a space, a tab or another "#", at the start of a line. */
const MARKDOWN_HEADING_LINE = /^#[ \t#]/;
/** Where the managed prompt is split (agent/session.ts splitOrchestrationModule), found anywhere in it. */
const PROMPT_SPLIT_MARKERS = ["## Swarm Rules", "## Proactive Memory"] as const;

/**
 * The sections go into the head of every orchestrator call, above that prompt's own headings, and
 * the prompt is cut at its headings: the orchestration module is split off at "## Swarm Rules"
 * and "## Proactive Memory", wherever they first appear, and the last-resort compaction removes
 * "## Response Format" up to the next "## " line. So a text that holds a heading line, or one of
 * the split markers anywhere, is refused, as are sections that outgrow the limits. A section
 * whose text is empty is off: only its id is checked, and it counts toward no limit. Every
 * problem is reported, each naming its section, since the loader's error keeps no path.
 */
function refuseUnfitInstructionSections(sections: Record<string, { text: string }>, ctx: z.RefinementCtx): void {
  const limits = CUSTOM_INSTRUCTION_SECTION_LIMITS;
  let on = 0;
  let total = 0;
  for (const [id, { text }] of Object.entries(sections)) {
    if (!CUSTOM_INSTRUCTION_SECTION_ID.test(id)) {
      ctx.addIssue({
        code: "custom",
        path: [id],
        message: `customInstructionSections: ${JSON.stringify(id)} is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)`,
      });
    }
    if (text.length === 0) continue;
    on += 1;
    total += text.length;
    const section = `customInstructionSections.${id}`;
    if (text.length > limits.textChars) {
      ctx.addIssue({ code: "custom", path: [id, "text"], message: `${section}: the text has ${text.length} characters, more than the ${limits.textChars} a section may hold` });
    }
    const lines = text.split(/\r\n|\r|\n/);
    const headings = lines.flatMap((line, index) => (MARKDOWN_HEADING_LINE.test(line) ? [index + 1] : []));
    if (headings.length > 0) {
      const first = JSON.stringify(lines[headings[0]! - 1]!.trim().slice(0, 60));
      const which = headings.length === 1
        ? `line ${headings[0]} is a Markdown heading (${first})`
        : `lines ${headings.join(", ")} are Markdown headings (the first: ${first})`;
      ctx.addIssue({ code: "custom", path: [id, "text"], message: `${section}: ${which}. A section may hold none: the system prompt is cut at its headings` });
    } else {
      // Not at the start of a line (that is a heading line, refused above), and still a cut.
      const marker = PROMPT_SPLIT_MARKERS.find((candidate) => text.includes(candidate));
      if (marker) {
        ctx.addIssue({ code: "custom", path: [id, "text"], message: `${section}: holds "${marker}", a marker the system prompt is split at; write it without the "##"` });
      }
    }
  }
  if (on > limits.sections) {
    ctx.addIssue({ code: "custom", message: `customInstructionSections: ${on} sections are on, more than the ${limits.sections} allowed` });
  }
  if (total > limits.totalChars) {
    ctx.addIssue({ code: "custom", message: `customInstructionSections: the sections that are on have ${total} characters together, more than the ${limits.totalChars} allowed` });
  }
}

export const MainAssistantConfigSchema = z.object({
  toolMode: z.enum(["hybrid", "orchestration_only", "delegate_only"]).default("orchestration_only"),
  customInstructions: z.string().trim().min(1).max(16000).optional(),
  /**
   * More custom instructions, in sections keyed by id: rendered after customInstructions under its
   * heading, a blank line between, in code point order of the ids (agent/custom-instruction-sections.ts).
   * Keyed by id because shards merge an object key by key but replace a list or a string whole: a
   * later shard adds a section or gives an id a new text, and configRemovals drops one by its path,
   * agents.mainAssistant.customInstructionSections.<id>. An empty text turns a section off. Ids are
   * "<NN>-<topic>" upstream (00-59) and "<NN>-<slug>-<topic>" in a fork (60-99); see docs/forking.md.
   */
  customInstructionSections: z.record(z.string(), z.object({ text: z.string().trim() })).superRefine(refuseUnfitInstructionSections).default({}),
  // The reply language when nothing else decides it: the user asked for no language and their
  // message has none of its own ("hi", an emoji), and the conversation has not established one.
  // An English name ("German", "English", "French"). The full precedence lives in
  // agent/reply-language.ts; this is its last step.
  defaultLanguage: z.string().trim().min(2).max(40).default("German"),
  // When true (default), the model's own routing decision is trusted: a
  // freshness signal stays advisory instead of forcing delegation; false
  // restores the strict enforcement. The flag is read at runtime
  // (agent/turn-setup.ts) and tested at that enforcement site, but the
  // production intent classifier currently hardwires freshnessSensitive=false
  // (intent-classifier.ts), so flipping it has no production effect until the
  // classifier emits that signal — tracked in dev-plan QPR-003.
  trustModelRouting: z.boolean().default(true),
});

export const EphemeralGenerationSchema = z.object({
  enabled: z.boolean().default(true),
  skillMatchThreshold: z.number().min(0).max(1).default(0.7),
  /**
   * A catalog agent to design ephemeral agents in place of the built-in architect. Unset by default:
   * the fallback designs them itself (tools/ephemeral-agent-factory.ts), so a deployment with no agent
   * defined still gets one for a task nothing in the catalog fits. The default used to name
   * agent_architect, and removing that agent from the roster switched the fallback off.
   */
  architectAgentName: z.string().min(1).optional(),
});

// Channel schemas (ChannelWebChatSchema … ChannelsSchema + the *Config types)
// moved to ./schemas/channels.ts; re-exported above.

export const GatewaySchema = z.object({
  // REST and the WebSocket share this one port. (`restPort` used to live here;
  // nothing ever listened on a second port.)
  port: z.number().int().min(1024).max(65535).default(8765),
  // The address that port is bound to, by the gateway and by the maintenance boot. 127.0.0.1
  // by default: a run outside Docker (`pnpm sai dev gateway`, the test suite) is reachable from
  // this machine only. The gateway image sets SAI_GATEWAY_HOST=0.0.0.0, because inside the
  // container Docker's port publish and the web container (http://gateway:8765) reach the
  // gateway on the container's own interface; which HOST interface is published stays with
  // SAI_BIND_HOST in docker-compose. Not "localhost": it resolves to ::1 first on Windows and
  // many Linux hosts, and an IPv6-only bind refuses http://127.0.0.1. Binding 0.0.0.0 outside
  // a container exposes the gateway to the network: only with auth.enabled. (The deleted
  // `bindHost` enum never reached listen(); this does.)
  host: z.string().trim().min(1).max(253).default("127.0.0.1"),
  jwtSecret: z.string().min(32).optional(), // loaded from env if not set
  sessionTtlMs: z.number().int().min(60000).default(3600000), // 1 hour
  // Hard ceiling for an interactive orchestrator turn. On expiry the turn is
  // aborted (propagated to the whole sub-agent subtree) and the partial/backstop
  // answer is returned, so a stuck coordinator cascade can't churn for half an
  // hour. 10 min is ~5x the orchestrator SLO (orchestratorTurnSloMs, 120s) —
  // generous for genuine deep multi-agent research yet far below the old 30 min.
  // Scenes/jobs are unaffected (they pass their own per-job turnTimeoutMs);
  // operators with very heavy autonomous workflows can raise this.
  turnTimeoutMs: z.number().int().min(30000).default(600000), // 10 minutes
  approvalTimeoutMs: z.number().int().min(60_000).max(3_600_000).default(300_000), // 5 minutes
  maxBodyBytes: z.number().int().min(1024).max(52_428_800).default(1_048_576), // 1 MB
  /** Publicly reachable base URL, used to construct approval callback URLs sent to external systems */
  publicUrl: z.string().url().optional(),
  /** Additional browser origins allowed to call the gateway directly when the dashboard runs on a separate host */
  corsAllowedOrigins: z.array(z.string().url()).default([]),
  /** EVL-401: absolute base directory that RELATIVE `session.create` workspacePath
   *  overrides resolve against (with containment enforced — a resolved path escaping
   *  this root is rejected). Unset (default) preserves legacy behavior: the relative
   *  path is stored raw and resolves against the gateway process CWD, which inside a
   *  container is NOT the mounted repo — the reason gateway-routed eval fixtures were
   *  invisible to agents. Deployments set this to the container mount (e.g. "/workspace"). */
  sessionWorkspaceRoot: z.string().optional(),
  /** Who may waive human approval for a run they start. */
  overrides: z.object({
    /**
     * The lowest role whose request to auto-approve a run's per-call approvals is honoured
     * (chat.send's `--auto`, the legacy A2A route's `autoApprove`), compared by rank; "disabled"
     * honours no one. Below it `--auto` is refused and starts no turn, and the legacy route ignores
     * `autoApprove`, so approval-gated calls fail closed. Applies under `auth.enabled`; with auth off
     * only "disabled" changes anything. Default "operator", the behaviour before the key.
     */
    autoApproveMinRole: z.enum(["viewer", "operator", "admin", "disabled"]).default("operator"),
  }).prefault({}),
});

/**
 * A single user account.  Passwords are stored as bcrypt hashes; the plain
 * value is never persisted.  Use the `POST /api/auth/users` admin endpoint
 * (operator-authenticated) to add accounts at runtime — adding users by
 * hand-editing config is supported but discouraged because the hash format
 * is awkward to type correctly.
 */
/**
 * Role-based access control (Wave B).  `operator` is full access (current
 * default behavior); `viewer` is read-only — can browse audit, sessions,
 * jobs, federation, and the swarm dashboard but cannot mutate persistent
 * state (no user management, no config edits, no cron-trigger creation).
 *
 * The WebSocket RPC draws the same line per method (gateway/rpc-policy.ts):
 * a viewer reads its own sessions there but starts no session and no turn.
 */
/** Role names are open strings: upstream ships operator/viewer; core
 *  extensions register additional roles (the gateway validates against the
 *  live role registry at runtime — config stays fork-agnostic). */
export const AuthRoleSchema = z.string().min(1).max(32).regex(/^[a-z][a-z0-9_-]*$/i).default("operator");

export const AuthUserSchema = z.object({
  username: z.string().min(1).max(64).regex(/^[a-z0-9_.-]+$/i, "username must be alphanumeric/_/-/."),
  /** bcrypt hash (e.g. "$2a$12$..."); never plain text. */
  passwordHash: z.string().min(20),
  /** Optional display name shown in the dashboard. */
  displayName: z.string().optional(),
  /** Account role.  Defaults to operator so existing users keep full access. */
  role: AuthRoleSchema,
  /** ISO timestamp of when this account was created.  Set by the runtime; do not edit. */
  createdAt: z.string().optional(),
  /** Immutable account id, the key of the account's own storage. Minted at random when the account
   *  is created (or by `pnpm e2e:setup`, or the account migration); never derived from the username,
   *  so a name deleted and created again is a new account. Do not edit it, and never copy it to
   *  another person's record: whoever holds the id holds that storage. */
  id: z.string().regex(ACCOUNT_ID_RE, "id must be <prefix>-<16 hex digits>").optional(),
});

/**
 * The roster is refused at load when two records hold one id (compared without case: on a
 * case-insensitive filesystem those are one directory), or a record holds the default bootstrap
 * token's storage segment. Either would put two identities in one bucket.
 */
function refuseSharedAccountIds(users: Array<z.infer<typeof AuthUserSchema>>, ctx: z.RefinementCtx): void {
  const seen = new Map<string, string>();
  users.forEach((user, index) => {
    if (!user.id) return;
    const reserved = reservedAccountIdProblem(user.id);
    if (reserved) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "id"], message: reserved });
    const holder = seen.get(user.id.toLowerCase());
    if (holder !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "id"], message: `account id '${user.id}' is already held by '${holder}'` });
    } else {
      seen.set(user.id.toLowerCase(), user.username);
    }
  });
}

export type AuthRole = z.infer<typeof AuthRoleSchema>;

/**
 * Map external-IdP role/group names → our roles. Checked admin → operator →
 * viewer (most-privileged wins); a user whose token carries none of the listed
 * roles falls back to `defaultRole` (or is rejected when that is unset).
 */
export const OidcRoleMappingSchema = z.object({
  admin: z.array(z.string()).default([]),
  operator: z.array(z.string()).default([]),
  viewer: z.array(z.string()).default([]),
  // Unset unless configured: zod 4 runs a default inside .optional(), and AuthRoleSchema's "operator"
  // would stand in for the role the gateway falls back to.
  defaultRole: AuthRoleSchema.unwrap().optional(),
}).prefault({});

/**
 * OpenID Connect provider (e.g. Keycloak). Used for SSO human login and, when
 * `a2a.enabled`, machine-to-machine agent auth via the client-credentials grant.
 * Discovery reads `{issuer}/.well-known/openid-configuration`.
 */
export const OidcConfigSchema = z.object({
  issuer: z.string().url(),
  clientId: z.string().min(1),
  /** Client secret — a $ENV or secret: reference, never an inline value. Omit for a public client. */
  clientSecret: z.string().optional(),
  /** The gateway's public base URL; the OIDC redirect is `{publicUrl}/api/auth/oidc/callback`.
   *  Falls back to gateway.publicUrl / the request origin when unset. */
  publicUrl: z.string().url().optional(),
  scopes: z.array(z.string()).default(["openid", "profile", "email"]),
  /** Token claim carrying the username (e.g. preferred_username, email, sub). */
  usernameClaim: z.string().default("preferred_username"),
  /** Token claim path holding the user's roles (Keycloak: realm_access.roles). */
  rolesClaim: z.string().default("realm_access.roles"),
  roleMapping: OidcRoleMappingSchema,
  /** Agent-to-agent (A2A) machine auth: request an OIDC client-credentials service
   *  token for OUTBOUND peer calls and validate INBOUND peer tokens via the issuer's
   *  JWKS. Peers must trust the same issuer. */
  a2a: z.object({
    enabled: z.boolean().default(false),
    /** Audience requested for / required on A2A service tokens. REQUIRED when enabled:
     *  without it, verifyInboundA2aToken would accept ANY realm-signed token with a
     *  matching issuer — including a human user's own access/ID token — as an A2A caller
     *  (audience confusion). The audience is the boundary that distinguishes peer service
     *  tokens from ordinary human tokens. */
    audience: z.string().optional(),
  }).prefault({}).refine(
    (a) => !a.enabled || (typeof a.audience === "string" && a.audience.trim() !== ""),
    { message: "auth.oidc.a2a.audience is required when auth.oidc.a2a.enabled is true (prevents A2A audience confusion)" },
  ),
  /** DEV ONLY: skip TLS certificate verification for the gateway's OUTBOUND OIDC
   *  requests (discovery, token exchange, JWKS) — e.g. a Keycloak behind an
   *  internal/self-signed CA the gateway container doesn't trust. Scoped to OIDC
   *  calls via a custom fetch; it does NOT disable TLS validation globally.
   *  Default false; never enable for an internet-facing IdP. Prefer trusting the
   *  CA (NODE_EXTRA_CA_CERTS) in production. */
  insecureSkipTlsVerify: z.boolean().default(false),
});

/**
 * Authentication.  When `enabled` is false (the default), the gateway keeps its
 * single-operator behavior and prints a bootstrap admin token on startup. When
 * enabled, `provider` selects the identity backend:
 *   - "builtin" — username + password from `users[]`, returning a JWT scoped to
 *     that username (`sub` claim) with a role from the user record.
 *   - "oidc"    — an external OpenID Connect provider (Keycloak) for SSO; the
 *     login flow redirects to the IdP, maps its roles, and mints our session JWT.
 */
export const AuthSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(["builtin", "oidc"]).default("builtin"),
  oidc: OidcConfigSchema.optional(),
  users: z.array(AuthUserSchema).superRefine(refuseSharedAccountIds).default([]),
  /**
   * Trust the client-supplied `X-Forwarded-For` header for the login
   * brute-force rate-limit identity. Leave FALSE (the default) for a directly
   * exposed gateway — otherwise an attacker rotates the header to dodge the
   * limiter. Set TRUE only when the gateway sits behind a reverse proxy that
   * overwrites XFF; the limiter then keys on the left-most (client) hop.
   */
  trustProxyHeader: z.boolean().default(false),
});

export type AuthUser = z.infer<typeof AuthUserSchema>;
export type AuthConfig = z.infer<typeof AuthSchema>;
export type OidcConfig = z.infer<typeof OidcConfigSchema>;

/**
 * Upload storage. `backend: "local"` keeps files on the gateway's disk under
 * `<workspace>/uploads/` (the legacy default). `backend: "s3"` stores them in any
 * S3-compatible object store — the bundled SeaweedFS, or a real AWS S3 bucket by
 * pointing `s3` at it (same API, so it's a drop-in swap). Keys/endpoint are $ENV
 * refs. `forcePathStyle` must be true for SeaweedFS/MinIO, false for AWS S3.
 */
export const S3StorageSchema = z.object({
  endpoint: z.string().optional(),           // e.g. http://seaweedfs:8333; omit for real AWS S3
  region: z.string().default("us-east-1"),
  bucket: z.string().min(1).default("starlingai-uploads"),
  accessKeyId: z.string().optional(),        // $ENV ref
  secretAccessKey: z.string().optional(),    // $ENV ref
  forcePathStyle: z.boolean().default(true), // SeaweedFS/MinIO need path-style; AWS uses false
});

/**
 * Anti-malware scanning of uploads via ClamAV (clamd INSTREAM). When `enabled`,
 * every upload is scanned BEFORE it is stored or ingested; an infected file is
 * rejected. `mode: "sync"` blocks the upload request until the verdict.
 */
export const UploadScanSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(["sync"]).default("sync"),
  clamdHost: z.string().default("clamav"),
  clamdPort: z.number().int().min(1).max(65535).default(3310),
  timeoutMs: z.number().int().min(1000).default(30_000),
  /** Files larger than this cannot be streamed to clamd (which has its own StreamMaxLength;
   *  keep in sync). By default such a file is REJECTED (fail-closed) rather than stored
   *  unscanned — see rejectOverMaxBytes. */
  maxScanBytes: z.number().int().min(0).default(104_857_600), // 100 MB
  /** What to do with a file larger than maxScanBytes (unscannable). true (default) =
   *  fail CLOSED: reject it, since an unscannable file can't be trusted. false = allow it
   *  through unscanned (only for operators who accept that risk for large legitimate files). */
  rejectOverMaxBytes: z.boolean().default(true),
});

export const StorageSchema = z.object({
  backend: z.enum(["local", "s3"]).default("local"),
  s3: S3StorageSchema.prefault({}),
  scan: UploadScanSchema.prefault({}),
});

export type StorageConfig = z.infer<typeof StorageSchema>;

/**
 * Cost governance.  When `enabled` is true the gateway aggregates token
 * usage from `sub_agent_completed` and `turn_performance` audit events,
 * prices each entry against the configured per-model rate card, and
 * emits `cost_budget_threshold` audit events at soft (75% of cap) and
 * hard (100% of cap) crossings.  Daily and monthly caps are independent;
 * leave either at 0 to disable that scope.
 *
 * Pricing is best-effort — the orchestrator's reported `model` field is
 * matched against `models[].matches` (regex) and the first hit's
 * `{promptPer1m, completionPer1m}` rate (per 1 000 000 tokens, in the
 * configured currency) is applied.  An empty rate card yields $0
 * everywhere so operators who only care about token volume can run with
 * `enabled: true, models: []` without bogus dollar amounts in the UI.
 */
export const CostModelRateSchema = z.object({
  matches: z.string().min(1),
  promptPer1m: z.number().min(0),
  completionPer1m: z.number().min(0),
  label: z.string().optional(),
});

export const CostSchema = z.object({
  enabled: z.boolean().default(false),
  currency: z.string().min(3).max(8).default("USD"),
  models: z.array(CostModelRateSchema).default([]),
  budgets: z.object({
    dailyUsd: z.number().min(0).default(0),
    monthlyUsd: z.number().min(0).default(0),
  }).prefault({}),
  /**
   * Hard-stop enforcement. When true (and `enabled`), a new turn is REFUSED once
   * the current day's or month's priced spend has reached the corresponding hard
   * budget (dailyUsd / monthlyUsd) — the user gets a clear "budget reached"
   * message instead of the request running. Default false preserves the historical
   * alert-only behavior (audit `cost_budget_threshold` events still fire either
   * way). Only the non-zero budgets gate; a $0 budget for a scope never blocks.
   */
  enforce: z.boolean().default(false),
});

export type CostModelRate = z.infer<typeof CostModelRateSchema>;
export type CostConfig = z.infer<typeof CostSchema>;

/**
 * OpenTelemetry distributed tracing.  When enabled, the gateway initializes
 * the OTel SDK at startup and produces spans for tool calls, sub-agent
 * runs, and federation requests.  Trace context is propagated across
 * federation HTTP boundaries via standard `traceparent` / `tracestate`
 * headers, so a delegation that hops three instances appears as one trace.
 */
export const TracingSchema = z.object({
  enabled: z.boolean().default(false),
  /** OTLP HTTP endpoint URL (e.g. http://localhost:4318/v1/traces). */
  otlpEndpoint: z.string().url().default("http://localhost:4318/v1/traces"),
  /** Optional headers (e.g. {"x-honeycomb-team": "..."}) for the OTLP exporter. */
  otlpHeaders: z.record(z.string(), z.string()).optional(),
  /** Trace sampling probability 0..1.  Default 1.0 = sample every trace. */
  sampleRate: z.number().min(0).max(1).default(1),
  /** Service name reported in spans.  Defaults to "starlingai". */
  serviceName: z.string().min(1).default("starlingai"),
});

export type TracingConfig = z.infer<typeof TracingSchema>;

/** A single federation peer — another StarlingAI instance addressable over HTTP(S). */
export const FederationPeerSchema = z.object({
  /** Stable identifier used in tool calls and audit entries (e.g. "ops-east"). */
  id: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/i, "id must be alphanumeric/_/-"),
  /** Base URL of the peer gateway, including protocol + port (no trailing slash). */
  url: z.string().url(),
  /** Optional human description shown in capability listings. */
  description: z.string().optional(),
  /** Optional tags used by the routing layer to filter peers (e.g. ["read-only", "production"]). */
  tags: z.array(z.string()).default([]),
});

/**
 * Federated swarms (Stage 11).  When `enabled` is true the gateway exposes
 * /api/federation/{health,capabilities,delegate} for peer instances and the
 * orchestrator gains the `delegate_to_remote_agent` + `list_federation_peers`
 * tools.  Each instance keeps its own tool tiers and human-in-loop policies —
 * federation never bypasses local guardrails.
 */
export const FederationSchema = z.object({
  /** Master switch — when false the gateway routes are not mounted and the tools refuse to execute. */
  enabled: z.boolean().default(false),
  /** Stable identifier for THIS instance, advertised to peers (e.g. "primary"). */
  instanceId: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/i).default("primary"),
  /** Shared HMAC secret used to sign + verify federation JWTs.  Both peers must have the same value.  Must be ≥32 chars when enabled. */
  sharedSecret: z.string().min(32).optional(),
  /** Outbound peers we will delegate to. */
  peers: z.array(FederationPeerSchema).default([]),
  /** Optional allowlist of agent names exposed to peers.  Empty array = all agents. */
  exposeAgents: z.array(z.string()).default([]),
  /** Hard timeout on a single remote delegation in ms.  Default 10 min. */
  delegationTimeoutMs: z.number().int().min(5_000).max(3_600_000).default(600_000),
  /** Capability cache TTL in ms — how long fetched peer capabilities stay fresh.  Default 5 min. */
  capabilityCacheTtlMs: z.number().int().min(0).max(3_600_000).default(300_000),
  /**
   * Auto peer discovery — instances periodically ask configured peers
   * "who else do you talk to?" and probe each new peer.  Reachable peers
   * (those whose `/api/federation/health` returns 200 with the matching
   * shared HMAC) are added to the in-memory peer list and can receive
   * delegations.  Discovered peers DO NOT persist to config — they are
   * forgotten on restart and re-discovered next startup.
   */
  discovery: z.object({
    enabled: z.boolean().default(false),
    /** How often to refresh the discovered-peer set, in ms.  Default 5 min. */
    intervalMs: z.number().int().min(30_000).max(86_400_000).default(300_000),
    /**
     * Allow discovered peer URLs to resolve to private / loopback / link-local
     * hosts. Leave FALSE (default) so a malicious peer cannot advertise an
     * internal address (e.g. 169.254.169.254 or 10.x) and make this instance
     * fetch it with a valid minted token (SSRF amplification). Set TRUE only for
     * a fully-trusted LAN mesh.
     */
    allowPrivateHosts: z.boolean().default(false),
    /** Hard cap on the number of peers a single discovery pass may add. */
    maxDiscoveredPeers: z.number().int().min(0).max(1000).default(50),
  }).prefault({}),
});

export type FederationPeerConfig = z.infer<typeof FederationPeerSchema>;
export type FederationConfig = z.infer<typeof FederationSchema>;

/**
 * Public Agent-to-Agent (A2A) protocol — Stage 12 / Open Interop.
 *
 * Where federation is StarlingAI-to-StarlingAI HMAC, A2A is the open public
 * spec at https://a2aproject.dev so cross-vendor agents (LangGraph, CrewAI,
 * Vertex AI, …) can delegate tasks back and forth.  We act as both a server
 * (advertising sub-agents via `/.well-known/agent-card.json`) and a client
 * (fetching peer agent cards and registering each as a virtual sub-agent).
 */
export const A2APeerSchema = z.object({
  /** Stable id used in `a2a__<peerId>__<agentName>` names + audit entries. */
  id: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/i),
  /** Base URL of the peer (no trailing slash).  Agent card resolves at `<url>/.well-known/agent-card.json`. */
  url: z.string().url(),
  /** Optional human description shown in dashboards. */
  description: z.string().optional(),
  /** Bearer token required by the peer's `/a2a/v1` endpoint (resolves `$ENV` and `secret:` prefixes). */
  bearerToken: z.string().optional(),
  /** Skip outbound calls to this peer when false; useful for staging while keeping the entry. */
  enabled: z.boolean().default(true),
});

export const A2ASchema = z.object({
  /** Master switch — when false `/a2a/v1` returns 404 and the client doesn't poll peers. */
  enabled: z.boolean().default(false),
  /** Bearer token clients must present.  Unset = require gateway JWT. */
  inboundBearerToken: z.string().optional(),
  /** Optional allowlist of locally-defined agents exposed via A2A.  Empty = all. */
  exposeAgents: z.array(z.string()).default([]),
  /** Outbound peers we will pull agent cards from at startup. */
  peers: z.array(A2APeerSchema).default([]),
  /** Hard timeout on a single A2A `tasks/send` outbound call in ms. */
  taskTimeoutMs: z.number().int().min(5_000).max(3_600_000).default(600_000),
  /** Refresh interval in ms for re-fetching peer agent cards.  0 = once at startup. */
  refreshIntervalMs: z.number().int().min(0).max(86_400_000).default(900_000),
  /**
   * Serve the legacy in-process route `POST /a2a/agents/:name` (deprecated; use `/a2a/v1`).
   * It is independent of `enabled`: true (default) keeps it as before, false answers 404.
   */
  legacyAgentRoute: z.boolean().default(true),
});

export type A2APeerConfig = z.infer<typeof A2APeerSchema>;
export type A2AConfig = z.infer<typeof A2ASchema>;

// Multimodal schemas (MultimodalServiceSchema … MultimodalSchema, plus the
// private OptionalEndpointUrlSchema helper) moved to ./schemas/multimodal.ts;
// re-exported above.

// Retrieval schemas (RetrievalRerankerSchema / RetrievalSearchSchema /
// DocumentRagSchema + DocumentRagConfig / RetrievalSchema) moved to
// ./schemas/retrieval.ts; re-exported above.

// ─── MCP Server configuration ────────────────────────────────────────────────

/** How the gateway bridges a server's tools, whatever its transport (mcp/registry.ts). */
const McpBridgeOptions = {
  /**
   * The server does not see the workspace (a service in its own container): the files its tools
   * name are sent with each call and the files it writes come back in the answer
   * (mcp/carry-files.ts). Its input schema marks those arguments with `x-file`.
   */
  carryFiles: z.union([z.boolean(), z.object({ maxBytes: z.number().int().min(1024).max(512 * 1024 * 1024) })]).optional(),
  /** How long one call may take, for a server whose jobs outlast the SDK's 60 s. */
  callTimeoutMs: z.number().int().min(1000).max(900_000).optional(),
  /**
   * Credentials sent with a call in its `_meta`, by key: the calling person's own, stored as
   * `<credential>:<their segment>` (or `<credential>` with one user), only for the listed tools
   * (mcp/personal-meta.ts). Nobody else's is ever sent.
   */
  personalMeta: z.record(z.string(), z.object({
    credential: z.string().min(1),
    tools: z.array(z.string()).min(1),
  })).optional(),
  /** Tools the server offers that are not bridged (the gateway may still call them itself). */
  excludeTools: z.array(z.string()).optional(),
};

export const McpStdioServerSchema = z.object({
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  autoStart: z.boolean().default(true),
  ...McpBridgeOptions,
});

export const McpDockerRunServerSchema = z.object({
  transport: z.literal("docker"),
  image: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  mounts: z.array(z.string()).default([]),
  network: z.string().optional(),
  /** Extra host mappings injected as --add-host=host:ip (e.g. ["myhost.internal:192.168.1.50"]) */
  addHosts: z.array(z.string()).default([]),
  autoStart: z.boolean().default(true),
  ...McpBridgeOptions,
});

export const McpDockerExecServerSchema = z.object({
  transport: z.literal("docker-exec"),
  container: z.string().min(1),   // name or ID of a running container
  args: z.array(z.string()).default([]),
  autoStart: z.boolean().default(true),
  ...McpBridgeOptions,
});

export const McpHttpServerSchema = z.object({
  transport: z.literal("http"),
  url: z.string().url(),           // StreamableHTTP or legacy JSON-RPC endpoint
  protocol: z.enum(["streamable", "legacy-jsonrpc"]).default("streamable"),
  headers: z.record(z.string(), z.string()).optional(),
  autoStart: z.boolean().default(true),
  ...McpBridgeOptions,
});

export const McpTcpServerSchema = z.object({
  transport: z.literal("tcp"),     // e.g. Docker Desktop socat bridge
  host: z.string().default("host.docker.internal"),
  port: z.number().int().min(1).max(65535),
  autoStart: z.boolean().default(true),
  ...McpBridgeOptions,
});

export const McpServerConfigSchema = z.discriminatedUnion("transport", [
  McpStdioServerSchema,
  McpDockerRunServerSchema,
  McpDockerExecServerSchema,
  McpHttpServerSchema,
  McpTcpServerSchema,
]);

/**
 * Outbound MCP-server expose config (Stage 12 / Open Interop).
 *
 * When `enabled` is true, the gateway publishes itself as an MCP endpoint so
 * external clients (Claude Desktop, Claude Code, Cursor, Zed, …) can call
 * StarlingAI tools, sub-agents, scenes, and jobs.  Two transports are
 * supported simultaneously:
 *
 *   - **stdio** — the `mcp-stdio` entrypoint.  Operators wire this into
 *     external tooling via `claude mcp add starlingai -- node dist/mcp-stdio.js`.
 *   - **HTTP/SSE** — mounted at `/mcp` on the regular gateway listener;
 *     reuses the existing JWT auth so operator/viewer rules apply.
 *
 * Tier gating mirrors federation: Tier 0/1 surface by default, Tier 2 is
 * opt-in per-tool, Tier 3+ never.
 */
export const McpServerExposeSchema = z.object({
  /** Master switch.  When false, `/mcp` returns 404 and the stdio entrypoint exits with a hint. */
  enabled: z.boolean().default(false),
  /**
   * Allowlist of tool names exposed via MCP.  Empty array = expose every
   * Tier 0/1 tool.  Tier 2 tools must be listed explicitly; Tier 3+ are
   * never exposed regardless of allowlist contents.
   */
  exposeTools: z.array(z.string()).default([]),
  /** Allowlist of sub-agent names exposed as `agent__<name>` tools.  Empty array = all. */
  exposeAgents: z.array(z.string()).default([]),
  /** Allowlist of scenes exposed as `scene__<name>` tools.  Empty array = all. */
  exposeScenes: z.array(z.string()).default([]),
  /** When true, allow Tier 2 tools listed in `exposeTools` (per-call approval still applies). */
  allowTier2: z.boolean().default(false),
  /** HTTP transport (`/mcp`) on/off.  Stdio transport is governed by whether the entrypoint is launched. */
  http: z.object({
    enabled: z.boolean().default(true),
    /** When true the HTTP transport requires the same JWT as `/api/*`.  Disable only for trusted local sockets. */
    requireAuth: z.boolean().default(true),
  }).prefault({}),
});

export type McpServerExposeConfig = z.infer<typeof McpServerExposeSchema>;

export const McpConfigSchema = z.object({
  servers: z.record(z.string(), McpServerConfigSchema).default({}),
  /** Expose StarlingAI itself as an MCP server (Stage 12 / Open Interop). */
  expose: McpServerExposeSchema.prefault({}),
  /**
   * Lazily reconnect a bridged MCP server (once, throttled) when a tool call
   * fails, so a crashed/restarted server self-heals instead of staying dead
   * until the next manual sync or gateway restart. Default off.
   */
  autoReconnect: z.boolean().default(false),
});

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

// ─── Site credentials ────────────────────────────────────────────────────────
// Stored in the config for reference; passwords never stored in plain text.
// Password value formats:
//   "$ENV_VAR_NAME"    → resolved from process.env at runtime
//   "secret:key_name"  → resolved from the AES-256-GCM encrypted credential store
//   "literal value"    → used as-is (only acceptable in dev; emit a warning)

export const SiteCredentialSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),     // supports $ENV and secret: prefixes
  loginUrl: z.string().url().optional(),            // override if login page != root
  urls: z.record(z.string(), z.string()).optional(),            // named URL shortcuts, e.g. { "leads": "http://..." }
  usernameSelector: z.string().optional(),          // CSS selector hint for Playwright
  passwordSelector: z.string().optional(),
  submitSelector: z.string().optional(),
  notes: z.string().optional(),                     // human-readable reminder
  // Usernames permitted to use this credential. Empty/unset = shared (all
  // users). Enforced against the authenticated user before any credential read.
  allowedUsers: z.array(z.string()).default([]),
});

export const SitesSchema = z.record(z.string(), SiteCredentialSchema);  // keyed by hostname

export type SiteCredential = z.infer<typeof SiteCredentialSchema>;

// ─── Sub-agent definitions ───────────────────────────────────────────────────
// Specialized agents with their own model, system prompt, and allowed tool set.
// Referenced by the delegate_to_agent tool from the orchestrator.

export const SubAgentContainerSchema = z.object({
  enabled: z.boolean().default(false),
  /** Set to true to explicitly opt this agent OUT of containerized execution even when
   *  agents.defaultContainerized is enabled globally. Use only for trusted, read-only
   *  specialists where in-process execution is acceptable (e.g. memory_search-only agents). */
  disabled: z.boolean().default(false),
  image: z.string().default("starlingai/agent-worker:dev"),
  memoryMb: z.number().int().min(128).max(4096).default(512),
  cpus: z.number().min(0.1).max(4).default(0.5),
  timeoutMs: z.number().int().min(5000).max(300000).default(60000),
}).refine(
  data => !(data.enabled && data.disabled),
  { message: "container.enabled and container.disabled cannot both be true" },
);

/** Optional GPU/compute resource requirements for GPU-aware routing (Stage 9). */
export const AgentComputeProfileSchema = z.object({
  /** Minimum GPU VRAM required in MB (0 = no GPU required). */
  minVramMb: z.number().int().min(0).default(0),
  /** Whether this agent benefits from GPU acceleration (used for routing preference). */
  gpuPreferred: z.boolean().default(false),
  /** Named GPU tier required: "none" | "low" | "medium" | "high" | "any" */
  gpuTier: z.enum(["none", "low", "medium", "high", "any"]).default("none"),
}).optional();

// ─── Routing taxonomy (IDCM) ──────────────────────────────────────────────────
// One structured block shared by agents, scenes and jobs so all three compete in a
// single retrieval pass and can be compared on the same axes.
//
// L1 is the EXECUTION MODE — what the request asks the swarm to DO — and L2 is the
// CAPABILITY DOMAIN of the work required, never the topic of the request. Keeping those
// axes apart is the fix for the failure ADR-009 records: "research the best image model"
// embeds near its SUBJECT and ranked the image GENERATOR above the researcher, because a
// single description vector carries no intent axis at all. Here it is GATHER/research, and
// "image" is only the topic.
//
// The facets are orthogonal and are used as retrieval boosts and capability/approval
// filters — never as tree branches. `completes` is the fit-check bit similarity cannot
// carry: which deliverables this entry finishes ALONE, which is what "one agent can do
// this whole task" means.

/** What the request asks the swarm to DO. `converse` is classifier-only: no catalog entry
 *  carries it — it is the never-empty abstain target for a direct answer. */
export const RoutingModeSchema = z.enum(["GATHER", "PRODUCE", "ACT", "VERIFY", "ORCHESTRATE"]);

/** The domain of the WORK required. `cross_domain` is a catalog-only sentinel for
 *  domain-agnostic coordinators/reviewers; a request classifier never emits it. */
export const RoutingDomainSchema = z.enum([
  "research", "software", "authoring", "data", "media", "device_control",
  "comms", "infra_ops", "security", "swarm_meta", "cross_domain",
]);

export const RoutingDeliverableSchema = z.enum([
  "evidence", "prose_doc", "deck", "website", "code", "running_app", "chart", "diagram",
  "image", "data_table", "plan", "verdict", "message", "config_change", "none",
]);

export const RoutingInputModalitySchema = z.enum([
  "text", "url", "file_upload", "structured_data", "image", "codebase", "live_system", "none",
]);

/** MAXIMUM external impact the entry can reach — an approval signal and a routing filter,
 *  never a routing branch. `sandbox_exec` is load-bearing: it records that an entry runs
 *  code without that making it an ACT (nothing external changes). */
export const RoutingRiskTierSchema = z.enum([
  "read_only", "sandbox_exec", "reversible_write", "external_send", "mutating_external",
]);

/** The fit-vs-coordinate decision made explicit. */
export const RoutingExecutionShapeSchema = z.enum([
  "single_tool", "single_agent", "workflow", "needs_coordination",
]);

export const RoutingSurfaceSchema = z.enum([
  "local_sandbox", "workspace", "external_network", "browser",
  "desktop_host", "remote_infra", "user_channel", "swarm_internal",
]);

export const RoutingTaxonomySchema = z.object({
  mode: RoutingModeSchema,
  /** One primary domain; a second only when a distinct secondary domain is materially used. */
  domain: z.array(RoutingDomainSchema).min(1).max(2),
  deliverable: z.array(RoutingDeliverableSchema).default([]),
  /** Deliverables this entry finishes ALONE — the single-agent fit check. */
  completes: z.array(RoutingDeliverableSchema).default([]),
  inputModality: z.array(RoutingInputModalitySchema).default([]),
  riskTier: RoutingRiskTierSchema,
  executionShape: RoutingExecutionShapeSchema,
  surface: z.array(RoutingSurfaceSchema).default([]),
});
export type RoutingTaxonomy = z.infer<typeof RoutingTaxonomySchema>;

/** Generated labels carry provenance so a stale label is detectable rather than silent. */
export const RoutingTaxonomyGeneratedSchema = RoutingTaxonomySchema.extend({
  /** One line: what this entry does, when to use it, and when NOT to. */
  oneLiner: z.string().max(200).optional(),
  /** Hash of the catalog text the labels were derived from; a mismatch means stale. */
  sourceHash: z.string().optional(),
  labeledBy: z.string().optional(),
  labeledAt: z.string().optional(),
});

export const SubAgentConfigSchema = z.object({
  description: z.string(),                          // shown to orchestrator LLM
  capabilities: z.array(z.string()).default([]),   // explicit routing keywords, e.g. ["browser", "forms"]
  tags: z.array(z.string()).default([]),           // lightweight product/category tags for discovery
  /** AUTHORED routing taxonomy. Always wins over `routingGenerated`. */
  routing: RoutingTaxonomySchema.optional(),
  /** GENERATED routing taxonomy — the seeded labels, overridable by `routing`. */
  routingGenerated: RoutingTaxonomyGeneratedSchema.optional(),
  /** Product domain grouping — legacy free string, superseded by `routing.domain`.
   *  NOTE: this is z.string(), NOT an enum — the previous comment claimed an enum the code
   *  never enforced, and one live value ("desktop") was outside the claimed set. */
  domain: z.string().optional(),
  role: z.enum(["coordinator", "specialist", "reviewer", "generator", "supervisor", "planner"]).optional(),
  model: partialWithoutDefaults(ModelConfigSchema).optional(),    // overrides agents.defaults.model
  systemPrompt: z.string().optional(),              // specialist persona
  tools: z.array(z.string()).optional(),            // allowed tool names; undefined = inherit all
  maxIterations: z.number().int().min(1).max(30).default(5), // hard cap on tool-call loops
  // Optional per-agent wall-clock turn timeout. A number is the budget in ms.
  // The literal "unbound" disables the turn timeout entirely (no soft/hard
  // deadline, no adaptive budget) — for agents whose deliverable legitimately
  // takes a long time to generate (e.g. a full site) and must not be cut off.
  turnTimeoutMs: z.union([z.number().int().min(1_000).max(1_800_000), z.literal("unbound")]).optional(),
  maxConcurrent: z.number().int().min(1).max(20).optional(), // max simultaneous containers (default: 3)
  container: SubAgentContainerSchema.optional(),    // run in ephemeral Docker container
  /** GPU/compute resource requirements — used for GPU-aware routing. */
  compute: AgentComputeProfileSchema,
  /**
   * Workspace visibility zone. "generated" (default) confines the agent's file
   * tools to the working zones (generated/ + uploads/) — paths outside are
   * transparently re-rooted into generated/, mirroring the write rooting. "full"
   * exposes the whole workspace (config zones agents/, scenes/, jobs/, tools/,
   * runtime/) and is reserved for core/self-improvement agents that maintain
   * the swarm itself.
   */
  workspaceAccess: z.enum(["full", "generated"]).optional(),
  /**
   * The agent answers from an authoritative source of its own, one the web does not hold: a
   * deployment's own documents (a practice's procedures, a company handbook) read by a tool only
   * this agent has. On a source-sensitive turn a delegation that names it keeps its agent and its
   * task, instead of being rewritten into the web-research frame and redirected to a researcher
   * that cannot read that source (agent/authoritative-source.ts). The operator's vouch: honoured
   * from configuration only, never from a promoted agent.
   */
  authoritativeSource: z.boolean().optional(),
});

export const SubAgentsSchema = z.record(z.string(), SubAgentConfigSchema);
export type SubAgentConfig = z.infer<typeof SubAgentConfigSchema>;

// ─── Approval channels ────────────────────────────────────────────────────────
// Named adapters that deliver human-in-the-loop approval requests to the user
// when a scene is triggered via webhook (no WebSocket/dashboard is open).
//
// Each entry in `approvalChannels` is referenced by name from a scene's
// `approvalChannel` field.
//
// Supported types:
//   telegram        — send an inline-keyboard message via the Telegram bot
//   outbound_webhook — POST the request; the receiver calls back to /api/approval/:id
//   sync_webhook    — POST and expect { approved: boolean } in the response body

/**
 * Slack — posts a Block Kit message with Approve / Deny links (each opens a confirmation page)
 * via a Slack Incoming Webhook (no Slack app or interactive components required).
 * gateway.publicUrl must be set so StarlingAI can construct the link URLs.
 */
export const SlackApprovalChannelSchema = z.object({
  type: z.literal("slack"),
  /** Slack Incoming Webhook URL (from your Slack app or workflow) */
  webhookUrl: z.string().url(),
  /** Timeout in ms before auto-deny (default 10 min) */
  timeoutMs: z.number().int().default(600_000),
});

/** A secret of 16 characters or more, or the environment variable that holds it ("$NAME"), whose name may be shorter. */
const SecretOrEnvNameSchema = z.string().refine(
  (secret) => secret.startsWith("$") || secret.length >= 16,
  'must have at least 16 characters, or name an environment variable ("$NAME")',
);

/**
 * Outbound webhook — POSTs a JSON approval request to any URL.
 * The payload contains pre-formed `approveUrl` and `denyUrl` links (to a confirmation page)
 * plus a `callbackUrl` for programmatic POST-back.
 * Perfect for n8n → WhatsApp / email / SMS / any custom channel.
 * gateway.publicUrl must be set.
 */
export const OutboundWebhookApprovalChannelSchema = z.object({
  type: z.literal("outbound_webhook"),
  /** URL to POST the approval request payload to */
  url: z.string().url(),
  /** Shared secret — included in the outbound payload and expected back on the callback */
  secret: SecretOrEnvNameSchema,
  /** Extra headers on the outbound POST (e.g. Authorization for n8n) */
  headers: z.record(z.string(), z.string()).optional(),
  /** Timeout in ms before auto-deny (default 10 min) */
  timeoutMs: z.number().int().default(600_000),
});

/**
 * Sync webhook — POSTs the approval request and expects { approved: boolean }
 * in the response body immediately.  Use for internal approval systems that
 * can decide synchronously (e.g. a rules engine, a manager dashboard that
 * pops a modal on load).
 */
export const SyncWebhookApprovalChannelSchema = z.object({
  type: z.literal("sync_webhook"),
  /** URL that receives the POST and responds with { approved: boolean } */
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Timeout for the synchronous response (default 30 s) */
  timeoutMs: z.number().int().default(30_000),
});

export const ApprovalChannelSchema = z.discriminatedUnion("type", [
  SlackApprovalChannelSchema,
  OutboundWebhookApprovalChannelSchema,
  SyncWebhookApprovalChannelSchema,
]);

export const ApprovalChannelsSchema = z.record(z.string(), ApprovalChannelSchema);
export type ApprovalChannelConfig = z.infer<typeof ApprovalChannelSchema>;


// ─── Generic configurable webhook tools ───────────────────────────────────────
// Each entry generates a tool named webhook__<key> at Tier 1.
// Supports GET/POST/PUT/PATCH/DELETE; header values starting with $ are resolved
// from process.env at call time.

export const WebhookToolSchema = z.object({
  description: z.string().min(1),
  url: z.string().url(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("POST"),
  headers: z.record(z.string(), z.string()).optional(),
  /** SEC-106: declare this endpoint side-effect-free (a status page, a search).
   *  Default FALSE — webhooks exist to trigger things, and GET-trigger hooks
   *  (Jenkins build URLs, cache purges) are common, so the HTTP verb is NOT
   *  evidence of purity. Only an explicit operator declaration exempts a hook
   *  from the external-mutation effect policy. */
  readOnly: z.boolean().default(false),
});

export const WebhooksSchema = z.record(z.string(), WebhookToolSchema);
export type WebhookToolConfig = z.infer<typeof WebhookToolSchema>;


// ─── Infrastructure adapters ───────────────────────────────────────────────

export const InfrastructureVmProxmoxProfileSchema = z.object({
  type: z.literal("proxmox"),
  apiUrl: z.string().url(),
  node: z.string().min(1),
  username: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  tokenId: z.string().min(1).optional(),
  tokenSecret: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(900000).default(120000),
});

export const InfrastructureVmWebhookProfileSchema = z.object({
  type: z.literal("webhook"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(900000).default(120000),
});

export const InfrastructureVmProfileSchema = z.discriminatedUnion("type", [
  InfrastructureVmProxmoxProfileSchema,
  InfrastructureVmWebhookProfileSchema,
]);

export const InfrastructureAutomationLocalCliProfileSchema = z.object({
  type: z.literal("local-cli"),
  terraformBinary: z.string().min(1).default("terraform"),
  ansibleBinary: z.string().min(1).default("ansible"),
  ansiblePlaybookBinary: z.string().min(1).default("ansible-playbook"),
  kubectlBinary: z.string().min(1).default("kubectl"),
  helmBinary: z.string().min(1).default("helm"),
  kubeconfigPath: z.string().min(1).optional(),
  defaultKubeContext: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(900000).optional(),
});

export const InfrastructureAutomationWebhookProfileSchema = z.object({
  type: z.literal("webhook"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(900000).optional(),
});

export const InfrastructureAutomationProfileSchema = z.discriminatedUnion("type", [
  InfrastructureAutomationLocalCliProfileSchema,
  InfrastructureAutomationWebhookProfileSchema,
]);

export const InfrastructureSchema = z.object({
  virtualization: z.object({
    profiles: z.record(z.string(), InfrastructureVmProfileSchema).default({}),
  }).prefault({}),
  automation: z.object({
    defaultProfile: z.string().min(1).optional(),
    profiles: z.record(z.string(), InfrastructureAutomationProfileSchema).default({}),
  }).prefault({}),
});


// ─── Monitoring (Prometheus, Alertmanager, Grafana) ──────────────────────────
// External-only: each instance points at a remote endpoint. The gateway never
// runs its own Prometheus/Alertmanager/Grafana.

export const BasicAuthSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

export const PrometheusInstanceSchema = z.object({
  baseUrl: z.string().url(),
  bearerToken: z.string().optional(),
  basicAuth: BasicAuthSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
});

export const AlertmanagerInstanceSchema = z.object({
  baseUrl: z.string().url(),
  bearerToken: z.string().optional(),
  basicAuth: BasicAuthSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
});

export const GrafanaInstanceSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  orgId: z.number().int().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
});

export const MonitoringSchema = z.object({
  defaultPrometheus: z.string().min(1).optional(),
  defaultAlertmanager: z.string().min(1).optional(),
  defaultGrafana: z.string().min(1).optional(),
  prometheus: z.record(z.string(), PrometheusInstanceSchema).default({}),
  alertmanager: z.record(z.string(), AlertmanagerInstanceSchema).default({}),
  grafana: z.record(z.string(), GrafanaInstanceSchema).default({}),
});


// ─── Source forge integration (GitHub today; GitLab/Gitea later) ─────────────
// External-only: each instance points at api.github.com or a GitHub Enterprise
// host. Token is a PAT or fine-grained PAT with $ENV / secret: ref support.

export const GitHubInstanceSchema = z.object({
  baseUrl: z.string().url().default("https://api.github.com"),
  token: z.string().optional(),
  defaultOwner: z.string().min(1).optional(),
  defaultRepo: z.string().min(1).optional(),
  userAgent: z.string().min(1).default("StarlingAI"),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
});

export const SourceForgeSchema = z.object({
  defaultGithub: z.string().min(1).optional(),
  github: z.record(z.string(), GitHubInstanceSchema).default({}),
  /** Optional API key for Google PageSpeed Insights (lighthouse_audit).
   *  Avoids the strict anonymous quota. Supports $ENV / secret: refs. */
  pageSpeedInsightsApiKey: z.string().optional(),
});


// ─── Pentest service ──────────────────────────────────────────────────────────

export const PentestKaliServiceProfileSchema = z.object({
  type: z.literal("kali-service"),
  serviceUrl: z.string().url().default("http://kali-pentest:5010"),
  timeoutMs: z.number().int().min(1000).max(900000).default(300000),
});

export const PentestWebhookProfileSchema = z.object({
  type: z.literal("webhook"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(900000).default(300000),
});

export const PentestProfileSchema = z.discriminatedUnion("type", [
  PentestKaliServiceProfileSchema,
  PentestWebhookProfileSchema,
]);

export const PentestSchema = z.object({
  serviceUrl: z.string().url().default("http://kali-pentest:5010"),
  defaultProfile: z.string().min(1).optional(),
  profiles: z.record(z.string(), PentestProfileSchema).default({}),
});

export const MailServiceSchema = z.object({
  serviceUrl: z.string().url().default("http://mail-service:5020"),
  timeoutMs: z.number().int().min(1000).max(300000).default(20000),
  authToken: z.string().min(1).optional(),
  /**
   * Withhold from the model every email that gives access to an account: a one-time or
   * verification code, a sign-in or password-reset link, a temporary password, recovery codes,
   * an API key. Shown to the model, a prompt injection elsewhere could get it to use or forward
   * one. The routing-tier model judges each email the mail tools return (tools/mail-access-check.ts);
   * a withheld one keeps its sender, recipients, date and ids, and the agent asks the user to open
   * it. False shows every email as it is.
   */
  hideAccessSecrets: z.boolean().default(true),
});

// ─── Data Feeds ───────────────────────────────────────────────────────────────
// Per-provider configuration for the pluggable real-time data architecture
// (weather, news, finance, reference, network). Each provider entry is keyed
// by its provider id. Free providers default to enabled; keyed providers wait
// until an `apiKey` (env-var ref or `secret:` reference) is supplied.

export const DataFeedProviderEntrySchema = z.object({
  /** Explicitly enable/disable this provider. Omit to use the default policy. */
  enabled: z.boolean().optional(),
  /** API key for paid/keyed providers. Supports `$ENV_VAR` and `secret:key` refs. */
  apiKey: z.string().optional(),
  /** Provider-specific configuration overrides (passed verbatim to the provider). */
  config: z.record(z.string(), z.unknown()).optional(),
});

export const DataFeedsSchema = z.object({
  providers: z.record(z.string(), DataFeedProviderEntrySchema).default({}),
});

export type DataFeedsConfig = z.infer<typeof DataFeedsSchema>;

// ─── Guardrails ───────────────────────────────────────────────────────────────

export const GuardrailsSchema = z.object({
  promptInjectionBlock: z.boolean().default(true),
  outputSecretScan: z.boolean().default(true),
  maxInputLength: z.number().int().min(100).max(100000).default(32000),
  sandboxShellExec: z.boolean().default(true), // ALWAYS sandbox shell — hard override in code
  /** SEC-106 effect contracts (ADR-005). Tools may declare an `effect` block
   *  (domain, reversibility, target resolver); external mutations then emit
   *  effect receipts with terminal-or-unknown outcomes, and irreversible/
   *  compensatable ones fall under the approval policy. `off` ignores the
   *  metadata entirely; `shadow` emits receipts and records where approval
   *  WOULD have been required without blocking; `enforce` requires approval.
   *  Rollout: shadow first, enforce after receipt calibration. */
  effectContracts: z.enum(["off", "shadow", "enforce"]).default("off"),
  /** Did the person ask for this step (guardrails/consent-check.ts)? Before a step that acts outside
   *  without a person approving it (a browser click that submits, a webhook, a gated tool under
   *  --auto), a checker decides from the person's own words alone whether one of their messages
   *  covers it. `shadow` records the verdict next to the step; `enforce` sends an uncovered step to
   *  a person, or refuses it where nobody can be asked. */
  consentCheck: z.enum(["off", "shadow", "enforce"]).default("off"),
  /** Mark web pages, mail, MCP and other outside content in a tool result as data, not instructions
   *  (guardrails/untrusted-content.ts), before a model reads it. */
  untrustedContentFrame: z.boolean().default(false),
  modelModeration: z.object({
    enabled: z.boolean().default(false),
    baseUrl: z.string().url().default("http://host.docker.internal:1234/v1"),
    apiKey: z.string().default("lm-studio"),
    model: z.string().min(1).default("Qwen/Qwen3Guard-Gen-4B"),
    timeoutMs: z.number().int().min(1000).max(120000).default(15000),
    moderateInputs: z.boolean().default(true),
    moderateToolOutputs: z.boolean().default(true),
    maxChars: z.number().int().min(256).max(32000).default(6000),
    blockOn: z.enum(["unsafe", "controversial_or_unsafe"]).default("unsafe"),
  }).prefault({}),
  /**
   * Exact host names the SSRF guard lets through although they RESOLVE to a private
   * (RFC 1918 / unique-local) address: a local fixture service, such as the e2e test site
   * that `pnpm e2e:env up` lists here in a gitignored shard. Exact names, compared without
   * case: no wildcards, ports or IP literals. It never opens a host the guard refuses by
   * NAME (localhost, *.internal, the cloud-metadata names), nor a name that resolves to a
   * loopback, link-local (incl. 169.254.169.254) or unspecified address. Applies to every
   * caller of the shared guard (web_fetch, fetch_image, http_request, the browser tools,
   * the knowledge-base crawler). Empty = no exemption.
   */
  allowedPrivateHosts: z.array(z.string().regex(
    // Dot-separated DNS labels whose last label holds a letter, so an IPv4 literal never matches.
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i,
    "must be an exact DNS host name (no IP literal, wildcard, port or scheme)",
  )).default([]),
});

// ─── Scenes ───────────────────────────────────────────────────────────────────
// Named, reusable workflows that can be triggered via chat (/run <name>) or
// via a webhook POST /api/scenes/:name/run?key=<webhookKey>.

export const SceneParamSchema = z.object({
  description: z.string().optional(),          // shown in /run help output
  default: z.string().optional(),              // used when param not provided
});

/**
 * Catalog-routing triggers for a scene/job. Authors declare narrow,
 * high-precision regex patterns that uniquely identify when *their* workflow
 * is being requested. The runtime tests every pattern entry against the
 * normalised user message; an entry matches only when ALL of its `all` regexes
 * match. ANY entry that matches → the workflow is a candidate.
 *
 * Without `triggers` declared, a scene/job is still discoverable via
 * `search_workflows` by the LLM, but it never trips the workflow guardrail
 * on its own. This is intentional: the old token-overlap heuristic was noisy.
 *
 * `requiresActionVerb` further gates the candidate: when true, the user
 * message must contain an imperative/action verb (apply, deploy, run, ...,
 * ausrollen, anwenden, durchführen, ...) before the workflow is treated as a
 * confirmed intent. Without an action verb, the runtime will instead suggest
 * the workflow to the user and ask whether they want it executed — i.e.
 * passive questions like "erklär mir diesen WireGuard tunnel" never force
 * a routing decision.
 */
export const WorkflowCatalogTriggerEntrySchema = z.object({
  /** All listed regex patterns must match (case-insensitive). */
  all: z.array(z.string().min(1)).min(1),
});
export const WorkflowCatalogTriggersSchema = z.object({
  patterns: z.array(WorkflowCatalogTriggerEntrySchema).min(1),
  /** Require an imperative/action verb in the message to count as a confirmed intent. */
  requiresActionVerb: z.boolean().optional(),
}).optional();
export type WorkflowCatalogTriggers = z.infer<typeof WorkflowCatalogTriggersSchema>;

export const SceneConfigSchema = z.object({
  description: z.string(),                     // shown when listing scenes
  task: z.string().min(1),                     // the prompt injected into the session
  /** AUTHORED routing taxonomy (executionShape is always "workflow" for a scene). Scenes
   *  carry no tags field and 0 of 23 declare triggers, so today they have NO mechanical
   *  routing signal at all — this is it. Always wins over `routingGenerated`. */
  routing: RoutingTaxonomySchema.optional(),
  /** GENERATED routing taxonomy — the seeded labels, overridable by `routing`. */
  routingGenerated: RoutingTaxonomyGeneratedSchema.optional(),
  webhookKey: SecretOrEnvNameSchema.optional(),   // shared secret for unauthenticated webhook calls
  params: z.record(z.string(), SceneParamSchema).optional(),    // named {{param|default}} template vars
  allowedAgents: z.array(z.string()).optional(),    // restrict which sub-agents this scene may use
  humanInLoopSteps: z.array(z.string()).optional(), // tool names that require user approval in this scene
  // When true and this scene runs as a single-agent job step, the job runner verifies the
  // step actually persisted an output file; if not, it does ONE corrective re-attempt and,
  // failing that, reports the step incomplete instead of claiming the deliverable exists.
  expectArtifact: z.boolean().optional(),
  /** Optional catalog-routing triggers (see WorkflowCatalogTriggersSchema). */
  triggers: WorkflowCatalogTriggersSchema,
  /** Name of an entry in `approvalChannels` — asked for this scene's approvals when it runs through REST, a webhook or a job, and for its humanInLoopSteps when a chat `/run` or `run_workflow` starts it */
  approvalChannel: z.string().optional(),
  /** Override the approval channel timeout for this scene (ms). Min 60 s, max 24 h.
   *  Falls back to the channel's own timeoutMs when not set. */
  approvalTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
});

/**
 * Per-call approvals of tools whose approval policy names who may grant them
 * (guardrails/tool-tiers.ts ToolApprovalPolicy, approval/routed.ts).
 */
export const ApprovalsSchema = z.object({
  /** How long a call routed to its approvers waits for one of them before it is denied (ms).
   *  Min 60 s, max 24 h. Unset, gateway.approvalTimeoutMs applies, as for the requester's own card.
   *  The wait holds the turn's clocks, so the turn's own timeout does not cut it short. */
  routedTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
});

export const ScenesSchema = z.record(z.string(), SceneConfigSchema);
export type SceneConfig = z.infer<typeof SceneConfigSchema>;

// ─── Jobs ────────────────────────────────────────────────────────────────────
// Jobs orchestrate one or more scenes. They can be triggered explicitly via
// API and, for configured cron triggers, automatically by the gateway.

export const JobStepSchema = z.object({
  scene: z.string().min(1),
  label: z.string().optional(),
  params: z.record(z.string(), z.string()).optional(),
});

export const ApiJobTriggerSchema = z.object({
  type: z.literal("api"),
  webhookKey: SecretOrEnvNameSchema.optional(),
  params: z.record(z.string(), z.string()).optional(),
});

/** Whether the runtime knows an IANA zone name. A cron trigger with one it does not know would
 *  throw when the schedule is created, at boot; refusing it here names the trigger instead. */
function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const CronJobTriggerSchema = z.object({
  type: z.literal("cron"),
  expression: z.string().min(1),
  /** The IANA zone the expression's clock is in, e.g. "Europe/Berlin". Without it the
   *  expression runs on UTC, as before this field existed: "0 7 * * 1-5" then fires at 08:00
   *  or 09:00 in Berlin, by the season. A scheduled task has carried the same field since it
   *  was introduced (runtime/scheduled-tasks.ts). */
  timeZone: z.string().min(1).refine(isKnownTimeZone, { message: "unknown IANA time zone" }).optional(),
  enabled: z.boolean().default(true),
  params: z.record(z.string(), z.string()).optional(),
});

export const ChannelJobTriggerSchema = z.object({
  type: z.literal("channel"),
  channels: z.array(z.enum(["slack", "discord", "whatsapp", "email", "signal", "telegram"]))
    .min(1)
    .optional(),
  pattern: z.string().min(1),
  mode: z.enum(["prefix", "exact", "contains", "regex"]).default("prefix"),
  ignoreCase: z.boolean().default(true),
  parseParams: z.boolean().default(true),
  silent: z.boolean().default(false),
  replyText: z.string().min(1).optional(),
  captureMessageAs: z.string().min(1).optional(),
  captureRemainderAs: z.string().min(1).optional(),
  params: z.record(z.string(), z.string()).optional(),
});

export const JobTriggerSchema = z.discriminatedUnion("type", [
  ApiJobTriggerSchema,
  CronJobTriggerSchema,
  ChannelJobTriggerSchema,
]);

export const JobConfigSchema = z.object({
  description: z.string(),
  /** AUTHORED routing taxonomy (executionShape "workflow"). A job's L1 is its TERMINAL
   *  content step's L1: a broadcast tail is a delivery mechanism, captured by
   *  riskTier=external_send, not a reason to classify a research pipeline as ACT. */
  routing: RoutingTaxonomySchema.optional(),
  /** GENERATED routing taxonomy — the seeded labels, overridable by `routing`. */
  routingGenerated: RoutingTaxonomyGeneratedSchema.optional(),
  params: z.record(z.string(), SceneParamSchema).optional(),
  steps: z.array(JobStepSchema).min(1),
  triggers: z.array(JobTriggerSchema).optional(),
  /** Optional catalog-routing triggers (see WorkflowCatalogTriggersSchema). */
  catalogTriggers: WorkflowCatalogTriggersSchema,
});

export const JobsSchema = z.record(z.string(), JobConfigSchema);
export type JobConfig = z.infer<typeof JobConfigSchema>;
export type JobTriggerConfig = z.infer<typeof JobTriggerSchema>;
export type JobStepConfig = z.infer<typeof JobStepSchema>;

// ─── Tool Development & Self-Improvement ────────────────────────────────────

export const ToolDevelopmentSchema = z.object({
  /** Enable the tool development sandbox pipeline */
  enabled: z.boolean().default(false),
  /** Maximum wall-clock duration for a single dev session (ms). Default 30 min. */
  maxSessionDurationMs: z.number().int().min(60_000).max(7_200_000).default(1_800_000),
  /** Max idle time before a dev session is marked stuck (ms). Default 5 min. */
  maxIdleMs: z.number().int().min(30_000).max(1_800_000).default(300_000),
  /** Max concurrent tool development sessions. */
  maxConcurrentSessions: z.number().int().min(1).max(5).default(2),
  /** Require human approval before deploying developed tools. */
  requireApproval: z.boolean().default(true),
  /** Named approval channel for tool submissions (from approvalChannels config). */
  approvalChannel: z.string().optional(),
  /** Approval timeout for tool submissions (ms). Default 60 min. */
  approvalTimeoutMs: z.number().int().min(60_000).max(86_400_000).default(3_600_000),
});

export const SelfImprovementSchema = z.object({
  /** Enable autonomous self-improvement loop. */
  enabled: z.boolean().default(false),
  /** Minimum repeated failures before proposing a new tool. */
  minFailuresBeforeProposal: z.number().int().min(1).max(20).default(3),
  /** Max concurrent tool proposals in flight. */
  maxConcurrentProposals: z.number().int().min(1).max(3).default(1),
  /**
   * Named approval channel (from approvalChannels config) to notify when a selfdev__ tool
   * reaches the promotion threshold and is awaiting operator sign-off.
   * When omitted, nominations are logged and queryable but no external notification fires.
   */
  promotionApprovalChannel: z.string().min(1).optional(),
  /**
   * Number of successful selfdev__ tool calls required before the tool is nominated
   * for promotion review. Mirrors dynamic-tools PROMOTION_MIN_CALLS default (10).
   */
  promotionMinCalls: z.number().int().min(1).max(500).default(10),
  /**
   * Minimum success-rate (0–1) required to nominate a selfdev__ tool for promotion.
   * Mirrors dynamic-tools PROMOTION_MIN_SUCCESS_RATE default (0.8).
   */
  promotionMinSuccessRate: z.number().min(0).max(1).default(0.8),
  /**
   * Number of successful selfdev__ tool invocations required to consider the
   * originating capability gap confirmed-closed (post-deployment feedback loop).
   * Kept separate from promotionMinCalls, which governs promotion eligibility.
   */
  gapClosureConfirmationCount: z.number().int().min(1).max(500).default(5),
  /**
   * Upper bound on capability gaps held in memory. Past this the oldest
   * terminal-status gaps (deployed/closed/rejected) are evicted first, then the
   * oldest remaining — so a long-running instance never accretes them unboundedly.
   */
  maxTrackedGaps: z.number().int().min(100).max(50_000).default(2000),
  /**
   * The harness lab (packages/core/src/harness-lab, `pnpm harness-lab`): an offline run that
   * replays tasks on the current prompts and on candidate edits to them, and files a pending
   * config-assistant proposal when a candidate wins on its targets without losing on a guard set.
   * It runs in a process of its own, never in the gateway, and never applies anything itself.
   */
  harnessLab: z.object({
    /** The CLI refuses to run while this is off. */
    enabled: z.boolean().default(false),
    /** "<provider>/<model>" per lab role; unset = the swarm's primary model. Local models only by intent. */
    roles: z.object({
      editor: z.string().min(1).optional(),
      composer: z.string().min(1).optional(),
      selector: z.string().min(1).optional(),
      reflector: z.string().min(1).optional(),
      /** Rewrites a failed live turn as a synthetic task (harness-lab/harvest.ts); it reads the original. */
      anonymizer: z.string().min(1).optional(),
    }).default({}),
    /** Reasoning on for the lab's own calls (editors, composer, selector, reflector, anonymizer). */
    enableThinking: z.boolean().default(true),
    /** Tools the lab leaves out or stubs in addition to its defaults (harness-lab/tool-policy.ts). */
    toolPolicy: z.object({
      stub: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
    }).prefault({}),
  }).prefault({}),
});

export type ToolDevelopmentConfig = z.infer<typeof ToolDevelopmentSchema>;
export type SelfImprovementConfig = z.infer<typeof SelfImprovementSchema>;

/**
 * Enforcement hooks (tools/enforcement-hooks.ts): a fixed set of actions on tool calls, declared as
 * config so the harness lab or a person can add one without any code running. Kept in workspace
 * shards (workspace/hooks/*.jsonc) as a record by id, so shards merge by key.
 *
 * Every hook names the tools it watches and, optionally, the agents ("main_assistant" for the
 * orchestrator); unset agents means every agent. Its counts run per agent run (a sub-agent's run, the
 * orchestrator's turn).
 */
const HookScopeFields = {
  /** What it is for, for people reading the shard and the audit. */
  description: z.string().max(400).optional(),
  enabled: z.boolean().default(true),
  tools: z.array(z.string().min(1)).min(1),
  agents: z.array(z.string().min(1)).optional(),
};

export const EnforcementHookSchema = z.discriminatedUnion("action", [
  /**
   * After a watched tool failed `after` times in a run (with an error matching `errorMatches`, a
   * case-insensitive regular expression, when set), its failures carry `hint` to the model.
   */
  z.object({
    action: z.literal("append_hint"),
    ...HookScopeFields,
    errorMatches: z.string().min(1).max(200).optional(),
    after: z.number().int().min(1).default(1),
    hint: z.string().min(1).max(600),
  }).strict(),
  /** A watched tool runs at most `maxCalls` times per run; further calls are refused with `message`. */
  z.object({
    action: z.literal("cap_tool"),
    ...HookScopeFields,
    maxCalls: z.number().int().min(0),
    message: z.string().max(400).optional(),
  }).strict(),
  /**
   * A watched tool that reports a written file has it checked at once: the file exists and is not
   * empty, a file writer's content is in it, and an emitted JSON, SVG or Mermaid file has that form.
   * A check that fails turns the call into a failure the model sees.
   */
  z.object({
    action: z.literal("verify_write"),
    ...HookScopeFields,
  }).strict(),
]);

export type EnforcementHook = z.infer<typeof EnforcementHookSchema>;

export const SkillLibrarySchema = z.object({
  /**
   * Enable the procedural Skill Library: swarm-authored, self-improving
   * markdown procedures retrieved at planning time. Pure guidance — no code,
   * no privilege. Safe to leave on; produces no effect until skills exist.
   */
  enabled: z.boolean().default(true),
  /**
   * Autonomously distill skills from successful trajectories. Safe: drafts only
   * (graduate to active on first real-use success), deduped against existing
   * skills, and the Warden caps authoring bursts (skill_authoring_flood).
   */
  autoAuthor: z.boolean().default(true),
  /** Min delegations/tool steps in a successful turn before auto-authoring is considered. */
  minStepsToAuthor: z.number().int().min(1).max(50).default(3),
  /** Max skills retrieved and injected into the planner prompt per turn. */
  maxInjected: z.number().int().min(1).max(10).default(3),
  /** Success-rate floor (0–1) below which the driver retires a skill (Phase 3). */
  retireBelowSuccessRate: z.number().min(0).max(1).default(0.34),
  /** Minimum recorded uses before retirement is considered (Phase 3). */
  retireMinUses: z.number().int().min(1).max(100).default(5),
  /**
   * Auto-promote consistently reliable skills into reusable scenes in the
   * workflow catalog. Disable to keep the swarm from creating scenes without an
   * operator in the loop while still authoring/retiring skills.
   */
  autoPromoteToScene: z.boolean().default(true),
  /**
   * Holdout sampling rate (0–1) for measuring skill lift. With probability
   * holdoutRate, the top matching skill is NOT injected for a turn and that
   * turn's outcome is recorded as a baseline. Comparing injected vs. held-out
   * success (skillLift) shows whether the skill actually helps or whether its
   * success rate just reflects easy matching tasks — so retirement can be
   * driven by evidence of value, not raw success rate. 0 disables (default);
   * 0.15 is a reasonable measurement rate.
   */
  holdoutRate: z.number().min(0).max(0.5).default(0),
  /**
   * LRN-403: minimum samples PER ARM (injected and held-out) before a lift
   * estimate participates in retirement decisions, which additionally require
   * the lift confidence interval to exclude zero. Raising this trades decision
   * speed for decision safety.
   */
  liftMinSamplesPerArm: z.number().int().min(1).max(100).default(5),
  /**
   * Which turns count as evidence for skill statistics (uses, success rate, lift) and for
   * distillation. Either way a turn whose scorecard recorded a defect (a failed QA verdict, a
   * withheld answer, a failed artifact check, figures no tool returned, failed delegations, a
   * forced synthesis) counts as a failure and is never distilled.
   * - "verified": only a turn with a QA verdict that passed with cited evidence counts as a
   *   success; a turn nothing judged is not counted at all. Needs orchestration.qaDeliveryLoop,
   *   which gives planned turns a verdict; without it the skill statistics stop moving.
   * - "substantive": a turn nothing judged counts as a success when its answer is substantive
   *   (over 50 characters), as every completed turn did before. For deployments without the
   *   QA delivery loop.
   */
  outcomeEvidence: z.enum(["verified", "substantive"]).default("substantive"),
  /**
   * The person's next message as feedback on the turn before it (agent/user-correction.ts): when it
   * says that answer was wrong, missed the request or did not work (decision point corrects_previous,
   * asked beside the new turn), that turn's recorded skill successes become failures, and one nothing
   * judged records a failure. Off by default: the judgement costs a routing-tier call per follow-up.
   */
  userCorrectionSignal: z.boolean().default(false),
});

export type SkillLibraryConfig = z.infer<typeof SkillLibrarySchema>;

const MemoryConfigSchema = z.object({
  /**
   * When a session is archived, promote its durable-worthy shared-facts into
   * workspace memory (embedded on write) so long-term memory accumulates across
   * sessions instead of being lost when the session closes. Deterministic,
   * deduped, credential-scrubbed, and bounded by maxConsolidatedPerSession.
   */
  autoConsolidateSessions: z.boolean().default(true),
  /** Max facts promoted to durable memory per archived session. */
  maxConsolidatedPerSession: z.number().int().min(1).max(50).default(8),
  /** Minimum fact-value length (chars) to be worth promoting. */
  minConsolidatedFactChars: z.number().int().min(1).max(2_000).default(40),
  /**
   * Sleep-time consolidation: a periodic idle pass over durable memory that
   * compacts near-duplicates and backfills missing embeddings (Letta-style
   * background reflection). Safe and additive — it never deletes facts. Set
   * false to keep memory maintenance write-triggered only.
   */
  sleepTimeConsolidation: z.boolean().default(true),
  /** Interval (ms) between sleep-time consolidation sweeps. Default 30 min. */
  consolidationIntervalMs: z.number().int().min(60_000).max(6 * 3_600_000).default(30 * 60_000),
  /**
   * Temporal supersession: when a new durable fact is stored under the same
   * explicit subject as an existing one but with different content, mark the
   * older record superseded and exclude it from retrieval (Zep/Graphiti-style
   * validity). Prevents stale facts from resurfacing. Superseded records stay
   * on disk for forensics. Default true.
   */
  supersedeStaleFacts: z.boolean().default(true),
});

export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

export const ToolPipelineSchema = z.object({
  /**
   * Enable run_tool_pipeline: a declarative batch executor that runs several
   * tool calls in one turn (collapsing model round-trips). Every step still
   * dispatches through the normal tier/approval/audit path AND is restricted to
   * the calling agent's own tool allowlist — so it batches without escalating.
   * Only agents explicitly granted run_tool_pipeline can use it.
   */
  enabled: z.boolean().default(true),
  /** Maximum steps in a single pipeline. */
  maxSteps: z.number().int().min(1).max(25).default(8),
  /** Cap on a prior step's output length when substituted into a later step's args. */
  maxTemplateOutputChars: z.number().int().min(200).max(20_000).default(4_000),
});

export type ToolPipelineConfig = z.infer<typeof ToolPipelineSchema>;

// ─── Orchestration tuning ─────────────────────────────────────────────────────
// OrchestrationSchema + OrchestrationConfig moved to ./schemas/orchestration.ts;
// re-exported above.

// ─── Effort profiles ──────────────────────────────────────────────────────────
// EFFORT_TIERS / EffortTierSchema / EffortProfileSchema / EffortSchema + the
// EffortProfile / EffortTier / EffortConfig types moved to ./schemas/effort.ts;
// re-exported above.

/**
 * Receptionist fast lane — an opt-in first-contact gatekeeper that answers
 * trivial conversational turns (greetings, thanks, "how are you") with a tiny
 * routing-tier model + a compressed memory capsule, skipping the full system
 * prompt, tool loading, and the swarm loop. Any miss (task intent, a registered
 * fork escalate term, no routing tier configured, model escalation, or error)
 * falls through to the full runtime, so enabling it can only cut latency on
 * trivial turns — it never changes how real work is handled. Requires
 * `agents.defaults.model.tiers.routing`. Forks specialise the front desk via
 * registerReceptionistPolicy() (agent/receptionist-policy.ts).
 */
export const ReceptionistSchema = z.object({
  /** Master switch. Default false (opt-in, fail-safe fall-through). */
  enabled: z.boolean().default(false),
  /** A fast-lane reply longer than this is treated as an escalation — a real
   *  answer belongs on the full path, not the front desk. */
  maxResponseChars: z.number().int().min(40).max(2_000).default(400),
  /** Extra terms (beyond registered fork policies) that must always escalate to
   *  the full runtime rather than be answered at the front desk. */
  alwaysEscalateTerms: z.array(z.string()).default([]),
  /** CONFIDENCE-ATTEMPT mode (vLLM "Confidence" micro-agent pattern). When true, the
   *  front desk no longer answers ONLY trivial smalltalk: a clearly-direct, self-
   *  contained question that the turn classifier flagged with NO task intent (so it is
   *  not research/freshness/source/user-own-facts/mail/etc. — all of which still
   *  escalate) becomes a fast-lane candidate. The routing-tier model either answers it
   *  OR emits an abstain/low-confidence signal, and the answer is accepted ONLY when it
   *  self-reports high confidence; anything unparseable, low, or sentinel escalates
   *  (fail-SAFE to the full model). This attacks the generation-latency floor for
   *  general-knowledge questions the cheap model can fully answer, without touching how
   *  any flagged/real work is routed. Default OFF until a pass^k eval (with negative
   *  abstain cases) confirms the cheap model does not over-answer. */
  confidenceAttempt: z.boolean().default(false),
  /** Candidate-length ceiling for confidenceAttempt's relaxed Stage-0 gate: a question
   *  longer than this still escalates WITHOUT a micro-call (likely multi-part/complex).
   *  Only consulted when confidenceAttempt is on. */
  confidenceAttemptMaxChars: z.number().int().min(120).max(1_000).default(400),
});

export const DeploymentSchema = z.object({
  /**
   * Defines the coordination and isolation guarantees the gateway is allowed to
   * claim. Clustered modes fail readiness instead of silently using in-process
   * Redis/PostgreSQL fallbacks.
   */
  mode: z.enum(["single_process", "trusted_cluster", "untrusted_multi_tenant"]).default("single_process"),
});
export type DeploymentConfig = z.infer<typeof DeploymentSchema>;

export const MissionSchema = z.object({
  /**
   * Mission store rollout stage (MIS-201, ADR-001). "off" records nothing.
   * "shadow" starts the swarm-event bridge: task-lifecycle events append to the
   * durable mission event log (PostgreSQL when DATABASE_URL is set, process-
   * local otherwise) WITHOUT changing any execution behavior — the additive
   * first rollout stage the dev plan prescribes for every stateful replacement.
   */
  store: z.enum(["off", "shadow"]).default("off"),
  /**
   * GRF-206: durable task-graph definitions + boot-time restart scanning.
   * "shadow" persists every graph's shape at dispatch (deleted on clean
   * completion) and, at boot, audits graphs a previous process left
   * interrupted (`task_graph_interrupted_detected`, with completed-vs-pending
   * node analysis against the durable ledger). Automatic re-dispatch is a
   * later slice, gated on the chaos pack per the plan.
   */
  durableTaskGraph: z.enum(["off", "shadow"]).default("off"),
  /**
   * Mission budget envelope (BUD-203): one atomic ledger per mission that every
   * child delegation reserves against BEFORE dispatch and reconciles to actual
   * usage after. "shadow" records would-be refusals (audit `mission_budget_refused`)
   * without blocking; "enforce" refuses dispatch when the envelope cannot fit a
   * child's reserve. Limits of 0 = unlimited (that dimension is not tracked
   * against a ceiling; usage is still recorded).
   */
  budget: z.object({
    mode: z.enum(["off", "shadow", "enforce"]).default("off"),
    /** Hard ceiling on total (prompt+completion) tokens per mission. 0 = unlimited. */
    maxTotalTokens: z.number().int().min(0).default(0),
    /** Hard ceiling on tool calls per mission. 0 = unlimited. */
    maxToolCalls: z.number().int().min(0).default(0),
    /** Hard ceiling on active compute time per mission (ms). 0 = unlimited. */
    maxActiveTimeMs: z.number().int().min(0).default(0),
    /** Estimated reserve debited per child delegation until actuals reconcile. */
    childReserveTokens: z.number().int().min(0).default(8_000),
    childReserveToolCalls: z.number().int().min(0).default(15),
    childReserveActiveTimeMs: z.number().int().min(0).default(600_000),
  }).prefault({}),
  /**
   * Provider capacity broker (CAP-204): a cross-process weighted semaphore per
   * provider endpoint, so multiple gateway/worker processes honor ONE
   * configured concurrency instead of multiplying it. Slice 1 admits at
   * delegation granularity. "shadow" records would-block admissions
   * (`provider_admission_blocked` audit) without blocking; "enforce" waits up
   * to acquireTimeoutMs, then refuses the dispatch.
   */
  /**
   * Canonical evidence ledger (EVD-301, ADR-006). "shadow" dual-writes every
   * `share_evidence` record as an append-only structured claim with write-time
   * same-subject conflict detection — legacy string-fact readers stay
   * authoritative until EVD-303 shows parity.
   */
  evidence: z.enum(["off", "shadow"]).default("off"),
  /**
   * Distributed control plane (CTL-205). `distributedCancel` lets a cancel
   * issued in ANY gateway/worker process abort a turn owned by another:
   * immediate delivery over the swarm bus (owner-checked) plus a durable Redis
   * marker consumed at turn start (catch-up across restarts). Idempotent by
   * command id; every applied command leaves an audit + mission event.
   */
  control: z.object({
    distributedCancel: z.boolean().default(false),
  }).prefault({}),
  capacity: z.object({
    mode: z.enum(["off", "shadow", "enforce"]).default("off"),
    /** Concurrent weighted units per provider endpoint (single-GPU default: 2). */
    endpointUnits: z.number().int().min(1).default(2),
    /** How long an enforce-mode admission may wait before refusing (ms). */
    acquireTimeoutMs: z.number().int().min(0).default(30_000),
    /** Permit TTL — a crashed holder frees its units within this window (ms). */
    permitTtlMs: z.number().int().min(5_000).default(120_000),
  }).prefault({}),
});
export type MissionConfig = z.infer<typeof MissionSchema>;

export const ConfigSchema = z.object({
  /**
   * Dot-paths to delete after all config/ + workspace/ shards have merged, e.g.
   * ["subAgents.pentest_coordinator", "approvalChannels.pager"]. Shard merging
   * never deletes, so without this a fork could only drop something upstream
   * ships by editing the upstream shard — a guaranteed rebase conflict. Removal
   * stays explicit: only the paths named here are dropped, an unknown path is a
   * warning rather than a boot failure, and a section emptied this way is
   * refilled by its schema default. See docs/forking.md.
   */
  configRemovals: z.array(z.string()).default([]),
  providers: ProvidersSchema.prefault({}),
  /** How to talk to each model: thinking controls, sampling, template quirks (schemas/models.ts). */
  models: ModelsSchema.prefault({}),
  deployment: DeploymentSchema.prefault({}),
  mission: MissionSchema.prefault({}),
  agents: z.object({
    defaults: z.object({
      model: ModelConfigSchema.prefault({}),
      /** Named alternates for the default chat model, switchable at runtime
       *  from the dashboard header. An implicit "claude" preset exists
       *  whenever providers.anthropic is configured (model from
       *  providers.anthropic.defaultModel). */
      modelPresets: z.record(z.string(), ModelPresetSchema).default({}),
      /** Currently active preset name; unset = the configured local default.
       *  Persisted by the dashboard switch into the runtime overlay. */
      activeModelPreset: z.string().optional(),
      /** How WIDELY the active preset (e.g. "claude") is applied across the swarm — the
       *  granularity dial for the "Local ⇄ Claude" switch. Only meaningful when activeModelPreset
       *  is set (unset = "off", pure local):
       *   - "all" (default, back-compat): the preset replaces EVERY agent's model — the whole swarm
       *     runs on the preset model.
       *   - "unspecified": the preset applies to the orchestrator and any sub-agent that did NOT set
       *     its own model; a sub-agent with an explicit `model.primary` keeps it.
       *   - "coordinator_qa": the preset applies ONLY to the high-leverage reasoning roles — the main
       *     orchestrator plus sub-agents whose role is coordinator / planner / reviewer (QA). Every
       *     execution specialist (researcher, coder, …) stays on its own configured model.
       *  Persisted by the dashboard switch into the runtime overlay alongside activeModelPreset. */
      modelPresetScope: z.enum(["all", "unspecified", "coordinator_qa"]).default("all"),
    }).prefault({}),
    mainAssistant: MainAssistantConfigSchema.prefault({}),
    ephemeralGeneration: EphemeralGenerationSchema.prefault({}),
    /**
     * The lowest role that may run an agent with workspaceAccess "full" (the agents that maintain
     * the deployment: they work from the shared root, edit agents/, scenes/ and jobs/ for every
     * account and can read every account's root). Under multi-user auth a run whose role ranks
     * below it is refused, whichever path reached the agent (delegate_to_agent, --agent,
     * run_workflow, A2A, MCP, a queued job's or a scheduled run's turn, which answers to the role
     * its account holds when it runs), and routing does not offer it those agents. A run with no
     * known role (a channel, a cron trigger, a federation peer, an identity-provider account's
     * queued run that carries none) is not refused by it; an extension's authorizeAgentRun hook can
     * refuse those. Default "operator": operators and admins keep these agents, viewers do not.
     */
    fullScopeMinRole: z.enum(["viewer", "operator", "admin"]).default("operator"),
    /** When true, ALL sub-agents default to containerized execution (Docker isolation).
     *  Individual agents can opt out by setting container.disabled: true in their config.
     *  Defaults to true to align with the "every agent runs in an isolated container"
     *  security principle. The gateway runs a Docker reachability probe at startup —
     *  if Docker is unreachable while this flag is on, startup aborts loud rather than
     *  silently falling back to in-process execution. Set explicitly to false to keep
     *  the legacy in-process default.
     *
     *  Environment override: <ENV_PREFIX>_DEFAULT_CONTAINERIZED=false flips the default
     *  back to false (used by the test harness to keep mock-LLM tests in-process). */
    defaultContainerized: z.boolean().default(
      productEnv("DEFAULT_CONTAINERIZED") === "false" ? false : true,
    ),
    rateLimit: RateLimitSchema.prefault({}),
    /** Maximum tool-call iterations for the orchestrator per turn */
    maxToolIterations: z.number().int().min(1).max(100).default(20),
    /** Session pruning check interval in ms */
    sessionPruneIntervalMs: z.number().int().min(10_000).max(600_000).default(60_000),
    /** Auto-archive a still-active session after this long with no activity, so it
     *  drops out of the hot active set (otherwise abandoned sessions accumulate in
     *  memory). Generous by default — a turn touches on activity and is capped well
     *  under this, so a live turn is never mistaken for idle. Set to 0 to disable
     *  idle archival entirely (the value is honored: 0/negative turns it off). */
    sessionIdleArchiveMs: z.number().int().refine((v) => v <= 0 || v >= 60_000, "must be 0 (disabled) or at least 60000ms").default(86_400_000), // 24h
    /** Retention for sessions archived because they went IDLE (real user conversations).
     *  These are NOT reclaimed on the short ephemera TTL (gateway.sessionTtlMs) — a chat
     *  merely idle for a day must not be permanently deleted an hour later. Default 0 =
     *  keep idle-archived conversations indefinitely (the user can clear them manually);
     *  set a positive value to auto-delete them after that long. */
    sessionIdleRetentionMs: z.number().int().refine((v) => v <= 0 || v >= 3_600_000, "must be 0 (keep forever) or at least 3600000ms").default(0),
    /** Latency SLO and prompt budget thresholds */
    performance: z.object({
      /** Max orchestrator turn duration before a turn_slo_breach alert fires (ms). Default 2 min. */
      orchestratorTurnSloMs: z.number().int().min(5_000).default(120_000),
      /** Max sub-agent turn duration before a turn_slo_breach alert fires (ms). Default 60 s. */
      subAgentTurnSloMs: z.number().int().min(5_000).default(60_000),
      /** Max first-model-response latency before a turn_slo_breach alert fires (ms). Default 30 s. */
      firstTokenSloMs: z.number().int().min(1_000).default(30_000),
      /** Warn when system prompt exceeds this char count (~8k tokens). */
      promptBudgetChars: z.number().int().min(1_000).default(32_000),
      /**
       * Lean tool catalog (B37). In hybrid mode the orchestrator is offered every
       * DIRECT capability tool up front, and their JSON schemas dominate the
       * request. When true, only the always-available core and the orchestration
       * tools are offered; the direct tools are discoverable via `search_tools`
       * and pulled into the live turn with `load_tool`.
       *
       * Deliberately does NOT touch the orchestration/routing tools — deferring
       * those is the change that would actually move routing behaviour, and this
       * slice is meant to buy prompt tokens without touching delegation.
       *
       * Default OFF: it changes what the model can see on iteration 0, so it is
       * pass^k-gated like every other behavioural slice. No effect outside
       * hybrid mode (the other modes never offered the direct tools anyway).
       */
      leanToolCatalog: z.boolean().default(false),
      /**
       * Lean context injection. When true, the per-turn memory/user-model/skill/
       * flow/trajectory blocks are NOT pushed into the system prompt; instead a
       * tiny digest tells the model to pull them on demand via recall_context.
       * Keeps the prompt lean and saves the retrieval latency on turns that don't
       * need it. Default true — validated against qwen3.6-35b (May 2026): routing
       * unchanged vs. always-on injection, and the model pulls context via
       * recall_context before delegating. Set false to restore always-on blocks.
       */
      leanContextInjection: z.boolean().default(true),
      /**
       * Task-conditional base prompt. When true, the always-on intent-routing
       * rules (computer-use / server-ops / pentest-methodology / swarm-maintenance)
       * are dropped from the static system prompt — the per-turn classifier
       * already injects richer, more specific guidance for each of those intents
       * only when it fires. Trims the base template, BUT relies on the classifier
       * catching the intent — and it misses untyped phrasings (a bare "run a
       * shell command" or "code a website" with no ssh/docker keyword), leaving
       * the orchestrator with no routing hint so it over-routes to the generic
       * mission_coordinator. Default false (reverted May 2026 after that
       * regression surfaced in live use); keep the always-on routing rules until
       * the classifier covers those intents.
       */
      taskConditionalPrompt: z.boolean().default(false),
      /**
       * Split orchestration prompt. When true, the contiguous orchestration block
       * (Swarm Rules → Orchestration Strategy, ~13KB / ~half the base) is lifted out
       * of the always-on system prompt and injected back only on turns that show
       * orchestration intent (the per-turn classifier fired). A direct-answer turn
       * then pays a roughly half-size prompt — faster first token, fewer input tokens —
       * while the delegation TOOLS and the honesty/core sections stay available regardless,
       * so a misclassified turn loses routing GUIDANCE, not capability. Default off
       * (eval-gate the routing quality before flipping). See runtime.ts (marker split).
       */
      splitOrchestrationPrompt: z.boolean().default(false),
      /**
       * Prompt-cache warm-keeper. When true, a background warm-up prefills what every
       * orchestrator turn begins with (tool block, base prompt, thinking level) into the
       * model server's KV cache (cache_prompt): on boot, when a stage first opens, and
       * promptCacheWarmIdleMs after the last turn, so the next real turn reuses the
       * prefix instead of paying the cold prefill. Aborts the
       * instant a real turn starts; best-effort, but an abort is not free: the server
       * drops the aborted prompt and the next call ran ~1 s slower (live probe E5).
       * Default off (A/B the first-token latency). See agent/cache-warmer.ts.
       */
      promptCacheWarmKeeper: z.boolean().default(false),
      /**
       * How long after the last turn the warm-keeper re-warms the prefix (ms). Half an hour, which
       * is when the figure on the desktop begins a new conversation: llama-server gives a warm-up
       * the state of the conversation that has just ended and drops what follows the head, so a
       * short window makes the next turn of a short conversation read all of it again. A few
       * seconds suit only a server that keeps one prompt at a time, where the specialists' prompts
       * have pushed the conversation out by then anyway.
       */
      promptCacheWarmIdleMs: z.number().int().min(1_000).max(86_400_000).default(1_800_000),
      /**
       * Warm the heads a FORCED orchestration iteration sends, too (needs
       * promptCacheWarmKeeper). A turn that must orchestrate before answering sends a
       * subset of the tool block on its forced calls — record_plan offered while no plan
       * exists, execute_plan once one does — so its first two forced calls met two heads
       * the warm-keeper never warmed: c297c5ea paid 12.8 s and 12.7 s to first token, and
       * live probe E7 prices a switch to a cold subset at 8.3 s. When true, the warm-keeper
       * queues both subsets on lean base + orchestration module after the full head,
       * derived through the same filterForcedOrchestrationTools the turn uses. That covers
       * artifact turns (they carry the module); a plain question the upfront source judge
       * forces carries none and stays cold until its variant is warmed too. Default off:
       * each head costs up to 21 s of GPU cold and 1-3 s to re-warm, may push
       * sub-agent prefixes out of the host cache, and widens the window in which a user's
       * message meets an in-flight warm-up. Turn on only after latency-probe E9 passes.
       */
      promptCacheWarmForcedHeads: z.boolean().default(false),
      /**
       * Re-warm a sub-agent's head after a long run on it, so the next dispatch of that agent
       * does not start cold. Live probe E8 (2026-09-26): a new conversation on content_writer's
       * 8,041-token head was warm after a previous run on the head grew to 1.5x or 3x of it and
       * cold after 6x — llama-server skips a cached entry the new prompt shares under a quarter
       * of — and in c297c5ea every content_writer re-dispatch paid 9-22 s of cold prefill after
       * ~5x runs. One finished head-only request (the head, a one-character user turn, max_tokens
       * 1) made the next two new conversations warm in 3 of 3 for ~0.8 s of prompt. When true, an
       * in-process run on a prompt-caching OpenAI-compatible provider whose last loop call was
       * more than 4x its head sends that request as it ends, and a new dispatch of the same agent
       * with the same head in the same conversation waits for it (until it has been out 8 s)
       * before its first call: a prewarm still in flight when the real call starts costs +5.1 s
       * (probe E6). For the same reason a run sends none while such a dispatch is on its way to
       * its first call. It does not help parallel dispatches (one prewarm served 0 of 3
       * concurrent ones in E8).
       * Default off: each re-warm is up to ~3.6 s of wall on the model server's queue. Check with
       * latency-probe E8. See agent/sub-agent-head-rewarm.ts.
       */
      subAgentHeadRewarm: z.boolean().default(false),
      /**
       * Max chars of a single delegated agent's result that the orchestrator
       * relays verbatim. Long deliverables (guides, reports) above this are
       * truncated before the relay, cutting the user's answer off mid-way. The
       * 10k default fits small context windows; raise it for models with a
       * larger context so full deliverables come through (it is added to the
       * relay prompt, so keep it within the model's context budget).
       */
      maxDelegatedResultChars: z.number().int().min(2_000).max(200_000).default(10_000),
      /**
       * Soft routing enforcement. The orchestrator injects per-turn enforcement
       * system messages (maintenance / workflow-catalog / search-no-match) as
       * hard imperative gates ("You MUST … this turn", removing tools from the
       * set). The trust-the-LLM direction is soft hints, not hard gates — but
       * softening changes tuned routing behavior, so it is gated here and
       * requires live-model eval before flipping. When true, the *routing-class*
       * enforcement prompts are reframed as strong recommendations and the hard
       * search_agents tool-removal gate is relaxed to a hint. Anti-hallucination
       * enforcement (source-sensitive research) and correctness enforcement
       * (unresolved clarification) stay hard regardless. Default false (current
       * eval-validated behavior).
       */
      softRoutingEnforcement: z.boolean().default(false),
      /**
       * Sub-agent loop brake. Two deterministic rules, no model call:
       *  - the 4th identical call since the last successful write (after one execution and
       *    two cached replays), while the earlier answer is still verbatim in the
       *    conversation, is refused instead of replayed; an iteration of refusals is a blocked one, so the
       *    existing two-in-a-row stop ends the run with its synthesis (progress-verifier.ts
       *    classifyCallReplay); a web tool's call that names its page by address and a read of a
       *    mailbox, a calendar or an address book or a command on a linked computer, which no cache
       *    answers, are refused the same way when the same text came back every time and nothing new
       *    came back since the last one
       *    (callNamesAnAddress, live-service-reads.ts);
       *  - the progress supervisor counts NEW results rather than successful calls (a web page by
       *    its text, not the browser's log lines), and a
       *    stall of STALL_LIMIT windows that each issued 5+ calls is wound down as "looping"
       *    even when the run has written files (BUSY_WINDOW_MIN_ATTEMPTED_CALLS).
       * Motivated by run c297c5ea: four content_writer runs re-issued the same greps for
       * 587-1,215 s each, three of them to the 199-iteration limit, while the cached-result note
       * went out 545 times. `pnpm loops:replay` replays both rules over any audit log. Default ON
       * as a bug-class fix; false restores the pre-brake behaviour of both rules exactly (cached
       * replays forever, successful calls as progress, no busy arm). See agent/sub-agent.ts.
       */
      loopBrake: z.boolean().default(true),
    }).prefault({}),
    /**
     * Soft per-task budgets enforced AFTER a delegated sub-agent finishes.
     * They are observability signals, not mid-flight kills (turnTimeoutMs handles
     * hard cutoffs). When a delegation exceeds any limit, the attempt and task are
     * tagged with budgetExceeded + a list of which limits tripped, and a budget
     * audit event fires. The sub-agent's output is still returned — orchestrators
     * can decide whether to spend more on a retry or stop here.
     *
     * Set any field to 0 to disable that specific check.
     */
    budgets: z.object({
      /** Cap on total tokens (prompt + completion) attributed to a single delegation attempt. */
      maxTokensPerTask: z.number().int().min(0).default(0),
      /** Cap on tool-call count for a single delegation attempt. */
      maxToolCallsPerTask: z.number().int().min(0).default(0),
      /** Cap on wall-clock duration for a single delegation attempt (ms). */
      maxDurationMsPerTask: z.number().int().min(0).default(0),
    }).prefault({}),
  }).prefault({}),
  subAgents: SubAgentsSchema.default({}),
  scenes: ScenesSchema.default({}),
  jobs: JobsSchema.default({}),
  channels: ChannelsSchema.prefault({}),
  gateway: GatewaySchema.prefault({}),
  guardrails: GuardrailsSchema.prefault({}),
  multimodal: MultimodalSchema.prefault({}),
  retrieval: RetrievalSchema.prefault({}),
  /** The Laya decision layer: fast local answers to the swarm's yes/no and pick-one questions. */
  decisions: DecisionsSchema.prefault({}),
  render: RenderSchema,
  mcp: McpConfigSchema.prefault({}),
  /** The browser the swarm drives: one shared context, or one per person (config/schemas/browser.ts). */
  browser: BrowserSchema,
  sites: SitesSchema.default({}),
  webhooks: WebhooksSchema.default({}),
  approvalChannels: ApprovalChannelsSchema.default({}),
  approvals: ApprovalsSchema.prefault({}),
  infrastructure: InfrastructureSchema.prefault({}),
  monitoring: MonitoringSchema.prefault({}),
  sourceForge: SourceForgeSchema.prefault({}),
  pentest: PentestSchema.prefault({}),
  mail: MailServiceSchema.prefault({}),
  toolDevelopment: ToolDevelopmentSchema.prefault({}),
  selfImprovement: SelfImprovementSchema.prefault({}),
  skillLibrary: SkillLibrarySchema.prefault({}),
  /** Enforcement hooks by id (tools/enforcement-hooks.ts); workspace/hooks/*.jsonc. */
  enforcementHooks: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), EnforcementHookSchema).default({}),
  memory: MemoryConfigSchema.prefault({}),
  toolPipeline: ToolPipelineSchema.prefault({}),
  dataFeeds: DataFeedsSchema.prefault({}),
  /** Computer use configuration — validated separately by Joi, passed through by Zod. */
  computerUse: z.record(z.string(), z.unknown()).default({}),
  auth: AuthSchema.prefault({}),
  storage: StorageSchema.prefault({}),
  cost: CostSchema.prefault({}),
  tracing: TracingSchema.prefault({}),
  federation: FederationSchema.prefault({}),
  a2a: A2ASchema.prefault({}),
  /**
   * Plugin SDK — third-party tool packages loaded from a directory at
   * startup.  When `enabled` is false the loader is skipped entirely.
   * When the directory is unset the loader falls back to
   * `~/.starlingai/plugins`.  Plugin tools register under
   * `plugin__<plugin-name>__<tool-name>` at Tier 2 (sandboxed, per-call
   * approval) — plugins cannot grant themselves higher tiers.
   */
  plugins: z.object({
    enabled: z.boolean().default(false),
    dir: z.string().optional(),
    /** SEC-105 (ADR-007 "trust before load"): when true, a plugin only loads if
     *  its CONTENT DIGEST matches a trust receipt below — any byte change
     *  returns the plugin to untrusted and it is refused at load, before any
     *  plugin code runs. The refusal log prints the computed digest so an
     *  operator who reviewed the change can re-trust it deliberately. */
    requireTrust: z.boolean().default(true),
    /** Operator-approved plugin trust receipts: plugin id (its directory/file
     *  basename) → sha256 tree digest. */
    trust: z.array(z.object({
      name: z.string().min(1),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
    })).default([]),
    /** SEC-105 (ADR-007): where trusted plugin code executes. "in_process"
     *  (default, legacy) imports into the gateway; "worker" spawns each plugin
     *  into its own child process with a MINIMAL env (no gateway secrets, only
     *  manifest-declared vars), per-call timeouts, and crash containment — a
     *  dead plugin degrades, the gateway never goes down with it. */
    isolation: z.enum(["in_process", "worker"]).default("in_process"),
  }).prefault({}),
  /**
   * Built-in tool surface control.  Forks disable whole capability families
   * here instead of deleting upstream tool files (deletions are the worst
   * rebase-conflict source — see docs/fork-boilerplate-plan.md WS2).
   * Group names live in tools/groups.ts; unknown names are ignored with a
   * warning so configs stay portable across versions.
   */
  tools: z.object({
    /** Built-in group names to skip at registration (e.g. "pentest", "infrastructure"). */
    disabledGroups: z.array(z.string()).default([]),
    /** Individual tool names to skip at registration. */
    disabledTools: z.array(z.string()).default([]),
  }).prefault({}),
  /**
   * Per-extension config slices for first-party core extensions
   * (src/extensions/<name>/), keyed by extension name. Passed through opaquely
   * here; each extension validates its own slice with the `configSchema` from
   * its manifest at boot.
   */
  extensions: z.record(z.string(), z.unknown()).default({}),
  workspacePath: z.string().default("/workspace"),
  orchestration: OrchestrationSchema.prefault({}),
  effort: EffortSchema.prefault({}),
  receptionist: ReceptionistSchema.prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;
export type ModelConfig = z.infer<typeof ModelConfigSchema>;
export type GatewayConfig = z.infer<typeof GatewaySchema>;
// MultimodalFileConfig / MultimodalSpeechToTextConfig / MultimodalTextToSpeechConfig
// re-exported from ./schemas/multimodal.js; RetrievalSearchConfig from
// ./schemas/retrieval.js (both above).
export type InfrastructureAutomationProfile = z.infer<typeof InfrastructureAutomationProfileSchema>;
export type MailServiceConfig = z.infer<typeof MailServiceSchema>;
