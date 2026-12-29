import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT } from "../product/index.js";
import type { Identity } from "../runtime/accounts.js";
import { freeTestPort } from "./support/free-port.js";

/**
 * GET /api/capability-gaps and GET /api/swarm/health hand no account another account's task text.
 *
 * Both routes returned every gap of the deployment's capability-gap ledger, whole, to any valid
 * token, a viewer's too: a gap's description and example input hold the task a turn could not
 * route, so one account read what another had asked for. Under multi-user auth an account now
 * gets the gaps its own work recorded and an admin every gap; no response names the account.
 * These run against the whole gateway.
 */
vi.mock("../providers/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/index.js")>()),
  getEmbeddingProvider: () => ({
    embed: async () => {
      throw new Error("no embedding model in tests");
    },
  }),
}));

const ALICE_TASK = "Delegation failed — no agent found for task: \"Draft the eviction claim for the tenant at Example Street 4\"";
const ALICE_INPUT = "Draft the eviction claim for the tenant at Example Street 4";
const BOB_TASK = "No agent found for routing query: \"compare the Sample Road lease offers\"";

const tempDirs: string[] = [];
const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH", "SAI_MASTER_KEY", "SAI_CRED_STORE", "SAI_AUDIT_LOG", "SAI_JWT_SECRET"];

afterEach(async () => {
  const audit = await import("../audit/logger.js");
  await audit.flushAuditLog();
  (await import("../agent/self-improve.js")).resetSelfImprovementForTests();
  (await import("../config/loader.js")).resetConfigForTests();
  (await import("../gateway/auth.js")).resetAuthStateForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The whole gateway on a config directory, multi-user auth on or off, with a gap recorded by
 *  alice's work, one by bob's and one by work that ran for nobody. */
async function bootGateway(authEnabled: boolean) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-capability-gap-routes-"));
  tempDirs.push(tempDir);
  const configDir = join(tempDir, "config");
  mkdirSync(configDir, { recursive: true });
  const port = await freeTestPort();
  writeFileSync(join(configDir, "10-test.json"), JSON.stringify({
    gateway: { port, jwtSecret: "g".repeat(40) },
    workspacePath: tempDir,
    selfImprovement: { enabled: true },
    ...(authEnabled ? { auth: { enabled: true } } : {}),
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configDir;
  process.env["SAI_MASTER_KEY"] = "m".repeat(32);
  process.env["SAI_CRED_STORE"] = join(tempDir, PRODUCT.stateDirName, "credentials.enc");
  process.env["SAI_AUDIT_LOG"] = join(tempDir, "audit.jsonl");
  vi.resetModules();
  // Sequential imports: these modules import each other, and a second load of the set in one file
  // hung when they were imported together.
  const { createGateway } = await import("../gateway/index.js");
  const auth = await import("../gateway/auth.js");
  const { recordCapabilityGap } = await import("../agent/self-improve.js");
  const { runWithRequestContext } = await import("../runtime/request-context.js");

  // Each caller's work runs as the identity the gateway gives its token (a bootstrap-window token).
  const record = (who: Identity | undefined, description: string, exampleInput?: string) =>
    runWithRequestContext(who ? { identity: who } : {}, () => recordCapabilityGap({
      description,
      ...(exampleInput ? { exampleInput } : {}),
      sessionId: `session-${who?.userId ?? "none"}`,
    }));
  const as = (userId: string): Identity => (authEnabled ? { userId, principal: "bootstrap" } : { userId });
  await record(as("alice"), ALICE_TASK, ALICE_INPUT);
  await record(as("bob"), BOB_TASK);
  await record(undefined, "Sub-agent search returned nothing for: reconcile the Example Bank statement");

  const gateway = createGateway();
  await gateway.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const healthy = await fetch(`${baseUrl}/healthz`).then((response) => response.ok, () => false);
    if (healthy) break;
    if (Date.now() > deadline) throw new Error("gateway did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const get = async (user: string, role: string, path: string) => {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${await auth.createToken(user, { role })}` },
    });
    return { status: response.status, text: await response.text() };
  };
  return { get, stop: () => gateway.stop() };
}

const ROUTES = ["/api/capability-gaps", "/api/swarm/health"] as const;

describe("the capability-gap routes and the account each gap was recorded for", () => {
  it("under multi-user auth, give an account its own gaps, an admin every gap, and nobody the account", async () => {
    const gw = await bootGateway(true);
    try {
      for (const path of ROUTES) {
        const bob = await gw.get("bob", "operator", path);
        expect(bob.status).toBe(200);
        expect(bob.text).toContain("Sample Road");
        expect(bob.text).not.toContain("Example Street");
        expect(bob.text).not.toContain("Example Bank");

        const viewer = await gw.get("dave", "viewer", path);
        expect(viewer.status).toBe(200);
        for (const text of ["Example Street", "Sample Road", "Example Bank"]) expect(viewer.text).not.toContain(text);

        const alice = await gw.get("alice", "operator", path);
        expect(alice.text).toContain("Example Street");
        expect(alice.text).not.toContain("Sample Road");

        const admin = await gw.get("carol", "admin", path);
        for (const text of ["Example Street", "Sample Road", "Example Bank"]) expect(admin.text).toContain(text);
        for (const response of [bob, viewer, alice, admin]) expect(response.text).not.toContain("\"account\"");
      }
      const filtered = await gw.get("alice", "operator", "/api/capability-gaps?status=detected");
      const gaps = (JSON.parse(filtered.text) as { gaps: Array<Record<string, unknown>> }).gaps;
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toMatchObject({ description: ALICE_TASK, exampleInput: ALICE_INPUT, status: "detected" });
    } finally {
      await gw.stop();
    }
  });

  it("with one operator, list every gap", async () => {
    const gw = await bootGateway(false);
    try {
      for (const path of ROUTES) {
        const response = await gw.get("admin", "admin", path);
        expect(response.status).toBe(200);
        for (const text of ["Example Street", "Sample Road", "Example Bank"]) expect(response.text).toContain(text);
      }
    } finally {
      await gw.stop();
    }
  });
});
