/**
 * The client of the Laya sidecar's generic decision endpoint (docker/laya):
 *
 *   POST {baseUrl}/v1/decide
 *   { "questions": [{ "id", "question", "options": { key: description }, "state": { ... }, "max_len"?: tokens }] }
 *   → { "answers": { id: { "choice": key, "probabilities": { key: p }, "maxLen": tokens, "truncatedTokens": n } },
 *       "model": "...", "ms": 12 }
 *
 * With decisions.systemOne set the same question goes to a decision model llama.cpp serves:
 *
 *   POST {baseUrl}/v1/systemone
 *   { "model", "state": { ... }, "questions": { id: { "type": "choice", "instructions", "criteria": { key: description } } } }
 *   → { "model", "answers": { id: { "choice": key, "probabilities": { key: p }, "confidence" } } }
 *
 * Never throws: every failure is `null`, and the caller's incumbent decides. A sidecar that is down
 * would otherwise cost every decision its full timeout, so after a run of failures it is not asked
 * for a cooldown; the first answer after that closes the breaker again.
 *
 * The requests carry what the decisions are about (a staff message, a draft answer, evidence), so they pass the
 * same two guards as a chat request: the model-endpoint policies judge the decider's endpoint (purpose
 * "decision"; a refusal is `null` without counting as a failure of the sidecar, and nothing is sent), and the
 * registered LLM-boundary transformers (a fork's pseudonymization) rewrite every string of the state before it
 * leaves. A redirect is not followed (providers/endpoint-policy.ts judgedModelFetch).
 */
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { judgedModelFetch, modelEndpointRefusal, type ModelEndpointTarget } from "../providers/endpoint-policy.js";
import { transformOutboundValue } from "../providers/llm-boundary.js";
import type { DecisionPointDefinition } from "./points.js";

const log = childLogger("decisions:laya");

const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;
let consecutiveFailures = 0;
let circuitOpenUntil = 0;
/** Per decision point, the version its last answer counted for: what decide() expects the next one to be. */
const lastVersionByPoint = new Map<string, string>();

export interface LayaAnswer {
  /** The option Laya scored highest. */
  choice: string;
  /** Laya's probability for each option. */
  probabilities: Record<string, number>;
  /** The probability of `choice`. */
  top: number;
  /** Round trip, as measured here. */
  ms: number;
  /**
   * The version the answer counts for: the checkpoint the sidecar names ("" when it did not), and for
   * a point read with its own window (points.ts `maxLen`) that window (layaModelVersion).
   */
  model: string;
  /** How many tokens of the state the window cut off, as the sidecar counted them; absent from an older sidecar. */
  truncatedTokens?: number;
}

/** The version a sidecar answer names: a fine-tune's run, else the checkpoint reference. */
function modelOf(body: unknown): string {
  const model = body && typeof body === "object" ? (body as Record<string, unknown>)["model"] : undefined;
  return typeof model === "string" ? model.slice(0, 300) : "";
}

/**
 * The version an answer's agreement counts for. A point read with its own window reads other input than the
 * checkpoint's default window did (finding_relevant: 6,000 characters instead of 2,400), so its samples must not
 * vouch for the new input or the other way round: they are kept apart by the window the sidecar confirms having
 * used, and as "unconfirmed" from a sidecar that does not say — one that ignores max_len reads the default window,
 * whatever was asked.
 */
export function layaModelVersion(model: string, point: Pick<DecisionPointDefinition, "maxLen">, window: number | undefined): string {
  if (point.maxLen === undefined) return model;
  return `${model};max_len=${window ?? "unconfirmed"}`;
}

/** The version this point's last answer counted for, or null before it has answered in this process. */
export function expectedLayaModel(point: Pick<DecisionPointDefinition, "id">): string | null {
  return lastVersionByPoint.get(point.id) ?? null;
}

