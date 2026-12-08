import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelConfig, ModelProfile } from "../config/schema.js";
import type { LLMMessage, LLMToolDef, StreamChunk } from "../providers/lmstudio.js";

vi.mock("../audit/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/logger.js")>();
  return { ...actual, logAudit: vi.fn() };
});

const {
  LMStudioProvider,
  detectThinkingFamily,
  resolveThinkingControls,
  recommendedQwenSampling,
  resolveSamplingForCall,
  normalizeMessagesForModel,
  effortForEndpoint,
  noteRejectedReasoningEffort,
  toolCallPrefillSyntaxFor,
  _resetRejectedReasoningEffortsForTests,
} = await import("../providers/lmstudio.js");
const { resolveModelProfile, matchesAny, _setModelProfilesForTests, BUILTIN_MODEL_PROFILES } = await import("../providers/model-profiles.js");
const { wrapEmbeddingQueryForModel } = await import("../providers/embeddings.js");
const { buildModelExecutionGuidance } = await import("../agent/sub-agent-prompt-guidance.js");
const { ConfigSchema, ModelProfileSchema } = await import("../config/schema.js");
const CONFIG_ENV = ["SAI_CONFIG_PATH", "SAI_WORKSPACE_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH"] as const;

type Effort = "none" | "low" | "medium" | "high" | "xhigh";
type Cfg = { enableThinking?: boolean; reasoningEffort?: Effort };

afterEach(() => {
  _setModelProfilesForTests(undefined);
  _resetRejectedReasoningEffortsForTests();
});

// ─── The oracle: the id tests the profiles replaced, copied verbatim from before ──────────────
//
// Every per-model decision used to be a substring or regex test on the id. These are those
// functions as they were (lmstudio.ts, embeddings.ts, multimodal.ts, sub-agent-prompt-guidance.ts
// before 2026-12-04), so the built-in profiles can be held to them over many ids and configs.
const OLD = (() => {
  const QWEN_EFFORT_VERSION_RE = /qwen-?3\.(?:[89]|\d{2,})/;
  const DELIBERATE = new Set(["medium", "high", "xhigh"]);
  const isQwen = (id: string) => id.toLowerCase().includes("qwen");
  const family = (id: string) => {
    const m = id.toLowerCase();
    if (m.includes("gpt-oss") || m.includes("gpt_oss")) return "gpt-oss";
    if (m.includes("deepseek")) return "deepseek";
    if (m.includes("qwen") && QWEN_EFFORT_VERSION_RE.test(m)) return "qwen-effort";
    if (m.includes("qwen") || m.includes("glm") || m.includes("gemma-4")) return "enable_thinking";
    return "none";
  };
  const normalizeQwenEffort = (e: Effort): Effort => (e === "high" ? "xhigh" : e);
  const wireQwenEffort = (e: Effort) => (e === "xhigh" || e === "high" ? "xhigh" : e === "medium" ? "medium" : e === "low" ? "low" : "none");
  const gptOssEffort = (cfg: Cfg): Effort | undefined => {
    if (cfg.reasoningEffort === "xhigh") return "high";
    if (cfg.reasoningEffort === "none") return "low";
    if (cfg.reasoningEffort) return cfg.reasoningEffort;
    if (cfg.enableThinking === false) return "low";
    if (cfg.enableThinking === true) return "high";
    return undefined;
  };
  const controls = (id: string, cfg: Cfg): Record<string, unknown> => {
    switch (family(id)) {
      case "qwen-effort": {
        const effort = cfg.reasoningEffort ? normalizeQwenEffort(cfg.reasoningEffort)
          : cfg.enableThinking === false ? "none" : cfg.enableThinking === true ? "medium" : undefined;
        if (!effort) return {};
        return { reasoningEffort: wireQwenEffort(effort) };
      }
      case "enable_thinking": {
        const pinned = cfg.reasoningEffort ? normalizeQwenEffort(cfg.reasoningEffort) : undefined;
        const veto = pinned !== undefined && DELIBERATE.has(pinned);
        const off = pinned === "none" || (cfg.enableThinking === false && !veto);
        const contradict = cfg.enableThinking === false && veto;
        return {
          ...(cfg.enableThinking !== undefined && !contradict ? { chatTemplateKwargs: { enable_thinking: cfg.enableThinking } } : {}),
          ...(off ? { reasoningEffort: "none" } : {}),
        };
      }
      case "deepseek":
        return cfg.enableThinking === true ? { chatTemplateKwargs: { thinking: true } } : {};
      case "gpt-oss": {
        const effort = gptOssEffort(cfg);
        return effort ? { reasoningEffort: effort, systemReasoningLine: `Reasoning: ${effort}` } : {};
      }
      default:
        return {};
    }
  };
  const sampling = (id: string, cfg: Cfg) => {
    if (!isQwen(id)) return null;
    if (family(id) === "qwen-effort") {
      const effort = cfg.reasoningEffort ?? (cfg.enableThinking === false ? "none" : undefined);
      if (effort === "none") return { temperature: 0.7, topP: 0.8 };
      return { temperature: 1.0, topP: 0.95 };
    }
    if (cfg.enableThinking === undefined) return null;
    return cfg.enableThinking ? { temperature: 0.6, topP: 0.95 } : { temperature: 0.7, topP: 0.8 };
  };
  const samplingForCall = (id: string, wire: { reasoningEffort?: string; enableThinking?: boolean }, pinned: { temperature?: number; topP?: number }) => {
    const pinnedTemp = pinned.temperature;
    if (pinned.topP !== undefined) return { temperature: pinnedTemp ?? 0.3, topP: pinned.topP };
    if (!isQwen(id)) return { temperature: pinnedTemp ?? 0.3 };
    const on = wire.reasoningEffort !== "none" && wire.enableThinking !== false;
    const rec = sampling(id, { enableThinking: on });
    if (!rec) return { temperature: pinnedTemp ?? 0.3 };
    if (on) return { temperature: rec.temperature, topP: rec.topP, ...(pinnedTemp !== undefined ? { ignoredTemperaturePin: pinnedTemp } : {}) };
    return { temperature: pinnedTemp ?? rec.temperature, topP: rec.topP };
  };
  return {
    family,
    controls,
    sampling,
    samplingForCall,
    gemmaFold: (id: string) => id.toLowerCase().includes("gemma"),
    visionThinkingOff: (id: string) => /(qwen|gemma-4)/i.test(id),
    embeddingInstruct: (id: string) => /qwen\d*[-.]?\d*-?embedding/i.test(id),
    compactGuidance: (id: string) => id.toLowerCase().includes("gemma-4-e4b-it"),
  };
})();

