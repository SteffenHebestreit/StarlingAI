/**
 * Filtering docker-socket proxy — filter + bind-policy unit tests.
 * Imports the proxy's pure logic (docker/docker-socket-proxy/*.mjs) directly.
 */
import { describe, it, expect } from "vitest";
import net from "node:net";
import { readFileSync } from "node:fs";
// @ts-expect-error — plain .mjs, no types
import { isAllowedBindSource, parseAllowedPrefixes } from "../../../../docker/docker-socket-proxy/bind-policy.mjs";
// @ts-expect-error — plain .mjs, no types
import { workspaceMountSource, workspaceMountSourceWarning, wslFolderWarning } from "../../../../scripts/workspace-mount-warning.mjs";
import {
  normalizeApiPath, isCreateRoute, isPassRoute, isImagePullRoute, isAttachRoute,
  sanitizeCreateBody, sanitizeExecBody, splitBindEntry, imagePull, imageComposeProject, imageInspectPath, platformOf,
  execTargetRefusal, containerRefOf, retargetContainerPath, joinedNamespaces, namespaceChainStep, MAX_NAMESPACE_CHAIN, volumeNamesOf, createNameRefusal,
  parseRequestHead, buildRequestHead, headerValue,
  // @ts-expect-error — plain .mjs, no types
} from "../../../../docker/docker-socket-proxy/filter.mjs";
// @ts-expect-error — plain .mjs, no types
import { spliceHijack, toDaemon } from "../../../../docker/docker-socket-proxy/server.mjs";
import { assertSafeDockerRunArgs } from "../tools/docker-safety.js";

// The legit workspace source on this deployment (Docker Desktop translates F:\StarlingAI).
const PREFIXES = parseAllowedPrefixes("F:\\StarlingAI", "/run/desktop/mnt/host/f/StarlingAI");
const ok = (body: Record<string, unknown>) => sanitizeCreateBody(body, PREFIXES);
const denied = (body: Record<string, unknown>, re: RegExp) => expect(() => sanitizeCreateBody(body, PREFIXES)).toThrow(re);

describe("bind-policy.isAllowedBindSource", () => {
  it("allows named volumes and the workspace prefix (both raw + translated)", () => {
    expect(isAllowedBindSource("gc-workspace", PREFIXES)).toBe(true);
    expect(isAllowedBindSource("F:\\StarlingAI", PREFIXES)).toBe(true);
    expect(isAllowedBindSource("F:\\StarlingAI\\workspace\\agents", PREFIXES)).toBe(true);
    expect(isAllowedBindSource("/run/desktop/mnt/host/f/StarlingAI/generated/demo", PREFIXES)).toBe(true);
  });
  it("denies the socket, host root, system dirs, and out-of-workspace host paths", () => {
    for (const s of ["/var/run/docker.sock", "/", "/etc/shadow", "/root/.ssh", "/home/user/other", "/proc/1", "/dev/sda"]) {
      expect(isAllowedBindSource(s, PREFIXES)).toBe(false);
    }
  });
  it("denies secret files even under the workspace prefix (defense in depth)", () => {
    expect(isAllowedBindSource("F:\\StarlingAI\\.env", PREFIXES)).toBe(false);
    expect(isAllowedBindSource("/run/desktop/mnt/host/f/StarlingAI/.starlingai/credentials.enc", PREFIXES)).toBe(false);
  });
  it("denies traversal", () => {
    expect(isAllowedBindSource("/run/desktop/mnt/host/f/StarlingAI/../../etc", PREFIXES)).toBe(false);
  });
  // Docker Desktop mounts \\wsl$\..., and each of these passed as the name of a volume.
  it("takes a source that is no host path as a volume by its name alone", () => {
    for (const s of [
      "\\\\wsl$\\Ubuntu\\home\\u", "\\\\wsl.localhost\\Ubuntu\\srv\\x", "\\\\server\\share", "\\run\\desktop\\mnt\\host\\f\\StarlingAI\\link",
      "~/x", "../x", "..\\x", "./x", "vol/x", ".hidden", " gc-workspace", "gc-workspace\n", "gc workspace", "",
    ]) {
      expect(isAllowedBindSource(s, PREFIXES), JSON.stringify(s)).toBe(false);
    }
    for (const s of ["gc-workspace", "starlingai_sai-state", "9f.x"]) expect(isAllowedBindSource(s, PREFIXES), s).toBe(true);
    denied({ Image: "alpine", HostConfig: { Binds: ["\\\\wsl$\\Ubuntu\\home\\u:/x"] } }, /Binds source not allowed/);
    denied({ Image: "alpine", HostConfig: { Mounts: [{ Type: "bind", Source: "\\\\wsl$\\Ubuntu\\home\\u", Target: "/x" }] } }, /Mount bind source not allowed/);
    denied({ Image: "alpine", HostConfig: { Mounts: [{ Type: "bind", Source: "gc-workspace", Target: "/x" }] } }, /Mount bind source not allowed/);
  });
  it("auto-derives the Docker-Desktop daemon path from a Windows-only config prefix", () => {
    const winOnly = parseAllowedPrefixes("F:\\StarlingAI"); // no translated form supplied
    expect(isAllowedBindSource("F:\\StarlingAI\\workspace\\generated\\demo", winOnly)).toBe(true);
    expect(isAllowedBindSource("/run/desktop/mnt/host/f/StarlingAI/workspace/generated/demo", winOnly)).toBe(true);
    expect(isAllowedBindSource("/run/desktop/mnt/host/f/other", winOnly)).toBe(false);
  });
  // A Linux daemon takes a source as it comes: /srv/starlingai\x is the entry `starlingai\x` of /srv
  // and /srv/starlingai followed by a space is `starlingai ` there, siblings of the workspace, which the
  // text check took for the workspace, once it read a backslash as a slash and trimmed the source.
  it("denies a host path that begins or ends in white space, or has a backslash in the Linux form", () => {
    const linux = parseAllowedPrefixes("/srv/starlingai");
    for (const s of [
      "/srv/starlingai\\x", "/srv/starlingai\\workspace\\generated", "/srv/starlingai/workspace\\x",
      "/srv/starlingai ", "/srv/starlingai/workspace/x\u00a0", "/srv/starlingai/workspace\u2028", "\t/srv/starlingai/workspace", "/srv/starlingai/x\n",
    ]) {
      expect(isAllowedBindSource(s, linux), JSON.stringify(s)).toBe(false);
    }
    expect(isAllowedBindSource("/run/desktop/mnt/host/f/StarlingAI\\workspace", PREFIXES)).toBe(false);
    expect(isAllowedBindSource("F:\\StarlingAI\\workspace\\x ", PREFIXES)).toBe(false);
    // Unchanged: the drive path's own separator, white space inside a name, and a named volume.
    expect(isAllowedBindSource("F:\\StarlingAI\\workspace\\x", PREFIXES)).toBe(true);
    expect(isAllowedBindSource("/srv/starlingai/workspace/my app/x", linux)).toBe(true);
    expect(isAllowedBindSource("gc-workspace", linux)).toBe(true);
  });
  // Docker Desktop on Windows drops a trailing dot of a path component on its way to the drive, as
  // Windows does: F:\StarlingAI\workspace\escape. is ...\escape there, another path than the one checked.
  it("denies a drive path, or Docker Desktop's form of one, any component of which ends in a dot", () => {
    for (const s of [
      "F:\\StarlingAI\\workspace\\x.", "F:\\StarlingAI\\workspace\\escape.\\etc", "F:/StarlingAI/workspace/x.", "F:\\StarlingAI/workspace/a./b",
      "F:\\StarlingAI.\\workspace", "/run/desktop/mnt/host/f/StarlingAI/workspace/x.", "/run/desktop/mnt/host/f/StarlingAI/workspace/a./b",
    ]) {
      expect(isAllowedBindSource(s, PREFIXES), s).toBe(false);
    }
    // Unchanged: a dot elsewhere in a name, the "." segment, which the daemon drops, the ".." segment,
    // which is denied as before, and the Linux form of a Linux host, which keeps a trailing dot.
    for (const s of ["F:\\StarlingAI\\workspace\\.hidden", "F:\\StarlingAI\\workspace\\x.y", "F:\\StarlingAI\\.\\workspace", "/run/desktop/mnt/host/f/StarlingAI/./workspace/.cache"]) {
      expect(isAllowedBindSource(s, PREFIXES), s).toBe(true);
    }
    expect(isAllowedBindSource("F:\\StarlingAI\\workspace\\..\\x", PREFIXES)).toBe(false);
    expect(isAllowedBindSource("/srv/starlingai/workspace/x.", parseAllowedPrefixes("/srv/starlingai"))).toBe(true);
  });
  it("refuses such a source in a create, where only the text check judges it (a prefix outside the workspace)", () => {
    const linux = parseAllowedPrefixes("/srv/starlingai");
    expect(() => sanitizeCreateBody({ Image: "alpine", HostConfig: { Binds: ["/srv/starlingai\\x:/x"] } }, linux)).toThrow("Binds source not allowed: /srv/starlingai\\x");
    expect(() => sanitizeCreateBody({ Image: "alpine", HostConfig: { Mounts: [{ Type: "bind", Source: "/srv/starlingai ", Target: "/x" }] } }, linux)).toThrow("Mount bind source not allowed: /srv/starlingai ");
  });
});

describe("path normalization + routing", () => {
  it("strips the /v1.NN api-version prefix", () => {
    expect(normalizeApiPath("/v1.55/containers/create")).toBe("/containers/create");
    expect(isCreateRoute("POST", normalizeApiPath("/v1.43/containers/create?name=x"))).toBe(true);
    expect(isCreateRoute("POST", normalizeApiPath("/containers/create"))).toBe(true);
  });
  it("recognizes pass-through + hijack + pull routes", () => {
    expect(isPassRoute("GET", "/version")).toBe(true);
    expect(isPassRoute("POST", "/containers/abc123/start")).toBe(true);
    expect(isPassRoute("DELETE", "/containers/abc123")).toBe(true);
    expect(isAttachRoute("POST", "/containers/abc123/attach")).toBe(true);
    expect(isImagePullRoute("POST", "/images/create")).toBe(true);
    // unknown endpoints are NOT pass-through (default deny)
    expect(isPassRoute("POST", "/build")).toBe(false);
    expect(isPassRoute("POST", "/volumes/create")).toBe(false);
    expect(isPassRoute("POST", "/containers/abc/update")).toBe(false);
  });
});

describe("splitBindEntry — drive-letter aware (no colon-split leak)", () => {
  it("POSIX src/dst/opts", () => {
    expect(splitBindEntry("/host/path:/app:ro")).toEqual({ src: "/host/path", opts: "ro" });
    expect(splitBindEntry("gc-workspace:/workspace")).toEqual({ src: "gc-workspace", opts: "" });
    expect(splitBindEntry("gc-workspace:/w:rshared")).toEqual({ src: "gc-workspace", opts: "rshared" });
  });
  it("Windows drive-letter src is NOT truncated to the drive letter", () => {
    expect(splitBindEntry("F:\\StarlingAI\\.env:/app/.env").src).toBe("F:\\StarlingAI\\.env");
    expect(splitBindEntry("C:\\Windows:/x:ro")).toEqual({ src: "C:\\Windows", opts: "ro" });
    expect(splitBindEntry("F:/StarlingAI/workspace:/app").src).toBe("F:/StarlingAI/workspace");
  });
});

describe("sanitizeCreateBody — legit runs pass, hardened", () => {
  it("allows a locked-down sub-agent run and force-injects CapDrop ALL", () => {
    const out = ok({ Image: "node:22-alpine", Cmd: ["true"], HostConfig: { Binds: ["gc-workspace:/workspace"], NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], AutoRemove: true, Memory: 536870912 } });
    expect(out.HostConfig.binds).toEqual(["gc-workspace:/workspace"]);
    expect(out.HostConfig.capdrop).toEqual(["ALL"]);
    expect(out.Image).toBe("node:22-alpine");
  });
  it("allows the workspace host-path bind + starlingai-public network (serve_app)", () => {
    const out = ok({ Image: "node:22-alpine", HostConfig: { Binds: ["F:\\StarlingAI\\workspace\\generated\\demo:/app"], NetworkMode: "starlingai-public" } });
    expect(out.HostConfig.networkmode).toBe("starlingai-public");
  });
  it("passes the docker CLI's benign default fields through untouched", () => {
    // These are exactly the fields a real `docker run` sends that a default-deny
    // model wrongly rejected (ContainerIDFile etc.). None are escape vectors.
    const out = ok({ Image: "alpine", HostConfig: {
      ContainerIDFile: "", ShmSize: 67108864, OomScoreAdj: 0, Ulimits: null,
      IpcMode: "private", CgroupnsMode: "private", Devices: [], Sysctls: {},
      CapAdd: [], NetworkMode: "bridge", ConsoleSize: [0, 0], RestartPolicy: { Name: "no" },
    } });
    expect(out.HostConfig.containeridfile).toBe("");
    expect(out.HostConfig.shmsize).toBe(67108864);
    expect(out.HostConfig.ipcmode).toBe("private");
    expect(out.HostConfig.capdrop).toEqual(["ALL"]);
    expect(out.HostConfig.capadd).toEqual([]); // empty CapAdd is fine
  });
  it("force-injects CapDrop ALL when a body omits it", () => {
    const out = ok({ Image: "alpine", HostConfig: { NetworkMode: "bridge" } });
    expect(out.HostConfig.capdrop).toEqual(["ALL"]);
  });
});

describe("sanitizeCreateBody — escapes refused", () => {
  it("host-root / socket / secret binds", () => {
    denied({ HostConfig: { Binds: ["/:/host"] } }, /source not allowed/);
    denied({ HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } }, /source not allowed/);
    denied({ HostConfig: { Binds: ["/etc:/etc"] } }, /source not allowed/);
    denied({ HostConfig: { Binds: ["F:\\StarlingAI\\.env:/app/.env"] } }, /source not allowed/);
  });
  it("Mounts (bind + disguised local-bind volume)", () => {
    denied({ HostConfig: { Mounts: [{ Type: "bind", Source: "/", Target: "/host" }] } }, /bind source not allowed/);
    denied({ HostConfig: { Mounts: [{ Type: "volume", Source: "x", Target: "/h", VolumeOptions: { DriverConfig: { Name: "local", Options: { type: "none", o: "bind", device: "/" } } } }] } }, /disguised host bind/);
  });
  it("Privileged / host namespaces / dangerous caps / unconfined / devices / sysctls / runtime", () => {
    denied({ HostConfig: { Privileged: true } }, /Privileged is not permitted/);
    denied({ HostConfig: { NetworkMode: "host" } }, /NetworkMode not allowed/);
    denied({ HostConfig: { NetworkMode: "container:abc" } }, /NetworkMode not allowed/);
    denied({ HostConfig: { PidMode: "host" } }, /pidmode not allowed/);
    denied({ HostConfig: { IpcMode: "host" } }, /ipcmode not allowed/);
    denied({ HostConfig: { UtsMode: "host" } }, /utsmode not allowed/);
    denied({ HostConfig: { CgroupnsMode: "host" } }, /cgroupnsmode not allowed/);
    denied({ HostConfig: { UsernsMode: "host" } }, /usernsmode not allowed/);
    denied({ HostConfig: { CapAdd: ["SYS_ADMIN"] } }, /CapAdd is not permitted/);
    denied({ HostConfig: { CapAdd: ["CAP_SYS_ADMIN"] } }, /CapAdd is not permitted/); // CLI/daemon CAP_ prefix form
    denied({ HostConfig: { CapAdd: ["NET_BIND_SERVICE"] } }, /CapAdd is not permitted/); // any cap, not just dangerous ones
    denied({ HostConfig: { SecurityOpt: ["seccomp=unconfined"] } }, /SecurityOpt not allowed/);
    denied({ HostConfig: { SecurityOpt: ["label=disable"] } }, /SecurityOpt not allowed/);
    denied({ HostConfig: { Devices: [{ PathOnHost: "/dev/sda" }] } }, /devices is not permitted/);
    denied({ HostConfig: { DeviceRequests: [{ Count: -1 }] } }, /devicerequests is not permitted/);
    denied({ HostConfig: { Sysctls: { "kernel.core_pattern": "|/x" } } }, /sysctls is not permitted/);
    denied({ HostConfig: { MaskedPaths: [] } }, /maskedpaths override is not permitted/);
    denied({ HostConfig: { ReadonlyPaths: [] } }, /readonlypaths override is not permitted/);
    denied({ HostConfig: { Runtime: "sysbox-runc" } }, /runtime not allowed/);
    denied({ HostConfig: { CgroupParent: "/evil" } }, /cgroupparent is not permitted/);
    denied({ HostConfig: { Binds: ["gc-workspace:/w:rshared"] } }, /propagation shared/);
  });
  it("VolumesFrom and Links: another container's mounts, or its environment", () => {
    // VolumesFrom copies every mount of the named container, its binds included: from the proxy's own
    // container that is /var/run/docker.sock. Links hand a container on the default bridge the linked
    // one's environment. Both passed unchecked; the gateway sends neither.
    denied({ HostConfig: { VolumesFrom: ["starlingai-docker-socket-proxy-1"] } }, /HostConfig\.VolumesFrom is not permitted/);
    denied({ HostConfig: { VolumesFrom: ["e5e5e5e5e5e5:ro"] } }, /HostConfig\.VolumesFrom is not permitted/);
    denied({ hostconfig: { volumesfrom: ["x"] } }, /HostConfig\.VolumesFrom is not permitted/);
    denied({ HostConfig: { VolumesFrom: [], volumesFrom: ["x"] } }, /HostConfig\.VolumesFrom is not permitted/); // dup-key last-wins
    denied({ HostConfig: { VolumesFrom: "x" } }, /HostConfig\.VolumesFrom is not permitted/);
    denied({ HostConfig: { Links: ["starlingai-postgres-1:db"] } }, /HostConfig\.Links is not permitted/);
    denied({ HostConfig: { LINKS: ["x"] } }, /HostConfig\.Links is not permitted/);
    // What the docker CLI sends when neither is given.
    expect(ok({ HostConfig: { VolumesFrom: null, Links: null } }).HostConfig.volumesfrom).toBeNull();
    expect(ok({ HostConfig: { VolumesFrom: [], Links: [] } }).HostConfig.links).toEqual([]);
  });
  it("Links of an endpoint: another container, by its name", () => {
    // The docker CLI puts --link there on a network of the user's; the endpoint settings went on unchecked.
    const endpoint = (settings: Record<string, unknown>) => ({ HostConfig: { NetworkMode: "starlingai-app" }, NetworkingConfig: { EndpointsConfig: { "starlingai-app": settings } } });
    denied(endpoint({ Links: ["starlingai-postgres-1:db"] }), /EndpointsConfig "starlingai-app" Links is not permitted/);
    denied(endpoint({ links: ["x"] }), /Links is not permitted/);
    denied(endpoint({ Links: [], LINKS: ["x"] }), /Links is not permitted/); // dup-key last-wins
    denied(endpoint({ Links: "x" }), /Links is not permitted/);
    // What the docker CLI sends without --link.
    expect(ok(endpoint({ Links: null, Aliases: null })).NetworkingConfig.EndpointsConfig["starlingai-app"].links).toBeNull();
    expect(ok(endpoint({ Links: [] })).NetworkingConfig.EndpointsConfig["starlingai-app"].links).toEqual([]);
  });
  it("a HostConfig field at the top of the body, where the daemon's deprecated wrapper reads one", () => {
    // Forwarded as it came before: the daemon's ContainerConfigWrapper embeds, in the releases that
    // still carry it, a HostConfig that reads these fields there. The docker CLI sends each of them in
    // HostConfig alone.
    for (const [key, value] of [
      ["VolumeDriver", "rexray"], ["LogConfig", { Type: "gelf", Config: { "gelf-address": "udp://192.0.2.7:12201" } }],
      ["Privileged", true], ["Binds", ["/:/host"]], ["Mounts", [{ Type: "bind", Source: "/", Target: "/h" }]], ["NetworkMode", "host"],
      ["PidMode", "host"], ["CapAdd", ["SYS_ADMIN"]], ["SecurityOpt", ["seccomp=unconfined"]], ["Devices", [{ PathOnHost: "/dev/sda" }]],
      ["VolumesFrom", ["x"]], ["Links", ["x:y"]], ["Runtime", "sysbox-runc"], ["CgroupParent", "/x"], ["Sysctls", { "kernel.x": "1" }],
      ["Memory", 1], ["CpusetCpus", "0"], ["PortBindings", {}], ["RestartPolicy", { Name: "always" }], ["Isolation", "hyperv"],
      ["volumedriver", "rexray"], ["LOGCONFIG", { Type: "gelf" }],
    ] as const) {
      denied({ Image: "alpine", [key]: value, HostConfig: { NetworkMode: "none" } }, new RegExp(`the create body's ${key} is a HostConfig field: it goes in HostConfig`, "i"));
      denied({ Image: "alpine", [key]: value }, new RegExp(`the create body's ${key} is a HostConfig field`, "i"));
    }
    // A Config field of the same body goes on as it came.
    expect(ok({ Image: "alpine", Volumes: { "/d": {} }, NetworkDisabled: false, MacAddress: "", HostConfig: { NetworkMode: "none" } }).Volumes).toEqual({ "/d": {} });
  });
  it("parser-differential: case-folded + duplicate-key + full-set Capabilities all fail closed", () => {
    denied({ HostConfig: { privileged: true } }, /Privileged is not permitted/);
    denied({ hostconfig: { PRIVILEGED: true } }, /Privileged is not permitted/);
    denied({ HostConfig: { Privileged: false, privileged: true } }, /Privileged is not permitted/); // dup-key last-wins
    denied({ HostConfig: { Capabilities: ["CAP_SYS_ADMIN"] } }, /capabilities .* is not permitted/);
  });
});

