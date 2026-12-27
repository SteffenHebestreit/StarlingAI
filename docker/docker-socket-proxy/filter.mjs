/**
 * Pure request-filtering logic for the docker-socket proxy (no I/O — unit-tested).
 * server.mjs wires these into the HTTP server + hijack tunnel.
 */
import { isAllowedBindSource, isHostPath, isVolumeName, normPath } from "./bind-policy.mjs";

/** Strip the /v1.NN API-version prefix and canonicalize the path for routing. */
export function normalizeApiPath(rawPath) {
  let p = String(rawPath || "/").split("?")[0];
  p = p.replace(/^\/v\d+\.\d+/, "");
  const parts = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { parts.pop(); continue; }
    parts.push(seg);
  }
  return "/" + parts.join("/");
}

const ID = "[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}";
const EXECID = "[0-9a-fA-F]{64}";

// Hop-by-hop headers + framing headers we always regenerate; never relayed verbatim.
const STRIP_REQUEST_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length",
]);

/** The first line of a request as the docker CLI sends it: a method, a target and the version, one space between them. */
const REQUEST_LINE = /^[A-Z]+ [\x21-\x7e]+ HTTP\/1\.[01]$/;

/** The name of a header: an HTTP token. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Why a request head (the text before the blank line) is refused unread, or null. The daemon gets the
 * head of an attach and of an exec-start as it came, and the headers of every other request, so the
 * proxy and the daemon have to see the same lines and the same end of the body in it. Where they did
 * not, the rest was a second request to the daemon that nothing had checked: Go ends a line at a bare
 * LF too, so a header's value could hide a whole POST /containers/create behind one, and it takes a
 * chunked body over the Content-Length beside it, and a Content-Length continued on a folded line.
 * Refused, as the docker CLI sends none of it: a first line of another form, a control character in a
 * header (a CR or LF outside a CRLF among them), a folded line, a line that is no header, any
 * Transfer-Encoding, and a Content-Length given twice or not in plain digits.
 */
export function requestHeadRefusal(headText) {
  const [requestLine, ...headerLines] = String(headText).split("\r\n");
  if (!REQUEST_LINE.test(requestLine)) return "the first line is not a method, a target and HTTP/1.1 with one space between them";
  let lengths = 0;
  for (const line of headerLines) {
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) return "a header has a control character, a line break on its own among them, at which the daemon may end the line";
    if (/^[ \t]/.test(line)) return "a header goes on in a second line, which the daemon joins to the first";
    const colon = line.indexOf(":");
    const name = line.slice(0, Math.max(colon, 0));
    if (!HEADER_NAME.test(name)) return "a line of it is no header";
    if (/^transfer-encoding$/i.test(name)) return "it has a Transfer-Encoding: the length of a body is given as its Content-Length alone";
    if (/^content-length$/i.test(name) && (++lengths > 1 || !/^[ \t]*\d{1,15}[ \t]*$/.test(line.slice(colon + 1)))) {
      return "its Content-Length is given twice or is no plain number";
    }
  }
  return null;
}

/** Parse an HTTP/1.1 request head (the text before the blank line) into
 *  { method, rawPath, headers:[[name,value],…] }. Header names keep original case;
 *  callers compare case-insensitively via headerValue(). */
export function parseRequestHead(headText) {
  const lines = String(headText).split("\r\n");
  const start = (lines[0] || "").split(" ");
  const method = (start[0] || "GET").toUpperCase();
  const rawPath = start[1] || "/";
  const headers = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const ci = line.indexOf(":");
    if (ci === -1) continue;
    headers.push([line.slice(0, ci).trim(), line.slice(ci + 1).trim()]);
  }
  return { method, rawPath, headers };
}

/** Case-insensitive header lookup over the [[name,value]] list. */
export function headerValue(headers, name) {
  const n = name.toLowerCase();
  for (const [k, v] of headers) if (k.toLowerCase() === n) return v;
  return undefined;
}

/**
 * Rebuild a canonical request head for a NON-hijack request forwarded to the
 * daemon: strips hop-by-hop/framing headers, forces `Connection: close` (one
 * request per connection so every request is inspected — no keep-alive pipelining
 * past the proxy), and sets Content-Length/Content-Type when a body is attached.
 * Hijack requests (attach/exec-start) are NOT rebuilt — their original head is
 * replayed verbatim so the daemon still sees Connection: Upgrade / Upgrade: tcp.
 */
export function buildRequestHead(method, rawPath, headers, { contentLength = null, contentType = null } = {}) {
  const out = [`${method} ${rawPath} HTTP/1.1`];
  for (const [k, v] of headers) {
    const lk = k.toLowerCase();
    if (STRIP_REQUEST_HEADERS.has(lk)) continue;
    if (contentType != null && lk === "content-type") continue;
    out.push(`${k}: ${v}`);
  }
  out.push("Connection: close");
  if (contentType != null) out.push(`Content-Type: ${contentType}`);
  if (contentLength != null) out.push(`Content-Length: ${contentLength}`);
  return out.join("\r\n") + "\r\n\r\n";
}

const PASS_ROUTES = [
  ["HEAD", /^\/_ping$/], ["GET", /^\/_ping$/],
  ["GET", /^\/version$/],
  ["GET", /^\/containers\/json$/],
  ["GET", new RegExp(`^/containers/${ID}/json$`)],
  ["GET", new RegExp(`^/containers/${ID}/logs$`)],
  ["GET", new RegExp(`^/exec/${EXECID}/json$`)],
  ["GET", new RegExp(`^/images/${ID}/json$`)],
  ["GET", /^\/images\/json$/],
  ["POST", new RegExp(`^/containers/${ID}/start$`)],
  ["POST", new RegExp(`^/containers/${ID}/wait$`)],
  ["POST", new RegExp(`^/containers/${ID}/stop$`)],
  ["POST", new RegExp(`^/containers/${ID}/kill$`)],
  ["POST", new RegExp(`^/containers/${ID}/resize$`)],
  ["POST", new RegExp(`^/exec/${EXECID}/resize$`)],
  ["DELETE", new RegExp(`^/containers/${ID}$`)],
];

export const isPassRoute = (method, p) => PASS_ROUTES.some(([m, re]) => m === method && re.test(p));
export const isCreateRoute = (method, p) => method === "POST" && /^\/containers\/create$/.test(p);
export const isExecCreateRoute = (method, p) => method === "POST" && new RegExp(`^/containers/${ID}/exec$`).test(p);
export const isImagePullRoute = (method, p) => method === "POST" && /^\/images\/create$/.test(p);
export const isAttachRoute = (method, p) => method === "POST" && new RegExp(`^/containers/${ID}/attach$`).test(p);
export const isExecStartRoute = (method, p) => method === "POST" && new RegExp(`^/exec/${EXECID}/start$`).test(p);

/** A host/container/ns namespace value that would share the host's namespace or
 *  join another container's — the escape shape for Pid/Ipc/Uts/Userns/Cgroup/Network modes. */
const HOST_NS_VALUE = (v) => /^host$/i.test(v) || /^container:/i.test(v) || /^ns:/i.test(v);

/** Split a `SRC:DST[:OPTS]` bind string into {src, opts}, correctly handling
 *  Windows drive-letter sources/targets whose colon is NOT a field separator
 *  (`C:\foo:/dst:ro`). A naive split(":") would take "C" as the source and let
 *  `C:\Windows` or `F:\...\.env` slip through as a harmless "volume name". */
export function splitBindEntry(b) {
  const { src, opts } = parseBindEntry(b);
  return { src, opts };
}

/** splitBindEntry with the target too: `SRC:DST[:OPTS]` as {src, dst, opts}. */
export function parseBindEntry(b) {
  const s = String(b);
  const takePath = (str) => {
    const drive = /^([A-Za-z]:[\\/][^:]*)(?::([\s\S]*))?$/.exec(str);
    if (drive) return [drive[1], drive[2] ?? ""];
    const i = str.indexOf(":");
    return i < 0 ? [str, ""] : [str.slice(0, i), str.slice(i + 1)];
  };
  const [src, afterSrc] = takePath(s);
  const [dst, opts] = takePath(afterSrc); // afterSrc = DST[:OPTS]
  return { src, dst, opts };
}

/** Fold an object's own keys to a lowercase-keyed map (last-write-wins, mirroring
 *  Go's case-insensitive JSON). Non-objects → null. */
export function foldKeys(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const out = {};
  for (const k of Object.keys(obj)) out[k.toLowerCase()] = obj[k];
  return out;
}

/** A field name as Docker's are: printable ASCII. */
const ASCII_FIELD = /^[\x20-\x7e]*$/;

/**
 * foldKeys for an object of a request that the daemon decodes into a struct, refusing a key outside
 * printable ASCII. Go's encoding/json matches a key to a field case-insensitively under Unicode
 * folding, the upper case of the lower case, so "ſ" (U+017F) is an "s" and "ı" (U+0131) an "i";
 * toLowerCase keeps both, so "Bindſ" passed here as an unknown field and the daemon read it as
 * Binds. No field name of Docker's is outside ASCII, and the docker CLI sends none. `where` names
 * the object in the reason. The keys of a map (labels, driver options) are no field names: foldKeys.
 * Refused as well, in any case: `__proto__`, which would become the prototype of the folded object, so
 * that a check found a field there ({"__proto__":{"type":"json-file"}} in LogConfig) the daemon does not get.
 */
export function foldFields(obj, where) {
  const folded = foldKeys(obj);
  if (folded === null) return null;
  for (const k of Object.keys(obj)) {
    if (!ASCII_FIELD.test(k)) {
      const shown = JSON.stringify(k).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
      throw new Error(`${where} has a field name outside ASCII, which the daemon may read as another field: ${shown}`);
    }
    if (k.toLowerCase() === "__proto__") throw new Error(`${where} has a field named ${JSON.stringify(k)}, which is no field of Docker's`);
  }
  return folded;
}

/**
 * A Mounts entry (`m`, its fields case-folded) rebuilt with its option structs folded too, so the
 * daemon reads one value per field, the one checked: Go decodes a second case variant of a struct
 * field into the first, keeping the fields the second leaves out (a volume's driver options, a
 * bind's propagation). The labels and the driver options are maps and keep their keys.
 */
function rebuildMount(m) {
  const out = { ...m };
  for (const [key, where] of [["bindoptions", "Mounts BindOptions"], ["tmpfsoptions", "Mounts TmpfsOptions"]]) {
    if (m[key] != null) out[key] = foldFields(m[key], where) ?? m[key];
  }
  if (m.volumeoptions != null) {
    const vo = foldFields(m.volumeoptions, "Mounts VolumeOptions");
    if (vo && vo.driverconfig != null) vo.driverconfig = foldFields(vo.driverconfig, "Mounts VolumeOptions.DriverConfig") ?? vo.driverconfig;
    out.volumeoptions = vo ?? m.volumeoptions;
  }
  return out;
}

/** The log drivers a create may name: those that keep a container's output on the host. */
export const LOG_DRIVERS = Object.freeze(["json-file", "local", "none"]);

/**
 * Throws when `value`, the volume driver a create names at `where`, is another than the local one,
 * or none (empty, null or absent: the daemon's local driver). Names compared exactly, as the daemon
 * looks a driver up.
 */
