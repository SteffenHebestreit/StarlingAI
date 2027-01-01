// @ts-check
/** The app as a whole: what its parts do together when a window closes, a page breaks down, or the computer is locked. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { WebSocketServer } from "ws";
import { back, end, GATEWAY, settled, start, tick } from "./life.mjs";

/** Each closes one that the apps of a test were connected to. @type {(() => void)[]} */
const gateways = [];
beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval"] }));
afterEach(async () => {
  await end();
  for (const close of gateways.splice(0)) close();
  // A connection clears its clocks once it is closed, and in the next test others are in their place.
  for (const until = Date.now() + 5_000; process.getActiveResourcesInfo().includes("TCPSocketWrap") && Date.now() < until;) await settled();
  await settled();
  back();
  mock.timers.reset();
  mock.restoreAll();
});

setFlagsFromString("--expose-gc");
const collect = async () => {
  await settled();
  runInNewContext("gc")();
};
/** @param {string} url of the page that says that the gateway is away */
const said = (url) => Object.fromEntries(new URLSearchParams(new URL(url).hash.slice(1)));
/** What names a list of updates. */
const PLAN = "a1".repeat(32);
/** That of stop. */
const KEY = "CommandOrControl+Shift+F12";
const WAYLAND = { platform: /** @type {const} */ ("linux"), env: { XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" } };

/** A gateway on this computer, and the connection the app opens to it. @param {string} [silent] asked for this it says nothing */
async function gatewayHere(silent) {
  /** @type {Record<string, unknown>} */
  const answers = { "/api/auth/mode": { authEnabled: true }, "/api/computers/link": { id: "pc-1", name: "Laptop", key: "key", owner: "Lena\nExample" }, "/api/product": {} };
  const http = createServer(({ url }, response) => { if (url !== silent) response.end(JSON.stringify(answers[String(url)])); });
  const sockets = new WebSocketServer({ server: http });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", () => resolve(undefined)));
  gateways.push(() => {
    for (const socket of sockets.clients) socket.terminate();
    http.closeAllConnections();
    http.close();
  });
  const connected = new Promise((resolve) => sockets.once("connection", resolve));
  /** What the app says by itself. @type {{ type: string }[]} */ const heard = [];
  /** One after the other. @type {import("ws").WebSocket[]} */ const connections = [];
  sockets.on("connection", (socket) => {
    connections.push(socket);
    socket.on("message", (data) => heard.push(JSON.parse(String(data))));
  });
  let count = 0;
  return {
    heard, connected, connections,
    address: `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (http.address()).port}`,
    /** @param {string} method @param {object} params @returns {Promise<{ ok: boolean, error?: string, result?: any }>} */
    ask: async (method, params) => {
      const socket = /** @type {import("ws").WebSocket} */ (await connected);
      const id = String(count += 1);
      socket.send(JSON.stringify({ type: "request", id, method, params: { sessionId: "s", ...params } }));
      return new Promise((resolve) => socket.on("message", (data) => {
        const answer = JSON.parse(String(data));
        if (answer.id === id) resolve(answer);
      }));
    },
  };
}

describe("the end of the app", () => {
  /** With something on its page that is not saved. */
  async function withWork(about = {}) {
    const app = await start(about);
    await app.choose("Open the window");
    const { webContents } = app.window("main");
    webContents.unsaved = true;
    app.did.length = 0;
    return { app, webContents };
  }

  it("asks first where something is not saved, and where the person stays nothing has ended", async () => {
    const { app } = await withWork();
    const byKey = app.menu[0].submenu.find((/** @type {any} */ { label }) => label === "Quit").click;
    await app.choose("Quit");
    // Twice at once is one question.
    byKey();
    await app.choose("Quit");
    assert.deepEqual(app.did, ["asked: Leave this page?", "asked: Leave this page?"]);
    assert.deepEqual([app.ended, app.windows.map(({ kind }) => kind)], [undefined, ["figure", "main"]]);
    app.answers = () => true;
    await app.choose("Quit");
    assert.deepEqual(app.did.slice(2), ["asked: Leave this page?", "gone: main", "gone: figure", "exit 0"]);
  });

  it("asks for a window that a page opened as well, and shows the one it asks about", async () => {
    const { app, webContents } = await withWork();
    const main = app.window("main");
    const opened = webContents.open(GATEWAY);
    webContents.unsaved = false;
    opened.webContents.unsaved = true;
    opened.minimize();
    const asked = /** @type {unknown[]} */ ([]);
    app.answers = (_question, over) => {
      asked.push(over, opened.isMinimized());
      return false;
    };
    await app.choose("Quit");
    assert.deepEqual([asked, app.did, app.windows.includes(main)], [["a page's own", false], ["asked: Leave this page?"], true]);
    // It hangs. What the person answers about another page meanwhile has nothing to do with it.
    opened.webContents.hangs = true;
    await app.choose("Quit");
    webContents.emit("will-prevent-unload", { preventDefault: () => assert.fail("they stay on that page") });
    await tick(3_100);
    assert.deepEqual(app.did.slice(2), ["gone: a page's own", "gone: main", "gone: figure", "exit 0"]);
  });

  it("is not held up by a page that does not answer, and hurries nobody who reads the question", async () => {
    const { app, webContents } = await withWork({ answers: () => { mock.timers.tick(60_000); return false; } });
    await app.choose("Quit");
    assert.deepEqual([app.ended, app.window("main")?.isVisible()], [undefined, true]);
    webContents.hangs = true;
    await app.choose("Quit");
    await tick(2_900);
    assert.equal(app.ended, undefined);
    await tick(200);
    assert.equal(app.ended, 0);
  });

  it("does not wait for an answer when the system wants it: the person signs out", async () => {
    // Nor for one to a question that is there already.
    for (const [before, asked] of /** @type {const} */ ([["nothing", []], ["Quit", ["asked: Leave this page?"]], ["close", ["asked: Leave this page?"]]])) {
      const { app } = await withWork({ answers: () => new Promise(() => {}) });
      if (before === "Quit") await app.choose("Quit");
      if (before === "close") app.window("main").close();
      await settled();
      app.app.quit();
      await settled();
      assert.deepEqual(app.did, [...asked, "gone: figure", "gone: main", "exit 0"], before);
      back();
    }
  });

  it("needs no second question while the one about closing the window is open: its answer counts", async () => {
    /** @type {(leaves: boolean) => void} */ let answer = () => {};
    const { app } = await withWork({ answers: () => new Promise((resolve) => { answer = resolve; }) });
    const main = app.window("main");
    main.close();
    await settled();
    await app.choose("Quit");
    await tick(60_000);
    answer(false);
    await settled();
    assert.deepEqual([app.did, app.ended], [["asked: Leave this page?"], undefined]);
    main.close();
    await settled();
    main.close();
    await app.choose("Quit");
    answer(true);
    await settled();
    assert.deepEqual(app.did.slice(1), ["asked: Leave this page?", "gone: main", "gone: figure", "exit 0"]);
  });

  it("shows nothing more: neither the figure in the window's place, nor that the app goes on", async () => {
    // The figure has news, and leaves telling them to the window. Or it was called, and only steps aside for the question.
    for (const [unsaved, args, told] of /** @type {const} */ ([[false, ["--hidden"], []], [true, [], ["hidden"]]])) {
      const { app, webContents } = await withWork({ answers: () => true, args });
      const { webContents: figure } = app.window("figure");
      webContents.unsaved = unsaved;
      await app.says(figure, "companion", "show", { here: true });
      figure.sent.length = 0;
      await app.choose("Quit");
      assert.deepEqual([app.ended, figure.sent.map((/** @type {any[]} */ [, { sight }]) => sight), app.notices], [0, told, []]);
      back();
    }
    // Nor that somebody has to sign in: the window that said so is gone with the app.
    const out = await withWork({ figure: { signedIn: false } });
    out.app.app.quit();
    await settled();
    assert.deepEqual([out.app.ended, out.app.notices], [0, []]);
    back();
    // Whereas closing the window alone is not the end.
    const other = await start();
    await other.choose("Open the window");
    other.window("main").close();
    assert.match(other.notices[0].body, /goes on/);
  });

  it("that did not come leaves nothing behind: what changed meanwhile counts", async () => {
    const { app } = await withWork({ args: ["--hidden"] });
    const { webContents: figure } = app.window("figure");
    await app.says(figure, "companion", "show", { here: true });
    // Another program is in front once the question is answered.
    app.answers = () => {
      app.focused = undefined;
      app.window("main").emit("blur");
      return false;
    };
    await app.choose("Quit");
    assert.deepEqual([app.ended, figure.sent.at(-1)], [undefined, ["companion", { type: "sight", sight: "shown" }]]);
  });

  it("can be a new beginning: as the very last thing, and not when the person stayed", async () => {
    const { app } = await withWork({ ...WAYLAND, settings: { gateway: GATEWAY, companion: false }, args: ["--hidden"] });
    app.answers = () => false;
    await app.choose("Settings");
    const { webContents: settings } = app.window("settings");
    settings.sent.length = 0;
    await app.own("companion", true);
    assert.deepEqual([app.ended, app.did], [undefined, ["asked: Leave this page?"]]);
    assert.equal(settings.sent.at(-1)?.[1].companion, false, "nor is the figure switched on, which would only come with it");
    app.answers = () => true;
    await app.choose("Quit");
    assert.deepEqual(app.did.slice(1), ["asked: Leave this page?", "gone: main", "gone: settings", "exit 0"], "that was long ago");

    const second = await withWork({ ...WAYLAND, settings: { gateway: GATEWAY, companion: false }, args: ["--hidden"], answers: () => true });
    await second.app.choose("Settings");
    await second.app.own("companion", true);
    assert.deepEqual(second.app.did, ["asked: Leave this page?", "gone: main", "gone: settings", "started: bash", "exit 0"]);
    assert.deepEqual(second.app.started.at(-1)?.args.slice(2), [String(process.pid), process.execPath, "app", "--settings"]);
  });

  it("is none when the figure it was for is switched off again while the person is asked", async () => {
    /** @type {(leaves: boolean) => void} */ let answer = () => {};
    const { app } = await withWork({ ...WAYLAND, settings: { gateway: GATEWAY, companion: false }, args: ["--hidden"], answers: () => new Promise((resolve) => { answer = resolve; }) });
    await app.choose("Settings");
    // Off, it can be left off without a question.
    await app.own("companion", false);
    assert.deepEqual(app.did, []);
    const switched = app.own("companion", true);
    await settled();
    await app.own("companion", false);
    answer(true);
    await switched;
    assert.deepEqual([app.did, app.ended], [["asked: Leave this page?", "gone: main"], undefined]);
    assert.deepEqual([(await app.own("state")).companion, app.windows.map(({ kind }) => kind)], [false, ["settings", "main"]]);

    // Once more, and on again before they answer.
    app.window("main").webContents.unsaved = true;
    const again = app.own("companion", true);
    await settled();
    await app.own("companion", false);
    await app.own("companion", true);
    answer(true);
    await again;
    assert.deepEqual([app.did.slice(-2), app.ended], [["started: bash", "exit 0"], 0]);
  });
});

describe("the beginning of the app", () => {
  it("on Wayland is one more start, never the one of Electron", async () => {
    const app = await start({ ...WAYLAND, args: ["--hidden"] });
    assert.deepEqual([app.did, app.windows], [["started: bash", "exit 0"], []]);
    assert.deepEqual(app.started[0].args.slice(2), [String(process.pid), process.execPath, "app", "--hidden", "--ozone-platform=x11"]);
  });

  it("asks for the gateway when what is in the settings is no address", async () => {
    const app = await start({ settings: { gateway: "starling.example.org", computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "k" } } });
    assert.deepEqual([app.did, app.windows.map(({ kind }) => kind)], [[], ["settings"]]);
    const { gateway, linked } = await app.own("state");
    assert.deepEqual([gateway, linked], [undefined, false]);
  });

  it("says why there is none, once the system can show it", async () => {
    mock.method(console, "error", () => undefined);
    /** @type {() => void} */ let isReady = () => {};
    const app = await start({ platform: "linux", broken: "no memory", ready: new Promise((resolve) => { isReady = () => resolve(); }) });
    assert.deepEqual(app.did, []);
    isReady();
    await settled();
    assert.deepEqual(app.did, ["error: Error: no memory", "exit 1"]);
  });

  it("renews the start with the computer also when another one runs already: the version before it, whose file is gone", async () => {
    const config = join((await start()).folder, "config");
    const file = join(config, "autostart", "starlingai-desktop.desktop");
    mkdirSync(join(config, "autostart"), { recursive: true });
    writeFileSync(file, 'Exec="/home/u/gone.AppImage" --hidden\n');
    const app = await start({ first: false, platform: "linux", env: { XDG_CONFIG_HOME: config } });
    assert.deepEqual(app.did, ["exit 0"]);
    assert.doesNotMatch(readFileSync(file, "utf8"), /gone/);
  });
});

describe("the app's window", () => {
  it("asks before a page with something unsaved is closed, or gives way to another", async () => {
    const app = await start();
    await app.choose("Open the window");
    const main = app.window("main");
    /** Whether the page may go on to another one. */
    const goes = () => {
      let may = false;
      main.webContents.emit("will-prevent-unload", { preventDefault: () => { may = true; } });
      return may;
    };
    app.did.length = 0;
    main.webContents.unsaved = true;
    main.close();
    await settled();
    assert.equal(goes(), false);
    app.answers = () => true;
    assert.equal(goes(), true);
    assert.deepEqual(app.did, ["asked: Leave this page?", "asked at once: Leave this page?", "asked at once: Leave this page?"]);
    // It does not answer, and may do so later: with this window alone, there is no hurry.
    main.webContents.hangs = true;
    main.close();
    await tick(60_000);
    assert.equal(app.window("main"), main);
    main.webContents.hangs = false;
    main.close();
    await settled();
    assert.deepEqual([app.did.slice(3), app.ended], [["asked: Leave this page?", "gone: main"], undefined]);
  });

  it("leaves those its pages opened when it is closed: each asks for itself, and the app ends with the last one", async () => {
    const app = await start({ settings: { gateway: GATEWAY, companion: false } });
    const main = app.window("main");
    const second = main.webContents.open(`${GATEWAY}/settings`);
    const third = second.webContents.open(`${GATEWAY}/stage`);
    assert.equal(main.webContents.open("https://elsewhere.example.org"), undefined);
    second.webContents.unsaved = true;
    app.did.length = 0;
    main.close();
    second.close();
    await settled();
    app.answers = () => true;
    second.close();
    await settled();
    assert.deepEqual([app.did, app.ended], [["gone: main", "asked: Leave this page?", "asked: Leave this page?", "gone: a page's own"], undefined]);
    // Nor does the app end with its settings, while such a one is there.
    await app.choose("Settings");
    app.window("settings").close();
    third.close();
    await settled();
    assert.deepEqual([app.did.slice(4), app.ended], [["gone: settings", "gone: a page's own", "exit 0"], 0]);
  });

  it("goes on as it was when one that its page opened is closed, or the figure is switched", async () => {
    const app = await start();
    await app.choose("Open the window");
    const { webContents } = app.window("main");
    webContents.open(GATEWAY).close();
    webContents.unsaved = true;
    await app.choose("Settings");
    app.did.length = 0;
    await app.own("companion", false);
    await app.own("companion", true);
    assert.deepEqual([app.did, app.notices, app.windows.map(({ kind }) => kind)], [["gone: figure"], [], ["main", "settings", "figure"]]);
  });

  it("loads a page that broke down again, after a while", async () => {
    const app = await start();
    await app.choose("Open the window");
    const { webContents } = app.window("main");
    const page = webContents.loads[0];
    webContents.end("clean-exit");
    await settled();
    assert.equal(webContents.loads.length, 1);
    webContents.end("oom");
    await settled();
    assert.deepEqual(said(webContents.loads[1]), { language: "en", title: "The page broke down", address: GATEWAY, detail: "Trying again … (oom)", hint: "" });
    // The one that says so breaks down as well.
    webContents.end("oom");
    webContents.end("oom");
    await tick(3_900);
    assert.equal(webContents.loads.length, 2);
    await tick(200);
    assert.deepEqual(webContents.loads.slice(2), [page]);
    // Its end with the window is none of that.
    app.window("main").close();
    webContents.end("killed");
    assert.equal(webContents.loads.length, 3);
  });

  it("says what a certificate has to do with it, and on Linux where the authority is missing", async () => {
    for (const [platform, code, name, hint] of /** @type {const} */ ([
      ["linux", -202, "ERR_CERT_AUTHORITY_INVALID", /NSS/], ["win32", -202, "ERR_CERT_AUTHORITY_INVALID", /^[^N]+does not trust the certificate[^N]+$/], ["linux", -201, "ERR_CERT_DATE_INVALID", /^[^N]+does not trust the certificate[^N]+$/],
      ["linux", -105, "ERR_NAME_NOT_RESOLVED", /^$/],
    ])) {
      const app = await start({ platform, network: () => ({ code, name }) });
      await app.choose("Open the window");
      const away = said(app.window("main").webContents.loads[1]);
      assert.match(away.hint, hint, `${platform} ${name}`);
      assert.deepEqual([away.title, away.detail], ["StarlingAI cannot be reached", `Trying again … (${name})`]);
      back();
    }
  });

  it("is brought by a click on a notice of its page, however long that lay there", async () => {
    const app = await start();
    await app.choose("Open the window");
    const main = app.window("main");
    await app.says(main.webContents, "page", "notify", { id: "1", title: "Report", message: "It is ready." });
    main.minimize();
    await collect();
    assert.deepEqual(app.notices.map(({ title, body }) => [title, body]), [["Report", "It is ready."]]);
    app.notices[0].notice.deref()?.emit("click");
    assert.deepEqual([main.isMinimized(), app.focused === main], [false, true]);
    // Nobody else can show one in the app's name: the figure has its own way, and what is not the gateway's has none.
    await assert.rejects(app.says(app.window("figure").webContents, "page", "notify", { message: "x" }), /Not for this page/);
    main.webContents.url = "https://id.example.org/login";
    await assert.rejects(app.says(main.webContents, "page", "notify", { message: "x" }), /Not for this page/);
    assert.equal(app.notices.length, 1);
  });

  it("is brought by a click on the notice that nobody is signed in", async () => {
    const app = await start({ figure: { signedIn: false }, args: ["--hidden"] });
    await tick(60_000);
    await collect();
    assert.match(app.notices[0].body, /Nobody is signed in/);
    assert.equal(app.window("main"), undefined);
    app.notices[0].notice.deref()?.emit("click");
    assert.ok(app.window("main"));
  });
});

/** The assistant at the keyboard of this computer; next(): one piece of its text is through. */
async function typist() {
  const gateway = await gatewayHere();
  let pieces = 0;
  /** @type {() => void} */ let next = () => {};
  /** @type {string[]} */ const pressed = [];
  const keys = () => [...app.keys.keys()].filter((key) => key.endsWith("F12"));
  const app = await start({
    platform: "linux", args: ["--hidden"],
    settings: { gateway: gateway.address, computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" }, abilities: { screen: true, input: true, commands: false } },
    program: async (program, args) => {
      if (args.includes("type")) await new Promise((resolve) => { pieces += 1; next = () => resolve(undefined); });
      if (args.includes("key")) pressed.push(`${args.at(-1)}, ours: ${keys().join(" ")}`);
      if (program === "xprop") return args[0] === "-root" ? "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2" : 'WM_CLASS(STRING) = "gedit", "Gedit"\n_NET_WM_NAME(UTF8_STRING) = "Notes"';
      return "";
    },
  });
  assert.equal((await gateway.ask("session.start", {})).ok, true);
  const act = (/** @type {object} */ action) => gateway.ask("computer.action", { action });
  return {
    app, keys, pressed, act,
    /** @param {number} letters */
    type: (letters) => act({ type: "type", text: "a".repeat(letters) }),
    /** @param {number} count */
    piece: async (count) => {
      for (const until = Date.now() + 5_000; pieces < count; await settled()) assert.ok(Date.now() < until, `piece ${count} is not typed`);
    },
    next: () => next(), pieces: () => pieces,
    /** What the desktop says on its bus. @param {boolean} locked */
    tell: async (locked) => {
      app.started.find(({ program }) => program === "dbus-monitor")?.child.stdout.write(`signal time=1 sender=:1.5 path=/org/gnome/ScreenSaver; interface=org.gnome.ScreenSaver; member=ActiveChanged\n   boolean ${locked}\n`);
      await settled();
    },
  };
}

describe("the stop key", () => {
  const ALL = [KEY, "F12", "CommandOrControl+F12", "Shift+F12"];

  it("is what is left of it as well while a text is typed and just after, when somebody had begun to press it", async () => {
    const { app, keys, type, piece, next, act } = await typist();
    assert.deepEqual(keys(), [KEY]);
    const typing = type(5);
    await piece(1);
    assert.deepEqual(keys(), ALL);
    next();
    await settled();
    // Then the window gets some time to show it.
    await tick(500);
    assert.equal((await typing).ok, true);
    assert.deepEqual(keys(), ALL);
    app.keys.get("F12")?.();
    await tick(1);
    assert.deepEqual(keys(), [], "and at once they are everybody's again");
    assert.match(String((await act({ type: "hotkey", keys: "enter" })).error), /pressed stop/);
  });

  it("is that around a combination as well, but not where the assistant presses F12 itself", async () => {
    const { keys, pressed, act } = await typist();
    for (const combination of ["ctrl+s", "shift+F12"]) {
      const pressing = act({ type: "hotkey", keys: combination });
      for (const until = Date.now() + 5_000; !pressed.at(-1)?.startsWith(combination); await settled()) assert.ok(Date.now() < until, combination);
      await tick(500);
      assert.deepEqual([(await pressing).ok, keys()], [true, ALL]);
    }
    assert.deepEqual(pressed, [`ctrl+s, ours: ${ALL.join(" ")}`, `shift+F12, ours: ${KEY}`]);
    await tick(1_500);
    assert.deepEqual(keys(), [KEY]);
  });
});

describe("a lock", () => {
  it("ends what is being typed", async () => {
    const { type, piece, next, pieces, tell } = await typist();
    const typing = type(100);
    await piece(1);
    await tell(true);
    next();
    const { ok, error } = await typing;
    assert.match(String(error), /computer is locked/);
    assert.deepEqual([ok, pieces()], [false, 1]);
  });

  it("that was only a dark screen ends nothing when it is over: the assistant's own work wakes it", async () => {
    const { type, piece, next, pieces, tell } = await typist();
    await tell(true);
    const typing = type(40);
    await piece(1);
    await tell(false);
    next();
    await piece(2);
    next();
    await settled();
    // Then the window gets some time to show it.
    await tick(500);
    const { ok, error } = await typing;
    assert.deepEqual([ok, error, pieces()], [true, undefined, 2]);
  });
});

describe("updates of the system", () => {
  const RIGHT = `/var/lib/starlingai-desktop/updates-allowed/${process.getuid?.()}`;

  /**
   * A linked computer, and what the programs that polkit knows do on it.
   * @param {Parameters<typeof start>[0] & { gateway?: Awaited<ReturnType<typeof gatewayHere>>, connects?: boolean }} [about] connects: the app can open its key
   */
  async function updatable({ gateway: given, connects = true, files: more, ...about } = {}) {
    const gateway = given ?? await gatewayHere();
    /** @type {Record<string, string>} */
    const files = { "/usr/bin/apt-get": "", "/usr/bin/python3": "", "/opt/StarlingAI/resources/updates/install": "", "/proc/7/cmdline": "python3 updates.py run", ...more };
    const write = (/** @type {object} */ run) => { files["/var/lib/starlingai-desktop/updates.json"] = JSON.stringify({ plan: PLAN, startedAt: "2026-01-01T00:00:00Z", total: 2, pid: 7, ...run }); };
    /** @type {Record<string, () => string | void | Promise<string | void>>} */
    const programs = {
      install: () => { write({ state: "running", percent: 10 }); return '{"started": true, "total": 2}'; },
      allow: () => { files[RIGHT] = ""; },
      disallow: () => { delete files[RIGHT]; },
    };
    /** @type {string[]} */ const ran = [];
    const app = await start({
      platform: "linux", args: ["--hidden"], files,
      settings: { gateway: gateway.address, computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" } },
      program: async (program, args) => {
        const name = program === "pkexec" ? String(args[1].split(/[\\/]/).at(-1)) : [program, ...args].join(" ");
        ran.push(name);
        return (await programs[name]?.()) || "{}";
      },
      ...about,
    });
    if (connects) await gateway.connected;
    await app.choose("Settings");
    return {
      app, gateway, files, write, programs, ran,
      bar: () => app.window("bar")?.webContents.sent.at(-1)[1].what,
      notices: () => app.notices.map(({ body }) => body),
      /** @param {(state: any) => boolean} so the app sees what the gateway did a moment later */
      until: async (so) => { for (const end = Date.now() + 5_000; !so(await app.own("state")); await settled()) assert.ok(Date.now() < end); },
    };
  }

  it("are followed to their end, which the app tells itself only where the figure does not bring what the chat says", async () => {
    for (const [signedIn, connected, told] of /** @type {const} */ ([
      [true, true, []],
      [false, true, ["The updates are installed, 2 in all. The computer has to be restarted for them."]],
      [true, false, ["The updates are installed, 2 in all. The computer has to be restarted for them."]],
    ])) {
      const { app, gateway, write, bar, notices, until } = await updatable({ figure: { signedIn } });
      assert.equal((await gateway.ask("updates.install", { plan: PLAN })).ok, true);
      assert.equal(bar(), "Updates are being installed (10 %)");
      write({ state: "running", percent: 40 });
      await tick(2_000);
      assert.equal(bar(), "Updates are being installed (40 %)");
      if (!connected) {
        /** @type {import("ws").WebSocket} */ (await gateway.connected).close();
        await until(({ link }) => link !== "online");
      }
      write({ state: "done", failed: [], restart: { needed: true, for: ["libc6"] } });
      await tick(2_000);
      assert.deepEqual(notices(), told);
      assert.equal((await app.own("state")).log[0].detail, "done");
      if (connected) for (const end = Date.now() + 5_000; !gateway.heard.some(({ type }) => type === "updated"); await settled()) assert.ok(Date.now() < end);
    }
  });

  it("that were begun before the app was started are followed as well", async () => {
    const { bar, notices, files } = await updatable({ files: { "/var/lib/starlingai-desktop/updates.json": JSON.stringify({ state: "running", plan: PLAN, pid: 7, total: 2, percent: 70 }) }, figure: { signedIn: false } });
    assert.equal(bar(), "Updates are being installed (70 %)");
    delete files["/proc/7/cmdline"];
    await tick(2_000);
    assert.deepEqual(notices(), ["The installation of the updates was cut off. The next one finishes it."]);
  });

  it("that somebody else began who is signed in here as well are followed from when the bar shows them, and it goes with them", async () => {
    const { app, gateway, write, bar, notices } = await updatable({ figure: { signedIn: false } });
    write({ state: "running", step: "install", percent: 40 });
    await gateway.ask("session.start", {});
    await gateway.ask("session.stop", {});
    assert.equal(bar(), "Updates are being installed (40 %)");
    write({ state: "running", step: "install", percent: 60 });
    await tick(2_000);
    assert.deepEqual([bar(), app.keys.has(KEY)], ["Updates are being installed (60 %)", true]);
    write({ state: "done", failed: [] });
    await tick(2_000);
    await tick(10_000);
    assert.deepEqual([bar(), app.keys.has(KEY), notices()], [undefined, false, ["The updates are installed, 2 in all."]]);
  });

  it("go on after a stop, and the person is told why", async () => {
    const { app, gateway, bar, notices } = await updatable();
    await gateway.ask("updates.install", { plan: PLAN });
    const { sent } = app.window("bar").webContents;
    const before = sent.length;
    app.keys.get(KEY)?.();
    await tick(2_000);
    assert.match(String(notices().at(-1)), /go on to their end/);
    assert.deepEqual([sent.length, bar()], [before, undefined], "and the bar is gone, as after every stop");
  });

  it("end in a restart after a minute, unless somebody there says stop", async () => {
    for (const stop of [false, true]) {
      const { app, gateway, ran, bar } = await updatable();
      assert.deepEqual((await gateway.ask("computer.restart", {})).ok, true);
      assert.match(bar(), /^This computer restarts in (60|59) seconds$/);
      if (stop) app.keys.get(KEY)?.();
      await tick(60_000);
      assert.equal(ran.includes("systemctl reboot"), !stop);
    }
  });

  it("say why there was no restart", async () => {
    const { gateway, programs, notices } = await updatable();
    programs["systemctl reboot"] = () => { throw new Error("Access denied"); };
    await gateway.ask("computer.restart", {});
    await tick(60_000);
    assert.match(String(notices().at(-1)), /could not be restarted \(Access denied\)/);
  });

  it("that somebody else began in the minute before a restart call it off, which is told, and the bar shows them until they are through", async () => {
    const { app, gateway, write, ran, bar, notices } = await updatable();
    await gateway.ask("computer.restart", {});
    await tick(30_000);
    write({ state: "running", step: "install", percent: 5 });
    await tick(30_000);
    assert.deepEqual([bar(), notices()], ["Updates are being installed (5 %)", ["The computer could not be restarted (updates are being installed)."]]);
    write({ state: "done", failed: [] });
    await tick(2_000);
    await tick(10_000);
    assert.deepEqual([bar(), app.keys.has(KEY), ran.includes("systemctl reboot")], [undefined, false, false]);
  });

  it("are allowed without the password by the password, for this gateway alone", async () => {
    const { app, files, programs, ran } = await updatable();
    const mode = async () => (await app.own("state")).updateMode;
    const allow = programs["allow"];
    for (const [code, error] of /** @type {const} */ ([[126, undefined], [127, /did not allow it/]])) {
      programs["allow"] = () => { throw Object.assign(new Error("pkexec"), { code }); };
      const outcome = await app.own("updatesUnasked", true);
      if (error) assert.match(outcome.error, error);
      else assert.deepEqual(outcome, {});
      assert.equal(await mode(), "ask");
      assert.deepEqual((await app.own("state")).log, [], "nothing was switched on");
    }
    programs["allow"] = allow;
    assert.deepEqual([await app.own("updatesUnasked", true), await mode()], [{}, "unasked"]);
    await app.own("updatesUnasked", false);
    assert.deepEqual([RIGHT in files, await mode()], [false, "ask"]);
    // Whoever removes this computer, or links it anew, does not take the right along.
    await app.own("updatesUnasked", true);
    app.answers = () => true;
    await app.own("unlink");
    assert.deepEqual([RIGHT in files, ran.at(-1)], [false, "disallow"]);
    files[RIGHT] = "";
    assert.deepEqual(await app.own("link", { code: "ABCD", name: "Laptop" }), { ok: true });
    assert.equal(RIGHT in files, false);
  });

  it("are not allowed without the password any more once the computer was removed on the page", async () => {
    const { app, gateway: { connections }, files, until } = await updatable();
    await app.own("updatesUnasked", true);
    // Whereas a gateway that starts anew takes nothing away.
    connections[0].close(1001);
    await until(({ link }) => link === "waiting");
    assert.equal(RIGHT in files, true);
    await tick(60_000);
    await until(({ link }) => link === "online");
    connections[1].close(4401);
    await until(({ link }) => link === "unlinked");
    assert.equal(RIGHT in files, false);
  });

  // Every program of this account can use that right, whether the app does or not.
  describe("without the password", () => {
    const UNASKED = { screen: true, input: true, commands: false, updates: true, updatesUnasked: true };
    const LINKED = { computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" } };

    it("end at once with the removal of this computer, though the gateway has not answered yet", async () => {
      const { app, files } = await updatable({ gateway: await gatewayHere("/api/computers/self") });
      await app.own("updatesUnasked", true);
      app.answers = () => true;
      void app.says(app.window("settings").webContents, "own", "unlink");
      await settled();
      const { linked } = await app.own("state");
      assert.deepEqual([RIGHT in files, linked], [false, false]);
    });

    it("end with updates as a whole, and are not back with them", async () => {
      const { app, files } = await updatable();
      await app.own("updatesUnasked", true);
      await app.own("ability", { ability: "commands", on: true });
      assert.equal(RIGHT in files, true);
      await app.own("ability", { ability: "updates", on: false });
      assert.equal(RIGHT in files, false);
      await app.own("ability", { ability: "updates", on: true });
      assert.equal((await app.own("state")).updateMode, "ask");
    });

    it("are not allowed any more by a password that was typed after all of that", async () => {
      /** @type {Record<string, (world: Awaited<ReturnType<typeof updatable>>) => Promise<unknown>>} */
      const meanwhile = {
        "removed on the page": async ({ gateway, until }) => { gateway.connections[0].close(4401); await until(({ link }) => link === "unlinked"); },
        "removed and linked anew": async ({ app }) => { await app.own("unlink"); assert.deepEqual(await app.own("link", { code: "ABCD", name: "Laptop" }), { ok: true }); },
        "switched off": ({ app }) => app.own("ability", { ability: "updates", on: false }),
      };
      for (const [name, happens] of Object.entries(meanwhile)) {
        const world = await updatable();
        const { app, files, programs } = world;
        app.answers = () => true;
        /** @type {(() => void) | undefined} */ let typed;
        programs["allow"] = () => new Promise((resolve) => { typed = () => { files[RIGHT] = ""; resolve(); }; });
        const allowing = app.says(app.window("settings").webContents, "own", "updatesUnasked", true);
        await settled();
        await happens(world);
        typed?.();
        assert.deepEqual(await allowing, {}, name);
        await settled();
        assert.equal(RIGHT in files, false, name);
        assert.notEqual((await app.own("state")).updateMode, "unasked", name);
      }
    });

    it("are looked after at every start: what was left over goes, and what the person wants stays", async () => {
      for (const abilities of [{ ...UNASKED, updatesUnasked: false }, UNASKED]) {
        const gateway = await gatewayHere();
        const { files } = await updatable({ gateway, files: { [RIGHT]: "" }, settings: { gateway: gateway.address, ...LINKED, abilities } });
        assert.equal(RIGHT in files, abilities.updatesUnasked);
      }
      const { files } = await updatable({ files: { [RIGHT]: "" }, settings: {}, connects: false });
      assert.equal(RIGHT in files, false, "no computer is linked");
    });

    it("stay while the key cannot be opened, which can pass, and end when another gateway is chosen then", async () => {
      const { app, gateway, files } = await updatable({ files: { [RIGHT]: "" }, settings: { gateway: "https://old.example.org", ...LINKED, key: { sealed: true, value: "AAAA" }, abilities: UNASKED }, connects: false });
      assert.deepEqual([(await app.own("state")).link, RIGHT in files], ["keyLost", true]);
      assert.deepEqual(await app.own("choose", gateway.address), { ok: true });
      assert.equal(RIGHT in files, false);
    });

    it("are told to go on where the system does not take them back", async () => {
      for (const [about, back] of /** @type {const} */ ([["updatesUnasked"], ["ability", { ability: "updates", on: true }]])) {
        const { app, programs, notices } = await updatable();
        await app.own("updatesUnasked", true);
        programs["disallow"] = () => { throw Object.assign(new Error("pkexec"), { code: 127 }); };
        await app.own(about, back && { ...back, on: false });
        assert.match(String(notices().at(-1)), /can still be installed here without the password/, about);
        if (back) await app.own(about, back);
        assert.equal((await app.own("state")).updateMode, "ask", "the app itself does not use it");
      }
    });
  });

  describe("on Windows", () => {
    /** The same, with what the helper there answers. @param {object} [answer] */
    async function laptop(answer = { started: true, total: 2 }) {
      const gateway = await gatewayHere();
      /** @type {{ task: string, about: string[], given: string }[]} */ const asked = [];
      /** @type {string[]} */ const ran = [];
      const here = { others: false, /** The helper has written down that it installs. */ begins: () => {} };
      const row = (/** @type {string} */ name, /** @type {number} */ pid, /** @type {number} */ session) => `"${name}","${pid}","Console","${session}","90.112 K"\r\n`;
      const app = await start({
        platform: "win32", args: ["--hidden"], figure: { signedIn: false },
        settings: { gateway: gateway.address, computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" } },
        program: (program, args, given) => {
          if (program === "shutdown") { ran.push([program, ...args].join(" ")); return ""; }
          if (program.endsWith("tasklist.exe")) return row("StarlingAI.exe", process.pid, 1) + row("explorer.exe", 7564, 1) + (here.others ? row("explorer.exe", 8100, 4) : "");
          const [, task, ...about] = args.slice(args.indexOf("-File") + 1);
          asked.push({ task, about, given });
          here.begins();
          return JSON.stringify(answer);
        },
      });
      await gateway.connected;
      await app.choose("Settings");
      const kept = `${app.folder.replaceAll("\\", "/")}/updates`;
      return {
        app, gateway, asked, ran, kept, here,
        /** @param {object} run @param {boolean} goesOn whether the helper still runs */
        write: (run, goesOn) => {
          app.files[`${kept}/updates.json`] = JSON.stringify({ plan: PLAN, startedAt: "2026-01-01T00:00:00Z", total: 2, ...run });
          app.files[`${kept}/updates.lock`] = goesOn ? "held" : "";
        },
      };
    }

    it("are left to the helper with what was chosen, and followed where it writes to", async () => {
      const { app, gateway, asked, kept, write, here } = await laptop();
      here.begins = () => write({ state: "running", percent: 0, step: "install" }, true);
      const { ok, result } = await gateway.ask("updates.install", { plan: PLAN, only: ["7zip.7zip", "Mozilla.Firefox"] });
      assert.deepEqual([ok, result], [true, { started: true, total: 2 }]);
      assert.deepEqual(asked.map(({ task, about: [folder, ...rest], given }) => [task, folder.replaceAll("\\", "/"), rest, JSON.parse(given)]), [["install", kept, [PLAN], ["7zip.7zip", "Mozilla.Firefox"]]]);
      write({ state: "running", percent: 50, step: "install" }, true);
      await tick(2_000);
      assert.equal(app.window("bar")?.webContents.sent.at(-1)[1].what, "Updates are being installed (50 %)");
      write({ state: "failed", failed: ["7-Zip"], detail: "7-Zip: exit code 5", restart: { needed: false, for: [] } }, false);
      await tick(2_000);
      assert.equal(app.notices.length, 1);
      assert.equal((await app.own("state")).log[0].detail, "failed: 7-Zip: 7-Zip: exit code 5");
    });

    // This app has ended by then: with a program that holds it up, nobody would reach the computer any more.
    it("end in a restart that nothing open there holds up", async () => {
      const { gateway, ran } = await laptop();
      await gateway.ask("computer.restart", {});
      await tick(60_000);
      assert.deepEqual(ran, ["shutdown /r /f /t 0"]);
    });

    // Their programs would be closed without a word, and with them updates that they are having installed.
    it("end in no restart while somebody else is signed in, also when they came in its minute", async () => {
      const { app, gateway, ran, here } = await laptop();
      here.others = true;
      const { ok, error } = await gateway.ask("computer.restart", {});
      assert.equal(ok, false);
      assert.match(String(error), /Somebody else is signed in/);
      here.others = false;
      assert.equal((await gateway.ask("computer.restart", {})).ok, true);
      here.others = true;
      await tick(30_000);
      assert.equal(app.keys.has(KEY), true);
      await tick(30_000);
      assert.deepEqual([ran, app.notices.at(-1)?.body], [[], "The computer could not be restarted (somebody else is signed in as well)."]);
      await tick(10_000);
      assert.deepEqual([app.window("bar"), app.keys.has(KEY)], [undefined, false]);
    });

    // Windows asks each time.
    it("cannot be allowed for good, and the settings do not offer it", async () => {
      const { app } = await laptop();
      assert.match((await app.own("updatesUnasked", true)).error, /did not allow it/);
      const { updateMode, updatesAllowable } = await app.own("state");
      assert.deepEqual([updateMode, updatesAllowable], ["ask", false]);
    });

    it("of Windows itself are for its own page, which is opened only while updates are switched on", async () => {
      const { app, gateway } = await laptop();
      assert.equal((await gateway.ask("updates.open", {})).ok, true);
      await app.own("ability", { ability: "updates", on: false });
      assert.equal((await gateway.ask("updates.open", {})).ok, false);
      assert.deepEqual(app.did.filter((each) => each.startsWith("open ")), ["open ms-settings:windowsupdate"]);
    });
  });
});

describe("a command", () => {
  // Seen on a real one: winget's own question stays in the taskbar while another window is in front.
  it("on Windows has the bar say where its question lies, for as long as Windows asks", async () => {
    const gateway = await gatewayHere();
    let asks = false;
    const app = await start({
      platform: "win32", args: ["--hidden"], figure: { signedIn: false },
      settings: {
        gateway: gateway.address, computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" },
        abilities: { screen: true, input: true, commands: true, updates: true, updatesUnasked: false },
      },
      program: (program, args) => {
        assert.match(`${program} ${args.join(" ")}`, /System32.tasklist\.exe .*consent\.exe/);
        return asks ? "\r\nconsent.exe                   4644 Console                    1     30.112 K\r\n" : "INFORMATION: Es werden keine Aufgaben ausgeführt.\r\n";
      },
    });
    await gateway.connected;
    const bar = () => app.window("bar")?.webContents.sent.at(-1)[1].what;
    const answered = gateway.ask("command.run", { command: "winget install VLC" });
    const command = () => app.started.find(({ args }) => args.some((each) => each.includes("winget")));
    for (const end = Date.now() + 5_000; !command(); await settled()) assert.ok(Date.now() < end);
    const said = [];
    for (const now of [false, true, false]) {
      asks = now;
      await tick(5_000);
      said.push(bar());
    }
    assert.deepEqual(said, ["The AI assistant is running a command: winget install VLC", "Windows asks for your permission: shield in the taskbar", "The AI assistant is running a command: winget install VLC"]);
    command()?.child.emit("close", 0);
    assert.equal((await answered).result.exitCode, 0);
  });
});

describe("a question of the app's own", () => {
  it("lies on top of the window it is about, and on none that nobody sees", async () => {
    const asked = /** @type {string[]} */ ([]);
    /** @type {import("./life.mjs").World["answers"]} */
    const answers = ({ message }, over) => {
      asked.push(`${message} ${over}`);
      return false;
    };
    const linked = await start({ settings: { gateway: GATEWAY, computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" } }, answers });
    await linked.choose("Settings");
    await linked.own("unlink");
    const app = await start({ answers });
    await app.choose("Open the window");
    await app.choose("Settings");
    const { webContents } = app.window("main");
    await app.says(webContents, "page", "link", "ABCD");
    app.window("main").hide();
    await app.says(webContents, "page", "link", "ABCD");
    webContents.emit("will-prevent-unload", { preventDefault: () => assert.fail("they stay") });
    assert.deepEqual(asked, ["Remove this computer from StarlingAI? settings", "Link this computer with StarlingAI? main", "Link this computer with StarlingAI? nothing", "Leave this page? nothing"]);
  });
});

/** The settings' own page, with elements that only keep what is set on them. @param {any} app */
async function settingsPage(app) {
  const { webContents } = app.window("settings");
  const element = () => Object.assign(new EventTarget(), { value: "", textContent: "", hidden: false, querySelector: el, focus() {}, append() {}, replaceChildren() {} });
  /** @type {Map<string, any>} */ const elements = new Map();
  /** @param {string} id @returns {any} */
  function el(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const document = { documentElement: {}, getElementById: el, querySelector: el, querySelectorAll: () => [], createElement: element };
  /** @param {string} action @param {unknown} [value] */
  const does = (action, value) => app.says(webContents, "own", action, value);
  /** @param {(state: unknown) => void} show */
  const onState = (show) => {
    webContents.send = (/** @type {string} */ _channel, /** @type {unknown} */ state) => show(state);
    void does("state").then(show);
  };
  runInNewContext(readFileSync(new URL("../src/ui/settings.js", import.meta.url), "utf8"), { document, window: { starlingOwn: { do: does, onState } }, Option: class {}, setTimeout, clearTimeout, scrollTo() {}, addEventListener() {} });
  await settled();
  return el;
}

describe("the settings", () => {
  const OTHER = "http://127.0.0.1:3001";

  it("show the address there is now, also while no figure has anything to tell after that", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({ authEnabled: true }));
    const app = await start({ settings: { gateway: GATEWAY, companion: false } });
    await app.choose("Settings");
    const el = await settingsPage(app);
    el("change").dispatchEvent(new Event("click"));
    const seen = () => [el("choosing").hidden, el("linking").hidden, el("gateway").textContent];
    assert.deepEqual(seen(), [false, true, ""]);
    el("typed").value = OTHER;
    el("choose").dispatchEvent(new Event("submit"));
    await settled();
    assert.deepEqual(seen(), [true, false, OTHER]);
  });

  it("take another gateway only when the person leaves the page of the one there was", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({ authEnabled: true }));
    const app = await start();
    await app.choose("Open the window");
    await app.choose("Settings");
    const main = app.window("main");
    main.webContents.unsaved = true;
    assert.deepEqual(await app.own("choose", OTHER), { ok: false, error: "Not linked." });
    assert.deepEqual([(await app.own("state")).gateway, app.window("main") === main], [GATEWAY, true]);
    app.answers = () => true;
    assert.deepEqual(await app.own("choose", OTHER), { ok: true });
    // A window of its own: what a page may ask for goes by the address it was opened with.
    const at = () => ["main", "figure"].map((kind) => app.window(kind).options.webPreferences.additionalArguments[0]);
    assert.deepEqual([main.isDestroyed(), at()], [true, Array(2).fill(`--gateway=${OTHER}`)]);
    // With nothing to be saved, the window closes by itself.
    assert.deepEqual([await app.own("choose", GATEWAY), at()], [{ ok: true }, Array(2).fill(`--gateway=${GATEWAY}`)]);
  });

  it("stay with the gateway there is when the person gives the other one up before it has answered", async () => {
    mock.method(globalThis, "fetch", (/** @type {string} */ _url, /** @type {{ signal: AbortSignal }} */ { signal }) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }));
    const app = await start();
    await app.choose("Settings");
    const choosing = app.own("choose", OTHER);
    await app.own("keep");
    assert.deepEqual([await choosing, (await app.own("state")).gateway], [{ ok: false, error: "" }, GATEWAY]);
    // No page was left for it, so none is opened.
    assert.equal(app.window("main"), undefined);
  });

  it("stay with the gateway there is also when the person gives the other one up while they are asked whether to leave its page", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({ authEnabled: true }));
    /** @type {(leaves: boolean) => void} */ let answer = () => {};
    const app = await start({ answers: () => new Promise((resolve) => { answer = resolve; }) });
    await app.choose("Open the window");
    await app.choose("Settings");
    const main = app.window("main");
    main.webContents.unsaved = true;
    const choosing = app.own("choose", OTHER);
    await settled();
    await app.own("keep");
    answer(true);
    const { ok, error } = await choosing;
    assert.deepEqual([ok, error, (await app.own("state")).gateway], [false, "", GATEWAY]);
    // The page they have left is there again.
    assert.deepEqual([main.isDestroyed(), app.window("main").options.webPreferences.additionalArguments[0]], [true, `--gateway=${GATEWAY}`]);
  });

  it("say whose assistant uses this computer, and so does the log", async () => {
    const { address } = await gatewayHere();
    const app = await start({ settings: { gateway: address } });
    await app.choose("Settings");
    assert.deepEqual(await app.own("link", { code: "ABCD", name: "Laptop" }), { ok: true });
    const { owner, log: [linked] } = await app.own("state");
    assert.deepEqual([owner, linked.what, linked.detail], ["Lena Example", "linked", `${address} (Lena Example)`]);
    // Its key does not open any more: nobody uses it.
    const lost = await start({ settings: { gateway: address, computer: { id: "pc-1", name: "Laptop", owner: "Lena Example" } } });
    await lost.choose("Settings");
    assert.equal((await lost.own("state")).owner, undefined);
  });

  it("tell the gateway which system this is: nobody has to allow a command for that", async () => {
    const { platform } = process; // the one this runs on: a name is read here, not made up
    const { address, heard, connected } = await gatewayHere();
    await start({ platform, settings: { gateway: address, computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "key" } } });
    await connected;
    for (const end = Date.now() + 5_000; heard.length === 0; await settled()) assert.ok(Date.now() < end);
    const { system } = /** @type {{ system?: string }} */ (heard[0]);
    assert.match(String(system), platform === "win32" ? /^Windows \d+/ : /^[A-Z][a-z]+ .*\d/);
  });

  it("do not take a wake word that would be missed too often, and say why", async () => {
    const app = await start();
    await app.choose("Settings");
    assert.deepEqual(await app.own("wakePhrase", " Computer  zwei"), { ok: true, word: "Computer zwei" });
    assert.match((await app.own("wakePhrase", "Computer 2")).error, /as words/);
    assert.match((await app.own("wakePhrase", "Hey you up there, please listen now")).error, /Six words/);
    assert.equal((await app.own("state")).wake.word, "Computer zwei");
    assert.deepEqual(await app.own("wakePhrase", "!"), { ok: true, word: "Hey Starling" });
  });

  it("say on Linux what holds there", async () => {
    const app = await start({ platform: "linux" });
    await app.choose("Settings");
    assert.match((await app.own("state")).texts.callKeyHint, /double click/);
  });
});
