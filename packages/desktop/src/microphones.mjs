// @ts-check
/** Which pages of the gateway have the microphone open, as they tell (packages/web/src/speech/voiceCapture.ts). */

/** What such a page is here. @typedef {Pick<Electron.WebContents, "on">} Page */

export class Microphones {
  /** @type {Set<Page>} */ #open = new Set();
  /** @type {WeakSet<Page>} */ #known = new WeakSet();

  /** @param {() => void} onChange */
  constructor(onChange) {
    this.onChange = onChange;
  }

  get inUse() {
    return this.#open.size > 0;
  }

  /** @param {Page} page @param {boolean} open */
  tell(page, open) {
    if (open === this.#open.has(page)) return;
    if (open) this.#open.add(page);
    else this.#open.delete(page);
    if (!this.#known.has(page)) {
      this.#known.add(page);
      // A page that is gone does not say so any more.
      for (const end of /** @type {const} */ (["did-navigate", "render-process-gone", "destroyed"])) page.on(/** @type {"destroyed"} */ (end), () => this.tell(page, false));
    }
    this.onChange();
  }
}