/**
 * A log driver sends a container's output where it is set to: gelf, syslog, fluentd, splunk or
 * awslogs to any address the host reaches, from the host and past every network the container is on
 * (a sandbox on no network included). A volume driver is a plugin on the host that makes the
 * container's volumes, wherever it keeps them. Both passed unchecked. A create may take the log
 * drivers that keep the output on the host (json-file, local, none) or the daemon's default, which is
 * the operator's choice (an empty or absent Type), and the local volume driver alone.
 */
describe("sanitizeCreateBody — the log driver and the volume driver keep a container's data on the host", () => {
  const hc = (hostConfig: Record<string, unknown>) => ({ Image: "alpine", HostConfig: { NetworkMode: "none", ...hostConfig } });

  it("takes json-file, local, none and the daemon's default as the log driver, rebuilt from its folded fields", () => {
    for (const type of ["json-file", "local", "none"]) {
      expect(ok(hc({ LogConfig: { Type: type, Config: { "max-size": "10m" } } })).HostConfig.logconfig, type).toEqual({ type, config: { "max-size": "10m" } });
    }
    // What the docker CLI sends without --log-driver: the daemon's default, the operator's host choice.
    expect(ok(hc({ LogConfig: { Type: "", Config: {} } })).HostConfig.logconfig).toEqual({ type: "", config: {} });
    expect(ok(hc({ LogConfig: { Config: {} } })).HostConfig.logconfig).toEqual({ config: {} });
    expect(ok(hc({ LogConfig: null })).HostConfig.logconfig).toBeNull();
    expect(ok(hc({})).HostConfig.logconfig).toBeUndefined();
  });

  it("refuses any other log driver, in any spelling of its fields, and one that is no string", () => {
    for (const type of ["gelf", "syslog", "fluentd", "splunk", "awslogs", "journald", "gcplogs", "etwlogs", "logentries", "loki", "JSON-FILE", "json-file ", " local", "Local"]) {
      denied(hc({ LogConfig: { Type: type, Config: { "gelf-address": "udp://192.0.2.7:12201" } } }), new RegExp(`HostConfig\\.LogConfig\\.Type not allowed: ${JSON.stringify(type).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    // Go reads a second case variant of a field into the first: the last one decides, and is the one forwarded.
    denied(hc({ LogConfig: { Type: "json-file", type: "gelf" } }), /LogConfig\.Type not allowed: "gelf"/);
    denied(hc({ logconfig: { TYPE: "syslog" } }), /LogConfig\.Type not allowed: "syslog"/);
    expect(ok(hc({ LogConfig: { type: "gelf", Type: "local" } })).HostConfig.logconfig).toEqual({ type: "local" });
    denied(hc({ LogConfig: { Type: 1 } }), /HostConfig\.LogConfig\.Type must be a string/);
    denied(hc({ LogConfig: "gelf" }), /HostConfig\.LogConfig must be an object/);
    denied(hc({ LogConfig: { "Tſpe": "gelf" } }), /field name outside ASCII/);
  });

  it("takes the daemon's default log driver only with the daemon's own options, so a create does not set where it sends", () => {
    // The daemon fills an empty Type with its default driver and lays the create's Config over the
    // default's options: on a host whose default is gelf or syslog, the create named the address.
    for (const logConfig of [
      { Type: "", Config: { "gelf-address": "udp://203.0.113.7:12201" } },
      { Config: { "syslog-address": "tcp://203.0.113.7:514" } },
      { Type: "", Config: { "max-size": "10m" } },
      { Type: "", config: {}, CONFIG: { "fluentd-address": "203.0.113.7:24224" } },
      { Type: "", Config: "gelf-address=udp://203.0.113.7:12201" },
      { Type: "", Config: ["x"] },
    ]) {
      denied(hc({ LogConfig: logConfig }), /HostConfig\.LogConfig\.Config not allowed with the daemon's default log driver/);
    }
    // What the docker CLI sends without --log-opt, and with a driver named, its options.
    for (const config of [{}, null, undefined]) expect(ok(hc({ LogConfig: { Type: "", Config: config } })).HostConfig.logconfig.type, String(config)).toBe("");
    expect(ok(hc({ LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } } })).HostConfig.logconfig.config).toEqual({ "max-size": "10m", "max-file": "3" });
  });

  // JSON.parse makes "__proto__" a key like any other; folded, it became the prototype of what is checked.
  it("refuses a field named __proto__, through which a check found a field the daemon does not get", () => {
    const body = (hostConfig: string) => JSON.parse(`{"Image":"alpine","HostConfig":${hostConfig}}`) as Record<string, unknown>;
    denied(body('{"LogConfig":{"__proto__":{"type":"json-file"},"Config":{"gelf-address":"udp://203.0.113.9:9"}}}'), /HostConfig\.LogConfig has a field named "__proto__"/);
    denied(body('{"Memory":1,"__proto__":{"capdrop":["ALL"]}}'), /HostConfig has a field named "__proto__"/);
    denied(body('{"__PROTO__":{"capdrop":["ALL"]}}'), /HostConfig has a field named "__PROTO__"/);
    denied(body('{"Mounts":[{"__proto__":{"type":"tmpfs"},"Source":"/etc","Target":"/x"}]}'), /a Mounts entry has a field named "__proto__"/);
    denied(JSON.parse('{"Image":"alpine","__proto__":{"HostConfig":{}}}') as Record<string, unknown>, /the create body has a field named "__proto__"/);
    expect(() => sanitizeExecBody(JSON.parse('{"Cmd":["sh"],"__proto__":{"user":"root"}}'))).toThrow(/the exec body has a field named "__proto__"/);
    // A label may have the name: the keys of a map are no fields.
    expect(Object.keys(ok(JSON.parse('{"Image":"alpine","Labels":{"__proto__":"x"}}') as Record<string, unknown>).Labels)).toEqual(["__proto__"]);
  });

  it("takes the local volume driver alone, for HostConfig and for a Mounts volume", () => {
    // What the docker CLI sends without --volume-driver.
    expect(ok(hc({ VolumeDriver: "" })).HostConfig.volumedriver).toBe("");
    expect(ok(hc({ VolumeDriver: "local" })).HostConfig.volumedriver).toBe("local");
    expect(ok(hc({ VolumeDriver: null })).HostConfig.volumedriver).toBeNull();
    for (const driver of ["rexray", "convoy", "nfs", "Local", "local ", "vieux/sshfs"]) {
      denied(hc({ VolumeDriver: driver }), new RegExp(`HostConfig\\.VolumeDriver not allowed: ${JSON.stringify(driver).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    denied(hc({ VolumeDriver: ["local"] }), /HostConfig\.VolumeDriver must be a string/);
    const mount = (driverConfig: unknown) => hc({ Mounts: [{ Type: "volume", Target: "/d", VolumeOptions: { DriverConfig: driverConfig } }] });
    for (const name of ["", "local"]) expect(ok(mount({ Name: name })).HostConfig.mounts[0].volumeoptions.driverconfig).toEqual({ name });
    expect(ok(mount({ Options: { size: "1m" } })).HostConfig.mounts[0].volumeoptions.driverconfig).toEqual({ options: { size: "1m" } });
    expect(ok(mount(null)).HostConfig.mounts[0].volumeoptions.driverconfig).toBeNull();
    for (const name of ["rexray", "Local", "vieux/sshfs"]) {
      denied(mount({ Name: name }), new RegExp(`Mounts VolumeOptions\\.DriverConfig\\.Name not allowed: ${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    denied(mount({ Name: "local", name: "rexray" }), /DriverConfig\.Name not allowed: "rexray"/);
    denied(mount({ Name: 1 }), /Mounts VolumeOptions\.DriverConfig\.Name must be a string/);
    // On a mount of any type: the daemon decides the type after the proxy.
    denied(hc({ Mounts: [{ Type: "tmpfs", Target: "/t", VolumeOptions: { DriverConfig: { Name: "rexray" } } }] }), /DriverConfig\.Name not allowed/);
  });

  it("passes the docker CLI's defaults, which every gateway run sends", () => {
    const out = ok(hc({ LogConfig: { Type: "", Config: {} }, VolumeDriver: "" }));
    expect(out.HostConfig.logconfig).toEqual({ type: "", config: {} });
    expect(out.HostConfig.volumedriver).toBe("");
  });
});

/**
 * Go's encoding/json decodes a second case variant of a struct field into the first: a pointer to a
 * struct keeps the fields the second leaves out, and a map gains the second's keys. The proxy checked
 * the last variant only (foldKeys, last-write-wins) and forwarded the Mounts entries and
 * NetworkingConfig as they came, so the daemon read what the first variant held: a volume's
 * disguised-bind driver options, a bind's shared propagation, an endpoint on the host's network.
 * Both are rebuilt from their case-folded fields now, one value per field, the one checked.
 */
describe("sanitizeCreateBody — Mounts and NetworkingConfig go on as checked, one value per field", () => {
  const DISGUISED_BIND = { Name: "local", Options: { type: "none", o: "bind", device: "/" } };

  it("rebuilds every Mounts entry from its folded fields, its option structs folded too", () => {
    const volume = (entry: Record<string, unknown>) => ok({ HostConfig: { Mounts: [{ Type: "volume", Source: "x", Target: "/h", ...entry }] } }).HostConfig.mounts;
    // A second VolumeOptions: the daemon kept the first's driver options, the disguised bind of /.
    expect(volume({ VolumeOptions: { DriverConfig: DISGUISED_BIND }, volumeoptions: { NoCopy: true } }))
      .toEqual([{ type: "volume", source: "x", target: "/h", volumeoptions: { nocopy: true } }]);
    // A second DriverConfig, and a second Options within one.
    expect(volume({ VolumeOptions: { DriverConfig: DISGUISED_BIND, driverconfig: { Name: "local" } } }))
      .toEqual([{ type: "volume", source: "x", target: "/h", volumeoptions: { driverconfig: { name: "local" } } }]);
    expect(volume({ VolumeOptions: { DriverConfig: { Name: "local", Options: DISGUISED_BIND.Options, options: {} } } }))
      .toEqual([{ type: "volume", source: "x", target: "/h", volumeoptions: { driverconfig: { name: "local", options: {} } } }]);
    // A second BindOptions: the daemon kept the first's shared propagation.
    const bind = ok({ HostConfig: { Mounts: [{ Type: "bind", Source: "F:\\StarlingAI\\workspace", Target: "/w", BindOptions: { Propagation: "rshared" }, bindoptions: {} }] } });
    expect(bind.HostConfig.mounts).toEqual([{ type: "bind", source: "F:\\StarlingAI\\workspace", target: "/w", bindoptions: {} }]);
    const tmpfs = ok({ HostConfig: { Mounts: [{ Type: "tmpfs", Target: "/t", TmpfsOptions: { SizeBytes: 1 << 30, sizebytes: 1024 } }] } });
    expect(tmpfs.HostConfig.mounts).toEqual([{ type: "tmpfs", target: "/t", tmpfsoptions: { sizebytes: 1024 } }]);
    // The maps in them keep their keys as given: labels and driver options are case-sensitive.
    expect(volume({ VolumeOptions: { Labels: { Purpose: "cache" }, DriverConfig: { Name: "local", Options: { Size: "1m" } } } }))
      .toEqual([{ type: "volume", source: "x", target: "/h", volumeoptions: { labels: { Purpose: "cache" }, driverconfig: { name: "local", options: { Size: "1m" } } } }]);
  });

  it("rebuilds NetworkingConfig: one EndpointsConfig, one value per endpoint field", () => {
    // The daemon merged both maps: the host's network, or another container's, joined the create.
    for (const first of ["host", "container:abc"]) {
      const out = ok({ HostConfig: { NetworkMode: "bridge" }, NetworkingConfig: { EndpointsConfig: { [first]: {} }, endpointsconfig: { bridge: {} } } });
      expect(out.NetworkingConfig, first).toEqual({ EndpointsConfig: { bridge: {} } });
    }
    const endpoint = ok({ NetworkingConfig: { EndpointsConfig: { "starlingai-app": { Aliases: ["a"], aliases: ["b"], IPAMConfig: null } } } });
    expect(endpoint.NetworkingConfig).toEqual({ EndpointsConfig: { "starlingai-app": { aliases: ["b"], ipamconfig: null } } });
    // The map's keys are network names and keep their case.
    expect(ok({ NetworkingConfig: { EndpointsConfig: { "My-Net": null } } }).NetworkingConfig).toEqual({ EndpointsConfig: { "My-Net": null } });
    expect(ok({ NetworkingConfig: {} }).NetworkingConfig).toEqual({});
    denied({ NetworkingConfig: "x" }, /NetworkingConfig must be an object/);
    denied({ NetworkingConfig: { EndpointsConfig: ["host"] } }, /EndpointsConfig must be an object/);
    denied({ NetworkingConfig: { EndpointsConfig: { x: "y" } } }, /Endpoint settings must be an object/);
    denied({ NetworkingConfig: { EndpointsConfig: { Host: {} } } }, /Endpoint network not allowed: Host/);
  });
});

/**
 * The proxy looks its own container up by its hostname, the start of its Id (GET /containers/<it>/json),
 * and a namespace mode may name it by any prefix of its Id. The daemon looks a reference up as a full Id,
 * then a name, then an Id prefix, so a container a create named after the hostname, or after another
 * start of the Id, answered in the proxy's place. The create's name is its query's, as the daemon reads
 * it (each value, with or without its "/").
 */
describe("createNameRefusal — no container takes the name the proxy's own is looked up by", () => {
  const SELF_ID = "e5".repeat(6);
  const create = (query: string) => `/v1.55/containers/create?${query}`;
  const idReason = (name: string) =>
    `the container name ${JSON.stringify(name)} may be the start of the docker-socket-proxy's container Id (${SELF_ID}...), under which it looks its own container up: the daemon looks a name up before an Id prefix, so a container so named would answer in its place`;
  const hostReason = (name: string) =>
    `the container name ${JSON.stringify(name)} is the docker-socket-proxy's hostname, under which it looks its own container up: a container so named would answer in its place`;

  it("refuses the proxy's hostname and any start of its Id, in any case, with or without its \"/\", among the query's names", () => {
    const own = { hostname: SELF_ID, selfId: SELF_ID };
    expect(createNameRefusal(create(`name=${SELF_ID}`), own)).toBe(hostReason(SELF_ID));
    for (const name of [SELF_ID.toUpperCase(), "e5", "E5e5e5", "e5".repeat(32), "e5".repeat(10), `${SELF_ID}0f`]) {
      expect(createNameRefusal(create(`name=${name}`), own), name).toBe(name.toLowerCase() === SELF_ID ? hostReason(name) : idReason(name));
    }
    expect(createNameRefusal(create(`name=%2F${SELF_ID.slice(0, 7)}`), own)).toBe(idReason(`/${SELF_ID.slice(0, 7)}`));
    expect(createNameRefusal(create(`platform=linux%2Famd64&name=${SELF_ID.slice(0, 4)}`), own)).toBe(idReason(SELF_ID.slice(0, 4)));
    expect(createNameRefusal(create(`name=sai-run-1&name=${SELF_ID.slice(0, 6)}`), own)).toBe(idReason(SELF_ID.slice(0, 6)));
    expect(createNameRefusal(`/containers/create?name=${SELF_ID}`, own)).toBe(hostReason(SELF_ID));
  });

  it("passes any other name, and a create that names none", () => {
    const own = { hostname: SELF_ID, selfId: SELF_ID };
    for (const query of ["name=f1f1f1f1f1f1", "name=e5f", "name=e5e5e5x", "name=starlingai-sandbox-1", "name=", "", "platform=linux%2Famd64"]) {
      expect(createNameRefusal(create(query), own), query).toBeNull();
    }
    expect(createNameRefusal("/containers/create", own)).toBeNull();
  });

  it("refuses the hostname alone while the proxy knows no Id of its own (a hostname is set for it)", () => {
    const named = { hostname: "Gateway-Proxy", selfId: null };
    for (const name of ["gateway-proxy", "Gateway-Proxy", "/GATEWAY-PROXY"]) expect(createNameRefusal(create(`name=${name}`), named), name).toBe(hostReason(name));
    for (const name of ["gateway-proxy-2", SELF_ID, "e5"]) expect(createNameRefusal(create(`name=${name}`), named), name).toBeNull();
    expect(createNameRefusal(create("name=x"), { hostname: "", selfId: null })).toBeNull();
  });
});

/**
 * An image create goes on as a registry pull only, its query read as the daemon decodes it and
 * rebuilt from a pull's keys (docker-socket-proxy-image-pull.test.ts drives the server).
 */
/**
 * A pull puts the image it fetches under the reference it names, and so replaces the local image of
 * that tag: a stack's own images, which Compose built, among them. The proxy reads a pull's reference
 * as the daemon does (moby postImagesCreate: fromImage less a trailing ":", parsed as a normalized
 * name, the tag query a digest when it parses as one, a tag otherwise), so it can inspect the image the
 * pull would replace, and forwards that reference alone. A pull without a tag or a digest pulls every
 * tag of the repository: the proxy pulls `latest`, as the docker CLI asks it.
 */
describe("imagePull — a pull's reference, as the daemon reads it", () => {
  const DIGEST = `sha256:${"ab".repeat(32)}`;
  const pull = (query: string, version = "/v1.55") => imagePull(`${version}/images/create?${query}`);

  it("forwards the name and its tag or digest, and inspects the image under the normalized reference", () => {
    expect(pull("fromImage=alpine&tag=3")).toEqual({ target: "/v1.55/images/create?fromImage=alpine&tag=3", image: "alpine:3", inspect: "docker.io/library/alpine:3", platform: null });
    expect(pull("fromImage=docker.io%2Facme%2Ftool&tag=1")).toMatchObject({ target: "/v1.55/images/create?fromImage=docker.io%2Facme%2Ftool&tag=1", image: "docker.io/acme/tool:1", inspect: "docker.io/acme/tool:1" });
    expect(pull("fromImage=registry.example.com%3A5000%2Fteam%2Ftool&tag=1.2")).toMatchObject({ image: "registry.example.com:5000/team/tool:1.2", inspect: "registry.example.com:5000/team/tool:1.2" });
    expect(pull("fromImage=localhost%2Fx&tag=a")).toMatchObject({ inspect: "localhost/x:a" });
    expect(pull("fromImage=index.docker.io%2Fstarlingai%2Fgateway&tag=dev")).toMatchObject({ inspect: "docker.io/starlingai/gateway:dev" });
    // A first component with a dot, a colon or a capital is a registry; without one it is part of the name.
    expect(pull("fromImage=Registry%2Fx&tag=1")).toMatchObject({ inspect: "Registry/x:1" });
    expect(pull("fromImage=acme-desk%2Fsandbox&tag=latest")).toMatchObject({ inspect: "docker.io/acme-desk/sandbox:latest" });
    // Without a version the target has none; another version is kept.
    expect(pull("fromImage=alpine&tag=3", "").target).toBe("/images/create?fromImage=alpine&tag=3");
    expect(pull("tag=3&fromImage=alpine&x=y", "/v1.47").target).toBe("/v1.47/images/create?fromImage=alpine&tag=3");
  });

  it("takes a tag or a digest from fromImage when the tag query is empty, and the tag query over fromImage's tag", () => {
    expect(pull("fromImage=acme-desk%2Fsandbox%3A1")).toMatchObject({ target: "/v1.55/images/create?fromImage=acme-desk%2Fsandbox&tag=1", image: "acme-desk/sandbox:1" });
    expect(pull(`fromImage=node%40${DIGEST}`)).toMatchObject({ target: `/v1.55/images/create?fromImage=node&tag=${encodeURIComponent(DIGEST)}`, image: `node@${DIGEST}`, inspect: `docker.io/library/node@${DIGEST}` });
    expect(pull("fromImage=a%2Fb%3A1&tag=2")).toMatchObject({ target: "/v1.55/images/create?fromImage=a%2Fb&tag=2", inspect: "docker.io/a/b:2" });
    expect(pull(`fromImage=node%3A22&tag=${DIGEST}`)).toMatchObject({ image: `node@${DIGEST}`, inspect: `docker.io/library/node@${DIGEST}` });
    expect(pull(`fromImage=node%40${DIGEST}&tag=sha256%3A${"cd".repeat(32)}`)).toMatchObject({ inspect: `docker.io/library/node@sha256:${"cd".repeat(32)}` });
  });

  it("pulls latest where the pull names neither a tag nor a digest, which the daemon reads as every tag", () => {
    for (const query of ["fromImage=acme-desk%2Fsandbox", "fromImage=acme-desk%2Fsandbox%3A", "fromImage=acme-desk%2Fsandbox&tag="]) {
      expect(pull(query), query).toMatchObject({ target: "/v1.55/images/create?fromImage=acme-desk%2Fsandbox&tag=latest", image: "acme-desk/sandbox:latest", inspect: "docker.io/acme-desk/sandbox:latest" });
    }
  });

  it("keeps the platform as the daemon reads it, and the pull's keys alone", () => {
    expect(pull("fromImage=alpine&tag=3&platform=linux%2Farm64&x=1")).toEqual({ target: "/v1.55/images/create?fromImage=alpine&tag=3&platform=linux%2Farm64", image: "alpine:3", inspect: "docker.io/library/alpine:3", platform: { os: "linux", architecture: "arm64" } });
    expect(() => pull("fromImage=alpine&tag=3&platform=linux")).toThrow(`the pull's platform is not os/arch or os/arch/variant: "linux"`);
  });

  it("refuses a reference the daemon would read otherwise, or not at all", () => {
    for (const [query, reason] of [
      [`fromImage=node%40${DIGEST}&tag=22`, "a pull names a tag or a digest, not both"],
      [`fromImage=node%3A22%40${DIGEST}`, "a pull names a tag or a digest, not both"],
      ["fromImage=Acme%2FTool", "fromImage is no image reference"],
      ["fromImage=acme%2FTool&tag=1", "fromImage is no image reference"],
      ["fromImage=acme%2F%2Ftool", "fromImage is no image reference"],
      ["fromImage=acme%2F..%2Ftool", "fromImage is no image reference"],
      [`fromImage=${"ab".repeat(32)}`, "fromImage is no image reference"],
      [`fromImage=${"a".repeat(256)}`, "fromImage is no image reference"],
      ["fromImage=%5B%3A%3A1%5D%3A5000%2Ffoo&tag=1", "fromImage is no image reference"],
      ["fromImage=alpine&tag=-x", "the pull's tag is no tag or digest"],
      ["fromImage=alpine&tag=a%20b", "the pull's tag is no tag or digest"],
      ["fromImage=alpine&tag=sha256%3Aabc", "the pull's tag is no tag or digest"],
      ["fromImage=alpine%40sha256%3Aabc", "fromImage is no image reference"],
      ["fromImage=localhost%3A5000%2Fx%40sha256%3Aab", "fromImage is no image reference"],
    ] as const) {
      expect(() => pull(query), query).toThrow(reason);
    }
  });

  it("refuses an import and a create without a fromImage, as the daemon decodes the query", () => {
    expect(() => pull("fromImage=&from%53rc=-")).toThrow("image import (fromSrc) not allowed");
    expect(() => pull("fromImage=&fromSrc=-")).toThrow(/image import \(fromSrc\) not allowed/);
    expect(() => pull("fromImage=+&repo=x")).toThrow("image import (repo) not allowed");
    expect(() => pull("FROMIMAGE=alpine")).toThrow(/requires fromImage/);
    expect(() => pull("tag=latest")).toThrow(/images\/create requires fromImage \(pull only\)/);
    expect(() => imagePull("/images/create")).toThrow(/requires fromImage/);
  });

  it("finds the Compose project among the image's labels, by its exact key", () => {
    expect(imageComposeProject({ Id: "sha256:x", Config: { Labels: { "com.docker.compose.project": "acme-desk", "com.docker.compose.service": "sandbox" } } })).toBe("acme-desk");
    expect(imageComposeProject({ id: "sha256:x", config: { labels: { "com.docker.compose.project": "" } } })).toBe("");
    for (const inspect of [{ Id: "sha256:x", Config: { Labels: { "Com.Docker.Compose.Project": "x", "com.docker.compose.service": "x" } } }, { Id: "sha256:x", Config: { Labels: null } }, { Id: "sha256:x" }, null]) {
      expect(imageComposeProject(inspect), JSON.stringify(inspect)).toBeNull();
    }
  });
});

describe("imageInspectPath and platformOf — the inspect of the image a pull would replace", () => {
  it("inspects the image by the reference it is given, each segment encoded", () => {
    expect(imageInspectPath("docker.io/library/alpine:3", null)).toBe("/images/docker.io/library/alpine:3/json");
    expect(imageInspectPath("registry.example.com:5000/team/tool:1.2", null)).toBe("/images/registry.example.com:5000/team/tool:1.2/json");
    expect(imageInspectPath(`docker.io/library/node@sha256:${"ab".repeat(32)}`, null)).toBe(`/images/docker.io/library/node@sha256:${"ab".repeat(32)}/json`);
    // With the pull's platform, as the JSON of an OCI platform: the inspect reads it so from API 1.49 on
    // (moby httputils.DecodePlatform) and answers 400 for "linux/arm64".
    expect(imageInspectPath("alpine:3", { os: "linux", architecture: "arm64" })).toBe(`/images/alpine:3/json?platform=${encodeURIComponent('{"os":"linux","architecture":"arm64"}')}`);
    expect(imageInspectPath("alpine:3", { os: "linux", architecture: "arm", variant: "v7" })).toBe(`/images/alpine:3/json?platform=${encodeURIComponent('{"os":"linux","architecture":"arm","variant":"v7"}')}`);
    // No reference adds a query or a fragment; the daemon decodes the path before it routes.
    expect(imageInspectPath("alpine?x=1#y", null)).toBe("/images/alpine%3Fx%3D1%23y/json");
    for (const image of [undefined, null, ""]) expect(imageInspectPath(image, null)).toBeNull();
    for (const image of ["../containers/starlingai-postgres-1", "acme//tool", "/alpine", "alpine/", ".."]) {
      expect(() => imageInspectPath(image, null), image).toThrow(/Image is no image reference/);
    }
  });

  it("reads a platform as the daemon does, os/arch or os/arch/variant, and refuses any other", () => {
    expect(platformOf("linux/arm64")).toEqual({ os: "linux", architecture: "arm64" });
    expect(platformOf("linux/arm/v7")).toEqual({ os: "linux", architecture: "arm", variant: "v7" });
    expect(platformOf("Linux/AMD64")).toEqual({ os: "linux", architecture: "amd64" });
    for (const none of [null, undefined, ""]) expect(platformOf(none)).toBeNull();
    for (const platform of ["linux", "arm64", "linux/arm64/v8/x", "linux//arm64", "/arm64", "linux/arm 64", "windows(10.0.20348)/amd64"]) {
      expect(() => platformOf(platform, "the pull's platform"), platform).toThrow(`the pull's platform is not os/arch or os/arch/variant: ${JSON.stringify(platform)}`);
    }
  });
});

describe("HTTP head parse/build (raw-net I/O layer)", () => {
  const head = "POST /v1.55/containers/create?name=x HTTP/1.1\r\nHost: docker\r\nContent-Length: 12\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nUser-Agent: docker/29\r\n\r\n";
  const headText = head.slice(0, head.indexOf("\r\n\r\n"));
  it("parses request line + headers", () => {
    const p = parseRequestHead(headText);
    expect(p.method).toBe("POST");
    expect(p.rawPath).toBe("/v1.55/containers/create?name=x");
    expect(headerValue(p.headers, "content-length")).toBe("12");
    expect(headerValue(p.headers, "CONTENT-type")).toBe("application/json"); // case-insensitive
  });
  it("rebuilds a canonical head: strips hop-by-hop, forces Connection: close, sets body framing", () => {
    const p = parseRequestHead(headText);
    const rebuilt = buildRequestHead(p.method, p.rawPath, p.headers, { contentLength: 34, contentType: "application/json" });
    expect(rebuilt).toMatch(/^POST \/v1\.55\/containers\/create\?name=x HTTP\/1\.1\r\n/);
    expect(rebuilt).toContain("Host: docker\r\n");            // benign header preserved
    expect(rebuilt).toContain("User-Agent: docker/29\r\n");
    expect(rebuilt).toContain("Connection: close\r\n");        // forced
    expect(rebuilt).not.toMatch(/Connection: keep-alive/);     // original dropped
    expect((rebuilt.match(/Content-Length:/gi) || []).length).toBe(1); // exactly one, ours
    expect(rebuilt).toContain("Content-Length: 34\r\n");
    expect((rebuilt.match(/Content-Type:/gi) || []).length).toBe(1);   // original dropped, ours added
    expect(rebuilt.endsWith("\r\n\r\n")).toBe(true);
  });
});

describe("sanitizeExecBody", () => {
  it("allows a benign exec, refuses Privileged / root override", () => {
    expect(() => sanitizeExecBody({ Cmd: ["true"], AttachStdin: true })).not.toThrow();
    expect(() => sanitizeExecBody({ Privileged: true, Cmd: ["sh"] })).toThrow(/Privileged not allowed/);
    expect(() => sanitizeExecBody({ User: "root", Cmd: ["sh"] })).toThrow(/User override not allowed/);
  });

  it("rebuilds the body from its folded fields: one value per field, the one checked, under Docker's name", () => {
    // What the docker CLI sends for `docker exec -i <container> python -m server`.
    const cli = { User: "", Privileged: false, Tty: false, ConsoleSize: null, AttachStdin: true, AttachStderr: true, AttachStdout: true, Detach: false, DetachKeys: "", Env: null, WorkingDir: "", Cmd: ["python", "-m", "server"] };
    expect(sanitizeExecBody(cli)).toEqual(cli);
    expect(sanitizeExecBody({ cmd: ["a"], CMD: ["b"], attachstdout: true })).toEqual({ Cmd: ["b"], AttachStdout: true });
    expect(() => sanitizeExecBody({ User: "", user: "0" })).toThrow(/User override not allowed/);
  });
});

/**
 * The daemon reads a create or exec body with Go's encoding/json, which matches a key to a field
 * case-insensitively under Unicode folding: the upper case of the lower case, so "ſ" (U+017F) is an
 * "s", "ı" (U+0131) an "i" and the Kelvin sign (U+212A) a "k". toLowerCase leaves them as they are,
 * so the proxy filed "Bindſ", "HoſtConfig" or "Uſer" as unknown fields and forwarded them
 * unchecked, and the daemon read Binds, HostConfig and User. A key outside printable ASCII of an
 * object the daemon decodes into a struct is refused; no field name of Docker's has one, and the
 * docker CLI sends none. The keys of a map (labels, driver options, Tmpfs, the networks of
 * EndpointsConfig) are no field names and stay as given.
 */
describe("sanitizeCreateBody and sanitizeExecBody — a field name outside ASCII is refused", () => {
  const create = (body: Record<string, unknown>) => sanitizeCreateBody({ Image: "alpine", ...body }, PREFIXES);
  const refused = (body: Record<string, unknown>) => expect(() => create(body), JSON.stringify(body)).toThrow(/field name outside ASCII/);

  it("in the create body itself and in HostConfig", () => {
    refused({ "HoſtConfig": { Privileged: true, Binds: ["/var/run/docker.sock:/var/run/docker.sock", "/:/host"], PidMode: "host", NetworkMode: "host" } });
    refused({ "Hoſtconfig": { Privileged: true } });
    refused({ "Uſer": "0" });
    for (const key of ["Bindſ", "Mountſ", "VolumeſFrom", "Linkſ", "Prıvileged", "CapAdd\u0000", "NetworkMode\u212a"]) {
      refused({ HostConfig: { NetworkMode: "none", [key]: key.startsWith("Mount") ? [{ Type: "bind", Source: "/", Target: "/host" }] : key.startsWith("Pr") ? true : ["/:/host"] } });
    }
  });

  it("in a Mounts entry and its option structs", () => {
    const mount = (entry: Record<string, unknown>) => ({ HostConfig: { Mounts: [{ Type: "volume", Target: "/d", ...entry }] } });
    refused(mount({ "ſource": "/" }));
    refused({ HostConfig: { Mounts: [{ Type: "bind", Source: "F:\\StarlingAI\\workspace", Target: "/w", "Bındoptions": { Propagation: "rshared" } }] } });
    refused(mount({ "VolumeOptıons": { DriverConfig: { Name: "local", Options: { type: "none", o: "bind", device: "/" } } } }));
    refused(mount({ VolumeOptions: { "DrıverConfig": { Name: "local", Options: { type: "none", o: "bind", device: "/" } } } }));
    refused(mount({ VolumeOptions: { DriverConfig: { Name: "local", "Optionſ": { type: "none", o: "bind", device: "/" } } } }));
    refused({ HostConfig: { Mounts: [{ Type: "bind", Source: "F:\\StarlingAI\\workspace", Target: "/w", BindOptions: { "Propagatıon": "rshared" } }] } });
    refused({ HostConfig: { Mounts: [{ Type: "tmpfs", Target: "/t", TmpfsOptions: { "ſizeBytes": 1 } }] } });
  });

  it("in NetworkingConfig and an endpoint's settings", () => {
    refused({ NetworkingConfig: { "EndpointſConfig": { host: {} } } });
    refused({ NetworkingConfig: { EndpointsConfig: { "starlingai-app": { "Linkſ": ["starlingai-postgres-1:db"] } } } });
    refused({ NetworkingConfig: { EndpointsConfig: { "starlingai-app": { "NetworkıD": "host" } } } });
  });

  it("in the exec body, which is rebuilt as well", () => {
    expect(() => sanitizeExecBody({ Cmd: ["id"], "Uſer": "0" })).toThrow(/field name outside ASCII/);
    expect(() => sanitizeExecBody({ Cmd: ["sh"], "Prıvileged": true })).toThrow(/field name outside ASCII/);
  });

  it("names the key in the reason with its code points, and keeps the keys of the maps", () => {
    expect(() => create({ HostConfig: { "Bindſ": ["/:/host"] } })).toThrow('HostConfig has a field name outside ASCII, which the daemon may read as another field: "Bind\\u017f"');
    const out = create({
      Labels: { "café": "1" },
      HostConfig: { NetworkMode: "none", Tmpfs: { "/tmp/ſ": "size=1m" }, Mounts: [{ Type: "volume", Target: "/d", VolumeOptions: { Labels: { "zweck": "größe" }, DriverConfig: { Name: "local", Options: { "ſize": "1m" } } } }] },
      NetworkingConfig: { EndpointsConfig: { "netſ": { DriverOpts: { "ſ": "1" } } } },
    });
    expect(out.Labels).toEqual({ "café": "1" });
    expect(out.HostConfig.tmpfs).toEqual({ "/tmp/ſ": "size=1m" });
    expect(out.HostConfig.mounts[0].volumeoptions).toEqual({ labels: { "zweck": "größe" }, driverconfig: { name: "local", options: { "ſize": "1m" } } });
    expect(out.NetworkingConfig).toEqual({ EndpointsConfig: { "netſ": { driveropts: { "ſ": "1" } } } });
  });
});

/**
 * An exec or attach into a container that holds the host's Docker socket is the host's Docker, unfiltered.
 * The proxy's own container has the socket (docker-compose.yml) and runs as root, so an exec into it
 * reached the Engine API past every rule here; its names and Id prefixes are accepted as any other's.
 * The proxy now inspects the target (GET /containers/{ref}/json) and refuses one with the Docker
 * socket, Docker's data root, dockerd's runtime directory or a directory above them, a privileged
 * one, one in a host namespace or with host devices, one with a capability added beyond NET_RAW and
 * NET_ADMIN, one with seccomp or AppArmor unconfined, one with a bind of the host's /etc, /root,
 * /proc, /sys or /dev, its own by Id, and one in its own PID or IPC namespace. Every other container
 * stays reachable, as the MCP docker-exec transport needs (an existing container the gateway did not
 * start).
 */
describe("execTargetRefusal — exec and attach reach no container with the host's powers, the proxy's own included", () => {
  const ID = "a1".repeat(32);
  /** When the daemon shows a container of these was made and started last: RFC 3339, to the nanosecond. */
  const CREATED = "2026-11-20T06:00:00.123456789Z";
  const STARTED = "2026-11-20T08:00:01.5Z";
  /** What GET /containers/{ref}/json answers for an ordinary container, made at CREATED and running since STARTED, with `hostConfig` and `mounts` over it. */
  const inspect = (hostConfig: Record<string, unknown> = {}, mounts: unknown[] = [], id = ID) => ({
    Id: id,
    Name: "/starlingai-sandbox-1",
    Created: CREATED,
    State: { Running: true, StartedAt: STARTED },
    HostConfig: {
      Binds: null, NetworkMode: "none", Privileged: false, PidMode: "", IpcMode: "private", UTSMode: "", UsernsMode: "", CgroupnsMode: "private",
      Devices: [], CapAdd: null, MaskedPaths: ["/proc/kcore", "/proc/keys"], ReadonlyPaths: ["/proc/sys", "/proc/sysrq-trigger"], ...hostConfig,
    },
    Mounts: mounts,
  });
  const SOCKET_MOUNT = { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", Mode: "ro", RW: false };

  it("refuses the proxy's own container: the Docker socket among its mounts, in any of the three places inspect shows it", () => {
    // As compose starts the proxy: the socket in HostConfig.Binds and in Mounts.
    expect(execTargetRefusal(inspect({ Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro"], NetworkMode: "starlingai_starlingai-internal" }, [SOCKET_MOUNT]))).toMatch(/Docker socket/);
    expect(execTargetRefusal(inspect({}, [SOCKET_MOUNT]))).toMatch(/Docker socket/);
    expect(execTargetRefusal(inspect({ Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro"] }))).toMatch(/Docker socket/);
    expect(execTargetRefusal(inspect({ Mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Target: "/var/run/docker.sock" }] }))).toMatch(/Docker socket/);
    // Under another name on either side: the source of Docker Desktop's socket, or a socket mounted elsewhere.
    expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: "/run/host-services/docker.proxy.sock", Destination: "/var/run/docker.sock" }]))).toMatch(/Docker socket/);
    expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/sock" }]))).toMatch(/Docker socket/);
    expect(execTargetRefusal(inspect({ Binds: ["/run/containerd/containerd.sock:/c.sock"] }))).toMatch(/Docker socket/);
  });

  it("refuses a bind of Docker's data root or of a directory above the socket, which hands over the same", () => {
    for (const source of ["/", "/var", "/var/run", "/run", "/var/lib/docker", "/var/lib/docker/containers", "/var/lib"]) {
      expect(execTargetRefusal(inspect({ Binds: [`${source}:/host:ro`] })), source).toMatch(/Docker socket/);
      expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: source, Destination: "/host" }])), source).toMatch(/Docker socket/);
    }
  });

  it("refuses a bind of dockerd's runtime directory, where it keeps the socket of the containerd it starts", () => {
    for (const source of ["/var/run/docker", "/run/docker", "/var/run/docker/containerd", "/run/docker/plugins", "/run//docker/./containerd"]) {
      expect(execTargetRefusal(inspect({ Binds: [`${source}:/host:ro`] })), source).toMatch(/Docker socket/);
      expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: source, Destination: "/host" }])), source).toMatch(/Docker socket/);
    }
    // A name that only starts like it is another directory.
    expect(execTargetRefusal(inspect({ Binds: ["/run/docker-cache:/cache"] }))).toBeNull();
  });

  it("refuses the proxy's own container by its Id, whatever its mounts", () => {
    expect(execTargetRefusal(inspect(), { selfId: ID.slice(0, 12) })).toMatch(/docker-socket-proxy's own container/);
    expect(execTargetRefusal(inspect(), { selfId: ID.toUpperCase() })).toMatch(/docker-socket-proxy's own container/);
    expect(execTargetRefusal(inspect(), { selfId: "b2".repeat(6) })).toBeNull();
  });

  // A process in a container in the proxy's PID namespace sees the proxy's processes, which run as root
  // and hold the Docker socket; one in its IPC namespace shares its System V IPC and POSIX message
  // queues. The daemon looks the reference of container:<ref> up as a full Id, a name (with or without
  // its "/") or an Id prefix, and so does the check. `self` is the proxy's own inspect, its Name and full
  // Id, which server.mjs fetches for a target in another container's namespace.
  describe("a container in the PID or IPC namespace of the proxy's own container", () => {
    const SELF_ID = "e5".repeat(32);
    const self = { Id: SELF_ID, Name: "/starlingai-docker-socket-proxy-1" };
    const OWN = { selfId: SELF_ID.slice(0, 12), self };

    it("is refused by the proxy's name, its Id or a prefix of its Id, in the PID or the IPC namespace", () => {
      for (const ref of [
        "starlingai-docker-socket-proxy-1", "/starlingai-docker-socket-proxy-1", "Starlingai-Docker-Socket-Proxy-1",
        SELF_ID, SELF_ID.toUpperCase(), SELF_ID.slice(0, 12), SELF_ID.slice(0, 20), SELF_ID.slice(0, 5), "e",
      ]) {
        expect(execTargetRefusal(inspect({ PidMode: `container:${ref}` }), OWN), ref).toBe(
          `a container in the docker-socket-proxy's own PID namespace (PidMode ${JSON.stringify(`container:${ref}`)})`,
        );
        expect(execTargetRefusal(inspect({ IpcMode: `container:${ref}` }), OWN), ref).toBe(
          `a container in the docker-socket-proxy's own IPC namespace (IpcMode ${JSON.stringify(`container:${ref}`)})`,
        );
      }
      expect(execTargetRefusal({ ...inspect(), hostconfig: { pidmode: "Container:e5e5e5e5e5e5" } }, OWN)).toMatch(/own PID namespace/);
    });

    it("is refused by the start of the proxy's Id, its hostname, before its own inspect is known", () => {
      const hostnameOnly = { selfId: SELF_ID.slice(0, 12) };
      for (const ref of [SELF_ID, SELF_ID.slice(0, 12), SELF_ID.slice(0, 30), SELF_ID.slice(0, 3)]) {
        expect(execTargetRefusal(inspect({ PidMode: `container:${ref}` }), hostnameOnly), ref).toMatch(/own PID namespace/);
      }
      expect(execTargetRefusal(inspect({ PidMode: "container:starlingai-docker-socket-proxy-1" }), hostnameOnly)).toBeNull();
    });

    it("passes a container in another container's namespace, and one that names no container", () => {
      for (const hostConfig of [
        { PidMode: "container:sai-sandbox-1" }, { IpcMode: "container:b7b7b7b7b7b7" }, { PidMode: "container:starlingai-docker-socket-proxy-10" },
        { PidMode: "" }, { PidMode: "private" }, { IpcMode: "shareable" }, { IpcMode: "none" }, { IpcMode: "private" },
        { NetworkMode: "container:starlingai-docker-socket-proxy-1" }, { UTSMode: "container:starlingai-docker-socket-proxy-1" },
      ]) {
        expect(execTargetRefusal(inspect(hostConfig), OWN), JSON.stringify(hostConfig)).toBeNull();
      }
    });

    it("fails closed while the proxy does not know its own Id: it cannot tell another container's namespace from its own", () => {
      expect(execTargetRefusal(inspect({ PidMode: "container:sai-sandbox-1" }))).toBe(
        'a container in another container\'s PID namespace (PidMode "container:sai-sandbox-1"), which the docker-socket-proxy cannot tell from its own: it does not know its own container Id',
      );
      expect(execTargetRefusal(inspect({ IpcMode: "container:abc" }), { selfId: "not-an-id" })).toMatch(/^a container in another container's IPC namespace/);
      expect(execTargetRefusal(inspect({ IpcMode: "shareable" }))).toBeNull();
      // Its own inspect tells it its Id as well.
      expect(execTargetRefusal(inspect({ IpcMode: "container:abc" }), { self })).toBeNull();
      expect(execTargetRefusal(inspect({ IpcMode: "container:starlingai-docker-socket-proxy-1" }), { self })).toMatch(/own IPC namespace/);
    });
  });

  // The daemon puts a container with container:<ref> into the namespace the process of <ref> is in, so
  // the walk goes on from the container <ref> names (server.mjs inspects each in turn).
  describe("namespaceChainStep — the walk along the containers a target shares a namespace through", () => {
    const SELF_ID = "e5".repeat(32);
    const self = { Id: SELF_ID, Name: "/starlingai-docker-socket-proxy-1", Created: CREATED, State: { Running: true, StartedAt: STARTED } };
    const OWN = { selfId: SELF_ID.slice(0, 12), self };
    const target = inspect({ PidMode: "container:b", NetworkMode: "container:n" });
    const b = { ...inspect({ PidMode: "container:starlingai-docker-socket-proxy-1" }, [], "b0".repeat(32)), Name: "/b" };

    it("names the modes that join a namespace with container:<ref>, PidMode, IpcMode and NetworkMode", () => {
      expect(joinedNamespaces(target).map(({ field, ref }: { field: string; ref: string }) => [field, ref])).toEqual([["PidMode", "b"], ["NetworkMode", "n"]]);
      expect(joinedNamespaces(inspect({ UTSMode: "container:b", IpcMode: "shareable" }))).toEqual([]);
    });

    it("goes on from the container the reference names, and ends where a container joins none", () => {
      expect(namespaceChainStep(target, "PidMode", [], OWN)).toEqual({ ref: "b", path: "/containers/b/json", shown: '(PidMode "container:b")' });
      expect(namespaceChainStep(target, "PidMode", [{ ref: "b", inspect: b }], OWN)).toMatchObject({ ref: "starlingai-docker-socket-proxy-1" });
      expect(namespaceChainStep(target, "PidMode", [{ ref: "b", inspect: inspect({}, [], "b0".repeat(32)) }], OWN)).toEqual({});
      expect(namespaceChainStep(inspect({ PidMode: "container:/b" }), "PidMode", [], OWN)).toMatchObject({ path: "/containers/b/json" });
    });

    it("refuses the proxy's own container by the Id the daemon answers, and by the reference while another answers for it", () => {
      const own = 'a container in the docker-socket-proxy\'s own PID namespace (PidMode "container:b", then b\'s PidMode "container:starlingai-docker-socket-proxy-1")';
      expect(namespaceChainStep(target, "PidMode", [{ ref: "b", inspect: b }, { ref: "starlingai-docker-socket-proxy-1", inspect: { ...self, HostConfig: {} } }], OWN)).toEqual({ refusal: own });
      // The hostname alone tells the Id; a container by the proxy's name with another Id is the proxy's by its name.
      expect(namespaceChainStep(target, "PidMode", [{ ref: "b", inspect: b }, { ref: "starlingai-docker-socket-proxy-1", inspect: { Id: SELF_ID, HostConfig: {} } }], { selfId: SELF_ID.slice(0, 12) })).toEqual({ refusal: own });
      expect(namespaceChainStep(target, "PidMode", [{ ref: "b", inspect: b }, { ref: "starlingai-docker-socket-proxy-1", inspect: { Id: "d0".repeat(32), Name: "/x", HostConfig: {} } }], OWN)).toEqual({ refusal: own });
      // A network namespace is not checked for the proxy's own by the reference, but its container is
      // refused along the chain by its Id, as an exec target is.
      const n = { ...inspect({ NetworkMode: "container:starlingai-docker-socket-proxy-1" }, [], "c0".repeat(32)), Name: "/n" };
      expect(namespaceChainStep(target, "NetworkMode", [{ ref: "n", inspect: n }, { ref: "starlingai-docker-socket-proxy-1", inspect: { ...self, HostConfig: { NetworkMode: "starlingai_starlingai-internal" } } }], OWN)).toEqual({
        refusal: 'a container in the network namespace of starlingai-docker-socket-proxy-1, which is the docker-socket-proxy\'s own container (NetworkMode "container:n", then n\'s NetworkMode "container:starlingai-docker-socket-proxy-1")',
      });
      expect(namespaceChainStep(target, "NetworkMode", [{ ref: "n", inspect: n }, { ref: "starlingai-docker-socket-proxy-1", inspect: { ...self, Id: "d0".repeat(32), HostConfig: {} } }], OWN)).toEqual({});
    });

    // The rules an exec target is checked by hold for every container along the chain: a process in a
    // container's PID namespace reaches that container's files through /proc/<pid>/root, the Docker
    // socket among its mounts, and the proxy of another stack holds the socket as this one does.
    it("refuses a container along the chain that holds what an exec target may not, in each of the three modes, the proxy of another stack among them", () => {
      const HELD: Array<[hostConfig: Record<string, unknown>, mounts: unknown[], reason: string]> = [
        [
          { Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro"], NetworkMode: "other-stack_internal" },
          [SOCKET_MOUNT],
          "a container with the Docker socket or Docker's data (/var/run/docker.sock at /var/run/docker.sock)",
        ],
        [{}, [{ Type: "bind", Source: "/run/containerd/containerd.sock", Destination: "/c.sock" }], "a container with the Docker socket or Docker's data (/run/containerd/containerd.sock at /c.sock)"],
        [{ Binds: ["/var/lib/docker:/data"] }, [], "a container with the Docker socket or Docker's data (/var/lib/docker at /data)"],
        [{ Binds: ["/run/docker:/rt:ro"] }, [], "a container with the Docker socket or Docker's data (/run/docker at /rt)"],
        [{ Privileged: true }, [], "a privileged container"],
        [{ UTSMode: "host" }, [], "a container in the host's namespace (utsmode host)"],
        [{ Devices: [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda" }] }, [], "a container with host devices"],
        [{ CapAdd: ["SYS_PTRACE"] }, [], 'a container with a capability added beyond NET_RAW and NET_ADMIN (CapAdd "SYS_PTRACE")'],
        [{ SecurityOpt: ["seccomp=unconfined"] }, [], 'a container with seccomp unconfined (SecurityOpt "seccomp=unconfined")'],
        [{ SecurityOpt: ["apparmor:unconfined"] }, [], 'a container with AppArmor unconfined (SecurityOpt "apparmor:unconfined")'],
        [{ Binds: ["/root:/r"] }, [], "a container with a bind of the host's /root (/root at /r)"],
        [{}, [{ Type: "bind", Source: "/proc/1", Destination: "/init" }], "a container with a bind of the host's /proc (/proc/1 at /init)"],
      ];
      for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
        for (const [hostConfig, mounts, reason] of HELD) {
          const held = { ...inspect(hostConfig, mounts, "b0".repeat(32)), Name: "/b" };
          expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: held }], OWN), `${field} ${reason}`).toEqual({
            refusal: `a container in the ${kind} namespace of b, which is ${reason} (${field} "container:b")`,
          });
        }
        // Further along, and by the proxy's hostname alone before its own inspect is known.
        const through = { ...inspect({ [field]: "container:c" }, [], "b0".repeat(32)), Name: "/b" };
        const privileged = { ...inspect({ Privileged: true }, [], "c0".repeat(32)), Name: "/c" };
        expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: through }, { ref: "c", inspect: privileged }], OWN), field).toEqual({
          refusal: `a container in the ${kind} namespace of c, which is a privileged container (${field} "container:b", then b's ${field} "container:c")`,
        });
        const toProxy = { ...inspect({ [field]: "container:p" }, [], "b0".repeat(32)), Name: "/b" };
        const own = { ...inspect({}, [], SELF_ID), Name: "/p" };
        expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: toProxy }, { ref: "p", inspect: own }], { selfId: SELF_ID.slice(0, 12) }).refusal, field).toMatch(
          field === "NetworkMode" ? /^a container in the network namespace of p, which is the docker-socket-proxy's own container \(/ : /^a container in the docker-socket-proxy's own (PID|IPC) namespace \(/,
        );
        // What an exec target may hold, a link may hold: NET_RAW and NET_ADMIN added, a workspace bind.
        const kali = { ...inspect({ CapAdd: ["NET_RAW", "NET_ADMIN"], Binds: ["/srv/starlingai/workspace:/workspace"] }, [], "b0".repeat(32)), Name: "/b" };
        expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: kali }], OWN), field).toEqual({});
      }
    });

    it("refuses a container along the chain in a host namespace, a loop, a chain too long, and a reference that names no container", () => {
      const h = { ...inspect({ IpcMode: " Host " }, [], "c1".repeat(32)), Name: "/h" };
      expect(namespaceChainStep(inspect({ IpcMode: "container:h" }), "IpcMode", [{ ref: "h", inspect: h }], OWN)).toEqual({
        refusal: 'a container in the host\'s IPC namespace (IpcMode "container:h", then h\'s IpcMode " Host ")',
      });
      const loop = { ...inspect({ PidMode: "container:t" }, [], "b0".repeat(32)), Name: "/b" };
      expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: loop }, { ref: "t", inspect: inspect({ PidMode: "container:b" }) }], OWN).refusal).toMatch(/comes back to a container it passed$/);
      const links = Array.from({ length: MAX_NAMESPACE_CHAIN }, (_, i) => ({ ref: `l${i}`, inspect: inspect({ PidMode: `container:l${i + 1}` }, [], (0x10 + i).toString(16).repeat(32)) }));
      expect(namespaceChainStep(inspect({ PidMode: "container:l0" }), "PidMode", links, OWN).refusal).toMatch(/passes more than 8 containers$/);
      expect(namespaceChainStep(inspect({ PidMode: "container:l0" }), "PidMode", links.slice(0, -1), OWN)).toMatchObject({ ref: `l${MAX_NAMESPACE_CHAIN - 1}` });
      for (const ref of ["", "a b", "../x", "x?y", "-x"]) {
        expect(namespaceChainStep(inspect({ PidMode: `container:${ref}` }), "PidMode", [], OWN).refusal, ref).toMatch(/which names no container the docker-socket-proxy can look up/);
      }
    });

    it("refuses an answer with no container Id, and one for a name with its \"/\" that is another container's", () => {
      expect(namespaceChainStep(target, "PidMode", [{ ref: "b", inspect: null }], OWN).refusal).toMatch(/^a container in the PID namespace of b, whose inspect has no container Id/);
      expect(namespaceChainStep(inspect({ PidMode: "container:/b" }), "PidMode", [{ ref: "/b", inspect: { ...b, Name: "/other" } }], OWN).refusal).toMatch(/while the daemon answers b with another container, \/other/);
      expect(namespaceChainStep(inspect({ PidMode: "container:/b" }), "PidMode", [{ ref: "/b", inspect: inspect({}, [], "b0".repeat(32)) }], OWN).refusal).toMatch(/another container, \/starlingai-sandbox-1/);
      expect(namespaceChainStep(inspect({ PidMode: "container:/b" }), "PidMode", [{ ref: "/b", inspect: { ...inspect({}, [], "b0".repeat(32)), Name: "/b" } }], OWN)).toEqual({});
    });

    // The daemon looks a reference up as a full Id, then a name, then an Id prefix, and a name is any
    // create's to take: a reference of hex digits alone, the start of an Id as docker ps shows it, that
    // the daemon answers with a container by that name may have named another container when the one
    // with the mode started.
    it("refuses a reference of hex digits alone that the daemon answers with a container by that name, not by its Id", () => {
      for (const ref of ["b9".repeat(6), "B9".repeat(6), "b9".repeat(32), "abc"]) {
        const decoy = { ...inspect({}, [], "d0".repeat(32)), Name: `/${ref}` };
        for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
          expect(namespaceChainStep(inspect({ [field]: `container:${ref}` }), field, [{ ref, inspect: decoy }], OWN), `${field} ${ref}`).toEqual({
            refusal: `a container in the ${kind} namespace of ${ref}, which may name a container by its Id or the start of it, while the daemon answers ${ref} with a container by that name, /${ref} (${field} "container:${ref}")`,
          });
        }
      }
      // Answered by the container whose Id it is or begins with; a name that is no Id as before.
      for (const ref of ["b9".repeat(6), "b9".repeat(32)]) {
        expect(namespaceChainStep(inspect({ PidMode: `container:${ref}` }), "PidMode", [{ ref, inspect: inspect({}, [], "b9".repeat(32)) }], OWN), ref).toEqual({});
      }
      expect(namespaceChainStep(inspect({ PidMode: "container:b9-x" }), "PidMode", [{ ref: "b9-x", inspect: { ...inspect({}, [], "d0".repeat(32)), Name: "/b9-x" } }], OWN)).toEqual({});
    });

    // The daemon resolves container:<ref> when the container with the mode starts, and that container
    // stays in the namespace it joined then. One made under the name since, after the one there was
    // removed, is not the one it joined; inspect shows Created and State.StartedAt to the nanosecond.
    describe("when the containers along it were made and started", () => {
      const at = (hostConfig: Record<string, unknown>, id: string, name: string, created: unknown, state: unknown) => ({ ...inspect(hostConfig, [], id), Name: name, Created: created, State: state });
      const running = (startedAt: string) => ({ Running: true, StartedAt: startedAt });
      const NEVER = "0001-01-01T00:00:00Z";

      it("refuses a container along the chain made at or after the start of the container that names it, in each of the three modes", () => {
        const started = "2026-11-20T08:00:01.000000001Z";
        for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
          const t = at({ [field]: "container:b" }, ID, "/t", CREATED, running(started));
          for (const created of [started, "2026-11-20T08:00:01.000000002Z", "2026-11-20T09:00:01.000000002+01:00", "2026-11-26T10:00:00Z"]) {
            expect(namespaceChainStep(t, field, [{ ref: "b", inspect: at({}, "b0".repeat(32), "/b", created, running("2026-11-26T10:00:01Z")) }], OWN), `${field} ${created}`).toEqual({
              refusal: `a container in the ${kind} namespace of b, which the daemon answers with a container created after the target last started, /b: not the one the target joined (${field} "container:b")`,
            });
          }
          for (const created of ["2026-11-20T08:00:01Z", "2026-11-20T09:00:01+01:00", "2026-11-19T23:59:59.999999999Z"]) {
            expect(namespaceChainStep(t, field, [{ ref: "b", inspect: at({}, "b0".repeat(32), "/b", created, running(started)) }], OWN), `${field} ${created}`).toEqual({});
          }
        }
        // Further along, from the start of the container before it.
        const b = at({ IpcMode: "container:c" }, "b0".repeat(32), "/b", "2026-11-20T05:00:00Z", running("2026-11-20T07:00:00Z"));
        expect(namespaceChainStep(inspect({ IpcMode: "container:b" }), "IpcMode", [{ ref: "b", inspect: b }, { ref: "c", inspect: at({}, "c0".repeat(32), "/c", "2026-11-20T07:30:00Z", running(STARTED)) }], OWN)).toEqual({
          refusal: 'a container in the IPC namespace of c, which the daemon answers with a container created after b last started, /c: not the one b joined (IpcMode "container:b", then b\'s IpcMode "container:c")',
        });
        expect(namespaceChainStep(inspect({ IpcMode: "container:b" }), "IpcMode", [{ ref: "b", inspect: b }, { ref: "c", inspect: at({}, "c0".repeat(32), "/c", "2026-11-20T06:30:00Z", running(STARTED)) }], OWN)).toEqual({});
      });

      // A container that has started again since the one before it joined it is in the namespace its new
      // start resolved, while the one before it stays in the one of its old start: the chain past it
      // cannot be told. One that names no further container was in a namespace of its own either way.
      it("refuses a container along the chain that names a further one and has started again since the one before it joined it", () => {
        for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
          const t = at({ [field]: "container:b" }, ID, "/t", CREATED, running(STARTED));
          const b = at({ [field]: "container:c" }, "b0".repeat(32), "/b", CREATED, running("2026-11-20T08:00:01.500000001Z"));
          const refusal = `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: b has started again since the target joined it (${field} "container:b", then b's ${field} "container:c")`;
          expect(namespaceChainStep(t, field, [{ ref: "b", inspect: b }], OWN), field).toEqual({ refusal });
          expect(namespaceChainStep(t, field, [{ ref: "b", inspect: { ...b, State: { Running: false, StartedAt: "2026-11-21T00:00:00Z" } } }], OWN), field).toEqual({ refusal });
          expect(namespaceChainStep(t, field, [{ ref: "b", inspect: { ...b, State: running("2026-11-20T08:00:00Z") } }], OWN), field).toMatchObject({ ref: "c" });
          expect(namespaceChainStep(t, field, [{ ref: "b", inspect: { ...b, HostConfig: { ...b.HostConfig, [field]: field === "NetworkMode" ? "none" : "" } } }], OWN), field).toEqual({});
          // A target that does not run joins b as it is now.
          expect(namespaceChainStep({ ...t, State: { Running: false, StartedAt: STARTED } }, field, [{ ref: "b", inspect: b }], OWN), field).toMatchObject({ ref: "c" });
        }
        // Further along, from the start of the container before it.
        const b = at({ PidMode: "container:c" }, "b0".repeat(32), "/b", CREATED, running("2026-11-20T07:00:00Z"));
        const c = at({ PidMode: "container:d" }, "c0".repeat(32), "/c", CREATED, running("2026-11-20T07:30:00Z"));
        expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: b }, { ref: "c", inspect: c }], OWN)).toEqual({
          refusal: 'a container whose PID namespace the docker-socket-proxy cannot follow to its end: c has started again since b joined it (PidMode "container:b", then b\'s PidMode "container:c", then c\'s PidMode "container:d")',
        });
        expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: b }, { ref: "c", inspect: { ...c, State: running("2026-11-20T06:30:00Z") } }], OWN)).toMatchObject({ ref: "d" });
      });

      it("takes a target that does not run by the containers as they are now, as it joins what its modes name when it starts", () => {
        const b = at({}, "b0".repeat(32), "/b", "2026-11-26T10:00:00Z", running("2026-11-26T10:00:01Z"));
        for (const state of [{ Running: false, StartedAt: STARTED }, { Running: false, StartedAt: NEVER }]) {
          expect(namespaceChainStep({ ...inspect({ PidMode: "container:b" }), State: state }, "PidMode", [{ ref: "b", inspect: b }], OWN), state.StartedAt).toEqual({});
        }
        // The container it names counts from its own start while it runs, and as it is now while it does not either.
        const waiting = { ...inspect({ PidMode: "container:b" }), State: { Running: false, StartedAt: NEVER } };
        const c = at({}, "c0".repeat(32), "/c", "2026-11-26T11:00:00Z", running("2026-11-26T11:00:01Z"));
        const through = { ...b, HostConfig: { ...b.HostConfig, PidMode: "container:c" } };
        expect(namespaceChainStep(waiting, "PidMode", [{ ref: "b", inspect: through }, { ref: "c", inspect: c }], OWN).refusal).toBe(
          'a container in the PID namespace of c, which the daemon answers with a container created after b last started, /c: not the one b joined (PidMode "container:b", then b\'s PidMode "container:c")',
        );
        expect(namespaceChainStep(waiting, "PidMode", [{ ref: "b", inspect: { ...through, State: { Running: false, StartedAt: "2026-11-26T10:00:01Z" } } }, { ref: "c", inspect: c }], OWN)).toEqual({});
      });

      it("fails closed where an inspect does not tell when a container started or was made, its keys read in any case", () => {
        const b = at({}, "b0".repeat(32), "/b", CREATED, running(STARTED));
        for (const state of [undefined, null, {}, { Running: true }, { Running: true, StartedAt: "" }, { Running: true, StartedAt: "yesterday" }, { Running: "yes", StartedAt: 5 }]) {
          expect(namespaceChainStep({ ...inspect({ PidMode: "container:b" }), State: state }, "PidMode", [{ ref: "b", inspect: b }], OWN).refusal, JSON.stringify(state)).toBe(
            'a container whose PID namespace the docker-socket-proxy cannot follow to its end: the inspect of the target does not tell when it started (PidMode "container:b")',
          );
        }
        for (const created of [undefined, "", "2026-11-20", "2026-11-20T08:00:00", "2026-11-20 08:00:00Z", 1795169472000]) {
          expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: { ...b, Created: created } }], OWN).refusal, String(created)).toBe(
            'a container whose PID namespace the docker-socket-proxy cannot follow to its end: the inspect of b does not tell when it was created (PidMode "container:b")',
          );
        }
        const through = at({ PidMode: "container:c" }, "b0".repeat(32), "/b", CREATED, { Running: false });
        expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: through }, { ref: "c", inspect: { ...b, Id: "c0".repeat(32), Name: "/c" } }], OWN).refusal).toBe(
          'a container whose PID namespace the docker-socket-proxy cannot follow to its end: the inspect of b does not tell when it started (PidMode "container:b", then b\'s PidMode "container:c")',
        );
        const folded = { ...inspect({ PidMode: "container:b" }), State: undefined, state: { running: true, startedat: STARTED } };
        expect(namespaceChainStep(folded, "PidMode", [{ ref: "b", inspect: { ...b, Created: undefined, created: CREATED } }], OWN)).toEqual({});
      });
    });
  });

  it("refuses a privileged container, one in a host namespace, and one with host devices", () => {
    expect(execTargetRefusal(inspect({ Privileged: true }))).toMatch(/privileged/);
    for (const mode of ["NetworkMode", "PidMode", "IpcMode", "UTSMode", "UsernsMode"]) {
      expect(execTargetRefusal(inspect({ [mode]: "host" })), mode).toMatch(/host's/);
    }
    expect(execTargetRefusal(inspect({ Devices: [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda" }] }))).toMatch(/host devices/);
  });

  // moby's default there: with it in the list above, no `docker run` of the gateway attached on such a host.
  it("allows a container in the host's cgroup namespace, where cgroup v1 puts every container", () => {
    expect(execTargetRefusal(inspect({ CgroupnsMode: "host" }))).toBeNull();
  });

  it("allows a bind of the host's time zone files, and of nothing else in /etc", () => {
    const zone = ["/etc/localtime:/etc/localtime:ro", "/etc/timezone:/etc/timezone:ro"];
    const mounts = zone.map((b) => ({ Type: "bind", Source: b.split(":")[0], Destination: b.split(":")[1], RW: false }));
    expect(execTargetRefusal(inspect({ Binds: zone }, mounts))).toBeNull();
    for (const source of ["/etc", "/etc/localtime/..", "/etc/localtime/../shadow", "/etc/localtime.d", "/etc//localtime", "/etc/LOCALTIME", "/etc/shadow"]) {
      expect(execTargetRefusal(inspect({ Binds: [`${source}:/x`] })), source).toMatch(/a bind of the host's \/etc/);
      expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: source, Destination: "/x" }])), source).toMatch(/a bind of the host's \/etc/);
    }
  });

  // The daemon keeps CapAdd as the create gave it and reads each entry upper-cased, CAP_ put in front
  // where it is missing, and ALL as every capability (moby NormalizeLegacyCapabilities); Go upper-cases
  // "ſ" (U+017F) to "S". kali-pentest adds NET_RAW and NET_ADMIN for its scans.
  it("refuses a container with a capability added beyond NET_RAW and NET_ADMIN, in any spelling the daemon takes", () => {
    for (const capAdd of [
      ["SYS_ADMIN"], ["sys_admin"], ["CAP_SYS_ADMIN"], ["cap_sys_admin"], ["Cap_Sys_Ptrace"], ["ALL"], ["all"],
      ["DAC_READ_SEARCH"], ["NET_BIND_SERVICE"], ["ſys_admin"], ["NET_RAW", "SYS_MODULE"], ["NET_ADMIN", "ALL"],
      ["CAP_NET_RAW "], ["CAP_NET_RAW_X"], "SYS_ADMIN", [7], { 0: "SYS_ADMIN" },
    ]) {
      expect(execTargetRefusal(inspect({ CapAdd: capAdd })), JSON.stringify(capAdd)).toMatch(/^a container with a capability added beyond NET_RAW and NET_ADMIN \(CapAdd /);
    }
    expect(execTargetRefusal(inspect({ CapAdd: ["NET_RAW", "SYS_ADMIN"] }))).toBe('a container with a capability added beyond NET_RAW and NET_ADMIN (CapAdd "SYS_ADMIN")');
  });

  it("allows a container that adds NET_RAW and NET_ADMIN alone, as kali-pentest does, in any spelling", () => {
    for (const capAdd of [null, [], ["NET_RAW", "NET_ADMIN"], ["CAP_NET_RAW", "cap_net_admin"], ["Net_Raw"], "NET_ADMIN"]) {
      expect(execTargetRefusal(inspect({ CapAdd: capAdd })), JSON.stringify(capAdd)).toBeNull();
    }
    const kali = inspect({ CapAdd: ["NET_RAW", "NET_ADMIN"], CapDrop: null, NetworkMode: "starlingai_starlingai-internal" });
    expect(execTargetRefusal(kali)).toBeNull();
  });

  // The daemon splits a security option at "=", or at ":" where it has none (the deprecated form), and
  // takes the profile "unconfined" as none (moby parseSecurityOpt). The inspect's AppArmorProfile is the
  // profile the create named, which the daemon applies at the start.
  it("refuses a container with seccomp or AppArmor unconfined", () => {
    for (const [opt, kind] of [
      ["seccomp=unconfined", "seccomp"], ["seccomp:unconfined", "seccomp"], ["apparmor=unconfined", "AppArmor"], ["apparmor:unconfined", "AppArmor"],
      ["Seccomp=Unconfined", "seccomp"], [" apparmor=unconfined", "AppArmor"],
    ] as const) {
      expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(`a container with ${kind} unconfined (SecurityOpt ${JSON.stringify(opt)})`);
    }
    expect(execTargetRefusal(inspect({ SecurityOpt: ["no-new-privileges:true", "seccomp=unconfined"] }))).toBe('a container with seccomp unconfined (SecurityOpt "seccomp=unconfined")');
    expect(execTargetRefusal(inspect({ SecurityOpt: "apparmor:unconfined" }))).toBe('a container with AppArmor unconfined (SecurityOpt "apparmor:unconfined")');
    expect(execTargetRefusal({ ...inspect(), AppArmorProfile: "unconfined" })).toBe('a container with AppArmor unconfined (AppArmorProfile "unconfined")');
  });

  it("allows a container that keeps its seccomp and AppArmor profiles", () => {
    for (const securityOpt of [null, [], ["no-new-privileges:true"], ["no-new-privileges"], ["apparmor=docker-default"], ["seccomp=builtin"]]) {
      expect(execTargetRefusal(inspect({ SecurityOpt: securityOpt })), JSON.stringify(securityOpt)).toBeNull();
    }
    for (const profile of ["", "docker-default"]) expect(execTargetRefusal({ ...inspect(), AppArmorProfile: profile }), profile).toBeNull();
  });

  /**
   * More settings that loosen a container, as a real daemon's inspect shows them (Docker Desktop,
   * 27.11.2026, docker create): the daemon fills MaskedPaths and ReadonlyPaths at the create, and
   * --security-opt systempaths=unconfined leaves both []; seccomp=<file> is kept as the profile itself,
   * "seccomp={...}"; label=disable as it is; --device-cgroup-rule in DeviceCgroupRules; a named volume
   * made with type=none,o=bind,device=<path> shows only its name and its place under the data root in the
   * container's inspect, and the path in the volume's own (GET /volumes/<name>), its Options.
   */
  describe("more settings that loosen a container", () => {
    /** What GET /volumes/<name> answers for a local volume with the driver options `options`. */
    const volume = (name: string, options: Record<string, string> | null = null) => ({
      Name: name, Driver: "local", Mountpoint: `/var/lib/docker/volumes/${name}/_data`, Options: options, Scope: "local",
    });
    const volumesOf = (...volumes: Array<ReturnType<typeof volume>>) => new Map(volumes.map((v) => [v.Name, v]));
    /** A container with the volume `name` at `target`, as the daemon's inspect shows a -v <name>:<target>:ro. */
    const withVolume = (name: string, target = "/x") => inspect(
      { Binds: [`${name}:${target}:ro`] },
      [{ Type: "volume", Name: name, Source: `/var/lib/docker/volumes/${name}/_data`, Destination: target, Driver: "local", Mode: "ro", RW: false }],
    );

    it("refuses MaskedPaths or ReadonlyPaths empty, as systempaths=unconfined leaves them, and passes them filled or not shown", () => {
      expect(execTargetRefusal(inspect({ MaskedPaths: [], ReadonlyPaths: [] }))).toBe("a container with systempaths unconfined (MaskedPaths [])");
      expect(execTargetRefusal(inspect({ ReadonlyPaths: [] }))).toBe("a container with systempaths unconfined (ReadonlyPaths [])");
      expect(execTargetRefusal({ ...inspect(), hostconfig: { maskedpaths: [] } })).toBe("a container with systempaths unconfined (MaskedPaths [])");
      // What is no list of paths is no masking either.
      for (const value of [{}, "", "/proc/kcore"]) {
        expect(execTargetRefusal(inspect({ MaskedPaths: value })), JSON.stringify(value)).toBe(`a container with systempaths unconfined (MaskedPaths ${JSON.stringify(value)})`);
      }
      // Null or absent: an old daemon, or an inspect that never went through a create, shows none; that is not unconfined.
      for (const value of [null, undefined]) {
        expect(execTargetRefusal(inspect({ MaskedPaths: value, ReadonlyPaths: value })), String(value)).toBeNull();
      }
      expect(execTargetRefusal(inspect({
        MaskedPaths: ["/proc/asound", "/proc/acpi", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/timer_list", "/proc/timer_stats", "/proc/sched_debug", "/proc/scsi", "/sys/firmware", "/sys/devices/virtual/powercap"],
        ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
      }))).toBeNull();
    });

    // The daemon fills its defaults only into a create that gives no list of its own, and a create on the host through the
    // API may give one: ReadonlyPaths ["/proc/bus"] leaves /proc/sys and /proc/sysrq-trigger writable, MaskedPaths
    // ["/proc/asound"] /proc/kcore and /proc/keys readable.
    it("refuses a MaskedPaths list without /proc/kcore or /proc/keys and a ReadonlyPaths list without /proc/sys or /proc/sysrq-trigger", () => {
      const FULL = { MaskedPaths: ["/proc/kcore", "/proc/keys"], ReadonlyPaths: ["/proc/sys", "/proc/sysrq-trigger"] };
      for (const [hostConfig, reason] of [
        [{ MaskedPaths: ["/proc/asound"] }, 'a container whose MaskedPaths leaves out /proc/kcore and /proc/keys, which the daemon masks (MaskedPaths ["/proc/asound"])'],
        [{ MaskedPaths: ["/proc/kcore"] }, 'a container whose MaskedPaths leaves out /proc/keys, which the daemon masks (MaskedPaths ["/proc/kcore"])'],
        [{ MaskedPaths: ["/proc/keys", "/proc/acpi"] }, 'a container whose MaskedPaths leaves out /proc/kcore, which the daemon masks (MaskedPaths ["/proc/keys","/proc/acpi"])'],
        [{ MaskedPaths: [""] }, 'a container whose MaskedPaths leaves out /proc/kcore and /proc/keys, which the daemon masks (MaskedPaths [""])'],
        // Spelled as the daemon fills them, exactly: another spelling is another path to the check.
        [{ MaskedPaths: ["/proc/kcore/", "/PROC/KEYS"] }, 'a container whose MaskedPaths leaves out /proc/kcore and /proc/keys, which the daemon masks (MaskedPaths ["/proc/kcore/","/PROC/KEYS"])'],
        [{ ReadonlyPaths: ["/proc/bus"] }, 'a container whose ReadonlyPaths leaves out /proc/sys and /proc/sysrq-trigger, which the daemon makes read-only (ReadonlyPaths ["/proc/bus"])'],
        [{ ReadonlyPaths: ["/proc/sys"] }, 'a container whose ReadonlyPaths leaves out /proc/sysrq-trigger, which the daemon makes read-only (ReadonlyPaths ["/proc/sys"])'],
        [{ ReadonlyPaths: ["/proc/sysrq-trigger", "/proc/irq"] }, 'a container whose ReadonlyPaths leaves out /proc/sys, which the daemon makes read-only (ReadonlyPaths ["/proc/sysrq-trigger","/proc/irq"])'],
      ] as const) {
        expect(execTargetRefusal(inspect({ ...FULL, ...hostConfig })), JSON.stringify(hostConfig)).toBe(reason);
        expect(execTargetRefusal({ ...inspect(), hostconfig: { ...FULL, ...hostConfig } }), JSON.stringify(hostConfig)).toBe(reason);
      }
      // Both lists given, each with the paths the rule names, in any order and among others, pass.
      expect(execTargetRefusal(inspect({ MaskedPaths: ["/proc/keys", "/proc/asound", "/proc/kcore"], ReadonlyPaths: ["/proc/sysrq-trigger", "/proc/bus", "/proc/sys"] }))).toBeNull();
      // As a container along a namespace chain.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...inspect({ ReadonlyPaths: ["/proc/bus"] }, [], "b0".repeat(32)), Name: "/b" };
      expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: link }], OWN)).toEqual({
        refusal: 'a container in the PID namespace of b, which is a container whose ReadonlyPaths leaves out /proc/sys and /proc/sysrq-trigger, which the daemon makes read-only (ReadonlyPaths ["/proc/bus"]) (PidMode "container:b")',
      });
    });

    it("refuses a seccomp profile of its own that allows every call, kept inline after seccomp= or seccomp:, its key in any case", () => {
      for (const [opt, action] of [
        ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","syscalls":[]}', "SCMP_ACT_ALLOW"],
        ['seccomp:{"defaultAction":"SCMP_ACT_ALLOW"}', "SCMP_ACT_ALLOW"],
        ['Seccomp={"defaultAction":"SCMP_ACT_LOG","syscalls":[{"names":["ptrace"],"action":"SCMP_ACT_ERRNO"}]}', "SCMP_ACT_LOG"],
        [' SECCOMP={ "DefaultAction": "scmp_act_allow" }', "scmp_act_allow"],
      ] as const) {
        expect(execTargetRefusal(inspect({ SecurityOpt: ["no-new-privileges:true", opt] })), opt).toBe(
          `a container with a seccomp profile that allows every system call (defaultAction ${JSON.stringify(action)})`,
        );
      }
      for (const opt of ["seccomp={", 'seccomp:{"defaultAction":', "seccomp=[]", "seccomp= {]"]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe("a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which is no JSON object)");
      }
      for (const opt of [
        'seccomp={"defaultAction":"SCMP_ACT_ERRNO","defaultErrnoRet":1,"syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW"}]}', "seccomp=builtin",
      ]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBeNull();
      }
    });

    // The daemon's decoder takes a key in any case and fills the field from each spelling in the order of the text, the
    // last one winning. JSON.parse keeps a key given twice at the place of the first with the value of the last, so two
    // spellings read in another order: of ALLOW, ERRNO, ALLOW the check read ERRNO, and the daemon loads ALLOW.
    it("refuses a seccomp profile that gives a key in more than one spelling, which it cannot read in the daemon's order", () => {
      for (const [opt, spellings] of [
        ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","DefaultAction":"SCMP_ACT_ERRNO","defaultAction":"SCMP_ACT_ALLOW"}', '"defaultAction", "DefaultAction"'],
        ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","DEFAULTACTION":"SCMP_ACT_LOG"}', '"defaultAction", "DEFAULTACTION"'],
        ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[],"Syscalls":[]}', '"syscalls", "Syscalls"'],
      ] as const) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(
          `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives a key in more than one spelling: ${spellings})`,
        );
      }
      // As a container along a namespace chain.
      const link = { ...inspect({ SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","DefaultAction":"SCMP_ACT_ERRNO","defaultAction":"SCMP_ACT_ALLOW"}'] }, [], "b0".repeat(32)), Name: "/b" };
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      expect(namespaceChainStep(inspect({ NetworkMode: "container:b" }), "NetworkMode", [{ ref: "b", inspect: link }], OWN)).toEqual({
        refusal: 'a container in the network namespace of b, which is a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives a key in more than one spelling: "defaultAction", "DefaultAction") (NetworkMode "container:b")',
      });
    });

    // A profile that names no defaultAction and lists no calls is no filter at all to the daemon ("No default action
    // specified, no syscalls listed, assume seccomp disabled", moby setupSeccomp), and seccomp=<an empty file's {}> reaches
    // it as seccomp={}. runc takes a defaultAction only spelled exactly as one of its actions; one that is no action that
    // refuses a call (a tracer's, a listener's, an unknown one) keeps no call out either.
    it("refuses a seccomp profile of its own without a defaultAction, or whose defaultAction is not one that refuses a call", () => {
      for (const opt of [
        "seccomp={}", 'seccomp={"defaultErrnoRet":1}', 'seccomp={"syscalls":[]}', 'seccomp:{"defaultAction":"","syscalls":null}',
        'seccomp={"architectures":["SCMP_ARCH_X86_64"]}', 'seccomp={"defaultAction":null,"syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW"}]}',
      ]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe("a container with a seccomp profile without a defaultAction, which turns seccomp off (SecurityOpt seccomp=)");
      }
      for (const [opt, shown] of [
        ['seccomp={"defaultAction":"SCMP_ACT_TRACE"}', '"SCMP_ACT_TRACE"'],
        ['seccomp={"defaultAction":"SCMP_ACT_NOTIFY","listenerPath":"/run/agent.sock"}', '"SCMP_ACT_NOTIFY"'],
        ['seccomp={"defaultAction":"SCMP_ACT_ALOW"}', '"SCMP_ACT_ALOW"'],
        ['seccomp={"defaultAction":"scmp_act_errno"}', '"scmp_act_errno"'],
        ['seccomp={"defaultAction":"  "}', '"  "'],
        ['seccomp={"defaultAction":1}', "1"],
        ['seccomp={"defaultAction":["SCMP_ACT_ERRNO"]}', '["SCMP_ACT_ERRNO"]'],
      ] as const) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(
          `a container with a seccomp profile whose defaultAction is not one that refuses a call (defaultAction ${shown}): the docker-socket-proxy takes SCMP_ACT_ERRNO, SCMP_ACT_KILL, SCMP_ACT_KILL_THREAD, SCMP_ACT_KILL_PROCESS and SCMP_ACT_TRAP`,
        );
      }
      for (const action of ["SCMP_ACT_ERRNO", "SCMP_ACT_KILL", "SCMP_ACT_KILL_THREAD", "SCMP_ACT_KILL_PROCESS", "SCMP_ACT_TRAP"]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [`seccomp={"defaultAction":"${action}","syscalls":[]}`] })), action).toBeNull();
      }
    });

    // A profile that refuses what it does not list may still list a call that undoes the container's walls: a mount, a new
    // or another namespace, a BPF program, the kernel's keyrings, another process, a kernel or a module, a file by its
    // handle, another root. The daemon's decoder takes the keys of the profile and of each rule in any case (Go's Unicode
    // folding, so "ſyscalls" with U+017F is syscalls), "name" as the old form of "names", and a key given twice from each.
    describe("a seccomp profile that allows a call the docker-socket-proxy keeps out", () => {
      const CALLS = ["mount", "umount2", "unshare", "setns", "bpf", "keyctl", "add_key", "request_key", "ptrace", "kexec_load", "init_module", "finit_module", "delete_module", "open_by_handle_at", "pivot_root"];
      const LISTED = "mount, umount2, unshare, setns, bpf, keyctl, add_key, request_key, ptrace, kexec_load, init_module, finit_module, delete_module, open_by_handle_at or pivot_root";
      const allows = (call: string, action: string) =>
        `a container with a seccomp profile that allows ${JSON.stringify(call)} (a rule with the action ${JSON.stringify(action)}): the docker-socket-proxy refuses a profile that allows ${LISTED}`;
      const profile = (rules: unknown, extra: Record<string, unknown> = {}) => `seccomp=${JSON.stringify({ defaultAction: "SCMP_ACT_ERRNO", ...extra, syscalls: rules })}`;

      it("refuses a rule that allows or logs one of them, whatever else it lists and whatever its conditions", () => {
        for (const call of CALLS) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [profile([{ names: ["read", call, "write"], action: "SCMP_ACT_ALLOW" }])] })), call).toBe(allows(call, "SCMP_ACT_ALLOW"));
        }
        for (const [rules, call, action] of [
          [[{ names: ["ptrace"], action: "SCMP_ACT_LOG" }], "ptrace", "SCMP_ACT_LOG"],
          // Conditions on the caps, the kernel or the arguments make it no rule that keeps the call out.
          [[{ names: ["mount", "umount2"], action: "SCMP_ACT_ALLOW", includes: { caps: ["CAP_SYS_ADMIN"] } }], "mount", "SCMP_ACT_ALLOW"],
          [[{ names: ["unshare"], action: "SCMP_ACT_ALLOW", args: [{ index: 0, value: 2080505856, op: "SCMP_CMP_MASKED_EQ" }] }], "unshare", "SCMP_ACT_ALLOW"],
          [[{ names: ["read"], action: "SCMP_ACT_ALLOW" }, { names: ["bpf"], action: "SCMP_ACT_ERRNO" }, { names: ["bpf"], action: "SCMP_ACT_ALLOW" }], "bpf", "SCMP_ACT_ALLOW"],
          // In any case, the action as well as the call.
          [[{ names: ["MOUNT"], action: "scmp_act_allow" }], "MOUNT", "scmp_act_allow"],
          [[{ names: [" Setns "], action: " SCMP_ACT_LOG " }], " Setns ", " SCMP_ACT_LOG "],
          // The old form "name", and the keys of a rule in any case.
          [[{ name: "keyctl", action: "SCMP_ACT_ALLOW" }], "keyctl", "SCMP_ACT_ALLOW"],
          [[{ Names: ["add_key"], Action: "SCMP_ACT_ALLOW" }], "add_key", "SCMP_ACT_ALLOW"],
          [[{ NAME: "request_key", ACTION: "SCMP_ACT_LOG" }], "request_key", "SCMP_ACT_LOG"],
        ] as const) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [profile(rules)] })), JSON.stringify(rules)).toBe(allows(call, action));
        }
        // The rules under a key of the profile in another case, and the profile after seccomp:.
        expect(execTargetRefusal(inspect({ SecurityOpt: ['seccomp:{"defaultAction":"SCMP_ACT_ERRNO","Syscalls":[{"names":["pivot_root"],"action":"SCMP_ACT_ALLOW"}]}'] }))).toBe(allows("pivot_root", "SCMP_ACT_ALLOW"));
      });

      // JSON.parse keeps a key given in two spellings as two keys, the daemon one field: every spelling is read, so the
      // one the daemon keeps is among them.
      it("reads every spelling of a rule's keys, as it cannot tell which one the daemon keeps", () => {
        for (const [rule, call, action] of [
          [{ action: "SCMP_ACT_ERRNO", names: ["mount"], Action: "SCMP_ACT_ALLOW" }, "mount", "SCMP_ACT_ALLOW"],
          [{ names: ["read"], Names: ["init_module"], action: "SCMP_ACT_ALLOW" }, "init_module", "SCMP_ACT_ALLOW"],
          [{ names: ["read"], name: "kexec_load", action: "SCMP_ACT_ALLOW" }, "kexec_load", "SCMP_ACT_ALLOW"],
        ] as const) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [profile([rule])] })), JSON.stringify(rule)).toBe(allows(call, action));
        }
      });

      it("refuses a profile whose keys or rules it cannot read as the daemon does", () => {
        const unreadable = (why: string) => `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, ${why})`;
        for (const [opt, why] of [
          // Go's decoder folds U+017F to s and U+0131 to I: the daemon reads them as syscalls, names and defaultAction.
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","ſyscalls":[{"names":["mount"],"action":"SCMP_ACT_ALLOW"}]}', 'which has a key outside printable ASCII, which the daemon may read as another: "\\u017fyscalls"'],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","defaultActıon":"SCMP_ACT_ALLOW"}', 'which has a key outside printable ASCII, which the daemon may read as another: "defaultAct\\u0131on"'],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"nameſ":["finit_module"],"action":"SCMP_ACT_ALLOW"}]}', 'which has a key outside printable ASCII, which the daemon may read as another: "name\\u017f"'],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":{"names":["mount"],"action":"SCMP_ACT_ALLOW"}}', "whose syscalls is no list of rules"],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":"mount"}', "whose syscalls is no list of rules"],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[null]}', "whose syscalls is no list of rules"],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[["mount"]]}', "whose syscalls is no list of rules"],
        ] as const) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(unreadable(why));
        }
      });

      // Go's decoder fills a field again from a key given twice in one spelling, a list from its start into the elements
      // it holds already: of "syscalls":[{"names":["mount"],"action":"SCMP_ACT_ALLOW"}],"syscalls":[{}] the daemon loads
      // the first list's rule, which the second's {} leaves as it was, and of "name":"mount","name":null it keeps mount, as
      // a null leaves a string as it was. JSON.parse keeps the last value alone: the check read no rule, or one without
      // the call, and passed.
      it("refuses a profile that gives a key twice in one object, which the daemon reads otherwise than JSON.parse", () => {
        const twice = (key: string) => `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives the key ${JSON.stringify(key)} twice in one object)`;
        const ALLOWS = '"syscalls":[{"names":["mount","umount2","unshare","setns"],"action":"SCMP_ACT_ALLOW"}]';
        for (const [opt, key] of [
          [`seccomp={"defaultAction":"SCMP_ACT_ERRNO",${ALLOWS},"syscalls":[{}]}`, "syscalls"],
          [`seccomp:{"defaultAction":"SCMP_ACT_ERRNO",${ALLOWS},"syscalls":[{}]}`, "syscalls"],
          [`  SECCOMP={"defaultAction":"SCMP_ACT_ERRNO",${ALLOWS},"syscalls":[{}]} `, "syscalls"],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["mount"]}],"syscalls":[{"action":"SCMP_ACT_ALLOW"}]}', "syscalls"],
          [`seccomp={"defaultAction":"SCMP_ACT_ERRNO",${ALLOWS},"syscalls":[{"comment":"x"}]}`, "syscalls"],
          // The same key once its escapes are read, as JSON.parse and the daemon read it.
          [`seccomp={"defaultAction":"SCMP_ACT_ERRNO",${ALLOWS},"sysc\\u0061lls":[{}]}`, "syscalls"],
          // In a rule: a null leaves the name of the call as it was to the daemon.
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"name":"mount","name":null,"action":"SCMP_ACT_ALLOW"}]}', "name"],
          // A key the daemon and JSON.parse read alike is refused all the same, and one deeper in the profile as well.
          ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","defaultAction":"SCMP_ACT_KILL_PROCESS"}', "defaultAction"],
          ['seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW","includes":{"caps":[],"caps":[]}}]}', "caps"],
        ] as const) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(twice(key));
        }
        for (const opt of [
          // A key of one object and the same key of another.
          'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW"},{"names":["write"],"action":"SCMP_ACT_ALLOW"}]}',
          // Strings that hold quotes, a backslash at their end, braces, brackets, commas and colons are read as JSON reads them.
          'seccomp={"defaultAction":"SCMP_ACT_ERRNO","comment":"a \\" } , \\"syscalls\\": \\\\","syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW","comment":"[{\\"names\\":1},"}]}',
        ]) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBeNull();
        }
        // As a container along a namespace chain, in each of the three modes.
        const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
        const link = { ...inspect({ SecurityOpt: [`seccomp={"defaultAction":"SCMP_ACT_ERRNO",${ALLOWS},"syscalls":[{}]}`] }, [], "b0".repeat(32)), Name: "/b" };
        for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
          expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: link }], OWN), field).toEqual({
            refusal: `a container in the ${kind} namespace of b, which is ${twice("syscalls")} (${field} "container:b")`,
          });
        }
      });

      // runc hands a rule's call to libseccomp as a C string, which ends at a NUL: "mount\u0000x" is mount there.
      it("reads a call's name up to a NUL, as libseccomp does", () => {
        for (const call of ["mount\u0000x", "PTRACE\u0000", " setns\u0000 "]) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [profile([{ names: ["read", call], action: "SCMP_ACT_ALLOW" }])] })), JSON.stringify(call)).toBe(allows(call, "SCMP_ACT_ALLOW"));
        }
        expect(execTargetRefusal(inspect({ SecurityOpt: [profile([{ names: ["\u0000mount"], action: "SCMP_ACT_ALLOW" }])] }))).toBeNull();
      });

      // JSON.parse keeps "__proto__" as a key of the profile, and the proxy's reading of it in any case took its value for
      // the profile's prototype: {"__proto__":{"defaultaction":"SCMP_ACT_ERRNO"}} read as a defaultAction that refuses,
      // while the daemon loads a profile without one and no calls as no filter at all.
      it("refuses a profile with a key that is __proto__ in any case, which its reading would take for the profile's own", () => {
        for (const opt of [
          'seccomp={"__proto__":{"defaultaction":"SCMP_ACT_ERRNO"}}', 'seccomp={"__PROTO__":{"defaultAction":"SCMP_ACT_KILL"}}',
          'seccomp={"defaultAction":"SCMP_ACT_ERRNO","__proto__":{"syscalls":[]},"syscalls":[]}',
        ]) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(
            "a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which has a key __proto__, which its reading would take for the profile's own)",
          );
        }
      });

      it("passes a rule that allows other calls, and one that keeps these out", () => {
        for (const rules of [
          null, [],
          [{ names: ["read", "write", "openat", "clone", "mount_setattr_x"], action: "SCMP_ACT_ALLOW" }],
          [{ names: CALLS, action: "SCMP_ACT_ERRNO", errnoRet: 1 }],
          [{ names: ["ptrace"], action: "SCMP_ACT_KILL_PROCESS" }, { names: ["read"], action: "SCMP_ACT_LOG" }],
          [{ names: ["mountx", "remount", "setnsx"], action: "SCMP_ACT_ALLOW" }],
        ]) {
          expect(execTargetRefusal(inspect({ SecurityOpt: [profile(rules)] })), JSON.stringify(rules)).toBeNull();
        }
      });

      it("holds for a container along a namespace chain", () => {
        const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
        const link = { ...inspect({ SecurityOpt: [profile([{ names: ["setns"], action: "SCMP_ACT_ALLOW" }])] }, [], "b0".repeat(32)), Name: "/b" };
        expect(namespaceChainStep(inspect({ NetworkMode: "container:b" }), "NetworkMode", [{ ref: "b", inspect: link }], OWN)).toEqual({
          refusal: `a container in the network namespace of b, which is ${allows("setns", "SCMP_ACT_ALLOW")} (NetworkMode "container:b")`,
        });
      });
    });

    // The daemon reads label=disable, label:disable and disable alone as SELinux off (moby parseSecurityOpt).
    it("refuses SELinux labels disabled, and passes a label of the type container_t, a level or a user", () => {
      for (const opt of ["label=disable", "label:disable", "Label=Disable", " disable "]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBe(`a container with SELinux labels disabled (SecurityOpt ${JSON.stringify(opt)})`);
      }
      for (const opt of ["label=type:container_t", "label=level:s0:c100,c200", "label=user:system_u"]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: [opt] })), opt).toBeNull();
      }
    });

    // The daemon hands label=type:<t> (or the deprecated label:type:<t>) to SELinux as the type the container's processes
    // run as: spc_t or unconfined_t is not confined at all, and any type but container_t is not the one the host's
    // policy keeps containers in. A level, a user or a role alone keeps container_t.
    it("refuses an SELinux label of a type other than container_t, in either form and any case, and passes container_t and a level alone", () => {
      for (const opt of [
        "label=type:spc_t", "label:type:spc_t", "LABEL=TYPE:unconfined_t", "Label:Type:container_runtime_t", " label=type:svirt_t ",
        "label=type:", "label=type:container_t:s0", "label=type:Container_T", "label=type: container_t",
      ]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: ["no-new-privileges:true", opt] })), opt).toBe(`a container with an SELinux label of a type other than container_t (SecurityOpt ${JSON.stringify(opt)})`);
      }
      // Each label of the container is read: a second one with another type is the one the daemon takes.
      expect(execTargetRefusal(inspect({ SecurityOpt: ["label=type:container_t", "label=type:spc_t"] }))).toBe('a container with an SELinux label of a type other than container_t (SecurityOpt "label=type:spc_t")');
      for (const securityOpt of [["label=type:container_t"], ["label:type:container_t"], ["label=level:s0"], ["label=level:s0", "label=user:system_u", "label=role:system_r"]]) {
        expect(execTargetRefusal(inspect({ SecurityOpt: securityOpt })), JSON.stringify(securityOpt)).toBeNull();
      }
      // As a container along a namespace chain.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...inspect({ SecurityOpt: ["label:type:spc_t"] }, [], "b0".repeat(32)), Name: "/b" };
      expect(namespaceChainStep(inspect({ IpcMode: "container:b" }), "IpcMode", [{ ref: "b", inspect: link }], OWN)).toEqual({
        refusal: 'a container in the IPC namespace of b, which is a container with an SELinux label of a type other than container_t (SecurityOpt "label:type:spc_t") (IpcMode "container:b")',
      });
    });

    // A rule lets the container make and use the device nodes it names: with the default CAP_MKNOD, b *:* rwm is every disk of the host's.
    it("refuses device cgroup rules, and passes none", () => {
      expect(execTargetRefusal(inspect({ DeviceCgroupRules: ["c 1:3 rwm"] }))).toBe('a container with device cgroup rules (DeviceCgroupRules ["c 1:3 rwm"])');
      expect(execTargetRefusal(inspect({ DeviceCgroupRules: "b *:* rwm" }))).toBe('a container with device cgroup rules (DeviceCgroupRules "b *:* rwm")');
      for (const value of [null, undefined, []]) expect(execTargetRefusal(inspect({ DeviceCgroupRules: value })), JSON.stringify(value)).toBeNull();
    });

    it("refuses a named volume that binds a host path the rules refuse, as the volume's inspect tells, wherever the container names it", () => {
      const binding = (device: string, extra: Record<string, string> = {}) => ({ type: "none", o: "bind", device, ...extra });
      for (const [device, reason] of [
        ["/etc", "a container with a bind of the host's /etc (/etc at /x, through the volume host-dir)"],
        ["/root/.ssh", "a container with a bind of the host's /root (/root/.ssh at /x, through the volume host-dir)"],
        ["/var/run", "a container with the Docker socket or Docker's data (/var/run at /x, through the volume host-dir)"],
        ["/var/lib/docker", "a container with the Docker socket or Docker's data (/var/lib/docker at /x, through the volume host-dir)"],
        ["/", "a container with the Docker socket or Docker's data (/ at /x, through the volume host-dir)"],
      ] as const) {
        expect(execTargetRefusal(withVolume("host-dir"), { volumes: volumesOf(volume("host-dir", binding(device))) }), device).toBe(reason);
      }
      // Whatever the type: a bind mount ignores it. o names a bind as bind or rbind, among other options, and the keys are read in any case.
      for (const options of [{ type: "ext4", o: "bind", device: "/etc" }, { o: "rbind,ro", device: "/etc" }, { Type: "none", O: "ro,bind", Device: "/etc" }] as Array<Record<string, string>>) {
        expect(execTargetRefusal(withVolume("host-dir"), { volumes: volumesOf(volume("host-dir", options)) }), JSON.stringify(options)).toMatch(/^a container with a bind of the host's \/etc \(/);
      }
      // Named in HostConfig.Mounts or HostConfig.Binds alone, as well as in the inspect's Mounts.
      const volumes = volumesOf(volume("host-dir", binding("/proc")));
      expect(execTargetRefusal(inspect({ Mounts: [{ Type: "volume", Source: "host-dir", Target: "/p" }] }), { volumes })).toBe("a container with a bind of the host's /proc (/proc at /p, through the volume host-dir)");
      expect(execTargetRefusal(inspect({ Binds: ["host-dir:/p"] }), { volumes })).toBe("a container with a bind of the host's /proc (/proc at /p, through the volume host-dir)");
    });

    // The local driver hands the device to mount(2) as the volume's create gave it, and the kernel resolves a ".." in it,
    // after any symlink before it, and a path that is not absolute from dockerd's working directory: /tmp/../etc binds
    // /etc. The daemon cleans the source of a bind, which the inspect shows, but not a volume's device.
    it("refuses a named volume that binds a device that is not absolute or has a '..' component, which it cannot place", () => {
      for (const [device, o] of [
        ["/tmp/../etc", "bind"], ["/srv/../var/lib/docker", "bind"], ["/tmp/../run", "rbind"], ["/srv/starlingai/data/..", "bind"],
        ["etc", "bind"], ["./etc", "bind"], ["srv/data", "bind"], [" /srv/data", "bind"], ["/tmp\\..\\etc", "bind"],
      ] as const) {
        expect(execTargetRefusal(withVolume("host-dir"), { volumes: volumesOf(volume("host-dir", { type: "none", o, device })) }), device).toBe(
          `a container with the volume host-dir, which binds ${JSON.stringify(device)}, a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell where it leads on the host`,
        );
      }
      // A component that only begins or ends in two dots is a name, and "." stays where it is.
      for (const device of ["/srv/..data", "/srv/data..", "/srv/./starlingai/data"]) {
        expect(execTargetRefusal(withVolume("data"), { volumes: volumesOf(volume("data", { type: "none", o: "bind", device })) }), device).toBeNull();
      }
    });

    // The local driver mounts a volume's type with its device and o in dockerd's namespaces when a container first uses it
    // (moby volume/local): proc is then the host's processes and its /proc/sys, sysfs the host's /sys, and devpts a
    // terminal file system mounted with the volume's own options.
    it("refuses a named volume of the type proc, sysfs or devpts, its key in any spelling and its value in any case", () => {
      const kernel = (type: string) => `a container with the volume host-fs, of the type ${JSON.stringify(type)}: a kernel file system, which the local driver mounts in dockerd's namespaces, the host's`;
      for (const [options, type] of [
        [{ type: "proc", device: "proc" }, "proc"],
        [{ type: "sysfs", device: "sysfs", o: "ro" }, "sysfs"],
        [{ type: "devpts", device: "devpts", o: "newinstance,ptmxmode=0666" }, "devpts"],
        [{ type: "PROC", device: "none" }, "PROC"],
        [{ Type: " Sysfs " }, " Sysfs "],
        // Every spelling of the key is read: which one a driver takes cannot be told.
        [{ type: "tmpfs", TYPE: "devpts", device: "tmpfs" }, "devpts"],
      ] as Array<[Record<string, string>, string]>) {
        expect(execTargetRefusal(withVolume("host-fs"), { volumes: volumesOf(volume("host-fs", options)) }), JSON.stringify(options)).toBe(kernel(type));
      }
      // As a container along a namespace chain.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...withVolume("host-fs"), Id: "b0".repeat(32), Name: "/b" };
      expect(namespaceChainStep(inspect({ PidMode: "container:b" }), "PidMode", [{ ref: "b", inspect: link, volumes: volumesOf(volume("host-fs", { type: "proc", device: "proc" })) }], OWN)).toEqual({
        refusal: `a container in the PID namespace of b, which is ${kernel("proc")} (PidMode "container:b")`,
      });
      for (const type of ["tmpfs", "nfs", "ext4", "procfs", "sysfs2", "devtmpfs-x"]) {
        expect(execTargetRefusal(withVolume("data"), { volumes: volumesOf(volume("data", { type, device: "tmpfs" })) }), type).toBeNull();
      }
    });

    // The local driver hands o to mount(2) as it is, and an overlay mounts its layers from the host's directories, in
    // dockerd's namespaces: lowerdir=/etc shows the host's /etc in the volume, and upperdir and workdir are written to.
    // The kernel resolves a relative layer from dockerd's working directory and a "..", and drops a "\" before any
    // character of a layer's path (overlayfs unescapes it): /e\tc is /etc.
    it("refuses a volume whose overlay lowerdir, upperdir or workdir would be refused as a bind source, each lowerdir entry read", () => {
      const overlay = (o: string, extra: Record<string, string> = {}) => volumesOf(volume("ovl", { type: "overlay", device: "overlay", o, ...extra }));
      for (const [volumes, reason] of [
        [overlay("lowerdir=/etc,upperdir=/srv/ovl/up,workdir=/srv/ovl/work"), "a container with a bind of the host's /etc (/etc at /x, through the lowerdir of the volume ovl)"],
        [overlay("lowerdir=/srv/ovl/a:/root/.ssh:/srv/ovl/b,upperdir=/srv/ovl/up,workdir=/srv/ovl/work"), "a container with a bind of the host's /root (/root/.ssh at /x, through the lowerdir of the volume ovl)"],
        [overlay("lowerdir=/srv/ovl/a,upperdir=/var/lib/docker/x,workdir=/srv/ovl/work"), "a container with the Docker socket or Docker's data (/var/lib/docker/x at /x, through the upperdir of the volume ovl)"],
        [overlay("lowerdir=/srv/ovl/a,upperdir=/srv/ovl/up,workdir=/proc/1"), "a container with a bind of the host's /proc (/proc/1 at /x, through the workdir of the volume ovl)"],
        [overlay("lowerdir=/"), "a container with the Docker socket or Docker's data (/ at /x, through the lowerdir of the volume ovl)"],
        // The layers a newer kernel takes one by one, the keys in any case, and o in any spelling of its key.
        [overlay("lowerdir+=/srv/ovl/a,lowerdir+=/sys/fs"), "a container with a bind of the host's /sys (/sys/fs at /x, through the lowerdir+ of the volume ovl)"],
        [overlay("lowerdir=/srv/ovl/a,datadir+=/dev"), "a container with a bind of the host's /dev (/dev at /x, through the datadir+ of the volume ovl)"],
        [overlay("ro,LowerDir=/etc"), "a container with a bind of the host's /etc (/etc at /x, through the lowerdir of the volume ovl)"],
        [overlay("lowerdir=/srv/ovl/a", { O: "lowerdir=/etc" }), "a container with a bind of the host's /etc (/etc at /x, through the lowerdir of the volume ovl)"],
        // Whatever the type: only an overlay takes these, under any name.
        [volumesOf(volume("ovl", { type: "fuse.fuse-overlayfs", o: "lowerdir=/etc" })), "a container with a bind of the host's /etc (/etc at /x, through the lowerdir of the volume ovl)"],
        [volumesOf(volume("ovl", { o: "upperdir=/root" })), "a container with a bind of the host's /root (/root at /x, through the upperdir of the volume ovl)"],
      ] as const) {
        expect(execTargetRefusal(withVolume("ovl"), { volumes }), reason).toBe(reason);
      }
      for (const [o, layer, path] of [
        ["lowerdir=etc", "lowerdir", "etc"],
        ["lowerdir=/srv/ovl/a:./etc", "lowerdir", "./etc"],
        ["lowerdir=/srv/ovl/a,upperdir=/srv/../etc,workdir=/srv/ovl/work", "upperdir", "/srv/../etc"],
        ["lowerdir=/srv/ovl/a,upperdir=/srv/ovl/up,workdir=/e\\tc", "workdir", "/e\\tc"],
        ["lowerdir=/srv/ovl/a\\:/x", "lowerdir", "/srv/ovl/a\\"],
        ["lowerdir= /etc", "lowerdir", " /etc"],
      ] as const) {
        expect(execTargetRefusal(withVolume("ovl"), { volumes: overlay(o) }), o).toBe(
          `a container with the volume ovl, whose overlay ${layer} has ${JSON.stringify(path)}, a path that is not absolute, has a ".." component or a backslash: the docker-socket-proxy cannot tell where it leads on the host`,
        );
      }
      // As a container along a namespace chain.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...withVolume("ovl"), Id: "b0".repeat(32), Name: "/b" };
      expect(namespaceChainStep(inspect({ NetworkMode: "container:b" }), "NetworkMode", [{ ref: "b", inspect: link, volumes: overlay("lowerdir=/etc") }], OWN)).toEqual({
        refusal: 'a container in the network namespace of b, which is a container with a bind of the host\'s /etc (/etc at /x, through the lowerdir of the volume ovl) (NetworkMode "container:b")',
      });
      // Layers elsewhere on the host pass, an empty entry between them ("::" sets data-only layers apart) included.
      for (const o of ["lowerdir=/srv/ovl/a:/srv/ovl/b,upperdir=/srv/ovl/up,workdir=/srv/ovl/work", "lowerdir=/srv/ovl/a::/srv/ovl/data", "ro,noatime", "lowerdir=,upperdir="]) {
        expect(execTargetRefusal(withVolume("ovl"), { volumes: overlay(o) }), o).toBeNull();
      }
    });

    // The local driver mounts a volume's device with its type in dockerd's namespaces: type=ext4 device=/dev/sda1 is a disk
    // of the host's, its files whatever the host keeps there. The kernel looks the device up as a path, a relative one
    // from dockerd's working directory, "/" under systemd (dev/sda1 is /dev/sda1), and resolves a "..".
    it("refuses a named volume whose device is a block device path, or a path it cannot place, whatever its type", () => {
      for (const [options, device] of [
        [{ type: "ext4", device: "/dev/sda1" }, "/dev/sda1"],
        [{ type: "xfs", device: "/dev/mapper/vg-data", o: "ro,noatime" }, "/dev/mapper/vg-data"],
        [{ type: "ext4", device: "/dev/disk/by-uuid/0b6f2e1c" }, "/dev/disk/by-uuid/0b6f2e1c"],
        [{ type: "btrfs", device: "//dev/nvme0n1p2" }, "//dev/nvme0n1p2"],
        [{ device: "/dev" }, "/dev"],
        // Every spelling of the key is read.
        [{ type: "ext4", device: "/srv/disk.img", Device: "/dev/sdb" }, "/dev/sdb"],
      ] as Array<[Record<string, string>, string]>) {
        expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", options)) }), JSON.stringify(options)).toBe(
          `a container with the volume host-disk, which mounts ${JSON.stringify(device)}, a block device path (/dev/...): a disk of the host's`,
        );
      }
      for (const device of ["dev/sda1", "./dev/sda1", "/srv/../dev/sda1", " /dev/sda1", "srv\\..\\dev/sda1"]) {
        expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type: "ext4", device })) }), device).toBe(
          `a container with the volume host-disk, which mounts ${JSON.stringify(device)}, a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell whether it is a block device of the host's`,
        );
      }
      // A volume that binds a device in /dev keeps the reason of a bind.
      expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type: "none", o: "bind", device: "/dev/sda1" })) })).toBe(
        "a container with a bind of the host's /dev (/dev/sda1 at /x, through the volume host-disk)",
      );
      // As a container along a namespace chain.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...withVolume("host-disk"), Id: "b0".repeat(32), Name: "/b" };
      expect(namespaceChainStep(inspect({ IpcMode: "container:b" }), "IpcMode", [{ ref: "b", inspect: link, volumes: volumesOf(volume("host-disk", { type: "ext4", device: "/dev/sda1" })) }], OWN)).toEqual({
        refusal: 'a container in the IPC namespace of b, which is a container with the volume host-disk, which mounts "/dev/sda1", a block device path (/dev/...): a disk of the host\'s (IpcMode "container:b")',
      });
      // A network share, a device name of a file system without one, and a path elsewhere pass.
      for (const options of [
        { type: "nfs", o: "addr=10.0.0.2,rw", device: ":/export/dev/x" }, { type: "cifs", o: "username=u", device: "//fileserver/dev" },
        { type: "nfs4", device: "fileserver:/dev/data" }, { type: "tmpfs", device: "tmpfs" }, { type: "ext4", device: "/srv/dev/sda1" }, { type: "ext4", device: "/devices/x" },
      ] as Array<Record<string, string>>) {
        expect(execTargetRefusal(withVolume("data"), { volumes: volumesOf(volume("data", options)) }), JSON.stringify(options)).toBeNull();
      }
    });

    // The kernel looks a volume's device up in dockerd's namespaces, the host's, and follows proc's root and cwd links of a
    // process into the files it sees (lookup_bdev): /proc/self/root/dev/sda1 is the host's /dev/sda1. A device in another
    // of the host's system directories, where a bind is refused, is refused as well.
    it("refuses a named volume whose device is a path in the host's /proc, /sys, /etc or /root, which may lead to a block device of the host's", () => {
      const inHostDir = (device: string, dir: string) =>
        `a container with the volume host-disk, which mounts ${JSON.stringify(device)}, a path in the host's ${dir}: the docker-socket-proxy cannot tell whether it leads to a block device of the host's`;
      for (const [device, dir] of [
        ["/proc/self/root/dev/sda1", "/proc"], ["/proc/1/root/dev/sda1", "/proc"], ["/proc/self/cwd/dev/sda1", "/proc"],
        ["/proc/thread-self/root/dev/nvme0n1p2", "/proc"], ["/proc/1/fd/7", "/proc"], ["//proc/./self/root/dev/sda1", "/proc"], ["/PROC/self/root/dev/sda1", "/proc"],
        ["/sys/dev/block/8:1", "/sys"], ["/etc/disk", "/etc"], ["/root/disk", "/root"],
      ] as const) {
        for (const type of ["ext4", "xfs"]) {
          expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type, device })) }), device).toBe(inHostDir(device, dir));
        }
      }
      // As a container along a namespace chain, in each of the three modes.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...withVolume("host-disk"), Id: "b0".repeat(32), Name: "/b" };
      for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
        for (const device of ["/proc/self/root/dev/sda1", "/proc/1/root/dev/sda1", "/proc/self/cwd/dev/sda1"]) {
          const volumes = volumesOf(volume("host-disk", { type: "ext4", device }));
          expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: link, volumes }], OWN), `${field} ${device}`).toEqual({
            refusal: `a container in the ${kind} namespace of b, which is ${inHostDir(device, "/proc")} (${field} "container:b")`,
          });
        }
      }
      // A volume that binds such a path keeps the reason of a bind; a path that only begins like one of them is elsewhere.
      expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type: "none", o: "bind", device: "/proc/self/root/dev/sda1" })) })).toBe(
        "a container with a bind of the host's /proc (/proc/self/root/dev/sda1 at /x, through the volume host-disk)",
      );
      for (const device of ["/procs/sda1", "/system/sda1", "/etcd/disk.img", "/rootfs/dev/sda1", "/srv/proc/self/root/dev/sda1"]) {
        expect(execTargetRefusal(withVolume("data"), { volumes: volumesOf(volume("data", { type: "ext4", device })) }), device).toBeNull();
      }
    });

    // A container with the default CAP_MKNOD may make a block device node of any of the host's disks (Docker's default
    // device rule b *:* m), and the node lies under Docker's data root: in the container's writable layer or in a plain
    // volume's _data. A volume whose device is such a node mounts that disk in dockerd's namespaces, so a device in the
    // engine's paths, as a bind source is read for them, refuses the container, with or without o=bind.
    it("refuses a named volume whose device lies in the engine's paths, where a container can make a block device node", () => {
      const inEngine = (device: string) =>
        `a container with the volume host-disk, which mounts ${JSON.stringify(device)}, a path in Docker's data, its runtime directory or its socket, or a directory above them, where a container can make a block device node: the docker-socket-proxy cannot tell whether it is a disk of the host's`;
      for (const device of [
        "/var/lib/docker/volumes/scratch/_data/sda", "/var/lib/docker/overlay2/3f9c0e/diff/tmp/sda", "/var/lib/docker/overlay2/3f9c0e/merged/tmp/sda",
        "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/42/fs/tmp/sda", "/run/docker/sda", "/var/run/docker/sda",
        "/run/containerd/sda", "/var/run/containerd/sda", "/var/run/docker.sock", "/run/user/1000/docker.sock",
        // Every spelling the device checks read: case, a doubled "/", a ".", a trailing "/", a "\" and white space after it.
        "/VAR/LIB/DOCKER/volumes/scratch/_data/sda", "//var/lib/./docker/volumes/scratch/_data/sda", "/var/lib/docker/volumes/scratch/_data/sda/",
        "/var/lib\\docker\\volumes\\scratch\\_data\\sda", "/var/lib/docker/volumes/scratch/_data/sda ",
        // The engine's paths themselves and a directory above them.
        "/var/lib/docker", "/var/lib", "/var", "/run", "/var/run", "/",
      ]) {
        for (const type of ["ext4", "xfs"]) {
          expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type, device })) }), device).toBe(inEngine(device));
        }
      }
      // Every spelling of the key is read.
      expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type: "ext4", device: "/srv/disk.img", Device: "/run/docker/sda" })) })).toBe(inEngine("/run/docker/sda"));
      // A device the check cannot place is refused as before.
      for (const device of ["var/lib/docker/volumes/scratch/_data/sda", " /var/lib/docker/volumes/scratch/_data/sda", "/srv/../var/lib/docker/volumes/scratch/_data/sda"]) {
        expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type: "ext4", device })) }), device).toBe(
          `a container with the volume host-disk, which mounts ${JSON.stringify(device)}, a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell whether it is a block device of the host's`,
        );
      }
      // As a container along a namespace chain, in each of the three modes.
      const OWN = { selfId: "e5".repeat(6), self: { Id: "e5".repeat(32), Name: "/starlingai-docker-socket-proxy-1" } };
      const link = { ...withVolume("host-disk"), Id: "b0".repeat(32), Name: "/b" };
      for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
        for (const device of ["/var/lib/docker/volumes/scratch/_data/sda", "/var/lib/docker/overlay2/3f9c0e/diff/tmp/sda", "/run/docker/sda"]) {
          const volumes = volumesOf(volume("host-disk", { type: "ext4", device }));
          expect(namespaceChainStep(inspect({ [field]: "container:b" }), field, [{ ref: "b", inspect: link, volumes }], OWN), `${field} ${device}`).toEqual({
            refusal: `a container in the ${kind} namespace of b, which is ${inEngine(device)} (${field} "container:b")`,
          });
        }
      }
      // A volume that binds such a path keeps the reason of a bind; a path that only begins like one of them is elsewhere.
      expect(execTargetRefusal(withVolume("host-disk"), { volumes: volumesOf(volume("host-disk", { type: "none", o: "bind", device: "/var/lib/docker/volumes/scratch/_data" })) })).toBe(
        "a container with the Docker socket or Docker's data (/var/lib/docker/volumes/scratch/_data at /x, through the volume host-disk)",
      );
      for (const device of [
        "/var/lib/dockerd/sda", "/var/lib/docker-data/sda", "/var/libs/docker/sda", "/srv/var/lib/docker/sda", "/run/user/1000/disk.img",
        "/run/desktop/mnt/host/f/StarlingAI/disk.img",
      ]) {
        expect(execTargetRefusal(withVolume("data"), { volumes: volumesOf(volume("data", { type: "ext4", device })) }), device).toBeNull();
      }
    });

    it("passes a named volume that binds another host path, one that binds none, and one of no driver options", () => {
      for (const options of [
        null, {}, { type: "none", o: "bind", device: "/srv/starlingai/data" }, { type: "none", o: "bind", device: "/run/desktop/mnt/host/f/StarlingAI/data" },
        { type: "tmpfs", device: "tmpfs", o: "size=100m" }, { type: "nfs", o: "addr=10.0.0.2,rw", device: ":/export" }, { type: "none", device: "/srv/starlingai/data" }, { o: "bind" },
      ] as Array<Record<string, string> | null>) {
        expect(execTargetRefusal(withVolume("data", "/etc/data"), { volumes: volumesOf(volume("data", options)) }), JSON.stringify(options)).toBeNull();
      }
    });

    it("fails closed for a named volume whose inspect it is not given, and names the volumes to inspect", () => {
      expect(execTargetRefusal(withVolume("data"))).toBe("a container with the volume data, which the docker-socket-proxy has not inspected");
      expect(execTargetRefusal(withVolume("data"), { volumes: volumesOf(volume("other")) })).toBe("a container with the volume data, which the docker-socket-proxy has not inspected");
      // An answer that is no JSON object, as the server hands on a 200 whose body it cannot parse.
      expect(execTargetRefusal(withVolume("data"), { volumes: new Map([["data", null]]) })).toBe("a container with the volume data, whose inspect the docker-socket-proxy cannot read");
      // Each once, from HostConfig.Binds, HostConfig.Mounts and the inspect's Mounts; a host path and an anonymous volume's empty Source are none.
      expect(volumeNamesOf(inspect(
        { Binds: ["vol-a:/a", "/srv/x:/x", "F:\\data:/f", "vol-b:/b:ro"], Mounts: [{ Type: "volume", Source: "vol-c", Target: "/c" }, { Type: "volume", Source: "", Target: "/anon" }, { Type: "bind", Source: "/srv/y", Target: "/y" }] },
        [
          { Type: "volume", Name: "vol-a", Source: "/var/lib/docker/volumes/vol-a/_data", Destination: "/a" },
          { Type: "volume", Name: "f00d", Source: "/var/lib/docker/volumes/f00d/_data", Destination: "/anon" },
          { Type: "bind", Source: "/srv/x", Destination: "/x" },
        ],
      ))).toEqual(["vol-a", "vol-b", "vol-c", "f00d"]);
      expect(volumeNamesOf(null)).toEqual([]);
    });

    it("holds for every container along a namespace chain, with the volumes of each", () => {
      const SELF_ID = "e5".repeat(32);
      const OWN = { selfId: SELF_ID.slice(0, 12), self: { Id: SELF_ID, Name: "/starlingai-docker-socket-proxy-1" } };
      for (const [field, kind] of [["PidMode", "PID"], ["IpcMode", "IPC"], ["NetworkMode", "network"]] as const) {
        const target = inspect({ [field]: "container:b" });
        const link = (hostConfig: Record<string, unknown>, mounts: unknown[] = []) => ({ ...inspect(hostConfig, mounts, "b0".repeat(32)), Name: "/b" });
        for (const [held, reason] of [
          [link({ MaskedPaths: [] }), "a container with systempaths unconfined (MaskedPaths [])"],
          [link({ SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ALLOW"}'] }), 'a container with a seccomp profile that allows every system call (defaultAction "SCMP_ACT_ALLOW")'],
          [link({ SecurityOpt: ["seccomp={}"] }), "a container with a seccomp profile without a defaultAction, which turns seccomp off (SecurityOpt seccomp=)"],
          [link({ SecurityOpt: ['seccomp={"defaultErrnoRet":1}'] }), "a container with a seccomp profile without a defaultAction, which turns seccomp off (SecurityOpt seccomp=)"],
          [link({ SecurityOpt: ["label:disable"] }), 'a container with SELinux labels disabled (SecurityOpt "label:disable")'],
          [link({ DeviceCgroupRules: ["b *:* rwm"] }), 'a container with device cgroup rules (DeviceCgroupRules ["b *:* rwm"])'],
          [link({ Binds: ["host-dir:/x"] }), "a container with the volume host-dir, which the docker-socket-proxy has not inspected"],
        ] as const) {
          expect(namespaceChainStep(target, field, [{ ref: "b", inspect: held }], OWN), `${field} ${reason}`).toEqual({ refusal: `a container in the ${kind} namespace of b, which is ${reason} (${field} "container:b")` });
        }
        const volumes = volumesOf(volume("host-dir", { type: "none", o: "bind", device: "/sys" }));
        expect(namespaceChainStep(target, field, [{ ref: "b", inspect: link({ Binds: ["host-dir:/x"] }), volumes }], OWN), field).toEqual({
          refusal: `a container in the ${kind} namespace of b, which is a container with a bind of the host's /sys (/sys at /x, through the volume host-dir) (${field} "container:b")`,
        });
        const dotdot = volumesOf(volume("host-dir", { type: "none", o: "bind", device: "/tmp/../etc" }));
        expect(namespaceChainStep(target, field, [{ ref: "b", inspect: link({ Binds: ["host-dir:/x"] }), volumes: dotdot }], OWN), field).toEqual({
          refusal: `a container in the ${kind} namespace of b, which is a container with the volume host-dir, which binds "/tmp/../etc", a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell where it leads on the host (${field} "container:b")`,
        });
        expect(namespaceChainStep(target, field, [{ ref: "b", inspect: link({ Binds: ["data:/x"] }), volumes: volumesOf(volume("data")) }], OWN), field).toEqual({});
      }
    });
  });

  it("refuses a bind of the host's /etc, /root, /proc, /sys or /dev, of a path inside them, or of a directory above them", () => {
    for (const source of ["/etc", "/etc/shadow", "/root", "/root/.ssh", "/proc", "/proc/1/root", "/sys", "/sys/fs/cgroup", "/dev", "/dev/sda", "/dev/null", "/etc/", "//proc//1"]) {
      const dir = /^\/+(etc|root|proc|sys|dev)/.exec(source)![1];
      const reason = new RegExp(`^a container with a bind of the host's /${dir} \\(`);
      expect(execTargetRefusal(inspect({ Binds: [`${source}:/host:ro`] })), source).toMatch(reason);
      expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: source, Destination: "/host" }])), source).toMatch(reason);
      expect(execTargetRefusal(inspect({ Mounts: [{ Type: "bind", Source: source, Target: "/host" }] })), source).toMatch(reason);
    }
    expect(execTargetRefusal(inspect({ Binds: ["/etc:/host-etc:ro"] }))).toBe("a container with a bind of the host's /etc (/etc at /host-etc)");
    // The directory above them all, /, holds the engine as well, and is refused as such.
    expect(execTargetRefusal(inspect({ Binds: ["/:/host:ro"] }))).toMatch(/Docker socket/);
  });

  it("allows a bind of another host path, one at a target in /etc, and a volume or tmpfs there", () => {
    for (const source of ["/etcd-data", "/rootfs", "/procs", "/system", "/devices", "/srv/etc", "/home/u/root", "/srv/starlingai/docker/searxng/settings.yml"]) {
      expect(execTargetRefusal(inspect({ Binds: [`${source}:/etc/x:ro`] })), source).toBeNull();
      expect(execTargetRefusal(inspect({}, [{ Type: "bind", Source: source, Destination: "/etc/x" }])), source).toBeNull();
    }
    // The volumes as the daemon's inspect of each tells: local, no driver options.
    const volumes = new Map(["conf", "etc"].map((name) => [name, { Name: name, Driver: "local", Options: null }]));
    expect(execTargetRefusal(inspect({}, [
      { Type: "volume", Name: "conf", Source: "/var/lib/docker/volumes/conf/_data", Destination: "/etc/conf" },
      { Type: "tmpfs", Source: "", Destination: "/dev/shm" },
    ]), { volumes })).toBeNull();
    expect(execTargetRefusal(inspect({ Binds: ["conf:/etc/conf"], Mounts: [{ Type: "volume", Source: "etc", Target: "/data" }] }), { volumes })).toBeNull();
  });

  it("allows an ordinary container: a workspace bind, a named volume, tmpfs, another container's network, NET_RAW added", () => {
    expect(execTargetRefusal(inspect())).toBeNull();
    expect(execTargetRefusal(inspect(
      { Binds: ["/run/desktop/mnt/host/f/StarlingAI:/workspace:ro", "gc-workspace:/data"], Tmpfs: { "/workspace/.starlingai": "ro,size=4k" }, NetworkMode: "container:abc", CapAdd: ["NET_RAW"] },
      [
        { Type: "bind", Source: "/run/desktop/mnt/host/f/StarlingAI", Destination: "/workspace" },
        { Type: "volume", Name: "gc-workspace", Source: "/var/lib/docker/volumes/gc-workspace/_data", Destination: "/data" },
        { Type: "tmpfs", Source: "", Destination: "/run" },
      ],
    ), { volumes: new Map([["gc-workspace", { Name: "gc-workspace", Driver: "local", Options: null }]]) })).toBeNull();
  });

  it("refuses what is no container's inspect", () => {
    expect(execTargetRefusal(null)).toMatch(/no container/);
    expect(execTargetRefusal([])).toMatch(/no container/);
    expect(execTargetRefusal({ ...inspect(), Id: "abc" })).toMatch(/no container/);
  });
});

