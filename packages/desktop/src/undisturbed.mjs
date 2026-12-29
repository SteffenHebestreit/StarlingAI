// @ts-check
/**
 * While the app asks something of its own, nothing of a page lies over the question: not the figure, and no
 * window a page has opened. The person says yes to what they can read.
 */

/** @typedef {Pick<import("electron").BrowserWindow, "isVisible" | "hide" | "showInactive" | "isDestroyed">} Opened a window a page has opened */

export class Undisturbed {
  /** While one is open, another can come. */ #open = 0;
  /** @type {Set<Opened>} */ #away = new Set();

  /** @param {{ windows: () => Iterable<Opened>, onAsking: () => void }} parts onAsking: a question begins, or one is over */
  constructor({ windows, onAsking }) {
    this.windows = windows;
    this.onAsking = onAsking;
  }

  get asks() {
    return this.#open > 0;
  }

  /** Before a question. @param {Opened | null} [about] the window it is about, which stays @returns {() => void} to be called when it is answered */
  begin(about) {
    for (const window of this.windows()) {
      if (window === about || !window.isVisible()) continue;
      window.hide();
      this.#away.add(window);
    }
    this.#open += 1;
    this.onAsking();
    return () => {
      this.#open -= 1;
      if (this.#open === 0) {
        for (const window of this.#away) if (!window.isDestroyed()) window.showInactive();
        this.#away.clear();
      }
      this.onAsking();
    };
  }
}
