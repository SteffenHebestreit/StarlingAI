// @ts-check
/** The key that stops everything. It is taken only while the assistant works here: another program can want it. */

const STOP_KEY = "CommandOrControl+Shift+F12";
/**
 * What is left of it on X11 while a text is typed: before every piece, Ctrl and Shift are let go of, whoever holds
 * them (input/linux.mjs). Only so long: at other times F12 is the front program's, and the assistant may press it there.
 */
const WHILE_TYPING = ["F12", "CommandOrControl+F12", "Shift+F12"];

export class StopKey {
  /** Whether it can be had here. */
  had = false;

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
    this.whileTyping = possible && platform === "linux" ? WHILE_TYPING : [];
    // Another program can hold it. The settings say so before it is needed.
    this.take();
    this.giveBack();
  }

  take() {
    this.had = this.possible && this.#take(STOP_KEY);
  }

  giveBack() {
    this.keys.unregister(STOP_KEY);
  }

  /** Whoever holds one of those makes no difference to `had`. @param {boolean} on */
  typing(on) {
    for (const key of this.whileTyping) {
      if (on) this.#take(key);
      else this.keys.unregister(key);
    }
  }

  /** @param {string} key */
  #take(key) {
    return this.keys.isRegistered(key) || this.keys.register(key, this.onPress);
  }
}
