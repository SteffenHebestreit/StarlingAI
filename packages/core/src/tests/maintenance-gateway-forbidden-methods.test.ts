import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNREAD_BODY_LIMITS } from "../gateway/unread-body.js";
import { rawHttp, shaped, type RawHttp } from "./support/raw-http.js";

/**
 * The gateway of a maintenance boot (SAI_MAINTENANCE=account-migration) answers a request whose
 * method no Request can carry as the full gateway does (gateway-forbidden-methods.test.ts).
 *
 * Its server read the body of every request but a GET or HEAD and built a Request from it. The Fetch
 * standard forbids TRACE, and `new Request()` throws on it: the handler caught that and answered a
 * bare 500, or 413 when a body over its 64 KiB cap came with the TRACE. Node hands a CONNECT to the
 * server's "connect" event, which had no listener, so Node dropped the connection unanswered, and its
 * upgrade listener dropped a WebSocket handshake with TRACE as it drops every handshake.
 *
 * Now a TRACE gets 405 with the methods the maintenance boot serves, and its connection closes once
 * a body sent with it is dropped; a CONNECT gets the same 405 status line, and its socket ends; a
 * handshake with TRACE gets the 400 of an unreadable target; and Node's own parser answers TRACK,
 * and every spelling not in upper case, with 400 before any of this (gateway/request-method.ts). A
 * target is read as the full gateway reads it, and checked before the method: one no Request can be
 * built from, which got a bare 500, or one read differently than it was sent, gets the full
 * gateway's 400 (gateway/request-target.ts), TRACE included.
 *
 * These run against the maintenance gateway, on an ephemeral port on 127.0.0.1, over raw sockets:
 * fetch refuses these methods, and node:http's client writes every method in upper case.
 */

const CONFIG_PORT = 39_895;
const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH", "SAI_JWT_SECRET", "SAI_SESSION_STORE"];
const savedEnv = new Map<string, string | undefined>();

/** The methods a maintenance boot serves: its routes are GET and POST, and HEAD comes with every GET route. */
const ALLOW = "GET, HEAD, POST";

/** The answer to a TRACE request: 405 with the methods the maintenance boot serves, and the connection closes. */
const METHOD_REFUSED = {
  statusLine: "HTTP/1.1 405 Method Not Allowed",
  allow: ALLOW,
  contentType: "text/plain; charset=utf-8",
  connection: "close",
  body: "Method Not Allowed\n",
  closed: true,
};
/** The answer to a CONNECT: the 405 status line with the methods the maintenance boot serves, nothing after it, and the socket ends. */
const CONNECT_REFUSED = { statusLine: "HTTP/1.1 405 Method Not Allowed", allow: ALLOW, body: "", closed: true };
/** A plain 400, and the connection closes: the answer to a handshake with such a method, and Node's parser refusing a request. */
const BAD_REQUEST = { statusLine: "HTTP/1.1 400 Bad Request", closed: true };
/** A handshake the maintenance boot does not serve: the connection closes without a byte. */
const DROPPED = { statusLine: "", body: "", closed: true };
/** The full gateway's answer to a target it cannot read: a plain 400 that repeats nothing of it. */
const TARGET_REFUSED = { statusLine: "HTTP/1.1 400 Bad Request", contentType: "text/plain; charset=utf-8", body: "Bad Request\n", closed: true };

let tempDir = "";
let port = 0;
let token = "";
let raw: RawHttp;
let gateway: { start(): Promise<void>; stop(): Promise<void> };
let listenSpy: { mockRestore(): void } | undefined;
/** Unhandled rejections and uncaught exceptions during a test: the maintenance boot has to stay up. */
const processErrors: unknown[] = [];
const recordProcessError = (error: unknown) => { processErrors.push(error); };

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  tempDir = mkdtempSync(join(tmpdir(), "starlingai-maintenance-methods-"));
  const workspace = join(tempDir, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
    gateway: { port: CONFIG_PORT, jwtSecret: "m".repeat(40) },
    workspacePath: workspace,
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
  process.env["SAI_MUTABLE_CONFIG_PATH"] = join(tempDir, "runtime.overrides.json");
  // The token is signed with gateway.jwtSecret above, not a secret from the environment.
  delete process.env["SAI_JWT_SECRET"];
  process.env["SAI_SESSION_STORE"] = join(tempDir, "sessions.json");

  // The maintenance gateway listens on the configured port. That listen is moved to an ephemeral
  // port on 127.0.0.1, so the run collides with no port in use.
  let maintenanceServer: net.Server | undefined;
  const original = net.Server.prototype.listen as (...args: unknown[]) => net.Server;
  listenSpy = vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
    if (args[0] !== CONFIG_PORT) return original.apply(this, args);
    maintenanceServer = this;
    const callback = args.find((arg) => typeof arg === "function");
    return original.call(this, 0, "127.0.0.1", callback);
  } as typeof net.Server.prototype.listen);

  const { createMaintenanceGateway } = await import("../gateway/maintenance-gateway.js");
  const auth = await import("../gateway/auth.js");
  gateway = createMaintenanceGateway();
  await gateway.start();
  const address = maintenanceServer?.address();
  if (!address || typeof address !== "object") throw new Error("the maintenance gateway did not listen");
  port = address.port;
  raw = rawHttp(port);
  token = await auth.createToken("admin", { role: "admin" });
  process.on("unhandledRejection", recordProcessError);
  process.on("uncaughtException", recordProcessError);
}, 60_000);

