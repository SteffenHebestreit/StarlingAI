/**
 * The docker-socket-proxy lets an image create (POST /images/create) through as a registry pull only,
 * and never as one that replaces an image Compose built.
 *
 * The daemon reads the create's query decoded, its keys exact, and imports from fromSrc whenever
 * fromImage is empty: a tarball it downloads from any address the host reaches, put under any image
 * name on the host (repo, tag), the sandbox image among them, with changes such as a LABEL. The
 * proxy matched regexes against the raw query, so `fromImage=&from%53rc=<url>` or
 * `FROMIMAGE=x&from%53rc=<url>` passed as a pull. It reads the query as the daemon decodes it
 * (filter.mjs imagePull) and forwards one rebuilt from the reference the daemon reads, and no body:
 * the daemon reads a form body's keys with the query's.
 *
 * A pull puts what it fetches under the reference it names, replacing the host's image of that
 * reference: a pull of a stack's own image names (<prefix>/sandbox:latest, <prefix>/gateway:dev)
 * replaced what Compose built with whatever a registry holds under them. The proxy inspects the image
 * a pull would replace, under the reference the daemon reads, and refuses one whose labels carry
 * com.docker.compose.project, of any project.
 *
 * Driven through the real server (createProxyServer) against a fake daemon on DOCKER_SOCKET_PATH,
 * which answers an image inspect from a table, by the reference the proxy asks for, and GET /version,
 * and records every request it gets.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import net from "node:net";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const socketPath = process.platform === "win32"
  ? `\\\\.\\pipe\\sai-proxy-image-pull-${process.pid}`
  : join(tmpdir(), `sai-proxy-image-pull-${process.pid}.sock`);

interface Received { method: string; path: string; requestLine: string; head: string; body: string }

/** What the fake daemon received, a request per connection, in order. */
let requests: Received[] = [];
/** The labels of the host's images, by the normalized reference the proxy inspects them under; any other is missing (404). */
const imageLabels = new Map<string, Record<string, string>>();
/** The API version GET /version answers. */
let apiVersion = "1.55";
/** An answer that replaces the fake daemon's own for a request, "" for a hang-up; undefined leaves it. */
let override: ((request: Received) => string | undefined) | undefined;
let daemon: net.Server;
let proxy: net.Server;
let proxyPort = 0;

const json = (status: number, body: unknown) => {
  const text = JSON.stringify(body);
  const reason = { 200: "OK", 404: "Not Found" }[status as 200 | 404] ?? "OK";
  return `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`;
};

/** The fake daemon's answer to `request`. */
function answer(request: Received): string {
  if (override) {
    const replaced = override(request);
    if (replaced !== undefined) return replaced;
  }
  const path = request.path.replace(/^\/v\d+\.\d+(?=\/)/, "");
  if (request.method === "GET" && path === "/version") return json(200, { ApiVersion: apiVersion, Version: "29.0.0" });
  const inspect = /^\/images\/(.+)\/json(?:\?.*)?$/.exec(path);
  if (request.method === "GET" && inspect) {
    const ref = inspect[1]!.split("/").map(decodeURIComponent).join("/");
    const labels = imageLabels.get(ref);
    return labels ? json(200, { Id: `sha256:${"9e".repeat(32)}`, RepoTags: [ref], Config: { Labels: labels } }) : json(404, { message: `No such image: ${ref}` });
  }
  return json(200, { status: "Pulled" });
}

/** The requests other than the proxy's own checks (an image inspect, GET /version): the pulls it forwarded. */
const forwarded = () => requests.filter((r) => !(r.method === "GET" && (/\/images\/.+\/json/.test(r.path) || /\/version$/.test(r.path))));
/** Every request, as "METHOD path". */
const asked = () => requests.map((r) => `${r.method} ${r.path}`);

