/**
 * The Models page's routes (gateway/model-profile-routes.ts), driven through the real Hono app and
 * the real config loader on a temp config directory. Mocked: who is signed in, the admin rule
 * (model-preset-change's subject, tested there), the audit log, and the read of the model server.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProbeJobResult, ModelProbeRunner } from "../runtime/model-probe-jobs.js";

const CONFIG_ENV = ["SAI_CONFIG_PATH", "SAI_WORKSPACE_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH"] as const;
const SERVER_URL = "http://models.invalid:9000/v1";

let dir = "";
let mutablePath = "";
let saved: Record<string, string | undefined> = {};
let role: string | null = "admin";
let app: Hono;
let fingerprintsPath = "";
const audit: Array<{ type: string; data: Record<string, unknown> }> = [];
const serverReads: Array<{ baseUrl: string; model: string; endpoint?: unknown }> = [];
/** The real server read instead of the canned one (it judges the server first). */
let realServerRead = false;
let probeRunner: ModelProbeRunner;
let pendingProbe: Promise<ModelProbeJobResult> | null = null;

const PROBE_RESULT = {
  server: { model: "house-7b", kind: "llama-swap", listed: true, instances: [], notLoaded: [], errors: [] },
  report: { model: "house-7b", toggleKey: "enable_thinking" },
  suggestion: { name: "house-7b-probed", profile: { match: ["house-7b"], thinking: { mechanism: "toggle" } }, notes: ["thinks by default"] },
  changes: [{ path: "thinking.mechanism", current: "none", suggested: "toggle" }],
} as unknown as ModelProbeJobResult;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "starlingai-model-routes-"));
  const configDir = join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  mutablePath = join(dir, "runtime", "runtime.overrides.json");
  saved = Object.fromEntries(CONFIG_ENV.map((key) => [key, process.env[key]]));
  writeFileSync(join(configDir, "10-test.json"), JSON.stringify({
    workspacePath: dir,
    providers: { lmstudio: { baseUrl: SERVER_URL } },
    agents: { defaults: { model: { primary: "lmstudio/house-7b", embeddingModel: "text-embedding-house" } } },
    models: { profiles: { fileprofile: { match: ["house-7b"], sampling: { thinking: { temperature: 0.9 } } } } },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configDir;
  process.env["SAI_MUTABLE_CONFIG_PATH"] = mutablePath;
  role = "admin";
  audit.length = 0;
  serverReads.length = 0;
  realServerRead = false;
  pendingProbe = null;
  probeRunner = async () => pendingProbe ?? PROBE_RESULT;

  vi.resetModules();
  vi.doMock("../gateway/auth.js", () => ({
    verifyToken: async (token: string) => token === "good",
    extractBearerToken: (header?: string | null) => header?.replace(/^Bearer /, "") ?? null,
    authenticatedUser: async (header?: string | null) => (header === "Bearer good" && role ? { username: "ada", role } : null),
  }));
  vi.doMock("../providers/model-preset-change.js", () => ({ mayChangeModelSetup: async (callerRole?: string) => callerRole === "admin" }));
  vi.doMock("../audit/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../audit/logger.js")>()),
    logAudit: (type: string, data: Record<string, unknown>) => { audit.push({ type, data }); },
  }));
  vi.doMock("../providers/model-server-info.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("../providers/model-server-info.js")>();
    return {
    ...original,
    readModelServerInfo: async (input: Parameters<typeof original.readModelServerInfo>[0]) => {
      const { baseUrl, model, endpoint } = input;
      serverReads.push({ baseUrl, model, endpoint });
      if (realServerRead) return original.readModelServerInfo(input);
      return { model, kind: "llama-swap", listed: true, instances: [{ id: "house-a", nCtx: 32768, totalSlots: 4 }], notLoaded: [], errors: [] };
    },
    };
  });
  const loader = await import("../config/loader.js");
  loader.loadConfig();
  const { registerModelProfileRoutes } = await import("../gateway/model-profile-routes.js");
  fingerprintsPath = (await import("../runtime/model-fingerprints.js")).modelFingerprintsPath(dir);
  app = new Hono();
  registerModelProfileRoutes(app, { probeRunner: (input) => probeRunner(input) });
});

