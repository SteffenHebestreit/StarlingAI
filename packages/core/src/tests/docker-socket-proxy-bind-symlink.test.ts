/**
 * The docker-socket-proxy judges a bind source under the workspace by what it is on the host's disk.
 *
 * isAllowedBindSource judged a source by its text alone: under an allowed prefix, no "..", no secret's
 * name. A symlink under the workspace that points at /var/run/docker.sock or / passed, and the daemon
 * resolves a bind's source on the host when it mounts it, so the container got the host's Docker
 * socket or its root. The gateway writes the workspace (.:/workspace), and so does code in its
 * sandboxes (`ln -s / generated/x`). The proxy now sees the workspace mount source read-only, where
 * docker-compose.yml binds it (/host-workspace), and refuses a source under it any component of which
 * is a symlink or whose real path leaves it (bind-policy.mjs workspaceBindRefusal), and every source
 * under it while it cannot see it.
 *
 * Real directories in a temp dir stand in for the workspace as the proxy sees it. The links are
 * symlinks, or junctions on Windows, where a symlink needs a privilege a test run may not hold: a link
 * to a file is then not made, and the test that needs one is skipped (its title says so).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import net from "node:net";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WORKSPACE_VIEW, isAllowedBindSource, parseAllowedPrefixes, workspaceBindRefusal, workspaceView,
  // @ts-expect-error — plain .mjs, no types
} from "../../../../docker/docker-socket-proxy/bind-policy.mjs";
// @ts-expect-error — plain .mjs, no types
import { sanitizeCreateBody } from "../../../../docker/docker-socket-proxy/filter.mjs";

// The workspace as the proxy sees it, and a directory outside it that stands in for the host's /.
const view = mkdtempSync(join(tmpdir(), "sai-proxy-view-"));
const outside = mkdtempSync(join(tmpdir(), "sai-proxy-host-"));
mkdirSync(join(view, "workspace", "generated", "app"), { recursive: true });
mkdirSync(join(view, "workspace", "users", "a"), { recursive: true });
writeFileSync(join(outside, "docker.sock"), "");
/** A link at `path` to the directory `target`: a symlink, or on Windows a junction, which needs no privilege. */
const linkDir = (target: string, path: string) => symlinkSync(target, path, "junction");
linkDir(outside, join(view, "workspace", "generated", "escape"));
// A link that stays in the workspace: still none the gateway made, and a swap away from a real path.
linkDir(join(view, "workspace", "users", "a"), join(view, "workspace", "users", "b"));
/** Whether this platform let the test make a symlink to a file, the shape of the Docker socket's. */
const fileLinks = (() => {
  try {
    symlinkSync(join(outside, "docker.sock"), join(view, "workspace", "generated", "docker.sock"), "file");
    return true;
  } catch {
    return false;
  }
})();
/**
 * Links to `outside` whose names a Linux host keeps as they are and the proxy read otherwise: ending in
 * white space (it trimmed the source) or holding a backslash (it split the source there). Each is made
 * where this platform can make it and listed when it is there under exactly its name: Windows takes
 * one ending in a space, a no-break space or U+2028 (Node reaches it by its \\?\ path), but no tab
 * and no backslash in a name.
 */
const oddLinks = ["x ", "y\u00a0", "w\u2028", "z\t", "a\\b"].filter((name) => {
  try {
    linkDir(outside, join(view, "workspace", "generated", name));
    return fs.readdirSync(join(view, "workspace", "generated")).includes(name);
  } catch {
    return false;
  }
});

const LINUX = workspaceView("/srv/starlingai", view);
const DESKTOP = workspaceView("F:\\StarlingAI", view);
/** Docker Desktop's form of the workspace, F:\StarlingAI, spelled otherwise than path.Clean leaves it. */
const UNCLEAN_DESKTOP = [
  "//run/desktop/mnt/host/f/StarlingAI",
  "/run//desktop/mnt/host/f/StarlingAI",
  "/run/./desktop/mnt/host/f/StarlingAI",
  "/./run/desktop/mnt/host/f/StarlingAI",
  "/run/desktop/mnt/./host/f/StarlingAI",
];
/**
 * The disk as the proxy sees it on a Linux host, where no name drops a trailing dot: a name that ends
 * in one is not there. Windows, where these tests may run, finds `escape.` as `escape`.
 */
