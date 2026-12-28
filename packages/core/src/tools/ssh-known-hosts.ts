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

/** Keeps the key lines of a machine (ssh-keyscan's format). */
export function keepHostKeys(lines: string): void {
  const file = knownHostsFile();
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${lines.trim()}\n`, { mode: 0o600 });
}
