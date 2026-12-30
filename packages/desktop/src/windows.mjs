// @ts-check
/** The app's windows: the gateway's pages, the app's own settings, and the bar while something is done here. */
import { BrowserWindow, clipboard, dialog, Menu, screen, session, shell } from "electron";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { navigation, opening, originOf, pageOf, permitted } from "./navigation.mjs";
import { beside, overlap } from "./place.mjs";
import { Undisturbed } from "./undisturbed.mjs";

/**
 * @typedef {ReturnType<typeof import("./texts.mjs").textsIn>} Say @typedef {import("./companion.mjs").Face} Face
 * @typedef {{ message: string, detail: string, yes: string }} Question one of the app's own, and what says yes to it
 * @typedef {{ asked: boolean, left: Promise<boolean>, over: (left: boolean) => void, late?: NodeJS.Timeout }} Closing
 *   a window that is to be closed. asked: the person is. left: false when they stay
 */

const here = dirname(fileURLToPath(import.meta.url));
/** The stage's ground, and the bar's: no flash of white before the page is there. */
const GROUND = "#050c19";
const ICON = join(here, "ui", "icon.png");
/** The gateway is looked for again this often while it cannot be reached. */
const RETRY_MS = 4_000;
/** An address that does not answer: the window is there after this long all the same. */
const SHOWN_AFTER_MS = 1_000;
/** The bar stays this long after the last thing that was done, instead of flickering between two of them. */
const BAR_STAYS_MS = 2_000;
const BAR = { width: 700, height: 44 };
/** With the microphone's sign in it. */
const BAR_LISTENS = { width: 830, height: 44 };

const ISOLATED = /** @type {const} */ ({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false });

/** A window a page opens is an ordinary one, whatever the page asks for: not one without a frame that lies on top
 *  of the app's own questions, or fills the screen. */
const ORDINARY = /** @type {const} */ ({
  frame: true, transparent: false, opacity: 1, titleBarStyle: "default", titleBarOverlay: false, alwaysOnTop: false, kiosk: false, fullscreen: false, simpleFullscreen: false,
  type: undefined, focusable: true, closable: true, minimizable: true, movable: true, resizable: true, skipTaskbar: false, modal: false, show: true,
});

/**
 * @param {Electron.Session} gatewaySession
 * @param {object} about
 * @param {() => string | undefined} about.gateway
 * @param {() => boolean} about.figureTells news come with the figure, and not as the system's notices as well
 * @param {(contents: Electron.WebContents) => boolean} about.inSight false for the figure's page while nobody sees the figure
 */
export function guardSession(gatewaySession, { gateway, figureTells, inSight }) {
  gatewaySession.setPermissionRequestHandler((contents, permission, answer, details) => {
    const media = "mediaTypes" in details ? details.mediaTypes : undefined;
    answer(permitted({ permission, origin: details.requestingUrl || contents.getURL(), gateway: gateway(), media, figureTells: figureTells(), inSight: inSight(contents) }));
  });
  // Without contents it is a frame of somebody else's, or nothing that listens.
  gatewaySession.setPermissionCheckHandler((contents, permission, origin, details) =>
    permitted({ permission, origin, gateway: gateway(), media: details.mediaType ? [details.mediaType] : [], figureTells: figureTells(), inSight: contents !== null && inSight(contents) }));
}

/**
 * The rules of navigation.mjs for a window, and for every window it opens.
 * @param {Electron.WebContents} contents
 * @param {{ gateway: () => string | undefined, signsIn: boolean, say: Say, mayOpen: () => boolean, opened: (window: BrowserWindow) => void, mayLeave: (window: BrowserWindow | null) => boolean }} about
 *   mayOpen: whether it may open a window now. opened: told of each. mayLeave: whether a page goes that has something unsaved.
 */
function guardPage(contents, about) {
  const { gateway, signsIn, say, mayOpen, opened, mayLeave } = about;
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
    // By itself it would go with the page that opened it, and nobody would be asked about what is not saved on it.
    return where === "window" && mayOpen()
      ? { action: "allow", outlivesOpener: true, overrideBrowserWindowOptions: { ...ORDINARY, icon: ICON, autoHideMenuBar: true, webPreferences: { ...ISOLATED } } }
      : { action: "deny" };
  });
  contents.on("did-create-window", (window) => {
    opened(window);
    guardPage(window.webContents, { ...about, signsIn: false });
  });
  // Without an answer here, Electron would simply not leave the page.
  contents.on("will-prevent-unload", (event) => {
    if (mayLeave(BrowserWindow.fromWebContents(contents))) event.preventDefault();
  });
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

