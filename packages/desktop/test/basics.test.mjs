// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { addressesOf, isOpenOnTheNetwork } from "../src/address.mjs";
import { isLockScreen, refusal } from "../src/guard.mjs";
import { parseKeys, windowsKey, xKey } from "../src/keys.mjs";
import { ActivityLog } from "../src/log.mjs";
import { Settings } from "../src/settings.mjs";

describe("the gateway's address", () => {
  it("is taken as people write it: with or without a scheme, or a link to any page", () => {
    assert.deepEqual(addressesOf(" starling.example.org "), ["https://starling.example.org", "http://starling.example.org"]);
    assert.deepEqual(addressesOf("192.0.2.10:3001"), ["https://192.0.2.10:3001", "http://192.0.2.10:3001"]);
    assert.deepEqual(addressesOf("http://192.0.2.10:3001/stage?x=1"), ["http://192.0.2.10:3001"]);
    assert.deepEqual(addressesOf("HTTPS://Example.org/"), ["https://example.org"]);
    for (const wrong of ["", "  ", "two words", "file:///etc/passwd", "javascript:alert(1)//", "http://", "https://user:pass@example.org", undefined]) {
      assert.deepEqual(addressesOf(wrong), [], String(wrong));
    }
  });

  it("is open to others on the way when it is http and not this computer", () => {
    for (const open of ["http://192.0.2.10:3001", "http://starling.example.org", "http://127.example.org", "http://notlocalhost"]) assert.equal(isOpenOnTheNetwork(open), true, open);
    for (const closed of ["https://192.0.2.10", "http://localhost:3001", "http://127.0.0.1:3001", "http://[::1]:3001", "http://starling.localhost"]) assert.equal(isOpenOnTheNetwork(closed), false, closed);
  });
});

describe("keys", () => {
  it("are read as a model writes them, modifiers first", () => {
    assert.deepEqual(parseKeys("s+ctrl"), ["ctrl", "s"]);
    assert.deepEqual(parseKeys("Strg + Umschalt + Esc"), ["ctrl", "shift", "escape"]);
    assert.deepEqual(parseKeys('["win","r"]'), ["super", "r"]);
    assert.deepEqual(parseKeys("ctrl++"), ["ctrl", "plus"]);
    assert.deepEqual(parseKeys("+"), ["plus"]);
    assert.deepEqual(parseKeys("F12"), ["f12"]);
    for (const wrong of ["", "ctrl+hyper", "constructor", "ctrl+toString", "f25", "ctrl+ab", "a+b+c+d+e+f"]) assert.throws(() => parseKeys(wrong), Error, wrong);
  });

  it("have a code on each system", () => {
    assert.deepEqual(["ctrl", "a", "7", "f1", "f12", "super", "pagedown"].map(windowsKey), [0x11, 0x41, 0x37, 0x70, 0x7b, 0x5b, 0x22]);
    assert.deepEqual(["ctrl", "a", "f12", "enter", "pageup"].map(xKey), ["ctrl", "a", "F12", "Return", "Prior"]);
  });
});

