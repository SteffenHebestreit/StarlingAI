// @ts-nocheck
/**
 * A stand-in for Electron, as far as the app uses it, and for the programs the app starts (life.mjs puts it in their
 * place). As in Electron 45, a window that is gone throws whatever is done with it, closing one asks its page, and
 * app.exit asks nobody. What happens is noted in the world of the life it belongs to.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const world = globalThis.worlds.get(new URL(import.meta.url).searchParams.get("life"));
const event = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
/** @param {{ gone?: boolean }} thing */
const there = (thing) => {
  if (thing.gone) throw new TypeError("Object has been destroyed");
  return thing;
};
const nothing = () => undefined;

class WebContents extends EventEmitter {
  url = "";
  loads = [];
  sent = [];
  ipc = new EventEmitter();
  mainFrame = Object.defineProperty({ parent: null }, "url", { get: () => this.url });
  constructor(window) {
    super();
    this.window = window;
  }
  getURL() { return there(this).url; }
  getZoomFactor() { return 1; }
  setWindowOpenHandler(mayOpen) { there(this).mayOpen = mayOpen; }
  /** Its page opens a window: where the app says nothing else, that one goes with this one. */
  open(url) {
    const { action, outlivesOpener, overrideBrowserWindowOptions } = there(this).mayOpen({ url });
    if (action !== "allow") return undefined;
    const window = new BrowserWindow(overrideBrowserWindowOptions);
    if (!outlivesOpener) this.once("destroyed", () => window.destroy());
    this.emit("did-create-window", window, { url });
    return window;
  }
  send(...what) { there(this).sent.push(what); }
  /** world.network says what there is at an address: a status, an error's code and name, or undefined while nothing answers. */
  async load(url) {
    there(this).loads.push(url);
    const loading = this.loading = {};
    await null;
    const answer = url.startsWith("http") ? world.network(url) : { status: 200 };
    if (this.gone || this.loading !== loading || !answer) return;
    if (answer.code) {
      this.emit("did-fail-load", event(), answer.code, answer.name, url, true);
      throw new Error(answer.name);
    }
    this.url = url;
    this.emit("did-navigate", event(), url, answer.status, "");
    this.window.emit("ready-to-show");
    world.page(this, url);
  }
  /** Its process is gone. */
  end(reason) {
    this.unsaved = false;
    this.emit("render-process-gone", event(), { reason, exitCode: 1 });
  }
}

const names = new Set();

