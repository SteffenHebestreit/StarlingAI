// @ts-check
/**
 * What the app remembers, in one file of its data folder. Only the person at this computer changes it:
 * nothing the gateway sends reaches this file, except the name and key it gives at linking.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @typedef {{ screen: boolean, input: boolean, commands: boolean }} Abilities
 * @typedef {object} Values
 * @property {string} [gateway] the gateway's address, an origin
 * @property {{ id: string, name: string }} [computer] this computer as it is linked there
 * @property {{ sealed: boolean, value: string }} [key] its key, sealed by the system where that is possible
 * @property {Abilities} abilities
 * @property {number} [displayId] the display the assistant sees; missing is the main one
 * @property {boolean} stopped stop was pressed, and nobody has allowed the assistant again
 * @property {boolean} [toldOfTray] the person was told that the app goes on without a window
 *
 * @typedef {object} Sealer the system's key store (Electron's safeStorage)
 * @property {() => boolean} isEncryptionAvailable
 * @property {(text: string) => Buffer} encryptString
 * @property {(sealed: Buffer) => string} decryptString
 */

/** Commands are off until somebody here switches them on: they can do more than one sees on the screen.
 *  @type {Readonly<Abilities>} */
export const FIRST_ABILITIES = Object.freeze({ screen: true, input: true, commands: false });

export class Settings {
  /** @param {string} file @param {Sealer} sealer */
  constructor(file, sealer) {
    this.file = file;
    this.sealer = sealer;
    /** @type {Values} */
    this.values = this.#read();
  }

  #read() {
    /** @type {Partial<Values>} */
    let stored = {};
    try {
      stored = JSON.parse(readFileSync(this.file, "utf8")) ?? {};
    } catch {
      // The first start, or a file nobody can read: nothing is linked, nothing is allowed by it.
    }
    const { abilities } = stored;
    return {
      ...stored,
      // Only a plain true switches something on.
      abilities: abilities
        ? { screen: abilities.screen === true, input: abilities.input === true, commands: abilities.commands === true }
        : { ...FIRST_ABILITIES },
      stopped: stored.stopped === true,
    };
  }

  /** @param {Partial<Values>} change */
  update(change) {
    this.values = { ...this.values, ...change };
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.tmp`;
    writeFileSync(next, `${JSON.stringify(this.values, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, this.file);
  }

  /** @param {{ gateway: string, id: string, name: string, key: string }} link */
  link({ gateway, id, name, key }) {
    const sealed = this.sealer.isEncryptionAvailable();
    this.update({
      gateway,
      computer: { id, name },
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
