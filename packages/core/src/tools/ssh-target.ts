/**
 * WHICH MACHINE AN SSH TOOL MAY REACH, AND HOW IT KNOWS IT IS THAT MACHINE.
 *
 * One place for ssh_exec, ssh_upload, ssh_download and the SSH check of service_check:
 *
 * - A configured machine (computerUse.nodes, or the default SSH adapter) belongs to its `allowedUsers`,
 *   as for a computer session. Naming its address instead of its name does not get round that.
 * - A machine called by name is reached at the address, port and login of its entry. The call used to
 *   be able to replace each of them, and the entry's stored password then went to whatever host the
 *   call named.
 * - A key that is not known yet stands on the approval card, and the yes to the card is the yes to that
 *   key (tools/ssh-known-hosts.ts keeps it). Without one, or with another key than the known one, ssh
 *   itself ends the connection before anything is sent.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getConfig } from "../config/loader.js";
import type { ComputerUseConfig } from "../config/computer-use-schema.js";
import { canAccessResource } from "../guardrails/resource-access.js";
import { childLogger } from "../logger.js";
import { formatCliExecutionError, isSafeConnectionTarget, resolveSecretRef } from "./infrastructure-shared.js";
import { resourceGuardIdentity, type ToolContext, type ToolResult } from "./registry.js";
import { keepHostKeys, knownHostsFile, knownHostsOnly } from "./ssh-known-hosts.js";

const log = childLogger("tool:ssh-target");
const execFileAsync = promisify(execFile);
const KEY_LOOKUP_TIMEOUT_MS = 10_000;
/** The output of a system update runs to megabytes; at Node's own limit of one the command is killed. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface SshTarget {
  host: string;
  username: string;
  port: number;
  privateKeyPath?: string;
  password?: string;
}

type SshNode = {
  adapter?: string;
  host?: string;
  username?: string;
  port?: number;
  authMethod?: string;
  credentials?: string;
  allowedUsers?: string[];
};
type Caller = ReturnType<typeof resourceGuardIdentity>;

function normalizeSshPort(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 22;
  const port = Math.trunc(value);
  return port < 1 || port > 65_535 ? 22 : port;
}

function sameHost(a: string | undefined, b: string): boolean {
  const plain = (host: string): string => host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return a !== undefined && plain(a) === plain(b);
}

/** Every configured SSH machine: the named ones and the default of the SSH adapter. */
function configuredSshMachines(): SshNode[] {
  const computerUse = getConfig().computerUse as Partial<ComputerUseConfig> | undefined;
  const named = (Object.values(computerUse?.nodes ?? {}) as SshNode[]).filter((node) => node?.adapter === "remote_ssh");
  const fallback = computerUse?.adapters?.remote_ssh as SshNode | undefined;
  return fallback?.host ? [...named, fallback] : named;
}

/** The machine a call means, or why it may not have it. */
export function resolveSshTarget(args: Record<string, unknown>, ctx: ToolContext): SshTarget | { error: string } {
  const who = resourceGuardIdentity(ctx);
  const nodeName = String(args["nodeName"] ?? "").trim();
  const target = nodeName ? namedMachine(nodeName, args, who) : givenMachine(args, who);
  if ("error" in target) return target;
  if (!isSafeConnectionTarget(target.host) || !isSafeConnectionTarget(target.username)) {
    return { error: "Host and username must not contain whitespace or shell control characters, nor begin with a dash." };
  }
  return target;
}

