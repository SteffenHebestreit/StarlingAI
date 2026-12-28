import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PRODUCT } from "../product/index.js";
// @ts-expect-error — plain .mjs, no types
import * as folderOwnerModule from "../../../../scripts/folder-owner.mjs";

type Chown = (path: string, uid: number, gid: number) => void;
type Entry = { uid: number; gid: number; isSymbolicLink: () => boolean };
const { handToFolderOwner } = folderOwnerModule as {
  handToFolderOwner: (folder: string, fs?: { stat?: () => { uid: number; gid: number }; lstat?: (path: string) => Entry | undefined; chown?: Chown }) => void;
};

/**
 * The one-click launchers run setup as root in a container. On Linux .env was root's then, closed to
 * everybody else, and start.sh ended at the next line, which reads it: nobody but root got past the
 * first setup.
 */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const state = (...parts: string[]) => join(PRODUCT.stateDirName, ...parts);

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sai-owner-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("what setup writes belongs to the owner of the folder (scripts/folder-owner.mjs)", () => {
  /** Whose the entry is, "owner:group"; "link": a link of root's. */
  const entry = (whose: string): Entry => {
    const [uid = 0, gid = 0] = whose === "link" ? [] : whose.split(":").map(Number);
    return { uid, gid, isSymbolicLink: () => whose === "link" };
  };
  /** What is handed over in a folder of `folderOwner` that holds these files. */
  const handedOver = (files: Record<string, string>, folderOwner = "1000:1001", refused = "") => {
    const handed: Record<string, string> = {};
    handToFolderOwner(dir, {
      stat: () => entry(folderOwner),
      lstat: (path) => {
        const whose = files[path.slice(dir.length + 1)];
        return whose === undefined ? undefined : entry(whose);
      },
      chown: (path, uid, gid) => {
        handed[path.slice(dir.length + 1)] = `${uid}:${gid}`;
        if (path.slice(dir.length + 1) === refused) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    });
    return handed;
  };

  it("hands over the files that are there, and goes on when one cannot be", () => {
    const files = { ".env": "0:0", [PRODUCT.stateDirName]: "0:0", [state("credentials.enc")]: "0:0", [state("dashboard-token.txt")]: "0:0" };
    expect(handedOver(files, undefined, ".env")).toEqual({ ".env": "1000:1001", [PRODUCT.stateDirName]: "1000:1001", [state("dashboard-token.txt")]: "1000:1001" });
  });

  // Written for its owner alone: left root's, whoever owns the folder can neither read nor change it.
  it("hands over the object store's key file", () => {
    const keyFile = join("docker", "seaweedfs", "s3-config.local.json");
    expect(handedOver({ [keyFile]: "0:0" })).toEqual({ [keyFile]: "1000:1001" });
  });

  // Setup run once more gave an .env back to root that its owner had just taken over, and one with a
  // group of its own to everybody in the folder's group.
  it("leaves alone what somebody gave to another owner, and a link, and keeps a file's group", () => {
    expect(handedOver({ ".env": "1000:0", [PRODUCT.stateDirName]: "0:0" }, "0:0")).toEqual({});
    expect(handedOver({ ".env": "1000:998", [PRODUCT.configFileName]: "link" }, "1000:2000")).toEqual({});
    expect(handedOver({ ".env": "0:998" }, "1000:2000")).toEqual({ ".env": "1000:998" });
  });

  // A rootless engine shows a colleague's folder as nobody's: .env went to a user nobody is.
  it("hands nothing to an owner the engine does not know", () => {
    expect(handedOver({ ".env": "0:0" }, "65534:0")).toEqual({});
  });

  it("is what the setup wizard ends with", () => {
    // Every secret the wizard would write into the checkout itself is there already (setup-master-key.test.ts).
    writeFileSync(join(dir, ".env"), ["SAI_S3_SECRET_ACCESS_KEY", "SAI_MASTER_KEY"].map((key) => `${key}=${"s".repeat(48)}\n`).join(""));
    const log = join(dir, "handed.jsonl");
    // As root in a container finds it: the folder is somebody's, and what the wizard writes there is root's.
    const asRoot = `import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { statSync, lstatSync } = fs;
      const whose = (entry, uid, gid) => entry && Object.assign(entry, { uid, gid });
      fs.statSync = (path, ...rest) => whose(statSync(path, ...rest), 1000, 1001);
      fs.lstatSync = (path, ...rest) => whose(lstatSync(path, ...rest), 0, 0);
      fs.chownSync = (...call) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + "\\n");
      syncBuiltinESMExports();`;
    const home = join(dir, "home");
    const env: NodeJS.ProcessEnv = { ...process.env, SAI_SETUP_BACKEND: "byo-openai", SAI_SETUP_IAM: "builtin", HOME: home, USERPROFILE: home };
    delete env["SAI_CRED_STORE"];
    execFileSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(asRoot)}`, join(ROOT, "scripts", "setup-wizard.mjs"), "--defaults"],
      { cwd: dir, env, stdio: "pipe" },
    );
    const handed = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown);
    expect(handed).toEqual(
      [".env", join("workspace", "agents", "01-setup.local.jsonc"), PRODUCT.stateDirName, state("dashboard-token.txt")].map((file) => [join(dir, file), 1000, 1001]),
    );
  });

  it("is done by start.sh for the .env of an older setup, before it reads the file", () => {
    const launcher = readFileSync(join(ROOT, "start.sh"), "utf8").replace(/\r\n/g, "\n");
    const heal = launcher.indexOf("if [ ! -r .env ]; then\n  docker run --rm -v \"$PWD:/work\" -w /work node:22-alpine node scripts/folder-owner.mjs\nfi\n");
    expect(heal).toBeGreaterThan(launcher.indexOf("node scripts/setup-wizard.mjs"));
    // With a rootless engine even the container's root cannot read it: this one ended in a stack trace.
    const firstRead = launcher.indexOf("node scripts/internal-tokens.mjs");
    expect(firstRead).toBeGreaterThan(heal);
    expect(launcher.search(/sed -n [^\n]* \.env/)).toBeGreaterThan(firstRead);
    // Still closed: the folder is somebody else's, and they are told what to run.
    expect(launcher.slice(heal, firstRead)).toMatch(/if \[ ! -r \.env \]; then\n\s+warn "[^\n]*sudo chown[^\n]*\n\s+exit 1\nfi/);
  });
});