function volumeDriverRefusal(value, where) {
  if (value == null || value === "" || value === "local") return;
  if (typeof value !== "string") throw new Error(`${where} must be a string`);
  throw new Error(`${where} not allowed: ${JSON.stringify(value)} (only the local volume driver, which keeps the volume on the host)`);
}

/**
 * Validate + rebuild a canonical HostConfig; throws a refusal reason.
 *
 * Model: DENY-LIST the enumerable container-escape vectors (validating by the
 * dangerous VALUE, not mere presence, so the many benign default fields the
 * docker CLI/SDK always send — ContainerIDFile, ShmSize, Ulimits, empty Devices,
 * … — pass untouched), and PASS every other field through. A default-deny-unknown-
 * key model is stronger in principle but breaks every real `docker run` (the CLI
 * populates dozens of benign HostConfig defaults and each Docker release adds
 * more). The parser-differential protection is preserved by rebuilding the config
 * from the case-FOLDED map (one lowercase key per field, last-write-wins, as Go
 * unmarshals) so the daemon parses precisely the values we validated. A field name
 * outside ASCII, which Go may fold to another field and toLowerCase does not, is
 * refused (foldFields). CapDrop:["ALL"] is force-injected.
 *
 * `policy.bindSourceRefusal(source)` judges a host bind source the text check passed on the host's
 * disk, as the proxy sees it (server.mjs hands bind-policy.mjs workspaceBindRefusal), and gives the
 * reason it is refused, or null. It is handed each source spelled exactly as it is forwarded.
 */
export function sanitizeHostConfig(hcRaw, allowedBindPrefixes, policy = {}) {
  const onDisk = typeof policy.bindSourceRefusal === "function" ? policy.bindSourceRefusal : () => null;
  const hc = foldFields(hcRaw, "HostConfig");
  if (hc === null) throw new Error("HostConfig is not an object");
  const clean = {};
  for (const lk of Object.keys(hc)) {
    const val = hc[lk];
    let forward = val;
    switch (lk) {
      case "privileged":
        if (val === true) throw new Error("Privileged is not permitted");
        break;
      case "binds": {
        if (val != null) {
          if (!Array.isArray(val)) throw new Error("Binds must be an array");
          for (const b of val) {
            const { src, opts } = splitBindEntry(b);
            if (/(^|,)r?shared(,|$)/.test(opts)) throw new Error(`Binds propagation shared: ${b}`);
            if (!isAllowedBindSource(src, allowedBindPrefixes)) throw new Error(`Binds source not allowed: ${src}`);
            const refused = isHostPath(src) ? onDisk(src) : null;
            if (refused) throw new Error(`Binds source refused: ${src}: ${refused}`);
          }
        }
        break;
      }
      case "mounts": {
        if (val != null) {
          if (!Array.isArray(val)) throw new Error("Mounts must be an array");
          forward = [];
          for (const mRaw of val) {
            const folded = foldFields(mRaw, "a Mounts entry");
            if (!folded) throw new Error("Mount entry not an object");
            // Checked as rebuilt, its option structs folded: what the daemon reads.
            const m = rebuildMount(folded);
            forward.push(m);
            const type = String(m.type ?? "bind").toLowerCase();
            if (!["bind", "volume", "tmpfs"].includes(type)) throw new Error(`Mount type not allowed: ${type}`);
            if (type === "bind") {
              if (!isHostPath(m.source) || !isAllowedBindSource(m.source, allowedBindPrefixes)) throw new Error(`Mount bind source not allowed: ${m.source}`);
              const refused = onDisk(String(m.source));
              if (refused) throw new Error(`Mount bind source refused: ${m.source}: ${refused}`);
              const bo = foldKeys(m.bindoptions);
              if (bo && /r?shared/i.test(String(bo.propagation ?? ""))) throw new Error("Mount propagation shared");
            }
            // Checked on a mount of any type: the type is the daemon's to judge after the proxy.
            const driverConfig = foldKeys(foldKeys(m.volumeoptions)?.driverconfig);
            if (driverConfig) volumeDriverRefusal(driverConfig.name, "Mounts VolumeOptions.DriverConfig.Name");
            if (type === "volume") {
              const vo = foldKeys(m.volumeoptions);
              const dc = vo && foldKeys(vo.driverconfig);
              if (dc) {
                const optStr = JSON.stringify(foldKeys(dc.options) ?? {}).toLowerCase();
                if (/"o":"[^"]*bind|"device"|"type":"none"/.test(optStr)) throw new Error("Mount volume is a disguised host bind");
              }
            }
          }
        }
        break;
      }
      case "networkmode": {
        if (HOST_NS_VALUE(String(val ?? ""))) throw new Error(`NetworkMode not allowed: ${val}`);
        break;
      }
      case "pidmode": case "ipcmode": case "utsmode": case "usernsmode": case "cgroupnsmode": {
        if (HOST_NS_VALUE(String(val ?? ""))) throw new Error(`HostConfig.${lk} not allowed: ${val}`);
        break;
      }
      case "capadd":
        // The gateway runs every container cap-drop ALL and never adds a capability,
        // so reject ANY non-empty CapAdd outright. This is naming-agnostic — it can't
        // be bypassed by the `CAP_` prefix the CLI/daemon may add (CAP_SYS_ADMIN) or
        // by a capability missing from a denylist. Empty/absent CapAdd is fine.
        if (Array.isArray(val) ? val.length > 0 : val != null) throw new Error("CapAdd is not permitted (containers run cap-drop ALL)");
        break;
      case "capabilities": // v1.40+ full-capability set — bypasses CapAdd/CapDrop entirely.
        if (val != null) throw new Error("HostConfig.capabilities (full-set override) is not permitted");
        break;
      case "securityopt": {
        if (Array.isArray(val)) { for (const o of val) if (!/^no-new-privileges(:true)?$/.test(String(o).toLowerCase())) throw new Error(`SecurityOpt not allowed: ${o}`); }
        else if (val != null) throw new Error("SecurityOpt must be an array");
        break;
      }
      case "cgroupparent":
        if (val != null && String(val).trim() !== "") throw new Error("HostConfig.cgroupparent is not permitted");
        break;
      case "devices": case "devicecgrouprules": case "devicerequests":
        if (Array.isArray(val) && val.length > 0) throw new Error(`HostConfig.${lk} is not permitted`);
        break;
      case "sysctls":
        if (val != null && typeof val === "object" && Object.keys(val).length > 0) throw new Error("HostConfig.sysctls is not permitted");
        break;
      case "maskedpaths": case "readonlypaths": // present ⇒ an override that can UNMASK /proc protections.
        if (val != null) throw new Error(`HostConfig.${lk} override is not permitted`);
        break;
      case "runtime": {
        const r = String(val ?? "").trim().toLowerCase();
        if (r && r !== "runc") throw new Error(`HostConfig.runtime not allowed: ${val}`);
        break;
      }
      // VolumesFrom copies every mount of the named containers, their binds included: from the proxy's
      // own container that is the Docker socket. Links hand a container on the default bridge the
      // linked one's environment. The gateway sends neither; the docker CLI sends null without them.
      case "volumesfrom":
        if (val != null && !(Array.isArray(val) && val.length === 0)) throw new Error("HostConfig.VolumesFrom is not permitted: it copies another container's mounts");
        break;
      case "links":
        if (val != null && !(Array.isArray(val) && val.length === 0)) throw new Error("HostConfig.Links is not permitted: it hands over another container's environment");
        break;
      // A log driver sends the container's output where it is set to: gelf, syslog, fluentd, splunk
      // or awslogs to any address the host reaches, past every network the container is on. Those
      // that keep it on the host are taken, and the daemon's default (an empty or absent Type), which
      // is the operator's choice, with its options alone: the daemon lays the create's Config over the
      // default's (moby mergeAndVerifyLogConfig), so on a host whose default is gelf or syslog a Config
      // named the address. Rebuilt from its folded fields, so the daemon reads the Type checked.
      case "logconfig": {
        if (val == null) break;
        const lc = foldFields(val, "HostConfig.LogConfig");
        if (lc === null) throw new Error("HostConfig.LogConfig must be an object");
        if (lc.type != null && typeof lc.type !== "string") throw new Error("HostConfig.LogConfig.Type must be a string");
        if (lc.type != null && lc.type !== "" && !LOG_DRIVERS.includes(lc.type)) {
          throw new Error(`HostConfig.LogConfig.Type not allowed: ${JSON.stringify(lc.type)} (the log drivers ${LOG_DRIVERS.join(", ")} keep a container's output on the host)`);
        }
        const options = lc.config;
        if ((lc.type == null || lc.type === "") && options != null && !(typeof options === "object" && !Array.isArray(options) && Object.keys(options).length === 0)) {
          throw new Error("HostConfig.LogConfig.Config not allowed with the daemon's default log driver: the daemon lays it over the default's options, which are the operator's (name a log driver, json-file, local or none, to set options)");
        }
        forward = lc;
        break;
      }
      // A volume driver is a plugin on the host that makes the container's volumes, wherever it keeps them.
      case "volumedriver":
        volumeDriverRefusal(val, "HostConfig.VolumeDriver");
        break;
      default: break; // benign field — pass through unchanged
    }
    clean[lk] = forward;
  }
  if (!Array.isArray(clean.capdrop) || !clean.capdrop.some((c) => String(c).toLowerCase() === "all")) clean.capdrop = ["ALL"];
  return clean;
}

/**
 * The fields of a HostConfig (moby's container.HostConfig and its Resources), each folded to lowercase
 * as Go matches a JSON key to a field. The daemon's create wrapper (ContainerConfigWrapper) embeds,
 * in the Docker releases that still carry it, a deprecated HostConfig beside the Config, which reads
 * them at the top of the body and hands some of them on to the HostConfig it uses: whether the
 * daemon behind the proxy is one of them is not known here. So such a field at the top is refused
 * (sanitizeCreateBody). None is a Config field, and the docker CLI sends each in HostConfig.
 */
const HOST_CONFIG_FIELDS = new Map([
  "Binds", "ContainerIDFile", "LogConfig", "NetworkMode", "PortBindings", "RestartPolicy", "AutoRemove",
  "VolumeDriver", "VolumesFrom", "ConsoleSize", "Annotations", "CapAdd", "CapDrop", "CgroupnsMode",
  "Dns", "DnsOptions", "DnsSearch", "ExtraHosts", "GroupAdd", "IpcMode", "Cgroup", "Links",
  "OomScoreAdj", "PidMode", "Privileged", "PublishAllPorts", "ReadonlyRootfs", "SecurityOpt",
  "StorageOpt", "Tmpfs", "UTSMode", "UsernsMode", "ShmSize", "Sysctls", "Runtime", "Isolation",
  "CpuShares", "Memory", "NanoCpus", "CgroupParent", "BlkioWeight", "BlkioWeightDevice",
  "BlkioDeviceReadBps", "BlkioDeviceWriteBps", "BlkioDeviceReadIOps", "BlkioDeviceWriteIOps",
  "CpuPeriod", "CpuQuota", "CpuRealtimePeriod", "CpuRealtimeRuntime", "CpusetCpus", "CpusetMems",
  "Devices", "DeviceCgroupRules", "DeviceRequests", "KernelMemory", "KernelMemoryTCP",
  "MemoryReservation", "MemorySwap", "MemorySwappiness", "OomKillDisable", "PidsLimit", "Ulimits",
  "CpuCount", "CpuPercent", "IOMaximumIOps", "IOMaximumBandwidth", "Mounts", "MaskedPaths",
  "ReadonlyPaths", "Init", "Capabilities",
].map((k) => [k.toLowerCase(), k]));

