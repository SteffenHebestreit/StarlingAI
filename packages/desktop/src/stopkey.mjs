// @ts-check
/** The key that stops everything. It is taken only while the assistant works here: another program can want it. */

const STOP_KEY = "CommandOrControl+Shift+F12";
/**
 * What is left of it on X11 when the assistant presses keys: before each step, Ctrl and Shift are let go of, whoever
 * holds them (input/linux.mjs), and fingers that stay on them do not press them again. Not at other times: F12 is the
 * front program's.
 */
const LEFT_OF_IT = ["F12", "CommandOrControl+F12", "Shift+F12"];
/** Whoever had begun to press it when that happened is through by then, with a slow hand as well. */
const LEFT_MS = 2_000;

export class StopKey {
  /** Whether it can be had here. */
  had = false;
  /** The assistant presses something. */ #pressing = false;
  /** @type {NodeJS.Timeout | undefined} */ #through;

  /**
   * @param {object} parts
   * @param {Pick<Electron.GlobalShortcut, "register" | "unregister" | "isRegistered">} parts.keys
   * @param {() => void} parts.onPress
   * @param {boolean} parts.possible whether this desktop lets a program have a key
   * @param {string} [parts.platform]
   */
  constructor({ keys, onPress, possible, platform = process.platform }) {
    this.keys = keys;
    this.onPress = onPress;
    this.possible = possible;
    this.leftOfIt = possible && platform === "linux" ? LEFT_OF_IT : [];
    // Another program can hold it. The settings say so before it is needed.
    this.take();
    this.giveBack();
  }

  take() {
    this.had = this.possible && this.#take(STOP_KEY);
  }

  giveBack() {
    this.keys.unregister(STOP_KEY);
    this.#pressing = false;
    this.#giveBackTheRest();
  }

  /**
   * Whoever holds what is left of it makes no difference to `had`.
   * @param {readonly string[]} [keys] what the assistant is about to press: a combination, or nothing for a text. Missing once it has
   */
  pressing(keys) {
    if (!keys && !this.#pressing) return;
    this.#pressing = keys !== undefined;
    clearTimeout(this.#through);
    // Its own F12 is meant for the program in front, and stops nothing.
    if (keys?.includes("f12")) return this.#giveBackTheRest();
    for (const key of this.leftOfIt) this.#take(key);
    if (!keys) this.#through = setTimeout(() => this.#giveBackTheRest(), LEFT_MS);
  }

  #giveBackTheRest() {
    for (const key of this.leftOfIt) this.keys.unregister(key);
  }

  /** @param {string} key */
  #take(key) {
    return this.keys.isRegistered(key) || this.keys.register(key, this.onPress);
  }
}
