// @ts-check
/** The settings window: shows the state it is given, and sends back what is pressed. */

/** @typedef {import("../main.mjs").State} State */
/** @typedef {{ do: (action: string, value?: unknown) => Promise<any>, onState: (show: (state: State) => void) => void }} Own */
const own = /** @type {{ starlingOwn: Own }} */ (/** @type {unknown} */ (window)).starlingOwn;

/** @template {HTMLElement} [T=HTMLElement] @param {string} id @returns {T} */
const el = (id) => /** @type {T} */ (document.getElementById(id));
/** @param {string} id */
const field = (id) => /** @type {HTMLInputElement} */ (el(id));

/** @type {State | undefined} */
let shown;
let changingAddress = false;
/** So long it stands there that somebody has called; and that the assistant could not come, which takes longer to read. */
const CALLED_MS = { called: 4_000, inVain: 12_000 };
/** @type {ReturnType<typeof setTimeout> | undefined} */
let heardOver;
/** What stands in the wake word's field is not what it listens for: it is still being asked about, or was refused and waits to be corrected. */
let wordRefused = false;

/** @param {string} id @param {string | undefined} text */
function say(id, text) {
  el(id).textContent = text ?? "";
  el(id).hidden = !text;
}

/** @param {State} state */
function showWake({ texts, companion, wake }) {
  el("wake-row").hidden = !companion;
  el("wake-how").hidden = !companion || !wake.on;
  field("wake-word").checked = wake.on;
  // Not under the fingers of who is typing.
  if (document.activeElement !== el("wake-phrase") && !wordRefused) field("wake-phrase").value = wake.word;
  field("wake-sensitivity").value = wake.sensitivity;
  const last = wake.called?.inVain ? "inVain" : "called";
  const left = (wake.called?.at ?? 0) + CALLED_MS[last] - Date.now();
  const now = left > 0 ? last : wake.state;
  el("wake-state").textContent = texts[`wake_${now}`].replace("%word%", wake.word);
  clearTimeout(heardOver);
  if (left > 0) heardOver = setTimeout(() => { if (shown) showWake(shown); }, left);
}

/** @param {State} state */
function show(state) {
  const first = !shown;
  shown = state;
  const { texts } = state;
  document.documentElement.lang = state.language;
  document.title = texts.settingsTitle;
  for (const each of document.querySelectorAll("[data-text]")) each.textContent = texts[/** @type {keyof typeof texts} */ (each.getAttribute("data-text"))];
  if (first) field("name").value = state.name;

  const connected = state.link === "online" && !state.stopped;
  // What the person has to do something about is a sentence, and has a place of its own.
  const trouble = ["unlinked", "outdated", "keyLost"].includes(state.link);
  el("who").textContent = state.name;
  say("owner", state.owner && texts.usedBy.replace("%owner%", () => state.owner ?? ""));
  el("state").textContent = state.stopped ? texts.stoppedShort : trouble ? texts.state_off : texts[`state_${state.link}`];
  el("state").className = `pill ${connected ? "pill--good" : trouble || state.stopped ? "pill--bad" : ""}`;
  say("trouble", trouble ? texts[`state_${state.link}`] : undefined);
  if (state.stopped && el("stopped").hidden) scrollTo(0, 0);
  el("stopped").hidden = !state.stopped;

  const choosing = !state.gateway || (changingAddress && !state.linked);
  el("choosing").hidden = !choosing;
  el("chosen").hidden = choosing;
  el("keep").hidden = !state.gateway;
  say("gateway", choosing ? undefined : state.gateway);
  el("change").hidden = state.linked;
  el("open-network").hidden = choosing || !state.openNetwork;

  el("linking").hidden = choosing || state.linked;
  for (const id of ["allowed", "removal"]) el(id).hidden = !state.linked;
  field("screen").checked = state.abilities.screen;
  field("input").checked = state.abilities.input && state.abilities.screen;
  field("input").disabled = !state.abilities.screen;
  field("commands").checked = state.abilities.commands;
  const { updateMode } = state;
  el("updates-row").hidden = updateMode === "unsupported";
  field("updates").checked = state.abilities.updates;
  el("updatesUnasked-row").hidden = !state.updatesAllowable || (updateMode !== "ask" && updateMode !== "unasked");
  field("updatesUnasked").checked = updateMode === "unasked";
  el("updates-look-only").hidden = updateMode !== "look";
  say("problem", state.problem);
  el("stop-key").hidden = !state.stopKey;
  el("no-stop-key").hidden = state.stopKey;

  el("displays").hidden = state.displays.length < 2;
  field("display").replaceChildren(...state.displays.map(({ id, label }) => new Option(label, String(id), false, id === state.display)));

  el("general").hidden = choosing;
  field("companion").checked = state.companion;
  field("companion").disabled = !state.companionPossible;
  el("no-companion").hidden = state.companionPossible;
  el("call-key").hidden = !state.callKey;
  showWake(state);
  el("quiet-row").hidden = !state.companion;
  field("quiet").checked = state.quiet;
  el("autostart-row").hidden = state.autostart === undefined;
  field("autostart").checked = state.autostart === true;

  el("log").hidden = !state.linked && state.log.length === 0;
  el("log-empty").hidden = state.log.length > 0;
  el("entries").replaceChildren(...state.log.map(({ at, what, detail, folder }) => {
    const item = document.createElement("li");
    const time = document.createElement("time");
    time.dateTime = at;
    time.textContent = new Date(at).toLocaleString(state.language, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const text = document.createElement("div");
    /** @param {string} as */
    const code = (as) => Object.assign(document.createElement("code"), { textContent: as });
    text.append(/** @type {Record<string, string>} */ (texts)[`log_${what}`] ?? what);
    if (detail) text.append(" ", code(detail));
    if (folder) text.append(` ${texts.logFolder} `, code(folder));
    item.append(time, text);
    return item;
  }));
  el("version").textContent = `StarlingAI ${state.version}`;
  /** @type {HTMLElement} */ (document.querySelector("main")).hidden = false;
  if (first && !state.gateway) field("typed").focus();
}

/** @param {string} form @param {() => Promise<{ ok: boolean, error?: string }>} work */
function onSubmit(form, work) {
  el(form).addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = /** @type {HTMLButtonElement} */ (el(form).querySelector("button[type=submit]"));
    if (button.disabled) return;
    button.disabled = true;
    say(`${form}-error`, undefined);
    say("notice", undefined);
    try {
      const outcome = await work();
      say(`${form}-error`, outcome.ok ? undefined : outcome.error);
    } catch (error) {
      say(`${form}-error`, String(error));
    } finally {
      button.disabled = false;
    }
  });
}

