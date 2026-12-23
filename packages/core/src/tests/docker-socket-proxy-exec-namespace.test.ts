/**
 * The docker-socket-proxy refuses an exec or attach into a container in the PID or IPC namespace of its
 * own container.
 *
 * A process in the proxy's PID namespace sees the proxy's processes, which run as root and hold the
 * Docker socket; one in its IPC namespace shares the proxy's System V IPC and POSIX message queues. A
 * container joins one with PidMode or IpcMode container:<ref>, where the daemon looks <ref> up as a full
 * Id, a name or an Id prefix. The proxy knows the start of its Id from its hostname, which Docker sets to
 * it; for a target in another container's namespace it also asks the daemon for its own container
 * (GET /containers/{that start}/json), its name and full Id, and refuses the target when <ref> is any of
 * them (filter.mjs execTargetRefusal). It follows such a mode along the containers it names, and refuses
 * a target that joins its namespace, or one of the host's, through other containers, one that joins a
 * container that holds what an exec target is refused for (the proxy of another stack, a privileged
 * one), and one where a container along the chain cannot be the one joined: answered by a name for a
 * reference that may be an Id, created after the container that names it started, or started again
 * since while it names a further one (namespaceChainStep).
 *
 * Driven through the real server (createProxyServer) against a fake daemon on DOCKER_SOCKET_PATH, which
 * answers inspects of containers and of volumes from tables and records them and every other request, with the proxy's hostname set
 * to the start of its Id in the table, as Docker sets it. A container of the table was made and started
 * long before any test (FIXTURE_CREATED, FIXTURE_STARTED). A create makes a container in no other's
 * namespace under the name it asks for, made then and not started, which the table answers by that name
 * from then on, before a container whose Id begins with it, as the daemon looks a name up before an Id
 * prefix; a DELETE takes a container out of the table, a start of one that does not run starts it then
 * (State.StartedAt), and a stop ends its run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import os from "node:os";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const socketPath = process.platform === "win32"
  ? `\\\\.\\pipe\\sai-proxy-exec-namespace-${process.pid}`
  : join(tmpdir(), `sai-proxy-exec-namespace-${process.pid}.sock`);

const PROXY_ID = "e5".repeat(32);
const PROXY_NAME = "starlingai-docker-socket-proxy-1";
const SANDBOX_ID = "b7".repeat(32);
/** A reference whose inspect the fake daemon answers with an error. */
const INSPECT_ERROR = "inspect-error";
/** When a container of the table was made and started, as inspect shows it: long before any test runs. */
const FIXTURE_CREATED = "2020-01-01T00:00:00Z";
const FIXTURE_STARTED = "2020-01-01T00:00:01Z";
/** What inspect shows as State.StartedAt for a container that has not started: Go's zero time. */
const NEVER_STARTED = "0001-01-01T00:00:00Z";
/** Created and State of a container of the table, made at FIXTURE_CREATED and running since FIXTURE_STARTED. */
const madeAndRunning = () => ({ Created: FIXTURE_CREATED, State: { Running: true, StartedAt: FIXTURE_STARTED } });
/** What the fake daemon answers for GET /containers/{ref}/json, by every reference it accepts. */
const containers = new Map<string, Record<string, unknown>>();
const proxyInspect = {
  Id: PROXY_ID,
  Name: `/${PROXY_NAME}`,
  ...madeAndRunning(),
  HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro"], NetworkMode: "starlingai_starlingai-internal", Privileged: false },
  Mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: false }],
};
for (const ref of [PROXY_ID, PROXY_ID.slice(0, 12), PROXY_NAME]) containers.set(ref, proxyInspect);
containers.set("sai-sandbox-1", { Id: SANDBOX_ID, Name: "/sai-sandbox-1", ...madeAndRunning(), HostConfig: { NetworkMode: "none" }, Mounts: [] });
/** Targets in a namespace of another container, by name: the reference their mode names, and the mode. */
const JOINED: Array<[name: string, mode: "PidMode" | "IpcMode", ref: string]> = [
  ["pid-by-name", "PidMode", PROXY_NAME],
  ["pid-by-slash-name", "PidMode", `/${PROXY_NAME}`],
  ["pid-by-id", "PidMode", PROXY_ID],
  ["pid-by-prefix", "PidMode", PROXY_ID.slice(0, 7)],
  ["ipc-by-name", "IpcMode", PROXY_NAME],
  ["ipc-by-prefix", "IpcMode", PROXY_ID.slice(0, 20)],
  ["pid-of-sandbox", "PidMode", "sai-sandbox-1"],
];
const idOf = (i: number) => (0xa0 + i).toString(16).repeat(32);
JOINED.forEach(([name, mode, ref], i) => {
  const joined = { Id: idOf(i), Name: `/${name}`, ...madeAndRunning(), HostConfig: { [mode]: `container:${ref}` }, Mounts: [] };
  containers.set(name, joined);
  containers.set(idOf(i), joined);
});
/**
 * Containers that join a namespace through another container's, by name, with their HostConfig: the
 * daemon puts a container with PidMode, IpcMode or NetworkMode container:<ref> into the namespace of
 * the process of <ref> (moby WithNamespaces), so it shares whatever namespace <ref> is in itself.
 */
