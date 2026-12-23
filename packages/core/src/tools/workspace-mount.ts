import { existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { getConfig } from "../config/loader.js";
import { PRODUCT } from "../product/index.js";
import { isAccountWorkspaceRoot, stripUserWorkspaceRoots, workspaceStateRelocatedMarker } from "./workspace-state.js";

const DEFAULT_WORKSPACE_VOLUME = process.env["SAI_SANDBOX_WORKSPACE_VOLUME"] ?? "gc-workspace";

interface DockerWorkspaceMountOptions {
  mountSource?: string;
  fallbackVolume?: string;
}

export function resolveDockerWorkspaceMountSource(
  workspacePath: string,
  options: DockerWorkspaceMountOptions = {},
): string {
  const normalized = workspacePath.replace(/\\/g, "/");
  if (normalized !== "/workspace" && !normalized.startsWith("/workspace/")) {
    return workspacePath;
  }

  const explicitMountSource = options.mountSource?.trim() || process.env["SAI_WORKSPACE_MOUNT_SOURCE"]?.trim();
  if (explicitMountSource) {
    return explicitMountSource;
  }

  return options.fallbackVolume ?? DEFAULT_WORKSPACE_VOLUME;
}


/**
 * Is this a containerized deployment, where the mount SOURCE corresponds to `/workspace`
 * rather than to the workspace directory itself?
 */
function mountSourceMapsToWorkspaceRoot(workspacePath: string): boolean {
  const normalized = workspacePath.replace(/\\/g, "/");
  return normalized === "/workspace" || normalized.startsWith("/workspace/");
}

/**
 * The `-v host:container` spec that gives a sandbox the workspace tree.
 *
 * THE MOUNT SOURCE IS NOT THE WORKSPACE. In the shipped compose deployment the REPO root is
 * bound at /workspace deliberately — the self-improvement agents run git there — and the
 * workspace is the `workspace/` directory inside it, which is why SAI_WORKSPACE_CONFIG_PATH is
 * `/workspace/workspace`. So a bind of `mountSource` belongs at `/workspace`, and the
 * workspace lands underneath at exactly the path `workspacePath` already names.
 *
 * Binding it at `workspacePath` instead puts the repo root where the workspace should be, one
 * segment off: `<workspacePath>/generated` then resolves to `<repo>/generated`, which does not
 * exist. Verified against the running stack — `-v <repo>:/workspace/workspace` exposes the repo
 * at /workspace/workspace and `/workspace/workspace/generated` is "No such file or directory",
 * with the real tree one level deeper.
 *
 * Outside a container the mount source IS the workspace, so it is bound at its own path, which
 * is what the in-container tools resolve against.
 *
 * AND IT BINDS EXACTLY THE DIRECTORY IT WAS HANDED. Once a workspace root is per-user
 * (tools/workspace-path.ts userWorkspaceRoot), binding the deployment-wide source at /workspace
 * would hand every container the whole tree including every other account — the resolver inside
 * would confine it, but a shell inside the container answers to the mount, not the resolver. So
 * the host equivalent of `workspacePath` is bound at `workspacePath`, and a container simply has
 * no sibling directory to reach.
 *
 * Falls back to the whole-tree bind when the source is a named volume, which has no host path to
 * subdivide — that deployment keeps today's behaviour rather than silently getting an empty
 * mount, and the caller is the one that decides whether that is acceptable.
 */
export function resolveDockerWorkspaceBind(
  workspacePath: string,
  options: DockerWorkspaceBindOptions & { requireNarrow: true },
): string | null;
export function resolveDockerWorkspaceBind(
  workspacePath: string,
  options?: DockerWorkspaceBindOptions,
): string;
export function resolveDockerWorkspaceBind(
  workspacePath: string,
  options: DockerWorkspaceBindOptions = {},
): string | null {
  const source = resolveDockerWorkspaceMountSource(workspacePath, options);
  const at = options.at;
  if (!mountSourceMapsToWorkspaceRoot(workspacePath)) return `${source}:${at ?? workspacePath}`;
  const host = resolveHostPathUnderWorkspace(workspacePath, source);
  // A named-volume source has no host path to subdivide, so the only narrow available is the whole
  // volume. A caller that must not expose another account's tree (requireNarrow) gets null here
  // and refuses the run, instead of silently binding the whole tree. A host-path source is always
  // narrowed to the caller's own offset below, so requireNarrow never rejects one.
  if (!host) return options.requireNarrow ? null : `${source}:${at ?? "/workspace"}`;
  return `${host}:${at ?? workspacePath}`;
}

/**
 * The bind shell_exec, run_script and run_test_suite hand a sandbox: the caller's own root at
 * /workspace (resolveDockerWorkspaceBind), or null where that root lies under users/ and the bind
 * cannot be narrowed to it.
 *
 * FAIL CLOSED FOR AN ACCOUNT. Behind a named-volume source there is no host path to narrow, and the
 * whole volume was bound instead. users/ is masked only where the caller's own root is NOT in it, so
 * an account's sandbox had every other account's workspace in its bind, readable and, as the owner,
 * writable (review 2026-10-11). An account's root is not given that bind; the caller refuses the run
 * with UNNARROWED_ACCOUNT_SANDBOX_ERROR, as the git sandbox refuses one (requireNarrow). The shared
 * root keeps the whole-volume bind, read-only with users/ masked (sandboxIsolationArgs).
 */
export function callerSandboxBind(workspacePath: string, host: SandboxHostOverrides = {}): string | null {
  return liesUnderUsers(workspacePath, host.sharedRoot ?? configuredSharedRoot())
    ? resolveDockerWorkspaceBind(workspacePath, { at: "/workspace", requireNarrow: true })
    : resolveDockerWorkspaceBind(workspacePath, { at: "/workspace" });
}

/** What shell_exec, run_script and run_test_suite return where callerSandboxBind gave no bind. */
export const UNNARROWED_ACCOUNT_SANDBOX_ERROR =
  "Sandbox refused: the workspace mount source is a named volume, which cannot be narrowed to this account's own root, "
  + "and the whole volume holds every other account's workspace. Nothing was run. "
  + "Set SAI_WORKSPACE_MOUNT_SOURCE to the host path of the workspace mount to run sandboxes per account.";

/** What shell_exec, run_script and run_test_suite return for a full-scope agent where no zone it
 *  maintains could be bound (fullScopeZoneMounts). */
export const FULL_SCOPE_NO_ZONES_SANDBOX_ERROR =
  "Sandbox refused: none of the workspace zones a full-scope sandbox works in (agents/, jobs/, scenes/, tools/, generated/) "
  + "exists with a host path to bind; the workspace mount source is a named volume, or the zones are missing. Nothing was run. "
  + "Set SAI_WORKSPACE_MOUNT_SOURCE to the host path of the workspace mount.";

/** The mounts of a shell, script or test sandbox, or the error its tool returns without running it. */
export type CallerSandboxMounts = { args: string[] } | { error: string };

/**
 * The `-v` binds and isolation flags shell_exec, run_script and run_test_suite hand a sandbox: the
 * caller's own root at /workspace (callerSandboxBind, sandboxBindSpec, sandboxIsolationArgs), or for
 * the full-scope maintenance agent only the zones it maintains (fullScopeZoneMounts).
 */
export function callerSandboxMounts(
  input: { workspacePath: string; workspaceScope?: string },
  host: SandboxHostOverrides = {},
): CallerSandboxMounts {
  try {
    if (input.workspaceScope === "full") {
      const args = fullScopeZoneMounts(input.workspacePath, host);
      return args === null ? { error: FULL_SCOPE_NO_ZONES_SANDBOX_ERROR } : { args };
    }
    const bind = callerSandboxBind(input.workspacePath, host);
    if (bind === null) return { error: UNNARROWED_ACCOUNT_SANDBOX_ERROR };
    const isolation: SandboxIsolationInput = { workspacePath: input.workspacePath, workspaceScope: input.workspaceScope, bind: "caller" };
    return { args: ["-v", sandboxBindSpec(bind, isolation, host), ...sandboxIsolationArgs(isolation, host)] };
  } catch (err) {
    // A bind source through a symlink (refuseSymlinkedBindSource): the tool returns the reason.
    if (err instanceof UnsafeBindSourceError) return { error: err.message };
    throw err;
  }
}

/**
 * A FULL-SCOPE SHELL, SCRIPT OR TEST SANDBOX HAS ONLY THE ZONES IT MAINTAINS. Its root is the shared
 * root, which holds the gateway's own state: the state directory (accounts.json, approvals/, and every
 * account's workspace state under users/<seg>, tools/workspace-state.ts) and users/, every account's
 * workspace. On Docker Desktop a bind of it cannot hide any of that: the bind is case-insensitive, so
 * a tmpfs over `.starlingai` left `.STARLINGAI` readable, and a read-only bind stops writes, not reads
 * (review 2026-10-11). So the shared root is not bound at all. Each zone the maintainer maintains
 * (PROTECTED_WORKSPACE_ZONES and generated/) is bound read-write from its host path at
 * /workspace/<zone>, and /workspace is the image's own directory: docker makes the mount points in
 * the container's root filesystem, --read-only included, and nothing on the host (verified live
 * 2026-10-12 against starlingai/sandbox). The state directory, users/ and everything else at the root
 * are then not in the sandbox under any spelling, and `..` from a zone is the image's /workspace.
 *
 * The zones are those of the agent's own root, which for a full-scope agent is the shared root
 * (agent/sub-agent.ts), and which the tools map the model's paths against (sandboxMappedRoot). A zone
 * that is not there, or has no host path (a named-volume source), is skipped; null where none is left
 * to bind, and the tool refuses the run. It runs as the owner of that root, root in the compose
 * deployment, as before (sandboxUserArgs).
 *
 * tools/ is bound READ-ONLY, here and in the full-scope git repo bind (sandboxIsolationArgs). A
 * dynamic tool bundle there registers on the next load, and the loader checks only that its approval
 * fields are filled in, so a shell that wrote one registered a tool past the tool-development
 * pipeline and its approval (review 2026-10-12). The maintainer edits agents, jobs and scenes; tools
 * come through that pipeline.
 */
const READ_ONLY_FULL_SCOPE_ZONE = "tools";

function fullScopeZoneMounts(workspacePath: string, host: SandboxHostOverrides): string[] | null {
  const binds: string[] = [];
  for (const zone of [...PROTECTED_WORKSPACE_ZONES, "generated"]) {
    // Null for a named-volume source, which has no host path to bind a zone from.
    const hostZone = resolveHostWorkspacePath(workspacePath, zone);
    if (hostZone === null || !existsSync(join(workspacePath, zone))) continue;
    // The shell has the zones writable, so a link where one was is the shell's own, and the daemon
    // would follow it on the host.
    refuseSymlinkedBindSource(join(workspacePath, zone), workspacePath);
    binds.push("-v", `${hostZone}:/workspace/${zone}${zone === READ_ONLY_FULL_SCOPE_ZONE ? ":ro" : ""}`);
  }
  return binds.length === 0 ? null : [...sandboxUserArgs(workspacePath, host.platform), ...binds];
}

/** Whether a root lies under a users/ directory: an account's root, whose parent is users/, or
 *  anything under the shared root's users/. Either separator, in any case. */
function liesUnderUsers(workspacePath: string, sharedRoot: string | undefined): boolean {
  const root = normalizeRoot(workspacePath);
  if (root.split("/").at(-2)?.toLowerCase() === "users") return true;
  if (!sharedRoot) return false;
  const users = `${normalizeRoot(sharedRoot)}/users`.toLowerCase();
  return root.toLowerCase() === users || root.toLowerCase().startsWith(`${users}/`);
}

export interface DockerWorkspaceBindOptions extends DockerWorkspaceMountOptions {
  /**
   * Expose the workspace at THIS container path instead of at its own.
   *
   * The shell sandboxes need it: their whole contract with the model is that `/workspace` is
   * the workspace and paths are relative to it — run_script literally executes
   * `/workspace/<path>` for a workspace-relative path the model gives it. They were binding the
   * deployment mount SOURCE there, which in the compose layout is the repo, so `/workspace` was
   * the repo and `/workspace/generated` did not exist: a script an agent had just written could
   * not be executed, and a relative write landed at the repo root. Binding the workspace itself
   * at `/workspace` makes the contract true, and — since that path is now per-user — also makes
   * the mount the boundary, because a sandbox has no sibling account in it to reach.
   */
  at?: string;
  /**
   * Fail closed instead of binding the whole tree. When the mount SOURCE is a named volume there
   * is no host path to subdivide, so the only "narrow" available is the whole volume. A caller
   * that must never expose another account's files (the git sandbox for a non-full agent) passes
   * requireNarrow and gets `null` back in that case, so it can refuse rather than mount the tree.
   * A host-path source is always narrowed to the caller's own offset, so requireNarrow never
   * rejects one.
   */
  requireNarrow?: boolean;
}

/**
 * `--user` for a sandbox: the owner of the directory it is handed (`gatewayPath`, the GATEWAY's
 * own path to it).
 *
 * The sandbox image runs as its own unprivileged user (uid 1000), which owns nothing in the
 * mount. In the compose deployment the gateway runs as root and creates each account's workspace
 * 0755, so every write in the sandbox failed with "Permission denied" (E2E 2026-10-11: shell_agent's
 * `mkdir -p generated/...`, git_developer's `git init`, qa_guard's test writes), and git refuses a
 * repository its user does not own ("dubious ownership") even to read it. Running as the owner gives
 * the sandbox the access the gateway already has to that one directory and nothing more; that owner
 * is root in the compose deployment, which is why every sandbox keeps --cap-drop=ALL and
 * no-new-privileges (no DAC override, no chown, no mounts), as serve_app's root run already does.
 *
 * No flag when the directory cannot be read: the image's own user then applies, as before. None on
 * Windows either, where Node reports uid and gid 0 for every path: a Windows-native gateway would
 * have run every sandbox as root.
 */
export function sandboxUserArgs(gatewayPath: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return [];
  try {
    const { uid, gid } = statSync(gatewayPath);
    return ["--user", `${uid}:${gid}`];
  } catch {
    return [];
  }
}

/** Why the gateway refuses a bind source it built (refuseSymlinkedBindSource). */
export class UnsafeBindSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeBindSourceError";
  }
}

