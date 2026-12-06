/**
 * Notices a different model behind the same id.
 *
 * A model profile fits one model: its thinking switch, its levels, its sampling. Behind llama-swap
 * an id is a name the operator moves: "qwen" served Qwen3.6 until 2026-12-04 and Qwen4 after, and
 * Qwen4 answers the old profile's reasoning_effort "medium" with HTTP 400. Nothing said so; the 400s
 * did.
 *
 * Each loaded llama.cpp instance has a fingerprint, its model file and its chat template, read
 * without loading anything (model-server-info.ts). This module keeps the last fingerprint per
 * instance in the deployment's state directory (`<workspace>/.starlingai/model-fingerprints.json`)
 * and reports an instance whose fingerprint changed: the profile of the ids that route to it may no
 * longer fit, and `sai models probe <id>` measures the new model. It warns; it changes nothing.
 *
 * Per INSTANCE, not per id: a selector spans several instances that load and unload on their own,
 * so the id's combined fingerprint changes whenever one of them does. An instance seen for the first
 * time is recorded, never reported. The file holds no address: a server is keyed by a hash of its
 * base URL.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { childLogger } from "../logger.js";
import { PRODUCT } from "../product/index.js";
import type { ModelEndpointTarget } from "../providers/endpoint-policy.js";
import { readModelServerInfo, type ModelServerInfo } from "../providers/model-server-info.js";
import { writeJsonStateFileSync } from "./state-file.js";

const log = childLogger("runtime:model-fingerprints");

export interface ModelFingerprintTarget {
  /** The id as the server receives it (no provider prefix). */
  model: string;
  baseUrl: string;
  apiKey?: string;
  /** The endpoint as the model-endpoint policies judge it before its server is read (model-server-info.ts). */
  endpoint: Omit<ModelEndpointTarget, "baseUrl" | "inquiry">;
}

export interface InstanceFingerprint {
  fingerprint: string;
  modelFile?: string;
  templateHash?: string;
}

export interface ModelFingerprintRecord extends InstanceFingerprint {
  /** The configured ids seen routing to the instance. */
  models: string[];
  /** When the current fingerprint was first seen. */
  since: string;
  /** The last change: what the instance served before, and when the new one was first seen. */
  changed?: { at: string; from: InstanceFingerprint };
}

interface FingerprintFile {
  version: 1;
  /** `<server hash>|<instance id>` -> what it serves. */
  instances: Record<string, ModelFingerprintRecord>;
}

export interface ModelFingerprintChange {
  instance: string;
  models: string[];
  from: InstanceFingerprint;
  to: InstanceFingerprint;
  at: string;
}

const MAX_MODELS_PER_INSTANCE = 20;

export function modelFingerprintsPath(workspacePath: string): string {
  return resolve(workspacePath, PRODUCT.stateDirName, "model-fingerprints.json");
}

/** A server's place in a key, without its address in the file. */
function serverKey(baseUrl: string): string {
  return createHash("sha256").update(baseUrl.replace(/\/+$/, "").toLowerCase()).digest("hex").slice(0, 12);
}

/** The file, an empty one when there is none, or undefined when it exists but cannot be read
 *  (then it is never written over: a fingerprint history is not rebuilt by forgetting it). */
function readFingerprintFile(path: string): FingerprintFile | undefined {
  if (!existsSync(path)) return { version: 1, instances: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FingerprintFile>;
    if (parsed?.version !== 1 || !parsed.instances || typeof parsed.instances !== "object") return undefined;
    return { version: 1, instances: parsed.instances };
  } catch {
    return undefined;
  }
}

/** The records that changed and nobody has acknowledged, newest first: what the model page shows
 *  as "re-probe". `key` names the record for acknowledgeModelFingerprintChange; it holds a hash of
 *  the server, never its address. */
export function listModelFingerprintChanges(path: string): Array<ModelFingerprintRecord & { instance: string; key: string }> {
  const file = readFingerprintFile(path);
  if (!file) return [];
  return Object.entries(file.instances)
    .filter(([, record]) => record.changed)
    .map(([key, record]) => ({ instance: key.slice(key.indexOf("|") + 1), key, ...record }))
    .sort((a, b) => (b.changed!.at > a.changed!.at ? 1 : b.changed!.at < a.changed!.at ? -1 : 0));
}

/**
 * Take a change off the list once someone has looked at it (probed the new model, or decided the
 * profile still fits). The record keeps its current fingerprint, so the same model is not reported
 * again; a later change is. False when there is no such change or the file cannot be read or
 * written (an unreadable file is never written over).
 */
export function acknowledgeModelFingerprintChange(path: string, key: string): boolean {
  const file = readFingerprintFile(path);
  const record = file && Object.hasOwn(file.instances, key) ? file.instances[key] : undefined;
  if (!file || !record?.changed) return false;
  const { changed: _acknowledged, ...rest } = record;
  file.instances[key] = rest;
  try {
    writeJsonStateFileSync(path, file);
    return true;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "The model fingerprint file could not be written");
    return false;
  }
}