afterEach(async () => {
  const loader = await import("../config/loader.js");
  loader.resetConfigForTests();
  for (const key of CONFIG_ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.doUnmock("../gateway/auth.js");
  vi.doUnmock("../providers/model-preset-change.js");
  vi.doUnmock("../audit/logger.js");
  vi.doUnmock("../providers/model-server-info.js");
  (await import("../providers/endpoint-policy.js"))._resetModelEndpointPoliciesForTests();
  vi.resetModules();
  rmSync(dir, { recursive: true, force: true });
});

const AUTH = { Authorization: "Bearer good" };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = AUTH): Promise<{ status: number; json: any; text: string }> {
  const response = await app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null, text };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("reading", () => {
  it("refuses a caller who is not signed in, on every route", async () => {
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/models/profiles"],
      ["GET", "/api/models/server-info?id=lmstudio/house-7b"],
      ["POST", "/api/models/profiles/preview", { name: "x", profile: {} }],
      ["PUT", "/api/models/profiles/x", { profile: {} }],
      ["DELETE", "/api/models/profiles/x"],
      ["GET", "/api/models/profiles/export"],
      ["POST", "/api/models/probe", { id: "lmstudio/house-7b" }],
      ["GET", "/api/models/probe/some-id"],
      ["POST", "/api/models/probe/some-id/cancel"],
      ["POST", "/api/models/fingerprints/acknowledge", { key: "k" }],
    ];
    for (const [method, path, body] of routes) {
      expect((await call(method, path, body, {})).status, `${method} ${path}`).toBe(401);
    }
  });

  it("lists the configured models with each field's source, every profile with its origin, and whether the caller may change them", async () => {
    const { status, json } = await call("GET", "/api/models/profiles");
    expect(status).toBe(200);
    const house = json.models.find((model: { id: string }) => model.id === "lmstudio/house-7b");
    expect(house).toMatchObject({ uses: ["chat"], provider: "lmstudio", applied: ["config:fileprofile"], mechanism: "none" });
    expect(house.usedBy).toContain("default");
    expect(house.fields).toContainEqual({ path: "sampling.thinking.temperature", value: 0.9, source: "config:fileprofile" });
    expect(json.models.find((model: { id: string }) => model.id === "text-embedding-house")).toMatchObject({ uses: ["embedding"] });
    expect(json.configured).toEqual([{ name: "fileprofile", origin: "files", editsBuiltin: false, profile: { match: ["house-7b"], sampling: { thinking: { temperature: 0.9 } } } }]);
    expect(json.builtins.map((builtin: { name: string }) => builtin.name)).toContain("qwen");
    expect(json).toMatchObject({ separateRuntimeLayer: true, watchFingerprints: true, fingerprintChanges: [], runningProbe: null, canChange: true });

    role = "viewer";
    expect((await call("GET", "/api/models/profiles")).json.canChange).toBe(false);
  });

  it("reads the server of a configured model only, by its server id, and says nothing of the address", async () => {
    const { status, json, text } = await call("GET", "/api/models/server-info?id=lmstudio/house-7b");
    expect(status).toBe(200);
    // The read is judged as the runtime's call would be: the default chat model, as the chain's primary.
    expect(serverReads).toEqual([{
      baseUrl: SERVER_URL,
      model: "house-7b",
      endpoint: { purpose: "chat", baseUrl: SERVER_URL, providerId: "lmstudio", model: "lmstudio/house-7b", priority: "primary" },
    }]);
    expect(json.server.instances[0]).toMatchObject({ id: "house-a", nCtx: 32768 });
    expect(json.fields).toContainEqual({ path: "sampling.thinking.temperature", value: 0.9, source: "config:fileprofile" });
    expect(text).not.toContain("models.invalid");

    expect((await call("GET", "/api/models/server-info?id=lmstudio/somebody-else")).status).toBe(404);
    expect((await call("GET", "/api/models/server-info")).status).toBe(404);
    expect(serverReads).toHaveLength(1);
  });

  it("previews an edit and a removal without writing anything", async () => {
    const edit = await call("POST", "/api/models/profiles/preview", { name: "fileprofile", profile: { match: ["house-7b"], sampling: { thinking: { temperature: 0.4 } } } });
    expect(edit.status).toBe(200);
    expect(edit.json.models).toEqual([{
      id: "lmstudio/house-7b",
      appliedBefore: ["config:fileprofile"],
      appliedAfter: ["config:fileprofile"],
      changes: [{ path: "sampling.thinking.temperature", before: 0.9, after: 0.4 }],
    }]);
    const removal = await call("POST", "/api/models/profiles/preview", { name: "fileprofile", profile: null });
    expect(removal.json.models[0].appliedAfter).toEqual([]);
    const invalid = await call("POST", "/api/models/profiles/preview", { name: "fileprofile", profile: { sampeling: {} } });
    expect(invalid).toMatchObject({ status: 400, json: { errors: ["sampeling: not a profile field"] } });
    expect(existsSync(mutablePath)).toBe(false);
  });
});

