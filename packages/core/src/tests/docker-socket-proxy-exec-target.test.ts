/**
 * The docker-socket-proxy inspects the container an exec or attach names before it lets one through.
 *
 * Exec-create and attach passed on any container reference: an exec into the proxy's own container,
 * which holds the Docker socket and runs as root, gave whoever reaches the proxy the host's Engine
 * API without a rule. The proxy now asks the daemon for the target (GET /containers/{ref}/json),
 * refuses one that holds the engine, is privileged or holds more of the host's powers (filter.mjs
 * execTargetRefusal), and forwards
 * the call with the target's full Id in the path, so a name or an Id prefix that means another container by the time
 * the daemon reads it cannot change what was checked.
 *
 * Driven through the real server (createProxyServer) against a fake daemon on DOCKER_SOCKET_PATH,
 * which answers inspects of containers and of volumes from tables, records the volumes asked for, and
 * records every other request.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import os from "node:os";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const socketPath = process.platform === "win32"
  ? `\\\\.\\pipe\\sai-proxy-exec-target-${process.pid}`
  : join(tmpdir(), `sai-proxy-exec-target-${process.pid}.sock`);

const PROXY_ID = "e5".repeat(32);
/** The proxy's hostname here: a name set for its container, no Id, so it knows no Id of its own. */
const PROXY_HOSTNAME = "sai-docker-proxy";
const SANDBOX_ID = "b7".repeat(32);
/** What the fake daemon answers for GET /containers/{ref}/json, by every reference it accepts. */
const containers = new Map<string, Record<string, unknown>>();
const proxyInspect = {
  Id: PROXY_ID,
  Name: "/starlingai-docker-socket-proxy-1",
  HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro"], NetworkMode: "starlingai_starlingai-internal", Privileged: false },
  Mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: false }],
};
const sandboxInspect = { Id: SANDBOX_ID, Name: "/sai-sandbox-1", HostConfig: { NetworkMode: "none", Privileged: false }, Mounts: [] };
for (const ref of [PROXY_ID, PROXY_ID.slice(0, 12), "starlingai-docker-socket-proxy-1"]) containers.set(ref, proxyInspect);
for (const ref of [SANDBOX_ID, SANDBOX_ID.slice(0, 5), "sai-sandbox-1"]) containers.set(ref, sandboxInspect);
/**
 * Containers with more of the host's powers than an ordinary one, by name: what the check refuses in
 * each, and the reason it gives. kali-pentest adds NET_RAW and NET_ADMIN for its scans, and stays
 * reachable.
 */