const IDS = [
  "qwen", "qwen4", "qwen4-35b-a3b", "QWEN4-35B-A3B", "lmstudio/qwen", "qwen/qwen3.6-35b-a3b", "lmstudio/qwen/qwen3.6-35b-a3b",
  "Qwen3.5-9B", "qwen3-0.6b", "qwen2.5:7b", "qwen2.5-coder-32b", "qwen3-vl-30b",
  "qwen3.8-27b", "qwen/qwen3.8-27b", "Qwen3.8-2.4T-A95B", "qwen3.9-plus", "qwen3.10-next", "qwen-3.8-mini",
  "glm-4.6", "GLM-4.5-Air", "zai/glm-4.7",
  "gemma-4-26b-a4b-it", "gemma-4-e4b-it", "lmstudio/gemma-4-e4b-it", "corsair/gemma-4-e4b", "gemma-3-27b-it", "google/gemma-2-9b",
  "deepseek-v3.1", "deepseek-v4-flash", "deepseek-r1-distill-qwen-32b",
  "openai/gpt-oss-20b", "gpt_oss_120b", "gpt-oss-120b",
  "mistral-small-3", "meta/llama-3.3-70b", "claude-sonnet-4-6", "",
  "text-embedding-qwen3-embedding-0.6b", "Qwen/Qwen3-Embedding-0.6B", "qwen3-embedding", "nomic-embed-text",
];
/**
 * THE ONE DELIBERATE DIVERGENCE (Phase 4, 2026-12-07): a Qwen4 id gets the built-in "qwen4"
 * profile, where the id tests put it under the enable_thinking toggle. Its thinking controls and
 * sampling are pinned in "the built-in qwen4 profile" below; everything else about it (the vision
 * thinking-off, no fold, no embedding instruction, no compact guidance) is still held to the oracle.
 */
const DIVERGES_SINCE_PHASE_4 = (id: string) => resolveModelProfile(id).applied.includes("builtin:qwen4");
const ORACLE_IDS = IDS.filter((id) => !DIVERGES_SINCE_PHASE_4(id));
const EFFORTS: Array<Effort | undefined> = [undefined, "none", "low", "medium", "high", "xhigh"];
const TOGGLES: Array<boolean | undefined> = [undefined, true, false];
const CFGS: Cfg[] = TOGGLES.flatMap((enableThinking) => EFFORTS.map((reasoningEffort) => ({
  ...(enableThinking !== undefined ? { enableThinking } : {}),
  ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
})));

