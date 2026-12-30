import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request, type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT } from "../product/index.js";
import type { SubAgentRunOptions } from "../agent/sub-agent.js";

/**
 * The gateway refuses a request whose path it would read differently than it was sent, on every
 * surface outside /api's routes.
 *
 * createServer reads a request target with new URL(req.url, "http://localhost"), and every handler,
 * Hono included, routes on that reading: a backslash is a slash, "//" at the start begins a host
 * name, "." and ".." segments are resolved (a dot also as %2E), a "#" ends the path. A proxy that
 * reads a path its own way and forwards it as sent (the web container's nginx: percent-decoded, %2F
 * as a slash, dot segments resolved) sent /api/..\a2a/agents/<name>, //api/a2a/agents/<name> and
 * /api/a%2Fb/../../mcp to its /api/ location, and the gateway served them as /a2a/agents/<name> and
 * /mcp; the same way /channels/*, the probes and the WebSocket upgrades. nginx refuses those paths
 * now (web-proxy-raw-path.test.ts), and the gateway answers them 400 itself, whatever proxy is in
 * front. A target the URL parser cannot read at all (//x:99999/) left the request unanswered; it
 * gets the same 400.
 *
 * These run against the whole gateway, on an ephemeral port on 127.0.0.1. node:http's client sends
 * a request's `path` exactly as given, so every target below reaches the gateway as written.
 */

const runs = vi.hoisted(() => [] as SubAgentRunOptions[]);

// The legacy agent route runs an agent: recorded here, so a test can tell whether a request reached it.
vi.mock("../agent/sub-agent.js", async (importActual) => ({
  ...(await importActual<typeof import("../agent/sub-agent.js")>()),
  runSubAgent: async (opts: SubAgentRunOptions): Promise<string> => {
    runs.push(opts);
    return "done";
  },
}));

const CONFIG_PORT = 39_893;
const ENV_KEYS = [
  "SAI_CONFIG_PATH",
  "SAI_MUTABLE_CONFIG_PATH",
  "SAI_JWT_SECRET",
  "SAI_MASTER_KEY",
  "SAI_CRED_STORE",
  "SAI_AUDIT_LOG",
  "SAI_SESSION_STORE",
  "BROWSER_VNC_WS_URL",
];
const savedEnv = new Map<string, string | undefined>();
const BACKSLASH = "\\";

let tempDir = "";
let workspace = "";
let port = 0;
let token = "";
let gateway: { start(): Promise<void>; stop(): Promise<void> };
let auth: typeof import("../gateway/auth.js");
let listenSpy: { mockRestore(): void } | undefined;

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  tempDir = mkdtempSync(join(tmpdir(), "starlingai-raw-path-"));
  workspace = join(tempDir, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
    gateway: { port: CONFIG_PORT, jwtSecret: "p".repeat(40) },
    workspacePath: workspace,
    agents: { defaultContainerized: false },
    mcp: { expose: { enabled: true } },
    a2a: { enabled: true },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
  process.env["SAI_MUTABLE_CONFIG_PATH"] = join(tempDir, "runtime.overrides.json");
  // The token is signed with gateway.jwtSecret above, not a secret from the environment.
  delete process.env["SAI_JWT_SECRET"];
  process.env["SAI_MASTER_KEY"] = "m".repeat(32);
  process.env["SAI_CRED_STORE"] = join(tempDir, PRODUCT.stateDirName, "credentials.enc");
  process.env["SAI_AUDIT_LOG"] = join(tempDir, "audit.jsonl");
  process.env["SAI_SESSION_STORE"] = join(tempDir, "sessions.json");
  // No browser preview backend: an admitted VNC caller would be told so instead of dialling one.
  process.env["BROWSER_VNC_WS_URL"] = "";

  // The gateway listens on its configured port on gateway.host (127.0.0.1 outside Docker, 0.0.0.0 in
  // a container). That listen is moved to an ephemeral port on 127.0.0.1, so the run neither puts a
  // gateway with a test secret on the network nor collides with a port in use.
  let gatewayServer: net.Server | undefined;
  const original = net.Server.prototype.listen as (...args: unknown[]) => net.Server;
  listenSpy = vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
    if (args[0] !== CONFIG_PORT) return original.apply(this, args);
    gatewayServer = this;
    const callback = args.find((arg) => typeof arg === "function");
    return original.call(this, 0, "127.0.0.1", callback);
  } as typeof net.Server.prototype.listen);

  const { createGateway } = await import("../gateway/index.js");
  auth = await import("../gateway/auth.js");
  gateway = createGateway();
  await gateway.start();
  const address = gatewayServer?.address();
  if (!address || typeof address !== "object") throw new Error("the gateway did not listen");
  port = address.port;
  // One operator, auth off: the token's own claims stand.
  token = await auth.createToken("operator");
}, 60_000);

