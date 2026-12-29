// @ts-check
/** The app's windows: the gateway's pages, the app's own settings, and the bar while something is done here. */
import { BrowserWindow, clipboard, Menu, screen, session, shell } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { navigation, opening, originOf, permitted } from "./navigation.mjs";

/** @typedef {ReturnType<typeof import("./texts.mjs").textsIn>} Say */

const here = dirname(fileURLToPath(import.meta.url));
/** The stage's ground, and the bar's: no flash of white before the page is there. */
const GROUND = "#050c19";
const ICON = join(here, "ui", "icon.png");
/** The gateway is looked for again this often while it cannot be reached. */
const RETRY_MS = 4_000;
/** The bar stays this long after the last thing that was done, instead of flickering between two of them. */
const BAR_STAYS_MS = 2_000;
const BAR = { width: 700, height: 44 };

const ISOLATED = /** @type {const} */ ({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false });

/** @param {Electron.Session} gatewaySession @param {() => string | undefined} gateway */
export function guardSession(gatewaySession, gateway) {
  gatewaySession.setPermissionRequestHandler((contents, permission, answer, details) => {
    const media = "mediaTypes" in details ? details.mediaTypes : undefined;
    answer(permitted({ permission, origin: details.requestingUrl || contents.getURL(), gateway: gateway(), media }));
  });
  gatewaySession.setPermissionCheckHandler((_contents, permission, origin, details) =>
    permitted({ permission, origin, gateway: gateway(), media: details.mediaType ? [details.mediaType] : [] }));
}

/**
 * The rules of navigation.mjs for a window, and for every window it opens.
 * @param {Electron.WebContents} contents
 * @param {{ gateway: () => string | undefined, signsIn: boolean, say: Say }} about
 */
function guardPage(contents, { gateway, signsIn, say }) {
  /** @param {Electron.Event<{ url: string }>} event @param {boolean} redirect */
  const step = (event, redirect) => {
    const where = navigation({ from: contents.getURL(), to: event.url, gateway: gateway(), redirect, signsIn });
    if (where === "stay") return;
    event.preventDefault();
    if (where === "browser") void shell.openExternal(event.url);
  };
  contents.on("will-navigate", (event) => step(event, false));
  contents.on("will-redirect", (event) => { if (event.isMainFrame) step(event, true); });
  contents.setWindowOpenHandler(({ url }) => {
    const where = opening(url, gateway());
    if (where === "browser") void shell.openExternal(url);
    return where === "window"
      ? { action: "allow", overrideBrowserWindowOptions: { icon: ICON, autoHideMenuBar: true, webPreferences: { ...ISOLATED } } }
      : { action: "deny" };
  });
  contents.on("did-create-window", (window) => guardPage(window.webContents, { gateway, signsIn: false, say }));
  contents.on("context-menu", (_event, { isEditable, selectionText, linkURL, editFlags }) => {
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const items = [
      ...(isEditable ? [{ role: /** @type {const} */ ("cut"), label: say("cut"), enabled: editFlags.canCut }] : []),
      ...(isEditable || selectionText ? [{ role: /** @type {const} */ ("copy"), label: say("copy"), enabled: editFlags.canCopy }] : []),
      ...(isEditable ? [{ role: /** @type {const} */ ("paste"), label: say("paste"), enabled: editFlags.canPaste }] : []),
      ...(originOf(linkURL) ? [{ label: say("copyLink"), click: () => clipboard.writeText(linkURL) }] : []),
      { role: "selectAll", label: say("selectAll") },
    ];
    Menu.buildFromTemplate(items).popup();
  });
}

