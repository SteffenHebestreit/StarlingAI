/**
 * Model-endpoint policies — an extension hook that decides which model endpoints this process may send to.
 *
 * A fork that must keep model traffic inside its own network (a medical practice, where patient text may reach only a
 * model on the practice network) declares a policy in its extension manifest (`modelEndpointPolicy`). Every endpoint
 * the runtime is about to send model traffic to is judged by it first:
 * - "chat": every endpoint of the chain createChatProvider() builds (primary, fallback, cloudFallback). That covers the
 *   default model, per-agent models, per-turn overrides, the active model preset and the tier ladder, which all build
 *   their providers there; and the chain a containerized sub-agent is dispatched with, judged by the parent before the
 *   worker starts (the worker process loads no extensions).
 * - "embedding": the endpoint getEmbeddingProvider() builds.
 * - "vision": the image analysis requests (the file-upload fallback, /api/multimodal/analyze-image, analyze_image).
 * - "rerank" and "moderation": the reranker and the model moderation requests.
 * - "speech" (speech recognition and synthesis), "image" (image generation), "video" (video generation), "decision" (the decision service),
 *   "retrieval" (the RAG service), "conversion" (the file converter) and "other" (an extension's own model service).
 * A model preset whose chain a policy refuses is not offered (listModelPresets), so neither the dashboard switch nor
 * the chat tool can select it.
 *
 * The cached providers (getChatProvider, getEmbeddingProvider) are judged on every call, not only when built: a
 * policy's inputs can change without its registration changing (a config reload that revokes an allowance), and the
 * verdict is part of their cache key.
 *
 * Refusal fails CLOSED and nothing is sent to the refused endpoint:
 * - chat: one refused endpoint refuses the whole chain. createChatProvider() then returns a provider whose every call
 *   fails with ModelEndpointRefusedError and whose health check reads unhealthy with the reason; the chain is not
 *   pruned to its allowed endpoints, so a refused configuration is seen, not silently replaced.
 * - embedding: getEmbeddingProvider() returns the provider with its request methods failing the same way.
 * - the other purposes: the request is not made; each path fails as it fails on an unreachable endpoint.
 * - status probes ask with `inquiry: true` and do not contact a refused endpoint either.
 * A policy that throws counts as a refusal. With no policy registered every endpoint is allowed (the upstream default).
 * Requests to a judged endpoint do not follow redirects (judgedModelFetch): a redirect would carry the body to a host
 * nobody judged.
 *
 * The RAG service calls models of its own (retrieval/engram.ts): while a policy is registered it is asked which, and
 * every model endpoint it reports is judged before a document or a query goes to it; one that reports none gets
 * nothing. Not judged: the file converter's own model calls.
 *
 * Required extensions gate every endpoint. A product that names core extensions in product.json
 * (`requiredExtensions`) gets no model call in a process that has not registered them, whatever the process is
 * (the gateway, a worker, a developer script, one added later): without them the call would go out without their
 * LLM boundary and endpoint policies. That refusal comes first and fails closed like any other; the extension loader
 * marks each registered extension (markExtensionRegistered).
 */
import { childLogger } from "../logger.js";
import { PRODUCT } from "../product/index.js";
import type { ChatProvider, LLMResponse, StreamChunk } from "./lmstudio.js";

const log = childLogger("model-endpoint-policy");

export type ModelEndpointPurpose =
  | "chat"
  | "embedding"
  | "vision"
  | "rerank"
  | "moderation"
  | "speech"
  | "image"
  | "video"
  | "decision"
  | "retrieval"
  | "conversion"
  | "other";

/** One endpoint the runtime is about to send model traffic to. Never carries a credential. */
export interface ModelEndpointTarget {
  purpose: ModelEndpointPurpose;
  /** Base URL of the endpoint, as the request will use it. */
  baseUrl: string;
  /** The configured provider id ("lmstudio", "anthropic", a named openaiCompatible provider), when the endpoint is a
   *  configured model provider (chat, embedding, vision). Absent for the other services. */
  providerId?: string;
  /** The model id as configured (e.g. "lmstudio/qwen"), when one is known. */
  model?: string;
  /** The endpoint's place in a chat chain. */
  priority?: "primary" | "fallback" | "cloudFallback";
  /**
   * The caller only asks and sends nothing whatever the answer: a model preset being listed, a status probe deciding
   * whether to probe. A policy must not record an inquiry as an attempted call (no audit row), and a refusal of one is
   * not logged as a warning.
   */
  inquiry?: boolean;
}

