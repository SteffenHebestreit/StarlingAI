import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT } from "../product/index.js";
import { testAccount } from "./support/test-account.js";

/**
 * READ ROUTES GIVE NOBODY MORE THAN THEIR OWN (found in review, 2026-12-22).
 *
 * Reads that checked the token alone answered with other accounts' data under multi-user auth.
 *
 * These run against the whole gateway, with two accounts of a chat each, a viewer and an admin. Its
 * start() is never called: the gateway's HTTP server is taken as it is created and listened on
 * loopback, on a port the OS picks, here (as status-route-scope.test.ts does).
 */
const servers = vi.hoisted(() => [] as Server[]);
vi.mock("node:http", async (importActual) => {
  const actual = await importActual<typeof import("node:http")>();
  const createServer = ((...args: Parameters<typeof actual.createServer>) => {
    const server = actual.createServer(...args);
    servers.push(server);
    return server;
  }) as typeof actual.createServer;
  return { ...actual, createServer, default: { ...actual, createServer } };
});

const SESSION_STORE_DIR = vi.hoisted(() => {
  // The session store resolves its path when the module loads; a temp one, not the source tree's.
  const { mkdtempSync: mk } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: tmp } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const dir = mk(j(tmp(), "read-routes-sessions-"));
  process.env["SAI_SESSION_STORE"] = j(dir, "sessions.json");
  return dir;
});

const tempDirs: string[] = [];
const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_DATA_DIR", "SAI_MASTER_KEY", "SAI_CRED_STORE", "SAI_AUDIT_LOG", "SAI_JWT_SECRET", "QUESTDB_URL"];
const stops: Array<() => Promise<void>> = [];

// The first import of the gateway transforms all of it, which on a busy machine takes most of a
// test's time: done here, so that no test is timed with it.
beforeAll(async () => {
  await import("../gateway/index.js");
}, 180_000);

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  servers.length = 0;
  const session = await import("../agent/session.js");
  for (const held of session.getAllSessions({ includeArchived: true })) session.endSession(held.id);
  (await import("../observability/cost.js"))._resetCostStateForTests();
  await (await import("../audit/logger.js")).flushAuditLog();
  (await import("../config/loader.js")).resetConfigForTests();
  (await import("../gateway/auth.js")).resetAuthStateForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
});

afterAll(() => {
  delete process.env["SAI_SESSION_STORE"];
  rmSync(SESSION_STORE_DIR, { recursive: true, force: true });
});

const ROSTER = { alice: "operator", bob: "operator", vera: "viewer", carol: "admin" } as const;
type Who = keyof typeof ROSTER;

const listenOnLoopback = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

interface GatewayOptions {
  auth: boolean;
  /** With a speech service set up, at whose address nothing answers. */
  tts?: "down";
}