describe("the built-in profiles reproduce the id tests they replaced", () => {
  it("only the Qwen4 ids are taken out of the oracle, and they are the ones named", () => {
    expect(IDS.filter(DIVERGES_SINCE_PHASE_4)).toEqual(["qwen4", "qwen4-35b-a3b", "QWEN4-35B-A3B"]);
  });

  it("thinking family, controls and recommended sampling: every id x every config", () => {
    let compared = 0;
    for (const id of ORACLE_IDS) {
      expect(detectThinkingFamily(id), id).toBe(OLD.family(id));
      for (const cfg of CFGS) {
        expect(resolveThinkingControls(id, cfg), `${id} ${JSON.stringify(cfg)}`).toEqual(OLD.controls(id, cfg));
        expect(recommendedQwenSampling(id, cfg), `${id} ${JSON.stringify(cfg)}`).toEqual(OLD.sampling(id, cfg));
        compared += 1;
      }
    }
    expect(compared).toBe(ORACLE_IDS.length * 18);
  });

  it("sampling per call: every id x every wire state x every pin", () => {
    const wires = [{}, { reasoningEffort: "none" }, { reasoningEffort: "low" }, { enableThinking: false }, { enableThinking: true }, { reasoningEffort: "medium", enableThinking: true }];
    const pins = [{}, { temperature: 0.2 }, { topP: 0.9 }, { temperature: 0.2, topP: 0.9 }];
    for (const id of ORACLE_IDS) {
      for (const wire of wires) {
        for (const pin of pins) {
          expect(resolveSamplingForCall(id, wire, pin), `${id} ${JSON.stringify(wire)} ${JSON.stringify(pin)}`)
            .toEqual(OLD.samplingForCall(id, wire, pin));
        }
      }
    }
  });

  it("the system-role fold, vision thinking-off, embedding instruction and prompt guidance", () => {
    const messages: LLMMessage[] = [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }];
    for (const id of IDS) {
      const folded = normalizeMessagesForModel(messages, id);
      expect(folded[0]!.role === "user", `fold ${id}`).toBe(OLD.gemmaFold(id));
      expect(resolveModelProfile(id).visionDisableThinking, `vision ${id}`).toBe(OLD.visionThinkingOff(id));
      expect(wrapEmbeddingQueryForModel("q", id) !== "q", `embedding ${id}`).toBe(OLD.embeddingInstruct(id));
      expect(buildModelExecutionGuidance(id, true) !== "", `guidance ${id}`).toBe(OLD.compactGuidance(id));
    }
  });

  it("no built-in names a tool-call prefill: a name match is not proof of the server's grammar", () => {
    for (const builtin of BUILTIN_MODEL_PROFILES) expect(builtin.toolCalls, builtin.name).toBeUndefined();
    for (const id of IDS) expect(resolveModelProfile(id).toolCallPrefill, id).toBeUndefined();
    expect(toolCallPrefillSyntaxFor({ primary: "lmstudio/qwen2.5:7b", toolCallPrefill: { "lmstudio/qwen": "qwen-xml" } })).toBeUndefined();
  });

  it("the oracle discriminates: a profile edit shows up as a difference from it", () => {
    _setModelProfilesForTests({ qwen: { sampling: { thinking: { temperature: 0.9 } } } });
    expect(recommendedQwenSampling("qwen", { enableThinking: true })).not.toEqual(OLD.sampling("qwen", { enableThinking: true }));
    _setModelProfilesForTests({ glm: { thinking: { offEffort: null } } });
    expect(resolveThinkingControls("glm-4.6", { enableThinking: false })).not.toEqual(OLD.controls("glm-4.6", { enableThinking: false }));
  });
});

describe("matching", () => {
  it("ids and globs ignore case, and a provider prefix is optional on either side", () => {
    expect(matchesAny(["qwen4-35b-a3b"], "QWEN4-35B-A3B")).toBe(true);
    expect(matchesAny(["lmstudio/qwen4-35b-a3b"], "qwen4-35b-a3b")).toBe(true);
    expect(matchesAny(["qwen4-35b-a3b"], "lmstudio/qwen4-35b-a3b")).toBe(true);
    expect(matchesAny(["qwen4*"], "qwen4-35b-a3b-node2")).toBe(true);
    expect(matchesAny(["qwen4*"], "qwen")).toBe(false);
    expect(matchesAny(["qwen?"], "qwen4")).toBe(true);
    expect(matchesAny(["qwen?"], "qwen")).toBe(false);
    expect(matchesAny(["qwen"], "qwen4")).toBe(false);
    // Glob characters only: a dot is literal.
    expect(matchesAny(["qwen3.6*"], "qwen3x6-35b")).toBe(false);
  });

  it("a /regex/ is tested against the id as given, with its own flags", () => {
    expect(matchesAny(["/^qwen4/"], "qwen4-35b-a3b")).toBe(true);
    expect(matchesAny(["/^qwen4/"], "lmstudio/qwen4-35b-a3b")).toBe(false);
    expect(matchesAny(["/^QWEN4/"], "qwen4")).toBe(false);
    expect(matchesAny(["/^QWEN4/i"], "qwen4")).toBe(true);
    // A g flag would make test() stateful between calls.
    expect([1, 2, 3].map(() => matchesAny(["/qwen/g"], "qwen"))).toEqual([true, true, true]);
  });

  it("the schema refuses a regex that does not compile, and a bad profile name", () => {
    expect(ModelProfileSchema.safeParse({ match: ["/qwen(/"] }).success).toBe(false);
    expect(ModelProfileSchema.safeParse({ match: ["qwen(*"] }).success).toBe(true);
    expect(ConfigSchema.safeParse({ models: { profiles: { "bad name": {} } } }).success).toBe(false);
    expect(ConfigSchema.parse({}).models.profiles).toEqual({});
  });
});

