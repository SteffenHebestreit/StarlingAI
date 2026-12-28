/**
 * THE HOST KEYS SSH TRUSTS, for the tools (tools/ssh-target.ts) and for the computer session's SSH
 * adapter, which also runs in the remote access sidecar: nothing of the gateway is imported here.
 *
 * Kept beside the credential store, on the mounted folder in the container. ssh's own file lay in the
 * container's home folder and went with every rebuild, so each machine was "seen for the first time"
 * again, and whichever machine answered then was the trusted one.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PRODUCT } from "../product/index.js";

export function knownHostsFile(): string {
  const store = process.env["SAI_CRED_STORE"]?.trim();
  return join(store ? dirname(resolve(store)) : join(homedir(), PRODUCT.stateDirName), "ssh_known_hosts");
}

/** The files a key is looked up in: ours, then the one of the person who runs the gateway. */
function trustedFiles(): string[] {
  return [knownHostsFile(), join(homedir(), ".ssh", "known_hosts")];
}

/** ssh reads the value as a line of its config: names with a space need quotes, and "\" escapes. */
function filesOption(files: string[]): string {
  return `UserKnownHostsFile=${files.map((file) => `"${file.replace(/\\/g, "/")}"`).join(" ")}`;
}

/** Only a machine whose key is known already. */
export function knownHostsOnly(): string[] {
  return ["-o", "StrictHostKeyChecking=yes", "-o", filesOption(trustedFiles())];
}

/**
 * A machine the operator put into the configuration: its first key is kept, any other one refused.
 * With `remember` false the key is not kept, for a check that must not decide for the tools that ask.
 */
export function firstKeyAccepted(options: { remember: boolean }): string[] {
  if (options.remember) {
    try {
      mkdirSync(dirname(knownHostsFile()), { recursive: true });
    } catch {
      // ssh then says that it could not keep the key; the connection itself works.
    }
  }
  return ["-o", "StrictHostKeyChecking=accept-new", "-o", filesOption([...(options.remember ? [] : ["/dev/null"]), ...trustedFiles()])];
}

/** The name a machine has in these files. */
export function knownHostName(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

/** Keeps the keys ("type key") of the one machine `name` (knownHostName): a list or a pattern there
 *  would have them trusted for other machines as well. */
export function keepHostKeys(name: string, keys: readonly string[]): void {
  if (/[\s,*?!@|#]/.test(name)) throw new Error(`No name of one machine: ${name}`);
  const file = knownHostsFile();
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, keys.map((key) => `${name} ${key}\n`).join(""), { mode: 0o600 });
}