describe("writing", () => {
  it("a viewer can neither save, take off, probe, cancel nor acknowledge, and nothing is written", async () => {
    role = "viewer";
    const refused = [
      await call("PUT", "/api/models/profiles/house", { profile: { match: ["house-7b"] } }),
      await call("DELETE", "/api/models/profiles/fileprofile"),
      await call("POST", "/api/models/probe", { id: "lmstudio/house-7b" }),
      await call("POST", "/api/models/probe/any/cancel"),
      await call("POST", "/api/models/fingerprints/acknowledge", { key: "k" }),
    ];
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403, 403, 403]);
    expect(existsSync(mutablePath)).toBe(false);
    expect(audit).toEqual([]);
  });

  it("an admin saves a profile to the runtime overlay, in force at once, and audited", async () => {
    const saved = await call("PUT", "/api/models/profiles/house", { profile: { match: ["house-7b"], thinking: { mechanism: "effort", levels: { high: "high" } } } });
    expect(saved.status).toBe(200);
    expect(saved.json.configured.find((profile: { name: string }) => profile.name === "house")).toMatchObject({ origin: "runtime" });
    const house = saved.json.models.find((model: { id: string }) => model.id === "lmstudio/house-7b");
    expect(house.applied).toEqual(["config:fileprofile", "config:house"]);
    expect(house.mechanism).toBe("effort");
    expect(JSON.parse(readFileSync(mutablePath, "utf8")).models.profiles.house).toEqual({ match: ["house-7b"], thinking: { mechanism: "effort", levels: { high: "high" } } });
    expect(audit).toEqual([{ type: "model_profile_saved", data: { name: "house", via: "dashboard" } }]);
  });

  it("refuses an invalid profile or name with the reasons, and writes nothing", async () => {
    const typo = await call("PUT", "/api/models/profiles/house", { profile: { thinking: { mechansim: "effort" } } });
    expect(typo).toMatchObject({ status: 400, json: { errors: ["thinking.mechansim: not a profile field"] } });
    const name = await call("PUT", `/api/models/profiles/${encodeURIComponent("-bad")}`, { profile: {} });
    expect(name.status).toBe(400);
    expect(name.json.errors[0]).toMatch(/^name:/);
    expect((await call("PUT", "/api/models/profiles/house", undefined)).status).toBe(400);
    expect(existsSync(mutablePath)).toBe(false);
    expect(audit).toEqual([]);
  });

  it("takes the runtime copy off, and says so when there is none", async () => {
    await call("PUT", "/api/models/profiles/fileprofile", { profile: { match: ["house-7b"], sampling: { thinking: { temperature: 0.2 } } } });
    expect((await call("GET", "/api/models/profiles")).json.configured[0]).toMatchObject({ name: "fileprofile", origin: "files+runtime" });

    const reverted = await call("DELETE", "/api/models/profiles/fileprofile");
    expect(reverted.status).toBe(200);
    expect(reverted.json.configured[0]).toMatchObject({ name: "fileprofile", origin: "files", profile: { sampling: { thinking: { temperature: 0.9 } } } });
    expect(audit.map((entry) => entry.type)).toEqual(["model_profile_saved", "model_profile_reverted"]);
    expect((await call("DELETE", "/api/models/profiles/fileprofile")).status).toBe(404);
  });

  it("exports the runtime overlay's profiles as config text", async () => {
    expect((await call("GET", "/api/models/profiles/export")).json.names).toEqual([]);
    await call("PUT", "/api/models/profiles/house", { profile: { match: ["house-7b"], promptGuidance: "compact-specialist" } });
    const exported = await call("GET", "/api/models/profiles/export");
    expect(exported.json.names).toEqual(["house"]);
    expect(exported.json.text).toContain('"compact-specialist"');
  });
});

