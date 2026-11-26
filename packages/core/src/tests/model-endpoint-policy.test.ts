import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../config/schema.js";

/**
 * MODEL-ENDPOINT POLICIES (providers/endpoint-policy.ts): an extension decides which model endpoints may receive
 * traffic, and a refusal fails closed on every path that builds or calls a model endpoint here.
 *
 * Pinned below: the whole chat chain is judged (one refused fallback refuses it, nothing is sent), the policy never
 * sees a credential, a policy that throws refuses, a refused preset is not offered, the provider cached at startup
 * (before the extensions load) is built and judged again once a policy is registered, the embedding provider keeps
 * its type but fails its requests, the tier ladder and the containerized-dispatch check go through the same rule, and
 * the extension loader registers a manifest's policy.
 */

function configWith(overrides: { model?: Record<string, unknown>; defaults?: Record<string, unknown>; providers?: Record<string, unknown> } = {}) {
  return ConfigSchema.parse({
    providers: {
      lmstudio: { baseUrl: "http://10.0.0.5:1234/v1" },
      anthropic: { apiKey: "sk-ant-api03-test" },
      ...overrides.providers,
    },
    agents: {
      defaults: {
        model: {
          primary: "lmstudio/qwen",
          fallback: "lmstudio/qwen-27b",
          embeddingModel: "lmstudio/embed",
          tiers: { routing: "lmstudio/qwen" },
          ...overrides.model,
        },
        ...overrides.defaults,
      },
    },
  });
}

let active = configWith();

// The extension loader's error lines, recorded (a malformed policy is logged at boot).
const loaderErrors = vi.hoisted(() => [] as string[]);
vi.mock("../logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../logger.js")>();
  return {
    ...original,
    childLogger: (name: string, meta?: Record<string, unknown>) => {
      const logger = original.childLogger(name, meta);
      if (name !== "extension-loader") return logger;
      return new Proxy(logger, {
        get(target, property, receiver) {
          if (property === "error") return (_fields: unknown, message?: unknown) => { loaderErrors.push(String(message ?? "")); };
          return Reflect.get(target, property, receiver);
        },
      });
    },
  };
});

vi.mock("../config/loader.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../config/loader.js")>();
  return { ...original, getConfig: vi.fn(() => active) };
});
// No credential store in a test run: nothing here may touch the OAuth token store.
vi.mock("../providers/anthropic-oauth.js", () => ({
  loadStoredTokenSet: () => null,
  getValidAccessToken: async () => null,
  startAnthropicTokenRefresher: () => {},
  anthropicRefreshDisabledReason: () => null,
}));

const providers = await import("../providers/index.js");
const policy = await import("../providers/endpoint-policy.js");
const { LMStudioProvider } = await import("../providers/lmstudio.js");
const { FailoverChatProvider } = await import("../providers/failover.js");
const product = await import("../product/index.js");
const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

type Target = import("../providers/endpoint-policy.js").ModelEndpointTarget;

/** A policy that allows only endpoints on 10.0.0.0/8 and records what it was asked. */
function privateOnly(seen: Target[] = []) {
  return {
    check(target: Target) {
      seen.push(target);
      return new URL(target.baseUrl).hostname.startsWith("10.")
        ? { allowed: true as const }
        : { allowed: false as const, reason: "outside the private network" };
    },
  };
}

afterEach(() => {
  policy._resetModelEndpointPoliciesForTests();
  providers.resetProvidersForTests();
  active = configWith();
});

