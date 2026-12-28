/**
 * Tier 2 shell execution tool — ALWAYS runs in Docker sandbox.
 * Never executes on the host machine directly.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { promisify } from "node:util";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { childLogger } from "../logger.js";
import { callerSandboxMounts, sandboxMappedRoot, toSandboxCommand, toSandboxPath } from "./workspace-mount.js";
import { assertSafeDockerRunArgs, ownImageFlags } from "./docker-safety.js";
import { isInstallationSettingsPath, isSecretPath, isSensitiveWorkspacePath } from "./filesystem.js";
import { resolveLiteralWorkspacePath, resolvePathWithinWorkspace, resolveWorkspaceWritePath } from "./workspace-path.js";
import { producedSince, snapshotSandboxWritableFiles } from "./sandbox-produced-files.js";

const log = childLogger("tool:shell");
const execFileAsync = promisify(execFile);

const SANDBOX_IMAGE = process.env["SAI_SANDBOX_IMAGE"] ?? "starlingai/sandbox:latest";
const EXEC_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024; // 64KB

registerTool({
  name: "shell_exec",
  description: "Execute a shell command in an isolated Docker sandbox container. The sandbox has no network access and limited filesystem. Use for running scripts, installing tools, compiling code.",
  embeddingDescription: "Run, execute, invoke a shell command, bash script, or CLI tool in a sandbox. Shell-Befehl ausführen, Kommando starten, Skript laufen lassen. Command line execution, terminal, bash, sh.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute" },
      workdir: { type: "string", description: "Working directory inside sandbox (default: /workspace)", default: "/workspace" },
      env: {
        type: "object",
        description: "Additional environment variables (key-value pairs)",
        additionalProperties: { type: "string" },
      },
    },
    required: ["command"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    // The gateway-side workspace path, wherever the model wrote it, is /workspace in here.
    const mappedRoot = sandboxMappedRoot(ctx.workspacePath);
    const command = toSandboxCommand(String(args["command"] ?? ""), mappedRoot);
    const workdir = normalizeWorkdir(toSandboxPath(String(args["workdir"] ?? "/workspace"), mappedRoot));
    const userEnv = (args["env"] as Record<string, string> | undefined) ?? {};

    if (!command.trim()) {
      return { success: false, output: "", error: "Command cannot be empty" };
    }

    if (!workdir) {
      return { success: false, output: "", error: "workdir must stay within /workspace" };
    }
    const sensitiveReference = findSensitiveWorkspaceReference(command, workdir, ctx.workspacePath);
    if (sensitiveReference) {
      return { success: false, output: "", error: `Command references protected workspace data: ${sensitiveReference}` };
    }

    // Sanity check: reject obviously dangerous commands even inside sandbox
    const dangerousPatterns = [
      /docker\s+(run|exec|socket)/i,
      /--privileged/i,
      /\/var\/run\/docker\.sock/i,
      /nsenter/i,
      /chroot/i,
    ];
    for (const p of dangerousPatterns) {
      if (p.test(command)) {
        return { success: false, output: "", error: `Command pattern not allowed in sandbox: ${p.source}` };
      }
    }

    // Build docker run command
    const envArgs: string[] = [];
    for (const [k, v] of Object.entries(userEnv)) {
      if (/^[A-Z_][A-Z0-9_]*$/i.test(k)) {
        // A value that names the gateway-side workspace path names /workspace in the sandbox.
        envArgs.push("-e", `${k}=${toSandboxCommand(String(v), mappedRoot)}`);
      }
    }

    // The WORKSPACE at /workspace, not the deployment's mount source. See
    // resolveDockerWorkspaceBind: binding the source there made /workspace the repo, so this
    // sandbox's own contract ("paths are relative to /workspace") was false — and, now that
    // the workspace root is per-user, binding it is also what keeps one account's shell out of
    // another's files.
    // A full-scope agent's sandbox gets only the zones it maintains, and an account's root behind a
    // named volume, which would bind every account, gets nothing (callerSandboxMounts).
    const mounts = callerSandboxMounts({ workspacePath: ctx.workspacePath, workspaceScope: ctx.workspaceScope });
    if ("error" in mounts) return { success: false, output: "", error: mounts.error };
    const wrappedCommand = buildSandboxCommand(command, workdir);

    const dockerArgs = [
      "run", "--rm", ...ownImageFlags(SANDBOX_IMAGE),
      "--network=none",                   // No network access
      "--memory=512m",                    // 512MB RAM limit
      "--cpus=0.5",                       // 50% CPU limit
      "--pids-limit=64",                  // Prevent fork bombs
      "--read-only",                      // Read-only filesystem
      "--tmpfs=/tmp:size=64m",            // Writable /tmp in memory
      "--cap-drop=ALL",                   // Drop all capabilities
      "--security-opt=no-new-privileges",
      ...mounts.args,
      "-w", workdir,
      ...envArgs,
      SANDBOX_IMAGE,
      "sh", "-lc", wrappedCommand,
    ];

    log.info({ command: command.substring(0, 200), sessionId: ctx.sessionId }, "shell_exec starting");

    try {
      assertSafeDockerRunArgs(dockerArgs, "shell");
      // What a successful run wrote becomes its artifacts (sandbox-produced-files.ts).
      const before = await snapshotSandboxWritableFiles(ctx.workspacePath, ctx.workspaceScope);
      const { stdout, stderr } = await execFileAsync("docker", dockerArgs, {
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
      });

      const output = [stdout, stderr].filter(Boolean).join("\n");
      const produced = await producedSince(before, ctx.workspacePath, ctx.workspaceScope, "shell_exec");
      return {
        success: true,
        output: (output || "(no output)") + (produced ? `\n${produced.note}` : ""),
        metadata: { command, exitCode: 0, sandboxed: true, programOutputChars: printedChars(output), ...(produced ? { artifacts: produced.artifacts } : {}) },
      };
    } catch (err: unknown) {
      const e = err as { killed?: boolean; code?: number; stdout?: string; stderr?: string; message?: string };
      if (e.killed) {
        return {
          success: false,
          output: e.stdout ?? "",
          error: `Command timed out after ${EXEC_TIMEOUT_MS}ms`,
          metadata: { command, sandboxed: true, timedOut: true, programOutputChars: printedChars([e.stdout, e.stderr].filter(Boolean).join("\n")) },
        };
      }
      const output = [e.stdout, e.stderr].filter(Boolean).join("\n");
      return {
        success: false,
        output,
        error: `Exit code ${e.code ?? "?"}: ${e.message ?? "Unknown error"}`,
        metadata: { sandboxed: true, exitCode: typeof e.code === "number" ? e.code : null, programOutputChars: printedChars(output) },
      };
    }
  },
});

/**
 * What the program printed, counted without the whitespace around it. The result text cannot say:
 * an empty run reads "(no output)", and a failed one carries only the docker command line. E2E
 * 2026-10-07: the docker-socket proxy swallowed every byte, three runs "succeeded" with "(no
 * output)", and the coder answered with figures no run had printed. The field also tells the
 * sub-agent that the program ran at all; the early refusals above never set it.
 */