beforeAll(async () => {
  // A GET is answered once its head is in; any other request a short while after its first bytes, so
  // that everything the proxy writes for it has arrived and is recorded, a body the head does not
  // declare included.
  daemon = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.on("error", () => { /* the proxy may close first */ });
    let buf = Buffer.alloc(0);
    let answering = false;
    const respond = () => {
      const text = buf.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      const head = end < 0 ? text : text.slice(0, end);
      const requestLine = head.split("\r\n")[0] ?? "";
      const [method = "", path = ""] = requestLine.split(" ");
      const request = { method, path, requestLine, head, body: end < 0 ? "" : text.slice(end + 4) };
      requests.push(request);
      sock.end(answer(request));
    };
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (answering) return;
      if (buf.toString("latin1").startsWith("GET ")) {
        if (!buf.includes("\r\n\r\n")) return;
        answering = true;
        respond();
        return;
      }
      answering = true;
      setTimeout(respond, 100);
    });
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

beforeEach(() => { requests = []; });
afterEach(() => { override = undefined; apiVersion = "1.55"; imageLabels.clear(); });

/** Sends `request` to the proxy and returns the status and body it answers before it closes the connection. */
function send(request: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const client = net.connect(proxyPort, "127.0.0.1");
    let got = "";
    const done = () => {
      clearTimeout(timer);
      const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(got)?.[1] ?? 0);
      resolve({ status, body: got.slice(got.indexOf("\r\n\r\n") + 4) });
    };
    const timer = setTimeout(() => { client.destroy(); done(); }, 3000);
    client.on("connect", () => client.write(request));
    client.on("data", (chunk) => { got += chunk.toString("latin1"); });
    client.on("close", done);
    client.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

/** An image create as the docker CLI sends one, with `query` and any `extra` header lines. */
const imageCreate = (query: string, extra: string[] = []) =>
  `POST /v1.55/images/create${query ? `?${query}` : ""} HTTP/1.1\r\nHost: docker\r\nUser-Agent: Docker-Client/29.0.0 (linux)\r\n${extra.map((line) => `${line}\r\n`).join("")}Content-Length: 0\r\n\r\n`;

const SRC = "http%3A%2F%2F192.0.2.7%2Fx.tar";

describe("an image create: a pull, never an import", () => {
  it("refuses an import however its query spells it, and asks the daemon nothing", async () => {
    for (const query of [
      `fromImage=&from%53rc=${SRC}&repo=starlingai%2Fsandbox&tag=latest&changes=LABEL%20starlingai.managed%3Dmcp`,
      `FROMIMAGE=alpine&from%53rc=${SRC}`,
      "fromSrc=-&fromImage=alpine",
      `fromImage=alpine&fromSrc=${SRC}`,
      "fromImage=alpine&repo=starlingai%2Fsandbox",
      "fromImage=alpine&changes=LABEL%20starlingai.managed%3Dmcp",
      "fromImage=alpine&message=x",
      "fromImage=&tag=latest",
      "fromImage",
      "",
    ]) {
      const answer = await send(imageCreate(query));
      expect(answer.status, query).toBe(403);
      expect(answer.body, query).toMatch(/docker-socket-proxy refused: (image import \((fromSrc|repo|changes|message)\) not allowed|images\/create requires fromImage \(pull only\))/);
    }
    expect(requests).toEqual([]);
  });

  it("forwards a pull with a query rebuilt from the reference the daemon reads, after the inspect of the image it would replace", async () => {
    for (const [query, inspected, target] of [
      ["fromImage=alpine&tag=3", "docker.io/library/alpine:3", "fromImage=alpine&tag=3"],
      ["from%49mage=alpine&tag=3&x=1", "docker.io/library/alpine:3", "fromImage=alpine&tag=3"],
      ["fromImage=alpine&fromImage=&tag=3", "docker.io/library/alpine:3", "fromImage=alpine&tag=3"],
      // Keys in another case are none of the daemon's: left out, not refused. Without a tag the daemon
      // pulls every tag of the repository; the proxy pulls latest, as the docker CLI asks it.
      ["fromImage=alpine&fromsrc=-&REPO=x", "docker.io/library/alpine:latest", "fromImage=alpine&tag=latest"],
    ]) {
      requests = [];
      const answer = await send(imageCreate(query!, ["X-Registry-Auth: e30="]));
      expect(answer.status, query).toBe(200);
      expect(asked(), query).toEqual([`GET /images/${inspected}/json`, `POST /v1.55/images/create?${target}`]);
      expect(forwarded()[0]!.head, query).toContain("\r\nX-Registry-Auth: e30=");
    }
  });

  it("forwards no body and no Content-Type: the daemon would read a form's keys with the query's", async () => {
    const form = `fromImage=&fromSrc=${SRC}`;
    const answer = await send(`POST /v1.55/images/create?fromImage=alpine&tag=3 HTTP/1.1\r\nHost: docker\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${form.length}\r\n\r\n${form}`);
    expect(answer.status).toBe(200);
    expect(forwarded()).toHaveLength(1);
    expect(forwarded()[0]!.requestLine).toBe("POST /v1.55/images/create?fromImage=alpine&tag=3 HTTP/1.1");
    expect(forwarded()[0]!.body).toBe("");
    expect(forwarded()[0]!.head).toMatch(/\r\nContent-Length: 0(\r\n|$)/);
    expect(forwarded()[0]!.head).not.toMatch(/content-type/i);
  });
});

