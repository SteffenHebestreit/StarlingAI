// @ts-check
/**
 * StarlingAI on the desktop: next to the clock, from where the assistant comes as a figure when there is
 * something new or it is called; a window with the gateway's stage, for more room; and this computer linked
 * with the gateway, so that the assistant can work on it from wherever the person talks to it.
 *
 * What is decided about the link is decided here and in computer.mjs, by switches in the app's own
 * window. A page of the gateway can ask for something through preload-page.cjs, and gets no further.
 */
import { app, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, safeStorage, screen, session, shell, Tray } from "electron";
import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";
import { isOpenOnTheNetwork } from "./address.mjs";
import { startAgain } from "./again.mjs";
import { Aside } from "./aside.mjs";
import { autostart, IN_BACKGROUND } from "./autostart.mjs";
import { withDot } from "./badge.mjs";
import { runCommand } from "./commands.mjs";
import { Companion } from "./companion.mjs";
import { Computer } from "./computer.mjs";
import { Ear, knowEar } from "./ear.mjs";
import { LinuxInput } from "./input/linux.mjs";
import { WindowsInput } from "./input/windows.mjs";
import { Link } from "./link.mjs";
import { Linking } from "./linking.mjs";
import { LockedScreen } from "./locked.mjs";
import { ActivityLog } from "./log.mjs";
import { Microphones } from "./microphones.mjs";
import { originOf } from "./navigation.mjs";
import { Notices } from "./notices.mjs";
import { DisplayScreen } from "./screen.mjs";
import { Settings } from "./settings.mjs";
import { SignInNotice } from "./signin.mjs";
import { StopKey } from "./stopkey.mjs";
import { systemName } from "./system.mjs";
import { ALL_TEXTS, languageOf, settingsTexts, textsIn } from "./texts.mjs";
import { LinuxUpdates } from "./updates/linux.mjs";
import { WindowsUpdates } from "./updates/windows.mjs";
import { refusalOf, SENSITIVITY, WakeWord, wordOf } from "./wakeword.mjs";
import { figureHere, onWayland, unusedFor, X11_ARGUMENT } from "./wayland.mjs";
import { Bar, CompanionWindow, guardSession, MainWindow, SettingsWindow } from "./windows.mjs";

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
 * @property {string} [owner] whose assistant uses this computer, where the gateway says it
 * @property {import("./link.mjs").LinkState | "keyLost"} link
 * @property {boolean} stopped
 * @property {import("./settings.mjs").Abilities} abilities
 * @property {Computer["updateMode"]} updateMode
 * @property {boolean} updatesAllowable whether they can be allowed here without the system asking each time
 * @property {string} [problem] what does not work here: the screen, or saving
 * @property {boolean} stopKey whether the stop key can be had here
 * @property {{ id: number, label: string }[]} displays
 * @property {number} display
 * @property {boolean} companion the figure is switched on
 * @property {boolean} companionPossible
 * @property {boolean} quiet
 * @property {boolean} callKey whether the key that calls it can be had here
 * @property {{ on: boolean, word: string, sensitivity: string, state: import("./wakeword.mjs").WakeState, called?: { at: number, inVain: boolean } }} wake the word that calls it
 * @property {boolean} [autostart] missing where it cannot be set
 * @property {import("./log.mjs").Entry[]} log
 */

const here = dirname(fileURLToPath(import.meta.url));
const PARTITION = "persist:gateway";
const CALL_KEY = "CommandOrControl+Shift+F11";
const INSECURE_ORIGIN_SWITCH = "unsafely-treat-insecure-origin-as-secure";
/** Commands get this long to end before the app does, and a page to say whether something on it is not saved. */
const QUIT_MS = 3_000;

app.setName("StarlingAI");
app.setAppUserModelId("starlingai.desktop");
// One folder for good: whoever signs in or links here does so once.
app.setPath("userData", process.env["SAI_DESKTOP_DATA"] || join(app.getPath("appData"), "StarlingAI"));

const starts = autostart(app);
// Also by one that ends at once: the version before this one may still be running, and its file be gone.
starts?.renew();

if (app.requestSingleInstanceLock()) {
  try {
    run();
  } catch (error) {
    fail(error);
  }
} else app.quit();