const linuxIo = {
  ...fs,
  lstatSync: (p: string) => {
    if (basename(p).endsWith(".")) throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: "ENOENT" });
    return fs.lstatSync(p);
  },
};
/** The reason a source with a component that ends in a dot is refused. */
const dotted = (component: string) =>
  `the source has a component that ends in a dot (${JSON.stringify(component)}), which Docker Desktop drops on its way to the drive, as Windows does: the daemon would mount another path than the one checked`;

afterAll(() => {
  rmSync(view, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("workspaceBindRefusal — a bind source under the workspace, as it is on the host's disk", () => {
  it("passes the workspace itself, a real directory in it, and a path not there yet, which the daemon makes as directories", () => {
    for (const source of [
      "/srv/starlingai",
      "/srv/starlingai/workspace/generated/app",
      "/srv/starlingai/workspace/generated/app/new/deeper",
      "/srv/starlingai//workspace/./generated/app/",
      "/srv/starlingai/workspace/not-there-yet",
    ]) {
      expect(workspaceBindRefusal(source, LINUX), source).toBeNull();
    }
  });

  it("refuses a source that is a symlink or passes through one, wherever it points", () => {
    for (const [source, link] of [
      ["/srv/starlingai/workspace/generated/escape", "/srv/starlingai/workspace/generated/escape"],
      ["/srv/starlingai/workspace/generated/escape/etc", "/srv/starlingai/workspace/generated/escape"],
      ["/srv/starlingai/workspace/generated/escape/not-there/x", "/srv/starlingai/workspace/generated/escape"],
      ["/srv/starlingai/workspace/users/b", "/srv/starlingai/workspace/users/b"],
    ] as const) {
      expect(workspaceBindRefusal(source, LINUX), source).toBe(`${link} is a symlink, which the daemon follows on the host, to any path there`);
    }
  });

  it.skipIf(!fileLinks)("refuses a symlink to a file, the Docker socket's shape (skipped where this platform cannot make a symlink to a file)", () => {
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/docker.sock", LINUX)).toMatch(/generated\/docker\.sock is a symlink/);
  });

  it("maps both forms of a Windows workspace, its drive path and Docker Desktop's, in any case", () => {
    for (const source of [
      "F:\\StarlingAI\\workspace\\generated\\app",
      "F:\\StarlingAI/workspace/generated/app",
      "/run/desktop/mnt/host/f/StarlingAI/workspace/generated/app",
      "/run/desktop/mnt/host/F/starlingai/workspace/generated/app",
    ]) {
      expect(workspaceBindRefusal(source, DESKTOP), source).toBeNull();
    }
    for (const source of [
      "F:\\StarlingAI\\workspace\\generated\\escape",
      "f:\\starlingai/workspace/generated/escape/x",
      "/run/desktop/mnt/host/f/StarlingAI/workspace/generated/escape",
    ]) {
      expect(workspaceBindRefusal(source, DESKTOP), source).toMatch(/generated\/escape is a symlink/);
    }
  });

  it("refuses a Linux workspace named in another case: on a host that tells case apart that is another directory", () => {
    for (const source of ["/SRV/starlingai/workspace/generated/app", "/srv/StarlingAI", "/srv/starlingAI/workspace"]) {
      expect(workspaceBindRefusal(source, LINUX), source).toBe("it names the workspace (/srv/starlingai) in another case, which on a host that tells case apart is another directory");
    }
  });

  it("leaves a source outside the workspace, and a named volume, to the text check", () => {
    for (const source of ["/srv/other/x", "/srv/starlingai-old/x", "gc-workspace", "/var/run/docker.sock", "C:\\Windows"]) {
      expect(workspaceBindRefusal(source, LINUX), source).toBeNull();
    }
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/escape", null)).toBeNull();
  });

  it("refuses every source under the workspace while the proxy cannot see it, and none outside it", () => {
    const notFile = join(view, "workspace", "generated", "app", "a-file");
    writeFileSync(notFile, "");
    for (const missingView of [join(view, "not-mounted"), notFile]) {
      const unseen = workspaceView("/srv/starlingai", missingView);
      expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/app", unseen)).toBe(
        `the docker-socket-proxy cannot see the workspace at ${missingView} (docker-compose.yml binds SAI_WORKSPACE_MOUNT_SOURCE there, read-only), so it cannot tell whether a path in it passes through a symlink`,
      );
      expect(workspaceBindRefusal("/srv/starlingai", unseen)).toMatch(/cannot see the workspace/);
      expect(workspaceBindRefusal("/srv/other/x", unseen)).toBeNull();
    }
  });

  it("refuses a source whose real path leaves the workspace though no component shows as a symlink", () => {
    const app = join(view, "workspace", "generated", "app");
    const io = { ...fs, realpathSync: (p: string) => (p === app ? outside : fs.realpathSync(p)) };
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/app", LINUX, io)).toBe(
      `the real path of /srv/starlingai/workspace/generated/app leaves the workspace: ${outside}`,
    );
  });

  it("fails closed when a component cannot be checked", () => {
    const io = { ...fs, lstatSync: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); } };
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/app", LINUX, io)).toBe(
      "the docker-socket-proxy could not check /srv/starlingai/workspace in the workspace: EACCES",
    );
  });

  it("refuses a '..' segment, which no check of the text lets through either", () => {
    expect(workspaceBindRefusal("/srv/starlingai/workspace/../x", LINUX)).toBe("the source has a \"..\" segment");
    expect(isAllowedBindSource("/srv/starlingai/workspace/../x", parseAllowedPrefixes("/srv/starlingai"))).toBe(false);
  });
});

