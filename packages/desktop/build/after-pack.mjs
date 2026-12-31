// @ts-check
/**
 * electron-builder calls this once the app is put together. The .deb holds programs that are started as root
 * (helpers/updates), so nobody but root may change anything in it, whatever rights the files had where it was built: in a
 * folder shared from Windows, for example, everybody may do everything.
 */
import { chmod, lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

/** @param {{ electronPlatformName: string, appOutDir: string }} packed */
export default async function afterPack({ electronPlatformName, appOutDir }) {
  if (electronPlatformName !== "linux") return;
  const updates = join(appOutDir, "resources", "updates");
  for (const entry of ["", ...(await readdir(appOutDir, { recursive: true }))]) {
    const path = join(appOutDir, entry);
    const found = await lstat(path);
    if (found.isSymbolicLink()) continue;
    const program = dirname(path) === updates && !/\.\w+$/.test(path);
    const right = (found.mode & 0o755) | (program ? 0o755 : 0);
    await chmod(path, right);
    if (((await lstat(path)).mode & 0o777) !== right) throw new Error(`Everybody could change ${path} here. Build the installer in a folder on a disk of Linux.`);
  }
}
