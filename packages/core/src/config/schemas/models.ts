import { z } from "zod";

// ─── Model profiles ───────────────────────────────────────────────────────────
// HOW to talk to a model, kept apart from WHICH model an agent uses. ModelConfig says which model
// and what the agent wants from it in abstract terms (enableThinking, reasoningEffort); a profile
// says what that means on the wire for one model: which field switches thinking, which level
// names the chat template accepts, what sampling its card recommends, whether it has a system
// role. Built-in profiles (providers/model-profiles.ts BUILTIN_MODEL_PROFILES) reproduce what the
// provider used to decide from the id alone; `models.profiles` edits them or adds new ones.
//
// Every matching profile applies, in a fixed order: the built-ins first, in their own order, then
// the configured ones in the order they are written. A later profile wins field by field. A
// `null` removes what an earlier profile set ("send nothing", "no recommendation"). A profile that
// names `thinking.mechanism` replaces the whole thinking block instead of editing it, so a
// mechanism never inherits another mechanism's fields. See docs/model-profiles.md.

/** The tool-call syntaxes a forced call can be started in (ModelConfig.toolCallPrefill). */
export const ToolCallPrefillSyntaxSchema = z.enum(["qwen-xml"]);
export type ToolCallPrefillSyntax = z.infer<typeof ToolCallPrefillSyntaxSchema>;

/** The abstract levels a config asks for (ModelConfig.reasoningEffort). */
export const REASONING_LEVELS = ["none", "low", "medium", "high", "xhigh"] as const;
export const ReasoningLevelSchema = z.enum(REASONING_LEVELS);

/** A value the server accepts for `reasoning_effort`; null = send nothing (the model's default). */
const WireLevelSchema = z.string().trim().min(1).max(32).nullable();

export const ModelThinkingProfileSchema = z.object({
  /**
   * How thinking is controlled on this model:
   *  - "none": no control is sent; the model or server default applies.
   *  - "toggle": an on/off flag in `chat_template_kwargs` (toggleKey). Graded levels are never
   *    sent; a deliberate level (vetoLevels) keeps an off-switch from going out.
   *  - "effort": `reasoning_effort` with a graded value (levels), optionally also as a system line.
   * Naming a mechanism replaces the whole thinking block of an earlier profile.
   */
  mechanism: z.enum(["none", "toggle", "effort"]).optional(),
  /** toggle: the `chat_template_kwargs` key, e.g. "enable_thinking" (Qwen, GLM, Gemma 4) or "thinking" (DeepSeek). */
  toggleKey: z.string().trim().min(1).max(64).nullable().optional(),
  /** toggle: send the flag as `false` when thinking is off. false where the template breaks on it. */
  sendOff: z.boolean().nullable().optional(),
  /** toggle: the `reasoning_effort` sent alongside the off-switch, e.g. "none". */
  offEffort: WireLevelSchema.optional(),
  /**
   * toggle and effort: abstract levels that veto an `enableThinking: false` (the agent asked for
   * deliberation). On effort, a pinned level outside them gives way to the off-switch (toggleOff);
   * left unset there, a pinned level always wins.
   */
  vetoLevels: z.array(ReasoningLevelSchema).max(5).nullable().optional(),
  /** effort: what each abstract level puts on the wire. A level left out (or null) sends nothing. */
  levels: z.object({
    none: WireLevelSchema.optional(),
    low: WireLevelSchema.optional(),
    medium: WireLevelSchema.optional(),
    high: WireLevelSchema.optional(),
    xhigh: WireLevelSchema.optional(),
  }).nullable().optional(),
  /** effort: the level `enableThinking: true` stands for when no level is pinned. null = send nothing. */
  toggleOn: ReasoningLevelSchema.nullable().optional(),
  /** effort: the level `enableThinking: false` stands for when no level is pinned. null = send nothing. */
  toggleOff: ReasoningLevelSchema.nullable().optional(),
  /** effort: also prepend this system line, `{effort}` replaced by the wire value (gpt-oss: "Reasoning: {effort}"). */
  systemLine: z.string().trim().min(1).max(200).nullable().optional(),
});
export type ModelThinkingProfile = z.infer<typeof ModelThinkingProfileSchema>;