/** One fetch per URL and key for a whole check: ids that share a server, or a selector and the
 *  instance it routes to, read the model list and the props once. */
function memoizingFetch(fetchImpl: typeof fetch): typeof fetch {
  const reads = new Map<string, Promise<{ status: number; text: string }>>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.["authorization"] ?? "";
    const key = `${String(input)}::${auth}`;
    let read = reads.get(key);
    if (!read) {
      read = fetchImpl(input, init).then(async (response) => ({ status: response.status, text: await response.text() }));
      reads.set(key, read);
    }
    const { status, text } = await read;
    return new Response(text, { status });
  }) as typeof fetch;
}

export interface CheckModelFingerprintsInput {
  targets: ModelFingerprintTarget[];
  path: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  read?: typeof readModelServerInfo;
}

/** Read every target's loaded instances, compare with the file, record what is new, return what changed. */
export async function checkModelFingerprints(input: CheckModelFingerprintsInput): Promise<ModelFingerprintChange[]> {
  const at = (input.now ?? new Date()).toISOString();
  const read = input.read ?? readModelServerInfo;
  const fetchImpl = memoizingFetch(input.fetchImpl ?? fetch);

  const unique = new Map<string, ModelFingerprintTarget>();
  for (const target of input.targets) unique.set(`${serverKey(target.baseUrl)}|${target.model.toLowerCase()}`, target);
  const reads = await Promise.all([...unique.values()].map(async (target) => {
    try {
      const info = await read({ baseUrl: target.baseUrl, apiKey: target.apiKey, model: target.model, endpoint: target.endpoint, fetchImpl });
      return { target, info };
    } catch {
      return { target, info: undefined as ModelServerInfo | undefined };
    }
  }));

  const file = readFingerprintFile(input.path);
  if (!file) {
    log.warn("The model fingerprint file cannot be read; it is left as it is and no model change is reported");
    return [];
  }

  const changes: ModelFingerprintChange[] = [];
  let dirty = false;
  for (const { target, info } of reads) {
    for (const instance of info?.instances ?? []) {
      if (!instance.fingerprint) continue;
      const key = `${serverKey(target.baseUrl)}|${instance.id}`;
      const now: InstanceFingerprint = {
        fingerprint: instance.fingerprint,
        ...(instance.modelFile ? { modelFile: instance.modelFile } : {}),
        ...(instance.template?.hash ? { templateHash: instance.template.hash } : {}),
      };
      const record = file.instances[key];
      if (!record) {
        file.instances[key] = { ...now, models: [target.model], since: at };
        dirty = true;
        continue;
      }
      if (!record.models.includes(target.model)) {
        record.models = [...record.models, target.model].slice(-MAX_MODELS_PER_INSTANCE);
        dirty = true;
      }
      if (record.fingerprint === now.fingerprint) continue;
      const from: InstanceFingerprint = {
        fingerprint: record.fingerprint,
        ...(record.modelFile ? { modelFile: record.modelFile } : {}),
        ...(record.templateHash ? { templateHash: record.templateHash } : {}),
      };
      const models = record.models;
      file.instances[key] = { ...now, models, since: at, changed: { at, from } };
      changes.push({ instance: instance.id, models, from, to: now, at });
      dirty = true;
    }
  }

  if (dirty) {
    try {
      writeJsonStateFileSync(input.path, file);
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "The model fingerprint file could not be written");
    }
  }
  for (const change of changes) {
    log.warn(
      {
        instance: change.instance,
        models: change.models,
        fromModelFile: change.from.modelFile,
        toModelFile: change.to.modelFile,
        templateChanged: change.from.templateHash !== change.to.templateHash,
      },
      `A different model or chat template is served under ${change.models.join(", ")}: its profile may no longer fit. Measure it with \`sai models probe ${change.models[0]}\``,
    );
  }
  return changes;
}

let inFlight: Promise<unknown> | undefined;
let lastStartedAt = 0;

/**
 * Start a check unless one runs or one started within `minIntervalMs` (default ten minutes): the
 * endpoint status is read on every dashboard poll, and the props carry a whole chat template.
 * Never throws, never awaited by the caller.
 */
export function scheduleModelFingerprintCheck(input: CheckModelFingerprintsInput & { minIntervalMs?: number; nowMs?: number }): boolean {
  const nowMs = input.nowMs ?? Date.now();
  if (inFlight || nowMs - lastStartedAt < (input.minIntervalMs ?? 10 * 60_000)) return false;
  if (input.targets.length === 0) return false;
  lastStartedAt = nowMs;
  inFlight = checkModelFingerprints(input)
    .catch((err: unknown) => log.debug({ err: err instanceof Error ? err.message : String(err) }, "Model fingerprint check failed"))
    .finally(() => { inFlight = undefined; });
  return true;
}

/** For tests: forget the throttle and wait for a running check. */
export async function _resetModelFingerprintScheduleForTests(): Promise<void> {
  await inFlight;
  inFlight = undefined;
  lastStartedAt = 0;
}