/**
 * Every container the gateway runs binds a path in the checkout, and the gateway's own guard of its
 * `docker run`s (tools/docker-safety.ts) takes none from a system directory of the host.
 */
describe("workspaceMountSourceWarning — the start says when the checkout lies where the gateway runs no container", () => {
  const REFUSED = ["/etc", "/root", "/proc", "/sys", "/boot", "/dev"];

  it("warns for a checkout in one of the directories the gateway's guard refuses, naming it", () => {
    for (const dir of REFUSED) {
      for (const source of [dir, `${dir}/starlingai`]) {
        expect(workspaceMountSourceWarning(source), source).toBe(
          `The checkout is in the host's ${dir} (${source}), and the gateway runs no container with a folder from there: every shell command, script, git call and served app fails with "bind mount of a sensitive host path". Move the checkout out of /etc, /root, /proc, /sys, /boot and /dev.`,
        );
        const run = () => assertSafeDockerRunArgs(["run", "--rm", "-v", `${source}/workspace:/workspace`, "starlingai/sandbox:latest"], "shell");
        expect(run, source).toThrow(/bind mount of a sensitive host path/);
      }
    }
  });

  it("is silent for any other checkout, a drive path and Docker Desktop's form of one among them", () => {
    for (const source of ["/srv/starlingai", "/home/u/starlingai", "/rootfs/x", "/run/desktop/mnt/host/f/StarlingAI", "F:\\StarlingAI"]) {
      expect(workspaceMountSourceWarning(source), source).toBeNull();
      expect(() => assertSafeDockerRunArgs(["run", "--rm", "-v", `${source}/workspace:/workspace`, "starlingai/sandbox:latest"], "shell"), source).not.toThrow();
    }
    expect(workspaceMountSourceWarning("")).toBeNull();
    expect(workspaceMountSourceWarning(undefined)).toBeNull();
  });

  it("warns for a checkout on a Windows network path, which the proxy takes no bind from", () => {
    for (const source of ["\\\\wsl.localhost\\Ubuntu\\home\\u\\starlingai", "\\\\wsl$\\Ubuntu\\srv\\starlingai", "\\\\nas\\share\\starlingai"]) {
      expect(isAllowedBindSource(`${source}\\workspace`, parseAllowedPrefixes(source)), source).toBe(false);
      expect(workspaceMountSourceWarning(source), source).toBe(
        `The checkout is on a network path (${source}), and the docker-socket-proxy lets no container have a folder from there: every shell command, script, git call and served app fails. Move it to a local drive such as C:. To keep it inside WSL, start it there, with a Docker Engine that is installed there too.`,
      );
    }
  });

  // Docker Desktop's command line in WSL and its engine name one folder differently: with either name for both,
  // the gateway's containers got no workspace.
  it("gives the engine its own name for a folder on a Windows drive inside WSL, and says so when it has none", () => {
    expect(workspaceMountSource("/mnt/f/StarlingAI", true)).toBe("/run/desktop/mnt/host/f/StarlingAI");
    expect(wslFolderWarning("/mnt/f/StarlingAI", true)).toBeNull();
    // A Docker Engine of its own, in WSL or on a Linux with a disk at /mnt/d, has the folder as it is.
    for (const folder of ["/mnt/d/starlingai", "/home/u/starlingai", "F:\\StarlingAI"]) {
      expect([workspaceMountSource(folder, false), wslFolderWarning(folder, false)], folder).toEqual([folder, null]);
    }
    for (const folder of ["/home/u/starlingai", "/mnt/wsl/starlingai"]) {
      expect(workspaceMountSource(folder, true)).toBe(folder);
      expect(wslFolderWarning(folder, true)).toContain(`in the file system of WSL (${folder})`);
    }
  });

  it("is given by sai start and by start.sh once they have set the workspace mount source", () => {
    const root = new URL("../../../../", import.meta.url);
    const sai = readFileSync(new URL("scripts/sai.mjs", root), "utf8").replace(/\r\n/g, "\n");
    expect(sai).toContain('import { workspaceMountSource, workspaceMountSourceWarning, wslFolderWarning } from "./workspace-mount-warning.mjs";');
    expect(sai).toMatch(/process\.env\.SAI_WORKSPACE_MOUNT_SOURCE = workspaceMountSource\(process\.cwd\(\), desktopFromWsl\);\n.*\n\s*const workspaceWarning = workspaceMountSourceWarning\(process\.env\.SAI_WORKSPACE_MOUNT_SOURCE\) \?\? wslFolderWarning\(process\.cwd\(\), desktopFromWsl\);\n\s*if \(workspaceWarning\) warn\(workspaceWarning\);/);
    const launcher = readFileSync(new URL("start.sh", root), "utf8").replace(/\r\n/g, "\n");
    const pattern = REFUSED.map((dir) => `${dir}/*`).join("|");
    expect(launcher).toMatch(new RegExp(`export SAI_WORKSPACE_MOUNT_SOURCE="\\$PWD"\\n(?:#.*\\n)*if [^]*?\\nfi\\n(?:#.*\\n)*case "\\$PWD/" in\\n\\s*${pattern.replace(/[|*]/g, "\\$&")}\\)\\n\\s*warn `));
    // start.ps1 runs on Windows, where only a network path is refused.
    const windows = readFileSync(new URL("start.ps1", root), "utf8").replace(/\r\n/g, "\n");
    expect(windows).toMatch(/\$env:SAI_WORKSPACE_MOUNT_SOURCE = \$PSScriptRoot\n(?:#.*\n)*if \(\$PSScriptRoot -match '\^\\\\\\\\'\) \{\n\s*Warn /);
  });
});

describe("containerRefOf and retargetContainerPath — the exec or attach goes to the container that was inspected", () => {
  const ID = "c3".repeat(32);

  it("reads the container reference of an exec-create or attach path", () => {
    expect(containerRefOf("/containers/starlingai-docker-socket-proxy-1/exec")).toBe("starlingai-docker-socket-proxy-1");
    expect(containerRefOf("/containers/abc123/attach")).toBe("abc123");
    expect(containerRefOf("/containers/create")).toBeNull();
  });

  it("names the container by its full Id and keeps the API version and the query", () => {
    expect(retargetContainerPath("/v1.55/containers/starlingai-docker-socket-proxy-1/exec", ID)).toBe(`/v1.55/containers/${ID}/exec`);
    expect(retargetContainerPath("/v1.55/containers/ab/attach?stream=1&stdin=1&stdout=1", ID)).toBe(`/v1.55/containers/${ID}/attach?stream=1&stdin=1&stdout=1`);
    expect(retargetContainerPath("/containers/x/./exec", ID)).toBe(`/containers/${ID}/exec`);
    expect(() => retargetContainerPath("/v1.55/containers/x/exec", "x")).toThrow(/not a container Id/);
  });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// A connected TCP socket pair on loopback: [remote end we drive, local end handed to the proxy].
function socketPair(): Promise<[net.Socket, net.Socket]> {
  return new Promise((resolve, reject) => {
    let a: net.Socket;
    const srv = net.createServer((serverSide) => { srv.close(); resolve([a, serverSide]); });
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { a = net.connect((srv.address() as net.AddressInfo).port, "127.0.0.1"); });
  });
}

/**
 * Fake dockerd that answers the first chunk with `reply` (possibly nothing) and then closes its write
 * side, as dockerd does for a `Connection: close` request, while it waits for the proxy to close the
 * connection. `proxyClosed` says whether the proxy did within two seconds.
 */
function closingDaemon(reply: string): Promise<{ srv: net.Server; connect: () => net.Socket; proxyClosed: Promise<boolean> }> {
  let reportClosed: (closed: boolean) => void = () => {};
  const proxyClosed = new Promise<boolean>((resolve) => { reportClosed = resolve; });
  const srv = net.createServer({ allowHalfOpen: true }, (sock) => {
    const timer = setTimeout(() => { reportClosed(false); sock.destroy(); }, 2000);
    sock.on("error", () => { /* the proxy may reset instead */ });
    sock.once("data", () => sock.end(reply));
    sock.on("end", () => { clearTimeout(timer); reportClosed(true); });
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => {
    const port = (srv.address() as net.AddressInfo).port;
    // As the proxy opens its daemon connection: half-open, so a FIN from the daemon ends nothing on its own.
    resolve({ srv, connect: () => net.connect({ port, host: "127.0.0.1", allowHalfOpen: true }), proxyClosed });
  }));
}

/** Everything the remote end receives until the proxy ends the connection (or two seconds pass). */
function readUntilEnd(sock: net.Socket): Promise<{ got: string; ended: boolean }> {
  return new Promise((resolve) => {
    let got = "";
    const timer = setTimeout(() => resolve({ got, ended: false }), 2000);
    sock.on("data", (d) => { got += d.toString("latin1"); });
    sock.on("end", () => { clearTimeout(timer); resolve({ got, ended: true }); });
  });
}

/**
 * Every forwarded request closes its daemon connection once the daemon is done (found 2026-10-08).
 * The proxy opens that connection half-open, so the daemon's FIN ended only the client: each request
 * left a socket behind, and the compose healthcheck alone (a GET /_ping every 15 s) had the proxy
 * OOM-killed at its 128m limit in about three days.
 */
describe("toDaemon — the daemon connection is closed after its response", () => {
  it("relays the response to the client and then closes its own side of the daemon connection", async () => {
    const daemon = await closingDaemon("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK");
    const [remote, clientSide] = await socketPair();
    try {
      const response = readUntilEnd(remote);
      toDaemon(clientSide, [Buffer.from("GET /v1.55/_ping HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n", "latin1")], daemon.connect);
      expect(await response).toEqual({ got: "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK", ended: true });
      expect(await daemon.proxyClosed).toBe(true);
    } finally {
      remote.destroy();
      clientSide.destroy();
      daemon.srv.close();
    }
  });
});

describe("spliceHijack — pipelined-request smuggling blocked, real hijack preserved", () => {
  // Fake dockerd that records everything it receives; `respond(sock)` fires on the first chunk.
  function makeDaemon(respond: (sock: net.Socket) => void): Promise<{ srv: net.Server; port: number; received: Buffer[]; }> {
    const received: Buffer[] = [];
    const srv = net.createServer((sock) => {
      let answered = false;
      sock.on("data", (d: Buffer) => { received.push(d); if (!answered) { answered = true; respond(sock); } });
    });
    return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, port: (srv.address() as net.AddressInfo).port, received })));
  }

  const headersOf = (rawHead: Buffer) =>
    parseRequestHead(rawHead.slice(0, rawHead.indexOf("\r\n\r\n")).toString("latin1")).headers;

  const SMUGGLED =
    "POST /v1.45/containers/create HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 62\r\n\r\n" +
    '{"Image":"x","HostConfig":{"Privileged":true,"Binds":["/:/h"]}}';

  it("drops a request pipelined after a non-hijacking exec-start (Detach:true → 200)", async () => {
    const daemon = await makeDaemon((sock) => {
      sock.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 0\r\n\r\n");
      sock.end();
    });
    const [, clientSide] = await socketPair();
    const rawHead = Buffer.from(
      `POST /v1.45/exec/${"a".repeat(64)}/start HTTP/1.1\r\nHost: docker\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n`,
      "latin1",
    );
    const rest = Buffer.from('{"Detach":true}' + SMUGGLED, "latin1");
    spliceHijack(clientSide, headersOf(rawHead), rawHead, rest, () => net.connect(daemon.port, "127.0.0.1"));
    await sleep(200);
    const got = Buffer.concat(daemon.received).toString("latin1");
    expect(got).toContain("/exec/");             // the exec-start itself is forwarded
    expect(got).toContain('{"Detach":true}');    // with exactly its declared body
    expect(got).not.toContain("containers/create"); // the smuggled 2nd request never reaches the daemon
    expect(got).not.toContain("Privileged");
    daemon.srv.close();
  });

  it("bounds the forwarded body to Content-Length even when the client over-sends", async () => {
    const daemon = await makeDaemon((sock) => { sock.write("HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 0\r\n\r\n"); sock.end(); });
    const [, clientSide] = await socketPair();
    const rawHead = Buffer.from(
      `POST /v1.45/exec/${"c".repeat(64)}/start HTTP/1.1\r\nHost: docker\r\nContent-Length: 2\r\n\r\n`,
      "latin1",
    );
    // Body is "{}" (2 bytes); everything after is a smuggled create the daemon must never see.
    const rest = Buffer.from("{}" + SMUGGLED, "latin1");
    spliceHijack(clientSide, headersOf(rawHead), rawHead, rest, () => net.connect(daemon.port, "127.0.0.1"));
    await sleep(200);
    const got = Buffer.concat(daemon.received).toString("latin1");
    expect(got).not.toContain("containers/create");
    daemon.srv.close();
  });

  it("splices both directions on a real hijack (101 UPGRADED): stdin reaches the daemon, stream reaches the client", async () => {
    let daemonSock: net.Socket | undefined;
    const daemon = await makeDaemon((sock) => {
      daemonSock = sock;
      sock.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    });
    const [attacker, clientSide] = await socketPair();
    const clientChunks: Buffer[] = [];
    attacker.on("data", (d: Buffer) => clientChunks.push(d));
    const rawHead = Buffer.from(
      `POST /v1.45/exec/${"b".repeat(64)}/start HTTP/1.1\r\nHost: docker\r\nUpgrade: tcp\r\nConnection: Upgrade\r\nContent-Type: application/json\r\nContent-Length: 16\r\n\r\n`,
      "latin1",
    );
    spliceHijack(clientSide, headersOf(rawHead), rawHead, Buffer.from('{"Detach":false}', "latin1"), () => net.connect(daemon.port, "127.0.0.1"));
    await sleep(120);
    expect(Buffer.concat(clientChunks).toString("latin1")).toContain("101 UPGRADED");
    // Post-upgrade the connection is a raw stream: stdin must now flow client→daemon.
    attacker.write("STDIN_PAYLOAD");
    await sleep(120);
    expect(Buffer.concat(daemon.received).toString("latin1")).toContain("STDIN_PAYLOAD");
    // ...and daemon→client output must flow.
    daemonSock?.write("STREAMED_OUT");
    await sleep(120);
    expect(Buffer.concat(clientChunks).toString("latin1")).toContain("STREAMED_OUT");
    daemon.srv.close();
  });

  it("closes the daemon connection when the daemon hangs up before a complete response head", async () => {
    const daemon = await closingDaemon("HTTP/1.1 200 OK\r\n");
    const [remote, clientSide] = await socketPair();
    try {
      const response = readUntilEnd(remote);
      const rawHead = Buffer.from(
        `POST /v1.45/exec/${"d".repeat(64)}/start HTTP/1.1\r\nHost: docker\r\nUpgrade: tcp\r\nConnection: Upgrade\r\nContent-Type: application/json\r\nContent-Length: 16\r\n\r\n`,
        "latin1",
      );
      spliceHijack(clientSide, headersOf(rawHead), rawHead, Buffer.from('{"Detach":false}', "latin1"), daemon.connect);
      expect((await response).ended).toBe(true);
      expect(await daemon.proxyClosed).toBe(true);
    } finally {
      remote.destroy();
      clientSide.destroy();
      daemon.srv.close();
    }
  });
});
