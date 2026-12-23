import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The graph's vector index was never made on any start (found 2026-12-23): its size is asked of the
 * embedding model, and the start asked before the embedding provider was set up. Making it is not
 * harmless either: MemGraph 3.11 refuses the index while a vector of another size is stored, and the
 * refused statement left nodes that could not be read and a server that crashed (seen on a scratch
 * instance). So what does not fit goes first, and without that no index is asked for.
 */
const { isGraphDbAvailable, runCypher, toPlainRecords, computeQueryEmbedding, createCronJob, graphBuildSimilarityLinks } = vi.hoisted(() => ({
  isGraphDbAvailable: vi.fn(() => true),
  runCypher: vi.fn(async (_cypher: string, _params?: Record<string, unknown>, _opts?: unknown): Promise<unknown> => ({ rows: [] })),
  toPlainRecords: vi.fn((result: { rows?: Record<string, unknown>[] }) => result.rows ?? []),
  computeQueryEmbedding: vi.fn(async (_text: string): Promise<Float32Array | null> => null),
  createCronJob: vi.fn(),
  graphBuildSimilarityLinks: vi.fn(async (_opts?: { all?: boolean }) => 0),
}));
vi.mock("../db/neo4j.js", () => ({ isGraphDbAvailable, runCypher, toPlainRecords }));
vi.mock("../providers/embeddings.js", () => ({ computeQueryEmbedding }));
vi.mock("../runtime/scheduler.js", () => ({ createCronJob }));
vi.mock("../memory/graph-service.js", () => ({
  graphBuildSimilarityLinks,
  graphUpdateCentrality: vi.fn(async () => 0),
  graphUpdateCommunities: vi.fn(async () => 0),
  graphDecayUnusedMemories: vi.fn(async () => 0),
}));

/** A MemGraph with the vector index of the given size, or none; `fail` names a statement it refuses. */
function memgraph(state: { indexDim: number | null; fail?: string }) {
  runCypher.mockImplementation(async (cypher: string) => {
    if (state.fail && cypher.includes(state.fail)) throw new Error("refused");
    if (cypher.includes("SHOW VECTOR INDEX INFO")) {
      return { rows: state.indexDim === null ? [] : [{ index_name: "memory_embedding", dimension: state.indexDim }] };
    }
    if (cypher.includes("DROP VECTOR INDEX")) state.indexDim = null;
    const made = /CREATE VECTOR INDEX[\s\S]*"dimension": (\d+)/.exec(cypher);
    if (made) state.indexDim = Number(made[1]);
    return { rows: [] };
  });
  return state;
}

/** What was sent that changes the vector index or the vectors, in order. */
const changes = () => runCypher.mock.calls.flatMap(([cypher, params, opts]) => {
  // Statements about indexes and storage are refused inside a transaction.
  const alone = (opts as { autoCommit?: boolean } | undefined)?.autoCommit === true ? "" : " in a transaction";
  if (cypher.includes("DROP VECTOR INDEX")) return [`drop${alone}`];
  if (cypher.includes("REMOVE m.embedding")) {
    return [cypher.includes("m.embedding IS NOT NULL AND size(m.embedding) <> $dim") ? `clear all but ${String(params?.["dim"])}` : "clear the wrong ones"];
  }
  if (cypher.includes("FREE MEMORY")) return [`collect${alone}`];
  if (cypher.includes("CREATE VECTOR INDEX")) return [`create${alone}`];
  if (cypher.includes("SET m.embedding")) return ["write"];
  return [];
});

const model = (dim: number | null) => computeQueryEmbedding.mockResolvedValue(dim === null ? null : new Float32Array(dim).fill(0.1));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  delete process.env["GRAPH_EMBEDDING_DIM"];
  isGraphDbAvailable.mockReturnValue(true);
  model(1024);
});

