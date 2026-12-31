/**
 * WHICH MACHINE AN SSH TOOL MAY REACH, AND HOW IT KNOWS IT IS THAT MACHINE.
 *
 * One place for ssh_exec, ssh_upload, ssh_download and the SSH check of service_check:
 *
 * - A configured machine (computerUse.nodes, or the default SSH adapter) belongs to its `allowedUsers`,
 *   as for a computer session. Another name for it, or its address however it is written, does not get
 *   round that: machines are compared by the addresses their names have, and ssh is sent to the address
 *   that was compared.
 * - A machine called by name is reached at the address, port and login of its entry. The call used to
 *   be able to replace each of them, and the entry's stored password then went to whatever host the
 *   call named.
 * - A key that is not known yet stands on the approval card, and the yes to the card is the yes to that
 *   key (tools/ssh-known-hosts.ts keeps it). Without one, or with another key than the known one, ssh
 *   itself ends the connection before anything is sent.
 * - The bare name of a computer the caller linked with the desktop app is no SSH machine
 *   (tools/linked-computers.ts). A configured one of that name comes first, and a host with a login other
 *   than root, a port or a key of its own means a server somebody knows.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sshNotConnected } from "../agent/infra-failure.js";
import { getConfig } from "../config/loader.js";
import type { ComputerUseConfig } from "../config/computer-use-schema.js";
import { canAccessResource } from "../guardrails/resource-access.js";
import { childLogger } from "../logger.js";
import { formatCliExecutionError, isSafeConnectionTarget, resolveSecretRef } from "./infrastructure-shared.js";
import { comparableAddress } from "./ip-address.js";
import { linkedInsteadOfSsh } from "./linked-computers.js";
import { resourceGuardIdentity, type ToolContext, type ToolResult } from "./registry.js";
import { withUnseenShown } from "./shown-text.js";
import { keepHostKeys, knownHostName, knownHostsFile, knownHostsOnly } from "./ssh-known-hosts.js";

const log = childLogger("tool:ssh-target");
const execFileAsync = promisify(execFile);
const KEY_LOOKUP_TIMEOUT_MS = 10_000;
const MAX_USERNAME_CHARS = 128;
/** The output of a system update runs to megabytes; at Node's own limit of one the command is killed. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface SshTarget {
  host: string;
  /** The address of `host` that was found to be nobody else's. Looked up again, the name could have another one. */
  address?: string;
  username: string;
  port: number;
  privateKeyPath?: string;
  password?: string;
}

