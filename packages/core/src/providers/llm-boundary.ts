/**
 * LLM boundary transformers — extension hooks on the wire between the swarm
 * and any chat provider (docs/fork-boilerplate-plan.md; built for the MFA
 * fork's DSGVO pseudonymization, generic by design).
 *
 * Every provider built by createChatProvider() is wrapped so that:
 * - `beforeRequest` sees the outbound message view of complete(),
 *   completeViaStream(), AND stream() — nothing leaves to a model without
 *   passing the transformers. The raw session history is untouched; only the
 *   provider-bound copy is transformed.
 * - `afterResponse` sees the model's text content (and reasoning) on the
 *   non-streaming paths before any caller stores or displays it.
 * - `inboundToolArguments` (optional) sees the arguments of every tool call
 *   before the tool runs (tools/registry.ts executeTool): a model that only
 *   ever saw a transformed view writes its tool calls in that view, and the
 *   tool needs them as the person meant them (a pseudonym back to the name).
 * - `createStreamTransform` (optional) transforms streaming text/reasoning
 *   deltas with cross-chunk buffering, so a replacement marker split across
 *   deltas ("[PAT" + "IENT_A]") is handled. Without it, streaming deltas pass
 *   through untouched — still privacy-safe (the sensitive OUTBOUND direction is
 *   always covered by beforeRequest).
 *
 * Transformer state (e.g. a pseudonym map) is the extension's own concern;
 * `ctx.stateKey` provides a stable per-user key (falls back to "global" when
 * no request context is active). Hook errors fail open with a log: a broken
 * transformer must not take the model path down — except `beforeRequest`,
 * which fails CLOSED (an outbound transform that throws may mean unredacted
 * data; the request is aborted).
 */

import { childLogger } from "../logger.js";
import { currentUserId } from "../runtime/request-context.js";
import type { ChatProvider, CompletionCallOptions, LLMMessage, LLMResponse, LLMToolDef, StreamCallOptions, StreamChunk } from "./lmstudio.js";

const log = childLogger("llm-boundary");

export interface LlmBoundaryContext {
  /** Stable key for transformer-managed state: the authenticated user id, or "global". */
  stateKey: string;
}

export interface LlmBoundaryToolContext extends LlmBoundaryContext {
  /** The tool about to run. */
  tool: string;
}

export interface LlmBoundaryTransformer {
  /**
   * Transform the outbound message view. Return the (possibly new) array.
   * Throwing ABORTS the provider call (fail closed — outbound is the
   * sensitive direction).
   */
  beforeRequest?(messages: LLMMessage[], ctx: LlmBoundaryContext): LLMMessage[];
  /** Transform inbound model text (content + reasoning) on non-streaming paths. Fails open. */
  afterResponse?(text: string, ctx: LlmBoundaryContext): string;
  /**
   * Transform the arguments of a tool call before the tool runs: the inbound counterpart of beforeRequest for what a
   * model hands a tool, on every path (a chat turn's, a sub-agent's, a plan's or pipeline's step, streamed or not).
   * Return the (possibly new) arguments; do not mutate the given object. Fails open: a transformer that throws leaves
   * the arguments as they were, with a log. The core's own record of the requested call (audit tool_call_requested)
   * keeps what the model wrote.
   */
  inboundToolArguments?(args: Record<string, unknown>, ctx: LlmBoundaryToolContext): Record<string, unknown>;
  /**
   * Factory for a per-stream, stateful inbound transform on the streaming path.
   * When present, streamed text and reasoning deltas are piped through it (each
   * gets its OWN instance) with cross-chunk buffering, and flush() drains the
   * tail when the stream ends. Fails open.
   */
  createStreamTransform?(ctx: LlmBoundaryContext): LlmStreamTransform;
}

export interface LlmStreamTransform {
  /** Feed a streamed delta; return the text safe to emit now (buffer the rest). */
  push(delta: string): string;
  /** Drain any buffered tail — called once when the stream ends. */
  flush(): string;
}

/**
 * The registered transformers, on globalThis: a fact about the process, as the model-endpoint policies are
 * (endpoint-policy.ts). A second instance of this module (re-evaluated modules, src and dist side by side) applies the
 * same transformers instead of none.
 */
const TRANSFORMERS_KEY = Symbol.for("starlingai.llmBoundaryTransformers");
const _transformers: Array<{ source: string; transformer: LlmBoundaryTransformer }> = (() => {
  const holder = globalThis as unknown as Record<symbol, Array<{ source: string; transformer: LlmBoundaryTransformer }> | undefined>;
  return (holder[TRANSFORMERS_KEY] ??= []);
})();

