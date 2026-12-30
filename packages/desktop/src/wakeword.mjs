// @ts-check
/**
 * Called by a word. This computer listens for it itself (ear.mjs, ui/ear.js), and only while the assistant
 * would come and nobody talks with it already. What is said before the word stays here. What is said from the
 * word on goes to the assistant's page, which has yet to open a microphone of its own.
 */

/** @typedef {import("./settings.mjs").Values} Values @typedef {import("wake-word-detection").Heard} Heard */

/**
 * What the page in ui/ear.js tells. lost: the microphone was pulled out. missing: there is none. refused: the
 * system does not give it. failed: something else, which is in the app's own output.
 * @typedef {"off" | "starting" | "listening" | "lost" | "missing" | "refused" | "failed"} EarState
 * @typedef {{ type: "ready" } | { type: "state", state: EarState } | { type: "called" }} EarEvent
 * @typedef {{ listen: boolean, word: string, sensitivity: number }} Order
 *
 * signedOut, talking, locked: it does not listen now, and for this reason.
 * @typedef {EarState | "signedOut" | "talking" | "locked"} WakeState
 *
 * @typedef {object} EarPage the page without a window that does it
 * @property {() => void} open anew, when it is open
 * @property {() => void} close
 * @property {(order: Order) => void} tell
 * @property {() => Promise<Heard | null>} heard
 */

/** The one that was trained. Any other is read letter by letter, and heard less well. */
export const WAKE_WORD = "Hey Starling";
/** Longer than anybody calls. */
const MOST_LETTERS = 40;
/** @type {Readonly<Record<NonNullable<Values["wakeSensitivity"]>, number>>} */
export const SENSITIVITY = { low: 0.35, middle: 0.5, high: 0.65 };
/** By then the page that was called has opened its microphone, or has given up. */
const FETCHED_MS = 10_000;

/** What somebody typed for a word. Nothing is the usual one. @param {unknown} typed */
export function wordOf(typed) {
  const word = typeof typed === "string" ? typed.replace(/\s+/g, " ").trim().slice(0, MOST_LETTERS).trim() : "";
  return /\p{L}/u.test(word) ? word : WAKE_WORD;
}

export class WakeWord {
  #open = false;
  /** @type {EarState} */ #ear = "off";
  /** @type {string | undefined} */ #ordered;
  /** The page it has called has yet to fetch the sound. Till then it listens on, beside the microphone of that page. @type {NodeJS.Timeout | undefined} */ #owed;
  /** When it was called last. @type {number | undefined} */ heardAt;

  /**
   * @param {object} parts
   * @param {EarPage} parts.ear
   * @param {() => Values} parts.values
   * @param {() => boolean} parts.possible there is a figure here that could come
   * @param {() => boolean} parts.signedIn
   * @param {() => boolean} parts.talking a page of the assistant's has the microphone already
   * @param {() => boolean} parts.locked
   * @param {(word: string) => Promise<boolean>} parts.call false: it cannot come
   * @param {() => void} parts.onState
   */
  constructor({ ear, values, possible, signedIn, talking, locked, call, onState }) {
    this.ear = ear;
    this.values = values;
    this.possible = possible;
    this.signedIn = signedIn;
    this.talking = talking;
    this.locked = locked;
    this.call = call;
    this.onState = onState;
  }

  get on() {
    return this.values().wakeWord === true;
  }

  get word() {
    return wordOf(this.values().wakePhrase);
  }

  /** @returns {WakeState} */
  get state() {
    return this.#open ? this.#why() ?? this.#ear : "off";
  }

  /** Why it does not listen now. @returns {"signedOut" | "talking" | "locked" | undefined} */
  #why() {
    if (!this.signedIn()) return "signedOut";
    if (this.locked()) return "locked";
    return this.talking() && !this.#owed ? "talking" : undefined;
  }

  /** Something it depends on has changed. */
  update() {
    const open = this.on && this.possible();
    if (open !== this.#open) {
      this.#open = open;
      this.#forget();
      if (open) this.ear.open();
      else this.ear.close();
    }
    if (open) this.#order();
  }

  /** The computer slept. A microphone is often dead after that, without a word. */
  again() {
    if (!this.#open) return;
    this.#forget();
    this.ear.open();
  }

  #order() {
    const order = { listen: this.#why() === undefined, word: this.word, sensitivity: SENSITIVITY[this.values().wakeSensitivity ?? "middle"] ?? SENSITIVITY.middle };
    const ordered = JSON.stringify(order);
    if (ordered === this.#ordered) return;
    this.#ordered = ordered;
    this.ear.tell(order);
  }

  #forget() {
    clearTimeout(this.#owed);
    this.#owed = undefined;
    this.#ordered = undefined;
    this.#ear = "off";
  }

  /** @param {EarEvent} event */
  async told(event) {
    if (event.type === "ready") {
      // There, or there anew: it knows nothing yet.
      this.#forget();
      this.update();
    } else if (event.type === "state") this.#ear = event.state;
    // Said once more before anybody came, or while it was already being told not to listen.
    else if (this.#open && !this.#owed && this.#why() === undefined) {
      this.heardAt = Date.now();
      this.#owed = setTimeout(() => this.#fetched(), FETCHED_MS);
      this.onState();
      if (!(await this.call(this.word))) this.#fetched();
      return;
    }
    this.onState();
  }

  #fetched() {
    clearTimeout(this.#owed);
    this.#owed = undefined;
    this.update();
  }

  /** The sound from the wake word on, once, for the page it has called. @returns {Promise<Heard | null>} */
  async heard() {
    if (!this.#owed) return null;
    const sound = await this.ear.heard();
    this.#fetched();
    return sound;
  }
}