const TOP_CANON = new Map([
  "Hostname", "Domainname", "User", "AttachStdin", "AttachStdout", "AttachStderr",
  "Tty", "OpenStdin", "StdinOnce", "Env", "Cmd", "Entrypoint", "Image", "Labels",
  "Volumes", "WorkingDir", "ExposedPorts", "StopSignal", "StopTimeout", "Healthcheck",
  "MacAddress", "Shell", "ArgsEscaped", "OnBuild", "NetworkDisabled",
].map((k) => [k.toLowerCase(), k]));

/**
 * Validate a full create body; returns the canonical body to forward. Throws a refusal reason. `policy`
 * as sanitizeHostConfig's. A field of a HostConfig at the top of the body is refused
 * (HOST_CONFIG_FIELDS): every other top-level field goes on as it came, and the daemon's deprecated
 * wrapper reads those into the HostConfig it uses, unchecked.
 */
export function sanitizeCreateBody(bodyObj, allowedBindPrefixes, policy = {}) {
  const top = foldFields(bodyObj, "the create body");
  if (top === null) throw new Error("create body not an object");
  const out = {};
  for (const lk of Object.keys(top)) {
    if (lk === "hostconfig" || lk === "networkingconfig") continue;
    if (HOST_CONFIG_FIELDS.has(lk)) throw new Error(`the create body's ${HOST_CONFIG_FIELDS.get(lk)} is a HostConfig field: it goes in HostConfig, where it is checked`);
    out[TOP_CANON.get(lk) || lk] = top[lk];
  }
  const hc = top.hostconfig != null ? sanitizeHostConfig(top.hostconfig, allowedBindPrefixes, policy) : {};
  // sanitizeHostConfig force-injects capdrop; ensure it too when HostConfig was absent.
  if (!Array.isArray(hc.capdrop) || !hc.capdrop.some((c) => String(c).toLowerCase() === "all")) hc.capdrop = ["ALL"];
  out.HostConfig = hc;
  if (top.networkingconfig != null) {
    // Rebuilt, one EndpointsConfig and one value per endpoint field: Go decodes a second case variant
    // of EndpointsConfig into the first's map, so a network the last variant left out went unchecked.
    // The map's keys are network names and keep their case, as Docker does.
    const nc = foldFields(top.networkingconfig, "NetworkingConfig");
    if (!nc) throw new Error("NetworkingConfig must be an object");
    const eps = nc.endpointsconfig;
    if (eps != null && (typeof eps !== "object" || Array.isArray(eps))) throw new Error("NetworkingConfig.EndpointsConfig must be an object");
    const endpoints = [];
    for (const [name, raw] of Object.entries(eps ?? {})) {
      if (/^host$/i.test(name) || /^container:/i.test(name)) throw new Error(`Endpoint network not allowed: ${name}`);
      const settings = raw == null ? raw : foldFields(raw, `EndpointsConfig ${JSON.stringify(name)}`);
      if (settings === null && raw != null) throw new Error(`Endpoint settings must be an object: ${name}`);
      // What the docker CLI makes of --link on a network of the user's: another container by its name,
      // as HostConfig.Links names one. The CLI sends null without it.
      const links = settings?.links;
      if (links != null && !(Array.isArray(links) && links.length === 0)) {
        throw new Error(`EndpointsConfig ${JSON.stringify(name)} Links is not permitted: it links another container`);
      }
      endpoints.push([name, settings]);
    }
    out.NetworkingConfig = eps == null ? {} : { EndpointsConfig: Object.fromEntries(endpoints) };
  }
  return out;
}

/**
 * Why a container create (POST /containers/create, `rawPath` as it came) is refused for the name it gives
 * the container, or null. The proxy looks its own container up under its hostname (`hostname`), which
 * Docker sets to the start of its Id (`selfId`, or null where the hostname is no Id), and a PidMode or
 * IpcMode may name it by any start of its Id. The daemon looks a reference up as a full Id, then a name,
 * then an Id prefix, so a container a create named after the hostname answered the proxy's own inspect
 * in its place, and one named after another start of the Id answered such a mode. So a name equal to the
 * hostname is refused, and, while the proxy knows the start of its Id, one of hex digits alone that is a
 * start of it or begins with it, which may be a start of the rest of the Id the proxy does not know; in
 * any case, without its "/". The name is each value of the query's name, decoded as the daemon decodes
 * it; the daemon takes the first.
 */
export function createNameRefusal(rawPath, { hostname = null, selfId = null } = {}) {
  const raw = String(rawPath);
  const q = raw.indexOf("?");
  const host = String(hostname ?? "").trim().toLowerCase();
  const own = OWN_ID.test(String(selfId ?? "").toLowerCase()) ? String(selfId).toLowerCase() : null;
  for (const given of new URLSearchParams(q < 0 ? "" : raw.slice(q + 1)).getAll("name")) {
    const name = given.trim().replace(/^\/+/, "").toLowerCase();
    if (name === "") continue;
    if (host !== "" && name === host) {
      return `the container name ${JSON.stringify(given)} is the docker-socket-proxy's hostname, under which it looks its own container up: a container so named would answer in its place`;
    }
    if (own && /^[0-9a-f]+$/.test(name) && (own.startsWith(name) || name.startsWith(own))) {
      return `the container name ${JSON.stringify(given)} may be the start of the docker-socket-proxy's container Id (${own}...), under which it looks its own container up: the daemon looks a name up before an Id prefix, so a container so named would answer in its place`;
    }
  }
  return null;
}

/** The label Compose puts on every image it builds and every container it creates: the project's name. */
export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";

/** The query keys of an image import, which the daemon makes of an image create whose fromImage is empty. */
const IMPORT_KEYS = ["fromSrc", "repo", "changes", "message"];

/**
 * The image inspect (GET /images/{ref}/json) the proxy asks before a pull, for the reference `image`
 * and the pull's `platform` (platformOf, or null), or null when it names none. Each segment is
 * percent-encoded, so no reference adds a query; the daemon decodes the path before it routes, as for
 * the docker CLI's own image calls. The platform goes as the JSON of an OCI platform, which the
 * inspect reads from API 1.49 on (moby's httputils.DecodePlatform), not as the pull's string, which it
 * answers with a 400; below 1.49 it reads none. Throws for an image that is no string, and for one
 * with an empty, "." or ".." segment, which is no reference and would route the inspect elsewhere.
 */
export function imageInspectPath(image, platform) {
  if (image == null || image === "") return null;
  if (typeof image !== "string") throw new Error("Image must be a string");
  const segments = image.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) throw new Error(`Image is no image reference: ${JSON.stringify(image)}`);
  const ref = segments.map((s) => encodeURIComponent(s).replace(/%3A/gi, ":").replace(/%40/gi, "@")).join("/");
  return `/images/${ref}/json${platform ? `?platform=${encodeURIComponent(JSON.stringify(platform))}` : ""}`;
}

/** A part of a platform as the daemon parses one (containerd's platforms.Parse). */
const PLATFORM_PART = /^[A-Za-z0-9_.-]+$/;

/**
 * A platform string (a pull's query's `platform`) as an OCI platform, { os, architecture, variant },
 * for the image inspect, or null for none. The daemon parses the string (containerd's
 * platforms.Parse, lowercased, and normalized by the daemon as the inspect's JSON is). Taken are
 * "os/arch" and "os/arch/variant" alone: one part alone takes the daemon's own OS or architecture,
 * which the proxy cannot tell, and an OS version in parentheses is no platform a Linux container
 * takes. Throws for any other, which the proxy refuses; `what` names the platform's request in the
 * reason.
 */
export function platformOf(text, what = "the create's platform") {
  if (text == null || text === "") return null;
  const parts = String(text).split("/");
  if (parts.length < 2 || parts.length > 3 || !parts.every((part) => PLATFORM_PART.test(part))) {
    throw new Error(`${what} is not os/arch or os/arch/variant: ${JSON.stringify(String(text))}`);
  }
  const [os, architecture, variant] = parts.map((part) => part.toLowerCase());
  return variant ? { os, architecture, variant } : { os, architecture };
}

/** A part of a registry's host name, as Docker's reference grammar takes one. */
const DOMAIN_PART = "(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])";
/** A registry: a host name of those parts, with a port or none (an IPv6 address is not taken). */
const DOMAIN = new RegExp(`^${DOMAIN_PART}(?:\\.${DOMAIN_PART})*(?::[0-9]+)?$`);
/** A component of a repository's path, as Docker's reference grammar takes one: lowercase. */
const PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
/** A tag, as Docker's reference grammar takes one. */
const TAG = /^[\w][\w.-]{0,127}$/;
/** A digest the daemon takes (opencontainers/go-digest: a registered algorithm, its encoding in lowercase hex). */
const DIGEST = /^(?:sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})$/;
/** The longest repository name Docker takes, with its registry. */
const NAME_MAX = 255;

/**
 * A repository name as the daemon's ParseNormalizedNamed reads it (distribution/reference): `name`
 * normalized, its registry first (docker.io where it names none; index.docker.io is docker.io) and
 * library/ before a name of one component on docker.io. The first component is a registry when it
 * holds a "." or a ":", is localhost, or holds a capital letter. Throws for a name the daemon does
 * not take, or reads as no name: an image Id, a component outside the grammar, a name too long.
 */
function normalizedRepository(name) {
  const at = name.indexOf("/");
  const first = at < 0 ? "" : name.slice(0, at);
  const hasDomain = at >= 0 && (/[.:]/.test(first) || first === "localhost" || first.toLowerCase() !== first);
  let domain = hasDomain ? first : "docker.io";
  let path = hasDomain ? name.slice(at + 1) : name;
  if (domain === "index.docker.io") domain = "docker.io";
  if (domain === "docker.io" && !path.includes("/")) path = `library/${path}`;
  const full = `${domain}/${path}`;
  if (/^[a-f0-9]{64}$/.test(name) || !DOMAIN.test(domain) || !path.split("/").every((part) => PATH_COMPONENT.test(part)) || full.length > NAME_MAX) {
    throw new Error(`fromImage is no image reference: ${JSON.stringify(name)}`);
  }
  return full;
}

/**
 * A registry pull (POST /images/create, `rawPath` as it came) as the daemon reads it, or a refusal:
 * { target, image, inspect, platform }. `target` is the request target to forward, `image` the
 * reference the pull fetches as the request names it, `inspect` that reference normalized, under
 * which the proxy inspects the image the pull would replace, and `platform` the pull's (platformOf),
 * or null.
 *
 * The daemon reads the query decoded, keys exact, and imports from fromSrc whenever fromImage is
 * empty: a tarball it downloads from any address the host reaches, put under any image name on the
 * host (repo, tag), the sandbox image among them, with changes such as a LABEL. A check of the raw
 * query passed `fromImage=&from%53rc=<url>` as a pull. So a pull needs a fromImage and none of the
 * import's keys.
 *
 * Its reference is fromImage less one trailing ":" (moby postImagesCreate), a name with a tag or a
 * digest or neither, and the tag query, when there is one, a digest where it parses as one and a tag
 * otherwise, over fromImage's own: as the docker CLI sends a pull, fromImage the name, the tag query
 * its tag or digest. A pull with neither pulls every tag of the repository, so it pulls `latest`, as
 * the docker CLI asks it; one with both, a tag and a digest, is refused, as are a reference and a tag
 * outside Docker's grammar. It goes on with a query rebuilt from the name, its tag or digest and the
 * platform alone, the API version kept, so the daemon pulls exactly the reference that was inspected.
 */
