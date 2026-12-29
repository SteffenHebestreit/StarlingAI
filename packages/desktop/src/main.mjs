// @ts-check
/**
 * StarlingAI on the desktop: a window with the gateway's stage, and this computer linked with the
 * gateway, so that the assistant can work on it from wherever the person talks to it.
 *
 * What is decided about the link is decided here and in computer.mjs, by switches in the app's own
 * window. A page of the gateway can ask for something through preload-page.cjs, and gets no further.
 */
import { app, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, safeStorage, screen, session, shell, Tray } from "electron";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";
import { isOpenOnTheNetwork } from "./address.mjs";
import { Aside } from "./aside.mjs";
import { autostart, IN_BACKGROUND } from "./autostart.mjs";
import { runCommand } from "./commands.mjs";
import { Computer } from "./computer.mjs";
import { LinuxInput } from "./input/linux.mjs";
import { WindowsInput } from "./input/windows.mjs";
import { Link } from "./link.mjs";
import { Linking } from "./linking.mjs";
import { ActivityLog } from "./log.mjs";
import { originOf } from "./navigation.mjs";
import { DisplayScreen } from "./screen.mjs";
import { Settings } from "./settings.mjs";
import { ALL_TEXTS, languageOf, textsIn } from "./texts.mjs";
import { Bar, guardSession, MainWindow, SettingsWindow } from "./windows.mjs";

/**
 * What the settings window shows.
 * @typedef {object} State
 * @property {"de" | "en"} language
 * @property {typeof ALL_TEXTS.en} texts
 * @property {string} version
 * @property {string} name
 * @property {string} [gateway]
 * @property {boolean} openNetwork
 * @property {boolean} linked
 * @property {import("./link.mjs").LinkState | "keyLost"} link
 * @property {boolean} stopped
 * @property {import("./settings.mjs").Abilities} abilities
 * @property {string} [problem] why screen or input does not work here
 * @property {{ id: number, label: string }[]} displays
 * @property {number} display
 * @property {boolean} [autostart] missing where it cannot be set
 * @property {import("./log.mjs").Entry[]} log
 */

const here = dirname(fileURLToPath(import.meta.url));
const PARTITION = "persist:gateway";
const STOP_KEY = "CommandOrControl+Shift+F12";
const INSECURE_ORIGIN_SWITCH = "unsafely-treat-insecure-origin-as-secure";
/** Commands get this long to end before the app does. */
const QUIT_MS = 3_000;

app.setName("StarlingAI");
app.setAppUserModelId("starlingai.desktop");
// One folder for good: whoever signs in or links here does so once.
app.setPath("userData", process.env["SAI_DESKTOP_DATA"] || join(app.getPath("appData"), "StarlingAI"));

if (app.requestSingleInstanceLock()) run();
else app.quit();

function run() {
  const folder = app.getPath("userData");
  const settings = new Settings(join(folder, "settings.json"), safeStorage);
  const log = new ActivityLog(join(folder, "activity.jsonl"));

  // A browser gives the microphone to an unencrypted page only on this computer itself. The person
  // confirmed the address; it has to be known before the browser part starts.
  const { gateway } = settings.values;
  const treatedAsSecure = gateway && isOpenOnTheNetwork(gateway) ? gateway : undefined;
  if (treatedAsSecure) app.commandLine.appendSwitch(INSECURE_ORIGIN_SWITCH, treatedAsSecure);

  app.whenReady().then(() => start({ settings, log, treatedAsSecure })).catch((error) => {
    console.error(error);
    dialog.showErrorBox("StarlingAI", String(error instanceof Error ? error.stack : error));
    app.exit(1);
  });
}