describe("layering", () => {
  it("a configured profile adds to the built-ins, later wins field by field, and sources say who set what", () => {
    _setModelProfilesForTests({ "qwen4-card": { match: ["qwen"], sampling: { thinking: { temperature: 1.0, topK: 20 } } } });
    const profile = resolveModelProfile("qwen");
    expect(profile.applied).toEqual(["builtin:qwen", "config:qwen4-card"]);
    expect(profile.sampling?.thinking).toEqual({ temperature: 1.0, topP: 0.95, topK: 20 });
    expect(profile.sources["sampling.thinking.temperature"]).toBe("config:qwen4-card");
    expect(profile.sources["sampling.thinking.topP"]).toBe("builtin:qwen");
    expect(profile.sources["thinking.toggleKey"]).toBe("builtin:qwen");
  });

  it("null removes an inherited value", () => {
    _setModelProfilesForTests({ "no-card": { match: ["qwen"], sampling: null } });
    expect(resolveModelProfile("qwen").sampling).toBeUndefined();
    expect(recommendedQwenSampling("qwen", { enableThinking: true })).toBeNull();
    expect(resolveSamplingForCall("qwen", {}, { temperature: 0.2 })).toEqual({ temperature: 0.2 });
  });

  it("naming a mechanism replaces the thinking block; editing a field keeps the rest", () => {
    _setModelProfilesForTests({ effort: { match: ["qwen"], thinking: { mechanism: "effort", levels: { high: "high" } } } });
    const replaced = resolveModelProfile("qwen").thinking;
    expect(replaced).toEqual({ mechanism: "effort", levels: { high: "high" } });
    expect(resolveModelProfile("qwen").sources["thinking.offEffort"]).toBeUndefined();

    _setModelProfilesForTests({ edit: { match: ["qwen"], thinking: { vetoLevels: ["xhigh"] } } });
    const edited = resolveModelProfile("qwen").thinking;
    expect(edited).toMatchObject({ mechanism: "toggle", toggleKey: "enable_thinking", offEffort: "none", vetoLevels: ["xhigh"] });
    // medium no longer vetoes the off-switch.
    expect(resolveThinkingControls("qwen", { enableThinking: false, reasoningEffort: "medium" }))
      .toEqual({ chatTemplateKwargs: { enable_thinking: false }, reasoningEffort: "none" });
  });

  it("a configured profile named like a built-in edits it, keeping its match unless it gives one", () => {
    _setModelProfilesForTests({ "gpt-oss": { thinking: { systemLine: "reasoning effort: {effort}" } } });
    expect(resolveThinkingControls("openai/gpt-oss-20b", { reasoningEffort: "medium" }))
      .toEqual({ reasoningEffort: "medium", systemReasoningLine: "reasoning effort: medium" });
    expect(resolveModelProfile("openai/gpt-oss-20b").applied).toEqual(["builtin:gpt-oss", "config:gpt-oss"]);

    _setModelProfilesForTests({ "gpt-oss": { match: ["my-reasoner"] } });
    expect(detectThinkingFamily("openai/gpt-oss-20b")).toBe("none");
    expect(detectThinkingFamily("my-reasoner")).toBe("gpt-oss");
  });

  it("extends: a built-in's fields (not its match), a configured profile's, and a cycle is ignored", () => {
    _setModelProfilesForTests({
      base: { thinking: { mechanism: "toggle", toggleKey: "thinking_mode", sendOff: true } },
      child: { match: ["acme-*"], extends: "base", sampling: { thinking: { temperature: 0.8 } } },
      oss: { match: ["house-reasoner"], extends: "gpt-oss" },
      a: { match: ["loop"], extends: "b", promptGuidance: "compact-specialist" },
      b: { extends: "a" },
    });
    expect(resolveThinkingControls("acme-7b", { enableThinking: false })).toEqual({ chatTemplateKwargs: { thinking_mode: false } });
    expect(resolveModelProfile("acme-7b").applied).toEqual(["config:base", "config:child"]);
    expect(resolveThinkingControls("house-reasoner", { enableThinking: true }))
      .toEqual({ reasoningEffort: "high", systemReasoningLine: "Reasoning: high" });
    // `base` has no match of its own: it applies only through `extends`.
    expect(resolveModelProfile("base").applied).toEqual([]);
    expect(resolveModelProfile("loop").promptGuidance).toBe("compact-specialist");
  });

  it("the resolved profile is cached per configured set and recomputed when the set changes", () => {
    const first = resolveModelProfile("qwen");
    expect(resolveModelProfile("qwen")).toBe(first);
    _setModelProfilesForTests({ x: { match: ["qwen"], promptGuidance: "compact-specialist" } });
    expect(resolveModelProfile("qwen")).not.toBe(first);
    expect(resolveModelProfile("qwen").promptGuidance).toBe("compact-specialist");
  });

  it("the loaded config's models.profiles apply, and a reload with other profiles is picked up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "starlingai-model-profiles-"));
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    const saved = Object.fromEntries(CONFIG_ENV.map((key) => [key, process.env[key]]));
    const write = (profiles: Record<string, ModelProfile>) =>
      writeFileSync(join(configDir, "10-test.json"), JSON.stringify({ workspacePath: dir, models: { profiles } }), "utf8");
    try {
      process.env["SAI_CONFIG_PATH"] = configDir;
      process.env["SAI_MUTABLE_CONFIG_PATH"] = join(dir, "mutable.json");
      write({ house: { match: ["house-*"], extends: "gpt-oss" } });
      // The loader fixes its config source at import, so the modules are loaded afresh here.
      vi.resetModules();
      const loader = await import("../config/loader.js");
      const provider = await import("../providers/lmstudio.js");
      // Nothing loaded: the provider never pulls a config in to resolve a profile.
      expect(provider.detectThinkingFamily("house-7b")).toBe("none");
      loader.loadConfig();
      expect(provider.detectThinkingFamily("house-7b")).toBe("gpt-oss");

      write({ house: { match: ["house-*"], extends: "deepseek" } });
      loader.resetConfigForTests();
      loader.loadConfig();
      expect(provider.detectThinkingFamily("house-7b")).toBe("deepseek");
      loader.resetConfigForTests();
    } finally {
      for (const key of CONFIG_ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an explicit profile set resolves without touching the configured one", () => {
    const candidate: Record<string, ModelProfile> = { y: { match: ["qwen"], vision: { disableThinking: false } } };
    expect(resolveModelProfile("qwen", candidate).visionDisableThinking).toBe(false);
    expect(resolveModelProfile("qwen").visionDisableThinking).toBe(true);
  });
});

// ─── A configured profile changes what goes on the wire ────────────────────────────────────

const messages: LLMMessage[] = [
  { role: "system", content: "You are a judge." },
  { role: "user", content: "Is water wet? Answer YES or NO." },
];
const tools: LLMToolDef[] = [{
  name: "record_verdict",
  description: "Record the verdict",
  parameters: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] },
}];