/**
 * THE GATEWAY BINDS ONLY DIRECTORIES IT MADE ITSELF, NEVER A PATH THROUGH A SYMLINK. The daemon
 * resolves a bind's source on the host when it mounts it and follows every symlink on the way, and
 * the sandboxes write the workspace: a full-scope shell has the zones writable, an account's sandbox
 * its root, so `ln -s / agents` there, and the next run that bound agents/ handed its container the
 * host's /, or the Docker socket where the link pointed at it. So before a bind source built from
 * the gateway path `gatewayPath` goes to docker, each component of that path below the root of its
 * tree is lstat'ed on the gateway's side, and a symlink, wherever it points, refuses the run
 * (UnsafeBindSourceError; the sandbox tools return its message). The root is /workspace in a
 * container, the gateway's bind of the workspace mount source (the tree the docker-socket-proxy checks
 * again, on its own view of it, docker/docker-socket-proxy/bind-policy.mjs workspaceBindRefusal), and
 * the caller's workspace root `workspacePath` outside one. A component that is not there yet ends the
 * check: the gateway or the daemon makes it, as a directory. Behind a named volume nothing is checked:
 * it has no host path to follow. A component swapped for a link after the check, before the daemon
 * mounts the source, is not seen.
 */
export function refuseSymlinkedBindSource(gatewayPath: string, workspacePath: string): void {
  const inContainer = mountSourceMapsToWorkspaceRoot(workspacePath);
  if (inContainer && resolveHostPathUnderWorkspace("/workspace", resolveDockerWorkspaceMountSource(workspacePath)) === null) return;
  const root = normalizeRoot(inContainer ? "/workspace" : workspacePath);
  const path = normalizeRoot(gatewayPath);
  if (path !== root && !path.startsWith(`${root}/`)) {
    throw new UnsafeBindSourceError(`Bind refused: the bind source ${path} is not under ${root}, the tree the gateway checks it in. Nothing was run.`);
  }
  const segments = path.slice(root.length).split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) throw new UnsafeBindSourceError(`Bind refused: the bind source ${path} has a ".." segment. Nothing was run.`);
  let at = root;
  for (const segment of segments) {
    at = `${at}/${segment}`;
    let link: boolean;
    try {
      link = lstatSync(at).isSymbolicLink();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw new UnsafeBindSourceError(`Bind refused: the gateway could not check the bind source ${path} for a symlink (${at}: ${code ?? String(err)}). Nothing was run.`);
    }
    if (link) {
      throw new UnsafeBindSourceError(
        `Bind refused: the bind source ${path} passes through a symlink (${at}), which the daemon would follow on the host, to any directory there; the gateway binds only directories it made itself. Nothing was run.`,
      );
    }
  }
}