/** @param {{ settings: Settings, log: ActivityLog, treatedAsSecure: string | undefined }} parts */
function start({ settings, log, treatedAsSecure }) {
  const language = languageOf(app.getLocale());
  const say = textsIn(language);
  trustTheSystemsCertificates();

  const input = process.platform === "win32"
    ? new WindowsInput(join(app.isPackaged ? process.resourcesPath : join(here, ".."), "helpers", "input-windows.ps1"))
    : new LinuxInput();
  const display = new DisplayScreen(() => settings.values.displayId);

  /** @type {Link | null} */ let link = null;
  let quitting = false;
  /** The system does not open the stored key: another account's folder, a new key store. */ let keyLost = false;
  /** Of the product's name in the title of a browser window that shows this gateway. */ let productName = "StarlingAI";

  const linkState = () => (keyLost ? "keyLost" : link?.state ?? "off");
  const isLinked = () => Boolean(settings.values.computer) && !["unlinked", "keyLost"].includes(linkState());
  const computerName = () => settings.values.computer?.name ?? hostname();

  // ── Windows ────────────────────────────────────────────────────────────────

  const gatewaySession = session.fromPartition(PARTITION);
  guardSession(gatewaySession, () => settings.values.gateway);

  const mainWindow = new MainWindow({
    partition: PARTITION, language, say,
    gateway: () => settings.values.gateway,
    // Closed is closed: no page that goes on listening. The link to the gateway needs no window.
    onClosed: () => {
      if (quitting) return;
      if (!isLinked()) {
        if (!settingsWindow.isOpen()) app.quit();
      } else if (!settings.values.toldOfTray) {
        settings.update({ toldOfTray: true });
        new Notification({ title: "StarlingAI", body: say("inTray") }).show();
      }
    },
    onTitle: (title) => { productName = title.split(" · ").at(-1)?.trim() || "StarlingAI"; },
  });
  const settingsWindow = new SettingsWindow({ title: say("settingsTitle"), onClosed: () => { if (!quitting && !mainWindow.isOpen() && !isLinked()) app.quit(); } });
  const bar = new Bar({ display: () => display.display() });
  const aside = new Aside(() => mainWindow.asideOn(display.display().id));

  const openMain = () => (settings.values.gateway ? mainWindow.open() : settingsWindow.open());

  // ── This computer ──────────────────────────────────────────────────────────

  const computer = new Computer({
    settings, screen: display, input, runCommand, log, clipboard: { readText: () => clipboard.readText(), writeText: (text) => clipboard.writeText(text) },
    makeRoom: () => aside.makeRoom(),
    own: () => ({ ownPids: new Set([process.pid, ...app.getAppMetrics().map(({ pid }) => pid)]), ownTitles: ["StarlingAI", productName] }),
  });
  computer.on("activity", () => {
    const { onScreen, commands } = computer.activity;
    if (!onScreen) aside.done();
    const { stopped } = settings.values;
    if (stopped || (!onScreen && commands.length === 0)) {
      bar.hide(() => globalShortcut.unregister(STOP_KEY), { now: stopped });
    } else {
      const key = globalShortcut.isRegistered(STOP_KEY) || globalShortcut.register(STOP_KEY, stopAll);
      const command = commands.at(-1)?.split("\n")[0];
      bar.show({
        language, what: command === undefined ? say("barScreen") : `${say("barCommand")}: ${command}`,
        stop: key ? say("barStopKey") : say("barStop"),
      });
    }
    refresh();
  });
  computer.on("changed", () => {
    if (settings.values.stopped) link?.sayStopped();
    else link?.sayHello();
    refresh();
  });

  function stopAll() {
    computer.stop();
    // How to go on is in there.
    settingsWindow.open({ inactive: true });
  }

  function connect() {
    link?.stop();
    link = null;
    const { gateway, computer: linked } = settings.values;
    const key = settings.key();
    keyLost = linked !== undefined && key === undefined;
    if (gateway && linked && key) {
      link = new Link({
        address: gateway, key,
        introduce: () => ({ appVersion: app.getVersion(), abilities: settings.values.abilities, stopped: settings.values.stopped }),
        handle: (method, params, signal) => computer.handle(method, params, signal),
      });
      link.on("state", refresh);
      link.on("lost", () => computer.endAll());
      link.start();
    }
    refresh();
  }

  const linking = new Linking({
    settings, request: fetch, say, linked: isLinked,
    platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux",
    confirm: async ({ message, detail, yes, about }) => {
      // On top of the window it is about: behind it, nobody would find it.
      const parent = (about === "page" ? mainWindow : settingsWindow).window;
      const question = { type: /** @type {const} */ ("question"), message, detail, buttons: [yes, say("linkNo")], defaultId: 1, cancelId: 1, noLink: true, title: "StarlingAI" };
      const { response } = await (parent ? dialog.showMessageBox(parent, question) : dialog.showMessageBox(question));
      return response === 0;
    },
  });

  /** @param {{ code: unknown, name: string, asked?: boolean }} request */
  async function linkWith(request) {
    const outcome = await linking.link(request);
    if (outcome.ok) {
      log.add("linked", settings.values.gateway);
      connect();
    }
    return outcome;
  }

  // ── What the pages may ask for ─────────────────────────────────────────────

  let asking = false;
  /** @type {Record<string, (value: any) => unknown>} */
  const forPages = {
    computer: () => ({ linked: isLinked(), ...(isLinked() ? { id: settings.values.computer?.id } : {}), name: computerName() }),
    link: async (code) => {
      // One question at a time, however often a page asks.
      if (asking) return { ok: false, error: say("cancelled") };
      asking = true;
      try {
        return await linkWith({ code, name: hostname(), asked: true });
      } finally {
        asking = false;
      }
    },
    openSettings: () => settingsWindow.open(),
    needsYou: () => aside.needed(),
  };
  ipcMain.handle("page", (event, action, value) => {
    const { senderFrame } = event;
    const allowed = senderFrame && senderFrame.parent === null && mainWindow.shows(event.sender) && originOf(senderFrame.url) === settings.values.gateway && settings.values.gateway !== undefined;
    if (!allowed || !Object.hasOwn(forPages, action)) throw new Error("Not for this page.");
    return forPages[action](value);
  });

  const starts = autostart(app);
  /** @type {Record<string, (value: any) => unknown>} */
  const forOwnWindow = {
    state,
    choose: async (typed) => {
      const outcome = await linking.choose(typed);
      if (!outcome.ok) return outcome;
      connect();
      const { gateway } = settings.values;
      if (gateway && isOpenOnTheNetwork(gateway) && gateway !== treatedAsSecure) {
        again();
        return outcome;
      }
      mainWindow.open({ reload: true });
      return outcome;
    },
    link: ({ code, name }) => linkWith({ code, name: String(name ?? "").trim() || hostname() }),
    unlink: async () => {
      if (!(await linking.confirm({ message: say("unlinkQuestion"), detail: say("unlinkHint"), yes: say("unlinkYes"), about: "settings" }))) return { done: false };
      computer.endAll();
      const told = await linking.unlink();
      log.add("unlinked");
      connect();
      return { done: true, told };
    },
    ability: ({ ability, on }) => {
      if (!["screen", "input", "commands"].includes(ability)) return;
      settings.update({ abilities: { ...settings.values.abilities, [ability]: on === true } });
      log.add("ability", `${say(/** @type {import("./texts.mjs").TextName} */ (`ability_${ability}`))}: ${on === true ? "✓" : "✗"}`);
      computer.abilitiesChanged();
      link?.sayHello();
      refresh();
    },
    display: (id) => {
      settings.update({ displayId: Number(id) });
      // A picture of one display and clicks on another do not go together.
      computer.displayChanged();
      refresh();
    },
    autostart: (on) => {
      starts?.set(on === true);
      refresh();
    },
    stop: stopAll,
    allow: () => computer.allow(),
    open: openMain,
    showLog: () => shell.showItemInFolder(log.file),
  };
  ipcMain.handle("own", (event, action, value) => {
    const fromBar = bar.shows(event.sender);
    if (!settingsWindow.shows(event.sender) && !(fromBar && (action === "stop" || action === "state"))) throw new Error("Not for this page.");
    if (fromBar && action === "state") return bar.state;
    if (!Object.hasOwn(forOwnWindow, action)) throw new Error(`Unknown: ${String(action)}`);
    return forOwnWindow[action](value);
  });

  /** @returns {Promise<State>} */
  async function state() {
    const { values } = settings;
    const linked = isLinked();
    return {
      language, texts: ALL_TEXTS[language], version: app.getVersion(), name: computerName(), gateway: values.gateway,
      openNetwork: values.gateway !== undefined && isOpenOnTheNetwork(values.gateway),
      linked, link: linkState(), stopped: values.stopped && linked, abilities: values.abilities,
      ...(linked && values.abilities.screen ? { problem: await display.unavailable() } : {}),
      displays: screen.getAllDisplays().map((each, index) => ({
        id: each.id,
        label: `${index + 1}: ${each.label || "–"} (${each.size.width} × ${each.size.height}${each.id === screen.getPrimaryDisplay().id ? `, ${say("displayMain")}` : ""})`,
      })),
      display: display.display().id,
      ...(starts ? { autostart: starts.on() } : {}),
      log: log.last(60),
    };
  }

  // ── Tray and menu ──────────────────────────────────────────────────────────

  const tray = new Tray(nativeImage.createFromPath(join(here, "ui", "tray.png")));
  tray.setToolTip("StarlingAI");
  tray.on("click", openMain);

  /** Everything that shows a state: tray, settings window. */
  function refresh() {
    const { stopped } = settings.values;
    const linked = isLinked();
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: say("open"), click: openMain },
      { label: say("settings"), click: () => settingsWindow.open() },
      { type: "separator" },
      { label: say(/** @type {import("./texts.mjs").TextName} */ (stopped && linked ? "stoppedShort" : `state_${linkState()}`)), enabled: false },
      ...(linked ? [stopped ? { label: say("allowAgain"), click: () => computer.allow() } : { label: say("stopAll"), click: stopAll }] : []),
      { type: "separator" },
      { label: say("quit"), click: () => app.quit() },
    ]));
    if (settingsWindow.isOpen()) void state().then((now) => settingsWindow.tell(now));
  }

  // Its accelerators work while the bar itself is hidden (Alt shows it).
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "StarlingAI",
      submenu: [
        { label: say("open"), click: openMain },
        { label: say("settings"), accelerator: "CommandOrControl+,", click: () => settingsWindow.open() },
        { type: "separator" },
        { label: say("quit"), accelerator: "CommandOrControl+Q", click: () => app.quit() },
      ],
    },
    {
      label: say("view"),
      submenu: [
        { role: "reload", label: say("reload") },
        { type: "separator" },
        { role: "resetZoom", label: say("zoomReset") }, { role: "zoomIn", label: say("zoomIn") }, { role: "zoomOut", label: say("zoomOut") },
        { role: "togglefullscreen", label: say("fullscreen") },
        ...(app.isPackaged ? [] : [{ role: /** @type {const} */ ("toggleDevTools") }]),
      ],
    },
  ]));

  // ── From start to end ──────────────────────────────────────────────────────

  app.on("second-instance", openMain);
  app.on("activate", openMain);
  // Kept alive by the tray. What ends the app is said where a window closes.
  app.on("window-all-closed", () => { /* see onClosed */ });
  powerMonitor.on("resume", () => link?.retryNow());
  screen.on("display-removed", refresh);
  screen.on("display-added", refresh);

  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    link?.stop();
    computer.endAll();
    void computer.idle(QUIT_MS).then(() => {
      input.close();
      globalShortcut.unregisterAll();
      app.exit(0);
    });
  });

  /** Start once more: the browser part reads some settings only at its start. */
  function again() {
    app.relaunch({
      args: [...process.argv.slice(1).filter((argument) => argument !== IN_BACKGROUND), "--settings"],
      // An AppImage is mounted somewhere else at every start.
      ...(process.env["APPIMAGE"] ? { execPath: process.env["APPIMAGE"] } : {}),
    });
    app.quit();
  }

  connect();
  if (!settings.values.gateway) settingsWindow.open();
  else if (!process.argv.includes(IN_BACKGROUND)) openMain();
  if (process.argv.includes("--settings")) settingsWindow.open();
}

/** The connection to the gateway goes through Node, which knows only its own list of authorities; a
 *  gateway at home or in a company often has a certificate of an authority only the system knows. */
function trustTheSystemsCertificates() {
  try {
    tls.setDefaultCACertificates([...tls.getCACertificates("default"), ...tls.getCACertificates("system")]);
  } catch (error) {
    console.error("The system's certificates could not be read:", error);
  }
}
