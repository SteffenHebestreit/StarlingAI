// @ts-check
/**
 * The app's own window covers what the assistant is to look at, and the assistant does not operate it.
 * So it steps aside when work on the screen begins, comes back when the person is needed or the work is
 * done, and is otherwise left where the person put it.
 */

/** How long a window takes to be gone from the picture. */
const GONE_MS = 400;

/**
 * @typedef {object} AppWindow
 * @property {() => boolean} inTheWay open, not minimised, and on the display the assistant sees
 * @property {() => void} minimize
 * @property {() => void} bringBack shown again, without taking the keyboard from the person
 */

export class Aside {
  /** It was this app that minimised the window. */ #aside = false;
  /** Room is made at the next look at the screen. */ #due = true;

  /** @param {() => AppWindow | undefined} window @param {number} [goneMs] */
  constructor(window, goneMs = GONE_MS) {
    this.window = window;
    this.goneMs = goneMs;
  }

  /** Before the assistant looks at the screen or operates it. */
  async makeRoom() {
    if (!this.#due) return;
    this.#due = false;
    const window = this.window();
    if (!window?.inTheWay()) return;
    window.minimize();
    this.#aside = true;
    await new Promise((resolve) => setTimeout(resolve, this.goneMs));
  }

  /** The assistant waits for an answer that is given in the window. */
  needed() {
    if (!this.#aside) return;
    this.#back();
    this.#due = true;
  }

  /** Nothing is done on the screen any more. */
  done() {
    this.#back();
    this.#due = true;
  }

  #back() {
    if (!this.#aside) return;
    this.#aside = false;
    this.window()?.bringBack();
  }
}