/**
 * Which directory a gateway-issued sandbox is handed:
 *   - "caller": the caller's own workspace root, as resolveDockerWorkspaceBind binds it (shell_exec,
 *     run_script, run_test_suite, and the git sandbox of every agent that is not full-scope); a
 *     full-scope agent's shell, script and test sandboxes get no such bind (callerSandboxMounts);
 *   - "repo": the deployment mount the git sandbox keeps for the full-scope maintenance agent.
 */
export type SandboxBind = "caller" | "repo";

export interface SandboxIsolationInput {
  /** The agent's workspace root in the GATEWAY's terms (ToolContext.workspacePath). */
  workspacePath: string;
  /** ToolContext.workspaceScope. */
  workspaceScope?: string;
  bind: SandboxBind;
  /** Where the sandbox has the bound directory. */
  at?: string;
}

/** What the isolation reads from the gateway's host. The tools pass nothing; tests pass these. */
export interface SandboxHostOverrides {
  /** The gateway's platform; process.platform when absent. */
  platform?: NodeJS.Platform;
  /** The deployment's shared workspace root; getConfig().workspacePath when absent. */
  sharedRoot?: string;
}

/**
 * The isolation flags every gateway-issued sandbox with a workspace bind adds after it (shell_exec,
 * run_script and run_test_suite through callerSandboxMounts, and the git tools). A full-scope shell,
 * script or test sandbox has no such bind, only its zones (callerSandboxMounts), and asking for its
 * flags here is refused.
 *
 * `--user`: the owner of the bound directory, see sandboxUserArgs. For the git repo bind that is
 * the deployment mount, /workspace on the gateway side, not the agent's own root.
 *
 * THE FULL-SCOPE GIT REPO BIND IS READ-ONLY, EXCEPT WHAT THE MAINTAINER MAINTAINS. It holds the
 * gateway's own state: the repo root's state directory (credentials.enc, audit.jsonl) and the shared
 * root's (accounts.json, approvals/, every account's workspace state, tools/workspace-state.ts), and
 * users/. On Docker Desktop neither the masks below nor file modes hold there: the bind is
 * case-insensitive, so `.STARLINGAI/...` went past the tmpfs at `.starlingai` and wrote the real
 * directory, and every entry the host created shows as root's, mode 0777, writable by any uid
 * (review 2026-10-11). A read-only bind holds against both, since every spelling resolves through the
 * same read-only mount (verified live 2026-10-11). sandboxBindSpec makes it read-only, and the shared
 * root's config zones (PROTECTED_WORKSPACE_ZONES) and generated/ are bound again from their host
 * paths at their place in it, /workspace/workspace/<zone> in the compose layout: writable, except
 * tools/, read-only for the reason the shell has it so (fullScopeZoneMounts). A zone that is not
 * there, or has no host path (a named volume), stays read-only. The sandbox runs as the bind's
 * owner, root in the compose deployment, which git needs to read the repository at all; .git stays
 * read-only, as no full-scope agent holds a git tool that writes it (swarm_maintainer has git_status
 * and git_diff).
 *
 * THAT THE STATE IN IT STAYS READABLE UNDER AN ALIAS IS ACCEPTABLE THERE, AND ONLY THERE. A read-only
 * bind stops writes, not reads, and the shell gets no such bind for that reason (fullScopeZoneMounts).
 * The git sandbox runs git itself, with no shell, on arguments its tool fixes: every value the model
 * supplies is a pathspec after `--`, an option's value, or refused where git would parse it as an
 * option (tools/git.ts refuseOptionLike). git then prints file content only from its object database
 * and index, never an untracked or ignored file: `git diff --no-index`, or two paths given as refs,
 * which git treats as one, is the one way it does, and git_diff refuses an option and closes its refs
 * with `--`.
 *
 * NO GATEWAY STATE IS KEPT IN AN ACCOUNT'S ROOT. An account's sandboxes run as the owner of that
 * root, root in the compose deployment, and can write anything in it, under any spelling; the
 * gateway keeps that account's state outside it (tools/workspace-state.ts workspaceStateDir). Where
 * the shared root lies inside the bind (an auth-off session, the whole-volume fallback, the repo
 * bind), its state directory (accounts.json, approvals/, the ledgers) gets an empty read-only tmpfs
 * over it, which a cap-less root cannot remount or write ("Read-only file system", verified live
 * 2026-10-11), as does the repo root's. That directory is created first, so docker does not create
 * the mount point as root; the bind itself is read-only around it (above and below). An old state
 * directory in an account's root is masked where it exists only until the boot's move of the state
 * out of the account roots is complete (runtime/workspace-state-relocation.ts): until then it can
 * still be the account's state, after that it is the account's own file. A missing one is not
 * masked: docker would create the mount point on the host, an empty directory at the place the
 * gateway no longer reads.
 *
 * THE SHARED ROOT IS READ-ONLY, EXCEPT generated/, for a sandbox that is not full-scope and has the
 * shared root in its bind (an auth-off session, whose root is the shared root, or the whole-volume
 * fallback). The config loader merges every .json/.jsonc it finds in the shared root outside the
 * working zones, and applies runtime/runtime.overrides.json last, so a root sandbox that could
 * write there could rewrite the live configuration on the next reload; re-binding agents/, jobs/,
 * scenes/ and tools/ read-only did not cover a new file at the root or in a new directory (review
 * 2026-10-11). sandboxBindSpec makes the bind read-only, and generated/, where write_file puts a
 * working agent's output, is bound again writable from its host path. A named-volume source has no
 * host path for it, so that sandbox stays read-only. users/ holds every account's workspace and is
 * masked, unless the caller's own root is in it.
 */
