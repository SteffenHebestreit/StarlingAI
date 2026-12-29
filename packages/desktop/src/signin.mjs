// @ts-check
/**
 * Nobody is signed in: then nothing new reaches this computer, the figure does not come, and without a word
 * nobody would notice. That is told once, and again only after somebody was signed in meanwhile.
 */

/** Whoever types a password has some time for it. */
const AFTER_MS = 60_000;

export class SignInNotice {
  /** @type {NodeJS.Timeout | undefined} */ #timer;
  #told = false;

  /**
   * @param {object} parts
   * @param {() => void} parts.tell
   * @param {() => boolean} parts.notNow they have the window with the sign-in before them, or do not want to be disturbed
   * @param {number} [parts.afterMs]
   */
  constructor({ tell, notNow, afterMs = AFTER_MS }) {
    this.tell = tell;
    this.notNow = notNow;
    this.afterMs = afterMs;
  }

  /** @param {boolean | undefined} signedIn undefined: nobody can say at the moment */
  update(signedIn) {
    if (signedIn) this.#told = false;
    if (signedIn !== false || this.#told || this.notNow()) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    this.#timer ??= setTimeout(() => {
      this.#told = true;
      this.tell();
    }, this.afterMs);
  }
}