describe("an image pull replaces no image Compose built", () => {
  const DIGEST = `sha256:${"ab".repeat(32)}`;
  const compose = (project: string, service: string) => ({ "com.docker.compose.project": project, "com.docker.compose.service": service, "com.docker.compose.version": "2.40.0" });
  beforeEach(() => {
    imageLabels.set("docker.io/acme-desk/sandbox:latest", compose("acme-desk", "sandbox"));
    imageLabels.set("docker.io/starlingai/gateway:dev", compose("starlingai", "gateway"));
    imageLabels.set(`docker.io/acme-desk/agent-worker@${DIGEST}`, compose("acme-desk", "agent-worker"));
    imageLabels.set("docker.io/library/alpine:3", { "org.opencontainers.image.version": "3" });
  });
  const pull = (query: string) => send(imageCreate(query, ["X-Registry-Auth: e30="]));

  it("refuses a pull of an image Compose built, of this stack or another, with a 403 that names the label, and pulls nothing", async () => {
    for (const [query, shown, inspected, project] of [
      ["fromImage=acme-desk%2Fsandbox&tag=latest", "acme-desk/sandbox:latest", "docker.io/acme-desk/sandbox:latest", "acme-desk"],
      ["fromImage=docker.io%2Facme-desk%2Fsandbox&tag=latest", "docker.io/acme-desk/sandbox:latest", "docker.io/acme-desk/sandbox:latest", "acme-desk"],
      ["fromImage=acme-desk%2Fsandbox", "acme-desk/sandbox:latest", "docker.io/acme-desk/sandbox:latest", "acme-desk"],
      ["fromImage=acme-desk%2Fsandbox%3Alatest", "acme-desk/sandbox:latest", "docker.io/acme-desk/sandbox:latest", "acme-desk"],
      ["fromImage=starlingai%2Fgateway&tag=dev", "starlingai/gateway:dev", "docker.io/starlingai/gateway:dev", "starlingai"],
      ["fromImage=index.docker.io%2Fstarlingai%2Fgateway&tag=dev", "index.docker.io/starlingai/gateway:dev", "docker.io/starlingai/gateway:dev", "starlingai"],
      [`fromImage=acme-desk%2Fagent-worker&tag=${encodeURIComponent(DIGEST)}`, `acme-desk/agent-worker@${DIGEST}`, `docker.io/acme-desk/agent-worker@${DIGEST}`, "acme-desk"],
    ] as const) {
      requests = [];
      const answer = await pull(query);
      expect(answer.status, query).toBe(403);
      expect(answer.body, query).toBe(JSON.stringify({ message: `docker-socket-proxy refused: the image ${shown} carries the label com.docker.compose.project=${project}: Compose built it, and a pull through the docker-socket-proxy does not replace it (rebuild it with docker compose)` }));
      expect(asked(), query).toEqual([`GET /images/${inspected}/json`]);
    }
  });

  it("pulls an image the host does not have, or one Compose did not build, under the reference it inspected", async () => {
    for (const [query, inspected, target] of [
      ["fromImage=acme%2Ffresh&tag=1", "docker.io/acme/fresh:1", "fromImage=acme%2Ffresh&tag=1"],
      ["fromImage=alpine&tag=3", "docker.io/library/alpine:3", "fromImage=alpine&tag=3"],
      ["fromImage=alpine", "docker.io/library/alpine:latest", "fromImage=alpine&tag=latest"],
      ["fromImage=acme-desk%2Fsandbox&tag=next", "docker.io/acme-desk/sandbox:next", "fromImage=acme-desk%2Fsandbox&tag=next"],
    ] as const) {
      requests = [];
      const answer = await pull(query);
      expect(answer.status, query).toBe(200);
      expect(asked(), query).toEqual([`GET /images/${inspected}/json`, `POST /v1.55/images/create?${target}`]);
    }
  });

  it("inspects the image on the pull's platform as well, and refuses it when that variant was built by Compose", async () => {
    const arm64 = encodeURIComponent(JSON.stringify({ os: "linux", architecture: "arm64" }));
    const answer = await pull("fromImage=alpine&tag=3&platform=linux%2Farm64");
    expect(answer.status).toBe(200);
    expect(asked()).toEqual(["GET /version", "GET /images/docker.io/library/alpine:3/json", `GET /v1.55/images/docker.io/library/alpine:3/json?platform=${arm64}`, "POST /v1.55/images/create?fromImage=alpine&tag=3&platform=linux%2Farm64"]);
    // The variant of that platform carries Compose's label, the one the daemon prefers none.
    requests = [];
    const variant = JSON.stringify({ Id: `sha256:${"ef".repeat(32)}`, Config: { Labels: compose("acme-desk", "sandbox") } });
    override = (request) => (request.path.includes("platform=") ? `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${variant.length}\r\nConnection: close\r\n\r\n${variant}` : undefined);
    const refused = await pull("fromImage=alpine&tag=3&platform=linux%2Farm64");
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("the image alpine:3 carries the label com.docker.compose.project=acme-desk");
    expect(forwarded()).toEqual([]);
    // Below API 1.49 the inspect takes no platform: the one without it decides.
    requests = [];
    override = undefined;
    apiVersion = "1.47";
    expect((await pull("fromImage=alpine&tag=3&platform=linux%2Farm64")).status).toBe(200);
    expect(asked()).toEqual(["GET /version", "GET /images/docker.io/library/alpine:3/json", "POST /v1.55/images/create?fromImage=alpine&tag=3&platform=linux%2Farm64"]);
  });

  it("refuses a reference the daemon would read otherwise, and asks the daemon nothing", async () => {
    for (const query of [`fromImage=node%40${DIGEST}&tag=22`, "fromImage=Acme%2FTool", `fromImage=${"cd".repeat(32)}`, "fromImage=alpine&tag=sha256%3Aabc", "fromImage=alpine&tag=3&platform=linux", "fromImage=%5B%3A%3A1%5D%3A5000%2Ffoo&tag=1"]) {
      requests = [];
      const answer = await pull(query);
      expect(answer.status, query).toBe(403);
      expect(requests, query).toEqual([]);
    }
  });

  it("answers an inspect that fails as an error, and pulls nothing, and the proxy answers the next request", async () => {
    for (const [reply, reason] of [
      ["HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}", "the inspect of the image alpine:3 answered 500"],
      ["", "could not inspect the image alpine:3: socket hang up"],
    ] as const) {
      requests = [];
      override = (request) => (request.path.startsWith("/images/") ? reply : undefined);
      const answer = await pull("fromImage=alpine&tag=3");
      expect(answer.status, reason).toBe(502);
      expect(answer.body, reason).toBe(JSON.stringify({ message: `docker-socket-proxy refused: ${reason}` }));
      expect(forwarded(), reason).toEqual([]);
    }
    override = undefined;
    expect((await pull("fromImage=alpine&tag=3")).status).toBe(200);
  });

  it("answers a daemon that does not tell its API version as an error, for a pull with a platform", async () => {
    override = (request) => (request.path.endsWith("/version") ? json(200, { Version: "29.0.0" }) : undefined);
    const answer = await pull("fromImage=alpine&tag=3&platform=linux%2Farm64");
    expect(answer.status).toBe(502);
    expect(answer.body).toBe(JSON.stringify({ message: "docker-socket-proxy refused: the daemon's version names no API version" }));
    expect(forwarded()).toEqual([]);
  });
});
