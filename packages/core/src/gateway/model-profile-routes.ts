/**
 * The dashboard's Models page: model profiles, the model server's own facts, the probe, and the
 * models whose fingerprint changed.
 *
 *   GET    /api/models/profiles                    configured models, their resolved profile with each field's source, every profile, fingerprint changes
 *   GET    /api/models/server-info?id=<model>      what the model's server says about it (never loads a model)
 *   POST   /api/models/profiles/preview            what saving (or, with profile null, removing) a profile would change per model
 *   PUT    /api/models/profiles/:name              save a profile to the runtime overlay             (admin)
 *   DELETE /api/models/profiles/:name              take the runtime overlay's copy off                (admin)
 *   GET    /api/models/profiles/export             the runtime overlay's profiles as config text
 *   POST   /api/models/probe                       start a probe in the background                    (admin)
 *   GET    /api/models/probe/:jobId                a probe's progress and result
 *   POST   /api/models/probe/:jobId/cancel         stop a probe                                       (admin)
 *   POST   /api/models/fingerprints/acknowledge    take a fingerprint change off the list             (admin)
 *
 * Writes follow the model-preset rule (mayChangeModelSetup): the model setup is one setting for
 * every user, and a probe loads models on the shared server. Nothing here returns a server address
 * or a key: the server info and the probe keep URLs out of what they say.
 *
 * Every request to a model server is judged by the model-endpoint policies
 * (providers/endpoint-policy.ts): the server info asks as an inquiry and does not contact a refused
 * server, a probe of one is refused before it starts, and the probe judges each request it sends.
 */
import type { Context, Hono } from "hono";
import { logAudit } from "../audit/logger.js";
import { getConfig } from "../config/loader.js";
import { ALL_PROBE_PARTS, type ProbePart } from "../providers/model-probe.js";
import {
  configuredModels,
  describeModelProfiles,
  endpointForConfiguredModel,
  exportRuntimeModelProfiles,
  previewModelProfileChange,
  profileFieldRows,
  profileModelId,
  revertRuntimeModelProfile,
  saveRuntimeModelProfile,
  validateModelProfileInput,
} from "../providers/model-profile-catalog.js";
import { modelEndpointRefusal } from "../providers/endpoint-policy.js";
import { mayChangeModelSetup } from "../providers/model-preset-change.js";
import { resolveModelProfile } from "../providers/model-profiles.js";
import { readModelServerInfo } from "../providers/model-server-info.js";
import { acknowledgeModelFingerprintChange, listModelFingerprintChanges, modelFingerprintsPath } from "../runtime/model-fingerprints.js";
import {
  cancelModelProbeJob,
  getModelProbeJob,
  runningModelProbeJob,
  startModelProbeJob,
  type ModelProbeJob,
  type ModelProbeRunner,
} from "../runtime/model-probe-jobs.js";
import { authenticatedUser, extractBearerToken, verifyToken } from "./auth.js";

const MAX_PROBE_REPEATS = 5;

async function signedIn(c: Context): Promise<boolean> {
  const token = extractBearerToken(c.req.header("Authorization"));
  return Boolean(token && await verifyToken(token));
}

async function callerMayChangeModels(c: Context): Promise<boolean> {
  return mayChangeModelSetup((await authenticatedUser(c.req.header("Authorization")))?.role);
}

