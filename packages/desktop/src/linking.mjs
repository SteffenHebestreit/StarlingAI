// @ts-check
/** Finding the gateway, and linking this computer with it or removing it there. */
import { addressesOf, isOpenOnTheNetwork } from "./address.mjs";

const ANSWER_MS = 10_000;

/**
 * @typedef {{ ok: true } | { ok: false, error: string }} Outcome
 * @typedef {{ message: string, detail: string, yes: string, about: "settings" | "page" }} Question about: whose window it belongs to
 */

export class Linking {
  /**
   * @param {object} parts
   * @param {import("./settings.mjs").Settings} parts.settings
   * @param {typeof fetch} parts.request
   * @param {(question: Question) => Promise<boolean>} parts.confirm asks the person at this computer
   * @param {ReturnType<typeof import("./texts.mjs").textsIn>} parts.say
   * @param {"windows" | "linux" | "mac"} parts.platform
   * @param {() => boolean} parts.linked with a key the gateway takes
   */
  constructor({ settings, request, confirm, say, platform, linked }) {
    this.settings = settings;
    this.request = request;
    this.confirm = confirm;
    this.say = say;
    this.platform = platform;
    this.linked = linked;
  }

  /** Look for the gateway at what was typed, and remember it. @param {unknown} typed @returns {Promise<Outcome>} */
  async choose(typed) {
    if (this.linked()) return this.#no("alreadyLinked");
    const addresses = addressesOf(typed);
    if (addresses.length === 0) return this.#no("noAddress");
    let detail = "";
    for (const address of addresses) {
      try {
        const gateway = await this.#gatewayAt(address);
        if (isOpenOnTheNetwork(gateway) && !(await this.confirm({ message: this.say("openNetworkQuestion"), detail: `${gateway}\n\n${this.say("openNetwork")}`, yes: this.say("openNetworkYes"), about: "settings" }))) {
          return this.#no("cancelled");
        }
        // Another gateway knows neither this computer nor its key.
        this.settings.update({ gateway, computer: undefined, key: undefined });
        return { ok: true };
      } catch (error) {
        detail ||= reasonOf(error);
      }
    }
    return this.#no("notReached", { detail });
  }

  /** @param {string} address @returns {Promise<string>} its origin, after a redirect to https */
  async #gatewayAt(address) {
    const response = await this.request(`${address}/api/auth/mode`, { signal: AbortSignal.timeout(ANSWER_MS) });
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
    if (asked && !(await this.confirm({ message: this.say("linkQuestion"), detail: this.say("linkDetail", { gateway }), yes: this.say("linkYes"), about: "page" }))) return this.#no("cancelled");
    try {
      const response = await this.request(`${gateway}/api/computers/link`, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(ANSWER_MS),
        body: JSON.stringify({ code: given, name, platform: this.platform }),
      });
      const body = /** @type {any} */ (await response.json().catch(() => undefined));
      if (response.ok && typeof body?.id === "string" && typeof body?.key === "string") {
        this.settings.link({ gateway, id: body.id, name: typeof body.name === "string" ? body.name : name, key: body.key });
        return { ok: true };
      }
      if (response.status === 404) return this.#no("wrongCode");
      if (response.status === 429) return this.#no("tooManyCodes");
      return { ok: false, error: typeof body?.error === "string" ? body.error : this.say("linkFailed", { detail: `HTTP ${response.status}` }) };
    } catch (error) {
      return this.#no("notReached", { detail: reasonOf(error) });
    }
  }

  /** This computer forgets its key in any case. @returns {Promise<boolean>} whether the gateway knows it */
  async unlink() {
    const { gateway } = this.settings.values;
    const key = this.settings.key();
    this.settings.unlink();
    if (!gateway || !key) return false;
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
