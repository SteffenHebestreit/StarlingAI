import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The credential store fixes its file from SAI_CRED_STORE when it loads, and the browser logins are
// sealed with its key: the store, the master key, the per-user state and the config all point at a
// temp directory before anything imports them.
const fixture = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
  const os = process.getBuiltinModule("node:os") as typeof import("node:os");
  const path = process.getBuiltinModule("node:path") as typeof import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sai-browser-isolation-"));
  process.env["SAI_CRED_STORE"] = path.join(dir, "store", "credentials.enc");
  process.env["SAI_MASTER_KEY"] = "b".repeat(32);
  process.env["SAI_USER_MEMORY_PATH"] = path.join(dir, "state");
  process.env["SAI_CONFIG_PATH"] = path.join(dir, "starlingai.json");
  return { dir, configPath: path.join(dir, "starlingai.json"), stateDir: path.join(dir, "state") };
});

// A fake Playwright MCP server per connect. Each holds a storage state of its own, as a browser
// context does: the run-code tool reads it out (page.context().storageState()) and puts one back
// (setStorageState(<json>)), browser_close empties it, as closing an isolated context's last tab
// does, and a call the test sets to fail empties it too, as a browser that went away leaves it.
const fake = vi.hoisted(() => {
  type State = { cookies: Array<Record<string, unknown>>; origins: unknown[] };
  type Connection = {
    id: number;
    args: string[];
    state: State;
    dead: boolean;
    failNext?: string;
    hold?: Promise<void>;
    tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    client: { callTool: (input: { name: string; arguments: Record<string, unknown> }) => Promise<unknown> };
    disconnect: () => Promise<void>;
  };
  const TOOLS = ["browser_navigate", "browser_snapshot", "browser_evaluate", "browser_run_code_unsafe", "browser_close", "browser_tabs"];
  const made: Connection[] = [];
  const log: string[] = [];
  const empty = (): State => ({ cookies: [], origins: [] });
  async function connect(_serverName: string, config: { args?: string[] }): Promise<Connection> {
    const conn: Connection = {
      id: made.length + 1,
      args: [...(config.args ?? [])],
      state: empty(),
      dead: false,
      tools: TOOLS.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
      client: {
        callTool: async (input) => {
          // The MCP client's words for a call made after the connection was lost; one lost during a call
          // is "Connection closed" (mcp-reconnect-rebridge.test.ts).
          if (conn.dead) throw new Error("Not connected");
          if (conn.hold) await conn.hold;
          if (input.name === "browser_run_code_unsafe") {
            const code = String(input.arguments["code"]);
            const restoring = /setStorageState\(([\s\S]*)\); return "restored"; \}$/.exec(code);
            if (restoring) {
              conn.state = JSON.parse(restoring[1]!) as State;
              log.push(`#${conn.id} restore`);
              return { content: [{ type: "text", text: "### Result\n\"restored\"\n### Ran Playwright code\n```js\n...\n```" }] };
            }
            log.push(`#${conn.id} save`);
            return { content: [{ type: "text", text: `### Result\n${JSON.stringify(conn.state)}\n### Ran Playwright code\n\`\`\`js\n...\n\`\`\`` }] };
          }
          log.push(`#${conn.id} ${input.name}`);
          if (conn.failNext) {
            const message = conn.failNext;
            conn.failNext = undefined;
            conn.state = empty();
            throw new Error(message);
          }
          if (input.name === "browser_close") conn.state = empty();
          return { content: [{ type: "text", text: "done" }] };
        },
      },
      disconnect: async () => {
        log.push(`#${conn.id} disconnect`);
      },
    };
    made.push(conn);
    return conn;
  }
  return { made, log, connect, empty };
});

vi.mock("../mcp/client.js", () => ({
  connectMcpServer: vi.fn(async (serverName: string, config: { args?: string[] }) => fake.connect(serverName, config)),
  cleanupConfiguredDockerMcpContainers: vi.fn(async () => {}),
}));

