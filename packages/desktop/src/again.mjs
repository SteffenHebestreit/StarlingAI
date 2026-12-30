// @ts-check
/**
 * The app starts once more: the browser part reads some settings only at its start.
 *
 * On Linux not with what Electron has for that. It starts the next one with "no new privileges", and that holds for
 * everything the next one starts as well: no AppImage can mount itself then, no snap opens, and sudo refuses.
 */
import { spawn } from "node:child_process";
import { ownFile, withoutMount } from "./appimage.mjs";

/**
 * For bash; $0 is the process that ends. What that one has open is let go of first: with it an AppImage would stay
 * mounted, and the browser part's other processes would go on, for as long as the next one runs. One that has ended
 * and of whose end nobody took note (Z) counts as gone. After ten seconds the next one starts in any case.
 */
const WHEN_IT_IS_GONE = `
for each in /proc/$$/fd/*; do each=\${each##*/}; [ "$each" -gt 2 ] && eval "exec $each>&-"; done
n=0
while [ $n -lt 100 ] && kill -0 "$0" 2>/dev/null && ! grep -q '^State:.Z' "/proc/$0/status" 2>/dev/null; do sleep 0.1; n=$((n + 1)); done
exec "$@"`;

/**
 * The last thing before the end: the next one waits for that, but not for long.
 * @param {Pick<Electron.App, "relaunch">} app @param {string[]} args
 * @param {{ start?: typeof spawn, platform?: string, env?: NodeJS.ProcessEnv, program?: string, pid?: number }} [options]
 */
export function startAgain(app, args, { start = spawn, platform = process.platform, env = process.env, program = process.execPath, pid = process.pid } = {}) {
  if (platform !== "linux") app.relaunch({ args });
  else start("bash", ["-c", WHEN_IT_IS_GONE, String(pid), ownFile({ env, program }), ...args], { env: withoutMount(env), detached: true, stdio: "ignore" }).unref();
}
