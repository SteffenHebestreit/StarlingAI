// @ts-check
import { readFileSync } from "node:fs";
import { version } from "node:os";

/** What the system here calls itself: "Windows 11 Pro", "Ubuntu 24.04.3 LTS". The gateway is told, or else the assistant has to ask for a command to learn it. */
export function systemName() {
  if (process.platform !== "linux") return version();
  try {
    return /^PRETTY_NAME="?([^"\n]*)/m.exec(readFileSync("/etc/os-release", "utf8"))?.[1];
  } catch {
    return undefined;
  }
}