function printedChars(output: string): number {
  return output.trim().length;
}

/**
 * Shell commands bypass the filesystem-tool allowlist, so reject direct
 * references to repo secrets and VCS internals before a sandbox starts. This
 * complements the Docker mount policy and blocks obvious reads/copies/archives.
 *
 * Rather than hand-roll a second denylist (which drifts from the file tools and
 * mis-anchors on `./`, subdirs, and shell metacharacters), split the command
 * into path-like tokens and test each against the SAME rules the file tools use
 * — so the two guards stay in sync and `.env.example` (the public template they
 * deliberately allow) is never falsely blocked. What is refused by its place in
 * the workspace is looked for from the folder the command is in at that point:
 * `settings.local.json` is a shard at the root and a project's file in generated/app.
 * It is still string-level, not a shell parser, so variable indirection
 * (`X=.env; cat $X`) or script *contents* are out of scope — the mount policy
 * is the deeper backstop. Returns the offending path, not a regex source.
 */
export function findSensitiveWorkspaceReference(command: string, workdir: string, workspaceRoot: string): string | null {
  let folder = workdir;
  for (const part of command.split(/[|;&\n]+/)) {
    for (const token of part.split(/[\s'"=<>()`]+/)) {
      if (!RUNTIME_ENV_ACCESSOR.test(normalizeCommandToken(token)) && isSensitiveReference(token, folder, workspaceRoot)) return normalizeCommandToken(token);
    }
    const into = /^[\s({]*cd\s+["']?([^\s"')]+)/.exec(part)?.[1];
    if (into) folder = posix.resolve(folder, into);
  }
  return null;
}

/** Whether `path`, named in the sandbox folder `folder`, is one the file tools refuse. */
function isSensitiveReference(path: string, folder: string, workspaceRoot: string): boolean {
  const named = normalizeCommandToken(path);
  if (named.length === 0) return false;
  if (isSecretPath(named)) return true;
  const place = posix.relative(SANDBOX_ROOT, posix.resolve(folder, path.replace(/\\/g, "/")));
  return !place.startsWith("../") && isInstallationSettingsPath(place, workspaceRoot);
}

/** Strip a `/workspace/` prefix, `./` segments and leading slashes so the token
 *  becomes a workspace-relative path isSensitiveWorkspacePath can match. */
function normalizeCommandToken(token: string): string {
  return token
    .replace(/\\/g, "/")
    .replace(/^\/*workspace\//, "")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

/** A runtime's environment accessor ends in ".env" like a dotenv file named `prod.env`, but on a
 *  command line (`node -e "console.log(process.env)"`, `grep -rn import.meta.env src`) it is code,
 *  not a path. Only the bare accessor is exempt; `config/process.env` is still a file. */
const RUNTIME_ENV_ACCESSOR = /^(?:process|import\.meta|Deno|Bun)\.env$/;

/** Where the workspace is mounted in the sandbox. */
const SANDBOX_ROOT = "/workspace";

function normalizeWorkdir(workdir: string): string | null {
  const trimmed = workdir.trim() || "/workspace";
  const normalized = trimmed.replace(/\\/g, "/");
  if (!normalized.startsWith("/workspace")) return null;
  if (normalized.split("/").includes("..")) return null;
  return normalized;
}

function buildSandboxCommand(command: string, workdir: string): string {
  return `mkdir -p ${shellQuote(workdir)} && cd ${shellQuote(workdir)} && ${command}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * The workspace-relative path of a script to run: as given, or, when nothing is there, where
 * write_file put it. write_file roots a working agent's writes under generated/, so "write
 * primes.js, then run primes.js" looked for /workspace/primes.js and failed (E2E, 2026-10-07).
 *
 * Last, the path exactly as named. For a scope-confined agent "as given" is already re-rooted under
 * generated/, but its shell_exec runs at /workspace, so a script it wrote there (or a build's dist/)
 * is at the root and was not found after the change above (review, 2026-10-08). The sandbox is
 * handed the whole working root, so running it exposes nothing shell_exec could not reach.
 *
 * Each of those first as named, a repeated root kept, and only then with it dropped
 * (withoutRepeatedWorkspaceRoot): a shell does not drop it, so `users/<segment>/run.py` it just
 * wrote is a directory of that name, and dropping it first ran a stale generated/run.py instead.
 */
export function resolveScriptPath(scriptPath: string, workspacePath: string): string {
  try {
    const places = [true, false].flatMap((asNamedOnDisk) => [
      () => resolvePathWithinWorkspace(scriptPath, workspacePath, { asNamedOnDisk }),
      () => resolveWorkspaceWritePath(scriptPath, workspacePath, { asNamedOnDisk }),
      () => resolveLiteralWorkspacePath(scriptPath, workspacePath, { asNamedOnDisk }),
    ]);
    for (const place of places) {
      const found = place();
      if (existsSync(found.resolved)) return found.relativePath;
    }
    return resolvePathWithinWorkspace(scriptPath, workspacePath).relativePath;
  } catch {
    return scriptPath;
  }
}

// ── run_script ────────────────────────────────────────────────────────────────

registerTool({
  name: "run_script",
  description:
    "Execute a script file from the workspace in the Docker sandbox. " +
    "Supports .sh, .py, .js, and .ts files. The script must already exist in the workspace.",
  embeddingDescription: "Run, execute a script file (bash, python, javascript, typescript) from the workspace. Skript ausführen, Python-Datei starten, Node-Script laufen lassen.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Workspace-relative path to the script file (e.g. scripts/deploy.sh)",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description: "Arguments to pass to the script",
        default: [],
      },
      env: {
        type: "object",
        description: "Additional environment variables (key-value pairs)",
        additionalProperties: { type: "string" },
      },
    },
    required: ["path"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const scriptPath = String(args["path"] ?? "").replace(/\\/g, "/");
    const mappedRoot = sandboxMappedRoot(ctx.workspacePath);
    const scriptArgs = ((args["args"] as string[] | undefined) ?? []).map((arg) => toSandboxCommand(String(arg), mappedRoot));
    const userEnv = (args["env"] as Record<string, string> | undefined) ?? {};

    if (!scriptPath || scriptPath.includes("..")) {
      return { success: false, output: "", error: "Invalid script path" };
    }
    if (isSensitiveWorkspacePath(scriptPath, ctx.workspacePath)) {
      return { success: false, output: "", error: "Script path references protected workspace data" };
    }
    // Also reject protected paths passed as arguments (e.g. a generic `cat.sh`
    // invoked with `/workspace/.env`). Script *contents* can still reach any
    // mounted path — the mount policy is the deeper backstop there.
    const sensitiveArg = scriptArgs.find((arg) => isSensitiveReference(arg, SANDBOX_ROOT, ctx.workspacePath));
    if (sensitiveArg) {
      return { success: false, output: "", error: `Script argument references protected workspace data: ${normalizeCommandToken(sensitiveArg)}` };
    }

    // Determine interpreter from extension
    const ext = scriptPath.split(".").pop()?.toLowerCase();
    const interpreterMap: Record<string, string> = {
      sh: "bash",
      bash: "bash",
      py: "python3",
      js: "node",
      ts: "npx tsx",
    };
    const interpreter = interpreterMap[ext ?? ""];
    if (!interpreter) {
      return {
        success: false,
        output: "",
        error: `Unsupported script extension .${ext}. Supported: ${Object.keys(interpreterMap).join(", ")}`,
      };
    }

    const sandboxScript = `/workspace/${resolveScriptPath(scriptPath, ctx.workspacePath)}`;
    const quotedArgs = scriptArgs.map(shellQuote).join(" ");
    const command = `${interpreter} ${shellQuote(sandboxScript)}${quotedArgs ? ` ${quotedArgs}` : ""}`;

    const envArgs: string[] = [];
    for (const [k, v] of Object.entries(userEnv)) {
      if (/^[A-Z_][A-Z0-9_]*$/i.test(k)) {
        // A value that names the gateway-side workspace path names /workspace in the sandbox.
        envArgs.push("-e", `${k}=${toSandboxCommand(String(v), mappedRoot)}`);
      }
    }

    // Only the zones a full-scope agent maintains, and nothing for an account's root behind a named
    // volume (callerSandboxMounts).
    const mounts = callerSandboxMounts({ workspacePath: ctx.workspacePath, workspaceScope: ctx.workspaceScope });
    if ("error" in mounts) return { success: false, output: "", error: mounts.error };

    const dockerArgs = [
      "run", "--rm", ...ownImageFlags(SANDBOX_IMAGE),
      "--network=none",
      "--memory=512m",
      "--cpus=0.5",
      "--pids-limit=64",
      "--read-only",
      "--tmpfs=/tmp:size=64m",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      ...mounts.args,
      "-w", "/workspace",
      ...envArgs,
      SANDBOX_IMAGE,
      "sh", "-lc", command,
    ];

    log.info({ script: scriptPath, sessionId: ctx.sessionId }, "run_script starting");

    try {
      assertSafeDockerRunArgs(dockerArgs, "shell");
      // What a successful run wrote becomes its artifacts (sandbox-produced-files.ts).
      const before = await snapshotSandboxWritableFiles(ctx.workspacePath, ctx.workspaceScope);
      const { stdout, stderr } = await execFileAsync("docker", dockerArgs, {
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
      });

      const output = [stdout, stderr].filter(Boolean).join("\n");
      const produced = await producedSince(before, ctx.workspacePath, ctx.workspaceScope, "run_script");
      return {
        success: true,
        output: (output || "(no output)") + (produced ? `\n${produced.note}` : ""),
        metadata: { script: scriptPath, exitCode: 0, sandboxed: true, programOutputChars: printedChars(output), ...(produced ? { artifacts: produced.artifacts } : {}) },
      };
    } catch (err: unknown) {
      const e = err as { killed?: boolean; code?: number; stdout?: string; stderr?: string; message?: string };
      if (e.killed) {
        return {
          success: false,
          output: e.stdout ?? "",
          error: `Script timed out after ${EXEC_TIMEOUT_MS}ms`,
          metadata: { script: scriptPath, sandboxed: true, timedOut: true, programOutputChars: printedChars([e.stdout, e.stderr].filter(Boolean).join("\n")) },
        };
      }
      const output = [e.stdout, e.stderr].filter(Boolean).join("\n");
      return {
        success: false,
        output,
        error: `Exit code ${e.code ?? "?"}: ${e.message ?? "Unknown error"}`,
        metadata: { script: scriptPath, sandboxed: true, exitCode: typeof e.code === "number" ? e.code : null, programOutputChars: printedChars(output) },
      };
    }
  },
});
