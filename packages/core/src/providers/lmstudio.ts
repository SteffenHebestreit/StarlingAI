import OpenAI from "openai";
import { setEmbeddingConcurrency, withEmbeddingSlot } from "./embedding-gate.js";
import { getConfig } from "../config/loader.js";
import { logAudit } from "../audit/logger.js";
import { currentCallAttribution } from "../runtime/request-context.js";
import { recordTurnModelCall } from "../agent/turn-metrics.js";
import { Agent as UndiciAgent } from "undici";
import { ModelEndpointRedirectError } from "./endpoint-policy.js";
import type { ChatCompletion, ChatCompletionChunk, ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { Stream } from "openai/streaming";
import { childLogger } from "../logger.js";
import type { ModelConfig, ModelSamplingMode, ModelThinkingProfile, ToolCallPrefillSyntax } from "../config/schema.js";
import { resolveModelProfile } from "./model-profiles.js";
import { resolveStreamTotalCapMs } from "./stream-budget.js";
import { AFFINITY_HEADER, conversationAffinityKey, wireHeadSignature, type PromptHeadSignature } from "./prompt-head.js";
import { beginProviderCall, recordProviderToken, endProviderCall } from "../observability/provider-activity-monitor.js";
// The failover chain's redaction of key-shaped strings in an error's text, for the warnings here
// that quote what a server answered a prefilled call. One-way at runtime: failover.ts imports
// only types from this module, which are erased.
import { errorText } from "./failover.js";
// The burn threshold is the supervisor's, IMPORTED rather than restated. Copying the
// literal here is how the two would drift, and the whole point of this guard is that it
// fires on exactly the shape agent/progress-verifier.ts already classifies as "burning".
// The dependency is one-way at runtime: progress-verifier's only import from this module
// is `import type`, which is erased.
import {
  MIN_SUBSTANTIVE_OUTPUT_CHARS,
  REASONING_ABSOLUTE_CEILING_CHARS,
  REASONING_LOOP_WINDOW_CHARS,
  REASONING_SAMPLE_INTERVAL_CHARS,
  REASONING_DRIFT_SUSTAINED_SAMPLES,
  detectReasoningLoop,
  detectReasoningDrift,
  deriveTaskAnchors,
} from "../agent/progress-verifier.js";

const log = childLogger("provider:openai-compatible");
const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;
/**
 * Ceiling on the per-request budget, which streamOnce() uses as the SILENCE budget:
 * the inactivity timer resets on every chunk, so this bounds how long the provider
 * may go quiet, not how long a generation may take.
 *
 * Raised from 300_000. A graded-thinking model with a large prompt legitimately
 * emits nothing for minutes inside one reasoning block — an observed content_writer
 * run on qwen3.8-27b with a 28k-token prompt sat silent for ~5 minutes mid-think and
 * was killed, after 4 useful iterations, with only 95 completion tokens banked. The
 * model was working; the ceiling was not. 15 minutes of TOTAL silence is still a
 * decisive hung-provider signal while leaving a long reasoning block room to finish.
 */
const MAX_PROVIDER_TIMEOUT_MS = 900_000;

// The total-stream budget lives in its own leaf module (see providers/stream-budget.ts)
// so the sub-agent's pure per-agent resolver can share the constants without importing
// this file's provider chain. Re-exported here because every existing importer reads
// MAX_STREAM_TOTAL_MS from this module.
export {
  BUILDER_MAX_STREAM_TOTAL_MS,
  MAX_STREAM_TOTAL_CEILING_MS,
  MAX_STREAM_TOTAL_MS,
  resolveStreamTotalCapMs,
} from "./stream-budget.js";

/**
 * Transport dispatcher with undici's body timeout DISABLED.
 *
 * This module already owns stall policy: armInactivity() in streamOnce() aborts when
 * no chunk arrives within requestTimeoutMs and re-arms on every chunk. Node's global
 * fetch is undici, and undici applies its own bodyTimeout (default 300s) underneath —
 * a second, invisible authority with a shorter fuse. It won: a stream that our guard
 * was still patiently waiting on died with "BodyTimeoutError: terminated", surfacing
 * as a sub-agent failure that looked like a model problem and was not.
 *
 * headersTimeout stays bounded — a server that never sends headers at all is a real
 * connection failure and should not wait on the silence budget. It is bounded at 10
 * minutes, not 2: on a single-GPU local endpoint the response headers arrive only once
 * the server has accepted and begun the request, so a queued call behind another agent's
 * generation, or a cold model load, legitimately sees nothing for minutes. At 120 s that
 * is a "connection failure" that was neither — the same mistake the sibling bodyTimeout
 * was zeroed for, one field over.
 */
const providerDispatcher = new UndiciAgent({
  bodyTimeout: 0,
  headersTimeout: 600_000,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
});

/**
 * Thrown when a single LLM call exceeds its own wall-clock hard timeout (a hung
 * or pathologically slow provider), as opposed to a transient network error or
 * external cancellation. It is NON-RETRYABLE: retrying a hung provider just
 * multiplies the wall-clock hang by the retry count (we observed a single
 * sub-agent delegation hang ~20 min = 4 × a 5-min hard timeout because the
 * retry loop treated the timeout abort as a transient error). Callers must
 * surface it immediately so the orchestrator can fall back or synthesize.
 */
export class ProviderHardTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`LLM call exceeded hard timeout of ${timeoutMs}ms`);
    this.name = "ProviderHardTimeoutError";
  }
}

/**
 * Abort reason raised by a caller's own WALL-CLOCK DEADLINE.
 *
 * It is NOT an operator cancel. The run hit its own budget, so whatever the model
 * already produced is still wanted: the provider salvages the partial, the caller
 * relays its evidence. An operator cancel arrives with no such reason and must still
 * discard. That distinction is the whole reason this is a typed reason rather than a
 * bare abort — completeViaStream's salvage keys off `signal.aborted` alone today and
 * would throw away a deadline-truncated partial.
 */
export class DeadlineAbort extends Error {
  readonly isDeadlineAbort = true as const;
  constructor(public readonly deadlineMs: number) {
    super(`Wall-clock deadline of ${deadlineMs}ms reached while a completion was in flight`);
    this.name = "DeadlineAbort";
  }
}

export function isDeadlineAbort(reason: unknown): boolean {
  return typeof reason === "object"
    && reason !== null
    && (reason as { isDeadlineAbort?: unknown }).isDeadlineAbort === true;
}

/**
 * Abort raised by the provider itself when the generation IN FLIGHT is burning:
 * reasoning past the supervisor's budget with no tool call and no answer text.
 *
 * Same contract as DeadlineAbort — the run produced something we still want, so the
 * partial is salvaged rather than thrown away — and deliberately NOT an operator
 * cancel, which must still propagate.
 *
 * It exists because the supervisor could not see this shape at all. It samples
 * BETWEEN iterations and on a timer that reads counters only a RETURNED call updates,
 * so a run parked inside one 20-minute completeViaStream call is invisible to it:
 * measured run 2026-08-17 19:12→19:33, backend_coder, one single stream, 59,418
 * reasoning characters, zero tool calls, zero iterations, and the detector built for
 * exactly that shape never fired once. reasoningChars was only knowable after the
 * stream ended, which is after the 20 minutes had already been spent.
 *
 * The message contains "aborted", which isRetryableStreamError treats as terminal —
 * a burning generation must not be re-issued.
 */
export class ReasoningBurnAbort extends Error {
  readonly isReasoningBurnAbort = true as const;
  constructor(public readonly reasoningChars: number, public readonly contentChars: number) {
    super(
      `LLM stream aborted mid-generation: ${reasoningChars} reasoning characters with no tool call and `
      + `${contentChars} characters of answer text (ceiling ${REASONING_ABSOLUTE_CEILING_CHARS}) `
      + "— the model is thinking, not working",
    );
    this.name = "ReasoningBurnAbort";
  }
}

export function isReasoningBurnAbort(reason: unknown): boolean {
  return typeof reason === "object"
    && reason !== null
    && (reason as { isReasoningBurnAbort?: unknown }).isReasoningBurnAbort === true;
}

/**
 * Live view of what an in-flight stream has produced so far.
 *
 * ONE object per stream, mutated in place and handed to the observer on every chunk —
 * read it, never retain it. Counters only, and that is a requirement rather than a
 * simplification: the observer runs per chunk on the hot path, so it must not copy the
 * reasoning text, allocate, or log.
 */
export interface StreamProgress {
  /** Reasoning characters yielded so far (dedicated deltas AND inline <think> spans). */
  reasoningChars: number;
  /** Answer-text characters yielded so far. Tool-call arguments are NOT counted here —
   *  `toolCallStarted` already says the run reached the productive phase. */
  contentChars: number;
  /** Has the model begun emitting a tool call? The single strongest "this run is
   *  working" signal, and the reason the healthy reference run is untouchable. */
  toolCallStarted: boolean;
  /**
   * Has a CONTENT sample found the reasoning going in circles?
   *
   * The one non-counter field, and the reason the doc above says "counters only" rather
   * than "counters only, no exceptions": deciding on length alone cannot tell a model
   * working hard from a model stuck, so the stream keeps a bounded tail of reasoning
   * (REASONING_LOOP_WINDOW_CHARS, never more) and samples it every
   * REASONING_SAMPLE_INTERVAL_CHARS. Latched: once circling, re-checking cannot unstick it.
   */
  reasoningLoopDetected: boolean;
  /**
   * Highest repeat ratio any content sample has seen (0 = all novel, 1 = pure re-tread).
   *
   * Recorded so the threshold can eventually be FITTED rather than guessed. It is the one
   * constant in progress-verifier.ts with no measured basis, because the audit deliberately
   * keeps reasoning text out of the log — so the number, not the text, is what gets
   * persisted: enough to build a distribution of healthy vs stuck runs, nothing that
   * reconstructs what the model was thinking.
   */
  reasoningRepeatRatio: number;
  /** Has the run sustainedly stopped reasoning about the task? (see detectReasoningDrift) */
  reasoningDriftDetected: boolean;
  /** Lowest task-anchor coverage any sample has seen. Logged for later fitting. */
  reasoningAnchorCoverage: number;
}

/** Options both completion paths accept — toolChoice, the per-call thinking controls and
 *  the per-call maxTokens ceiling are honoured by complete() AND stream() in both providers.
 *  Separate from the streaming-only bag below so callers of completeViaStream cannot
 *  accidentally set transport-level switches. */
export interface CompletionCallOptions {
  /** Per-chunk observation of the in-flight generation (see StreamProgress). */
  onProgress?: (progress: Readonly<StreamProgress>) => void;
  /**
   * Does this run hold an operator's unbounded grant? A CALLBACK, not a boolean,
   * because the grant can land WHILE the stream is running (the dock is answered
   * mid-generation) and is consulted only at the moment the burn condition trips —
   * never per chunk.
   */
  isUnbounded?: () => boolean;
  /**
   * Thinking controls for THIS call only, merged over the instance's ModelConfig.
   *
   * Until now the only knobs were per provider instance, so nothing could turn thinking
   * off for one call on an agent whose config has it on. Measured on the live cluster
   * 2026-09-13: a forced tool call (tool_choice "required") issued with the orchestrator's
   * thinking ON reasoned for 8,000 tokens, hit finish_reason "length" with ZERO tool calls,
   * and cost 150 s of a 208 s turn. A key the caller leaves undefined means "no opinion",
   * not "unset the instance value".
   */
  controls?: { enableThinking?: boolean; reasoningEffort?: ReasoningEffort };
  /** Per-call output ceiling: max_tokens becomes min(the derived budget, this). The same
   *  8,000-token burn above ran to the whole derived budget because nothing could cap ONE call. */
  maxTokens?: number;
  /** tool_choice for THIS call. Lives here, not in the streaming bag: both providers now
   *  read it on the non-streaming path too, and the forced-tool-call callers reach the
   *  model through completeViaStream, which is typed on this interface. */
  toolChoice?: "auto" | "required" | "none";
  /**
   * Start THIS forced call inside its tool call (ModelConfig.toolCallPrefill).
   *
   * Sent only when the call is forced (`toolChoice: "required"`), the model config names the
   * tool-call syntax, and this endpoint has not refused a prefill before. Then a trailing
   * assistant message carrying the opener (`<tool_call>\n<function=` for "qwen-xml") goes after
   * the normalised messages, and the server continues it inside its tool-call grammar. `tool`
   * names the function as well (`<tool_call>\n<function=NAME>\n`), but only when that tool is in
   * this request's tools: a name the grammar does not offer fails the request, so any other name
   * leaves the opener bare and the model picks among the tools sent.
   *
   * On the deployed llama.cpp (b11015), "required" only keeps the turn from ending until a call
   * is complete, so a model that wants to answer itself writes prose until max_tokens. Prefilled,
   * the call came 24 times in 24 against 10 in 24 on the same prompt (2026-10-08). The Anthropic
   * provider ignores it: its tool_choice is enforced natively.
   */
  prefillToolCall?: { tool?: string };
  /**
   * Constrain the response to a JSON Schema for THIS call (OpenAI-compatible
   * `response_format`; llama.cpp implements it natively as a grammar).
   *
   * A classifier whose contract is "reply with JSON only" is otherwise enforced by prose
   * in the prompt, and on this backend a forced call that returns prose is a FAILED call,
   * not something to continue. Grammar-constraining the shape removes the failure mode
   * rather than detecting it. Ignored by providers that do not support it, so a caller
   * must still parse defensively.
   */
  responseFormat?: { name: string; schema: Record<string, unknown>; strict?: boolean };
  /**
   * Ask for the log-probability of each generated token (OpenAI-compatible `logprobs`), and
   * with `topLogprobs` the most likely alternatives at each position (`top_logprobs`). The
   * response then carries them as `logprobs`; unasked, the body and the response are exactly
   * as before. For a decision read off the model's own distribution over option letters
   * (decisions/logit-readout.ts): measured 2026-09-26 on the production llama-server, a
   * one-token call with thinking off answers `A` with the top list [A -0.185, B -2.487,
   * " A" -2.589, " B" -4.542, …]. complete() only — the streaming path does not request them.
   * Ignored by providers that do not support it, so a caller must treat a missing list as
   * "no readout", never as an answer.
   */
  logprobs?: boolean;
  topLogprobs?: number;
  /**
   * A GBNF grammar the reply must follow, for THIS call: llama.cpp's own `grammar` field, which
   * llama-server applies while sampling (llama-swap passes the body through). For a reply whose
   * every line has a fixed place — the intent readout (decisions/intent-readout.ts) reads one option
   * letter per line off `logprobs` and needs each letter at a known slot. Measured on the
   * production llama-server 2026-09-28: `root ::= "mode: " [A-F] "\ndecision: " [A-E] …` came back
   * exactly in that shape, one logprobs entry per generated token, 0.86-1.16 s with the system
   * prefix cached.
   *
   * Only in the body when set, so an unasked call's body is byte-for-byte what it was. A llama.cpp
   * extension: the Anthropic provider ignores it, and an OpenAI-compatible server that does not
   * know it may ignore it (the reply is then unconstrained) or refuse the request (OpenAI's own
   * API answers 400), so a caller sends it to a llama.cpp endpoint and treats a failed call as a
   * miss. llama-server refuses a grammar beside `response_format`'s schema, so when both are set
   * the grammar is sent and the schema is not; it also refuses a custom grammar beside tools.
   */
  grammar?: string;
  /**
   * The sampling temperature for THIS call, in place of the model config's pin. Honoured exactly as
   * that pin is (resolveSamplingForCall): on a thinking-off call it is what goes on the wire; on a
   * Qwen thinking-on call it is refused, as the pin is, because Qwen's cards document repetition
   * loops at low temperature with thinking on — unless the config pins topP, which leaves every
   * pin untouched, this one too. It wins over the config's own pin. For a multi-slot readout: each letter's top list is the
   * raw distribution whatever the temperature (logit-readout.ts), but every LATER slot is
   * conditioned on the letter actually SAMPLED at the earlier ones, so a sampled runner-up at one
   * slot changes what the next is read on. At 0 the path is the argmax at every slot. The
   * Anthropic provider ignores it.
   */
  temperature?: number;
  /**
   * The repeat penalty for THIS call, in place of the model config's (workspace/agents/00-platform.jsonc pins 1.05).
   * A multi-slot readout needs 1 (off): the penalty lowers a letter that already appears in the prompt's option
   * list or at an earlier slot, so the letter WRITTEN at a slot is not the argmax its top list reports, and every
   * later slot is read after it. intent:bench of 2026-09-28 counted 75 such slots at temperature 0. The Anthropic
   * provider ignores it.
   */
  repeatPenalty?: number;
}

export interface StreamCallOptions extends CompletionCallOptions {
  /**
   * Arm the mid-stream burn abort. Off by default and set by completeViaStream alone:
   * that is the path with the partial-result salvage, so an abort there costs nothing
   * that was already produced. A raw stream() consumer is handed the OBSERVATION either
   * way and decides for itself.
   */
  guardReasoningBurn?: boolean;
}

/**
 * The burn shape, mid-stream: thinking with nothing behind it.
 *
 * Same three facts agent/progress-verifier.ts's cold arm reads, and the same two
 * constants, so the two cannot disagree about what "burning" means. The healthy
 * reference run is safe on TWO independent counts: its opening think peaked at 23,876
 * characters (0.53x the budget), and it then started a tool call.
 */
export function isReasoningBurn(progress: Readonly<StreamProgress>): boolean {
  if (progress.toolCallStarted) return false;
  if (progress.contentChars >= MIN_SUBSTANTIVE_OUTPUT_CHARS) return false;
  // Content first. Length is the backstop, and it now sits far enough away that reaching it
  // is itself the finding rather than the policy (see REASONING_ABSOLUTE_CEILING_CHARS).
  // A LOOP ABORTS; DRIFT DOES NOT. Re-tread text is worthless by definition, so cutting a
  // loop mid-stream throws away nothing. Drift is the opposite risk: run d5747607 aborted a
  // model 50,045 novel characters into drafting the CSS/JS that would fill its markers, and
  // ~15 minutes of composition died with it. Absence of the task's PROSE vocabulary is not
  // evidence the model is lost when what it is producing is code.
  //
  // So drift stays an OBSERVATION — recorded on the progress object, logged per iteration,
  // and available to the between-iteration supervisor, which acts at a boundary where no
  // in-flight work can be destroyed. The stall rule already stops a run that drifts and
  // then produces nothing; it did exactly that on the measured run, independently.
  return progress.reasoningLoopDetected
    || progress.reasoningChars >= REASONING_ABSOLUTE_CEILING_CHARS;
}

interface LMStudioProviderOptions {
  timeoutMs?: number;
  maxRetries?: number;
  /** First wait before a stream's connection-drop retry (streamRetryDelayMs); tests pass 0. */
  streamRetryBaseDelayMs?: number;
}

export interface OpenAICompatibleProviderRuntimeSnapshot {
  baseUrl: string;
  healthy: boolean;
  loadedModel?: string;
  lastError?: string;
  requestTimeoutMs: number;
  configuredMaxRetries: number;
  requestCount: number;
  successCount: number;
  failureCount: number;
  lastLatencyMs?: number;
  averageLatencyMs?: number;
  lastUsedAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastHealthCheckAt?: string;
  lastHealthCheckLatencyMs?: number;
}

/** Floor on the SILENCE budget, applied to every endpoint. Raised above 300_000 because a
 *  graded-thinking model legitimately emits nothing for ~5 minutes inside one reasoning
 *  block. It replaces the old `20_000 + maxTokens * 25` floor, which produced ~430s for the
 *  (now deleted) 16384-token pins and collapses to the bare configured 30s once maxTokens is
 *  absent — which is why the floor cannot simply be dropped. */
const MIN_PROVIDER_SILENCE_MS = 600_000;