/** Before the app is ready, Linux shows no box, and nobody would learn why nothing comes. @param {unknown} error */
function fail(error) {
  console.error(error);
  void app.whenReady().then(() => {
    dialog.showErrorBox("StarlingAI", String(error instanceof Error ? error.stack : error));
    app.exit(1);
  });
}

function run() {
  const folder = app.getPath("userData");
  const settings = new Settings(join(folder, "settings.json"), safeStorage);
  if (settings.values.companion !== false && figureHere(process.argv) === "startAgain") {
    startAgain(app, [...process.argv.slice(1), X11_ARGUMENT]);
    app.exit(0);
    return;
  }
  const log = new ActivityLog(join(folder, "activity.jsonl"));

  // A browser gives the microphone to an unencrypted page only on this computer itself. The person
  // confirmed the address; it has to be known before the browser part starts.
  const { gateway } = settings.values;
  const treatedAsSecure = gateway && isOpenOnTheNetwork(gateway) ? gateway : undefined;
  if (treatedAsSecure) app.commandLine.appendSwitch(INSECURE_ORIGIN_SWITCH, treatedAsSecure);
  knowEar();

  app.whenReady().then(() => start({ settings, log, treatedAsSecure })).catch(fail);
}

/** @param {{ settings: Settings, log: ActivityLog, treatedAsSecure: string | undefined }} parts */
function start({ settings, log, treatedAsSecure }) {
  const language = languageOf(app.getLocale());
  const say = textsIn(language);
  trustTheSystemsCertificates();

  const helpers = join(app.isPackaged ? process.resourcesPath : join(here, ".."), "helpers");
  const input = process.platform === "win32" ? new WindowsInput(join(helpers, "input-windows.ps1")) : new LinuxInput();
  const display = new DisplayScreen(() => settings.values.displayId);
  const updates = process.platform === "win32"
    ? new WindowsUpdates({
      script: join(helpers, "updates-windows.ps1"), kept: join(app.getPath("userData"), "updates"),
      openSettings: () => shell.openExternal("ms-settings:windowsupdate"),
    })
    : new LinuxUpdates({ own: app.isPackaged ? join(process.resourcesPath, "updates") : join(helpers, "updates") });

  /** @type {Link | null} */ let link = null;
  let quitting = false;
  /** The app closes its windows. What that means otherwise does not count: nobody is told that it goes on, and the figure does not take their place. */ let leaving = false;
  /** With what it starts once more after its end. @type {string[] | undefined} */ let next;
  /** The system does not open the stored key: another account's folder, a new key store. */ let keyLost = false;

  const linkState = () => (keyLost ? "keyLost" : link?.state ?? "off");
  settings.onSaved = () => {
    if (!settings.saved) new Notification({ title: "StarlingAI", body: say("unsaved") }).show();
    refresh();
  };
  // A Wayland desktop says yes to a key and may still ask the person first, or not deliver it.
  const mayHaveKeys = !onWayland();
  const stopKey = new StopKey({ keys: globalShortcut, onPress: stopAll, possible: mayHaveKeys });
  const isLinked = () => Boolean(settings.values.computer) && !["unlinked", "keyLost"].includes(linkState());
  const computerName = () => settings.values.computer?.name ?? hostname();

  // ── Windows ────────────────────────────────────────────────────────────────

  const gatewaySession = session.fromPartition(PARTITION);
  const figure = figureHere(process.argv);
  const companionOn = () => settings.values.companion !== false && figure === "possible";
  /** And there is a gateway it comes from. */
  const figureOn = () => companionOn() && settings.values.gateway !== undefined;
  /** What is new at the gateway is brought by the figure. */
  const figureTells = () => companionOn() && companion.signedIn === true;
  guardSession(gatewaySession, {
    gateway: () => settings.values.gateway,
    figureTells,
    inSight: (contents) => !lockedScreen.now && (!companionWindow.shows(contents) || companion.inSight),
  });

  const mainWindow = new MainWindow({
    partition: PARTITION, language, say,
    gateway: () => settings.values.gateway,
    onFocus: windowChanged,
    // Once they have said that they leave, the figure does not come back for the last moments.
    onAsking: () => { if (mainWindow.asks || !leaving) companion.update(); },
    // Closed is closed: neither the link to the gateway nor the figure needs this window.
    onClosed: () => {
      if (quitting || leaving) return;
      companion.update();
      if (!goesOn()) {
        if (!settingsWindow.isOpen() && !mainWindow.isOpen()) app.quit();
      } else if (!settings.values.toldOfTray) {
        settings.update({ toldOfTray: true });
        new Notification({ title: "StarlingAI", body: say(companionOn() ? "inTrayFigure" : "inTray") }).show();
      }
    },
  });
  /** @type {SettingsWindow} */
  const settingsWindow = new SettingsWindow({
    title: say("settingsTitle"),
    onClosed: () => { if (!quitting && !mainWindow.isOpen() && !goesOn()) app.quit(); },
    // Closed as the app ends, it leaves its place to nobody.
    onPlace: () => { if (!quitting) companion.update(); },
    figureAt: () => (figureOn() ? companion.place : undefined),
  });
  const bar = new Bar({ display: () => display.display() });
  const aside = new Aside(() => mainWindow.asideOn(display.display().id));

  const companionWindow = new CompanionWindow({
    partition: PARTITION, say, gateway: () => settings.values.gateway,
    onGone: (how) => companion.gone(how), onTouched: () => companion.touched(), onClose: () => companion.leave(),
  });
  const companion = new Companion({
    face: companionWindow,
    areaAt: (near) => (near ? screen.getDisplayNearestPoint(near) : screen.getPrimaryDisplay()).workArea,
    inTheWay: (bounds) => screen.getDisplayMatching(bounds).id === display.display().id,
    covers: (bounds) => mainWindow.asks || settingsWindow.isUnder(bounds),
    locked: () => lockedScreen.now,
    kept: () => settings.values.figure, keep: (place) => settings.update({ figure: place }),
    quiet: () => settings.values.quiet === true,
    windowInFront: () => mainWindow.inFront(),
    openWindow: (at) => mainWindow.open({ at }),
    onState: () => {
      signInNotice.update(companion.signedIn);
      wakeWord.update();
      tellBar();
      refresh();
    },
  });
  const lockedScreen = new LockedScreen({
    monitor: powerMonitor,
    onChange: () => {
      companion.update();
      wakeWord.update();
      mainWindow.tellLocked(lockedScreen.now);
      if (lockedScreen.now) computer.screenLocked();
      refresh();
    },
  });
  const microphones = new Microphones(() => {
    wakeWord.update();
    refresh();
  });
  const ear = new Ear({ onEvent: (event) => void wakeWord.told(event) });
  const wakeWord = new WakeWord({
    ear, values: () => settings.values,
    possible: figureOn, signedIn: () => companion.signedIn, inSight: () => companion.inSight, talking: () => microphones.inUse, locked: () => lockedScreen.now,
    call: (word) => companion.call({ word }), onState: refresh,
  });
  const notices = new Notices({ create: (what) => new Notification(what), onClick: () => openMain() });
  const signInNotice = new SignInNotice({
    notNow: () => mainWindow.inFront() || settings.values.quiet === true,
    tell: () => notices.show({ message: say("signedOut") }),
  });

  /** The app's window came to the front, or is there no longer. */
  function windowChanged() {
    if (leaving) return;
    companion.update();
    signInNotice.update(companion.signedIn);
  }

  /** Without a window the app has something to do all the same. */
  const goesOn = () => isLinked() || figureOn();
  const openMain = () => (settings.values.gateway ? mainWindow.open() : settingsWindow.open());

  let callKey = false;
  /** The figure is switched on or off, or lives at another gateway now. */
  function companionChanged() {
    globalShortcut.unregister(CALL_KEY);
    const on = figureOn();
    callKey = on && mayHaveKeys && globalShortcut.register(CALL_KEY, comeHere);
    if (on) companionWindow.open();
    else {
      companionWindow.close();
      companion.gone({ away: true });
    }
    wakeWord.update();
    refresh();
  }
  /** Somebody asks for the assistant. Without a figure, or before they are signed in, that is the window. */
  async function comeHere() {
    if (!companionOn() || !(await companion.call())) openMain();
  }

  // ── This computer ──────────────────────────────────────────────────────────

  const computer = new Computer({
    settings, screen: display, input, runCommand, updates, log, clipboard: { readText: () => clipboard.readText(), writeText: (text) => clipboard.writeText(text) },
    makeRoom: async () => { await Promise.all([companion.makeRoom(), aside.makeRoom()]); },
    own: () => ({ ownPids: new Set([process.pid, ...app.getAppMetrics().map(({ pid }) => pid)]), ownTitles: ["StarlingAI", settings.values.product ?? ""] }),
  });
  /** What is done here just now, in words; nothing, after a stop. */
  const doneHere = () => {
    const { onScreen, commands, asked, updating, restartsAt } = computer.activity;
    if (settings.values.stopped) return undefined;
    if (restartsAt !== undefined) return say("barRestart", { seconds: String(Math.max(0, Math.ceil((restartsAt - Date.now()) / 1000))) });
    if (asked) return say("barAsked");
    if (commands.length > 0) return `${say("barCommand")}: ${commands.at(-1)?.split("\n")[0]}`;
    if (onScreen) return say("barScreen");
    return updating && `${say("barUpdates")}${updating.percent ? ` (${updating.percent} %)` : ""}`;
  };
  /** @type {NodeJS.Timeout | undefined} */ let counting;
  function tellBar() {
    const what = doneHere();
    clearTimeout(counting);
    if (!what) return;
    bar.show({ language, what, listens: companion.listensUnseen ? say("barListens") : "", stop: stopKey.had ? say("barStopKey") : say("barStop") });
    if (computer.activity.restartsAt !== undefined) counting = setTimeout(tellBar, 1_000);
  }
  computer.on("activity", () => {
    // Somebody else who is signed in here can have begun them.
    updates.follow();
    if (!computer.activity.onScreen) {
      aside.done();
      companion.done();
    }
    if (doneHere()) {
      stopKey.take();
      tellBar();
    } else bar.hide(() => stopKey.giveBack(), { now: settings.values.stopped });
    refresh();
  });
  computer.on("keys", (keys) => stopKey.pressing(keys));
  computer.on("changed", () => {
    if (settings.values.stopped) link?.sayStopped();
    else link?.sayHello();
    refresh();
  });

  /** @param {string} detail */
  const noRestart = (detail) => notices.show({ message: say("restartFailed", { detail }) });
  computer.on("no-restart", (/** @type {"restartUpdates" | "restartOthers"} */ why) => noRestart(say(why)));
  computer.on("restart", () => {
    // With /f, as the person approved it: a program with something unsaved would hold it up on Windows, once this app has ended already.
    const [program, args] = /** @type {[string, string[]]} */ (process.platform === "win32" ? ["shutdown", ["/r", "/f", "/t", "0"]] : ["systemctl", ["reboot"]]);
    execFile(program, args, (error, _, told) => { if (error) noRestart(told.trim() || error.message); });
    computer.emit("activity");
  });

  updates.on("progress", tellBar);
  updates.on("ended", (run) => {
    const { state, total, failed = [], restart, detail } = /** @type {import("./updates/following.mjs").Run} */ (run);
    log.add("updates-ended", [state, failed.join(" "), detail].filter(Boolean).join(": "));
    const how = state === "done" ? say("updatesDone", { count: String(total) }) : say(state === "interrupted" ? "updatesCutOff" : "updatesFailed");
    // The gateway writes it into the chat, and the figure brings that. Once is enough.
    if (link?.state !== "online" || !figureTells()) notices.show({ id: "updates", message: restart?.needed ? `${how} ${say("updatesRestart")}` : how });
    link?.sayUpdated();
    computer.emit("activity");
  });

  /**
   * Updates without the password are for the gateway there was when somebody here allowed them, and for as long as that switch is on.
   * Whatever ends it, the system is told as well: every program of this account could go on having them installed otherwise.
   */
  async function keepPermission() {
    const { computer: linked, abilities } = settings.values;
    if (linked && link?.state !== "unlinked" && abilities.updates && abilities.updatesUnasked) return;
    if (abilities.updatesUnasked) settings.update({ abilities: { ...abilities, updatesUnasked: false } });
    if (!(await updates.disallow())) notices.show({ id: "updates-allowed", message: say("updatesStillAllowed") });
  }

  function stopAll() {
    if (updates.last?.state === "running") notices.show({ id: "updates", message: say("updatesGoOn") });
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
        introduce: () => ({ appVersion: app.getVersion(), system: systemName(), abilities: computer.abilities, stopped: settings.values.stopped, stoppedAt: settings.values.stoppedAt }),
        handle: (method, params, signal) => computer.handle(method, params, signal),
      });
      link.on("state", (now) => {
        if (now === "online") void linking.learnName();
        // It was removed on the page.
        if (now === "unlinked") void keepPermission();
        refresh();
      });
      link.on("lost", () => computer.endAll());
      link.start();
    }
    void keepPermission();
    refresh();
  }

  const linking = new Linking({
    settings, request: fetch, say, linked: isLinked,
    platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux", updates: updates.possible,
    confirm: ({ about, ...what }) => mainWindow.confirm(what, (about === "page" ? mainWindow : settingsWindow).window),
    disconnect: () => {
      link?.stop();
      computer.endAll();
    },
    leave,
  });

  /** @param {{ code: unknown, name: string, asked?: boolean }} request */
  async function linkWith(request) {
    const outcome = await linking.link(request);
    if (outcome.ok) {
      const { gateway, computer: linked } = settings.values;
      log.add("linked", linked?.owner ? `${gateway} (${linked.owner})` : gateway);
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
    notify: (what) => notices.show(what),
  };
  /** The page itself, and one of the gateway's. @param {Electron.IpcMainInvokeEvent} event */
  const ofGateway = ({ senderFrame }) => Boolean(senderFrame) && senderFrame?.parent === null && settings.values.gateway !== undefined && originOf(senderFrame.url) === settings.values.gateway;
  ipcMain.handle("page", (event, action, value) => {
    // The figure's page is always there, seen or not: it gets no further than its own matters.
    if (ofGateway(event) && companionWindow.shows(event.sender) && action === "needsYou") return companion.needed();
    if (ofGateway(event) && (companionWindow.shows(event.sender) || mainWindow.shows(event.sender)) && action === "microphone") return microphones.tell(event.sender, value === true);
    if (!ofGateway(event) || !mainWindow.shows(event.sender) || !Object.hasOwn(forPages, action)) throw new Error("Not for this page.");
    return forPages[action](value);
  });
  ipcMain.handle("companion", (event, action, value) => {
    if (!ofGateway(event) || !companionWindow.shows(event.sender)) throw new Error("Not for this page.");
    if (action === "idle") return unusedFor(powerMonitor, lockedScreen.now);
    if (action === "heard") return wakeWord.heard();
    if (!Object.hasOwn(companion.forPage, action)) throw new Error("Not for this page.");
    return companion.forPage[action](value);
  });

  /** @param {keyof import("./settings.mjs").Abilities} ability @param {boolean} on */
  function setAbility(ability, on) {
    settings.update({ abilities: { ...settings.values.abilities, [ability]: on } });
    log.add("ability", `${say(/** @type {import("./texts.mjs").TextName} */ (`ability_${ability}`))}: ${on ? "✓" : "✗"}`);
    void keepPermission();
    computer.abilitiesChanged();
    link?.sayHello();
    refresh();
  }

  let wantsFigure = false;
  /** @type {Record<string, (value: any) => unknown>} */
  const forOwnWindow = {
    state,
    choose: async (typed) => {
      const outcome = await linking.choose(typed);
      if (!outcome.ok) {
        if (outcome.left) mainWindow.open();
        return outcome;
      }
      connect();
      const { gateway } = settings.values;
      if (gateway && isOpenOnTheNetwork(gateway) && gateway !== treatedAsSecure) {
        again();
        return outcome;
      }
      companionChanged();
      mainWindow.open();
      return outcome;
    },
    keep: () => linking.giveUp(),
    link: ({ code, name }) => linkWith({ code, name: String(name ?? "").trim() || hostname() }),
    unlink: async () => {
      if (!(await linking.confirm({ message: say("unlinkQuestion"), detail: say("unlinkHint"), yes: say("unlinkYes"), about: "settings" }))) return { done: false };
      const told = linking.unlink();
      log.add("unlinked");
      // The gateway can take its time to answer. Here it holds at once.
      connect();
      return { done: true, told: await told };
    },
    ability: ({ ability, on }) => {
      if (["screen", "input", "commands", "updates"].includes(ability)) setAbility(ability, on === true);
    },
    updatesUnasked: async (on) => {
      const { computer: linked } = settings.values;
      const outcome = on === true ? await updates.allow() : undefined;
      // While the system asked, this computer can have been linked anew. Whatever else ends it is looked after there.
      if (on !== true || (outcome === "allowed" && settings.values.computer === linked)) setAbility("updatesUnasked", on === true);
      else void keepPermission();
      return outcome === "refused" ? { error: say("updatesNotAllowed") } : {};
    },
    display: (id) => {
      settings.update({ displayId: Number(id) });
      displaysChanged();
    },
    companion: async (on) => {
      wantsFigure = on === true;
      const anew = wantsFigure && figure === "startAgain";
      if (anew) {
        const left = await leave();
        // They switched it off again while they were asked.
        if (left && !wantsFigure) mainWindow.open();
        // Whoever stays, to save something first, has not switched it on.
        if (!left || !wantsFigure) return refresh();
      }
      settings.update({ companion: wantsFigure });
      if (anew) again();
      else companionChanged();
    },
    quiet: setQuiet,
    wakeWord: (on) => setWake({ wakeWord: on === true }),
    wakePhrase: (typed) => {
      const refused = refusalOf(typed);
      if (refused) return { ok: false, error: say(refused) };
      const word = wordOf(typed);
      setWake({ wakePhrase: word });
      return { ok: true, word };
    },
    wakeSensitivity: (how) => { if (Object.hasOwn(SENSITIVITY, how)) setWake({ wakeSensitivity: how }); },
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
    const reason = display.reason();
    const problem = settings.saved ? linked && values.abilities.screen && reason : "unsaved";
    return {
      language, texts: settingsTexts(language), version: app.getVersion(), name: computerName(), gateway: values.gateway,
      openNetwork: values.gateway !== undefined && isOpenOnTheNetwork(values.gateway),
      linked, link: linkState(), stopped: values.stopped && linked, abilities: values.abilities, updateMode: computer.updateMode, updatesAllowable: updates.allows,
      ...(linked && values.computer?.owner ? { owner: values.computer.owner } : {}),
      ...(problem ? { problem: say(problem) } : {}), stopKey: stopKey.had,
      displays: [
        ...screen.getAllDisplays().map((each, index) => ({
          id: each.id,
          label: `${index + 1}: ${each.label || "–"} (${each.size.width} × ${each.size.height}${each.id === screen.getPrimaryDisplay().id ? `, ${say("displayMain")}` : ""})`,
        })),
        ...(reason === "displayMissing" && values.displayId !== undefined ? [{ id: values.displayId, label: say("displayGone") }] : []),
      ],
      display: reason === "displayMissing" ? values.displayId ?? 0 : display.display().id,
      companion: values.companion !== false && figure !== "impossible", companionPossible: figure !== "impossible", quiet: values.quiet === true, callKey,
      wake: { on: wakeWord.on, word: wakeWord.word, sensitivity: values.wakeSensitivity ?? "middle", state: wakeWord.state, called: wakeWord.called },
      ...(starts ? { autostart: starts.on() } : {}),
      log: log.last(60),
    };
  }

  // ── Tray and menu ──────────────────────────────────────────────────────────

  const icon = nativeImage.createFromPath(join(here, "ui", "tray.png"));
  const iconWithNews = nativeImage.createEmpty();
  for (const scaleFactor of icon.getScaleFactors()) {
    const buffer = withDot(icon.toBitmap({ scaleFactor }));
    const side = Math.sqrt(buffer.length / 4);
    iconWithNews.addRepresentation({ scaleFactor, width: side, height: side, buffer });
  }
  const tray = new Tray(icon);
  tray.on("click", comeHere);
  let shownNews = "";

  /** @param {unknown} on */
  function setQuiet(on) {
    settings.update({ quiet: on === true });
    companion.update();
    signInNotice.update(companion.signedIn);
    refresh();
  }

  /** @param {Partial<import("./settings.mjs").Values>} change */
  function setWake(change) {
    settings.update(change);
    wakeWord.update();
    refresh();
  }

  let shownPlace = display.where;
  /** A picture of one display and clicks on another do not go together: what was begun on the one before ends. */
  function displaysChanged() {
    const now = display.where;
    if (now !== shownPlace) computer.displayChanged();
    shownPlace = now;
    companion.standAgain();
    refresh();
  }

  /** Everything that shows a state: tray, settings window. */
  function refresh() {
    const { stopped } = settings.values;
    const linked = isLinked();
    const { unread } = companion;
    const withFigure = figureOn();
    const signedOut = withFigure && companion.signedIn === false;
    const news = signedOut ? say("signedOutShort") : unread > 0 ? say("news", { count: String(unread) }) : "StarlingAI";
    if (news !== shownNews) {
      shownNews = news;
      tray.setImage(signedOut || unread > 0 ? iconWithNews : icon);
      tray.setToolTip(news);
    }
    tray.setContextMenu(Menu.buildFromTemplate([
      ...(signedOut ? [{ label: say("signIn"), click: openMain }, { type: /** @type {const} */ ("separator") }] : []),
      ...(withFigure ? [{ label: `${say("call")}${callKey ? ` (${say("callKey")})` : ""}`, click: () => { void comeHere(); } }] : []),
      { label: say("open"), click: openMain },
      ...(withFigure ? [
        { label: say("quiet"), type: /** @type {const} */ ("checkbox"), checked: settings.values.quiet === true, click: () => setQuiet(settings.values.quiet !== true) },
        { label: say("listenFor", { word: wakeWord.word }), type: /** @type {const} */ ("checkbox"), checked: wakeWord.on, click: () => setWake({ wakeWord: !wakeWord.on }) },
      ] : []),
      { label: say("settings"), click: () => settingsWindow.open() },
      { type: "separator" },
      { label: say(/** @type {import("./texts.mjs").TextName} */ (stopped && linked ? "stoppedShort" : `state_${linkState()}`)), enabled: false },
      ...(linked ? [stopped ? { label: say("allowAgain"), click: () => computer.allow() } : { label: say("stopAll"), click: stopAll }] : []),
      { type: "separator" },
      { label: say("quit"), click: () => { void quit(); } },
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
        { label: say("quit"), accelerator: "CommandOrControl+Q", click: () => { void quit(); } },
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

  app.on("second-instance", comeHere);
  app.on("activate", comeHere);
  // Kept alive by the tray. What ends the app is said where a window closes.
  app.on("window-all-closed", () => { /* see onClosed */ });
  powerMonitor.on("resume", () => {
    link?.retryNow();
    wakeWord.again();
  });
  screen.on("display-removed", displaysChanged);
  screen.on("display-added", displaysChanged);
  screen.on("display-metrics-changed", displaysChanged);

  /** The pages of the gateway go. @returns {Promise<boolean>} false: the person wants to save something on them first */
  async function leave() {
    if (leaving) return false;
    leaving = true;
    const left = await mainWindow.close(QUIT_MS);
    leaving = false;
    if (!left) windowChanged();
    return left;
  }

  /** The person ends the app. Where they stay, nothing has ended yet. @param {string[]} [args] with these it starts once more */
  async function quit(args) {
    if (quitting || !(await leave())) return;
    next = args;
    app.quit();
  }

  // The system comes in here as well, at the end of a session: it is not kept waiting by a question.
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    // Otherwise it would come once more: the window that told the same is gone, and no work holds it back.
    companionWindow.close();
    link?.stop();
    computer.endAll();
    settings.save();
    void Promise.all([computer.idle(QUIT_MS), settingsWindow.close(QUIT_MS)]).then(() => {
      input.close();
      globalShortcut.unregisterAll();
      if (next) startAgain(app, next);
      app.exit(0);
    });
  });

  const again = () => quit([...process.argv.slice(1).filter((argument) => argument !== IN_BACKGROUND), "--settings"]);

  connect();
  if (updates.last?.state === "running") computer.emit("activity");
  companionChanged();
  if (!settings.values.gateway) settingsWindow.open();
  else if (!process.argv.includes(IN_BACKGROUND)) void comeHere();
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