/** The gateway with a chat of Alice's and one of Bob's. */
async function bootGateway({ auth: authEnabled, tts }: GatewayOptions) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-read-routes-"));
  tempDirs.push(tempDir);
  const configDir = join(tempDir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "10-test.json"), JSON.stringify({
    // No port: start() is never called, and the server listens where bootGateway says.
    gateway: { jwtSecret: "j".repeat(40) },
    workspacePath: tempDir,
    cost: { enabled: true, currency: "USD" },
    ...(tts ? { multimodal: { tts: { api: "tts-stt-gateway", baseUrl: "http://127.0.0.1:9" } } } : {}),
    ...(authEnabled ? {
      auth: {
        enabled: true,
        users: Object.entries(ROSTER).map(([name, role]) => testAccount(name, role).record),
      },
    } : {}),
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configDir;
  // Without it the first load of the dynamic tools copies in the bundles an older version kept in the
  // home directory of whoever runs the tests (tools/dynamic-tools.ts).
  process.env["SAI_DATA_DIR"] = join(tempDir, "data");
  process.env["SAI_MASTER_KEY"] = "m".repeat(32);
  process.env["SAI_CRED_STORE"] = join(tempDir, PRODUCT.stateDirName, "credentials.enc");
  process.env["SAI_AUDIT_LOG"] = join(tempDir, "audit.jsonl");
  vi.resetModules();
  // Sequential imports: these modules import each other.
  const { createGateway } = await import("../gateway/index.js");
  const auth = await import("../gateway/auth.js");
  const session = await import("../agent/session.js");

  servers.length = 0;
  const gateway = createGateway();
  const http = servers.at(0);
  if (!http) throw new Error("the gateway created no HTTP server");
  const baseUrl = await listenOnLoopback(http);
  stops.push(() => gateway.stop());

  const chatOf = (who: Who) => session.createSession({
    channel: "webchat", userId: who, ...(authEnabled ? { account: testAccount(who).id } : {}),
  }).id;
  const send = async (who: Who, path: string, init: RequestInit = {}) => {
    const claims = authEnabled ? testAccount(who, ROSTER[who]).claims : { role: ROSTER[who] };
    const response = await fetch(`${baseUrl}${path}`, { ...init, headers: { Authorization: `Bearer ${await auth.createToken(who, claims)}` } });
    return { status: response.status, text: await response.text() };
  };
  const get = (who: Who, path: string) => send(who, path);
  return { get, send, chatOf, session, baseUrl, workspace: tempDir, alices: chatOf("alice"), bobs: chatOf("bob") };
}

// ── GET /api/cost/summary ───────────────────────────────────────────────────────────────────────

interface Usage { session: string | undefined; tokens: number; agent?: string }
/** The agent of a usage that names none. */
const AGENT = "researcher";

/** The usage as the process counted it (observability/cost.ts), the source without QuestDB. */
async function bookInMemory(usage: readonly Usage[]): Promise<void> {
  const cost = await import("../observability/cost.js");
  for (const { session, tokens, agent } of usage) {
    cost._injectEventForTests({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      type: "sub_agent_completed",
      severity: "info",
      ...(session !== undefined ? { sessionId: session } : {}),
      data: { agentName: agent ?? AGENT, model: "test-model", usage: { promptTokens: tokens, completionTokens: 0, totalTokens: tokens } },
    });
  }
}

/**
 * The usage as QuestDB's `llm_usage` series holds it: a server that answers the summary's queries on
 * /exec, most tokens first, and like QuestDB hands out no more rows than the query's LIMIT and the
 * request's `limit` name.
 */
async function bookInQuestDb(usage: readonly Usage[]): Promise<{ sessionLimits: number[] }> {
  const sessionLimits: number[] = [];
  const total = usage.reduce((sum, entry) => sum + entry.tokens, 0);
  const at = new Date().toISOString();
  const answer = (sql: string): { columns: string[]; rows: unknown[][] } => {
    const figures = ["p", "c", "t", "cost", "n"];
    if (sql.includes("SAMPLE BY")) return { columns: ["timestamp", ...figures], rows: [[at, total, 0, total, 0, usage.length]] };
    const by = /GROUP BY (\w+)/.exec(sql)?.[1] ?? "";
    if (by === "session") sessionLimits.push(Number(/LIMIT (\d+)/.exec(sql)?.[1]));
    const sums = new Map<string, { tokens: number; count: number }>();
    for (const { session, tokens, agent } of usage) {
      const key = by === "session" ? session ?? "unknown" : by === "agent" ? agent ?? AGENT : "test-model";
      const sum = sums.get(key) ?? { tokens: 0, count: 0 };
      sums.set(key, { tokens: sum.tokens + tokens, count: sum.count + 1 });
    }
    const rows = [...sums].sort(([, a], [, b]) => b.tokens - a.tokens).map(([key, { tokens, count }]) => [key, tokens, 0, tokens, 0, count, at]);
    return { columns: [by, ...figures, "last"], rows: rows.slice(0, Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? rows.length)) };
  };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://questdb.test");
    const { columns, rows } = answer(url.searchParams.get("query") ?? "");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      columns: columns.map((name) => ({ name })),
      dataset: rows.slice(0, Number(url.searchParams.get("limit") ?? rows.length)),
    }));
  });
  process.env["QUESTDB_URL"] = await listenOnLoopback(server);
  stops.push(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { sessionLimits };
}

it("reads every session's row from QuestDB only for a caller who may not see them all", async () => {
  const gw = await bootGateway({ auth: true });
  const { sessionLimits } = await bookInQuestDb([{ session: gw.alices, tokens: 1 }]);
  for (const who of ["carol", "alice"] as const) expect((await gw.get(who, "/api/cost/summary?range=30")).status).toBe(200);
  expect(sessionLimits).toEqual([25, 50_000]);
}, 60_000);