/**
 * The provider's per-chunk SILENCE budget — how long the remote may send nothing
 * at all before we call it hung.
 *
 * It is no longer derived from maxTokens. That coupling was wrong in both directions:
 * it assumed 40 tok/s (25 ms/token) against a measured ~15.3 tok/s, and it meant that
 * raising the output budget silently stretched stall detection from 2 minutes to 15.
 * Now that the completion budget is derived per request there is no constant to derive
 * from, and TOTAL runtime is bounded by the caller's deadline signal, not by this.
 *
 * The floor is NOT waived for a remote endpoint any more, and the note that used to sit
 * here is why. It read: "a self-hosted thinking model reached over a PUBLIC hostname is
 * classified remote and therefore gets its configured budget, not the 10-minute floor —
 * raise providers.<name>.timeoutMs for it, otherwise a legitimate multi-minute reasoning
 * block reads as a stall." That is a documented way to kill healthy work, defaulted ON,
 * fixable only by an operator who has already read this file. `locallyServed: false`
 * collapsed the floor to 0, so the bare configured 30 s became the silence budget and any
 * reasoning block longer than half a minute was a "stall".
 *
 * The remote case it was written for — a DEAD cloud endpoint should hand over to the
 * failover chain in seconds, not minutes — is a connection failure, and connection
 * failures are caught by the dispatcher's headersTimeout above, not by the per-chunk
 * silence budget. Silence AFTER headers is a model thinking, wherever it is hosted.
 */
export function computeOpenAICompatibleRequestTimeoutMs(
  _modelConfig: Partial<Pick<ModelConfig, "maxTokens">>,
  configuredTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
): number {
  return Math.min(MAX_PROVIDER_TIMEOUT_MS, Math.max(configuredTimeoutMs, MIN_PROVIDER_SILENCE_MS));
}

/**
 * Deliberately pessimistic chars-per-token ratio.
 *
 * There is no tokenizer in this repo (no tiktoken / js-tiktoken / llama-tokenizer
 * dependency), so this is a heuristic. 4.0 is the English-prose average; code, JSON,
 * tool schemas and non-English text run 2.5-3.5. Under-counting the PROMPT is the only
 * error that can push prompt+completion past the served window — and the server's
 * response to that is to truncate the FRONT of the prompt, i.e. the system message —
 * so the divisor must sit at the BOTTOM of that band, not the top. 3.4 was the top of
 * it and under-counted German (~2.8-3.0 on a Qwen tokenizer), which this deployment
 * routes routinely.
 *
 * Known residual: CJK runs ~1-1.5 chars/token and is still under-counted here. A
 * divisor low enough for CJK would over-count Latin prose by ~3x and shrink every
 * request's derived completion budget accordingly, so the honest statement is: this
 * covers Latin-script prose, code and JSON, and the OUTPUT_BUDGET_RESERVE_FRACTION
 * absorbs the remainder. A real tokenizer is the only complete fix.
 */
export const PROMPT_ESTIMATE_CHARS_PER_TOKEN = 3.0;
/** Per-message role/JSON framing the char count cannot see. */
export const PROMPT_ESTIMATE_MESSAGE_OVERHEAD_TOKENS = 8;
/** Slack left unusable by EITHER side, absorbing the heuristic's error. */
export const OUTPUT_BUDGET_RESERVE_FRACTION = 0.08;
export const OUTPUT_BUDGET_MIN_RESERVE_TOKENS = 512;
/** Below this a shrunken request is not worth issuing — let the server refuse honestly. */
export const OUTPUT_BUDGET_FLOOR_TOKENS = 1_024;
/** Fallback window when a config carries a non-numeric/absent contextWindow. Matches
 *  ModelConfigSchema's default so a bad value degrades to the documented behaviour
 *  instead of putting NaN on the wire. */
export const FALLBACK_CONTEXT_WINDOW_TOKENS = 32_768;
/**
 * Completion headroom the INPUT side must leave free.
 *
 * Both trimmers (agent/session.ts for the orchestrator, agent/sub-agent-history.ts for
 * sub-agents) exist to guarantee this much room is still available AFTER the provider
 * takes its own reserve — see computePromptTokenBudget.
 */
export const MIN_USABLE_OUTPUT_TOKENS = 8_192;

/** The context window to budget against: the configured number when it is usable, the
 *  schema default otherwise. `PATCH /api/agents/:name/model` used to copy `contextWindow`
 *  into the loaded config unvalidated, so a null/string/NaN could reach here; it now saves
 *  through the config schema like every other settings route. Kept as a backstop: a bad
 *  window was inert before the budget was derived from it, now it would serialise as
 *  `max_tokens: null`. */
function usableContextWindow(contextWindow: number): number {
  return Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow)
    : FALLBACK_CONTEXT_WINDOW_TOKENS;
}

/**
 * INPUT bound: the largest prompt — measured in PROMPT_ESTIMATE_CHARS_PER_TOKEN tokens,
 * the same unit computeOutputTokenBudget re-measures it in — that still leaves
 * MIN_USABLE_OUTPUT_TOKENS of completion budget after the provider's reserve.
 *
 * A flat `contextWindow * 0.75` could not make that promise: at contextWindow 32768 it
 * leaves 8192 tokens minus the 8% reserve = 5570, and at 8192 the naive
 * `contextWindow - MIN_USABLE_OUTPUT_TOKENS` goes to zero, which makes a trimmer clamp
 * to its minKeep on every single turn. So: take the tighter of 0.75 and the real
 * headroom bound, then never let it fall below half the window.
 */
export function computePromptTokenBudget(contextWindow: number): number {
  const cw = usableContextWindow(contextWindow);
  const providerReserve = Math.max(
    OUTPUT_BUDGET_MIN_RESERVE_TOKENS,
    Math.ceil(cw * OUTPUT_BUDGET_RESERVE_FRACTION),
  );
  const headroomBound = cw - providerReserve - MIN_USABLE_OUTPUT_TOKENS;
  return Math.max(Math.floor(cw * 0.5), Math.min(Math.floor(cw * 0.75), headroomBound));
}

/**
 * Estimate the tokens a request's INPUT will occupy.
 *
 * Unlike agent/session.ts:734 this counts what actually goes on the wire:
 * tool_call arguments (a write_file argument is the single largest thing in a
 * builder agent's history and is invisible to the session-side estimator, which
 * is fed the collapsed view) and the tool schemas.
 */
export function estimatePromptTokensForRequest(
  messages: readonly LLMMessage[],
  tools: readonly LLMToolDef[] = [],
): number {
  let chars = 0;
  for (const message of messages) {
    chars += typeof message.content === "string" ? message.content.length : 0;
    if (message.tool_call_id) chars += message.tool_call_id.length;
    for (const call of message.tool_calls ?? []) {
      chars += call.function.name.length + call.function.arguments.length;
    }
  }
  for (const tool of tools) {
    chars += tool.name.length
      + tool.description.length
      + JSON.stringify(tool.parameters ?? {}).length;
  }
  return Math.ceil(chars / PROMPT_ESTIMATE_CHARS_PER_TOKEN)
    + messages.length * PROMPT_ESTIMATE_MESSAGE_OVERHEAD_TOKENS;
}

/**
 * The completion budget for THIS request: everything the context window has left
 * after the prompt, minus a reserve.
 *
 * This replaces a configured constant. On this API max_tokens is a SHARED
 * reasoning+content budget, so a fixed number does not bound "the answer" — it
 * bounds thinking, and the model is guillotined mid-<think> before it ever emits a
 * tool call. The window is the only genuinely scarce resource; a declared
 * maxTokens is honoured only as a deliberate ceiling on top of it.
 *
 * Every input is guarded for finiteness: this number now goes on the wire as
 * `max_tokens`, and `JSON.stringify` turns a NaN into `null`, which a server either
 * rejects or silently replaces with its own default — a discarded budget nobody logs.
 */
export function computeOutputTokenBudget(input: {
  contextWindow: number;
  estimatedPromptTokens: number;
  declaredMaxTokens?: number;
}): number {
  const contextWindow = usableContextWindow(input.contextWindow);
  const promptTokens = Number.isFinite(input.estimatedPromptTokens)
    ? Math.max(0, input.estimatedPromptTokens)
    : contextWindow; // unknown prompt size — assume it fills the window, fall to the floor
  const reserve = Math.max(
    OUTPUT_BUDGET_MIN_RESERVE_TOKENS,
    Math.ceil(contextWindow * OUTPUT_BUDGET_RESERVE_FRACTION),
  );
  const derived = contextWindow - promptTokens - reserve;
  const budget = Math.max(OUTPUT_BUDGET_FLOOR_TOKENS, derived);
  const declared = input.declaredMaxTokens;
  return typeof declared === "number" && Number.isFinite(declared) && declared > 0
    ? Math.min(Math.floor(declared), budget)
    : budget;
}

/**
 * A streaming call that drops at the connection level — most importantly Node's
 * ERR_STREAM_PREMATURE_CLOSE during the long, byte-silent prefill of a large
 * prompt (~25-30s for a 29K-token prompt on a slow local model) — is transient
 * and worth a retry. Deliberately does NOT match our own hard-timeout /
 * inactivity-stall messages (those are real stalls, not connection drops) or an
 * intentional abort, so only genuine connection drops are retried.
 */
export function isRetryableStreamError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (/exceeded hard timeout|stream stalled|aborted/.test(msg)) return false;
  // The SDK reports a refused or reset connection as "Connection error." (APIConnectionError), with
  // the socket's code two causes down (its fetch error, then undici's): read as far as the chain goes.
  // Its timeout is "Request timed out." and does not match.
  const codes: string[] = [];
  let link: unknown = err;
  for (let depth = 0; depth < 4 && link && typeof link === "object"; depth++) {
    const code = (link as { code?: unknown }).code;
    if (typeof code === "string") codes.push(code);
    link = (link as { cause?: unknown }).cause;
  }
  return /premature close|econnreset|socket hang up|terminated|epipe|econnrefused|fetch failed|network error|connection error/.test(msg)
    || codes.some((code) => ["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE", "ECONNREFUSED", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code));
}

/**
 * The wait before a stream's connection-drop retry: the base, doubled per retry, at most 4 s. An
 * immediate retry spent every attempt inside the same few seconds a model server was restarting —
 * both calls of an E2E turn hit "Connection error." within 7 s and failed over to a model on the
 * same server — so the attempts now span about that window (1 + 2 + 4 s at the default base).
 */
export function streamRetryDelayMs(retry: number, baseMs: number): number {
  if (baseMs <= 0) return 0;
  return Math.min(4_000, baseMs * 2 ** Math.max(0, retry - 1));
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export interface LLMMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface LLMToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** True when these numbers were NOT reported by the provider but reconstructed from
   *  the produced text (the salvage path — a cut stream never delivers the usage
   *  chunk). Cost and budget code can still spend them, but must not present them as
   *  metered. */
  estimated?: boolean;
  /** The share of `completionTokens` that is chain-of-thought rather than answer text
   *  or tool-call arguments. `completionTokens` stays whole (reasoning IS billed as
   *  completion), but a progress/stall check needs to tell "the model is thinking in
   *  circles" from "the model is producing output" — subtract this to get the latter.
   *  Only populated where the split is actually known (currently the salvage path). */
  reasoningTokens?: number;
}

export interface LLMResponse {
  content: string | null;
  /** Chain-of-thought / reasoning text, when the model exposes it (qwen
   * thinking mode via LM Studio's `reasoning_content`, or inline `<think>`
   * tags). Stripped out of `content` so the answer stays clean. */
  reasoning?: string;
  tool_calls: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>;
  usage: LLMUsage;
  finishReason: string;
  /** Set when the response is known-incomplete and WHY. `finishReason: "length"` alone
   *  is ambiguous now: it is the real provider value on a genuine budget stop, and a
   *  fabricated one on the salvage path. Filling usage on salvage removes the accidental
   *  `completionTokens === 0` discriminator, so state it explicitly instead.
   *  `reasoning_burn` is the provider's own mid-stream stop (see ReasoningBurnAbort) —
   *  the caller must wind the run down, not retry it. */
  truncatedBy?: "output_budget" | "deadline" | "transport" | "reasoning_burn";
  /** Per generated token, its log-probability and the alternatives the server listed — only
   *  when the call asked for them (CompletionCallOptions.logprobs) and the server sent them. */
  logprobs?: LLMTokenLogprob[];
}

/** One generated token as the server scored it: its own log-probability and the top alternatives. */
export interface LLMTokenLogprob {
  token: string;
  logprob: number;
  /** Most likely first, as listed; empty when only the chosen token was asked for. */
  topLogprobs: Array<{ token: string; logprob: number }>;
}

/**
 * The `choices[0].logprobs.content` list of an OpenAI-compatible answer, checked entry by entry:
 * a token with no finite log-probability is dropped rather than read as a certainty or an
 * impossibility. `undefined` when the answer carries no list at all. Pure + exported for testing.
 */
export function readChoiceLogprobs(raw: unknown): LLMTokenLogprob[] | undefined {
  const content = raw && typeof raw === "object" ? (raw as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return undefined;
  const entry = (value: unknown): { token: string; logprob: number } | null => {
    if (!value || typeof value !== "object") return null;
    const { token, logprob } = value as { token?: unknown; logprob?: unknown };
    return typeof token === "string" && typeof logprob === "number" && Number.isFinite(logprob) ? { token, logprob } : null;
  };
  const out: LLMTokenLogprob[] = [];
  for (const item of content) {
    const own = entry(item);
    if (!own) continue;
    const top = (item as { top_logprobs?: unknown }).top_logprobs;
    out.push({
      ...own,
      topLogprobs: Array.isArray(top) ? top.map(entry).filter((alt): alt is { token: string; logprob: number } => alt !== null) : [],
    });
  }
  return out;
}

export interface StreamChunk {
  type: "text_delta" | "reasoning_delta" | "tool_call_start" | "tool_call_delta" | "done";
  content?: string;
  toolCallId?: string;
  toolName?: string;
  argumentsDelta?: string;
  finishReason?: string;
  usage?: LLMUsage;
}

/**
 * Split a model response into clean answer text and reasoning, handling both
 * conventions LM Studio / vLLM use for qwen-style thinking models:
 *  1. A dedicated `reasoning_content` field (preferred — passed in via `field`).
 *  2. Inline `<think>...</think>` blocks embedded in the content.
 * Returns the answer with any `<think>` blocks removed plus the merged
 * reasoning text (field + inline). An unterminated `<think>` (the model ran
 * out of tokens mid-thought) is treated as all-reasoning.
 */
export function splitReasoning(
  rawContent: string | null | undefined,
  field?: string | null,
): { content: string | null; reasoning?: string } {
  const reasoningParts: string[] = [];
  if (typeof field === "string" && field.trim()) reasoningParts.push(field.trim());

  let answer = typeof rawContent === "string" ? rawContent : "";
  // Inline reasoning blocks: <think>…</think> (qwen and most families) OR
  // <thought>…</thought> (Gemma 4). Both are moved to the reasoning channel so
  // the answer stays clean — even on backends that don't separate it into the
  // reasoning_content field.
  const OPEN_TAG_RE = /<(?:think|thought)>/i;
  if (OPEN_TAG_RE.test(answer)) {
    // Extract every closed block of either tag (matched pair via backreference).
    answer = answer.replace(/<(think|thought)>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner: string) => {
      if (inner.trim()) reasoningParts.push(inner.trim());
      return "";
    });
    // Unterminated open tag (token budget exhausted mid-thought): the rest is reasoning.
    const open = OPEN_TAG_RE.exec(answer);
    if (open) {
      const tail = answer.slice(open.index + open[0].length).trim();
      if (tail) reasoningParts.push(tail);
      answer = answer.slice(0, open.index);
    }
  }

  const reasoning = reasoningParts.join("\n\n").trim();
  // If we extracted reasoning, `answer` is the de-thought remainder (may be
  // empty → null). If we extracted nothing, leave the original content as-is.
  if (!reasoning) {
    return { content: typeof rawContent === "string" ? rawContent : null };
  }
  const cleaned = answer.trim();
  return { content: cleaned.length > 0 ? cleaned : null, reasoning };
}

/** The inline reasoning tags a streamed content field can carry, as splitReasoning knows them. */
const INLINE_REASONING_TAGS = [
  { open: "<think>", close: "</think>" },
  { open: "<thought>", close: "</thought>" },
] as const;

/** The earliest inline reasoning open tag in a streamed text chunk, or undefined. */
function firstInlineReasoningOpen(text: string): { index: number; open: string; close: string } | undefined {
  let first: { index: number; open: string; close: string } | undefined;
  for (const tag of INLINE_REASONING_TAGS) {
    const index = text.indexOf(tag.open);
    if (index !== -1 && (!first || index < first.index)) first = { index, open: tag.open, close: tag.close };
  }
  return first;
}

/**
 * Parse tool-call `arguments` tolerantly. The OpenAI-compatible field is
 * supposed to be a bare JSON object string, but thinking models that reason in
 * the same stream (notably **Gemma 4**, whose `<thought>` thinking llama.cpp
 * cannot reliably disable on the 12B/26B/31B sizes — ggml-org/llama.cpp#21338)
 * leak reasoning or markdown fences INTO the arguments string. The backend then
 * hands us e.g. `<thought>I should plan…</thought>{"plan":[…]}` or
 * ```json\n{…}\n``` — and a strict `JSON.parse` throws, surfacing as
 * "Could not parse arguments for tool 'record_plan'/'delegate_to_agent'".
 *
 * Strategy is purely structural (no per-model keywords): try the raw string,
 * then strip reasoning tags + code fences, then extract the first BALANCED
 * `{…}` object and parse that. Returns null only when nothing JSON-shaped is
 * recoverable.
 */
export function salvageToolCallArguments(raw: string | undefined | null): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;

  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(s) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(raw.trim());
  if (direct) return direct;

  // Drop reasoning blocks (<think>/<thought>, closed or unterminated) and any
  // markdown code-fence markers (```json / ```tool_call / ```) the model wrapped
  // around the JSON. We do NOT keep the reasoning here — only the arguments.
  const s = raw
    .replace(/<(think|thought)>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?(?:think|thought)>/gi, "")
    .replace(/```[a-zA-Z_]*\n?/g, "")
    .replace(/```/g, "")
    .trim();

  const cleaned = tryParse(s);
  if (cleaned) return cleaned;

  // An object that lost only its opening brace (`"task":"…","agentName":"…"}`, which a server
  // streamed after a named tool-call prefill). Before the balanced extraction below, which on
  // this shape would find the first `{` INSIDE a string value — code or JSON quoted in the
  // task — and could hand back that inner object as the arguments.
  if (s.startsWith('"')) {
    const reopened = tryParse(`{${s}`);
    if (reopened) return reopened;
  }

  // Extract the first balanced {…} object, honoring strings/escapes so braces
  // inside string values don't throw off the depth count.
  const start = s.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return tryParse(s.slice(start, i + 1));
    }
  }
  return null;
}

const GEMMA_INSTRUCTION_PREAMBLE = "Follow these instructions for the entire conversation.";

/**
 * How a long session's earlier-conversation summary begins (agent/session.ts SUMMARY_HEADER is
 * built from it). Since 2026-10-05 that summary is a user-role message opening the history, so the
 * stable head stays out of it; the Gemma fold below must not mistake it for the user's request.
 */
export const EARLIER_CONVERSATION_SUMMARY_MARKER = "[EARLIER CONVERSATION —";

/** The sampling a model profile recommends for one mode, as the request fields it fills. */
export interface RecommendedSampling {
  temperature: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
}

/** The fields of one mode's recommendation that are set; null when the mode has none at all. */
function samplingFromMode(mode: ModelSamplingMode | undefined, fallbackTemperature: number | undefined): RecommendedSampling | null {
  if (!mode) return null;
  const temperature = mode.temperature ?? fallbackTemperature;
  if (temperature === undefined || temperature === null) return null;
  return {
    temperature,
    ...(typeof mode.topP === "number" ? { topP: mode.topP } : {}),
    ...(typeof mode.topK === "number" ? { topK: mode.topK } : {}),
    ...(typeof mode.minP === "number" ? { minP: mode.minP } : {}),
    ...(typeof mode.presencePenalty === "number" ? { presencePenalty: mode.presencePenalty } : {}),
  };
}

