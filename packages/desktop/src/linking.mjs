// @ts-check
/** Finding the gateway, and linking this computer with it or removing it there. */
import { addressesOf, isOpenOnTheNetwork } from "./address.mjs";

const ANSWER_MS = 10_000;
/** What a request can carry in a header. */
const AS_A_HEADER = /^[\x21-\x7e]{1,500}$/;
/** A name from the gateway, on one line. @param {unknown} name */
const plain = (name) => (typeof name === "string" && [...name.replace(/[\s\p{Cc}]+/gu, " ").trim()].slice(0, 80).join("")) || undefined;

/**
 * @typedef {{ ok: true } | { ok: false, error: string, left?: boolean }} Outcome left: nothing changes, but the pages are closed
 * @typedef {{ message: string, detail: string, yes: string, about: "settings" | "page" }} Question about: whose window it belongs to
 */

export class Linking {
  /** The search that goes on. @type {AbortController | undefined} */ #search;

  /**
   * @param {object} parts
   * @param {import("./settings.mjs").Settings} parts.settings
   * @param {typeof fetch} parts.request
   * @param {(question: Question) => Promise<boolean>} parts.confirm asks the person at this computer
   * @param {ReturnType<typeof import("./texts.mjs").textsIn>} parts.say
   * @param {"windows" | "linux" | "mac"} parts.platform
   * @param {boolean} [parts.updates] whether the app knows the updates of this system
   * @param {() => boolean} parts.linked with a key the gateway takes
   * @param {() => void} parts.disconnect ends the connection and everything that runs for it
   * @param {() => Promise<boolean>} parts.leave closes the pages of the gateway there was; false: something on them is to be saved first
   */
  constructor({ settings, request, confirm, say, platform, updates = false, linked, disconnect, leave }) {
    this.settings = settings;
    this.request = request;
    this.confirm = confirm;
    this.say = say;
    this.platform = platform;
    this.updates = updates;
    this.linked = linked;
    this.disconnect = disconnect;
    this.leave = leave;
  }

  /** The person does not want the address any more that is looked for: whatever answers there, nothing changes. */
  giveUp() {
    this.#search?.abort();
  }