function mockProvider(cfg: Partial<ModelConfig>, opts: { baseUrl?: string; fail?: () => unknown; chunks?: string[] } = {}) {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new LMStudioProvider(
    opts.baseUrl ?? "http://localhost:1234/v1",
    "test",
    { contextWindow: 8192, maxTokens: 64, ...cfg } as ModelConfig,
    { maxRetries: 0 },
  );
  (provider as unknown as { client: unknown }).client = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          bodies.push(body);
          if (opts.fail) throw opts.fail();
          if (body["stream"]) {
            const contents = opts.chunks ?? ["YES"];
            return (async function* () {
              for (const content of contents) yield { choices: [{ delta: { content }, finish_reason: null }] };
              yield { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 } };
            })();
          }
          return {
            choices: [{ message: { content: "YES", tool_calls: [] }, finish_reason: "stop" }],
            usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 },
          };
        },
      },
    },
  };
  return { provider, bodies };
}

/** A Qwen4 profile of the kind Phase 4 will measure: graded effort, the card's sampling. */
const QWEN4_PROFILE: Record<string, ModelProfile> = {
  qwen4: {
    match: ["qwen", "qwen4*"],
    thinking: { mechanism: "effort", levels: { none: "none", low: "low", high: "high", xhigh: "xhigh" }, toggleOff: "none" },
    sampling: {
      thinking: { temperature: 1.0, topP: 0.95, topK: 20 },
      nonThinking: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
    },
    chatTemplateKwargs: { preserve_thinking: false },
  },
};