describe.each([
  { source: "memory", book: bookInMemory },
  { source: "questdb", book: bookInQuestDb },
])("GET /api/cost/summary and the sessions it lists, from $source", ({ source, book }) => {
  interface Row { source: string; totalTokens: number; count: number }
  interface Summary { source: string; summary: { totalTokens: number; byDay: unknown[]; byAgent: Row[]; byModel: unknown[]; bySession: Row[] } }
  const read = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who): Promise<Summary> => {
    const reply = await gw.get(who, "/api/cost/summary?range=30");
    expect(reply.status, who).toBe(200);
    const body = JSON.parse(reply.text) as Summary;
    expect(body.source).toBe(source);
    return body;
  };
  const listed = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who) =>
    (await read(gw, who)).summary.bySession.map((row) => row.source).sort();

  it("under multi-user auth, lists each account its own sessions, nested runs and archived ones included", async () => {
    const gw = await bootGateway({ auth: true });
    const archived = gw.chatOf("alice");
    gw.session.archiveSession(archived);
    const run = `sub:${gw.alices}:researcher:1766400000000`;
    const bobsRun = `sub:${gw.bobs}:researcher:1766400000001`;
    await book([
      { session: gw.alices, tokens: 100 }, { session: run, tokens: 90 }, { session: archived, tokens: 80 },
      { session: gw.bobs, tokens: 200 }, { session: bobsRun, tokens: 70 },
      { session: "job:nightly:1", tokens: 60 }, { session: undefined, tokens: 50 },
    ]);
    expect(await listed(gw, "alice")).toEqual([gw.alices, run, archived].sort());
    expect(await listed(gw, "bob")).toEqual([gw.bobs, bobsRun].sort());
    expect(await listed(gw, "vera")).toEqual([]);
    // An admin reaches every session, and usage no session holds.
    expect(await listed(gw, "carol")).toEqual([gw.alices, run, archived, gw.bobs, bobsRun, "job:nightly:1", "unknown"].sort());
  }, 60_000);

  it("keeps the deployment's totals for every caller", async () => {
    const gw = await bootGateway({ auth: true });
    await book([{ session: gw.alices, tokens: 100 }, { session: gw.bobs, tokens: 200 }]);
    const { summary } = await read(gw, "alice");
    expect(summary.totalTokens).toBe(300);
    expect([summary.byDay, summary.byAgent, summary.byModel].map((rows) => rows.length)).toEqual([1, 1, 1]);
  }, 60_000);

  it("names an ephemeral agent in the totals only to who reaches every account's work", async () => {
    // The model names an ephemeral agent, and the name can say what the chat is about.
    const names = Array.from({ length: 30 }, (_, index) => `ephemeral:bobs_secret_${index}`);
    const usage = (gw: Awaited<ReturnType<typeof bootGateway>>) => [
      { session: gw.alices, tokens: 100 },
      ...names.map((agent, index) => ({ session: `sub:${gw.bobs}:${agent}:${index}`, tokens: 1_000 + index, agent })),
    ];
    const byAgent = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who) =>
      (await read(gw, who)).summary.byAgent.map(({ source: agent, totalTokens, count }) => [agent, totalTokens, count]);
    const folded = [["ephemeral", 30 * 1_000 + (29 * 30) / 2, 30], [AGENT, 100, 1]];
    const named = [...names].reverse().slice(0, 25).map((agent, index) => [agent, 1_029 - index, 1]);

    const gw = await bootGateway({ auth: true });
    await book(usage(gw));
    for (const who of ["alice", "vera"] as const) expect(await byAgent(gw, who), who).toEqual(folded);
    expect(await byAgent(gw, "carol")).toEqual(named);
  }, 60_000);

  it("with auth off, names an ephemeral agent, as before", async () => {
    const gw = await bootGateway({ auth: false });
    await book([{ session: gw.bobs, tokens: 200, agent: "ephemeral:bobs_secret" }]);
    expect((await read(gw, "carol")).summary.byAgent.map((row) => row.source)).toEqual(["ephemeral:bobs_secret"]);
  }, 60_000);

  it("lists an account's session that other accounts' larger ones would push off the list", async () => {
    const gw = await bootGateway({ auth: true });
    const others = Array.from({ length: 1_100 }, (_, index) => ({ session: `sub:${gw.bobs}:researcher:${index}`, tokens: 1_000 + index }));
    await book([{ session: gw.alices, tokens: 1 }, ...others]);
    expect(await listed(gw, "alice")).toEqual([gw.alices]);
    // The list stays the 25 largest.
    expect(await listed(gw, "bob")).toHaveLength(25);
  }, 60_000);

  it("lists usage no session holds to an admin alone, whoever has a chat of that row's name", async () => {
    const gw = await bootGateway({ auth: true });
    // A client picks its chat's id: letters, digits, _ and - (clientMayCreateSessionId).
    gw.session.createSession({ channel: "webchat", userId: "alice", account: testAccount("alice").id, sessionId: "unknown" });
    const run = "sub:unknown:researcher:1766400000000";
    await book([{ session: undefined, tokens: 777 }, { session: run, tokens: 5 }]);
    expect(await listed(gw, "alice")).toEqual([run]);
    expect(await listed(gw, "carol")).toEqual([run, "unknown"].sort());
  }, 60_000);

  it("with auth off, lists every session, as before", async () => {
    const gw = await bootGateway({ auth: false });
    await book([{ session: gw.alices, tokens: 100 }, { session: gw.bobs, tokens: 200 }, { session: undefined, tokens: 10 }]);
    expect(await listed(gw, "alice")).toEqual([gw.alices, gw.bobs, "unknown"].sort());
  }, 60_000);
});