afterAll(async () => {
  process.off("unhandledRejection", recordProcessError);
  process.off("uncaughtException", recordProcessError);
  await gateway?.stop();
  listenSpy?.mockRestore();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  processErrors.length = 0;
});

describe("a maintenance boot, sent a method no Request can carry", () => {
  it("gets 405 with an Allow header for TRACE, wherever its path lies, and the connection closes", async () => {
    const targets = [
      // What it serves, and what it answers 503.
      "/healthz",
      "/health",
      "/api/auth/mode",
      "/api/admin/account-migration",
      "/api/sessions",
      "/nowhere",
      `http://127.0.0.1:${port}/healthz`,
    ];
    await raw.expectEach(Object.fromEntries(targets.map((target) => [target, raw.head(`TRACE ${target} HTTP/1.1`)])), METHOD_REFUSED);
    // With an admin's token and a body, the same.
    await raw.expectEach({
      "/api/admin/account-migration with a token and a body": raw.head("TRACE /api/admin/account-migration HTTP/1.1", `Authorization: Bearer ${token}`, "Content-Length: 2") + "{}",
    }, METHOD_REFUSED);
    expect(processErrors).toEqual([]);
  });

  it("answers TRACE before the route policy, where POST gets its 401", async () => {
    const ordinary = await raw.exchange(raw.head("POST /api/admin/account-migration HTTP/1.1", "Content-Length: 0", "Connection: close"));
    expect(ordinary.statusLine).toBe("HTTP/1.1 401 Unauthorized");
    await raw.expectEach({ "/api/admin/account-migration": raw.head("TRACE /api/admin/account-migration HTTP/1.1") }, METHOD_REFUSED);
    expect(processErrors).toEqual([]);
  });

  it("delivers the 405 to a TRACE whose body is larger than the cap and still coming in, and closes the connection once it is dropped", async () => {
    // A client must not send a body with TRACE (RFC 9110, 9.3.8), but one that does still gets the
    // answer, and it is not read against the cap of a body the maintenance boot serves.
    const body = "a".repeat(8 * 1024 * 1024);
    await raw.expectEach({
      "8 MiB, declared": raw.head("TRACE /healthz HTTP/1.1", `Content-Length: ${body.length}`) + body,
      "8 MiB, chunked": raw.head("TRACE /healthz HTTP/1.1", "Transfer-Encoding: chunked") + `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
    }, METHOD_REFUSED);
    expect(processErrors).toEqual([]);
  });

  it("delivers the 405 to a TRACE whose body is larger than the gateway drops, then closes within the bounds", async () => {
    // Read and dropped are at most 64 MiB or 500 ms of a body (gateway/unread-body.ts), not the whole
    // body: the 405 goes out before that, and the connection closes with the rest unread.
    const declared = 100 * 1024 * 1024;
    const upload = await raw.upload(raw.head("TRACE /healthz HTTP/1.1", `Content-Length: ${declared}`), declared);
    expect(shaped(upload, METHOD_REFUSED)).toEqual(METHOD_REFUSED);
    expect(upload.closedAfterMs! - upload.answeredAfterMs!).toBeLessThan(2_000);
    expect(upload.written).toBeLessThan(declared);
    expect(processErrors).toEqual([]);
  });

  it("answers a TRACE at once when its body stops coming, and closes the connection within the bounds", async () => {
    // The body is not waited for: the 405 comes before it would have been read to its end, and the
    // connection is held no longer than the gateway waits for the rest of an unread body.
    const upload = await raw.upload(raw.head("TRACE /healthz HTTP/1.1", `Content-Length: ${1024 * 1024}`), 64 * 1024);
    expect(shaped(upload, METHOD_REFUSED)).toEqual(METHOD_REFUSED);
    expect(upload.answeredAfterMs).toBeLessThan(UNREAD_BODY_LIMITS.timeoutMs);
    expect(upload.closedAfterMs! - upload.answeredAfterMs!).toBeLessThan(2_000);
    expect(processErrors).toEqual([]);
  });

  it("gets a 405 status line for CONNECT, whatever its target and whatever follows it, and the socket ends", async () => {
    await raw.expectEach({
      "an authority": raw.head("CONNECT 127.0.0.1:443 HTTP/1.1"),
      "a path": raw.head("CONNECT /healthz HTTP/1.1"),
      "the gateway itself, with a token": raw.head(`CONNECT 127.0.0.1:${port} HTTP/1.1`, `Authorization: Bearer ${token}`),
      // What a client sends after the head goes nowhere: the request behind it is not served.
      "an authority, with a request behind it": raw.head("CONNECT 127.0.0.1:443 HTTP/1.1") + raw.head("GET /healthz HTTP/1.1"),
    }, CONNECT_REFUSED);
    expect(processErrors).toEqual([]);
  });

  it("answers the requests pipelined in front of a CONNECT or a TRACE handshake before refusing it, each with its own answer", async () => {
    // The refusal went out on the socket as soon as the CONNECT or the handshake was parsed, and the
    // socket closed: the answers to the requests in front of it were lost, and the client read the
    // refusal as the first one's.
    const get = raw.head("GET /healthz HTTP/1.1");
    const connect = raw.head("CONNECT 127.0.0.1:443 HTTP/1.1");
    const handshake = raw.handshakeHead("TRACE", "/ws");
    const answers = await Promise.all([get + connect, get + get + connect, get + handshake].map((bytes) => raw.exchange(bytes)));
    expect(answers.map((answer) => shaped(answer, { statusLines: [], closed: true }))).toEqual([
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 405 Method Not Allowed"], closed: true },
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 200 OK", "HTTP/1.1 405 Method Not Allowed"], closed: true },
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 400 Bad Request"], closed: true },
    ]);
    expect(processErrors).toEqual([]);
  });

  it("refuses a WebSocket handshake with TRACE as an unreadable target, on every path, and drops any other as before", async () => {
    await raw.expectEach(Object.fromEntries(["/ws", "/ws/browser-vnc/x", "/healthz", "/nowhere"].map((target) => [target, raw.handshakeHead("TRACE", target)])), BAD_REQUEST);
    await raw.expectEach({ "/ws": raw.handshakeHead("GET", "/ws"), "/healthz": raw.handshakeHead("GET", "/healthz") }, DROPPED);
    expect(processErrors).toEqual([]);
  });

  it("leaves TRACK and every spelling not in upper case to Node's parser, which answers 400", async () => {
    const requests: Record<string, string> = {};
    for (const method of ["TRACK", "track", "Track", "trace", "Trace", "connect", "Connect"]) {
      requests[method] = raw.head(`${method} ${method.toUpperCase() === "CONNECT" ? "127.0.0.1:443" : "/healthz"} HTTP/1.1`);
      requests[`${method} handshake`] = raw.handshakeHead(method, "/ws");
    }
    await raw.expectEach(requests, BAD_REQUEST);
    expect(processErrors).toEqual([]);
  });

  it("reads a target as the full gateway does, before the method: one it cannot read gets the 400, TRACE included", async () => {
    // The full gateway checks the target first (gateway/request-target.ts). Here a target no Request
    // could be built from got a bare 500 and an error in the log, and a TRACE to one the 405.
    await raw.expectEach({
      "a port out of range": raw.head("GET //x:99999/healthz HTTP/1.1", "Connection: close"),
      "a user name and password": raw.head("GET //user:pass@127.0.0.1/healthz HTTP/1.1", "Connection: close"),
      "TRACE, a port out of range": raw.head("TRACE //x:99999/healthz HTTP/1.1", "Connection: close"),
      "TRACE, a user name and password": raw.head("TRACE //user:pass@127.0.0.1/healthz HTTP/1.1", "Connection: close"),
      // Read differently than they were sent, outside /api's routes: served as /healthz before.
      "a dot segment": raw.head("GET /api/../healthz HTTP/1.1", "Connection: close"),
      "a file URL": raw.head("GET file:///api/healthz HTTP/1.1", "Connection: close"),
    }, TARGET_REFUSED);
    // A handshake to such a target gets the full gateway's 400 as well, where it was dropped.
    await raw.expectEach({ "a handshake, a port out of range": raw.handshakeHead("GET", "//x:99999/ws") }, BAD_REQUEST);
    // /api's routes are left to the router, as at the full gateway.
    const api = await raw.exchange(raw.head("GET /api/x/../auth/mode HTTP/1.1", "Connection: close"));
    expect(api.statusLine).toBe("HTTP/1.1 200 OK");
    expect(processErrors).toEqual([]);
  });

  it("leaves the maintenance boot serving", async () => {
    const answer = await raw.exchange(raw.head("GET /healthz HTTP/1.1", "Connection: close"));
    expect(answer.statusLine).toBe("HTTP/1.1 200 OK");
    expect(JSON.parse(answer.body)).toEqual({ status: "ok", maintenance: "account-migration" });
    expect(processErrors).toEqual([]);
  });
});