/**
 * The model's own recommended sampling for the mode a config asks for: the model profile's
 * `sampling` block (providers/model-profiles.ts). Null when the profile recommends nothing, or,
 * on a toggle-mechanism model, when the config does not say whether thinking is on.
 *
 * Built in: Qwen up to 3.7 0.6 / 0.95 thinking, 0.7 / 0.80 non-thinking (the "qwen" profile);
 * Qwen 3.8 raised the thinking-mode temperature to 1.0 ("qwen-effort"); Qwen4 keeps the "qwen"
 * values ("qwen4" sets none: its card's were measured and not adopted, docs/model-profiles.md).
 */
export function recommendedQwenSampling(
  modelId: string,
  cfg: { enableThinking?: boolean; reasoningEffort?: ReasoningEffort },
): RecommendedSampling | null {
  const profile = resolveModelProfile(modelId);
  if (!profile.sampling) return null;
  let thinkingOn: boolean;
  if (profile.thinking.mechanism === "effort") {
    // Thinking is on for a graded-effort model unless the level asked for is "none".
    const level = effortLevelFor(profile.thinking, cfg) ?? (cfg.enableThinking === false ? "none" : undefined);
    thinkingOn = level !== "none";
  } else {
    if (cfg.enableThinking === undefined) return null;
    thinkingOn = cfg.enableThinking;
  }
  return samplingFromMode(thinkingOn ? profile.sampling.thinking : profile.sampling.nonThinking, undefined);
}

/** What `temperature` was before ModelConfigSchema made it optional. Kept HERE, not in the
 *  schema, so that a model with no recommendation of its own is sampled exactly as before —
 *  the schema default existed only to be discarded, see resolveSamplingForCall. */
const DEFAULT_TEMPERATURE = 0.3;

/**
 * The sampling that goes on the wire for ONE call, from the controls in force for that call
 * and what the operator pinned.
 *
 * Before this, `temperature` had a schema default (0.3) so every agent carried one, and the
 * Qwen branch replaced it whenever topP was unset — researcher 0.2, mission_coordinator 0.1,
 * paper_author 0.15 all reached the wire as the recommendation. The 00-platform.jsonc
 * comment promised the opposite. For thinking-ON calls the discard was accidentally right:
 * Qwen's model cards say greedy/near-greedy decoding in thinking mode loops and degrades, so
 * a pin there is refused on purpose (reported back so the provider can say so once). For
 * thinking-OFF calls the pin is what the operator meant, and it now wins.
 *
 * Whether thinking is ON is read off THE FIELDS THIS REQUEST WILL ACTUALLY CARRY, not off the
 * raw config and not off resolveThinkingControls either: `{enableThinking:false,
 * reasoningEffort:"medium"}` is the vetoed pair that sends NOTHING and therefore runs the
 * model's default — thinking — so it must get thinking-mode sampling, not the pin; and an
 * endpoint that has 400'd on "none" gets "low" instead (effortForEndpoint's ladder), which is
 * thinking ON however the config reads. An explicit topP means the operator chose the whole
 * sampling deliberately and nothing here touches it (unchanged behaviour).
 */
export interface WireThinkingView {
  /** `reasoning_effort` exactly as the body will carry it — after effortForEndpoint's ladder. */
  reasoningEffort?: WireEffort | undefined;
  /** `chat_template_kwargs.enable_thinking` exactly as the body will carry it. */
  enableThinking?: boolean | undefined;
}

export function resolveSamplingForCall(
  modelId: string,
  wire: WireThinkingView,
  pinned: { temperature?: number; topP?: number },
): RecommendedSampling & { ignoredTemperaturePin?: number } {
  const pinnedTemp = pinned.temperature;
  if (pinned.topP !== undefined) {
    return { temperature: pinnedTemp ?? DEFAULT_TEMPERATURE, topP: pinned.topP };
  }
  const profile = resolveModelProfile(modelId);
  if (!profile.sampling) return { temperature: pinnedTemp ?? DEFAULT_TEMPERATURE };

  // Off only when an off-switch actually goes out; anything else (a graded level, a stepped-up
  // rung, a vetoed pair, no field at all) leaves a hybrid model thinking by default.
  const thinkingOn = wire.reasoningEffort !== "none" && wire.enableThinking !== false;
  const mode = thinkingOn ? profile.sampling.thinking : profile.sampling.nonThinking;
  if (thinkingOn) {
    const rec = samplingFromMode(mode, pinnedTemp ?? DEFAULT_TEMPERATURE);
    if (!rec) return { temperature: pinnedTemp ?? DEFAULT_TEMPERATURE };
    // The pin is refused only where the profile names a thinking-mode temperature of its own.
    const refused = pinnedTemp !== undefined && typeof mode?.temperature === "number";
    return { ...rec, ...(refused ? { ignoredTemperaturePin: pinnedTemp } : {}) };
  }
  const rec = samplingFromMode(mode, DEFAULT_TEMPERATURE);
  if (!rec) return { temperature: pinnedTemp ?? DEFAULT_TEMPERATURE };
  return { ...rec, temperature: pinnedTemp ?? rec.temperature };
}

/** Reasoning/thinking control mechanism by model family (researched June 2026).
 *  Families are grouped by the API MECHANISM they share, not the vendor:
 *  - enable_thinking → chat_template_kwargs { enable_thinking: bool }. Shared by
 *      Qwen3/3.5/3.6, GLM-4.x, and **Gemma 4** (released 2026-04: E2B, E4B, 12B,
 *      26B-MoE `26b-a4b`, 31B dense — base + `-it`; all named `gemma-4-*`, same
 *      enable_thinking key). CAVEAT: on the larger Gemma 4 sizes (12B/26B/31B)
 *      disabling thinking can be unreliable in llama.cpp — the 26B MoE especially
 *      (ggml-org/llama.cpp#21338). The toggle call is correct; the backend may
 *      keep thinking on. Gemma 4 emits reasoning in <thought> tags (handled by
 *      splitReasoning) and small E2B/E4B think by default.
 *  - deepseek → chat_template_kwargs { thinking: bool } (DeepSeek-V3.1 hybrid;
 *      DIFFERENT key vs enable_thinking).
 *  - gpt-oss → reasoning_effort (low|medium|high). LM Studio IGNORES the API
 *      param (lmstudio-bug-tracker#988), so the effort is ALSO injected as a
 *      `Reasoning: <effort>` system line (harmony format).
 *  - none → no programmatic toggle; the backend/GUI default applies. */
export type ThinkingFamily = "qwen-effort" | "enable_thinking" | "deepseek" | "gpt-oss" | "none";

/** Qwen 3.8+ switched from the on/off `enable_thinking` toggle to graded
 *  `reasoning_effort`. Measured on LM Studio against qwen3.8-27b (2026-08-15):
 *
 *    reasoning_effort   reasoning chars   completion tokens
 *    none                            0                 917
 *    low                         1,344                 878
 *    medium                      1,634               1,091
 *    xhigh                       9,034               3,000 (hit the cap)
 *
 *  and, on the SAME model, `chat_template_kwargs.enable_thinking:false` did NOT
 *  disable thinking (2,892 / 6,040 reasoning chars across two runs vs a
 *  4,395 / 6,789 baseline). So routing 3.8 through the enable_thinking family
 *  would leave it with no working control at all.
 *
 *  The 3.5/3.6 half of that sentence was measured on LM STUDIO (2026-09-03), where
 *  `enable_thinking:false` was inert on qwen3.6-35b-a3b too. That reading does not
 *  travel: re-measured on the llama.cpp serving cluster (2026-09-09) the same flag
 *  is a complete off-switch, 9,395 reasoning chars -> 0. So "inert" is a fact about
 *  a BACKEND, never about the family. The family split still holds — it decides
 *  which control is DOCUMENTED for the model — and resolveThinkingControls now
 *  reconciles the two backends per case rather than always sending both.
 *  See resolveThinkingControls.
 *
 *  Since 2026-12-04 the split is data: the built-in "qwen-effort" profile matches
 *  `/qwen-?3\.(?:[89]|\d{2,})/i` (providers/model-profiles.ts), and a config profile can
 *  put any other id on either mechanism. */

/** The reasoning share of completion tokens, where the backend reports it (LM Studio and OpenAI do). */
function reasoningTokensOf(usage: unknown): number | undefined {
  const details = (usage as { completion_tokens_details?: { reasoning_tokens?: unknown } } | undefined)?.completion_tokens_details;
  return typeof details?.reasoning_tokens === "number" ? details.reasoning_tokens : undefined;
}

/**
 * The server's own account of one call, as llama.cpp's llama-server reports it: a `timings`
 * object at the top level of a non-streamed response, and on the last chunk of a streamed one.
 *
 * It is the only figure that splits a prompt into the tokens the server actually processed
 * (promptN) and the tokens it reused from the slot's cache (cacheN), with the milliseconds the
 * processing took. The client cannot make that split: its time to first token also holds the
 * connection, llama-swap's routing and any wait for a free slot, so a cache miss and a queue
 * look the same from here. Every latency question about prompt processing turns on these
 * numbers, and until they were read the rows could only infer them from promptTokens and ttft.
 */
export interface ServerCallTimings {
  /** Prompt tokens the server processed for this call, i.e. not served from its cache. */
  promptN?: number;
  /** Prompt tokens reused from the slot's KV cache. */
  cacheN?: number;
  promptMs?: number;
  /** Tokens generated. */
  predictedN?: number;
  predictedMs?: number;
}

const SERVER_TIMING_FIELDS: ReadonlyArray<readonly [wire: string, field: keyof ServerCallTimings]> = [
  ["prompt_n", "promptN"],
  ["cache_n", "cacheN"],
  ["prompt_ms", "promptMs"],
  ["predicted_n", "predictedN"],
  ["predicted_ms", "predictedMs"],
];

/**
 * Read llama-server's `timings` object, or undefined when there is none. LM Studio, vLLM and
 * OpenAI send no such object, and llama-server writes -1 for a count it has no value for; both
 * leave the field out, because a zero would read as a measurement ("nothing was cached").
 */
export function readServerTimings(raw: unknown): ServerCallTimings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const timings: ServerCallTimings = {};
  for (const [wire, field] of SERVER_TIMING_FIELDS) {
    const value = source[wire];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) timings[field] = value;
  }
  return Object.keys(timings).length > 0 ? timings : undefined;
}

/**
 * The family a model's resolved profile amounts to, by the mechanism it uses — a label for logs,
 * tests and the profile page; the provider itself reads the profile (resolveThinkingControls).
 * A graded effort with a system line is gpt-oss; a graded effort without one is Qwen 3.8+ or
 * Qwen4; a toggle on `enable_thinking` is Qwen up to 3.7 / GLM / Gemma 4; a toggle on any other
 * key is DeepSeek's.
 */
export function detectThinkingFamily(modelId: string): ThinkingFamily {
  const thinking = resolveModelProfile(modelId).thinking;
  switch (thinking.mechanism) {
    case "effort":
      return thinking.systemLine ? "gpt-oss" : "qwen-effort";
    case "toggle":
      return (thinking.toggleKey ?? "enable_thinking") === "enable_thinking" ? "enable_thinking" : "deepseek";
    default:
      return "none";
  }
}

/** "none" and "xhigh" are Qwen 3.8+ levels; gpt-oss/o-series use low|medium|high. */
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh";

/**
 * Why the built-in Qwen 3.8 profile's levels map "none" to "none" (and why that is safe).
 *
 * An older LM Studio warned that only xhigh|medium|low were valid for the per-model
 * REASONING LEVEL CONFIG FIELD:
 *
 *   [WARN] Reasoning setting 'off' is not a valid option for reasoning level field
 *   '…qwen.qwen3.8-27b.reasoningEffort'. Valid options are: xhigh, medium, low.
 *   Skipping this field.
 *
 * That warning was read as a constraint on the API too, so "none" was folded to "low" and
 * every caller asking for no thinking got thinking. The API is its own surface and says so:
 * sending an invalid value returns 400 `Invalid 'reasoning_effort' value: 'off'. Supported
 * values: none, minimal, low, medium, high, xhigh.` Measured on qwen3.6-35b-a3b the difference
 * between the two is total — "low" 1,752 reasoning chars in 6.5 s, "none" 0 chars in 0.39 s.
 * So the requested value goes out as itself, and effortForEndpoint steps it down only if a
 * particular endpoint has actually refused it.
 *
 * "Skipping this field" is the dangerous part. A rejected value does not mean "no
 * thinking" — it means NO SETTING, so the model falls back to its own default, and
 * that default is xhigh: the rung measured at 9,034 reasoning characters and 183s,
 * which hits the completion cap. So a value the endpoint refuses is remembered and
 * the next call steps down a rung (effortForEndpoint) rather than leaving the field out.
 *
 * Qwen 3.8 has no "high", so the profile sends "high" as "xhigh": a config written for a
 * gpt-oss-style model must not put a level on the wire the template does not know.
 */

/** What goes on the wire for `reasoning_effort`: a model profile's level value, as the server spells it. */
export type WireEffort = "none" | "low" | "medium" | "high" | "xhigh" | (string & {});

/**
 * `reasoning_effort` values an endpoint rejected, keyed `${baseUrl}|${modelId}` — or by base URL
 * alone for a rejection noted without a model, which then holds for every model there.
 *
 * An older LM Studio accepted only xhigh|medium|low and answered 400 for anything else; the
 * build measured here (2026-09-03) answers `Invalid 'reasoning_effort' value: 'off'. Supported
 * values: none, minimal, low, medium, high, xhigh.` So the correct value is sent first, and a
 * backend that refuses it says so once — after which every later call steps down the ladder
 * instead of failing.
 *
 * PER MODEL, because the refusal is the chat template's. Keyed by base URL alone it was a
 * server-wide verdict: behind llama-swap one URL serves every model, so one model's 400 on a
 * value (Qwen4 refuses "medium") stepped that value down for every other model on the cluster,
 * for the life of the process.
 */
const _rejectedEfforts = new Map<string, Set<string>>();

function rejectedEffortKey(endpoint: string, model: string | undefined): string {
  return model ? `${endpoint}|${model}` : endpoint;
}

export function noteRejectedReasoningEffort(endpoint: string, value: string, model?: string): void {
  const key = rejectedEffortKey(endpoint, model);
  let set = _rejectedEfforts.get(key);
  if (!set) { set = new Set(); _rejectedEfforts.set(key, set); }
  set.add(value);
}

/** Test-only: forget what endpoints have rejected. */
export function _resetRejectedReasoningEffortsForTests(): void {
  _rejectedEfforts.clear();
}

/**
 * Temperature pins already reported as refused, keyed `${baseUrl}|${modelId}|${pin}`.
 *
 * Module-level for the same reason _rejectedEfforts is: a provider INSTANCE is not a lifetime
 * anyone would recognise as "once". sub-agent.ts builds a fresh createChatProvider per
 * delegated run, runtime.ts one per turn under an effort profile, and getChatProviderForTier /
 * getChatProviderWithOverride hand back a fresh instance per call — so an instance-scoped latch
 * is one warning per RUN, i.e. a line in the log for every thinking-on agent that carries a pin,
 * which is nearly all of them. Keyed on the triple rather than a bare boolean so a second agent,
 * model or endpoint still gets its own line; the operator needs to know which pin was refused.
 */
const _warnedTemperaturePins = new Set<string>();

/** Test-only: forget which refused pins have been reported. */
export function _resetTemperaturePinWarningsForTests(): void {
  _warnedTemperaturePins.clear();
}

/**
 * The value to send now: the requested one, or the next rung down if this endpoint has already
 * refused it. "none" steps down to "low" (thinking on, but the request succeeds) and then to
 * nothing at all — a degradation, never a hard failure.
 */
export function effortForEndpoint(endpoint: string, effort: WireEffort, model?: string): WireEffort | undefined {
  const forModel = model ? _rejectedEfforts.get(rejectedEffortKey(endpoint, model)) : undefined;
  const forEndpoint = _rejectedEfforts.get(endpoint);
  if (!forModel && !forEndpoint) return effort;
  const ladder: WireEffort[] = effort === "none" ? ["none", "low"] : [effort];
  for (const rung of ladder) if (!forModel?.has(rung) && !forEndpoint?.has(rung)) return rung;
  return undefined;
}

/** True for the provider error that says this endpoint will not take that reasoning_effort. */
export function isRejectedReasoningEffortError(err: unknown): boolean {
  const status = (err as { status?: number } | undefined)?.status;
  if (status !== 400) return false;
  const message = String((err as { message?: unknown } | undefined)?.message ?? "");
  return /reasoning_effort/i.test(message);
}

/** What a prefilled forced call carried: the bare opener, or the opener with a function name. */
export type ToolCallPrefillKind = "bare" | "named";

/**
 * Why a requested prefill stayed off the wire. "endpoint_refused": a refusal remembered for this
 * endpoint and model (_prefillRefusingEndpoints). "refusal_retry": this call's prefilled request
 * was answered with a 4xx, and this is the one retry without it, which decides whether the
 * prefill was the cause. "refused_in_call": an attempt of that call after the retry failed; it
 * decides nothing, and the rest of the call goes without the prefill.
 */
export type ToolCallPrefillSkip =
  | "tool_choice" | "no_tools" | "endpoint_refused" | "refusal_retry" | "refused_in_call" | "assistant_last";

/** Why an attempt goes without the prefill when its own call's prefilled request was refused (ToolCallPrefillSkip). */
export type CallPrefillRefusal = Extract<ToolCallPrefillSkip, "refusal_retry" | "refused_in_call">;

export interface ToolCallPrefillDecision {
  /** The prefill sent, or null when one was asked for and withheld (`skipped` says why). */
  kind: ToolCallPrefillKind | null;
  /** The trailing assistant message, exactly when `kind` is not null. Content only, never
   *  `tool_calls`: llama-server answers 400 "Cannot continue an assistant message that contains
   *  tool calls". */
  message?: { role: "assistant"; content: string };
  skipped?: ToolCallPrefillSkip;
}

/** How a Qwen3-Coder XML tool call opens, up to the function name (ModelConfig.toolCallPrefill "qwen-xml"). */
const QWEN_XML_TOOL_CALL_OPENER = "<tool_call>\n<function=";

/**
 * The tool-call syntax ModelConfig.toolCallPrefill names for the model THIS config sends to: its
 * `primary`. Each endpoint of a failover chain is its own config with its own id as primary
 * (providers/index.ts createChatProvider), so the primary, the fallback and the cloud fallback
 * each get the syntax named for their own id.
 *
 * A map names the syntax per id, and an id it does not name gets none. Written as one string on the
 * shipped default model, the flag outlived the ids it was true of: SAI_PRIMARY_MODEL and the
 * dashboard's model save replace the primary and keep every other key of the model, so a wizard
 * install pinned to `lmstudio/qwen2.5:7b` on Ollama would have sent the Qwen3-Coder opener on every
 * forced --agent and build call (review of e7da7236). By that review, Ollama continues a trailing
 * assistant message as text instead of refusing it with the 4xx the refusal retry needs, so the
 * call comes back with no tool call parsed and nothing switches the opener off.
 */
export function toolCallPrefillSyntaxFor(modelConfig: Pick<ModelConfig, "primary" | "toolCallPrefill">): ToolCallPrefillSyntax | undefined {
  const named = modelConfig.toolCallPrefill;
  if (typeof named === "string") return named;
  if (named !== undefined && Object.prototype.hasOwnProperty.call(named, modelConfig.primary)) return named[modelConfig.primary];
  // Not named by the model config: the model's profile may name one (models.profiles.<name>.toolCalls.prefill).
  // No built-in profile does, for the reason above — a name match is not proof of the server's grammar.
  const primary = modelConfig.primary;
  return resolveModelProfile(primary.includes("/") ? primary.split("/").slice(1).join("/") : primary).toolCallPrefill;
}

