import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fake MCP client: each connect makes a new connection with its own number, listing the tools
// the test queued for that server (or the server's usual ones), and a connection the test marks
// dead throws on every call, as a client whose server went away does. A disconnect the test holds
// waits until the test lets it finish, as closing a docker server's container takes a while.
const fake = vi.hoisted(() => {
  const USUAL: Record<string, string[]> = {
    playwright: ["browser_navigate", "browser_snapshot", "browser_screenshot", "browser_evaluate"],
    reader: ["read_page", "list_pages", "send_page"],
  };
  // The tools that say of themselves that they only read.
  const READS = new Set(["browser_snapshot", "browser_take_screenshot", "read_page", "list_pages"]);
  type Connection = {
    id: number;
    serverName: string;
    /** What a call throws once the connection is dead. */
    dead?: Error;
    tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; repeatable?: boolean }>;
    client: { callTool: (input: { name: string; arguments: Record<string, unknown> }) => Promise<unknown> };
    disconnect: () => Promise<void>;
    disconnects: number;
    disconnectHolds: Array<() => Promise<void>>;
  };
  const made: Connection[] = [];
  const calls: string[] = [];
  const answers: Record<string, string> = {};
  const queued: Record<string, Array<() => Promise<string[]>>> = {};
  /** What the next connections made die of at once. */
  const dying: Error[] = [];
  async function connect(serverName: string): Promise<Connection> {
    const next = queued[serverName]?.shift();
    const toolNames = next ? await next() : USUAL[serverName]!;
    const conn: Connection = {
      id: made.length + 1,
      serverName,
      tools: toolNames.map((name) => ({
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
        ...(READS.has(name) ? { repeatable: true } : {}),
      })),
      client: {
        callTool: async (input) => {
          if (conn.dead) throw conn.dead;
          const url = input.name === "browser_navigate" ? ` ${String(input.arguments["url"])}` : "";
          calls.push(`#${conn.id} ${input.name}${url}`);
          return { content: [{ type: "text", text: answers[input.name] ?? "" }] };
        },
      },
      disconnect: async () => {
        conn.disconnects++;
        await conn.disconnectHolds.shift()?.();
      },
      disconnects: 0,
      disconnectHolds: [],
      dead: dying.shift(),
    };
    made.push(conn);
    return conn;
  }
  return { USUAL, made, calls, answers, queued, dying, connect };
});

vi.mock("../mcp/client.js", () => ({
  connectMcpServer: vi.fn(async (serverName: string) => fake.connect(serverName)),
  cleanupConfiguredDockerMcpContainers: vi.fn(async () => {}),
}));

/**
 * A bridged MCP call that fails reconnects its server (mcp.autoReconnect). The reconnect tore the
 * server down, which unregisters its mcp__<server>__* tools, and set only the new connection: the
 * call it was made for went through, and from then on agents had none of that server's tools until
 * the next sync or a gateway restart.
 */
