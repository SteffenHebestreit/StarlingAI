/**
 * MemGraph schema bootstrap.
 *
 * Creates all label-property indexes (initGraphSchema) and the vector index for MemoryRecord nodes
 * (ensureGraphVectorIndex). Both are idempotent: existing indexes are silently skipped.
 *
 * Index syntax uses MemGraph's native form: CREATE INDEX ON :Label(property)
 * Vector index uses MemGraph's vector search: CREATE VECTOR INDEX ... WITH CONFIG {...}
 */

import { isGraphDbAvailable, runCypher, toPlainRecords } from "./neo4j.js";
import { computeQueryEmbedding } from "../providers/embeddings.js";
import { childLogger } from "../logger.js";

const log = childLogger("db:graph-schema");

// ── Label-property indexes ────────────────────────────────────────────────────

const LABEL_INDEXES: Array<{ name: string; cypher: string }> = [
  { name: "MemoryRecord.id",           cypher: "CREATE INDEX ON :MemoryRecord(id)" },
  { name: "MemoryRecord.scope",        cypher: "CREATE INDEX ON :MemoryRecord(scope)" },
  { name: "MemoryRecord.kind",         cypher: "CREATE INDEX ON :MemoryRecord(kind)" },
  { name: "MemoryRecord.domain",       cypher: "CREATE INDEX ON :MemoryRecord(domain)" },
  { name: "MemoryRecord.topic",        cypher: "CREATE INDEX ON :MemoryRecord(topic)" },
  { name: "MemoryRecord.validTo",      cypher: "CREATE INDEX ON :MemoryRecord(validTo)" },
  { name: "MemoryRecord.communityId",  cypher: "CREATE INDEX ON :MemoryRecord(communityId)" },
  { name: "Agent.name",                cypher: "CREATE INDEX ON :Agent(name)" },
  { name: "Session.id",                cypher: "CREATE INDEX ON :Session(id)" },
  { name: "Topic.name",                cypher: "CREATE INDEX ON :Topic(name)" },
  { name: "Entity.name",               cypher: "CREATE INDEX ON :Entity(name)" },
];

// Vector index for embedding-based similarity search via the MAGE vector_search module.
//
// The dimension MUST match the active embedding model or every write is rejected and
// SIMILAR_TO edges are never built — silently, because graphBuildSimilarityLinks
// swallows the failure at debug level. This previously defaulted to a hard-coded 1536
// while the deployed model (Qwen3-Embedding-0.6B) emits 1024, and GRAPH_EMBEDDING_DIM
// was set nowhere, so the index was inert in every default deployment.
//
// So: probe the live model the way db/vector-store.ts does, and self-heal a
// dimension mismatch by dropping and recreating. GRAPH_EMBEDDING_DIM stands in for a
// model that cannot be reached while there is no index yet; the model's own answer goes
// before it, because making an index removes the vectors of every other size.
//
// The probe answers only once the embedding provider is set up. It was part of initGraphSchema, which
// runs before the providers, so it found no model on any start and the index was never made
// (2026-12-23). It runs after them now, and again with each similarity job.
const VECTOR_INDEX_NAME = "memory_embedding";
const VECTOR_INDEX_CAPACITY = 10000;

