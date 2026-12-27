/**
 * The build of the configuration file the gateway reads (starlingai.json) from config/ + workspace/.
 *
 * `sai config build` and `sai start` run it through config-layout.mjs, the one-click launchers
 * through launcher-config.mjs, inside a bare node:22-alpine container: Node built-ins and the copy of
 * json5 in vendor/ only.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { collectShardPaths, deepMerge } from "./config-shards.mjs";
import { NON_CONFIG_BASE_ZONES, NON_CONFIG_WORKSPACE_ZONES } from "./config-zones.mjs";
import { PRODUCT } from "./product.mjs";
import JSON5 from "./vendor/json5.mjs";

/** The digest of the file as the build last wrote it, in the state directory. */
export const DIGEST_FILE = join(PRODUCT.stateDirName, "config-build.sha256");

const isDir = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const digestOf = (text) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");

/** A shard that is no JSON5: the parser says line and column, this says in which file. */
export class ShardSyntaxError extends Error {
  constructor(path, cause) {
    super(`${path}: ${cause.message}`, { cause });
    this.name = "ShardSyntaxError";
  }
}

function readShard(root, path) {
  try {
    return JSON5.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) throw new ShardSyntaxError(relative(root, path), err);
    throw err;
  }
}

/** Every shard of the layout under `root` merged, but the one at `except`; null where there is no layout. */
export function mergeShards(root, { except } = {}) {
  const config = join(root, "config");
  const workspace = join(root, "workspace");
  const legacy = join(root, "starling_config");
  const trees = [];
  if (isDir(config)) {
    trees.push([config, NON_CONFIG_BASE_ZONES]);
    if (isDir(workspace)) trees.push([workspace, NON_CONFIG_WORKSPACE_ZONES]);
  } else if (isDir(legacy)) {
    console.warn("[config-layout] WARNING: Using legacy starling_config/ — migrate to config/ + workspace/ layout");
    trees.push([legacy, [...NON_CONFIG_BASE_ZONES, ...NON_CONFIG_WORKSPACE_ZONES]]);
  } else {
    return null;
  }
  return trees
    .flatMap(([dir, excludeZones]) => collectShardPaths(dir, { excludeZones, include: (path) => path !== except }))
    .reduce((merged, path) => deepMerge(merged, readShard(root, path)), {});
}

/** Writes the merged configuration to the config file of `root` and says where. */
export function writeBuild(root, merged) {
  const target = join(root, PRODUCT.configFileName);
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
  // Only where setup has made the state directory: a build in a bare checkout leaves none behind.
  if (existsSync(join(root, PRODUCT.stateDirName))) writeFileSync(join(root, DIGEST_FILE), `${digestOf(text)}\n`);
  console.log(`[config-layout] Built ${PRODUCT.configFileName}`);
}

/**
 * Whether the config file's `text` is as a build left it, or as setup copied it from
 * starlingai.example.json up to v0.54.1: nobody has written into it, so a build may replace it.
 */
export function isUnedited(root, text) {
  const digest = digestOf(text);
  const recorded = join(root, DIGEST_FILE);
  return SHIPPED_EXAMPLES.has(digest) || (existsSync(recorded) && readFileSync(recorded, "utf8").trim() === digest);
}

/** Every starlingai.example.json published since there is a setup that copies it (May to December 2026). */
const SHIPPED_EXAMPLES = new Set([
  "7f3817ad8824cc16e7c610870ffe49b16e17f61f2f1b7769bde026cc360c18db",
  "6aabc98c85f250fa200ed4f75c8a8c1d7f0466ac128ebe7e147f4585ff8be3bd",
  "f29c90dd26d6e1014ff09ee4d8de5d80a6acc6bcecfa3b38932fa514ba602483",
  "d7ef9252a5a1aaf1cf1c529b1a3a3d488b48eb387c6a791f83e4a01afe3af8b7",
  "9b677b4be400c82b1dc8c37c5c829fdfed96f80fd79931e9951d18759faf2ef8",
  "863a31686a3a043428a10704593f47efe5d38dc6623613827d53bc15e17d9cde",
  "7e1169c2743a3828dbadc47eafa01beabe782ed7a9c67b216183d9cff4759520",
  "6035fbb88822778d70e983fe241b97f26911765235889d3007bd1ae299b8f15a",
  "403a2961b7814153129a5a094e04c2474320d43661c9ef3723d79148ffb2e21e",
]);