export type ModelEndpointVerdict = { allowed: true } | { allowed: false; reason: string };

export interface ModelEndpointPolicy {
  /** Judge one endpoint. Must be fast, synchronous and side-effect free apart from logging/auditing. Throwing = refused. */
  check(target: ModelEndpointTarget): ModelEndpointVerdict;
}

export interface ModelEndpointRefusal {
  /** The extension whose policy refused. */
  source: string;
  reason: string;
  target: ModelEndpointTarget;
}

/** The host of a base URL for messages: never the path, query or credentials. */
export function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || "(no host)";
  } catch {
    return "(invalid URL)";
  }
}

export class ModelEndpointRefusedError extends Error {
  readonly code = "model_endpoint_refused";
  readonly source: string;
  readonly reason: string;
  readonly target: ModelEndpointTarget;

  constructor(refusal: ModelEndpointRefusal) {
    const t = refusal.target;
    const what = [t.purpose, t.priority, t.model].filter(Boolean).join(" ");
    super(`Model endpoint refused (${what} at ${endpointHost(t.baseUrl)}) by the "${refusal.source}" policy: ${refusal.reason}`);
    this.name = "ModelEndpointRefusedError";
    this.source = refusal.source;
    this.reason = refusal.reason;
    this.target = t;
  }
}

/**
 * The policies, the core extensions registered in this process (for the required-extension gate) and the generation,
 * on ONE object on globalThis. They are facts about the process, and they must agree: a second instance of this module
 * (re-evaluated modules in a test run, src and dist side by side) sees the same policies and the same registrations.
 * Were only the registrations shared, a second instance would pass the gate with no policy at all.
 */
interface PolicyState {
  policies: Array<{ source: string; policy: ModelEndpointPolicy }>;
  registered: Set<string>;
  generation: number;
  lastLogged: Map<string, number>;
}

const STATE_KEY = Symbol.for("starlingai.modelEndpointPolicyState");
function state(): PolicyState {
  const holder = globalThis as unknown as Record<symbol, PolicyState | undefined>;
  return (holder[STATE_KEY] ??= { policies: [], registered: new Set<string>(), generation: 0, lastLogged: new Map() });
}
function registeredExtensions(): Set<string> {
  return state().registered;
}

/** @internal extension-loader-only. */
export function registerModelEndpointPolicy(source: string, policy: ModelEndpointPolicy): void {
  state().policies.push({ source, policy });
  state().generation++;
}

/** @internal extension-loader-only: `name` is registered in this process (its boundary and policies are in place). */
export function markExtensionRegistered(name: string): void {
  if (registeredExtensions().has(name)) return;
  registeredExtensions().add(name);
  state().generation++;
}

/** The source name of a refusal by the required-extension gate (not an extension's policy). */
export const REQUIRED_EXTENSIONS_SOURCE = "requiredExtensions";

/** The product's required extensions this process has not registered (product.json requiredExtensions). */
export function unregisteredRequiredExtensions(required: readonly string[] = PRODUCT.requiredExtensions): string[] {
  const registered = registeredExtensions();
  return required.filter((name) => !registered.has(name));
}

/**
 * Changes whenever the policies or the registered extensions change. Cached providers carry it in their signature:
 * the chat provider is first built at startup BEFORE the extensions are loaded, and without this a provider built
 * then would be served, unjudged, for the life of the process.
 */
export function modelEndpointPolicyGeneration(): string {
  return `${state().generation}:${[...registeredExtensions()].sort().join(",")}`;
}

/**
 * Test hook (the suite's setup, tests/vitest.setup.ts): the test process stands in for one that has registered the
 * product's required extensions, so the suite runs under a fork's identity as it runs upstream.
 */