describe("the chat chain", () => {
  it("builds the real provider when no policy is registered (the upstream default)", () => {
    active = configWith({ model: { cloudFallback: "anthropic/claude-sonnet-4-6" } });
    const provider = providers.createChatProvider(active.agents.defaults.model);
    expect(provider).toBeInstanceOf(FailoverChatProvider);
  });

  it("judges every endpoint of the chain, without its credential, and refuses the whole chain for one refused fallback", async () => {
    const seen: Target[] = [];
    policy.registerModelEndpointPolicy("test", privateOnly(seen));
    active = configWith({ model: { cloudFallback: "anthropic/claude-sonnet-4-6" } });

    const provider = providers.createChatProvider(active.agents.defaults.model);

    expect(seen.map((t) => [t.purpose, t.priority, t.providerId, t.model])).toEqual([
      ["chat", "primary", "lmstudio", "lmstudio/qwen"],
      ["chat", "fallback", "lmstudio", "lmstudio/qwen-27b"],
      ["chat", "cloudFallback", "anthropic", "anthropic/claude-sonnet-4-6"],
    ]);
    for (const target of seen) expect(Object.keys(target)).not.toContain("apiKey");

    expect(provider).toBeInstanceOf(policy.RefusedChatProvider);
    expect(provider).not.toBeInstanceOf(FailoverChatProvider);
    await expect(provider.complete([{ role: "user", content: "x" }], [])).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    await expect(provider.completeViaStream!([{ role: "user", content: "x" }], [])).rejects.toThrow(/cloudFallback anthropic\/claude-sonnet-4-6 at api\.anthropic\.com/);
    const stream = provider.stream([{ role: "user", content: "x" }], []);
    await expect(stream.next()).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    const health = await provider.checkHealth();
    expect(health.healthy).toBe(false);
    expect(health.error).toContain('by the "test" policy: outside the private network');
    expect(provider.isHealthy()).toBe(false);
  });

  it("builds the chain when every endpoint is allowed", () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    expect(providers.createChatProvider(active.agents.defaults.model)).toBeInstanceOf(FailoverChatProvider);
  });

  it("counts a policy that throws as a refusal", async () => {
    policy.registerModelEndpointPolicy("broken", { check: () => { throw new Error("boom"); } });
    const provider = providers.createChatProvider(active.agents.defaults.model);
    expect(provider).toBeInstanceOf(policy.RefusedChatProvider);
    await expect(provider.complete([], [])).rejects.toThrow(/the policy failed \(boom\)/);
  });

  it("counts a verdict without allowed: true as a refusal", () => {
    policy.registerModelEndpointPolicy("sloppy", { check: () => ({}) as never });
    expect(providers.createChatProvider(active.agents.defaults.model)).toBeInstanceOf(policy.RefusedChatProvider);
  });

  it("re-judges the provider cached at startup once a policy is registered", async () => {
    active = configWith({ model: { primary: "anthropic/claude-sonnet-4-6", fallback: undefined } });
    // Startup: initProviders builds and caches the chat provider BEFORE the extensions load.
    const before = providers.getChatProvider();
    expect(before).not.toBeInstanceOf(policy.RefusedChatProvider);
    expect(providers.getChatProvider()).toBe(before);

    policy.registerModelEndpointPolicy("test", privateOnly());
    const after = providers.getChatProvider();
    expect(after).not.toBe(before);
    await expect(after.complete([], [])).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
  });

  it("applies to per-turn overrides and to the tier ladder", async () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    active = configWith({
      providers: { openaiCompatible: { hosted: { baseUrl: "https://models.example.com/v1", apiKey: "k" } } },
      model: { tiers: { routing: "hosted/small" } },
    });
    const tier = providers.getChatProviderForTier("routing");
    expect(tier).not.toBeNull();
    await expect(tier!.complete([], [])).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    await expect(providers.getChatProviderWithOverride({ primary: "hosted/big" }).complete([], [])).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
  });

  it("answers the containerized-dispatch check with the same rule (providerChainRefusal)", () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    expect(providers.providerChainRefusal(active.agents.defaults.model)).toBeNull();
    const cloud = { ...active.agents.defaults.model, fallback: "anthropic/claude-sonnet-4-6" };
    const refusal = providers.providerChainRefusal(cloud);
    expect(refusal?.source).toBe("test");
    expect(refusal?.target.priority).toBe("fallback");
  });
});

describe("model presets", () => {
  it("offers the implicit Claude preset without a policy, and not once a policy refuses it", () => {
    expect(providers.listModelPresets(active).map((p) => p.name)).toContain("claude");
    policy.registerModelEndpointPolicy("test", privateOnly());
    expect(providers.listModelPresets(active).map((p) => p.name)).not.toContain("claude");
  });

  it("keeps a configured preset the policy allows", () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    active = configWith({ defaults: { modelPresets: { big: { label: "Groß", primary: "lmstudio/qwen-big" } } } });
    expect(providers.listModelPresets(active).map((p) => p.name)).toEqual(["big"]);
  });

  it("refuses the chain while a refused preset is active, instead of silently running another model", async () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    active = configWith({ defaults: { activeModelPreset: "claude" } });
    const provider = providers.getChatProvider();
    expect(provider).toBeInstanceOf(policy.RefusedChatProvider);
    await expect(provider.complete([], [])).rejects.toThrow(/primary anthropic\//);
  });
});