afterAll(async () => {
  await gateway?.stop();
  listenSpy?.mockRestore();
  await (await import("../audit/logger.js")).flushAuditLog();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

afterEach(() => {
  runs.length = 0;
  // An anonymous handshake on the browser view counts against the loopback address's auth budget.
  auth.clearAuthFailures("127.0.0.1");
  auth.clearAuthFailures("::ffff:127.0.0.1");
});

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  /** The client-side port of the socket the reply came on: equal ports mean a reused connection. */
  localPort: number | undefined;
}

/** One request with `target` sent exactly as given, on a connection of its own unless an agent is given. */
function send(method: string, target: string, init: { headers?: Record<string, string>; body?: string; agent?: Agent } = {}): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(init.body));
    }
    const req = request({ host: "127.0.0.1", port, method, path: target, agent: init.agent ?? false, headers }, (res) => {
      const localPort = res.socket.localPort;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), localPort });
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`${method} ${target}: no answer within 5 s`));
    }, 5_000);
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.end(init.body);
  });
}

/** A WebSocket handshake on `target`, sent exactly as given: the answer's status, 101 when it upgraded. */
function handshake(target: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path: target,
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13",
      },
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`upgrade ${target}: no answer within 5 s`));
    }, 5_000);
    req.on("upgrade", (_res, socket) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(101);
    });
    req.on("response", (res) => {
      clearTimeout(timer);
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.end();
  });
}

const json = (reply: Reply): unknown => JSON.parse(reply.body) as unknown;

/** The gateway's refusal: a plain 400 that repeats nothing of the target. */
function expectRefused(reply: Reply, target: string): void {
  expect(reply.status, target).toBe(400);
  expect(reply.headers["content-type"], target).toMatch(/^text\/plain/);
  expect(reply.body, target).toBe("Bad Request\n");
}

/**
 * The forms a proxy forwarded to its /api/ location that the gateway reads as `path`: a backslash,
 * "//" at the start, %2F that is no slash, dot segments (also escaped), and a "#".
 */
function sameSurfaceForms(path: string): string[] {
  const rest = path.slice(1);
  return [
    `/api/..${BACKSLASH}${rest}`,
    `/api${BACKSLASH}..${BACKSLASH}${rest}`,
    `//api/${rest}`,
    `/api/a%2Fb/../../${rest}`,
    `/api/%2e%2e/${rest}`,
    `/api/.%2E/${rest}`,
    `/api/a%2Fb/%2E%2E/%2e%2e/${rest}`,
    `/x/../${rest}`,
    `/./${rest}`,
    `${path}#x`,
  ];
}

interface Surface {
  name: string;
  method: string;
  path: string;
  body?: string;
  /** Its own answer to an anonymous request in canonical form, as before. */
  answer(reply: Reply): void;
}

