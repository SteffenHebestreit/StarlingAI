/**
 * Filtering docker-socket proxy — the ONLY container that touches
 * /var/run/docker.sock. The gateway talks to it over TCP
 * (DOCKER_HOST=tcp://docker-socket-proxy:2375). It default-DENIES every Engine
 * API endpoint except a minimal allow-list, INSPECTS /containers/create +
 * /exec bodies and refuses escape-shaped containers (host/socket/secret binds, a
 * bind source under the workspace that passes through a symlink on the disk, which
 * it sees read-only, --privileged, host namespaces, dangerous caps, unconfined profiles, a log
 * driver that sends the output off the host, a volume driver but local, a name its own
 * container is looked up by: filter.mjs createNameRefusal), forwards
 * its OWN re-serialized canonical body (so JSON case/duplicate-key tricks fail
 * closed, and a field name outside ASCII, which Go may fold to another, is refused),
 * refuses an exec or attach into a container that holds the engine (its socket, data
 * or runtime directory among its mounts: its own included) or is privileged, in a
 * host namespace, with host devices or device cgroup rules, with a capability added beyond
 * NET_RAW and NET_ADMIN, with seccomp or AppArmor unconfined, a seccomp profile that allows every
 * call or one of mount, unshare, setns, ptrace and the others filter.mjs GUARDED_SYSCALLS names,
 * SELinux labels disabled or of another type than container_t, systempaths unconfined or a list
 * of masked or read-only paths without /proc/kcore, /proc/keys, /proc/sys or /proc/sysrq-trigger,
 * with a bind of the host's /etc, /root, /proc, /sys or /dev, also through a named volume that
 * binds one or has one as an overlay's layer, or with a named volume of the type proc, sysfs or
 * devpts, on a block device path (/dev/...) or with a device in the host's /proc, /sys, /etc or
 * /root or in the engine's paths, where a container can make a block device node, each volume's
 * inspect asked for
 * (volumesOf), or in the PID or IPC namespace of its own container, also
 * through other containers, or in a namespace of the host through them, or in a namespace of a
 * container along them that holds any of these (filter.mjs execTargetRefusal, namespaceChainStep;
 * any other container stays reachable), lets an
 * image create through as a registry pull only and never over an image Compose
 * built (composeBuiltImageRefusal), and transparently splices the attach/exec-start
 * HIJACK streams. Fails CLOSED everywhere. No auth — reachability is the control (internal-only
 * network, never published).
 *
 * I/O runs at the RAW net layer (not http.Server): each connection carries exactly
 * ONE request — we read its head (refused where the daemon could read another
 * request in it: filter.mjs requestHeadRefusal), route/inspect it, then splice the socket to the
 * daemon. `Connection: close` on every forwarded (non-hijack) request means the
 * daemon terminates each response, so we never relay a second, un-inspected request
 * over a kept-alive connection. Doing this at the byte layer also handles the
 * daemon's `101 UPGRADED` hijack identically to a normal response — no http.Server
 * 'upgrade' machinery, which does not interoperate with the docker CLI's Go hijack
 * client through a proxy. Pure security logic lives in filter.mjs (unit-tested).
 */
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { WORKSPACE_VIEW, parseAllowedPrefixes, workspaceBindRefusal, workspaceView } from "./bind-policy.mjs";
import {
  normalizeApiPath, isPassRoute, isCreateRoute, isExecCreateRoute, isImagePullRoute,
  isAttachRoute, isExecStartRoute, sanitizeCreateBody, sanitizeExecBody,
  requestHeadRefusal, parseRequestHead, headerValue, buildRequestHead, imagePull, imageInspectPath, imageComposeProject,
  COMPOSE_PROJECT_LABEL, containerRefOf, execTargetRefusal, foldKeys, joinedNamespaces, namespaceChainStep, namespaceOwners,
  retargetContainerPath, volumeNamesOf, createNameRefusal,
} from "./filter.mjs";

