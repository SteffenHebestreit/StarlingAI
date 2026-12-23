/**
 * THE GATEWAY BINDS ONLY DIRECTORIES IT MADE ITSELF, NEVER A PATH THROUGH A SYMLINK.
 *
 * The daemon resolves a bind's source on the host when it mounts it and follows every symlink on
 * the way. The sandboxes write the workspace, so `ln -s / agents` (a full-scope shell has agents/
 * writable) or a link where an account's root or generated/ will be, and the next run that binds
 * that path handed its container the host's / or Docker socket. The gateway now lstats each
 * component of a bind source below the root of its tree before docker is called (workspace-mount.ts
 * refuseSymlinkedBindSource): /workspace in a container, the workspace root outside one. A link
 * refuses the run, whatever it points at; a component that is not there yet ends the check.
 *
 * Outside a container the workspace is a real temporary directory, and the links are symlinks, or
 * junctions on Windows, which need no privilege. The compose layout (/workspace/...) does not exist
 * on the machine running the tests: lstatSync is mocked for its paths, from a table. execFile is
 * mocked, so no docker runs.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../tools/registry.js";

const execFileAsyncMock = vi.fn();

vi.mock("node:child_process", () => {
  const execFile = vi.fn();
  (execFile as unknown as Record<PropertyKey, unknown>)[promisify.custom] = execFileAsyncMock;
  return { execFile };
});

const { fakeLinks, fakeDirs, fakeUnreadable, composePath } = vi.hoisted(() => {
  /** Compose-layout paths that are links, directories, or cannot be checked, set per test. */
  const fakeLinks = new Set<string>();
  const fakeDirs = new Set<string>();
  const fakeUnreadable = new Set<string>();
  const norm = (p: unknown) => String(p).replace(/\\/g, "/").replace(/\/+$/, "");
  /** "/workspace" as the code under test resolves it: itself on Linux, the root of the current drive on Windows. */
  const RESOLVED_COMPOSE_ROOT = process.platform === "win32" ? norm(`${process.cwd().slice(0, 2)}/workspace`) : "/workspace";
  const composePath = (p: unknown): string | null => {
    const path = norm(p);
    for (const root of ["/workspace", RESOLVED_COMPOSE_ROOT]) {
      if (path === root || path.startsWith(`${root}/`)) return `/workspace${path.slice(root.length)}`;
    }
    return null;
  };
  return { fakeLinks, fakeDirs, fakeUnreadable, composePath };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const stats = (link: boolean) => ({ isSymbolicLink: () => link, isDirectory: () => !link, isFile: () => false });
  const fail = (code: string, path: unknown) => Object.assign(new Error(`${code}: ${String(path)}`), { code });
  const lstatSync = vi.fn((path: Parameters<typeof real.lstatSync>[0], options?: Parameters<typeof real.lstatSync>[1]) => {
    const compose = composePath(path);
    if (compose === null) return real.lstatSync(path, options);
    if (fakeUnreadable.has(compose)) throw fail("EACCES", path);
    if (fakeLinks.has(compose)) return stats(true);
    if (fakeDirs.has(compose)) return stats(false);
    throw fail("ENOENT", path);
  });
  // A compose-layout path resolves to itself: what the gateway's own realpath of a link above the
  // workspace root shows, which is none of its paths below it (serve_app's reachedThroughNoLink).
  const realpathSync = Object.assign(
    vi.fn((path: Parameters<typeof real.realpathSync>[0], options?: Parameters<typeof real.realpathSync>[1]) =>
      (composePath(path) !== null ? String(path) : real.realpathSync(path, options))),
    { native: real.realpathSync.native },
  );
  const spies = { lstatSync, realpathSync };
  return { ...real, ...spies, default: { ...real, ...spies } };
});

const HOST_SOURCE = "/srv/starlingai";
const LINK_REFUSAL = (source: string, link: string) =>
  `Bind refused: the bind source ${source} passes through a symlink (${link}), which the daemon would follow on the host, to any directory there; the gateway binds only directories it made itself. Nothing was run.`;

let tempRoot = "";
let outside = "";
let savedMountSource: string | undefined;

/** A link at `path` to the directory `target`: a symlink, or on Windows a junction, which needs no privilege. */
const linkDir = (target: string, path: string) => symlinkSync(target, path, "junction");
const slash = (p: string) => p.replace(/\\/g, "/");

