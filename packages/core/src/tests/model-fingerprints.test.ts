import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetModelFingerprintScheduleForTests,
  acknowledgeModelFingerprintChange,
  checkModelFingerprints,
  listModelFingerprintChanges,
  modelFingerprintsPath,
  scheduleModelFingerprintCheck,
} from "../runtime/model-fingerprints.js";
import { _resetModelEndpointPoliciesForTests, registerModelEndpointPolicy } from "../providers/endpoint-policy.js";
import { readModelServerInfo, type ModelInstanceInfo, type ModelServerInfo } from "../providers/model-server-info.js";

/**
 * 2026-12-04: "qwen" moved from Qwen3.6 to Qwen4 behind llama-swap. The profile for Qwen3.6 sent
 * reasoning_effort "medium", which Qwen4 answers with HTTP 400, and nothing said the model had
 * changed. The gateway now notices a different model file or chat template behind an instance.
 */

const tempDirs: string[] = [];
afterEach(async () => {
  await _resetModelFingerprintScheduleForTests();
  _resetModelEndpointPoliciesForTests();
  vi.unstubAllGlobals();
  delete process.env["SAI_CONFIG_PATH"];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "sai-fingerprints-"));
  tempDirs.push(dir);
  return modelFingerprintsPath(dir);
}

const BASE = "http://model-host.invalid:9000/v1";
const CHAT = { purpose: "chat", providerId: "lmstudio", model: "lmstudio/qwen" } as const;

function info(model: string, instances: ModelInstanceInfo[]): ModelServerInfo {
  return { model, kind: "llama-swap", listed: true, instances, notLoaded: [], errors: [] };
}

function instance(id: string, file: string, templateHash = "t1"): ModelInstanceInfo {
  return { id, modelFile: file, template: { hash: templateHash, length: 1, systemRole: "supported" }, fingerprint: `${file}#${templateHash}` };
}

/** A reader that serves what `served` says right now, per model id. */
function reader(served: Record<string, ModelInstanceInfo[]>): typeof readModelServerInfo {
  return async ({ model }) => info(model, served[model] ?? []);
}

const T1 = new Date("2026-12-01T10:00:00Z");
const T2 = new Date("2026-12-04T20:42:00Z");