/**
 * A Linux daemon takes a bind's source as it comes: the text before the first colon, then path.Clean,
 * which keeps a backslash and white space. The check trimmed the source and split it at a backslash
 * too, so it looked up another path than the daemon mounts: `generated/x ` as generated/x, which is not
 * there, and passed a symlink the daemon then followed.
 */
describe("workspaceBindRefusal — a source is checked only spelled as the daemon reads it", () => {
  const SPACED = "the source begins or ends in white space, which the daemon keeps: on the host it is part of a name";
  const BACKSLASH = "the source has a backslash, which a Linux host keeps as part of a name: it separates nothing there";
  const spaced = oddLinks.filter((name) => name !== name.trimEnd());

  it("refuses a source that begins or ends in white space, a link's name in the workspace among them", () => {
    expect(spaced.length, "a link whose name ends in white space was made").toBeGreaterThan(0);
    for (const name of spaced) {
      const source = `/srv/starlingai/workspace/generated/${name}`;
      expect(workspaceBindRefusal(source, LINUX), JSON.stringify(source)).toBe(SPACED);
    }
    for (const source of [" /srv/starlingai/workspace/generated/app", "/srv/starlingai/workspace/generated/app\n", "/srv/starlingai\u00a0"]) {
      expect(workspaceBindRefusal(source, LINUX), JSON.stringify(source)).toBe(SPACED);
    }
    expect(workspaceBindRefusal("F:\\StarlingAI\\workspace\\generated\\x ", DESKTOP)).toBe(SPACED);
  });

  it.skipIf(!oddLinks.includes("a\\b"))("refuses a link whose name holds a backslash (skipped where this platform has no backslash in a name)", () => {
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/a\\b", LINUX)).toBe(BACKSLASH);
  });

  it("refuses a backslash in a source of the Linux form, and takes it as the separator of a drive path", () => {
    for (const [source, workspace] of [
      ["/srv/starlingai\\x", LINUX],
      ["/srv/starlingai\\workspace\\generated\\app", LINUX],
      ["/srv/starlingai/workspace/generated\\escape", LINUX],
      ["/run/desktop/mnt/host/f/StarlingAI\\workspace\\generated\\app", DESKTOP],
    ] as const) {
      expect(workspaceBindRefusal(source, workspace), source).toBe(BACKSLASH);
    }
    expect(workspaceBindRefusal("F:\\StarlingAI\\workspace\\generated\\app", DESKTOP)).toBeNull();
  });

  // Docker Desktop on Windows drops a trailing dot of a path component on its way to the drive, as
  // Windows does: the proxy looked up generated/escape. in its view, found nothing there and passed the
  // source, while the daemon mounted generated/escape, the link.
  it("refuses a drive path, or Docker Desktop's form of one, any component of which ends in a dot", () => {
    for (const [source, dotted] of [
      ["F:\\StarlingAI\\workspace\\generated\\escape.", "escape."],
      ["F:\\StarlingAI/workspace/generated/escape./etc", "escape."],
      ["F:/StarlingAI/workspace/generated../escape", "generated.."],
      ["/run/desktop/mnt/host/f/StarlingAI/workspace/generated/escape.", "escape."],
      ["/run/desktop/mnt/host/f/StarlingAI/workspace/generated/app.../x", "app..."],
    ] as const) {
      expect(workspaceBindRefusal(source, DESKTOP), source).toBe(
        `the source has a component that ends in a dot (${JSON.stringify(dotted)}), which Docker Desktop drops on its way to the drive, as Windows does: the daemon would mount another path than the one checked`,
      );
    }
    // The "." segment, which the daemon drops, and the ".." segment keep their handling; a Linux host keeps a trailing dot.
    expect(workspaceBindRefusal("F:\\StarlingAI\\workspace\\.\\generated\\app", DESKTOP)).toBeNull();
    expect(workspaceBindRefusal("F:\\StarlingAI\\workspace\\..\\x", DESKTOP)).toBe("the source has a \"..\" segment");
    expect(workspaceBindRefusal("F:\\StarlingAI\\workspace\\generated\\.app", DESKTOP)).toBeNull();
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/app.", LINUX)).toBeNull();
  });

  // The daemon cleans a source (path.Clean) before Docker Desktop hands it to the drive, so the VM's
  // form spelled with a doubled "/" or a "." segment is the same path on the drive. The check took
  // only the clean spelling for Docker Desktop's form and read these as Linux paths: no dot refused,
  // and a Linux view, which has no generated/escape., passed the source, while the daemon mounted
  // generated/escape, the link.
  it("refuses Docker Desktop's form spelled otherwise than path.Clean leaves it, any component of which ends in a dot", () => {
    const prefixes = parseAllowedPrefixes("F:\\StarlingAI");
    for (const source of UNCLEAN_DESKTOP.map((head) => `${head}/workspace/generated/escape.`)) {
      expect(workspaceBindRefusal(source, DESKTOP, linuxIo), source).toBe(dotted("escape."));
      expect(isAllowedBindSource(source, prefixes), source).toBe(false);
    }
    for (const head of UNCLEAN_DESKTOP) {
      expect(workspaceBindRefusal(`${head}/workspace/generated/escape`, DESKTOP, linuxIo), head).toMatch(/generated\/escape is a symlink/);
      expect(workspaceBindRefusal(`${head}/workspace/generated/app`, DESKTOP, linuxIo), head).toBeNull();
      expect(isAllowedBindSource(`${head}/workspace/generated/app`, prefixes), head).toBe(true);
      // A workspace mount source so spelled is Docker Desktop's form as well, its case folded as the drive's.
      expect(workspaceBindRefusal("/run/desktop/mnt/host/f/starlingai/workspace/generated/app", workspaceView(head, view), linuxIo), head).toBeNull();
    }
  });

  it("looks each component up as spelled, white space inside the path included", () => {
    for (const name of spaced) {
      expect(workspaceBindRefusal(`/srv/starlingai/workspace/generated/${name}/etc`, LINUX), JSON.stringify(name)).toBe(
        `/srv/starlingai/workspace/generated/${name} is a symlink, which the daemon follows on the host, to any path there`,
      );
    }
    expect(workspaceBindRefusal("/srv/starlingai/workspace/generated/app /x", LINUX)).toBeNull();
  });
});