export function imagePull(rawPath) {
  const raw = String(rawPath);
  const q = raw.indexOf("?");
  const version = /^\/v\d+\.\d+(?=\/)/.exec(raw)?.[0] ?? "";
  const params = new URLSearchParams(q < 0 ? "" : raw.slice(q + 1));
  for (const key of IMPORT_KEYS) if (params.has(key)) throw new Error(`image import (${key}) not allowed`);
  if (!params.get("fromImage")) throw new Error("images/create requires fromImage (pull only)");
  const given = params.get("fromImage").replace(/:$/, "");
  const at = given.indexOf("@");
  let name = at < 0 ? given : given.slice(0, at);
  let digest = at < 0 ? null : given.slice(at + 1);
  let tag = null;
  const colon = name.lastIndexOf(":");
  if (colon > name.lastIndexOf("/")) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
  }
  if ((tag !== null && !TAG.test(tag)) || (digest !== null && !DIGEST.test(digest))) throw new Error(`fromImage is no image reference: ${JSON.stringify(given)}`);
  const asked = params.get("tag") ?? "";
  if (asked !== "") {
    if (DIGEST.test(asked)) { digest = asked; tag = null; }
    else if (TAG.test(asked)) {
      if (digest !== null) throw new Error("a pull names a tag or a digest, not both");
      tag = asked;
    } else throw new Error(`the pull's tag is no tag or digest: ${JSON.stringify(asked)}`);
  }
  if (tag !== null && digest !== null) throw new Error("a pull names a tag or a digest, not both");
  if (tag === null && digest === null) tag = "latest";
  const repository = normalizedRepository(name);
  const platform = platformOf(params.get("platform"), "the pull's platform");
  const suffix = digest !== null ? `@${digest}` : `:${tag}`;
  const pull = new URLSearchParams({ fromImage: name, tag: digest ?? tag });
  if (params.get("platform")) pull.set("platform", params.get("platform"));
  return { target: `${version}/images/create?${pull}`, image: `${name}${suffix}`, inspect: `${repository}${suffix}`, platform };
}

/**
 * The Compose project among the labels of the image `inspect` (GET /images/{ref}/json) describes,
 * the value of com.docker.compose.project by its exact key, or null when it carries none. Compose
 * puts it on every image it builds (docker compose's getImageBuildLabels): a stack's own images.
 */
export function imageComposeProject(inspect) {
  const labels = foldKeys(foldKeys(inspect)?.config)?.labels;
  if (!labels || typeof labels !== "object" || Array.isArray(labels) || !Object.hasOwn(labels, COMPOSE_PROJECT_LABEL)) return null;
  return String(labels[COMPOSE_PROJECT_LABEL]);
}

/** The container reference of an exec-create or attach path (`/containers/{ref}/exec|attach`), or null. */
export function containerRefOf(p) {
  const m = new RegExp(`^/containers/(${ID})/(exec|attach)$`).exec(normalizeApiPath(p));
  return m ? m[1] : null;
}

/**
 * `rawPath` of an exec-create or attach with its container reference replaced by `id`, the full Id
 * the daemon gave when the proxy inspected the target; the API version prefix and the query are
 * kept. Forwarded so, the call reaches the container that was checked: a name or an Id prefix could
 * mean another container by the time the daemon reads it.
 */
export function retargetContainerPath(rawPath, id) {
  if (!/^[0-9a-f]{64}$/.test(String(id))) throw new Error(`not a container Id: ${id}`);
  const raw = String(rawPath);
  const q = raw.indexOf("?");
  const path = q < 0 ? raw : raw.slice(0, q);
  const version = /^\/v\d+\.\d+(?=\/)/.exec(path)?.[0] ?? "";
  const m = new RegExp(`^/containers/${ID}/(exec|attach)$`).exec(normalizeApiPath(path));
  if (!m) throw new Error(`not an exec-create or attach path: ${raw}`);
  return `${version}/containers/${id}/${m[1]}${q < 0 ? "" : raw.slice(q)}`;
}

/** A socket of the host's container engine, under any name it is mounted by. */
const ENGINE_SOCKET = /(^|\/)(docker|containerd)[^/]*\.sock$/;
/**
 * Host paths that hand over the host's container engine: its sockets, its data roots, which hold every
 * container's files and volumes, and dockerd's runtime directory, where it keeps the socket of the
 * containerd it starts itself (docker/containerd/containerd.sock) and its plugins' sockets.
 */
const ENGINE_PATHS = [
  "/var/run/docker.sock", "/run/docker.sock", "/var/run/docker", "/run/docker", "/var/lib/docker",
  "/run/containerd", "/var/run/containerd", "/var/lib/containerd",
];

/** Whether a bind's host-side source reaches the engine: one of ENGINE_PATHS, a path inside one, a directory above one, or a socket of it. */
function reachesEngine(source) {
  const n = normPath(source);
  if (!n.startsWith("/")) return false; // a named volume, or a Windows drive path (Docker Desktop's VM holds the engine)
  if (ENGINE_SOCKET.test(n)) return true;
  return ENGINE_PATHS.some((p) => n === p || n.startsWith(`${p}/`) || p.startsWith(n === "/" ? "/" : `${n}/`));
}

/**
 * Host directories that hand over the host itself: its configuration and accounts, root's home, the
 * kernel's view of every process and of the hardware, and its devices.
 */
const HOST_DIRS = ["/etc", "/root", "/proc", "/sys", "/dev"];

/**
 * The one of HOST_DIRS a bind's host-side source is, is inside, or is a directory above; null for none.
 * Read as reachesEngine reads a source.
 */
function hostDirOf(source) {
  const n = normPath(source);
  if (!n.startsWith("/")) return null; // a named volume, or a Windows drive path
  return HOST_DIRS.find((p) => n === p || n.startsWith(`${p}/`) || p.startsWith(n === "/" ? "/" : `${n}/`)) ?? null;
}

/** The files of /etc a container binds to have the host's time zone, spelled so: they tell no more than that. */
const TIME_ZONE_FILES = ["/etc/localtime", "/etc/timezone"];

/** A capability an exec or attach target may add: NET_RAW and NET_ADMIN, which kali-pentest adds for its scans. */
const NETWORK_CAPABILITY = /^(?:CAP_)?NET_(?:RAW|ADMIN)$/i;

/**
 * The entries of `capAdd` (an inspect's HostConfig.CapAdd) that add a capability beyond NET_RAW and
 * NET_ADMIN. The daemon keeps CapAdd as the create gave it and reads each entry upper-cased, with CAP_
 * put in front where it is missing, and ALL as every capability (moby NormalizeLegacyCapabilities).
 * An entry is taken only in an ASCII spelling of one of the two: Go upper-cases "ſ" to "S" as well, and
 * anything else, a string or no string, counts as beyond them.
 */
function capabilitiesBeyondNetwork(capAdd) {
  if (capAdd == null) return [];
  return (Array.isArray(capAdd) ? capAdd : [capAdd]).filter((cap) => typeof cap !== "string" || !NETWORK_CAPABILITY.test(cap));
}

/** A security option that turns seccomp or AppArmor off: the profile "unconfined", after "=" or after ":", the deprecated form. */
const UNCONFINED_OPTION = /^(seccomp|apparmor)[=:]unconfined$/i;

/**
 * Which of seccomp and AppArmor the container `c` (an inspect, its keys folded) runs unconfined, as
 * { kind, shown }, or null. The daemon reads a security option split at "=", or at ":" where it has
 * no "=", and takes the profile "unconfined" as none (moby parseSecurityOpt); the inspect's
 * AppArmorProfile is the profile the create named, which the daemon applies at the start. Matched in
 * any case and trimmed, which the daemon does not do: it refuses such an option at the create.
 */
function unconfinedProfile(c, hc) {
  const options = hc.securityopt == null ? [] : Array.isArray(hc.securityopt) ? hc.securityopt : [hc.securityopt];
  for (const opt of options) {
    const m = UNCONFINED_OPTION.exec(String(opt).trim());
    if (m) return { kind: m[1].toLowerCase() === "seccomp" ? "seccomp" : "AppArmor", shown: `SecurityOpt ${JSON.stringify(opt)}` };
  }
  if (String(c.apparmorprofile ?? "").trim().toLowerCase() === "unconfined") return { kind: "AppArmor", shown: `AppArmorProfile ${JSON.stringify(c.apparmorprofile)}` };
  return null;
}

/** The keys of the object `obj` that another of its keys spells in another case, in their order; [] for none. */
function foldCollisions(obj) {
  const keys = Object.keys(obj);
  return keys.filter((k) => keys.some((other) => other !== k && other.toLowerCase() === k.toLowerCase()));
}

/** The defaultAction of a seccomp profile that lets every system call through: allowed, or allowed and logged. */
const ALLOWING_SECCOMP_ACTIONS = ["SCMP_ACT_ALLOW", "SCMP_ACT_LOG"];
/**
 * The defaultActions of a seccomp profile that refuse a call the profile does not list: an error, the
 * thread or the process killed, a signal. Spelled exactly so, as runc takes an action only spelled so.
 */
const REFUSING_SECCOMP_ACTIONS = ["SCMP_ACT_ERRNO", "SCMP_ACT_KILL", "SCMP_ACT_KILL_THREAD", "SCMP_ACT_KILL_PROCESS", "SCMP_ACT_TRAP"];

/** The SELinux type the host's policy keeps a container's processes in, which the daemon gives a container by default. */
const CONTAINER_SELINUX_TYPE = "container_t";

