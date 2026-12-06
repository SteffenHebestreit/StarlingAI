import { describe, expect, it } from "vitest";
import {
  configuredIdsForChange,
  fingerprintSummary,
  formatFieldValue,
  groupFieldRows,
  originsByName,
  parseProfileText,
  probeable,
  probeRequestCount,
  serverWasRead,
  sourceBadge,
  suggestedProfileName,
  type CatalogModel,
  type FingerprintChange,
} from "./modelProfiles";

function model(id: string, extra: Partial<CatalogModel> = {}): CatalogModel {
  return { id, uses: ["chat"], usedBy: ["default"], provider: "lmstudio", applied: [], mechanism: "none", fields: [], ...extra };
}

describe("sourceBadge", () => {
  const origins = originsByName([
    { name: "house", origin: "runtime", editsBuiltin: false, profile: {} },
    { name: "shared", origin: "files+runtime", editsBuiltin: false, profile: {} },
    { name: "plain", origin: "files", editsBuiltin: false, profile: {} },
  ]);

  it("names a built-in as such", () => {
    expect(sourceBadge("builtin:qwen", origins)).toMatchObject({ label: "built-in qwen", kind: "builtin" });
  });

  it("colours a configured profile by where it is written", () => {
    expect(sourceBadge("config:house", origins)).toMatchObject({ label: "house", kind: "runtime" });
    expect(sourceBadge("config:shared", origins)).toMatchObject({ label: "shared", kind: "files+runtime" });
    expect(sourceBadge("config:plain", origins)).toMatchObject({ label: "plain", kind: "files" });
    // A name the list does not know (a stale page) reads as the files'.
    expect(sourceBadge("config:gone", origins)).toMatchObject({ label: "gone", kind: "files" });
  });

  it("reads anything else as the default", () => {
    expect(sourceBadge("default", origins)).toMatchObject({ label: "default", kind: "default" });
  });
});

describe("formatFieldValue", () => {
  it("writes each kind of value on one line", () => {
    expect(formatFieldValue("enable_thinking")).toBe("enable_thinking");
    expect(formatFieldValue(["medium", "high"])).toBe("medium, high");
    expect(formatFieldValue([])).toBe("[]");
    expect(formatFieldValue(0.6)).toBe("0.6");
    expect(formatFieldValue(false)).toBe("false");
    expect(formatFieldValue(null)).toBe("null");
    expect(formatFieldValue(undefined)).toBe("—");
    expect(formatFieldValue({ a: 1 })).toBe('{"a":1}');
  });
});

describe("groupFieldRows", () => {
  it("puts each field under its section, labelled without the section's name, in the order given", () => {
    const groups = groupFieldRows([
      { path: "thinking.mechanism", value: "toggle", source: "builtin:qwen" },
      { path: "thinking.levels.high", value: "xhigh", source: "builtin:qwen-effort" },
      { path: "sampling.thinking.temperature", value: 0.6, source: "builtin:qwen" },
      { path: "promptGuidance", value: "compact-specialist", source: "config:x" },
      { path: "chatTemplateKwargs.preserve_thinking", value: false, source: "config:x" },
    ]);
    expect(groups.map((group) => [group.label, group.rows.map((row) => row.label)])).toEqual([
      ["Thinking", ["mechanism", "levels.high"]],
      ["Sampling", ["thinking.temperature"]],
      ["Prompt guidance", ["promptGuidance"]],
      ["Chat template kwargs", ["preserve_thinking"]],
    ]);
  });
});

describe("parseProfileText", () => {
  it("accepts a JSON object and says why anything else is not a profile", () => {
    expect(parseProfileText('{ "match": ["x"] }')).toEqual({ ok: true, value: { match: ["x"] } });
    expect(parseProfileText("{}")).toEqual({ ok: true, value: {} });
    expect(parseProfileText("  ")).toMatchObject({ ok: false, error: expect.stringContaining("empty") });
    expect(parseProfileText("[1]")).toEqual({ ok: false, error: "The profile must be a JSON object." });
    expect(parseProfileText("null")).toEqual({ ok: false, error: "The profile must be a JSON object." });
    expect(parseProfileText("{ match: }")).toMatchObject({ ok: false, error: expect.stringMatching(/^Not valid JSON: /) });
  });
});