describe("the graph's vector index", () => {
  it("is not part of the schema made before the providers are set up", async () => {
    memgraph({ indexDim: null });
    const { initGraphSchema } = await import("../db/graph-schema.js");
    await initGraphSchema();
    expect(runCypher.mock.calls.some(([cypher]) => cypher.includes("CREATE INDEX ON :MemoryRecord(id)"))).toBe(true);
    expect(computeQueryEmbedding).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);
  });

  it("is asked for at boot once the providers are there", () => {
    const boot = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const providers = boot.indexOf("await initProviders();");
    const index = boot.indexOf("await ensureGraphVectorIndex();");
    expect(providers).toBeGreaterThan(0);
    expect(index).toBeGreaterThan(providers);
  });

  it("is made at the model's size, after the vectors that do not fit are gone", async () => {
    const graph = memgraph({ indexDim: null });
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(changes()).toEqual(["clear all but 1024", "collect", "create"]);
    expect(graph.indexDim).toBe(1024);

    // There already: nothing is touched.
    runCypher.mockClear();
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(changes()).toEqual([]);
  });

  it("is made anew when the embedding model has another size", async () => {
    const graph = memgraph({ indexDim: 1536 });
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(changes()).toEqual(["drop", "clear all but 1024", "collect", "create"]);
    expect(graph.indexDim).toBe(1024);
  });

  it.each(["REMOVE m.embedding", "FREE MEMORY"])("is not asked for when %s failed: a refused index breaks the server", async (fail) => {
    memgraph({ indexDim: null, fail });
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await ensureGraphVectorIndex()).toBe(false);
    expect(changes()).not.toContain("create");
  });

  it("waits for a model that does not answer, and keeps the one it has", async () => {
    model(null);
    const graph = memgraph({ indexDim: null });
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await ensureGraphVectorIndex()).toBe(false);
    expect(changes()).toEqual([]);

    model(1024);
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(graph.indexDim).toBe(1024);

    model(null);
    runCypher.mockClear();
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(changes()).toEqual([]);
  });

  it("takes the model's word over GRAPH_EMBEDDING_DIM, which would clear every vector", async () => {
    process.env["GRAPH_EMBEDDING_DIM"] = "1536";
    const graph = memgraph({ indexDim: 1024 });
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await ensureGraphVectorIndex()).toBe(true);
    model(null);
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(changes()).toEqual([]);

    // It stands in for a model that does not answer while there is no index.
    graph.indexDim = null;
    expect(await ensureGraphVectorIndex()).toBe(true);
    expect(graph.indexDim).toBe(1536);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["refuses to say", async () => { throw new Error("refused"); }],
    ["gives no answer", async () => null],
    ["names no size", async () => ({ rows: [{ index_name: "memory_embedding" }] })],
  ])("is left alone when the graph %s: taken for none, it would be made a second time", async (_case, info) => {
    memgraph({ indexDim: 1024 });
    const answer = runCypher.getMockImplementation()!;
    runCypher.mockImplementation(async (cypher, params, opts) => cypher.includes("SHOW VECTOR INDEX INFO") ? info() : answer(cypher, params, opts));
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await ensureGraphVectorIndex()).toBe(false);
    expect(changes()).toEqual([]);
  });

  it("is made while no vector is written: one under way is waited for, a new one waits", async () => {
    const graph = memgraph({ indexDim: 1536 });
    const answer = runCypher.getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    runCypher.mockImplementation(async (cypher, params, opts) => {
      if (cypher.includes("SET m.embedding = 'first'")) await held;
      return answer(cypher, params, opts);
    });
    const { ensureGraphVectorIndex, writeGraphVector } = await import("../db/graph-schema.js");
    const first = writeGraphVector(() => runCypher("SET m.embedding = 'first'"));
    const made = ensureGraphVectorIndex();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(changes()).toEqual(["write"]);

    const second = writeGraphVector(() => runCypher("SET m.embedding = 'second'"));
    release();
    await Promise.all([first, made, second]);
    expect(changes()).toEqual(["write", "drop", "clear all but 1024", "collect", "create", "write"]);
    expect(graph.indexDim).toBe(1024);
  });

  it("is made once by calls that overlap, and not without a graph", async () => {
    memgraph({ indexDim: null });
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    expect(await Promise.all([ensureGraphVectorIndex(), ensureGraphVectorIndex()])).toEqual([true, true]);
    expect(changes().filter((change) => change === "create")).toHaveLength(1);

    isGraphDbAvailable.mockReturnValue(false);
    runCypher.mockClear();
    expect(await ensureGraphVectorIndex()).toBe(false);
    expect(runCypher).not.toHaveBeenCalled();
  });
});

describe("the similarity job", () => {
  async function similarityJob(): Promise<() => Promise<void>> {
    const { startGraphJobs } = await import("../runtime/graph-jobs.js");
    startGraphJobs();
    const job = createCronJob.mock.calls.find((call) => call[1] === "graph-similarity");
    return job![3] as () => Promise<void>;
  }

  it("makes the index a boot without the model could not, and links only once it is there", async () => {
    model(null);
    const graph = memgraph({ indexDim: null });
    const run = await similarityJob();
    await run();
    expect(graphBuildSimilarityLinks).not.toHaveBeenCalled();

    model(1024);
    await run();
    expect(graph.indexDim).toBe(1024);
    expect(graphBuildSimilarityLinks.mock.calls).toEqual([[{ all: true }]]);

    // Only the first run takes the memories from before the index.
    await run();
    expect(graphBuildSimilarityLinks.mock.calls[1]).toEqual([{ all: false }]);
  });
});