/**
 * Whether THIS call goes out prefilled, and with what (CompletionCallOptions.prefillToolCall).
 *
 * `undefined` when the feature does not govern the call at all — the model config names no
 * tool-call syntax, or the caller did not ask — and then nothing about the request changes.
 * Otherwise the decision is recorded on the call's audit row, a withheld one with its reason.
 *
 * The conditions are the server's, measured and read from llama.cpp at b11015:
 * - only under "required": the always-on tool-call grammar is what makes the opener binding,
 *   and nothing else was measured;
 * - not without tools: without them tool_choice is not even sent, so there is no grammar;
 * - not after an assistant message: llama-server answers 400 "Cannot have 2 or more assistant
 *   messages at the end of the list";
 * - a NAME only when it is one of the tools sent: the grammar offers those names alone, and an
 *   opener it rejects fails the whole request. The bare opener is a valid start for any of them.
 *   No parameter is ever prefilled: the grammar puts the required parameters first, and
 *   delegate_to_agent requires only `task`, so `<parameter=agentName>` would be refused.
 * And the endpoint's own record: not where a refusal is remembered, and not for the rest of a
 * call whose own prefilled request was refused (ToolCallPrefillSkip).
 */
export function resolveToolCallPrefill(input: {
  /** The syntax named for the model this call goes to (toolCallPrefillSyntaxFor). */
  syntax: ToolCallPrefillSyntax | undefined;
  toolChoice: CompletionCallOptions["toolChoice"];
  request: CompletionCallOptions["prefillToolCall"];
  /** The messages exactly as they go on the wire, after normalizeMessagesForModel and the gpt-oss line. */
  wireMessages: ReadonlyArray<{ role: string }>;
  toolNames: readonly string[];
  endpointRefused: boolean;
  /** Set once this call's prefilled request was answered with a 4xx: "refusal_retry" on the one
   *  retry without it, "refused_in_call" on any attempt after that (callPrefillRefusal). */
  callRefusal: CallPrefillRefusal | undefined;
}): ToolCallPrefillDecision | undefined {
  if (input.syntax !== "qwen-xml" || input.request === undefined) return undefined;
  if (input.toolChoice !== "required") return { kind: null, skipped: "tool_choice" };
  if (input.toolNames.length === 0) return { kind: null, skipped: "no_tools" };
  if (input.endpointRefused) return { kind: null, skipped: "endpoint_refused" };
  if (input.callRefusal) return { kind: null, skipped: input.callRefusal };
  if (input.wireMessages[input.wireMessages.length - 1]?.role === "assistant") return { kind: null, skipped: "assistant_last" };
  const tool = input.request.tool;
  if (tool && input.toolNames.includes(tool)) {
    return { kind: "named", message: { role: "assistant", content: `${QWEN_XML_TOOL_CALL_OPENER}${tool}>\n` } };
  }
  return { kind: "bare", message: { role: "assistant", content: QWEN_XML_TOOL_CALL_OPENER } };
}

/**
 * Endpoints that refused a prefilled tool call, keyed `${baseUrl}|${modelId}`. Every later forced
 * call to one goes without the prefill instead of failing, for the life of the process.
 *
 * REMEMBERED ON PROOF, NOT ON THE FIRST 4xx. A prefilled request answered with a 4xx about the
 * request (isToolCallPrefillRefusal) is retried once without the prefill, and the endpoint goes in
 * here only if that retry is served: the same call, without the prefill, went through. This set
 * used to take the first 4xx at its word, and a 4xx the prefill did not cause is answered to the
 * retry as well — so it switched the prefill off until a restart, the mode that wrote 13,263
 * characters of prose on 2026-10-07, on an answer that had nothing to do with it. The rest of
 * that call goes without the prefill either way.
 *
 * Keyed on the model too, because the server decides per model which tool-call handler and
 * grammar apply: one llama-swap address serves several models, and one model's refusal says
 * nothing about another's. A llama-swap model that spills over to a second station is still one
 * key, so a refusal from either station turns the prefill off for both.
 */
const _prefillRefusingEndpoints = new Set<string>();

/** Test-only: forget which endpoints have refused a prefill. */
export function _resetToolCallPrefillRefusalsForTests(): void {
  _prefillRefusingEndpoints.clear();
}

/**
 * True for an answer that MAY refuse a prefilled request — a suspicion, which only the served
 * retry turns into a remembered refusal (_prefillRefusingEndpoints). That is HTTP 4xx, the status
 * llama-server gives a request it rejects (b11015): a message shape it cannot continue
 * (`std::invalid_argument` → 400), and an opener its tool-call grammar does not take ("Failed to
 * initialize samplers", 400 — on the stream path too, where the first error goes out as a plain
 * response).
 *
 * Not the 4xx answers that say nothing about the prefill. 401 and 403 are about the credential,
 * 408 and 429 about time and load. A context overflow is a 400 on llama-server
 * (exceed_context_size_error) and a body over a proxy's limit a 413: about size, so the same call
 * without the prefill fails the same way, and retrying it would only send it twice. A refused
 * reasoning_effort is that field's fault, and its own ladder handles it. A 5xx is not read as a
 * refusal either: a llama-swap restart answers 502 for seconds.
 */
export function isToolCallPrefillRefusal(err: unknown): boolean {
  const status = (err as { status?: unknown } | undefined)?.status;
  if (typeof status !== "number" || status < 400 || status >= 500) return false;
  if (status === 401 || status === 403 || status === 408 || status === 413 || status === 429) return false;
  if ((err as { type?: unknown }).type === "exceed_context_size_error") return false;
  return !isRejectedReasoningEffortError(err);
}

/** A prefilled request answered with a refusal-class 4xx, held while the call is retried without it. */
interface SuspectedPrefillRefusal {
  kind: ToolCallPrefillKind;
  status: number;
  /** What the server answered, redacted (failover.ts errorText). */
  error: string;
}

/**
 * Where the next attempt of a call stands with a refusal of its own prefill: the retry the
 * suspicion asked for ("refusal_retry"), an attempt after that retry failed ("refused_in_call"),
 * or neither (`retried` false). The suspicion is held only until that retry ends, so while it is
 * held the next attempt IS that retry.
 *
 * ONLY THAT RETRY READS "refusal_retry". Every later attempt of the call used to read it too: a
 * call refused, retried into a 502 and then served by its budgeted attempt left a served
 * "refusal_retry" row with nothing remembered, and one refusal left two such rows. The stream
 * path writes no row for a request that fails before its first chunk, so there a refused,
 * dropped, then served call left that served row alone, reading as the retry that decided.
 */
function callPrefillRefusal(retried: boolean, suspected: SuspectedPrefillRefusal | undefined): CallPrefillRefusal | undefined {
  if (suspected) return "refusal_retry";
  return retried ? "refused_in_call" : undefined;
}

/** One stream attempt's prefill, passed from stream() to streamOnce() and back. */
interface StreamPrefillAttempt {
  /** Set by stream(): where this attempt stands with the call's own refused prefill (callPrefillRefusal). */
  callRefusal: CallPrefillRefusal | undefined;
  /** Filled by streamOnce() before the request is sent, so stream() can tell a refused prefill
   *  from any other failure. */
  sent?: ToolCallPrefillDecision;
}

/**
 * The abstract level a call stands for on an "effort" profile: the pinned level, else what the
 * boolean toggle stands for (toggleOn / toggleOff).
 *
 * `vetoLevels` works as on the toggle mechanism: with `enableThinking: false`, a pinned level
 * outside them gives way to the off-switch (toggleOff), and one inside them keeps thinking on.
 * The low effort tier pins { enableThinking: false, reasoningEffort: "low" } for "the least work
 * that answers it"; on a profile that sends "low" as something heavier (the built-in "qwen4"
 * sends it as "high"), the pin alone would make the cheapest tier think hardest. Without
 * vetoLevels the pin always wins, as before (the "qwen-effort" and "gpt-oss" built-ins).
 */
function effortLevelFor(
  thinking: Pick<ModelThinkingProfile, "vetoLevels" | "toggleOn" | "toggleOff">,
  cfg: { enableThinking?: boolean; reasoningEffort?: ReasoningEffort },
): ReasoningEffort | undefined {
  const pinned = cfg.reasoningEffort;
  const vetoes = thinking.vetoLevels;
  if (cfg.enableThinking === false && pinned !== undefined && vetoes && !vetoes.includes(pinned)) {
    return thinking.toggleOff ?? undefined;
  }
  return pinned
    ?? (cfg.enableThinking === false ? thinking.toggleOff
      : cfg.enableThinking === true ? thinking.toggleOn
        : undefined)
    ?? undefined;
}

/**
 * The thinking controls for one call: what the config asks for (enableThinking, reasoningEffort),
 * put into the terms of the model's profile (providers/model-profiles.ts). Pure + exported for
 * testing. The two mechanisms, and why each built-in profile is set as it is, are below.
 */
export function resolveThinkingControls(
  modelId: string,
  cfg: { enableThinking?: boolean; reasoningEffort?: ReasoningEffort },
): { chatTemplateKwargs?: Record<string, boolean>; reasoningEffort?: WireEffort; systemReasoningLine?: string } {
  const thinking = resolveModelProfile(modelId).thinking;
  switch (thinking.mechanism) {
    case "effort": {
      // A pinned level, or what the boolean toggle stands for (effortLevelFor). A level the
      // profile maps to nothing sends nothing: the model's default.
      const level = effortLevelFor(thinking, cfg);
      if (!level) return {};
      const wire = thinking.levels?.[level] ?? undefined;
      if (!wire) return {};
      // The built-in "qwen-effort" profile (Qwen 3.8+):
      // Turning thinking OFF sends BOTH mechanisms, because the spec and this
      // backend disagree and each covers the other's gap:
      //  - Qwen's model card documents only xhigh|medium|low and says to disable
      //    thinking with chat_template_kwargs.enable_thinking:false. That is what
      //    vLLM honors (it maps reasoning_effort "none" onto the same flag).
      //  - Measured against LM Studio on qwen3.8-27b, the documented flag does
      //    NOTHING (thinking stayed on) while the undocumented reasoning_effort
      //    "none" produced 0 reasoning characters.
      // Sending both is correct on either backend and costs one extra field. It also
      // means a future LM Studio fix, or a move to vLLM, degrades to still-off
      // rather than to silently-thinking.
      // One control, and the value the server names as valid. enable_thinking is NOT sent for
      // this family: measured inert on qwen3.8 here, so it would be a field that looks like an
      // off-switch while doing nothing — worse than no field at all.
      //
      // The built-in "gpt-oss" profile: gpt-oss knows low|medium|high only, so its levels fold
      // the Qwen-only ones onto those (xhigh -> high, none -> low), and the level also goes out as
      // a `Reasoning: <level>` system line, the only control LM Studio honours over the API (it
      // ignores reasoning_effort, lmstudio-bug-tracker#988).
      return {
        reasoningEffort: wire,
        ...(thinking.systemLine ? { systemReasoningLine: thinking.systemLine.split("{effort}").join(wire) } : {}),
      };
    }
    case "toggle": {
      // The built-in enable_thinking profiles ("qwen", "glm", "gemma-4"; toggleKey
      // enable_thinking, offEffort "none", vetoLevels medium|high|xhigh):
      //
      // THIS FAMILY HAS EXACTLY TWO REACHABLE STATES, and a graded level is not one of them.
      // Measured against qwen/qwen3.6-35b-a3b on LM Studio (temperature 0, max_tokens 3000, so no
      // cap saturates the comparison; identical prompt each time):
      //   no control                          1,968 reasoning tokens, prompt_tokens 61
      //   reasoning_effort "low"              2,261 / 61
      //   reasoning_effort "medium"           1,565 / 61
      //   reasoning_effort "xhigh"            1,182 / 61
      //   enable_thinking:false               2,128 / 61
      //   enable_thinking:false + "low"       1,481 / 61
      //   reasoning_effort "none"                 0 / 63
      // Repeats drew from the same spread whatever the graded value was, and prompt_tokens moves
      // only for "none" — the chat template itself changes there and nowhere else. So on this
      // backend every graded rung is inert, they are not even ordered, `enable_thinking` is inert
      // too, and "none" is the only control that does anything.
      //
      // Two consequences. A graded pin must NEVER be put on the wire here: it changes nothing and
      // it makes the provider_model_call row read as though a level had been applied — the exact
      // dishonesty that audit row exists to expose. And a graded pin must not SUPPRESS "none":
      // shipped as it was, `{enableThinking:false, reasoningEffort:"low"}` sent an inert pair and
      // reasoned at the model's full default, so the LOW effort tier — whose contract is the least
      // work that answers the question — was the one tier that always thought hardest.
      //
      // A pin at medium or above still vetoes the off-switch, because that is what it is for: the
      // agent shards that carry `{enableThinking:false, reasoningEffort:"medium"}` say so in their
      // own comment ("explicit effort overrides the enableThinking toggle, which predates graded
      // effort"). Vetoed, the model keeps its default — which is deliberation, what those agents
      // asked for — and no field claims otherwise.
      // THE VETO ONLY WORKS IF THE FLAG STAYS OFF THE WIRE.
      //
      // Everything above was measured on LM Studio, where `enable_thinking` was inert — which is
      // what made it safe to keep sending it while suppressing "none". 5efda69 moved the swarm to
      // llama.cpp-served qwen3.6 and re-checked only WHICH family branch is taken, not whether the
      // branch's premise survived. It did not. Measured on the serving cluster 2026-09-09, one
      // prompt, temperature 0, max_tokens 4000, finish_reason "stop" every run:
      //
      //                                        qwen            qwen-27b
      //   no control                      9,395 reasoning   10,392 reasoning
      //   enable_thinking:false               0 reasoning        0 reasoning
      //   reasoning_effort:"none"             0 reasoning        0 reasoning
      //
      // Identical to "none", and prompt_tokens moves 54 -> 56 with the flag alone — the chat
      // template changes, which the note above says happens for "none" and nowhere else. So on
      // this backend the flag is a complete off-switch, and sending it while suppressing "none"
      // defeated the veto exactly: mission_coordinator and researcher are the only two agents
      // carrying {enableThinking:false, reasoningEffort:"medium"} — the pair whose own shard
      // comment says the graded pin overrides the toggle — and both ran with reasoning fully off
      // while `provider_model_call` recorded reasoningEffort:null, which reads as "no control
      // landed, model default deliberation". A silent inversion of the stated intent.
      //
      // So when the pin vetoes the off-switch, the flag is withheld too. Nothing on the wire means
      // the model's default, which IS deliberation — what the veto is for. `enable_thinking: true`
      // is still sent when asked for: it agrees with the veto rather than contradicting it.
      //
      // The GRADED rungs were the sibling question, and they ARE inert on the amount — which is
      // what makes keeping them off the wire right, not merely harmless. Measured on the cluster
      // 2026-09-09 with 5 repeats per rung (temperature 0, one prompt, no run capped), reasoning
      // chars as mean [min-max]:
      //   no control   8,095 [5,258-9,177]      high    9,078 [9,052-9,119]
      //   low          8,877 [8,448-9,152]      xhigh   9,119 [9,119-9,119]
      //   medium       8,545 [8,024-9,148]
      // The spread BETWEEN rung means is 574 chars against a within-condition baseline range of
      // 3,919, and no rung's range sits clear of the baseline's. A single run per rung would have
      // "shown" an ordering that is really just drift — which is why the earlier single-run read
      // was left unresolved rather than believed. prompt_tokens stays 54 throughout.
      //
      // The built-in "deepseek" profile (toggleKey "thinking", sendOff false):
      // `thinking: false` CORRUPTS THE RESPONSE on this backend, so it is never sent.
      //
      // Measured against deepseek-v4-flash on llama.cpp (llama-swap, 2026-09-08), same prompt,
      // temperature 0:
      //   omitted            695 reasoning chars, clean answer          0/2 leaked
      //   thinking: true     802 reasoning chars, clean answer
      //   thinking: false      0 reasoning chars, answer BEGINS "</think>"   4/4 leaked
      // The flag works — it does turn reasoning off — but it leaves the chat template in a state
      // that emits the closing think tag into CONTENT. Deterministic, every call.
      //
      // It is not only cosmetic. Session 40dbcb5f shipped a user-facing answer that opened
      // `</think>\n\n<|DSML|tool_calls>\n<|DSML|invoke name="share_finding">` — ~490 characters of
      // DeepSeek's internal tool markup as prose, from `researcher`, which declares
      // enableThinking:false. The same malformed template state that leaks the tag also renders a
      // tool call as text instead of emitting tool_calls. 26 of the 49 configured agents declare
      // enableThinking:false, so on this model that was more than half the swarm, on every call.
      //
      // Omitting the kwarg gives the model's default, which IS deliberation — so a thinking-off
      // agent loses the speed it asked for and keeps a correct answer. That is the right way round:
      // this family exposes no graded effort here (reasoningEffort is dropped below), so there is no
      // cheaper rung to fall back to, and a corrupted deliverable costs more than a slower one.
      // Revisit if a llama.cpp build fixes the template; the measurement above is the check.
      const key = thinking.toggleKey ?? "enable_thinking";
      const pinned = cfg.reasoningEffort;
      const pinVetoesTheOffSwitch = pinned !== undefined && (thinking.vetoLevels ?? []).includes(pinned);
      const thinkingOff = pinned === "none" || (cfg.enableThinking === false && !pinVetoesTheOffSwitch);
      const flagWouldContradictTheVeto = cfg.enableThinking === false && pinVetoesTheOffSwitch;
      const sendFlag = cfg.enableThinking !== undefined
        && !flagWouldContradictTheVeto
        && (cfg.enableThinking || thinking.sendOff !== false);
      return {
        ...(sendFlag ? { chatTemplateKwargs: { [key]: cfg.enableThinking === true } } : {}),
        ...(thinkingOff && thinking.offEffort ? { reasoningEffort: thinking.offEffort } : {}),
      };
    }
    default:
      return {};
  }
}

/**
 * Fold the message list into the one shape every chat template accepts: at most one
 * system message, and only at the head.
 *
 * The turn assembly emits the system prompt as roughly ten separate system messages and
 * appends more mid-conversation as steering directives. That is legal OpenAI Chat
 * Completions and most servers accept it — but a chat template is free to be stricter,
 * and several are. Qwen3's raises `System message must be at the beginning` on the
 * SECOND system message, because only index 0 is `loop.first`. Measured against a live
 * LM Studio host: one leading system message returns 200, two return 400, and a system
 * message after a user message returns 400. So on such a model every single turn fails
 * before the agent does anything, and the operator sees "LLM error" with a Jinja stack
 * trace — a total outage presented as a template bug.
 *
 * Both mappings are already settled in this codebase: the Anthropic provider merges the
 * leading run into its top-level system parameter and delivers a mid-conversation system
 * message as user-turn context (`anthropic.ts`). This applies the same two rules here,
 * so the two providers no longer disagree about what a system message means.
 *
 * Deliberately NOT keyed on a model-family list. Which templates are strict is not
 * knowable up front and the list would be permanently incomplete; the folded shape is
 * accepted by the strict ones and identical in content for the lenient ones, so there is
 * nothing to detect.
 */
function foldSystemMessages(messages: readonly LLMMessage[]): LLMMessage[] {
  let leading = 0;
  while (leading < messages.length && messages[leading]!.role === "system") leading += 1;

  const head: LLMMessage[] = [];
  if (leading > 0) {
    const merged = messages
      .slice(0, leading)
      .map((message) => (typeof message.content === "string" ? message.content.trim() : ""))
      .filter(Boolean)
      .join("\n\n");
    // A run of system messages that is entirely empty leaves no head at all, rather than
    // an empty system message some servers reject outright.
    if (merged) head.push({ role: "system", content: merged });
  }

  const tail = messages.slice(leading).map((message) =>
    message.role === "system"
      // Mid-conversation steering, delivered as user-turn context. Position is preserved
      // rather than merged into the head: these directives are written to be the most
      // recent instruction the model has seen, and hoisting them to the top would
      // silently invert that.
      ? ({ ...message, role: "user" } as LLMMessage)
      : message,
  );

  return [...head, ...tail];
}