const SURFACES: Surface[] = [
  {
    name: "the legacy A2A agent route",
    method: "POST",
    path: "/a2a/agents/researcher",
    body: JSON.stringify({ jsonrpc: "2.0", method: "tasks/send", params: { task: "hello" }, id: 1 }),
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toMatchObject({ status: 401, body: { jsonrpc: "2.0", error: { code: -32001 } } }),
  },
  {
    name: "A2A JSON-RPC",
    method: "POST",
    path: "/a2a/v1",
    body: "{}",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toMatchObject({ status: 401, body: { jsonrpc: "2.0", error: { code: -32002 } } }),
  },
  {
    name: "the agent card",
    method: "GET",
    path: "/.well-known/agent-card.json",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toMatchObject({ status: 200, body: { name: expect.any(String) } }),
  },
  {
    name: "MCP",
    method: "POST",
    path: "/mcp",
    body: "{}",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toEqual({ status: 401, body: { error: "Unauthorized" } }),
  },
  {
    name: "the Slack webhook",
    method: "POST",
    path: "/channels/slack/events",
    body: "{}",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toEqual({ status: 403, body: { error: "Slack channel disabled" } }),
  },
  {
    name: "the WhatsApp webhook",
    method: "GET",
    path: "/channels/whatsapp/webhook",
    answer: (reply) => expect({ status: reply.status, body: reply.body }).toEqual({ status: 403, body: "Forbidden" }),
  },
  {
    name: "the liveness probe",
    method: "GET",
    path: "/healthz",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toEqual({ status: 200, body: { status: "ok" } }),
  },
  {
    name: "the readiness probe",
    method: "GET",
    path: "/readyz",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toMatchObject({ status: 200, body: { status: "ready" } }),
  },
  {
    name: "the AG-UI stream",
    method: "POST",
    path: "/api/chat/stream",
    body: "{}",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toEqual({ status: 401, body: { error: "Unauthorized" } }),
  },
  {
    name: "the federation stream",
    method: "POST",
    path: "/api/federation/delegate/stream",
    body: "{}",
    answer: (reply) => expect({ status: reply.status, body: json(reply) }).toEqual({ status: 404, body: { error: "federation disabled" } }),
  },
];