/** @internal extension-loader-only. */
export function registerLlmBoundaryTransformer(source: string, transformer: LlmBoundaryTransformer): void {
  _transformers.push({ source, transformer });
}

/** Test hook. */
export function _resetLlmBoundaryForTests(): void {
  _transformers.length = 0;
}

/**
 * Whether any transformer is registered. A process that cannot apply them (the agent-worker container loads no
 * extensions) must not be handed model traffic while this is true.
 */
export function hasLlmBoundaryTransformers(): boolean {
  return _transformers.some(({ transformer }) => typeof transformer.beforeRequest === "function");
}

/**
 * Pass provider-bound text that is not a chat message (a decision service's state, a classifier's input) through the
 * outbound transformers, as the one user message of a message view. Fails CLOSED like beforeRequest: a transformer that
 * throws aborts the caller's request.
 */
export function transformOutboundText(text: string): string {
  if (_transformers.length === 0 || !text) return text;
  const [message] = applyBeforeRequest([{ role: "user", content: text }]);
  return typeof message?.content === "string" ? message.content : text;
}

/**
 * transformOutboundText applied to every string in a JSON-like value (objects, arrays), keys untouched. For a
 * structured request body such as a decision service's `state`.
 */
export function transformOutboundValue<T>(value: T): T {
  if (_transformers.length === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return transformOutboundText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, inner]) => [k, walk(inner)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * A tool call's arguments through the transformers' inboundToolArguments, in registration order, before the tool runs
 * (tools/registry.ts executeTool). The arguments as given when no transformer has the hook. Fails open per
 * transformer: one that throws, or returns something that is not an object, leaves them as they were.
 */
export function transformInboundToolArguments(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (_transformers.length === 0) return args;
  let out = args;
  let ctx: LlmBoundaryToolContext | null = null;
  for (const { source, transformer } of _transformers) {
    if (typeof transformer.inboundToolArguments !== "function") continue;
    ctx ??= { ...boundaryContext(), tool };
    try {
      const next = transformer.inboundToolArguments(out, ctx);
      if (next && typeof next === "object" && !Array.isArray(next)) out = next;
      else log.warn({ source, tool }, "inboundToolArguments returned no object — the arguments stay as they were");
    } catch (err) {
      log.warn({ source, tool, err }, "inboundToolArguments transformer failed — the arguments stay as they were");
    }
  }
  return out;
}

function boundaryContext(): LlmBoundaryContext {
  return { stateKey: currentUserId() ?? "global" };
}

function applyBeforeRequest(messages: LLMMessage[]): LLMMessage[] {
  if (_transformers.length === 0) return messages;
  const ctx = boundaryContext();
  let view = messages;
  for (const { transformer } of _transformers) {
    if (!transformer.beforeRequest) continue;
    // No try/catch: outbound transforms fail closed by design.
    view = transformer.beforeRequest(view === messages ? messages.map((m) => ({ ...m })) : view, ctx);
  }
  return view;
}

function applyAfterResponse(response: LLMResponse): LLMResponse {
  if (_transformers.length === 0) return response;
  const ctx = boundaryContext();
  let content = response.content;
  let reasoning = response.reasoning;
  for (const { source, transformer } of _transformers) {
    if (!transformer.afterResponse) continue;
    try {
      if (typeof content === "string" && content) content = transformer.afterResponse(content, ctx);
      if (typeof reasoning === "string" && reasoning) reasoning = transformer.afterResponse(reasoning, ctx);
    } catch (err) {
      log.warn({ source, err }, "afterResponse transformer failed — passing text through");
    }
  }
  if (content === response.content && reasoning === response.reasoning) return response;
  return { ...response, content, ...(reasoning !== undefined ? { reasoning } : {}) };
}

function safePush(t: LlmStreamTransform, s: string): string {
  try { return t.push(s); } catch (err) { log.warn({ err }, "stream transform push failed — passing text through"); return s; }
}
function safeFlush(t: LlmStreamTransform): string {
  try { return t.flush(); } catch (err) { log.warn({ err }, "stream transform flush failed"); return ""; }
}
function pipePush(transforms: LlmStreamTransform[], s: string): string {
  for (const t of transforms) s = safePush(t, s);
  return s;
}
/** Flush chained transforms, feeding each one's tail through the ones after it. */
function drainFlush(transforms: LlmStreamTransform[]): string {
  let out = "";
  for (let i = 0; i < transforms.length; i++) {
    let piece = safeFlush(transforms[i]!);
    for (let j = i + 1; j < transforms.length; j++) piece = safePush(transforms[j]!, piece);
    out += piece;
  }
  return out;
}

/**
 * Pipe streaming text/reasoning deltas through the transformers' per-stream
 * transforms. Text and reasoning get INDEPENDENT instances (their buffers must
 * not mix). `ctx` is captured EAGERLY by the caller (at stream() invocation, in
 * the request's async context) so the transform keys its state to the right
 * user even though this generator body runs lazily on consumption.
 */
async function* applyStreamTransforms(source: AsyncGenerator<StreamChunk>, ctx: LlmBoundaryContext): AsyncGenerator<StreamChunk> {
  const factories = _transformers.filter((t) => t.transformer.createStreamTransform);
  if (factories.length === 0) { yield* source; return; }
  const mk = (): LlmStreamTransform[] =>
    factories
      .map((f) => { try { return f.transformer.createStreamTransform!(ctx); } catch { return null; } })
      .filter((t): t is LlmStreamTransform => t !== null);
  const textT = mk();
  const reasT = mk();
  let flushed = false;
  function* emitFlush(): Generator<StreamChunk> {
    const r = drainFlush(reasT);
    if (r) yield { type: "reasoning_delta", content: r };
    const t = drainFlush(textT);
    if (t) yield { type: "text_delta", content: t };
  }
  for await (const chunk of source) {
    if (chunk.type === "text_delta" && typeof chunk.content === "string") {
      const out = pipePush(textT, chunk.content);
      if (out) yield { ...chunk, content: out };
    } else if (chunk.type === "reasoning_delta" && typeof chunk.content === "string") {
      const out = pipePush(reasT, chunk.content);
      if (out) yield { ...chunk, content: out };
    } else if (chunk.type === "done") {
      yield* emitFlush();
      flushed = true;
      yield chunk;
    } else {
      yield chunk;
    }
  }
  if (!flushed) yield* emitFlush();
}

/**
 * Wrap a provider so every model call passes through the registered
 * transformers. Implemented as a Proxy so the wrapper is transparent to
 * everything else about the provider: `instanceof` checks (failover status
 * reporting), provider-specific telemetry methods, and optional-method
 * presence all behave exactly as on the unwrapped instance. Transformers are
 * consulted per call, so registration order vs. provider construction order
 * doesn't matter.
 */
export function wrapProviderWithBoundary<T extends ChatProvider>(provider: T): T {
  return new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "complete") {
        // `options` is forwarded for the same reason the completeViaStream arm forwards it,
        // though on a different footing: nothing reaches this arm today (createChatProvider
        // builds only LMStudioProvider, AnthropicProvider or FailoverChatProvider, all three
        // implement completeViaStream, and both call sites branch on it first). This closes a
        // latent contract hole — completeViaStream is OPTIONAL on ChatProvider, so a conforming
        // provider that implements complete() alone would silently lose the per-call thinking
        // controls, max_tokens ceiling and tool_choice. Not a production drop; closed so the
        // optional method cannot become load-bearing by accident.
        return async (messages: LLMMessage[], tools: LLMToolDef[], signal?: AbortSignal, options?: CompletionCallOptions) =>
          applyAfterResponse(await target.complete(applyBeforeRequest(messages), tools, signal, options));
      }
      if (prop === "completeViaStream" && typeof target.completeViaStream === "function") {
        // `options` is forwarded, not dropped: it carries the per-chunk observation hook
        // and the operator's unbounded grant, and a wrapper that swallows them silently
        // disarms the mid-stream burn guard for every deployment with a transformer
        // registered — the same class of bypass FailoverChatProvider shipped once.
        return async (messages: LLMMessage[], tools: LLMToolDef[], signal?: AbortSignal, options?: CompletionCallOptions) =>
          applyAfterResponse(await target.completeViaStream!(applyBeforeRequest(messages), tools, signal, options));
      }
      if (prop === "stream") {
        return (messages: LLMMessage[], tools: LLMToolDef[], signal?: AbortSignal, options?: StreamCallOptions) => {
          // Capture the boundary context EAGERLY (in the caller's request async
          // context) so the inbound stream transform keys its state to the same
          // user that beforeRequest pseudonymized under.
          const outbound = applyBeforeRequest(messages);
          const ctx = boundaryContext();
          return applyStreamTransforms(target.stream(outbound, tools, signal, options), ctx);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      // Preserve `this` for ordinary methods (class providers keep internals private).
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as T;
}