export function normalizeMessagesForModel(
  messages: readonly LLMMessage[],
  providerModel: string,
): ChatCompletionMessageParam[] {
  const folded = foldSystemMessages(messages);
  const cloned = folded.map((message) => ({ ...message })) as ChatCompletionMessageParam[];
  if (resolveModelProfile(providerModel).systemMessages !== "in-first-user") return cloned;
  // Gemma has no system role at all (its profile says "in-first-user"), so it needs the stronger transform below; it reads
  // the ORIGINAL list because folding has already collapsed the leading run it counts.
  messages = folded;

  const leadingSystemPrompts: string[] = [];
  let leadingSystemCount = 0;
  for (const message of messages) {
    if (message.role !== "system") break;
    leadingSystemCount += 1;
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (content) leadingSystemPrompts.push(content);
  }

  if (leadingSystemCount === 0 || leadingSystemPrompts.length === 0) return cloned;

  const normalized = cloned.slice(leadingSystemCount);
  const instructionBlock = `${GEMMA_INSTRUCTION_PREAMBLE}\n\n${leadingSystemPrompts.join("\n\n")}`;
  // The first REAL user message: an earlier-conversation summary is user-role too, and folded into
  // it the instructions read "Current request or continuation: [EARLIER CONVERSATION …]".
  const firstUserIndex = normalized.findIndex((message) => message.role === "user"
    && typeof message.content === "string"
    && !message.content.startsWith(EARLIER_CONVERSATION_SUMMARY_MARKER));

  if (firstUserIndex >= 0) {
    const firstUser = normalized[firstUserIndex]!;
    const currentContent = typeof firstUser.content === "string" ? firstUser.content.trim() : "";
    normalized[firstUserIndex] = {
      ...firstUser,
      content: currentContent
        ? `${instructionBlock}\n\nCurrent request or continuation:\n${currentContent}`
        : instructionBlock,
    } as ChatCompletionMessageParam;
    return normalized;
  }

  return [{ role: "user", content: instructionBlock }, ...normalized];
}

export interface ChatProvider {
  checkHealth(): Promise<{ healthy: boolean; loadedModel?: string; error?: string }>;
  verifyToolCallSupport(modelId: string): Promise<boolean>;
  /** `options` is optional: toolChoice, per-call thinking controls and a per-call
   *  max_tokens ceiling apply on both completion paths. NOT the streaming bag — a
   *  non-streaming call has no mid-stream, so guardReasoningBurn would be inert here. */
  complete(messages: LLMMessage[], tools: LLMToolDef[], signal?: AbortSignal, options?: CompletionCallOptions): Promise<LLMResponse>;
  /** Optional: a complete()-shaped result obtained by consuming the streaming
   *  endpoint and accumulating deltas. Callers that want live token-progress
   *  (provider activity monitor) and the per-chunk inactivity abort on otherwise
   *  non-streaming calls prefer this when present, falling back to complete(). */
  completeViaStream?(messages: LLMMessage[], tools: LLMToolDef[], signal?: AbortSignal, options?: CompletionCallOptions): Promise<LLMResponse>;
  stream(messages: LLMMessage[], tools: LLMToolDef[], signal?: AbortSignal, options?: StreamCallOptions): AsyncGenerator<StreamChunk>;
  embed(texts: string[], model: string): Promise<Float32Array[]>;
  isHealthy(): boolean;
}

export class LMStudioProvider {
  private client: OpenAI;
  private modelConfig: ModelConfig;
  private baseUrl: string;
  private healthy = false;
  private lastHealthCheck = 0;
  private configuredMaxRetries: number;
  private streamRetryBaseDelayMs: number;
  private requestTimeoutMs: number;
  /** Per-agent total-stream backstop, resolved from the ModelConfig (see resolveStreamTotalCapMs). */
  private readonly maxStreamTotalMs: number;
  private loadedModel?: string;
  private lastError?: string;
  private requestCount = 0;
  private successCount = 0;
  private failureCount = 0;
  private latencyTotalMs = 0;
  private latencySamples = 0;
  private lastLatencyMs?: number;
  private lastUsedAt?: string;
  private lastSuccessAt?: string;
  private lastFailureAt?: string;
  private lastHealthCheckLatencyMs?: number;

  constructor(baseUrl: string, apiKey: string, modelConfig: ModelConfig, options: LMStudioProviderOptions = {}) {
    this.baseUrl = baseUrl;
    this.modelConfig = modelConfig;
    this.configuredMaxRetries = Math.max(0, options.maxRetries ?? 1);
    this.streamRetryBaseDelayMs = Math.max(0, options.streamRetryBaseDelayMs ?? 1_000);
    this.requestTimeoutMs = computeOpenAICompatibleRequestTimeoutMs(modelConfig, options.timeoutMs);
    // Same derivation shape as requestTimeoutMs above: read off the ModelConfig, not
    // off the endpoint options, because the backstop is a property of the AGENT's run,
    // not of the endpoint.
    this.maxStreamTotalMs = resolveStreamTotalCapMs(modelConfig);
    this.client = new OpenAI({
      baseURL: baseUrl,
      apiKey: apiKey,
      timeout: this.requestTimeoutMs,
      maxRetries: 0, // We handle retries manually
      // Use Node's native fetch (undici) instead of the SDK default (node-fetch@2).
      // node-fetch@2 drops the idle connection during a large prompt's long,
      // byte-silent PREFILL and surfaces ERR_STREAM_PREMATURE_CLOSE (~4s), killing
      // the turn; native fetch holds the identical ~28s prefill against LM Studio
      // (verified: a 29K-token streaming call from inside the gateway container).
      // Native fetch, but routed through providerDispatcher so undici's default
      // 300s bodyTimeout cannot pre-empt this file's own per-chunk stall guard.
      // No redirect is followed: the body goes only to the judged host (providers/endpoint-policy.ts).
      fetch: (async (input: unknown, init?: Record<string, unknown>) => {
        const response = await (globalThis.fetch as unknown as (i: unknown, o?: Record<string, unknown>) => Promise<{ status: number; body?: { cancel?: () => Promise<void> } | null }>)(
          input,
          { ...(init ?? {}), dispatcher: providerDispatcher, redirect: "manual" },
        );
        if (response.status >= 300 && response.status < 400) {
          try { await response.body?.cancel?.(); } catch { /* not read */ }
          throw new ModelEndpointRedirectError({ purpose: "chat", baseUrl }, response.status);
        }
        return response;
      }) as unknown as NonNullable<ConstructorParameters<typeof OpenAI>[0]>["fetch"],
    });
  }

  async checkHealth(): Promise<{ healthy: boolean; loadedModel?: string; error?: string }> {
    const startedAt = Date.now();
    try {
      const modelsPage = await Promise.race([
        this.client.models.list(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Health check timeout")), 5000)
        ),
      ]);
      const modelList = modelsPage.data ?? [];
      if (modelList.length === 0) {
        this.healthy = false;
        this.lastHealthCheck = Date.now();
        this.lastHealthCheckLatencyMs = this.lastHealthCheck - startedAt;
        this.lastError = "No models loaded in the configured OpenAI-compatible provider";
        return { healthy: false, error: "No models loaded in the configured OpenAI-compatible provider" };
      }
      const first = modelList[0];
      this.healthy = true;
      this.lastHealthCheck = Date.now();
      this.lastHealthCheckLatencyMs = this.lastHealthCheck - startedAt;
      this.loadedModel = first?.id;
      this.lastError = undefined;
      return { healthy: true, loadedModel: first?.id };
    } catch (err) {
      this.healthy = false;
      this.lastHealthCheck = Date.now();
      this.lastHealthCheckLatencyMs = this.lastHealthCheck - startedAt;
      this.lastError = String(err);
      return { healthy: false, error: String(err) };
    }
  }

  getRuntimeSnapshot(): OpenAICompatibleProviderRuntimeSnapshot {
    return {
      baseUrl: this.baseUrl,
      healthy: this.healthy,
      loadedModel: this.loadedModel,
      lastError: this.lastError,
      requestTimeoutMs: this.requestTimeoutMs,
      configuredMaxRetries: this.configuredMaxRetries,
      requestCount: this.requestCount,
      successCount: this.successCount,
      failureCount: this.failureCount,
      lastLatencyMs: this.lastLatencyMs,
      averageLatencyMs: this.latencySamples > 0 ? Math.round(this.latencyTotalMs / this.latencySamples) : undefined,
      lastUsedAt: this.lastUsedAt,
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastHealthCheckAt: this.lastHealthCheck > 0 ? new Date(this.lastHealthCheck).toISOString() : undefined,
      lastHealthCheckLatencyMs: this.lastHealthCheckLatencyMs,
    };
  }

  /**
   * One audit row per model call: what was asked of the model and what it did.
   *
   * Two of this deployment's costs were re-derived from the client side every time anyone asked —
   * whether a call re-prefilled its prefix, and whether a verdict call thought — and the
   * thinking-off switch shipped in 2066738 was inert on the deployed model for a month with nobody
   * the wiser, because no row recorded what went on the wire against what came back. Here both
   * are on the same row: a re-prefill is a time-to-first-token spike at unchanged promptTokens,
   * and an off-switch that never reached the wire is reasoningTokens > 0 on a call whose
   * `controls` say it was off. The audit log holds no turns since 2026-08-30; this is the row that
   * turns measurements taken once into assertions checked on every turn.
   */
  private auditModelCall(input: {
    modelId: string;
    mode: "complete" | "stream";
    startedAt: number;
    firstTokenAt?: number;
    usage: { promptTokens: number; completionTokens: number; reasoningTokens?: number } | undefined;
    finishReason: string | undefined;
    toolCount: number;
    /** The CALLER-VISIBLE message count — `messages.length`, before normalizeMessagesForModel
     *  folds system turns and withReasoningSystemLine prepends the gpt-oss line. The provider's
     *  own wire array was reported here once, and it meant a different thing from the Anthropic
     *  row's (system hoisted out, same-role turns merged), so the two providers' rows were not
     *  comparable in the one analysis that reads both. */
    messageCount: number;
    /** The extension fields built for THIS request — not recomputed from instance config,
     *  which would report the instance defaults for a call that overrode them per call. */
    extensions: Record<string, unknown> | undefined;
    /** Reasoning characters this provider's parser saw in the response. `reasoningTokens`
     *  is null on every one of the last four days' 196 rows — llama.cpp folds reasoning
     *  into completion_tokens and reports no split — so this is the only reasoning-share
     *  figure the row can carry. 0 means the parser ran and saw none; null means there
     *  was no response to read. */
    reasoningChars: number | null;
    /** Stream only: when the response headers arrived. `startedAt` is the send in both modes,
     *  so `headersMs` is the part of durationMs and ttftMs spent before the server answered at
     *  all. Its presence also marks a stream row measured from the send (see streamOnce). */
    headersAt?: number;
    /** llama-server's own timings for the call, when the server sent them (readServerTimings). */
    timings?: ServerCallTimings;
    /** The head this request sent (folded system text + tool block), hashed: providers/prompt-head.ts. */
    head?: PromptHeadSignature;
    /** The prefill decision for this request (resolveToolCallPrefill); undefined when the feature
     *  does not govern the call, and then the row is exactly what it was before it existed. */
    prefill?: ToolCallPrefillDecision;
  }): void {
    const now = Date.now();
    const ext = input.extensions ?? {};
    const kwargs = ext["chat_template_kwargs"] as Record<string, unknown> | undefined;
    // Attribution from the ambient request context. Without it every row carries a NULL
    // session and model calls can only be tied to a turn by timestamp window — which is
    // exactly how the last audit had to attribute all 435 of them.
    const attribution = currentCallAttribution();
    // Into the turn's own totals too: the turn report counts every agent's calls, not only the
    // orchestrator's (turn-metrics.ts recordTurnModelCall).
    recordTurnModelCall({
      durationMs: now - input.startedAt,
      promptTokens: input.usage?.promptTokens ?? null,
      completionTokens: input.usage?.completionTokens ?? null,
    });
    logAudit("provider_model_call", {
      ...attribution.data,
      model: input.modelId,
      mode: input.mode,
      durationMs: now - input.startedAt,
      ...(input.headersAt !== undefined ? { headersMs: input.headersAt - input.startedAt } : {}),
      ...(input.firstTokenAt !== undefined ? { ttftMs: input.firstTokenAt - input.startedAt } : {}),
      promptTokens: input.usage?.promptTokens ?? null,
      completionTokens: input.usage?.completionTokens ?? null,
      reasoningTokens: input.usage?.reasoningTokens ?? null,
      reasoningChars: input.reasoningChars,
      finishReason: input.finishReason ?? null,
      toolCount: input.toolCount,
      messageCount: input.messageCount,
      controls: {
        reasoningEffort: ext["reasoning_effort"] ?? null,
        enableThinking: kwargs?.["enable_thinking"] ?? kwargs?.["thinking"] ?? null,
        cachePrompt: ext["cache_prompt"] === true,
      },
      // Absent, not empty, when the server sent none: a backend without timings must leave
      // the row exactly as it was.
      ...(input.timings ? { timings: input.timings } : {}),
      // Which head the call carried, so a cold call can be told apart as "the head changed"
      // (a different headHash from the run's previous call) or "the same head was evicted".
      // toolsHash alone separates the orchestrator's forced subsets from its full block.
      ...(input.head
        ? { headHash: input.head.headHash, toolsHash: input.head.toolsHash, systemHash: input.head.systemHash, systemChars: input.head.systemChars }
        : {}),
      // Whether a forced call went out prefilled. A flag that never reaches the wire is this
      // deployment's recurring silent failure (the thinking-off switch above was inert for a
      // month), so a withheld prefill says why: the one retry after a 4xx reads
      // `prefillSkipped: "refusal_retry"` (served, it means the refusal was remembered), a later
      // attempt of that call "refused_in_call", and once a refusal is remembered every forced
      // call to that endpoint reads "endpoint_refused" rather than looking prefilled.
      ...(input.prefill
        ? { prefill: input.prefill.kind, ...(input.prefill.skipped ? { prefillSkipped: input.prefill.skipped } : {}) }
        : {}),
    }, { ...attribution.opts, severity: "info" });
  }

  private recordRequestSuccess(startedAt: number): void {
    const finishedAt = Date.now();
    const latencyMs = finishedAt - startedAt;
    this.requestCount += 1;
    this.successCount += 1;
    this.lastLatencyMs = latencyMs;
    this.latencyTotalMs += latencyMs;
    this.latencySamples += 1;
    this.lastUsedAt = new Date(finishedAt).toISOString();
    this.lastSuccessAt = this.lastUsedAt;
    this.lastError = undefined;
  }

  private recordRequestFailure(startedAt: number, error: unknown): void {
    const finishedAt = Date.now();
    const latencyMs = finishedAt - startedAt;
    this.requestCount += 1;
    this.failureCount += 1;
    this.lastLatencyMs = latencyMs;
    this.lastUsedAt = new Date(finishedAt).toISOString();
    this.lastFailureAt = this.lastUsedAt;
    this.lastError = error instanceof Error ? error.message : String(error);
  }

  /**
   * Build the provider-extension request fields for this model: the thinking
   * controls plus the opt-in llama.cpp/LM Studio prompt-cache reuse.
   *
   * These are spread at the TOP LEVEL of the request body, NOT nested under an
   * `extra_body` key. `extra_body` is a *Python* OpenAI-SDK convenience: that
   * client merges its contents into the top-level JSON before sending, so
   * `extra_body` never appears on the wire. Sending a literal `extra_body`
   * object made the server see one unknown field and drop it, which silently
   * disabled EVERY control in here — the thinking toggle, the reasoning effort,
   * and the prompt-cache reuse. Measured against LM Studio on qwen3.8-27b:
   * top-level `reasoning_effort:"none"` → 0 reasoning chars, the same value
   * nested under `extra_body` → 2323. Keep these top-level.
   */
  /**
   * Learn from a `reasoning_effort` rejection: record it against this endpoint so the retry — and
   * every later call — sends the next rung down instead. Returns true when it recorded one, which
   * also tells the caller this failure is worth retrying.
   */
  private noteReasoningEffortRejection(modelId: string, err: unknown, controlsOverride?: CompletionCallOptions["controls"]): boolean {
    if (!isRejectedReasoningEffortError(err)) return false;
    const requested = resolveThinkingControls(modelId, this.effectiveControls(controlsOverride)).reasoningEffort;
    const sent = requested ? effortForEndpoint(this.baseUrl, requested, modelId) : undefined;
    if (!sent) return false;
    noteRejectedReasoningEffort(this.baseUrl, sent, modelId);
    log.warn({ endpoint: this.baseUrl, model: modelId, value: sent },
      "Endpoint rejected this reasoning_effort for this model — stepping down for the retry and every later call to it");
    return true;
  }

  /** The prefill decision for ONE attempt, on the messages exactly as they go on the wire. Per
   *  attempt, because the rest of a call whose prefilled request was refused goes without it
   *  (suspectToolCallPrefillRefusal, callPrefillRefusal). */
  private toolCallPrefillFor(
    modelId: string,
    wireMessages: readonly ChatCompletionMessageParam[],
    tools: readonly LLMToolDef[],
    options: CompletionCallOptions | undefined,
    callRefusal: CallPrefillRefusal | undefined,
  ): ToolCallPrefillDecision | undefined {
    return resolveToolCallPrefill({
      syntax: toolCallPrefillSyntaxFor(this.modelConfig),
      toolChoice: options?.toolChoice,
      request: options?.prefillToolCall,
      wireMessages,
      toolNames: tools.map((tool) => tool.name),
      endpointRefused: _prefillRefusingEndpoints.has(`${this.baseUrl}|${modelId}`),
      callRefusal,
    });
  }

  /**
   * A failure that may be the prefill's: the request carried one and was answered with a
   * refusal-class 4xx (isToolCallPrefillRefusal). Returns the suspicion, which tells the caller to
   * retry once without the prefill; NOTHING is remembered here. Only a served retry shows the
   * prefill was the cause (rememberToolCallPrefillRefusal). A request that carried no prefill is
   * never blamed on one.
   */
  private suspectToolCallPrefillRefusal(
    modelId: string,
    prefill: ToolCallPrefillDecision | undefined,
    err: unknown,
  ): SuspectedPrefillRefusal | undefined {
    if (!prefill?.kind || !isToolCallPrefillRefusal(err)) return undefined;
    // The server's own words, which the status alone does not carry: the retry's outcome is what
    // decides, and an operator reading this line has to be able to tell a refused opener from
    // anything else a 400 can mean.
    const suspected: SuspectedPrefillRefusal = { kind: prefill.kind, status: (err as { status: number }).status, error: errorText(err) };
    log.warn({ endpoint: this.baseUrl, model: modelId, prefill: suspected.kind, status: suspected.status, error: suspected.error },
      "Endpoint answered a prefilled tool call with a 4xx — retrying the call once without the prefill");
    return suspected;
  }

  /** The retry without the prefill was served, so the prefill is what the endpoint refused:
   *  remember it, and its forced calls go without one from now on (_prefillRefusingEndpoints). */
  private rememberToolCallPrefillRefusal(modelId: string, refusal: SuspectedPrefillRefusal): void {
    const key = `${this.baseUrl}|${modelId}`;
    if (_prefillRefusingEndpoints.has(key)) return;
    _prefillRefusingEndpoints.add(key);
    log.warn({ endpoint: this.baseUrl, model: modelId, prefill: refusal.kind, status: refusal.status, error: refusal.error },
      "Endpoint refused a prefilled tool call and served the same call without it — sending its forced calls without one from now on");
  }

  /**
   * The thinking controls in force for ONE call: the instance ModelConfig with the
   * caller's per-call override laid over it. Only a key the caller actually set wins —
   * an undefined in the bag is "no opinion", so a caller passing `{ reasoningEffort:
   * "none" }` does not silently drop the instance's enableThinking on the floor.
   */
  private effectiveControls(
    override?: CompletionCallOptions["controls"],
  ): { enableThinking?: boolean; reasoningEffort?: ReasoningEffort } {
    return {
      ...(this.modelConfig.enableThinking !== undefined ? { enableThinking: this.modelConfig.enableThinking } : {}),
      ...(this.modelConfig.reasoningEffort !== undefined ? { reasoningEffort: this.modelConfig.reasoningEffort } : {}),
      ...(override?.enableThinking !== undefined ? { enableThinking: override.enableThinking } : {}),
      ...(override?.reasoningEffort !== undefined ? { reasoningEffort: override.reasoningEffort } : {}),
    };
  }

