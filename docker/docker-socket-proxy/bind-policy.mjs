/**
 * Bind-source policy for the filtering docker-socket proxy.
 *
 * The daemon receives host bind mounts as `HostConfig.Binds` ("src:dst[:opts]")
 * or `HostConfig.Mounts` ([{Type:"bind",Source,...}]). A compromised gateway that
 * could bind the docker socket, host root, /etc, a secret file, or an SSH/cloud
 * credential dir would own the host. Policy: a HOST-PATH bind source is allowed
 * ONLY when it sits under an explicitly-configured workspace prefix (default
 * allow-list, fail closed) AND does not match a sensitive pattern (defense in
 * depth for secret files that may live under the workspace). A source that is a
 * volume's name is allowed — attacker-minted local-bind volumes are blocked
 * separately by denying POST /volumes/create. Any other source is refused.
 *
 * The text check (isAllowedBindSource) cannot see a symlink: one under an allowed
 * prefix passes, and the daemon follows it when it mounts the source, to the docker
 * socket or / as well. The gateway writes the workspace (docker-compose.yml,
 * .:/workspace), and so does code in its sandboxes. So a source under the workspace
 * mount source is also judged on the disk (workspaceBindRefusal): compose binds that
 * directory into the proxy read-only at WORKSPACE_VIEW, and a source any component of
 * which is a symlink there, or whose real path leaves it, is refused, as is every
 * source under it while the proxy cannot see it. Left open: a swap of a component
 * between this check and the daemon's mount, and the extra prefixes of
 * SAI_PROXY_ALLOWED_BIND_SOURCES outside the workspace, which the proxy does not see.
 *
 * Mirrors packages/core/src/tools/docker-safety.ts isSensitiveMountSource; kept in
 * parity by a unit test.
 */
import fs from "node:fs";
import path from "node:path";

/** Normalize a path for comparison: backslashes→slashes, collapse //, resolve
 *  . and .. segments, strip trailing slash, lowercase. Windows drive letters
 *  ("F:\x") become "f:/x". The broader reading of a backslash suits a deny match
 *  (execTargetRefusal); a bind source is taken only spelled as the daemon reads it
 *  (isAllowedBindSource). */
export function normPath(p) {
  const raw = String(p ?? "").trim().replace(/\\/g, "/");
  const parts = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { parts.push(seg); continue; } // keep .. so an escaping source can't be normalized to look safe
    parts.push(seg);
  }
  const leading = raw.startsWith("/") ? "/" : "";
  return (leading + parts.join("/")).replace(/\/+$/, "").toLowerCase() || (leading || "");
}

// Secret files/dirs that must never be bound, even if they sit under the
// workspace prefix. Matched against the normalized source.
const SENSITIVE_PATTERNS = [
  /docker\.sock/,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)\.starlingai(\/|$)/,
  /credential/,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.kube(\/|$)/,
  /(^|\/)\.docker(\/|$)/,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.|$)/,
];

/** Absolute host path? (POSIX "/x" or Windows "C:\x" / "c:/x") */
export function isHostPath(src) {
  const s = String(src ?? "").trim();
  return s.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(s);
}

/** Whether a bind source is a volume's name as Docker takes one, and not a path of any form. */
export const isVolumeName = (src) => typeof src === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(src);

/**
 * Decide whether a bind SOURCE is allowed. `allowedPrefixes` is the caller's
 * configured workspace roots (raw strings; normalized here). A host path spelled
 * otherwise than the daemon reads it is denied (spellingRefusal): normPath trims
 * and reads a backslash as a slash, so /srv/starlingai\x, on a Linux host the
 * entry `starlingai\x` of /srv, counted as under /srv/starlingai. A source that is
 * no host path is a volume, by its name, or denied: \\wsl$\Ubuntu\..., which
 * Docker Desktop mounts, passed as the name of one, and no check looked at it.
 */
export function isAllowedBindSource(src, allowedPrefixes) {
  const s = String(src ?? "").trim();
  if (!s) return false;                          // empty → deny
  if (!isHostPath(s)) return isVolumeName(src);  // a volume by its name → allowed (volume-create is denied), anything else → deny
  if (spellingRefusal(src) !== null) return false; // white space at an end, a backslash in the Linux form, a drive path's component ending in a dot → deny
  const n = normPath(s);
  if (n.includes("..")) return false;            // any traversal → deny
  for (const re of SENSITIVE_PATTERNS) if (re.test(n)) return false; // secret path → deny even under workspace
  // Must sit under an allowed workspace prefix (fail closed otherwise).
  for (const prefixRaw of allowedPrefixes) {
    const p = normPath(prefixRaw);
    if (!p) continue;
    if (n === p || n.startsWith(p + "/")) return true;
  }
  return false;
}

