/**
 * Whose the files are that setup writes.
 *
 * The one-click launchers run setup as root in a container. With the usual Docker Engine on Linux a
 * file it writes is root's on the host too, and .env is readable by its owner alone: start.sh and
 * docker compose read it as the person who started them, so the first start of anybody but root ended
 * right after the setup. Setup hands what it wrote to the owner of the folder it ran in.
 *
 * Elsewhere nothing changes: with a rootless Docker the folder's owner is root in the container, and
 * Docker Desktop keeps the person as the owner whatever is written here. Nor does a file change that
 * somebody gave to another owner, and one that was given to a group stays that group's.
 *
 * start.sh runs it as a program on a deployment whose .env it cannot read:
 *   node scripts/folder-owner.mjs
 *
 * Node built-ins and the copy of json5 only: scripts/setup-wizard.mjs and scripts/launcher-config.mjs
 * import this inside a bare node:22-alpine container.
 */
import { chownSync, lstatSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DIGEST_FILE } from "./config-build.mjs";
import { REPLACED_KEYS_FILE } from "./master-key.mjs";
import { PRODUCT } from "./product.mjs";
import { LOCAL_S3_CONFIG, SEAWEEDFS_CONFIG_DIR } from "./seaweedfs-credentials.mjs";
import { SETUP_SHARD } from "./setup-models.mjs";

/** What setup and the launcher's build of the configuration write, as paths in the folder they run in. */
export const SETUP_FILES = [
  ".env",
  PRODUCT.configFileName,
  SETUP_SHARD,
  join(SEAWEEDFS_CONFIG_DIR, LOCAL_S3_CONFIG),
  PRODUCT.stateDirName,
  DIGEST_FILE,
  join(PRODUCT.stateDirName, "dashboard-token.txt"),
  join(PRODUCT.stateDirName, REPLACED_KEYS_FILE),
];

const ROOT = 0;
/** Nobody: how a rootless engine shows an owner it does not know. */
const UNKNOWN_OWNER = 65534;

/** Gives what is root's of what setup wrote in `folder` to the owner of `folder`. */
export function handToFolderOwner(folder = process.cwd(), { stat = statSync, lstat = lstatSync, chown = chownSync } = {}) {
  const { uid, gid } = stat(folder);
  if (uid === ROOT || uid === UNKNOWN_OWNER) return;
  for (const file of SETUP_FILES) {
    const path = join(folder, file);
    const now = lstat(path, { throwIfNoEntry: false });
    if (!now || now.isSymbolicLink() || now.uid !== ROOT) continue;
    try {
      chown(path, uid, now.gid === ROOT ? gid : now.gid);
    } catch {
      // Not root, or a file system that knows no owners: it stays whose it is.
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) handToFolderOwner();
