// @ts-check
/** Starting with the person's sign-in, in the background: otherwise the computer is gone after a restart. */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const IN_BACKGROUND = "--hidden";

/** A path as the Exec line of a .desktop file wants it: quoted, with % doubled. @param {string} path */
export const execPath = (path) => `"${path.replace(/[\\"$`]/g, "\\$&").replaceAll("%", "%%")}"`;

/**
 * @param {Pick<Electron.App, "isPackaged" | "getLoginItemSettings" | "setLoginItemSettings">} app
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, program?: string }} [options]
 * @returns {{ on: () => boolean, set: (on: boolean) => void } | undefined} undefined where it cannot be set
 */
export function autostart(app, { platform = process.platform, env = process.env, program = process.execPath } = {}) {
  if (!app.isPackaged) return undefined;
  if (platform === "win32") {
    return {
      on: () => app.getLoginItemSettings({ args: [IN_BACKGROUND] }).openAtLogin,
      set: (on) => app.setLoginItemSettings({ openAtLogin: on, args: [IN_BACKGROUND] }),
    };
  }
  if (platform !== "linux") return undefined;
  const file = join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "autostart", "starlingai-desktop.desktop");
  return {
    on: () => existsSync(file),
    set: (on) => {
      if (!on) {
        rmSync(file, { force: true });
        return;
      }
      mkdirSync(dirname(file), { recursive: true });
      // An AppImage is mounted somewhere else at every start: its own file is what starts it.
      writeFileSync(file, `[Desktop Entry]\nType=Application\nName=StarlingAI\nExec=${execPath(env["APPIMAGE"] || program)} ${IN_BACKGROUND}\nX-GNOME-Autostart-enabled=true\n`);
    },
  };
}
