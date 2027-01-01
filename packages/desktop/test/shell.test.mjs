// @ts-check
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Aside } from "../src/aside.mjs";
import { autostart, execPath } from "../src/autostart.mjs";
import { Linking } from "../src/linking.mjs";
import { navigation, opening, permitted } from "../src/navigation.mjs";
import { Notices } from "../src/notices.mjs";
import { Settings } from "../src/settings.mjs";
import { StopKey } from "../src/stopkey.mjs";
import { ALL_TEXTS, languageOf, settingsTexts, textsIn } from "../src/texts.mjs";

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
  /** @param {{ answers?: Record<string, () => Response | Promise<Response>>, yes?: boolean, linked?: boolean, chosen?: string, stays?: boolean, updates?: boolean }} [about] stays: something on the page there was is not saved */
  function linking({ answers = {}, yes = true, linked = false, chosen, stays = false, updates = false } = {}) {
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
    const leave = async () => { asked.push({ url: "left", init: {} }); return !stays; };
    const it = new Linking({ settings, request, platform: "linux", updates, say: textsIn("en", "linux"), linked: () => linked, disconnect, leave, confirm: async (question) => { questions.push(question); return yes; } });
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
    assert.deepEqual(open.asked.map(({ url }) => url), ["https://192.168.1.20:3001/api/auth/mode", "http://192.168.1.20:3001/api/auth/mode", "left"]);
    assert.match(open.questions[0].detail, /not encrypted/);
    const no = linking({ answers, yes: false });
    assert.equal((await no.it.choose("192.168.1.20:3001")).ok, false);
    assert.ok(no.asked.every(({ url }) => url !== "left"), "nothing is closed for an address that is not taken");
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

  it("keeps the one it has while somebody wants to save something on its pages first", async () => {
    const w = linking({ chosen: "https://old.example", stays: true, answers: { [`GET ${gateway}/api/auth/mode`]: mode } });
    assert.deepEqual(await w.it.choose(gateway), { ok: false, error: "Not linked." });
    assert.equal(w.settings.values.gateway, "https://old.example");
  });

  it("changes nothing once the person has given the address up, and is there for the next one at once", async () => {
    const answers = /** @type {Record<string, () => Response | Promise<Response>>} */ ({ "GET http://192.168.1.20:3001/api/auth/mode": mode });
    const w = linking({ chosen: "https://old.example", answers });
    answers[`GET ${gateway}/api/auth/mode`] = () => new Promise((_resolve, reject) => { w.asked[0].init.signal?.addEventListener("abort", () => reject(new Error("given up"))); });
    const choosing = w.it.choose("starling.example.org");
    w.it.giveUp();
    assert.equal(w.asked[0].init.signal?.aborted, true);
    assert.deepEqual(await choosing, { ok: false, error: "" });
    assert.deepEqual(w.asked.map(({ url }) => url), [`${gateway}/api/auth/mode`], "nor is it looked for without encryption");
    // Or while they are asked about it.
    const { confirm } = w.it;
    w.it.confirm = async () => { w.it.giveUp(); return true; };
    assert.deepEqual(await w.it.choose("http://192.168.1.20:3001"), { ok: false, error: "" });
    assert.equal(w.settings.values.gateway, "https://old.example");
    w.it.confirm = confirm;
    assert.deepEqual(await w.it.choose("http://192.168.1.20:3001"), { ok: true });
  });

  it("takes the address that was typed last, whichever answers first", async () => {
    /** @type {(answer: Response) => void} */ let late = () => {};
    const w = linking({ answers: { "GET https://slow.example/api/auth/mode": () => new Promise((resolve) => { late = resolve; }), [`GET ${gateway}/api/auth/mode`]: mode } });
    for (const [next, outcome, chosen] of /** @type {const} */ ([["no address", false, undefined], [gateway, true, gateway]])) {
      const first = w.it.choose("https://slow.example");
      assert.equal((await w.it.choose(next)).ok, outcome);
      late(mode());
      assert.deepEqual([await first, w.settings.values.gateway], [{ ok: false, error: "" }, chosen]);
    }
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

  it("remembers whose assistant uses this computer, where the gateway says it", async () => {
    for (const [owner, shown] of [[" Lena\n\tExample\u0007 ", "Lena Example"], ["😀".repeat(90), "😀".repeat(80)], [" ", undefined], [{ name: "x" }, undefined], [undefined, undefined]]) {
      const w = linking({ chosen: gateway, answers: { [`POST ${gateway}/api/computers/link`]: json({ id: "c1", name: "Laptop", key: "secret", owner }) } });
      await w.it.link({ code: "ABCD", name: "Laptop" });
      assert.deepEqual(new Settings(w.settings.file, sealer).values.computer, { id: "c1", name: "Laptop", ...(shown ? { owner: shown } : {}) });
    }
  });

  it("begins with commands switched off and updates asked about, whatever was allowed before", async () => {
    const w = linking({ chosen: gateway, answers: { [`POST ${gateway}/api/computers/link`]: json({ id: "c1", name: "Laptop", key: "secret" }) } });
    w.settings.update({ abilities: { screen: false, input: true, commands: true, updates: true, updatesUnasked: true }, stopped: true });
    await w.it.link({ code: "ABCD", name: "Laptop" });
    assert.deepEqual(w.settings.values.abilities, { screen: true, input: true, commands: false, updates: true, updatesUnasked: false });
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
    assert.doesNotMatch(w.questions[0].detail, /updates/);
    const withUpdates = linking({ chosen: gateway, yes: false, updates: true });
    await withUpdates.it.link({ code: "ABCD", name: "Laptop", asked: true });
    assert.match(withUpdates.questions[0].detail, /updates of the system.*password/s);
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

describe("notices of the system", () => {
  setFlagsFromString("--expose-gc");
  const collect = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    runInNewContext("gc")();
  };
  /** As the system does, it keeps none of them itself. */
  function shown() {
    /** @type {string[]} */ const done = [];
    /** @type {WeakRef<EventEmitter>[]} */ const each = [];
    const notices = new Notices({
      create: ({ title, body }) => {
        const notice = Object.assign(new EventEmitter(), { show: () => void done.push(`${title}: ${body}`), close: () => void done.push(`closed: ${body}`) });
        each.push(new WeakRef(notice));
        return /** @type {any} */ (notice);
      },
      onClick: () => void done.push("clicked"),
    });
    return { notices, done, each };
  }

  it("bring the window when they are clicked, also after they lay there for long, and more than once", async () => {
    const { notices, done, each } = shown();
    notices.show({ title: "Report", message: "is ready" });
    await collect();
    each[0].deref()?.emit("click");
    each[0].deref()?.emit("close");
    await collect();
    each[0].deref()?.emit("click");
    assert.deepEqual(done, ["Report: is ready", "clicked", "clicked"]);
  });

  it("are kept in mind, the last twenty of them", async () => {
    const { notices, each } = shown();
    for (let count = 1; count <= 22; count += 1) notices.show({ id: String(count), message: "x" });
    await collect();
    assert.deepEqual(each.map((notice) => notice.deref() !== undefined), Array.from({ length: 22 }, (_, index) => index >= 2));
  });

  it("take the place of the one before about the same", async () => {
    const { notices, done, each } = shown();
    for (const [id, message] of [["a", "1"], ["b", "2"], ["a", "3"], [undefined, "4"], ["", "5"]]) notices.show({ id, message });
    assert.deepEqual(done, ["1", "2", "closed", "3", "4", "5"].map((body) => (body === "closed" ? "closed: 1" : `StarlingAI: ${body}`)));
    await collect();
    assert.equal(each[0].deref(), undefined);
  });

  it("are not as long as somebody else likes, nor anything but text", () => {
    const { notices, done } = shown();
    notices.show({ title: "😀".repeat(300), message: "y".repeat(9_000) });
    notices.show(/** @type {any} */ (undefined));
    assert.deepEqual(done, [`${"😀".repeat(200)}: ${"y".repeat(2_000)}`, "StarlingAI: "]);
  });
});

describe("the key that stops everything", () => {
  /** @param {{ platform?: string, possible?: boolean, others?: string[] }} [about] others: keys another program has */
  function stopKey({ platform = "linux", possible = true, others = [] } = {}) {
    /** @type {Map<string, () => void>} */ const held = new Map();
    let pressed = 0;
    const key = new StopKey({
      platform, possible, onPress: () => { pressed += 1; },
      keys: {
        register: (name, press) => !others.includes(name) && !held.has(name) && Boolean(held.set(name, press)),
        unregister: (name) => void held.delete(name), isRegistered: (name) => held.has(name),
      },
    });
    return { key, held: () => [...held.keys()], press: (/** @type {string} */ name) => { held.get(name)?.(); return pressed; }, others };
  }
  const KEY = "CommandOrControl+Shift+F12";
  const LEFT = ["F12", "CommandOrControl+F12", "Shift+F12"];

  it("is taken while the assistant works here, and another program's at other times", () => {
    const { key, held, press, others } = stopKey();
    assert.deepEqual([key.had, held()], [true, []], "tried at the start, for the settings to say so");
    key.take();
    key.take();
    assert.deepEqual([key.had, held(), press(KEY)], [true, [KEY], 1]);
    key.giveBack();
    assert.deepEqual([key.had, held()], [true, []]);
    others.push(KEY);
    key.take();
    assert.equal(key.had, false);
    assert.equal(stopKey({ others: [KEY] }).key.had, false);
    const wayland = stopKey({ possible: false });
    wayland.key.take();
    wayland.key.pressing([]);
    assert.deepEqual([wayland.key.had, wayland.held()], [false, []]);
  });

  it("is what is left of it as well when the assistant presses keys on X11, and until whoever had begun is through", ({ mock }) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    for (const other of LEFT) {
      const { key, held, press } = stopKey({ others: [other] });
      const ours = LEFT.filter((name) => name !== other);
      key.take();
      key.pressing();
      assert.deepEqual(held(), [KEY], "nothing was pressed yet");
      for (const keys of [[], ["ctrl", "s"], []]) {
        key.pressing(keys);
        mock.timers.tick(60_000);
        assert.deepEqual(held(), [KEY, ...ours], "however long it takes");
        key.pressing();
        mock.timers.tick(1_500);
      }
      assert.deepEqual([key.had, held(), ours.map(press), press(other)], [true, [KEY, ...ours], [1, 2], 2], "whoever else has one of those");
      mock.timers.tick(500);
      assert.deepEqual(held(), [KEY], "F12 is the front program's again");
    }
    const windows = stopKey({ platform: "win32" });
    windows.key.pressing([]);
    assert.deepEqual(windows.held(), []);
  });

  it("is not what the assistant presses itself: its F12 is meant for the program in front", ({ mock }) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { key, held } = stopKey();
    key.take();
    key.pressing([]);
    key.pressing();
    key.pressing(["shift", "f12"]);
    assert.deepEqual(held(), [KEY]);
    // Ctrl and Shift were let go of for that as well.
    key.pressing();
    assert.deepEqual(held(), [KEY, ...LEFT]);
    mock.timers.tick(2_000);
    assert.deepEqual(held(), [KEY]);
  });

  it("is given back as a whole, and nothing of it is taken by what was under way", ({ mock }) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    for (const under of [() => {}, (/** @type {StopKey} */ key) => key.pressing()]) {
      const { key, held } = stopKey();
      key.take();
      key.pressing([]);
      under(key);
      key.giveBack();
      assert.deepEqual(held(), []);
      key.pressing();
      assert.deepEqual(held(), []);
      // Nor does the end of the time before take anything from what begins now.
      key.pressing([]);
      mock.timers.tick(60_000);
      assert.deepEqual(held(), LEFT);
    }
  });
});

describe("starting with the sign-in", () => {
  const app = { isPackaged: true, getLoginItemSettings: () => /** @type {any} */ ({ openAtLogin: false }), setLoginItemSettings: () => undefined };
  const mount = join(folder, ".mount_Starling");
  const program = join(mount, "starlingai-desktop");
  mkdirSync(mount);
  writeFileSync(program, "");
  const file = join(folder, "autostart", "starlingai-desktop.desktop");
  /** @param {string} APPIMAGE @param {string} [APPDIR] */
  const startedFrom = (APPIMAGE, APPDIR = mount) => {
    const starts = autostart(app, { platform: "linux", env: { XDG_CONFIG_HOME: folder, APPIMAGE, APPDIR }, program });
    assert.ok(starts);
    return starts;
  };
  const written = () => readFileSync(file, "utf8");

  it("writes and removes its file on Linux, with the AppImage's own path", () => {
    const starts = startedFrom("/home/a b/Starling 100%.AppImage");
    assert.equal(starts.on(), false);
    starts.set(true);
    assert.equal(starts.on(), true);
    assert.match(written(), /^Exec="\/home\/a b\/Starling 100%%\.AppImage" --hidden$/m);
    starts.set(false);
    assert.equal(starts.on(), false);
    starts.set(false);
  });

  it("is on only when it will happen: the desktop's own settings can switch it off, and another version is not this one", () => {
    const starts = startedFrom("/home/u/StarlingAI-1.AppImage");
    starts.set(true);
    const mine = written();
    for (const [text, on] of /** @type {const} */ ([
      [mine.replace("enabled=true", "enabled=false"), false], [mine.replace("enabled=true", "enabled = false"), false], [`${mine}Hidden=true\n`, false], [`${mine}Hidden=false\n`, true],
      [mine.replaceAll("\n", "\r\n"), true], [mine.replace("StarlingAI-1", "StarlingAI-10"), false], [mine.replace(" --hidden", ""), false],
    ])) {
      writeFileSync(file, text);
      assert.equal(starts.on(), on, text);
    }
    starts.set(true);
    startedFrom("/home/u/Editor.AppImage", join(folder, "autostart")).set(true);
    assert.ok(!written().includes("Editor"), "the AppImage in whose terminal it was started is not this one");
  });

  it("goes on with the version that is there once the one before is gone", () => {
    const [before, now] = ["Starling $ 100% 1.AppImage", "StarlingAI-2.AppImage"].map((name) => join(folder, name));
    writeFileSync(before, "");
    startedFrom(before).set(true);
    startedFrom(now).renew();
    assert.equal(startedFrom(before).on(), true, "both are there: the person chose this one");
    rmSync(before);
    const off = written().replace("enabled=true", "enabled=false");
    startedFrom(now).renew();
    assert.equal(startedFrom(now).on(), true);
    writeFileSync(file, off);
    startedFrom(now).renew();
    assert.equal(written(), off, "switched off stays off");
    rmSync(file);
    startedFrom(now).renew();
    assert.equal(startedFrom(now).on(), false);
  });

  it("is on in the version before as well, which still runs while its file is gone: the newer one starts", () => {
    const [before, now] = ["StarlingAI-3.AppImage", "StarlingAI-4.AppImage"].map((name) => join(folder, name));
    for (const each of [before, now]) writeFileSync(each, "");
    startedFrom(now).set(true);
    const on = () => startedFrom(before).on();
    assert.equal(on(), false, "both are there: the person chose the other one");
    rmSync(before);
    assert.equal(on(), true);
    rmSync(now);
    assert.equal(on(), false, "neither is there");
    rmSync(file);
    assert.equal(on(), false);
  });

  it("does not keep the app from starting when it cannot be written anew", (test) => {
    test.mock.method(console, "error", () => undefined);
    startedFrom(join(folder, "gone.AppImage")).set(true);
    chmodSync(file, 0o444);
    startedFrom("/home/u/StarlingAI-2.AppImage").renew();
    chmodSync(file, 0o644);
    rmSync(file);
  });

  it("is what Windows will do, not what was once written there", () => {
    /** @type {any[]} */ const asked = [];
    const windows = autostart({
      ...app, getLoginItemSettings: (about) => { asked.push(about); return /** @type {any} */ ({ openAtLogin: true, executableWillLaunchAtLogin: false }); }, setLoginItemSettings: (about) => void asked.push(about),
    }, { platform: "win32" });
    assert.equal(windows?.on(), false, "switched off in the task manager");
    windows?.set(true);
    windows?.renew();
    assert.deepEqual(asked, [{ args: ["--hidden"] }, { openAtLogin: true, args: ["--hidden"] }]);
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

  it("say on Linux what holds there: what a click on the icon does, and that it has no number", () => {
    const [english, german] = [settingsTexts("en", "linux"), settingsTexts("de", "linux")];
    assert.match(english.callKeyHint, /double click/);
    assert.match(german.callKeyHint, /Doppelklick/);
    for (const hint of [english.quietHint, german.quietHint]) assert.doesNotMatch(hint, /count|zähl/);
    assert.equal(english.quit, ALL_TEXTS.en.quit);
    assert.deepEqual(settingsTexts("de", "darwin"), ALL_TEXTS.de);
  });

  it("say on Windows what holds there: that it asks for a yes, and for no password", () => {
    // There is no copy there that can only look, and nothing that can be allowed for good.
    const never = /LookOnly|Unasked|NotAllowed|StillAllowed/;
    for (const language of /** @type {const} */ (["en", "de"])) {
      const about = (/** @type {string} */ platform) => Object.entries(settingsTexts(language, platform)).filter(([name]) => /updates/i.test(name) && !never.test(name)).map(([, text]) => text).join("\n");
      assert.match(about("linux"), /password|Passwort/);
      assert.doesNotMatch(about("win32"), /password|Passwort|finishes it|zu Ende gebracht/);
      assert.match(about("win32"), /Windows/);
    }
  });

  it("are something else on one system in both languages, or in none, with the same values to fill in", () => {
    for (const platform of ["linux", "win32"]) {
      const [english, german] = [settingsTexts("en", platform), settingsTexts("de", platform)];
      for (const name of /** @type {(keyof typeof ALL_TEXTS.en)[]} */ (Object.keys(ALL_TEXTS.en))) {
        assert.equal(english[name] !== ALL_TEXTS.en[name], german[name] !== ALL_TEXTS.de[name], name);
        assert.deepEqual(english[name].match(/%\w+%/g), ALL_TEXTS.en[name].match(/%\w+%/g), name);
        assert.deepEqual(german[name].match(/%\w+%/g), ALL_TEXTS.en[name].match(/%\w+%/g), name);
      }
    }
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