describe("suggestedProfileName", () => {
  it("makes the server id a valid profile name, free of the names taken", () => {
    expect(suggestedProfileName("lmstudio/House-7B", new Set())).toBe("house-7b");
    expect(suggestedProfileName("lmstudio/org/model:q4", new Set())).toBe("org-model-q4");
    expect(suggestedProfileName("lmstudio/house-7b", new Set(["house-7b", "house-7b-2"]))).toBe("house-7b-3");
    expect(suggestedProfileName("text-embedding-house", new Set())).toBe("text-embedding-house");
    expect(suggestedProfileName("lmstudio/__", new Set())).toBe("profile");
    const long = suggestedProfileName(`lmstudio/${"a".repeat(80)}`, new Set());
    expect(long.length).toBeLessThanOrEqual(64);
    expect(/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(long)).toBe(true);
  });
});

describe("fingerprint changes", () => {
  const change = (from: { modelFile?: string; templateHash?: string }, to: { modelFile?: string; templateHash?: string }, models = ["qwen"]): FingerprintChange => ({
    key: "0123456789ab|qwen-a",
    instance: "qwen-a",
    models,
    since: "2026-12-04T20:42:00.000Z",
    fingerprint: "new",
    ...to,
    changed: { at: "2026-12-04T20:42:00.000Z", from: { fingerprint: "old", ...from } },
  });

  it("say what changed: the file, the template, or both", () => {
    expect(fingerprintSummary(change({ modelFile: "A.gguf", templateHash: "t1" }, { modelFile: "B.gguf", templateHash: "t1" }))).toBe("A.gguf → B.gguf");
    expect(fingerprintSummary(change({ modelFile: "A.gguf", templateHash: "t1" }, { modelFile: "A.gguf", templateHash: "t2" }))).toBe("a different chat template");
    expect(fingerprintSummary(change({ modelFile: "A.gguf", templateHash: "t1" }, { modelFile: "B.gguf", templateHash: "t2" }))).toBe("A.gguf → B.gguf, and a different chat template");
    expect(fingerprintSummary(change({ modelFile: "A.gguf", templateHash: "t1" }, { modelFile: "A.gguf", templateHash: "t1" }))).toBe("a different fingerprint");
  });

  it("map the server ids they name to the configured models", () => {
    const models = [model("lmstudio/qwen"), model("lmstudio/qwen-a"), model("lmstudio/gemma")];
    expect(configuredIdsForChange(change({}, {}, ["qwen", "QWEN-A"]), models)).toEqual(["lmstudio/qwen", "lmstudio/qwen-a"]);
    expect(configuredIdsForChange(change({}, {}, ["unknown"]), models)).toEqual([]);
  });
});

describe("probe", () => {
  it("is offered for chat and vision models off the Anthropic provider", () => {
    expect(probeable(model("lmstudio/qwen"))).toBe(true);
    expect(probeable(model("lmstudio/vl", { uses: ["vision"] }))).toBe(true);
    expect(probeable(model("text-embedding-house", { uses: ["embedding"] }))).toBe(false);
    expect(probeable(model("anthropic/claude-test", { provider: "anthropic" }))).toBe(false);
  });

  it("counts the requests at most", () => {
    expect(probeRequestCount(["thinking", "tools", "json", "vision"], 1)).toBe(14);
    expect(probeRequestCount(["thinking"], 3)).toBe(27);
    expect(probeRequestCount(["json"], 5)).toBe(1);
  });
});

describe("serverWasRead", () => {
  it("is false for a server that was not reached or that a policy refused, so 'not listed' is not claimed", () => {
    expect(serverWasRead({ kind: "llama-swap" })).toBe(true);
    expect(serverWasRead({ kind: "openai-compatible" })).toBe(true);
    expect(serverWasRead({ kind: "unreachable" })).toBe(false);
    expect(serverWasRead({ kind: "refused" })).toBe(false);
  });
});
