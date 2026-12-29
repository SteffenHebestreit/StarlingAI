/**
 * The bundled SeaweedFS reads its credentials from a file compose binds (docker-compose.yml, service
 * seaweedfs). The setup wizard wrote the key it generates into docker/seaweedfs/s3-config.json, a tracked
 * file, so every checkout it set up carried the key as an uncommitted change. It writes
 * s3-config.local.json now (scripts/seaweedfs-credentials.mjs), which git ignores, and names it in .env for
 * compose. No key is printed here: a failing check says which file, never what it holds.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs, no types
import * as credentialsModule from "../../../../scripts/seaweedfs-credentials.mjs";

interface KeyFileIo {
  existsSync: (path: string) => boolean;
  writeFileSync: (path: string, text: string, options?: { mode?: number }) => void;
  chmodSync: (path: string, mode: number) => void;
}
const { SEAWEEDFS_CONFIG_DIR, SHIPPED_S3_CONFIG, LOCAL_S3_CONFIG, S3_CONFIG_FILE_VARIABLE, seaweedfsS3Config, writeLocalSeaweedfsS3Config } = credentialsModule as {
  SEAWEEDFS_CONFIG_DIR: string;
  SHIPPED_S3_CONFIG: string;
  LOCAL_S3_CONFIG: string;
  S3_CONFIG_FILE_VARIABLE: string;
  seaweedfsS3Config: (accessKey: string, secretKey: string) => string;
  writeLocalSeaweedfsS3Config: (root: string, accessKey: string, secretKey: string, io?: KeyFileIo) => Record<string, string> | null;
};

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (file: string): string => readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");

const SHIPPED = `${SEAWEEDFS_CONFIG_DIR}/${SHIPPED_S3_CONFIG}`;
const LOCAL = `${SEAWEEDFS_CONFIG_DIR}/${LOCAL_S3_CONFIG}`;
const STRONG = "QzXzDcSb3fvg1TZKFWxNfEuG-vjHONcDTodrdk-35IZ0JLDvDl0_7vAuYjc7dA4";
/** Secrets the wizard would otherwise generate, but not the object store's key. */
const PRESET = [`SAI_JWT_SECRET=${STRONG}`, `SAI_MASTER_KEY=${STRONG.slice(1)}M`, `POSTGRES_PASSWORD=${"p".repeat(32)}`];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

