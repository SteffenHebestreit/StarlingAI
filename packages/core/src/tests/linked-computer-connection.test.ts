/**
 * The desktop app against the whole gateway: it links itself with a code, connects with its key, is
 * asked something and answers, and removes itself. The routes' own rules are in
 * linked-computers.test.ts; what runs here is what stands in front of them, the gates of /api and the
 * upgrade dispatcher, under multi-user auth.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PRODUCT } from "../product/index.js";
import type { GatewayMessage } from "../agent/linked-computers/protocol.js";
import { testAccount } from "./support/test-account.js";

const CONFIG_PORT = 39_874;
const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_MASTER_KEY", "SAI_CRED_STORE", "SAI_AUDIT_LOG", "SAI_SESSION_STORE"];
const accounts = { olga: testAccount("olga", "operator"), vera: testAccount("vera", "viewer") };

let dir = "";
let base = "";
let port = 0;
let store = "";
let stop: () => Promise<void> = async () => {};
let hub: typeof import("../agent/linked-computers/hub.js").linkedComputerHub;
/** Forget what was read of the list, as a gateway does that just started. */
let forgetList: () => void;
let tokenOf: (name: keyof typeof accounts) => Promise<string>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "starlingai-linked-connection-"));
  store = join(dir, "linked-computers.json");
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    gateway: { port: CONFIG_PORT, jwtSecret: "j".repeat(40) },
    workspacePath: dir,
    auth: { enabled: true, users: Object.values(accounts).map((account) => account.record) },
    computerUse: { enabled: true },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  process.env["SAI_MASTER_KEY"] = "m".repeat(32);
  process.env["SAI_CRED_STORE"] = join(dir, PRODUCT.stateDirName, "credentials.enc");
  process.env["SAI_AUDIT_LOG"] = join(dir, "audit.jsonl");
  process.env["SAI_SESSION_STORE"] = join(dir, "sessions.json");

  // The configured port becomes an ephemeral one on 127.0.0.1: a test puts no gateway on the network.
  let server: net.Server | undefined;
  const listen = net.Server.prototype.listen as (...args: unknown[]) => net.Server;
  const spy = vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
    if (args[0] !== CONFIG_PORT) return listen.apply(this, args);
    server = this;
    return listen.call(this, 0, "127.0.0.1", args.find((arg) => typeof arg === "function"));
  } as typeof net.Server.prototype.listen);

  const { createGateway } = await import("../gateway/index.js");
  const auth = await import("../gateway/auth.js");
  ({ linkedComputerHub: hub } = await import("../agent/linked-computers/hub.js"));
  const { _setLinkedComputersPathForTests } = await import("../agent/linked-computers/store.js");
  forgetList = () => _setLinkedComputersPathForTests(store);
  forgetList();
  tokenOf = (name) => auth.createToken(name, accounts[name].claims);
  const gateway = createGateway();
  await gateway.start();
  spy.mockRestore();
  const address = server?.address() as AddressInfo | null | undefined;
  if (!address || address.address !== "127.0.0.1") throw new Error("the gateway did not listen on loopback");
  port = address.port;
  base = `http://127.0.0.1:${port}`;
  stop = () => gateway.stop();
}, 90_000);

afterAll(async () => {
  await stop();
  await (await import("../audit/logger.js")).flushAuditLog();
  (await import("../agent/linked-computers/store.js"))._setLinkedComputersPathForTests(null);
  (await import("../config/loader.js")).resetConfigForTests();
  (await import("../gateway/auth.js")).resetAuthStateForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, bearer?: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) as Record<string, unknown> };
}

async function link(name: string): Promise<{ id: string; key: string }> {
  const { status, json } = await call("POST", "/api/computers/codes", await tokenOf("olga"));
  expect(status).toBe(200);
  const linked = await call("POST", "/api/computers/link", undefined, { code: json["code"], name, platform: "linux" });
  expect(linked.status).toBe(200);
  return linked.json as { id: string; key: string };
}