// ── GET /readyz ─────────────────────────────────────────────────────────────────────────────────

describe("GET /readyz and what it tells without a token", () => {
  // The number of active chats told anyone who reaches the port how busy the accounts are; the socket
  // and GET /api/status already count and list a caller's own sessions only.
  it.each([true, false])("names no session count (auth.enabled %s)", async (authEnabled) => {
    const gw = await bootGateway({ auth: authEnabled });
    const reply = await fetch(`${gw.baseUrl}/readyz`);
    expect([200, 503]).toContain(reply.status);
    const body = await reply.json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: expect.any(String), deployment: { dependencies: expect.any(Array) } });
    expect(body).not.toHaveProperty("sessions");
  }, 60_000);
});

// ── GET /api/tools/dynamic ──────────────────────────────────────────────────────────────────────

describe("GET /api/tools/dynamic and the definitions it gives out", () => {
  // A tool written at runtime carries its source, the output of its test runs, who approved it and the
  // development session it came from.
  const BUNDLE = {
    name: "invented_tool",
    description: "An invented tool.",
    parameters: { type: "object", properties: {} },
    code: "export default () => 'the source';",
    version: 1,
    approvedAt: "2026-12-01T00:00:00.000Z",
    approvedBy: "carol",
    testResults: [],
    devSessionId: "the-development-session",
  };
  const loadBundle = async (gw: Awaited<ReturnType<typeof bootGateway>>) => {
    mkdirSync(join(gw.workspace, "tools"), { recursive: true });
    writeFileSync(join(gw.workspace, "tools", `${BUNDLE.name}.json`), JSON.stringify(BUNDLE));
    (await import("../tools/dynamic-tools.js")).loadDynamicTools();
  };
  const read = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who) => {
    const reply = await gw.get(who, "/api/tools/dynamic");
    expect(reply.status, who).toBe(200);
    return JSON.parse(reply.text) as { tools: unknown[]; stats: Array<{ toolName: string }> };
  };

  it("under multi-user auth, gives the whole definition to an admin, and name and description to everyone else", async () => {
    const gw = await bootGateway({ auth: true });
    await loadBundle(gw);
    for (const who of ["alice", "vera"] as const) {
      const { tools, stats } = await read(gw, who);
      expect(tools, who).toEqual([{ name: BUNDLE.name, description: BUNDLE.description }]);
      expect(stats.map((entry) => entry.toolName), who).toEqual([BUNDLE.name]);
    }
    expect((await read(gw, "carol")).tools).toEqual([BUNDLE]);
  }, 60_000);

  it("with auth off, gives the whole definition, as before", async () => {
    const gw = await bootGateway({ auth: false });
    await loadBundle(gw);
    expect((await read(gw, "alice")).tools).toEqual([BUNDLE]);
  }, 60_000);
});

// ── An error no route expected ──────────────────────────────────────────────────────────────────

/**
 * Each route below answered an unexpected error with the error's own text: a server's path, a
 * database's address, whatever the layer below had to say. The error goes to the log alone
 * (gateway/error-answer.ts).
 */