describe("a path read differently than it was sent, on the surfaces outside /api's routes", () => {
  describe.each(SURFACES.map((surface) => [surface.name, surface] as const))("%s", (_name, surface) => {
    it("answers its canonical path as before", async () => {
      surface.answer(await send(surface.method, surface.path, { body: surface.body }));
    });

    it("refuses every form the gateway reads as its path with 400, and the handler never sees it", async () => {
      for (const target of sameSurfaceForms(surface.path)) {
        expect(new URL(target, "http://localhost").pathname, target).toBe(surface.path);
        expectRefused(await send(surface.method, target, { body: surface.body }), target);
      }
    });

    it("never reaches it with a %5C or a %2F in the first segment, which the gateway reads as sent", async () => {
      // No separator to the URL parser: these are other paths, which Hono has no route for. nginx
      // refuses them in front (web-proxy-raw-path.test.ts).
      const rest = surface.path.slice(1);
      for (const target of [`/api/..%5C${rest}`, `/api/..%5c${rest}`, `/api%2F..%2F${rest}`]) {
        expect(new URL(target, "http://localhost").pathname, target).toBe(target);
        expect((await send(surface.method, target, { body: surface.body })).status, target).toBe(404);
      }
    });
  });

  it("never runs an agent through a form that reads as the legacy agent route, with a valid token", async () => {
    const headers = { Authorization: `Bearer ${token}` };
    const body = JSON.stringify({ jsonrpc: "2.0", method: "tasks/send", params: { task: "hello" }, id: 1 });
    for (const target of sameSurfaceForms("/a2a/agents/researcher")) {
      expectRefused(await send("POST", target, { headers, body }), target);
    }
    expect(runs).toEqual([]);
    const canonical = await send("POST", "/a2a/agents/researcher", { headers, body });
    expect({ status: canonical.status, body: json(canonical) }).toMatchObject({ status: 200, body: { result: { output: "done", agentName: "researcher" } } });
    expect(runs.map((run) => run.agentName)).toEqual(["researcher"]);
  });

  it("refuses the same forms of the WebSocket upgrades before the handshake", async () => {
    // Anonymous in canonical form, as before: the dashboard socket upgrades and then closes with
    // 4401, the browser view refuses the handshake.
    expect(await handshake("/ws")).toBe(101);
    expect(await handshake("/ws/browser-vnc/x")).toBe(401);
    for (const path of ["/ws", "/ws/browser-vnc/x"]) {
      for (const target of sameSurfaceForms(path)) {
        expect(new URL(target, "http://localhost").pathname, target).toBe(path);
        expect(await handshake(target), target).toBe(400);
      }
    }
  });

  it("answers a target the URL parser cannot read with the same 400, on a request and on an upgrade", async () => {
    for (const target of ["//x:99999/healthz", "//[/mcp", "//%/a2a/v1"]) {
      expect(() => new URL(target, "http://localhost"), target).toThrow();
      expectRefused(await send("GET", target), target);
    }
    expect(await handshake("//x:99999/ws")).toBe(400);
    // Still serving.
    expect((await send("GET", "/healthz")).status).toBe(200);
  });

  it("refuses a target of another scheme, whose path Hono would cut out of it another way", async () => {
    // Hono looks for the path from four characters after the ":" on. With no host behind "//" that is
    // past the first slash, so it served /healthz and /channels/slack/events for these.
    for (const target of ["foo:///api/healthz", "foo:///api/channels/slack/events", "ftp://127.0.0.1/healthz"]) {
      expectRefused(await send("GET", target), target);
      expect(await handshake(target), target).toBe(400);
    }
  });

  it("answers a target with a user or password in it instead of leaving it open", async () => {
    for (const target of [`http://u:p@127.0.0.1:${port}/healthz`, "//u@x/api/auth/mode"]) {
      expectRefused(await send("GET", target), target);
    }
    expect((await send("GET", "/healthz")).status).toBe(200);
  });

  it("answers OPTIONS for the server as a whole as before", async () => {
    expect((await send("OPTIONS", "*")).status).toBe(204);
  });

  it("survives a client that resets the connection after an upgrade with an unreadable target", async () => {
    // The upgrade listener threw before the socket had an error listener, so the reset raised an
    // uncaught exception, which shuts the gateway down (src/index.ts).
    const uncaught: unknown[] = [];
    const record = (err: unknown) => { uncaught.push(err); };
    process.on("uncaughtException", record);
    try {
      const client = net.connect(port, "127.0.0.1");
      client.on("error", () => { /* the reset is ours */ });
      await once(client, "connect");
      client.write([
        "GET //x:99999/ws HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      client.resetAndDestroy();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(uncaught).toEqual([]);
      expect((await send("GET", "/healthz")).status).toBe(200);
    } finally {
      process.off("uncaughtException", record);
    }
  });

  it("keeps a keep-alive connection usable after refusing a request whose body it never read", async () => {
    // The body is dropped after the reply, within bounds, as the bridge to Hono drops one.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const refused = await send("POST", `/api/..${BACKSLASH}mcp`, { agent, body: JSON.stringify({ padding: "x".repeat(200_000) }) });
      expectRefused(refused, "a refused upload");
      const next = await send("GET", "/healthz", { agent });
      expect({ status: next.status, sameConnection: next.localPort === refused.localPort }).toEqual({ status: 200, sameConnection: true });
    } finally {
      agent.destroy();
    }
  });

  it("reads an absolute-form target by its path: canonical as before, refused otherwise", async () => {
    expect(json(await send("GET", `http://127.0.0.1:${port}/healthz`))).toEqual({ status: "ok" });
    expectRefused(await send("GET", `http://127.0.0.1:${port}/api/%2e%2e/healthz`), "absolute form");
    expectRefused(await send("GET", `http://127.0.0.1:${port}/api/..${BACKSLASH}healthz`), "absolute form");
  });
});

describe("/api's routes, matched as before", () => {
  it("serve a file whose name is percent-encoded in a segment", async () => {
    mkdirSync(join(workspace, "generated"), { recursive: true });
    writeFileSync(join(workspace, "generated", "a b.txt"), "with a space", "utf8");
    writeFileSync(join(workspace, "generated", "ä.txt"), "with an umlaut", "utf8");
    const site = Buffer.from("generated").toString("base64url");
    for (const [file, content] of [["a%20b.txt", "with a space"], ["%C3%A4.txt", "with an umlaut"]] as const) {
      const asked = `/api/workspace/site/${site}/${file}?token=${encodeURIComponent(token)}`;
      const reply = await send("GET", asked);
      const { pathname, search } = new URL(String(reply.headers["location"]), `http://gateway.example${asked}`);
      const opened = await send("GET", pathname + search);
      expect({ status: opened.status, body: opened.body }, file).toEqual({ status: 200, body: content });
    }
  });

  it("leave a path under /api that reads differently than it was sent to the router", async () => {
    // A proxy that forwards /api/ forwards every /api route in canonical form anyway; nginx refuses
    // this form in front (web-proxy-raw-path.test.ts). The gateway does not change /api's matching.
    const reply = await send("GET", "/api/x/../product");
    expect({ status: reply.status, body: json(reply) }).toMatchObject({ status: 200, body: { name: PRODUCT.name } });
  });
});