export function sandboxIsolationArgs(input: SandboxIsolationInput, host: SandboxHostOverrides = {}): string[] {
  refuseFullScopeCallerBind(input);
  const at = input.at ?? "/workspace";
  const bound = boundGatewayPath(input.workspacePath, input.bind);
  // The bound directory itself, before the gateway makes it or anything in it: a link on its way
  // would have the daemon bind wherever it points (refuseSymlinkedBindSource).
  refuseSymlinkedBindSource(bound, input.workspacePath);
  // A new account's root does not exist before its first run: the stat found nothing, no --user
  // went out, and docker created the bind source itself, as root 0755, which the image's user
  // cannot write. The gateway creates it first, as it creates everything else in the workspace.
  // The repo bind is the deployment mount, which the gateway does not create.
  if (input.bind === "caller") ensureGatewayDir(bound);
  const args = sandboxUserArgs(bound, host.platform);

  const sharedRoot = host.sharedRoot ?? configuredSharedRoot();
  const masked = new Set<string>();
  for (const root of [bound, input.workspacePath, sharedRoot]) {
    if (!root) continue;
    const stateDir = join(root, PRODUCT.stateDirName);
    const sandboxPath = sandboxPathWithin(`${normalizeRoot(root)}/${PRODUCT.stateDirName}`, bound, at);
    if (sandboxPath === null || masked.has(sandboxPath)) continue;
    if (isAccountWorkspaceRoot(root)) {
      // Not where the gateway keeps this account's state. Until the boot's move of it is complete
      // for every account, an old directory there can still be the account's state, which a later
      // boot moves: masked where it exists. Once the move is complete it is a file of the account's
      // own workspace, and masking it only broke a tool that makes such a directory where it runs.
      if (!existsSync(stateDir) || existsSync(workspaceStateRelocatedMarker(stripUserWorkspaceRoots(root)))) continue;
    } else {
      // Docker creates a missing mount point itself, owned by root, where a gateway that does not
      // run as root could then not write its own state.
      ensureGatewayDir(stateDir);
    }
    masked.add(sandboxPath);
    args.push(`--tmpfs=${sandboxPath}:ro,size=4k`);
  }

  const sharedAt = lockedSharedRootAt(input, bound, sharedRoot, at);
  if (sharedAt !== null && sharedRoot) {
    // Null for a named-volume source, which has no host path to bind generated/ from.
    const hostGenerated = resolveHostWorkspacePath(sharedRoot, "generated");
    if (hostGenerated !== null) {
      refuseSymlinkedBindSource(join(sharedRoot, "generated"), sharedRoot);
      ensureGatewayDir(join(sharedRoot, "generated"));
      args.push("-v", `${hostGenerated}:${sharedAt}/generated`);
    }
    const users = join(sharedRoot, "users");
    if (sandboxPathWithin(input.workspacePath, users, at) === null) {
      ensureGatewayDir(users);
      args.push(`--tmpfs=${sharedAt}/users:ro,size=4k`);
    }
  }

  // The full-scope git repo bind: a full-scope caller bind was refused above.
  if (input.workspaceScope === "full" && sharedRoot) {
    for (const zone of [...PROTECTED_WORKSPACE_ZONES, "generated"]) {
      const gatewayZone = join(sharedRoot, zone);
      const sandboxZone = sandboxPathWithin(gatewayZone, bound, at);
      // Null for a named-volume source, which has no host path to bind a zone from.
      const hostZone = resolveHostWorkspacePath(sharedRoot, zone);
      if (sandboxZone === null || hostZone === null || !existsSync(gatewayZone)) continue;
      refuseSymlinkedBindSource(gatewayZone, sharedRoot);
      // tools/ read-only, as for the full-scope shell (fullScopeZoneMounts): a tool bundle comes
      // through the tool pipeline, never from a sandbox.
      args.push("-v", `${hostZone}:${sandboxZone}${zone === READ_ONLY_FULL_SCOPE_ZONE ? ":ro" : ""}`);
    }
  }
  return args;
}