export class BrowserWindow extends EventEmitter {
  static fromWebContents = (contents) => contents.window;
  visible = false;
  minimized = false;
  #contents = new WebContents(this);
  constructor(options) {
    super();
    if (names.has(options.name)) throw new Error(`Window name '${options.name}' is already in use. Window names must be unique.`);
    if (options.name) names.add(options.name);
    this.options = options;
    this.bounds = { x: options.x ?? 100, y: options.y ?? 100, width: options.width ?? 800, height: options.height ?? 600 };
    // By what only each of them has.
    this.kind = options.name ?? (options.type === "toolbar" ? "figure" : options.minHeight === 420 ? "settings" : options.webPreferences.session ? "ear" : options.focusable === false ? "bar" : "a page's own");
    for (const each of ["setTitle", "setShape", "setVisibleOnAllWorkspaces", "setAlwaysOnTop", "setContentProtection", "moveTop", "flashFrame"]) this[each] = () => void there(this);
    world.windows.push(this);
    if (options.show !== false) this.show();
  }
  get webContents() { return there(this).#contents; }
  loadURL(url) { return there(this).#contents.load(url); }
  loadFile(path, { hash = "" } = {}) { return there(this).#contents.load(`file:///${path.replaceAll("\\", "/")}#${hash}`); }
  isDestroyed() { return this.gone === true; }
  isVisible() { return there(this).visible; }
  isMinimized() { return there(this).minimized; }
  isFocused() { return there(this) === world.focused; }
  getBounds() { return { ...there(this).bounds }; }
  setBounds(bounds) { Object.assign(there(this).bounds, bounds); }
  show() { this.showInactive(); this.focus(); }
  showInactive() { Object.assign(there(this), { visible: true, minimized: false }); this.emit("show"); }
  restore() { this.show(); this.emit("restore"); }
  hide() { there(this).visible = false; this.#back(); this.emit("hide"); }
  minimize() { there(this).minimized = true; this.#back(); this.emit("minimize"); }
  focus() {
    if (there(this) === world.focused) return;
    world.focused = this;
    this.emit("focus");
  }
  #back() {
    if (world.focused !== this) return;
    world.focused = undefined;
    this.emit("blur");
  }
  close() {
    const asked = event();
    there(this).emit("close", asked);
    if (asked.defaultPrevented || this.#contents.hangs) return;
    if (!this.#contents.unsaved) return this.#end(setImmediate);
    // Its page answers from another process.
    setImmediate(() => {
      if (this.gone) return;
      const may = event();
      this.#contents.emit("will-prevent-unload", may);
      if (may.defaultPrevented) this.destroy();
    });
  }
  destroy() {
    this.#end((free) => free());
  }
  /** @param {(free: () => void) => void} then Closed by itself, it has its name until everything is through that follows "closed", promises as well. */
  #end(then) {
    if (this.gone) return;
    this.#back();
    this.gone = this.#contents.gone = true;
    world.windows.splice(world.windows.indexOf(this), 1);
    world.did.push(`gone: ${this.kind}`);
    then(() => names.delete(this.options.name));
    this.#contents.emit("destroyed");
    this.emit("closed");
  }
}

export const app = world.app = Object.assign(new EventEmitter(), {
  isPackaged: world.packaged, commandLine: { appendSwitch: nothing },
  setName: nothing, setAppUserModelId: nothing, setPath: nothing, getPath: () => world.folder,
  requestSingleInstanceLock: () => world.first, getLocale: () => "en-US", getVersion: () => "1.0.0", getAppMetrics: () => [],
  whenReady: () => world.ready,
  getLoginItemSettings: () => ({ executableWillLaunchAtLogin: false }), setLoginItemSettings: nothing,
  relaunch: ({ args }) => void world.did.push(`relaunch: ${args.join(" ")}`),
  quit() {
    const asked = event();
    app.emit("before-quit", asked);
    if (!asked.defaultPrevented) app.exit(0);
  },
  exit(code) {
    if (world.ended !== undefined) return;
    world.ended = code;
    for (const window of [...world.windows]) window.destroy();
    world.did.push(`exit ${code}`);
  },
});

/** The system holds a notice only for as long as the app does. */
export class Notification extends EventEmitter {
  constructor(what) {
    super();
    world.notices.push({ ...what, notice: new WeakRef(this) });
  }
  show() {}
  close() {}
}

export class Tray extends EventEmitter {
  constructor() {
    super();
    world.tray = this;
  }
  setImage() {}
  setToolTip() {}
  setContextMenu(menu) { this.menu = menu; }
}
export const Menu = { buildFromTemplate: (items) => items, setApplicationMenu: (items) => { world.menu = items; } };
export const nativeImage = { createFromPath: () => ({ getScaleFactors: () => [] }), createEmpty: () => ({}) };

/** The window a question lies on top of. */
const over = (about) => (about.length > 1 ? about[0].kind : "nothing");
export const dialog = {
  showErrorBox: (title, text) => void world.did.push(`error: ${text.split("\n")[0]}`),
  /** Until there is an answer, nothing else is done in the app. @returns {0 | 1} */
  showMessageBoxSync: (...about) => {
    world.did.push(`asked at once: ${about.at(-1).message}`);
    const answer = world.answers(about.at(-1), over(about));
    if (typeof answer !== "boolean") throw new Error("The app stands still.");
    return answer ? 0 : 1;
  },
  showMessageBox: async (...about) => {
    world.did.push(`asked: ${about.at(-1).message}`);
    return { response: (await world.answers(about.at(-1), over(about))) ? 0 : 1 };
  },
};

const keys = world.keys = new Map();
export const globalShortcut = {
  register: (key, press) => !keys.has(key) && Boolean(keys.set(key, press)), unregister: (key) => void keys.delete(key), isRegistered: (key) => keys.has(key), unregisterAll: () => keys.clear(),
};
export const ipcMain = { handle: (channel, listener) => void world.handlers.set(channel, listener) };
export const powerMonitor = world.monitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => "active", getSystemIdleTime: () => 0 });
export const safeStorage = { isEncryptionAvailable: () => false };
const display = { id: 1, label: "One", scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
export const screen = Object.assign(new EventEmitter(), {
  getAllDisplays: () => [display], getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getDisplayMatching: () => display, dipToScreenRect: (_window, area) => area,
});
export const session = {
  fromPartition: () => ({
    setPermissionRequestHandler: nothing, setPermissionCheckHandler: nothing, protocol: { handle: nothing },
    fetch: async (url) => {
      const answer = world.network(url);
      if (!answer?.status) throw new Error(answer?.name ?? "nothing answers");
      return answer;
    },
  }),
};
export const shell = { openExternal: (url) => void world.did.push(`open ${url}`), showItemInFolder: nothing };
export const clipboard = { readText: () => "", writeText: nothing };
export const protocol = { registerSchemesAsPrivileged: () => { if (world.broken) throw new Error(world.broken); } };
export const desktopCapturer = { getSources: async () => [] };

// ── Programs (node:child_process) ────────────────────────────────────────────

export function spawn(program, args, options) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: nothing, unref: nothing });
  world.started.push({ program, args, options, child });
  world.did.push(`started: ${program}`);
  return child;
}
/** What it writes is what world.program answers. */
export function execFile(program, args, ...more) {
  const done = more.at(-1);
  let given = "";
  void Promise.resolve().then(() => world.program(program, args, given)).then((output) => done(null, output, ""), (error) => done(error, "", ""));
  const stdin = { on: () => stdin, end: (text = "") => { given = text; } };
  return { stdin };
}

// ── The system's files (node:fs, for src/updates) ────────────────────────────

const file = (path) => world.files[path.replaceAll("\\", "/")];
export const existsSync = (path) => file(path) !== undefined;
export function readFileSync(path) {
  if (!existsSync(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return file(path);
}
/** One that holds "held" is open in another program, which lets nobody else open it. */
export function openSync(path) {
  if (readFileSync(path) === "held") throw Object.assign(new Error(`EBUSY: ${path}`), { code: "EBUSY" });
  return 3;
}
export const closeSync = nothing;
