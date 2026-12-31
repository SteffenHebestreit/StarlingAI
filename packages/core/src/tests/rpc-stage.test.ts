import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunTurnOptions, TurnOutput } from "../agent/turn-types.js";

const runTurnMock = vi.hoisted(() => vi.fn<(opts: RunTurnOptions) => Promise<TurnOutput>>());
const stageOpened = vi.hoisted(() => vi.fn());

// The turn is stubbed: what these pin is what the gateway hands it.
vi.mock("../agent/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/runtime.js")>()),
  runTurn: runTurnMock,
}));
vi.mock("../agent/cache-warmer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/cache-warmer.js")>()),
  markStageOpen: stageOpened,
}));

/** chat.send's `stage` reaches the turn as RunTurnOptions.stage, with what the conversation has shown (agent/stage.ts). */
describe("chat.send stage", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-rpc-stage-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      gateway: { jwtSecret: "t".repeat(32), turnTimeoutMs: 30_000 },
      workspacePath: tempDir,
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
  });

  afterEach(async () => {
    runTurnMock.mockReset();
    const [session, configLoader] = await Promise.all([import("../agent/session.js"), import("../config/loader.js")]);
    for (const active of session.getAllSessions()) session.endSession(active.id);
    configLoader.resetConfigForTests();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  /** Sends one chat message with these extra params and returns the options its turn started with. */
  async function send(params: Record<string, unknown>): Promise<RunTurnOptions> {
    const [{ RpcConnection }, session] = await Promise.all([import("../gateway/rpc.js"), import("../agent/session.js")]);
    const chat = session.createSession({ channel: "webchat", userId: "mira" });
    chat.addMessage({ role: "user", content: "Welche Mails sind neu?" });
    chat.addMessage({ role: "tool", content: "Shown as st3.", metadata: { stageSurface: { id: "st3", kind: "table", title: "Mails", rows: [["Rechnung"]] } } });
    chat.addMessage({ role: "assistant", content: "Eine neue Mail." });
    runTurnMock.mockResolvedValue({
      response: "Um neun.", toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, blocked: false,
    });
    const connection = new RpcConnection({ readyState: 1, send: () => {} } as never, "mira", "operator");
    await connection.handleMessage(JSON.stringify({
      id: "send-1", method: "chat.send", params: { sessionId: chat.id, requestId: "req-1", message: "Wann fährt der Bus nach Moosgrund?", ...params },
    }));
    await vi.waitFor(() => expect(runTurnMock).toHaveBeenCalledTimes(1));
    return runTurnMock.mock.calls[0]![0];
  }

  it("gives the turn a stage on which stands what the last turn showed", async () => {
    const { stage } = await send({ stage: true });
    expect(stage?.guidance()).toContain("On the stage now: st3 table \"Mails\".");
    expect(stage?.put({ kind: "statement", title: "", text: "Hallo" }).surface.id).toBe("st4");
  });

  it("gives a chat none, whatever else its client sends", async () => {
    expect(await send({ stage: "true" })).not.toHaveProperty("stage");
  });

  it("is told by a page that one is open, and has its prompt read ahead", async () => {
    stageOpened.mockReset();
    const { RpcConnection } = await import("../gateway/rpc.js");
    const answers: unknown[] = [];
    const connection = new RpcConnection({ readyState: 1, send: (raw: string) => { answers.push(JSON.parse(raw)); } } as never, "mira", "operator");
    await connection.handleMessage(JSON.stringify({ id: "open-1", method: "stage.open" }));
    expect(answers).toContainEqual(expect.objectContaining({ id: "open-1", ok: true }));
    // For whom: the prompt holds this person's own settings.
    expect(stageOpened.mock.calls).toEqual([[{ userId: "mira" }]]);
  });
});
