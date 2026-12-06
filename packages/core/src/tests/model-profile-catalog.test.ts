/**
 * The Models page's view of the profiles (providers/model-profile-catalog.ts): which models the
 * config names, each field's source, the validation that keeps a typo from vanishing, the preview,
 * and the runtime-overlay writes against a real loader on a temp config directory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config/schema.js";
import type { ModelProfile } from "../config/schemas/models.js";

const {
  configuredModels,
  configuredModelId,
  diffResolvedProfiles,
  endpointForConfiguredModel,
  previewModelProfileChange,
  profileFieldRows,
  profileModelId,
  validateModelProfileInput,
} = await import("../providers/model-profile-catalog.js");
const { resolveModelProfile, _setModelProfilesForTests } = await import("../providers/model-profiles.js");

const CONFIG_ENV = ["SAI_CONFIG_PATH", "SAI_WORKSPACE_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH"] as const;

afterEach(() => {
  _setModelProfilesForTests(undefined);
});

/** Only the parts configuredModels and the preview read. */
function fakeConfig(profiles: Record<string, ModelProfile> = {}): Config {
  return {
    agents: {
      defaults: {
        model: { primary: "lmstudio/house-7b", fallback: "lmstudio/qwen-small", embeddingModel: "text-embedding-house", tiers: { fast: "lmstudio/house-7b" } },
        modelPresets: { cloud: { primary: "anthropic/claude-test" } },
      },
    },
    subAgents: { writer: { model: { primary: "lmstudio/house-7b" } }, coder: { model: { primary: "lmstudio/qwen-small", fallback: "lmstudio/house-7b" } } },
    multimodal: { files: { visionModel: "lmstudio/house-7b" } },
    providers: { openaiCompatible: {} },
    models: { profiles, watchFingerprints: true },
  } as unknown as Config;
}

describe("configuredModels", () => {
  it("names every model the config uses, with each use and every user, one entry per id", () => {
    const models = configuredModels(fakeConfig());
    expect(models.map((model) => model.id)).toEqual(["anthropic/claude-test", "lmstudio/house-7b", "lmstudio/qwen-small", "text-embedding-house"]);
    const house = models.find((model) => model.id === "lmstudio/house-7b")!;
    expect(house.uses.sort()).toEqual(["chat", "vision"]);
    expect(house.usedBy.sort()).toEqual(["coder (fallback)", "default", "tier:fast", "vision", "writer"]);
    expect(models.find((model) => model.id === "text-embedding-house")).toEqual({ id: "text-embedding-house", uses: ["embedding"], usedBy: ["embeddings"] });
    expect(models.find((model) => model.id === "anthropic/claude-test")!.usedBy).toEqual(["preset:cloud"]);
  });

  it("reads a typed id as the configured one: a known provider prefix stays, a bare id is lmstudio's", () => {
    const config = fakeConfig();
    expect(configuredModelId("qwen", config)).toBe("lmstudio/qwen");
    expect(configuredModelId("anthropic/claude-test", config)).toBe("anthropic/claude-test");
    expect(configuredModelId("org/model", config)).toBe("lmstudio/org/model");
    expect(profileModelId("lmstudio/qwen", config)).toBe("qwen");
    // An id without a provider prefix (an embedding model) keeps its whole name.
    expect(profileModelId("text-embedding-house", config)).toBe("text-embedding-house");
  });
});

