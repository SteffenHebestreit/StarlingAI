// @ts-check
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Aside } from "../src/aside.mjs";
import { autostart, execPath } from "../src/autostart.mjs";
import { Linking } from "../src/linking.mjs";
import { navigation, opening, permitted } from "../src/navigation.mjs";
import { Settings } from "../src/settings.mjs";
import { ALL_TEXTS, languageOf, textsIn } from "../src/texts.mjs";

const folder = mkdtempSync(join(tmpdir(), "sai-desktop-shell-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const gateway = "https://starling.example.org";

describe("where a page may lead", () => {
  /** @param {Partial<Parameters<typeof navigation>[0]>} step */
  const from = (step) => navigation({ from: `${gateway}/stage`, to: gateway, gateway, redirect: false, signsIn: true, ...step });

  it("within the gateway it stays, everything else is the browser's", () => {
    assert.equal(from({ to: `${gateway}/computers` }), "stay");
    assert.equal(from({ to: "https://example.org/" }), "browser");
    assert.equal(from({ to: "http://starling.example.org/" }), "browser", "another scheme is another origin");
    assert.equal(from({ to: "https://starling.example.org.evil.example/" }), "browser");
    assert.equal(from({ to: "mailto:someone@example.org" }), "browser");
  });

  it("no file, no program, no script", () => {
    for (const to of ["file:///etc/passwd", "javascript:alert(1)", "ms-settings:", "smb://server/share", "data:text/html,x", "nonsense"]) assert.equal(from({ to }), "no", to);
  });

  it("the sign-in at an identity provider, only by the gateway's redirect and only in the main window", () => {
    assert.equal(from({ to: "https://id.example.org/login", redirect: true }), "stay");
    assert.equal(from({ from: "https://id.example.org/login", to: "https://other.example.org/mfa" }), "stay");
    assert.equal(from({ from: "https://id.example.org/login", to: `${gateway}/?sso=1` }), "stay");
    assert.equal(from({ to: "https://id.example.org/login", redirect: true, signsIn: false }), "browser");
    assert.equal(from({ from: "about:blank", to: "https://example.org", signsIn: false }), "browser");
  });

  it("without a gateway nothing is the gateway's", () => {
    assert.equal(navigation({ from: "", to: "file:///x", gateway: undefined, redirect: false, signsIn: false }), "no");
    assert.equal(opening("https://example.org", undefined), "browser");
  });

  it("windows are for the gateway's pages and what they made themselves", () => {
    for (const url of ["", "about:blank", `${gateway}/sessions`, `blob:${gateway}/0a1b`]) assert.equal(opening(url, gateway), "window", url);
    for (const url of ["https://example.org", "http://starling.example.org", "mailto:a@example.org"]) assert.equal(opening(url, gateway), "browser", url);
    for (const url of ["blob:https://evil.example/0a1b", "file:///etc/passwd", "vbscript:x"]) assert.equal(opening(url, gateway), "no", url);
  });

  it("the microphone for the gateway, the camera for nobody", () => {
    /** @param {Partial<Parameters<typeof permitted>[0]>} asked */
    const may = (asked) => permitted({ permission: "media", origin: `${gateway}/`, gateway, media: ["audio"], ...asked });
    assert.equal(may({}), true);
    assert.equal(may({ media: ["audio", "video"] }), false);
    assert.equal(may({ media: ["video"] }), false);
    assert.equal(may({ media: [] }), false);
    assert.equal(may({ origin: "https://id.example.org/" }), false);
    assert.equal(may({ origin: undefined, gateway: undefined }), false);
    assert.equal(may({ permission: "notifications" }), true);
    for (const permission of ["geolocation", "clipboard-read", "openExternal", "display-capture", "usb", "fileSystem"]) assert.equal(may({ permission }), false, permission);
  });
});

describe("linking", () => {
  let count = 0;
  const sealer = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" };
  /** @param {{ answers?: Record<string, () => Response | Promise<Response>>, yes?: boolean, linked?: boolean, chosen?: string }} [about] */
  function linking({ answers = {}, yes = true, linked = false, chosen } = {}) {
    const settings = new Settings(join(folder, `settings-${count += 1}.json`), sealer);
    if (chosen) settings.update({ gateway: chosen });
    /** @type {{ url: string, init: RequestInit }[]} */ const asked = [];
    /** @type {import("../src/linking.mjs").Question[]} */ const questions = [];
    const request = /** @type {typeof fetch} */ (async (url, init = {}) => {
      asked.push({ url: String(url), init });
      const answer = answers[`${init.method ?? "GET"} ${String(url)}`];
      if (!answer) throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
      return answer();
    });
    const disconnect = () => void asked.push({ url: "disconnected", init: {} });
    const it = new Linking({ settings, request, platform: "linux", say: textsIn("en"), linked: () => linked, disconnect, confirm: async (question) => { questions.push(question); return yes; } });
    return { it, settings, asked, questions };
  }
  /** @param {unknown} body @param {number} [status] */
  const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status });
  const mode = json({ authEnabled: true, provider: "builtin" });

  it("finds the gateway by https first, and takes http over a network only with a yes", async () => {
    const secure = linking({ answers: { [`GET ${gateway}/api/auth/mode`]: mode } });
    assert.deepEqual(await secure.it.choose("starling.example.org/stage?x=1"), { ok: true });
    assert.equal(secure.settings.values.gateway, gateway);
    assert.equal(secure.questions.length, 0);

    const answers = { "GET http://192.168.1.20:3001/api/auth/mode": mode };
    const open = linking({ answers });
    assert.deepEqual(await open.it.choose("192.168.1.20:3001"), { ok: true });
    assert.deepEqual(open.asked.map(({ url }) => url), ["https://192.168.1.20:3001/api/auth/mode", "http://192.168.1.20:3001/api/auth/mode"]);
    assert.match(open.questions[0].detail, /not encrypted/);
    const no = linking({ answers, yes: false });
    assert.equal((await no.it.choose("192.168.1.20:3001")).ok, false);
    assert.equal(no.settings.values.gateway, undefined);
    const own = linking({ answers: { "GET http://localhost:3001/api/auth/mode": mode } });
    assert.deepEqual(await own.it.choose("localhost:3001"), { ok: true });
    assert.equal(own.questions.length, 0);
  });

  it("asks before it goes on with another host than the one that was typed", async () => {
    const elsewhere = () => Object.defineProperty(mode(), "url", { value: "https://evil.example/api/auth/mode" });
    const answers = { "GET http://starling.example.org/api/auth/mode": elsewhere };
    const no = linking({ answers, yes: false });
    assert.equal((await no.it.choose("starling.example.org")).ok, false);
    assert.match(no.questions[0].detail, /starling\.example\.org leads to\nhttps:\/\/evil\.example/);
    assert.equal(no.settings.values.gateway, undefined);
    const yes = linking({ answers });
    assert.deepEqual(await yes.it.choose("starling.example.org"), { ok: true });
    assert.equal(yes.settings.values.gateway, "https://evil.example");
    // The same host with a certificate is what one hopes for.
    const better = linking({ answers: { "GET http://starling.example.org/api/auth/mode": () => Object.defineProperty(mode(), "url", { value: `${gateway}/api/auth/mode` }) } });
    assert.deepEqual(await better.it.choose("http://starling.example.org"), { ok: true });
    assert.equal(better.questions.length, 0);
  });

  it("knows nothing any more of the gateway it had before", async () => {
    const w = linking({ answers: { [`GET ${gateway}/api/auth/mode`]: mode } });
    w.settings.link({ gateway: "https://old.example", id: "c1", name: "Laptop", key: "secret" });
    w.settings.update({ product: "Old" });
    await w.it.choose(gateway);
    const { computer, key, product } = w.settings.values;
    assert.deepEqual([computer, key, product], [undefined, undefined, undefined]);
  });

  it("learns what this StarlingAI calls itself, and keeps it when it cannot ask", async () => {
    const answers = /** @type {Record<string, () => Response>} */ ({ [`GET ${gateway}/api/product`]: json({ name: " Acme AI " }) });
    const w = linking({ chosen: gateway, answers });
    await w.it.learnName();
    assert.equal(w.settings.values.product, "Acme AI");
    for (const answer of [json({}), json({ name: " " }), () => new Response("<html>", { status: 502 })]) {
      answers[`GET ${gateway}/api/product`] = answer;
      await w.it.learnName();
      assert.equal(w.settings.values.product, "Acme AI");
    }
  });

  it("does not take anything else for a gateway", async () => {
    for (const answer of [json({ hello: 1 }), () => new Response("<html>"), json({ authEnabled: true }, 500)]) {
      const w = linking({ answers: { [`GET ${gateway}/api/auth/mode`]: answer } });
      const outcome = await w.it.choose(gateway);
      assert.equal(outcome.ok, false);
      assert.equal(w.settings.values.gateway, undefined);
    }
    const gone = await linking().it.choose(gateway);
    assert.match(gone.ok ? "" : gone.error, /ECONNREFUSED/);
    assert.equal((await linking().it.choose("no address")).ok, false);
    assert.equal((await linking({ linked: true }).it.choose(gateway)).ok, false);
  });

  it("gives the code once and keeps the key", async () => {
    const w = linking({ chosen: gateway, answers: { [`POST ${gateway}/api/computers/link`]: json({ id: "c1", name: "Laptop", key: "secret" }) } });
    assert.deepEqual(await w.it.link({ code: " ABCD-1234 ", name: "Laptop" }), { ok: true });
    assert.deepEqual(JSON.parse(String(w.asked[0].init.body)), { code: "ABCD-1234", name: "Laptop", platform: "linux" });
    assert.equal(w.asked[0].init.redirect, "error", "a code goes nowhere else");
    assert.equal(w.settings.key(), "secret");
    assert.equal(w.questions.length, 0, "typed by the person in the app's own window");
  });

  it("begins with commands switched off, whatever was allowed before", async () => {
    const w = linking({ chosen: gateway, answers: { [`POST ${gateway}/api/computers/link`]: json({ id: "c1", name: "Laptop", key: "secret" }) } });
    w.settings.update({ abilities: { screen: false, input: true, commands: true }, stopped: true });
    await w.it.link({ code: "ABCD", name: "Laptop" });
    assert.deepEqual(w.settings.values.abilities, { screen: true, input: true, commands: false });
    assert.equal(w.settings.values.stopped, false);
  });

  it("is not linked with a gateway the person has left meanwhile, and says so there", async () => {
    const w = linking({ chosen: gateway, answers: {
      [`POST ${gateway}/api/computers/link`]: () => { w.settings.update({ gateway: "https://other.example.org" }); return json({ id: "c1", name: "Laptop", key: "secret" })(); },
      [`DELETE ${gateway}/api/computers/self`]: json({ ok: true }),
    } });
    assert.equal((await w.it.link({ code: "ABCD", name: "Laptop" })).ok, false);
    assert.equal(w.settings.key(), undefined);
    assert.equal(w.settings.values.gateway, "https://other.example.org");
    assert.equal(new Headers(w.asked[1].init.headers).get("authorization"), "Bearer secret");
  });

  it("asks the person here when a page wants it", async () => {
    const w = linking({ chosen: gateway, yes: false });
    assert.equal((await w.it.link({ code: "ABCD", name: "Laptop", asked: true })).ok, false);
    assert.equal(w.asked.length, 0, "nothing was sent before the yes");
    assert.match(w.questions[0].detail, /starling\.example\.org/);
  });

  it("says why not", async () => {
    /** @param {() => Response} answer */
    const told = async (answer) => {
      const outcome = await linking({ chosen: gateway, answers: { [`POST ${gateway}/api/computers/link`]: answer } }).it.link({ code: "x", name: "n" });
      return outcome.ok ? "" : outcome.error;
    };
    assert.match(await told(json({ error: "no" }, 404)), /not valid/);
    assert.match(await told(json({ error: "no" }, 429)), /ten minutes/);
    assert.equal(await told(json({ error: "The computer needs a name." }, 400)), "The computer needs a name.");
    assert.match(await told(() => new Response("<html>", { status: 502 })), /502/);
    assert.match(await told(json({ id: "c1", name: "Laptop", key: "a\nb" })), /not taken/);
    assert.equal((await linking({ chosen: gateway }).it.link({ code: "", name: "n" })).ok, false);
    assert.equal((await linking().it.link({ code: "x", name: "n" })).ok, false);
  });

  it("forgets the key also when the gateway is away", async () => {
    const away = linking({ chosen: gateway });
    away.settings.link({ gateway, id: "c1", name: "Laptop", key: "secret" });
    assert.equal(await away.it.unlink(), false);
    assert.equal(away.settings.key(), undefined);
    const there = linking({ chosen: gateway, answers: { [`DELETE ${gateway}/api/computers/self`]: json({ ok: true }) } });
    there.settings.link({ gateway, id: "c1", name: "Laptop", key: "secret" });
    assert.equal(await there.it.unlink(), true);
    const [first, second] = there.asked;
    assert.equal(first.url, "disconnected", "before anything else: until the answer comes, more could be asked of this computer");
    assert.equal(new Headers(second.init.headers).get("authorization"), "Bearer secret");
    assert.equal(second.init.redirect, "error", "the key goes nowhere else");
  });
});