const SOCKET_PATH = process.env.DOCKER_SOCKET_PATH || "/var/run/docker.sock";
const LISTEN_PORT = Number(process.env.PROXY_PORT || 2375);
const MAX_BODY = 256 * 1024;
const MAX_HEAD = 64 * 1024;
const ALLOWED_BIND_PREFIXES = parseAllowedPrefixes(process.env.SAI_WORKSPACE_MOUNT_SOURCE, process.env.SAI_PROXY_ALLOWED_BIND_SOURCES);
// The workspace mount source, which compose binds into this container read-only at WORKSPACE_VIEW: a
// bind source under it is judged on the disk as well (bind-policy.mjs workspaceBindRefusal).
// SAI_PROXY_WORKSPACE_VIEW moves the view, for tests.
const WORKSPACE = workspaceView(process.env.SAI_WORKSPACE_MOUNT_SOURCE, process.env.SAI_PROXY_WORKSPACE_VIEW || WORKSPACE_VIEW);
const CREATE_POLICY = { bindSourceRefusal: (source) => workspaceBindRefusal(source, WORKSPACE) };

const log = (o) => { try { process.stdout.write(JSON.stringify({ t: "docker-proxy", ...o }) + "\n"); } catch { /* ignore */ } };
// The start of this container's own Id: Docker names a container's host after it unless a hostname
// is set, and compose sets none for the proxy. Refused as an exec and attach target (execTargetRefusal),
// which the Docker socket among its mounts refuses as well; so is a target in its PID or IPC namespace,
// named by its name, its Id or a prefix of it, which its own inspect tells (ownInspect).
const SELF_ID = /^[0-9a-f]{12,64}$/.test(os.hostname()) ? os.hostname() : null;
// No create takes the name the proxy's own container is looked up by (filter.mjs createNameRefusal).
const HOSTNAME = os.hostname();
const HEAD_SEP = Buffer.from("\r\n\r\n");
const MAX_INSPECT = 4 * 1024 * 1024;

const message = (err) => (err instanceof Error ? err.message : String(err));

/** How long a refused client may go on sending after its answer before its socket is destroyed. */
const DENY_LINGER_MS = 500;

/**
 * The refusal of a request: its answer, then the socket ends, and is destroyed once the client has
 * closed its side too, or DENY_LINGER_MS after the answer.
 *
 * The server keeps half-open sockets (createProxyServer), so ending ours closed only our side: a
 * client that never closed its own held the socket, outside every timeout, and the server's close()
 * waited for it for good. What the client still sends meanwhile is read and dropped, so the socket
 * is not reset while the answer is on its way, as the gateway drops the body of a request it
 * refused (packages/core/src/gateway/unread-body.ts).
 */
function deny(client, code, reason, method, path) {
  log({ decision: "DENY", method, path, reason, code });
  const body = JSON.stringify({ message: `docker-socket-proxy refused: ${reason}` });
  try {
    client.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? "Forbidden"}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  } catch { try { client.destroy(); } catch { /* ignore */ } return; }
  const linger = setTimeout(() => { try { client.destroy(); } catch { /* ignore */ } }, DENY_LINGER_MS);
  linger.unref();
  client.once("close", () => clearTimeout(linger));
  client.resume();
}

/**
 * GET `path` from the daemon, for the proxy's own checks (never a client's request): resolves
 * { status, body } with the body parsed as JSON, null when it is not; rejects when the daemon
 * cannot be reached, does not answer within ten seconds, or answers more than MAX_INSPECT.
 */
