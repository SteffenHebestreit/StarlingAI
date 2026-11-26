/**
 * engram client — graph-RAG over attached/uploaded documents.
 *
 * Thin HTTP wrapper over the engram service (https://github.com/SteffenHebestreit/engram).
 * engram chunks each document, extracts summary/keywords via an LLM, builds
 * multi-channel embeddings, and links chunks in a Neo4j graph; `/search` runs a
 * HyDE → multi-channel retrieval → fusion → graph-expansion → cross-encoder
 * rerank pipeline.
 *
 * IMPORTANT — scoping: engram `/search` is GLOBAL within an instance (no source
 * filter). We scope by ingesting each document under a `source` token
 * (`session:<id>` / `user:<id>` / `workspace:<name>`) and post-filtering search
 * results to the documents whose sources intersect the active scope (see
 * document-rag.ts). Documents are reference-counted by source, so the same file
 * ingested in two sessions shares chunks and is only removed when its last
 * source reference is dropped.
 *
 * Every call degrades gracefully: failures return null/false and are logged, so
 * RAG being down never fails a turn.
 *
 * engram embeds, summarizes and reranks with models of its own, so what it gets
 * is what a model gets. A search query passes the extensions' outbound
 * LLM-boundary transformers first, as a chat message does (a fork's
 * pseudonymization); a document is ingested as given, so an extension that
 * pseudonymizes keeps raw documents away from engramIngest. Where model-endpoint
 * policies apply, those models are judged too: a document or a query goes to
 * engram only while every model endpoint it reports is allowed (see
 * engramModelEndpointRefusal).
 */
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import {
  assertModelEndpointAllowed,
  hasModelEndpointPolicies,
  modelEndpointRefusal,
  type ModelEndpointPurpose,
  type ModelEndpointRefusal,
} from "../providers/endpoint-policy.js";
import { transformOutboundText } from "../providers/llm-boundary.js";

const log = childLogger("retrieval:engram");

export interface EngramIngestResult {
  documentId: string;
  chunkCount: number;
  keywords: string[];
}

export interface EngramSearchResult {
  chunkId: string;
  documentId: string;
  text: string;
  summary: string;
  keywords: string[];
  origin: string;
  graphDistance: number;
  graphProximity: number;
  retrievalScore: number;
  medianScore: number;
  fusedScore: number;
  rerankScore: number;
}

export interface EngramDocumentInfo {
  id: string;
  title?: string;
  sources: string[];
  createdAt?: string;
  chunkCount: number;
  /** Marked outdated via POST /documents/:id/invalidate: still LISTED (so existence
   *  inventories stay honest) but its CONTENT is excluded from all retrieval. engram's
   *  list endpoint does not expose this — it's joined in from the local registry stamp. */
  invalidated?: boolean;
}

/** True when document RAG is enabled and an engram base URL is configured. */
export function engramConfigured(): boolean {
  const cfg = getConfig().retrieval.documentRag;
  return cfg.enabled && typeof cfg.engramBaseUrl === "string" && cfg.engramBaseUrl.trim().length > 0;
}

function engramHeaders(): Record<string, string> {
  const cfg = getConfig().retrieval.documentRag;
  return {
    "Content-Type": "application/json",
    ...(cfg.engramApiKey ? { Authorization: `Bearer ${cfg.engramApiKey}` } : {}),
  };
}