describe("checkModelFingerprints", () => {
  it("records an instance seen for the first time without reporting it, and keeps the address out of the file", async () => {
    const path = tempFile();
    const changes = await checkModelFingerprints({
      targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE, apiKey: "sk-invented" }],
      path,
      now: T1,
      read: reader({ qwen: [instance("qwen-a", "Old-35B.gguf")] }),
    });
    expect(changes).toEqual([]);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("model-host.invalid");
    expect(text).not.toContain("sk-invented");
    const file = JSON.parse(text) as { version: number; instances: Record<string, { models: string[]; since: string; modelFile: string }> };
    expect(file.version).toBe(1);
    const [key, record] = Object.entries(file.instances)[0]!;
    expect(key).toMatch(/^[0-9a-f]{12}\|qwen-a$/);
    expect(record).toMatchObject({ models: ["qwen"], since: T1.toISOString(), modelFile: "Old-35B.gguf" });
  });

  it("reports a different model file behind the same instance, once", async () => {
    const path = tempFile();
    const targets = [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }];
    await checkModelFingerprints({ targets, path, now: T1, read: reader({ qwen: [instance("qwen-a", "Old-35B.gguf")] }) });

    const changes = await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "New-35B.gguf")] }) });
    expect(changes).toEqual([{
      instance: "qwen-a",
      models: ["qwen"],
      from: { fingerprint: "Old-35B.gguf#t1", modelFile: "Old-35B.gguf", templateHash: "t1" },
      to: { fingerprint: "New-35B.gguf#t1", modelFile: "New-35B.gguf", templateHash: "t1" },
      at: T2.toISOString(),
    }]);
    // The next check sees the new model as the known one.
    expect(await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "New-35B.gguf")] }) })).toEqual([]);

    const listed = listModelFingerprintChanges(path);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ instance: "qwen-a", modelFile: "New-35B.gguf", since: T2.toISOString(), changed: { at: T2.toISOString(), from: { modelFile: "Old-35B.gguf" } } });
  });

  it("reports a changed chat template under the same model file", async () => {
    const path = tempFile();
    const targets = [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }];
    await checkModelFingerprints({ targets, path, now: T1, read: reader({ qwen: [instance("qwen-a", "Same.gguf", "t1")] }) });
    const changes = await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "Same.gguf", "t2")] }) });
    expect(changes.map((change) => [change.from.templateHash, change.to.templateHash])).toEqual([["t1", "t2"]]);
  });

  it("does not take an instance that unloaded, or a second one that loaded, for a change", async () => {
    const path = tempFile();
    const targets = [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }];
    await checkModelFingerprints({ targets, path, now: T1, read: reader({ qwen: [instance("qwen-a", "A.gguf"), instance("qwen-b", "B.gguf")] }) });
    expect(await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-b", "B.gguf")] }) })).toEqual([]);
    expect(await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "A.gguf"), instance("qwen-c", "C.gguf")] }) })).toEqual([]);
    expect(listModelFingerprintChanges(path)).toEqual([]);
  });

  it("keeps the same instance id on two servers apart", async () => {
    const path = tempFile();
    const read = reader({ qwen: [instance("qwen-a", "A.gguf")] });
    await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }], path, now: T1, read });
    const other = await checkModelFingerprints({
      targets: [{ model: "qwen", endpoint: CHAT, baseUrl: "http://other-host.invalid/v1" }],
      path,
      now: T2,
      read: reader({ qwen: [instance("qwen-a", "Different.gguf")] }),
    });
    expect(other).toEqual([]);
  });

  it("names every configured id that routes to a changed instance", async () => {
    const path = tempFile();
    const targets = [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }, { model: "qwen4-35b-a3b", endpoint: CHAT, baseUrl: BASE }];
    const before = instance("node-a", "Old.gguf");
    await checkModelFingerprints({ targets, path, now: T1, read: reader({ qwen: [before], "qwen4-35b-a3b": [before] }) });
    const after = instance("node-a", "New.gguf");
    const changes = await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [after], "qwen4-35b-a3b": [after] }) });
    expect(changes).toHaveLength(1);
    expect(changes[0]!.models).toEqual(["qwen", "qwen4-35b-a3b"]);
  });

  it("never writes over a file it cannot read", async () => {
    const path = tempFile();
    await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }], path, now: T1, read: reader({ qwen: [instance("qwen-a", "A.gguf")] }) });
    writeFileSync(path, "{ not json", "utf8");
    const changes = await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }], path, now: T2, read: reader({ qwen: [instance("qwen-a", "B.gguf")] }) });
    expect(changes).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("{ not json");
    expect(listModelFingerprintChanges(path)).toEqual([]);
  });

  it("does not write when nothing is new", async () => {
    const path = tempFile();
    const read = reader({ qwen: [instance("qwen-a", "A.gguf")] });
    await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }], path, now: T1, read });
    writeFileSync(path, readFileSync(path, "utf8").replace(T1.toISOString(), "marker"), "utf8");
    await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }], path, now: T2, read });
    expect(readFileSync(path, "utf8")).toContain("marker");
  });

  it("survives a reader that throws, and an instance without a fingerprint", async () => {
    const path = tempFile();
    const changes = await checkModelFingerprints({
      targets: [{ model: "broken", endpoint: CHAT, baseUrl: BASE }, { model: "bare", endpoint: CHAT, baseUrl: BASE }],
      path,
      now: T1,
      read: async ({ model }) => {
        if (model === "broken") throw new Error("boom");
        return info(model, [{ id: "bare", error: "props answered HTTP 503" }]);
      },
    });
    expect(changes).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("reads a shared server's model list and an instance's props once per check", async () => {
    const path = tempFile();
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === `${BASE}/models`) {
        return new Response(JSON.stringify({ data: [
          { id: "qwen", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "selector", targets: ["qwen-a"] } } },
          { id: "qwen-a", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "model" } } },
        ] }));
      }
      if (url.endsWith("/upstream/qwen-a/props")) return new Response(JSON.stringify({ model_path: "/m/A.gguf", chat_template: "x" }));
      return new Response("", { status: 404 });
    }) as typeof fetch;
    await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }, { model: "qwen-a", endpoint: CHAT, baseUrl: BASE }], path, now: T1, fetchImpl });
    expect(urls.sort()).toEqual(["http://model-host.invalid:9000/upstream/qwen-a/props", `${BASE}/models`]);
  });

  it("reads no server a model-endpoint policy refuses, and records nothing for it", async () => {
    const path = tempFile();
    registerModelEndpointPolicy("house-rule", { check: () => ({ allowed: false, reason: "only the house server" }) });
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response("{}");
    }) as typeof fetch;
    expect(await checkModelFingerprints({ targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE, apiKey: "sk-invented" }], path, now: T1, fetchImpl })).toEqual([]);
    expect(urls).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });
});