const POWERED: Array<[name: string, rest: Record<string, unknown>, reason: string]> = [
  ["adds-sys-admin", { HostConfig: { CapAdd: ["CAP_SYS_ADMIN"] }, Mounts: [] }, 'a container with a capability added beyond NET_RAW and NET_ADMIN (CapAdd "CAP_SYS_ADMIN")'],
  ["seccomp-unconfined", { HostConfig: { SecurityOpt: ["seccomp:unconfined"] }, Mounts: [] }, 'a container with seccomp unconfined (SecurityOpt "seccomp:unconfined")'],
  ["apparmor-unconfined", { HostConfig: { SecurityOpt: ["apparmor=unconfined"] }, AppArmorProfile: "unconfined", Mounts: [] }, 'a container with AppArmor unconfined (SecurityOpt "apparmor=unconfined")'],
  [
    "binds-etc",
    { HostConfig: { Binds: ["/etc:/host-etc:ro"] }, Mounts: [{ Type: "bind", Source: "/etc", Destination: "/host-etc", RW: false }] },
    "a container with a bind of the host's /etc (/etc at /host-etc)",
  ],
  ["mounts-proc", { HostConfig: {}, Mounts: [{ Type: "bind", Source: "/proc/1", Destination: "/host-init", RW: false }] }, "a container with a bind of the host's /proc (/proc/1 at /host-init)"],
  // As a real daemon's inspect shows --security-opt systempaths=unconfined, seccomp=<a file that allows
  // every call>, label=disable, --device-cgroup-rule, and -v <a volume made with o=bind,device=/etc>.
  ["systempaths-unconfined", { HostConfig: { MaskedPaths: [], ReadonlyPaths: [], SecurityOpt: [] }, Mounts: [] }, "a container with systempaths unconfined (MaskedPaths [])"],
  [
    "seccomp-allow",
    { HostConfig: { SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","syscalls":[]}'] }, Mounts: [] },
    'a container with a seccomp profile that allows every system call (defaultAction "SCMP_ACT_ALLOW")',
  ],
  ["label-disable", { HostConfig: { SecurityOpt: ["label=disable"] }, Mounts: [] }, 'a container with SELinux labels disabled (SecurityOpt "label=disable")'],
  ["device-cgroup-rule", { HostConfig: { DeviceCgroupRules: ["c 1:3 rwm"] }, Mounts: [] }, 'a container with device cgroup rules (DeviceCgroupRules ["c 1:3 rwm"])'],
  [
    "volume-binds-etc",
    {
      HostConfig: { Binds: ["host-etc:/x:ro"] },
      Mounts: [{ Type: "volume", Name: "host-etc", Source: "/var/lib/docker/volumes/host-etc/_data", Destination: "/x", Driver: "local", Mode: "ro", RW: false }],
    },
    "a container with a bind of the host's /etc (/etc at /x, through the volume host-etc)",
  ],
  // seccomp=<a file that holds {}>, as the docker CLI sends it: a profile without a defaultAction, which the daemon loads as no filter.
  ["seccomp-empty", { HostConfig: { SecurityOpt: ["seccomp={}"] }, Mounts: [] }, "a container with a seccomp profile without a defaultAction, which turns seccomp off (SecurityOpt seccomp=)"],
  // The daemon keeps the profile as the create gave it, and its decoder loads the last spelling of the key, SCMP_ACT_ALLOW.
  [
    "seccomp-interleaved",
    { HostConfig: { SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","DefaultAction":"SCMP_ACT_ERRNO","defaultAction":"SCMP_ACT_ALLOW"}'] }, Mounts: [] },
    'a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives a key in more than one spelling: "defaultAction", "DefaultAction")',
  ],
  // A volume's device as its create gave it, which mount(2) resolves: /tmp/../etc is /etc, etc is /etc from dockerd's working directory /.
  ...(["dotdot-etc", "relative-etc"] as const).map((name): [string, Record<string, unknown>, string] => [
    `volume-${name}`,
    {
      HostConfig: { Binds: [`${name}:/x`] },
      Mounts: [{ Type: "volume", Name: name, Source: `/var/lib/docker/volumes/${name}/_data`, Destination: "/x", Driver: "local", RW: true }],
    },
    `a container with the volume ${name}, which binds ${name === "dotdot-etc" ? '"/tmp/../etc"' : '"etc"'}, a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell where it leads on the host`,
  ]),
  // Lists of its own, which a create on the host through the API may give: the daemon fills its defaults only into one that gives none.
  [
    "readonly-paths-partial",
    { HostConfig: { MaskedPaths: ["/proc/asound", "/proc/kcore", "/proc/keys"], ReadonlyPaths: ["/proc/bus"] }, Mounts: [] },
    'a container whose ReadonlyPaths leaves out /proc/sys and /proc/sysrq-trigger, which the daemon makes read-only (ReadonlyPaths ["/proc/bus"])',
  ],
  ["masked-paths-partial", { HostConfig: { MaskedPaths: ["/proc/kcore"] }, Mounts: [] }, 'a container whose MaskedPaths leaves out /proc/keys, which the daemon masks (MaskedPaths ["/proc/kcore"])'],
  // A profile that refuses every call it does not list, and lists mount among those it allows.
  [
    "seccomp-allows-mount",
    { HostConfig: { SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read","write","mount"],"action":"SCMP_ACT_ALLOW"}]}'] }, Mounts: [] },
    'a container with a seccomp profile that allows "mount" (a rule with the action "SCMP_ACT_ALLOW"): the docker-socket-proxy refuses a profile that allows mount, umount2, unshare, setns, bpf, keyctl, add_key, request_key, ptrace, kexec_load, init_module, finit_module, delete_module, open_by_handle_at or pivot_root',
  ],
  ["label-spc-t", { HostConfig: { SecurityOpt: ["label=type:spc_t"] }, Mounts: [] }, 'a container with an SELinux label of a type other than container_t (SecurityOpt "label=type:spc_t")'],
  // syscalls given twice: the daemon's decoder fills the first list's rule again from the second's {}, which leaves it as
  // it was, and loads mount, umount2, unshare and setns allowed; JSON.parse keeps the second list alone.
  [
    "seccomp-syscalls-twice",
    {
      HostConfig: { SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["mount","umount2","unshare","setns"],"action":"SCMP_ACT_ALLOW"}],"syscalls":[{}]}'] },
      Mounts: [],
    },
    'a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives the key "syscalls" twice in one object)',
  ],
  // -v <a volume made with type=proc,device=proc>: the local driver mounts the host's proc there.
  [
    "volume-host-proc",
    {
      HostConfig: { Binds: ["host-proc:/x"] },
      Mounts: [{ Type: "volume", Name: "host-proc", Source: "/var/lib/docker/volumes/host-proc/_data", Destination: "/x", Driver: "local", RW: true }],
    },
    'a container with the volume host-proc, of the type "proc": a kernel file system, which the local driver mounts in dockerd\'s namespaces, the host\'s',
  ],
  // -v <a volume made with type=overlay,o=lowerdir=/etc,...>: the host's /etc is the volume's lower layer.
  [
    "volume-overlay-etc",
    {
      HostConfig: { Binds: ["overlay-etc:/x"] },
      Mounts: [{ Type: "volume", Name: "overlay-etc", Source: "/var/lib/docker/volumes/overlay-etc/_data", Destination: "/x", Driver: "local", RW: true }],
    },
    "a container with a bind of the host's /etc (/etc at /x, through the lowerdir of the volume overlay-etc)",
  ],
  // -v <a volume made with type=ext4,device=/dev/sda1>: a disk of the host's.
  [
    "volume-host-disk",
    {
      HostConfig: { Binds: ["host-disk:/x"] },
      Mounts: [{ Type: "volume", Name: "host-disk", Source: "/var/lib/docker/volumes/host-disk/_data", Destination: "/x", Driver: "local", RW: true }],
    },
    'a container with the volume host-disk, which mounts "/dev/sda1", a block device path (/dev/...): a disk of the host\'s',
  ],
  // -v <a volume made with type=ext4,device=/proc/self/root/dev/sda1>: the kernel follows proc's root link of dockerd's
  // own process into the host's files as it looks the device up, to the host's /dev/sda1.
  [
    "volume-proc-root-disk",
    {
      HostConfig: { Binds: ["proc-root-disk:/x"] },
      Mounts: [{ Type: "volume", Name: "proc-root-disk", Source: "/var/lib/docker/volumes/proc-root-disk/_data", Destination: "/x", Driver: "local", RW: true }],
    },
    'a container with the volume proc-root-disk, which mounts "/proc/self/root/dev/sda1", a path in the host\'s /proc: the docker-socket-proxy cannot tell whether it leads to a block device of the host\'s',
  ],
  // -v <a volume made with type=ext4,device=/var/lib/docker/volumes/scratch/_data/sda>: a default container may make a block
  // device node of the host's disks with CAP_MKNOD (Docker's device rule b *:* m), in a plain volume's _data under the data root.
  [
    "volume-engine-disk",
    {
      HostConfig: { Binds: ["engine-disk:/x"] },
      Mounts: [{ Type: "volume", Name: "engine-disk", Source: "/var/lib/docker/volumes/engine-disk/_data", Destination: "/x", Driver: "local", RW: true }],
    },
    'a container with the volume engine-disk, which mounts "/var/lib/docker/volumes/scratch/_data/sda", a path in Docker\'s data, its runtime directory or its socket, or a directory above them, where a container can make a block device node: the docker-socket-proxy cannot tell whether it is a disk of the host\'s',
  ],
];
/** What the fake daemon answers for GET /volumes/{name}, by name. */
const volumes = new Map<string, Record<string, unknown>>();
const localVolume = (name: string, options: Record<string, string> | null) => ({ Name: name, Driver: "local", Mountpoint: `/var/lib/docker/volumes/${name}/_data`, Options: options, Scope: "local" });
volumes.set("host-etc", localVolume("host-etc", { device: "/etc", o: "bind", type: "none" }));
volumes.set("data", localVolume("data", null));
volumes.set("srv-data", localVolume("srv-data", { device: "/srv/starlingai/data", o: "bind", type: "none" }));
volumes.set("dotdot-etc", localVolume("dotdot-etc", { device: "/tmp/../etc", o: "bind", type: "none" }));
volumes.set("relative-etc", localVolume("relative-etc", { device: "etc", o: "bind", type: "none" }));
volumes.set("host-proc", localVolume("host-proc", { device: "proc", type: "proc" }));
volumes.set("overlay-etc", localVolume("overlay-etc", { device: "overlay", type: "overlay", o: "lowerdir=/etc,upperdir=/srv/ovl/up,workdir=/srv/ovl/work" }));
volumes.set("host-disk", localVolume("host-disk", { device: "/dev/sda1", type: "ext4" }));
volumes.set("proc-root-disk", localVolume("proc-root-disk", { device: "/proc/self/root/dev/sda1", type: "ext4" }));
volumes.set("engine-disk", localVolume("engine-disk", { device: "/var/lib/docker/volumes/scratch/_data/sda", type: "ext4" }));
/**
 * Volume names whose inspect goes wrong: an error, a volume the daemon does not know, a hang-up, an answer
 * for another volume, one that names no volume, and one that is no JSON.
 */
const VOLUME_ERROR = "volume-error";
const VOLUME_GONE = "volume-gone";
const VOLUME_HANGUP = "volume-hangup";
const VOLUME_OTHER = "volume-other";
const VOLUME_NAMELESS = "volume-nameless";
const VOLUME_NOT_JSON = "volume-not-json";
volumes.set(VOLUME_OTHER, localVolume("something-else", null));
volumes.set(VOLUME_NAMELESS, { Driver: "local", Mountpoint: "/var/lib/docker/volumes/volume-nameless/_data", Options: null, Scope: "local" });
/** A container with the named volumes `names` at /v0, /v1, ..., as the daemon's inspect shows them. */
const withVolumes = (id: string, name: string, names: string[]) => ({
  Id: id,
  Name: `/${name}`,
  HostConfig: { Binds: names.map((v, i) => `${v}:/v${i}`) },
  Mounts: names.map((v, i) => ({ Type: "volume", Name: v, Source: `/var/lib/docker/volumes/${v}/_data`, Destination: `/v${i}`, Driver: "local", RW: true })),
});
// A container as the daemon makes it from a plain docker create: MaskedPaths and ReadonlyPaths filled.
containers.set("with-volumes", {
  ...withVolumes("c1".repeat(32), "with-volumes", ["data", "srv-data"]),
  HostConfig: {
    Binds: ["data:/v0", "srv-data:/v1"], SecurityOpt: null, DeviceCgroupRules: null,
    MaskedPaths: ["/proc/asound", "/proc/acpi", "/proc/kcore", "/proc/keys", "/sys/firmware"], ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
  },
  AppArmorProfile: "",
});
for (const [i, name] of [VOLUME_ERROR, VOLUME_GONE, VOLUME_HANGUP, VOLUME_OTHER, VOLUME_NAMELESS, VOLUME_NOT_JSON].entries()) containers.set(`with-${name}`, withVolumes((0xc2 + i).toString(16).repeat(32), `with-${name}`, ["data", name]));
// From 0x10 on, clear of the other Ids here: counted from 0xd0, a 22nd entry took PROXY_ID.
POWERED.forEach(([name, rest], i) => containers.set(name, { Id: (0x10 + i).toString(16).repeat(32), Name: `/${name}`, ...rest }));
/** A container as the daemon makes it from a plain docker create, its lists of masked and read-only paths the daemon's own, with an SELinux level of its own. */
const LEVEL_ID = "cb".repeat(32);
containers.set("label-level", {
  Id: LEVEL_ID,
  Name: "/label-level",
  HostConfig: {
    NetworkMode: "none", SecurityOpt: ["label=level:s0"], DeviceCgroupRules: null,
    MaskedPaths: [
      "/proc/asound", "/proc/acpi", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/timer_list",
      "/proc/timer_stats", "/proc/sched_debug", "/proc/scsi", "/sys/firmware", "/sys/devices/virtual/powercap",
    ],
    ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
  },
  AppArmorProfile: "",
  Mounts: [],
});
const KALI_ID = "ca".repeat(32);
containers.set("starlingai-kali-pentest-1", {
  Id: KALI_ID,
  Name: "/starlingai-kali-pentest-1",
  HostConfig: { CapAdd: ["NET_RAW", "NET_ADMIN"], CapDrop: null, NetworkMode: "starlingai_starlingai-internal", Privileged: false },
  Mounts: [],
});
/**
 * References whose inspect goes wrong: the daemon answers it with an error, hangs up before an
 * answer, answers what is no JSON, or answers an inspect the check cannot read (a bind that is no
 * string, which String() cannot convert: the check throws).
 */
const INSPECT_ERROR = "inspect-error";
const INSPECT_HANGUP = "inspect-hangup";
const INSPECT_NOT_JSON = "inspect-not-json";
const INSPECT_UNREADABLE = "inspect-unreadable";
const unreadableInspect = { Id: "c9".repeat(32), Name: "/odd", HostConfig: { Binds: [{ toString: 1 }] }, Mounts: [] };

/** The request heads the fake daemon received other than inspects, in order. */
let forwarded: string[] = [];
/** The volumes the fake daemon was asked to inspect, by name, in order. */
let volumesInspected: string[] = [];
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
      const head = buf.slice(0, end);
      const [method, path] = head.split(" ");
      const inspectOf = /^(?:\/v\d+\.\d+)?\/containers\/([^/]+)\/json$/.exec(path ?? "");
      if (method === "GET" && inspectOf) {
        const answer = (status: string, body: string) =>
          sock.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        if (inspectOf[1] === INSPECT_ERROR) return answer("500 Internal Server Error", JSON.stringify({ message: "inspect failed" }));
        if (inspectOf[1] === INSPECT_HANGUP) return sock.destroy();
        if (inspectOf[1] === INSPECT_NOT_JSON) return answer("200 OK", "<html>not an inspect</html>");
        if (inspectOf[1] === INSPECT_UNREADABLE) return answer("200 OK", JSON.stringify(unreadableInspect));
        const found = containers.get(inspectOf[1]!);
        const body = JSON.stringify(found ?? { message: `No such container: ${inspectOf[1]}` });
        sock.end(`HTTP/1.1 ${found ? "200 OK" : "404 Not Found"}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        return;
      }
      const volumeOf = /^(?:\/v\d+\.\d+)?\/volumes\/([^/?]+)$/.exec(path ?? "");
      if (method === "GET" && volumeOf) {
        const name = decodeURIComponent(volumeOf[1]!);
        volumesInspected.push(name);
        const answer = (status: string, body: unknown) => {
          const text = JSON.stringify(body);
          sock.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
        };
        if (name === VOLUME_ERROR) return answer("500 Internal Server Error", { message: "volume inspect failed" });
        if (name === VOLUME_HANGUP) return sock.destroy();
        if (name === VOLUME_NOT_JSON) {
          const text = "<html>not a volume</html>";
          return sock.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
        }
        const found = volumes.get(name);
        return found ? answer("200 OK", found) : answer("404 Not Found", { message: `get ${name}: no such volume` });
      }
      forwarded.push(head);
      if (/\/attach\?/.test(path ?? "")) {
        sock.end("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nATTACHED");
        return;
      }
      const body = JSON.stringify({ Id: "f0".repeat(32) });
      sock.end(`HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  if (process.platform !== "win32") rmSync(socketPath, { force: true });
  await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
  // Read by server.mjs when it loads, so they are set before the import: the socket's path, and a
  // hostname that is no container Id, as when a hostname is set for the proxy's container.
  process.env["DOCKER_SOCKET_PATH"] = socketPath;
  const hostname = vi.spyOn(os, "hostname").mockReturnValue(PROXY_HOSTNAME);
  try {
    // @ts-expect-error — plain .mjs, no types
    const { createProxyServer } = await import("../../../../docker/docker-socket-proxy/server.mjs");
    proxy = createProxyServer();
  } finally {
    hostname.mockRestore();
  }
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyPort = (proxy.address() as net.AddressInfo).port;
});

afterAll(async () => {
  delete process.env["DOCKER_SOCKET_PATH"];
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await new Promise<void>((resolve) => daemon.close(() => resolve()));
});

beforeEach(() => { forwarded = []; volumesInspected = []; });

/** Sends `request` to the proxy and returns everything it answers until it closes the connection. */
function send(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.connect(proxyPort, "127.0.0.1");
    let got = "";
    const timer = setTimeout(() => { client.destroy(); resolve(got); }, 3000);
    client.on("connect", () => client.write(request));
    client.on("data", (chunk) => { got += chunk.toString("latin1"); });
    client.on("close", () => { clearTimeout(timer); resolve(got); });
    client.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

const EXEC_BODY = JSON.stringify({ Cmd: ["node", "-e", "require('http').get({socketPath:'/var/run/docker.sock',path:'/containers/json'})"], AttachStdout: true });
const execCreate = (ref: string) =>
  `POST /v1.55/containers/${ref}/exec HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(EXEC_BODY)}\r\n\r\n${EXEC_BODY}`;
const attach = (ref: string) =>
  `POST /v1.55/containers/${ref}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`;

describe("exec-create", () => {
  it("refuses an exec into the proxy's own container, by name, by Id prefix and by Id, and forwards nothing", async () => {
    for (const ref of ["starlingai-docker-socket-proxy-1", PROXY_ID.slice(0, 12), PROXY_ID]) {
      const got = await send(execCreate(ref));
      expect(got, ref).toMatch(/^HTTP\/1\.1 403 /);
      expect(got, ref).toContain("Docker socket");
    }
    expect(forwarded).toEqual([]);
  });

  it("forwards an exec into an ordinary container under the Id the daemon gave, whatever reference the caller used", async () => {
    for (const ref of ["sai-sandbox-1", SANDBOX_ID.slice(0, 5)]) {
      const got = await send(execCreate(ref));
      expect(got, ref).toMatch(/^HTTP\/1\.1 201 /);
    }
    expect(forwarded.map((head) => head.split("\r\n")[0])).toEqual([
      `POST /v1.55/containers/${SANDBOX_ID}/exec HTTP/1.1`,
      `POST /v1.55/containers/${SANDBOX_ID}/exec HTTP/1.1`,
    ]);
  });

  it("answers 404 for a container the daemon does not know, and forwards nothing", async () => {
    const got = await send(execCreate("gone"));
    expect(got).toMatch(/^HTTP\/1\.1 404 /);
    expect(got).toContain("gone");
    expect(forwarded).toEqual([]);
  });
});

describe("attach", () => {
  it("refuses an attach to the proxy's own container, and forwards nothing", async () => {
    const got = await send(attach("starlingai-docker-socket-proxy-1"));
    expect(got).toMatch(/^HTTP\/1\.1 403 /);
    expect(forwarded).toEqual([]);
  });

  it("splices an attach to an ordinary container, its head naming the container by Id", async () => {
    const got = await send(attach("sai-sandbox-1"));
    expect(got).toContain("101 UPGRADED");
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.split("\r\n")[0]).toBe(`POST /v1.55/containers/${SANDBOX_ID}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1`);
    // The rest of the head is the client's, verbatim: the daemon needs its Upgrade to hijack.
    expect(forwarded[0]).toContain("\r\nConnection: Upgrade\r\nUpgrade: tcp");
  });
});

describe("a target with more of the host's powers than an ordinary container", () => {
  it("refuses an exec or attach into one, naming what it holds, and forwards nothing", async () => {
    for (const [name, , reason] of POWERED) {
      for (const request of [execCreate(name), attach(name)]) {
        const got = await send(request);
        expect(got, name).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
        // The reason as the JSON of the answer's body carries it.
        expect(got, name).toContain(JSON.stringify(`exec and attach are not permitted into ${reason}`).slice(1, -1));
      }
    }
    expect(forwarded).toEqual([]);
  });

  it("forwards an exec and an attach into kali-pentest, which adds NET_RAW and NET_ADMIN", async () => {
    expect(await send(execCreate("starlingai-kali-pentest-1"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(await send(attach("starlingai-kali-pentest-1"))).toContain("101 UPGRADED");
    expect(forwarded.map((head) => head.split("\r\n")[0])).toEqual([
      `POST /v1.55/containers/${KALI_ID}/exec HTTP/1.1`,
      `POST /v1.55/containers/${KALI_ID}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1`,
    ]);
  });

  it("forwards an exec and an attach into a container with the daemon's lists of masked and read-only paths and an SELinux level alone", async () => {
    expect(await send(execCreate("label-level"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(await send(attach("label-level"))).toContain("101 UPGRADED");
    expect(forwarded.map((head) => head.split("\r\n")[0])).toEqual([
      `POST /v1.55/containers/${LEVEL_ID}/exec HTTP/1.1`,
      `POST /v1.55/containers/${LEVEL_ID}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1`,
    ]);
  });
});

/**
 * A named volume made with type=none,o=bind,device=<path> binds that path of the host, and the
 * container's inspect shows only the volume's name and its place under the data root: the path is in
 * the volume's own inspect (GET /volumes/<name>), which the proxy asks the daemon for, for each.
 */
describe("a target with named volumes", () => {
  it("inspects each of its volumes and forwards an exec or attach into one whose volumes bind no host path the check refuses", async () => {
    expect(await send(execCreate("with-volumes"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(await send(attach("with-volumes"))).toContain("101 UPGRADED");
    expect(volumesInspected).toEqual(["data", "srv-data", "data", "srv-data"]);
    expect(forwarded.map((head) => head.split("\r\n")[0])).toEqual([
      `POST /v1.55/containers/${"c1".repeat(32)}/exec HTTP/1.1`,
      `POST /v1.55/containers/${"c1".repeat(32)}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1`,
    ]);
    // A container without named volumes needs no volume inspect.
    expect(await send(execCreate("sai-sandbox-1"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(volumesInspected).toHaveLength(4);
  });

  it("fails closed with a 502 when the inspect of one of its volumes goes wrong, and forwards nothing", async () => {
    for (const [name, reason] of [
      [VOLUME_ERROR, `the inspect of the volume ${VOLUME_ERROR} of the container with-${VOLUME_ERROR} answered 500`],
      [VOLUME_GONE, `the inspect of the volume ${VOLUME_GONE} of the container with-${VOLUME_GONE} answered 404`],
      [VOLUME_HANGUP, `could not inspect the volume ${VOLUME_HANGUP} of the container with-${VOLUME_HANGUP}`],
      // A daemon looks a volume up by its exact name: an answer for another volume, or for none, is not the volume asked for.
      [VOLUME_OTHER, `the inspect of the volume ${VOLUME_OTHER} of the container with-${VOLUME_OTHER} answered for another volume ("something-else")`],
      [VOLUME_NAMELESS, `the inspect of the volume ${VOLUME_NAMELESS} of the container with-${VOLUME_NAMELESS} names no volume`],
      [VOLUME_NOT_JSON, `the inspect of the volume ${VOLUME_NOT_JSON} of the container with-${VOLUME_NOT_JSON} names no volume`],
    ] as const) {
      for (const request of [execCreate(`with-${name}`), attach(`with-${name}`)]) {
        const got = await send(request);
        expect(got, name).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
        expect(got, name).toContain(JSON.stringify(reason).slice(1, -1));
      }
    }
    expect(forwarded).toEqual([]);
  });
});

describe("a target check that goes wrong fails closed, and the proxy goes on serving", () => {
  it("answers 502 when the daemon answers the inspect with an error or hangs up, and forwards nothing", async () => {
    for (const [ref, reason] of [
      [INSPECT_ERROR, `the inspect of the container ${INSPECT_ERROR} answered 500`],
      [INSPECT_HANGUP, `could not inspect the container ${INSPECT_HANGUP}`],
    ] as const) {
      for (const request of [execCreate(ref), attach(ref)]) {
        const got = await send(request);
        expect(got, ref).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
        expect(got, ref).toContain(reason);
      }
    }
    expect(forwarded).toEqual([]);
  });

  it("refuses with a 403 a target whose inspect is no JSON, and forwards nothing", async () => {
    for (const request of [execCreate(INSPECT_NOT_JSON), attach(INSPECT_NOT_JSON)]) {
      const got = await send(request);
      expect(got).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
      expect(got).toContain("no container");
    }
    expect(forwarded).toEqual([]);
  });

  it("answers a throw in the check with a 500, forwards nothing, and answers the next call", async () => {
    // A throw in the check rejects a promise nobody awaits: unanswered, it would end the process, the
    // one container with the Docker socket, and every docker call in flight with it.
    for (const request of [execCreate(INSPECT_UNREADABLE), attach(INSPECT_UNREADABLE)]) {
      const got = await send(request);
      expect(got).toMatch(/^HTTP\/1\.1 500 Internal Server Error\r\n/);
      expect(got).toContain("docker-socket-proxy refused");
    }
    expect(forwarded).toEqual([]);
    expect(await send(execCreate("sai-sandbox-1"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(forwarded).toHaveLength(1);
  });
});

describe("a create through the proxy", () => {
  /** A create as the docker CLI sends it, naming the container `name`. */
  const createNamed = (name: string) => {
    const body = JSON.stringify({ Image: "alpine", Cmd: ["true"], HostConfig: { NetworkMode: "none" } });
    return `POST /v1.55/containers/create?name=${encodeURIComponent(name)} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  };

  // The proxy looks its own container up by its hostname where that is the start of its Id; one set for
  // it names no container, and a container named after it would still be taken for the proxy's.
  it("is refused the proxy's hostname as the name, in any case, while it knows no Id of its own, and nothing is forwarded", async () => {
    for (const name of [PROXY_HOSTNAME, PROXY_HOSTNAME.toUpperCase(), `/${PROXY_HOSTNAME}`]) {
      const got = await send(createNamed(name));
      expect(got, name).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
      expect(got, name).toContain(JSON.stringify(`docker-socket-proxy refused: the container name ${JSON.stringify(name)} is the docker-socket-proxy's hostname`).slice(1, -1));
    }
    expect(forwarded).toEqual([]);
    for (const name of [`${PROXY_HOSTNAME}-2`, PROXY_ID.slice(0, 12)]) expect(await send(createNamed(name)), name).toMatch(/^HTTP\/1\.1 201 /);
    expect(forwarded).toHaveLength(2);
  });
});
