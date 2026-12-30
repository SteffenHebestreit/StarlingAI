// @ts-check
/**
 * Called by a word. This computer listens for it itself (ear.mjs, ui/ear.js), and only while the assistant
 * would come and nobody talks with it already. What is said before the word stays here. What is said from the
 * word on goes to the assistant's page, which has yet to open a microphone of its own.
 */
import { problemWith } from "wake-word-detection";

/** @typedef {import("./settings.mjs").Values} Values @typedef {import("wake-word-detection").Heard} Heard */

/**
 * What the page in ui/ear.js tells. lost: the microphone was pulled out. missing: there is none. refused: the
 * system does not give it. failed: something else, which is in the app's own output.
 * @typedef {"off" | "starting" | "listening" | "lost" | "missing" | "refused" | "failed"} EarState
 * @typedef {{ type: "ready" } | { type: "state", state: EarState } | { type: "called" }} EarEvent
 * @typedef {{ listen: boolean, word: string, sensitivity: number }} Order
 *
 * away, signedOut, talking, locked: it does not listen now, and for this reason. away: the page of the assistant's
 * is not there, so nobody knows whether somebody is signed in.
 * @typedef {EarState | "away" | "signedOut" | "talking" | "locked"} WakeState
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

/** @param {unknown} typed */
const tidy = (typed) => (typeof typed === "string" ? typed.replace(/\s+/g, " ").trim().slice(0, MOST_LETTERS).trim() : "");

/** What somebody typed for a word. Nothing is the usual one, and so is what would be missed too often. @param {unknown} typed */
export function wordOf(typed) {
  const word = tidy(typed);
  return problemWith(word) ? WAKE_WORD : word;
}

/** What is wrong with a word, for who has just typed it. @param {unknown} typed @returns {"wakePhraseDigits" | "wakePhraseWords" | undefined} */
export function refusalOf(typed) {
  const problem = problemWith(tidy(typed));
  return problem === "digits" ? "wakePhraseDigits" : problem === "too many words" ? "wakePhraseWords" : undefined;
}

export class WakeWord {
  #open = false;
  /** @type {EarState} */ #ear = "off";
  /** @type {string | undefined} */ #ordered;
  /**
   * The page it has called has yet to fetch the sound. Till then it listens on, beside the microphone of that page.
   * came: the assistant has been in sight since. taken: the sound is on its way there.
   * @type {{ over: NodeJS.Timeout, came: boolean, taken: boolean } | undefined}
   */ #owed;
  /** The last call. inVain: the assistant could not come. @type {{ at: number, inVain: boolean } | undefined} */ called;

  /**
   * @param {object} parts
   * @param {EarPage} parts.ear
   * @param {() => Values} parts.values
   * @param {() => boolean} parts.possible there is a figure here that could come
   * @param {() => boolean | undefined} parts.signedIn undefined while nobody can tell
   * @param {() => boolean} parts.inSight the assistant is there, or the bar that says what it works on
   * @param {() => boolean} parts.talking a page of the assistant's has the microphone already
   * @param {() => boolean} parts.locked
   * @param {(word: string) => Promise<boolean>} parts.call false: it cannot come
   * @param {() => void} parts.onState
   */
  constructor({ ear, values, possible, signedIn, inSight, talking, locked, call, onState }) {
    this.ear = ear;
    this.values = values;
    this.possible = possible;
    this.signedIn = signedIn;
    this.inSight = inSight;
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

  /** Why it does not listen now. @returns {"away" | "signedOut" | "talking" | "locked" | undefined} */
  #why() {
    const signedIn = this.signedIn();
    if (!signedIn) return signedIn === undefined ? "away" : "signedOut";
    if (this.locked()) return "locked";
    return this.talking() && !this.#owed ? "talking" : undefined;
  }

  /** Something it depends on has changed. */
  update() {
    // It came, and was sent away again: its page fetches nothing any more, and the next call is a new one.
    if (this.#owed && this.inSight()) this.#owed.came = true;
    else if (this.#owed?.came) this.#nothingOwed();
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

  #nothingOwed() {
    clearTimeout(this.#owed?.over);
    this.#owed = undefined;
  }

  #forget() {
    this.#nothingOwed();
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
      this.called = { at: Date.now(), inVain: false };
      this.#owed = { over: setTimeout(() => this.#fetched(), FETCHED_MS), came: this.inSight(), taken: false };
      this.onState();
      if (await this.call(this.word)) return;
      this.called.inVain = true;
      this.#fetched();
    }
    this.onState();
  }

  #fetched() {
    this.#nothingOwed();
    this.update();
  }

  /** The sound from the wake word on, once, for the page it has called. @returns {Promise<Heard | null>} */
  async heard() {
    const owed = this.#owed;
    if (!owed || owed.taken) return null;
    owed.taken = true;
    const sound = await this.ear.heard();
    // It may have been called again meanwhile.
    if (this.#owed === owed) this.#fetched();
    return sound;
  }
}