describe("acknowledgeModelFingerprintChange", () => {
  async function changedFile(): Promise<string> {
    const path = tempFile();
    const targets = [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }, { model: "gemma", endpoint: CHAT, baseUrl: BASE }];
    await checkModelFingerprints({ targets, path, now: T1, read: reader({ qwen: [instance("qwen-a", "Old-35B.gguf")], gemma: [instance("gemma-a", "G1.gguf")] }) });
    await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "New-35B.gguf")], gemma: [instance("gemma-a", "G2.gguf")] }) });
    return path;
  }

  it("takes one change off the list by its key and keeps the instance's current fingerprint", async () => {
    const path = await changedFile();
    const listed = listModelFingerprintChanges(path);
    expect(listed.map((entry) => entry.instance).sort()).toEqual(["gemma-a", "qwen-a"]);
    const qwen = listed.find((entry) => entry.instance === "qwen-a")!;
    // The key names the record by a hash of the server, never its address.
    expect(qwen.key).toMatch(/^[0-9a-f]{12}\|qwen-a$/);

    expect(acknowledgeModelFingerprintChange(path, qwen.key)).toBe(true);
    expect(listModelFingerprintChanges(path).map((entry) => entry.instance)).toEqual(["gemma-a"]);
    const file = JSON.parse(readFileSync(path, "utf8")) as { instances: Record<string, { fingerprint: string; changed?: unknown; models: string[] }> };
    expect(file.instances[qwen.key]).toEqual({ fingerprint: "New-35B.gguf#t1", modelFile: "New-35B.gguf", templateHash: "t1", models: ["qwen"], since: T2.toISOString() });

    // The same model is not reported again; a later change is.
    const targets = [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }];
    expect(await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "New-35B.gguf")] }) })).toEqual([]);
    expect(await checkModelFingerprints({ targets, path, now: T2, read: reader({ qwen: [instance("qwen-a", "Newer-35B.gguf")] }) })).toHaveLength(1);
  });

  it("is false for a key with no change, an unknown key, and a file it cannot read, which it leaves as it is", async () => {
    const path = await changedFile();
    const key = listModelFingerprintChanges(path)[0]!.key;
    expect(acknowledgeModelFingerprintChange(path, key)).toBe(true);
    expect(acknowledgeModelFingerprintChange(path, key)).toBe(false);
    expect(acknowledgeModelFingerprintChange(path, "000000000000|nobody")).toBe(false);
    expect(acknowledgeModelFingerprintChange(path, "constructor")).toBe(false);

    writeFileSync(path, "{ not json", "utf8");
    expect(acknowledgeModelFingerprintChange(path, key)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("{ not json");
  });
});

describe("scheduleModelFingerprintCheck", () => {
  it("runs one check at a time and at most one per interval", async () => {
    const path = tempFile();
    let reads = 0;
    const read: typeof readModelServerInfo = async ({ model }) => { reads += 1; return info(model, []); };
    const input = { targets: [{ model: "qwen", endpoint: CHAT, baseUrl: BASE }], path, read, minIntervalMs: 600_000 };
    expect(scheduleModelFingerprintCheck({ ...input, nowMs: 1_000_000 })).toBe(true);
    expect(scheduleModelFingerprintCheck({ ...input, nowMs: 2_000_000 })).toBe(false); // one is running
    await _resetModelFingerprintScheduleForTests();
    expect(scheduleModelFingerprintCheck({ ...input, nowMs: 1_000_000 })).toBe(true);
    await vi.waitFor(() => expect(reads).toBe(2));
    // Within the interval of the last start: skipped; after it: runs.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scheduleModelFingerprintCheck({ ...input, nowMs: 1_000_000 + 599_999 })).toBe(false);
    expect(scheduleModelFingerprintCheck({ ...input, nowMs: 1_000_000 + 600_000 })).toBe(true);
    await vi.waitFor(() => expect(reads).toBe(3));
  });

  it("starts nothing without targets", () => {
    expect(scheduleModelFingerprintCheck({ targets: [], path: tempFile(), nowMs: 1 })).toBe(false);
  });
});