describe("the embedding provider", () => {
  it("keeps its type but fails every request to a refused endpoint", async () => {
    active = configWith({ model: { embeddingBaseUrl: "https://embed.example.com/v1" } });
    policy.registerModelEndpointPolicy("test", privateOnly());
    const embedder = providers.getEmbeddingProvider();
    expect(embedder).toBeInstanceOf(LMStudioProvider);
    expect(embedder.isHealthy()).toBe(false);
    await expect(embedder.embed(["text"], "embed")).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    expect((await embedder.checkHealth()).healthy).toBe(false);
  });

  it("is one stable object that follows the configuration and the policies at every call (a holder keeps it)", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }], model: "embed", usage: { prompt_tokens: 1, total_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    try {
      policy.registerModelEndpointPolicy("test", privateOnly());
      // What providers/embeddings.ts does: keep the provider it was handed, for every later embedding.
      const held = providers.getEmbeddingProvider();
      expect(providers.getEmbeddingProvider()).toBe(held);
      await held.embed(["eins"], "embed");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("10.0.0.5");
      // A config reload repoints the endpoint outside the private network: the held object refuses at once.
      active = configWith({ model: { embeddingBaseUrl: "https://embed.example.com/v1" } });
      await expect(held.embed(["zwei"], "embed")).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
      expect(calls).toHaveLength(1);
      // And a reload back to the practice host works again, through the same object.
      active = configWith();
      await held.embed(["drei"], "embed");
      expect(calls).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a policy's inputs change without a new registration (a config reload)", () => {
  it("the cached default chat provider is judged again on every call", () => {
    let allow = true;
    policy.registerModelEndpointPolicy("switch", { check: () => (allow ? { allowed: true } : { allowed: false, reason: "revoked" }) });
    const first = providers.getChatProvider();
    expect(first).not.toBeInstanceOf(policy.RefusedChatProvider);
    expect(providers.getChatProvider()).toBe(first);
    allow = false;
    expect(providers.getChatProvider()).toBeInstanceOf(policy.RefusedChatProvider);
    allow = true;
    expect(providers.getChatProvider()).not.toBeInstanceOf(policy.RefusedChatProvider);
  });

  it("a fallback repointed by a reload is judged again", () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    active = configWith({
      providers: { openaiCompatible: { second: { baseUrl: "http://10.0.0.6:8080/v1", apiKey: "k" } } },
      model: { fallback: "second/big" },
    });
    expect(providers.getChatProvider()).not.toBeInstanceOf(policy.RefusedChatProvider);
    active = configWith({
      providers: { openaiCompatible: { second: { baseUrl: "https://second.example.com/v1", apiKey: "k" } } },
      model: { fallback: "second/big" },
    });
    expect(providers.getChatProvider()).toBeInstanceOf(policy.RefusedChatProvider);
  });
});

