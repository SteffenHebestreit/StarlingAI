/**
 * An agent that is to install updates on a linked computer, in its real loop with the real tool: only the model and the app
 * on the computer are scripted.
 *
 * What the person confirms at that computer is their second yes, after the card. A no there takes the tool away for the rest
 * of the run, as a no on the card does. Its result once said that the machine had answered, by which the words of a result are
 * those of a program there: the person got the card and the password dialog again with every further try.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const model = vi.hoisted(() => vi.fn());
vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async completeViaStream(messages: unknown) { return model(messages); }
    async complete(messages: unknown) { return model(messages); }
  },
}));

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const said = (content: string) => ({ content, tool_calls: [], usage, finishReason: "stop" });
const install = (n: number) => ({ content: "", tool_calls: [{ id: `call_${n}`, name: "computer_updates_install", arguments: { computer: "werkstatt", what: ["everything"] } }], usage, finishReason: "tool_calls" });

/** An agent that tries it three times, whatever it is answered. */
async function run({ card, password }: { card: boolean; password: "closed" | "refused" | "late" }) {
  const dir = mkdtempSync(join(tmpdir(), "sai-updates-agent-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    computerUse: { enabled: true },
    subAgents: { computer_use_agent: { description: "Computers", systemPrompt: "Do the task.", tools: ["computer_updates_install", "computer_run_command"], maxIterations: 8 } },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const answers = [install(1), install(2), install(3), said("The updates were not installed.")];
  model.mockImplementation(async () => answers.shift() ?? said("Nothing more."));
  await import("../tools/computer-use.js");
  const store = await import("../agent/linked-computers/store.js");
  store._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
  try {
    const { code } = store.issueLinkCode({ userId: "alice" }) as { code: string };
    const linked = store.redeemLinkCode({ code, name: "werkstatt", platform: "linux" });
    if ("error" in linked) throw new Error(linked.error);
    const { TestApp } = await import("./support/linked-app.js");
    const app = new TestApp(linked.computer.id, { updates: "ask" });
    app.answers = {
      "updates.check": () => ({ found: { plan: "plan-1", packages: [{ name: "vim", from: "1", to: "2", security: false }], keptBack: [], unfinished: false, tooSmall: null, restart: { needed: false, for: [] }, snapshot: null } }),
      "updates.install": () => ({ started: false, password }),
    };
    let cards = 0;
    const [{ runSubAgentWithStats }, { runWithRequestContext }] = await Promise.all([import("../agent/sub-agent.js"), import("../runtime/request-context.js")]);
    const result = await runWithRequestContext({ sender: () => ({ identity: { userId: "alice" }, role: "operator" }) }, () => runSubAgentWithStats({
      agentName: "computer_use_agent", task: "Install the updates on werkstatt.", parentSessionId: "chat-a", workspacePath: dir, userId: "alice",
      approvalCallback: async (_tool, _args, request) => {
        cards += 1;
        if (card) request?.creditsSender?.("operator");
        return card;
      },
    }));
    return { cards, dialogs: app.methods().filter((method) => method === "updates.install").length, declined: result.toolFailures?.map(({ declinedByUser }) => declinedByUser === true) };
  } finally {
    store._setLinkedComputersPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  }
}

afterEach(async () => {
  delete process.env["SAI_CONFIG_PATH"];
  model.mockReset();
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
});

describe("an agent whose updates the person does not want after all", () => {
  it("is not given the tool again after a no on the card", async () => {
    expect(await run({ card: false, password: "closed" })).toEqual({ cards: 1, dialogs: 0, declined: [true] });
  });

  it.each(["closed", "refused", "late"] as const)("nor after a no at the computer: %s", async (password) => {
    expect(await run({ card: true, password })).toEqual({ cards: 1, dialogs: 1, declined: [true] });
  });
});