function engramUrl(path: string): string {
  const base = getConfig().retrieval.documentRag.engramBaseUrl.replace(/\/$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

// ── Circuit breaker ──────────────────────────────────────────────────────────
// After a NETWORK-level failure (engram unreachable or a request that aborts on
// timeout), skip engram calls for a cooldown instead of re-probing — and
// re-timing-out — on every turn. This matters when documentRag is enabled but
// the engram service isn't deployed (the `rag` compose profile is off by
// default): without this, each turn pays the full searchTimeoutMs abort in the
// documentRag phase. Reachability (ANY HTTP response, even an error status)
// clears the breaker; the explicit /health probe bypasses it so recovery is
// detected promptly. A failure is remembered by timestamp only, so the breaker
// self-heals after the cooldown.
const ENGRAM_BREAKER_COOLDOWN_MS = 60_000;
let _engramFailureAt: number | null = null;

function engramInCooldown(): boolean {
  return _engramFailureAt !== null && (Date.now() - _engramFailureAt) < ENGRAM_BREAKER_COOLDOWN_MS;
}

/** Test hook: clear the circuit-breaker state. */
export function _resetEngramBreakerForTests(): void {
  _engramFailureAt = null;
}

async function engramFetch(
  path: string,
  init: RequestInit,
  timeoutMs: number,
  opts?: { bypassBreaker?: boolean },
): Promise<Response> {
  if (!opts?.bypassBreaker && engramInCooldown()) {
    throw new Error(`engram circuit open — skipping ${path} (last failure ${Math.round((Date.now() - _engramFailureAt!) / 1000)}s ago; retries after ${ENGRAM_BREAKER_COOLDOWN_MS / 1000}s)`);
  }
  // Staff queries and documents go to engram, which embeds and summarizes them with its own models: it gets them
  // only where the model-endpoint policies allow its endpoint (providers/endpoint-policy.ts, purpose "retrieval").
  // The health probe asks as an inquiry. A refusal throws before the breaker is touched: engram is not down.
  assertModelEndpointAllowed({
    purpose: "retrieval",
    baseUrl: getConfig().retrieval.documentRag.engramBaseUrl,
    ...(path === "/health" ? { inquiry: true } : {}),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // No redirect is followed: the body goes only to the judged host (a 3xx reads as a failed request).
    const res = await fetch(engramUrl(path), { ...init, redirect: "manual", headers: { ...engramHeaders(), ...(init.headers ?? {}) }, signal: controller.signal });
    _engramFailureAt = null; // reachable (any response) → close the breaker
    return res;
  } catch (err) {
    _engramFailureAt = Date.now(); // network error / abort-timeout → open the breaker
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ── engram's own model endpoints ─────────────────────────────────────────────
// engram calls model servers of its own (embeddings, the per-chunk metadata LLM, the reranker), configured in its
// environment, not in this config: judging engram's address says nothing about where the text goes next. engram
// reports them in GET /health (`model_endpoints`, engram > 0.9.0, with `plugins`: how many plugins loaded, which may
// call endpoints it cannot name). Where model-endpoint policies apply, a document or a query is sent only while
// every reported endpoint is allowed; an engram that reports none, or runs a plugin, gets nothing (fails closed).
// The report is read again after a minute (engram reads its environment once, at start); the verdict on every call.
// Listing, invalidating and deleting send no content and stay open (an erasure must work).
const ENGRAM_ENDPOINTS_TTL_MS = 60_000;
const ENGRAM_POLICY_SOURCE = "retrieval:engram";

interface EngramModelEndpoint {
  role: string;
  baseUrl: string;
  model?: string;
}

type EngramEndpointReport = { endpoints: EngramModelEndpoint[] } | { problem: string };

let _endpointReport: { at: number; report: EngramEndpointReport } | null = null;
let _unjudgeableLoggedAt = 0;

/** Test hook: forget engram's endpoint report. */
export function _resetEngramEndpointReportForTests(): void {
  _endpointReport = null;
  _unjudgeableLoggedAt = 0;
}

/** What each reported role is, for the policies. A role this client does not know is judged as "other". */
const ROLE_PURPOSE: Readonly<Record<string, ModelEndpointPurpose>> = {
  embedding: "embedding",
  sparse_embedding: "embedding",
  llm: "chat",
  extraction_llm: "chat",
  reranker: "rerank",
  colbert: "rerank",
};

const NO_ENDPOINT_REPORT =
  "engram does not report the model endpoints it sends text to (GET /health model_endpoints, engram after 0.9.0), " +
  "so they cannot be judged";

function parseEndpointReport(body: unknown): EngramEndpointReport {
  const report = (body ?? {}) as { model_endpoints?: unknown; plugins?: unknown };
  if (!Array.isArray(report.model_endpoints)) return { problem: NO_ENDPOINT_REPORT };
  if (typeof report.plugins !== "number" || !Number.isFinite(report.plugins)) {
    return { problem: "engram does not say whether it runs plugins (GET /health plugins), which may call endpoints it cannot name" };
  }
  if (report.plugins > 0) {
    return { problem: `engram runs ${report.plugins} plugin${report.plugins === 1 ? "" : "s"}, which may call model endpoints it cannot name` };
  }
  const endpoints: EngramModelEndpoint[] = [];
  for (const row of report.model_endpoints as Array<Record<string, unknown> | null>) {
    const baseUrl = row?.["base_url"];
    if (typeof baseUrl !== "string" || !baseUrl.trim()) return { problem: "engram reported a model endpoint without a base URL" };
    const model = row?.["model"];
    endpoints.push({ role: String(row?.["role"] ?? "unknown"), baseUrl, ...(typeof model === "string" && model ? { model } : {}) });
  }
  return { endpoints };
}

async function engramEndpointReport(): Promise<EngramEndpointReport> {
  if (_endpointReport && Date.now() - _endpointReport.at < ENGRAM_ENDPOINTS_TTL_MS) return _endpointReport.report;
  let res: Response;
  try {
    res = await engramFetch("/health", { method: "GET" }, 5000);
  } catch (err) {
    // Not kept: the next call asks again (the circuit breaker spaces the attempts while engram is down).
    return { problem: `engram's GET /health failed (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!res.ok) return { problem: `engram's GET /health answered HTTP ${res.status}` };
  const report = parseEndpointReport(await res.json().catch(() => null));
  _endpointReport = { at: Date.now(), report };
  return report;
}

/**
 * The refusal to send a document or a query to engram, or null. Null without asking engram when no model-endpoint
 * policy is registered (the upstream default). Otherwise every model endpoint engram reports is judged as the
 * purpose its role names (an attempt: a refusal is logged and audited by the policy), and an engram whose endpoints
 * cannot be judged is refused here.
 */
export async function engramModelEndpointRefusal(): Promise<ModelEndpointRefusal | null> {
  if (!hasModelEndpointPolicies()) return null;
  const report = await engramEndpointReport();
  if ("problem" in report) {
    const refusal = {
      source: ENGRAM_POLICY_SOURCE,
      reason: `${report.problem}; while model-endpoint policies apply, nothing is sent to it`,
      target: { purpose: "retrieval" as const, baseUrl: getConfig().retrieval.documentRag.engramBaseUrl },
    };
    if (Date.now() - _unjudgeableLoggedAt >= ENGRAM_ENDPOINTS_TTL_MS) {
      _unjudgeableLoggedAt = Date.now();
      log.warn({ reason: refusal.reason }, "engram's model endpoints cannot be judged — no document or query is sent to it");
    }
    return refusal;
  }
  for (const endpoint of report.endpoints) {
    const refusal = modelEndpointRefusal({
      purpose: ROLE_PURPOSE[endpoint.role] ?? "other",
      baseUrl: endpoint.baseUrl,
      ...(endpoint.model ? { model: endpoint.model } : {}),
    });
    if (refusal) return refusal;
  }
  return null;
}

/** Liveness check (GET /health). Bypasses the circuit breaker so it always
 *  performs a real probe and can close the breaker the moment engram recovers. */
export async function engramHealth(): Promise<boolean> {
  if (!engramConfigured()) return false;
  try {
    const res = await engramFetch("/health", { method: "GET" }, 5000, { bypassBreaker: true });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Ingest a document (POST /documents). `source` is the scope token; re-ingesting
 * with the same `documentId` replaces the prior version. Returns null on failure.
 */
export async function engramIngest(input: {
  text: string;
  source: string;
  title?: string;
  documentId?: string;
}): Promise<EngramIngestResult | null> {
  if (!engramConfigured()) return null;
  const text = input.text.trim();
  if (!text || !input.source.trim()) return null;
  const cfg = getConfig().retrieval.documentRag;
  try {
    // engram embeds the document and has its metadata LLM read every chunk: only while those endpoints are allowed.
    const refusal = await engramModelEndpointRefusal();
    if (refusal) {
      log.warn({ source: input.source, refusedBy: refusal.source }, "engram ingest refused — its model endpoints are not allowed");
      return null;
    }
    const res = await engramFetch(
      "/documents",
      {
        method: "POST",
        body: JSON.stringify({
          text,
          source: input.source,
          ...(input.title ? { title: input.title } : {}),
          ...(input.documentId ? { document_id: input.documentId } : {}),
        }),
      },
      cfg.ingestTimeoutMs,
    );
    if (!res.ok) {
      log.warn({ status: res.status, source: input.source }, "engram ingest failed");
      return null;
    }
    const body = await res.json() as { document_id?: string; chunk_count?: number; keywords?: string[] };
    if (!body.document_id) return null;
    invalidateEngramDocListCache(); // a new document changed scope membership
    return {
      documentId: body.document_id,
      chunkCount: typeof body.chunk_count === "number" ? body.chunk_count : 0,
      keywords: Array.isArray(body.keywords) ? body.keywords : [],
    };
  } catch (err) {
    log.warn({ err, source: input.source }, "engram ingest error");
    return null;
  }
}

/** Response-level retrieval-confidence signals (engram ≥ v0.6.0; null on older servers
 *  or when engram itself reports null — e.g. score_gap needs ≥ 3 results). */
export interface EngramSearchMeta {
  topRerankScore: number | null;
  scoreGap: number | null;
}

export interface EngramSearchOutcome {
  results: EngramSearchResult[];
  meta: EngramSearchMeta;
}

/**
 * Search (POST /search). Returns the pipeline-ranked results plus the
 * response-level confidence meta, or null on failure. `finalTopK` maps to
 * engram's per-request `final_top_k` tuning; pass a generous value when a
 * scope post-filter will trim the results afterwards.
 */
export async function engramSearchDetailed(input: {
  query: string;
  finalTopK?: number;
  tuning?: Record<string, unknown>;
  /** Server-side source scope-set filter (engram v0.9.0+). Engram releases without the
   *  feature ignore the unknown field — safe to send speculatively. */
  sources?: string[];
}): Promise<EngramSearchOutcome | null> {
  if (!engramConfigured()) return null;
  const rawQuery = input.query.trim();
  if (!rawQuery) return null;
  const cfg = getConfig().retrieval.documentRag;
  const tuning: Record<string, unknown> = { ...(input.tuning ?? {}) };
  if (typeof input.finalTopK === "number") tuning["final_top_k"] = input.finalTopK;
  try {
    // The query reaches engram's embedding model and reranker: through the outbound LLM boundary first (module
    // comment). A transformer that throws fails the search closed, before anything is sent (caught below).
    const query = transformOutboundText(rawQuery);
    // ...and to those endpoints only while they are allowed.
    const refusal = await engramModelEndpointRefusal();
    if (refusal) {
      log.warn({ refusedBy: refusal.source }, "engram search refused — its model endpoints are not allowed");
      return null;
    }
    const res = await engramFetch(
      "/search",
      {
        method: "POST",
        body: JSON.stringify({
          query,
          ...(input.sources && input.sources.length > 0 ? { sources: input.sources } : {}),
          ...(Object.keys(tuning).length > 0 ? { tuning } : {}),
        }),
      },
      cfg.searchTimeoutMs,
    );
    if (!res.ok) {
      log.warn({ status: res.status }, "engram search failed");
      return null;
    }
    const body = await res.json() as {
      results?: Array<Record<string, unknown>>;
      top_rerank_score?: unknown;
      score_gap?: unknown;
    };
    const results = Array.isArray(body.results) ? body.results : [];
    const mapped = results.map((r): EngramSearchResult => ({
      chunkId: String(r["chunk_id"] ?? ""),
      documentId: String(r["document_id"] ?? ""),
      text: String(r["text"] ?? ""),
      summary: String(r["summary"] ?? ""),
      keywords: Array.isArray(r["keywords"]) ? (r["keywords"] as string[]) : [],
      origin: String(r["origin"] ?? ""),
      graphDistance: Number(r["graph_distance"] ?? 0),
      graphProximity: Number(r["graph_proximity"] ?? 0),
      retrievalScore: Number(r["retrieval_score"] ?? 0),
      medianScore: Number(r["median_score"] ?? 0),
      fusedScore: Number(r["fused_score"] ?? 0),
      rerankScore: Number(r["rerank_score"] ?? 0),
    }));
    return {
      results: mapped,
      meta: {
        topRerankScore: typeof body.top_rerank_score === "number" ? body.top_rerank_score : null,
        scoreGap: typeof body.score_gap === "number" ? body.score_gap : null,
      },
    };
  } catch (err) {
    log.warn({ err }, "engram search error");
    return null;
  }
}

/** List all ingested documents with their source references (GET /documents). */
// retrieveDocumentContext fetches the full /documents list every RAG-augmented turn
// just to build the in-scope id set. Cache it for a SHORT TTL: long enough to drop
// the repeated serial round-trip within a turn/burst, short enough that cross-process
// ingest/forget (via federation) can't leave a stale scope-membership view for long.
// The TTL is the correctness floor; local mutations also bust it explicitly.
const ENGRAM_DOC_LIST_TTL_MS = 3_000;
let _docListCache: { storedAt: number; docs: EngramDocumentInfo[] } | null = null;

/** Drop the cached document list (call after a local ingest/forget). */
export function invalidateEngramDocListCache(): void { _docListCache = null; }

export async function engramListDocuments(): Promise<EngramDocumentInfo[] | null> {
  if (!engramConfigured()) return null;
  if (_docListCache && Date.now() - _docListCache.storedAt <= ENGRAM_DOC_LIST_TTL_MS) {
    return _docListCache.docs;
  }
  try {
    const res = await engramFetch("/documents", { method: "GET" }, 10000);
    if (!res.ok) return null;
    const body = await res.json() as Array<Record<string, unknown>>;
    if (!Array.isArray(body)) return null;
    const docs = body.map((d): EngramDocumentInfo => ({
      id: String(d["id"] ?? ""),
      title: typeof d["title"] === "string" ? d["title"] : undefined,
      sources: Array.isArray(d["sources"]) ? (d["sources"] as string[]) : [],
      createdAt: typeof d["created_at"] === "string" ? d["created_at"] : undefined,
      chunkCount: Number(d["chunk_count"] ?? 0),
    }));
    _docListCache = { storedAt: Date.now(), docs };
    return docs;
  } catch (err) {
    log.warn({ err }, "engram list documents error");
    return null;
  }
}

/**
 * Mark a document superseded (POST /documents/{id}/invalidate, engram ≥ v0.6.0).
 * Non-destructive: chunks stay stored but default-valid searches stop surfacing
 * them; re-ingesting the same content reinstates the document. Returns false on
 * failure or pre-v0.6.0 servers (404), so callers degrade gracefully.
 */
export async function engramInvalidateDocument(documentId: string): Promise<boolean> {
  if (!engramConfigured() || !documentId) return false;
  try {
    const res = await engramFetch(`/documents/${encodeURIComponent(documentId)}/invalidate`, { method: "POST" }, 15000);
    if (res.ok) invalidateEngramDocListCache(); // retrieval-effective state changed
    else log.warn({ status: res.status, documentId }, "engram invalidate failed");
    return res.ok;
  } catch (err) {
    log.warn({ err, documentId }, "engram invalidate error");
    return false;
  }
}

/**
 * Delete a document (DELETE /documents/{id}). With `source`, only drops that
 * source reference (the document survives if other sources still hold it);
 * without it, hard-removes the document and all chunks.
 */
export async function engramDeleteDocument(documentId: string, source?: string): Promise<boolean> {
  if (!engramConfigured() || !documentId) return false;
  const path = source ? `/documents/${encodeURIComponent(documentId)}?source=${encodeURIComponent(source)}` : `/documents/${encodeURIComponent(documentId)}`;
  try {
    const res = await engramFetch(path, { method: "DELETE" }, 15000);
    if (res.ok) invalidateEngramDocListCache(); // scope membership changed
    return res.ok;
  } catch (err) {
    log.warn({ err, documentId }, "engram delete error");
    return false;
  }
}
