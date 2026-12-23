/**
 * The turn is what tells the desk what the user wrote earlier in the conversation (turn-prepare.ts).
 * The field is optional: without it everything compiles and passes, and someone who has said Sie all
 * along is answered "Dir auch!" when they write "Schönen Abend noch!".
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const completeMock = vi.hoisted(() => vi.fn());

vi.mock("../providers/index.js", () => {
  const provider = { complete: (...args: unknown[]) => completeMock(...args), isHealthy: () => true };
  return {
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => provider,
    createChatProvider: () => provider,
    tierModelDefaults: () => ({}),
  };
});
vi.mock("../audit/logger.js", () => ({ logAudit: vi.fn() }));

import { buildFormOfAddressMessages } from "../agent/receptionist.js";
import { AgentSession } from "../agent/session.js";
import { prepareReceptionistFastLane } from "../agent/turn-prepare.js";
import { getConfig } from "../config/loader.js";

const workspaceBefore = getConfig().workspacePath;
const receptionistBefore = getConfig().receptionist;
const dirs: string[] = [];
afterEach(() => {
  getConfig().workspacePath = workspaceBefore;
  getConfig().receptionist = receptionistBefore;
  completeMock.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One small-talk turn after "Können Sie …"; returns what the form-of-address question was shown. */
async function turnAfterSie(userWords: string | undefined): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "recept-form-"));
  dirs.push(root);
  getConfig().workspacePath = root;
  getConfig().receptionist = { ...receptionistBefore, enabled: true };
  const asked: string[] = [];
  completeMock.mockImplementation(async (messages: Array<{ content: string }>) => {
    const isForm = messages[0]!.content === buildFormOfAddressMessages("x", ["x"])[0]!.content;
    if (isForm) asked.push(messages[1]!.content);
    return { content: isForm ? "EARLIER: FORMAL\nLAST: NONE" : "Ihnen auch!", tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" };
  });
  const session = new AgentSession({ channel: "webchat", systemPrompt: "test" });
  session.addMessage({
    role: "user", content: "Können Sie mir das Protokoll zusammenfassen?",
    metadata: { displayContent: "Können Sie mir --auto das Protokoll zusammenfassen?" },
  });
  session.addMessage({ role: "assistant", content: "Das Protokoll ist zusammengefasst." });
  session.addMessage({ role: "user", content: "Schönen Abend noch!" });
  const output = await prepareReceptionistFastLane({
    eligible: true, userMessage: "Schönen Abend noch!", signal: new AbortController().signal,
    opts: { session, userMessage: "Schönen Abend noch!", ...(userWords !== undefined ? { userWords } : {}) },
    session, guardrailEvents: [], turnStartedAt: Date.now(),
  });
  expect(output?.response).toBe("Ihnen auch!");
  return asked;
}

describe("the desk on a turn of a conversation under way", () => {
  it("is asked about the user's earlier messages, the current one apart", async () => {
    expect(await turnAfterSie("Schönen Abend noch!")).toEqual(["EARLIER MESSAGES:\n1. Können Sie mir das Protokoll zusammenfassen?\n\nLAST MESSAGE:\nSchönen Abend noch!"]);
  });

  it("is not asked in a turn no person opened: the earlier messages are templates", async () => {
    expect(await turnAfterSie(undefined)).toEqual([]);
  });
});