/** The configured stand-in, if any. Returns null when unset or not a positive integer. */
function configuredEmbeddingDim(): number | null {
  const raw = process.env["GRAPH_EMBEDDING_DIM"];
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Dimension of the existing index, or null if there is none. Throws when that cannot be read. */
async function existingVectorIndexDim(): Promise<number | null> {
  const result = await runCypher("SHOW VECTOR INDEX INFO", {}, { autoCommit: true });
  if (!result) throw new Error("the graph gave no vector index info");
  for (const row of toPlainRecords(result)) {
    if (String(row["index_name"] ?? "") !== VECTOR_INDEX_NAME) continue;
    const dim = Number(row["dimension"]);
    if (!Number.isFinite(dim) || dim <= 0) throw new Error("the vector index names no dimension");
    return dim;
  }
  return null;
}

const _vectorWrites = new Set<Promise<unknown>>();
let _rebuilding: Promise<boolean> | null = null;

/**
 * Write a node's vector, never while the index is being made: a memory stored again with the vector
 * it had under an earlier model would put one of the wrong size back between the clearing and the
 * CREATE (reproduced in review). Once the index is there, MemGraph refuses such a vector by itself.
 */
export async function writeGraphVector<T>(write: () => Promise<T>): Promise<T> {
  while (_rebuilding) await _rebuilding.catch(() => undefined);
  const writing = write();
  _vectorWrites.add(writing);
  try {
    return await writing;
  } finally {
    _vectorWrites.delete(writing);
  }
}

/**
 * Take away the vectors of any other size, which an earlier embedding model left. They cannot be
 * compared with the new ones, and MemGraph (3.11) refuses the index while one is there. A refused
 * CREATE VECTOR INDEX must not happen: it leaves nodes whose vector cannot be read any more, and the
 * server crashed soon after. Deleted nodes count until they are collected, hence FREE MEMORY.
 * The links those vectors gave go with them.
 */
async function clearOtherSizedEmbeddings(dim: number): Promise<void> {
  const result = await runCypher(
    `MATCH (m:MemoryRecord) WHERE m.embedding IS NOT NULL AND size(m.embedding) <> $dim
     OPTIONAL MATCH (m)-[link:SIMILAR_TO]-()
     DELETE link
     WITH DISTINCT m
     REMOVE m.embedding
     RETURN count(m) AS cleared`,
    { dim }, { write: true },
  );
  const cleared = result ? Number(toPlainRecords(result)[0]?.["cleared"] ?? 0) : 0;
  if (cleared > 0) log.info({ cleared, dim }, "Removed graph embeddings of another size");
  await runCypher("FREE MEMORY", {}, { write: true, autoCommit: true });
}

let _ensuring: Promise<boolean> | null = null;

/**
 * Create the MemoryRecord vector index at the active embedding dimension, dropping
 * a dimension-mismatched one first. No-ops (with a warning) when the dimension
 * cannot be determined — an index at a guessed dimension is worse than none, because
 * it fails invisibly.
 *
 * Returns whether there is an index to search. Never throws: a failure means "no similarity
 * links", the same contract every other graph path honours. Calls that overlap share one run.
 */
export function ensureGraphVectorIndex(): Promise<boolean> {
  _ensuring ??= ensureVectorIndex()
    .catch((err: unknown) => {
      // What a refused CREATE leaves behind: every read of a vector fails until the server starts again.
      if (/vector index .* does not exist/i.test(err instanceof Error ? err.message : String(err))) {
        log.error({ err }, "The graph's vectors cannot be read — restart MemGraph to repair them; until then no similarity links are built");
      } else {
        log.warn({ err }, "Graph vector index could not be prepared — similarity links are not built");
      }
      return false;
    })
    .finally(() => { _ensuring = null; });
  return _ensuring;
}

async function ensureVectorIndex(): Promise<boolean> {
  if (!isGraphDbAvailable()) return false;
  const existing = await existingVectorIndexDim();
  const probe = await computeQueryEmbedding("graph vector index dimension probe");
  const configured = configuredEmbeddingDim();
  let dim = probe && probe.length > 0 ? probe.length : null;
  if (dim === null) {
    // One made earlier stays of use for the vectors it holds.
    if (existing !== null) return true;
    dim = configured;
  } else if (configured !== null && configured !== dim) {
    log.warn({ configured, modelDim: dim }, "GRAPH_EMBEDDING_DIM is not the embedding model's dimension — using the model's");
  }
  if (dim === null) {
    log.warn(
      "Embedding model unreachable and GRAPH_EMBEDDING_DIM unset — no vector index yet. " +
      "Graph similarity (SIMILAR_TO) waits for it; the similarity job tries again.",
    );
    return false;
  }

  if (existing === dim) {
    log.debug({ dim }, "Graph vector index already at the active embedding dimension");
    return true;
  }
  _rebuilding = makeVectorIndex(dim, existing).finally(() => { _rebuilding = null; });
  return _rebuilding;
}

/** Make the index at `dim` in place of the one at `existing`, if any, while no vector is written. */
async function makeVectorIndex(dim: number, existing: number | null): Promise<boolean> {
  await Promise.allSettled([..._vectorWrites]);
  if (existing !== null) {
    log.warn({ existingDim: existing, newDim: dim }, "Graph vector index dimension changed — recreating");
    try {
      await runCypher(`DROP VECTOR INDEX ${VECTOR_INDEX_NAME}`, {}, { write: true, autoCommit: true });
    } catch (err) {
      log.warn({ err }, "Could not drop the mismatched vector index — leaving it in place");
      return false;
    }
  }

  await clearOtherSizedEmbeddings(dim);
  try {
    await runCypher(
      `CREATE VECTOR INDEX ${VECTOR_INDEX_NAME}
       ON :MemoryRecord(embedding)
       WITH CONFIG {"dimension": ${dim}, "capacity": ${VECTOR_INDEX_CAPACITY}, "metric": "cos"}`,
      {}, { write: true, autoCommit: true },
    );
    log.info({ dim }, "Graph vector index ready");
    return true;
  } catch (err) {
    const msg = String((err as Error).message ?? "").toLowerCase();
    if (msg.includes("already exists") || msg.includes("index exists")) {
      log.debug({ dim }, "Vector index already exists — skipped");
      return true;
    }
    log.warn({ err }, "Vector index creation failed — similarity links will not be built");
    return false;
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

/**
 * Ensure all label-property indexes exist. Safe to call multiple times — duplicate
 * index errors are caught and logged at DEBUG level.
 */
export async function initGraphSchema(): Promise<void> {
  if (!isGraphDbAvailable()) {
    log.debug("MemGraph not available — skipping schema init");
    return;
  }

  let created = 0;
  let skipped = 0;

  for (const { name, cypher } of LABEL_INDEXES) {
    try {
      await runCypher(cypher, {}, { write: true, autoCommit: true });
      created++;
      log.debug({ name }, "Graph index created");
    } catch (err) {
      const msg = String((err as Error).message ?? "").toLowerCase();
      if (msg.includes("already exists") || msg.includes("index exists") || msg.includes("constraint")) {
        skipped++;
        log.debug({ name }, "Graph index already exists — skipped");
      } else {
        log.warn({ err, name }, "Graph index creation failed");
      }
    }
  }

  log.info({ created, skipped }, "MemGraph schema initialized");
}