describe("the windows that are left alone", () => {
  /** @param {Partial<import("../src/guard.mjs").Target>} over */
  const target = (over) => ({ pid: 10, process: "notepad.exe", title: "Notes", className: "Notepad", ...over });
  const own = { ownPids: new Set([77]), ownTitles: ["StarlingAI", ""] };
  /** @param {Partial<import("../src/guard.mjs").Target>} over @param {{ keyboard?: boolean, pastes?: boolean }} [how] */
  const refused = (over, { keyboard = false, pastes = false } = {}) => refusal(target(over), { ...own, keyboard, pastes });

  it("an ordinary window is not one of them", () => {
    assert.equal(refused({}), undefined);
    assert.equal(refused({}, { keyboard: true, pastes: true }), undefined);
    assert.equal(refusal(undefined, { ...own, keyboard: true }), undefined);
    // The name alone makes no window StarlingAI's: an editor with the project open is an editor.
    assert.equal(refused({ process: "Code", title: "StarlingAI - Visual Studio Code" }, { keyboard: true }), undefined);
    assert.equal(refused({ process: "chrome", title: "Weather" }), undefined);
  });

  it("StarlingAI's own are, in the app and in a browser", () => {
    assert.match(String(refused({ pid: 77 })), /StarlingAI app itself/);
    assert.match(String(refused({ process: "chrome.exe", title: "starlingai - Google Chrome" })), /approves/);
    assert.match(String(refused({ process: "", className: "Navigator, firefox", title: "StarlingAI — Mozilla Firefox" })), /approves/);
    for (const browser of [{ process: "epiphany" }, { process: "", className: "org.gnome.Epiphany, org.gnome.Epiphany" }, { process: "epiphany-browser" }, { process: "waterfox.exe" }, { process: "floorp" }]) {
      assert.match(String(refused({ ...browser, title: "StarlingAI" })), /approves/, JSON.stringify(browser));
    }
  });

  it("those that ask for a password are, and those with administrator rights", () => {
    assert.match(String(refused({ process: "CredentialUIBroker" })), /password/);
    assert.match(String(refused({ process: "/usr/libexec/polkit-gnome-authentication-agent-1" })), /password/);
    assert.match(String(refused({ elevated: true })), /administrator/);
    for (const keeper of [
      { process: "seahorse" }, { process: "", className: "org.gnome.seahorse.Application, org.gnome.seahorse.Application" }, { process: "kwalletmanager" }, { process: "kwalletmanager5" }, { process: "kwalletd5" }, { process: "kwalletd6" }, { process: "Enpass.exe" },
      { process: "ProtonPass.exe" }, { process: "proton-pass" }, { process: "", className: "Proton Pass, Proton Pass" }, { process: "NordPass.exe" }, { process: "Dashlane" }, { process: "LastPass" },
      // On Linux: KeePass runs in mono there, and calls its windows something else.
      { process: "cli", className: "keepass2, KeePass2" }, { process: "lxqt-sudo" }, { process: "lxsudo" }, { process: "lxsu" }, { process: "lxqt-openssh-askpass" },
    ]) assert.match(String(refused(keeper)), /password/, JSON.stringify(keeper));
  });

  it("the lock screen of a simple desktop is, and says that it is locked", () => {
    // As the windows of the real ones call themselves.
    for (const className of [
      "xfce4-screensaver, Xfce4-screensaver", "mate-screensaver, Mate-screensaver", "gnome-screensaver, Gnome-screensaver", "cinnamon-screensaver-main.py, Cinnamon-screensaver-main.py",
      "cs-backup-locker, Cs-backup-locker", "kscreenlocker_greet, kscreenlocker_greet", "light-locker, Light-locker", "xscreensaver, XScreenSaver", "i3lock, i3lock", "background, xsecurelock",
    ]) {
      assert.match(String(refused({ process: "", className })), /computer is locked/, className);
      assert.equal(isLockScreen({ className }), true, className);
    }
    for (const className of ["xfce4-screensaver-preferences, Xfce4-screensaver-preferences", "xscreensaver-settings, Xscreensaver-settings", ", "]) assert.equal(isLockScreen({ className }), false, className);
  });

  it("another program with the same word in its name is not", () => {
    for (const process of ["warp", "Cloudflare WARP.exe", "warp-svc", "hyper", "secrets", "tabbycat", "protonvpn", "lastpassage"]) assert.equal(refused({ process }, { keyboard: true }), undefined, process);
  });

  it("nothing is typed or pasted into a terminal, whichever it is; looking and scrolling is fine", () => {
    for (const terminal of [
      { process: "WindowsTerminal.exe" }, { process: "cmd", className: "ConsoleWindowClass" }, { process: "something", className: "ConsoleWindowClass" },
      { process: "gnome-terminal-server" }, { process: "python3", className: "xterm, XTerm" }, { process: "explorer", className: "#32770", title: "Ausführen" },
      { process: "Tabby.exe" }, { process: "ConEmu.exe" }, { process: "ConEmu64.exe" }, { process: "something else", className: "VirtualConsoleClass" }, { process: "MobaXterm.exe" }, { process: "warp-terminal" }, { process: "", className: "dev.warp.Warp, dev.warp.Warp" },
    ]) {
      assert.match(String(refused(terminal, { keyboard: true })), /computer_run_command/, terminal.process);
      assert.match(String(refused(terminal, { pastes: true })), /computer_run_command/, terminal.process);
      assert.equal(refused(terminal), undefined, terminal.process);
    }
    // The file manager is the same program as the dialog that starts one.
    assert.equal(refused({ process: "explorer", className: "CabinetWClass" }, { keyboard: true }), undefined);
  });
});

