// @ts-check
/** Starts the app itself, src/main.mjs, with a stand-in for Electron (electron.mjs), and lets a test be the person, the system and the gateway. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock } from "node:test";

export const GATEWAY = "https://starling.example.org";

/**
 * @typedef {any} Window electron.mjs has it
 * @typedef {object} World
 * @property {string} folder where the app keeps what it remembers
 * @property {boolean} packaged
 * @property {boolean} first no other one runs already
 * @property {Promise<void>} ready
 * @property {string} [broken] why it cannot start
 * @property {(url: string) => { status?: number, code?: number, name?: string } | undefined} network
 * @property {(question: { message: string }, over: string) => boolean | Promise<boolean>} answers the person, to a question of the app's own on top of that window
 * @property {{ signedIn: boolean, unread?: number }} figure what the figure's page says once it is there
 * @property {(contents: any, url: string) => void} page
 * @property {(program: string, args: string[], given: string) => string | Promise<string>} program what one prints, given that input. It throws where one fails, with its exit code as `code`
 * @property {Record<string, string>} files of the system, as src/updates finds them
 * @property {string[]} did what happened, in this order
 * @property {Window[]} windows
 * @property {Window} [focused]
 * @property {{ title: string, body: string, notice: WeakRef<import("node:events").EventEmitter> }[]} notices
 * @property {{ program: string, args: string[], options: any, child: any }[]} started
 * @property {Map<string, (...about: any[]) => any>} handlers
 * @property {Map<string, () => void>} keys
 * @property {any} [app]
 * @property {any} [tray]
 * @property {any} [menu]
 * @property {any} [monitor]
 * @property {number} [ended]
 */

/** @type {Map<string, World>} */
const worlds = new Map();
Object.assign(globalThis, { worlds });

const STANDIN = new URL("./electron.mjs", import.meta.url).href;
const SOURCE = new URL("../src/", import.meta.url).href;
// Every start has modules of its own: "?life=2" goes from main.mjs to all it imports.
registerHooks({
  resolve(specifier, context, next) {
    const life = context.parentURL?.startsWith(SOURCE) ? new URL(context.parentURL).search : "";
    const ofTheSystem = ["electron", "node:child_process"].includes(specifier) || (specifier === "node:fs" && context.parentURL?.includes("/src/updates/"));
    if (life && ofTheSystem) return { url: STANDIN + life, format: "module", shortCircuit: true };
    const found = next(specifier, context);
    return life && found.url.startsWith(SOURCE) ? { ...found, url: found.url + life } : found;
  },
});

const home = mkdtempSync(join(tmpdir(), "sai-desktop-life-"));
after(() => rmSync(home, { recursive: true, force: true }));
const { argv, env: environment, platform: system } = process;

/** Everything that is under way, but what waits for a clock: that is the test's (tick). */
export async function settled() {
  for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** @param {number} ms */
export async function tick(ms) {
  mock.timers.tick(ms);
  await settled();
}

/**
 * @param {Partial<World> & { settings?: object | string, args?: string[], platform?: NodeJS.Platform, env?: Record<string, string> }} [about]
 *   settings: what the app remembers from before
 */
export async function start({ settings = { gateway: GATEWAY }, args = [], platform = "win32", env = {}, ...more } = {}) {
  const life = String(worlds.size + 1);
  const folder = mkdtempSync(join(home, "data-"));
  writeFileSync(join(folder, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  /** @type {World} */
  const world = {
    folder, packaged: true, first: true, ready: Promise.resolve(), network: () => ({ status: 200 }), answers: () => false, figure: { signedIn: true }, program: () => "", files: {},
    did: [], windows: [], notices: [], started: [], handlers: new Map(), keys: new Map(),
    page: (contents, url) => { if (contents.window.kind === "figure" && url.endsWith("/companion")) void says(contents, "companion", "tell", world.figure); },
    ...more,
  };
  worlds.set(life, world);
  /** As the preload scripts send it. @param {any} contents @param {string} channel @param {unknown[]} what */
  const says = async (contents, channel, ...what) => world.handlers.get(channel)?.({ sender: contents, senderFrame: contents.mainFrame }, ...what);
  process.argv = [process.execPath, "app", ...args];
  process.env = { ...environment, XDG_SESSION_TYPE: "x11", SAI_DESKTOP_DATA: folder, ...env };
  Object.defineProperty(process, "platform", { value: platform });
  Object.assign(process, { resourcesPath: folder });
  await import(`${SOURCE}main.mjs?life=${life}`);
  await settled();

  /** @param {string} kind @returns {Window} */
  const window = (kind) => world.windows.find((each) => each.kind === kind);
  return Object.assign(world, {
    window, says,
    /** What somebody does in the settings. @param {string} action @param {unknown} [value] */
    own: async (action, value) => {
      const outcome = await says(window("settings").webContents, "own", action, value);
      await settled();
      return outcome;
    },
    /** @param {string} label an entry in the menu of the icon next to the clock */
    choose: async (label) => {
      world.tray.menu.find((/** @type {{ label?: string }} */ each) => each.label?.startsWith(label)).click();
      await settled();
    },
  });
}

/** The apps of a test end with it: one that lives on clears its clocks among those of the next test, where another one is in their place. */
export async function end() {
  for (const { app, ended } of worlds.values()) if (ended === undefined) app?.emit("before-quit", { preventDefault() {} });
  await settled();
}

/** As it was before the app. */
export function back() {
  process.argv = argv;
  process.env = environment;
  Object.defineProperty(process, "platform", { value: system });
}