const CHAINED: Array<[name: string, hostConfig: Record<string, unknown>]> = [
  ["pid-of-pid-by-name", { PidMode: "container:pid-by-name" }],
  ["pid-of-pid-by-id", { PidMode: `container:${idOf(0)}` }],
  ["pid-of-pid-of-pid-by-name", { PidMode: "container:pid-of-pid-by-name" }],
  ["ipc-of-ipc-by-name", { IpcMode: "container:ipc-by-name" }],
  ["pid-host", { PidMode: "host" }],
  ["pid-of-pid-host", { PidMode: "container:pid-host" }],
  ["ipc-host", { IpcMode: "host" }],
  ["ipc-of-ipc-host", { IpcMode: "container:ipc-host" }],
  ["net-host", { NetworkMode: "host" }],
  ["net-of-net-host", { NetworkMode: "container:net-host" }],
  ["net-of-net-of-net-host", { NetworkMode: "container:net-of-net-host" }],
  ["pid-of-sandbox-net-of-net-host", { PidMode: "container:sai-sandbox-1", NetworkMode: "container:net-host" }],
  ["loop-a", { PidMode: "container:loop-b" }],
  ["loop-b", { PidMode: "container:loop-a" }],
  ...Array.from({ length: 9 }, (_, i): [string, Record<string, unknown>] => [`long-${i}`, { PidMode: `container:long-${i + 1}` }]),
  ["long-9", { NetworkMode: "none" }],
  ["pid-of-gone", { PidMode: "container:gone" }],
  ["pid-of-error", { PidMode: `container:${INSPECT_ERROR}` }],
  ["pid-of-odd", { PidMode: "container:a b" }],
  ["pid-of-slash-alias", { PidMode: "container:/alias" }],
  ["pid-of-pid-of-sandbox", { PidMode: "container:pid-of-sandbox" }],
  ["net-of-sandbox", { NetworkMode: "container:sai-sandbox-1" }],
];
CHAINED.forEach(([name, hostConfig], i) => containers.set(name, { Id: (0x10 + i).toString(16).repeat(32), Name: `/${name}`, ...madeAndRunning(), HostConfig: hostConfig, Mounts: [] }));
// "alias" as the daemon finds it without its "/": another container, whose Id or Id prefix it is.
containers.set("alias", { Id: "c3".repeat(32), Name: "/not-alias", ...madeAndRunning(), HostConfig: { PidMode: "host" }, Mounts: [] });
/** The docker-socket-proxy of another stack on the host, which holds the Docker socket as this one does. */
const OTHER_PROXY = "other-stack-docker-socket-proxy-1";
containers.set(OTHER_PROXY, {
  Id: "c4".repeat(32),
  Name: `/${OTHER_PROXY}`,
  ...madeAndRunning(),
  HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro"], NetworkMode: "other-stack_internal", Privileged: false },
  Mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: false }],
});
/** Containers along a chain that hold more of the host's powers than an exec target may, by name: their HostConfig. */
const HOLDING: Array<[name: string, hostConfig: Record<string, unknown>]> = [
  ["privileged-helper", { Privileged: true, NetworkMode: "none" }],
  ["sys-admin-helper", { CapAdd: ["SYS_ADMIN"], NetworkMode: "none" }],
  ["etc-helper", { Binds: ["/etc:/host-etc:ro"], NetworkMode: "none" }],
];
HOLDING.forEach(([name, hostConfig], i) => containers.set(name, { Id: (0xc5 + i).toString(16).repeat(32), Name: `/${name}`, ...madeAndRunning(), HostConfig: hostConfig, Mounts: [] }));
/** Targets that join one of those, or the other stack's proxy, by name: their HostConfig. */
const THROUGH_HOLDING: Array<[name: string, hostConfig: Record<string, unknown>]> = [
  ["pid-of-other-proxy", { PidMode: `container:${OTHER_PROXY}` }],
  ["ipc-of-other-proxy", { IpcMode: `container:${OTHER_PROXY}` }],
  ["net-of-other-proxy", { NetworkMode: `container:${OTHER_PROXY}` }],
  ["pid-of-privileged", { PidMode: "container:privileged-helper" }],
  ["pid-of-pid-of-privileged", { PidMode: "container:pid-of-privileged" }],
  ["ipc-of-sys-admin", { IpcMode: "container:sys-admin-helper" }],
  ["net-of-etc", { NetworkMode: "container:etc-helper" }],
];
THROUGH_HOLDING.forEach(([name, hostConfig], i) => containers.set(name, { Id: (0x30 + i).toString(16).repeat(32), Name: `/${name}`, ...madeAndRunning(), HostConfig: hostConfig, Mounts: [] }));
/**
 * What the fake daemon answers for GET /volumes/{name}, by name, with an answer for another volume among
 * them; a volume whose inspect it answers with an error.
 */
