/**
 * Probes started from the dashboard's Models page, run in the background.
 *
 * A probe sends a few dozen real requests and takes minutes: longer than a page request should stay
 * open. One runs at a time, because each loads the model it measures, and on llama-swap loading one
 * model can unload another. The page polls the job. The last few finished jobs stay in memory and
 * are never written anywhere.
 */
import { randomUUID } from "node:crypto";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { endpointForConfiguredModel, profileModelId } from "../providers/model-profile-catalog.js";
import {
  diffSuggestion,
  httpProbeTransport,
  probeModel,
  probeStopMessage,
  suggestProfileFromProbe,
  type ModelProbeReport,
  type ProbePart,
  type ProfileFieldChange,
  type ProfileSuggestion,
} from "../providers/model-probe.js";
import { resolveModelProfile } from "../providers/model-profiles.js";
import { readModelServerInfo, type ModelServerInfo } from "../providers/model-server-info.js";

const log = childLogger("runtime:model-probe-jobs");

export type ModelProbeJobState = "running" | "done" | "failed" | "cancelled";

export interface ModelProbeJobResult {
  server: ModelServerInfo;
  report: ModelProbeReport;
  suggestion: ProfileSuggestion;
  /** What adopting the suggestion would change in the profile in force. */
  changes: ProfileFieldChange[];
}

export interface ModelProbeJob {
  id: string;
  /** The configured model id. */
  modelId: string;
  parts: ProbePart[];
  repeats: number;
  state: ModelProbeJobState;
  startedAt: string;
  finishedAt?: string;
  startedBy?: string;
  /** One line per request, as `sai models probe` prints them. */
  progress: string[];
  result?: ModelProbeJobResult;
  error?: string;
}

export interface ModelProbeRunInput {
  modelId: string;
  parts: ProbePart[];
  repeats: number;
  signal: AbortSignal;
  onProgress: (line: string) => void;
}

export type ModelProbeRunner = (input: ModelProbeRunInput) => Promise<ModelProbeJobResult>;

const MAX_PROGRESS_LINES = 200;
const MAX_FINISHED_JOBS = 5;

const jobs = new Map<string, ModelProbeJob>();
const controllers = new Map<string, AbortController>();
let running: ModelProbeJob | undefined;

function withoutUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/g, "<url>");
}

/** The probe `sai models probe` runs, against the server the runtime would call for this model. */
export const defaultModelProbeRunner: ModelProbeRunner = async ({ modelId, parts, repeats, signal, onProgress }) => {
  const config = getConfig();
  const endpoint = endpointForConfiguredModel(modelId, config);
  if (endpoint.providerId === "anthropic") throw new Error("The Anthropic provider has no model server to probe");
  const fetchWithSignal: typeof fetch = (input, init) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
  // Both are judged by the model-endpoint policies: the read asks first and sends nothing to a refused
  // server, the probe's every request is judged (model-server-info.ts, httpProbeTransport).
  const server = await readModelServerInfo({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, model: endpoint.serverId, endpoint: endpoint.target, fetchImpl: fetchWithSignal });
  if (server.kind === "refused") throw new Error(server.errors[0] ?? "refused by a model-endpoint policy");
  const report = await probeModel({
    model: endpoint.serverId,
    transport: httpProbeTransport(endpoint.target, endpoint.apiKey, 300_000, fetchWithSignal),
    parts,
    repeats,
    serverInfo: server,
    onProgress,
  });
  const suggestion = suggestProfileFromProbe(report, server);
  const changes = diffSuggestion(resolveModelProfile(profileModelId(modelId, config)), suggestion.profile);
  return { server, report, suggestion, changes };
};

function forgetOldJobs(): void {
  const finished = [...jobs.values()].filter((job) => job.state !== "running");
  for (const job of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) jobs.delete(job.id);
}

/** Start a probe, or say which one is running. */
export function startModelProbeJob(
  input: { modelId: string; parts: ProbePart[]; repeats: number; startedBy?: string },
  runner: ModelProbeRunner = defaultModelProbeRunner,
): { job: ModelProbeJob } | { busy: ModelProbeJob } {
  if (running) return { busy: running };
  const job: ModelProbeJob = {
    id: randomUUID(),
    modelId: input.modelId,
    parts: [...input.parts],
    repeats: input.repeats,
    state: "running",
    startedAt: new Date().toISOString(),
    ...(input.startedBy ? { startedBy: input.startedBy } : {}),
    progress: [],
  };
  const controller = new AbortController();
  jobs.set(job.id, job);
  controllers.set(job.id, controller);
  running = job;
  void runner({
    modelId: job.modelId,
    parts: job.parts,
    repeats: job.repeats,
    signal: controller.signal,
    onProgress: (line) => {
      if (job.progress.length < MAX_PROGRESS_LINES) job.progress.push(withoutUrls(line));
    },
  })
    .then((result) => {
      if (job.state !== "running") return;
      job.result = result;
      job.state = "done";
    })
    .catch((err: unknown) => {
      if (job.state !== "running") return;
      job.error = withoutUrls(probeStopMessage(err)).slice(0, 500);
      job.state = "failed";
      log.info({ model: job.modelId, error: job.error }, "Model probe failed");
    })
    .finally(() => {
      job.finishedAt ??= new Date().toISOString();
      controllers.delete(job.id);
      if (running === job) running = undefined;
      forgetOldJobs();
    });
  return { job };
}

export function getModelProbeJob(id: string): ModelProbeJob | undefined {
  return jobs.get(id);
}

/** The probe running now, if any. */
export function runningModelProbeJob(): ModelProbeJob | undefined {
  return running;
}

/** Stop a running probe: its requests are aborted and it is marked cancelled. The next probe may start at once. */
export function cancelModelProbeJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job || job.state !== "running") return false;
  job.state = "cancelled";
  job.finishedAt = new Date().toISOString();
  controllers.get(id)?.abort();
  controllers.delete(id);
  if (running === job) running = undefined;
  return true;
}

/** For tests: forget every job. */
export function _resetModelProbeJobsForTests(): void {
  for (const controller of controllers.values()) controller.abort();
  jobs.clear();
  controllers.clear();
  running = undefined;
}