describe("workspaceView —the workspace mount source and where the proxy sees it", () => {
  it("is null without a host path: no source, or a named volume, which has no path to follow", () => {
    for (const source of [undefined, "", "  ", "gc-workspace"]) expect(workspaceView(source, view), String(source)).toBeNull();
  });
  it("takes both of a Windows path's forms, and the fixed view by default", () => {
    expect(workspaceView("F:\\StarlingAI")).toEqual({ prefixes: ["F:\\StarlingAI", "/run/desktop/mnt/host/f/StarlingAI"], view: WORKSPACE_VIEW });
    expect(workspaceView(" /srv/starlingai ", "/elsewhere")).toEqual({ prefixes: ["/srv/starlingai"], view: "/elsewhere" });
    expect(WORKSPACE_VIEW).toBe("/host-workspace");
  });
});

describe("sanitizeCreateBody — each host bind source of a create goes through the check of the disk", () => {
  const PREFIXES = parseAllowedPrefixes("/srv/starlingai");
  const policy = { bindSourceRefusal: (source: string) => workspaceBindRefusal(source, LINUX) };
  const create = (hostConfig: Record<string, unknown>) => sanitizeCreateBody({ Image: "alpine", HostConfig: hostConfig }, PREFIXES, policy);

  it("refuses a Binds entry or a bind mount through a symlink, naming it", () => {
    expect(() => create({ Binds: ["/srv/starlingai/workspace/generated/escape:/host"] })).toThrow(
      "Binds source refused: /srv/starlingai/workspace/generated/escape: /srv/starlingai/workspace/generated/escape is a symlink, which the daemon follows on the host, to any path there",
    );
    expect(() => create({ Binds: ["/srv/starlingai/workspace/generated/app:/app:ro", "/srv/starlingai/workspace/users/b/x:/x"] })).toThrow(/Binds source refused: \/srv\/starlingai\/workspace\/users\/b\/x: .*users\/b is a symlink/);
    expect(() => create({ Mounts: [{ Type: "bind", Source: "/srv/starlingai/workspace/generated/escape/etc", Target: "/etc2" }] })).toThrow(
      /^Mount bind source refused: \/srv\/starlingai\/workspace\/generated\/escape\/etc: .*generated\/escape is a symlink/,
    );
    expect(() => create({ mounts: [{ type: "bind", source: "/srv/starlingai/workspace/generated/escape" }] })).toThrow(/Mount bind source refused/);
  });

  // Refused by the text check or the check of the disk, whichever reads the spelling first; a bind
  // mount's source was handed to the check of the disk trimmed and forwarded as it came.
  it("refuses a Binds entry or a bind mount whose source ends in white space or holds a backslash", () => {
    for (const source of ["/srv/starlingai/workspace/generated/x ", "/srv/starlingai/workspace/generated/app ", "/srv/starlingai\\x"]) {
      expect(() => create({ Binds: [`${source}:/host`] }), JSON.stringify(source)).toThrow(/^Binds source (refused|not allowed): /);
      expect(() => create({ Mounts: [{ Type: "bind", Source: source, Target: "/host" }] }), JSON.stringify(source)).toThrow(/^Mount bind source (refused|not allowed): /);
    }
  });

  it("refuses a Binds entry or a bind mount in a drive path's form whose component ends in a dot", () => {
    const desktop = { bindSourceRefusal: (source: string) => workspaceBindRefusal(source, DESKTOP) };
    const createOnDesktop = (hostConfig: Record<string, unknown>) =>
      sanitizeCreateBody({ Image: "alpine", HostConfig: hostConfig }, parseAllowedPrefixes("F:\\StarlingAI"), desktop);
    for (const source of ["F:\\StarlingAI\\workspace\\generated\\escape.", "/run/desktop/mnt/host/f/StarlingAI/workspace/generated/escape./etc"]) {
      expect(() => createOnDesktop({ Binds: [`${source}:/host`] }), source).toThrow(/^Binds source (refused|not allowed): /);
      expect(() => createOnDesktop({ Mounts: [{ Type: "bind", Source: source, Target: "/host" }] }), source).toThrow(/^Mount bind source (refused|not allowed): /);
    }
    expect(createOnDesktop({ Binds: ["F:\\StarlingAI\\workspace\\generated\\app:/app"] }).HostConfig.binds).toEqual(["F:\\StarlingAI\\workspace\\generated\\app:/app"]);
  });

  it("refuses a Binds entry or a bind mount in Docker Desktop's form spelled otherwise than path.Clean leaves it, whose component ends in a dot", () => {
    const desktop = { bindSourceRefusal: (source: string) => workspaceBindRefusal(source, DESKTOP, linuxIo) };
    const createOnDesktop = (hostConfig: Record<string, unknown>) =>
      sanitizeCreateBody({ Image: "alpine", HostConfig: hostConfig }, parseAllowedPrefixes("F:\\StarlingAI"), desktop);
    for (const source of UNCLEAN_DESKTOP.map((head) => `${head}/workspace/generated/escape.`)) {
      expect(() => createOnDesktop({ Binds: [`${source}:/host`] }), source).toThrow(`Binds source not allowed: ${source}`);
      expect(() => createOnDesktop({ Mounts: [{ Type: "bind", Source: source, Target: "/host" }] }), source).toThrow(`Mount bind source not allowed: ${source}`);
    }
  });

  it("passes a real directory, a named volume and a tmpfs as before", () => {
    const out = create({
      Binds: ["/srv/starlingai/workspace/generated/app:/app:ro", "gc-workspace:/workspace"],
      Mounts: [{ Type: "bind", Source: "/srv/starlingai/workspace/users/a", Target: "/workspace" }, { Type: "tmpfs", Target: "/tmp" }, { Type: "volume", Source: "data", Target: "/data" }],
    });
    expect(out.HostConfig.binds).toEqual(["/srv/starlingai/workspace/generated/app:/app:ro", "gc-workspace:/workspace"]);
    expect(out.HostConfig.mounts).toHaveLength(3);
  });

  it("asks the disk only once the text check has passed a source", () => {
    const asked: string[] = [];
    const counting = { bindSourceRefusal: (source: string) => { asked.push(source); return null; } };
    expect(() => sanitizeCreateBody({ Image: "alpine", HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } }, PREFIXES, counting)).toThrow("Binds source not allowed: /var/run/docker.sock");
    sanitizeCreateBody({ Image: "alpine", HostConfig: { Binds: ["gc-workspace:/w", "/srv/starlingai/workspace:/w2"] } }, PREFIXES, counting);
    expect(asked).toEqual(["/srv/starlingai/workspace"]);
  });
});

