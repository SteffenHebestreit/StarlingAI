// @ts-check
/**
 * Wayland, the usual desktop of Ubuntu: no program sees the screen, operates another one, takes a key for
 * itself, or says where its own window stands. The figure on the desktop needs the last; it can have it as a
 * program for X11, which such a desktop runs as well. The browser part reads that before any code of the app
 * runs, so the app starts once more with it.
 */

/** @typedef {{ platform?: string, env?: NodeJS.ProcessEnv }} Where */

/** @param {Where} [where] */
export const onWayland = ({ platform = process.platform, env = process.env } = {}) => platform === "linux" && env["XDG_SESSION_TYPE"] === "wayland";

/**
 * So long nobody has used this computer, in seconds. Behind a lock screen nobody sees anything, however lately they
 * locked it. Null: nobody can say. Through X11, a Wayland desktop counts only what is typed into programs of the old kind.
 * @param {Pick<Electron.PowerMonitor, "getSystemIdleState" | "getSystemIdleTime">} monitor @param {Where} [where] @returns {number | null}
 */
export function unusedFor(monitor, where) {
  if (onWayland(where)) return null;
  return monitor.getSystemIdleState(1) === "locked" ? Infinity : monitor.getSystemIdleTime();
}

const PLATFORM = "--ozone-platform=";
export const X11_ARGUMENT = `${PLATFORM}x11`;

/**
 * @param {readonly string[]} given what the app was started with: asked for the switch itself, the browser part names what it chose
 * @param {Where} [where] @returns {"possible" | "startAgain" | "impossible"}
 */
export function figureHere(given, { platform = process.platform, env = process.env } = {}) {
  if (!onWayland({ platform, env }) || given.includes(X11_ARGUMENT)) return "possible";
  return env["DISPLAY"] && !given.some((argument) => argument.startsWith(PLATFORM)) ? "startAgain" : "impossible";
}