  /** Look for the gateway at what was typed, and remember it. @param {unknown} typed @returns {Promise<Outcome>} */
  async choose(typed) {
    // The one typed last counts, whichever answers first.
    this.giveUp();
    if (this.linked()) return this.#no("alreadyLinked");
    const addresses = addressesOf(typed);
    if (addresses.length === 0) return this.#no("noAddress");
    const { signal } = (this.#search = new AbortController());
    let detail = "";
    for (const address of addresses) {
      try {
        const gateway = await this.#gatewayAt(address, signal);
        // Whoever sits in between can answer an unencrypted request with an address of their own.
        if (new URL(gateway).hostname !== new URL(address).hostname && !(await this.confirm({ message: this.say("otherHostQuestion"), detail: this.say("otherHostDetail", { typed: new URL(address).host, gateway }), yes: this.say("addressYes"), about: "settings" }))) {
          return this.#no("cancelled");
        }
        if (isOpenOnTheNetwork(gateway) && !(await this.confirm({ message: this.say("openNetworkQuestion"), detail: `${gateway}\n\n${this.say("openNetwork")}`, yes: this.say("openNetworkYes"), about: "settings" }))) {
          return this.#no("cancelled");
        }
        signal.throwIfAborted();
        if (!(await this.leave())) return this.#no("cancelled");
        if (signal.aborted) return { ok: false, error: "", left: true };
        // Another gateway knows neither this computer nor its key.
        this.settings.update({ gateway, computer: undefined, key: undefined, product: undefined });
        return { ok: true };
      } catch (error) {
        // There is nothing to say about it: they know.
        if (signal.aborted) return { ok: false, error: "" };
        detail ||= reasonOf(error);
      }
    }
    return this.#no("notReached", { detail });
  }

  /** @param {string} address @param {AbortSignal} signal @returns {Promise<string>} its origin, after a redirect to https */
  async #gatewayAt(address, signal) {
    const response = await this.request(`${address}/api/auth/mode`, { signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]) });
    const body = /** @type {any} */ (await response.json().catch(() => undefined));
    if (!response.ok || typeof body?.authEnabled !== "boolean") throw new Error(`HTTP ${response.status}`);
    return new URL(response.url || address).origin;
  }

  /**
   * Give the code for this computer's own key.
   * @param {{ code: unknown, name: string, asked?: boolean }} request asked: a page wants it, so the person is asked here
   * @returns {Promise<Outcome>}
   */
  async link({ code, name, asked = false }) {
    const { gateway } = this.settings.values;
    if (!gateway) return this.#no("noAddress");
    if (this.linked()) return this.#no("alreadyLinked");
    const given = String(code ?? "").trim();
    if (!given || given.length > 40) return this.#no("noCode");
    if (asked && !(await this.confirm({ message: this.say("linkQuestion"), detail: this.say(this.updates ? "linkDetailUpdates" : "linkDetail", { gateway }), yes: this.say("linkYes"), about: "page" }))) return this.#no("cancelled");
    try {
      const response = await this.request(`${gateway}/api/computers/link`, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(ANSWER_MS),
        body: JSON.stringify({ code: given, name, platform: this.platform }),
      });
      const body = /** @type {any} */ (await response.json().catch(() => undefined));
      if (response.ok && typeof body?.id === "string" && typeof body?.key === "string" && AS_A_HEADER.test(body.key)) {
        if (this.settings.values.gateway !== gateway) {
          // The person has chosen another one meanwhile.
          void this.#removeAt(gateway, body.key);
          return this.#no("cancelled");
        }
        // Whose code it was: not always of the person who is asked here. An older gateway does not say it.
        this.settings.link({ gateway, id: body.id, name: typeof body.name === "string" ? body.name : name, key: body.key, owner: plain(body.owner) });
        return { ok: true };
      }
      if (response.status === 404) return this.#no("wrongCode");
      if (response.status === 429) return this.#no("tooManyCodes");
      return { ok: false, error: typeof body?.error === "string" ? body.error : this.say("linkFailed", { detail: `HTTP ${response.status}` }) };
    } catch (error) {
      return this.#no("notReached", { detail: reasonOf(error) });
    }
  }

  /** Remember what this StarlingAI calls itself (guard.mjs knows its pages in a browser by that). */
  async learnName() {
    const { gateway, product } = this.settings.values;
    if (!gateway) return;
    /** @type {any} */
    const body = await this.request(`${gateway}/api/product`, { redirect: "error", signal: AbortSignal.timeout(ANSWER_MS) }).then((response) => response.json()).catch(() => undefined);
    const name = typeof body?.name === "string" ? body.name.trim().slice(0, 100) : "";
    if (name && name !== product && this.settings.values.gateway === gateway) this.settings.update({ product: name });
  }

  /** This computer forgets its key in any case. @returns {Promise<boolean>} whether the gateway knows it */
  async unlink() {
    // First of all: until the gateway has answered, it could still ask for something.
    this.disconnect();
    const { gateway } = this.settings.values;
    const key = this.settings.key();
    this.settings.unlink();
    return gateway !== undefined && key !== undefined && this.#removeAt(gateway, key);
  }

  /** @param {string} gateway @param {string} key @returns {Promise<boolean>} whether it no longer knows this computer */
  async #removeAt(gateway, key) {
    try {
      const response = await this.request(`${gateway}/api/computers/self`, { method: "DELETE", headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(ANSWER_MS) });
      // 401: it was removed there before.
      return response.ok || response.status === 401;
    } catch {
      return false;
    }
  }

  /** @param {import("./texts.mjs").TextName} name @param {Record<string, string>} [values] @returns {Outcome} */
  #no(name, values) {
    return { ok: false, error: this.say(name, values) };
  }
}

/** fetch says "fetch failed" and has the reason behind it. @param {unknown} error */
function reasonOf(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = /** @type {{ code?: unknown, message?: unknown } | undefined} */ (error.cause);
  return String(cause?.code ?? cause?.message ?? error.message);
}