describe("endpointForConfiguredModel", () => {
  it("calls a model where the runtime would: a vision-only model through the vision overrides, a chat model through its provider", () => {
    const config = {
      ...fakeConfig(),
      providers: { lmstudio: { baseUrl: "http://chat.invalid:1234/v1", apiKey: "chat-key" }, openaiCompatible: {} },
      multimodal: { files: { visionModel: "lmstudio/vl-only", visionBaseUrl: "http://vision.invalid:5678/v1", visionApiKey: "vision-key" } },
    } as unknown as Config;
    expect(endpointForConfiguredModel("lmstudio/vl-only", config)).toMatchObject({ providerId: "lmstudio", baseUrl: "http://vision.invalid:5678/v1", apiKey: "vision-key", serverId: "vl-only" });
    expect(endpointForConfiguredModel("lmstudio/house-7b", config)).toMatchObject({ providerId: "lmstudio", baseUrl: "http://chat.invalid:1234/v1", apiKey: "chat-key", serverId: "house-7b" });
  });

  it("a model used for chat and for vision is called as the chat model", () => {
    const config = {
      ...fakeConfig(),
      providers: { lmstudio: { baseUrl: "http://chat.invalid:1234/v1" }, openaiCompatible: {} },
      multimodal: { files: { visionModel: "lmstudio/house-7b", visionBaseUrl: "http://vision.invalid:5678/v1" } },
    } as unknown as Config;
    expect(endpointForConfiguredModel("lmstudio/house-7b", config).baseUrl).toBe("http://chat.invalid:1234/v1");
  });

  it("names what the model-endpoint policies judge: the purpose the runtime calls it for, the provider, the id, its chain place", () => {
    const config = {
      ...fakeConfig(),
      agents: {
        defaults: {
          model: { primary: "lmstudio/house-7b", fallback: "lmstudio/qwen-small", cloudFallback: "lmstudio/far-away", embeddingModel: "lmstudio/embed-house" },
        },
      },
      subAgents: { writer: { model: { primary: "lmstudio/far-away" } }, coder: { model: { primary: "lmstudio/coder-9b" } } },
      providers: { lmstudio: { baseUrl: "http://chat.invalid:1234/v1", apiKey: "chat-key" }, openaiCompatible: {} },
      multimodal: { files: { visionModel: "lmstudio/vl-only", visionBaseUrl: "http://vision.invalid:5678/v1" } },
    } as unknown as Config;
    const target = (id: string) => endpointForConfiguredModel(id, config).target;
    expect(target("lmstudio/house-7b")).toEqual({ purpose: "chat", baseUrl: "http://chat.invalid:1234/v1", providerId: "lmstudio", model: "lmstudio/house-7b", priority: "primary" });
    expect(target("lmstudio/qwen-small")).toMatchObject({ purpose: "chat", priority: "fallback" });
    // Also a sub-agent's model: judged as the most guarded place it holds.
    expect(target("lmstudio/far-away")).toMatchObject({ purpose: "chat", priority: "cloudFallback" });
    expect(target("lmstudio/coder-9b")).toEqual({ purpose: "chat", baseUrl: "http://chat.invalid:1234/v1", providerId: "lmstudio", model: "lmstudio/coder-9b" });
    expect(target("lmstudio/vl-only")).toEqual({ purpose: "vision", baseUrl: "http://vision.invalid:5678/v1", providerId: "lmstudio", model: "lmstudio/vl-only" });
    expect(target("lmstudio/embed-house")).toMatchObject({ purpose: "embedding", model: "lmstudio/embed-house" });
    expect(target("lmstudio/embed-house")).not.toHaveProperty("priority");
    expect(JSON.stringify(endpointForConfiguredModel("lmstudio/house-7b", config).target)).not.toContain("chat-key");
  });
});

describe("profileFieldRows", () => {
  it("gives each field the profile that set it, and 'default' for one nobody set", () => {
    const rows = profileFieldRows(resolveModelProfile("qwen-small"));
    const row = (path: string) => rows.find((entry) => entry.path === path);
    expect(row("thinking.mechanism")).toEqual({ path: "thinking.mechanism", value: "toggle", source: "builtin:qwen" });
    expect(row("thinking.vetoLevels")).toEqual({ path: "thinking.vetoLevels", value: ["medium", "high", "xhigh"], source: "builtin:qwen" });
    expect(row("sampling.thinking.temperature")).toEqual({ path: "sampling.thinking.temperature", value: 0.6, source: "builtin:qwen" });
    expect(row("vision.disableThinking")).toEqual({ path: "vision.disableThinking", value: true, source: "builtin:qwen" });
    expect(row("messages.systemMessages")).toEqual({ path: "messages.systemMessages", value: "head", source: "default" });
    expect(row("toolCalls.prefill")).toBeUndefined();
  });

  it("a configured profile's field names that profile; the built-in keeps the fields it alone set", () => {
    const resolved = resolveModelProfile("qwen-small", { house: { match: ["qwen-small"], sampling: { thinking: { topK: 20 } } } });
    const rows = profileFieldRows(resolved);
    expect(rows.find((entry) => entry.path === "sampling.thinking.topK")).toEqual({ path: "sampling.thinking.topK", value: 20, source: "config:house" });
    expect(rows.find((entry) => entry.path === "sampling.thinking.temperature")!.source).toBe("builtin:qwen");
  });

  it("a model no profile fits reads 'default' throughout, with mechanism none", () => {
    const rows = profileFieldRows(resolveModelProfile("plain-model"));
    expect(rows.every((entry) => entry.source === "default")).toBe(true);
    expect(rows.find((entry) => entry.path === "thinking.mechanism")!.value).toBe("none");
  });
});

