// @ts-check
/**
 * What the app remembers, in one file of its data folder. Only the person at this computer changes it:
 * nothing the gateway sends reaches this file, except the name and key it gives at linking.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { originOf } from "./navigation.mjs";

/**
 * @typedef {{ screen: boolean, input: boolean, commands: boolean, updates: boolean, updatesUnasked: boolean }} Abilities updates: of the system, with its password. updatesUnasked: without
 * @typedef {object} Values
 * @property {string} [gateway] the gateway's address, an origin
 * @property {{ id: string, name: string, owner?: string }} [computer] this computer as it is linked there. owner: whose assistant uses it
 * @property {{ sealed: boolean, value: string }} [key] its key, sealed by the system where that is possible
 * @property {Abilities} abilities
 * @property {number} [displayId] the display the assistant sees; missing is the main one
 * @property {boolean} stopped stop was pressed, and nobody has allowed the assistant again
 * @property {number} [stoppedAt] when it was pressed last: the gateway may hear of it only after it is over
 * @property {boolean} [toldOfTray] the person was told that the app goes on without a window
 * @property {boolean} [companion] the figure on the desktop; missing is on
 * @property {boolean} [quiet] it comes only when it is called
 * @property {{ x: number, y: number }} [figure] where the person put it
 * @property {boolean} [wakeWord] this computer listens for a word that calls it; missing is off
 * @property {string} [wakePhrase] the word, when it is not the usual one
 * @property {"low" | "middle" | "high"} [wakeSensitivity] missing is middle
 * @property {string} [product] what this StarlingAI calls itself: it stands in the title of its pages
 *
 * @typedef {object} Sealer the system's key store (Electron's safeStorage)
 * @property {() => boolean} isEncryptionAvailable
 * @property {(text: string) => Buffer} encryptString
 * @property {(sealed: Buffer) => string} decryptString
 */

/** Commands are off until somebody here switches them on: they can do more than one sees on the screen. Updates are
 *  on: nothing is installed before the list was seen in the chat and the password typed here.
 *  @type {Readonly<Abilities>} */
export const FIRST_ABILITIES = Object.freeze({ screen: true, input: true, commands: false, updates: true, updatesUnasked: false });
/** @type {Readonly<Abilities>} */
const NO_ABILITIES = Object.freeze({ screen: false, input: false, commands: false, updates: false, updatesUnasked: false });

/** A virus scanner or a backup may hold the file for a moment. */
const READ_AGAIN_MS = 100;
const READ_TRIES = 20;
const SAVE_AGAIN_MS = 3_000;

/** @param {string} file @returns {string | undefined} undefined when there is none yet */
function contentOf(file) {
  for (let tries = 1; ; tries += 1) {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      if (/** @type {{ code?: unknown }} */ (error).code === "ENOENT") return undefined;
      if (tries === READ_TRIES) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, READ_AGAIN_MS);
    }
  }
}

export class Settings {
  /** @type {NodeJS.Timeout | undefined} */ #again;
  /** Whether the file has what counts. */
  saved = true;
  /** Called when that changes. */
  onSaved = () => {};

  /** @param {string} file @param {Sealer} sealer */
  constructor(file, sealer) {
    this.file = file;
    this.sealer = sealer;
    /** An empty file, there while the other one is behind: it may still allow what was switched off since. */
    this.behind = `${file}.behind`;
    /** @type {Values} */
    this.values = this.#read();
  }

  #read() {
    /** @type {Partial<Values>} */
    let stored = {};
    const content = contentOf(this.file);
    try {
      stored = JSON.parse(content ?? "{}") ?? {};
    } catch {
      // Nothing is linked, nothing is allowed by it. It is kept beside the new one, for a person to look at.
      try {
        renameSync(this.file, `${this.file}.unreadable`);
      } catch {
        // Then the next one takes its place.
      }
    }
    // Written by hand it can be no address: the app asks for one then, and without one nothing is linked.
    const gateway = originOf(stored.gateway);
    if (gateway) stored.gateway = gateway;
    else for (const each of /** @type {const} */ (["gateway", "computer", "key"])) delete stored[each];
    if (existsSync(this.behind)) return { ...stored, abilities: { ...NO_ABILITIES }, stopped: true, wakeWord: false };
    const { abilities } = stored;
    return {
      ...stored,
      // Only a plain true switches something on: what an older version did not know of yet is off as well.
      abilities: abilities ? /** @type {Abilities} */ (Object.fromEntries(Object.keys(NO_ABILITIES).map((each) => [each, abilities[/** @type {keyof Abilities} */ (each)] === true]))) : { ...FIRST_ABILITIES },
      stopped: stored.stopped === true,
    };
  }

  /** @param {Partial<Values>} change */
  update(change) {
    this.values = { ...this.values, ...change };
    this.save();
  }

  /** A full disk, or a scanner that holds the file, must not keep the stop key or a switch from working: what
   *  counts is in `values`, and the file follows as soon as it can. */
  save() {
    clearTimeout(this.#again);
    const { saved } = this;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const next = `${this.file}.tmp`;
      writeFileSync(next, `${JSON.stringify(this.values, null, 2)}\n`, { mode: 0o600 });
      renameSync(next, this.file);
      rmSync(this.behind, { force: true });
      this.saved = true;
    } catch (error) {
      console.error("The settings could not be saved, trying again:", error);
      this.saved = false;
      try {
        writeFileSync(this.behind, "");
      } catch {
        // Then only the person can know: main.mjs tells them.
      }
      this.#again = setTimeout(() => this.save(), SAVE_AGAIN_MS);
      this.#again.unref();
    }
    if (this.saved !== saved) this.onSaved();
  }

  /** @param {{ gateway: string, id: string, name: string, key: string, owner?: string }} link */
  link({ gateway, id, name, key, owner }) {
    const sealed = this.sealer.isEncryptionAvailable();
    this.update({
      gateway,
      computer: { id, name, owner },
      key: { sealed, value: sealed ? this.sealer.encryptString(key).toString("base64") : key },
      // What was allowed to another gateway, or before this computer was removed, is not allowed to this one.
      abilities: { ...FIRST_ABILITIES },
      stopped: false,
    });
  }

  unlink() {
    this.update({ computer: undefined, key: undefined, stopped: false });
  }

  /** The key, or undefined when there is none or the system does not open it (another user, another machine). */
  key() {
    const { key } = this.values;
    if (!key) return undefined;
    if (!key.sealed) return key.value;
    try {
      return this.sealer.decryptString(Buffer.from(key.value, "base64"));
    } catch {
      return undefined;
    }
  }
}
