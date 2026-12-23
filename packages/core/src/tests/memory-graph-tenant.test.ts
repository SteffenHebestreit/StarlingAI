import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryRecord } from "../memory/service.js";
import { testAccount, testAccountId } from "./support/test-account.js";

import { PRODUCT } from "../product/index.js";

/**
 * WORKSPACE MEMORY STAYS WITH ITS ACCOUNT IN THE GRAPH (found 2026-10-07).
 *
 * Under multi-user auth a workspace-scope record is stored in its writer's own root,
 * <workspace>/users/<segment>/, but its graph node carried no tenant, and the "Critical Memory"
 * block every turn injects returned every account's workspace decisions and preferences.
 *
 * The block's read had a rule of its own, in which a null user tenant matched every node: under
 * multi-user auth a request with no user got every account's user-scope decisions and preferences
 * (found in review, 2026-10-08). It now applies the reader rule of the graph inspector and graph_query.
 *
 * A user-scope node's tenant was the raw username, so an account deleted and created again under
 * the same name read and wrote the old account's user memory, and so did a channel sender whose id
 * was the name. It is the account's id now, the key of every other per-account store.
 */
const { isGraphDbAvailable, runCypher, toPlainRecords } = vi.hoisted(() => ({
  isGraphDbAvailable: vi.fn(() => true),
  runCypher: vi.fn(async (_query: string, _params?: Record<string, unknown>) => ({}) as unknown),
  toPlainRecords: vi.fn(() => [] as Record<string, unknown>[]),
}));
vi.mock("../db/neo4j.js", () => ({ isGraphDbAvailable, runCypher, toPlainRecords }));

function record(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "mem-1", scope: "workspace", kind: "preference", ownerType: "workspace", ownerId: "workspace",
    subject: "Tee", content: "Bevorzugt Polarstern-Rooibos.", tags: [], source: "test",
    createdAt: "2026-10-07T00:00:00Z", updatedAt: "2026-10-07T00:00:00Z", ...overrides,
  };
}

// One config file for the whole file: the loader fixes its path at first import, so the tests
// rewrite the file and reload it rather than re-importing every module.
const tempDir = mkdtempSync(join(tmpdir(), "starlingai-graph-tenant-"));
const configPath = join(tempDir, "starlingai.json");
process.env["SAI_CONFIG_PATH"] = configPath;