describe("diffResolvedProfiles", () => {
  it("lists exactly the fields that differ, with before and after", () => {
    const before = resolveModelProfile("qwen-small", {});
    const after = resolveModelProfile("qwen-small", {
      house: { match: ["qwen-small"], thinking: { mechanism: "effort", levels: { low: "low" } }, toolCalls: { prefill: "qwen-xml" } },
    });
    const changes = diffResolvedProfiles(before, after);
    const paths = changes.map((change) => change.path);
    expect(paths).toContain("thinking.mechanism");
    expect(paths).toContain("thinking.levels.low");
    expect(paths).toContain("thinking.toggleKey");
    expect(paths).toContain("toolCalls.prefill");
    expect(paths).not.toContain("sampling.thinking.temperature");
    expect(changes.find((change) => change.path === "thinking.mechanism")).toEqual({ path: "thinking.mechanism", before: "toggle", after: "effort" });
    expect(changes.find((change) => change.path === "thinking.toggleKey")).toEqual({ path: "thinking.toggleKey", before: "enable_thinking", after: undefined });
    expect(diffResolvedProfiles(before, resolveModelProfile("qwen-small", {}))).toEqual([]);
  });
});

describe("validateModelProfileInput", () => {
  it("accepts a valid profile and hands back the body as sent", () => {
    const body = { match: ["house-*"], thinking: { mechanism: "effort", levels: { high: "high", medium: null } }, chatTemplateKwargs: { preserve_thinking: false } };
    expect(validateModelProfileInput("house", body)).toEqual({ ok: true, profile: body });
  });

  it("refuses a name the config would refuse", () => {
    const result = validateModelProfileInput("-house", { match: ["x"] });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors[0]).toMatch(/^name:/);
    expect(validateModelProfileInput("", {}).ok).toBe(false);
    expect(validateModelProfileInput(42, {}).ok).toBe(false);
  });

  it("names a field the schema does not know, top-level and nested, instead of dropping it", () => {
    const top = validateModelProfileInput("house", { match: ["x"], sampeling: { thinking: { temperature: 1 } } });
    expect(top).toEqual({ ok: false, errors: ["sampeling: not a profile field"] });
    const nested = validateModelProfileInput("house", { thinking: { mechansim: "effort" } });
    expect(nested).toEqual({ ok: false, errors: ["thinking.mechansim: not a profile field"] });
    const level = validateModelProfileInput("house", { thinking: { levels: { ultra: "ultra" } } });
    expect(level).toEqual({ ok: false, errors: ["thinking.levels.ultra: not a profile field"] });
  });

  it("keeps any key in a free-form map (chat template kwargs)", () => {
    expect(validateModelProfileInput("house", { chatTemplateKwargs: { any_key: 1, other: { nested: true } } }).ok).toBe(true);
  });

  it("reports a schema error by its path", () => {
    const result = validateModelProfileInput("house", { sampling: { thinking: { temperature: 3 } } });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.some((error) => error.startsWith("sampling.thinking.temperature:"))).toBe(true);
    expect(validateModelProfileInput("house", [])).toEqual({ ok: false, errors: ["profile: must be a JSON object"] });
    expect(validateModelProfileInput("house", { match: ["/(unclosed/"] }).ok).toBe(false);
  });
});

describe("previewModelProfileChange", () => {
  it("lists only the models a new profile changes, with what changes", () => {
    const profiles: Record<string, ModelProfile> = {};
    _setModelProfilesForTests(profiles);
    const preview = previewModelProfileChange("house", { match: ["house-7b"], thinking: { mechanism: "effort", levels: { high: "high" } } }, fakeConfig(profiles));
    expect(preview.map((model) => model.id)).toEqual(["lmstudio/house-7b"]);
    expect(preview[0]!.appliedBefore).toEqual([]);
    expect(preview[0]!.appliedAfter).toEqual(["config:house"]);
    expect(preview[0]!.changes).toContainEqual({ path: "thinking.mechanism", before: "none", after: "effort" });
  });

  it("previews an edit of an existing profile, and its removal", () => {
    const profiles: Record<string, ModelProfile> = { house: { match: ["house-7b"], sampling: { thinking: { temperature: 0.9 } } } };
    _setModelProfilesForTests(profiles);
    const config = fakeConfig(profiles);
    const edit = previewModelProfileChange("house", { match: ["house-7b"], sampling: { thinking: { temperature: 0.5 } } }, config);
    expect(edit).toEqual([{
      id: "lmstudio/house-7b",
      appliedBefore: ["config:house"],
      appliedAfter: ["config:house"],
      changes: [{ path: "sampling.thinking.temperature", before: 0.9, after: 0.5 }],
    }]);
    const removal = previewModelProfileChange("house", null, config);
    expect(removal).toEqual([{
      id: "lmstudio/house-7b",
      appliedBefore: ["config:house"],
      appliedAfter: [],
      changes: [{ path: "sampling.thinking.temperature", before: 0.9, after: undefined }],
    }]);
    // The same profile again changes nothing.
    expect(previewModelProfileChange("house", profiles["house"]!, config)).toEqual([]);
  });

  it("an edit of a built-in by name changes the models that built-in fits", () => {
    const profiles: Record<string, ModelProfile> = {};
    _setModelProfilesForTests(profiles);
    const preview = previewModelProfileChange("qwen", { vision: { disableThinking: false } }, fakeConfig(profiles));
    expect(preview.map((model) => model.id)).toEqual(["lmstudio/qwen-small"]);
    expect(preview[0]!.changes).toEqual([{ path: "vision.disableThinking", before: true, after: false }]);
    expect(preview[0]!.appliedAfter).toEqual(["builtin:qwen", "config:qwen"]);
  });
});