/**
 * What there is to say about an error beyond its name. On Linux the pages go by a list of authorities of their own, and
 * what links this computer by the system's: then the address was found, and no page comes.
 * @param {string} detail @param {string} [platform] @returns {import("./texts.mjs").TextName | undefined}
 */
export function hintFor(detail, platform = process.platform) {
  if (!detail.startsWith("ERR_CERT_")) return undefined;
  return detail === "ERR_CERT_AUTHORITY_INVALID" && platform === "linux" ? "awayUnknownAuthority" : "awayCertificate";
}

/** One of the app's own pages leads nowhere. @param {Electron.WebContents} contents */
function guardOwnPage(contents) {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

export class MainWindow {
  /** @type {BrowserWindow | null} */ #window = null;
  /** @type {NodeJS.Timeout | undefined} */ #retry;
  /** The windows its pages opened. @type {Set<BrowserWindow>} */ #opened = new Set();
  /** Those that are to be closed, by the person or by the app. @type {Map<BrowserWindow, Closing>} */ #closing = new Map();
  #questions = new Undisturbed({ windows: () => this.#opened, onAsking: () => this.parts.onAsking() });

  /**
   * @param {object} parts
   * @param {string} parts.partition where its cookies and storage are
   * @param {string} parts.language
   * @param {Say} parts.say
   * @param {() => string | undefined} parts.gateway
   * @param {() => void} parts.onClosed it is closed; and the last of those its pages opened, when that comes later
   * @param {() => void} parts.onFocus it came to the front, or is there no longer
   * @param {() => void} parts.onAsking a question of the app's own begins, or is over
   */
  constructor(parts) {
    this.parts = parts;
  }

  /** Or one that a page opened: those stay when it is closed. */
  isOpen() {
    return this.#window !== null || this.#opened.size > 0;
  }

  inFront() {
    return this.#window?.isFocused() === true;
  }

  /** @param {Electron.WebContents} contents */
  shows(contents) {
    return this.#window?.webContents === contents;
  }

  /** @param {boolean} locked the screen is */
  tellLocked(locked) {
    this.#window?.webContents.send("locked", locked);
  }

  get window() {
    return this.#window;
  }

  /** The app asks something of its own at the moment. */
  get asks() {
    return this.#questions.asks;
  }

  /**
   * Ask the person, with nothing of a page's over the question.
   * @param {Question} what @param {BrowserWindow | null} about on top of this one: behind it, nobody would find the question
   */
  async confirm(what, about) {
    const answered = this.#questions.begin(about);
    try {
      const question = this.#question(what);
      const { response } = await (about?.isVisible() ? dialog.showMessageBox(about, question) : dialog.showMessageBox(question));
      return response === 0;
    } finally {
      answered();
    }
  }

  /** @param {Question} what */
  #question({ message, detail, yes }) {
    return { type: /** @type {const} */ ("question"), message, detail, buttons: [yes, this.parts.say("cancel")], defaultId: 1, cancelId: 1, noLink: true, title: "StarlingAI" };
  }

  /** A page of this window, or one it opened, is to go, and something on it is not saved. @param {BrowserWindow | null} window */
  #mayLeave(window) {
    const { say } = this.parts;
    const what = { message: say("leaveQuestion"), detail: say("leaveDetail"), yes: say("leaveYes") };
    // With a window nobody sees, the question would not be seen either.
    if (window?.isMinimized()) window.restore();
    const closing = window && this.#closing.get(window);
    if (closing) {
      // It can be closed later as well. Until then the app lives: the system may want it to end.
      void this.#askToClose(window, closing, what);
      return false;
    }
    // For another page the answer is needed at once, and until it is there nothing else is done in the app: room is made before.
    const answered = this.#questions.begin(window);
    try {
      const question = this.#question(what);
      return (window?.isVisible() ? dialog.showMessageBoxSync(window, question) : dialog.showMessageBoxSync(question)) === 0;
    } finally {
      answered();
    }
  }

  /** @param {BrowserWindow} window @param {Closing} closing @param {Question} what */
  async #askToClose(window, closing, what) {
    // Closed once more meanwhile, it is the same question.
    if (closing.asked) return;
    closing.asked = true;
    // Whoever reads it may take their time.
    clearTimeout(closing.late);
    if (await this.confirm(what, window)) window.destroy();
    else closing.over(false);
  }

  /** @param {BrowserWindow} window that is to be closed @returns {Closing} */
  #closes(window) {
    const already = this.#closing.get(window);
    if (already) return already;
    const { promise: left, resolve } = Promise.withResolvers();
    /** @type {Closing} */
    const closing = {
      asked: false, left,
      over: (gone) => {
        this.#closing.delete(window);
        resolve(gone);
      },
    };
    this.#closing.set(window, closing);
    return closing;
  }

  /** @param {BrowserWindow} window its own, or one that a page opened */
  #watch(window) {
    window.on("close", () => { this.#closes(window); });
    // One task later: until this one is over it still counts for Electron, and no other window can have its name.
    window.on("closed", () => setImmediate(() => this.#closing.get(window)?.over(true)));
  }

  /**
   * Close it, and the windows its pages opened. The person is asked where something is not saved; a page that does not
   * answer for so long is not asked.
   * @param {number} ms @returns {Promise<boolean>} false: they stay
   */
  async close(ms) {
    for (const window of [...this.#opened, this.#window]) {
      if (!window || window.isDestroyed()) continue;
      const closing = this.#closes(window);
      if (!closing.asked) {
        closing.late = setTimeout(() => window.destroy(), ms);
        window.close();
      }
      if (!(await closing.left)) return false;
    }
    return true;
  }

  /** @param {{ at?: { session?: string, path?: string } }} [how] at: what is to be seen */
  open({ at } = {}) {
    if (this.#window) {
      if (this.#window.isMinimized()) this.#window.restore();
      this.#window.show();
      this.#window.focus();
      // Stranded on a page of somebody else's, a sign-in that leads nowhere for example.
      if ((at?.session || at?.path || originOf(this.#window.webContents.getURL()) !== this.parts.gateway()) && !this.#retry) this.#load(this.#window, at);
      return;
    }
    const window = new BrowserWindow({
      name: "main", windowStatePersistence: true, width: 1280, height: 860, minWidth: 380, minHeight: 480,
      title: "StarlingAI", icon: ICON, backgroundColor: GROUND, autoHideMenuBar: true, show: false,
      webPreferences: { ...ISOLATED, partition: this.parts.partition, preload: join(here, "preload-page.cjs"), additionalArguments: [`--gateway=${this.parts.gateway()}`] },
    });
    this.#window = window;
    this.#watch(window);
    const { webContents: contents } = window;
    guardPage(contents, {
      gateway: this.parts.gateway, signsIn: true, say: this.parts.say, mayOpen: () => !this.asks, mayLeave: (each) => this.#mayLeave(each),
      opened: (each) => {
        this.#watch(each);
        this.#opened.add(each);
        each.once("closed", () => {
          this.#opened.delete(each);
          if (!this.isOpen()) this.parts.onClosed();
        });
      },
    });
    let shown = false;
    const show = () => {
      if (!shown && !window.isDestroyed()) window.show();
      shown = true;
    };
    window.once("ready-to-show", show);
    setTimeout(show, SHOWN_AFTER_MS);
    window.on("closed", () => {
      if (this.#window !== window) return;
      clearTimeout(this.#retry);
      this.#window = null;
      this.parts.onClosed();
    });
    for (const change of /** @type {const} */ (["focus", "blur", "hide", "minimize"])) window.on(/** @type {"focus"} */ (change), this.parts.onFocus);
    window.on("page-title-updated", (event, title) => {
      event.preventDefault();
      const origin = originOf(contents.getURL());
      // There is no address bar: whose page it is stands in the title.
      window.setTitle(origin && origin !== this.parts.gateway() ? `${new URL(origin).host} – ${title}` : title);
    });
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // -3: another page was asked for meanwhile.
      if (!isMainFrame || code === -3 || originOf(url) === undefined) return;
      this.#away(window, url, description);
    });
    // The page of a proxy in front of a gateway that is not there.
    contents.on("did-navigate", (_event, url, status) => {
      if (status >= 500 && originOf(url) === this.parts.gateway()) this.#away(window, url, `HTTP ${status}`);
    });
    // Without memory, for example. The window would stay empty.
    contents.on("render-process-gone", (_event, { reason }) => {
      if (reason !== "clean-exit" && this.#window === window && !window.isDestroyed()) this.#away(window, contents.getURL(), reason, "brokenTitle");
    });
    this.#load(window, at);
  }

  /** @param {BrowserWindow} window @param {{ session?: string, path?: string }} [at] @param {string} [url] */
  #load(window, at, url = pageOf(this.parts.gateway() ?? "", at)) {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    // What went wrong is told by did-fail-load.
    window.loadURL(url).catch(() => undefined);
  }

  /** Say that it is away, and look for it until it is back. @param {BrowserWindow} window @param {string} url @param {string} detail @param {"awayTitle" | "brokenTitle"} [title] */
  #away(window, url, detail, title = "awayTitle") {
    const { language, say, partition, gateway } = this.parts;
    const address = gateway() ?? "";
    const hint = hintFor(detail);
    const hash = new URLSearchParams({ language, title: say(title), address, detail: say("awayDetail", { detail }), hint: hint ? say(hint) : "" }).toString();
    // The page that says so can break down as well: it is not loaded again at once, over and over.
    if (originOf(url)) window.loadFile(join(here, "ui", "away.html"), { hash }).catch(() => undefined);
    const look = async () => {
      const back = await session.fromPartition(partition).fetch(address, { method: "HEAD", signal: AbortSignal.timeout(RETRY_MS) }).then(({ status }) => status < 500, () => false);
      if (window.isDestroyed() || this.#window !== window) return;
      if (back) this.#load(window, undefined, originOf(url) === address ? url : undefined);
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

/** What did not load, or ended, is tried again after this long; a gateway from before there was such a page is asked less often. */
const COMPANION_RETRY_MS = 10_000;
const COMPANION_OLD_RETRY_MS = 300_000;
const COMPANION_PATH = "/companion";

/** The window the figure on the desktop is drawn in: no frame, no ground, no place in the taskbar. @implements {Face} */
export class CompanionWindow {
  /** @type {BrowserWindow | null} */ #window = null;
  /** @type {NodeJS.Timeout | undefined} */ #retry;

  /**
   * @param {object} parts
   * @param {string} parts.partition
   * @param {Say} parts.say
   * @param {() => string | undefined} parts.gateway
   * @param {(how: { away: boolean }) => void} parts.onGone its page is loaded anew, or did not come
   * @param {() => void} parts.onTouched the person clicks or types in it
   * @param {() => void} parts.onClose the person closes it, with Alt+F4
   */
  constructor(parts) {
    this.parts = parts;
  }

  /** @param {Electron.WebContents} contents */
  shows(contents) {
    return this.#window?.webContents === contents;
  }

  open() {
    this.close();
    const { gateway, partition, say, onGone, onTouched, onClose } = this.parts;
    const window = new BrowserWindow({
      show: false, frame: false, transparent: true, hasShadow: false, roundedCorners: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      // On Linux only this type keeps it out of the list of windows.
      type: "toolbar", skipTaskbar: true, alwaysOnTop: true, title: "StarlingAI", icon: ICON,
      webPreferences: {
        ...ISOLATED, partition, preload: join(here, "preload-page.cjs"), additionalArguments: [`--gateway=${gateway()}`, "--companion"],
        // It hears of news while nobody sees it, and speaks when it was called by voice.
        backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required",
      },
    });
    this.#window = window;
    window.setVisibleOnAllWorkspaces(true);
    const { webContents: contents } = window;
    // Nobody would know what they are asked: there is nothing to be saved on it.
    guardPage(contents, { gateway, signsIn: false, say, mayOpen: () => false, opened: () => undefined, mayLeave: () => true });
    const load = () => {
      clearTimeout(this.#retry);
      if (this.#window === window) window.loadURL(new URL(COMPANION_PATH, gateway()).href).catch(() => undefined);
    };
    const again = (afterMs = COMPANION_RETRY_MS) => {
      if (this.#window !== window) return;
      onGone({ away: true });
      clearTimeout(this.#retry);
      this.#retry = setTimeout(load, afterMs);
    };
    contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => { if (isMainFrame && code !== -3) again(); });
    contents.on("did-navigate", (_event, url, status) => {
      if (status >= 500) again();
      // The new page has to say who is signed in and what there is. Only now the one before it says nothing any more.
      else if (this.#window === window && originOf(url)) onGone({ away: false });
    });
    // An older gateway shows its chat instead: not in a window nobody sees.
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame || originOf(url) === undefined || new URL(url).pathname === COMPANION_PATH) return;
      window.loadURL("about:blank").catch(() => undefined);
      again(COMPANION_OLD_RETRY_MS);
    });
    contents.on("render-process-gone", () => again());
    // Seen here, not told by the page: it could say so without anybody.
    contents.on("input-event", (_event, { type }) => { if (type === "mouseDown" || type === "rawKeyDown") onTouched(); });
    window.on("close", (event) => {
      if (this.#window !== window) return;
      event.preventDefault();
      onClose();
    });
    load();
  }

  close() {
    clearTimeout(this.#retry);
    const window = this.#window;
    this.#window = null;
    window?.destroy();
  }

  /** @param {{ active: boolean }} how */
  show({ active }) {
    if (active) {
      this.#window?.show();
      this.#window?.focus();
    } else this.#window?.showInactive();
    this.#window?.moveTop();
  }

  hide() {
    this.#window?.hide();
  }

  /** @param {Electron.Rectangle[]} areas */
  shape(areas) {
    this.#window?.setShape(areas);
  }

  /** @param {Electron.Rectangle} bounds */
  place(bounds) {
    this.#window?.setBounds(bounds);
  }

  zoom() {
    return this.#window?.webContents.getZoomFactor() ?? 1;
  }

  /** @param {import("./companion.mjs").CompanionEvent} event */
  tell(event) {
    this.#window?.webContents.send("companion", event);
  }
}

export class SettingsWindow {
  /** @type {BrowserWindow | null} */ #window = null;

  /**
   * @param {{ title: string, onClosed: () => void, onPlace: () => void, figureAt: () => Electron.Rectangle | undefined }} parts
   *   onPlace: it is somewhere else now, or there or gone. figureAt: where the figure is, or would be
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

  /** What stands at this place would lie over it. @param {Electron.Rectangle} bounds */
  isUnder(bounds) {
    return this.#window !== null && this.#window.isVisible() && !this.#window.isMinimized() && overlap(this.#window.getBounds(), bounds);
  }

  /** @param {{ inactive?: boolean }} [how] */
  open({ inactive = false } = {}) {
    if (this.#window) {
      if (this.#window.isMinimized()) this.#window.restore();
      if (inactive) this.#window.showInactive();
      else this.#window.show();
      return;
    }
    const size = { width: 680, height: 780, minWidth: 380, minHeight: 420 };
    // Where it lies, the figure does not come: on a small screen the middle would often be there.
    const figure = this.parts.figureAt();
    const window = new BrowserWindow({
      ...size, ...(figure && beside(screen.getPrimaryDisplay().workArea, size, figure)), title: this.parts.title, icon: ICON, autoHideMenuBar: true, show: false,
      webPreferences: { ...ISOLATED, preload: join(here, "preload-own.cjs") },
    });
    this.#window = window;
    guardOwnPage(window.webContents);
    window.once("ready-to-show", () => (inactive ? window.showInactive() : window.show()));
    for (const change of /** @type {const} */ (["show", "hide", "minimize", "restore", "move", "resize"])) window.on(/** @type {"show"} */ (change), this.parts.onPlace);
    window.on("closed", () => {
      this.#window = null;
      this.parts.onPlace();
      this.parts.onClosed();
    });
    window.loadFile(join(here, "ui", "settings.html")).catch((error) => console.error(error));
  }

  /** Resolves once it is gone, and what stands in its fields is saved, or when its page does not answer for so long. @param {number} ms */
  async close(ms) {
    const window = this.#window;
    if (!window) return;
    const gone = new Promise((resolve) => window.once("closed", () => resolve(undefined)));
    window.close();
    await Promise.race([gone, pause(ms)]);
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
    const size = state.listens ? BAR_LISTENS : BAR;
    window.setBounds({ x: Math.round(x + (width - size.width) / 2), y: y + 8, ...size });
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
