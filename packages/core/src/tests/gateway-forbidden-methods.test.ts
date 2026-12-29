import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { METHODS } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { PRODUCT } from "../product/index.js";
import type { AuditEvent } from "../audit/schema.js";
import { isForbiddenMethod, refuseConnectRequest } from "../gateway/request-method.js";
import { refuseUpgradeTarget } from "../gateway/request-target.js";
import { UNREAD_BODY_LIMITS } from "../gateway/unread-body.js";
import { rawHttp, shaped as shapedAnswer } from "./support/raw-http.js";

/**
 * The gateway answers a request whose method no Request can carry.
 *
 * The Fetch standard forbids CONNECT, TRACE and TRACK, compared case-insensitively: `new Request()`
 * throws on each. createServer hands every request it does not answer itself to Hono as a Request,
 * so a TRACE made that bridge throw: the rejection was only logged, and the client waited for an
 * answer that never came. On its way there a TRACE passed the route policies of the surfaces
 * answered before Hono and the MCP handler's sign-in check, which audit what they refuse. Node hands
 * a CONNECT to the server's "connect" event, which had no listener, so Node dropped the connection
 * unanswered. A WebSocket handshake with TRACE was decided by the policies in front of the browser
 * view as a GET, and on a path no upgrade surface serves dropped unanswered.
 *
 * Now a TRACE gets 405 with an Allow header and its connection closes, once a body sent with it is
 * dropped, a CONNECT gets a 405 status line and its socket ends, and a handshake with TRACE gets the
 * 400 of an unreadable target. Node's own parser answers TRACK, and every spelling not in upper
 * case, with 400 before any of this.
 *
 * These run against the whole gateway, on an ephemeral port on 127.0.0.1, over raw sockets: fetch
 * refuses these methods, and node:http's client writes every method in upper case.
 */

const CONFIG_PORT = 39_894;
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

/** How long an answer may take. The gateway answers these at once, before any handler. */
const DEADLINE_MS = 2_000;
/** The methods a 405 names: those the gateway's routes are declared for, HEAD with every GET, OPTIONS for a preflight. */
const ALLOW = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";

/** The answer to a TRACE request: 405 with the methods the gateway serves, and the connection closes. */
const METHOD_REFUSED = {
  statusLine: "HTTP/1.1 405 Method Not Allowed",
  allow: ALLOW,
  contentType: "text/plain; charset=utf-8",
  connection: "close",
  body: "Method Not Allowed\n",
  closed: true,
};
/** The answer to a CONNECT: the 405 status line with the methods the gateway serves, nothing after it, and the socket ends. */
const CONNECT_REFUSED = { statusLine: "HTTP/1.1 405 Method Not Allowed", allow: ALLOW, body: "", closed: true };
/** A plain 400, and the connection closes: for an unreadable target, and Node's parser refusing a request. */
const BAD_REQUEST = { statusLine: "HTTP/1.1 400 Bad Request", closed: true };

/** The platform's Request, which the bridge to Hono builds, taken before anything could replace the global. */
const PlatformRequest = globalThis.Request;

let tempDir = "";
let port = 0;
let token = "";
let gateway: { start(): Promise<void>; stop(): Promise<void> };
let audit: typeof import("../audit/logger.js");
let listenSpy: { mockRestore(): void } | undefined;
/** Unhandled rejections and uncaught exceptions during a test: the gateway has to stay up. */
const processErrors: unknown[] = [];
const recordProcessError = (error: unknown) => { processErrors.push(error); };

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  tempDir = mkdtempSync(join(tmpdir(), "starlingai-forbidden-methods-"));
  const workspace = join(tempDir, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
    gateway: { port: CONFIG_PORT, jwtSecret: "f".repeat(40) },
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
  // No browser preview backend: nothing is dialled.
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
  const auth = await import("../gateway/auth.js");
  const policies = await import("../gateway/route-policies.js");
  audit = await import("../audit/logger.js");
  // Policies that refuse every caller on the A2A routes and the browser view, as a fork's can: a
  // request they decide is refused with 403 and audited (gateway/raw-policy-gate.ts).
  policies.registerRoutePolicies("forbidden-methods-test", [
    { pattern: "/a2a/*", roles: [] },
    { pattern: "/ws/browser-vnc/*", roles: [] },
  ]);
  gateway = createGateway();
  await gateway.start();
  const address = gatewayServer?.address();
  if (!address || typeof address !== "object") throw new Error("the gateway did not listen");
  port = address.port;
  // One operator, auth off: the token's own claims stand.
  token = await auth.createToken("operator");
  process.on("unhandledRejection", recordProcessError);
  process.on("uncaughtException", recordProcessError);
}, 60_000);

