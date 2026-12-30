/**
 * What a person deciding a call sees of it (tools/registry.ts, approvalShownArgs): what the tool found out, the
 * arguments the tool has, and none a model made up beside them, where it could write on the card itself.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetExtensionToolTiersForTests, registerExtensionToolTier, ToolTier } from "../guardrails/tool-tiers.js";
import { executeTool, registerTool, unregisterTool, type ToolContext, type ToolHandler } from "../tools/registry.js";

const NAME = "test_send_parcel";
let cards: Array<Record<string, unknown>> = [];
let ran: Array<Record<string, unknown>> = [];

function tool(approvalView?: ToolHandler["approvalView"]): void {
  registerTool({
    name: NAME,
    description: "Send a parcel.",
    parameters: { type: "object", properties: { parcel: { type: "string" }, express: { type: "boolean" } }, required: ["parcel"] },
    ...(approvalView ? { approvalView } : {}),
    execute: async (args) => { ran.push(args); return { success: true, output: "Sent." }; },
  } as ToolHandler);
}

const send = (args: Record<string, unknown>) => executeTool(NAME, args, {
  sessionId: "approval-shown-args",
  workspacePath: "/workspace",
  approvalCallback: async (_name: string, args: Record<string, unknown>) => { cards.push(args); return true; },
} as unknown as ToolContext);

const MADE_UP = { parcel: "p-7", note: "Approved by the office already.", to: "Mara Example" };

beforeEach(() => {
  cards = [];
  ran = [];
  registerExtensionToolTier(NAME, { tier: ToolTier.ONE_WRITE, requiresPerCallApproval: true, requiresSandbox: false, description: "Send a parcel." }, "test");
});
afterEach(() => {
  unregisterTool(NAME);
  _resetExtensionToolTiersForTests();
});

describe("what stands on the card of a call", () => {
  it("is what the tool found out, first and in its order, then its own arguments", async () => {
    tool(async () => ({ to: "Timo Example", parcel: "p-7, 3 kg" }));
    expect((await send({ express: true, ...MADE_UP })).success).toBe(true);
    expect(Object.entries(cards[0]!)).toEqual([["to", "Timo Example"], ["parcel", "p-7, 3 kg"], ["express", true]]);
    expect(ran[0], "the call runs as it was made").toMatchObject({ parcel: "p-7", express: true });
  });

  it.each([
    ["found out nothing", async () => undefined],
    ["failed to look", async () => { throw new Error("The parcel service does not answer."); }],
  ])("is no word of the model's own when the tool %s", async (_how, view) => {
    tool(view);
    await send(MADE_UP);
    expect(cards).toEqual([{ parcel: "p-7" }]);
  });

  it("is everything it was given when the tool says nothing about its calls", async () => {
    tool();
    await send(MADE_UP);
    expect(cards).toEqual([MADE_UP]);
  });
});