describe("what a route answers when something behind it throws", () => {
  const RAW = "connect ECONNREFUSED graph.internal.test:7687 (F:/srv/data/secret-place)";
  /** The functions made to throw, by module, once `broken` is set: the gateway starts with them whole. */
  const BREAKABLE: Record<string, string[]> = {
    "../memory/service.js": ["listWorkspaceMemoryRecords", "updateWorkspaceMemoryRecord", "deleteWorkspaceMemoryRecord"],
    "../memory/steward.js": ["computeMemoryCurationReport"],
    "../db/neo4j.js": ["isGraphDbAvailable"],
    "../retrieval/engram.js": ["engramListDocuments"],
    "../storage/uploads.js": ["scanAndStoreUpload"],
    "../retrieval/knowledge-bases.js": ["listKnowledgeBases", "getKnowledgeBase"],
    "../skills/store.js": ["listSkills", "listSkillHistory", "readSkillSupportFile"],
    "../runtime/scheduler.js": ["listCronJobs"],
    "../agent/debug-session-export.js": ["buildSessionDebugMarkdownDetached", "buildSessionAuditMarkdownDetached"],
    "../swarm/memory.js": ["readAllFacts"],
    "../multimodal/tts-voice-catalog.js": ["fetchTtsVoiceCatalog"],
    "../multimodal/tts-stt-voices.js": ["listTrainingJobs"],
  };
  let broken = false;

  const breakable = () => {
    broken = false;
    for (const [path, names] of Object.entries(BREAKABLE)) {
      vi.doMock(path, async (importActual) => {
        const actual = await importActual<Record<string, (...args: unknown[]) => unknown>>();
        return {
          ...actual,
          ...Object.fromEntries(names.map((name) => [name, (...args: unknown[]) => {
            if (broken) throw new Error(RAW);
            return actual[name]!(...args);
          }])),
        };
      });
    }
    // An app whose container has no address: what fetch says of it names the address.
    vi.doMock("../tools/serve-app.js", async (importActual) => ({
      ...await importActual<Record<string, unknown>>(),
      getServedApp: () => ({ status: "running", containerName: RAW, internalPort: 3000 }),
    }));
    stops.push(async () => {
      for (const path of [...Object.keys(BREAKABLE), "../tools/serve-app.js"]) vi.doUnmock(path);
    });
  };

  const form = (fields: Record<string, string | File>): FormData => {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.append(name, value);
    return data;
  };
  const file = () => new File(["text"], "note", { type: "text/plain" });

  const keepSkill = async (gw: Awaited<ReturnType<typeof bootGateway>>) =>
    (await import("../skills/store.js")).writeSkill(gw.workspace, { name: "a skill", slug: "a-skill", description: "An invented skill.", procedure: "Do it." });

  it("keeps what the skill store says about the support file asked for", async () => {
    const gw = await bootGateway({ auth: true });
    await keepSkill(gw);
    const read = async (filePath: string) => {
      const { status, text } = await gw.get("alice", `/api/skills/a-skill/support-file?filePath=${encodeURIComponent(filePath)}`);
      return { status, body: JSON.parse(text) as unknown };
    };
    expect(await read("references/none.md")).toEqual({ status: 404, body: { error: "Support file not found: references/none.md" } });
    expect(await read("references/../../b.md")).toEqual({ status: 400, body: { error: "Path traversal is not allowed in support file paths" } });
    expect(await read("notes/a.md")).toEqual({ status: 400, body: { error: "Support file must live under one of: assets, references, scripts, templates" } });
  }, 60_000);

  it("keeps the sentence of a refusal that says what to change", async () => {
    const gw = await bootGateway({ auth: true });
    const read = async (path: string) => {
      const { status, text } = await gw.get("alice", path);
      return { status, body: JSON.parse(text) as unknown };
    };
    // A registry someone has to repair.
    mkdirSync(join(gw.workspace, "uploads"), { recursive: true });
    writeFileSync(join(gw.workspace, "uploads", ".knowledge-bases.json"), "{");
    const damaged = { status: 500, body: { error: "the knowledge-base registry (uploads/.knowledge-bases.json) is not valid JSON" } };
    expect(await read("/api/knowledge-bases")).toEqual(damaged);
    expect(await read("/api/knowledge-bases/a-base")).toEqual(damaged);
  }, 60_000);

  it("names the entry an archive cannot hold", async () => {
    // A socket or a pipe, which not every system lets a test make: a file that says it is none.
    vi.doMock("node:fs/promises", async (importActual) => {
      const actual = await importActual<typeof import("node:fs/promises")>();
      const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
        const stats = await actual.lstat(...args);
        if (String(args[0]).endsWith("a-pipe")) Object.assign(stats, { isFile: () => false });
        return stats;
      }) as typeof actual.lstat;
      return { ...actual, lstat, default: { ...actual, lstat } };
    });
    stops.push(async () => { vi.doUnmock("node:fs/promises"); });
    const gw = await bootGateway({ auth: true });
    const uploaded = await gw.send("alice", "/api/workspace/upload", { method: "POST", body: form({ file: new File(["text"], "a-pipe") }) });
    expect(uploaded.status, uploaded.text).toBe(200);
    const reply = await gw.get("alice", "/api/workspace/archive?path=uploads");
    expect([reply.status, JSON.parse(reply.text)]).toEqual([400, { error: "Unsupported workspace entry for archive: uploads/a-pipe" }]);
  }, 60_000);

  it("gives the fixed sentence and its code, never the error's own text", async () => {
    breakable();
    const gw = await bootGateway({ auth: true, tts: "down" });
    await keepSkill(gw);
    // A file where the next upload's directory would be.
    const uploaded = await gw.send("alice", "/api/workspace/upload", { method: "POST", body: form({ file: file() }) });
    expect(uploaded.status, uploaded.text).toBe(200);
    const { relativePath } = JSON.parse(uploaded.text) as { relativePath: string };

    broken = true;
    const calls: Array<{ path: string; init?: RequestInit; status?: number }> = [
      { path: "/api/memory/entries" },
      { path: "/api/memory/entries/a-key", init: { method: "PATCH", body: "{}" } },
      { path: "/api/memory/entries/a-key", init: { method: "DELETE" } },
      { path: "/api/memory/curation" },
      { path: "/api/memory/curate", init: { method: "POST" } },
      { path: "/api/graph/labels" },
      { path: "/api/graph/overview" },
      { path: "/api/documents" },
      { path: "/api/documents", init: { method: "POST", body: form({ file: file(), scope: "user" }) } },
      { path: "/api/documents/a-document/invalidate", init: { method: "POST" } },
      { path: "/api/documents/a-document", init: { method: "DELETE" } },
      // No 404: a store that fails is no missing document.
      { path: "/api/documents/a-document/file" },
      { path: "/api/knowledge-bases" },
      { path: "/api/knowledge-bases/a-base" },
      { path: "/api/skills" },
      { path: "/api/skills/a-skill/history" },
      { path: "/api/skills/a-skill/support-file?filePath=references/a.md" },
      { path: "/api/triggers/cron" },
      { path: `/api/sessions/${gw.alices}/debug-markdown` },
      { path: `/api/sessions/${gw.alices}/audit-markdown` },
      { path: `/api/sessions/${gw.alices}/shared-facts` },
      { path: "/api/multimodal/voices", status: 502 },
      { path: "/api/multimodal/voices/training", status: 502 },
      // A name no file can have: the file system's refusal repeats the server's whole path.
      { path: "/api/workspace/file?path=generated/a%00b" },
      { path: "/api/workspace/archive?path=generated/a%00b" },
      { path: "/api/workspace/file?path=generated/a%00b", init: { method: "DELETE" } },
      { path: "/api/workspace/upload", init: { method: "POST", body: form({ file: file(), subdir: relativePath }) } },
    ];
    const wrong: string[] = [];
    for (const { path, init, status } of calls) {
      const reply = await gw.send("alice", path, init);
      const body = JSON.parse(reply.text) as unknown;
      const fixed = { error: "The gateway could not complete this request. Its log says why.", code: "internal_error" };
      if (reply.status !== (status ?? 500) || JSON.stringify(body) !== JSON.stringify(fixed)) wrong.push(`${init?.method ?? "GET"} ${path}: ${reply.status} ${reply.text}`);
    }
    expect(wrong).toEqual([]);

    const app = await gw.send("alice", "/api/app/an-app/");
    expect([app.status, app.text]).toEqual([502, "App 'an-app' is not reachable."]);
  }, 120_000);
});