describe("what the app remembers", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "starling-desktop-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const sealer = (works = true) => ({
    isEncryptionAvailable: () => works,
    encryptString: (/** @type {string} */ text) => Buffer.from([...text].reverse().join("")),
    decryptString: (/** @type {Buffer} */ sealed) => [...String(sealed)].reverse().join(""),
  });

  it("starts with commands off, and with nothing on that is not plainly on in the file", () => {
    const file = join(dir, "settings.json");
    assert.deepEqual(new Settings(file, sealer()).values, { abilities: { screen: true, input: true, commands: false, updates: true, updatesUnasked: false }, stopped: false });
    // Nor what a version before this one did not know of.
    writeFileSync(file, JSON.stringify({ abilities: { screen: "yes", input: 1, commands: "true" } }));
    assert.deepEqual(new Settings(file, sealer()).values.abilities, { screen: false, input: false, commands: false, updates: false, updatesUnasked: false });
    writeFileSync(file, "{ cut off");
    assert.deepEqual(new Settings(file, sealer()).values.abilities, { screen: true, input: true, commands: false, updates: true, updatesUnasked: false });
  });

  it("asks for the gateway anew when what the file has for it is no address", () => {
    const file = join(dir, "settings.json");
    const rest = { computer: { id: "pc-1", name: "Laptop" }, key: { sealed: false, value: "k" }, quiet: true };
    for (const gateway of ["starling.example.org", "192.0.2.10:3001", "http://", "file:///etc/passwd", "", 7, null, undefined]) {
      writeFileSync(file, JSON.stringify({ ...rest, gateway }));
      const settings = new Settings(file, sealer());
      // Not linked either: whoever is, is not asked for an address.
      assert.deepEqual([Object.keys(settings.values).sort(), settings.key()], [["abilities", "quiet", "stopped"], undefined], String(gateway));
    }
    writeFileSync(file, JSON.stringify({ ...rest, gateway: "HTTPS://Example.org/stage?x=1" }));
    const { values } = new Settings(file, sealer());
    assert.deepEqual([values.gateway, values.computer?.id], ["https://example.org", "pc-1"]);
  });

  it("keeps the key sealed where the system can, and stays stopped over a restart", () => {
    const file = join(dir, "sub", "settings.json");
    const settings = new Settings(file, sealer());
    settings.link({ gateway: "https://example.org", id: "pc-1", name: "Laptop", key: "sai-pc.pc-1.secret" });
    settings.update({ stopped: true });
    assert.equal(readFileSync(file, "utf8").includes("sai-pc.pc-1.secret"), false);
    const again = new Settings(file, sealer());
    assert.equal(again.key(), "sai-pc.pc-1.secret");
    assert.equal(again.values.stopped, true);
    // Copied to another account or machine: the system there does not open it.
    const foreign = new Settings(file, { ...sealer(), decryptString: () => { throw new Error("no"); } });
    assert.equal(foreign.key(), undefined);
    again.unlink();
    assert.equal(new Settings(file, sealer()).key(), undefined);
    assert.equal(new Settings(file, sealer()).values.gateway, "https://example.org");
  });

  it("goes on with what was changed while the file cannot be written, and writes it later", () => {
    const file = join(dir, "settings.json");
    const settings = new Settings(file, sealer());
    mock.timers.enable({ apis: ["setTimeout"] });
    mock.method(console, "error", () => undefined);
    try {
      mkdirSync(`${file}.tmp`);
      settings.update({ stopped: true });
      assert.equal(settings.values.stopped, true);
      assert.equal(existsSync(file), false);
      rmdirSync(`${file}.tmp`);
      mock.timers.tick(3_000);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).stopped, true);
    } finally {
      mock.timers.reset();
      mock.restoreAll();
    }
    assert.equal(new Settings(file, sealer()).values.stopped, true);
  });

  it("starts with everything off when what was switched off last could not be saved, and says that it could not", () => {
    const file = join(dir, "settings.json");
    const settings = new Settings(file, sealer());
    settings.link({ gateway: "https://example.org", id: "pc-1", name: "Laptop", key: "k" });
    settings.update({ abilities: { screen: true, input: true, commands: true, updates: true, updatesUnasked: true }, wakeWord: true });
    /** @type {boolean[]} */ const told = [];
    settings.onSaved = () => told.push(settings.saved);
    mock.method(console, "error", () => undefined);
    mkdirSync(`${file}.tmp`);
    settings.update({ stopped: true });
    settings.update({ stopped: true });
    assert.deepEqual(told, [false]);
    const next = new Settings(file, sealer());
    assert.equal(next.values.stopped, true);
    assert.deepEqual(next.values.abilities, { screen: false, input: false, commands: false, updates: false, updatesUnasked: false });
    assert.equal(next.values.wakeWord, false, "nor is the microphone open");
    assert.equal(next.key(), "k");
    rmdirSync(`${file}.tmp`);
    settings.update({ stopped: false });
    mock.restoreAll();
    assert.deepEqual(told, [false, true]);
    assert.equal(new Settings(file, sealer()).values.abilities.commands, true);
  });

  it("keeps a file it cannot make sense of beside the new one", () => {
    const file = join(dir, "settings.json");
    writeFileSync(file, "{ cut off");
    new Settings(file, sealer()).update({ stopped: true });
    assert.equal(readFileSync(`${file}.unreadable`, "utf8"), "{ cut off");
  });

  it("does not take a file it cannot read for a first start, and waits for one that is held for a moment", () => {
    const file = join(dir, "settings.json");
    mkdirSync(file);
    assert.throws(() => new Settings(file, sealer()), /EISDIR|EPERM|EACCES/);
    const script = `setTimeout(() => { fs.rmdirSync(process.argv[1]); fs.writeFileSync(process.argv[1], '{"stopped":true}'); }, 300)`;
    spawn(process.execPath, ["-e", script, file], { stdio: "ignore" });
    assert.equal(new Settings(file, sealer()).values.stopped, true);
  });

  it("works without a key store", () => {
    const file = join(dir, "settings.json");
    new Settings(file, sealer(false)).link({ gateway: "https://example.org", id: "pc-1", name: "Laptop", key: "k" });
    assert.equal(new Settings(file, sealer(false)).key(), "k");
  });

  it("says in the log when a command was too long for it", () => {
    const log = new ActivityLog(join(dir, "long.jsonl"));
    log.add("command", "x".repeat(4_010));
    log.add("command", "x".repeat(4_000));
    const [whole, cut] = log.last(2).map(({ detail }) => detail ?? "");
    assert.equal(whole, "x".repeat(4_000));
    assert.equal(cut, `${"x".repeat(4_000)} [… 10 more characters]`);
  });

  it("logs a command with the folder it ran in", () => {
    const log = new ActivityLog(join(dir, "where.jsonl"));
    log.add("command", "rm notes.txt", `/home/u/${"y".repeat(4_000)}`);
    log.add("stopped");
    const [stopped, command] = log.last(2);
    assert.deepEqual(Object.keys(stopped), ["at", "what"]);
    assert.deepEqual([command.detail, command.folder], ["rm notes.txt", `/home/u/${"y".repeat(3_992)} [… 8 more characters]`]);
  });

  it("logs newest first, over the change to a new file, and never fails", () => {
    const file = join(dir, "log.jsonl");
    const log = new ActivityLog(file);
    writeFileSync(file, `${JSON.stringify({ at: "x", what: "old" })}\n${" ".repeat(2 * 1024 * 1024)}\n`);
    log.add("command", "df -h");
    assert.ok(existsSync(`${file}.1`), "the full file is put aside");
    log.add("click");
    assert.deepEqual(log.last(10).map((entry) => entry.what), ["click", "command", "old"]);
    assert.equal(log.last(2)[1].detail, "df -h");
    assert.deepEqual(new ActivityLog(join(dir, "none.jsonl")).last(5), []);
  });
});