const VOLUME_OTHER = "volume-other";
const volumes = new Map<string, Record<string, unknown>>([
  ["host-etc", { Name: "host-etc", Driver: "local", Mountpoint: "/var/lib/docker/volumes/host-etc/_data", Options: { device: "/etc", o: "bind", type: "none" }, Scope: "local" }],
  [VOLUME_OTHER, { Name: "something-else", Driver: "local", Mountpoint: "/var/lib/docker/volumes/something-else/_data", Options: null, Scope: "local" }],
]);
const VOLUME_ERROR = "volume-error";
/** A container's Binds and Mounts with the named volume `name` at /x, as the daemon's inspect shows a -v <name>:/x. */
const volumeAtX = (name: string) => ({
  binds: [`${name}:/x`],
  mounts: [{ Type: "volume", Name: name, Source: `/var/lib/docker/volumes/${name}/_data`, Destination: "/x", Driver: "local", RW: true }],
});
/** Containers along a chain with the settings of a real daemon's inspect that loosen a container, and the targets that join them. */
containers.set("unmasked-helper", { Id: "c8".repeat(32), Name: "/unmasked-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", MaskedPaths: [], ReadonlyPaths: [] }, Mounts: [] });
for (const [i, name] of ["host-etc", VOLUME_ERROR, VOLUME_OTHER].entries()) {
  const { binds, mounts } = volumeAtX(name);
  containers.set(`${name}-helper`, { Id: (0x40 + i).toString(16).repeat(32), Name: `/${name}-helper`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: binds }, Mounts: mounts });
}
const THROUGH_LOOSENED: Array<[name: string, hostConfig: Record<string, unknown>]> = [
  ["pid-of-unmasked", { PidMode: "container:unmasked-helper" }],
  ["net-of-host-etc-volume", { NetworkMode: "container:host-etc-helper" }],
  ["ipc-of-volume-error", { IpcMode: `container:${VOLUME_ERROR}-helper` }],
  ["ipc-of-volume-other", { IpcMode: `container:${VOLUME_OTHER}-helper` }],
];
THROUGH_LOOSENED.forEach(([name, hostConfig], i) => containers.set(name, { Id: (0x50 + i).toString(16).repeat(32), Name: `/${name}`, ...madeAndRunning(), HostConfig: hostConfig, Mounts: [] }));
/** A container along a chain with a seccomp profile without a defaultAction, which the daemon loads as no filter, and a target that joins it. */
containers.set("seccomp-errnoret-helper", { Id: "60".repeat(32), Name: "/seccomp-errnoret-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", SecurityOpt: ['seccomp={"defaultErrnoRet":1}'] }, Mounts: [] });
containers.set("net-of-seccomp-errnoret", { Id: "70".repeat(32), Name: "/net-of-seccomp-errnoret", ...madeAndRunning(), HostConfig: { NetworkMode: "container:seccomp-errnoret-helper" }, Mounts: [] });
/** A container along a chain with a volume whose device has a "..", which mount(2) resolves: /tmp/../etc binds /etc; and a target that joins it. */
volumes.set("dotdot-etc", { Name: "dotdot-etc", Driver: "local", Mountpoint: "/var/lib/docker/volumes/dotdot-etc/_data", Options: { device: "/tmp/../etc", o: "bind", type: "none" }, Scope: "local" });
containers.set("dotdot-etc-helper", { Id: "61".repeat(32), Name: "/dotdot-etc-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: volumeAtX("dotdot-etc").binds }, Mounts: volumeAtX("dotdot-etc").mounts });
containers.set("pid-of-dotdot-etc-volume", { Id: "71".repeat(32), Name: "/pid-of-dotdot-etc-volume", ...madeAndRunning(), HostConfig: { PidMode: "container:dotdot-etc-helper" }, Mounts: [] });
/** A container along a chain with a ReadonlyPaths list of its own that leaves /proc/sys writable, and a target that joins it. */
containers.set("partly-read-only-helper", { Id: "62".repeat(32), Name: "/partly-read-only-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", ReadonlyPaths: ["/proc/bus", "/proc/sysrq-trigger"] }, Mounts: [] });
containers.set("ipc-of-partly-read-only", { Id: "72".repeat(32), Name: "/ipc-of-partly-read-only", ...madeAndRunning(), HostConfig: { IpcMode: "container:partly-read-only-helper" }, Mounts: [] });
/** A container along a chain with a seccomp profile that refuses what it does not list and logs ptrace through, and a target that joins it. */
containers.set("seccomp-ptrace-helper", {
  Id: "63".repeat(32), Name: "/seccomp-ptrace-helper", ...madeAndRunning(),
  HostConfig: { NetworkMode: "none", SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["ptrace"],"action":"SCMP_ACT_LOG"}]}'] }, Mounts: [],
});
containers.set("pid-of-seccomp-ptrace", { Id: "73".repeat(32), Name: "/pid-of-seccomp-ptrace", ...madeAndRunning(), HostConfig: { PidMode: "container:seccomp-ptrace-helper" }, Mounts: [] });
/** A container along a chain whose processes run as SELinux's unconfined spc_t, and a target that joins it. */
containers.set("spc-t-helper", { Id: "64".repeat(32), Name: "/spc-t-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", SecurityOpt: ["label=type:spc_t"] }, Mounts: [] });
containers.set("net-of-spc-t", { Id: "74".repeat(32), Name: "/net-of-spc-t", ...madeAndRunning(), HostConfig: { NetworkMode: "container:spc-t-helper" }, Mounts: [] });
/** A container along a chain with a volume of the type sysfs, which the local driver mounts in dockerd's namespaces, and a target that joins it. */
volumes.set("host-sysfs", { Name: "host-sysfs", Driver: "local", Mountpoint: "/var/lib/docker/volumes/host-sysfs/_data", Options: { device: "sysfs", type: "sysfs" }, Scope: "local" });
containers.set("host-sysfs-helper", { Id: "65".repeat(32), Name: "/host-sysfs-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: volumeAtX("host-sysfs").binds }, Mounts: volumeAtX("host-sysfs").mounts });
containers.set("ipc-of-host-sysfs-volume", { Id: "75".repeat(32), Name: "/ipc-of-host-sysfs-volume", ...madeAndRunning(), HostConfig: { IpcMode: "container:host-sysfs-helper" }, Mounts: [] });
/** A container along a chain with an overlay volume whose second lower layer is the host's /root, and a target that joins it. */
volumes.set("overlay-root", { Name: "overlay-root", Driver: "local", Mountpoint: "/var/lib/docker/volumes/overlay-root/_data", Options: { device: "overlay", type: "overlay", o: "lowerdir=/srv/ovl/a:/root,upperdir=/srv/ovl/up,workdir=/srv/ovl/work" }, Scope: "local" });
containers.set("overlay-root-helper", { Id: "66".repeat(32), Name: "/overlay-root-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: volumeAtX("overlay-root").binds }, Mounts: volumeAtX("overlay-root").mounts });
containers.set("pid-of-overlay-root-volume", { Id: "76".repeat(32), Name: "/pid-of-overlay-root-volume", ...madeAndRunning(), HostConfig: { PidMode: "container:overlay-root-helper" }, Mounts: [] });
/** A container along a chain with a volume on a disk of the host's, and a target that joins it. */
volumes.set("host-disk", { Name: "host-disk", Driver: "local", Mountpoint: "/var/lib/docker/volumes/host-disk/_data", Options: { device: "/dev/sdb1", type: "xfs" }, Scope: "local" });
containers.set("host-disk-helper", { Id: "67".repeat(32), Name: "/host-disk-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: volumeAtX("host-disk").binds }, Mounts: volumeAtX("host-disk").mounts });
containers.set("net-of-host-disk-volume", { Id: "77".repeat(32), Name: "/net-of-host-disk-volume", ...madeAndRunning(), HostConfig: { NetworkMode: "container:host-disk-helper" }, Mounts: [] });
/**
 * A container along a chain with a seccomp profile that gives syscalls twice, the daemon loading the first list's rule,
 * which allows mount, umount2, unshare and setns, and a target that joins it.
 */
containers.set("syscalls-twice-helper", {
  Id: "68".repeat(32), Name: "/syscalls-twice-helper", ...madeAndRunning(),
  HostConfig: { NetworkMode: "none", SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["mount","umount2","unshare","setns"],"action":"SCMP_ACT_ALLOW"}],"syscalls":[{}]}'] }, Mounts: [],
});
containers.set("net-of-syscalls-twice", { Id: "78".repeat(32), Name: "/net-of-syscalls-twice", ...madeAndRunning(), HostConfig: { NetworkMode: "container:syscalls-twice-helper" }, Mounts: [] });
/** A container along a chain with a volume whose device leads through proc's root link to a disk of the host's, and a target that joins it. */
volumes.set("proc-root-disk", { Name: "proc-root-disk", Driver: "local", Mountpoint: "/var/lib/docker/volumes/proc-root-disk/_data", Options: { device: "/proc/1/root/dev/sda1", type: "ext4" }, Scope: "local" });
containers.set("proc-root-disk-helper", { Id: "69".repeat(32), Name: "/proc-root-disk-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: volumeAtX("proc-root-disk").binds }, Mounts: volumeAtX("proc-root-disk").mounts });
containers.set("pid-of-proc-root-disk-volume", { Id: "79".repeat(32), Name: "/pid-of-proc-root-disk-volume", ...madeAndRunning(), HostConfig: { PidMode: "container:proc-root-disk-helper" }, Mounts: [] });
/**
 * A container along a chain with a volume whose device lies in a container's writable layer under Docker's data root, where
 * a default container can make a block device node of the host's disks (CAP_MKNOD), and a target that joins it.
 */
volumes.set("engine-disk", { Name: "engine-disk", Driver: "local", Mountpoint: "/var/lib/docker/volumes/engine-disk/_data", Options: { device: "/var/lib/docker/overlay2/3f9c0e/diff/tmp/sda", type: "ext4" }, Scope: "local" });
containers.set("engine-disk-helper", { Id: "6a".repeat(32), Name: "/engine-disk-helper", ...madeAndRunning(), HostConfig: { NetworkMode: "none", Binds: volumeAtX("engine-disk").binds }, Mounts: volumeAtX("engine-disk").mounts });
containers.set("ipc-of-engine-disk-volume", { Id: "7a".repeat(32), Name: "/ipc-of-engine-disk-volume", ...madeAndRunning(), HostConfig: { IpcMode: "container:engine-disk-helper" }, Mounts: [] });

/**
 * How the daemon answers the inspect of the proxy's own container: as it is, with an error, with what is
 * no container's inspect, or with a decoy, a container named after the start of the proxy's Id, which
 * the daemon finds by that name before it looks the reference up as an Id prefix.
 */
let selfInspect: "ok" | "error" | "no-id" | "decoy" = "ok";
const DECOY_ID = "d0".repeat(32);
/** The inspects the fake daemon was asked for, by reference, in order. */
let inspected: string[] = [];
/** The request heads the fake daemon received other than inspects, in order. */
let forwarded: string[] = [];
/** How many containers the fake daemon has made on a create. */
let made = 0;
let daemon: net.Server;
let proxy: net.Server;
let proxyPort = 0;

beforeAll(async () => {
  daemon = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.on("error", () => { /* the proxy may close first */ });
    let buf = "";
    let answered = false;
    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0 || answered) return;
      answered = true;
      const head = buf.slice(0, end);
      const [method, path] = head.split(" ");
      const answer = (status: string, body: unknown) => {
        const text = JSON.stringify(body);
        sock.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
      };
      const inspectOf = /^(?:\/v\d+\.\d+)?\/containers\/([^/]+)\/json$/.exec(path ?? "");
      if (method === "GET" && inspectOf) {
        const ref = inspectOf[1]!;
        inspected.push(ref);
        if (ref === PROXY_ID.slice(0, 12) && selfInspect === "error") return answer("500 Internal Server Error", { message: "inspect failed" });
        if (ref === PROXY_ID.slice(0, 12) && selfInspect === "no-id") return answer("200 OK", { Name: `/${PROXY_NAME}` });
        if (ref === PROXY_ID.slice(0, 12) && selfInspect === "decoy") return answer("200 OK", { Id: DECOY_ID, Name: `/${ref}`, HostConfig: {}, Mounts: [] });
        if (ref === INSPECT_ERROR) return answer("500 Internal Server Error", { message: "inspect failed" });
        const found = containers.get(ref);
        return found ? answer("200 OK", found) : answer("404 Not Found", { message: `No such container: ${ref}` });
      }
      const volumeOf = /^(?:\/v\d+\.\d+)?\/volumes\/([^/?]+)$/.exec(path ?? "");
      if (method === "GET" && volumeOf) {
        const name = decodeURIComponent(volumeOf[1]!);
        inspected.push(`volume ${name}`);
        if (name === VOLUME_ERROR) return answer("500 Internal Server Error", { message: "volume inspect failed" });
        const found = volumes.get(name);
        return found ? answer("200 OK", found) : answer("404 Not Found", { message: `get ${name}: no such volume` });
      }
      forwarded.push(head);
      if (/\/attach\?/.test(path ?? "")) {
        sock.end("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nATTACHED");
        return;
      }
      const url = new URL(path ?? "/", "http://docker");
      const route = url.pathname.replace(/^\/v\d+\.\d+/, "");
      if (method === "POST" && route === "/containers/create") {
        const n = made++;
        const name = url.searchParams.get("name") || `made-${n}`;
        if (containers.get(name)?.["Name"] === `/${name}`) return answer("409 Conflict", { message: `Conflict. The container name "/${name}" is already in use` });
        const id = `9${n.toString(16).padStart(3, "0")}`.repeat(16);
        const container = { Id: id, Name: `/${name}`, Created: new Date().toISOString(), State: { Running: false, StartedAt: NEVER_STARTED }, HostConfig: { NetworkMode: "none" }, Mounts: [] };
        containers.set(name, container);
        containers.set(id, container);
        return answer("201 Created", { Id: id, Warnings: [] });
      }
      const ofContainer = /^\/containers\/([^/]+)$/.exec(route);
      if (method === "DELETE" && ofContainer) {
        const found = containers.get(ofContainer[1]!);
        if (!found) return answer("404 Not Found", { message: `No such container: ${ofContainer[1]}` });
        for (const [ref, c] of [...containers]) if (c === found) containers.delete(ref);
        sock.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
        return;
      }
      const run = /^\/containers\/([^/]+)\/(start|stop)$/.exec(route);
      if (method === "POST" && run) {
        const found = containers.get(run[1]!);
        if (!found) return answer("404 Not Found", { message: `No such container: ${run[1]}` });
        const state = found["State"] as { Running: boolean; StartedAt: string };
        // A start of a running container leaves it as it is, its StartedAt included.
        if (run[2] === "start" && !state.Running) found["State"] = { Running: true, StartedAt: new Date().toISOString() };
        if (run[2] === "stop") found["State"] = { ...state, Running: false };
        sock.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
        return;
      }
      const body = JSON.stringify({ Id: "f0".repeat(32) });
      sock.end(`HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  if (process.platform !== "win32") rmSync(socketPath, { force: true });
  await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
  // Read by server.mjs when it loads, so they are set before the import: the socket's path, and the
  // hostname, which Docker sets to the start of the container's Id.
  process.env["DOCKER_SOCKET_PATH"] = socketPath;
  const hostname = vi.spyOn(os, "hostname").mockReturnValue(PROXY_ID.slice(0, 12));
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

beforeEach(() => {
  forwarded = [];
  inspected = [];
  selfInspect = "ok";
});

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

const EXEC_BODY = JSON.stringify({ Cmd: ["sh", "-c", "ls /proc/1/root/var/run"], AttachStdout: true });
const execCreate = (ref: string) =>
  `POST /v1.55/containers/${ref}/exec HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(EXEC_BODY)}\r\n\r\n${EXEC_BODY}`;
const attach = (ref: string) =>
  `POST /v1.55/containers/${ref}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`;
/** A request as the docker CLI sends it to `path`, with `body` as its JSON where given. */
const cliRequest = (method: string, path: string, body?: unknown) => {
  const text = body === undefined ? "" : JSON.stringify(body);
  const length = body === undefined ? "" : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n`;
  return `${method} /v1.55${path} HTTP/1.1\r\nHost: docker\r\n${length}\r\n${text}`;
};
/** What a create through the proxy asks for: a container in no other's namespace. */
const PLAIN_CREATE = { Image: "alpine", Cmd: ["true"], HostConfig: { NetworkMode: "none" } };
/** The reason as the JSON of the answer's body carries it. */
const inBody = (text: string) => JSON.stringify(text).slice(1, -1);

describe("an exec or attach into a container in a namespace of the proxy's own container", () => {
  it("is refused whether the mode names the proxy by its name, its Id or a prefix of its Id, and nothing is forwarded", async () => {
    for (const [name, mode, ref] of JOINED.filter(([, , ref]) => ref !== "sai-sandbox-1")) {
      const kind = mode === "PidMode" ? "PID" : "IPC";
      for (const request of [execCreate(name), attach(name)]) {
        const got = await send(request);
        expect(got, name).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
        expect(got, name).toContain(inBody(`exec and attach are not permitted into a container in the docker-socket-proxy's own ${kind} namespace (${mode} "container:${ref}")`));
      }
    }
    expect(forwarded).toEqual([]);
  });

  it("is forwarded into a container in another container's namespace, the proxy having asked for its own name and Id and for that container", async () => {
    expect(await send(execCreate("pid-of-sandbox"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(await send(attach("pid-of-sandbox"))).toContain("101 UPGRADED");
    const id = idOf(JOINED.findIndex(([name]) => name === "pid-of-sandbox"));
    expect(forwarded.map((head) => head.split("\r\n")[0])).toEqual([
      `POST /v1.55/containers/${id}/exec HTTP/1.1`,
      `POST /v1.55/containers/${id}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1`,
    ]);
    expect(inspected).toEqual(["pid-of-sandbox", PROXY_ID.slice(0, 12), "sai-sandbox-1", "pid-of-sandbox", PROXY_ID.slice(0, 12), "sai-sandbox-1"]);
  });

  it("asks for the proxy's own container only for a target in another container's namespace", async () => {
    expect(await send(execCreate("sai-sandbox-1"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(inspected).toEqual(["sai-sandbox-1"]);
  });

  it("fails closed with a 502 when the inspect of the proxy's own container goes wrong, and forwards nothing", async () => {
    for (const [answer, reason] of [["error", "answered 500"], ["no-id", "has no container Id"]] as const) {
      selfInspect = answer;
      for (const request of [execCreate("pid-of-sandbox"), attach("pid-of-sandbox")]) {
        const got = await send(request);
        expect(got, answer).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
        expect(got, answer).toContain(`the inspect of the docker-socket-proxy's own container ${PROXY_ID.slice(0, 12)} ${reason}`);
      }
    }
    expect(forwarded).toEqual([]);
    // A target in no other container's namespace needs no such inspect.
    expect(await send(execCreate("sai-sandbox-1"))).toMatch(/^HTTP\/1\.1 201 /);
  });

  // The daemon looks a reference up as a full Id, then a name, then an Id prefix, and the start of the
  // proxy's Id is a name any create may take (POST /containers/create?name=<it>). The proxy took the
  // decoy's name for its own, and a target in the namespace of the proxy named by its real name passed.
  it("fails closed with a 502 when a container named after the start of its Id answers for its own, and forwards nothing", async () => {
    selfInspect = "decoy";
    for (const name of ["pid-by-name", "ipc-by-name", "pid-of-sandbox"]) {
      for (const request of [execCreate(name), attach(name)]) {
        const got = await send(request);
        expect(got, name).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
        expect(got, name).toContain(inBody(
          `the inspect of the docker-socket-proxy's own container ${PROXY_ID.slice(0, 12)} answered for another container (${DECOY_ID}): a container named ${PROXY_ID.slice(0, 12)} hides it`,
        ));
      }
    }
    expect(forwarded).toEqual([]);
  });
});

/**
 * The daemon puts a container with PidMode, IpcMode or NetworkMode container:<ref> into the namespace
 * the process of <ref> is in (moby WithNamespaces: /proc/<its pid>/ns/...), so a container that joins one
 * that has joined the proxy's, or the host's, is in that namespace as well. The check read the target's
 * own mode alone: container:<another> passed whatever namespace the other was in.
 */
describe("an exec or attach into a container that shares a namespace through other containers", () => {
  const own = (kind: string, steps: string) => `a container in the docker-socket-proxy's own ${kind} namespace (${steps})`;
  const host = (kind: string, steps: string) => `a container in the host's ${kind} namespace (${steps})`;
  /** Expects `got` to be the proxy's 403 for an exec or attach it refuses for `reason`. */
  const expectRefused = (got: string, reason: string, what: string) => {
    expect(got, what).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(got, what).toContain(inBody(`exec and attach are not permitted into ${reason}`));
  };
  const REFUSED: Array<[name: string, reason: string]> = [
    ["pid-of-pid-by-name", own("PID", `PidMode "container:pid-by-name", then pid-by-name's PidMode "container:${PROXY_NAME}"`)],
    ["pid-of-pid-by-id", own("PID", `PidMode "container:${idOf(0)}", then ${idOf(0)}'s PidMode "container:${PROXY_NAME}"`)],
    [
      "pid-of-pid-of-pid-by-name",
      own("PID", `PidMode "container:pid-of-pid-by-name", then pid-of-pid-by-name's PidMode "container:pid-by-name", then pid-by-name's PidMode "container:${PROXY_NAME}"`),
    ],
    ["ipc-of-ipc-by-name", own("IPC", `IpcMode "container:ipc-by-name", then ipc-by-name's IpcMode "container:${PROXY_NAME}"`)],
    ["pid-of-pid-host", host("PID", `PidMode "container:pid-host", then pid-host's PidMode "host"`)],
    ["ipc-of-ipc-host", host("IPC", `IpcMode "container:ipc-host", then ipc-host's IpcMode "host"`)],
    ["net-of-net-host", host("network", `NetworkMode "container:net-host", then net-host's NetworkMode "host"`)],
    [
      "net-of-net-of-net-host",
      host("network", `NetworkMode "container:net-of-net-host", then net-of-net-host's NetworkMode "container:net-host", then net-host's NetworkMode "host"`),
    ],
    ["pid-of-sandbox-net-of-net-host", host("network", `NetworkMode "container:net-host", then net-host's NetworkMode "host"`)],
    [
      "loop-a",
      `a container whose PID namespace the docker-socket-proxy cannot follow to its end: the chain (PidMode "container:loop-b", then loop-b's PidMode "container:loop-a") comes back to a container it passed`,
    ],
    ["long-0", `a container whose PID namespace the docker-socket-proxy cannot follow to its end: the chain from PidMode "container:long-1" passes more than 8 containers`],
    [
      "pid-of-gone",
      `a container in the PID namespace of gone, which the daemon does not know (PidMode "container:gone"): the docker-socket-proxy cannot tell whose namespace that is`,
    ],
    ["pid-of-odd", `a container in the PID namespace of "a b", which names no container the docker-socket-proxy can look up (PidMode "container:a b")`],
    [
      "pid-of-slash-alias",
      `a container in the PID namespace of /alias, which names a container by its name, while the daemon answers alias with another container, /not-alias (PidMode "container:/alias")`,
    ],
  ];

  it("is refused when a container along the chain is the proxy's own or in a host namespace, and nothing is forwarded", async () => {
    for (const [name, reason] of REFUSED) {
      for (const request of [execCreate(name), attach(name)]) {
        const got = await send(request);
        expect(got, name).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
        expect(got, name).toContain(inBody(`exec and attach are not permitted into ${reason}`));
      }
    }
    expect(forwarded).toEqual([]);
  });

  // A process in a container's PID namespace reaches the files of that container's processes through
  // /proc/<pid>/root, and one in its IPC or network namespace shares what that container shares there:
  // the check of the target held for the container its mode names only when that was the proxy's own or
  // in a namespace of the host, so the proxy of another stack, which holds the Docker socket as well, or a
  // privileged container passed along the chain.
  it("is refused when a container along the chain holds what an exec target may not, the proxy of another stack among them, and nothing is forwarded", async () => {
    const socket = "a container with the Docker socket or Docker's data (/var/run/docker.sock at /var/run/docker.sock)";
    const HELD: Array<[name: string, reason: string]> = [
      ["pid-of-other-proxy", `a container in the PID namespace of ${OTHER_PROXY}, which is ${socket} (PidMode "container:${OTHER_PROXY}")`],
      ["ipc-of-other-proxy", `a container in the IPC namespace of ${OTHER_PROXY}, which is ${socket} (IpcMode "container:${OTHER_PROXY}")`],
      ["net-of-other-proxy", `a container in the network namespace of ${OTHER_PROXY}, which is ${socket} (NetworkMode "container:${OTHER_PROXY}")`],
      ["pid-of-privileged", 'a container in the PID namespace of privileged-helper, which is a privileged container (PidMode "container:privileged-helper")'],
      [
        "pid-of-pid-of-privileged",
        'a container in the PID namespace of privileged-helper, which is a privileged container (PidMode "container:pid-of-privileged", then pid-of-privileged\'s PidMode "container:privileged-helper")',
      ],
      [
        "ipc-of-sys-admin",
        'a container in the IPC namespace of sys-admin-helper, which is a container with a capability added beyond NET_RAW and NET_ADMIN (CapAdd "SYS_ADMIN") (IpcMode "container:sys-admin-helper")',
      ],
      ["net-of-etc", `a container in the network namespace of etc-helper, which is a container with a bind of the host's /etc (/etc at /host-etc) (NetworkMode "container:etc-helper")`],
    ];
    for (const [name, reason] of HELD) {
      for (const request of [execCreate(name), attach(name)]) expectRefused(await send(request), reason, name);
    }
    expect(forwarded).toEqual([]);
    // The other stack's proxy is refused as a target itself, for the socket among its mounts.
    expectRefused(await send(execCreate(OTHER_PROXY)), socket, OTHER_PROXY);
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has systempaths unconfined or a named volume that binds /etc, whose inspect it asks for, and nothing is forwarded", async () => {
    for (const request of [execCreate("pid-of-unmasked"), attach("pid-of-unmasked")]) {
      expectRefused(await send(request), 'a container in the PID namespace of unmasked-helper, which is a container with systempaths unconfined (MaskedPaths []) (PidMode "container:unmasked-helper")', "pid-of-unmasked");
    }
    inspected = [];
    for (const request of [execCreate("net-of-host-etc-volume"), attach("net-of-host-etc-volume")]) {
      expectRefused(
        await send(request),
        'a container in the network namespace of host-etc-helper, which is a container with a bind of the host\'s /etc (/etc at /x, through the volume host-etc) (NetworkMode "container:host-etc-helper")',
        "net-of-host-etc-volume",
      );
    }
    expect(inspected).toEqual(["net-of-host-etc-volume", "host-etc-helper", "volume host-etc", "net-of-host-etc-volume", "host-etc-helper", "volume host-etc"]);
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a seccomp profile without a defaultAction, and nothing is forwarded", async () => {
    for (const request of [execCreate("net-of-seccomp-errnoret"), attach("net-of-seccomp-errnoret")]) {
      expectRefused(
        await send(request),
        'a container in the network namespace of seccomp-errnoret-helper, which is a container with a seccomp profile without a defaultAction, which turns seccomp off (SecurityOpt seccomp=) (NetworkMode "container:seccomp-errnoret-helper")',
        "net-of-seccomp-errnoret",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a named volume whose device has a '..', and nothing is forwarded", async () => {
    for (const request of [execCreate("pid-of-dotdot-etc-volume"), attach("pid-of-dotdot-etc-volume")]) {
      expectRefused(
        await send(request),
        'a container in the PID namespace of dotdot-etc-helper, which is a container with the volume dotdot-etc, which binds "/tmp/../etc", a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell where it leads on the host (PidMode "container:dotdot-etc-helper")',
        "pid-of-dotdot-etc-volume",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a ReadonlyPaths list without /proc/sys, and nothing is forwarded", async () => {
    for (const request of [execCreate("ipc-of-partly-read-only"), attach("ipc-of-partly-read-only")]) {
      expectRefused(
        await send(request),
        'a container in the IPC namespace of partly-read-only-helper, which is a container whose ReadonlyPaths leaves out /proc/sys, which the daemon makes read-only (ReadonlyPaths ["/proc/bus","/proc/sysrq-trigger"]) (IpcMode "container:partly-read-only-helper")',
        "ipc-of-partly-read-only",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a seccomp profile that lets ptrace through, and nothing is forwarded", async () => {
    for (const request of [execCreate("pid-of-seccomp-ptrace"), attach("pid-of-seccomp-ptrace")]) {
      expectRefused(
        await send(request),
        'a container in the PID namespace of seccomp-ptrace-helper, which is a container with a seccomp profile that allows "ptrace" (a rule with the action "SCMP_ACT_LOG"): the docker-socket-proxy refuses a profile that allows mount, umount2, unshare, setns, bpf, keyctl, add_key, request_key, ptrace, kexec_load, init_module, finit_module, delete_module, open_by_handle_at or pivot_root (PidMode "container:seccomp-ptrace-helper")',
        "pid-of-seccomp-ptrace",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has an SELinux label of a type other than container_t, and nothing is forwarded", async () => {
    for (const request of [execCreate("net-of-spc-t"), attach("net-of-spc-t")]) {
      expectRefused(
        await send(request),
        'a container in the network namespace of spc-t-helper, which is a container with an SELinux label of a type other than container_t (SecurityOpt "label=type:spc_t") (NetworkMode "container:spc-t-helper")',
        "net-of-spc-t",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a named volume of the type sysfs, whose inspect it asks for, and nothing is forwarded", async () => {
    inspected = [];
    for (const request of [execCreate("ipc-of-host-sysfs-volume"), attach("ipc-of-host-sysfs-volume")]) {
      expectRefused(
        await send(request),
        'a container in the IPC namespace of host-sysfs-helper, which is a container with the volume host-sysfs, of the type "sysfs": a kernel file system, which the local driver mounts in dockerd\'s namespaces, the host\'s (IpcMode "container:host-sysfs-helper")',
        "ipc-of-host-sysfs-volume",
      );
    }
    expect(inspected.filter((ref) => ref.startsWith("volume "))).toEqual(["volume host-sysfs", "volume host-sysfs"]);
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has an overlay volume with a lower layer in the host's /root, and nothing is forwarded", async () => {
    for (const request of [execCreate("pid-of-overlay-root-volume"), attach("pid-of-overlay-root-volume")]) {
      expectRefused(
        await send(request),
        'a container in the PID namespace of overlay-root-helper, which is a container with a bind of the host\'s /root (/root at /x, through the lowerdir of the volume overlay-root) (PidMode "container:overlay-root-helper")',
        "pid-of-overlay-root-volume",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a named volume on a block device of the host's, and nothing is forwarded", async () => {
    for (const request of [execCreate("net-of-host-disk-volume"), attach("net-of-host-disk-volume")]) {
      expectRefused(
        await send(request),
        'a container in the network namespace of host-disk-helper, which is a container with the volume host-disk, which mounts "/dev/sdb1", a block device path (/dev/...): a disk of the host\'s (NetworkMode "container:host-disk-helper")',
        "net-of-host-disk-volume",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a seccomp profile that gives syscalls twice, and nothing is forwarded", async () => {
    for (const request of [execCreate("net-of-syscalls-twice"), attach("net-of-syscalls-twice")]) {
      expectRefused(
        await send(request),
        'a container in the network namespace of syscalls-twice-helper, which is a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives the key "syscalls" twice in one object) (NetworkMode "container:syscalls-twice-helper")',
        "net-of-syscalls-twice",
      );
    }
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a named volume whose device leads through the host's /proc, and nothing is forwarded", async () => {
    inspected = [];
    for (const request of [execCreate("pid-of-proc-root-disk-volume"), attach("pid-of-proc-root-disk-volume")]) {
      expectRefused(
        await send(request),
        'a container in the PID namespace of proc-root-disk-helper, which is a container with the volume proc-root-disk, which mounts "/proc/1/root/dev/sda1", a path in the host\'s /proc: the docker-socket-proxy cannot tell whether it leads to a block device of the host\'s (PidMode "container:proc-root-disk-helper")',
        "pid-of-proc-root-disk-volume",
      );
    }
    expect(inspected.filter((ref) => ref.startsWith("volume "))).toEqual(["volume proc-root-disk", "volume proc-root-disk"]);
    expect(forwarded).toEqual([]);
  });

  it("is refused when a container along the chain has a named volume whose device lies in Docker's data, where a container can make a block device node, and nothing is forwarded", async () => {
    inspected = [];
    for (const request of [execCreate("ipc-of-engine-disk-volume"), attach("ipc-of-engine-disk-volume")]) {
      expectRefused(
        await send(request),
        'a container in the IPC namespace of engine-disk-helper, which is a container with the volume engine-disk, which mounts "/var/lib/docker/overlay2/3f9c0e/diff/tmp/sda", a path in Docker\'s data, its runtime directory or its socket, or a directory above them, where a container can make a block device node: the docker-socket-proxy cannot tell whether it is a disk of the host\'s (IpcMode "container:engine-disk-helper")',
        "ipc-of-engine-disk-volume",
      );
    }
    expect(inspected.filter((ref) => ref.startsWith("volume "))).toEqual(["volume engine-disk", "volume engine-disk"]);
    expect(forwarded).toEqual([]);
  });

  it("fails closed with a 502 when the inspect of a volume of a container along the chain goes wrong, and forwards nothing", async () => {
    for (const request of [execCreate("ipc-of-volume-error"), attach("ipc-of-volume-error")]) {
      const got = await send(request);
      expect(got).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
      expect(got).toContain(inBody(`the inspect of the volume ${VOLUME_ERROR} of the container ${VOLUME_ERROR}-helper (IpcMode "container:${VOLUME_ERROR}-helper") answered 500`));
    }
    // A daemon looks a volume up by its exact name: an answer for another volume is not the volume asked for.
    for (const request of [execCreate("ipc-of-volume-other"), attach("ipc-of-volume-other")]) {
      const got = await send(request);
      expect(got).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
      expect(got).toContain(inBody(`the inspect of the volume ${VOLUME_OTHER} of the container ${VOLUME_OTHER}-helper (IpcMode "container:${VOLUME_OTHER}-helper") answered for another volume ("something-else")`));
    }
    expect(forwarded).toEqual([]);
  });

  // The daemon looks a reference up as a full Id, then a name, then an Id prefix, and a create through
  // the proxy may take any free name. A mode that names a container by the start of its Id, as docker ps
  // shows it, was followed to a container a create had named after that start: the chain ended in it,
  // while the target had joined the container of that Id when it started.
  it("is refused when the daemon answers a reference that may be the start of an Id with a container by that name, in the PID, IPC and network chains", async () => {
    const LINKS = [
      { id: "f1".repeat(32), field: "PidMode", kind: "PID", mode: `container:${PROXY_NAME}`, first: (ref: string) => own("PID", `PidMode "container:${ref}", then ${ref}'s PidMode "container:${PROXY_NAME}"`) },
      { id: "f2".repeat(32), field: "IpcMode", kind: "IPC", mode: `container:${PROXY_NAME}`, first: (ref: string) => own("IPC", `IpcMode "container:${ref}", then ${ref}'s IpcMode "container:${PROXY_NAME}"`) },
      { id: "f3".repeat(32), field: "NetworkMode", kind: "network", mode: "host", first: (ref: string) => host("network", `NetworkMode "container:${ref}", then ${ref}'s NetworkMode "host"`) },
    ] as const;
    for (const [i, { id, field, mode }] of LINKS.entries()) {
      // Found by its Id, its name and the start of its Id, as docker ps shows it.
      const named = { Id: id, Name: `/by-id-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: mode }, Mounts: [] };
      for (const ref of [id, id.slice(0, 12), `by-id-${i}`]) containers.set(ref, named);
      containers.set(`by-prefix-${i}`, { Id: `f${4 + i}`.repeat(32), Name: `/by-prefix-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: `container:${id.slice(0, 12)}` }, Mounts: [] });
    }
    for (const [i, { id, first }] of LINKS.entries()) expectRefused(await send(execCreate(`by-prefix-${i}`)), first(id.slice(0, 12)), `by-prefix-${i}`);
    for (const { id } of LINKS) expect(await send(cliRequest("POST", `/containers/create?name=${id.slice(0, 12)}`, PLAIN_CREATE)), id).toMatch(/^HTTP\/1\.1 201 /);
    forwarded = [];
    for (const [i, { id, field, kind }] of LINKS.entries()) {
      const ref = id.slice(0, 12);
      for (const request of [execCreate(`by-prefix-${i}`), attach(`by-prefix-${i}`)]) {
        expectRefused(
          await send(request),
          `a container in the ${kind} namespace of ${ref}, which may name a container by its Id or the start of it, while the daemon answers ${ref} with a container by that name, /${ref} (${field} "container:${ref}")`,
          `by-prefix-${i}`,
        );
      }
    }
    expect(forwarded).toEqual([]);
  });

  // The daemon resolves container:<ref> when the container with the mode starts, and the target stays in
  // the namespace it joined then: in the proxy's PID namespace, which the proxy's processes keep, after
  // the container it joined through is removed. A container may be removed through the proxy (DELETE is
  // on its pass list), and a create under the freed name ended the chain in a harmless one.
  it("is refused when a container along the chain was made after the container that names it started, as a create under a removed one's name is", async () => {
    const CASES = [
      { field: "PidMode", kind: "PID", mode: `container:${PROXY_NAME}`, first: (ref: string) => own("PID", `PidMode "container:${ref}", then ${ref}'s PidMode "container:${PROXY_NAME}"`) },
      { field: "IpcMode", kind: "IPC", mode: `container:${PROXY_NAME}`, first: (ref: string) => own("IPC", `IpcMode "container:${ref}", then ${ref}'s IpcMode "container:${PROXY_NAME}"`) },
      { field: "NetworkMode", kind: "network", mode: "host", first: (ref: string) => host("network", `NetworkMode "container:${ref}", then ${ref}'s NetworkMode "host"`) },
    ] as const;
    for (const [i, { field, mode }] of CASES.entries()) {
      containers.set(`helper-${i}`, { Id: `f${7 + i}`.repeat(32), Name: `/helper-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: mode }, Mounts: [] });
      containers.set(`joiner-${i}`, { Id: `e${7 + i}`.repeat(32), Name: `/joiner-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: `container:helper-${i}` }, Mounts: [] });
    }
    for (const [i, { first }] of CASES.entries()) expectRefused(await send(execCreate(`joiner-${i}`)), first(`helper-${i}`), `joiner-${i}`);
    for (const i of CASES.keys()) {
      expect(await send(cliRequest("DELETE", `/containers/helper-${i}?force=1`)), `helper-${i}`).toMatch(/^HTTP\/1\.1 204 /);
      expect(await send(cliRequest("POST", `/containers/create?name=helper-${i}`, PLAIN_CREATE)), `helper-${i}`).toMatch(/^HTTP\/1\.1 201 /);
    }
    forwarded = [];
    for (const [i, { field, kind }] of CASES.entries()) {
      for (const request of [execCreate(`joiner-${i}`), attach(`joiner-${i}`)]) {
        expectRefused(
          await send(request),
          `a container in the ${kind} namespace of helper-${i}, which the daemon answers with a container created after the target last started, /helper-${i}: not the one the target joined (${field} "container:helper-${i}")`,
          `joiner-${i}`,
        );
      }
    }
    expect(forwarded).toEqual([]);
  });

  // A container along the chain that has started again since the target joined it is in the namespace
  // its new start resolved, while the target stays in the one of the old. With the container it named
  // removed and one created under the name, a restart through the proxy (stop and start are on its pass
  // list) ended the chain in the new one.
  it("is refused when a container along the chain that names a further one has started again since the one before it joined it", async () => {
    const CASES = [
      { field: "PidMode", kind: "PID", mode: `container:${PROXY_NAME}`, first: (steps: string) => own("PID", `${steps}, then inner-0's PidMode "container:${PROXY_NAME}"`) },
      { field: "IpcMode", kind: "IPC", mode: `container:${PROXY_NAME}`, first: (steps: string) => own("IPC", `${steps}, then inner-1's IpcMode "container:${PROXY_NAME}"`) },
      { field: "NetworkMode", kind: "network", mode: "host", first: (steps: string) => host("network", `${steps}, then inner-2's NetworkMode "host"`) },
    ] as const;
    const steps = (i: number, field: string) => `${field} "container:middle-${i}", then middle-${i}'s ${field} "container:inner-${i}"`;
    for (const [i, { field, mode }] of CASES.entries()) {
      containers.set(`inner-${i}`, { Id: ["c9", "ca", "cb"][i]!.repeat(32), Name: `/inner-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: mode }, Mounts: [] });
      containers.set(`middle-${i}`, { Id: ["d2", "d3", "d4"][i]!.repeat(32), Name: `/middle-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: `container:inner-${i}` }, Mounts: [] });
      containers.set(`outer-${i}`, { Id: ["d5", "d6", "d7"][i]!.repeat(32), Name: `/outer-${i}`, ...madeAndRunning(), HostConfig: { NetworkMode: "none", [field]: `container:middle-${i}` }, Mounts: [] });
    }
    for (const [i, { field, first }] of CASES.entries()) expectRefused(await send(execCreate(`outer-${i}`)), first(steps(i, field)), `outer-${i}`);
    for (const i of CASES.keys()) {
      expect(await send(cliRequest("DELETE", `/containers/inner-${i}?force=1`)), `inner-${i}`).toMatch(/^HTTP\/1\.1 204 /);
      expect(await send(cliRequest("POST", `/containers/create?name=inner-${i}`, PLAIN_CREATE)), `inner-${i}`).toMatch(/^HTTP\/1\.1 201 /);
      for (const call of [`/containers/inner-${i}/start`, `/containers/middle-${i}/stop`, `/containers/middle-${i}/start`]) {
        expect(await send(cliRequest("POST", call)), call).toMatch(/^HTTP\/1\.1 204 /);
      }
    }
    forwarded = [];
    for (const [i, { field, kind }] of CASES.entries()) {
      for (const request of [execCreate(`outer-${i}`), attach(`outer-${i}`)]) {
        expectRefused(
          await send(request),
          `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: middle-${i} has started again since the target joined it (${steps(i, field)})`,
          `outer-${i}`,
        );
      }
    }
    expect(forwarded).toEqual([]);
  });

  it("takes a target that does not run by the containers as they are now, as the daemon resolves its modes when it starts", async () => {
    expect(await send(cliRequest("POST", "/containers/create?name=fresh", PLAIN_CREATE))).toMatch(/^HTTP\/1\.1 201 /);
    containers.set("waiting", { Id: "ea".repeat(32), Name: "/waiting", Created: FIXTURE_CREATED, State: { Running: false, StartedAt: NEVER_STARTED }, HostConfig: { NetworkMode: "none", PidMode: "container:fresh" }, Mounts: [] });
    containers.set("running-since-before", { Id: "eb".repeat(32), Name: "/running-since-before", ...madeAndRunning(), HostConfig: { NetworkMode: "none", PidMode: "container:fresh" }, Mounts: [] });
    forwarded = [];
    expect(await send(attach("waiting"))).toContain("101 UPGRADED");
    expect(forwarded.map((head) => head.split("\r\n")[0])).toEqual([`POST /v1.55/containers/${"ea".repeat(32)}/attach?stream=1&stdout=1&stderr=1 HTTP/1.1`]);
    expectRefused(
      await send(attach("running-since-before")),
      'a container in the PID namespace of fresh, which the daemon answers with a container created after the target last started, /fresh: not the one the target joined (PidMode "container:fresh")',
      "running-since-before",
    );
    expect(forwarded).toHaveLength(1);
  });

  it("follows the chain no further than 8 containers", async () => {
    await send(execCreate("long-0"));
    expect(inspected).toEqual(["long-0", PROXY_ID.slice(0, 12), ...Array.from({ length: 8 }, (_, i) => `long-${i + 1}`)]);
  });

  it("fails closed with a 502 when the inspect of a container along the chain goes wrong, and forwards nothing", async () => {
    for (const request of [execCreate("pid-of-error"), attach("pid-of-error")]) {
      const got = await send(request);
      expect(got).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
      expect(got).toContain(inBody(`the inspect of the container ${INSPECT_ERROR} (PidMode "container:${INSPECT_ERROR}") answered 500`));
    }
    expect(forwarded).toEqual([]);
  });

  it("is forwarded when the chain ends in a container in no other's namespace, the host's or the proxy's", async () => {
    expect(await send(execCreate("pid-of-pid-of-sandbox"))).toMatch(/^HTTP\/1\.1 201 /);
    expect(inspected).toEqual(["pid-of-pid-of-sandbox", PROXY_ID.slice(0, 12), "pid-of-sandbox", "sai-sandbox-1"]);
    inspected = [];
    // A network namespace is checked for the host's alone, so the proxy's own inspect is not asked for.
    expect(await send(attach("net-of-sandbox"))).toContain("101 UPGRADED");
    expect(inspected).toEqual(["net-of-sandbox", "sai-sandbox-1"]);
    expect(forwarded).toHaveLength(2);
  });
});

/**
 * The proxy looks its own container up by its hostname, the start of its Id, and a namespace mode may name
 * it by any start of its Id. The daemon looks a reference up as a full Id, then a name, then an Id prefix,
 * so a container a create named after the hostname answered the proxy's own inspect in its place (the
 * decoy above, which the proxy refuses once it is there), and one named after another start of its Id
 * answered a mode that names the proxy so.
 */
describe("a create through the proxy", () => {
  it("is refused a name that is the proxy's hostname or a start of its Id, in any case, with or without its \"/\", and nothing is forwarded", async () => {
    for (const name of [PROXY_ID.slice(0, 12), PROXY_ID.slice(0, 12).toUpperCase(), `/${PROXY_ID.slice(0, 12)}`, PROXY_ID.slice(0, 5), PROXY_ID.slice(0, 20), PROXY_ID]) {
      const got = await send(cliRequest("POST", `/containers/create?name=${encodeURIComponent(name)}`, PLAIN_CREATE));
      expect(got, name).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
      expect(got, name).toContain(inBody(`docker-socket-proxy refused: the container name ${JSON.stringify(name)} `));
    }
    expect(forwarded).toEqual([]);
    for (const name of ["e5e5e5-sandbox", "f1f1f1f1f1f2"]) {
      expect(await send(cliRequest("POST", `/containers/create?name=${name}`, PLAIN_CREATE)), name).toMatch(/^HTTP\/1\.1 201 /);
    }
    expect(forwarded).toHaveLength(2);
  });
});
