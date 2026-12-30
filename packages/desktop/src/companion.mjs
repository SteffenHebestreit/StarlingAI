// @ts-check
/**
 * The assistant on the desktop: a figure without a window's frame, and single cards beside it. The gateway's
 * page (packages/web/src/pages/Companion.vue) knows when there is something to show; here it is decided
 * whether it is shown now, and where. Everything beside the figure and its cards stays the other programs'.
 */
import { figureIn, middleOf, standAt } from "./place.mjs";

/** @typedef {import("./computer.mjs").Area} Area @typedef {import("./computer.mjs").Point} Point */

/**
 * What the person has before them. shown: the figure. window: the app's window instead, which tells the same news.
 * aside: it made room for the work on the screen, and comes back. hidden: nothing of it.
 * @typedef {"shown" | "window" | "aside" | "hidden"} Sight
 * @typedef {{ type: "called", by: "hand" } | { type: "called", by: "word", word: string } | { type: "leave" } | { type: "side", side: import("./place.mjs").Side } | { type: "sight", sight: Sight }} CompanionEvent
 * @typedef {{ session?: string, path?: string }} Where
 *
 * @typedef {object} Face the window it is drawn in
 * @property {(how: { active: boolean }) => void} show
 * @property {() => void} hide
 * @property {(areas: Area[]) => void} shape the only parts there are of it
 * @property {(bounds: Area) => void} place
 * @property {() => number} zoom
 * @property {(event: CompanionEvent) => void} tell the page
 */

/** So long a call waits for the page: the computer has just started, the gateway is slow. */
const READY_MS = 8_000;
/** How long the window takes to be gone from the picture. */
const GONE_MS = 400;
/** A call by hand gives it the keyboard for this long: later, the person types somewhere else. */
const KEYBOARD_MS = 5_000;
const MOST_AREAS = 400;

export class Companion {
  /** The page has something to show. */ #wanted = false;
  /** Something of it belongs to what is talked about with the figure: the window does not tell that. */ #own = false;
  /** The person called it, or uses it: they are not disturbed then. */ #called = false;
  /** The assistant works on a screen here, and must neither see it nor click into it. */ #working = false;
  /** It waits for an answer that is given here. */ #needed = false;
  #visible = false;
  /** What the page was told last. @type {Sight} */ #told = "hidden";
  /** Shown before this, it gets the keyboard. */ #keyboardUntil = 0;
  /** @type {{ signedIn: boolean, unread: number, listens: boolean } | undefined} undefined before the page is there */ #state;
  /** The gateway has no such page, or does not answer. */ #away = false;
  /** @type {Set<() => void>} */ #waiting = new Set();
  /** @type {import("./place.mjs").Side} */ #side = "right";
  /** Kept here: read back from the system, they are rounded a little more with every step. @type {Area} */ #bounds = { x: 0, y: 0, width: 0, height: 0 };
  /** @type {Area[]} */ #shape = [];

  /**
   * @param {object} parts
   * @param {Face} parts.face
   * @param {(near: Point | undefined) => Area} parts.areaAt what is free of the display at this point, or of the main one
   * @param {(bounds: Area) => boolean} parts.inTheWay it stands on the display the assistant sees
   * @param {(bounds: Area) => boolean} parts.covers there it would lie over a question or a switch of the app's own
   * @param {() => boolean} parts.locked the screen is
   * @param {() => Point | undefined} parts.kept where the person put the figure
   * @param {(figure: Point) => void} parts.keep
   * @param {() => boolean} parts.quiet the person does not want to be disturbed
   * @param {() => boolean} parts.windowInFront they have the app's window before them, which tells the same
   * @param {(where: Where) => void} parts.openWindow
   * @param {() => void} parts.onState what one can ask it here is something else now
   * @param {number} [parts.readyMs] @param {number} [parts.goneMs]
   */
  constructor({ face, areaAt, inTheWay, covers, locked, kept, keep, quiet, windowInFront, openWindow, onState, readyMs = READY_MS, goneMs = GONE_MS }) {
    this.face = face;
    this.areaAt = areaAt;
    this.inTheWay = inTheWay;
    this.covers = covers;
    this.locked = locked;
    this.kept = kept;
    this.keep = keep;
    this.quiet = quiet;
    this.windowInFront = windowInFront;
    this.openWindow = openWindow;
    this.onState = onState;
    this.readyMs = readyMs;
    this.goneMs = goneMs;
  }

  /** Where its window is, or would be if it came now. @returns {Area} */
  get place() {
    return this.#visible ? this.#bounds : this.#standAt(this.kept()).bounds;
  }

  /** What waits for the person while the figure is not there. */
  get unread() {
    return this.#state?.unread ?? 0;
  }

  /** Undefined while its page is not there. */
  get signedIn() {
    return this.#state?.signedIn;
  }

  /** The person sees that it is there, or the bar that says what it works on: only then may its page listen. */
  get inSight() {
    return this.#told === "shown" || this.#told === "aside";
  }

  /** The talk with it goes on while it has made room: the bar says so. */
  get listensUnseen() {
    return this.#told === "aside" && this.#state?.listens === true;
  }