/**
 * Through the real server (createProxyServer) against a fake daemon on DOCKER_SOCKET_PATH, which
 * answers every create with a 201 and records it, with the workspace mount source and its view set
 * in the environment as compose sets them.
 */
describe("the proxy server — a create that binds through a symlink in the workspace", () => {
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\sai-proxy-bind-symlink-${process.pid}`
    : join(tmpdir(), `sai-proxy-bind-symlink-${process.pid}.sock`);
  const saved = { mountSource: process.env["SAI_WORKSPACE_MOUNT_SOURCE"], view: process.env["SAI_PROXY_WORKSPACE_VIEW"] };
  let forwarded: string[] = [];
  let daemon: net.Server;
  let proxy: net.Server;
  let proxyPort = 0;

  beforeAll(async () => {
    daemon = net.createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => { /* the proxy may close first */ });
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(buf.slice(0, end))?.[1] ?? 0);
        if (buf.length < end + 4 + length) return;
        forwarded.push(`${buf.slice(0, buf.indexOf("\r\n"))}\n${buf.slice(end + 4, end + 4 + length)}`);
        const body = JSON.stringify({ Id: "d4".repeat(32), Warnings: [] });
        sock.end(`HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      });
    });
    if (process.platform !== "win32") rmSync(socketPath, { force: true });
    await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
    // Read by server.mjs when it loads, so they are set before the import.
    process.env["DOCKER_SOCKET_PATH"] = socketPath;
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = "/srv/starlingai";
    process.env["SAI_PROXY_WORKSPACE_VIEW"] = view;
    // @ts-expect-error — plain .mjs, no types
    const { createProxyServer } = await import("../../../../docker/docker-socket-proxy/server.mjs");
    proxy = createProxyServer();
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    delete process.env["DOCKER_SOCKET_PATH"];
    for (const [key, value] of [["SAI_WORKSPACE_MOUNT_SOURCE", saved.mountSource], ["SAI_PROXY_WORKSPACE_VIEW", saved.view]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  });

  beforeEach(() => { forwarded = []; });

  /** Sends a container create with `body` and returns the status and body the proxy answers. */
  const createContainer = (body: unknown): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
    const json = JSON.stringify(body);
    const client = net.connect(proxyPort, "127.0.0.1");
    let got = "";
    client.on("connect", () => client.write(`POST /v1.55/containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`));
    client.on("data", (chunk) => { got += chunk.toString("latin1"); });
    client.on("close", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3}) /.exec(got)?.[1] ?? 0), body: got.slice(got.indexOf("\r\n\r\n") + 4) }));
    client.on("error", reject);
  });

  it("refuses it with a 403 that names the symlink, and forwards nothing", async () => {
    for (const hostConfig of [
      { Binds: ["/srv/starlingai/workspace/generated/escape:/host"] },
      { Mounts: [{ Type: "bind", Source: "/srv/starlingai/workspace/generated/escape", Target: "/host" }] },
    ]) {
      const answer = await createContainer({ Image: "alpine", HostConfig: hostConfig });
      expect(answer.status).toBe(403);
      expect(answer.body).toContain("docker-socket-proxy refused: ");
      expect(answer.body).toContain("/srv/starlingai/workspace/generated/escape is a symlink, which the daemon follows on the host");
    }
    expect(forwarded).toEqual([]);
  });

  it("refuses with a 403 a bind of a link whose name ends in a space, which the check read without it, and forwards nothing", async () => {
    for (const hostConfig of [
      { Binds: ["/srv/starlingai/workspace/generated/x :/host"] },
      { Mounts: [{ Type: "bind", Source: "/srv/starlingai/workspace/generated/x ", Target: "/host" }] },
    ]) {
      const answer = await createContainer({ Image: "alpine", HostConfig: hostConfig });
      expect(answer.status, JSON.stringify(hostConfig)).toBe(403);
      expect(answer.body).toContain("docker-socket-proxy refused: ");
    }
    expect(forwarded).toEqual([]);
  });

  it("forwards a create that binds a real directory of the workspace", async () => {
    const answer = await createContainer({ Image: "alpine", HostConfig: { Binds: ["/srv/starlingai/workspace/generated/app:/app"] } });
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toContain("/srv/starlingai/workspace/generated/app:/app");
  });
});