describe("the gateway's fingerprint targets", () => {
  async function endpointsModule(extra: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "sai-fingerprint-targets-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
      workspacePath: dir,
      providers: { lmstudio: { baseUrl: "http://models.test/v1", apiKey: "key" }, anthropic: { apiKey: "invented" } },
      agents: { defaults: { model: { primary: "lmstudio/qwen" } } },
      subAgents: {
        writer: { description: "writes", model: { primary: "anthropic/claude-invented" } },
        helper: { description: "helps", model: { primary: "lmstudio/qwen" } },
        gone: { description: "unreachable", model: { primary: "lmstudio/missing-model" } },
      },
      multimodal: { files: { visionModel: "lmstudio/vision-model" } },
      retrieval: { reranker: { enabled: false } },
      ...extra,
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
    vi.resetModules();
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url === "http://models.test/v1/models") {
        return new Response(JSON.stringify({ data: [
          { id: "qwen", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "model" } } },
          { id: "vision-model", owned_by: "llama-swap", status: { value: "unloaded" }, meta: { llamaswap: { type: "model" } } },
        ] }), { status: 200 });
      }
      if (url === "http://models.test/upstream/qwen/props") return new Response(JSON.stringify({ model_path: "/m/Q.gguf", chat_template: "t" }), { status: 200 });
      // The Anthropic endpoint answers too: it is left out for its provider, not for its health.
      if (!url.startsWith("http://models.test/") && url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "claude-invented" }] }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }));
    const endpoints = await import("../runtime/model-endpoints.js");
    const fingerprints = await import("../runtime/model-fingerprints.js");
    await endpoints.syncModelEndpointRuntimeStatus();
    return { endpoints, fingerprints, urls, path: modelFingerprintsPath(dir) };
  }

  it("are the healthy local chat and vision models, without their provider prefix", async () => {
    const { endpoints } = await endpointsModule({});
    const health = endpoints.getModelEndpointHealthSnapshot();
    expect(health.find((entry) => entry.model === "anthropic/claude-invented")?.ok).toBe(true);
    expect(health.find((entry) => entry.model === "lmstudio/missing-model")?.ok).toBe(false);
    const targets = endpoints.modelFingerprintTargets();
    expect(targets.map((target) => target.model).sort()).toEqual(["qwen", "vision-model"]);
    expect(targets.every((target) => target.baseUrl === "http://models.test/v1" && target.apiKey === "key")).toBe(true);
    // What the policies judge when the watch reads the server: the purpose, provider and configured id of the status probe's target.
    expect(targets.find((target) => target.model === "qwen")?.endpoint).toMatchObject({ purpose: "chat", providerId: "lmstudio", model: "lmstudio/qwen" });
    expect(targets.find((target) => target.model === "vision-model")?.endpoint).toMatchObject({ purpose: "vision", providerId: "lmstudio", model: "lmstudio/vision-model" });
  });

  it("are watched when models.watchFingerprints is on, and never read when it is off", async () => {
    const on = await endpointsModule({});
    on.endpoints.watchModelFingerprints();
    await on.fingerprints._resetModelFingerprintScheduleForTests();
    expect(on.urls).toContain("http://models.test/upstream/qwen/props");
    // Not loaded: its props would start it.
    expect(on.urls).not.toContain("http://models.test/upstream/vision-model/props");
    expect(existsSync(on.path)).toBe(true);

    const off = await endpointsModule({ models: { watchFingerprints: false } });
    const before = off.urls.length;
    off.endpoints.watchModelFingerprints();
    await off.fingerprints._resetModelFingerprintScheduleForTests();
    expect(off.urls.length).toBe(before);
    expect(existsSync(off.path)).toBe(false);
  });
});