  /** Bring it here. @param {{ word?: string }} [by] word: with this one, and not by hand. @returns {Promise<boolean>} false: it cannot come. Nobody is signed in, its page is not there, or its place is taken */
  async call({ word } = {}) {
    if (!this.#state && !this.#away) await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.#waiting.delete(done); resolve(undefined); };
      const timer = setTimeout(done, this.readyMs);
      this.#waiting.add(done);
    });
    if (!this.#state?.signedIn) return false;
    if (!this.#visible) this.#stand(this.kept());
    if (this.covers(this.#bounds)) return false;
    this.#called = true;
    this.#keyboardUntil = word === undefined ? performance.now() + KEYBOARD_MS : 0;
    this.face.tell(word === undefined ? { type: "called", by: "hand" } : { type: "called", by: "word", word });
    this.update();
    return true;
  }

  /** The person clicks or types in it. From then on it stays as if they had called it. */
  touched() {
    if (this.#visible) this.#called = true;
  }

  /** It is sent away from outside of its page. */
  leave() {
    this.face.tell({ type: "leave" });
  }

  /** Before the assistant looks at the screen or operates it. */
  async makeRoom() {
    this.#working = true;
    this.#needed = false;
    const wasThere = this.#visible;
    this.update();
    if (wasThere && !this.#visible) await new Promise((resolve) => setTimeout(resolve, this.goneMs));
  }

  /** The work on the screen waits for the person. */
  needed() {
    this.#needed = true;
    this.update();
  }

  /** Nothing is done on the screen any more. */
  done() {
    this.#working = false;
    this.update();
  }

  /** Something it depends on has changed. @param {{ tellAnyway?: boolean }} [how] tellAnyway: the page may not know yet what it is told here */
  update({ tellAnyway = false } = {}) {
    if (this.#wanted && !this.#visible) this.#stand(this.kept());
    const sight = this.#sight();
    const visible = sight === "shown";
    const active = visible && performance.now() < this.#keyboardUntil;
    if (visible && (!this.#visible || active)) this.face.show({ active });
    if (!visible && this.#visible) this.face.hide();
    if (visible) this.#keyboardUntil = 0;
    this.#visible = visible;
    const before = this.#told;
    this.#told = sight;
    if (tellAnyway || sight !== before) this.face.tell({ type: "sight", sight });
    if (sight !== before) this.onState();
  }

  /** @returns {Sight} */
  #sight() {
    // Nobody sees it, and whoever speaks to it need not be the one who is signed in.
    if (this.locked()) return "hidden";
    // Whoever called it: a page must not lie over what the app itself asks or lets them switch.
    if (!this.#wanted || !this.#state?.signedIn || this.covers(this.#bounds)) return "hidden";
    // Their own window tells them also while they are not to be disturbed.
    if (!this.#called && !this.#own && this.windowInFront()) return "window";
    if (!this.#called && this.quiet()) return "hidden";
    return this.#working && !this.#needed && this.inTheWay(this.#bounds) ? "aside" : "shown";
  }

  /** The page is loaded anew: what it said before does not count any more. @param {{ away: boolean }} how away: it did not come */
  gone({ away }) {
    this.#state = undefined;
    this.#away = away;
    if (away) for (const done of [...this.#waiting]) done();
    this.#notWanted();
    this.update();
    this.onState();
  }

  #notWanted() {
    this.#wanted = false;
    this.#called = false;
    this.#keyboardUntil = 0;
  }

  /** The displays have changed, or their bars. */
  standAgain() {
    if (this.#visible) this.#stand(this.kept());
    this.update();
  }

  /** @param {Point | undefined} figure */
  #standAt(figure) {
    const zoom = this.face.zoom();
    return standAt(this.areaAt(figure && middleOf(figure, zoom)), figure, zoom);
  }

  /** @param {Point | undefined} figure */
  #stand(figure) {
    const { bounds, side } = this.#standAt(figure);
    this.#bounds = bounds;
    this.#side = side;
    this.face.place(bounds);
    // It is counted in the pixels of the display it was given on.
    if (this.#shape.length > 0) this.face.shape(this.#shape);
    this.face.tell({ type: "side", side });
  }

  /** What its page asks for. @type {Record<string, (value?: any) => unknown>} */
  forPage = {
    show: ({ here, own } = {}) => {
      if (here === true) [this.#wanted, this.#own] = [true, own === true];
      else this.#notWanted();
      this.update();
    },
    shape: (areas) => {
      if (!Array.isArray(areas)) return;
      const zoom = this.face.zoom();
      const shape = areas.slice(0, MOST_AREAS).map((area) => {
        const { x, y, width, height } = area ?? {};
        const [left, top] = [Math.floor(x * zoom), Math.floor(y * zoom)];
        return { x: left, y: top, width: Math.ceil((x + width) * zoom) - left, height: Math.ceil((y + height) * zoom) - top };
      }).filter((area) => Object.values(area).every(Number.isSafeInteger) && area.width > 0 && area.height > 0);
      // No area at all would make it the whole window.
      if (shape.length === 0) return;
      this.#shape = shape;
      this.face.shape(shape);
    },
    moveBy: ({ x, y } = {}) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const { x: left, y: top, ...size } = this.#bounds;
      const bounds = { x: Math.round(left + x), y: Math.round(top + y), ...size };
      if (this.covers(bounds)) return;
      this.#bounds = bounds;
      this.face.place(bounds);
    },
    moved: () => {
      this.#stand(figureIn(this.#bounds, this.#side, this.face.zoom()));
      this.keep(figureIn(this.#bounds, this.#side, this.face.zoom()));
      this.update();
    },
    open: ({ session, path } = {}) => this.openWindow({
      ...(typeof session === "string" ? { session } : {}), ...(typeof path === "string" ? { path } : {}),
    }),
    tell: ({ signedIn, unread, listens } = {}) => {
      this.#state = { signedIn: signedIn === true, unread: Number.isSafeInteger(unread) && unread > 0 ? unread : 0, listens: listens === true };
      for (const done of [...this.#waiting]) done();
      // With this a page begins: what the one before it was told, it does not know.
      this.update({ tellAnyway: true });
      this.onState();
    },
  };
}