describe("docker-compose.yml — the proxy sees the workspace mount source where it looks for it", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8").replace(/\r\n/g, "\n");
  const service = compose.slice(compose.indexOf("\n  docker-socket-proxy:\n"), compose.indexOf("\n  computer-remote:\n"));

  it("binds SAI_WORKSPACE_MOUNT_SOURCE into the proxy read-only at the view the proxy reads", () => {
    expect(service).toMatch(/\n {6}- \$\{SAI_PROXY_WORKSPACE_SOURCE:-\$\{SAI_WORKSPACE_MOUNT_SOURCE:-\.\}\}:\/host-workspace:ro\n/);
    expect(service).toContain("\n      - SAI_WORKSPACE_MOUNT_SOURCE=${SAI_WORKSPACE_MOUNT_SOURCE:-}\n");
    expect(WORKSPACE_VIEW).toBe("/host-workspace");
  });

  // root without DAC_READ_SEARCH is held to a directory's permissions like any user, so in a checkout
  // closed to others (0750, umask 027 or 077) the proxy could check no bind and refused each.
  it("gives the proxy the one capability it needs to look into a checkout closed to other users", () => {
    expect(service).toMatch(/\n {4}cap_drop:\n {6}- ALL\n(?: {4}#.*\n)* {4}cap_add:\n {6}- DAC_READ_SEARCH\n {4}[a-z_]+:/);
  });
});