/** null when the caller may write; otherwise the response that says why not. */
async function writeRefusal(c: Context): Promise<Response | null> {
  if (!await signedIn(c)) return c.json({ error: "Unauthorized" }, 401);
  if (await callerMayChangeModels(c)) return null;
  return c.json({ error: "The model setup is shared by every user: changing it takes the admin role" }, 403);
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function jobSummary(job: ModelProbeJob): Pick<ModelProbeJob, "id" | "modelId" | "state" | "startedAt" | "parts" | "repeats"> {
  return { id: job.id, modelId: job.modelId, state: job.state, startedAt: job.startedAt, parts: job.parts, repeats: job.repeats };
}

async function catalogPayload(c: Context): Promise<Record<string, unknown>> {
  const config = getConfig();
  const watchFingerprints = config.models?.watchFingerprints !== false;
  const running = runningModelProbeJob();
  return {
    ...describeModelProfiles(config),
    watchFingerprints,
    fingerprintChanges: watchFingerprints ? listModelFingerprintChanges(modelFingerprintsPath(config.workspacePath)) : [],
    runningProbe: running ? jobSummary(running) : null,
    canChange: await callerMayChangeModels(c),
  };
}

export interface ModelProfileRouteOptions {
  /** The probe the routes start; tests pass a fake. */
  probeRunner?: ModelProbeRunner;
}

export function registerModelProfileRoutes(app: Hono, options: ModelProfileRouteOptions = {}): void {
  app.get("/api/models/profiles", async (c) => {
    if (!await signedIn(c)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await catalogPayload(c));
  });

  app.get("/api/models/server-info", async (c) => {
    if (!await signedIn(c)) return c.json({ error: "Unauthorized" }, 401);
    const id = c.req.query("id") ?? "";
    const config = getConfig();
    // Only a model the config names: the server is the one the runtime would call, never one a caller picks.
    if (!configuredModels(config).some((model) => model.id === id)) return c.json({ error: "Not a model the config names" }, 404);
    const endpoint = endpointForConfiguredModel(id, config);
    if (endpoint.providerId === "anthropic") return c.json({ error: "The Anthropic provider has no model server to read" }, 400);
    // Judged first: a server a model-endpoint policy refuses is not contacted, and the info says so.
    const server = await readModelServerInfo({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, model: endpoint.serverId, endpoint: endpoint.target });
    return c.json({ id, server, fields: profileFieldRows(resolveModelProfile(profileModelId(id, config))) });
  });

  app.post("/api/models/profiles/preview", async (c) => {
    if (!await signedIn(c)) return c.json({ error: "Unauthorized" }, 401);
    const body = await readBody(c);
    if (!body) return c.json({ errors: ["Body must be { name, profile }"] }, 400);
    if (body["profile"] === null) {
      if (typeof body["name"] !== "string") return c.json({ errors: ["name: required"] }, 400);
      return c.json({ models: previewModelProfileChange(body["name"], null) });
    }
    const checked = validateModelProfileInput(body["name"], body["profile"]);
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);
    return c.json({ models: previewModelProfileChange(body["name"] as string, checked.profile) });
  });

  app.put("/api/models/profiles/:name", async (c) => {
    const refused = await writeRefusal(c);
    if (refused) return refused;
    const name = c.req.param("name");
    const body = await readBody(c);
    if (!body) return c.json({ errors: ["Body must be { profile }"] }, 400);
    const checked = validateModelProfileInput(name, body["profile"]);
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);
    try {
      saveRuntimeModelProfile(name, checked.profile);
    } catch (err) {
      return c.json({ errors: [`The config would not load with this profile: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000)] }, 400);
    }
    const user = await authenticatedUser(c.req.header("Authorization"));
    logAudit("model_profile_saved", { name, via: "dashboard" }, user ? { userId: user.username } : undefined);
    return c.json(await catalogPayload(c));
  });

  app.delete("/api/models/profiles/:name", async (c) => {
    const refused = await writeRefusal(c);
    if (refused) return refused;
    const name = c.req.param("name");
    if (!revertRuntimeModelProfile(name)) return c.json({ error: "There is no runtime copy of this profile to take off" }, 404);
    const user = await authenticatedUser(c.req.header("Authorization"));
    logAudit("model_profile_reverted", { name, via: "dashboard" }, user ? { userId: user.username } : undefined);
    return c.json(await catalogPayload(c));
  });

  app.get("/api/models/profiles/export", async (c) => {
    if (!await signedIn(c)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(exportRuntimeModelProfiles());
  });

  app.post("/api/models/probe", async (c) => {
    const refused = await writeRefusal(c);
    if (refused) return refused;
    const body = await readBody(c);
    if (!body || typeof body["id"] !== "string") return c.json({ error: "Body must be { id, parts?, repeats? }" }, 400);
    const id = body["id"];
    const config = getConfig();
    const model = configuredModels(config).find((entry) => entry.id === id);
    if (!model) return c.json({ error: "Not a model the config names" }, 404);
    if (!model.uses.includes("chat") && !model.uses.includes("vision")) return c.json({ error: "Only a chat or vision model can be probed" }, 400);
    const endpoint = endpointForConfiguredModel(id, config);
    if (endpoint.providerId === "anthropic") return c.json({ error: "The Anthropic provider has no model server to probe" }, 400);
    // Asked before a job starts, so a refused server is said at once; the probe judges every request besides.
    const refusal = modelEndpointRefusal({ ...endpoint.target, inquiry: true });
    if (refusal) {
      return c.json({ error: `Not probed: refused by the "${refusal.source}" model-endpoint policy: ${refusal.reason}`.replace(/https?:\/\/\S+/g, "<url>").slice(0, 1000) }, 403);
    }

    const parts = body["parts"] === undefined ? [...ALL_PROBE_PARTS] : body["parts"];
    if (!Array.isArray(parts) || parts.length === 0 || parts.some((part) => !ALL_PROBE_PARTS.includes(part as ProbePart))) {
      return c.json({ error: `parts: a non-empty list of ${ALL_PROBE_PARTS.join(", ")}` }, 400);
    }
    const repeats = body["repeats"] === undefined ? 1 : body["repeats"];
    if (typeof repeats !== "number" || !Number.isInteger(repeats) || repeats < 1 || repeats > MAX_PROBE_REPEATS) {
      return c.json({ error: `repeats: a whole number from 1 to ${MAX_PROBE_REPEATS}` }, 400);
    }

    const user = await authenticatedUser(c.req.header("Authorization"));
    const started = startModelProbeJob(
      { modelId: id, parts: [...new Set(parts as ProbePart[])], repeats, ...(user ? { startedBy: user.username } : {}) },
      options.probeRunner,
    );
    if ("busy" in started) return c.json({ error: `A probe of ${started.busy.modelId} is running; one runs at a time`, job: jobSummary(started.busy) }, 409);
    logAudit("model_probe_started", { model: id, parts: started.job.parts, repeats }, user ? { userId: user.username } : undefined);
    return c.json({ job: started.job }, 202);
  });

  app.get("/api/models/probe/:jobId", async (c) => {
    if (!await signedIn(c)) return c.json({ error: "Unauthorized" }, 401);
    const job = getModelProbeJob(c.req.param("jobId"));
    if (!job) return c.json({ error: "No such probe (finished probes are kept for a while, in memory only)" }, 404);
    return c.json({ job });
  });

  app.post("/api/models/probe/:jobId/cancel", async (c) => {
    const refused = await writeRefusal(c);
    if (refused) return refused;
    if (!cancelModelProbeJob(c.req.param("jobId"))) return c.json({ error: "No running probe with that id" }, 404);
    return c.json({ job: getModelProbeJob(c.req.param("jobId")) });
  });

  app.post("/api/models/fingerprints/acknowledge", async (c) => {
    const refused = await writeRefusal(c);
    if (refused) return refused;
    const body = await readBody(c);
    if (!body || typeof body["key"] !== "string") return c.json({ error: "Body must be { key }" }, 400);
    const config = getConfig();
    if (!acknowledgeModelFingerprintChange(modelFingerprintsPath(config.workspacePath), body["key"])) {
      return c.json({ error: "No such change on the list" }, 404);
    }
    return c.json(await catalogPayload(c));
  });
}