function envValue(text: string, key: string): string | undefined {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`));
  return line === undefined ? undefined : line.slice(key.length + 1);
}

/** The keys of every identity of a SeaweedFS credential file, as "access secret" pairs. */
function keysOf(text: string): string[] {
  const config = JSON.parse(text) as { identities?: Array<{ credentials?: Array<{ accessKey?: string; secretKey?: string }> }> };
  return (config.identities ?? []).flatMap((identity) => (identity.credentials ?? []).map((credential) => `${credential.accessKey} ${credential.secretKey}`));
}

/** The wizard run with --defaults in a root of its own: it writes the SeaweedFS file under the root it runs from. */
function runWizard(envFile: string): { dir: string; env: string; output: string; shipped: string } {
  const dir = tempDir("sai-seaweedfs-wizard-");
  mkdirSync(join(dir, "scripts"));
  for (const script of readdirSync(join(root, "scripts")).filter((name) => name.endsWith(".mjs") || name === "vendor")) {
    cpSync(join(root, "scripts", script), join(dir, "scripts", script), { recursive: true });
  }
  mkdirSync(join(dir, SEAWEEDFS_CONFIG_DIR), { recursive: true });
  const shipped = read(SHIPPED);
  writeFileSync(join(dir, SHIPPED), shipped);
  writeFileSync(join(dir, ".env"), envFile);
  const home = join(dir, "home");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_IAM: "builtin", HOME: home, USERPROFILE: home };
  delete childEnv["SAI_CRED_STORE"];
  delete childEnv["SAI_PRODUCT_FILE"];
  const output = execFileSync(process.execPath, [join(dir, "scripts", "setup-wizard.mjs"), "--defaults"], { cwd: dir, env: childEnv, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  return { dir, env: readFileSync(join(dir, ".env"), "utf8"), output, shipped };
}

describe("the setup wizard keeps the object store's generated key out of the tracked file", () => {
  it("writes it into s3-config.local.json, names that file in .env for compose, and leaves s3-config.json as it was", () => {
    const { dir, env, output, shipped } = runWizard(`${PRESET.join("\n")}\n`);
    const access = envValue(env, "SAI_S3_ACCESS_KEY_ID") ?? "";
    const secret = envValue(env, "SAI_S3_SECRET_ACCESS_KEY") ?? "";
    expect(/^[A-Za-z0-9_-]{32}$/.test(secret), "a generated SAI_S3_SECRET_ACCESS_KEY in .env").toBe(true);
    expect(readFileSync(join(dir, SHIPPED), "utf8") === shipped, `${SHIPPED} is unchanged`).toBe(true);
    expect(envValue(env, S3_CONFIG_FILE_VARIABLE)).toBe(LOCAL_S3_CONFIG);
    expect(existsSync(join(dir, LOCAL)), `${LOCAL} written`).toBe(true);
    const local = readFileSync(join(dir, LOCAL), "utf8");
    expect(local === seaweedfsS3Config(access, secret), `${LOCAL} holds the key .env holds`).toBe(true);
    expect(output.includes(secret), "the wizard's output holds the key").toBe(false);
  });

  it("leaves both files alone, and .env without the variable, where .env already holds a key", () => {
    const { dir, env, shipped } = runWizard(`${[...PRESET, `SAI_S3_SECRET_ACCESS_KEY=${"s".repeat(48)}`].join("\n")}\n`);
    expect(readFileSync(join(dir, SHIPPED), "utf8") === shipped, `${SHIPPED} is unchanged`).toBe(true);
    expect(existsSync(join(dir, LOCAL))).toBe(false);
    expect(envValue(env, S3_CONFIG_FILE_VARIABLE)).toBeUndefined();
    expect(envValue(env, "SAI_S3_SECRET_ACCESS_KEY") === "s".repeat(48)).toBe(true);
  });

  it("writes beside the tracked file only, and nothing where the checkout has no SeaweedFS directory", () => {
    const dir = tempDir("sai-seaweedfs-module-");
    expect(writeLocalSeaweedfsS3Config(dir, "a", "b")).toBeNull();
    expect(existsSync(join(dir, SEAWEEDFS_CONFIG_DIR))).toBe(false);
    mkdirSync(join(dir, SEAWEEDFS_CONFIG_DIR), { recursive: true });
    writeFileSync(join(dir, SHIPPED), "shipped\n");
    expect(writeLocalSeaweedfsS3Config(dir, "a", "b")).toEqual({ [S3_CONFIG_FILE_VARIABLE]: LOCAL_S3_CONFIG });
    expect(readFileSync(join(dir, SHIPPED), "utf8")).toBe("shipped\n");
    expect(keysOf(readFileSync(join(dir, LOCAL), "utf8"))).toEqual(["a b"]);
  });

  it("writes the key file for its owner alone, as .env, and narrows one an earlier run left wider", () => {
    const calls: string[] = [];
    const name = (path: string): string => path.replace(/\\/g, "/").split("/").pop() ?? "";
    const io: KeyFileIo = {
      existsSync: (path) => path.replace(/\\/g, "/").endsWith(SHIPPED),
      writeFileSync: (path, _text, options) => { calls.push(`write ${name(path)} ${options?.mode?.toString(8) ?? "(no mode)"}`); },
      chmodSync: (path, mode) => { calls.push(`chmod ${name(path)} ${mode.toString(8)}`); },
    };
    expect(writeLocalSeaweedfsS3Config("/checkout", "a", "b", io)).toEqual({ [S3_CONFIG_FILE_VARIABLE]: LOCAL_S3_CONFIG });
    expect(calls).toEqual([`write ${LOCAL_S3_CONFIG} 600`, `chmod ${LOCAL_S3_CONFIG} 600`]);
  });

  it.skipIf(process.platform === "win32")("on a POSIX file system the file ends up readable and writable by its owner alone", () => {
    const dir = tempDir("sai-seaweedfs-mode-");
    mkdirSync(join(dir, SEAWEEDFS_CONFIG_DIR), { recursive: true });
    writeFileSync(join(dir, SHIPPED), "shipped\n");
    writeFileSync(join(dir, LOCAL), "older\n");
    chmodSync(join(dir, LOCAL), 0o644);
    writeLocalSeaweedfsS3Config(dir, "a", "b");
    expect(statSync(join(dir, LOCAL)).mode & 0o777).toBe(0o600);
  });
});

describe("compose and git agree with it about the file", () => {
  it("compose binds the file .env names, the tracked dev default without one, read-only", () => {
    const service = read("docker-compose.yml").split(/\n(?=  [a-z][\w-]*:\n)/).find((block) => block.startsWith("  seaweedfs:"));
    expect(service, "the seaweedfs service").toBeDefined();
    const mounts = service!.split("\n").map((line) => line.trim()).filter((line) => line.includes(":/etc/seaweedfs/"));
    expect(mounts).toEqual([`- ./${SEAWEEDFS_CONFIG_DIR}/\${${S3_CONFIG_FILE_VARIABLE}:-${SHIPPED_S3_CONFIG}}:/etc/seaweedfs/s3-config.json:ro`]);
  });

  // SeaweedFS from 4.x on reads it as a user of its own: "permission denied" and a restart loop where
  // root ran setup, seen with the pinned image.
  it("compose has the file copied for the user SeaweedFS runs as, and passes the copy", () => {
    const service = read("docker-compose.yml").replaceAll("\r\n", "\n").split(/\n(?=  [a-z][\w-]*:\n)/).find((block) => block.startsWith("  seaweedfs:"))!;
    const [, copy] = /install -o seaweed -g seaweed -m 600 \/etc\/seaweedfs\/s3-config\.json (\S+) && exec \/entrypoint\.sh "\$\$@"/.exec(service) ?? [];
    expect(copy).toBe("/tmp/s3-config.json");
    expect(service).toContain(`"-s3.config=${copy}"`);
  });

  it("the committed file holds the dev default the base file's SAI_S3_* defaults name, and no other key", () => {
    // From git's index, not from disk: a checkout an older setup wrote its key into is not wrong until it is staged.
    const committed = execFileSync("git", ["show", `:${SHIPPED}`], { cwd: root, encoding: "utf8" });
    const compose = read("docker-compose.yml");
    const fallback = (name: string): string | undefined => new RegExp(`\\$\\{${name}:-([^}]*)\\}`).exec(compose)?.[1];
    expect(keysOf(committed).every((pair) => pair === `${fallback("SAI_S3_ACCESS_KEY_ID")} ${fallback("SAI_S3_SECRET_ACCESS_KEY")}`), `${SHIPPED} holds a key other than the dev default`).toBe(true);
    expect(keysOf(committed)).toHaveLength(1);
  });

  it("git ignores the key's file, in a fresh clone too, and tracks the dev default beside it", () => {
    // Git without the user's or the system's configuration, so no excludesFile of theirs decides.
    const clone = tempDir("sai-seaweedfs-clone-");
    const gitConfig = join(tempDir("sai-seaweedfs-git-"), "gitconfig");
    writeFileSync(gitConfig, "");
    const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitConfig };
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete gitEnv[name];
    execFileSync("git", ["init", "-q"], { cwd: clone, env: gitEnv });
    writeFileSync(join(clone, ".gitignore"), read(".gitignore"));
    const ignored = (path: string): boolean => spawnSync("git", ["check-ignore", "-q", "--no-index", "--", path], { cwd: clone, env: gitEnv }).status === 0;
    expect(ignored(LOCAL)).toBe(true);
    expect(ignored(SHIPPED)).toBe(false);
  });
});