function namedMachine(nodeName: string, args: Record<string, unknown>, who: Caller): SshTarget | { error: string } {
  const nodes = (getConfig().computerUse as Partial<ComputerUseConfig> | undefined)?.nodes as Record<string, SshNode> | undefined;
  const node = nodes && Object.hasOwn(nodes, nodeName) ? nodes[nodeName] : undefined;
  // Somebody else's machine is answered like an unknown one: that it exists is not theirs to know.
  if (!node || !canAccessResource(who, node)) return { error: `Configured SSH node '${nodeName}' was not found.` };
  if (node.adapter !== "remote_ssh") return { error: `Configured node '${nodeName}' is not a remote_ssh target.` };
  const host = typeof node.host === "string" ? node.host.trim() : "";
  if (!host) return { error: `Configured SSH node '${nodeName}' is missing its host.` };
  const username = typeof node.username === "string" ? node.username.trim() : "root";
  const port = normalizeSshPort(node.port);

  // The parameters' own defaults (root, 22) are what a model fills in without meaning them.
  const givenHost = String(args["host"] ?? "").trim();
  const givenUser = String(args["username"] ?? "").trim();
  const givenPort = normalizeSshPort(args["port"]);
  const replaced = [
    ...(givenHost && !sameHost(givenHost, host) ? ["host"] : []),
    ...(givenUser && givenUser !== "root" && givenUser !== username ? ["username"] : []),
    ...(givenPort !== 22 && givenPort !== port ? ["port"] : []),
    ...(args["privateKeyPath"] ? ["privateKeyPath"] : []),
  ];
  if (replaced.length > 0) {
    return { error: `Node '${nodeName}' is reached as it is configured: leave out ${replaced.join(", ")}. To reach another machine, leave out nodeName.` };
  }

  const credentials = typeof node.credentials === "string" ? node.credentials : undefined;
  if (node.authMethod === "password") {
    const password = resolveSecretRef(credentials);
    if (!password) return { error: `Configured SSH node '${nodeName}' requires a password, but its credential reference could not be resolved.` };
    return { host, username, port, password };
  }
  const privateKeyPath = node.authMethod === "key" ? resolveSecretRef(credentials) : undefined;
  return { host, username, port, ...(privateKeyPath ? { privateKeyPath } : {}) };
}

function givenMachine(args: Record<string, unknown>, who: Caller): SshTarget | { error: string } {
  const host = String(args["host"] ?? "").trim();
  if (!host) return { error: "No machine was named: give its host, or for ssh_exec the nodeName of a configured one." };
  const owned = configuredSshMachines().filter((node) => sameHost(node.host, host));
  if (owned.length > 0 && !owned.some((node) => canAccessResource(who, node))) {
    return { error: `The machine '${host}' is configured for other people. Nothing was sent to it.` };
  }
  const privateKeyPath = resolveSecretRef(args["privateKeyPath"] ? String(args["privateKeyPath"]).trim() : undefined);
  return {
    host,
    username: String(args["username"] ?? "").trim() || "root",
    port: normalizeSshPort(args["port"]),
    ...(privateKeyPath ? { privateKeyPath } : {}),
  };
}

// ── The key of a machine nobody has reached yet ──────────────────────────────

/** The key lines each call's approval card showed: bound to that very call, not to the host's name. */
const shownKeys = new WeakMap<Record<string, unknown>, string>();

async function keyIsKnown({ host, port }: SshTarget): Promise<boolean> {
  const name = port === 22 ? host : `[${host}]:${port}`;
  for (const file of [knownHostsFile(), join(homedir(), ".ssh", "known_hosts")]) {
    if (existsSync(file) && await execFileAsync("ssh-keygen", ["-F", name, "-f", file], { timeout: KEY_LOOKUP_TIMEOUT_MS }).then(() => true, () => false)) return true;
  }
  return false;
}