export function daemonGetJson(path, connect = () => net.connect({ path: SOCKET_PATH })) {
  return new Promise((resolve, reject) => {
    const req = http.request({ method: "GET", path, headers: { Host: "docker" }, createConnection: () => connect() }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_INSPECT) { req.destroy(new Error("daemon answer too large")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
      res.on("error", reject);
    });
    req.setTimeout(10_000, () => req.destroy(new Error("daemon did not answer")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Exec-create and attach: inspect the container the path names, refuse one that holds more of the
 * host's powers than an exec may reach (filter.mjs execTargetRefusal says which), and hand
 * `forward` the path that names it by the Id the daemon gave, so the call reaches the container that
 * was checked.
 */
async function forwardToCheckedTarget(client, method, rawPath, p, forward) {
  const ref = containerRefOf(p);
  let inspected;
  try { inspected = await daemonGetJson(`/containers/${ref}/json`); }
  catch (err) { return deny(client, 502, `could not inspect the container ${ref}: ${message(err)}`, method, p); }
  if (inspected.status === 404) return deny(client, 404, `no such container: ${ref}`, method, p);
  if (inspected.status !== 200) return deny(client, 502, `the inspect of the container ${ref} answered ${inspected.status}`, method, p);
  const ofTarget = await volumesOf(inspected.body, `the container ${ref}`);
  if (ofTarget.refusal) return deny(client, ofTarget.refusal.code, ofTarget.refusal.reason, method, p);
  // A target in another container's PID or IPC namespace is refused when that container is the proxy's
  // own, which the mode may name by its name or Id: both are in its own inspect, asked for only then.
  let self = null;
  if (SELF_ID && namespaceOwners(inspected.body).length > 0) {
    const own = await ownInspect();
    if (own.refusal) return deny(client, own.refusal.code, own.refusal.reason, method, p);
    self = own.inspect;
  }
  const refusal = execTargetRefusal(inspected.body, { selfId: SELF_ID, self, volumes: ofTarget.volumes });
  if (refusal) return deny(client, 403, `exec and attach are not permitted into ${refusal}`, method, p);
  const chained = await namespaceChainRefusal(inspected.body, self);
  if (chained) return deny(client, chained.code, chained.code === 403 ? `exec and attach are not permitted into ${chained.reason}` : chained.reason, method, p);
  let target;
  try { target = retargetContainerPath(rawPath, String(foldKeys(inspected.body).id).toLowerCase()); }
  catch (err) { return deny(client, 400, message(err), method, p); }
  // Answered here as well: a throw out of an async call nobody awaits would end the process.
  try { return forward(target); }
  catch (err) { return deny(client, 500, message(err), method, p); }
}

/**
 * Why the exec or attach target `target` (its inspect) is refused for a namespace it shares through
 * other containers, as { code, reason }, or null: for each of its PidMode, IpcMode and NetworkMode that
 * is container:<ref>, the containers along the chain are inspected in turn (filter.mjs
 * namespaceChainStep says which is next and which refuses the target), so one that joins a container in
 * the proxy's PID or IPC namespace, or in a namespace of the host, is refused as one that joins the
 * proxy or the host itself, and one that joins a container that holds what an exec target is refused
 * for, the proxy of another stack among them, as one that is that container. `self` is the proxy's own
 * inspect, or null. A container along the chain the
 * daemon does not know refuses the target with a 403, as the proxy cannot tell whose namespace it is in;
 * an inspect that fails, with a 502.
 */
async function namespaceChainRefusal(target, self) {
  for (const { field, kind } of joinedNamespaces(target)) {
    const links = [];
    for (;;) {
      const step = namespaceChainStep(target, field, links, { selfId: SELF_ID, self });
      if (step.refusal) return { code: 403, reason: step.refusal };
      if (!step.ref) break;
      let answer;
      try { answer = await daemonGetJson(step.path); }
      catch (err) { return { code: 502, reason: `could not inspect the container ${step.ref} ${step.shown}: ${message(err)}` }; }
      if (answer.status === 404) {
        return { code: 403, reason: `a container in the ${kind} namespace of ${step.ref}, which the daemon does not know ${step.shown}: the docker-socket-proxy cannot tell whose namespace that is` };
      }
      if (answer.status !== 200) return { code: 502, reason: `the inspect of the container ${step.ref} ${step.shown} answered ${answer.status}` };
      const ofLink = await volumesOf(answer.body, `the container ${step.ref} ${step.shown}`);
      if (ofLink.refusal) return ofLink.refusal;
      links.push({ ref: step.ref, inspect: answer.body, volumes: ofLink.volumes });
    }
  }
  return null;
}

/**
 * The daemon's inspect of each named volume among the mounts of the container `inspect` describes
 * (filter.mjs volumeNamesOf), as { volumes }, a Map by name, for execTargetRefusal and
 * namespaceChainStep: a volume made with o=bind and device=<path> binds that path, one made with
 * type=proc mounts the host's /proc, an overlay's o names its layers and type=ext4 device=/dev/sda1 a
 * disk, which only the volume's own inspect (GET /volumes/<name>) tells. { refusal: { code: 502,
 * reason } } when an inspect fails or answers other than 200, a volume the daemon does not know among them, or answers for another
 * volume than the one asked for, or for none (its Name is not that name, exactly, as the daemon looks a
 * volume up): the check fails closed, as ownInspect does for an answer for another container. `who`
 * names the container in the reason.
 */
async function volumesOf(inspect, who) {
  const volumes = new Map();
  for (const name of volumeNamesOf(inspect)) {
    let answer;
    try { answer = await daemonGetJson(`/volumes/${encodeURIComponent(name)}`); }
    catch (err) { return { refusal: { code: 502, reason: `could not inspect the volume ${name} of ${who}: ${message(err)}` } }; }
    if (answer.status !== 200) return { refusal: { code: 502, reason: `the inspect of the volume ${name} of ${who} answered ${answer.status}` } };
    const answered = foldKeys(answer.body)?.name;
    if (typeof answered !== "string" || answered === "") return { refusal: { code: 502, reason: `the inspect of the volume ${name} of ${who} names no volume` } };
    if (answered !== name) {
      return { refusal: { code: 502, reason: `the inspect of the volume ${name} of ${who} answered for another volume (${JSON.stringify(answered)})` } };
    }
    volumes.set(name, answer.body);
  }
  return { volumes };
}

/**
 * The proxy's own container as the daemon describes it (GET /containers/{SELF_ID}/json), as { inspect },
 * or { refusal: { code, reason } } when the daemon does not answer it: the check of a target in another
 * container's namespace fails closed then.
 *
 * The daemon looks SELF_ID up as a full Id, then as a name, and only then as an Id prefix, and SELF_ID
 * was a name any create could take (POST /containers/create?name=<it>). A container so named answers in
 * the proxy's place, and the check took its name for the proxy's: a target in the namespace of the
 * proxy named by its real name passed. A create through the proxy is refused that name now
 * (createNameRefusal), but one made on the host or before may be there: so an answer whose Id does not
 * begin with SELF_ID is refused as well.
 */
async function ownInspect() {
  let answer;
  try { answer = await daemonGetJson(`/containers/${SELF_ID}/json`); }
  catch (err) { return { refusal: { code: 502, reason: `could not inspect the docker-socket-proxy's own container ${SELF_ID}: ${message(err)}` } }; }
  if (answer.status !== 200) return { refusal: { code: 502, reason: `the inspect of the docker-socket-proxy's own container ${SELF_ID} answered ${answer.status}` } };
  const id = String(foldKeys(answer.body)?.id ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) {
    return { refusal: { code: 502, reason: `the inspect of the docker-socket-proxy's own container ${SELF_ID} has no container Id` } };
  }
  if (!id.startsWith(SELF_ID)) {
    return { refusal: { code: 502, reason: `the inspect of the docker-socket-proxy's own container ${SELF_ID} answered for another container (${id}): a container named ${SELF_ID} hides it` } };
  }
  return { inspect: answer.body };
}

/**
 * Why a pull (filter.mjs imagePull) may not be forwarded, as { code, reason }, or null. A pull puts
 * what it fetches under the reference it names and so replaces the host's image of that reference,
 * and the images are the host's: the proxy allowed a pull of a stack's own image names, this
 * stack's or another's on the host, and the next sandbox or gateway ran whatever the registry holds
 * under that name in place of what Compose built. So the image the pull would replace is inspected
 * first, under the reference the daemon reads, and one whose labels carry com.docker.compose.project
 * (Compose built it, for any project) is refused: a stack's images are rebuilt with docker compose,
 * never pulled over. One the host does not have (404), or one without that label, is pulled as
 * before.
 *
 * Inspected without a platform, the image the reference names on the host, whatever variant the
 * pull asks for; with the pull's platform as well, from API 1.49 on, where the daemon reads one, so
 * a variant of that platform Compose built is found too. An inspect that fails refuses the pull with
 * a 502.
 */
async function composeBuiltImageRefusal(pull) {
  const paths = [imageInspectPath(pull.inspect, null)];
  if (pull.platform) {
    const version = await daemonApiVersion();
    if (version.refusal) return version.refusal;
    if (version.at >= 1049) paths.push(`/v${version.text}${imageInspectPath(pull.inspect, pull.platform)}`);
  }
  for (const path of paths) {
    let inspected;
    try { inspected = await daemonGetJson(path); }
    catch (err) { return { code: 502, reason: `could not inspect the image ${pull.image}: ${message(err)}` }; }
    if (inspected.status === 404) continue;
    if (inspected.status !== 200) return { code: 502, reason: `the inspect of the image ${pull.image} answered ${inspected.status}` };
    const project = imageComposeProject(inspected.body);
    if (project !== null) {
      return { code: 403, reason: `the image ${pull.image} carries the label ${COMPOSE_PROJECT_LABEL}=${project}: Compose built it, and a pull through the docker-socket-proxy does not replace it (rebuild it with docker compose)` };
    }
  }
  return null;
}

/**
 * The daemon's API version (GET /version, ApiVersion), the newest it speaks, as { text, at } with
 * `at` major * 1000 + minor, or { refusal: { code, reason } } when it does not tell.
 */
async function daemonApiVersion() {
  let answer;
  try { answer = await daemonGetJson("/version"); }
  catch (err) { return { refusal: { code: 502, reason: `could not ask the daemon its version: ${message(err)}` } }; }
  if (answer.status !== 200) return { refusal: { code: 502, reason: `the daemon's version answered ${answer.status}` } };
  const m = /^(\d+)\.(\d+)$/.exec(String(foldKeys(answer.body)?.apiversion ?? ""));
  if (!m) return { refusal: { code: 502, reason: "the daemon's version names no API version" } };
  return { text: `${m[1]}.${m[2]}`, at: Number(m[1]) * 1000 + Number(m[2]) };
}

/** A request head with its request target replaced, every header kept verbatim. */
function withRequestTarget(rawHead, target) {
  const text = rawHead.toString("latin1");
  const lineEnd = text.indexOf("\r\n");
  const [method, , version] = text.slice(0, lineEnd).split(" ");
  return Buffer.from(`${method} ${target} ${version}${text.slice(lineEnd)}`, "latin1");
}

/**
 * Open a daemon connection, write the initial bytes (request head [+ body]), then
 * relay ONLY daemon→client and never client→daemon. Every non-hijack request is
 * already fully forwarded and carries a rebuilt `Connection: close` head, so the
 * daemon terminates the response and we never relay a pipelined, un-inspected
 * second request. (Hijacks take the separate spliceHijack path below.)
 *
 * Once the daemon has closed its side, ours is closed too. The connection is half-open, so the
 * daemon's FIN alone ended only the client: every forwarded request left a daemon socket behind, and
 * the compose healthcheck alone (a GET /_ping every 15 s) had the proxy OOM-killed at its 128m limit
 * in about three days, failing every docker call in flight (found 2026-10-08).
 */
export function toDaemon(client, initialWrites, connect = () => net.connect({ path: SOCKET_PATH, allowHalfOpen: true })) {
  const daemon = connect();
  const kill = () => { try { client.destroy(); } catch { /* ignore */ } try { daemon.destroy(); } catch { /* ignore */ } };
  daemon.on("error", kill);
  client.on("error", kill);
  daemon.on("connect", () => {
    for (const w of initialWrites) if (w && w.length) daemon.write(w);
    daemon.pipe(client);
    daemon.on("end", () => { try { client.end(); } catch { /* ignore */ } try { daemon.end(); } catch { /* ignore */ } });
  });
}

const DOCKER_STREAM_CT = /content-type:\s*application\/vnd\.docker\.(raw|multiplexed)-stream/i;

/**
 * attach / exec-start splice. These cannot be head-rebuilt (the daemon needs the
 * client's `Upgrade: tcp` verbatim to hijack), so `Connection: close` can't be
 * forced on the request. Instead we watch the DAEMON's response and open the
 * client→daemon (stdin) direction ONLY once the daemon has actually switched to a
 * raw stream — a `101 UPGRADED` status or a docker raw/multiplexed-stream
 * Content-Type. For any ordinary HTTP response (exec-start with Detach:true → 200,
 * a bogus/nonexistent id → 404, an error) we relay the response and half-close the
 * daemon write side, so a second request the client pipelined after the head can
 * never be parsed by the daemon as a fresh, UN-inspected Engine API call. Bytes
 * past the declared Content-Length are withheld until — and only fed as raw stdin
 * after — a confirmed hijack; on a non-hijack they are dropped, never forwarded.
 */
export function spliceHijack(client, headers, rawHead, rest, connect = () => net.connect({ path: SOCKET_PATH, allowHalfOpen: true })) {
  const daemon = connect();
  const kill = () => { try { client.destroy(); } catch { /* ignore */ } try { daemon.destroy(); } catch { /* ignore */ } };
  daemon.on("error", kill);
  client.on("error", kill);
  const cl = Number(headerValue(headers, "content-length") || 0);
  const body = rest.slice(0, cl);
  const heldClientBytes = rest.slice(cl); // pipelined past the declared body — never an Engine API request to the daemon
  let respBuf = Buffer.alloc(0);
  let decided = false;
  daemon.on("connect", () => {
    daemon.write(rawHead);
    if (body.length) daemon.write(body);
    const onResp = (chunk) => {
      if (decided) return;
      respBuf = Buffer.concat([respBuf, chunk]);
      const idx = respBuf.indexOf(HEAD_SEP);
      if (idx === -1) { if (respBuf.length > MAX_HEAD) { decided = true; kill(); } return; }
      decided = true;
      daemon.removeListener("data", onResp);
      const respHead = respBuf.slice(0, idx).toString("latin1");
      const statusLine = respHead.split("\r\n")[0] || "";
      const isHijack = /^HTTP\/\d\.\d\s+101\b/.test(statusLine) || DOCKER_STREAM_CT.test(respHead);
      client.write(respBuf);           // replay everything seen so far (head + any early stream bytes)
      respBuf = null;
      daemon.pipe(client);             // daemon → client for the rest of the response / stream
      daemon.on("end", () => { try { client.end(); } catch { /* ignore */ } });
      if (isHijack) {
        if (heldClientBytes.length) daemon.write(heldClientBytes); // legit stdin on the now-raw stream
        client.pipe(daemon);
        client.on("end", () => { try { daemon.end(); } catch { /* ignore */ } });
      } else {
        // Not a hijack: never relay client→daemon; half-close so the daemon closes
        // after this response instead of reading a smuggled second request.
        try { daemon.end(); } catch { /* ignore */ }
      }
    };
    daemon.on("data", onResp);
    // A daemon that hangs up before a complete response head leaves nothing to relay either way, so
    // our side of its half-open connection is closed too, or the socket is held as toDaemon's was.
    // After the decision each branch above closes that side itself: a hijack keeps it open for stdin
    // until the client is done.
    daemon.on("end", () => {
      try { client.end(); } catch { /* ignore */ }
      if (!decided) { try { daemon.end(); } catch { /* ignore */ } }
    });
  });
}

function handleRequest(client, method, rawPath, headers, rawHead, rest) {
  const p = normalizeApiPath(rawPath);

  // Hijack streams: replay the ORIGINAL head verbatim (keeps Connection: Upgrade /
  // Upgrade: tcp) but gate the client→daemon direction on a real stream switch so a
  // non-hijacking response (Detach:true / 404) cannot be followed by a pipelined,
  // un-inspected Engine API request. See spliceHijack. An attach first has its target checked, as
  // an exec-create below; an exec-start runs an exec instance, whose container that check chose.
  // The check answers every failure itself; a throw past that is answered here.
  const guarded = (pending) => pending.catch((err) => deny(client, 500, message(err), method, p));
  if (isAttachRoute(method, p)) {
    return guarded(forwardToCheckedTarget(client, method, rawPath, p, (target) => {
      log({ decision: "TUNNEL", method, path: p });
      spliceHijack(client, headers, withRequestTarget(rawHead, target), rest);
    }));
  }
  if (isExecStartRoute(method, p)) {
    log({ decision: "TUNNEL", method, path: p });
    return spliceHijack(client, headers, rawHead, rest);
  }

  // create / exec-create: buffer the (bounded) JSON body, inspect + rebuild canonical.
  if (isCreateRoute(method, p) || isExecCreateRoute(method, p)) {
    const cl = Number(headerValue(headers, "content-length") || 0);
    if (cl > MAX_BODY) return deny(client, 413, "create/exec body too large", method, p);
    const named = isCreateRoute(method, p) ? createNameRefusal(rawPath, { hostname: HOSTNAME, selfId: SELF_ID }) : null;
    if (named) return deny(client, 403, named, method, p);
    let body = Buffer.from(rest);
    const finish = () => {
      let obj;
      try { obj = JSON.parse(body.toString("utf8") || "{}"); }
      catch { return deny(client, 400, "create/exec body is not valid JSON", method, p); }
      let canonical;
      try { canonical = isCreateRoute(method, p) ? sanitizeCreateBody(obj, ALLOWED_BIND_PREFIXES, CREATE_POLICY) : sanitizeExecBody(obj); }
      catch (err) { return deny(client, 403, err instanceof Error ? err.message : String(err), method, p); }
      const outBody = Buffer.from(JSON.stringify(canonical), "utf8");
      const send = (target) => {
        const head = buildRequestHead(method, target, headers, { contentLength: outBody.length, contentType: "application/json" });
        log({ decision: "ALLOW", method, path: p });
        toDaemon(client, [Buffer.from(head, "latin1"), outBody]);
      };
      if (isExecCreateRoute(method, p)) return guarded(forwardToCheckedTarget(client, method, rawPath, p, send));
      send(rawPath);
    };
    if (body.length >= cl) return finish();
    // The server keeps half-open sockets (createProxyServer), so a client that closes before its
    // body is complete has to be answered here.
    const onEnd = () => { client.removeListener("data", onBody); deny(client, 400, "create/exec body incomplete", method, p); };
    const onBody = (c) => {
      body = Buffer.concat([body, c]);
      if (body.length > MAX_BODY) { client.removeListener("data", onBody); client.removeListener("end", onEnd); return deny(client, 413, "create/exec body too large", method, p); }
      if (body.length >= cl) { client.removeListener("data", onBody); client.removeListener("end", onEnd); finish(); }
    };
    client.on("data", onBody);
    client.once("end", onEnd);
    return;
  }

  // image pull: allow a registry pull (fromImage) but never an import (fromSrc), with the query
  // rebuilt from the reference the daemon reads (filter.mjs imagePull), and never of an image Compose
  // built (composeBuiltImageRefusal). A pull has no body: none is forwarded, nor a Content-Type, so the
  // daemon reads no form, whose keys it would take with the query's.
  if (isImagePullRoute(method, p)) {
    let pull;
    try { pull = imagePull(rawPath); }
    catch (err) { return deny(client, 403, message(err), method, p); }
    return guarded(composeBuiltImageRefusal(pull).then((refused) => {
      if (refused) return deny(client, refused.code, refused.reason, method, p);
      log({ decision: "ALLOW", method, path: p });
      const kept = headers.filter(([name]) => name.toLowerCase() !== "content-type");
      return toDaemon(client, [Buffer.from(buildRequestHead(method, pull.target, kept, { contentLength: 0 }), "latin1")]);
    }));
  }

  if (isPassRoute(method, p)) {
    log({ decision: "PASS", method, path: p });
    return toDaemon(client, [Buffer.from(buildRequestHead(method, rawPath, headers), "latin1"), rest]);
  }

  return deny(client, 403, "endpoint not on allow-list", method, p);
}

/**
 * allowHalfOpen: the docker CLI half-closes an attach connection as soon as it has no stdin to
 * send (CloseWrite), then reads the container's output on it. Without it Node ends the client
 * socket on that FIN, and every attached `docker run` through the proxy exited 0 with no output:
 * the sandbox's shell_exec / run_script returned "(no output)" for every command (found
 * 2026-10-07). Every forwarding path ends the client itself once the daemon is done; a client
 * that closes before its request head is complete is closed here.
 */
export function createProxyServer() {
  return net.createServer({ allowHalfOpen: true }, handleConnection);
}

function handleConnection(client) {
  client.setNoDelay(true);
  let buf = Buffer.alloc(0);
  let routed = false;
  client.on("end", () => { if (!routed) { try { client.destroy(); } catch { /* ignore */ } } });
  const onHead = (chunk) => {
    if (routed) return;
    buf = Buffer.concat([buf, chunk]);
    const idx = buf.indexOf(HEAD_SEP);
    if (idx === -1) {
      if (buf.length > MAX_HEAD) { routed = true; client.removeListener("data", onHead); deny(client, 431, "request head too large", "?", "?"); }
      return;
    }
    routed = true;
    client.removeListener("data", onHead);
    const rawHead = buf.slice(0, idx + HEAD_SEP.length);
    const rest = buf.slice(idx + HEAD_SEP.length);
    const head = buf.slice(0, idx).toString("latin1");
    const malformed = requestHeadRefusal(head);
    if (malformed) return deny(client, 400, `a malformed request head: ${malformed}`, "?", "?");
    const parsed = parseRequestHead(head);
    handleRequest(client, parsed.method, parsed.rawPath, parsed.headers, rawHead, rest);
  };
  client.on("data", onHead);
  client.on("error", () => { try { client.destroy(); } catch { /* ignore */ } });
}

const server = createProxyServer();
server.on("error", (err) => { log({ event: "server-error", message: err.message }); });

// Only bind when run as the entry point (`node server.mjs`); stays importable for tests.
const isMain = import.meta.url === pathToFileURL(process.argv[1] || "").href;
if (isMain) {
  server.listen(LISTEN_PORT, "0.0.0.0", () => log({ event: "listening", port: LISTEN_PORT, socket: SOCKET_PATH, allowedBindPrefixes: ALLOWED_BIND_PREFIXES, workspaceView: WORKSPACE?.view ?? null }));
}
