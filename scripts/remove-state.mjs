import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";

/**
 * Removes `rel` below `root` with all in it: "absent" when there was nothing, "removed" when it is gone.
 * Throws when it is still there, so that a clean-up never reports what it did not do.
 *
 * rm, not rmSync: on Windows rmSync reads the path in the computer's code page (seen with Node 25.1).
 * In a checkout below a name with an umlaut it removed nothing and raised nothing, and `sai wipe` said
 * that memory and uploads were removed while all of it was still there.
 */
export async function removeState(root, rel, remove = (path) => rm(path, { recursive: true, force: true })) {
  const target = resolve(root, rel);
  const folder = resolve(root);
  // The root of a drive ends in the separator already.
  if (target === folder || !target.startsWith(folder.endsWith(sep) ? folder : folder + sep)) throw new Error("it lies outside the installation");
  if (!existsSync(target)) return "absent";
  await remove(target);
  if (existsSync(target)) throw new Error("it is still there after the removal");
  return "removed";
}

/**
 * Removes each of `targets` below `root` and hands each on: `removed(rel)` once it is gone, `kept(rel, err)`
 * when it is still there. Says how many of them there were, and whether all of those are `gone`.
 */
export async function removeStates(root, targets, { removed, kept }, remove = undefined) {
  let found = 0;
  let gone = true;
  for (const rel of targets) {
    try {
      if (await removeState(root, rel, remove) === "absent") continue;
      removed(rel);
    } catch (err) {
      kept(rel, err);
      gone = false;
    }
    found += 1;
  }
  return { found, gone };
}