onSubmit("choose", async () => {
  const outcome = await own.do("choose", field("typed").value);
  if (outcome.ok) {
    changingAddress = false;
    // What it was told meanwhile came before the answer.
    if (shown) show(shown);
  }
  return outcome;
});
onSubmit("link", async () => {
  const outcome = await own.do("link", { code: field("code").value, name: field("name").value });
  if (outcome.ok) field("code").value = "";
  return outcome;
});

el("change").addEventListener("click", () => {
  changingAddress = true;
  field("typed").value = shown?.gateway ?? "";
  if (shown) show(shown);
  field("typed").focus();
});
el("keep").addEventListener("click", () => {
  changingAddress = false;
  void own.do("keep");
  say("choose-error", undefined);
  if (shown) show(shown);
});
for (const [id, action] of /** @type {const} */ ([["allow", "allow"], ["open", "open"], ["show-log", "showLog"]])) {
  el(id).addEventListener("click", () => own.do(action));
}
el("unlink").addEventListener("click", async () => {
  const outcome = await own.do("unlink");
  if (outcome.done) say("notice", outcome.told ? undefined : shown?.texts.unlinkedOnlyHere);
});
for (const ability of ["screen", "input", "commands", "updates"]) {
  field(ability).addEventListener("change", () => own.do("ability", { ability, on: field(ability).checked }));
}
field("updatesUnasked").addEventListener("change", async () => {
  // The system asks for the password now, which takes as long as it takes.
  field("updatesUnasked").disabled = true;
  const outcome = await own.do("updatesUnasked", field("updatesUnasked").checked);
  field("updatesUnasked").disabled = false;
  say("updates-error", outcome.error);
  if (shown) show(shown);
});
field("display").addEventListener("change", () => own.do("display", Number(field("display").value)));
for (const each of ["companion", "quiet", "autostart"]) field(each).addEventListener("change", () => own.do(each, field(each).checked));
field("wake-word").addEventListener("change", () => own.do("wakeWord", field("wake-word").checked));
field("wake-phrase").addEventListener("change", async () => {
  wordRefused = true;
  const outcome = await own.do("wakePhrase", field("wake-phrase").value);
  wordRefused = !outcome.ok;
  if (outcome.ok) field("wake-phrase").value = outcome.word;
  say("wake-phrase-error", outcome.error);
});
field("wake-sensitivity").addEventListener("change", () => own.do("wakeSensitivity", field("wake-sensitivity").value));
// Closed while they are still in a field: what stands there counts as entered.
addEventListener("beforeunload", () => /** @type {HTMLElement | null} */ (document.activeElement)?.blur());

own.onState(show);
