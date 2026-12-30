// @ts-check
/**
 * On Linux the app can be one file, an AppImage: it is mounted somewhere else at every start, and puts its own
 * folders in front of some lists in the environment. Whatever is started from here gets all of that as well.
 */
import { realpathSync } from "node:fs";
import { sep } from "node:path";

/** Lists of folders an AppImage puts its own in front of: whoever has them runs with this app's libraries. */
const FOLDERS = new Set(["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"]);

/**
 * What starts this app. The AppImage named in the environment can be another program's, which this one was started
 * from: an editor, for example, with a terminal in it.
 * @param {{ env?: NodeJS.ProcessEnv, program?: string }} [about]
 */
export function ownFile({ env = process.env, program = process.execPath } = {}) {
  const { APPIMAGE: file, APPDIR: mount } = env;
  try {
    return file && mount && realpathSync(program).startsWith(`${realpathSync(mount)}${sep}`) ? file : program;
  } catch {
    return program;
  }
}

/** The environment as it would be without an AppImage's folders. After its end, others could put something there. @param {NodeJS.ProcessEnv} env @returns {NodeJS.ProcessEnv} */
export function withoutMount(env) {
  const mount = env["APPDIR"];
  if (!mount) return env;
  return Object.fromEntries(Object.entries(env).flatMap(([name, value]) => {
    if (!value || !FOLDERS.has(name)) return [[name, value]];
    const others = value.split(":").filter((folder) => folder && folder !== mount && !folder.startsWith(`${mount}/`));
    return others.length > 0 ? [[name, others.join(":")]] : [];
  }));
}
