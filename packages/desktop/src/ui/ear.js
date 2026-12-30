// @ts-check
/** Listens for the wake word (../ear.mjs), and says when it was called. */

/** @typedef {import("../wakeword.mjs").EarEvent} EarEvent @typedef {import("../wakeword.mjs").EarState} EarState @typedef {import("../wakeword.mjs").Order} Order */
/** @type {{ onOrder: (listener: (order: Order) => void) => void, tell: (event: EarEvent) => void }} */
const app = /** @type {any} */ (globalThis).starlingEar;
/** @type {typeof import("wake-word-detection")} */
const { Listener } = await import(/** @type {string} */ ("/src/index.js"));

/** What did not work is tried again this often. A new microphone tells of itself. */
const AGAIN_MS = 15_000;

/** @type {Order} */ let order = { listen: false, word: "", sensitivity: 0 };
/** @type {EarState | undefined} */ let told;
/** The word and the sensitivity the listener has. */ let known = "";
/** @type {ReturnType<typeof setTimeout> | undefined} */ let again;
/** One thing after the other: what is ordered last counts. */ let work = Promise.resolve();

/** @param {EarState} state */
function tell(state) {
  if (state !== told) app.tell({ type: "state", state });
  told = state;
}

const listener = new Listener({
  words: [], assets: "/assets/",
  onWake: () => app.tell({ type: "called" }),
  onState: (state) => { if (state === "starting" || state === "listening" || state === "lost") tell(state); },
  onError: failed,
});

/** @param {unknown} error */
function failed(error) {
  if (!order.listen) return;
  const name = error instanceof DOMException ? error.name : "";
  const missing = name === "NotFoundError";
  const refused = name === "NotAllowedError" || name === "NotReadableError";
  if (!missing && !refused) console.error(error);
  tell(missing ? "missing" : refused ? "refused" : "failed");
  clearTimeout(again);
  again = setTimeout(follow, AGAIN_MS);
}

function follow() {
  clearTimeout(again);
  if (!order.listen) {
    // At once, also while the system still asks for the microphone.
    listener.stop();
    tell("off");
  }
  work = work.then(listen).catch(failed);
}

async function listen() {
  const words = [{ text: order.word, sensitivity: order.sensitivity }];
  if (order.listen && JSON.stringify(words) !== known) {
    await listener.setWords(words);
    known = JSON.stringify(words);
  }
  if (order.listen) await listener.start();
}

app.onOrder((next) => {
  order = next;
  follow();
});
navigator.mediaDevices.addEventListener("devicechange", () => { if (order.listen && listener.state === "off") follow(); });

/** What was said since, for the page that was called. */
Object.assign(globalThis, { heard: () => listener.heard() });
app.tell({ type: "ready" });