afterAll(async () => {
  process.off("unhandledRejection", recordProcessError);
  process.off("uncaughtException", recordProcessError);
  await gateway?.stop();
  listenSpy?.mockRestore();
  await audit?.flushAuditLog();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  processErrors.length = 0;
});

interface RawAnswer {
  /** The answer's status line, "" when the connection closed, or the deadline passed, without one. */
  statusLine: string;
  /** Header fields by lower-case name. */
  headers: Record<string, string>;
  /** Everything after the header block, as it came. */
  body: string;
  /** Whether the gateway closed the connection within the deadline. */
  closed: boolean;
  /** When the end of the answer's head came, in ms after the connection opened; undefined when it never came. */
  answeredAfterMs: number | undefined;
  /** When the connection closed, in ms after it opened; undefined when it was still open at the deadline. */
  closedAfterMs: number | undefined;
}

/** A request head: the request line, a Host field, the given fields, and the blank line. */
function head(requestLine: string, ...fields: string[]): string {
  return [requestLine, `Host: 127.0.0.1:${port}`, ...fields, "", ""].join("\r\n");
}

/** A WebSocket handshake with `method` on `target`. */
function handshakeHead(method: string, target: string, ...fields: string[]): string {
  return head(
    `${method} ${target} HTTP/1.1`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
    "Sec-WebSocket-Version: 13",
    ...fields,
  );
}

/**
 * Opens a connection of its own, hands it to `send`, and reads what comes back until the gateway
 * closes the connection or `deadlineMs` passes.
 */
function converse(send: (client: net.Socket) => void, deadlineMs = DEADLINE_MS): Promise<RawAnswer> {
  return new Promise<RawAnswer>((resolve) => {
    const client = net.connect(port, "127.0.0.1");
    const openedAt = Date.now();
    const chunks: Buffer[] = [];
    let answeredAfterMs: number | undefined;
    let settled = false;
    const settle = (closed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      const text = Buffer.concat(chunks).toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      const [statusLine = "", ...fields] = (end < 0 ? text : text.slice(0, end)).split("\r\n");
      const headers: Record<string, string> = {};
      for (const field of fields) {
        const colon = field.indexOf(":");
        if (colon > 0) headers[field.slice(0, colon).trim().toLowerCase()] = field.slice(colon + 1).trim();
      }
      resolve({
        statusLine,
        headers,
        body: end < 0 ? "" : text.slice(end + 4),
        closed,
        answeredAfterMs,
        closedAfterMs: closed ? Date.now() - openedAt : undefined,
      });
    };
    const timer = setTimeout(() => settle(false), deadlineMs);
    client.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (answeredAfterMs === undefined && Buffer.concat(chunks).includes("\r\n\r\n")) answeredAfterMs = Date.now() - openedAt;
    });
    // A reset is the gateway closing the connection as well; "close" follows it.
    client.on("error", () => {});
    client.on("close", () => settle(true));
    send(client);
  });
}

/**
 * Writes `bytes` exactly as given on a connection of its own and reads what comes back until the
 * gateway closes the connection or the deadline passes.
 */
function exchange(bytes: string): Promise<RawAnswer> {
  return converse((client) => client.write(bytes));
}

