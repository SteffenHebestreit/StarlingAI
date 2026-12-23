import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunTurnOptions, TurnOutput } from "../agent/turn-types.js";

const runTurnMock = vi.hoisted(() => vi.fn<(opts: RunTurnOptions) => Promise<TurnOutput>>());

// The turn is stubbed: what these pin is what the gateway hands it.
vi.mock("../agent/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/runtime.js")>()),
  runTurn: runTurnMock,
}));

/** chat.send's `spoken` and `heardReply` reach the turn as RunTurnOptions.spoken (agent/spoken-turn.ts). */
describe("chat.send spoken", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-rpc-spoken-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      gateway: { jwtSecret: "t".repeat(32), turnTimeoutMs: 30_000 },
      workspacePath: tempDir,
      scenes: { timetable: { description: "Reads a timetable", task: "Read the timetable of {{place}}." } },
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

  it("tells the turn that the person spoke, and what they had heard of the last answer", async () => {
    expect((await send({ spoken: true, heardReply: "Der Bus fährt um" })).spoken).toEqual({ heardReply: "Der Bus fährt um" });
  });

  it("tells it so without an interruption too", async () => {
    expect((await send({ spoken: true })).spoken).toEqual({});
  });

  it("leaves a typed message as it was, whatever else the client sends", async () => {
    expect(await send({ heardReply: "Der Bus fährt um" })).not.toHaveProperty("spoken");
  });

  it("does not call a scene's template spoken", async () => {
    const opts = await send({ message: "/run timetable place=Moosgrund", spoken: true });
    expect(opts.userMessage).toContain("Read the timetable of Moosgrund.");
    expect(opts).not.toHaveProperty("spoken");
  });
});