/**
 * Why a security option of the container whose HostConfig is `hc` (its keys folded) loosens it beyond
 * seccomp or AppArmor unconfined (unconfinedProfile), as a reason, or null: a seccomp profile of its own
 * whose defaultAction is not one that refuses a call or that allows a call of GUARDED_SYSCALLS, SELinux
 * labels disabled, or an SELinux label of another type than container_t.
 *
 * The docker CLI reads the file of --security-opt seccomp=<file> and sends the profile itself, which the
 * daemon keeps as the option, seccomp={...}, and loads as a profile any value but unconfined and builtin,
 * its keys matched in any case, a field it meets twice filled again from each in the order of the text
 * (moby LoadProfile, Go's JSON decoder): a string takes the last value, but a list is filled from its
 * start into the elements it holds already, so a rule of the first list keeps what the rule at its place
 * in the second leaves out. The check reads the keys in any case as well. JSON.parse keeps a key given
 * twice at the place of its first with the value of its last alone: of two spellings, one given again
 * after the other, it reads another value (ALLOW, ERRNO, ALLOW: ERRNO, where the daemon loads ALLOW), and
 * of syscalls given twice in one spelling none of the first list's rules. A profile that gives a key in
 * more than one spelling (foldCollisions), or one key twice in one object at any depth (repeatedKey),
 * refuses the container, as does a value that is no JSON object, as the proxy cannot read any of them,
 * and so does a key outside printable ASCII, which Go's decoder may fold to one of
 * the profile's (U+017F to the s of syscalls, U+0131 to the i of defaultAction), and a key that is
 * __proto__ in any case, whose value foldKeys would set as the prototype of what it folds, so that it
 * answered for a key the profile lacks ({"__proto__":{"defaultaction":"SCMP_ACT_ERRNO"}} read as a
 * defaultAction, which the daemon loads as no filter at all). A profile passes only
 * with a defaultAction of REFUSING_SECCOMP_ACTIONS: one without a defaultAction that lists no calls is no
 * filter at all to the daemon ("No default action specified, no syscalls listed, assume seccomp
 * disabled", moby setupSeccomp), what seccomp=<a file that holds {}> sends, and a defaultAction of a
 * tracer or a listener, or one runc does not know, keeps no call out either. Of a profile that passes so,
 * a rule that allows a call of GUARDED_SYSCALLS refuses the container all the same (guardedCallAllowed).
 * The daemon takes label=disable, label:disable and disable alone as SELinux off (moby parseSecurityOpt), and
 * label=type:<t> or label:type:<t> as the type the container's processes run as (go-selinux InitLabels):
 * spc_t or unconfined_t is not confined at all, and any type but CONTAINER_SELINUX_TYPE, spelled exactly so
 * as SELinux reads a type, is not the one the host's policy keeps containers in. Each label is read; the
 * options are matched in any case and trimmed, as unconfinedProfile matches. A label that sets a level, a
 * user or a role alone (label=level:s0) keeps the type and passes.
 */
function loosenedSecurityOpt(hc) {
  const options = hc.securityopt == null ? [] : Array.isArray(hc.securityopt) ? hc.securityopt : [hc.securityopt];
  for (const opt of options) {
    const text = String(opt).trim();
    if (/^(?:label[=:])?disable$/i.test(text)) return `a container with SELinux labels disabled (SecurityOpt ${JSON.stringify(opt)})`;
    const labelType = /^label[=:]type:([\s\S]*)$/i.exec(text);
    if (labelType && labelType[1] !== CONTAINER_SELINUX_TYPE) return `a container with an SELinux label of a type other than ${CONTAINER_SELINUX_TYPE} (SecurityOpt ${JSON.stringify(opt)})`;
    const seccomp = /^seccomp[=:]([\s\S]*)$/i.exec(text);
    if (!seccomp) continue;
    const value = seccomp[1].trim();
    if (value === "" || /^(?:builtin|unconfined)$/i.test(value)) continue;
    let parsed = null;
    try { parsed = JSON.parse(value); } catch { /* no JSON: refused below */ }
    const profile = foldKeys(parsed);
    if (profile === null) return "a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which is no JSON object)";
    const spellings = foldCollisions(parsed);
    if (spellings.length > 0) {
      return `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives a key in more than one spelling: ${spellings.map((k) => JSON.stringify(k)).join(", ")})`;
    }
    const twice = repeatedKey(value);
    if (twice !== null) return `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which gives the key ${shownKey(twice)} twice in one object)`;
    const foreign = nonAsciiKey(parsed);
    if (foreign !== null) return `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which has a key outside printable ASCII, which the daemon may read as another: ${foreign})`;
    // foldKeys sets the prototype of what it folds to for such a key: its value would answer for the profile's keys.
    if (Object.keys(parsed).some((k) => k.toLowerCase() === "__proto__")) {
      return "a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, which has a key __proto__, which its reading would take for the profile's own)";
    }
    const action = profile.defaultaction;
    // Go decodes a JSON null into a string as nothing: the field stays "", as without the key.
    if (action == null || action === "") return "a container with a seccomp profile without a defaultAction, which turns seccomp off (SecurityOpt seccomp=)";
    if (ALLOWING_SECCOMP_ACTIONS.includes(String(action).trim().toUpperCase())) {
      return `a container with a seccomp profile that allows every system call (defaultAction ${JSON.stringify(action)})`;
    }
    if (!REFUSING_SECCOMP_ACTIONS.includes(action)) {
      return `a container with a seccomp profile whose defaultAction is not one that refuses a call (defaultAction ${JSON.stringify(action)}): the docker-socket-proxy takes ${REFUSING_SECCOMP_ACTIONS.slice(0, -1).join(", ")} and ${REFUSING_SECCOMP_ACTIONS.at(-1)}`;
    }
    const allowed = guardedCallAllowed(profile.syscalls);
    if (allowed) return allowed;
  }
  return null;
}

/**
 * The system calls a seccomp profile of a container's own may not allow: they undo its walls from inside
 * it. A mount (mount, umount2, pivot_root), a new namespace or another's (unshare, setns), a BPF program
 * (bpf), the kernel's keyrings (keyctl, add_key, request_key), another process (ptrace), a new kernel or a
 * module (kexec_load, init_module, finit_module, delete_module), and a file of the host's by its handle
 * (open_by_handle_at). Docker's default profile allows some of them to a container that holds the
 * capability they need (mount and setns with CAP_SYS_ADMIN, a module with CAP_SYS_MODULE), and ptrace from
 * kernel 4.8 on: a profile of the container's own that allows them is refused whatever conditions it sets,
 * a copy of Docker's default among them. The default itself is no profile of the container's own.
 */
const GUARDED_SYSCALLS = [
  "mount", "umount2", "unshare", "setns", "bpf", "keyctl", "add_key", "request_key", "ptrace", "kexec_load",
  "init_module", "finit_module", "delete_module", "open_by_handle_at", "pivot_root",
];

/** A key as JSON, with every character outside printable ASCII escaped. */
const shownKey = (key) => JSON.stringify(key).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The first key of the object `obj` outside printable ASCII, as shownKey shows it, or null for none. */
function nonAsciiKey(obj) {
  const key = Object.keys(obj).find((k) => !ASCII_FIELD.test(k));
  return key === undefined ? null : shownKey(key);
}

/**
 * The first key that the JSON text `text`, which JSON.parse has read, gives twice in one object, at any depth, in one
 * spelling once its escapes are read ("sysc\u0061lls" is syscalls), or null for none. JSON.parse keeps the last value
 * of such a key alone. Go's decoder fills the field again from each, a list from its start into the elements it holds
 * already, and an object into the one it holds (encoding/json array() and indirect()): of
 * "syscalls":[{"names":["mount"],"action":"SCMP_ACT_ALLOW"}],"syscalls":[{}] the daemon loads the first list's rule,
 * which the {} leaves as it was, and of "name":"mount","name":null it keeps mount, as a null leaves a string as it was.
 */
function repeatedKey(text) {
  // For each object or list the scan is in, from the outermost: the keys of an object so far, null for a list.
  const open = [];
  let atKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const keys = open.at(-1);
      if (atKey && keys) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (keys.has(key)) return key;
        keys.add(key);
        atKey = false;
      }
      i = end;
    } else if (ch === "{") {
      open.push(new Set());
      atKey = true;
    } else if (ch === "[") {
      open.push(null);
      atKey = false;
    } else if (ch === "}" || ch === "]") {
      open.pop();
      atKey = false;
    } else if (ch === ",") {
      atKey = Boolean(open.at(-1));
    }
  }
  return null;
}

/** The values of every key of the object `obj` that is `key` in any case, in the order of the keys. */
const valuesInAnyCase = (obj, key) => Object.keys(obj).filter((k) => k.toLowerCase() === key).map((k) => obj[k]);

/**
 * Why the rules of a seccomp profile (`rules`, the value of its syscalls) allow a call of GUARDED_SYSCALLS,
 * as a reason, or null: a rule whose action is SCMP_ACT_ALLOW or SCMP_ACT_LOG, in any case and trimmed,
 * that names one of them in names or in name, the old form of it, in any case and trimmed, whatever
 * conditions it sets (includes, excludes, args). The daemon decodes the keys of a rule in any case, a
 * field given in two spellings filled from each in the order of the text (moby LoadProfile, Go's JSON
 * decoder), which JSON.parse keeps as two keys: every spelling is read, so what the daemon keeps is among
 * them; a key given twice in one spelling has refused the profile before (repeatedKey). A rule with a key
 * outside printable ASCII, which Go's decoder may fold to one of these, refuses the container as
 * unreadable, as do rules that are no list of objects. A call's name is read up to a NUL: runc hands it
 * to libseccomp as a C string, which ends there ("mount\u0000x" is mount).
 */
function guardedCallAllowed(rules) {
  if (rules == null) return null;
  const unreadable = (why) => `a container with a seccomp profile the docker-socket-proxy cannot read (SecurityOpt seccomp=, ${why})`;
  if (!Array.isArray(rules) || rules.some((rule) => !rule || typeof rule !== "object" || Array.isArray(rule))) return unreadable("whose syscalls is no list of rules");
  for (const rule of rules) {
    const foreign = nonAsciiKey(rule);
    if (foreign !== null) return unreadable(`which has a key outside printable ASCII, which the daemon may read as another: ${foreign}`);
    const action = valuesInAnyCase(rule, "action").find((value) => ALLOWING_SECCOMP_ACTIONS.includes(String(value).trim().toUpperCase()));
    if (action === undefined) continue;
    const names = [...valuesInAnyCase(rule, "names"), ...valuesInAnyCase(rule, "name")].flatMap((value) => (Array.isArray(value) ? value : [value]));
    // runc hands the name to libseccomp as a C string, which ends at a NUL.
    const call = names.find((name) => GUARDED_SYSCALLS.includes(String(name).split("\u0000")[0].trim().toLowerCase()));
    if (call === undefined) continue;
    return `a container with a seccomp profile that allows ${JSON.stringify(call)} (a rule with the action ${JSON.stringify(action)}): the docker-socket-proxy refuses a profile that allows ${GUARDED_SYSCALLS.slice(0, -1).join(", ")} or ${GUARDED_SYSCALLS.at(-1)}`;
  }
  return null;
}

/**
 * The paths of the daemon's defaults a MaskedPaths and a ReadonlyPaths list must hold, by field, with what
 * the daemon does to them: /proc/kcore (the host's memory) and /proc/keys masked, /proc/sys (the host's
 * kernel settings) and /proc/sysrq-trigger read-only.
 */
const SYSTEM_PATHS = [
  { key: "maskedpaths", field: "MaskedPaths", required: ["/proc/kcore", "/proc/keys"], does: "masks" },
  { key: "readonlypaths", field: "ReadonlyPaths", required: ["/proc/sys", "/proc/sysrq-trigger"], does: "makes read-only" },
];

/**
 * Why the MaskedPaths or ReadonlyPaths of the container whose HostConfig is `hc` (its keys folded) leave
 * open what the daemon masks or makes read-only in /proc and /sys, as a reason, or null. The daemon fills
 * both at the create of a container that is not privileged, and --security-opt systempaths=unconfined
 * leaves both empty ([]): /proc/sys and /proc/sysrq-trigger writable, /proc/kcore readable. One that is no
 * list counts as empty; null or absent, what an old daemon or an inspect that never went through a create
 * shows, does not. The daemon fills its defaults only into a create that gives no list of its own, and a
 * create on the host through the API may give one: so a list that is not empty is refused as well when it
 * leaves out a path of SYSTEM_PATHS (ReadonlyPaths ["/proc/bus"] leaves /proc/sys writable), each spelled
 * exactly as the daemon fills it.
 */