/**
 * Sends a TRACE to /healthz that declares a body of `declaredBytes`, and writes `sentBytes` of it
 * as fast as the connection takes them, whatever the gateway answers, as curl uploads. Reads what
 * comes back as `exchange` does, for up to 10 s. `written` says how much of the body went out
 * before the gateway closed the connection.
 */
async function traceUpload(declaredBytes: number, sentBytes: number): Promise<RawAnswer & { written: number }> {
  let written = 0;
  const answer = await converse((client) => {
    client.write(head("TRACE /healthz HTTP/1.1", `Content-Length: ${declaredBytes}`));
    const piece = Buffer.alloc(256 * 1024, "a");
    const pump = () => {
      while (written < sentBytes && !client.destroyed) {
        const chunk = piece.subarray(0, Math.min(piece.length, sentBytes - written));
        written += chunk.length;
        if (!client.write(chunk)) {
          client.once("drain", pump);
          return;
        }
      }
    };
    pump();
  }, 10_000);
  return { ...answer, written };
}

/** The parts of `answer` that `expected` names. */
function shaped(answer: RawAnswer, expected: Record<string, unknown>): Record<string, unknown> {
  const parts: Record<string, unknown> = {
    statusLine: answer.statusLine,
    allow: answer.headers["allow"],
    contentType: answer.headers["content-type"],
    connection: answer.headers["connection"],
    body: answer.body,
    closed: answer.closed,
  };
  return Object.fromEntries(Object.keys(expected).map((key) => [key, parts[key]]));
}

/** Sends every request at once, each on a connection of its own, and expects `expected` of each answer. */
async function expectEach(requests: Record<string, string>, expected: Record<string, unknown>): Promise<void> {
  const names = Object.keys(requests);
  const answers = await Promise.all(names.map((name) => exchange(requests[name]!)));
  expect(Object.fromEntries(names.map((name, index) => [name, shaped(answers[index]!, expected)])))
    .toEqual(Object.fromEntries(names.map((name) => [name, expected])));
}

/** The audit events logged while `run` runs, by type, method and path. */
async function auditedDuring(run: () => Promise<void>): Promise<Array<[AuditEvent["type"], unknown, unknown]>> {
  const events: Array<[AuditEvent["type"], unknown, unknown]> = [];
  const unsubscribe = audit.subscribeToAudit((event) => { events.push([event.type, event.data["method"], event.data["path"] ?? null]); });
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return events;
}

