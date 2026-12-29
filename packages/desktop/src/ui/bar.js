// @ts-check
/** The bar that is on top of everything while the assistant does something on this computer. */

/** @typedef {{ language: string, what: string, stop: string }} BarState */
/** @typedef {{ do: (action: string) => Promise<unknown>, onState: (show: (state: BarState) => void) => void }} BarOwn */
const barOwn = /** @type {{ starlingOwn: BarOwn }} */ (/** @type {unknown} */ (window)).starlingOwn;

const what = /** @type {HTMLElement} */ (document.getElementById("what"));
const stop = /** @type {HTMLElement} */ (document.getElementById("stop"));

stop.addEventListener("click", () => { void barOwn.do("stop"); });
barOwn.onState((state) => {
  document.documentElement.lang = state.language;
  what.textContent = state.what;
  what.title = state.what;
  stop.textContent = state.stop;
});