describe("a configured profile reaches the request body", () => {
  beforeEach(() => _setModelProfilesForTests(QWEN4_PROFILE));

  it("a graded level the template knows goes out as the profile spells it, with the card's thinking sampling", async () => {
    const { provider, bodies } = mockProvider({ primary: "lmstudio/qwen", reasoningEffort: "high", temperature: 0.2 });
    await provider.complete(messages, tools);
    await provider.completeViaStream(messages, tools);
    for (const body of bodies) {
      expect(body["reasoning_effort"]).toBe("high");
      expect(body["chat_template_kwargs"]).toEqual({ preserve_thinking: false });
      expect(body["temperature"]).toBe(1.0);
      expect(body["top_p"]).toBe(0.95);
      expect(body["top_k"]).toBe(20);
      expect(body["presence_penalty"]).toBeUndefined();
    }
  });

  it("a level the profile does not map sends nothing (Qwen4 answers 'medium' with HTTP 400)", async () => {
    const { provider, bodies } = mockProvider({ primary: "lmstudio/qwen4-35b-a3b", reasoningEffort: "medium" });
    await provider.complete(messages, tools);
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("thinking off: the off level, the non-thinking sampling, the agent's pin and its own top_k", async () => {
    const { provider, bodies } = mockProvider({ primary: "lmstudio/qwen", enableThinking: false, temperature: 0.2, topK: 40 });
    await provider.complete(messages, tools);
    expect(bodies[0]!["reasoning_effort"]).toBe("none");
    expect(bodies[0]!["temperature"]).toBe(0.2);
    expect(bodies[0]!["top_p"]).toBe(0.8);
    expect(bodies[0]!["top_k"]).toBe(40);
    expect(bodies[0]!["presence_penalty"]).toBe(1.5);
  });

  it("without the profile the same model config sends the built-in toggle (the test discriminates)", async () => {
    _setModelProfilesForTests(undefined);
    const { provider, bodies } = mockProvider({ primary: "lmstudio/qwen", enableThinking: false, reasoningEffort: "high" });
    await provider.complete(messages, tools);
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(bodies[0]).not.toHaveProperty("chat_template_kwargs");
    expect(bodies[0]).not.toHaveProperty("top_k");
  });

  it("a profile's tool-call prefill applies where the model config names none, and the model config wins", () => {
    _setModelProfilesForTests({ q: { match: ["qwen"], toolCalls: { prefill: "qwen-xml" } } });
    expect(toolCallPrefillSyntaxFor({ primary: "lmstudio/qwen" })).toBe("qwen-xml");
    expect(toolCallPrefillSyntaxFor({ primary: "lmstudio/qwen", toolCallPrefill: { "lmstudio/other": "qwen-xml" } })).toBe("qwen-xml");
    _setModelProfilesForTests({ q: { match: ["qwen"], toolCalls: { prefill: null } } });
    expect(toolCallPrefillSyntaxFor({ primary: "lmstudio/qwen", toolCallPrefill: { "lmstudio/qwen": "qwen-xml" } })).toBe("qwen-xml");
    expect(toolCallPrefillSyntaxFor({ primary: "lmstudio/qwen" })).toBeUndefined();
  });
});

// ─── The built-in qwen4 profile (Phase 4, 2026-12-07) ───────────────────────────────────────
//
// Qwen4-35B-A3B's template takes reasoning_effort xhigh|high|low|off (default high), answers
// "medium" with 400 and the toggle together with a level with 500. Low reasoning has issues on this
// version, so high is the level it runs at: "low" and "medium" go out as "high", and the toggle is
// never sent. The low effort tier keeps its off-switch through vetoLevels.

const QWEN4_IDS = ["qwen4", "lmstudio/qwen4-35b-a3b", "qwen4-35b-a3b-node1", "node2/qwen4-35b-a3b", "Qwen4-35B-A3B"];

describe("the built-in qwen4 profile", () => {
  it("applies to Qwen4 ids only, after the qwen toggle it replaces", () => {
    for (const id of QWEN4_IDS) {
      expect(resolveModelProfile(id).applied, id).toEqual(["builtin:qwen", "builtin:qwen4"]);
      expect(detectThinkingFamily(id), id).toBe("qwen-effort");
    }
    for (const id of ["qwen", "lmstudio/qwen", "qwen3.6-35b-a3b", "qwen3-4b", "qwen2.5:14b", "qwen3.8-27b", "qwen40-x", "text-embedding-qwen3-embedding-0.6b"]) {
      expect(resolveModelProfile(id).applied, id).not.toContain("builtin:qwen4");
    }
  });

  it("every thinking call the swarm makes goes out at high, xhigh stays xhigh, off is none", () => {
    const cases: Array<[string, Cfg, Record<string, unknown>]> = [
      ["orchestrator: thinking on", { enableThinking: true }, { reasoningEffort: "high" }],
      ["coder: on + low", { enableThinking: true, reasoningEffort: "low" }, { reasoningEffort: "high" }],
      ["code_analyst: on + medium", { enableThinking: true, reasoningEffort: "medium" }, { reasoningEffort: "high" }],
      ["researcher: off + medium (vetoed)", { enableThinking: false, reasoningEffort: "medium" }, { reasoningEffort: "high" }],
      ["high and max tiers: on + high", { enableThinking: true, reasoningEffort: "high" }, { reasoningEffort: "high" }],
      ["an xhigh pin", { enableThinking: false, reasoningEffort: "xhigh" }, { reasoningEffort: "xhigh" }],
      ["a thinking-off specialist", { enableThinking: false }, { reasoningEffort: "none" }],
      ["low effort tier: off + low", { enableThinking: false, reasoningEffort: "low" }, { reasoningEffort: "none" }],
      ["routing: off + none", { enableThinking: false, reasoningEffort: "none" }, { reasoningEffort: "none" }],
      ["a bare low pin", { reasoningEffort: "low" }, { reasoningEffort: "high" }],
      ["nothing asked", {}, {}],
    ];
    for (const id of QWEN4_IDS) {
      for (const [label, cfg, wire] of cases) expect(resolveThinkingControls(id, cfg), `${id}: ${label}`).toEqual(wire);
    }
  });

  it("never sends low or medium, and never the toggle, whatever the config asks", () => {
    for (const id of QWEN4_IDS) {
      for (const cfg of CFGS) {
        const controls = resolveThinkingControls(id, cfg);
        expect(["low", "medium"], `${id} ${JSON.stringify(cfg)}`).not.toContain(controls.reasoningEffort);
        expect(controls.chatTemplateKwargs, `${id} ${JSON.stringify(cfg)}`).toBeUndefined();
      }
    }
  });

  it("the qwen sampling per mode, not the card's (measured in Phase 4), the off-switch's mode included", () => {
    // The card's thinking 1.0 / top_k 20 and non-thinking top_k 20 / presence_penalty 1.5 were
    // measured against these in the lab A/B and not adopted: no check passed more often, and they
    // cost turn time and tokens. qwen4 sets no sampling, so "qwen" holds.
    expect(BUILTIN_MODEL_PROFILES.find((p) => p.name === "qwen4")?.sampling).toBeUndefined();
    const thinking = { temperature: 0.6, topP: 0.95 };
    const nonThinking = { temperature: 0.7, topP: 0.8 };
    expect(recommendedQwenSampling("qwen4-35b-a3b", { enableThinking: true })).toEqual(thinking);
    expect(recommendedQwenSampling("qwen4-35b-a3b", { enableThinking: true, reasoningEffort: "low" })).toEqual(thinking);
    expect(recommendedQwenSampling("qwen4-35b-a3b", { enableThinking: false, reasoningEffort: "medium" })).toEqual(thinking);
    expect(recommendedQwenSampling("qwen4-35b-a3b", { enableThinking: false })).toEqual(nonThinking);
    // The low tier is off on the wire, so it gets the non-thinking sampling too.
    expect(recommendedQwenSampling("qwen4-35b-a3b", { enableThinking: false, reasoningEffort: "low" })).toEqual(nonThinking);
    expect(resolveSamplingForCall("qwen4-35b-a3b", { reasoningEffort: "high" }, { temperature: 0.2 }))
      .toEqual({ ...thinking, ignoredTemperaturePin: 0.2 });
    expect(resolveSamplingForCall("qwen4-35b-a3b", { reasoningEffort: "none" }, { temperature: 0 }))
      .toEqual({ ...nonThinking, temperature: 0 });
    expect(resolveModelProfile("qwen4-35b-a3b").visionDisableThinking).toBe(true);
  });

  it("vetoLevels is what keeps the low tier off: without it the pin wins, as on qwen-effort", () => {
    // Qwen 3.8 ("qwen-effort", no vetoLevels) is unchanged: the low tier's pin goes out as low.
    expect(resolveThinkingControls("qwen3.8-27b", { enableThinking: false, reasoningEffort: "low" })).toEqual({ reasoningEffort: "low" });
    _setModelProfilesForTests({ qwen4: { thinking: { vetoLevels: null } } });
    expect(resolveThinkingControls("qwen4-35b-a3b", { enableThinking: false, reasoningEffort: "low" })).toEqual({ reasoningEffort: "high" });
    expect(recommendedQwenSampling("qwen4-35b-a3b", { enableThinking: false, reasoningEffort: "low" })?.temperature).toBe(0.6);
    // An empty list: no level vetoes, so every off-switch goes out.
    _setModelProfilesForTests({ qwen4: { thinking: { vetoLevels: [] } } });
    expect(resolveThinkingControls("qwen4-35b-a3b", { enableThinking: false, reasoningEffort: "medium" })).toEqual({ reasoningEffort: "none" });
  });

  it("the bare `qwen` selector stays on the toggle until a config names it Qwen4", () => {
    expect(resolveThinkingControls("lmstudio/qwen", { enableThinking: true, reasoningEffort: "low" }))
      .toEqual({ chatTemplateKwargs: { enable_thinking: true } });
    _setModelProfilesForTests({ "qwen-selector": { match: ["qwen"], extends: "qwen4" } });
    expect(resolveModelProfile("lmstudio/qwen").applied).toEqual(["builtin:qwen", "builtin:qwen4", "config:qwen-selector"]);
    for (const cfg of CFGS) {
      expect(resolveThinkingControls("lmstudio/qwen", cfg), JSON.stringify(cfg)).toEqual(resolveThinkingControls("qwen4-35b-a3b", cfg));
      expect(recommendedQwenSampling("lmstudio/qwen", cfg), JSON.stringify(cfg)).toEqual(recommendedQwenSampling("qwen4-35b-a3b", cfg));
    }
  });

  it("reaches the request body: high, no toggle, the qwen thinking sampling", async () => {
    const { provider, bodies } = mockProvider({ primary: "lmstudio/qwen4-35b-a3b", enableThinking: true, reasoningEffort: "low", temperature: 0.2 });
    await provider.complete(messages, tools);
    await provider.completeViaStream(messages, tools);
    for (const body of bodies) {
      expect(body["reasoning_effort"]).toBe("high");
      expect(body).not.toHaveProperty("chat_template_kwargs");
      expect(body["temperature"]).toBe(0.6);
      expect(body["top_p"]).toBe(0.95);
      expect(body).not.toHaveProperty("top_k");
      expect(body).not.toHaveProperty("presence_penalty");
    }
  });

  it("the low effort tier reaches the body as off, with the non-thinking sampling", async () => {
    const { provider, bodies } = mockProvider({ primary: "lmstudio/qwen4-35b-a3b", enableThinking: false, reasoningEffort: "low" });
    await provider.complete(messages, tools);
    expect(bodies[0]!["reasoning_effort"]).toBe("none");
    expect(bodies[0]).not.toHaveProperty("chat_template_kwargs");
    expect(bodies[0]!["temperature"]).toBe(0.7);
    expect(bodies[0]!["top_p"]).toBe(0.8);
  });
});

// ─── The two bugs found while building this ─────────────────────────────────────────────────

describe("a refused reasoning_effort is remembered per model, not per server", () => {
  const ENDPOINT = "http://cluster:8080/v1";

  it("one model's refusal steps only that model down", () => {
    noteRejectedReasoningEffort(ENDPOINT, "none", "qwen");
    expect(effortForEndpoint(ENDPOINT, "none", "qwen")).toBe("low");
    expect(effortForEndpoint(ENDPOINT, "none", "glm-4.6")).toBe("none");
    // A refusal noted without a model still holds for every model there.
    noteRejectedReasoningEffort(ENDPOINT, "none");
    expect(effortForEndpoint(ENDPOINT, "none", "glm-4.6")).toBe("low");
  });

  it("the provider notes the refusal against its own model", async () => {
    const refusal = () => Object.assign(new Error("400 Invalid 'reasoning_effort' value: 'none'."), { status: 400 });
    const refused = mockProvider({ primary: "lmstudio/qwen", enableThinking: false }, { baseUrl: ENDPOINT, fail: refusal });
    await expect(refused.provider.complete(messages, tools)).rejects.toThrow();
    expect(refused.bodies[0]!["reasoning_effort"]).toBe("none");
    expect(effortForEndpoint(ENDPOINT, "none", "qwen")).toBe("low");

    const other = mockProvider({ primary: "lmstudio/glm-4.6", enableThinking: false }, { baseUrl: ENDPOINT });
    await other.provider.complete(messages, tools);
    expect(other.bodies[0]!["reasoning_effort"]).toBe("none");
  });
});

describe("the stream path splits Gemma's <thought> like the non-stream path does", () => {
  async function collect(chunks: string[]) {
    const { provider } = mockProvider({ primary: "lmstudio/gemma-4-26b-a4b-it" }, { chunks });
    const out: StreamChunk[] = [];
    for await (const chunk of provider.stream(messages, [])) out.push(chunk);
    const text = out.filter((c) => c.type === "text_delta").map((c) => c.content).join("");
    const reasoning = out.filter((c) => c.type === "reasoning_delta").map((c) => c.content).join("");
    return { text, reasoning };
  }

  it("a <thought> block across chunks goes to reasoning, the rest to text", async () => {
    expect(await collect(["<thought>plan the", " answer</thought>Final", " answer."]))
      .toEqual({ text: "Final answer.", reasoning: "plan the answer" });
  });

  it("<think> still works, and each block closes on its own tag", async () => {
    expect(await collect(["A<think>x</thought>y</think>B"])).toEqual({ text: "AB", reasoning: "x</thought>y" });
    expect(await collect(["<thought>p</thought>Q<think>r</think>S"])).toEqual({ text: "QS", reasoning: "pr" });
  });
});
