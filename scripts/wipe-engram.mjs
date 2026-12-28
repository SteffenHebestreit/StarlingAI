import { execFileSync } from "node:child_process";

const dockerCompose = (...args) => execFileSync("docker", ["compose", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Empties engram's document store: "cleared", or "not running" when no engram runs here. Throws when the
 * documents are still there, or engram did not come back.
 *
 * engram holds the store in memory and has it on its volume as a snapshot with a journal beside it, which
 * it reads again on a start. Removing the snapshot and restarting left every document in place: an orderly
 * stop writes the snapshot anew. So it is killed, both files and what else lies beside them go, and only
 * then does it start again.
 */
export function wipeEngramStore(storePath, docker = dockerCompose) {
  if (docker("ps", "--status", "running", "-q", "engram").trim() === "") return "not running";
  docker("kill", "engram");
  try {
    // A container of its own: the killed one takes no command, and a running one would write again.
    const left = docker("run", "--rm", "--no-deps", "-T", "--entrypoint", "sh", "engram",
      "-c", 'rm -f "$1" "$1".*; ls -d "$1" "$1".* 2>/dev/null || true', "sh", storePath).trim();
    if (left !== "") throw new Error(`still there: ${left.replace(/\s+/g, " ")}`);
  } finally {
    docker("start", "engram");
  }
  return "cleared";
}