describe("the app's window", () => {
  function window({ inTheWay = true } = {}) {
    const calls = /** @type {string[]} */ ([]);
    const state = { inTheWay };
    return { calls, state, window: { inTheWay: () => state.inTheWay, minimize: () => { calls.push("away"); state.inTheWay = false; }, bringBack: () => { calls.push("back"); state.inTheWay = true; } } };
  }

  it("steps aside when work on the screen begins, and comes back when it is done", async () => {
    const w = window();
    const aside = new Aside(() => w.window, 0);
    await aside.makeRoom();
    await aside.makeRoom();
    assert.deepEqual(w.calls, ["away"]);
    aside.done();
    aside.done();
    assert.deepEqual(w.calls, ["away", "back"]);
  });

  it("comes back for a question, and steps aside again after it", async () => {
    const w = window();
    const aside = new Aside(() => w.window, 0);
    await aside.makeRoom();
    aside.needed();
    await aside.makeRoom();
    assert.deepEqual(w.calls, ["away", "back", "away"]);
  });

  it("stays where the person put it", async () => {
    const w = window();
    const aside = new Aside(() => w.window, 0);
    await aside.makeRoom();
    w.state.inTheWay = true; // the person brought it back to look
    await aside.makeRoom();
    assert.deepEqual(w.calls, ["away"]);
    const hidden = window({ inTheWay: false });
    const none = new Aside(() => hidden.window, 0);
    await none.makeRoom();
    none.needed();
    none.done();
    assert.deepEqual(hidden.calls, [], "it was not this app that put it away");
    await new Aside(() => undefined, 0).makeRoom();
  });
});