// ── GET /api/federation/activity ────────────────────────────────────────────────────────────────

describe("GET /api/federation/activity and the events it hands out", () => {
  /** Two tasks sent to a peer, a peer's request here (its session is no chat) and one line of none. */
  const events = async (gw: Awaited<ReturnType<typeof bootGateway>>) => {
    // The federation module keeps the last events from when it loads on.
    await import("../federation/index.js");
    const { logAudit } = await import("../audit/logger.js");
    logAudit("federation_delegate_started", { peerId: "peer", taskPreview: "alices-task" }, { sessionId: gw.alices });
    logAudit("federation_delegate_started", { peerId: "peer", taskPreview: "bobs-task" }, { sessionId: `sub:${gw.bobs}:researcher:1766400000000` });
    logAudit("federation_request_received", { peer: "peer", taskPreview: "peers-task" }, { sessionId: "federation:peer:1" });
    logAudit("federation_peer_unreachable", { peerId: "peer", taskPreview: "no-task" });
  };
  const read = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who, limit = 50) => {
    const reply = await gw.get(who, `/api/federation/activity?limit=${limit}`);
    expect(reply.status, who).toBe(200);
    return (JSON.parse(reply.text) as { events: Array<{ data: { taskPreview: string } }> }).events.map((event) => event.data.taskPreview);
  };

  it("under multi-user auth, gives each account the events of its own sessions, as the audit stream does", async () => {
    const gw = await bootGateway({ auth: true });
    await events(gw);
    expect(await read(gw, "alice")).toEqual(["alices-task"]);
    expect(await read(gw, "bob")).toEqual(["bobs-task"]);
    expect(await read(gw, "vera")).toEqual([]);
    expect(await read(gw, "carol")).toEqual(["alices-task", "bobs-task", "peers-task", "no-task"]);
    // The limit counts what the caller may read: the later events of others take no place.
    expect(await read(gw, "alice", 1)).toEqual(["alices-task"]);
  }, 60_000);

  it("with auth off, gives every event, as before", async () => {
    const gw = await bootGateway({ auth: false });
    await events(gw);
    expect(await read(gw, "alice")).toEqual(["alices-task", "bobs-task", "peers-task", "no-task"]);
    expect(await read(gw, "alice", 1)).toEqual(["no-task"]);
  }, 60_000);
});

