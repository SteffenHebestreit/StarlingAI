// @ts-check
/**
 * Notices of the system that bring the window when they are clicked. The app shows them for the page in its window as
 * well: a page's own are closed for it as soon as Windows moves them to its notification centre, and a click there
 * would reach nobody.
 */

/** @typedef {Pick<Electron.Notification, "on" | "show" | "close">} Notice */

/** So many are kept. A click is told only to a notice the app still has, and they can lie there for days. */
const KEPT = 20;

/** @param {unknown} text @param {number} most characters */
const short = (text, most) => [...String(text ?? "")].slice(0, most).join("");

export class Notices {
  /** The newest last. @type {{ id: string, notice: Notice }[]} */ #kept = [];

  /** @param {{ create: (what: { title: string, body: string }) => Notice, onClick: () => void }} parts */
  constructor({ create, onClick }) {
    this.create = create;
    this.onClick = onClick;
  }

  /** @param {{ id?: unknown, title?: unknown, message?: unknown }} what id: it takes the place of the one before with the same */
  show(what) {
    const { id, title, message } = what ?? {};
    const notice = this.create({ title: short(title, 200) || "StarlingAI", body: short(message, 2_000) });
    notice.on("click", this.onClick);
    const name = short(id, 200);
    const same = this.#kept.filter((each) => name && each.id === name);
    for (const each of same) each.notice.close();
    this.#kept = [...this.#kept.filter((each) => !same.includes(each)), { id: name, notice }].slice(-KEPT);
    notice.show();
  }
}