export const ModelSamplingModeSchema = z.object({
  temperature: z.number().min(0).max(2).nullable().optional(),
  topP: z.number().min(0).max(1).nullable().optional(),
  topK: z.number().int().min(1).max(200).nullable().optional(),
  minP: z.number().min(0).max(1).nullable().optional(),
  presencePenalty: z.number().min(-2).max(2).nullable().optional(),
});
export type ModelSamplingMode = z.infer<typeof ModelSamplingModeSchema>;

export const ModelProfileSchema = z.object({
  description: z.string().max(500).optional(),
  /**
   * Which models this profile applies to. Each entry is an exact id, a glob (`*` and `?`), or a
   * regular expression written `/…/flags`. Ids and globs ignore case, and a leading `provider/`
   * is optional on either side ("lmstudio/qwen4-35b-a3b" and "qwen4-35b-a3b" are the same model).
   * A regular expression is tested against the id as the server receives it. A configured profile
   * named like a built-in keeps the built-in's match unless it gives its own.
   */
  match: z.array(z.string().trim().min(1).max(200).refine(isValidPattern, "not a valid /regex/flags pattern")).max(50).optional(),
  /** Start from another profile's fields (a built-in or a configured one); its match is not inherited. */
  extends: z.string().trim().min(1).max(64).optional(),
  thinking: ModelThinkingProfileSchema.nullable().optional(),
  /**
   * The model card's sampling per mode. On a thinking call the recommended temperature wins over
   * an agent's temperature pin (low temperatures loop with thinking on); on a non-thinking call the
   * pin wins. An agent that pins topP has chosen its whole sampling and none of this applies.
   */
  sampling: z.object({
    thinking: ModelSamplingModeSchema.nullable().optional(),
    nonThinking: ModelSamplingModeSchema.nullable().optional(),
  }).nullable().optional(),
  messages: z.object({
    /** "head": one leading system message (default). "in-first-user": the model has no system
     *  role, so the instructions go into the first user message (Gemma). */
    systemMessages: z.enum(["head", "in-first-user"]).nullable().optional(),
  }).nullable().optional(),
  /** Extra `chat_template_kwargs` sent on every chat call. The thinking toggle is laid over them. */
  chatTemplateKwargs: z.record(z.string().min(1).max(64), z.unknown()).nullable().optional(),
  toolCalls: z.object({
    /** Start forced tool calls in this syntax when the model config names none for this id
     *  (ModelConfig.toolCallPrefill wins). Only for a server whose tool-call grammar takes it. */
    prefill: ToolCallPrefillSyntaxSchema.nullable().optional(),
  }).nullable().optional(),
  /** A model-fit block added to sub-agent prompts on this model. */
  promptGuidance: z.enum(["compact-specialist"]).nullable().optional(),
  vision: z.object({
    /** Send the thinking off-switch on image-analysis calls (a thinking model can spend the whole
     *  budget reasoning and return no description). */
    disableThinking: z.boolean().nullable().optional(),
  }).nullable().optional(),
  embedding: z.object({
    /** Instruction put before a retrieval QUERY ("Instruct: …\nQuery: …"); documents stay bare. */
    queryInstruction: z.string().trim().min(1).max(500).nullable().optional(),
  }).nullable().optional(),
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/** Profile names: the keys of `models.profiles`, also what `extends` refers to. */
export const MODEL_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const ModelsSchema = z.object({
  /** Model profiles by name. A name that is also a built-in's edits that built-in. */
  profiles: z.record(z.string().regex(MODEL_PROFILE_NAME_RE), ModelProfileSchema).default({}),
  /**
   * Notice a different model or chat template served under a configured id: every ten minutes
   * the gateway reads each LOADED llama.cpp instance's props (never one that is not loaded) and
   * warns when its model file or template changed, because the id's profile may no longer fit.
   * Kept in `<workspace>/.starlingai/model-fingerprints.json`. Off: nothing is read or written.
   */
  watchFingerprints: z.boolean().default(true),
});
export type ModelsConfig = z.infer<typeof ModelsSchema>;

/** A `/…/flags` entry must compile; anything else is an id or a glob and always valid. */
function isValidPattern(pattern: string): boolean {
  const regex = parseRegexPattern(pattern);
  if (regex === undefined) return true;
  return regex !== null;
}

/**
 * The RegExp a `/…/flags` entry stands for: undefined when the entry is not written as one,
 * null when it is but does not compile.
 */
export function parseRegexPattern(pattern: string): RegExp | null | undefined {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (!m) return undefined;
  try {
    return new RegExp(m[1]!, m[2]);
  } catch {
    return null;
  }
}
