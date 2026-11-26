import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { modelEndpointRefusal, ModelEndpointRefusedError } from "../providers/endpoint-policy.js";

const log = childLogger("retrieval:reranker");

// ── Circuit breaker ────────────────────────────────────────────────────────────
// When the reranker sidecar is absent/unhealthy (the common case on a no-GPU
// install, where the `reranker` service only runs under the rag profile), every
// rerank call would otherwise eat the full timeout (default 15s) before falling
// back — stalling FIRST TOKEN on every document-RAG query. After a short run of
// failures we stop attempting for a cooldown; the first success closes it again.
const RERANKER_FAILURE_THRESHOLD = 3;
const RERANKER_COOLDOWN_MS = 60_000;
let _consecutiveFailures = 0;
let _circuitOpenUntil = 0;

/** The sidecar is up and answered, but refused THIS request (a 4xx other than 408/429). */
class RerankerRequestRejected extends Error {
  constructor(readonly status: number) {
    super(`reranker rejected the request with HTTP ${status}`);
  }
}

/** A non-2xx answer never reaches the caller as a result: a rejection for this query, or a failure for the breaker. */
function rejectOrFail(status: number): never {
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw new RerankerRequestRejected(status);
  throw new Error(`reranker responded ${status}`);
}

function recordRerankerSuccess(): void {
  _consecutiveFailures = 0;
  _circuitOpenUntil = 0;
}

function recordRerankerFailure(now: number): void {
  _consecutiveFailures += 1;
  if (_consecutiveFailures >= RERANKER_FAILURE_THRESHOLD && _circuitOpenUntil <= now) {
    _circuitOpenUntil = now + RERANKER_COOLDOWN_MS;
    log.warn({ failures: _consecutiveFailures, cooldownMs: RERANKER_COOLDOWN_MS },
      "Reranker circuit opened — skipping rerank (keeping base order) until cooldown elapses");
  }
}

/**
 * What actually happened to reranking during this process's lifetime.
 *
 * It exists because the admission floor is applied AFTER the rerank blend
 * (`combinedScore * 0.7 + rerankScore * 0.3` in agent-routing.ts). A run where the
 * reranker never answered therefore scores a DIFFERENT pipeline from one where it did —
 * same catalog, same query, different absolute numbers against a fixed gate. An eval or
 * canary that cannot tell the two apart will happily record one as the baseline for the
 * other, and its floor-crossing check then compares two different systems.
 *
 * Counters, not a boolean: "configured but answered zero times" and "not configured" are
 * different situations, and only the first is a problem worth stopping for.
 */
export interface RerankerRunStatus {
  /** `retrieval.reranker.enabled` as configured. */
  enabled: boolean;
  mode: string;
  /** Calls that reached the point of contacting the backend. */
  attempted: number;
  /** Calls that returned scores and therefore changed the routing numbers. */
  applied: number;
  /** Calls skipped because the circuit was open. */
  skippedCircuitOpen: number;
  /** Calls that reached the backend and came back empty or failed. */
  failed: number;
  lastError?: string;
  circuitOpen: boolean;
}

let _attempted = 0;
let _applied = 0;
let _skippedCircuitOpen = 0;
let _failed = 0;
let _lastError: string | undefined;

export function getRerankerRunStatus(): RerankerRunStatus {
  const reranker = getConfig().retrieval.reranker;
  return {
    enabled: reranker.enabled,
    mode: reranker.mode,
    attempted: _attempted,
    applied: _applied,
    skippedCircuitOpen: _skippedCircuitOpen,
    failed: _failed,
    ...(_lastError ? { lastError: _lastError } : {}),
    circuitOpen: Date.now() < _circuitOpenUntil,
  };
}

/** Test-only: reset the circuit-breaker state and the run counters. */
export function _resetRerankerCircuitForTests(): void {
  _consecutiveFailures = 0;
  _circuitOpenUntil = 0;
  _attempted = 0;
  _applied = 0;
  _skippedCircuitOpen = 0;
  _failed = 0;
  _lastError = undefined;
}