/**
 * For a configured workspace prefix, also emit the form the Docker daemon may
 * actually receive. On Docker Desktop (Windows/WSL2) a Windows host path
 * `X:\dir` is presented to the Linux daemon as `/run/desktop/mnt/host/x/dir`
 * (mirrors scripts/sai.mjs resolveWorkspaceMount). Emitting both variants means
 * the allow-list matches regardless of which form the gateway's docker CLI put
 * in the create body — without a fragile manual socket tap. Both variants point
 * at the SAME workspace, so this widens nothing outside it. */
export function deriveWorkspacePrefixVariants(prefix) {
  const p = String(prefix ?? "").trim();
  if (!p) return [];
  const out = [p];
  const win = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  if (win) out.push(`/run/desktop/mnt/host/${win[1].toLowerCase()}/${win[2].replace(/\\/g, "/")}`);
  return out;
}

/** Parse the comma/newline-separated allow-prefix env into a clean list,
 *  expanding each entry to its daemon-path variants. */
export function parseAllowedPrefixes(...envValues) {
  const out = [];
  for (const v of envValues) {
    if (!v) continue;
    for (const part of String(v).split(/[,\n]/)) {
      const t = part.trim();
      if (t) for (const variant of deriveWorkspacePrefixVariants(t)) out.push(variant);
    }
  }
  return out;
}

/** Where docker-compose.yml binds the workspace mount source into the proxy, read-only. */
export const WORKSPACE_VIEW = "/host-workspace";

/**
 * The workspace mount source as the proxy sees it: `mountSource` is SAI_WORKSPACE_MOUNT_SOURCE, the
 * host path every workspace bind of the gateway starts with (resolveDockerWorkspaceMountSource), in
 * each form the daemon may receive (deriveWorkspacePrefixVariants), and `view` the directory where
 * compose binds it into the proxy. Null without a host path: none set, or a named volume, which has
 * no path to follow.
 *
 * The forms, and where a source under them is looked up:
 *   - Linux host: SAI_WORKSPACE_MOUNT_SOURCE is the repository's path, `sai start`'s working
 *     directory (/srv/starlingai), which the gateway has at /workspace; a source
 *     /srv/starlingai/workspace/users/a is looked up at <view>/workspace/users/a, its case as given.
 *   - Docker Desktop on Windows: the drive path (F:\StarlingAI, what `sai start` sets when Windows'
 *     own Node runs it) or the VM's path for it (/run/desktop/mnt/host/f/StarlingAI, set from WSL
 *     or an MSYS working directory). The gateway appends its offset with forward slashes
 *     (F:\StarlingAI/workspace/users/a), and Docker Desktop hands the daemon either form. Both are
 *     taken and map to <view>/workspace/users/a, case folded, as the drive does.
 */
export function workspaceView(mountSource, view = WORKSPACE_VIEW) {
  const source = String(mountSource ?? "").trim();
  if (!source || !isHostPath(source)) return null;
  return { prefixes: deriveWorkspacePrefixVariants(source), view };
}

/**
 * Why the host path `src` is refused for its spelling, or null: the proxy checks a bind source only
 * spelled as the daemon reads it. A Linux daemon takes the source as it comes (moby's linuxParser: the
 * text before the first colon, then path.Clean), so white space at either end stays part of the path,
 * a name's on the host, and a backslash is a character of a name, not a separator. The proxy trimmed
 * the source and split it at a backslash as well, and so judged another path than the daemon mounted:
 * a symlink named `x ` or `a\b` in the workspace was looked up as `x` or `a/b`, which are not there,
 * and passed. A backslash separates only in a drive path (F:\...), Windows' own form. The gateway and
 * the docker CLI send neither shape.
 *
 * Docker Desktop on Windows drops a trailing dot of a path component on its way to the drive, as
 * Windows does, so a drive path (F:\..., F:/...) or Docker Desktop's form of one
 * (/run/desktop/mnt/host/<drive>/..., also with a doubled "/" or a "." segment, which path.Clean
 * drops: foldsCase) any component of which ends in a dot is refused: the proxy looked up `escape.` in
 * its view, found nothing and passed the source, which is `escape`, a symlink, to Docker Desktop. The
 * "." and ".." segments are left to the rest of the checks: path.Clean drops the one, and the other is
 * refused.
 */
function spellingRefusal(src) {
  const text = String(src ?? "");
  if (text !== text.trim()) return "the source begins or ends in white space, which the daemon keeps: on the host it is part of a name";
  if (text.startsWith("/") && text.includes("\\")) return "the source has a backslash, which a Linux host keeps as part of a name: it separates nothing there";
  if (foldsCase(text)) {
    const dotted = text.split(/[\\/]/).find((seg) => seg !== "." && seg !== ".." && seg.endsWith("."));
    if (dotted !== undefined) {
      return `the source has a component that ends in a dot (${JSON.stringify(dotted)}), which Docker Desktop drops on its way to the drive, as Windows does: the daemon would mount another path than the one checked`;
    }
  }
  return null;
}