/** One of the app's own pages leads nowhere. @param {Electron.WebContents} contents */
function guardOwnPage(contents) {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

export class MainWindow {
  /** @type {BrowserWindow | null} */ #window = null;
  /** @type {NodeJS.Timeout | undefined} */ #retry;

  /**
   * @param {object} parts
   * @param {string} parts.partition where its cookies and storage are
   * @param {string} parts.language
   * @param {Say} parts.say
   * @param {() => string | undefined} parts.gateway
   * @param {() => void} parts.onClosed
   * @param {(title: string) => void} parts.onTitle the title of a page of the gateway
   */
  constructor(parts) {
    this.parts = parts;
  }

  isOpen() {
    return this.#window !== null;
  }

  /** @param {Electron.WebContents} contents */
  shows(contents) {
    return this.#window?.webContents === contents;
  }

  get window() {
    return this.#window;
  }

  /** @param {{ reload?: boolean }} [how] reload: the address has changed */
  open({ reload = false } = {}) {
    if (this.#window && !reload) {
      if (this.#window.isMinimized()) this.#window.restore();
      this.#window.show();
      this.#window.focus();
      // Stranded on a page of somebody else's, a sign-in that leads nowhere for example.
      if (originOf(this.#window.webContents.getURL()) !== this.parts.gateway() && !this.#retry) this.#load(this.#window);
      return;
    }
    const old = this.#window;
    this.#window = null;
    old?.destroy();
    const window = new BrowserWindow({
      name: "main", windowStatePersistence: true, width: 1280, height: 860, minWidth: 380, minHeight: 480,
      title: "StarlingAI", icon: ICON, backgroundColor: GROUND, autoHideMenuBar: true, show: false,
      webPreferences: { ...ISOLATED, partition: this.parts.partition, preload: join(here, "preload-page.cjs"), additionalArguments: [`--gateway=${this.parts.gateway()}`] },
    });
    this.#window = window;
    const { webContents: contents } = window;
    guardPage(contents, { gateway: this.parts.gateway, signsIn: true, say: this.parts.say });
    window.once("ready-to-show", () => window.show());
    window.on("closed", () => {
      if (this.#window !== window) return;
      clearTimeout(this.#retry);
      this.#window = null;
      this.parts.onClosed();
    });
    window.on("page-title-updated", (event, title) => {
      event.preventDefault();
      const origin = originOf(contents.getURL());
      if (origin === this.parts.gateway()) this.parts.onTitle(title);
      // There is no address bar: whose page it is stands in the title.
      window.setTitle(origin && origin !== this.parts.gateway() ? `${new URL(origin).host} – ${title}` : title);
    });
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // -3: another page was asked for meanwhile.
      if (!isMainFrame || code === -3 || originOf(url) === undefined) return;
      this.#away(window, url, description);
    });
    this.#load(window);
  }

  /** @param {BrowserWindow} window @param {string} [url] */
  #load(window, url = `${this.parts.gateway()}/stage`) {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    // What went wrong is told by did-fail-load.
    window.loadURL(url).catch(() => undefined);
  }

  /** Say that it is away, and look for it until it is back. @param {BrowserWindow} window @param {string} url @param {string} detail */
  #away(window, url, detail) {
    const { language, say, partition, gateway } = this.parts;
    const address = gateway() ?? "";
    window.loadFile(join(here, "ui", "away.html"), { hash: new URLSearchParams({ language, title: say("awayTitle"), address, detail: say("awayDetail", { detail }) }).toString() }).catch(() => undefined);
    const look = async () => {
      const back = await session.fromPartition(partition).fetch(address, { method: "HEAD", signal: AbortSignal.timeout(RETRY_MS) }).then(() => true, () => false);
      if (window.isDestroyed() || this.#window !== window) return;
      if (back) this.#load(window, originOf(url) === address ? url : undefined);
      else this.#retry = setTimeout(look, RETRY_MS);
    };
    clearTimeout(this.#retry);
    this.#retry = setTimeout(look, RETRY_MS);
  }

  /** For aside.mjs. @param {number} displayId the display the assistant sees @returns {import("./aside.mjs").AppWindow | undefined} */
  asideOn(displayId) {
    const window = this.#window;
    if (!window) return undefined;
    return {
      inTheWay: () => window.isVisible() && !window.isMinimized() && screen.getDisplayMatching(window.getBounds()).id === displayId,
      minimize: () => window.minimize(),
      bringBack: () => {
        if (window.isDestroyed() || !window.isMinimized()) return;
        // Without the keyboard, where the system can do that: what the person types elsewhere is meant for there.
        if (process.platform === "linux") window.restore();
        else window.showInactive();
        window.flashFrame(true);
        window.once("focus", () => window.flashFrame(false));
      },
    };
  }
}

export class SettingsWindow {
  /** @type {BrowserWindow | null} */ #window = null;

  /** @param {{ title: string, onClosed: () => void }} parts */
  constructor(parts) {
    this.parts = parts;
  }

  isOpen() {
    return this.#window !== null;
  }

  /** @param {Electron.WebContents} contents */
  shows(contents) {
    return this.#window?.webContents === contents;
  }

  get window() {
    return this.#window;
  }

  /** @param {{ inactive?: boolean }} [how] */
  open({ inactive = false } = {}) {
    if (this.#window) {
      if (this.#window.isMinimized()) this.#window.restore();
      if (inactive) this.#window.showInactive();
      else this.#window.show();
      return;
    }
    const window = new BrowserWindow({
      width: 680, height: 780, minWidth: 380, minHeight: 420, title: this.parts.title, icon: ICON, autoHideMenuBar: true, show: false,
      webPreferences: { ...ISOLATED, preload: join(here, "preload-own.cjs") },
    });
    this.#window = window;
    guardOwnPage(window.webContents);
    window.once("ready-to-show", () => (inactive ? window.showInactive() : window.show()));
    window.on("closed", () => {
      this.#window = null;
      this.parts.onClosed();
    });
    window.loadFile(join(here, "ui", "settings.html")).catch((error) => console.error(error));
  }

  /** @param {unknown} state */
  tell(state) {
    this.#window?.webContents.send("state", state);
  }
}

/** @typedef {import("./ui/bar.js").BarState} BarState */

export class Bar {
  /** @type {BrowserWindow | null} */ #window = null;
  /** @type {NodeJS.Timeout | undefined} */ #end;
  /** @type {BarState | undefined} */ state;

  /** @param {{ display: () => Electron.Display }} parts */
  constructor({ display }) {
    this.display = display;
  }

  /** @param {Electron.WebContents} contents */
  shows(contents) {
    return this.#window?.webContents === contents;
  }

  /** @param {BarState} state */
  show(state) {
    clearTimeout(this.#end);
    this.state = state;
    const window = this.#window ??= this.#create();
    window.webContents.send("state", state);
    const { x, y, width } = this.display().workArea;
    window.setBounds({ x: Math.round(x + (width - BAR.width) / 2), y: y + 8, ...BAR });
    if (!window.isVisible()) window.showInactive();
    window.moveTop();
  }

  /** @param {() => void} gone @param {{ now: boolean }} how */
  hide(gone, { now }) {
    if (!this.#window) return;
    clearTimeout(this.#end);
    this.#end = setTimeout(() => {
      this.#window?.destroy();
      this.#window = null;
      gone();
    }, now ? 0 : BAR_STAYS_MS);
  }

  #create() {
    const window = new BrowserWindow({
      ...BAR, show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      // It never takes the keyboard from what is being done.
      focusable: false, skipTaskbar: true, alwaysOnTop: true, backgroundColor: GROUND, title: "StarlingAI",
      webPreferences: { ...ISOLATED, preload: join(here, "preload-own.cjs") },
    });
    window.setAlwaysOnTop(true, "screen-saver");
    window.setVisibleOnAllWorkspaces(true);
    // The person sees it, the pictures for the assistant do not have it (where the system can do that).
    window.setContentProtection(true);
    guardOwnPage(window.webContents);
    window.loadFile(join(here, "ui", "bar.html")).catch((error) => console.error(error));
    return window;
  }
}
