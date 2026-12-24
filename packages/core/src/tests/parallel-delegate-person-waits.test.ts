import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubAgentProgressEvent } from "../agent/sub-agent.js";
import type { ApprovalRequest, ToolContext } from "../tools/registry.js";

/**
 * A specialist of a fan-out that waits for a person, and the quorum (orchestration.quorumEarlySynthesis).
 *
 * parallel_delegate goes on once enough of its slices are done and stops the rest after a grace period.
 * It could not tell a slow one from one whose approval lay open: of three letters that each needed a
 * yes, the third card closed itself eight seconds after the first two were sent, the yes to it came too
 * late, and the answer reported the letter as abandoned. Real specialists on a stubbed model.
 */

type Msg = { role: string; content?: unknown };
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const says = (content: string) => ({ content, tool_calls: [], usage, finishReason: "stop" });
let calls = 0;

function respond(messages: Msg[], signal?: AbortSignal): unknown {
  const told = messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
  if (messages.some((message) => message.role === "system" && /evidence-distillation step/i.test(String(message.content)))) return says("NONE");
  if (told.includes("You never finish.")) {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
  }
  if (told.includes("You send letters.") && !messages.some((message) => message.role === "tool")) {
    return { content: "", tool_calls: [{ id: `call-${++calls}`, name: "mail_send_draft", arguments: { draft: "choir" } }], usage, finishReason: "tool_calls" };
  }
  return says("The section is written: the choir meets on Tuesday at seven in the parish hall, and the rehearsal lasts two hours.");
}

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: Msg[], _tools: unknown, signal?: AbortSignal) { return respond(messages, signal); }
    async completeViaStream(messages: Msg[], _tools: unknown, signal?: AbortSignal) { return respond(messages, signal); }
  },
}));

const GRACE_MS = 50;
const dir = mkdtempSync(join(tmpdir(), "sai-parallel-person-waits-"));
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
let toolTakesMs = 0;
const sent: unknown[] = [];

async function load() {
  const configPath = join(dir, "starlingai.json");
  const agent = (systemPrompt: string, tools: string[] = []) => ({ description: systemPrompt, systemPrompt, tools, maxIterations: 4 });
  writeFileSync(configPath, JSON.stringify({
    workspacePath: dir,
    agents: { defaultContainerized: false },
    gateway: { jwtSecret: "t".repeat(32) },
    orchestration: { quorumEarlySynthesis: true, quorumFraction: 0.5, quorumStragglerGraceMs: GRACE_MS },
    subAgents: {
      alpha: agent("Write the section you are given."),
      beta: agent("Write the section you are given."),
      slow: agent("You never finish."),
      sender: agent("You send letters.", ["mail_send_draft"]),
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  await import("../tools/sub-agent.js");
  const registry = await import("../tools/registry.js");
  const { userInputBroker } = await import("../agent/user-input-broker.js");
  const loader = await import("../config/loader.js");
  return { registry, userInputBroker, loader };
}

let mods: Awaited<ReturnType<typeof load>>;
beforeAll(async () => {
  mods = await load();
  mods.registry.registerTool({
    name: "mail_send_draft",
    description: "Send a letter.",
    parameters: { type: "object", properties: { draft: { type: "string" } } },
    execute: async (args) => {
      await wait(toolTakesMs);
      sent.push(args["draft"]);
      return { success: true, output: "The letter is sent." };
    },
  });
  // The first fan-out of a process finishes late, while modules load: enough were done only after the letter.
  await handOut("alpha", "beta").result;
}, 60_000);
afterAll(() => {
  mods.loader.resetConfigForTests();
  delete process.env["SAI_CONFIG_PATH"];
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  mods.userInputBroker.resetForTests();
  toolTakesMs = 0;
  sent.length = 0;
});

/** Hand out tasks at once; the one letter among them needs an approval, which `card` holds. */
function handOut(...agents: string[]) {
  const about: Record<string, string> = {
    alpha: "Write section one of the programme.",
    beta: "Write section two of the programme, about the venue.",
    slow: "Write section three of the programme, about the soloists.",
    sender: "Send the choir the letter about the rehearsal.",
  };
  const events: string[] = [];
  const card: { request?: ApprovalRequest; decide?: (yes: boolean) => void } = {};
  const context: ToolContext = {
    sessionId: "chat-1",
    workspacePath: dir,
    onSubAgentProgress: ({ agentName, kind }: Pick<SubAgentProgressEvent, "agentName" | "kind">) => {
      if (kind === "started" || kind === "completed" || kind === "ended") events.push(`${agentName} ${kind}`);
    },
    approvalCallback: (_tool, _args, request) => new Promise<boolean>((resolve) => {
      card.request = request;
      card.decide = resolve;
    }),
  };
  let back = false;
  const result = mods.registry.getTool("parallel_delegate")!
    .execute({ tasks: agents.map((agentName) => ({ agentName, task: about[agentName] })) }, context)
    .finally(() => { back = true; });
  return { result, events, card, isBack: () => back };
}

describe("a specialist of a fan-out that waits for a person", () => {
  it("keeps its card when enough of the others are done, and is waited for until its tool has run", async () => {
    toolTakesMs = 4 * GRACE_MS;
    const fanOut = handOut("alpha", "beta", "sender");
    await vi.waitFor(() => expect(fanOut.card.decide).toBeDefined(), { timeout: 10_000 });
    await vi.waitFor(() => expect(fanOut.events.filter((event) => event.endsWith("completed"))).toHaveLength(2), { timeout: 10_000 });
    await wait(4 * GRACE_MS);
    expect(fanOut.card.request!.signal!.aborted).toBe(false);
    expect(fanOut.isBack()).toBe(false);

    fanOut.card.decide!(true);
    const result = await fanOut.result;
    expect(sent).toEqual(["choir"]);
    expect(result.metadata).toMatchObject({ succeeded: 3, failed: 0 });
    expect(result.output).not.toContain("abandoned");
  }, 30_000);

  it("is waited for as well when it had its yes before the others were done, and its tool still runs", async () => {
    toolTakesMs = 12 * GRACE_MS;
    const fanOut = handOut("alpha", "beta", "sender");
    await vi.waitFor(() => expect(fanOut.card.decide).toBeDefined(), { timeout: 10_000, interval: 1 });
    fanOut.card.decide!(true);
    const result = await fanOut.result;
    expect(sent).toEqual(["choir"]);
    expect(result.metadata).toMatchObject({ succeeded: 3, failed: 0 });
    expect(result.output).not.toContain("abandoned");
  }, 30_000);

  it("does not keep a slow one beside it that asked nobody, and says that each of them is over", async () => {
    const fanOut = handOut("alpha", "beta", "slow", "sender");
    await vi.waitFor(() => expect(fanOut.card.decide).toBeDefined(), { timeout: 10_000 });
    // Stopped after the grace period, while the letter still waits for its yes.
    await vi.waitFor(() => expect(fanOut.events).toContain("slow ended"), { timeout: 10_000 });
    expect(fanOut.isBack()).toBe(false);

    fanOut.card.decide!(true);
    const result = await fanOut.result;
    expect(result.output).toContain("**[slow]** (failed): abandoned");
    expect(result.metadata).toMatchObject({ succeeded: 3, failed: 1 });
    expect([...fanOut.events].sort()).toEqual([
      "alpha completed", "alpha started", "beta completed", "beta started",
      "sender completed", "sender started", "slow ended", "slow started",
    ]);
  }, 30_000);
});
