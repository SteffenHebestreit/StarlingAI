/**
 * The configuration of a one-click installation, on every start of its launcher (start.sh, start.ps1):
 * starlingai.json is built from config/ + workspace/, as `sai start` builds it, so a new version of the
 * configuration arrives with `git pull`.
 *
 * Up to v0.54.1 setup copied starlingai.example.json once and nothing touched the copy again. That file
 * had fallen far behind the configuration it was meant to show, and QUICKSTART.md told people to edit
 * their copy: one with changes of their own is kept, and they are told how to move them.
 *
 *   node scripts/launcher-config.mjs
 *
 * Node built-ins and the copy of json5 only: this runs in a bare node:26-alpine container.
 */
import { existsSync, readFileSync } from "node:fs";
import { isUnedited, mergeShards, ShardSyntaxError, writeBuild } from "./config-build.mjs";
import { LinkedConfigEntryError } from "./config-shards.mjs";
import { readEnvFile } from "./env-file.mjs";
import { handToFolderOwner } from "./folder-owner.mjs";
import { PRODUCT } from "./product.mjs";
import { needsSetupShard, writeSetupShard } from "./setup-models.mjs";

const FILE = PRODUCT.configFileName;
const folder = process.cwd();

async function main() {
  const env = readEnvFile();
  // Written by setup itself since there is such a shard: an installation from before gets it here. An
  // .env without this line was not written by setup, and its models are its owner's business.
  if (env.SAI_MODEL_BACKEND && needsSetupShard(folder)) {
    for (const { ok, warn } of await writeSetupShard({ repo: folder, folder, env })) console.log(ok ? `OK  ${ok}` : `!!  ${warn}`);
  }
  const merged = mergeShards(folder);
  if (merged === null) throw new Error("there is no config/ folder here. Get the whole of the download again, or run `git checkout config workspace`.");
  const current = existsSync(FILE) ? readFileSync(FILE, "utf8") : undefined;
  if (current !== undefined && !isUnedited(folder, current)) {
    console.log(`!!  ${FILE} has changes made by hand, so it stays as it is and gets nothing of what is new in this version.`);
    console.log("    To bring it up to date: put your changes into a file of your own, workspace/zz-own.local.jsonc,");
    console.log(`    in the same form as in ${FILE} but with only what you changed. Then delete ${FILE} and start again.`);
    return;
  }
  writeBuild(folder, merged);
}

main().catch((err) => {
  // A mistake in a file somebody edits by hand: what and where, without a stack.
  const expected = err instanceof ShardSyntaxError || err instanceof LinkedConfigEntryError;
  console.error(`!!  The configuration could not be built: ${expected ? err.message : err?.stack ?? err}`);
  process.exitCode = 1;
}).finally(() => handToFolderOwner());