describe("the runtime-overlay writes, on a real loader", () => {
  async function withConfigDir(files: Record<string, unknown>, run: (ctx: {
    dir: string;
    mutablePath: string;
    loader: typeof import("../config/loader.js");
    catalog: typeof import("../providers/model-profile-catalog.js");
    profiles: typeof import("../providers/model-profiles.js");
  }) => Promise<void> | void): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "starlingai-model-catalog-"));
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    const mutablePath = join(dir, "runtime", "runtime.overrides.json");
    const saved = Object.fromEntries(CONFIG_ENV.map((key) => [key, process.env[key]]));
    writeFileSync(join(configDir, "10-test.json"), JSON.stringify({
      workspacePath: dir,
      agents: { defaults: { model: { primary: "lmstudio/house-7b" } } },
      ...files,
    }), "utf8");
    try {
      process.env["SAI_CONFIG_PATH"] = configDir;
      process.env["SAI_MUTABLE_CONFIG_PATH"] = mutablePath;
      // The loader fixes its config source at import, so the modules are loaded afresh here.
      vi.resetModules();
      const loader = await import("../config/loader.js");
      const catalog = await import("../providers/model-profile-catalog.js");
      const profiles = await import("../providers/model-profiles.js");
      loader.loadConfig();
      await run({ dir, mutablePath, loader, catalog, profiles });
      loader.resetConfigForTests();
    } finally {
      for (const key of CONFIG_ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("a new profile goes to the overlay, is in force at once, and the config files stay as written", async () => {
    await withConfigDir({}, ({ dir, mutablePath, loader, catalog, profiles }) => {
      const fileBefore = readFileSync(join(dir, "config", "10-test.json"), "utf8");
      expect(profiles.resolveModelProfile("house-7b").thinking.mechanism).toBe("none");
      catalog.saveRuntimeModelProfile("house", { match: ["house-7b"], thinking: { mechanism: "effort", levels: { high: "high" } } });
      expect(JSON.parse(readFileSync(mutablePath, "utf8"))).toEqual({
        models: { profiles: { house: { match: ["house-7b"], thinking: { mechanism: "effort", levels: { high: "high" } } } } },
      });
      expect(readFileSync(join(dir, "config", "10-test.json"), "utf8")).toBe(fileBefore);
      expect(profiles.resolveModelProfile("house-7b").thinking.mechanism).toBe("effort");
      expect(catalog.profileOrigins()).toEqual({ origins: { house: "runtime" }, separateRuntimeLayer: true });
      const listed = catalog.describeModelProfiles(loader.getConfig());
      expect(listed.configured).toEqual([{ name: "house", origin: "runtime", editsBuiltin: false, profile: expect.objectContaining({ match: ["house-7b"] }) }]);
      expect(listed.models.find((model) => model.id === "lmstudio/house-7b")!.applied).toEqual(["config:house"]);
    });
  });

  it("a profile the whole config would refuse is not written: the overlay stays as it was", async () => {
    await withConfigDir({}, ({ mutablePath, loader, catalog }) => {
      // Past the page's validation (a caller of the function directly): the config check still holds.
      expect(() => catalog.saveRuntimeModelProfile("house", { thinking: { mechanism: "bogus" } } as unknown as ModelProfile)).toThrow();
      expect(existsSync(mutablePath)).toBe(false);
      expect(loader.getConfig().models.profiles).toEqual({});
    });
  });

  it("an edit of a files profile is held as the overlay's difference, and taking it off brings the files' version back", async () => {
    const filesHouse = { match: ["house-7b"], thinking: { mechanism: "toggle", toggleKey: "enable_thinking" }, sampling: { thinking: { temperature: 0.9 } } };
    await withConfigDir({ models: { profiles: { house: filesHouse } } }, ({ mutablePath, loader, catalog, profiles }) => {
      expect(catalog.profileOrigins().origins).toEqual({ house: "files" });
      // Nothing to take off yet: the files' profile is not the overlay's.
      expect(catalog.revertRuntimeModelProfile("house")).toBe(false);
      expect(existsSync(mutablePath)).toBe(false);

      const edited: ModelProfile = { match: ["house-7b"], thinking: { mechanism: "effort", levels: { high: "high" } } };
      catalog.saveRuntimeModelProfile("house", edited);
      expect(catalog.profileOrigins().origins).toEqual({ house: "files+runtime" });
      // In force: exactly what was saved, the sampling the edit left out included (gone).
      expect(loader.getConfig().models.profiles["house"]).toEqual(edited);
      expect(profiles.resolveModelProfile("house-7b").sampling).toBeUndefined();
      const overlay = JSON.parse(readFileSync(mutablePath, "utf8")) as { models: { profiles: { house: Record<string, unknown> } } };
      expect(overlay.models.profiles.house["match"]).toBeUndefined();
      expect(overlay.models.profiles.house["sampling"]).toBe("__sai_deleted__");

      expect(catalog.revertRuntimeModelProfile("house")).toBe(true);
      expect(loader.getConfig().models.profiles["house"]).toEqual(filesHouse);
      expect(catalog.profileOrigins().origins).toEqual({ house: "files" });
      expect(JSON.parse(readFileSync(mutablePath, "utf8"))).toEqual({});
      expect(profiles.resolveModelProfile("house-7b").thinking.mechanism).toBe("toggle");
    });
  });

  it("taking off a profile only the overlay holds removes it; an unknown name is nothing to take off", async () => {
    await withConfigDir({}, ({ loader, catalog }) => {
      catalog.saveRuntimeModelProfile("house", { match: ["house-7b"], promptGuidance: "compact-specialist" });
      expect(catalog.revertRuntimeModelProfile("nobody")).toBe(false);
      expect(catalog.revertRuntimeModelProfile("house")).toBe(true);
      expect(loader.getConfig().models.profiles).toEqual({});
      expect(catalog.revertRuntimeModelProfile("house")).toBe(false);
    });
  });

  it("the export holds the overlay's profiles as they are in force, and only those", async () => {
    const filesOnly = { match: ["other-*"], promptGuidance: "compact-specialist" };
    const filesHouse = { match: ["house-7b"], sampling: { thinking: { temperature: 0.9 } } };
    await withConfigDir({ models: { profiles: { other: filesOnly, house: filesHouse } } }, ({ catalog }) => {
      expect(catalog.exportRuntimeModelProfiles().names).toEqual([]);
      catalog.saveRuntimeModelProfile("house", { ...filesHouse, sampling: { thinking: { temperature: 0.5 } } });
      catalog.saveRuntimeModelProfile("fresh", { match: ["fresh-1"], vision: { disableThinking: true } });
      const exported = catalog.exportRuntimeModelProfiles();
      expect(exported.names).toEqual(["house", "fresh"]);
      const json = exported.text.split("\n").filter((line) => !line.startsWith("//")).join("\n");
      expect(JSON.parse(json)).toEqual({
        models: {
          profiles: {
            house: { match: ["house-7b"], sampling: { thinking: { temperature: 0.5 } } },
            fresh: { match: ["fresh-1"], vision: { disableThinking: true } },
          },
        },
      });
    });
  });

  it("a built-in edited by name is marked so, and the page lists every built-in", async () => {
    await withConfigDir({}, ({ loader, catalog }) => {
      catalog.saveRuntimeModelProfile("qwen", { vision: { disableThinking: false } });
      const listed = catalog.describeModelProfiles(loader.getConfig());
      expect(listed.configured).toEqual([{ name: "qwen", origin: "runtime", editsBuiltin: true, profile: { vision: { disableThinking: false } } }]);
      expect(listed.builtins.map((builtin) => builtin.name)).toContain("qwen");
      expect(listed.builtins.find((builtin) => builtin.name === "qwen")!.profile.thinking?.mechanism).toBe("toggle");
    });
  });
});