// ── GET /api/swarm/health ───────────────────────────────────────────────────────────────────────

describe("GET /api/swarm/health and the alerts it lists", () => {
  /** Alerts about Alice's chat, about Bob's and the runs and agents of it, and about no session. */
  const alarm = async (gw: Awaited<ReturnType<typeof bootGateway>>) => {
    const warden = await import("../agent/warden.js");
    const { logAudit } = await import("../audit/logger.js");
    warden.startWarden();
    stops.push(async () => { warden.stopWarden(); warden.resetWardenForTests(); });
    const bobsRun = `sub:${gw.bobs}:researcher:1766400000000`;
    logAudit("turn_performance", { turnDurationMs: 9_000_000 }, { sessionId: gw.alices });
    logAudit("turn_performance", { turnDurationMs: 9_000_000 }, { sessionId: gw.bobs });
    logAudit("tool_call_completed", { tool: "web_fetch", repeatedIdenticalOutput: true }, { sessionId: bobsRun });
    logAudit("tier_escalation_attempt", { stage: "validate", attemptedName: "read_file", collidingTier: 0 });
    for (let i = 0; i < 20; i += 1) logAudit("agent_message_sent", { fromAgent: "planner" }, { sessionId: gw.bobs });
    for (let i = 0; i < 3; i += 1) {
      logAudit("sub_agent_max_iterations", { agentName: "researcher" }, { sessionId: bobsRun });
      logAudit("sub_agent_max_iterations", { agentName: "ephemeral:bobs_plan_reviewer" }, { sessionId: `sub:${gw.bobs}:ephemeral:bobs_plan_reviewer:1766400000001` });
    }
    // What a person on a channel did, and what happened on somebody's desktop: neither event says whose chat it is.
    // (computerSessionId and actionType are the fields the warden reads.)
    for (let i = 0; i < 5; i += 1) logAudit("rate_limited", { scope: "channel_ingress", channel: "telegram", senderId: "4711" });
    for (let i = 0; i < 30; i += 1) logAudit("computer_action", { computerSessionId: "bobs-desktop", actionType: "click" });
    warden.sweepAnomaliesNow();
    return {
      admins: ["rate_limit_flood telegram:4711", "computer_click_storm bobs-desktop"],
      alices: [`turn_slo_breach ${gw.alices}`],
      bobs: [
        `turn_slo_breach ${gw.bobs}`,
        `repeated_identical_output web_fetch@${bobsRun.slice(0, 20)}`,
        `agent_message_flood ${gw.bobs}:planner`,
        "repeated_failures ephemeral:bobs_plan_reviewer",
      ],
      // Of no session: a tool that takes a built-in's name, and an agent of the deployment that keeps failing.
      everyones: ["tier_escalation_attempt read_file@validate", "repeated_failures researcher"],
    };
  };
  const read = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who) => {
    const reply = await gw.get(who, "/api/swarm/health");
    expect(reply.status, who).toBe(200);
    const { wardenAlerts } = JSON.parse(reply.text) as { wardenAlerts: Array<{ type: string; subject: string }> };
    return { alerts: wardenAlerts.map((alert) => `${alert.type} ${alert.subject}`).sort(), text: JSON.stringify(wardenAlerts) };
  };

  it("under multi-user auth, lists an alert about a session to who may open its chat", async () => {
    const gw = await bootGateway({ auth: true });
    const { alices, bobs, everyones, admins } = await alarm(gw);
    expect((await read(gw, "alice")).alerts).toEqual([...alices, ...everyones].sort());
    expect((await read(gw, "bob")).alerts).toEqual([...bobs, ...everyones].sort());
    expect((await read(gw, "vera")).alerts).toEqual([...everyones].sort());
    expect((await read(gw, "carol")).alerts).toEqual([...alices, ...bobs, ...everyones, ...admins].sort());
    // Neither do the alerts of no session say whose work they came from.
    for (const who of ["alice", "vera"] as const) {
      const { text } = await read(gw, who);
      expect(text, who).not.toContain(gw.bobs.slice(0, 8));
      expect(text, who).not.toContain("bobs_plan");
    }
  }, 60_000);

  it("with auth off, lists every alert, as before", async () => {
    const gw = await bootGateway({ auth: false });
    const { alices, bobs, everyones, admins } = await alarm(gw);
    expect((await read(gw, "alice")).alerts).toEqual([...alices, ...bobs, ...everyones, ...admins].sort());
  }, 60_000);
});