describe("the probe", () => {
  it("starts in the background, reports its result, and is audited", async () => {
    const started = await call("POST", "/api/models/probe", { id: "lmstudio/house-7b", parts: ["thinking", "tools"], repeats: 3 });
    expect(started.status).toBe(202);
    expect(started.json.job).toMatchObject({ modelId: "lmstudio/house-7b", parts: ["thinking", "tools"], repeats: 3, startedBy: "ada" });
    expect(audit).toEqual([{ type: "model_probe_started", data: { model: "lmstudio/house-7b", parts: ["thinking", "tools"], repeats: 3 } }]);
    await flush();
    const polled = await call("GET", `/api/models/probe/${started.json.job.id}`);
    expect(polled.json.job).toMatchObject({ state: "done", result: { suggestion: { name: "house-7b-probed" } } });
    expect((await call("GET", "/api/models/probe/no-such-job")).status).toBe(404);
  });

  it("runs one at a time, shows the running one on the page, and can be cancelled", async () => {
    pendingProbe = new Promise(() => undefined);
    const first = await call("POST", "/api/models/probe", { id: "lmstudio/house-7b" });
    expect(first.status).toBe(202);
    expect(first.json.job.parts).toEqual(["thinking", "tools", "json", "vision"]);
    const second = await call("POST", "/api/models/probe", { id: "lmstudio/house-7b", parts: ["json"] });
    expect(second.status).toBe(409);
    expect(second.json.job.id).toBe(first.json.job.id);
    expect((await call("GET", "/api/models/profiles")).json.runningProbe).toMatchObject({ id: first.json.job.id, state: "running" });

    const cancelled = await call("POST", `/api/models/probe/${first.json.job.id}/cancel`);
    expect(cancelled.json.job.state).toBe("cancelled");
    expect((await call("GET", "/api/models/profiles")).json.runningProbe).toBeNull();
    expect((await call("POST", `/api/models/probe/${first.json.job.id}/cancel`)).status).toBe(404);
  });

  it("refuses what it cannot or should not probe", async () => {
    const statuses = [
      (await call("POST", "/api/models/probe", { id: "lmstudio/not-configured" })).status,
      (await call("POST", "/api/models/probe", { id: "text-embedding-house" })).status,
      (await call("POST", "/api/models/probe", { id: "lmstudio/house-7b", parts: ["thinking", "colour"] })).status,
      (await call("POST", "/api/models/probe", { id: "lmstudio/house-7b", parts: [] })).status,
      (await call("POST", "/api/models/probe", { id: "lmstudio/house-7b", repeats: 6 })).status,
      (await call("POST", "/api/models/probe", { id: "lmstudio/house-7b", repeats: 1.5 })).status,
      (await call("POST", "/api/models/probe", {})).status,
    ];
    expect(statuses).toEqual([404, 400, 400, 400, 400, 400, 400]);
    expect(audit).toEqual([]);
  });

  it("does not start a probe of a server a model-endpoint policy refuses, and says why without its address", async () => {
    const seen: Array<Record<string, unknown>> = [];
    (await import("../providers/endpoint-policy.js")).registerModelEndpointPolicy("house-rule", {
      check: (target) => {
        seen.push({ ...target });
        return { allowed: false, reason: "only the house server, not http://models.invalid:9000" };
      },
    });
    let ran = 0;
    probeRunner = async () => { ran += 1; return PROBE_RESULT; };
    const refused = await call("POST", "/api/models/probe", { id: "lmstudio/house-7b" });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('Not probed: refused by the "house-rule" model-endpoint policy: only the house server, not <url>');
    expect(refused.text).not.toContain("models.invalid");
    expect(seen).toEqual([{ purpose: "chat", baseUrl: SERVER_URL, providerId: "lmstudio", model: "lmstudio/house-7b", priority: "primary", inquiry: true }]);
    await flush();
    expect(ran).toBe(0);
    expect(audit).toEqual([]);
    expect((await call("GET", "/api/models/profiles")).json.runningProbe).toBeNull();
  });

  it("the real probe sends nothing to a server a policy refuses: it stops at the server read, without the address", async () => {
    realServerRead = true;
    (await import("../providers/endpoint-policy.js")).registerModelEndpointPolicy("house-rule", { check: () => ({ allowed: false, reason: "only the house server" }) });
    const sent = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", sent);
    try {
      const { defaultModelProbeRunner } = await import("../runtime/model-probe-jobs.js");
      const run = defaultModelProbeRunner({ modelId: "lmstudio/house-7b", parts: ["json"], repeats: 1, signal: new AbortController().signal, onProgress: () => undefined });
      await expect(run).rejects.toThrow(/^refused by the "house-rule" model-endpoint policy: only the house server$/);
      expect(sent).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("fingerprint changes", () => {
  it("are listed on the page and an admin takes one off by its key", async () => {
    mkdirSync(dirname(fingerprintsPath), { recursive: true });
    writeFileSync(fingerprintsPath, JSON.stringify({
      version: 1,
      instances: {
        "0123456789ab|house-a": {
          fingerprint: "New.gguf#t2", modelFile: "New.gguf", templateHash: "t2", models: ["house-7b"], since: "2026-12-04T20:42:00.000Z",
          changed: { at: "2026-12-04T20:42:00.000Z", from: { fingerprint: "Old.gguf#t1", modelFile: "Old.gguf", templateHash: "t1" } },
        },
      },
    }), "utf8");
    const listed = (await call("GET", "/api/models/profiles")).json.fingerprintChanges;
    expect(listed).toEqual([expect.objectContaining({ key: "0123456789ab|house-a", instance: "house-a", models: ["house-7b"], modelFile: "New.gguf" })]);

    expect((await call("POST", "/api/models/fingerprints/acknowledge", { key: "0123456789ab|nobody" })).status).toBe(404);
    const acknowledged = await call("POST", "/api/models/fingerprints/acknowledge", { key: "0123456789ab|house-a" });
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.json.fingerprintChanges).toEqual([]);
  });
});
