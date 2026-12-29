/**
 * What `sai start` says about the workspace mount source (SAI_WORKSPACE_MOUNT_SOURCE), the checkout.
 *
 * Every container the gateway runs binds a path under it, and the gateway starts none with a bind of a
 * system directory of the host's or of a path inside one (packages/core/src/tools/docker-safety.ts
 * isSensitiveMountSource). So in a checkout there (/root/starlingai) the stack comes up and no sandbox
 * runs. start.sh has the same list. The same goes for a Windows network path, \\wsl.localhost\Ubuntu\...
 * among them, which the docker-socket-proxy takes from nobody (docker/docker-socket-proxy/bind-policy.mjs
 * isAllowedBindSource); start.ps1 says so too.
 *
 * Inside WSL with Docker Desktop, one folder has two names. Docker Desktop's CLI there takes the Linux path,
 * /mnt/c/StarlingAI. The gateway asks the engine directly, and the engine does not run in that Linux: it has the
 * drive under /run/desktop/mnt/host/c, and a folder of the Linux itself (/home/u/StarlingAI) not at all. The CLI
 * in turn takes the engine's name for a Linux path, and mounts a new, empty folder. start.sh does the same as
 * the functions here.
 */
const SYSTEM_DIR = /^\/(?:etc|root|proc|sys|boot|dev)(?=\/|$)/;
const NETWORK_PATH = /^\\\\/;

/** The checkout as the engine names it (SAI_WORKSPACE_MOUNT_SOURCE). `desktopFromWsl`: Docker Desktop, inside WSL. */
export function workspaceMountSource(folder, desktopFromWsl) {
  const drive = desktopFromWsl ? /^\/mnt\/([a-z])\/(.+)$/.exec(folder) : null;
  return drive ? `/run/desktop/mnt/host/${drive[1]}/${drive[2]}` : folder;
}

/** The warning for a checkout that Docker Desktop's engine cannot see, or null. */
export function wslFolderWarning(folder, desktopFromWsl) {
  if (!desktopFromWsl || workspaceMountSource(folder, true) !== folder) return null;
  return `The checkout is in the file system of WSL (${folder}), and Docker Desktop's engine cannot see it there: every shell command, script, git call and served app fails. Move it to a Windows drive (/mnt/c/...), or install a Docker Engine in WSL and use that.`;
}

/** The warning for the workspace mount source `source`, or null when the gateway can run containers with it. */
export function workspaceMountSourceWarning(source) {
  if (NETWORK_PATH.test(String(source ?? ""))) {
    return `The checkout is on a network path (${source}), and the docker-socket-proxy lets no container have a folder from there: every shell command, script, git call and served app fails. Move it to a local drive such as C:. To keep it inside WSL, start it there, with a Docker Engine that is installed there too.`;
  }
  const dir = SYSTEM_DIR.exec(String(source ?? ""))?.[0];
  if (!dir) return null;
  return `The checkout is in the host's ${dir} (${source}), and the gateway runs no container with a folder from there: every shell command, script, git call and served app fails with "bind mount of a sensitive host path". Move the checkout out of /etc, /root, /proc, /sys, /boot and /dev.`;
}