function unmaskedSystemPaths(hc) {
  for (const { key, field, required, does } of SYSTEM_PATHS) {
    const value = hc[key];
    if (value == null) continue;
    if (!(Array.isArray(value) && value.length > 0)) return `a container with systempaths unconfined (${field} ${JSON.stringify(value)})`;
    const missing = required.filter((path) => !value.includes(path));
    if (missing.length > 0) return `a container whose ${field} leaves out ${missing.join(" and ")}, which the daemon ${does} (${field} ${JSON.stringify(value)})`;
  }
  return null;
}

/**
 * The named volumes among the mounts of the container `c` (an inspect, its keys folded), each { name,
 * target }, from the three places its inspect names one: a HostConfig.Binds source that is a volume's name,
 * a HostConfig.Mounts entry of type volume by its Source, and an entry of the inspect's Mounts of type
 * volume by its Name (an anonymous volume's, which the daemon names at the create, among them).
 */
function volumeMounts(c) {
  const hc = foldKeys(c.hostconfig) ?? {};
  const named = [];
  for (const b of Array.isArray(hc.binds) ? hc.binds : []) {
    const { src, dst } = parseBindEntry(b);
    if (isVolumeName(src)) named.push({ name: src, target: dst });
  }
  for (const [list, nameKey] of [[hc.mounts, "source"], [c.mounts, "name"]]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const m = foldKeys(raw);
      if (!m || String(m.type ?? "").toLowerCase() !== "volume" || m[nameKey] == null || String(m[nameKey]) === "") continue;
      named.push({ name: String(m[nameKey]), target: m.target ?? m.destination });
    }
  }
  return named;
}

/**
 * The names of the named volumes among the mounts of the container `inspect` describes, each once
 * (volumeMounts): server.mjs asks the daemon for each (GET /volumes/<name>) and hands the answers to
 * execTargetRefusal and namespaceChainStep.
 */
export function volumeNamesOf(inspect) {
  const c = foldKeys(inspect);
  return c ? [...new Set(volumeMounts(c).map(({ name }) => name))] : [];
}

/**
 * The host path the volume binds whose inspect (what GET /volumes/<name> answers, its keys folded) is `v`,
 * or null. The local driver mounts its Options device with the mount options o (moby volume/local), so a
 * volume made with o=bind (or rbind) and device=<path> binds that path of the host, whatever its type,
 * which a bind mount ignores (docker volume create --opt type=none --opt o=bind --opt device=/etc). The
 * container's inspect shows only the volume's name and its place under the data root. The keys of
 * Options are read in any case. The device comes as the volume's create gave it (unplaceableDevice). An
 * overlay's layers in o are read by overlayLayers, and a device that is no bind by blockDeviceOf.
 */
function volumeBindSource(v) {
  const options = foldKeys(v.options);
  if (!options || !/bind/i.test(String(options.o ?? ""))) return null;
  return options.device == null || String(options.device) === "" ? null : String(options.device);
}

/**
 * Whether the device of a volume that binds it (volumeBindSource) is a path the check cannot place on the
 * host: one that does not begin with "/", white space before it included, or that has a ".." component,
 * split at "/" and at "\" as normPath splits. The daemon cleans the source of a bind, which the inspect
 * shows, but keeps a volume's device as its create gave it, and the local driver hands it to mount(2),
 * which resolves a ".." (/tmp/../etc binds /etc) and a path that is not absolute from dockerd's working
 * directory, "/" under systemd (etc binds /etc). normPath keeps a ".." and hostDirOf and reachesEngine
 * take no path that does not begin with "/", so either passed as no directory of the host's.
 */
function unplaceableDevice(device) {
  return !device.startsWith("/") || device.split(/[\\/]/).includes("..");
}

/** The kernel file systems a named volume may not be of: the local driver mounts them in dockerd's namespaces, the host's. */
const KERNEL_FILE_SYSTEMS = ["proc", "sysfs", "devpts"];

/**
 * The type the Options of the volume whose inspect (what GET /volumes/<name> answers, its keys folded) is `v`
 * give it when that is a kernel file system of KERNEL_FILE_SYSTEMS, or null. The local driver mounts a
 * volume's type with its device and o in dockerd's namespaces when a container first uses it (moby
 * volume/local): proc is then the host's processes and its /proc/sys, sysfs the host's /sys, and devpts a
 * terminal file system mounted with the volume's own options (docker volume create --opt type=proc --opt
 * device=proc). Every key of
 * Options that is type in any case is read, its value trimmed and in any case: the local driver takes the
 * key spelled so alone, and another driver any key.
 */
function kernelFileSystemOf(v) {
  const options = v.options;
  if (!options || typeof options !== "object" || Array.isArray(options)) return null;
  return valuesInAnyCase(options, "type").find((type) => KERNEL_FILE_SYSTEMS.includes(String(type).trim().toLowerCase())) ?? null;
}

/**
 * The mount options of an overlay that name directories of the host: its lower layers (lowerdir, a list
 * separated by ":", and lowerdir+ and datadir+, one layer each, which newer kernels take), its upper layer
 * and its work directory.
 */
const OVERLAY_LAYERS = ["lowerdir", "lowerdir+", "datadir+", "upperdir", "workdir"];

/**
 * The directories of the host the volume whose inspect (its keys folded) is `v` mounts as the layers of an
 * overlay, each { layer, path } in order: the value of each option of OVERLAY_LAYERS among the
 * comma-separated options of its o (every key of Options that is o in any case), the option's key trimmed
 * and in any case, a lowerdir split at ":", with its empty entries ("::" sets data-only layers apart) left
 * out. Read whatever the volume's type: only an overlay takes them, and it has more than one name
 * (overlay, fuse.fuse-overlayfs). The local driver hands o to mount(2) as it is, and the overlay mounts each
 * layer from the host's directories in dockerd's namespaces: lowerdir=/etc shows the host's /etc in the
 * volume, an upperdir and a workdir are written to.
 */
function overlayLayers(v) {
  const options = v.options;
  if (!options || typeof options !== "object" || Array.isArray(options)) return [];
  const layers = [];
  for (const o of valuesInAnyCase(options, "o")) {
    for (const option of String(o).split(",")) {
      const eq = option.indexOf("=");
      const layer = eq < 0 ? "" : option.slice(0, eq).trim().toLowerCase();
      if (!OVERLAY_LAYERS.includes(layer)) continue;
      const value = option.slice(eq + 1);
      for (const path of layer === "lowerdir" ? value.split(":") : [value]) if (path !== "") layers.push({ layer, path });
    }
  }
  return layers;
}

/**
 * Whether a layer of an overlay (overlayLayers) is a path the check cannot place on the host: one the device
 * of a bind could not be placed for either (unplaceableDevice: not absolute, or with a ".." component, which
 * the kernel resolves), or one with a "\" anywhere, which overlayfs drops before any character of a layer's
 * path as an escape (/e\tc is /etc), while normPath reads it as a "/".
 */
const unplaceableLayer = (path) => unplaceableDevice(path) || path.includes("\\");

/**
 * Why the device the volume whose inspect (its keys folded) is `v` mounts may be a block device of the host's,
 * as { device, placed, dir, engine }, or null: every key of its Options that is device in any case, the value
 * as given. The local driver mounts a volume's device with its type in dockerd's namespaces (type=ext4
 * device=/dev/sda1 is a disk of the host's, with whatever the host keeps there), and the kernel looks the
 * device up as a path (lookup_bdev): a relative one from dockerd's working directory, "/" under systemd
 * (dev/sda1 is /dev/sda1), with a ".." resolved, and through proc's root and cwd links of a process into the
 * files it sees (/proc/self/root/dev/sda1 is the host's /dev/sda1). So a device in one of HOST_DIRS, or one
 * of them itself (normPath), is placed in it ({ placed: true, dir }): in /dev a block device path, in /proc a
 * path that may lead to one anywhere on the host, and in /etc, /root and /sys, where a bind is refused, one
 * the check does not follow either. A device in the engine's paths, as a bind source is read for them
 * (reachesEngine: its sockets, its data roots, dockerd's runtime directory and a directory above them), is
 * placed there ({ placed: true, engine: true }): a container with the default CAP_MKNOD may make a block
 * device node of any of the host's disks (Docker's default device rule b *:* m), and that node lies under
 * Docker's data root, in the container's writable layer or in a plain volume's _data. One that is not
 * absolute (white space before it included) but has a "/" before any ":", or that has a ".." component,
 * split at "/" and "\" as normPath splits, cannot be placed ({ placed: false }). A device without a "/"
 * before a ":" names a network share (nfs server:/export, an empty server for nfs's addr= in o) or no device
 * at all (tmpfs, overlay, a kernel file system's name), and an absolute path elsewhere is in none of
 * HOST_DIRS and none of the engine's paths: both pass. Read whatever the volume's type and o: the device of a
 * volume that binds it is read as a bind source as well (volumeBindSource).
 */
function blockDeviceOf(v) {
  const options = v.options;
  if (!options || typeof options !== "object" || Array.isArray(options)) return null;
  for (const value of valuesInAnyCase(options, "device")) {
    const device = String(value ?? "");
    if (device.trim() === "") continue;
    const slash = device.indexOf("/");
    const colon = device.indexOf(":");
    if (!device.startsWith("/")) {
      if (slash >= 0 && (colon < 0 || slash < colon)) return { device, placed: false };
      continue;
    }
    if (device.split(/[\\/]/).includes("..")) return { device, placed: false };
    const n = normPath(device);
    const dir = HOST_DIRS.find((p) => n === p || n.startsWith(`${p}/`));
    if (dir) return { device, placed: true, dir };
    if (reachesEngine(device)) return { device, placed: true, engine: true };
  }
  return null;
}

/** The modes by which a container joins another container's namespace, container:<ref>: { key, field, kind }. */
const JOINABLE_MODES = [
  { key: "pidmode", field: "PidMode", kind: "PID" },
  { key: "ipcmode", field: "IpcMode", kind: "IPC" },
  { key: "networkmode", field: "NetworkMode", kind: "network" },
];

/**
 * The namespaces of other containers the container `inspect` describes joins: { key, field, kind, ref,
 * value } for each of its PidMode, IpcMode and NetworkMode that is container:<ref> (moby
 * PidMode.Container, IpcMode.Container, NetworkMode.ConnectedContainer), matched in any case and
 * trimmed, `value` the mode as the inspect shows it.
 */
export function joinedNamespaces(inspect) {
  const hc = foldKeys(foldKeys(inspect)?.hostconfig) ?? {};
  const joined = [];
  for (const { key, field, kind } of JOINABLE_MODES) {
    const m = /^container:([\s\S]*)$/i.exec(String(hc[key] ?? "").trim());
    if (m) joined.push({ key, field, kind, ref: m[1], value: hc[key] });
  }
  return joined;
}