/** Is the breaker open, so that Laya would not be asked now? */
export function layaCircuitOpen(now = Date.now()): boolean {
  return circuitOpenUntil > now;
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

/** The System One decision model the points ask instead of the sidecar, or null when none is configured. */
function systemOneTarget(): { url: string; apiKey?: string; model: string } | null {
  const target = getConfig().decisions?.systemOne;
  const base = target?.baseUrl?.trim().replace(/\/+$/, "").replace(/\/v1$/, "") ?? "";
  const model = target?.model?.trim() ?? "";
  if (!base || !model) return null;
  return { url: `${base}/v1/systemone`, model, ...(target?.apiKey?.trim() ? { apiKey: target.apiKey.trim() } : {}) };
}

/** Is a decider configured at all (the sidecar or a System One model)? Without one, no point asks whatever its mode. */
export function layaConfigured(): boolean {
  return Boolean(getConfig().decisions?.baseUrl?.trim()) || systemOneTarget() !== null;
}

function endpoint(path: string): string {
  return `${getConfig().decisions.baseUrl.trim().replace(/\/+$/, "")}${path}`;
}

/** The decider's endpoint as the model-endpoint policies judge it (no credential). */
function decisionTarget(systemOne: { url: string; model: string } | null, inquiry = false): ModelEndpointTarget {
  return systemOne
    ? { purpose: "decision", model: systemOne.model, baseUrl: systemOne.url.replace(/\/v1\/systemone$/, ""), ...(inquiry ? { inquiry } : {}) }
    : { purpose: "decision", baseUrl: getConfig().decisions.baseUrl.trim(), ...(inquiry ? { inquiry } : {}) };
}

/**
 * The request body with every string passed through the outbound LLM-boundary transformers, or null when a transformer
 * fails (then nothing is sent: an outbound transform that throws may mean unredacted data).
 */
function boundaryBody<T>(body: T): T | null {
  try {
    return transformOutboundValue(body);
  } catch (err) {
    log.warn({ err }, "LLM-boundary transform failed for a decision request — not sent, the incumbent decides");
    return null;
  }
}

function recordSuccess(): void {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
}

function recordFailure(now: number, reason: string): void {
  consecutiveFailures += 1;
  if (consecutiveFailures >= FAILURE_THRESHOLD && circuitOpenUntil <= now) {
    circuitOpenUntil = now + COOLDOWN_MS;
    log.warn({ failures: consecutiveFailures, cooldownMs: COOLDOWN_MS, reason }, "Laya circuit opened — incumbents decide until the cooldown ends");
  }
}

/** The answer for one question, checked against the options it was offered. */
function readAnswer(raw: unknown, point: DecisionPointDefinition, ms: number, model: string): LayaAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const options = point.options;
  const record = raw as Record<string, unknown>;
  const choice = typeof record["choice"] === "string" ? record["choice"] : undefined;
  const probabilitiesRaw = record["probabilities"];
  if (!choice || !(choice in options) || !probabilitiesRaw || typeof probabilitiesRaw !== "object") return null;
  const probabilities: Record<string, number> = {};
  for (const key of Object.keys(options)) {
    const value = (probabilitiesRaw as Record<string, unknown>)[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    probabilities[key] = value;
  }
  const top = probabilities[choice]!;
  // The choice must be the argmax of what it sent: anything else is a contract break, not an answer.
  if (Object.values(probabilities).some((p) => p > top + 1e-9)) return null;
  const truncatedTokens = finiteCount(record["truncatedTokens"]);
  return {
    choice,
    probabilities,
    top,
    ms,
    model: layaModelVersion(model, point, finiteCount(record["maxLen"])),
    ...(truncatedTokens !== undefined ? { truncatedTokens } : {}),
  };
}

/**
 * Ask Laya one decision point's question about one case. `null` when no sidecar is configured,
 * the breaker is open, the request fails or times out, or the answer does not fit the options.
 */
export async function askLaya(
  point: DecisionPointDefinition,
  state: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<LayaAnswer | null> {
  if (!layaConfigured()) return null;
  const now = Date.now();
  if (circuitOpenUntil > now) return null;
  const decisions = getConfig().decisions;
  const timeoutMs = decisions.points[point.id]?.timeoutMs ?? decisions.timeoutMs;
  const systemOne = systemOneTarget();
  const target = decisionTarget(systemOne);
  // A refused decider is not a failing one: no breaker count, the incumbent decides, nothing is sent.
  if (modelEndpointRefusal(target)) return null;
  const outboundState = boundaryBody(state);
  if (outboundState === null) return null;
  const started = Date.now();
  try {
    const body = systemOne
      ? {
        model: systemOne.model,
        state: outboundState,
        questions: { [point.id]: { type: "choice", instructions: point.question, criteria: point.options } },
      }
      : {
        questions: [{
          id: point.id,
          question: point.question,
          options: point.options,
          state: outboundState,
          // The point's own window (points.ts maxLen); without it the sidecar reads the checkpoint's default.
          ...(point.maxLen !== undefined ? { max_len: point.maxLen } : {}),
        }],
      };
    const response = await judgedModelFetch(target, systemOne ? systemOne.url : endpoint("/v1/decide"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(systemOne?.apiKey ? { Authorization: `Bearer ${systemOne.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      recordFailure(Date.now(), `HTTP ${response.status}`);
      return null;
    }
    const answered = await response.json() as { answers?: Record<string, unknown> };
    const answer = readAnswer(answered.answers?.[point.id], point, Date.now() - started, modelOf(answered) || (systemOne?.model ?? ""));
    if (!answer) {
      recordFailure(Date.now(), "answer does not fit the options");
      return null;
    }
    recordSuccess();
    lastVersionByPoint.set(point.id, answer.model);
    return answer;
  } catch (err) {
    // The caller's own abort is not the sidecar's failure.
    if (!signal?.aborted) recordFailure(Date.now(), err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** laya-browser's next step for one page (`POST /v1/browser/step`, docker/laya/app/browser.py). */
export interface LayaBrowserStep {
  /** CLICK, TYPE_TEXT, SELECT, one of the page's controls (SCROLL_DOWN, SCROLL_UP, PRESS_ENTER, WAIT), DONE or BLOCKED. */
  operation: string;
  operationProbability: number;
  operationProbabilities: Record<string, number>;
  /** For CLICK, TYPE_TEXT and SELECT: the element, named by the observation's own action id and node. */
  target: {
    index: string;
    actionId: string;
    node: number | null;
    kind: string;
    label: string;
    role: string | null;
    value?: string;
    probability: number;
    alternatives: Array<{ index: string; actionId: string; node: number | null; label: string; probability: number }>;
  } | null;
  /** For a control: the control. */
  control: { actionId: string; kind: string; label: string; delta?: number; key?: string } | null;
  /** Round trip, as measured here. */
  ms: number;
  /** The laya-browser version that answered ("" when the sidecar did not say). */
  model: string;
}

function finiteProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 + 1e-9;
}

/** The step as the sidecar sent it, checked; null for anything that does not fit the contract. */
function readBrowserStep(raw: unknown, ms: number): LayaBrowserStep | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  const operation = body["operation"];
  const probabilities = body["operationProbabilities"];
  if (typeof operation !== "string" || !finiteProbability(body["operationProbability"])) return null;
  if (!probabilities || typeof probabilities !== "object") return null;
  const operationProbabilities: Record<string, number> = {};
  for (const [key, value] of Object.entries(probabilities as Record<string, unknown>)) {
    if (!finiteProbability(value)) return null;
    operationProbabilities[key] = value;
  }
  if (operationProbabilities[operation] === undefined) return null;
  const target = body["target"];
  const control = body["control"];
  if (target !== null && target !== undefined) {
    const t = target as Record<string, unknown>;
    if (typeof t["actionId"] !== "string" || !finiteProbability(t["probability"]) || typeof t["label"] !== "string") return null;
    if (t["node"] !== null && t["node"] !== undefined && typeof t["node"] !== "number") return null;
  }
  if (control !== null && control !== undefined && typeof (control as Record<string, unknown>)["actionId"] !== "string") return null;
  return {
    operation,
    operationProbability: body["operationProbability"] as number,
    operationProbabilities,
    target: target ? {
      ...(target as NonNullable<LayaBrowserStep["target"]>),
      node: typeof (target as Record<string, unknown>)["node"] === "number" ? (target as { node: number }).node : null,
      alternatives: Array.isArray((target as Record<string, unknown>)["alternatives"])
        ? (target as { alternatives: NonNullable<LayaBrowserStep["target"]>["alternatives"] }).alternatives
        : [],
    } : null,
    control: control ? (control as NonNullable<LayaBrowserStep["control"]>) : null,
    ms,
    model: modelOf(body),
  };
}

/**
 * Ask laya-browser for the next step on one observed page. `null` when no sidecar is configured,
 * the breaker is open, the request fails or times out (`decisions.browser.timeoutMs`), or the
 * answer does not fit the contract. Shares the breaker with `askLaya`: it is one sidecar.
 */
export async function askLayaBrowser(
  body: { goal: string; observation: Record<string, unknown>; history: unknown[]; excluded?: string[] },
  signal?: AbortSignal,
): Promise<LayaBrowserStep | null> {
  if (!layaConfigured()) return null;
  const now = Date.now();
  if (circuitOpenUntil > now) return null;
  const timeoutMs = getConfig().decisions.browser?.timeoutMs ?? 5_000;
  const target = decisionTarget(null);
  if (modelEndpointRefusal(target)) return null;
  const outbound = boundaryBody(body);
  if (outbound === null) return null;
  const started = Date.now();
  try {
    const response = await judgedModelFetch(target, endpoint("/v1/browser/step"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(outbound),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      recordFailure(Date.now(), `browser step HTTP ${response.status}`);
      return null;
    }
    const step = readBrowserStep(await response.json(), Date.now() - started);
    if (!step) {
      recordFailure(Date.now(), "browser step does not fit the contract");
      return null;
    }
    recordSuccess();
    return step;
  } catch (err) {
    if (!signal?.aborted) recordFailure(Date.now(), err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** The sidecar's own health report, bypassing the breaker; null when it cannot be reached. */
export async function layaHealth(timeoutMs = 3_000): Promise<Record<string, unknown> | null> {
  if (!layaConfigured()) return null;
  // A refused sidecar is not probed either (asked as an inquiry: nothing is attempted).
  if (!getConfig().decisions?.baseUrl?.trim() || modelEndpointRefusal(decisionTarget(null, true))) return null;
  try {
    const response = await fetch(endpoint("/health"), { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    if (!response.ok) return null;
    return await response.json() as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Test-only: close the breaker and forget the versions seen. */
export function resetLayaClientForTests(): void {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
  lastVersionByPoint.clear();
}