describe("workspace-scope graph nodes are partitioned by account", () => {
  async function load(authEnabled: boolean) {
    writeFileSync(configPath, JSON.stringify({
      auth: authEnabled
        ? { enabled: true, users: [testAccount("alice").record, testAccount("bob").record] }
        : { enabled: false },
    }), "utf8");
    // Sequential: these modules import each other, and parallel first imports can deadlock.
    const loader = await import("../config/loader.js");
    const context = await import("../runtime/request-context.js");
    const scope = await import("../runtime/user-scope.js");
    const graph = await import("../memory/graph-service.js");
    loader.resetConfigForTests();
    loader.loadConfig();
    return { graph, context, scope };
  }

  const mergeParams = () => runCypher.mock.calls
    .filter(([query]) => String(query).includes("MERGE (m:MemoryRecord"))
    .map(([, params]) => params as Record<string, unknown>);

  beforeEach(() => {
    isGraphDbAvailable.mockReturnValue(true);
    runCypher.mockReset().mockResolvedValue({});
    toPlainRecords.mockReset().mockReturnValue([]);
  });

  afterAll(async () => {
    (await import("../config/loader.js")).resetConfigForTests();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("tags a workspace node with the account whose root stores it, or as shared", async () => {
    const { graph, scope } = await load(true);
    const alice = scope.safeUserSegment("alice");
    await graph.upsertMemoryToGraph(record(), undefined, undefined, null, join("/workspace", "users", alice, PRODUCT.stateDirName, "memory"));
    await graph.upsertMemoryToGraph(record({ id: "mem-2" }), undefined, undefined, null, "C:\\workspace\\.starlingai\\memory");
    expect(mergeParams().map((p) => p["tenant"])).toEqual([alice, graph.SHARED_WORKSPACE_TENANT]);
  });

  it("injects only the reader's own and the shared workspace preferences", async () => {
    const { graph, context } = await load(true);
    toPlainRecords.mockReturnValue([{ id: "mem-1", kind: "preference", content: "Bevorzugt Polarstern-Rooibos." }]);
    await context.runWithRequestContext({ identity: { userId: "alice", account: testAccountId("alice") } }, () => graph.graphL0Layer());
    await context.runWithRequestContext({ identity: { userId: "bob", account: testAccountId("bob") } }, () => graph.graphL0Layer());

    const reads = runCypher.mock.calls.filter(([query]) => String(query).includes("['decision', 'preference']"));
    // One query per reader: a cached block is never served across accounts.
    expect(reads).toHaveLength(2);
    const [aliceRead, bobRead] = reads.map(([query, params]) => ({ query: String(query), params: params as Record<string, unknown> }));
    expect(aliceRead!.params["readerWorkspaceTenant"]).toBe(testAccountId("alice"));
    expect(bobRead!.params["readerWorkspaceTenant"]).toBe(testAccountId("bob"));
    expect(aliceRead!.params["sharedWorkspaceTenant"]).toBe(graph.SHARED_WORKSPACE_TENANT);
    expect(aliceRead!.params["readerUserTenant"]).toBe(testAccountId("alice"));
    // The workspace branch of the filter is gated on the tenant, not open to every node: the reader
    // rule the graph inspector and graph_query apply.
    expect(aliceRead!.query).toContain(graph.graphMemoryReadablePredicate("m"));
    expect(aliceRead!.query.replace(/\s+/g, " ")).toContain(
      "m.scope = 'workspace' AND m.tenant IN [$readerWorkspaceTenant, $sharedWorkspaceTenant]",
    );
  });

  it("keys a user-scope node by the account id, so a name created again reads none of it", async () => {
    const { graph, context, scope } = await load(true);
    const first = { userId: "alice", account: testAccountId("alice") };
    const second = { userId: "alice", account: `alice-${"9".repeat(16)}` };
    await context.runWithRequestContext({ identity: first }, () => graph.upsertMemoryToGraph(record({ id: "mem-u", scope: "user" })));
    expect(mergeParams().map((p) => p["tenant"])).toEqual([first.account]);
    expect(mergeParams()[0]!["tenant"]).not.toBe("alice");

    const readerOf = (identity: { userId: string; account: string }) =>
      context.runWithRequestContext({ identity }, () => graph.graphMemoryReader())!;
    expect(readerOf(first).readerUserTenant).toBe(first.account);
    expect(readerOf(second).readerUserTenant).toBe(second.account);
    const node = { scope: "user", tenant: first.account };
    expect(graph.isGraphMemoryReadable(["MemoryRecord"], node, readerOf(first))).toBe(true);
    expect(graph.isGraphMemoryReadable(["MemoryRecord"], node, readerOf(second))).toBe(false);
    // A principal's user memory is keyed by its own segment.
    expect(context.runWithRequestContext({ identity: { userId: "555", principal: "channel" } }, () => graph.graphMemoryReader())!.readerUserTenant)
      .toBe(scope.safeUserSegment("555"));
  });

  // A request with no user under multi-user auth (an A2A, MCP or federation run, and the sub-agent
  // runs started from one) read every account's user-scope decisions and preferences: a null user
  // tenant matched every node (found in review, 2026-10-08).
  it("reads no account's user memory for a request with no user", async () => {
    const { graph } = await load(true);
    await graph.graphL0Layer("mission_coordinator");

    const read = runCypher.mock.calls.find(([query]) => String(query).includes("['decision', 'preference']"));
    const query = String(read![0]).replace(/\s+/g, " ");
    const params = read![1] as Record<string, unknown>;
    // No tenant test is open to every node, and a user node is read by equality alone, which a null
    // tenant never satisfies.
    expect(query).not.toMatch(/IS NULL OR m\.tenant/);
    expect(query).toContain("m.scope = 'user' AND m.tenant = $readerUserTenant");
    expect(params["readerUserTenant"]).toBeNull();
    expect(params["readerWorkspaceTenant"]).toBe(graph.SHARED_WORKSPACE_TENANT);
    // The rule graph_query and the inspector apply: no user node is readable without a user.
    const reader = graph.graphMemoryReader()!;
    expect(reader.readerUserTenant).toBeNull();
    expect(graph.isGraphMemoryReadable(["MemoryRecord"], { scope: "user", tenant: "alice" }, reader)).toBe(false);
  });

  // The vector search finds the nearest nodes of every account; on a scratch MemGraph the similarity
  // job linked one account's memory to another's (2026-12-23).
  it("links similar memories of one tenant only", async () => {
    const { graph } = await load(true);
    await graph.graphBuildSimilarityLinks();
    const link = runCypher.mock.calls.map(([query]) => String(query).replace(/\s+/g, " ")).find((query) => query.includes("SIMILAR_TO"))!;
    const condition = link.slice(link.indexOf("WHERE candidate.id"), link.indexOf("MERGE"));
    expect(condition).toContain("AND coalesce(candidate.tenant, '') = coalesce(m.tenant, '')");
  });

  it("takes a memory's similarity links away with the vector they came from", async () => {
    const { graph } = await load(true);
    await graph.upsertMemoryToGraph(record(), undefined, undefined, [0.1, 0.2]);
    const write = runCypher.mock.calls.map(([query]) => String(query).replace(/\s+/g, " ")).find((query) => query.includes("SET m.embedding"))!;
    expect(write).toContain("OPTIONAL MATCH (m)-[link:SIMILAR_TO]-() DELETE link");
  });

  // A vector of the earlier model's size, stored between the clearing and the CREATE, has MemGraph
  // refuse the index and break (4 of 9 rebuilds in review).
  it("stores no vector while the vector index is being made", async () => {
    const { graph } = await load(true);
    const { ensureGraphVectorIndex } = await import("../db/graph-schema.js");
    process.env["GRAPH_EMBEDDING_DIM"] = "2";
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const sent: string[] = [];
    runCypher.mockImplementation(async (query) => {
      if (query.includes("CREATE VECTOR INDEX")) { sent.push("create"); await held; sent.push("created"); }
      if (query.includes("SET m.embedding")) sent.push("vector");
      return {};
    });
    try {
      const made = ensureGraphVectorIndex();
      await vi.waitFor(() => expect(sent).toEqual(["create"]));
      const stored = graph.upsertMemoryToGraph(record(), undefined, undefined, [0.1, 0.2]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sent).toEqual(["create"]);
      release();
      expect(await made).toBe(true);
      await stored;
      expect(sent).toEqual(["create", "created", "vector"]);
    } finally {
      release();
      delete process.env["GRAPH_EMBEDDING_DIM"];
    }
  });

  it("leaves a single-operator install unpartitioned", async () => {
    const { graph, context } = await load(false);
    await graph.upsertMemoryToGraph(record(), undefined, undefined, null, join("/workspace", PRODUCT.stateDirName, "memory"));
    await context.runWithRequestContext({ identity: { userId: "alice" } }, () => graph.graphL0Layer());
    expect(mergeParams()[0]!["tenant"]).toBeNull();
    const read = runCypher.mock.calls.find(([query]) => String(query).includes("['decision', 'preference']"));
    expect((read![1] as Record<string, unknown>)["workspaceTenant"]).toBeNull();
    expect((read![1] as Record<string, unknown>)["tenant"]).toBeNull();
    // The query of a single operator is the one it was: no tenant, every node.
    expect(String(read![0]).replace(/\s+/g, " ")).toContain(
      "((m.scope = 'workspace' AND ($workspaceTenant IS NULL OR m.tenant = $workspaceTenant OR m.tenant = $sharedTenant))"
      + " OR (m.scope = 'user' AND ($tenant IS NULL OR m.tenant = $tenant)))",
    );
  });
});