describe("a method no Request can carry", () => {
  it("gets 405 with an Allow header for TRACE, wherever its path lies, and the connection closes", async () => {
    const targets = [
      // Hono's routes, under /api and outside it, and its route for every method (the live-app proxy).
      "/healthz",
      "/readyz",
      "/api/product",
      "/api/app/x/y",
      // The surfaces createServer answers before Hono.
      "/mcp",
      "/a2a/v1",
      "/a2a/agents/researcher",
      "/.well-known/agent-card.json",
      "/api/chat/stream",
      "/api/federation/delegate/stream",
      "/channels/slack/events",
      // A WebSocket path as a plain request, a path nothing serves, and an absolute-form target.
      "/ws",
      "/nowhere",
      `http://127.0.0.1:${port}/healthz`,
    ];
    await expectEach(Object.fromEntries(targets.map((target) => [target, head(`TRACE ${target} HTTP/1.1`)])), METHOD_REFUSED);
    // With a token and a body, the same.
    await expectEach({
      "/mcp with a token and a body": head("TRACE /mcp HTTP/1.1", `Authorization: Bearer ${token}`, "Content-Length: 2") + "{}",
    }, METHOD_REFUSED);
    // The target is checked first: one the gateway cannot read gets its 400, whatever the method.
    await expectEach({ "//x:99999/healthz": head("TRACE //x:99999/healthz HTTP/1.1", "Connection: close") }, BAD_REQUEST);
    expect(processErrors).toEqual([]);
  });

  it("delivers the 405 to a TRACE whose body is still coming in, and closes the connection once it is dropped", async () => {
    // A client must not send a body with TRACE (RFC 9110, 9.3.8), but one that does still gets the
    // answer. Closed while the body was still arriving, the connection was reset with unread bytes
    // in it, and the client got ECONNRESET instead of the 405 that had gone out just before.
    const body = "a".repeat(8 * 1024 * 1024);
    await expectEach({
      "8 MiB, declared": head("TRACE /healthz HTTP/1.1", `Content-Length: ${body.length}`) + body,
      "8 MiB, chunked": head("TRACE /healthz HTTP/1.1", "Transfer-Encoding: chunked") + `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
    }, METHOD_REFUSED);
    expect(processErrors).toEqual([]);
  });

  it("delivers the 405 to a TRACE whose body is larger than the gateway drops, then closes within the bounds", async () => {
    // Read and dropped are at most 64 MiB or 500 ms of a body (gateway/unread-body.ts); the 405 goes
    // out before that, so it has arrived when the connection is closed with the rest unread.
    const declared = 100 * 1024 * 1024;
    const upload = await traceUpload(declared, declared);
    expect(shaped(upload, METHOD_REFUSED)).toEqual(METHOD_REFUSED);
    expect(upload.closedAfterMs! - upload.answeredAfterMs!).toBeLessThan(2_000);
    expect(upload.written).toBeLessThan(declared);
    expect(processErrors).toEqual([]);
  });

  it("answers a TRACE at once when its body stops coming, and closes the connection within the bounds", async () => {
    // A body that never comes in full holds the connection for no longer than the gateway waits for
    // the rest of an unread body, and the 405 does not wait for it.
    const upload = await traceUpload(1024 * 1024, 64 * 1024);
    expect(shaped(upload, METHOD_REFUSED)).toEqual(METHOD_REFUSED);
    expect(upload.answeredAfterMs).toBeLessThan(UNREAD_BODY_LIMITS.timeoutMs);
    expect(upload.closedAfterMs! - upload.answeredAfterMs!).toBeLessThan(2_000);
    expect(processErrors).toEqual([]);
  });

  it("gets a 405 status line for CONNECT, whatever its target and whatever follows it, and the socket ends", async () => {
    await expectEach({
      "an authority": head("CONNECT 127.0.0.1:443 HTTP/1.1"),
      "a path": head("CONNECT /healthz HTTP/1.1"),
      "the gateway itself, with a token": head(`CONNECT 127.0.0.1:${port} HTTP/1.1`, `Authorization: Bearer ${token}`),
      // What a client sends after the head goes nowhere: the request behind it is not served.
      "an authority, with a request behind it": head("CONNECT 127.0.0.1:443 HTTP/1.1") + head("GET /healthz HTTP/1.1"),
    }, CONNECT_REFUSED);
    expect(processErrors).toEqual([]);
  });

  it("refuses a WebSocket handshake with TRACE as an unreadable target, on every path", async () => {
    await expectEach(Object.fromEntries(["/ws", "/ws/browser-vnc/x", "/nowhere"].map((target) => [target, handshakeHead("TRACE", target)])), BAD_REQUEST);
    expect(processErrors).toEqual([]);
  });

  it("answers the requests pipelined in front of a CONNECT or a refused handshake before refusing it, each with its own answer", async () => {
    // The refusal went out on the socket as soon as the CONNECT or the handshake was parsed, and the
    // socket closed: the answers to the requests in front of it were lost, and the client read the
    // refusal as the first one's.
    const raw = rawHttp(port);
    const get = head("GET /healthz HTTP/1.1");
    const connect = head("CONNECT 127.0.0.1:443 HTTP/1.1");
    const answers = await Promise.all([
      get + connect,
      get + get + connect,
      get + handshakeHead("TRACE", "/ws"),
      get + handshakeHead("GET", "//x:99999/ws"),
    ].map((bytes) => raw.exchange(bytes)));
    expect(answers.map((answer) => shapedAnswer(answer, { statusLines: [], closed: true }))).toEqual([
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 405 Method Not Allowed"], closed: true },
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 200 OK", "HTTP/1.1 405 Method Not Allowed"], closed: true },
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 400 Bad Request"], closed: true },
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 400 Bad Request"], closed: true },
    ]);
    expect(processErrors).toEqual([]);
  });

  it("leaves TRACK and every spelling not in upper case to Node's parser, which answers 400", async () => {
    // Node's parser takes only the methods it knows, in upper case: these never reach a handler of
    // the gateway's, which would refuse them as it refuses TRACE and CONNECT.
    const requests: Record<string, string> = {};
    for (const method of ["TRACK", "track", "Track", "trace", "Trace", "connect", "Connect"]) {
      requests[method] = head(`${method} ${method.toUpperCase() === "CONNECT" ? "127.0.0.1:443" : "/healthz"} HTTP/1.1`);
      requests[`${method} handshake`] = handshakeHead(method, "/ws");
    }
    await expectEach(requests, BAD_REQUEST);
    expect(processErrors).toEqual([]);
  });

  it("reaches no handler and nothing in the audit, where an ordinary method does", async () => {
    // For comparison, POST and a GET handshake: the MCP handler's sign-in check and the policies
    // refuse them, and audit the refusal.
    const ordinaryAnswers: string[] = [];
    const ordinary = await auditedDuring(async () => {
      for (const bytes of [
        head("POST /mcp HTTP/1.1", "Content-Length: 0", "Connection: close"),
        head("POST /a2a/v1 HTTP/1.1", `Authorization: Bearer ${token}`, "Content-Length: 0", "Connection: close"),
        handshakeHead("GET", "/ws/browser-vnc/x", `Authorization: Bearer ${token}`),
      ]) {
        ordinaryAnswers.push((await exchange(bytes)).statusLine);
      }
    });
    expect({ answers: ordinaryAnswers, audited: ordinary }).toEqual({
      answers: ["HTTP/1.1 401 Unauthorized", "HTTP/1.1 403 Forbidden", "HTTP/1.1 403 Forbidden"],
      audited: [
        ["mcp_server_request", "auth", null],
        ["rbac_denied", "POST", "/a2a/v1"],
        ["rbac_denied", "GET", "/ws/browser-vnc/x"],
      ],
    });

    const forbiddenAnswers: string[] = [];
    const forbidden = await auditedDuring(async () => {
      for (const bytes of [
        head("TRACE /mcp HTTP/1.1"),
        head("TRACE /a2a/v1 HTTP/1.1", `Authorization: Bearer ${token}`),
        handshakeHead("TRACE", "/ws/browser-vnc/x", `Authorization: Bearer ${token}`),
        head("CONNECT 127.0.0.1:443 HTTP/1.1", `Authorization: Bearer ${token}`),
      ]) {
        forbiddenAnswers.push((await exchange(bytes)).statusLine);
      }
    });
    expect({ answers: forbiddenAnswers, audited: forbidden }).toEqual({
      answers: ["HTTP/1.1 405 Method Not Allowed", "HTTP/1.1 405 Method Not Allowed", "HTTP/1.1 400 Bad Request", "HTTP/1.1 405 Method Not Allowed"],
      audited: [],
    });
    expect(processErrors).toEqual([]);
  });

  it("leaves the gateway serving", async () => {
    const answer = await exchange(head("GET /healthz HTTP/1.1", "Connection: close"));
    expect(answer.statusLine).toBe("HTTP/1.1 200 OK");
    expect(answer.body).toContain(JSON.stringify({ status: "ok" }));
    expect(processErrors).toEqual([]);
  });
});

describe("isForbiddenMethod", () => {
  it("agrees with the Request constructor on every method Node's parser takes, and TRACK, in upper, lower and title case", () => {
    const refusedByRequest = (method: string): boolean => {
      try {
        new PlatformRequest("http://localhost/", { method });
        return false;
      } catch {
        return true;
      }
    };
    const spellings = [...METHODS, "TRACK"].flatMap((method) => [method, method.toLowerCase(), method[0] + method.slice(1).toLowerCase()]);
    expect(spellings.filter((method) => isForbiddenMethod(method) !== refusedByRequest(method))).toEqual([]);
    expect(spellings.filter(isForbiddenMethod)).toEqual(["CONNECT", "connect", "Connect", "TRACE", "trace", "Trace", "TRACK", "track", "Track"]);
  });

  it("matches only a whole method name, and never a missing one", () => {
    for (const method of [undefined, "", "TRACES", "TRAC", "XTRACE", "TRACE ", " CONNECT", "CONNECTION", "TRACK\n"]) {
      expect(isForbiddenMethod(method), JSON.stringify(method)).toBe(false);
    }
  });
});

describe("refuseConnectRequest", () => {
  /** A stand-in for the socket of a "connect" event, keeping what is written to it. */
  function standInSocket(): { socket: Duplex; written: string[] } {
    const written: string[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        written.push(chunk.toString("latin1"));
        done();
      },
    });
    return { socket, written };
  }

  it("writes the 405 status line, ends the socket, and destroys it once the answer is out", async () => {
    // Ended only, the socket would stay open for reading until the client closed it, outside every
    // server timeout, and the server's close() would wait for it.
    const { socket, written } = standInSocket();
    refuseConnectRequest(socket);
    await once(socket, "finish");
    expect({ written: written.join(""), ended: socket.writableEnded, destroyed: socket.destroyed }).toEqual({
      written: `HTTP/1.1 405 Method Not Allowed\r\nAllow: ${ALLOW}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      ended: true,
      destroyed: true,
    });
  });

  it("takes a reset of the socket without raising it", () => {
    // Node takes its own error listener off the socket before it emits "connect". An "error" without
    // a listener is thrown, and on a real socket that is an uncaught exception, which shuts the
    // gateway down.
    const { socket } = standInSocket();
    refuseConnectRequest(socket);
    expect(() => socket.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).not.toThrow();
    expect(socket.destroyed).toBe(true);
  });
});