/** "ssh-ed25519 SHA256:…" of a line "host type key", as ssh and the machine's administrator name it. */
function fingerprint(line: string): string {
  const [, type = "", key = ""] = line.trim().split(/\s+/);
  return `${type} SHA256:${createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** What the approval card says beside the arguments: the machine as it will be reached, and a key
 *  that is not known yet (ToolHandler.approvalView). */
export async function sshApprovalView(args: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown> | undefined> {
  const target = resolveSshTarget(args, ctx);
  if ("error" in target) return undefined;
  const machine = `${target.username}@${target.host}:${target.port}`;
  if (await keyIsKnown(target)) return { machine };
  const scanned = await execFileAsync("ssh-keyscan", ["-T", "5", "-p", String(target.port), target.host], { timeout: KEY_LOOKUP_TIMEOUT_MS })
    .then(({ stdout }) => stdout, (err: unknown) => {
      log.warn({ err, host: target.host, port: target.port }, "Host key could not be read");
      return "";
    });
  const lines = scanned.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
  if (lines.length === 0) return { machine, newHostKey: "This machine is not known yet and did not show its key. Unless ssh knows it, nothing will be sent." };
  shownKeys.set(args, lines.join("\n"));
  return { machine, newHostKey: `First connection to this machine. Approving accepts its key: ${lines.map(fingerprint).join(", ")}` };
}

// ── The call itself ──────────────────────────────────────────────────────────

/**
 * Runs `ssh` or `scp` against the machine, after its card was approved. `args` is the tool call the card
 * was for; `rest` is what comes after the options every connection has.
 */
export async function runOnMachine(
  binary: "ssh" | "scp",
  args: Record<string, unknown>,
  target: SshTarget,
  rest: string[],
  options: { timeoutMs: number; signal?: AbortSignal; done?: string; metadata?: Record<string, unknown> },
): Promise<ToolResult> {
  const shown = shownKeys.get(args);
  if (shown) {
    shownKeys.delete(args);
    keepHostKeys(shown);
    log.info({ host: target.host, port: target.port, keys: shown.split("\n").map(fingerprint) }, "Host key accepted with the approval");
  }

  const command = [
    // Without a password nothing may be asked for: a prompt would hang until the timeout.
    ...(target.password ? [] : ["-o", "BatchMode=yes"]),
    ...knownHostsOnly(),
    "-o", "ConnectTimeout=10",
    ...(target.privateKeyPath ? ["-i", target.privateKeyPath] : []),
    binary === "ssh" ? "-p" : "-P", String(target.port),
    ...rest,
  ];
  // sshpass takes the password from its environment: an argument is readable by every process.
  const [file, argv] = target.password ? ["sshpass", ["-e", binary, ...command]] : [binary, command];

  try {
    const { stdout, stderr } = await execFileAsync(file, argv, {
      timeout: options.timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(target.password ? { env: { ...process.env, SSHPASS: target.password } } : {}),
    });
    return { success: true, output: `${stdout}\n${stderr}`.trim() || (options.done ?? ""), ...(options.metadata ? { metadata: options.metadata } : {}) };
  } catch (err) {
    return failedOnMachine(err as ExecError, target, file, options);
  }
}

type ExecError = Error & { code?: string | number; killed?: boolean; signal?: string; stdout?: string; stderr?: string };

function failedOnMachine(error: ExecError, target: SshTarget, file: string, options: { signal?: AbortSignal; timeoutMs: number }): ToolResult {
  const { host } = target;
  log.error({ host, code: error.code, signal: error.signal, stderr: error.stderr?.slice(0, 500) }, "SSH call failed");
  const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim() || error.message;
  // Without ssh's own words: they name the command that forgets the known key.
  const refusedKey = refusedHostKey(error.stderr ?? "", host);
  if (refusedKey) return { success: false, output: "", error: refusedKey };
  // Ending ssh here does not end what it started there.
  const cutOff = options.signal?.aborted ? "Stopped"
    : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "More output than can be taken in"
    : error.killed || error.signal === "SIGTERM" ? `No end after ${Math.round(options.timeoutMs / 1000)} seconds`
    : undefined;
  if (cutOff) {
    return {
      success: false,
      output,
      error: `${cutOff}. The connection to ${host} was closed, but what was started there may still be running: look before starting it again.`,
      dispatchUncertain: true,
    };
  }
  if (typeof error.code === "number") return { success: false, output, error: `${file} ended with exit code ${error.code}. Check output for details.` };
  return { success: false, output, error: formatCliExecutionError(error as { code?: string }, file) };
}

/** ssh's refusal of a key, in words that say what to do about it. */
function refusedHostKey(stderr: string, host: string): string | undefined {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return `${host} answered with another key than the known one, so nothing was sent. Either the machine was set up again, and an administrator removes its line from ${knownHostsFile()}, or another machine is answering in its place. Tell the person; do not try to get round it.`;
  }
  if (/Host key verification failed/i.test(stderr)) {
    return `The key of ${host} is not known and nobody has accepted it, so nothing was sent. Call the tool again: the person who approves is then shown the key.`;
  }
  return undefined;
}
