/**
 * The docker-socket proxy refuses a request head in which the daemon could read a second request.
 *
 * An attach and an exec-start go to the daemon with their head as it came, and the headers of every
 * other request are copied. Where the proxy and the daemon did not see the same end of a line or of
 * the body, the bytes after it were a second request to the daemon, and no rule of the proxy had seen
 * it: a GET /_ping carried a POST /containers/create of a privileged container behind a bare line
 * feed. Driven through the real server (createProxyServer) in front of a fake daemon on
 * DOCKER_SOCKET_PATH that keeps every byte it is sent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import net from "node:net";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain .mjs, no types
import { requestHeadRefusal } from "../../../../docker/docker-socket-proxy/filter.mjs";

const socketPath = process.platform === "win32"
  ? `\\\\.\\pipe\\sai-proxy-head-${process.pid}`
  : join(tmpdir(), `sai-proxy-head-${process.pid}.sock`);

let daemon: net.Server;
let proxy: net.Server;
let proxyPort = 0;
let received = "";

beforeAll(async () => {
  daemon = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.on("error", () => { /* the proxy may close first */ });
    sock.on("data", (chunk) => { received += chunk.toString("latin1"); });
    sock.once("data", () => sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK"));
  });
  if (process.platform !== "win32") rmSync(socketPath, { force: true });
  await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
  // Read by server.mjs when it loads, so it is set before the import.
  process.env["DOCKER_SOCKET_PATH"] = socketPath;
  // @ts-expect-error — plain .mjs, no types
  const { createProxyServer } = await import("../../../../docker/docker-socket-proxy/server.mjs");
  proxy = createProxyServer();
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyPort = (proxy.address() as net.AddressInfo).port;
});

afterAll(async () => {
  delete process.env["DOCKER_SOCKET_PATH"];
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await new Promise<void>((resolve) => daemon.close(() => resolve()));
});

beforeEach(() => { received = ""; });

/** What the proxy answers to `request`, sent as it is, byte for byte. */
const send = (request: string): Promise<string> => new Promise((resolve, reject) => {
  const client = net.connect(proxyPort, "127.0.0.1", () => client.write(Buffer.from(request, "latin1")));
  let got = "";
  const timer = setTimeout(() => { client.destroy(); resolve(got); }, 3000);
  client.on("data", (chunk) => { got += chunk.toString("latin1"); });
  client.on("error", reject);
  client.on("close", () => { clearTimeout(timer); resolve(got); });
});

const CREATE = '{"Image":"alpine","HostConfig":{"Privileged":true,"Binds":["/:/host"]}}';
const create = (eol: string) => [
  "POST /v1.55/containers/create HTTP/1.1", "Host: docker", "Content-Type: application/json", `Content-Length: ${CREATE.length}`, "", CREATE,
].join(eol);
const EXEC_START = `POST /v1.55/exec/${"a".repeat(64)}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\n`;

describe("a second request in the head of the first", () => {
  it("is refused with a 400 and reaches no daemon", async () => {
    const inBody = `0\r\n\r\n${create("\r\n")}`;
    const shapes: Array<[shape: string, request: string]> = [
      ["behind a bare line feed in a header of a ping", `GET /v1.55/_ping HTTP/1.1\r\nHost: docker\r\nX-A: b\n\n${create("\n")}\r\n\r\n`],
      ["after a chunked body, inside the Content-Length beside it", `${EXEC_START}Content-Length: ${inBody.length}\r\nTransfer-Encoding: chunked\r\n\r\n${inBody}`],
      ["after a body whose length is given on a folded line", `${EXEC_START}X-A: b\r\n Content-Length: ${create("\r\n").length}\r\n\r\n${create("\r\n")}`],
      ["after a body whose length is given twice", `${EXEC_START}Content-Length: ${create("\r\n").length}\r\nContent-Length: 0\r\n\r\n${create("\r\n")}`],
    ];
    for (const [shape, request] of shapes) {
      expect(await send(request), shape).toMatch(/^HTTP\/1\.1 400 [\s\S]*docker-socket-proxy refused: a malformed request head: /);
      expect(received, shape).toBe("");
    }
  });

  it("does not stop the requests the docker CLI sends", async () => {
    expect(await send("GET /v1.55/_ping HTTP/1.1\r\nHost: docker\r\nUser-Agent: Docker-Client/29.1.0 (linux)\r\nAccept-Encoding: gzip\r\n\r\n")).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(received).toContain("GET /v1.55/_ping HTTP/1.1\r\n");
    received = "";
    expect(await send(`${EXEC_START}Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 15\r\n\r\n{"Detach":true}`)).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(received).toContain('/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 15\r\n\r\n{"Detach":true}');
  });
});

describe("requestHeadRefusal", () => {
  const HEAD = ["POST /v1.55/containers/x/attach?stream=1 HTTP/1.1", "Host: docker", "Content-Type: text/plain", "Upgrade: tcp", "Content-Length: 0"];
  const withLine = (line: string) => [...HEAD, line].join("\r\n");

  it("takes a head as the docker CLI, Node and curl send it", () => {
    for (const head of [
      HEAD.join("\r\n"), "GET /_ping HTTP/1.1\r\nHost: 127.0.0.1:2375\r\nConnection: close", "HEAD /_ping HTTP/1.1\r\nHost: docker",
      "GET /_ping HTTP/1.0", withLine("X-Empty:"), withLine("X-Tab:\ta\tb"), withLine("X-Colon: a:b"), withLine("X-Latin: \xe4\xf6"),
    ]) {
      expect(requestHeadRefusal(head), JSON.stringify(head)).toBeNull();
    }
  });

  it("refuses each shape the proxy and the daemon could read differently, and says which it is", () => {
    for (const [head, reason] of [
      ["", /^the first line/], ["GET /_ping", /^the first line/], ["GET  /_ping HTTP/1.1", /^the first line/], ["get /_ping HTTP/1.1", /^the first line/],
      ["GET /_ping HTTP/1.1 x", /^the first line/], ["GET /_ping\nX: HTTP/1.1", /^the first line/], ["PRI * HTTP/2.0", /^the first line/],
      [withLine("X-A: b\nX-B: c"), /control character/], [withLine("X-A: b\rX-B: c"), /control character/], [withLine("X-A: b\0"), /control character/],
      [withLine(" folded"), /second line/], [withLine("\tContent-Length: 5"), /second line/],
      [withLine("no header"), /no header/], [withLine(": x"), /no header/], [withLine("Content-Length : 5"), /no header/], [withLine("X\xe4: 1"), /no header/],
      [withLine("Transfer-Encoding: chunked"), /Transfer-Encoding/], [withLine("transfer-encoding: identity"), /Transfer-Encoding/],
      [withLine("Content-Length: 0"), /Content-Length/], [withLine("content-length: 5"), /Content-Length/],
    ] as const) {
      expect(requestHeadRefusal(head), JSON.stringify(head)).toMatch(reason);
    }
    for (const length of ["", "-1", "+5", "0x10", "1e3", "5, 5", "5 0", "5\xa0", "9".repeat(16)]) {
      expect(requestHeadRefusal(`GET /_ping HTTP/1.1\r\nContent-Length: ${length}`), length).toMatch(/Content-Length/);
    }
  });
});