export interface RerankerCandidate {
  id: string;
  title: string;
  content: string;
}

/**
 * Rerank candidates by relevance to `query`, returning a map of candidate id →
 * score in [0, 1], or `null` when reranking is disabled/unavailable (callers
 * then keep their base ordering). Two backends:
 *
 *  - "tei": a cross-encoder rerank endpoint (HuggingFace text-embeddings-inference
 *    or Infinity) that serves bge-reranker-v2-m3 properly. `POST {baseUrl}/rerank`
 *    with `{query, texts}` → `[{index, score}]`. This is what engram uses too,
 *    so a single TEI sidecar backs both.
 *  - "llm": an OpenAI-compatible chat model scores candidates as JSON. Slower and
 *    coarser but needs no dedicated reranker model.
 *
 * Never throws — any failure degrades to `null`.
 */
export async function rerankCandidates(
  query: string,
  candidates: RerankerCandidate[],
): Promise<Map<string, number> | null> {
  const reranker = getConfig().retrieval.reranker;
  if (!reranker.enabled || candidates.length < 2) return null;

  // Circuit open → skip the (stalling) call and keep base order until cooldown.
  const now = Date.now();
  if (now < _circuitOpenUntil) {
    _skippedCircuitOpen += 1;
    return null;
  }
  // A model-endpoint policy that refuses the reranker host (providers/endpoint-policy.ts): nothing is sent and the
  // base order stays. Not a failure of the sidecar, so the circuit is left alone.
  const refusal = modelEndpointRefusal({ purpose: "rerank", model: reranker.model, baseUrl: reranker.baseUrl });
  if (refusal) {
    _failed += 1;
    _lastError = new ModelEndpointRefusedError(refusal).message;
    return null;
  }
  _attempted += 1;

  const limited = candidates.slice(0, reranker.topK);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), reranker.timeoutMs);

  try {
    const result = reranker.mode === "llm"
      ? await rerankViaLlm(query, limited, reranker, controller.signal)
      : await rerankViaTei(query, limited, reranker, controller.signal);
    recordRerankerSuccess();
    // A null result is a successful call that produced no usable scores — the base order
    // survives, so it did NOT change the routing numbers and must not be counted as applied.
    if (result === null) {
      _failed += 1;
      _lastError = "backend returned no usable scores";
    } else {
      _applied += 1;
    }
    return result;
  } catch (error) {
    if (error instanceof RerankerRequestRejected) {
      // Payload too large, unknown model name: this query keeps base order, but the sidecar is
      // healthy — counting it would open the circuit for every other query.
      log.warn({ status: error.status, mode: reranker.mode }, "Reranker rejected the request — keeping base routing order");
      _failed += 1;
      _lastError = `request rejected (status ${error.status})`;
      return null;
    }
    // Thrown = timeout (abort), network refusal or a 5xx — the stall/unreachable signal.
    recordRerankerFailure(Date.now());
    log.warn({ error, mode: reranker.mode }, "Reranker unavailable — keeping base routing order");
    _failed += 1;
    _lastError = error instanceof Error ? error.message : String(error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type RerankerConfig = ReturnType<typeof getConfig>["retrieval"]["reranker"];

/**
 * Cross-encoder rerank via the TEI / Infinity `/rerank` contract:
 *   request:  { query, texts: string[] }
 *   response: [{ index: number, score: number }, ...]  (TEI)
 *             or { results: [{ index, relevance_score }] }  (Infinity/Cohere-style)
 * Scores are model-dependent (logits for raw TEI), so they are min-max
 * normalized into [0, 1] for a stable contract with callers.
 */
async function rerankViaTei(
  query: string,
  candidates: RerankerCandidate[],
  reranker: RerankerConfig,
  signal: AbortSignal,
): Promise<Map<string, number> | null> {
  const texts = candidates.map((c) => `${c.title}\n${c.content}`.slice(0, 2000));
  // No redirect is followed: the body goes only to the judged host (providers/endpoint-policy.ts).
  const response = await fetch(`${reranker.baseUrl.replace(/\/$/, "")}/rerank`, {
    redirect: "manual",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(reranker.apiKey ? { Authorization: `Bearer ${reranker.apiKey}` } : {}),
    },
    body: JSON.stringify({ query, texts, model: reranker.model }),
    signal,
  });

  if (!response.ok) {
    // A non-2xx answer is the sidecar failing, not the sidecar declining to score. Returned as
    // null it reached the caller as a SUCCESS, the breaker never counted it, and a reranker
    // answering 500 on every request (the deployed TEI sidecar, at the time of writing) was
    // called on every document-RAG query — a full round trip ahead of the first token, each time.
    rejectOrFail(response.status);
  }

  const body = await response.json() as
    | Array<{ index?: number; score?: number; relevance_score?: number }>
    | { results?: Array<{ index?: number; score?: number; relevance_score?: number }> };
  const rows = Array.isArray(body) ? body : (body.results ?? []);
  if (rows.length === 0) return null;

  const raw: Array<{ id: string; score: number }> = [];
  for (const row of rows) {
    if (typeof row?.index !== "number") continue;
    const candidate = candidates[row.index];
    if (!candidate) continue;
    const score = typeof row.score === "number" ? row.score
      : typeof row.relevance_score === "number" ? row.relevance_score
      : undefined;
    if (typeof score !== "number" || !Number.isFinite(score)) continue;
    raw.push({ id: candidate.id, score });
  }
  if (raw.length === 0) return null;

  // Normalize to [0, 1] so callers get a consistent scale regardless of whether
  // the endpoint returned sigmoid probabilities or raw logits.
  const scores = raw.map((r) => r.score);
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  const span = max - min;
  const out = new Map<string, number>();
  for (const { id, score } of raw) {
    out.set(id, span > 1e-9 ? (score - min) / span : 1);
  }
  return out.size > 0 ? out : null;
}

/** LLM-as-reranker via OpenAI-compatible chat completions with JSON output. */
async function rerankViaLlm(
  query: string,
  candidates: RerankerCandidate[],
  reranker: RerankerConfig,
  signal: AbortSignal,
): Promise<Map<string, number> | null> {
  const payload = {
    query,
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      title: candidate.title,
      content: candidate.content.slice(0, 2000),
    })),
  };

  const response = await fetch(`${reranker.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    redirect: "manual",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${reranker.apiKey}`,
    },
    body: JSON.stringify({
      model: reranker.model,
      temperature: 0,
      max_tokens: 800,
      messages: [
        {
          role: "system",
          content:
            "You are a retrieval reranker. Rank candidates by relevance to the query. Return JSON only with the shape {\"results\":[{\"id\":string,\"score\":number}]}. Scores must be between 0 and 1 and results must be sorted descending.",
        },
        {
          role: "user",
          content: JSON.stringify(payload),
        },
      ],
      response_format: { type: "json_object" },
    }),
    signal,
  });

  if (!response.ok) {
    // Same rule as the TEI backend: a non-2xx answer must reach the breaker.
    rejectOrFail(response.status);
  }

  const body = await response.json() as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };

  const rawContent = body.choices?.[0]?.message?.content?.trim();
  if (!rawContent) return null;

  const parsed = JSON.parse(rawContent) as { results?: Array<{ id?: string; score?: number }> };
  const scores = new Map<string, number>();
  for (const item of parsed.results ?? []) {
    if (!item?.id || typeof item.score !== "number") continue;
    scores.set(item.id, Math.max(0, Math.min(1, item.score)));
  }

  return scores.size > 0 ? scores : null;
}