describe("starting with the sign-in", () => {
  const app = { isPackaged: true, getLoginItemSettings: () => /** @type {any} */ ({ openAtLogin: false }), setLoginItemSettings: () => undefined };

  it("writes and removes its file on Linux, with the AppImage's own path", () => {
    const starts = autostart(app, { platform: "linux", env: { XDG_CONFIG_HOME: folder, APPIMAGE: "/home/a b/Starling 100%.AppImage" }, program: "/tmp/.mount/app" });
    assert.ok(starts);
    assert.equal(starts.on(), false);
    starts.set(true);
    assert.equal(starts.on(), true);
    assert.match(readFileSync(join(folder, "autostart", "starlingai-desktop.desktop"), "utf8"), /^Exec="\/home\/a b\/Starling 100%%\.AppImage" --hidden$/m);
    starts.set(false);
    assert.equal(starts.on(), false);
    starts.set(false);
  });

  it("is not offered where the app is not installed, and quotes what a shell would take apart", () => {
    assert.equal(autostart({ ...app, isPackaged: false }, { platform: "linux" }), undefined);
    assert.equal(execPath('/a"b$c`d\\e'), '"/a\\"b\\$c\\`d\\\\e"');
  });
});

describe("the package", () => {
  it("has the version of the StarlingAI it is released with", () => {
    /** @param {string} path */
    const versionIn = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")).version;
    assert.equal(versionIn("../package.json"), versionIn("../../../package.json"));
  });
});

