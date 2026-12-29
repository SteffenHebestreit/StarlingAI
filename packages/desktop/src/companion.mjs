// @ts-check
/**
 * The assistant on the desktop: a figure without a window's frame, and single cards beside it. The gateway's
 * page (packages/web/src/pages/Companion.vue) knows when there is something to show; here it is decided
 * whether it is shown now, and where. Everything beside the figure and its cards stays the other programs'.
 */
import { figureIn, middleOf, standAt } from "./place.mjs";

/** @typedef {import("./computer.mjs").Area} Area @typedef {import("./computer.mjs").Point} Point */

/**
 * @typedef {{ type: "called", by: "hand" | "word" } | { type: "leave" } | { type: "side", side: import("./place.mjs").Side } | { type: "visible", visible: boolean }} CompanionEvent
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
const MOST_AREAS = 400;

export class Companion {
  /** The page has something to show. */ #wanted = false;
  /** The person called it: nothing keeps it away then. */ #called = false;
  /** The assistant works on a screen here, and must neither see it nor click into it. */ #working = false;
  /** It waits for an answer that is given here. */ #needed = false;
  #visible = false;
  /** What the page was told last. */ #toldVisible = false;
  /** The next time it is shown, it gets the keyboard. */ #active = false;
  /** @type {{ signedIn: boolean, unread: number } | undefined} undefined before the page is there */ #state;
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
   * @param {() => Point | undefined} parts.kept where the person put the figure
   * @param {(figure: Point) => void} parts.keep
   * @param {() => boolean} parts.quiet the person does not want to be disturbed
   * @param {() => boolean} parts.windowInFront they have the app's window before them, which tells the same
   * @param {(where: Where) => void} parts.openWindow
   * @param {() => void} parts.onState
   * @param {number} [parts.readyMs] @param {number} [parts.goneMs]
   */
  constructor({ face, areaAt, inTheWay, kept, keep, quiet, windowInFront, openWindow, onState, readyMs = READY_MS, goneMs = GONE_MS }) {
    this.face = face;
    this.areaAt = areaAt;
    this.inTheWay = inTheWay;
    this.kept = kept;
    this.keep = keep;
    this.quiet = quiet;
    this.windowInFront = windowInFront;
    this.openWindow = openWindow;
    this.onState = onState;
    this.readyMs = readyMs;
    this.goneMs = goneMs;
  }

  /** What waits for the person while the figure is not there. */
  get unread() {
    return this.#state?.unread ?? 0;
  }

  /** Bring it here. @param {"hand" | "word"} by @returns {Promise<boolean>} false: nobody is signed in, or its page is not there */
  async call(by) {
    if (!this.#state && !this.#away) await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.#waiting.delete(done); resolve(undefined); };
      const timer = setTimeout(done, this.readyMs);
      this.#waiting.add(done);
    });
    if (!this.#state?.signedIn) return false;
    this.#called = true;
    this.#active = by === "hand";
    this.face.tell({ type: "called", by });
    this.update();
    return true;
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

  /** Something it depends on has changed. */
  update() {
    const inFront = this.windowInFront();
    if (this.#wanted && !this.#visible) this.#stand(this.kept());
    const visible = this.#wanted && (this.#needed || !this.#working || !this.inTheWay(this.#bounds)) && (this.#called || (!this.quiet() && !inFront));
    if (visible && (!this.#visible || this.#active)) this.face.show({ active: this.#active });
    if (!visible && this.#visible) this.face.hide();
    if (visible) this.#active = false;
    this.#visible = visible;
    // News in the window before them count as seen, those that were kept from them do not.
    const seen = visible || (this.#wanted && inFront);
    if (seen !== this.#toldVisible) this.face.tell({ type: "visible", visible: seen });
    this.#toldVisible = seen;
  }

  /** The page is loaded anew: what it said before does not count any more. @param {{ away: boolean }} how away: it did not come */
  gone({ away }) {
    this.#state = undefined;
    this.#away = away;
    if (away) for (const done of [...this.#waiting]) done();
    this.#wanted = false;
    this.#called = false;
    this.update();
    this.onState();
  }

  /** The displays have changed, or their bars. */
  standAgain() {
    if (this.#visible) this.#stand(this.kept());
  }

  /** @param {Point | undefined} figure */
  #stand(figure) {
    const zoom = this.face.zoom();
    const { bounds, side } = standAt(this.areaAt(figure && middleOf(figure, zoom)), figure, zoom);
    this.#bounds = bounds;
    this.#side = side;
    this.face.place(bounds);
    // It is counted in the pixels of the display it was given on.
    if (this.#shape.length > 0) this.face.shape(this.#shape);
    this.face.tell({ type: "side", side });
  }

  /** What its page asks for. @type {Record<string, (value?: any) => unknown>} */
  forPage = {
    show: (here) => {
      this.#wanted = here === true;
      if (!this.#wanted) this.#called = false;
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
      this.#bounds = { x: Math.round(left + x), y: Math.round(top + y), ...size };
      this.face.place(this.#bounds);
    },
    moved: () => {
      this.#stand(figureIn(this.#bounds, this.#side, this.face.zoom()));
      this.keep(figureIn(this.#bounds, this.#side, this.face.zoom()));
      this.update();
    },
    open: ({ session, path } = {}) => this.openWindow({
      ...(typeof session === "string" ? { session } : {}), ...(typeof path === "string" ? { path } : {}),
    }),
    tell: ({ signedIn, unread } = {}) => {
      this.#state = { signedIn: signedIn === true, unread: Number.isSafeInteger(unread) && unread > 0 ? unread : 0 };
      for (const done of [...this.#waiting]) done();
      this.onState();
    },
  };
}