// ── GET /api/swarm/status ───────────────────────────────────────────────────────────────────────

describe("GET /api/swarm/status and the sessions it names", () => {
  const busy = async (gw: Awaited<ReturnType<typeof bootGateway>>) => {
    const { announceAgentCapability } = await import("../swarm/capabilities.js");
    const { appendAgentMessage } = await import("../swarm/memory.js");
    for (const [agentName, sessionId, activeTaskId] of [["writer", gw.alices, "alices-task"], ["researcher", gw.bobs, "bobs-task"]] as const) {
      announceAgentCapability({ agentName, sessionId, activeTaskId, availability: "busy" });
      await appendAgentMessage({ sessionId, id: randomUUID(), fromAgent: "planner", toAgent: agentName, content: "text", ts: new Date().toISOString() });
    }
  };
  interface Status {
    concurrency: Array<{ agentName: string }>;
    capabilities: Array<{ agentName: string; availability: string; sessionId?: string; activeTaskId?: string }>;
    directMessages: Array<{ sessionId: string }>;
    summary: { busyAgents: number; pendingDirectMessages: number };
  }
  const read = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who): Promise<Status> => {
    const reply = await gw.get(who, "/api/swarm/status");
    expect(reply.status, who).toBe(200);
    return JSON.parse(reply.text) as Status;
  };
  const named = (status: Status) => ({
    agents: status.capabilities.map(({ agentName, availability, sessionId, activeTaskId }) => [agentName, availability, sessionId, activeTaskId]),
    messages: status.directMessages.map((entry) => entry.sessionId).sort(),
    pending: status.summary.pendingDirectMessages,
  });

  it("under multi-user auth, names a session only to who may open it", async () => {
    const gw = await bootGateway({ auth: true });
    await busy(gw);
    expect(named(await read(gw, "alice"))).toEqual({
      agents: [["researcher", "busy", undefined, undefined], ["writer", "busy", gw.alices, "alices-task"]], messages: [gw.alices], pending: 1,
    });
    expect(named(await read(gw, "vera"))).toEqual({
      agents: [["researcher", "busy", undefined, undefined], ["writer", "busy", undefined, undefined]], messages: [], pending: 0,
    });
    expect(named(await read(gw, "carol"))).toEqual({
      agents: [["researcher", "busy", gw.bobs, "bobs-task"], ["writer", "busy", gw.alices, "alices-task"]], messages: [gw.alices, gw.bobs].sort(), pending: 2,
    });
  }, 60_000);

  it("names an ephemeral agent only to who may see the work it runs in", async () => {
    // The model names it, and the name can say what the chat is about.
    const NAME = "ephemeral:bobs_secret";
    const work = async (gw: Awaited<ReturnType<typeof bootGateway>>) => {
      const { announceAgentCapability } = await import("../swarm/capabilities.js");
      const { acquireSlot, resetConcurrencyForTests } = await import("../swarm/concurrency.js");
      announceAgentCapability({ agentName: NAME, sessionId: gw.bobs, activeTaskId: "bobs-task", availability: "busy" });
      await acquireSlot(NAME, 1, gw.bobs);
      await acquireSlot("researcher", 1, gw.bobs);
      stops.push(async () => { resetConcurrencyForTests(); });
    };
    const names = async (gw: Awaited<ReturnType<typeof bootGateway>>, who: Who) => {
      const status = await read(gw, who);
      return { agents: status.capabilities.map((entry) => entry.agentName), load: status.concurrency.map((entry) => entry.agentName) };
    };
    const gw = await bootGateway({ auth: true });
    await work(gw);
    for (const who of ["alice", "vera"] as const) expect(await names(gw, who), who).toEqual({ agents: ["ephemeral"], load: ["ephemeral", "researcher"] });
    // The load names no session, so not even its own account learns there whose it is.
    expect(await names(gw, "bob")).toEqual({ agents: [NAME], load: ["ephemeral", "researcher"] });
    expect(await names(gw, "carol")).toEqual({ agents: [NAME], load: [NAME, "researcher"] });
  }, 60_000);

  it("with auth off, names every session, as before", async () => {
    const gw = await bootGateway({ auth: false });
    await busy(gw);
    expect(named(await read(gw, "alice"))).toEqual({
      agents: [["researcher", "busy", gw.bobs, "bobs-task"], ["writer", "busy", gw.alices, "alices-task"]], messages: [gw.alices, gw.bobs].sort(), pending: 2,
    });
  }, 60_000);
});