/** A workspace root of its own under the temp root, with generated/app real and generated/escape a link out. */
function workspace(name: string): string {
  const root = join(tempRoot, name);
  mkdirSync(join(root, "generated", "app"), { recursive: true });
  linkDir(outside, join(root, "generated", "escape"));
  return root;
}

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "sai-bind-symlink-"));
  outside = join(tempRoot, "host-root");
  mkdirSync(outside, { recursive: true });
  await import("../tools/shell.js");
  await import("../tools/git.js");
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  savedMountSource = process.env["SAI_WORKSPACE_MOUNT_SOURCE"];
  delete process.env["SAI_WORKSPACE_MOUNT_SOURCE"];
});

afterEach(() => {
  if (savedMountSource === undefined) delete process.env["SAI_WORKSPACE_MOUNT_SOURCE"];
  else process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = savedMountSource;
  fakeLinks.clear();
  fakeDirs.clear();
  fakeUnreadable.clear();
  execFileAsyncMock.mockReset();
});

describe("refuseSymlinkedBindSource — outside a container, on real directories", () => {
  it("passes the workspace root, a real directory in it, and a path not there yet", async () => {
    const { refuseSymlinkedBindSource } = await import("../tools/workspace-mount.js");
    const root = workspace("pass");
    for (const path of [root, join(root, "generated", "app"), join(root, "generated", "new", "deeper")]) {
      expect(() => refuseSymlinkedBindSource(path, root), path).not.toThrow();
    }
  });

  it("refuses a source that is a link or passes through one, wherever it points", async () => {
    const { refuseSymlinkedBindSource, UnsafeBindSourceError } = await import("../tools/workspace-mount.js");
    const root = workspace("refuse");
    linkDir(join(root, "generated", "app"), join(root, "generated", "alias"));
    for (const [path, link] of [
      [join(root, "generated", "escape"), "generated/escape"],
      [join(root, "generated", "escape", "x", "y"), "generated/escape"],
      [join(root, "generated", "alias"), "generated/alias"],
    ] as const) {
      expect(() => refuseSymlinkedBindSource(path, root), path).toThrow(UnsafeBindSourceError);
      expect(() => refuseSymlinkedBindSource(path, root), path).toThrow(LINK_REFUSAL(slash(path), `${slash(root)}/${link}`));
    }
  });

  it("refuses a source outside its tree or with a '..' segment, which it cannot walk down", async () => {
    const { refuseSymlinkedBindSource } = await import("../tools/workspace-mount.js");
    const root = workspace("bounds");
    expect(() => refuseSymlinkedBindSource(outside, root)).toThrow(/^Bind refused: the bind source .* is not under /);
    expect(() => refuseSymlinkedBindSource(`${root}/generated/../generated/app`, root)).toThrow(/^Bind refused: the bind source .* has a "\.\." segment/);
  });
});

describe("refuseSymlinkedBindSource — in a container, below /workspace on the gateway's side", () => {
  const ACCOUNT_ROOT = "/workspace/workspace/users/acct-1";

  it("refuses a link at any component below /workspace, an account's root and the directories above it included", async () => {
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = HOST_SOURCE;
    const { refuseSymlinkedBindSource } = await import("../tools/workspace-mount.js");
    for (const dir of ["/workspace/workspace", "/workspace/workspace/users", ACCOUNT_ROOT]) fakeDirs.add(dir);
    expect(() => refuseSymlinkedBindSource(ACCOUNT_ROOT, ACCOUNT_ROOT)).not.toThrow();
    for (const link of ["/workspace/workspace", "/workspace/workspace/users", ACCOUNT_ROOT]) {
      fakeLinks.clear();
      fakeLinks.add(link);
      expect(() => refuseSymlinkedBindSource(ACCOUNT_ROOT, ACCOUNT_ROOT), link).toThrow(LINK_REFUSAL(ACCOUNT_ROOT, link));
    }
  });

  it("fails closed on a component it cannot check", async () => {
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = HOST_SOURCE;
    const { refuseSymlinkedBindSource } = await import("../tools/workspace-mount.js");
    fakeDirs.add("/workspace/workspace");
    fakeUnreadable.add("/workspace/workspace/users");
    expect(() => refuseSymlinkedBindSource(ACCOUNT_ROOT, ACCOUNT_ROOT)).toThrow(
      `Bind refused: the gateway could not check the bind source ${ACCOUNT_ROOT} for a symlink (/workspace/workspace/users: EACCES). Nothing was run.`,
    );
  });

  it("checks nothing behind a named volume, which has no host path to follow", async () => {
    const { refuseSymlinkedBindSource } = await import("../tools/workspace-mount.js");
    const { lstatSync } = await import("node:fs");
    vi.mocked(lstatSync).mockClear();
    fakeLinks.add("/workspace/workspace");
    expect(() => refuseSymlinkedBindSource(ACCOUNT_ROOT, ACCOUNT_ROOT)).not.toThrow();
    expect(vi.mocked(lstatSync)).not.toHaveBeenCalled();
  });
});