export function _standInForRequiredExtensionsForTests(): void {
  for (const name of PRODUCT.requiredExtensions) markExtensionRegistered(name);
}

/** Test hook. */
export function _resetModelEndpointPoliciesForTests(): void {
  const s = state();
  s.policies.length = 0;
  s.registered.clear();
  s.generation++;
  s.lastLogged.clear();
}

/** A refusal is logged at most once a minute per endpoint (a refused chain is judged on every turn and tier call). */
const LOG_EVERY_MS = 60_000;

function logRefusal(refusal: ModelEndpointRefusal): void {
  const t = refusal.target;
  // An inquiry attempted nothing (a preset being listed, a status probe that will not probe): not a warning.
  if (t.inquiry) return;
  const key = `${refusal.source}|${t.purpose}|${t.priority ?? ""}|${t.providerId ?? ""}|${t.model ?? ""}|${endpointHost(t.baseUrl)}`;
  const now = Date.now();
  const lastLogged = state().lastLogged;
  const last = lastLogged.get(key);
  if (last !== undefined && now - last < LOG_EVERY_MS) return;
  lastLogged.set(key, now);
  log.warn(
    { source: refusal.source, purpose: t.purpose, priority: t.priority, provider: t.providerId, model: t.model, host: endpointHost(t.baseUrl), reason: refusal.reason },
    "model endpoint refused by policy — nothing is sent to it",
  );
}

/**
 * The first refusal for `target`, or null when it may receive traffic. The required-extension gate first, then every
 * registered policy in order. Fails closed.
 */
export function modelEndpointRefusal(target: ModelEndpointTarget): ModelEndpointRefusal | null {
  const missing = unregisteredRequiredExtensions();
  if (missing.length > 0) {
    const several = missing.length > 1;
    const refusal = {
      source: REQUIRED_EXTENSIONS_SOURCE,
      reason:
        `${PRODUCT.name} requires the core extension${several ? "s" : ""} ${missing.join(", ")} (product.json ` +
        `requiredExtensions), and this process has not loaded ${several ? "them" : "it"}: no model call goes out ` +
        `without ${several ? "their" : "its"} LLM boundary and endpoint policies. A script loads the extensions with ` +
        "startCoreExtensions (extension/loader.ts).",
      target,
    };
    logRefusal(refusal);
    return refusal;
  }
  for (const { source, policy } of state().policies) {
    let verdict: ModelEndpointVerdict;
    try {
      verdict = policy.check({ ...target });
    } catch (err) {
      verdict = { allowed: false, reason: `the policy failed (${err instanceof Error ? err.message : String(err)}), so the endpoint counts as refused` };
    }
    if (verdict?.allowed !== true) {
      const reason = verdict && verdict.allowed === false && typeof verdict.reason === "string" && verdict.reason.trim()
        ? verdict.reason
        : "refused";
      const refusal = { source, reason, target };
      logRefusal(refusal);
      return refusal;
    }
  }
  return null;
}

/**
 * Whether any model-endpoint policy is registered. A service that calls models of its own and has to be asked where
 * (retrieval/engram.ts) asks only then: with no policy every endpoint is allowed, and the question costs a request.
 */
export function hasModelEndpointPolicies(): boolean {
  return state().policies.length > 0;
}

/** The first refusal among `targets` (in order), or null. */
export function firstModelEndpointRefusal(targets: readonly ModelEndpointTarget[]): ModelEndpointRefusal | null {
  for (const target of targets) {
    const refusal = modelEndpointRefusal(target);
    if (refusal) return refusal;
  }
  return null;
}

/** Throw ModelEndpointRefusedError when a policy refuses `target`. For request paths that fail by throwing. */
export function assertModelEndpointAllowed(target: ModelEndpointTarget): void {
  const refusal = modelEndpointRefusal(target);
  if (refusal) throw new ModelEndpointRefusedError(refusal);
}