describe("an MCP server reconnected after a failed call is bridged again", () => {
  const PUBLIC = "http://93.184.215.14";
  const ctx = { sessionId: "session-mcp-reconnect", workspacePath: "/workspace" };
  const tempDir = mkdtempSync(join(tmpdir(), "sai-mcp-reconnect-"));
  const configPath = join(tempDir, "starlingai.json");
  let registry: typeof import("../mcp/registry.js");
  let tools: typeof import("../tools/registry.js");
  let resetConfig: () => void;
  let getStatus: typeof import("../runtime/status.js").getRuntimeStatusSnapshot;
  const mcpStatus = () => getStatus().components.find((component) => component.name === "mcp");
  let clock = Date.UTC(2026, 9, 9, 12);

  const writeConfig = (servers: Record<string, { autoStart: boolean }>, autoReconnect = true) => {
    writeFileSync(configPath, JSON.stringify({
      mcp: {
        autoReconnect,
        servers: Object.fromEntries(Object.entries(servers).map(([name, { autoStart }]) =>
          [name, { transport: "stdio", command: "echo", args: [], autoStart }])),
      },
    }), "utf8");
    resetConfig();
  };
  const usualConfig = () => writeConfig({ playwright: { autoStart: true }, reader: { autoStart: true } });

  /** The bridged tool names registered for `server`, sorted. */
  const bridged = (server: string) =>
    tools.getAllTools().map((tool) => tool.name).filter((name) => name.startsWith(`mcp__${server}__`)).sort();
  const names = (server: string, mcpTools: string[]) => mcpTools.map((tool) => `mcp__${server}__${tool}`).sort();
  const live = (server: string) => registry.getMcpConnections().get(server) as unknown as (typeof fake.made)[number] | undefined;
  const call = (tool: string, args: Record<string, unknown> = {}) => {
    const handler = tools.getTool(tool);
    if (!handler) throw new Error(`${tool} is not registered`);
    return handler.execute(args, ctx);
  };
  /** Marks the server's connection dead, as a crashed or restarted server leaves it. */
  const closed = () => new Error("MCP error -32000: Connection closed");
  const blip = (server: string, error: Error = closed()) => {
    const conn = live(server)!;
    conn.dead = error;
    return conn;
  };
  /** The next connect of `server` waits for `release` and lists the tools given to it. */
  const holdNextConnect = (server: string) => {
    let entered!: () => void;
    let release!: (toolNames: string[]) => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<string[]>((resolve) => { release = resolve; });
    (fake.queued[server] ??= []).push(async () => { entered(); return gate; });
    return { reached, release };
  };
  /** The next disconnect of `conn` waits for `release`. */
  const holdNextDisconnect = (conn: (typeof fake.made)[number]) => {
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    conn.disconnectHolds.push(async () => { entered(); await gate; });
    return { reached, release };
  };
  /** A Playwright MCP answer for a page at `url`. */
  const page = (url: string) => `### Page\n- Page URL: ${url}\n- Page Title: Seite\n### Snapshot\n\`\`\`yaml\n- text: Seite\n\`\`\``;

  beforeAll(async () => {
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    registry = await import("../mcp/registry.js");
    tools = await import("../tools/registry.js");
    ({ resetConfigForTests: resetConfig } = await import("../config/loader.js"));
    ({ getRuntimeStatusSnapshot: getStatus } = await import("../runtime/status.js"));
    // The playwright guard imports the web tools on its first call; load them here, once.
    await import("../tools/web.js");
  });

  beforeEach(async () => {
    // Reconnects are throttled per server; each test starts a minute later.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock += 60_000);
    usualConfig();
    await registry.syncMcpServers();
    fake.calls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of Object.keys(fake.queued)) delete fake.queued[key];
    for (const key of Object.keys(fake.answers)) delete fake.answers[key];
  });

  afterAll(async () => {
    await registry.shutdownMcpServers();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("never bridges the browser tools that hand out cookies or storage, whatever the server lists", async () => {
    // A server started with --caps storage lists them; the next connect of this one does.
    (fake.queued["playwright"] ??= []).push(async () => [
      "browser_navigate", "browser_snapshot", "browser_cookie_get", "browser_cookie_list",
      "browser_localstorage_get", "browser_sessionstorage_list", "browser_storage_state", "browser_set_storage_state",
      "browser_network_state_set",
    ]);
    blip("playwright");

    await call("mcp__playwright__browser_snapshot");

    expect(bridged("playwright")).toEqual(names("playwright", ["browser_navigate", "browser_snapshot", "browser_network_state_set"]));
  });

  it("registers the same tools again on the new connection, with the browser guard on them", async () => {
    const before = bridged("playwright");
    const old = blip("playwright");
    fake.answers["browser_snapshot"] = page(`${PUBLIC}/katalog`);

    const r = await call("mcp__playwright__browser_snapshot");
    expect(r).toMatchObject({ success: true, output: page(`${PUBLIC}/katalog`) });
    const now = live("playwright")!;
    expect(now.id).not.toBe(old.id);
    expect(old.disconnects).toBe(1);
    expect(bridged("playwright")).toEqual(before);

    // The tools registered again call the new connection, and still take the guard: a private
    // address is refused before it is sent, and a private page an answer reports is refused.
    fake.calls.length = 0;
    const refused = await call("mcp__playwright__browser_navigate", { url: "http://10.0.0.5/admin" });
    expect(refused).toMatchObject({ success: false, error: "Refusing to navigate the browser: requesting private/internal network addresses is not allowed." });
    expect(fake.calls).toEqual([]);
    fake.answers["browser_snapshot"] = page("http://10.0.0.5/admin");
    const hidden = await call("mcp__playwright__browser_snapshot");
    expect(hidden.success).toBe(false);
    expect(fake.calls).toEqual([`#${now.id} browser_snapshot`, `#${now.id} browser_navigate about:blank`]);
  });

  it("registers exactly the tools the server lists after a reconnect that changed them", async () => {
    fake.queued["playwright"] = [async () => ["browser_navigate", "browser_snapshot", "browser_evaluate", "browser_tabs"]];
    blip("playwright");

    expect(await call("mcp__playwright__browser_snapshot")).toMatchObject({ success: true });
    expect(bridged("playwright")).toEqual(names("playwright", ["browser_navigate", "browser_snapshot", "browser_evaluate", "browser_tabs"]));

    // The tool the server added is guarded like the others.
    fake.answers["browser_tabs"] = page("http://10.0.0.5/admin");
    expect(await call("mcp__playwright__browser_tabs")).toMatchObject({ success: false });

    // The server's tool list is the new one: a teardown leaves none of them behind.
    vi.setSystemTime(clock += 60_000);
    fake.queued["playwright"] = [async () => { throw new Error("spawn ENOENT"); }];
    blip("playwright");
    expect(await call("mcp__playwright__browser_tabs")).toMatchObject({ success: false });
    expect(bridged("playwright")).toEqual([]);
  });

  it("does not retry a call whose tool the reconnected server no longer lists", async () => {
    fake.queued["reader"] = [async () => ["list_pages"]];
    blip("reader");

    const r = await call("mcp__reader__read_page");
    expect(r).toMatchObject({
      success: false,
      error: "MCP call failed: Error: MCP error -32000: Connection closed. After reconnecting, reader no longer offers read_page.",
    });
    expect(fake.calls).toEqual([]);
    expect(bridged("reader")).toEqual(["mcp__reader__list_pages"]);
  });

  describe("a call that may have been carried out", () => {
    const http = (status: number) => Object.assign(new Error(`Streamable HTTP error: ${status}`), { code: status });
    const network = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

    it.each([
      ["whose connection closed", closed(), "The connection was lost while send_page was at work"],
      ["that ran out of time", Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 }), "send_page gave no result"],
      ["whose answer never came", network("ECONNRESET"), "send_page gave no result"],
      ["that the server failed at", http(502), "send_page gave no result"],
      ["that failed inside the server", Object.assign(new Error("MCP error -32603: Internal error"), { code: -32603 }), "send_page gave no result"],
    ])("is not sent a second time: one %s", async (_which, error, why) => {
      const old = blip("reader", error);
      const r = await call("mcp__reader__send_page");
      expect(r).toMatchObject({ success: false, dispatchUncertain: true });
      expect(r.error).toContain(why);
      expect(r.error).toContain("it may have been carried out");
      expect(fake.calls).toEqual([]);
      // The server is connected again for the next call.
      expect(live("reader")!.id).not.toBe(old.id);
      expect(await call("mcp__reader__send_page")).toMatchObject({ success: true });
    });

    it.each([
      ["no connection was there", new Error("Not connected")],
      ["nothing was listening", network("ECONNREFUSED")],
      ["the restarted server did not know the session", http(404)],
      ["the server refused the request itself", Object.assign(new Error("MCP error -32600: Invalid Request"), { code: -32600 })],
    ])("is sent again where it cannot have been: %s", async (_why, error) => {
      blip("reader", error);
      expect(await call("mcp__reader__send_page")).toMatchObject({ success: true });
      expect(fake.calls).toEqual([`#${live("reader")!.id} send_page`]);
    });

    it("is said to be one also when the second attempt met the same end", async () => {
      blip("reader", new Error("Not connected"));
      fake.dying.push(closed());
      const r = await call("mcp__reader__send_page");
      expect(r).toMatchObject({ success: false, dispatchUncertain: true });
      expect(r.error).toMatch(/^MCP call failed after reconnect: .*it may have been carried out/);
    });
  });

  it("leaves none of the server's tools and no connection when the reconnect fails", async () => {
    fake.queued["reader"] = [async () => { throw new Error("spawn ENOENT"); }];
    const old = blip("reader");
    const playwrightBefore = bridged("playwright");

    const r = await call("mcp__reader__read_page");
    expect(r).toMatchObject({ success: false, error: "MCP call failed: Error: MCP error -32000: Connection closed" });
    expect(bridged("reader")).toEqual([]);
    expect(live("reader")).toBeUndefined();
    expect(old.disconnects).toBe(1);
    expect(bridged("playwright")).toEqual(playwrightBefore);
  });

  it("tries a server that did not come back again later, as one that was missing at boot", async () => {
    // One call that met the calculation service during its restart took its tools away until the next
    // gateway start: the teardown had unregistered them, and only a call of theirs reconnects.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(clock += 60_000);
    fake.queued["reader"] = [async () => { throw new Error("connect ECONNREFUSED"); }];
    blip("reader");
    expect(await call("mcp__reader__read_page")).toMatchObject({ success: false });
    expect(mcpStatus()).toMatchObject({ healthy: false });

    clock += 5 * 60_000;
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
    expect(mcpStatus()).toMatchObject({ healthy: true });
  });

  it("tries it again within the first interval although another server has been failing for long", async () => {
    // One timer serves every missing server. With the one of a server that never came back at five
    // minutes, the calculation service was left out as long after a restart of seconds.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(clock += 60_000);
    const refused = async (): Promise<string[]> => { throw new Error("connect ECONNREFUSED"); };
    await registry.shutdownMcpServers();
    fake.queued["playwright"] = Array.from({ length: 20 }, () => refused);
    await registry.syncMcpServers();
    // Tried again after 0:30, 1:30, 3:30, 7:30, 12:30 and 17:30, and next at 22:30.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    clock += 30 * 60_000;
    expect(bridged("playwright")).toEqual([]);

    fake.queued["reader"] = [refused];
    blip("reader");
    expect(await call("mcp__reader__read_page")).toMatchObject({ success: false });
    expect(bridged("reader")).toEqual([]);
    await vi.advanceTimersByTimeAsync(31_000);

    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
  });

  it("connects one configured server alone, and says when it could not", async () => {
    await registry.shutdownMcpServers();
    const before = fake.made.length;

    expect(await registry.connectConfiguredMcpServer("reader", "for a test")).toBe(true);
    expect(fake.made.slice(before).map((conn) => conn.serverName)).toEqual(["reader"]);
    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
    expect(bridged("playwright")).toEqual([]);

    fake.queued["playwright"] = [async () => { throw new Error("spawn ENOENT"); }];
    expect(await registry.connectConfiguredMcpServer("playwright", "for a test")).toBe(false);
    expect(mcpStatus()).toMatchObject({ healthy: false });
  });

  it("a process with one server connected alone tries that one again, and never starts the others", async () => {
    // The harness lab connects the calculation service and nothing else. One call that met its restart
    // had the lab start the gateway's browser as well, half a minute later (review, 2026-12-22).
    await registry.shutdownMcpServers();
    expect(await registry.connectConfiguredMcpServer("reader", "for a test")).toBe(true);
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(clock += 60_000);
    const before = fake.made.length;
    fake.queued["reader"] = [async () => { throw new Error("connect ECONNREFUSED"); }];
    blip("reader");
    expect(await call("mcp__reader__read_page")).toMatchObject({ success: false });
    clock += 5 * 60_000;
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
    expect(bridged("playwright")).toEqual([]);
    expect(new Set(fake.made.slice(before).map((conn) => conn.serverName))).toEqual(new Set(["reader"]));
    expect(mcpStatus()).toMatchObject({ healthy: true });
  });

  it.each([
    ["no longer starts", { playwright: { autoStart: true }, reader: { autoStart: false } }],
    ["no longer lists", { playwright: { autoStart: true } }],
  ])("does not reconnect a server the config %s, and leaves none of its tools", async (_, servers) => {
    const old = blip("reader");
    const connections = fake.made.length;
    writeConfig(servers);

    expect(await call("mcp__reader__read_page")).toMatchObject({ success: false });
    expect(fake.made.length).toBe(connections);
    expect(bridged("reader")).toEqual([]);
    expect(live("reader")).toBeUndefined();
    expect(old.disconnects).toBe(1);
  });

  it("closes the new connection when the config stopped starting the server while it connected", async () => {
    const held = holdNextConnect("reader");
    blip("reader");
    const pending = call("mcp__reader__read_page");
    await held.reached;
    writeConfig({ playwright: { autoStart: true }, reader: { autoStart: false } });
    held.release(fake.USUAL["reader"]!);

    expect(await pending).toMatchObject({ success: false });
    expect(bridged("reader")).toEqual([]);
    expect(live("reader")).toBeUndefined();
    expect(fake.made.at(-1)!.disconnects).toBe(1);
  });

  it("closes the new connection when a sync connected the server again while it connected", async () => {
    const held = holdNextConnect("reader");
    blip("reader");
    const pending = call("mcp__reader__read_page");
    await held.reached;
    await registry.syncMcpServers();
    const synced = live("reader")!;
    held.release(["read_page"]);

    expect(await pending).toMatchObject({ success: false });
    const late = fake.made.at(-1)!;
    expect(late).toMatchObject({ serverName: "reader", disconnects: 1 });
    expect(late.tools.map((tool) => tool.name)).toEqual(["read_page"]);
    expect(live("reader")).toBe(synced);
    expect(synced.disconnects).toBe(0);
    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
  });

  it("closes the new connection when a sync that started first connected the server while it connected", async () => {
    // A call already under way when a sync tore the server down fails on the closed connection
    // and reconnects while the sync is still connecting.
    const handler = tools.getTool("mcp__reader__read_page")!;
    const syncConnect = holdNextConnect("reader");
    const reconnectConnect = holdNextConnect("reader");
    const old = live("reader")!;
    const sync = registry.syncMcpServers();
    await syncConnect.reached;
    old.dead = new Error("Not connected");
    const pending = handler.execute({}, ctx);
    await reconnectConnect.reached;
    syncConnect.release(fake.USUAL["reader"]!);
    await sync;
    const synced = live("reader")!;
    reconnectConnect.release(["read_page"]);

    expect(await pending).toMatchObject({ success: false });
    expect(fake.made.at(-1)).toMatchObject({ serverName: "reader", disconnects: 1 });
    expect(live("reader")).toBe(synced);
    expect(synced.disconnects).toBe(0);
    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
  });

  it("closes the reconnected connection when a sync that started first connects the server after it", async () => {
    // The order the test above mirrors: the reconnect's connect comes back first and bridges the
    // server, and the sync's comes back after it.
    const handler = tools.getTool("mcp__reader__read_page")!;
    const syncConnect = holdNextConnect("reader");
    const reconnectConnect = holdNextConnect("reader");
    const old = live("reader")!;
    const sync = registry.syncMcpServers();
    await syncConnect.reached;
    old.dead = new Error("Not connected");
    const pending = handler.execute({}, ctx);
    await reconnectConnect.reached;
    reconnectConnect.release(["read_page", "write_page"]);
    expect(await pending).toMatchObject({ success: true });
    const reconnected = live("reader")!;
    expect(reconnected.tools.map((tool) => tool.name)).toEqual(["read_page", "write_page"]);
    expect(fake.calls).toEqual([`#${reconnected.id} read_page`]);

    syncConnect.release(fake.USUAL["reader"]!);
    await sync;

    const synced = live("reader")!;
    expect(synced).toBe(fake.made.at(-1));
    expect(synced.id).not.toBe(reconnected.id);
    expect(synced.disconnects).toBe(0);
    expect(reconnected.disconnects).toBe(1);
    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
  });

  it("closes the connection of a later sync when an earlier sync connects the server after it", async () => {
    const earlier = holdNextConnect("reader");
    const later = holdNextConnect("reader");
    const first = registry.syncMcpServers();
    await earlier.reached;
    const second = registry.syncMcpServers();
    await later.reached;
    later.release(["read_page", "write_page"]);
    await second;
    const fromSecond = live("reader")!;
    expect(fromSecond.tools.map((tool) => tool.name)).toEqual(["read_page", "write_page"]);

    earlier.release(fake.USUAL["reader"]!);
    await first;

    expect(live("reader")).toBe(fake.made.at(-1));
    expect(live("reader")!.disconnects).toBe(0);
    expect(fromSecond.disconnects).toBe(1);
    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
  });

  it("does not take out a connection bridged while a teardown was still closing the one before it", async () => {
    // Two syncs close the same connection; the second one's close comes back first, and that
    // sync connects and bridges the server while the first one's close is still under way.
    const old = live("reader")!;
    const slowClose = holdNextDisconnect(old);
    const first = registry.syncMcpServers();
    await slowClose.reached;
    await registry.syncMcpServers();
    const fromSecond = live("reader")!;
    expect(fromSecond.id).not.toBe(old.id);

    slowClose.release();
    await first;

    const fromFirst = live("reader")!;
    expect(fromFirst).toBe(fake.made.at(-1));
    expect(fromFirst.disconnects).toBe(0);
    expect(fromSecond.disconnects).toBe(1);
    expect(bridged("reader")).toEqual(names("reader", fake.USUAL["reader"]!));
  });

  it("closes the new connection when the servers shut down while it connected", async () => {
    const held = holdNextConnect("reader");
    blip("reader");
    const pending = call("mcp__reader__read_page");
    await held.reached;
    await registry.shutdownMcpServers();
    held.release(fake.USUAL["reader"]!);

    expect(await pending).toMatchObject({ success: false });
    expect(bridged("reader")).toEqual([]);
    expect(live("reader")).toBeUndefined();
    expect(fake.made.at(-1)!.disconnects).toBe(1);
  });

  // E2E 2026-10-22: the playwright container went away mid-run. The gateway's own browser tools
  // call the connection directly (callPlaywrightTool), past the bridged tools' reconnect, and every
  // browser call after it failed with "Not connected" until the gateway restarted.
  describe("the gateway's own browser tools", () => {
    let callPlaywrightTool: typeof import("../tools/multimodal.js").callPlaywrightTool;
    beforeAll(async () => { ({ callPlaywrightTool } = await import("../tools/multimodal.js")); });

    it("reconnect the server when its connection is gone, and send the call once more", async () => {
      const old = blip("playwright");
      fake.answers["browser_snapshot"] = page(`${PUBLIC}/katalog`);

      expect(await callPlaywrightTool("browser_snapshot", {})).toBe(page(`${PUBLIC}/katalog`));
      const now = live("playwright")!;
      expect(now.id).not.toBe(old.id);
      expect(old.disconnects).toBe(1);
      expect(fake.calls).toEqual([`#${now.id} browser_snapshot`]);
    });

    it("press nothing twice: a click whose answer was lost is reported, on a browser that is back", async () => {
      const old = blip("playwright");
      await expect(callPlaywrightTool("browser_click", { ref: "e1" })).rejects.toThrow(/Connection closed.*browser_click was at work.*may have been carried out/);
      expect(fake.calls).toEqual([]);
      expect(live("playwright")!.id).not.toBe(old.id);
    });

    it("press it where the connection had gone before the click", async () => {
      blip("playwright", new Error("Not connected"));
      await callPlaywrightTool("browser_click", { ref: "e1" });
      expect(fake.calls).toEqual([`#${live("playwright")!.id} browser_click`]);
    });

    it.each(["browser_navigate", "browser_screenshot"])("repeat %s, which changes nothing", async (tool) => {
      fake.queued["playwright"] = [async () => ["browser_navigate", "browser_take_screenshot"]];
      live("playwright")!.tools.splice(0, 9, ...["browser_navigate", "browser_take_screenshot"].map((name) => ({ name, description: name, inputSchema: {}, repeatable: name !== "browser_navigate" })));
      blip("playwright");
      await callPlaywrightTool(tool, { url: PUBLIC });
      expect(fake.calls).toHaveLength(1);
    });

    it("leave a call the server may still be running alone: a timeout is not a lost connection", async () => {
      const conn = live("playwright")!;
      conn.client.callTool = async () => { throw new Error("MCP error -32001: Request timed out"); };

      await expect(callPlaywrightTool("browser_snapshot", {})).rejects.toThrow(/timed out/);
      expect(live("playwright")).toBe(conn);
    });

    it("stay down when mcp.autoReconnect is off", async () => {
      writeConfig({ playwright: { autoStart: true }, reader: { autoStart: true } }, false);
      const old = blip("playwright");

      await expect(callPlaywrightTool("browser_snapshot", {})).rejects.toThrow(/Connection closed/);
      expect(live("playwright")).toBe(old);
    });
  });
});