/**
 * The namespaces of other containers the container `inspect` describes is in, of those an exec target
 * is checked for the proxy's own: { field, ref, value } for its PidMode and its IpcMode when one is
 * container:<ref> (joinedNamespaces). server.mjs asks for the proxy's own inspect when there is one.
 */
export function namespaceOwners(inspect) {
  return joinedNamespaces(inspect).filter(({ key }) => key !== "networkmode").map(({ field, ref, value }) => ({ field, ref, value }));
}

/** An Id of the proxy's own container as it may be known: the start of it (12 or more hex digits), or all of it. */
const OWN_ID = /^[0-9a-f]{12,64}$/;

/**
 * Whether `ref`, the container a PidMode or IpcMode names, is the docker-socket-proxy's own, as far as
 * `ids` (the Ids it is known by, OWN_ID) and `name` (its name without the "/") tell. The daemon looks
 * `ref` up as a full Id, then a name (with or without its "/"), then an Id prefix; any of the three that
 * is the proxy's counts, in any case. A prefix longer than the start of the Id the proxy knows is taken
 * as its own when it begins with that start.
 */
function namesOwnContainer(ref, ids, name) {
  const bare = String(ref).toLowerCase().replace(/^\//, "");
  if (name && bare === name) return true;
  return bare !== "" && /^[0-9a-f]+$/.test(bare) && ids.some((id) => id.startsWith(bare) || bare.startsWith(id));
}

/** What the proxy knows of its own container: { ids } (OWN_ID) from `selfId` and its inspect `self`, and { name } without the "/". */
function ownIdentity(selfId, self) {
  const own = foldKeys(self);
  return {
    ids: [own?.id, selfId].map((s) => String(s ?? "").toLowerCase()).filter((s) => OWN_ID.test(s)),
    name: String(own?.name ?? "").toLowerCase().replace(/^\//, ""),
  };
}

/**
 * Why an exec or an attach into the container `inspect` describes (what GET /containers/{ref}/json
 * answers) is refused, or null when it is not.
 *
 * A process in a container holds what the container holds. The create filter keeps the gateway from
 * making a container with the host's powers, but exec and attach took any container on the host,
 * and the proxy's own has the Docker socket and runs as root: an exec into it was the Engine API
 * without a rule. Refused: a container with the engine's socket, data root or dockerd's runtime
 * directory among its mounts (as a bind source, or the socket as a target), or a directory above
 * them; a privileged one; one in a host namespace; one with host devices; one with a capability
 * added beyond NET_RAW and NET_ADMIN (capabilitiesBeyondNetwork), which kali-pentest adds for its
 * scans; one with seccomp or AppArmor unconfined (unconfinedProfile), a seccomp profile of its own that
 * allows every call or a call of GUARDED_SYSCALLS, SELinux labels disabled or of another type than
 * container_t (loosenedSecurityOpt), MaskedPaths or ReadonlyPaths empty or without the paths of the
 * daemon's defaults that SYSTEM_PATHS names (unmaskedSystemPaths), or device cgroup rules; one with a bind
 * of the host's /etc, /root, /proc, /sys or /dev, of a path inside them or of a directory above them
 * (hostDirOf); the engine's paths and those directories as the device of a named volume that binds it as
 * well (volumeBindSource) or as a layer of an overlay (overlayLayers), a named volume of a kernel file
 * system (kernelFileSystemOf) and one on a block device path or a device in another of those directories
 * or in the engine's paths (blockDeviceOf; `volumes` is the daemon's inspect of each, by name, which server.mjs asks for); the proxy's own (`selfId`, the start of its Id),
 * by Id; and one in the PID or IPC namespace of the proxy's own (namespaceOwners), named by
 * its name, its Id or a prefix of it (namesOwnContainer).
 * `self` is the proxy's own inspect, which tells its name and full Id: server.mjs fetches it for a
 * target in another container's namespace. While the proxy knows no Id of its own (no `selfId` and no
 * `self`), a target in any other container's PID or IPC namespace is refused, as it cannot tell that
 * container from its own. This reads the target's own modes; server.mjs then follows a container:<ref>
 * mode along the containers it names (namespaceChainStep), for one along it that is the proxy's own or
 * in a namespace of the host, or that holds what the target is refused for here (heldPowerRefusal).
 * Every other container stays reachable: the MCP docker-exec transport connects to an existing
 * container that the gateway did not start, and the gateway's own runs (`docker run`) attach to the
 * containers they create.
 */
export function execTargetRefusal(inspect, { selfId = null, self = null, volumes = null } = {}) {
  const c = foldKeys(inspect);
  const id = String(c?.id ?? "").toLowerCase();
  if (!c || !/^[0-9a-f]{64}$/.test(id)) return "no container: the daemon's inspect has no container Id";
  const held = heldPowerRefusal(c, { selfId, volumes });
  if (held) return held;
  const { ids, name: ownName } = ownIdentity(selfId, self);
  for (const { field, ref, value } of namespaceOwners(c)) {
    const kind = field === "PidMode" ? "PID" : "IPC";
    if (ids.length === 0) {
      return `a container in another container's ${kind} namespace (${field} ${JSON.stringify(value)}), which the docker-socket-proxy cannot tell from its own: it does not know its own container Id`;
    }
    if (namesOwnContainer(ref, ids, ownName)) return `a container in the docker-socket-proxy's own ${kind} namespace (${field} ${JSON.stringify(value)})`;
  }
  return null;
}

/**
 * Why the container `c` (an inspect with a container Id, its keys folded) holds more of the host's powers
 * than an exec may reach, as execTargetRefusal reads them, or null: the proxy's own container by its Id
 * (`selfId`), the engine among its mounts, privileged, a host namespace, host devices or device cgroup
 * rules, a capability beyond NET_RAW and NET_ADMIN, seccomp or AppArmor unconfined, a seccomp profile
 * that allows every call or a call of GUARDED_SYSCALLS, SELinux labels disabled or of another type than
 * container_t (loosenedSecurityOpt), MaskedPaths or ReadonlyPaths empty or without the paths SYSTEM_PATHS
 * names (unmaskedSystemPaths), a bind of the host's system directories, and those binds and the engine's
 * paths again as the source of a named volume that binds one (volumeBindSource) or as a layer of an
 * overlay volume (overlayLayers), as does a volume that binds a device or has a layer the check cannot
 * place on the host (unplaceableDevice, unplaceableLayer), a volume of a kernel file system
 * (kernelFileSystemOf) and one whose device is a block device path, in another of the host's system
 * directories, in the engine's paths or cannot be placed (blockDeviceOf).
 * `volumes` holds the daemon's inspect of each of its named volumes by name
 * (volumeNamesOf), a Map: a volume it lacks refuses the container, as does one whose inspect is no object.
 * Asked for an exec or attach target and for every container along a namespace it shares through them
 * (namespaceChainStep).
 */
function heldPowerRefusal(c, { selfId = null, volumes = null } = {}) {
  const id = String(c.id ?? "").toLowerCase();
  if (selfId && id.startsWith(String(selfId).toLowerCase())) return "the docker-socket-proxy's own container";
  const hc = foldKeys(c.hostconfig) ?? {};
  if (hc.privileged === true) return "a privileged container";
  // Not CgroupnsMode: on a host with cgroup v1 the daemon gives every container the host's, unasked, and
  // it shows the names of cgroups, no more. A create that asks for it is refused (sanitizeHostConfig).
  for (const mode of ["networkmode", "pidmode", "ipcmode", "utsmode", "usernsmode"]) {
    if (/^host$/i.test(String(hc[mode] ?? "").trim())) return `a container in the host's namespace (${mode} host)`;
  }
  if (Array.isArray(hc.devices) && hc.devices.length > 0) return "a container with host devices";
  // A rule lets the container make and use the device nodes it names, with the default CAP_MKNOD:
  // b *:* rwm is every disk of the host's. The daemon keeps them as the create gave them.
  const rules = hc.devicecgrouprules;
  if (rules != null && !(Array.isArray(rules) && rules.length === 0)) return `a container with device cgroup rules (DeviceCgroupRules ${JSON.stringify(rules)})`;
  const added = capabilitiesBeyondNetwork(hc.capadd);
  if (added.length > 0) return `a container with a capability added beyond NET_RAW and NET_ADMIN (CapAdd ${added.map((cap) => JSON.stringify(cap)).join(", ")})`;
  const unconfined = unconfinedProfile(c, hc);
  if (unconfined) return `a container with ${unconfined.kind} unconfined (${unconfined.shown})`;
  const loosened = loosenedSecurityOpt(hc) ?? unmaskedSystemPaths(hc);
  if (loosened) return loosened;
  const binds = [];
  for (const b of Array.isArray(hc.binds) ? hc.binds : []) {
    const { src, dst } = parseBindEntry(b);
    binds.push({ source: src, target: dst, bind: !isVolumeName(src) });
  }
  for (const raw of [...(Array.isArray(hc.mounts) ? hc.mounts : []), ...(Array.isArray(c.mounts) ? c.mounts : [])]) {
    const m = foldKeys(raw);
    if (!m) continue;
    binds.push({ source: m.source, target: m.target ?? m.destination, bind: String(m.type ?? "bind").toLowerCase() === "bind" });
  }
  const bindRefusal = (list) => {
    for (const { source, target, bind, volume, layer } of list) {
      const shown = `${source} at ${target}${volume ? `, through ${layer ? `the ${layer} of ` : ""}the volume ${volume}` : ""}`;
      if ((bind && reachesEngine(source)) || ENGINE_SOCKET.test(normPath(target))) return `a container with the Docker socket or Docker's data (${shown})`;
      const dir = bind && !TIME_ZONE_FILES.includes(source) ? hostDirOf(source) : null;
      if (dir) return `a container with a bind of the host's ${dir} (${shown})`;
    }
    return null;
  };
  const direct = bindRefusal(binds);
  if (direct) return direct;
  const throughVolumes = [];
  let disk = null;
  for (const { name, target } of volumeMounts(c)) {
    if (!(volumes instanceof Map) || !volumes.has(name)) return `a container with the volume ${name}, which the docker-socket-proxy has not inspected`;
    const v = foldKeys(volumes.get(name));
    if (v === null) return `a container with the volume ${name}, whose inspect the docker-socket-proxy cannot read`;
    const kernel = kernelFileSystemOf(v);
    if (kernel !== null) return `a container with the volume ${name}, of the type ${JSON.stringify(kernel)}: a kernel file system, which the local driver mounts in dockerd's namespaces, the host's`;
    for (const { layer, path } of overlayLayers(v)) {
      if (unplaceableLayer(path)) {
        return `a container with the volume ${name}, whose overlay ${layer} has ${JSON.stringify(path)}, a path that is not absolute, has a ".." component or a backslash: the docker-socket-proxy cannot tell where it leads on the host`;
      }
      throughVolumes.push({ source: path, target, bind: true, volume: name, layer });
    }
    const block = blockDeviceOf(v);
    if (block && !disk) disk = { name, ...block };
    const device = volumeBindSource(v);
    if (device === null) continue;
    if (unplaceableDevice(device)) {
      return `a container with the volume ${name}, which binds ${JSON.stringify(device)}, a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell where it leads on the host`;
    }
    throughVolumes.push({ source: device, target, bind: true, volume: name });
  }
  const bound = bindRefusal(throughVolumes);
  if (bound) return bound;
  // After the binds, so a volume that binds a path in the host's system directories or the engine's keeps the reason of a bind.
  if (!disk) return null;
  const shown = `a container with the volume ${disk.name}, which mounts ${JSON.stringify(disk.device)}`;
  if (!disk.placed) return `${shown}, a path that is not absolute or has a ".." component: the docker-socket-proxy cannot tell whether it is a block device of the host's`;
  if (disk.engine) {
    return `${shown}, a path in Docker's data, its runtime directory or its socket, or a directory above them, where a container can make a block device node: the docker-socket-proxy cannot tell whether it is a disk of the host's`;
  }
  return disk.dir === "/dev"
    ? `${shown}, a block device path (/dev/...): a disk of the host's`
    : `${shown}, a path in the host's ${disk.dir}: the docker-socket-proxy cannot tell whether it leads to a block device of the host's`;
}

/** The most containers the walk along a namespace a target shares passes (namespaceChainStep). */
export const MAX_NAMESPACE_CHAIN = 8;

/** A reference a running container's mode can name: a name, with or without its "/", an Id or the start of one. */
const CONTAINER_REF = /^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/**
 * A time as the daemon's inspect shows it (Created, State.StartedAt: RFC 3339 with up to nine digits of
 * a second, Go's time.RFC3339Nano), in nanoseconds since the epoch as a BigInt, so two in one
 * millisecond still compare; null for anything else.
 */
function inspectTime(value) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(typeof value === "string" ? value : "");
  const ms = m ? Date.parse(`${m[1]}${m[3]}`) : NaN;
  return Number.isFinite(ms) ? BigInt(ms) * 1_000_000n + BigInt((m[2] ?? "").padEnd(9, "0")) : null;
}

/** The State of the container `inspect` describes, its keys folded: { running, startedat }. */
const stateOf = (inspect) => foldKeys(foldKeys(inspect)?.state) ?? {};

/**
 * One step of the walk along the containers through which an exec or attach target shares a namespace
 * of another container (joinedNamespaces), for its mode `field` (PidMode, IpcMode or NetworkMode), after
 * execTargetRefusal has passed the target. The daemon puts a container with container:<ref> into the
 * namespace the process of <ref> is in (moby WithNamespaces: /proc/<its pid>/ns/...), so a target that
 * joins a container that has joined the proxy's, or the host's, is in that namespace too; the target's
 * own mode tells only the first container.
 *
 * `target` is the target's inspect, `links` the containers the walk has reached, in order, each
 * { ref, inspect, volumes }: `ref` the reference the one before names, `inspect` what the daemon answered
 * for it, `volumes` its answer for each of its named volumes (volumeNamesOf), a Map by name.
 * Returns { refusal } when the target is refused; { ref, path, shown } with the reference to inspect
 * next, the path of its inspect and the chain up to it, for a reason; or {} when the chain ends in a
 * container in no other container's namespace of that kind.
 *
 * Refused, for the last container reached: the proxy's own, for a PID or IPC namespace, by its Id or by
 * the reference (namesOwnContainer; `selfId` and `self` as execTargetRefusal's); one in the host's
 * namespace of that kind; one the walk has passed already (a loop); one whose inspect has no container
 * Id; one reached by a name with its "/" that the daemon answers with another container: the daemon
 * looks "/<name>" up as a name alone, the proxy's inspect of <name> as an Id first; and one reached by
 * a reference of hex digits alone that the daemon answers with a container by that name, not with one
 * whose Id begins with it: the daemon looks a name up before an Id prefix, and a create may take any
 * free name, so a container named after the start of another's Id since the one with the mode started
 * answers in place of the one it joined; and one that holds what an exec target is refused for
 * (heldPowerRefusal: the proxy's own by its Id, in a network namespace too, the engine among its mounts,
 * privileged, any host namespace, host devices or device cgroup rules, a capability beyond NET_RAW and
 * NET_ADMIN, seccomp or AppArmor unconfined, a seccomp profile that allows every call or a call of
 * GUARDED_SYSCALLS, SELinux labels disabled or of another type than container_t, systempaths unconfined or
 * a MaskedPaths or ReadonlyPaths list without the paths SYSTEM_PATHS names, a bind of the host's system
 * directories, directly or through a named volume that binds one or has one as an overlay's layer, and a
 * named volume of a kernel file system, on a block device path or with a device in another of the host's
 * system directories, which a link's `volumes` tells as
 * execTargetRefusal's), in each of the three modes: a process in a container's PID namespace reaches the
 * files of its processes through /proc/<pid>/root, and the proxy of another stack holds the Docker socket
 * as this one does. Refused as well: a chain longer than MAX_NAMESPACE_CHAIN, and a reference no running
 * container's mode can name.
 *
 * The daemon resolves container:<ref> when the container with the mode starts, and that container stays
 * in the namespace it joined then, whatever <ref> names later. So a container along the chain is
 * refused as well when it was created at or after the start at which the one before it joined it: a
 * container may be removed through the proxy, and one created under its name since is not the
 * one joined; and when it names a further container and has started again since: it is in the
 * namespace its new start resolved, and what it was in when the one before it joined it, the chain past
 * it, cannot be told. That start is the target's last (State.StartedAt) while it runs; a target that
 * does not run joins what its modes name when it starts, the containers as they are now, and is not
 * compared. A container along the chain counts from its own last start, and as it is now where it does
 * not run while the one before it does not either. An inspect that does not tell a time the check needs
 * (inspectTime) refuses the target.
 */
export function namespaceChainStep(target, field, links, { selfId = null, self = null } = {}) {
  const mode = JOINABLE_MODES.find((m) => m.field === field);
  if (!mode) throw new Error(`not a mode that joins a namespace: ${field}`);
  const { key, kind } = mode;
  const modeOf = (inspect) => (foldKeys(foldKeys(inspect)?.hostconfig) ?? {})[key];
  const idOf = (inspect) => String(foldKeys(inspect)?.id ?? "").toLowerCase();
  const steps = [`${field} ${JSON.stringify(modeOf(target) ?? "")}`, ...links.map(({ ref, inspect }) => `${ref}'s ${field} ${JSON.stringify(modeOf(inspect) ?? "")}`)];
  const shown = (count) => `(${steps.slice(0, count).join(", then ")})`;
  const at = links.length;
  const current = at === 0 ? target : links[at - 1].inspect;
  const nameAt = (i) => (i === 0 ? "the target" : links[i - 1].ref);
  // When the container that names `current` joined it, from the target on: null for the next start.
  let joinedAt = null;
  const referrers = at === 0 ? [] : [target, ...links.slice(0, at - 1).map((link) => link.inspect)];
  for (const [i, referrer] of referrers.entries()) {
    if (joinedAt === null && stateOf(referrer).running === false) continue;
    joinedAt = inspectTime(stateOf(referrer).startedat);
    if (joinedAt === null) return { refusal: `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: the inspect of ${nameAt(i)} does not tell when it started ${shown(i + 1)}` };
  }
  if (at > 0) {
    const { ref } = links[at - 1];
    const c = foldKeys(current);
    const id = idOf(current);
    if (!/^[0-9a-f]{64}$/.test(id)) return { refusal: `a container in the ${kind} namespace of ${ref}, whose inspect has no container Id ${shown(at)}` };
    if (ref.startsWith("/") && String(c.name ?? "") !== ref) {
      return { refusal: `a container in the ${kind} namespace of ${ref}, which names a container by its name, while the daemon answers ${ref.slice(1)} with another container, ${c.name} ${shown(at)}` };
    }
    if (/^[0-9a-f]+$/i.test(ref) && !id.startsWith(ref.toLowerCase())) {
      return { refusal: `a container in the ${kind} namespace of ${ref}, which may name a container by its Id or the start of it, while the daemon answers ${ref} with a container by that name, ${c.name} ${shown(at)}` };
    }
    if (key !== "networkmode") {
      const { ids, name } = ownIdentity(selfId, self);
      if (ids.some((own) => id.startsWith(own)) || namesOwnContainer(ref, ids, name)) {
        return { refusal: `a container in the docker-socket-proxy's own ${kind} namespace ${shown(at)}` };
      }
    }
    if (/^host$/i.test(String(modeOf(current) ?? "").trim())) return { refusal: `a container in the host's ${kind} namespace ${shown(at + 1)}` };
    if (joinedAt !== null) {
      const created = inspectTime(c.created);
      if (created === null) return { refusal: `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: the inspect of ${ref} does not tell when it was created ${shown(at)}` };
      if (created >= joinedAt) {
        const who = nameAt(at - 1);
        return { refusal: `a container in the ${kind} namespace of ${ref}, which the daemon answers with a container created after ${who} last started, ${c.name}: not the one ${who} joined ${shown(at)}` };
      }
    }
    if ([target, ...links.slice(0, -1).map((link) => link.inspect)].some((passed) => idOf(passed) === id)) {
      return { refusal: `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: the chain ${shown(at)} comes back to a container it passed` };
    }
    const held = heldPowerRefusal(c, { selfId, volumes: links[at - 1].volumes ?? null });
    if (held) return { refusal: `a container in the ${kind} namespace of ${ref}, which is ${held} ${shown(at)}` };
  }
  const next = joinedNamespaces(current).find((joined) => joined.key === key);
  if (!next) return {};
  if (at > 0 && joinedAt !== null) {
    const { ref } = links[at - 1];
    const started = inspectTime(stateOf(current).startedat);
    if (started === null) return { refusal: `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: the inspect of ${ref} does not tell when it started ${shown(at + 1)}` };
    if (started > joinedAt) {
      return { refusal: `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: ${ref} has started again since ${nameAt(at - 1)} joined it ${shown(at + 1)}` };
    }
  }
  if (at === MAX_NAMESPACE_CHAIN) {
    return { refusal: `a container whose ${kind} namespace the docker-socket-proxy cannot follow to its end: the chain from ${steps[0]} passes more than ${MAX_NAMESPACE_CHAIN} containers` };
  }
  if (!CONTAINER_REF.test(next.ref)) return { refusal: `a container in the ${kind} namespace of ${JSON.stringify(next.ref)}, which names no container the docker-socket-proxy can look up ${shown(at + 1)}` };
  return { ref: next.ref, path: `/containers/${next.ref.replace(/^\//, "")}/json`, shown: shown(at + 1) };
}

const EXEC_CANON = new Map([
  "User", "Privileged", "Tty", "ConsoleSize", "AttachStdin", "AttachStderr", "AttachStdout",
  "Detach", "DetachKeys", "Env", "WorkingDir", "Cmd",
].map((k) => [k.toLowerCase(), k]));

/**
 * Validate an exec-create (ExecConfig) body: reject Privileged / root User override. Returns the
 * body to forward, rebuilt from the case-folded fields as a create's is, so the daemon reads one
 * value per field, the one checked.
 */
export function sanitizeExecBody(bodyObj) {
  const b = foldFields(bodyObj, "the exec body");
  if (!b) throw new Error("exec body not an object");
  if (b.privileged === true) throw new Error("exec Privileged not allowed");
  if (b.user != null && String(b.user).trim() !== "") throw new Error("exec User override not allowed");
  return Object.fromEntries(Object.entries(b).map(([lk, value]) => [EXEC_CANON.get(lk) ?? lk, value]));
}