/** The app: opens the connection, introduces itself and answers a command with its text. */
function connect(bearer: string | undefined, query = ""): Promise<{ refused?: number; ws?: WebSocket }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/computer${query}`, bearer ? { headers: { Authorization: `Bearer ${bearer}` } } : {});
  ws.on("message", (data) => {
    const message = JSON.parse(String(data)) as GatewayMessage;
    if (message.type !== "request") return;
    ws.send(JSON.stringify({ type: "response", id: message.id, ok: true, result: { exitCode: 0, stdout: (message.params as { command: string }).command, stderr: "", truncated: false, timedOut: false } }));
  });
  return new Promise((resolve) => {
    ws.on("unexpected-response", (_req, res) => { resolve({ refused: res.statusCode }); ws.terminate(); });
    ws.on("error", () => { /* settled by unexpected-response */ });
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "hello", protocol: 1, appVersion: "1.0.0", abilities: { screen: true, input: false, commands: true }, stopped: false }));
      resolve({ ws });
    });
  });
}

const closeCode = (ws: WebSocket): Promise<number> => new Promise((resolve) => ws.on("close", (code) => resolve(code)));

describe("the desktop app against the whole gateway", () => {
  it("links with a code alone, connects with its key and answers what it is asked", async () => {
    const computer = await link("Laptop");
    const { ws } = await connect(computer.key);
    await vi.waitFor(() => expect(hub.status(computer.id)).toMatchObject({ online: true, abilities: { screen: true, input: false, commands: true } }));
    await expect(hub.request(computer.id, "command.run", { command: "df -h", timeoutMs: 5_000 })).resolves.toMatchObject({ stdout: "df -h", exitCode: 0 });

    const list = await call("GET", "/api/computers", await tokenOf("olga"));
    expect(list.json["computers"]).toMatchObject([{ id: computer.id, name: "Laptop", online: true, mine: true }]);

    // The computer removes itself: its key is no session token, and the route takes it all the same.
    const closed = closeCode(ws!);
    expect((await call("DELETE", "/api/computers/self", computer.key)).status).toBe(200);
    expect(await closed).toBe(4401);
    expect(await connect(computer.key)).toEqual({ refused: 401 });
  });

  it("opens the connection to a computer's key only, and the key opens nothing else", async () => {
    const computer = await link("Desk");
    expect(await connect(undefined)).toEqual({ refused: 401 });
    expect(await connect(await tokenOf("olga"))).toEqual({ refused: 401 });
    // Not from the address either, where a proxy's log would keep it.
    expect(await connect(undefined, `?token=${encodeURIComponent(computer.key)}`)).toEqual({ refused: 401 });
    for (const path of ["/api/computers", "/api/a2a/status", "/api/computer-sessions/config"]) {
      expect((await call("GET", path, computer.key)).status, path).toBe(401);
    }
    expect((await call("DELETE", `/api/computers/${computer.id}`, computer.key)).status).toBe(401);
    expect((await call("POST", "/api/computers/codes", computer.key)).status).toBe(401);
  });

  it("gives a viewer no code: whoever may not start a run has no use for a linked computer", async () => {
    expect((await call("POST", "/api/computers/codes", await tokenOf("vera"))).status).toBe(403);
  });

  it("does not tell the app that it was removed when the list cannot be read", async () => {
    const computer = await link("Server room");
    const kept = readFileSync(store, "utf8");
    writeFileSync(store, "{ not json", "utf8");
    forgetList();
    try {
      expect(await connect(computer.key)).toEqual({ refused: 503 });
    } finally {
      writeFileSync(store, kept, "utf8");
    }
    const { ws } = await connect(computer.key);
    expect(ws).toBeDefined();
    // The gateway's end reaches the app as a restart: it comes back by itself.
    await vi.waitFor(() => expect(hub.status(computer.id).online).toBe(true));
    const closed = closeCode(ws!);
    hub.shutdown();
    expect(await closed).toBe(1012);
  });
});