/** The workspace bind, read-only for the full-scope git repo bind and where sandboxIsolationArgs
 *  re-binds only generated/ writable; each re-binds its writable zones over it. */
export function sandboxBindSpec(bindSpec: string, input: SandboxIsolationInput, host: SandboxHostOverrides = {}): string {
  refuseFullScopeCallerBind(input);
  if (input.workspaceScope === "full") return `${bindSpec}:ro`;
  const bound = boundGatewayPath(input.workspacePath, input.bind);
  const sharedRoot = host.sharedRoot ?? configuredSharedRoot();
  return lockedSharedRootAt(input, bound, sharedRoot, input.at ?? "/workspace") === null ? bindSpec : `${bindSpec}:ro`;
}

/** A full-scope agent's own root is the shared root, and a bind of it hands its shell the gateway's
 *  state under a case alias (fullScopeZoneMounts): such a sandbox binds only its zones. */
function refuseFullScopeCallerBind(input: SandboxIsolationInput): void {
  if (input.workspaceScope === "full" && input.bind === "caller") {
    throw new Error("A full-scope sandbox is not given its root: it binds only the zones it maintains (callerSandboxMounts).");
  }
}

/** Where a sandbox that is not full-scope sees the shared root in its bind, or null when it is
 *  full-scope or the shared root is not in its bind. */