import * as registry from "../mcp/registry.js";
import * as pool from "../mcp/browser-pool.js";
import { getTool } from "../tools/registry.js";
import { callPlaywrightTool } from "../tools/multimodal.js";
import { withSharedBrowserPage } from "../tools/web.js";
import { resetConfigForTests } from "../config/loader.js";
import { openWithStoreKey } from "../credentials/store.js";
import { currentRequestContext, runWithRequestContext } from "../runtime/request-context.js";
import type { Identity } from "../runtime/accounts.js";

const ALICE: Identity = { userId: "alice", account: "alice-0a1b2c3d4e5f6071" };
const BOB: Identity = { userId: "bob", account: "bob-8a9b0c1d2e3f4051" };
const CAROL: Identity = { userId: "carol", account: "carol-1122334455667788" };
const DAVE: Identity = { userId: "dave", account: "dave-99aabbccddeeff00" };
const ALICE_LOGIN = {
  cookies: [{ name: "sid", value: "alice-session-token", domain: "shop.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
  origins: [{ origin: "https://shop.example.com", localStorage: [{ name: "cart", value: "alice-cart" }] }],
};
const ctx = { sessionId: "session-browser-isolation", workspacePath: "/workspace" };
const MINUTE = 60_000;

type Settings = { browser?: Record<string, unknown>; auth?: Record<string, unknown>; server?: Record<string, unknown> };
function writeConfig({ browser, auth = { enabled: true }, server }: Settings = {}): void {
  writeFileSync(fixture.configPath, JSON.stringify({
    ...(browser ? { browser } : {}),
    auth,
    mcp: {
      autoReconnect: true,
      servers: {
        playwright: server ?? { transport: "stdio", command: "echo", args: ["--cdp-endpoint", "http://browser-vnc.test:9222"], autoStart: true },
      },
    },
  }), "utf8");
  resetConfigForTests();
}
const perUser = (extra: Record<string, unknown> = {}) => writeConfig({ browser: { isolation: "per-user", ...extra } });

const as = <T>(who: Identity | undefined, fn: () => T): T => runWithRequestContext(who ? { identity: who } : {}, fn);
/** The context a sub-agent run sets up inside its parent's (agent/sub-agent.ts): the parent's identity, its own attribution. */
const inSubAgent = <T>(fn: () => Promise<T>): Promise<T> => runWithRequestContext(
  { ...(currentRequestContext() ?? {}), agentName: "browser_agent", callSite: "sub_agent", sessionId: undefined },
  async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return fn();
  },
);
const shared = () => registry.getMcpConnections().get("playwright") as unknown as (typeof fake.made)[number];
const latest = () => fake.made[fake.made.length - 1]!;
const callsOn = (conn: { id: number }) => fake.log.filter((line) => line.startsWith(`#${conn.id} `));
const bridged = (tool: string) => {
  const handler = getTool(`mcp__playwright__${tool}`);
  if (!handler) throw new Error(`mcp__playwright__${tool} is not registered`);
  return handler.execute({}, ctx);
};
const statePath = (who: Identity) => join(fixture.stateDir, "users", who.account!, "browser", "storage-state.enc");
/** A call that waits until the test lets it finish. */
const hold = (conn: (typeof fake.made)[number]) => {
  let release!: () => void;
  conn.hold = new Promise<void>((resolve) => { release = resolve; });
  return () => { conn.hold = undefined; release(); };
};

describe("browser.isolation gives each signed-in person a browser context of their own", () => {
  beforeAll(() => {
    writeConfig();
  });

  beforeEach(async () => {
    writeConfig();
    await registry.syncMcpServers();
    fake.log.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const conn of fake.made) {
      conn.hold = undefined;
      conn.dead = false;
      conn.failNext = undefined;
    }
    await pool.drainBrowserContextPool();
    rmSync(join(fixture.stateDir, "users"), { recursive: true, force: true });
  });

  afterAll(async () => {
    await registry.shutdownMcpServers();
    for (const key of ["SAI_CRED_STORE", "SAI_MASTER_KEY", "SAI_USER_MEMORY_PATH", "SAI_CONFIG_PATH"]) delete process.env[key];
    rmSync(fixture.dir, { recursive: true, force: true });
  });

  it("keeps the one shared connection for everyone by default, and starts nothing else", async () => {
    const before = fake.made.length;
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    await as(BOB, () => callPlaywrightTool("browser_snapshot", {}));
    await as(BOB, () => bridged("browser_snapshot"));

    expect(fake.made.length).toBe(before);
    expect(callsOn(shared())).toEqual([`#${shared().id} browser_snapshot`, `#${shared().id} browser_snapshot`, `#${shared().id} browser_snapshot`]);
    expect(pool.browserContextPoolStatus()).toEqual([]);
  });

  it("starts a server of their own, with --isolated, for each person, and the shared one keeps its args", async () => {
    perUser();
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const alice = latest();
    await as(BOB, () => callPlaywrightTool("browser_snapshot", {}));
    const bob = latest();
    await as(ALICE, () => callPlaywrightTool("browser_navigate", { url: "https://shop.example.com/" }));

    expect(alice.id).not.toBe(bob.id);
    expect(alice.args).toEqual(["--cdp-endpoint", "http://browser-vnc.test:9222", "--isolated"]);
    expect(bob.args).toEqual(alice.args);
    expect(shared().args).toEqual(["--cdp-endpoint", "http://browser-vnc.test:9222"]);
    expect(callsOn(alice)).toEqual([`#${alice.id} browser_snapshot`, `#${alice.id} browser_navigate`]);
    expect(callsOn(bob)).toEqual([`#${bob.id} browser_snapshot`]);
    expect(callsOn(shared())).toEqual([]);
    expect(pool.browserContextPoolStatus().map((entry) => entry.account).sort()).toEqual([ALICE.account, BOB.account]);
  });

  it("keeps the shared connection for work that runs for nobody, and for one operator with auth off", async () => {
    perUser();
    await callPlaywrightTool("browser_snapshot", {});
    await as(undefined, () => callPlaywrightTool("browser_snapshot", {}));
    expect(callsOn(shared())).toHaveLength(2);

    writeConfig({ browser: { isolation: "per-user" }, auth: { enabled: false } });
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    expect(callsOn(shared())).toHaveLength(3);
    expect(pool.browserContextPoolStatus()).toEqual([]);
  });

  it("finds the person's browser when a bridged tool, registered once, is called from inside their sub-agent run", async () => {
    perUser();
    const aliceRun = as(ALICE, () => inSubAgent(() => bridged("browser_snapshot")));
    const bobRun = as(BOB, () => inSubAgent(() => bridged("browser_snapshot")));
    expect(await aliceRun).toMatchObject({ success: true });
    expect(await bobRun).toMatchObject({ success: true });
    const [alice, bob] = pool.browserContextPoolStatus().map((entry) => entry.account);
    expect([alice, bob].sort()).toEqual([ALICE.account, BOB.account]);
    // Each run's call went to a pooled server of its own, none to the shared one.
    const pooled = fake.log.filter((line) => line.endsWith(" browser_snapshot")).map((line) => line.split(" ")[0]);
    expect(new Set(pooled).size).toBe(2);
    expect(pooled).not.toContain(`#${shared().id}`);

    // The gateway's own browser tools resolve it the same way, at the call.
    fake.log.length = 0;
    await as(BOB, () => inSubAgent(() => callPlaywrightTool("browser_evaluate", { function: "() => 1" })));
    expect(fake.log).toHaveLength(1);
    expect(fake.log[0]).toMatch(/^#\d+ browser_evaluate$/);
    expect(fake.log[0]).not.toBe(`#${shared().id} browser_evaluate`);
    expect(pooled).toContain(fake.log[0]!.split(" ")[0]);
  });

  it("refuses work whose owner cannot be told, rather than hand it the shared browser", async () => {
    writeConfig({
      browser: { isolation: "per-user" },
      auth: { enabled: true, users: [{ username: "alice", passwordHash: `$2a$12$${"x".repeat(53)}` }] },
    });
    await expect(as({ userId: "alice" }, () => callPlaywrightTool("browser_snapshot", {}))).rejects.toThrow(/whose it is cannot be told/);
    expect(await as({ userId: "alice" }, () => bridged("browser_snapshot"))).toMatchObject({ success: false, error: expect.stringMatching(/whose it is cannot be told/) });
    expect(callsOn(shared())).toEqual([]);
  });

  it("refuses a playwright server it cannot start with --isolated itself", async () => {
    writeConfig({ browser: { isolation: "per-user" }, server: { transport: "http", url: "http://playwright.test/mcp", autoStart: true } });
    await registry.syncMcpServers();
    fake.log.length = 0;
    await expect(as(ALICE, () => callPlaywrightTool("browser_snapshot", {}))).rejects.toThrow(/needs a playwright MCP server the gateway starts itself/);
    expect(fake.log).toEqual([]);
  });

  it("closes a context idle past browser.idleMinutes, saving its logins first; one held or busy stays open", async () => {
    perUser({ idleMinutes: 10 });
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const alice = latest();
    alice.state = structuredClone(ALICE_LOGIN);

    expect(await pool.reapIdleBrowserContexts(Date.now() + 9 * MINUTE)).toBe(0);
    expect(await pool.reapIdleBrowserContexts(Date.now() + 11 * MINUTE)).toBe(1);
    expect(callsOn(alice).slice(-2)).toEqual([`#${alice.id} save`, `#${alice.id} disconnect`]);
    expect(pool.browserContextPoolStatus()).toEqual([]);

    // A person working in the window (request_human_assist) holds it open however long they take.
    await as(BOB, () => callPlaywrightTool("browser_snapshot", {}));
    const bob = latest();
    const endHold = as(BOB, () => pool.holdCallerBrowserContext());
    expect(await pool.reapIdleBrowserContexts(Date.now() + 60 * MINUTE)).toBe(0);
    endHold();
    expect(await pool.reapIdleBrowserContexts(Date.now() + 11 * MINUTE)).toBe(1);
    expect(callsOn(bob).at(-1)).toBe(`#${bob.id} disconnect`);

    // So does a call still running.
    await as(CAROL, () => callPlaywrightTool("browser_snapshot", {}));
    const carol = latest();
    const finish = hold(carol);
    const running = as(CAROL, () => callPlaywrightTool("browser_snapshot", {}));
    expect(await pool.reapIdleBrowserContexts(Date.now() + 60 * MINUTE)).toBe(0);
    finish();
    await running;
    expect(callsOn(carol)).not.toContain(`#${carol.id} disconnect`);
  });

  it("runs at most browser.maxContexts: the one idle the longest makes room, and when all are busy the call fails", async () => {
    perUser({ maxContexts: 2 });
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const alice = latest();
    alice.state = structuredClone(ALICE_LOGIN);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await as(BOB, () => callPlaywrightTool("browser_snapshot", {}));
    const bob = latest();

    await as(CAROL, () => callPlaywrightTool("browser_snapshot", {}));
    const carol = latest();
    expect(callsOn(alice).slice(-2)).toEqual([`#${alice.id} save`, `#${alice.id} disconnect`]);
    expect(callsOn(bob)).not.toContain(`#${bob.id} disconnect`);
    expect(callsOn(carol)).toEqual([`#${carol.id} browser_snapshot`]);
    expect(pool.browserContextPoolStatus().map((entry) => entry.account).sort()).toEqual([BOB.account, CAROL.account]);

    const releaseBob = hold(bob);
    const releaseCarol = hold(carol);
    const busy = [as(BOB, () => callPlaywrightTool("browser_snapshot", {})), as(CAROL, () => callPlaywrightTool("browser_snapshot", {}))];
    const started = fake.made.length;
    await expect(as(DAVE, () => callPlaywrightTool("browser_snapshot", {}))).rejects.toThrow(/Every one of the 2 browser contexts \(browser\.maxContexts\) is in use/);
    expect(fake.made.length).toBe(started);
    expect(callsOn(shared())).toEqual([]);
    releaseBob();
    releaseCarol();
    await Promise.all(busy);
  });

  it("keeps a person's logins between uses, sealed, and gives them back to that person only", async () => {
    perUser();
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    latest().state = structuredClone(ALICE_LOGIN);
    await pool.reapIdleBrowserContexts(Date.now() + 11 * MINUTE);

    const file = statePath(ALICE);
    expect(existsSync(file)).toBe(true);
    const sealed = readFileSync(file);
    expect(sealed.toString("latin1")).not.toContain("alice-session-token");
    expect(JSON.parse(openWithStoreKey(sealed))).toEqual(ALICE_LOGIN);

    // Opened again, the context gets them back before the call it was opened for.
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const again = latest();
    expect(callsOn(again)).toEqual([`#${again.id} restore`, `#${again.id} browser_snapshot`]);
    expect(again.state).toEqual(ALICE_LOGIN);

    // Another person's new context starts with nothing of hers.
    await as(BOB, () => callPlaywrightTool("browser_snapshot", {}));
    const bob = latest();
    expect(callsOn(bob)).toEqual([`#${bob.id} browser_snapshot`]);
    expect(bob.state).toEqual(fake.empty());
    expect(existsSync(statePath(BOB))).toBe(false);
  });

  it("saves a little after the calls stop, and before a call that closes the browser, restoring after it", async () => {
    perUser();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const alice = latest();
    alice.state = structuredClone(ALICE_LOGIN);

    await vi.advanceTimersByTimeAsync(pool.SAVE_DELAY_MS - 1_000);
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    await vi.advanceTimersByTimeAsync(pool.SAVE_DELAY_MS - 1_000);
    expect(callsOn(alice)).not.toContain(`#${alice.id} save`);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOn(alice).at(-1)).toBe(`#${alice.id} save`);
    expect(JSON.parse(openWithStoreKey(readFileSync(statePath(ALICE))))).toEqual(ALICE_LOGIN);

    // A login made just before the browser is closed is read out before the close empties it.
    const later = structuredClone(ALICE_LOGIN);
    later.cookies[0]!.value = "alice-session-token-2";
    alice.state = later;
    fake.log.length = 0;
    await as(ALICE, () => callPlaywrightTool("browser_close", {}));
    expect(callsOn(alice)).toEqual([`#${alice.id} save`, `#${alice.id} browser_close`]);
    expect(alice.state).toEqual(fake.empty());
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    expect(callsOn(alice).slice(-2)).toEqual([`#${alice.id} restore`, `#${alice.id} browser_snapshot`]);
    expect(alice.state).toEqual(later);
  });

  it("gives a browser that went away its logins back before the next call, and never saves it while empty", async () => {
    perUser();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const alice = latest();
    alice.state = structuredClone(ALICE_LOGIN);
    await vi.advanceTimersByTimeAsync(pool.SAVE_DELAY_MS + 1_000);
    expect(callsOn(alice).at(-1)).toBe(`#${alice.id} save`);

    alice.failNext = "browserContext.newPage: Target page, context or browser has been closed";
    await expect(as(ALICE, () => callPlaywrightTool("browser_snapshot", {}))).rejects.toThrow(/has been closed/);
    fake.log.length = 0;
    await vi.advanceTimersByTimeAsync(pool.SAVE_DELAY_MS + 1_000);
    expect(fake.log).toEqual([]);
    expect(JSON.parse(openWithStoreKey(readFileSync(statePath(ALICE))))).toEqual(ALICE_LOGIN);

    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    expect(callsOn(alice)).toEqual([`#${alice.id} restore`, `#${alice.id} browser_snapshot`]);
    expect(alice.state).toEqual(ALICE_LOGIN);
  });

  it("starts the person's server again when its connection is gone, with their logins, and sends the call once more", async () => {
    perUser();
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const first = latest();
    first.state = structuredClone(ALICE_LOGIN);
    await pool.reapIdleBrowserContexts(Date.now() + 11 * MINUTE);
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const second = latest();
    second.dead = true;

    const output = await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const third = latest();
    expect(output).toBe("done");
    expect(third.id).not.toBe(second.id);
    expect(callsOn(second).at(-1)).toBe(`#${second.id} disconnect`);
    expect(callsOn(third)).toEqual([`#${third.id} restore`, `#${third.id} browser_snapshot`]);
    expect(third.state).toEqual(ALICE_LOGIN);
    expect(callsOn(shared())).toEqual([]);

    // Two calls that find it gone at once start one new server between them, and both go to it.
    // (Reconnects are throttled per person, 10 s apart: the clock moves on past that first.)
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11_000);
    third.dead = true;
    const before = fake.made.length;
    const both = await Promise.all([
      as(ALICE, () => callPlaywrightTool("browser_snapshot", {})),
      as(ALICE, () => callPlaywrightTool("browser_evaluate", { function: "() => 1" })),
    ]);
    expect(both).toEqual(["done", "done"]);
    expect(fake.made.length).toBe(before + 1);
    expect(callsOn(latest()).filter((line) => !line.endsWith(" restore")).sort()).toEqual([`#${latest().id} browser_evaluate`, `#${latest().id} browser_snapshot`]);
  });

  it("closes every person's context, saved, when the MCP servers are synced", async () => {
    perUser();
    await as(ALICE, () => callPlaywrightTool("browser_snapshot", {}));
    const alice = latest();
    alice.state = structuredClone(ALICE_LOGIN);
    await registry.syncMcpServers();
    expect(callsOn(alice).slice(-2)).toEqual([`#${alice.id} save`, `#${alice.id} disconnect`]);
    expect(pool.browserContextPoolStatus()).toEqual([]);
    expect(existsSync(statePath(ALICE))).toBe(true);
  });

  it("takes each person's page one at a time on its own, where the shared browser takes everyone's in turn", async () => {
    let releaseFirst!: () => void;
    const firstHolds = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const order: string[] = [];
    const holdPage = (who: Identity) => as(who, () => withSharedBrowserPage(async () => { order.push(`${who.userId} in`); await firstHolds; order.push(`${who.userId} out`); }));
    const quickPage = (who: Identity) => as(who, () => withSharedBrowserPage(async () => { order.push(`${who.userId} quick`); }));

    // Shared: bob's page waits for alice's.
    const sharedFirst = holdPage(ALICE);
    const sharedSecond = quickPage(BOB);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(["alice in"]);
    releaseFirst();
    await Promise.all([sharedFirst, sharedSecond]);
    expect(order).toEqual(["alice in", "alice out", "bob quick"]);

    // Per-user: bob's page does not wait for alice's, and alice's own next page still does.
    perUser();
    order.length = 0;
    let releaseAgain!: () => void;
    const againHolds = new Promise<void>((resolve) => { releaseAgain = resolve; });
    const aliceFirst = as(ALICE, () => withSharedBrowserPage(async () => { order.push("alice in"); await againHolds; order.push("alice out"); }));
    const aliceSecond = quickPage(ALICE);
    const bobPage = quickPage(BOB);
    await bobPage;
    expect(order).toEqual(["alice in", "bob quick"]);
    releaseAgain();
    await Promise.all([aliceFirst, aliceSecond]);
    expect(order).toEqual(["alice in", "bob quick", "alice out", "alice quick"]);
  });
});