describe("listing presets and probing endpoints are inquiries", () => {
  it("a preset is judged as the whole chain it would run on, and listing it is an inquiry", () => {
    const seen: Target[] = [];
    policy.registerModelEndpointPolicy("test", privateOnly(seen));
    active = configWith({
      providers: { openaiCompatible: { hosted: { baseUrl: "https://models.example.com/v1", apiKey: "k" } } },
      defaults: { modelPresets: { mixed: { primary: "lmstudio/qwen-big", fallback: "hosted/big" }, local: { primary: "lmstudio/qwen-big" } } },
    });
    expect(providers.listModelPresets(active).map((p) => p.name)).toEqual(["local"]);
    expect(seen.length).toBeGreaterThan(0);
    for (const target of seen) expect(target.inquiry).toBe(true);
  });

  it("the endpoint status probe does not contact a refused endpoint and reports it refused", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ data: [{ id: "qwen" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    try {
      policy.registerModelEndpointPolicy("test", privateOnly());
      active = configWith({ model: { cloudFallback: "anthropic/claude-sonnet-4-6" } });
      const { syncModelEndpointRuntimeStatus } = await import("../runtime/model-endpoints.js");
      const snapshot = await syncModelEndpointRuntimeStatus();
      const cloud = snapshot.find((entry) => entry.baseUrl.includes("anthropic"));
      expect(cloud).toMatchObject({ ok: false });
      expect(cloud?.error).toMatch(/Model endpoint refused/);
      expect(fetched.some((url) => url.includes("anthropic"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the other model services", () => {
  const sent: Array<{ url: string; body: string }> = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      sent.push({ url: String(input instanceof Request ? input.url : input), body: typeof init?.body === "string" ? init.body : "" });
      return new Response(JSON.stringify({ answers: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("the decision service: refused means no request and the incumbent decides; allowed means the state goes out through the LLM boundary", async () => {
    const { askLaya, resetLayaClientForTests } = await import("../decisions/laya-client.js");
    const { FAST_LANE } = await import("../decisions/points.js");
    const boundary = await import("../providers/llm-boundary.js");
    resetLayaClientForTests();
    policy.registerModelEndpointPolicy("test", privateOnly());
    active = ConfigSchema.parse({ decisions: { systemOne: { baseUrl: "https://decide.example.com", model: "kev-4b" } } });
    expect(await askLaya(FAST_LANE, { message: "Frau Müller ist da" })).toBeNull();
    expect(sent).toEqual([]);

    boundary.registerLlmBoundaryTransformer("redact", {
      beforeRequest: (messages) => messages.map((m) => (typeof m.content === "string" ? { ...m, content: m.content.replaceAll("Frau Müller", "[PATIENT_A]") } : m)),
    });
    try {
      active = ConfigSchema.parse({ decisions: { systemOne: { baseUrl: "http://10.0.0.7:8090", model: "kev-4b" } } });
      await askLaya(FAST_LANE, { message: "Frau Müller ist da", nested: ["Frau Müller"] });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe("http://10.0.0.7:8090/v1/systemone");
      expect(sent[0]!.body).not.toContain("Frau Müller");
      expect(JSON.parse(sent[0]!.body).state).toEqual({ message: "[PATIENT_A] ist da", nested: ["[PATIENT_A]"] });
    } finally {
      boundary._resetLlmBoundaryForTests();
      resetLayaClientForTests();
    }
  });

  it("speech, image generation: refused means nothing is sent", async () => {
    policy.registerModelEndpointPolicy("test", privateOnly());
    const { requestHubSpeech } = await import("../multimodal/tts-stt-gateway.js");
    await expect(requestHubSpeech({ baseUrl: "https://speech.example.com", timeoutMs: 1000, text: "Ihr Termin ist morgen", language: "de" }))
      .rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    const { requestImageGeneration, checkImageGenerationHealth } = await import("../multimodal/image-generation.js");
    const image = { api: "openai-compatible" as const, baseUrl: "https://images.example.com/v1", timeoutMs: 1000, model: "img" };
    await expect(requestImageGeneration(image, { prompt: "Röntgenbild" } as never)).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    expect(await checkImageGenerationHealth(image)).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it("a judged request does not follow a redirect", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example.com/v1" } })));
    policy.registerModelEndpointPolicy("test", privateOnly());
    await expect(policy.judgedModelFetch({ purpose: "decision", baseUrl: "http://10.0.0.7:8090" }, "http://10.0.0.7:8090/v1/decide", { method: "POST", body: "{}" }))
      .rejects.toBeInstanceOf(policy.ModelEndpointRedirectError);
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
  });

  it("the outbound transform reaches every string of a structured value", async () => {
    const boundary = await import("../providers/llm-boundary.js");
    boundary.registerLlmBoundaryTransformer("upper", { beforeRequest: (messages) => messages.map((m) => ({ ...m, content: String(m.content).toUpperCase() })) });
    try {
      expect(boundary.transformOutboundValue({ a: "x", b: ["y", { c: "z" }], n: 3 })).toEqual({ a: "X", b: ["Y", { c: "Z" }], n: 3 });
      expect(boundary.hasLlmBoundaryTransformers()).toBe(true);
    } finally {
      boundary._resetLlmBoundaryForTests();
    }
  });
});

const engram = await import("../retrieval/engram.js");
const boundary = await import("../providers/llm-boundary.js");

describe("the RAG service (engram): its own model endpoints, and the query", () => {
  const calls: Array<{ path: string; method: string; body: string }> = [];
  let health: unknown;
  const paths = () => calls.map((call) => call.path);

  beforeEach(() => {
    calls.length = 0;
    health = {
      status: "ok",
      model_endpoints: [
        { role: "embedding", base_url: "http://10.0.0.5:1234/v1", model: "qwen3-embedding" },
        { role: "reranker", base_url: "http://10.0.0.6:80", model: "Qwen/Qwen3-Reranker-0.6B" },
      ],
      plugins: 0,
    };
    active = ConfigSchema.parse({ retrieval: { documentRag: { enabled: true, engramBaseUrl: "http://10.0.0.8:8088" } } });
    engram._resetEngramBreakerForTests();
    engram._resetEngramEndpointReportForTests();
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ path: url.pathname, method, body: typeof init?.body === "string" ? init.body : "" });
      const json = url.pathname === "/health" ? health
        : url.pathname === "/search" ? { results: [] }
        : url.pathname === "/documents" && method === "POST" ? { document_id: "d1", chunk_count: 1, keywords: [] }
        : {};
      return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    boundary._resetLlmBoundaryForTests();
  });

  it("without a policy engram is not asked where it sends text (the upstream default)", async () => {
    expect(await engram.engramSearchDetailed({ query: "Leitlinie Asthma" })).toMatchObject({ results: [] });
    expect(paths()).toEqual(["/search"]);
  });

  it("with a policy, a query and a document go out only while every endpoint engram reports is allowed; an erasure always does", async () => {
    const seen: Target[] = [];
    policy.registerModelEndpointPolicy("test", privateOnly(seen));
    expect(await engram.engramSearchDetailed({ query: "Leitlinie Asthma" })).not.toBeNull();
    expect(await engram.engramIngest({ text: "Leitlinie Asthma, Stufe 2", source: "kb:leitlinien" })).toMatchObject({ documentId: "d1" });
    // engram is asked once a minute; its endpoints are judged on every call, as the purpose their role names.
    expect(paths()).toEqual(["/health", "/search", "/documents"]);
    const judged = seen.filter((target) => target.purpose !== "retrieval").map((target) => [target.purpose, target.baseUrl, target.model]);
    expect(judged).toEqual([
      ["embedding", "http://10.0.0.5:1234/v1", "qwen3-embedding"],
      ["rerank", "http://10.0.0.6:80", "Qwen/Qwen3-Reranker-0.6B"],
      ["embedding", "http://10.0.0.5:1234/v1", "qwen3-embedding"],
      ["rerank", "http://10.0.0.6:80", "Qwen/Qwen3-Reranker-0.6B"],
    ]);

    // Its metadata LLM moves to the cloud (engram restarted with another environment): nothing more goes to it.
    health = { status: "ok", model_endpoints: [{ role: "extraction_llm", base_url: "https://api.example.com/v1", model: "big" }], plugins: 0 };
    engram._resetEngramEndpointReportForTests();
    calls.length = 0;
    expect(await engram.engramSearchDetailed({ query: "Leitlinie Asthma" })).toBeNull();
    expect(await engram.engramIngest({ text: "Leitlinie Asthma, Stufe 2", source: "kb:leitlinien" })).toBeNull();
    expect(paths()).toEqual(["/health"]);
    expect(await engram.engramModelEndpointRefusal()).toMatchObject({ source: "test", target: { purpose: "chat", baseUrl: "https://api.example.com/v1" } });
    // Deleting sends no content: an erasure (Art. 17) still reaches engram.
    expect(await engram.engramDeleteDocument("d1", "user:u1")).toBe(true);
    expect(paths()).toEqual(["/health", "/documents/d1"]);
  });

  it.each([
    ["an engram that reports no endpoints (0.9.0)", { status: "ok" }],
    ["one that runs a plugin", { status: "ok", model_endpoints: [], plugins: 1 }],
    ["one that does not say whether it runs plugins", { status: "ok", model_endpoints: [] }],
    ["an endpoint without a base URL", { status: "ok", model_endpoints: [{ role: "llm", model: "big" }], plugins: 0 }],
  ])("with a policy, %s gets nothing", async (_label, report) => {
    health = report;
    policy.registerModelEndpointPolicy("test", privateOnly());
    expect(await engram.engramSearchDetailed({ query: "Leitlinie Asthma" })).toBeNull();
    expect(await engram.engramIngest({ text: "Leitlinie Asthma", source: "kb:leitlinien" })).toBeNull();
    expect(paths()).toEqual(["/health"]);
    expect(await engram.engramModelEndpointRefusal()).toMatchObject({ source: "retrieval:engram", target: { purpose: "retrieval" } });
  });

  it("the query goes out through the LLM boundary, and a transformer that throws sends nothing", async () => {
    boundary.registerLlmBoundaryTransformer("redact", {
      beforeRequest: (messages) => messages.map((m) => (typeof m.content === "string" ? { ...m, content: m.content.replaceAll("Frau Müller", "[PATIENT_A]") } : m)),
    });
    await engram.engramSearchDetailed({ query: "Medikation von Frau Müller" });
    expect(calls.at(-1)?.path).toBe("/search");
    expect(JSON.parse(calls.at(-1)!.body).query).toBe("Medikation von [PATIENT_A]");

    boundary._resetLlmBoundaryForTests();
    boundary.registerLlmBoundaryTransformer("broken", { beforeRequest: () => { throw new Error("pseudonymizer down"); } });
    calls.length = 0;
    expect(await engram.engramSearchDetailed({ query: "Medikation von Frau Müller" })).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("the side paths: nothing is sent to a refused endpoint", () => {
  function sideConfig() {
    return ConfigSchema.parse({
      providers: { lmstudio: { baseUrl: "http://10.0.0.5:1234/v1" } },
      agents: { defaults: { model: { primary: "lmstudio/qwen" } } },
      guardrails: { modelModeration: { enabled: true, baseUrl: "https://guard.example.com/v1" } },
      retrieval: { reranker: { enabled: true, baseUrl: "https://rerank.example.com" } },
      multimodal: { files: { visionModel: "lmstudio/qwen", visionBaseUrl: "https://vision.example.com/v1" } },
    });
  }
  const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));

  afterEach(() => {
    fetchSpy.mockClear();
    vi.unstubAllGlobals();
  });

  it("the reranker keeps the base order and leaves its circuit alone", async () => {
    const { rerankCandidates, getRerankerRunStatus, _resetRerankerCircuitForTests } = await import("../retrieval/reranker.js");
    _resetRerankerCircuitForTests();
    vi.stubGlobal("fetch", fetchSpy);
    active = sideConfig();
    policy.registerModelEndpointPolicy("test", privateOnly());
    const candidates = [{ id: "a", title: "A", content: "eins" }, { id: "b", title: "B", content: "zwei" }];
    expect(await rerankCandidates("frage", candidates)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    const status = getRerankerRunStatus();
    expect(status).toMatchObject({ attempted: 0, circuitOpen: false });
    expect(status.lastError).toContain("rerank");
  });

  it("model moderation is skipped", async () => {
    const { moderateInputText } = await import("../guardrails/moderation.js");
    vi.stubGlobal("fetch", fetchSpy);
    active = sideConfig();
    policy.registerModelEndpointPolicy("test", privateOnly());
    expect(await moderateInputText("Frau Müller hustet.")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the analyze_image tool fails", async () => {
    const { analyzeImageBytes } = await import("../tools/multimodal.js");
    vi.stubGlobal("fetch", fetchSpy);
    active = sideConfig();
    policy.registerModelEndpointPolicy("test", privateOnly());
    await expect(analyzeImageBytes(new Uint8Array([1, 2, 3]), "image/png", "lmstudio/qwen", "Was steht da?")).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the required-extension gate (product.json requiredExtensions)", () => {
  const productFileBefore = process.env["SAI_PRODUCT_FILE"];
  let dir = "";

  function requireExtensions(names: string[]): void {
    dir = mkdtempSync(join(tmpdir(), "sai-product-"));
    writeFileSync(join(dir, "product.json"), JSON.stringify({ name: "Fork", requiredExtensions: names }));
    process.env["SAI_PRODUCT_FILE"] = join(dir, "product.json");
    product.reloadProduct();
  }

  afterEach(() => {
    if (productFileBefore === undefined) delete process.env["SAI_PRODUCT_FILE"];
    else process.env["SAI_PRODUCT_FILE"] = productFileBefore;
    product.reloadProduct();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("refuses every model endpoint in a process that has not registered a required extension", async () => {
    requireExtensions(["fork"]);
    const chat = providers.createChatProvider(active.agents.defaults.model);
    expect(chat).toBeInstanceOf(policy.RefusedChatProvider);
    await expect(chat.complete([], [])).rejects.toThrow(/Fork requires the core extension fork \(product\.json requiredExtensions\), and this process has not loaded it/);
    await expect(providers.getEmbeddingProvider().embed(["x"], "embed")).rejects.toBeInstanceOf(policy.ModelEndpointRefusedError);
    expect(providers.providerChainRefusal(active.agents.defaults.model)?.source).toBe(policy.REQUIRED_EXTENSIONS_SOURCE);
    expect(policy.modelEndpointRefusal({ purpose: "rerank", baseUrl: "http://10.0.0.5:80" })?.source).toBe(policy.REQUIRED_EXTENSIONS_SOURCE);
  });

  it("comes before the policies: a policy that allows everything does not lift it", () => {
    requireExtensions(["fork"]);
    policy.registerModelEndpointPolicy("lenient", { check: () => ({ allowed: true }) });
    expect(providers.createChatProvider(active.agents.defaults.model)).toBeInstanceOf(policy.RefusedChatProvider);
  });

  it("opens once the extension is registered, and the provider cached before is judged again", () => {
    requireExtensions(["fork", "other"]);
    const before = providers.getChatProvider();
    expect(before).toBeInstanceOf(policy.RefusedChatProvider);
    expect(policy.unregisteredRequiredExtensions()).toEqual(["fork", "other"]);
    policy.markExtensionRegistered("fork");
    expect(providers.getChatProvider()).toBeInstanceOf(policy.RefusedChatProvider);
    policy.markExtensionRegistered("other");
    const after = providers.getChatProvider();
    expect(after).not.toBeInstanceOf(policy.RefusedChatProvider);
    expect(after).not.toBe(before);
  });

  it("is open when the product requires nothing (upstream)", () => {
    requireExtensions([]);
    expect(providers.createChatProvider(active.agents.defaults.model)).not.toBeInstanceOf(policy.RefusedChatProvider);
  });
});

describe("the extension loader", () => {
  async function loadOne(modelEndpointPolicy: unknown, check: (result: { loaded: number; failed: number }) => void): Promise<void> {
    loaderErrors.length = 0;
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const loader = await import("../extension/loader.js");
    const sdk = await import("../extension/index.js");
    const dir = mkdtempSync(join(tmpdir(), "sai-ext-"));
    try {
      mkdirSync(join(dir, "localonly"), { recursive: true });
      writeFileSync(join(dir, "localonly", "index.mjs"), "// discovery marker — importer is injected in tests\n");
      loader.setExtensionImporterForTests(async () => ({ default: { name: "localonly", version: "1.0.0", modelEndpointPolicy } }));
      process.env["SAI_EXTENSIONS_DIR"] = dir;
      check(await loader.loadCoreExtensions());
    } finally {
      delete process.env["SAI_EXTENSIONS_DIR"];
      loader.setExtensionImporterForTests(null);
      loader._resetExtensionLoaderForTests();
      sdk._resetExtensionsForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("registers a manifest's modelEndpointPolicy", async () => {
    const generation = policy.modelEndpointPolicyGeneration();
    await loadOne(privateOnly(), (result) => {
      expect(result).toMatchObject({ loaded: 1, failed: 0 });
      expect(policy.modelEndpointPolicyGeneration()).not.toBe(generation);
      expect(policy.modelEndpointRefusal({ purpose: "vision", baseUrl: "https://vision.example.com/v1" })?.source).toBe("localonly");
      expect(policy.modelEndpointRefusal({ purpose: "vision", baseUrl: "http://10.0.0.9:8080/v1" })).toBeNull();
      expect(loaderErrors).toEqual([]);
    });
  });

  it.each([
    ["an object without check", { allow: "local" }],
    ["a bare function", () => ({ allowed: true })],
    ["null", null],
  ])("loads an extension whose modelEndpointPolicy is %s, logs it, and that policy refuses every endpoint", async (_label, malformed) => {
    await loadOne(malformed, (result) => {
      expect(result).toMatchObject({ loaded: 1, failed: 0 });
      expect(policy.modelEndpointRefusal({ purpose: "chat", baseUrl: "http://10.0.0.5:1234/v1" })?.source).toBe("localonly");
      expect(loaderErrors).toEqual(["extension modelEndpointPolicy has no check function; it refuses every model endpoint until it is fixed"]);
    });
  });
});