  /**
   * The two halves of one request's thinking decision, resolved TOGETHER: the extension fields
   * the body will carry, and the sampling that has to match them.
   *
   * They used to be resolved apart and they DRIFTED. The sampling read
   * resolveThinkingControls(...).reasoningEffort while the body carried
   * effortForEndpoint(baseUrl, effort), whose ladder steps a refused "none" up to "low". So on
   * an endpoint that had already 400'd on "none" (the older LM Studio build documented at
   * effortForEndpoint) a thinking-OFF call went out with reasoning_effort "low" — thinking ON —
   * carrying the agent's thinking-off low-temperature pin: exactly the near-greedy-with-thinking
   * pairing resolveSamplingForCall exists to refuse, and silently. Called per ATTEMPT, because
   * the ladder can step between attempts of the same call. `temperatureOverride` is a call's
   * own temperature (CompletionCallOptions.temperature), taken in the pin's place and refused
   * where the pin would be.
   */
  private resolveCallShape(
    modelId: string,
    controlsOverride?: CompletionCallOptions["controls"],
    temperatureOverride?: number,
  ): { extensions: Record<string, unknown> | undefined; sampling: RecommendedSampling } {
    const extensions = this.buildProviderExtensions(modelId, controlsOverride);
    const kwargs = extensions?.["chat_template_kwargs"] as Record<string, unknown> | undefined;
    const effort = extensions?.["reasoning_effort"];
    // The toggle under the key this model's profile uses (DeepSeek's is `thinking`).
    const enableThinking = kwargs?.[resolveModelProfile(modelId).thinking.toggleKey ?? "enable_thinking"];
    const wire: WireThinkingView = {
      ...(typeof effort === "string" ? { reasoningEffort: effort as WireEffort } : {}),
      ...(typeof enableThinking === "boolean" ? { enableThinking } : {}),
    };
    const sampling = resolveSamplingForCall(modelId, wire, {
      temperature: typeof temperatureOverride === "number" && Number.isFinite(temperatureOverride) && temperatureOverride >= 0
        ? temperatureOverride
        : this.modelConfig.temperature,
      topP: this.modelConfig.topP,
    });
    if (sampling.ignoredTemperaturePin !== undefined) {
      // Once per process per endpoint|model|pin — see _warnedTemperaturePins for why an
      // instance-scoped latch was one line per delegated run.
      const key = `${this.baseUrl}|${modelId}|${sampling.ignoredTemperaturePin}`;
      if (!_warnedTemperaturePins.has(key)) {
        _warnedTemperaturePins.add(key);
        log.warn(
          { model: modelId, pinnedTemperature: sampling.ignoredTemperaturePin, temperature: sampling.temperature, topP: sampling.topP },
          "temperature pin ignored in thinking mode — the model profile names its own thinking-mode temperature (Qwen documents repetition loops at low temperature with thinking on)",
        );
      }
    }
    const { ignoredTemperaturePin: _ignored, ...wireSampling } = sampling;
    return { extensions, sampling: wireSampling };
  }

  private buildProviderExtensions(
    modelId: string,
    controlsOverride?: CompletionCallOptions["controls"],
  ): Record<string, unknown> | undefined {
    const fields: Record<string, unknown> = {};
    const controls = resolveThinkingControls(modelId, this.effectiveControls(controlsOverride));
    // The profile's own template kwargs, with the thinking toggle laid over them.
    const profileKwargs = resolveModelProfile(modelId).chatTemplateKwargs;
    if (profileKwargs || controls.chatTemplateKwargs) {
      fields["chat_template_kwargs"] = { ...(profileKwargs ?? {}), ...(controls.chatTemplateKwargs ?? {}) };
    }
    if (controls.reasoningEffort) {
      // Stepped down if THIS endpoint has already refused the value for this model (see
      // effortForEndpoint); an older LM Studio takes only xhigh|medium|low, and a 400 must not end a turn.
      const wire = effortForEndpoint(this.baseUrl, controls.reasoningEffort, modelId);
      if (wire) fields["reasoning_effort"] = wire;
    }
    if (this.modelConfig.promptCache) {
      // llama.cpp / LM Studio: reuse the KV cache for the common prompt prefix
      // (the stable ~22KB base system message) instead of re-prefilling it.
      fields["cache_prompt"] = true;
    }
    return Object.keys(fields).length > 0 ? fields : undefined;
  }

  /** Prepend the gpt-oss `Reasoning: <effort>` system line — the only reasoning-
   *  effort control LM Studio honors over the API (it ignores reasoning_effort,
   *  #988). No-op for every other family. */
  private withReasoningSystemLine(
    modelId: string,
    msgs: ChatCompletionMessageParam[],
    controlsOverride?: CompletionCallOptions["controls"],
  ): ChatCompletionMessageParam[] {
    const line = resolveThinkingControls(modelId, this.effectiveControls(controlsOverride)).systemReasoningLine;
    return line ? [{ role: "system", content: line } as ChatCompletionMessageParam, ...msgs] : msgs;
  }

  /** Per-request completion budget. Estimated on the pre-normalisation messages;
   *  foldSystemMessages only merges/relabels, it does not change the byte count, and
   *  withReasoningSystemLine's one extra line is inside the reserve.
   *
   *  KNOWN LIMIT — `this.modelConfig.contextWindow` describes the model the OPERATOR
   *  configured, not necessarily the model this endpoint serves. providers/index.ts
   *  spreads one ModelConfig across every endpoint of a failover chain
   *  (createChatProvider) and overrides only `primary` for the tier ladder
   *  (getChatProviderForTier), so a small routing/fallback model can be handed a budget
   *  derived from the big model's window and ask a server for more than it serves.
   *  While max_tokens was a fixed small constant that was harmless; now it sizes the
   *  request. The fix belongs where the per-endpoint config is built (a per-endpoint
   *  `contextWindow`), not here — this class is handed one number and has no way to
   *  learn the served window without probing the endpoint. */
  private resolveMaxTokens(messages: readonly LLMMessage[], tools: readonly LLMToolDef[], perCallCeiling?: number): number {
    const budget = computeOutputTokenBudget({
      contextWindow: this.modelConfig.contextWindow,
      estimatedPromptTokens: estimatePromptTokensForRequest(messages, tools),
      declaredMaxTokens: this.modelConfig.maxTokens,
    });
    // A caller's ceiling for THIS call only. Same finiteness guard as the declared
    // ceiling: a NaN here would serialise as `max_tokens: null`.
    return typeof perCallCeiling === "number" && Number.isFinite(perCallCeiling) && perCallCeiling > 0
      ? Math.min(budget, Math.floor(perCallCeiling))
      : budget;
  }

  // The OpenAI SDK's `timeout` option has been observed not to fire when
  // LM Studio holds the HTTP connection open without sending data (we saw a
  // single `complete()` call run for 20 min past a 5-min SDK timeout). This
  // wrapper composes the caller's signal with a setTimeout-based abort so
  // every attempt has a true wall-clock ceiling we control.
  //
  // SIGNAL LIFETIME — the composition is AbortSignal.any, deliberately, and the
  // only thing this function cleans up is its own timer.
  //
  // The previous version bridged parent → a LOCAL controller with
  // addEventListener and unhooked it in `finally`. For a non-streaming call that
  // is harmless (the response is fully materialized when `fn` resolves), but at
  // the STREAMING call site `fn` resolves the moment the HTTP stream is OPEN —
  // before a single chunk is read. The unhook therefore ran at chunk zero and
  // orphaned the very controller the SDK was holding (openai v4 core.js
  // fetchWithTimeout reaches the real fetch controller ONLY by listening on
  // `options.signal`). From that instant the turn deadline, an operator STOP and
  // the inactivity timer all aborted a controller with no listeners, and the only
  // thing that could still stop the stream was the total-budget guillotine —
  // which is exactly why run f08195d2's agents died at MAX_STREAM_TOTAL_MS to the
  // millisecond.
  //
  // AbortSignal.any keeps the link alive for the lifetime of the composed signal
  // itself, so there is no un-hook step left that can run too early. Clearing a
  // timer cannot sever anything, so this class of bug has nowhere left to hide.
  private async withHardTimeout<T>(
    parentSignal: AbortSignal | undefined,
    timeoutMs: number,
    fn: (combinedSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeoutAc = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      timeoutAc.abort(new Error(`LLM call exceeded hard timeout of ${timeoutMs}ms`));
    }, timeoutMs);

    const combined = parentSignal
      ? AbortSignal.any([parentSignal, timeoutAc.signal])
      : timeoutAc.signal;

