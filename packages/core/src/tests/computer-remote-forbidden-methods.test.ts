import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rawHttp, shaped, type RawHttp } from "./support/raw-http.js";

/**
 * The remote access sidecar answers a request whose method no Request can carry, and stays up.
 *
 * Its server built a Request from every incoming request in the request listener itself. The Fetch
 * standard forbids TRACE, and `new Request()` throws on it: thrown in the listener, that is an
 * uncaught exception, and computer-remote-main.ts has no handler for one, so a single TRACE, from
 * anyone who reaches the sidecar's port and before its token check, ended the process and every
 * remote session it held. A target the URL parser cannot read (`//x:99999/`), and one with a user
 * name or password, from which no Request is built, did the same. Node hands a CONNECT to the
 * server's "connect" event, which had no listener, so Node dropped the connection unanswered.
 *
 * Now the sidecar answers them as the gateway does (gateway/request-method.ts): a TRACE gets 405
 * with the methods the sidecar serves, and its connection closes once a body sent with it is
 * dropped; a CONNECT gets the same 405 status line, and its socket ends; Node's own parser answers
 * TRACK, and every spelling not in upper case, with 400 before any of this. A target is read as the
 * gateway reads it, and checked before the method, as the gateway checks it: one no Request can be
 * built from, or one read differently than it was sent, gets the gateway's 400 for a target it
 * cannot read (gateway/request-target.ts), TRACE included.
 *
 * These run against the sidecar's own process, started as its container starts it
 * (computer-remote-main.ts), on a free port on 127.0.0.1, over raw sockets: fetch refuses these
 * methods, and node:http's client writes every method in upper case.
 */

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "computer-remote-main.ts");
const CORE_TSCONFIG = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tsconfig.json");
const TSX_LOADER = createRequire(import.meta.url).resolve("tsx");
const TOKEN = "t".repeat(40);

/** The methods the sidecar serves: its routes are GET and POST, and HEAD comes with every GET route. */
const ALLOW = "GET, HEAD, POST";

/** The answer to a TRACE request: 405 with the methods the sidecar serves, and the connection closes. */
const METHOD_REFUSED = {
  statusLine: "HTTP/1.1 405 Method Not Allowed",
  allow: ALLOW,
  contentType: "text/plain; charset=utf-8",
  connection: "close",
  body: "Method Not Allowed\n",
  closed: true,
};
/** The answer to a CONNECT: the 405 status line with the methods the sidecar serves, nothing after it, and the socket ends. */
const CONNECT_REFUSED = { statusLine: "HTTP/1.1 405 Method Not Allowed", allow: ALLOW, body: "", closed: true };
/** A plain 400, and the connection closes: Node's parser refusing a request. */
const BAD_REQUEST = { statusLine: "HTTP/1.1 400 Bad Request", closed: true };
/** The gateway's answer to a target it cannot read: a plain 400 that repeats nothing of it. */
const TARGET_REFUSED = { statusLine: "HTTP/1.1 400 Bad Request", contentType: "text/plain; charset=utf-8", body: "Bad Request\n", closed: true };

let workDir = "";
let child: ChildProcess | undefined;
let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
let stderr = "";
let port = 0;
let raw: RawHttp;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A port nothing listens on right now, on 127.0.0.1. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(free));
    });
  });
}

/** The sidecar's answer to GET /health, once the connection closes. */
function health() {
  return raw.exchange(raw.head("GET /health HTTP/1.1", "Connection: close"));
}

/** The sidecar is still running, and /health answers. */
async function expectServing(): Promise<void> {
  const answer = await health();
  // A process that ended has closed its sockets before Node reports its exit.
  for (const deadline = Date.now() + 2_000; answer.statusLine === "" && !exited && Date.now() < deadline;) await pause(50);
  expect(exited, `the sidecar exited:\n${stderr.slice(-4_000)}`).toBeUndefined();
  expect(answer.statusLine).toBe("HTTP/1.1 200 OK");
  expect(JSON.parse(answer.body)).toMatchObject({ ok: true, healthy: true, activeSessions: 0 });
}

