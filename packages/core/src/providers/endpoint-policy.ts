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
 * A model preset whose model a policy refuses is not offered (listModelPresets), so neither the dashboard switch nor
 * the chat tool can select it.
 *
 * Refusal fails CLOSED and nothing is sent to the refused endpoint:
 * - chat: one refused endpoint refuses the whole chain. createChatProvider() then returns a provider whose every call
 *   fails with ModelEndpointRefusedError and whose health check reads unhealthy with the reason; the chain is not
 *   pruned to its allowed endpoints, so a refused configuration is seen, not silently replaced.
 * - embedding: getEmbeddingProvider() returns the provider with its request methods failing the same way.
 * - vision, rerank, moderation: the request is not made; each path fails as it fails on an unreachable endpoint.
 * A policy that throws counts as a refusal. With no policy registered every endpoint is allowed (the upstream default).
 *
 * Not judged here: services that call models on their own (the RAG service, a file converter with its own vision
 * model), the decision service, image generation and the speech endpoints.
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

export type ModelEndpointPurpose = "chat" | "embedding" | "vision" | "rerank" | "moderation";

/** One endpoint the runtime is about to send model traffic to. Never carries a credential. */
export interface ModelEndpointTarget {
  purpose: ModelEndpointPurpose;
  /** Base URL of the endpoint, as the request will use it. */
  baseUrl: string;
  /** The configured provider id ("lmstudio", "anthropic", a named openaiCompatible provider), when the endpoint is a
   *  configured model provider (chat, embedding, vision). Absent for the reranker and the moderation endpoint. */
  providerId?: string;
  /** The model id as configured (e.g. "lmstudio/qwen"), when one is known. */
  model?: string;
  /** The endpoint's place in a chat chain. */
  priority?: "primary" | "fallback" | "cloudFallback";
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

const _policies: Array<{ source: string; policy: ModelEndpointPolicy }> = [];
let _generation = 0;
/**
 * Core extensions registered in this process (for the required-extension gate). Kept on globalThis: it is a fact
 * about the process, and a second instance of this module (re-evaluated modules in a test run, src and dist side
 * by side) must see the same answer rather than an empty set.
 */
const REGISTERED_KEY = Symbol.for("starlingai.registeredCoreExtensions");
function registeredExtensions(): Set<string> {
  const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  return (holder[REGISTERED_KEY] ??= new Set<string>());
}

/** @internal extension-loader-only. */
export function registerModelEndpointPolicy(source: string, policy: ModelEndpointPolicy): void {
  _policies.push({ source, policy });
  _generation++;
}

/** @internal extension-loader-only: `name` is registered in this process (its boundary and policies are in place). */
export function markExtensionRegistered(name: string): void {
  if (registeredExtensions().has(name)) return;
  registeredExtensions().add(name);
  _generation++;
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
  return `${_generation}:${[...registeredExtensions()].sort().join(",")}`;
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
  _policies.length = 0;
  registeredExtensions().clear();
  _generation++;
  _lastLogged.clear();
}

/** A refusal is logged at most once a minute per endpoint (a refused chain is rebuilt on every turn and tier call). */
const LOG_EVERY_MS = 60_000;
const _lastLogged = new Map<string, number>();

function logRefusal(refusal: ModelEndpointRefusal): void {
  const t = refusal.target;
  const key = `${refusal.source}|${t.purpose}|${t.priority ?? ""}|${t.providerId ?? ""}|${t.model ?? ""}|${endpointHost(t.baseUrl)}`;
  const now = Date.now();
  const last = _lastLogged.get(key);
  if (last !== undefined && now - last < LOG_EVERY_MS) return;
  _lastLogged.set(key, now);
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
  for (const { source, policy } of _policies) {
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