describe("the sandboxes refuse a bind through a link before docker is called", () => {
  const ctxFor = (workspacePath: string, workspaceScope?: string) =>
    ({ sessionId: "bind-symlink", workspacePath, workspaceScope, agentName: "tester" }) as unknown as ToolContext;

  it("shell_exec of a full-scope agent whose zone is a link: nothing runs", async () => {
    const { getTool } = await import("../tools/registry.js");
    const root = workspace("full-scope");
    linkDir(outside, join(root, "agents"));
    const result = await getTool("shell_exec")!.execute({ command: "ls" }, ctxFor(root, "full"));
    expect(result.success).toBe(false);
    expect(result.error).toBe(LINK_REFUSAL(`${slash(root)}/agents`, `${slash(root)}/agents`));
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  it("shell_exec of an account whose root is a link below /workspace, in a container: nothing runs", async () => {
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = HOST_SOURCE;
    const { getTool } = await import("../tools/registry.js");
    fakeDirs.add("/workspace/workspace").add("/workspace/workspace/users");
    fakeLinks.add("/workspace/workspace/users/acct-1");
    const result = await getTool("shell_exec")!.execute({ command: "ls" }, ctxFor("/workspace/workspace/users/acct-1", "generated"));
    expect(result.success).toBe(false);
    expect(result.error).toBe(LINK_REFUSAL("/workspace/workspace/users/acct-1", "/workspace/workspace/users/acct-1"));
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  it("git_status in such an account's root: nothing runs", async () => {
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = HOST_SOURCE;
    const { getTool } = await import("../tools/registry.js");
    fakeDirs.add("/workspace/workspace");
    fakeLinks.add("/workspace/workspace/users");
    const result = await getTool("git_status")!.execute({}, ctxFor("/workspace/workspace/users/acct-1", "generated"));
    expect(result.success).toBe(false);
    expect(result.error).toBe(LINK_REFUSAL("/workspace/workspace/users/acct-1", "/workspace/workspace/users"));
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  it("serve_app of an app below a link above the workspace root, in a container: no container starts", async () => {
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = HOST_SOURCE;
    const { getTool } = await import("../tools/registry.js");
    const { __setDockerExecForTests, __resetServedAppsForTests, listServedApps } = await import("../tools/serve-app.js");
    const dockerCalls: string[][] = [];
    __setDockerExecForTests(async (args) => { dockerCalls.push(args); return { code: 0, stdout: "", stderr: "" }; });
    try {
      for (const dir of ["/workspace/workspace", "/workspace/workspace/users/acct-1", "/workspace/workspace/users/acct-1/generated", "/workspace/workspace/users/acct-1/generated/app"]) fakeDirs.add(dir);
      fakeLinks.add("/workspace/workspace/users");
      const result = await getTool("serve_app")!.execute({ action: "start", root: "generated/app" }, ctxFor("/workspace/workspace/users/acct-1", "generated"));
      expect(result.success).toBe(false);
      expect(result.error).toBe(LINK_REFUSAL("/workspace/workspace/users/acct-1/generated/app", "/workspace/workspace/users"));
      expect(dockerCalls).toEqual([]);
      expect(listServedApps()).toEqual([]);
    } finally {
      __setDockerExecForTests(null);
      __resetServedAppsForTests();
    }
  });

  it("a containerized sub-agent whose workspace root is a link below /workspace: no container starts", async () => {
    process.env["SAI_WORKSPACE_MOUNT_SOURCE"] = HOST_SOURCE;
    const { runSubAgentInContainer } = await import("../agent/container-runner.js");
    fakeDirs.add("/workspace/workspace").add("/workspace/workspace/users");
    fakeLinks.add("/workspace/workspace/users/acct-1");
    const run = await runSubAgentInContainer(
      { agentName: "researcher", task: "Read the brief.", parentSessionId: "bind-symlink-runner", workspacePath: "/workspace/workspace/users/acct-1" } as never,
      { tools: [] } as never,
      { primary: "lmstudio/qwen" } as never,
      "http://127.0.0.1:9/v1",
      "k",
    );
    expect(run.output).toBe(`Sub-agent container refused: ${LINK_REFUSAL("/workspace/workspace/users/acct-1", "/workspace/workspace/users/acct-1")}`);
  });
});