beforeAll(async () => {
  // A directory of its own: the entry point loads a .env from its working directory (dotenv/config).
  workDir = mkdtempSync(join(tmpdir(), "starlingai-computer-remote-"));
  port = await freePort();
  raw = rawHttp(port);
  child = spawn(process.execPath, ["--import", pathToFileURL(TSX_LOADER).href, MAIN], {
    cwd: workDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      LOG_LEVEL: "warn",
      TSX_TSCONFIG_PATH: CORE_TSCONFIG,
      SAI_COMPUTER_REMOTE_HOST: "127.0.0.1",
      SAI_COMPUTER_REMOTE_PORT: String(port),
      SAI_COMPUTER_REMOTE_TOKEN: TOKEN,
    },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  child.on("exit", (code, signal) => { exited = { code, signal }; });
  for (const deadline = Date.now() + 60_000; ;) {
    if (exited) throw new Error(`the sidecar exited at its start (${exited.code ?? exited.signal}):\n${stderr}`);
    if ((await health()).statusLine === "HTTP/1.1 200 OK") break;
    if (Date.now() > deadline) throw new Error(`the sidecar did not answer /health within 60 s:\n${stderr}`);
    await pause(200);
  }
}, 90_000);

afterAll(async () => {
  if (child && !exited) {
    const gone = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child.kill();
    await gone;
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("the remote access sidecar, sent a method no Request can carry", () => {
  it("survives a TRACE, which gets 405 with an Allow header, and keeps serving", async () => {
    const answer = await raw.exchange(raw.head("TRACE /health HTTP/1.1"));
    await expectServing();
    expect(shaped(answer, METHOD_REFUSED)).toEqual(METHOD_REFUSED);
  });

  it("gets 405 with an Allow header for TRACE, wherever its path lies, and the connection closes", async () => {
    const targets = [
      "/health",
      "/sessions/start",
      "/sessions/stop",
      "/sessions/x/health",
      "/sessions/x/display-topology",
      "/sessions/x/snapshot",
      "/sessions/x/windows",
      "/sessions/x/action",
      "/nowhere",
      `http://127.0.0.1:${port}/health`,
    ];
    await raw.expectEach(Object.fromEntries(targets.map((target) => [target, raw.head(`TRACE ${target} HTTP/1.1`)])), METHOD_REFUSED);
    // With the token and a body, and as a WebSocket handshake (the sidecar serves no upgrade, so
    // Node hands that to the request listener too), the same.
    await raw.expectEach({
      "/sessions/start with the token and a body": raw.head("TRACE /sessions/start HTTP/1.1", `Authorization: Bearer ${TOKEN}`, "Content-Length: 2") + "{}",
      "a handshake on /health": raw.handshakeHead("TRACE", "/health"),
    }, METHOD_REFUSED);
    await expectServing();
  });

  it("answers TRACE before the token check, where an ordinary method gets its 401", async () => {
    const ordinary = await raw.exchange(raw.head("POST /sessions/start HTTP/1.1", "Content-Length: 0", "Connection: close"));
    expect(ordinary.statusLine).toBe("HTTP/1.1 401 Unauthorized");
    await raw.expectEach({ "/sessions/start": raw.head("TRACE /sessions/start HTTP/1.1") }, METHOD_REFUSED);
    await expectServing();
  });

  it("delivers the 405 to a TRACE whose body is still coming in, and closes the connection once it is dropped", async () => {
    // A client must not send a body with TRACE (RFC 9110, 9.3.8), but one that does still gets the
    // answer: a socket closed with the body unread would be reset, and the 405 lost with it.
    const body = "a".repeat(8 * 1024 * 1024);
    await raw.expectEach({
      "8 MiB, declared": raw.head("TRACE /health HTTP/1.1", `Content-Length: ${body.length}`) + body,
      "8 MiB, chunked": raw.head("TRACE /health HTTP/1.1", "Transfer-Encoding: chunked") + `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
    }, METHOD_REFUSED);
    await expectServing();
  });

  it("gets a 405 status line for CONNECT, whatever its target and whatever follows it, and the socket ends", async () => {
    await raw.expectEach({
      "an authority": raw.head("CONNECT 127.0.0.1:443 HTTP/1.1"),
      "a path": raw.head("CONNECT /health HTTP/1.1"),
      "the sidecar itself, with the token": raw.head(`CONNECT 127.0.0.1:${port} HTTP/1.1`, `Authorization: Bearer ${TOKEN}`),
      // What a client sends after the head goes nowhere: the request behind it is not served.
      "an authority, with a request behind it": raw.head("CONNECT 127.0.0.1:443 HTTP/1.1") + raw.head("GET /health HTTP/1.1"),
    }, CONNECT_REFUSED);
    await expectServing();
  });

  it("answers the requests pipelined in front of a CONNECT before its 405, each with its own answer", async () => {
    // The 405 went out on the socket as soon as the CONNECT was parsed, and the socket ended: the
    // answers to the requests in front of it were lost, and the client read the 405 as the first
    // one's.
    const get = raw.head("GET /health HTTP/1.1");
    const connect = raw.head("CONNECT 127.0.0.1:443 HTTP/1.1");
    const answers = await Promise.all([raw.exchange(get + connect), raw.exchange(get + get + connect)]);
    expect(answers.map((answer) => shaped(answer, { statusLines: [], closed: true }))).toEqual([
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 405 Method Not Allowed"], closed: true },
      { statusLines: ["HTTP/1.1 200 OK", "HTTP/1.1 200 OK", "HTTP/1.1 405 Method Not Allowed"], closed: true },
    ]);
    await expectServing();
  });

  it("leaves TRACK and every spelling not in upper case to Node's parser, which answers 400", async () => {
    const requests: Record<string, string> = {};
    for (const method of ["TRACK", "track", "Track", "trace", "Trace", "connect", "Connect"]) {
      requests[method] = raw.head(`${method} ${method.toUpperCase() === "CONNECT" ? "127.0.0.1:443" : "/health"} HTTP/1.1`);
    }
    await raw.expectEach(requests, BAD_REQUEST);
    await expectServing();
  });

  it("answers a target no Request can be built from with the gateway's 400, and stays up", async () => {
    // Thrown in the request listener, each of these ended the process as a TRACE did.
    await raw.expectEach({
      "a port out of range": raw.head("GET //x:99999/health HTTP/1.1", "Connection: close"),
      "a user name and password": raw.head("GET //user:pass@127.0.0.1/health HTTP/1.1", "Connection: close"),
      "an absolute form with a user name": raw.head(`POST http://user@127.0.0.1:${port}/sessions/start HTTP/1.1`, `Authorization: Bearer ${TOKEN}`, "Content-Length: 2", "Connection: close") + "{}",
    }, TARGET_REFUSED);
    await expectServing();
  });

  it("reads a target as the gateway does, before the method: one it reads differently than it was sent gets the 400, TRACE included", async () => {
    // The gateway checks the target first (gateway/request-target.ts), so a TRACE to a target it
    // refuses gets that 400, not the 405; the sidecar answered these 405.
    await raw.expectEach({
      "TRACE, a port out of range": raw.head("TRACE //x:99999/health HTTP/1.1", "Connection: close"),
      "TRACE, a user name and password": raw.head("TRACE //user:pass@127.0.0.1/health HTTP/1.1", "Connection: close"),
      "TRACE, a dot segment": raw.head("TRACE /sessions/../health HTTP/1.1", "Connection: close"),
      // Served as /health before, as the URL parser reads them.
      "GET, a dot segment": raw.head("GET /sessions/../health HTTP/1.1", "Connection: close"),
      "GET, a backslash": raw.head("GET /sessions\\..\\health HTTP/1.1", "Connection: close"),
      "GET, a file URL": raw.head("GET file:///health HTTP/1.1", "Connection: close"),
    }, TARGET_REFUSED);
    // In canonical form, as the gateway's client sends every path (agent/computer-adapters/remote-bridge.ts), as before.
    await raw.expectEach({ "an absolute form": raw.head(`GET http://127.0.0.1:${port}/health HTTP/1.1`, "Connection: close") }, { statusLine: "HTTP/1.1 200 OK", closed: true });
    await expectServing();
  });
});

describe("the remote access sidecar, listening on an IPv6 address", () => {
  it("serves /health, where every request got the 400 for an unreadable target", async () => {
    // The sidecar read every target against a base URL built from its listen address, and
    // `http://:::8890` is no URL: every request, /health included, got the 400 for an unreadable
    // target, and nothing was logged. The container's healthcheck failed with no word why.
    const { createRemoteComputerServer } = await import("../agent/computer-remote/server.js");
    const ipv6Port = await freePort();
    const server = createRemoteComputerServer({ host: "::", port: ipv6Port, authToken: TOKEN });
    await server.start();
    try {
      // The tests' listen guard moves a bind to every interface to 127.0.0.1 (vitest.setup.ts); the
      // sidecar still has "::" as its listen address.
      const ipv6Raw = rawHttp(ipv6Port);
      const answer = await ipv6Raw.exchange(ipv6Raw.head("GET /health HTTP/1.1", "Connection: close"));
      expect(answer.statusLine).toBe("HTTP/1.1 200 OK");
      expect(JSON.parse(answer.body)).toMatchObject({ ok: true, healthy: true });
    } finally {
      await server.stop();
    }
  });
});