describe("texts", () => {
  it("are there in both languages, with the same values to fill in", () => {
    assert.deepEqual(Object.keys(ALL_TEXTS.de).sort(), Object.keys(ALL_TEXTS.en).sort());
    for (const [name, english] of Object.entries(ALL_TEXTS.en)) {
      const german = ALL_TEXTS.de[/** @type {keyof typeof ALL_TEXTS.en} */ (name)];
      assert.deepEqual(german.match(/%\w+%/g), english.match(/%\w+%/g), name);
      assert.ok(german.trim() && english.trim(), name);
    }
  });

  it("follow the system's language, and are filled in", () => {
    assert.deepEqual(["de", "de-AT", "en-US", "fr"].map(languageOf), ["de", "de", "en", "en"]);
    assert.match(textsIn("de")("linkDetail", { gateway }), /^https:\/\/starling\.example\.org\n/);
  });

  it("name every element of the app's own pages and every entry of the log", () => {
    const page = readFileSync(new URL("../src/ui/settings.html", import.meta.url), "utf8");
    for (const [, name] of page.matchAll(/data-text="([^"]+)"/g)) assert.ok(name in ALL_TEXTS.en, name);
    const sources = ["computer.mjs", "main.mjs"].map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")).join("\n");
    const logged = [...sources.matchAll(/log\.add\("([^"]+)"/g)].map(([, what]) => what);
    assert.ok(logged.length > 10);
    for (const what of logged) assert.ok(`log_${what}` in ALL_TEXTS.en, what);
    for (const state of ["off", "connecting", "online", "waiting", "unlinked", "outdated", "keyLost"]) assert.ok(`state_${state}` in ALL_TEXTS.en, state);
  });
});