describe("refuseConnectRequest and refuseUpgradeTarget, behind an answer the connection is still sending", () => {
  /** A stand-in for the socket of a "connect" or "upgrade" event whose connection is still sending `sending`, as Node keeps it. */
  function sendingSocket(): { socket: Duplex; written: string[]; sending: EventEmitter } {
    const written: string[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        written.push(chunk.toString("latin1"));
        done();
      },
    });
    const sending = new EventEmitter();
    Object.assign(socket, { _httpMessage: sending });
    return { socket, written, sending };
  }
  const refusals = { refuseConnectRequest: (socket: Duplex) => refuseConnectRequest(socket), refuseUpgradeTarget };

  it("writes the refusal only once that answer is done", async () => {
    for (const [name, refuse] of Object.entries(refusals)) {
      const { socket, written, sending } = sendingSocket();
      refuse(socket);
      await new Promise((resolve) => setImmediate(resolve));
      expect(written, name).toEqual([]);
      // Node hands the socket on once the answer has finished; "close" follows.
      Object.assign(socket, { _httpMessage: null });
      sending.emit("close");
      await new Promise((resolve) => setImmediate(resolve));
      expect(written.join("").split("\r\n")[0], name).toBe(name === "refuseConnectRequest" ? "HTTP/1.1 405 Method Not Allowed" : "HTTP/1.1 400 Bad Request");
      expect(socket.destroyed, name).toBe(true);
    }
  });

  it("takes a reset while it waits without raising it, and writes nothing after it", async () => {
    // Node takes its own error listener off the socket before it emits "connect" or "upgrade".
    for (const [name, refuse] of Object.entries(refusals)) {
      const { socket, written, sending } = sendingSocket();
      refuse(socket);
      expect(() => socket.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), name).not.toThrow();
      expect(socket.destroyed, name).toBe(true);
      sending.emit("close");
      await new Promise((resolve) => setImmediate(resolve));
      expect(written, name).toEqual([]);
    }
  });
});