    try {
      return await fn(combined);
    } catch (err) {
      // Distinguish OUR wall-clock timeout from an external/parent cancel so
      // the retry loop can treat it as terminal (a hung provider must not be
      // retried — see ProviderHardTimeoutError).
      if (timedOut && !parentSignal?.aborted) {
        throw new ProviderHardTimeoutError(timeoutMs);
      }
      throw err;
    } finally {
      // ONLY the timer. Disarming the open-phase ceiling must never disarm the
      // caller's ability to abort what the open phase produced.
      clearTimeout(timer);
    }
  }

  async verifyToolCallSupport(modelId: string): Promise<boolean> {
    try {
      const testMessages: ChatCompletionMessageParam[] = [
        { role: "user", content: "Call the test_tool function with x=1." }
      ];
      const tools: ChatCompletionTool[] = [{
        type: "function",
        function: {
          name: "test_tool",
          description: "Test function",
          parameters: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
        }
      }];

      const response = await this.client.chat.completions.create({
        model: modelId,
        messages: testMessages,
        tools,
        tool_choice: "auto",
        max_tokens: 64,
      });

      const hasToolCall = (response.choices[0]?.finish_reason === "tool_calls") ||
                          (response.choices[0]?.message?.tool_calls?.length ?? 0) > 0;
      return hasToolCall;
    } catch {
      return false;
    }
  }

  private parseModelId(providerModel: string): string {
    // "lmstudio/qwen3.5" → we need to ask LM Studio for the loaded model
    // If model specified after slash, use it; otherwise use first loaded model
    const parts = providerModel.split("/");
    return parts.length > 1 ? parts.slice(1).join("/") : providerModel;
  }

  async complete(
    messages: LLMMessage[],
    tools: LLMToolDef[],
    signal?: AbortSignal,
    options?: CompletionCallOptions,
  ): Promise<LLMResponse> {
    const modelId = this.parseModelId(this.modelConfig.primary);
    const openAIMessages = this.withReasoningSystemLine(modelId, normalizeMessagesForModel(messages, modelId), options?.controls);
    const openAITools: ChatCompletionTool[] = tools.map(t => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    const head = wireHeadSignature(openAIMessages, tools);

    let attempt = 0;
    const maxAttempts = this.configuredMaxRetries + 1;
    const retryDelay = 2000;
    // A refused prefill gets ONE retry without it, outside the attempt budget: maxRetries is
    // often 0 here, and the refusal is about the request's shape, which the retry changes. The
    // rest of the call goes without the prefill; the refusal is remembered only if THAT retry is
    // served (see _prefillRefusingEndpoints), so it is dropped on any failure of the retry.
    let prefillRetried = false;
    let suspectedPrefillRefusal: SuspectedPrefillRefusal | undefined;

    while (attempt < maxAttempts) {
      const startedAt = Date.now();
      // Extensions and sampling for THIS attempt, from one helper so they cannot disagree
      // (resolveCallShape): Qwen thinking-on takes the model card's numbers and refuses a
      // temperature pin; thinking-off honours the pin; an explicit topP is never touched.
      // Rebuilt per attempt because a rejected reasoning_effort steps the ladder — and steps
      // the thinking state, which is why the sampling has to be rebuilt with it.
      const { extensions, sampling } = this.resolveCallShape(modelId, options?.controls, options?.temperature);
      const effectiveTemp = sampling.temperature;
      const effectiveTopP = sampling.topP;
      const effectiveTopK = this.modelConfig.topK ?? sampling.topK;
      const effectiveMinP = this.modelConfig.minP ?? sampling.minP;
      // Appended to the wire messages, after the system fold and the gpt-oss line, so neither
      // can touch it. Unasked, `messages` is the very array it always was.
      const prefill = this.toolCallPrefillFor(modelId, openAIMessages, tools, options, callPrefillRefusal(prefillRetried, suspectedPrefillRefusal));
      // In-flight visibility: a non-streaming complete() is a black box (no token
      // deltas), so the monitor can only report how long it has been awaiting a
      // response — but that alone surfaces a remote that's stuck on a 20K-token
      // prompt or hung. (Token-level producing-vs-prefill needs the streaming path.)
      const callId = beginProviderCall({ model: modelId, mode: "complete" });
      try {
        // `requestTimeoutMs` is a SILENCE budget — the streaming path re-arms it on every
        // chunk. This path has no chunks, so the same number becomes a bound on the whole
        // generation, and at the configured 30 s→600 s floor that is far too tight for the
        // calls that land here: the progress judge, the rescue prompts and the forced
        // timeout synthesis. A terminal ProviderHardTimeoutError on those discards exactly
        // the evidence they exist to preserve. Floored at 15 min (the same
        // MAX_PROVIDER_TIMEOUT_MS this deployment already tolerates for silence) so a truly
        // hung remote still ends, and still `+5000` so the SDK's own timeout wins the race
        // and reports the more specific error.
        const hardTimeoutMs = Math.max(this.requestTimeoutMs, MAX_PROVIDER_TIMEOUT_MS) + 5000;
        const response = await this.withHardTimeout(signal, hardTimeoutMs, (s) => this.client.chat.completions.create(
          {
            model: modelId,
            messages: prefill?.message ? [...openAIMessages, prefill.message] : openAIMessages,
            tools: openAITools.length > 0 ? openAITools : undefined,
            // Same default and the same per-call override as the streaming path: the
            // forced-tool-call callers (options.toolChoice "required") land on BOTH.
            tool_choice: openAITools.length > 0 ? (options?.toolChoice ?? "auto") : undefined,
            // llama.cpp's grammar, only when asked; it replaces the schema, which llama-server
            // refuses beside it (CompletionCallOptions.grammar).
            ...(options?.grammar ? { grammar: options.grammar } : {}),
            ...(options?.responseFormat && !options.grammar
              ? {
                  response_format: {
                    type: "json_schema",
                    json_schema: {
                      name: options.responseFormat.name,
                      schema: options.responseFormat.schema,
                      strict: options.responseFormat.strict ?? true,
                    },
                  },
                }
              : {}),
            // Only when asked: an unasked call's body is byte-for-byte what it was.
            ...(options?.logprobs
              ? {
                  logprobs: true,
                  ...(typeof options.topLogprobs === "number" && Number.isFinite(options.topLogprobs) && options.topLogprobs > 0
                    ? { top_logprobs: Math.floor(options.topLogprobs) }
                    : {}),
                }
              : {}),
            temperature: effectiveTemp,
            max_tokens: this.resolveMaxTokens(messages, tools, options?.maxTokens),
            ...(effectiveTopP !== undefined && { top_p: effectiveTopP }),
            ...(effectiveTopK !== undefined && { top_k: effectiveTopK }),
            ...(effectiveMinP !== undefined && { min_p: effectiveMinP }),
            ...(sampling.presencePenalty !== undefined && { presence_penalty: sampling.presencePenalty }),
            ...((options?.repeatPenalty ?? this.modelConfig.repeatPenalty) !== undefined && { repeat_penalty: options?.repeatPenalty ?? this.modelConfig.repeatPenalty }),
            ...(this.modelConfig.seed !== undefined && { seed: this.modelConfig.seed }),
            // Provider extensions (thinking controls + prompt-cache reuse) go at the
            // TOP LEVEL — `extra_body` is a Python-SDK client-side concept and never
            // appears on the wire, so nesting them there silently dropped all of them.
            // Outer cast suppresses the unknown-property error.
            ...(extensions ?? {}),
          } as Parameters<typeof this.client.chat.completions.create>[0],
          { signal: s, headers: { [AFFINITY_HEADER]: conversationAffinityKey(messages) } }
        )) as ChatCompletion;
        endProviderCall(callId);

        const choice = response.choices[0];
        if (!choice) throw new Error("Empty response from OpenAI-compatible provider");

        // `reasoning_content` is an LM Studio / vLLM extension for thinking
        // models — not in the OpenAI SDK types, so read it via a cast. Also
        // strips any inline <think> blocks out of the answer content. Split
        // BEFORE the audit row so the row can carry the reasoning length.
        const reasoningField = (choice.message as { reasoning_content?: string }).reasoning_content;
        const split = splitReasoning(choice.message.content, reasoningField);

        const toolCalls = (choice.message.tool_calls ?? []).filter(tc => "function" in tc).map(tc => ({
          id: tc.id,
          name: tc.function.name,
          arguments: (() => {
            const rawArgs = tc.function.arguments;
            // An empty argument body is a no-argument call (→ {}), not a parse
            // error — reserve the _parse_error sentinel for non-empty malformed JSON.
            if (!rawArgs || !rawArgs.trim()) return {} as Record<string, unknown>;
            const salvaged = salvageToolCallArguments(rawArgs);
            if (salvaged) return salvaged;
            log.warn({ toolName: tc.function.name, rawArgs: rawArgs.slice(0, 200) }, "Failed to parse tool call arguments");
            return { _parse_error: true, _raw: rawArgs } as Record<string, unknown>;
          })(),
        }));

        this.recordRequestSuccess(startedAt);
        // Served without the prefill, after the prefilled request was refused: the prefill was the cause.
        if (suspectedPrefillRefusal) this.rememberToolCallPrefillRefusal(modelId, suspectedPrefillRefusal);
        {
          const reasoningTokens = reasoningTokensOf(response.usage);
          this.auditModelCall({
            modelId,
            mode: "complete",
            startedAt,
            usage: {
              promptTokens: response.usage?.prompt_tokens ?? 0,
              completionTokens: response.usage?.completion_tokens ?? 0,
              ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            },
            finishReason: choice.finish_reason ?? undefined,
            toolCount: openAITools.length,
            messageCount: messages.length,
            extensions,
            reasoningChars: split.reasoning?.length ?? 0,
            // Not in the SDK's types; the SDK hands the parsed body through, so it is there
            // whenever llama-server sent it.
            timings: readServerTimings((response as { timings?: unknown }).timings),
            head,
            prefill,
          });
        }

        return {
          content: split.content,
          ...(split.reasoning ? { reasoning: split.reasoning } : {}),
          tool_calls: toolCalls,
          usage: {
            promptTokens: response.usage?.prompt_tokens ?? 0,
            completionTokens: response.usage?.completion_tokens ?? 0,
            totalTokens: response.usage?.total_tokens ?? 0,
          },
          finishReason: choice.finish_reason ?? "stop",
          // The provider's own budget stop, as opposed to the fabricated "length"
          // completeViaStream sets when it salvages a cut stream.
          ...(choice.finish_reason === "length" ? { truncatedBy: "output_budget" as const } : {}),
          ...(options?.logprobs ? (() => {
            const logprobs = readChoiceLogprobs((choice as { logprobs?: unknown }).logprobs);
            return logprobs ? { logprobs } : {};
          })() : {}),
        };
      } catch (err: unknown) {
        endProviderCall(callId);
        // A CALLER CANCEL IS NOT A PROVIDER FAILURE.
        //
        // This path could not tell "the caller aborted me on purpose" from "the remote broke":
        // every abort ran recordRequestFailure (failureCount + lastError on this instance, which
        // is what the health snapshot and the failover breaker read) and logged
        // "OpenAI-compatible completion failed" at ERROR. The speculative source-sensitivity
        // classifier aborts on the commonest turn shapes there are — an evidence-reuse follow-up,
        // a document-grounded turn — so the routing-tier instance collected a fake failure and an
        // error row per turn. The streaming path already treats its own cancel as a distinct
        // outcome (an audit row with finishReason "aborted", no error log); this brings the
        // non-streaming path to the same reading of the event, and additionally keeps the health
        // counters clean, because nothing about a cancel says the remote is unwell.
        // The throw is unchanged — the caller still sees the failure it aborted for.
        // THE ROW IS WRITTEN ON EVERY OUTCOME, NOT ONLY ON THE ONES THAT RETURNED.
        //
        // This catch used to leave no provider_model_call row at all, so every latency and
        // reasoning percentile read off this path counted survivors only — the exact bias the
        // September audit found when the openai SDK laundered caller aborts into clean stops,
        // and the one the sibling fix has just closed on the Anthropic provider. The streaming
        // path already writes an "aborted" row (see streamOnce's abort branch); this brings the
        // non-streaming path to the same reading. Usage is undefined here because a call that
        // threw reported none — the DURATION is the figure that was being lost.
        const auditFailure = (finishReason: "aborted" | "error"): void => {
          this.auditModelCall({
            modelId,
            mode: "complete",
            startedAt,
            usage: undefined,
            finishReason,
            toolCount: openAITools.length,
            messageCount: messages.length,
            extensions,
            reasoningChars: null,
            head,
            prefill,
          });
        };
        if (signal?.aborted) {
          auditFailure("aborted");
          log.debug({ err, attempt, model: modelId }, "OpenAI-compatible completion cancelled by the caller");
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`OpenAI-compatible request failed (model: ${modelId}): ${msg}`);
        }
        auditFailure(err instanceof ProviderHardTimeoutError ? "aborted" : "error");
        this.recordRequestFailure(startedAt, err);
        this.noteReasoningEffortRejection(modelId, err, options?.controls);
        // A hard-timeout is terminal: retrying a hung/too-slow provider only
        // multiplies the wall-clock hang (e.g. 4 × 5-min = 20-min delegation).
        // Surface it immediately so the orchestrator can fall back or synthesize.
        if (err instanceof ProviderHardTimeoutError) {
          log.error({ attempt, timeoutMs: err.timeoutMs, model: modelId }, "OpenAI-compatible completion hit hard timeout — not retrying");
          throw err;
        }
        // The retry without the prefill failed too, so it does not show the prefill was the cause.
        suspectedPrefillRefusal = undefined;
        // No delay: the refusal was immediate and the retry is a different request.
        if (!prefillRetried) {
          suspectedPrefillRefusal = this.suspectToolCallPrefillRefusal(modelId, prefill, err);
          if (suspectedPrefillRefusal) {
            prefillRetried = true;
            continue;
          }
        }
        attempt++;
        // (`signal?.aborted` used to be an OR here; the cancel branch above now owns that case,
        // so what is left is the retry budget.)
        if (attempt >= maxAttempts) {
          log.error({ err, attempt, model: modelId }, "OpenAI-compatible completion failed");
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`OpenAI-compatible request failed (model: ${modelId}): ${msg}`);
        }
        log.warn({ err, attempt, retryDelay }, "OpenAI-compatible request failed — retrying once");
        await new Promise(r => setTimeout(r, retryDelay));
      }
    }

    throw new Error("OpenAI-compatible completion failed after max retries");
  }

  /**
   * A complete()-shaped result obtained by consuming the streaming endpoint and
   * accumulating the deltas into one LLMResponse. Used by the sub-agent loop so
   * the long research/synthesis calls get (a) live token progress for the
   * provider activity monitor — telling "producing" from "stuck on the prompt"
   * from "stalled" — and (b) the per-chunk inactivity abort that stream()
   * enforces, which the plain non-streaming complete() lacks. The output shape
   * matches complete(): reasoning is already de-thought by stream(), so we only
   * concatenate the deltas. No internal retry — a hung/slow remote should surface
   * (mirrors complete()'s hard-timeout-is-terminal policy).
   */
  async completeViaStream(
    messages: LLMMessage[],
    tools: LLMToolDef[],
    signal?: AbortSignal,
    options?: CompletionCallOptions,
  ): Promise<LLMResponse> {
    let content = "";
    const reasoningParts: string[] = [];
    const toolBuffers = new Map<string, { id: string; name: string; args: string }>();
    const toolOrder: string[] = [];
    let finishReason = "stop";
    let truncatedBy: LLMResponse["truncatedBy"];
    let usage: LLMUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    try {
      // guardReasoningBurn is set HERE and only here: this is the path that salvages,
      // so a mid-stream abort keeps everything already produced.
      for await (const chunk of this.stream(messages, tools, signal, { ...options, guardReasoningBurn: true })) {
        // Second consumer-side abort check (streamOnce has the first). This is the
        // last loop between the transport and the caller, so it is the backstop
        // that holds even if a provider implementation of stream() has neither a
        // live signal nor its own check. The throw lands in the catch below, where
        // the SAME classification runs: DeadlineAbort → salvage, operator → rethrow.
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error(`LLM stream aborted by the caller: ${String(signal.reason)}`);
        }
        switch (chunk.type) {
          case "text_delta":
            content += chunk.content ?? "";
            break;
          case "reasoning_delta":
            if (chunk.content) reasoningParts.push(chunk.content);
            break;
          case "tool_call_start": {
            const id = chunk.toolCallId ?? `tc_${toolOrder.length}`;
            if (!toolBuffers.has(id)) {
              toolBuffers.set(id, { id, name: chunk.toolName ?? "", args: "" });
              toolOrder.push(id);
            }
            break;
          }
          case "tool_call_delta": {
            const buf = chunk.toolCallId ? toolBuffers.get(chunk.toolCallId) : undefined;
            if (buf) buf.args += chunk.argumentsDelta ?? "";
            break;
          }
          case "done":
            finishReason = chunk.finishReason ?? finishReason;
            // The provider's OWN "length" — the request's max_tokens was reached.
            // Distinct from the fabricated "length" the salvage path below sets.
            if (finishReason === "length") truncatedBy = "output_budget";
            if (chunk.usage) usage = chunk.usage;
            break;
        }
      }
    } catch (err) {
      // SALVAGE. A stream that produced real work and THEN died must not throw the
      // work away. Observed: a content_writer run emitted 278 chunks, went quiet
      // inside a reasoning block, and the transport killed it — the whole turn was
      // reported as an error with 4 useful iterations discarded.
      //
      // If nothing was produced there is nothing to salvage and the error is the
      // honest result. If there IS content or a tool call, return it with a
      // finishReason the callers already understand as incomplete: the iteration
      // loop can act on a recovered tool call, the QA and artifact gates can judge
      // recovered text, and the loop detector can still catch a genuine repeat.
      // Throwing here removes every one of those chances.
      // An operator cancel is NOT a salvage case — the user asked for it to stop, so
      // the abort must propagate. Only a failure the caller did not ask for
      // (transport drop, provider stall) salvages.
      // A DEADLINE abort is not an operator cancel: the run hit its own wall clock,
      // and with no token ceiling that deadline is now the ONLY bound — so it fires
      // routinely on healthy long generations, and discarding their output would
      // convert every long run into a total loss.
      // A BURN abort is the same case one step earlier: this provider stopped a
      // generation that was producing nothing but chain-of-thought. The reasoning is
      // still the only evidence the run leaves behind, so it salvages exactly as a
      // deadline does — and it is never an operator cancel, so the check below cannot
      // mistake it for one (the caller's signal is untouched; streamAc carried it).
      const burned = isReasoningBurnAbort(err);
      const operatorCancelled = signal?.aborted === true && !isDeadlineAbort(signal.reason);
      const salvageable = content.trim().length > 0 || toolOrder.length > 0 || reasoningParts.length > 0;
      if (!salvageable || operatorCancelled) throw err;
      log.warn({
        err: err instanceof Error ? err.message : String(err),
        contentChars: content.length,
        toolCalls: toolOrder.length,
        reasoningChars: reasoningParts.join("").length,
        reasoningBurn: burned,
      }, "Stream failed after producing content — salvaging the partial result instead of failing the turn");
      // Usage arrives only in the final empty-choices chunk, which a cut stream never
      // reaches — so a salvaged run reported completionTokens: 0, and the cost
      // aggregator (observability/cost.ts prices promptTokens and completionTokens
      // SEPARATELY) under-reported the call to nothing.
      //
      // Both sides are reconstructed, not just the completion side: leaving
      // promptTokens at 0 would keep totalTokens wrong by the whole prompt — on a
      // 28k-token prompt that is a 3-4x under-count of the call, repeated on every
      // salvaged iteration, silently keeping a run under its budget threshold. The
      // prompt is estimated with the same heuristic resolveMaxTokens already used to
      // size this very request, so the two numbers at least agree with each other.
      //
      // `estimated: true` marks the whole record as reconstructed so downstream cost
      // code can tell metered numbers from inferred ones, and `reasoningTokens`
      // preserves the discriminator the old `completionTokens === 0` accidentally
      // provided: a run that emits ONLY chain-of-thought and never a tool call is
      // stalled, not progressing, and a stall check must be able to see that
      // (agent/progress-verifier.ts isHardStall reads the completion counter alone).
      if (usage.completionTokens === 0 || usage.promptTokens === 0) {
        const reasoningChars = reasoningParts.join("").length;
        const outputChars = content.length
          + toolOrder.reduce((sum, id) => sum + (toolBuffers.get(id)?.args.length ?? 0), 0);
        const estimatedReasoning = Math.ceil(reasoningChars / PROMPT_ESTIMATE_CHARS_PER_TOKEN);
        const completionTokens = usage.completionTokens > 0
          ? usage.completionTokens
          : estimatedReasoning + Math.ceil(outputChars / PROMPT_ESTIMATE_CHARS_PER_TOKEN);
        const promptTokens = usage.promptTokens > 0
          ? usage.promptTokens
          : estimatePromptTokensForRequest(messages, tools);
        usage = {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          estimated: true,
          reasoningTokens: Math.min(estimatedReasoning, completionTokens),
        };
      }
      truncatedBy = burned ? "reasoning_burn" : isDeadlineAbort(signal?.reason) ? "deadline" : "transport";
      finishReason = "length";
    }

    const tool_calls = toolOrder.map((id) => {
      const buf = toolBuffers.get(id)!;
      let args: Record<string, unknown>;
      if (!buf.args.trim()) {
        args = {};
      } else {
        const salvaged = salvageToolCallArguments(buf.args);
        if (salvaged) {
          args = salvaged;
        } else {
          log.warn({ toolName: buf.name, rawArgs: buf.args.slice(0, 200) }, "Failed to parse streamed tool call arguments");
          args = { _parse_error: true, _raw: buf.args };
        }
      }
      return { id: buf.id, name: buf.name, arguments: args };
    });

    const reasoning = reasoningParts.join("").trim();
    return {
      content: content.length > 0 ? content : null,
      ...(reasoning ? { reasoning } : {}),
      tool_calls,
      usage,
      finishReason,
      ...(truncatedBy ? { truncatedBy } : {}),
    };
  }

  /**
   * Streaming completion with transient-drop resilience. A connection that drops
   * DURING prefill (the long, byte-silent window before the first token on a
   * large prompt) surfaces as "Premature close" and would otherwise kill the
   * whole turn, because — unlike complete() — the streaming path had no retry.
   * We retry ONLY when nothing has been yielded yet (so the consumer never sees
   * duplicated content) and the error is a connection-level drop (not our
   * hard-timeout / inactivity stall, and not an intentional cancel).
   */
  async *stream(
    messages: LLMMessage[],
    tools: LLMToolDef[],
    signal?: AbortSignal,
    options?: StreamCallOptions
  ): AsyncGenerator<StreamChunk> {
    // A transient CONNECTION drop is always worth one retry, independent of
    // configuredMaxRetries (which governs semantic/API retries and is often 0 on
    // the slow local model). So floor the budget at 2 attempts.
    const maxAttempts = Math.max(2, this.configuredMaxRetries + 1);
    const modelId = this.parseModelId(this.modelConfig.primary);
    let prefillRetried = false;
    let suspectedPrefillRefusal: SuspectedPrefillRefusal | undefined;
    for (let attempt = 1; ; attempt++) {
      let yielded = 0;
      // Where this attempt stands with the call's own refused prefill, and — recorded by
      // streamOnce before it sends — what its request carried.
      const prefillAttempt: StreamPrefillAttempt = { callRefusal: callPrefillRefusal(prefillRetried, suspectedPrefillRefusal) };
      try {
        for await (const chunk of this.streamOnce(messages, tools, signal, options, prefillAttempt)) {
          yielded++;
          yield chunk;
        }
        // SERVED TO THE END without the prefill, after the prefilled request was refused: the
        // prefill was the cause. Not at the first chunk — a retry cut mid-stream was not served,
        // and a stream counts as served here where the failover chain counts it (markSuccess).
        if (suspectedPrefillRefusal) this.rememberToolCallPrefillRefusal(modelId, suspectedPrefillRefusal);
        return;
      } catch (err) {
        // The retry without the prefill failed too, so it does not show the prefill was the cause.
        suspectedPrefillRefusal = undefined;
        // A REFUSED PREFILL IS RETRIED ONCE, WITHOUT IT. llama-server refuses a request before any
        // chunk (HTTP 4xx; in streaming mode its first error goes out as a plain response), so
        // nothing was yielded. The retry is not one of the drop budget's attempts: an endpoint
        // that refused the prefill and then drops the connection still gets its transient-drop
        // retry, without the prefill, as the rest of the call is.
        if (yielded === 0 && !prefillRetried && !signal?.aborted) {
          suspectedPrefillRefusal = this.suspectToolCallPrefillRefusal(modelId, prefillAttempt.sent, err);
          if (suspectedPrefillRefusal) {
            prefillRetried = true;
            attempt -= 1;
            continue;
          }
        }
        const effortRejected = this.noteReasoningEffortRejection(this.parseModelId(this.modelConfig.primary), err, options?.controls);
        if (yielded === 0 && attempt < maxAttempts && !signal?.aborted && (effortRejected || isRetryableStreamError(err))) {
          const delayMs = effortRejected ? 0 : streamRetryDelayMs(attempt, this.streamRetryBaseDelayMs);
          log.warn(
            { err: String(err), model: this.parseModelId(this.modelConfig.primary), attempt, maxAttempts, delayMs },
            "transient stream drop before first chunk — retrying",
          );
          if (delayMs > 0) await waitUnlessAborted(delayMs, signal);
          if (signal?.aborted) throw err;
          continue;
        }
        throw err;
      }
    }
  }

  private async *streamOnce(
    messages: LLMMessage[],
    tools: LLMToolDef[],
    signal?: AbortSignal,
    options?: StreamCallOptions,
    prefillAttempt?: StreamPrefillAttempt,
  ): AsyncGenerator<StreamChunk> {
    const modelId = this.parseModelId(this.modelConfig.primary);
    const openAIMessages = this.withReasoningSystemLine(modelId, normalizeMessagesForModel(messages, modelId), options?.controls);
    const openAITools: ChatCompletionTool[] = tools.map(t => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    const head = wireHeadSignature(openAIMessages, tools);
    // As in complete(): after the system fold and the gpt-oss line, decided per attempt.
    const prefill = this.toolCallPrefillFor(modelId, openAIMessages, tools, options, prefillAttempt?.callRefusal);
    if (prefillAttempt) prefillAttempt.sent = prefill;

    // Same per-attempt shape as complete() — see resolveCallShape. streamOnce IS the attempt
    // (stream() re-enters it on a retry), so building here rebuilds both halves after a
    // reasoning_effort rejection has stepped the ladder. The extensions are handed to the
    // audit row unchanged, so the row reports what THIS call sent rather than instance defaults.
    const { extensions, sampling } = this.resolveCallShape(modelId, options?.controls, options?.temperature);
    const streamEffectiveTemp = sampling.temperature;
    const streamEffectiveTopP = sampling.topP;
    const streamEffectiveTopK = this.modelConfig.topK ?? sampling.topK;
    const streamEffectiveMinP = this.modelConfig.minP ?? sampling.minP;

    // The hardTimeout here only guards the initial `create()` call (opening
    // the HTTP stream). Per-chunk inactivity is enforced below so a hung
    // mid-stream connection can't tie up the turn indefinitely.
    //
    // streamAc carries the PROVIDER-side aborts (total-budget cap, inactivity
    // stall); it is composed with the caller's signal exactly once, and that
    // composed signal is what reaches the SDK and stays linked for the whole
    // life of the stream. Composed with AbortSignal.any rather than a hand-rolled
    // listener pair for the reason spelled out on withHardTimeout: there is then
    // no un-hook step that a `finally` can run at the wrong moment and leave the
    // caller unable to stop an open stream.
    const streamAc = new AbortController();
    const streamSignal = signal ? AbortSignal.any([signal, streamAc.signal]) : streamAc.signal;

    // THE CLOCK STARTS AT THE SEND, as complete()'s does.
    //
    // It used to start below, once create() had returned, and create() returns only when the
    // response headers have arrived. Whatever the server did before answering at all (llama-swap
    // routing the request or loading a model, a wait for a free slot) fell outside this row's
    // durationMs and ttftMs, while complete() counted it, so the main-turn and sub-agent rows
    // (stream) could not be compared with the classifier and QA rows (complete). Both figures
    // keep their names and now run from the send; `headersMs` is the part before the headers.
    // A stream row that carries headersMs was measured this way, one without it the old way.
    const startedAt = Date.now();
    const createStream = this.client.chat.completions.create.bind(this.client.chat.completions);
    const stream = await this.withHardTimeout(streamSignal, this.requestTimeoutMs + 5000, (s) => createStream(
      {
        model: modelId,
        messages: prefill?.message ? [...openAIMessages, prefill.message] : openAIMessages,
        tools: openAITools.length > 0 ? openAITools : undefined,
        // Default "auto"; callers may force "required" to stop the model from
        // emitting a tool-free prose answer when the turn must orchestrate first
        // (source-sensitive / required-research) — that wasted full draft is a
        // multi-minute cost on the slow local model (audit 5d51862f).
        tool_choice: openAITools.length > 0 ? (options?.toolChoice ?? "auto") : undefined,
        // As in complete(): the grammar only when asked, in the schema's place.
        ...(options?.grammar ? { grammar: options.grammar } : {}),
        ...(options?.responseFormat && !options.grammar
          ? {
              response_format: {
                type: "json_schema",
                json_schema: {
                  name: options.responseFormat.name,
                  schema: options.responseFormat.schema,
                  strict: options.responseFormat.strict ?? true,
                },
              },
            }
          : {}),
        temperature: streamEffectiveTemp,
        max_tokens: this.resolveMaxTokens(messages, tools, options?.maxTokens),
        ...(streamEffectiveTopP !== undefined && { top_p: streamEffectiveTopP }),
        ...(streamEffectiveTopK !== undefined && { top_k: streamEffectiveTopK }),
        ...(streamEffectiveMinP !== undefined && { min_p: streamEffectiveMinP }),
        ...(sampling.presencePenalty !== undefined && { presence_penalty: sampling.presencePenalty }),
        ...((options?.repeatPenalty ?? this.modelConfig.repeatPenalty) !== undefined && { repeat_penalty: options?.repeatPenalty ?? this.modelConfig.repeatPenalty }),
        ...(this.modelConfig.seed !== undefined && { seed: this.modelConfig.seed }),
        // Top-level, not extra_body — see buildProviderExtensions.
        ...(extensions ?? {}),
        stream: true,
        stream_options: { include_usage: true },
      } as Parameters<typeof createStream>[0],
      { signal: s, headers: { [AFFINITY_HEADER]: conversationAffinityKey(messages) } }
    )) as Stream<ChatCompletionChunk>;
    const headersAt = Date.now();

    // `openBraceOwed`: the arguments object of a NAMED-prefilled call is opened by the prefill, and
    // the server does not stream that `{` (see the tool_calls branch below).
    const toolCallBuffers = new Map<number, { id: string; name: string; args: string; openBraceOwed: boolean }>();
    let collectedFinishReason: string | undefined;
    let collectedUsage: StreamChunk["usage"] | undefined;
    let collectedTimings: ServerCallTimings | undefined;
    let firstChunkAt: number | undefined;
    // In-flight visibility: track token progress so the monitor can tell
    // producing (tokens flowing) from prefill (no first token yet) from stalled.
    const callId = beginProviderCall({ model: modelId, mode: "stream" });
    // Inline <think> / <thought> stripping for providers that stream reasoning inside the
    // normal content field rather than a dedicated reasoning_content delta. Holds the close tag
    // of the open block, or null outside one.
    let openReasoningClose: string | null = null;

    // MID-STREAM VISIBILITY. Allocated ONCE and mutated in place — the observer sees
    // this same object on every chunk, which is what keeps the hot path free of
    // per-chunk allocation. Nothing outside this generator could previously learn any
    // of these three numbers until the call returned, which for the measured failure
    // was 20.7 minutes after they stopped being useful.
    const progress: StreamProgress = { reasoningChars: 0, contentChars: 0, toolCallStarted: false, reasoningLoopDetected: false, reasoningRepeatRatio: 0, reasoningDriftDetected: false, reasoningAnchorCoverage: 1 };
    // The task's own vocabulary, taken from the FIRST user turn — that is the request; later
    // user turns are tool results and corrections, which carry their own words.
    const taskAnchors = deriveTaskAnchors(
      String(messages.find((m) => m.role === "user")?.content ?? ""),
    );
    let consecutiveDriftSamples = 0;
    // Bounded tail of reasoning for the content sampler. Never exceeds the window, so the
    // memory held is ~12 KB regardless of how long the generation runs.
    let reasoningTail = "";
    let charsSinceLoopSample = 0;
    const sampleReasoningForLoop = (delta: string): void => {
      if (progress.reasoningLoopDetected || !options?.guardReasoningBurn) return;
      reasoningTail = (reasoningTail + delta).slice(-REASONING_LOOP_WINDOW_CHARS);
      charsSinceLoopSample += delta.length;
      if (charsSinceLoopSample < REASONING_SAMPLE_INTERVAL_CHARS) return;
      charsSinceLoopSample = 0;
      const drift = detectReasoningDrift(taskAnchors, reasoningTail);
      progress.reasoningAnchorCoverage = Math.min(progress.reasoningAnchorCoverage, drift.coverage);
      consecutiveDriftSamples = drift.drifting ? consecutiveDriftSamples + 1 : 0;
      if (consecutiveDriftSamples >= REASONING_DRIFT_SUSTAINED_SAMPLES && !progress.reasoningDriftDetected) {
        progress.reasoningDriftDetected = true;
        log.warn(
          { model: modelId, reasoningChars: progress.reasoningChars, anchorCoverage: Number(drift.coverage.toFixed(3)) },
          "Reasoning has lost the thread — the task's own vocabulary has been absent for several samples",
        );
      }
      const verdict = detectReasoningLoop(reasoningTail);
      progress.reasoningRepeatRatio = Math.max(progress.reasoningRepeatRatio, verdict.repeatRatio);
      if (verdict.looping) {
        progress.reasoningLoopDetected = true;
        log.warn(
          { model: modelId, reasoningChars: progress.reasoningChars, repeatRatio: Number(verdict.repeatRatio.toFixed(3)) },
          "Reasoning is re-treading ground — content sample says this generation is circling",
        );
      }
    };

    // Per-chunk inactivity timer: if the provider stops sending data for
    // longer than the configured request timeout, abort the stream.
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    const armInactivity = () => {
      if (inactivityTimer !== undefined) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        streamAc.abort(new Error(`LLM stream stalled (no chunk in ${this.requestTimeoutMs}ms)`));
      }, this.requestTimeoutMs);
    };
    armInactivity();

    // TOTAL wall-clock cap, separate from the inactivity guard above.
    //
    // armInactivity only catches SILENCE, and it re-arms on every chunk — so a model
    // that streams continuously is never "stalled" no matter how long it runs. A
    // graded-thinking model can talk to itself indefinitely: an observed backend_coder
    // run emitted 97,714 characters of reasoning over 36 MINUTES, called zero tools,
    // and stopped only when the completion budget ran out. Its agent had a 600s turn
    // timeout; nothing enforced it against a call that was healthily producing tokens.
    //
    // This bounds the call itself. Paired with the partial-result salvage in
    // completeViaStream, hitting the cap keeps whatever was produced rather than
    // discarding the run.
    const streamStartedAt = Date.now();
    // NO-SIGNAL BACKSTOP ONLY — see the `signal === undefined` guard on the check below.
    //
    // This comment has always said the cap exists "so a caller that passes NO signal
    // still cannot hang forever", but the check ran unconditionally, so it was the one
    // wall clock a granted-unbounded run could not escape: an operator grant suspends the
    // sub-agent deadline and the runtime turn deadline, and this fired anyway. Gating on
    // the ABSENCE of a signal makes the stated scope real, and makes the grant reach here
    // by construction rather than by a flag the provider would have to be told about.
    //
    // Why that is sound rather than a hole (traced, not assumed): agent/runtime.ts always
    // composes a signal for a turn — wardenAbort is pushed unconditionally — and
    // agent/sub-agent.ts's composeLlmSignal returns that inherited `opts.signal` even for
    // an agent declaring `turnTimeoutMs: "unbound"`. So every delegated call arrives with a
    // signal, and the only callers left on this branch are the out-of-turn ones (a script,
    // a warm-up, a test double) that genuinely state no deadline — exactly the population
    // the backstop was written for.
    //
    // Historical note on the value: the old `Math.max(this.requestTimeoutMs, …)` was dead
    // code (requestTimeoutMs is clamped to MAX_PROVIDER_TIMEOUT_MS, always below the
    // constant). It scales per AGENT off the ModelConfig now — see resolveAgentStreamCapMs
    // in agent/sub-agent-model-config.ts.
    const totalCapMs = this.maxStreamTotalMs;

    try {
      for await (const chunk of stream) {
        firstChunkAt ??= Date.now();
        // BELT AND BRACES over the composed signal above. The signal is what
        // actually tears the transport down; this makes the CONSUMER stop too, so
        // a future transport that quietly ignores its signal still cannot run past
        // the caller's deadline. Re-throwing the signal's own reason keeps the
        // existing classification intact downstream: completeViaStream reads
        // `signal.reason`, so a DeadlineAbort salvages the partial and an operator
        // cancel re-throws.
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error(`LLM stream aborted by the caller: ${String(signal.reason)}`);
        }
        if (signal === undefined && Date.now() - streamStartedAt > totalCapMs) {
          // THROW, do not break. A `break` leaves the try block normally: the catch
          // below never runs, recordRequestSuccess() fires, collectedFinishReason is
          // still undefined so `?? "stop"` reports a CLEAN STOP, and collectedUsage is
          // still undefined so the caller records {0,0,0} tokens. A guillotined
          // generation was being laundered into a successful one that no downstream
          // gate, scorecard or audit record could distinguish from a finished answer.
          // Throwing routes it through the catch (health counters see a failure) and
          // then through completeViaStream's salvage, which keeps the partial.
          const capErr = new Error(
            `LLM stream exceeded its total budget of ${Math.round(totalCapMs / 1000)}s while still producing output `
            + "— the model is generating without converging (most often a runaway reasoning block)",
          );
          streamAc.abort(capErr);
          throw capErr;
        }
        armInactivity();
        // Usage arrives in a final chunk with empty choices (stream_options.include_usage)
        if (chunk.usage) {
          const reasoningTokens = reasoningTokensOf(chunk.usage);
          collectedUsage = {
            promptTokens: chunk.usage.prompt_tokens ?? 0,
            completionTokens: chunk.usage.completion_tokens ?? 0,
            totalTokens: chunk.usage.total_tokens ?? 0,
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          };
        }
        // llama-server puts its timings on the stream's last chunk (the usage chunk, whose
        // choices are empty, so this read must come before the delta check below). Kept as
        // the latest one seen, which also covers a server that reports them on every chunk.
        const chunkTimings = readServerTimings((chunk as { timings?: unknown }).timings);
        if (chunkTimings) collectedTimings = chunkTimings;

        const delta = chunk.choices[0]?.delta;
        if (!delta) continue;
        if (delta.content || (delta as { reasoning_content?: string }).reasoning_content || delta.tool_calls) {
          recordProviderToken(callId);
        }

        // Dedicated reasoning delta (LM Studio / vLLM thinking models). Not in
        // the OpenAI SDK delta type, so read via a cast.
        const reasoningDelta = (delta as { reasoning_content?: string }).reasoning_content;
        if (reasoningDelta) {
          progress.reasoningChars += reasoningDelta.length; sampleReasoningForLoop(reasoningDelta);
          yield { type: "reasoning_delta", content: reasoningDelta };
        }

        if (delta.content) {
          // Some providers stream reasoning inline within the content field: <think>…</think>
          // (Qwen and most families) or <thought>…</thought> (Gemma 4) — the two splitReasoning
          // takes on the non-streamed path. Route those spans to reasoning_delta and only emit the
          // de-thought remainder as answer text. Before, only <think> was known here, so a
          // streamed Gemma answer carried its whole deliberation as text.
          let text = delta.content;
          while (text.length > 0) {
            if (openReasoningClose) {
              const close = text.indexOf(openReasoningClose);
              if (close === -1) {
                if (text) { progress.reasoningChars += text.length; sampleReasoningForLoop(text); yield { type: "reasoning_delta", content: text }; }
                text = "";
              } else {
                const inner = text.slice(0, close);
                if (inner) { progress.reasoningChars += inner.length; sampleReasoningForLoop(inner); yield { type: "reasoning_delta", content: inner }; }
                text = text.slice(close + openReasoningClose.length);
                openReasoningClose = null;
              }
            } else {
              const opened = firstInlineReasoningOpen(text);
              if (!opened) {
                if (text) { progress.contentChars += text.length; yield { type: "text_delta", content: text }; }
                text = "";
              } else {
                const before = text.slice(0, opened.index);
                if (before) { progress.contentChars += before.length; yield { type: "text_delta", content: before }; }
                text = text.slice(opened.index + opened.open.length);
                openReasoningClose = opened.close;
              }
            }
          }
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index;
            if (!toolCallBuffers.has(idx)) {
              const id = tc.id ?? `tc_${idx}`;
              const name = tc.function?.name ?? "";
              // THE NAMED PREFILL'S MISSING BRACE. Measured 2026-12-07 on llama-server (qwen-xml,
              // Qwen4): after `<tool_call>\n<function=NAME>\n` as the trailing assistant message,
              // the stream's first tool-call chunk carries the name but not the `{` that opens
              // the arguments — every later chunk is there, down to the closing `}`. Without the
              // prefill, with the bare opener, and on a non-streamed call the `{` arrives. So
              // every forced --agent delegation came back as `"task":"…","agentName":"…"}`,
              // failed to parse, and the main answered in the agent's place (60 of 60 forced
              // delegations in the Phase 4 lab). Owed only by the call the prefill opened, the
              // first; restored only while the arguments do not open with one themselves, so a
              // server that streams it is left as it is.
              toolCallBuffers.set(idx, { id, name, args: "", openBraceOwed: prefill?.kind === "named" && toolCallBuffers.size === 0 });
              progress.toolCallStarted = true;
              yield { type: "tool_call_start", toolCallId: id, toolName: name };
            }
            const buf = toolCallBuffers.get(idx)!;
            let argumentsDelta = tc.function?.arguments;
            if (argumentsDelta && buf.openBraceOwed && argumentsDelta.trim()) {
              if (!argumentsDelta.trimStart().startsWith("{")) argumentsDelta = `{${argumentsDelta}`;
              buf.openBraceOwed = false;
            }
            if (argumentsDelta) {
              buf.args += argumentsDelta;
              yield { type: "tool_call_delta", toolCallId: buf.id, argumentsDelta };
            }
          }
        }

        const finishReason = chunk.choices[0]?.finish_reason;
        if (finishReason) {
          collectedFinishReason = finishReason;
        }

        // Hand the caller this chunk's reading. Cheap by contract: one call, no
        // allocation, no logging — see StreamProgress.
        options?.onProgress?.(progress);

        // THE BURN ABORT. The one pathology no clock upstream can catch, because the
        // call never returns to be judged: reasoning past the supervisor's budget with
        // no tool call started and effectively no answer text.
        //
        // The operator's unbounded grant outranks it, and is read HERE rather than
        // captured at call time so a grant answered mid-generation still lands. It is
        // only consulted once the burn shape holds, so a granted run pays nothing per
        // chunk and an ungranted healthy run never reaches the question at all.
        //
        // THROW, do not break — for the identical reason spelled out on the total-cap
        // check above: a break would report a guillotined generation as a clean stop.
        // Aborting streamAc first tears the transport down so the remote stops
        // generating, then the throw routes through completeViaStream's salvage.
        // THE GRANT WAIVES LENGTH, NOT PATHOLOGY.
        //
        // An operator answering the dock is saying "this may take as long as it needs" —
        // they are not saying "keep going even if it is going in circles", and run db88fa5b
        // is what conflating those costs: the grant disarmed the whole guard and one
        // iteration then spent 80,810 characters and 29 minutes to move a single <div>.
        // So a detected loop still trips through a grant; only the resource ceiling yields.
        if (
          options?.guardReasoningBurn
          && isReasoningBurn(progress)
          && (progress.reasoningLoopDetected || !(options.isUnbounded?.() ?? false))
        ) {
          const burnErr = new ReasoningBurnAbort(progress.reasoningChars, progress.contentChars);
          log.warn(
            { model: modelId, reasoningChars: progress.reasoningChars, contentChars: progress.contentChars, elapsedMs: Date.now() - streamStartedAt },
            "Aborting an in-flight generation that is burning reasoning with nothing behind it",
          );
          streamAc.abort(burnErr);
          throw burnErr;
        }
      }
    } catch (err) {
      this.recordRequestFailure(startedAt, err);
      // The burn abort is this provider's OWN typed decision and the caller classifies
      // on its identity (unlike a deadline, which survives on signal.reason). Wrapping
      // it in a generic Error — what every other failure here gets — would erase that
      // and leave the salvage unable to tell it from a transport drop.
      if (isReasoningBurnAbort(err)) throw err;
      log.error({ err, model: modelId }, "OpenAI-compatible streaming failed");
      throw new Error(`OpenAI-compatible stream failed (model: ${modelId}): ${String(err)}`);
    } finally {
      endProviderCall(callId);
      if (inactivityTimer !== undefined) clearTimeout(inactivityTimer);
      // No listener to unhook: streamSignal is an AbortSignal.any composite, which
      // the platform holds weakly and drops with the stream itself.
    }

    // THE LOOP ENDING IS NOT THE CALL FINISHING.
    //
    // openai@4.104.0 swallows a caller abort: streaming.js does
    // `catch (e) { if (e instanceof Error && e.name === "AbortError") return; throw e; }`.
    // A bare `controller.abort()` — which is what the gateway issues on client disconnect
    // (gateway/agui.ts, `res.on("close")`) — produces a DOMException named exactly
    // "AbortError", so the SSE iterator returns SILENTLY, this `for await` exits normally,
    // no catch runs, and everything below then records a guillotined generation as a clean
    // one: recordRequestSuccess(), an audit row saying finishReason "stop", and null usage
    // because the include_usage chunk never arrived.
    //
    // That is the same laundering the total-cap check above refuses to commit ("THROW, do
    // not break"), happening one layer up inside the SDK — and it is not hypothetical.
    // Session 40dbcb5f has a call that ran 1,146,845 ms on record as a successful stop with
    // null tokens, which is why the incident could not be read from its own audit trail. The
    // asymmetry is the tell: this provider's OWN aborts (inactivity stall, total cap,
    // reasoning burn) carry an Error whose name is not "AbortError" and still rethrow
    // correctly, so only the CALLER's aborts vanish — the deadline, the warden, the client.
    //
    // The row is still written, because how long a doomed call ran is exactly what a
    // postmortem needs; it is written with the truth in finishReason instead.
    if (signal?.aborted || streamAc.signal.aborted) {
      const reason = signal?.aborted ? signal.reason : streamAc.signal.reason;
      this.recordRequestFailure(startedAt, reason);
      this.auditModelCall({
        modelId,
        mode: "stream",
        startedAt,
        headersAt,
        ...(firstChunkAt !== undefined ? { firstTokenAt: firstChunkAt } : {}),
        usage: collectedUsage,
        finishReason: "aborted",
        toolCount: openAITools.length,
        messageCount: messages.length,
        extensions,
        reasoningChars: progress.reasoningChars,
        timings: collectedTimings,
        head,
        prefill,
      });
      throw reason instanceof Error
        ? reason
        : new Error(`LLM stream aborted before it finished: ${String(reason)}`);
    }

    this.recordRequestSuccess(startedAt);
    this.auditModelCall({
      modelId,
      mode: "stream",
      startedAt,
      headersAt,
      ...(firstChunkAt !== undefined ? { firstTokenAt: firstChunkAt } : {}),
      usage: collectedUsage,
      finishReason: collectedFinishReason,
      toolCount: openAITools.length,
      messageCount: messages.length,
      extensions,
      // The same counter the burn guard reads: dedicated deltas AND inline <think> spans.
      reasoningChars: progress.reasoningChars,
      timings: collectedTimings,
      head,
      prefill,
    });
    yield { type: "done", finishReason: collectedFinishReason ?? "stop", usage: collectedUsage };
  }

  async embed(texts: string[], model: string): Promise<Float32Array[]> {
    const modelId = this.parseModelId(model);
    // Force `encoding_format: "float"`. The OpenAI SDK otherwise defaults to
    // base64-encoded embeddings, and LM Studio's base64 payload is decoded by
    // the SDK into all-zero vectors — silently breaking every semantic feature
    // (agent routing, skill/memory retrieval, RAG). Requesting plain floats
    // returns the real vectors.
    //
    // Guard with the same hard timeout + bounded retry as chat calls: the SDK
    // timeout is unreliable on a held-open connection, so a stalled embedding
    // server would otherwise hang the agent-index build and every live query
    // embed indefinitely. ProviderHardTimeoutError is terminal (the caller
    // schedules its own retry) so we never retry a hung provider.
    const EMBED_HARD_TIMEOUT_MS = 45_000;
    const EMBED_RETRY_DELAY_MS = 1_000;
    // Read per call rather than once at construction: getConfig is memoized so this is a
    // property lookup, and it keeps the ceiling honest after a config reload instead of
    // pinning whatever was set when the first provider happened to be built.
    try {
      setEmbeddingConcurrency(getConfig().retrieval.embeddingConcurrency);
    } catch {
      // No config yet (a unit test, an early boot path). The gate keeps its default.
    }
    let attempt = 0;
    const maxAttempts = this.configuredMaxRetries + 1;
    for (;;) {
      try {
        // The endpoint serves a small fixed number of concurrent embedding requests, and this
        // process has a dozen independent callers that cannot see each other — the index
        // build, every routing query, memory writes, skill lookup, self-improvement. Over the
        // limit the endpoint refuses a connection and the caller reports it as "the embedding
        // backend is unavailable", which sends the reader after the wrong thing entirely.
        // The ceiling sits here because this is the one place every caller passes through.
        const response = await withEmbeddingSlot(() =>
          this.withHardTimeout(undefined, EMBED_HARD_TIMEOUT_MS, (s) =>
            this.client.embeddings.create(
              { model: modelId, input: texts, encoding_format: "float" },
              { signal: s },
            ),
          ),
        );
        return response.data.map(d => new Float32Array(d.embedding));
      } catch (err) {
        if (err instanceof ProviderHardTimeoutError) throw err;
        attempt++;
        if (attempt >= maxAttempts) throw err;
        await new Promise((r) => setTimeout(r, EMBED_RETRY_DELAY_MS));
      }
    }
  }

  isHealthy(): boolean {
    const staleness = Date.now() - this.lastHealthCheck;
    return this.healthy && staleness < 120000; // 2 min
  }
}