/** A judged endpoint answered with a redirect: the request is not repeated elsewhere. */
export class ModelEndpointRedirectError extends Error {
  readonly code = "model_endpoint_redirect";
  readonly status: number;

  constructor(target: ModelEndpointTarget, status: number) {
    super(
      `Model endpoint at ${endpointHost(target.baseUrl)} (${target.purpose}) answered with a redirect (HTTP ${status}); ` +
      "requests to a model endpoint do not follow redirects, so the configured address must name the server itself",
    );
    this.name = "ModelEndpointRedirectError";
    this.status = status;
  }
}

/**
 * fetch() for a request to a model endpoint outside the provider classes: judge `target` first (throws
 * ModelEndpointRefusedError, nothing is sent), never follow a redirect (a 3xx throws ModelEndpointRedirectError, so
 * the body reaches only the judged host). `fetchImpl` is the caller's fetch (a timeout wrapper, a dispatcher).
 */
export async function judgedModelFetch(
  target: ModelEndpointTarget,
  url: string | URL,
  init: RequestInit = {},
  fetchImpl: (url: string | URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  assertModelEndpointAllowed(target);
  const response = await fetchImpl(url, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel(); } catch { /* the redirect's body is not read */ }
    throw new ModelEndpointRedirectError(target, response.status);
  }
  return response;
}

/**
 * A fetch for an SDK client (the OpenAI client of the provider classes) that never follows a redirect: the 3xx is
 * turned into ModelEndpointRedirectError. The endpoint itself is judged where the provider is built.
 */
export function noRedirectFetch(
  target: Pick<ModelEndpointTarget, "purpose" | "baseUrl">,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await fetchImpl(input, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      try { await response.body?.cancel(); } catch { /* the redirect's body is not read */ }
      throw new ModelEndpointRedirectError(target as ModelEndpointTarget, response.status);
    }
    return response;
  }) as typeof fetch;
}

/**
 * The provider createChatProvider() returns for a refused chain: every model call fails with the refusal, the health
 * check reads unhealthy with it, and nothing is ever sent. Deliberately not an instance of any concrete provider class,
 * so status reporting takes the generic path (checkHealth) instead of probing the refused endpoints.
 */
export class RefusedChatProvider implements ChatProvider {
  readonly error: ModelEndpointRefusedError;

  constructor(refusal: ModelEndpointRefusal) {
    this.error = new ModelEndpointRefusedError(refusal);
  }

  async checkHealth(): Promise<{ healthy: boolean; error?: string }> {
    return { healthy: false, error: this.error.message };
  }

  async verifyToolCallSupport(): Promise<boolean> {
    return false;
  }

  async complete(): Promise<LLMResponse> {
    throw this.error;
  }

  async completeViaStream(): Promise<LLMResponse> {
    throw this.error;
  }

  // eslint-disable-next-line require-yield -- refuses before the first chunk
  async *stream(): AsyncGenerator<StreamChunk> {
    throw this.error;
  }

  async embed(): Promise<Float32Array[]> {
    throw this.error;
  }

  isHealthy(): boolean {
    return false;
  }
}

/** Request methods of the provider classes that reach the endpoint. */
const REQUEST_METHODS: ReadonlySet<PropertyKey> = new Set(["complete", "completeViaStream", "stream", "embed", "verifyToolCallSupport"]);

/**
 * `provider` with every call that reaches its endpoint failing with the refusal (the health check reads unhealthy),
 * for paths that must keep the concrete provider type (getEmbeddingProvider). Construction sends nothing, so the
 * wrapped instance never contacts the endpoint.
 */
export function refuseProviderCalls<T extends object>(provider: T, refusal: ModelEndpointRefusal): T {
  const error = new ModelEndpointRefusedError(refusal);
  return new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "checkHealth") return async () => ({ healthy: false, error: error.message });
      if (prop === "isHealthy") return () => false;
      if (prop === "stream") {
        // eslint-disable-next-line require-yield -- refuses before the first chunk
        return async function* refusedStream(): AsyncGenerator<StreamChunk> {
          throw error;
        };
      }
      if (REQUEST_METHODS.has(prop)) return async () => { throw error; };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
