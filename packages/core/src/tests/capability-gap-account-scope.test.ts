import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Similarity is judged on keywords here: no embedding model is reachable from a test.
vi.mock("../providers/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/index.js")>()),
  getEmbeddingProvider: () => ({
    embed: async () => {
      throw new Error("no embedding model in tests");
    },
  }),
}));
// The ledger persists each gap; a test keeps them in this process.
vi.mock("../runtime/ephemeral-store/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/ephemeral-store/index.js")>()),
  ephemeralPut: vi.fn(async () => {}),
  ephemeralQuery: vi.fn(async () => []),
}));

import * as configLoader from "../config/loader.js";
import {
  getCapabilityGap,
  listCapabilityGaps,
  recordCapabilityGap,
  resetSelfImprovementForTests,
} from "../agent/self-improve.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import type { Identity } from "../runtime/accounts.js";
import { getTool, type ToolContext } from "../tools/registry.js";
import "../tools/self-improve-tools.js";

/**
 * The capability-gap ledger keeps each account's task text to that account.
 *
 * A gap records the task a turn could not route (sub-agent delegation and search_agents write the
 * routing query into its description and example input) or what the model reported through
 * request_new_capability. The ledger is one map for the whole deployment, and every reader handed
 * every gap whole to every signed-in account: list_capability_gaps printed another account's task
 * into any chat. A similar failure of another account was merged into the first account's gap,
 * its text appended to that gap's failure patterns. Under multi-user auth a gap now records the
 * account whose work found it, merges only that account's failures, and goes to that account and
 * to an admin.
 */
const ALICE: Identity = { userId: "alice", account: "alice-0123456789abcdef" };
const BOB: Identity = { userId: "bob", account: "bob-fedcba9876543210" };
const CAROL: Identity = { userId: "carol", account: "carol-00112233aabbccdd" };

const ALICE_TASK = "Delegation failed — no agent found for task: \"Draft the eviction claim for the tenant at Example Street 4 over 4200 rent arrears\"";
const ALICE_INPUT = "Draft the eviction claim for the tenant at Example Street 4 over 4200 rent arrears";
const BOB_TASK = "Delegation failed — no agent found for task: \"Draft the eviction claim for a tenant on Sample Road over rent arrears\"";

function withConfig(authEnabled: boolean): void {
  const real = configLoader.getConfig();
  vi.spyOn(configLoader, "getConfig").mockReturnValue({
    ...real,
    auth: { ...real.auth, enabled: authEnabled },
    selfImprovement: { ...real.selfImprovement, enabled: true, minFailuresBeforeProposal: 3 },
  } as typeof real);
}

const recordAs = (who: Identity | undefined, description: string, exampleInput?: string) =>
  runWithRequestContext(who ? { identity: who } : {}, () => recordCapabilityGap({
    description,
    ...(exampleInput ? { exampleInput } : {}),
    sessionId: `session-${who?.userId ?? "none"}`,
  }));

/** list_capability_gaps as the given caller, run in that caller's context as executeTool runs it. */
async function listGapsTool(who: Identity | undefined, role?: string): Promise<string> {
  const tool = getTool("list_capability_gaps");
  if (!tool) throw new Error("list_capability_gaps is not registered");
  const ctx: ToolContext = {
    sessionId: `session-${who?.userId ?? "none"}`,
    workspacePath: "unused-by-this-tool",
    ...(who ? { userId: who.userId, identity: who } : {}),
    ...(role ? { userRole: role } : {}),
  };
  const result = await runWithRequestContext(who ? { identity: who } : {}, () => tool.execute({}, ctx));
  expect(result.success).toBe(true);
  return result.output;
}

describe("the capability-gap ledger and the account each gap was recorded for", () => {
  beforeEach(() => resetSelfImprovementForTests());
  afterEach(() => {
    vi.restoreAllMocks();
    resetSelfImprovementForTests();
  });

  it("under multi-user auth, opens a gap of its own for another account's similar failure", async () => {
    withConfig(true);

    const alices = await recordAs(ALICE, ALICE_TASK, ALICE_INPUT);
    const bobs = await recordAs(BOB, BOB_TASK);

    expect(bobs.id).not.toBe(alices.id);
    const stored = getCapabilityGap(alices.id);
    expect(stored).toMatchObject({ failureCount: 1, failurePatterns: [ALICE_TASK.slice(0, 200)] });
    expect(JSON.stringify(stored)).not.toContain("Sample Road");
    // The same account's similar failure still counts toward the gap's proposal.
    const again = await recordAs(ALICE, ALICE_TASK);
    expect(again.id).toBe(alices.id);
    expect(getCapabilityGap(alices.id)?.failureCount).toBe(2);
  });

  it("under multi-user auth, list_capability_gaps shows the caller its own gaps, and an admin every gap", async () => {
    withConfig(true);
    await recordAs(ALICE, ALICE_TASK, ALICE_INPUT);
    await recordAs(BOB, BOB_TASK);
    await recordAs(undefined, "Sub-agent search returned nothing for: reconcile the Example Bank statement");

    const bobs = await listGapsTool(BOB, "operator");
    expect(bobs).toContain("Sample Road");
    expect(bobs).not.toContain("Example Street");
    expect(bobs).not.toContain("Example Bank");

    const viewers = await listGapsTool(CAROL, "viewer");
    expect(viewers).toContain("No capability gaps");
    for (const text of ["Example Street", "Sample Road", "Example Bank"]) expect(viewers).not.toContain(text);

    const admins = await listGapsTool(CAROL, "admin");
    for (const text of ["Example Street", "Sample Road", "Example Bank"]) expect(admins).toContain(text);
  });

  it("under multi-user auth, a reader is never handed the account a gap was recorded for", async () => {
    withConfig(true);
    const gap = await recordAs(ALICE, ALICE_TASK, ALICE_INPUT);

    expect(getCapabilityGap(gap.id)?.account).toBe(ALICE.account);
    const read = listCapabilityGaps(() => true);
    expect(read).toHaveLength(1);
    expect(read[0]).toMatchObject({ id: gap.id, description: ALICE_TASK, exampleInput: ALICE_INPUT });
    expect(read[0]).not.toHaveProperty("account");
    expect(listCapabilityGaps((account) => account === BOB.account)).toEqual([]);
  });

  it("with one operator, still merges similar failures and lists every gap", async () => {
    withConfig(false);

    const first = await recordAs(undefined, ALICE_TASK, ALICE_INPUT);
    const second = await recordAs(undefined, BOB_TASK);

    expect(second.id).toBe(first.id);
    expect(getCapabilityGap(first.id)).toMatchObject({ failureCount: 2 });
    expect(getCapabilityGap(first.id)).not.toHaveProperty("account");
    const output = await listGapsTool(undefined);
    expect(output).toContain("Example Street");
  });
});