function lockedSharedRootAt(input: SandboxIsolationInput, bound: string, sharedRoot: string | undefined, at: string): string | null {
  if (input.workspaceScope === "full" || !sharedRoot) return null;
  return sandboxPathWithin(sharedRoot, bound, at);
}

/**
 * The GATEWAY's path to the directory a sandbox has at /workspace. The caller's own root, except
 * where resolveDockerWorkspaceBind binds the whole mount source instead (a named volume, which has
 * no host path to narrow): that is /workspace on the gateway side, as it is for the git repo bind.
 * Outside a container the bound directory is the workspace itself either way.
 */
function boundGatewayPath(workspacePath: string, bind: SandboxBind): string {
  if (!mountSourceMapsToWorkspaceRoot(workspacePath)) return workspacePath;
  if (bind === "repo") return "/workspace";
  const source = resolveDockerWorkspaceMountSource(workspacePath);
  return resolveHostPathUnderWorkspace(workspacePath, source) === null ? "/workspace" : workspacePath;
}

/**
 * The root toSandboxPath / toSandboxCommand map for the caller's own bind: the directory the sandbox
 * has at /workspace. Where the whole named volume is bound instead, that is /workspace itself, and the
 * sandbox sees the caller's root at its gateway path, so nothing is mapped; mapping the caller's root
 * there sent `cd <root>` to the volume's top.
 */
