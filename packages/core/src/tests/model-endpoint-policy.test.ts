import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("is the plain provider for an allowed endpoint, and is judged again once a policy is registered", async () => {
    const { types } = await import("node:util");
    active = configWith({ model: { embeddingBaseUrl: "https://embed.example.com/v1" } });
    const unjudged = providers.getEmbeddingProvider();
    expect(types.isProxy(unjudged)).toBe(false);

    policy.registerModelEndpointPolicy("test", privateOnly());
    expect(types.isProxy(providers.getEmbeddingProvider())).toBe(true);

    active = configWith();
    expect(types.isProxy(providers.getEmbeddingProvider())).toBe(false);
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
