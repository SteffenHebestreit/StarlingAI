/**
 * The credentials the bundled SeaweedFS accepts (docker-compose.yml, service seaweedfs, which binds
 * one file of docker/seaweedfs/ as its -s3.config).
 *
 * The tracked docker/seaweedfs/s3-config.json holds the dev default the base file's SAI_S3_* defaults
 * name, for a stack started without setup. The setup wizard (scripts/setup-wizard.mjs) generates the
 * object store's key into .env and wrote it into that tracked file as well: every checkout it set up
 * carried the key as an uncommitted change, one `git commit -a` away from the repository. It writes
 * s3-config.local.json beside it now, which git ignores (.gitignore) and no image build takes
 * (.dockerignore), and names that file in .env as SAI_SEAWEEDFS_S3_CONFIG_FILE, the file compose binds.
 *
 * Node built-ins only: scripts/setup-wizard.mjs imports this inside a bare node:26-alpine container.
 */
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** SeaweedFS's credential files, relative to the repository root. */
export const SEAWEEDFS_CONFIG_DIR = "docker/seaweedfs";
/** The tracked file with the dev default; compose binds it unless .env names another. */
export const SHIPPED_S3_CONFIG = "s3-config.json";
/** The file the generated key goes into: ignored by git, in no build context. */
export const LOCAL_S3_CONFIG = "s3-config.local.json";
/** The .env variable naming the file of SEAWEEDFS_CONFIG_DIR that compose binds. */
export const S3_CONFIG_FILE_VARIABLE = "SAI_SEAWEEDFS_S3_CONFIG_FILE";
/** Readable for its owner alone, as .env. The container's start copies it for the user SeaweedFS runs as
 *  (docker-compose.yml, service seaweedfs). */
const KEY_FILE_MODE = 0o600;

/** SeaweedFS's -s3.config for one identity with these keys. */
export function seaweedfsS3Config(accessKey, secretKey) {
  const config = { identities: [{ name: "starlingai", credentials: [{ accessKey, secretKey }], actions: ["Admin", "Read", "Write", "List", "Tagging"] }] };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Writes the keys into LOCAL_S3_CONFIG beside the tracked file under `root`, never into that file, and
 * returns the .env entry that makes compose bind it. Null, and nothing written, where `root` has no
 * SeaweedFS directory with the tracked file.
 *
 * @param {string} root the repository root
 * @param {string} accessKey
 * @param {string} secretKey
 * @param {{ existsSync: typeof existsSync, writeFileSync: typeof writeFileSync, chmodSync: typeof chmodSync }} [io]
 * @returns {Record<string, string> | null}
 */
export function writeLocalSeaweedfsS3Config(root, accessKey, secretKey, io = { existsSync, writeFileSync, chmodSync }) {
  if (!io.existsSync(join(root, SEAWEEDFS_CONFIG_DIR, SHIPPED_S3_CONFIG))) return null;
  const file = join(root, SEAWEEDFS_CONFIG_DIR, LOCAL_S3_CONFIG);
  io.writeFileSync(file, seaweedfsS3Config(accessKey, secretKey), { mode: KEY_FILE_MODE });
  // The mode above counts for a new file only; one an earlier run left wider is narrowed here.
  io.chmodSync(file, KEY_FILE_MODE);
  return { [S3_CONFIG_FILE_VARIABLE]: LOCAL_S3_CONFIG };
}
