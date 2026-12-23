/**
 * What `sai start` says about the workspace mount source (SAI_WORKSPACE_MOUNT_SOURCE), the checkout.
 *
 * Every container the gateway runs binds a path under it, and the gateway starts none with a bind of a
 * system directory of the host's or of a path inside one (packages/core/src/tools/docker-safety.ts
 * isSensitiveMountSource). So in a checkout there (/root/starlingai) the stack comes up and no sandbox
 * runs. start.sh has the same list.
 */
const SYSTEM_DIR = /^\/(?:etc|root|proc|sys|boot|dev)(?=\/|$)/;

/** The warning for the workspace mount source `source`, or null when it lies in none of those directories. */
export function workspaceMountSourceWarning(source) {
  const dir = SYSTEM_DIR.exec(String(source ?? ""))?.[0];
  if (!dir) return null;
  return `The checkout is in the host's ${dir} (${source}), and the gateway runs no container with a folder from there: every shell command, script, git call and served app fails with "bind mount of a sensitive host path". Move the checkout out of /etc, /root, /proc, /sys, /boot and /dev.`;
}