type SshNode = {
  /** What a call names it by. The default of the SSH adapter has none. */
  name?: string;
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

const LABEL = "[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?";
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*\\.?$`);

/**
 * One host name or one address, or undefined. What else ssh, ssh-keyscan and the file of known keys
 * read out of this text is refused: a list ("a,b"), a pattern ("*"), a login or a port within it, a URL.
 */
export function oneHost(value: string): string | undefined {
  const host = value.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (isIP(host)) return /^[0-9a-f:.]+(?:%[a-z0-9_.-]+)?$/.test(host) ? host : undefined;
  if (host.length > 253 || !HOST_NAME.test(host)) return undefined;
  // "10.5" and "0x0a000005" are addresses as well, which nobody recognizes on an approval card.
  return /(?:^|\.)(?:\d+|0x[0-9a-f]*)\.?$/.test(host) ? undefined : host;
}

const withoutDot = (host: string): string => host.replace(/\.$/, "");

/** The addresses a host has right now; none for a name that has none. */
async function addressesOf(host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  return lookup(host, { all: true }).then((found) => found.map(({ address }) => address), () => []);
}

/** The addresses a configured machine is reached at, comparable. ssh's own configuration can lead its name elsewhere. */
async function configuredAddresses(host: string): Promise<string[]> {
  if (isIP(host)) return [comparableAddress(host)];
  const settings = await execFileAsync("ssh", ["-G", "--", host], { timeout: KEY_LOOKUP_TIMEOUT_MS }).then(({ stdout }) => stdout, () => "");
  return (await addressesOf(/^hostname (\S+)$/m.exec(settings)?.[1] ?? host)).map(comparableAddress);
}

/** Every configured SSH machine: the named ones and the default of the SSH adapter. */
function configuredSshMachines(): SshNode[] {
  const computerUse = getConfig().computerUse as Partial<ComputerUseConfig> | undefined;
  const named = Object.entries(computerUse?.nodes ?? {}).map(([name, node]): SshNode => ({ ...(node as SshNode), name })).filter(({ adapter }) => adapter === "remote_ssh");
  const fallback = computerUse?.adapters?.remote_ssh as SshNode | undefined;
  return fallback?.host ? [...named, fallback] : named;
}

/** The machine a call means, or why it may not have it. */
export async function resolveSshTarget(args: Record<string, unknown>, ctx: ToolContext): Promise<SshTarget | { error: string }> {
  const who = resourceGuardIdentity(ctx);
  const nodeName = String(args["nodeName"] ?? "").trim();
  const called = nodeName || String(args["host"] ?? "").trim();
  const configured = configuredSshMachines().some((node) => canAccessResource(who, node)
    && [node.name, node.host].some((name) => name?.trim().toLowerCase() === called.toLowerCase()));
  const knownServer = !nodeName && Object.keys(givenLogin(args)).length > 0;
  const linked = configured || knownServer ? undefined : linkedInsteadOfSsh(called, ctx, { file: "sourcePath" in args, asNode: nodeName !== "" });
  if (linked) return { error: linked };
  const target = nodeName ? namedMachine(nodeName, args, who) : givenMachine(args);
  if ("error" in target) return target;
  const host = oneHost(target.host);
  if (!host) return { error: "The host must be one plain name or one IP address in full. Port and username have fields of their own." };
  // With ":" or "/" in it, ssh and scp read login and host as a URL or a path. It stands on the card before the command.
  if (!isSafeConnectionTarget(target.username) || /[:/]/.test(target.username) || target.username.length > MAX_USERNAME_CHARS || withUnseenShown(target.username) !== target.username) {
    return { error: `The username must not contain whitespace, characters that do not show, shell control characters, ":" or "/", nor begin with a dash, nor be longer than ${MAX_USERNAME_CHARS} characters.` };
  }
  if (nodeName) return { ...target, host };
  const allowed = await notOfOthers(host, target.port, who);
  if (!allowed) return { error: `The machine '${host}' is configured for other people, or it cannot be told that it is not. Nothing was sent to it.` };
  return { ...target, host, ...allowed };
}

/** The same check before anybody is asked to approve the call (ToolHandler.refuse). */
export async function refuseSshTarget(args: Record<string, unknown>, ctx: ToolContext): Promise<string | undefined> {
  const target = await resolveSshTarget(args, ctx);
  return "error" in target ? target.error : undefined;
}

/**
 * Undefined for a host that is a configured machine the caller has no access to, under any of its names.
 * Otherwise the address to reach it at, where its name was looked up for that. Behind one address several
 * machines can answer, each at a port of its own: one of the caller's there is theirs at its own port only.
 */
async function notOfOthers(host: string, port: number, who: Caller): Promise<Pick<SshTarget, "address"> | undefined> {
  const machines = configuredSshMachines().map((node) => ({
    host: withoutDot(oneHost(node.host ?? "") ?? (node.host ?? "").trim().toLowerCase()),
    port: normalizeSshPort(node.port),
    own: canAccessResource(who, node),
  }));
  if (machines.every(({ own }) => own)) return {};
  const found = await addressesOf(host);
  const addresses = found.map(comparableAddress);
  const same = (await Promise.all(machines.map(async (machine) => {
    const meant = machine.host === withoutDot(host) || (await configuredAddresses(machine.host)).some((address) => addresses.includes(address));
    return meant ? [machine] : [];
  }))).flat();
  // Without an address ssh reaches nothing either, unless its own configuration has an alias, which could lead anywhere.
  const refused = !same.some((machine) => machine.own && machine.port === port)
    && (same.length > 0 ? same.some(({ own }) => !own) : addresses.length === 0);
  if (refused) return undefined;
  // One address: ssh would have tried them all, and not every gateway reaches IPv6.
  const address = isIP(host) ? undefined : found.find((each) => isIP(each) === 4) ?? found[0];
  return address ? { address } : {};
}

/** The login a call gives. The parameters' own defaults (root, 22) are what a model fills in without meaning them. */
function givenLogin(args: Record<string, unknown>): { username?: string; port?: number; privateKeyPath?: true } {
  const username = String(args["username"] ?? "").trim();
  const port = normalizeSshPort(args["port"]);
  return {
    ...(username && username !== "root" ? { username } : {}),
    ...(port !== 22 ? { port } : {}),
    ...(args["privateKeyPath"] ? { privateKeyPath: true } : {}),
  };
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

  const givenHost = String(args["host"] ?? "").trim();
  const given = givenLogin(args);
  const replaced = [
    ...(givenHost && withoutDot(oneHost(givenHost) ?? givenHost) !== withoutDot(oneHost(host) ?? host) ? ["host"] : []),
    ...(given.username && given.username !== username ? ["username"] : []),
    ...(given.port && given.port !== port ? ["port"] : []),
    ...(given.privateKeyPath ? ["privateKeyPath"] : []),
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
  // ssh names a file it does not find in its output. Behind a reference that can be the key itself.
  if (privateKeyPath && privateKeyPath !== credentials && !privateKeyPath.startsWith("~") && !existsSync(privateKeyPath)) {
    return { error: `The credentials of the configured SSH node '${nodeName}' do not lead to a key file.` };
  }
  return { host, username, port, ...(privateKeyPath ? { privateKeyPath } : {}) };
}

function givenMachine(args: Record<string, unknown>): SshTarget | { error: string } {
  const host = String(args["host"] ?? "").trim();
  if (!host) return { error: "No machine was named: give its host, or for ssh_exec the nodeName of a configured one." };
  const privateKeyPath = String(args["privateKeyPath"] ?? "").trim();
  // Resolved, any secret of the gateway would stand in ssh's words about a file it does not find.
  if (/^(?:\$|secret:)/.test(privateKeyPath)) {
    return { error: "privateKeyPath is the path of a key file. A machine whose key or password is stored as a secret is configured by an administrator and reached with nodeName." };
  }
  return {
    host,
    username: String(args["username"] ?? "").trim() || "root",
    port: normalizeSshPort(args["port"]),
    ...(privateKeyPath ? { privateKeyPath } : {}),
  };
}

// ── The key of a machine nobody has reached yet ──────────────────────────────

/** The keys ("type key") each call's approval card showed: bound to that very call, not to the host's name. */
const shownKeys = new WeakMap<Record<string, unknown>, string[]>();

async function keyIsKnown({ host, port }: SshTarget): Promise<boolean> {
  const name = knownHostName(host, port);
  for (const file of [knownHostsFile(), join(homedir(), ".ssh", "known_hosts")]) {
    if (existsSync(file) && await execFileAsync("ssh-keygen", ["-F", name, "-f", file], { timeout: KEY_LOOKUP_TIMEOUT_MS }).then(() => true, () => false)) return true;
  }
  return false;
}

/** The keys in ssh-keyscan's lines ("host type key"), without the name it gives them. */
function scannedKeys(scanned: string): string[] {
  return scanned.split("\n").flatMap((line) => {
    const [, type = "", key = ""] = line.trim().split(/\s+/);
    // A key begins with its own type, after four bytes with the length of that.
    const isKey = /^[a-z0-9@.-]+$/i.test(type) && /^[a-z0-9+/]+=*$/i.test(key)
      && Buffer.from(key, "base64").subarray(4, 4 + type.length).toString("latin1") === type;
    return isKey ? [`${type} ${key}`] : [];
  });
}

/** "ssh-ed25519 SHA256:…" of a key, as ssh and the machine's administrator name it. */
function fingerprint(typeAndKey: string): string {
  const [type = "", key = ""] = typeAndKey.split(" ");
  return `${type} SHA256:${createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** What the approval card says beside the arguments: the machine as it will be reached, and a key
 *  that is not known yet (ToolHandler.approvalView). */
export async function sshApprovalView(args: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown> | undefined> {
  const target = await resolveSshTarget(args, ctx);
  if ("error" in target) return undefined;
  const machine = `${target.username}@${target.host}:${target.port}`;
  if (await keyIsKnown(target)) return { machine };
  const scanned = await execFileAsync("ssh-keyscan", ["-T", "5", "-p", String(target.port), target.address ?? target.host], { timeout: KEY_LOOKUP_TIMEOUT_MS })
    .then(({ stdout }) => stdout, (err: unknown) => {
      log.warn({ err, host: target.host, port: target.port }, "Host key could not be read");
      return "";
    });
  const keys = scannedKeys(scanned);
  if (keys.length === 0) return { machine, newHostKey: "This machine is not known yet and did not show its key. Unless ssh knows it, nothing will be sent." };
  shownKeys.set(args, keys);
  return { machine, newHostKey: `First connection to this machine. Approving accepts its key: ${keys.map(fingerprint).join(", ")}` };
}

// ── The call itself ──────────────────────────────────────────────────────────

/** Has ssh connect to the address that was checked, and know the machine by its name all the same. */
export function atCheckedAddress({ host, port, address }: SshTarget): string[] {
  return address ? ["-o", `HostName=${address}`, "-o", `HostKeyAlias=${knownHostName(host, port)}`] : [];
}

/** A path on the machine as scp takes it: an IPv6 address needs its brackets there. */
export function remotePath({ username, host }: SshTarget, path: string): string {
  return `${username}@${host.includes(":") ? `[${host}]` : host}:${path}`;
}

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
    keepHostKeys(knownHostName(target.host, target.port), shown);
    log.info({ host: target.host, port: target.port, keys: shown.map(fingerprint) }, "Host key accepted with the approval");
  }

  const command = [
    // Without a password nothing may be asked for: a prompt would hang until the timeout.
    ...(target.password ? [] : ["-o", "BatchMode=yes"]),
    ...knownHostsOnly(),
    ...atCheckedAddress(target),
    "-o", "ConnectTimeout=10",
    ...(target.privateKeyPath ? ["-i", target.privateKeyPath] : []),
    binary === "ssh" ? "-p" : "-P", String(target.port),
    ...rest,
  ];
  const machine = knownHostName(target.host, target.port);
  // sshpass takes the password from its environment: an argument is readable by every process.
  const [file, argv] = target.password ? ["sshpass", ["-e", binary, ...command]] : [binary, command];

  try {
    const { stdout, stderr } = await execFileAsync(file, argv, {
      timeout: options.timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(target.password ? { env: { ...process.env, SSHPASS: target.password } } : {}),
    });
    return { success: true, output: `${stdout}\n${stderr}`.trim() || (options.done ?? ""), metadata: { ...options.metadata, machine } };
  } catch (err) {
    return failedOnMachine(err as ExecError, target, binary, file, options);
  }
}

type ExecError = Error & { code?: string | number; killed?: boolean; signal?: string; stdout?: string; stderr?: string };

function failedOnMachine(error: ExecError, target: SshTarget, binary: "ssh" | "scp", file: string, options: { signal?: AbortSignal; timeoutMs: number }): ToolResult {
  const { host } = target;
  const machine = knownHostName(host, target.port);
  log.error({ host, code: error.code, signal: error.signal, stderr: error.stderr?.slice(0, 500) }, "SSH call failed");
  const printed = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim();
  // Without ssh's own words: they name the command that forgets the known key.
  const refusedKey = refusedHostKey(error.stderr ?? "", host);
  if (refusedKey) return { success: false, output: "", error: refusedKey, metadata: { machine, unreachable: false } };
  // Ending ssh here does not end what it started there.
  const cutOff = options.signal?.aborted ? "Stopped"
    : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "More output than can be taken in"
    : error.killed || error.signal === "SIGTERM" ? `No end after ${Math.round(options.timeoutMs / 1000)} seconds`
    : undefined;
  if (cutOff) {
    return {
      success: false,
      output: printed,
      error: `${cutOff}. The connection to ${host} was closed, but what was started there may still be running: look before starting it again.`,
      dispatchUncertain: true,
    };
  }
  if (typeof error.code === "number") {
    // The command's own exit code says that it ran there. These are not: ssh's when it sent none, and sshpass's for a password
    // that was refused and for a key it does not know or that has changed.
    const nothingSent = binary === "scp" || error.code === 255 || (file === "sshpass" && error.code >= 5 && error.code <= 7);
    return {
      success: false,
      // Node's own message is the whole command line, with the paths of the key and of the known hosts.
      output: printed || "(no output)",
      error: `${file} ended with exit code ${error.code}. Check output for details.`,
      metadata: { machine, unreachable: sshNotConnected(error, binary), ...(nothingSent ? {} : { exitCode: error.code }) },
    };
  }
  return { success: false, output: printed || error.message, error: formatCliExecutionError(error as { code?: string }, file) };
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