export function sandboxMappedRoot(workspacePath: string): string {
  return boundGatewayPath(workspacePath, "caller");
}

/** `mkdir -p` on the gateway side. On a failure docker creates the directory, as it did before. */
function ensureGatewayDir(path: string): void {
  try {
    mkdirSync(path, { recursive: true });
  } catch {
    // Left to docker.
  }
}

/** Where a sandbox sees a gateway path, or null when the path is outside the bound directory. */
function sandboxPathWithin(gatewayPath: string, boundGatewayPath: string, at: string): string | null {
  const path = normalizeRoot(gatewayPath);
  const bound = normalizeRoot(boundGatewayPath);
  if (!bound) return null;
  if (path === bound) return at;
  return path.startsWith(`${bound}/`) ? `${at}${path.slice(bound.length)}` : null;
}

/** The deployment's shared workspace root. getConfig() loads the config on first use, so this is
 *  undefined only when the config cannot load at all; the bound directory's own state directory and
 *  the caller's are masked all the same. */
function configuredSharedRoot(): string | undefined {
  try {
    const root = getConfig().workspacePath;
    return typeof root === "string" && root.trim() ? root : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A path in the GATEWAY's terms, mapped to where a sandbox sees it.
 *
 * Every sub-agent is told "Current workspace: <workspacePath>", the gateway-side path (in the
 * compose deployment /workspace/workspace/users/<account>), and passes it back: as shell_exec's
 * workdir, or in `cd <workspacePath> && ...`. The sandbox has that directory at `at`, and nothing
 * at the gateway path, so each such run failed before the command started (E2E 2026-10-11). A path
 * outside the workspace root is returned unchanged; the callers' own /workspace check still applies.
 */
export function toSandboxPath(path: string, workspacePath: string, at = "/workspace"): string {
  const root = normalizeRoot(workspacePath);
  const normalized = path.replace(/\\/g, "/");
  if (!root || root === at) return path;
  if (normalized === root || normalized === `${root}/`) return at;
  if (normalized.startsWith(`${root}/`)) return `${at}/${normalized.slice(root.length + 1)}`;
  return path;
}

/**
 * The same mapping for every place a command names the workspace root, at a path boundary on both
 * sides. After it: the end, a separator, or what ends a shell word, an assignment, a list item or a
 * `host:path` pair (`<root>-old` is another directory and stays as written). Before it: the start,
 * or what can open such a word (`/mnt<root>/x` is another path and stays as written). A Windows
 * root also matches in its backslash form.
 */
export function toSandboxCommand(command: string, workspacePath: string, at = "/workspace"): string {
  const root = normalizeRoot(workspacePath);
  if (!root || root === at) return command;
  const windows = /^[a-zA-Z]:\//.test(root);
  const forms = windows ? [root, root.replace(/\//g, "\\")] : [root];
  if (!forms.some((form) => command.includes(form))) return command;
  const after = windows ? WINDOWS_ROOT_AFTER : ROOT_AFTER;
  const pattern = forms.map((form) => `${ROOT_BEFORE}${escapeRegExp(form)}${after}`).join("|");
  return command.replace(new RegExp(pattern, "g"), at);
}

const ROOT_BEFORE = /(?<=^|[\s'"`=:;&|<>(){},])/.source;
const ROOT_AFTER = /(?=$|[/\s'"`;&|<>(){},:=])/.source;
const WINDOWS_ROOT_AFTER = /(?=$|[/\\\s'"`;&|<>(){},:=])/.source;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRoot(workspacePath: string): string {
  return workspacePath.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** The host path for a container path under /workspace, or null for a named-volume source. */
function resolveHostPathUnderWorkspace(containerPath: string, source: string): string | null {
  const trimmed = source.replace(/[/\\]+$/, "");
  const looksLikeHostPath = trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!looksLikeHostPath) return null;
  const offset = containerPath.replace(/\\/g, "/").slice("/workspace".length);
  return `${trimmed}${offset}`;
}

/**
 * The HOST path for a workspace-relative path — for the one caller that binds a SUBDIRECTORY
 * of the workspace rather than the whole tree.
 *
 * Same off-by-one as above, in the other direction: appending the relative path straight to the
 * mount source skips the workspace's own offset below /workspace, so `generated/my-app` became
 * `<repo>/generated/my-app` instead of `<repo>/workspace/generated/my-app`, and the container
 * got an empty directory that docker created on the spot.
 *
 * `null` when the source is a named volume rather than a host path: a volume has no host path to
 * append to, and inventing one produces a bind on a directory named after the volume.
 */
export function resolveHostWorkspacePath(
  workspacePath: string,
  relativePath: string,
  options: DockerWorkspaceMountOptions = {},
): string | null {
  const source = resolveDockerWorkspaceMountSource(workspacePath, options);
  const base = mountSourceMapsToWorkspaceRoot(workspacePath)
    ? resolveHostPathUnderWorkspace(workspacePath, source)
    : source.replace(/[/\\]+$/, "");
  if (base === null) return null;
  const rel = relativePath.replace(/^[/\\]+/, "");
  return `${base}/${rel}`;
}

/**
 * Workspace subfolders that hold LIVE configuration the swarm authors through
 * dedicated, validated, approval-gated tools (swarm_define_agent / _save_scene /
 * _save_job, the tool-dev pipeline) — NOT through raw shell writes. The config
 * loader merges these into the running config on reload, so a shell command that
 * edits one is a routing/behavior-injection persistence vector. write_file
 * already re-roots scope-confined agents into generated/, but the shell sandbox
 * bind-mounts the whole workspace read-write; these zones are the write-allowlist
 * complement — everything here is off-limits to sandboxed agent commands.
 * The one exception is the full-scope maintenance agent, whose job these zones are:
 * its shell, script and test sandboxes get exactly these, and generated/, writable and
 * nothing else (fullScopeZoneMounts), and its git repo bind has them writable in an
 * otherwise read-only bind (sandboxIsolationArgs).
 */
export const PROTECTED_WORKSPACE_ZONES: readonly string[] = ["agents", "jobs", "scenes", "tools"] as const;

/* NOTE: a read-only overlay of these config zones INTO the shell/test sandbox was
 * first rejected as deployment-layout fragile: while the sandboxes bound the mount
 * SOURCE, which in the compose layout is the repo root, the zones sat at
 * /workspace/workspace/<zone> in one deployment and /workspace/<zone> in another,
 * and a naive overlay produced a wrong or empty mount. Every sandbox now binds
 * exactly the directory it was handed (resolveDockerWorkspaceBind), so the zones'
 * place in it follows from the gateway paths: a non-full-scope sandbox with the shared
 * root in its bind gets the whole tree read-only except generated/ (sandboxBindSpec,
 * sandboxIsolationArgs), which covers the zones and every other place the loader reads, a
 * full-scope shell, script or test sandbox gets only these zones and generated/, and the
 * full-scope git repo bind gets the tree read-only except these zones and generated/. The
 * other layers stay: write_file re-roots scope-confined agents into generated/
 * (workspace-path.ts, so they cannot address the config zones at all), live-config
 * authoring goes ONLY through the dedicated validated/approval-gated tools
 * (swarm_define_agent / _save_scene / _save_job), and assertSafeDockerRunArgs
 * bounds every gateway-issued docker run. */