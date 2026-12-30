// @ts-check
/** Starting with the person's sign-in, in the background: otherwise the computer is gone after a restart. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ownFile } from "./appimage.mjs";

export const IN_BACKGROUND = "--hidden";

/** A path as the Exec line of a .desktop file wants it: quoted, with % doubled. @param {string} path */
export const execPath = (path) => `"${path.replace(/[\\"$`]/g, "\\$&").replaceAll("%", "%%")}"`;
/** The path in such a line. @param {string} line */
const pathIn = (line) => /^Exec="((?:[^"\\]|\\.)*)"/.exec(line)?.[1].replace(/\\(.)/g, "$1").replaceAll("%%", "%");

/** Written there by the desktop's own settings, which leave the file where it is: GNOME's, and KDE's. */
const SWITCHED_OFF = /^(X-GNOME-Autostart-enabled *= *false|Hidden *= *true)$/;

/**
 * @param {Pick<Electron.App, "isPackaged" | "getLoginItemSettings" | "setLoginItemSettings">} app
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, program?: string }} [options]
 * @returns {{ on: () => boolean, set: (on: boolean) => void, renew: () => void } | undefined} undefined where it cannot be set.
 *   on: whether the app really starts. renew: at every start of the app, whoever started it
 */
export function autostart(app, { platform = process.platform, env = process.env, program = process.execPath } = {}) {
  if (!app.isPackaged) return undefined;
  if (platform === "win32") {
    return {
      // Its entry alone says nothing: the person can switch it off in the system's settings as well.
      on: () => app.getLoginItemSettings({ args: [IN_BACKGROUND] }).executableWillLaunchAtLogin,
      set: (on) => app.setLoginItemSettings({ openAtLogin: on, args: [IN_BACKGROUND] }),
      renew: () => undefined,
    };
  }
  if (platform !== "linux") return undefined;
  const file = join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "autostart", "starlingai-desktop.desktop");
  const own = ownFile({ env, program });
  const exec = `Exec=${execPath(own)} ${IN_BACKGROUND}`;
  /** What the desktop goes by; nothing where it is switched off. @returns {string[]} */
  const lines = () => {
    try {
      const all = readFileSync(file, "utf8").split("\n").map((line) => line.trim());
      return all.some((line) => SWITCHED_OFF.test(line)) ? [] : all;
    } catch {
      return [];
    }
  };
  /** The program that starts. */
  const named = () => lines().map(pathIn).find(Boolean);
  /** @param {boolean} on */
  const set = (on) => {
    if (!on) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `[Desktop Entry]\nType=Application\nName=StarlingAI\n${exec}\nX-GNOME-Autostart-enabled=true\n`);
  };
  return {
    on: () => {
      if (lines().includes(exec)) return true;
      // A newer version has put itself there, while this one still runs and its file is gone.
      const other = named();
      return other !== undefined && !existsSync(own) && existsSync(other);
    },
    set,
    // An AppImage has its version in its name. Where the person has put a newer one in its place, nothing would start any more.
    renew: () => {
      const there = named();
      if (!there || existsSync(there)) return;
      try {
        set(true);
      } catch (error) {
        console.error("The start with the computer could not be renewed:", error);
      }
    },
  };
}