/**
 * A host path as the daemon reads it: whether it is a drive path, and its segments, without empty and
 * "." segments, which path.Clean drops. A drive path splits at either separator, every other at "/"
 * alone, as a Linux host does.
 */
const readHostPath = (p) => {
  const text = String(p ?? "");
  const drive = /^[a-zA-Z]:[\\/]/.test(text);
  return { drive, parts: (drive ? text.replace(/\\/g, "/") : text).split("/").filter((s) => s !== "" && s !== ".") };
};

/** Where Docker Desktop's VM has the Windows drives: /run/desktop/mnt/host/<drive>/.... */
const DESKTOP_HOST = ["run", "desktop", "mnt", "host"];

/**
 * A Windows drive path, or Docker Desktop's form of one: a drive that ignores case. The form is told
 * from the path as the daemon reads it (readHostPath), without empty and "." segments, which path.Clean
 * drops: //run/desktop/..., /run/./desktop/... and /./run/desktop/... reach the drive as well.
 */
const foldsCase = (p) => {
  const s = String(p).trim();
  const { drive, parts } = readHostPath(s);
  return drive || (s.startsWith("/") && parts.length >= DESKTOP_HOST.length && DESKTOP_HOST.every((seg, i) => parts[i].toLowerCase() === seg));
};

/**
 * Why a bind of the host path `src` is refused for what it is on the host's disk, or null; `workspace`
 * is workspaceView's, `io` node:fs (tests hand another). A source outside the workspace mount source,
 * a named volume, or no workspace at all is left to the text check (null). A host path spelled
 * otherwise than the daemon reads it is refused wherever it points (spellingRefusal): white space at
 * either end, a backslash in the Linux form, or a component of a drive path's form that ends in a dot.
 * The source is split as the daemon splits it, a drive
 * path at either separator and every other at "/" alone, and matched against the workspace's forms of
 * its own kind only, each component looked up as spelled.
 *
 * The daemon resolves a bind's source on the host when it mounts it and follows every symlink on the
 * way, so a source under the workspace is looked up where the proxy sees it (workspaceView) and refused
 * when any of its components there is a symlink (each is lstat'ed, from the workspace down), wherever
 * it points, or when its real path leaves the workspace. A component that is not there ends the walk:
 * the daemon makes the rest as directories. The workspace in another case is refused where its form
 * tells case apart (a Linux path): there it is another directory, which the proxy does not see. While
 * the proxy cannot see the workspace (the view is no directory: the bind is missing), every source
 * under it is refused. A component swapped for a symlink after this check, before the daemon mounts
 * the source, is not seen: the check and the mount are two steps.
 */
export function workspaceBindRefusal(src, workspace, io = fs) {
  if (!workspace || !isHostPath(src)) return null;
  const spelling = spellingRefusal(src);
  if (spelling) return spelling;
  const { drive, parts } = readHostPath(src);
  let rel = null;
  let base = null;
  for (const prefix of workspace.prefixes) {
    const { drive: prefixDrive, parts: head } = readHostPath(prefix);
    if (prefixDrive !== drive) continue;
    if (parts.length < head.length || !head.every((seg, i) => seg.toLowerCase() === parts[i].toLowerCase())) continue;
    if (!foldsCase(prefix) && !head.every((seg, i) => seg === parts[i])) {
      return `it names the workspace (${prefix}) in another case, which on a host that tells case apart is another directory`;
    }
    rel = parts.slice(head.length);
    base = parts.slice(0, head.length);
    break;
  }
  if (rel === null) return null;
  if (rel.includes("..")) return "the source has a \"..\" segment";
  let root;
  try {
    if (!io.statSync(workspace.view).isDirectory()) throw new Error("no directory");
    root = io.realpathSync(workspace.view);
  } catch {
    return `the docker-socket-proxy cannot see the workspace at ${workspace.view} (docker-compose.yml binds SAI_WORKSPACE_MOUNT_SOURCE there, read-only), so it cannot tell whether a path in it passes through a symlink`;
  }
  const lead = drive ? "" : "/";
  const shown = (count) => lead + [...base, ...rel.slice(0, count)].join("/");
  let at = root;
  let deepest = root;
  for (let i = 0; i < rel.length; i++) {
    at = path.join(at, rel[i]);
    let stat;
    try {
      stat = io.lstatSync(at);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") break;
      return `the docker-socket-proxy could not check ${shown(i + 1)} in the workspace: ${code ?? (err instanceof Error ? err.message : String(err))}`;
    }
    if (stat.isSymbolicLink()) return `${shown(i + 1)} is a symlink, which the daemon follows on the host, to any path there`;
    deepest = at;
  }
  let real;
  try {
    real = io.realpathSync(deepest);
  } catch (err) {
    return `the docker-socket-proxy could not resolve ${shown(rel.length)} in the workspace: ${err instanceof Error ? err.message : String(err)}`;
  }
  const inside = real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  return inside ? null : `the real path of ${shown(rel.length)} leaves the workspace: ${real}`;
}
