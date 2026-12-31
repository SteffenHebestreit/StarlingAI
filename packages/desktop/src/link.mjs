// @ts-check
/**
 * The connection to the gateway: opened from here, kept open, opened again when it breaks. The shapes
 * of the messages are those of packages/core/src/agent/linked-computers/protocol.ts.
 */
import { EventEmitter } from "node:events";
import WebSocket from "ws";

export const PROTOCOL_VERSION = 1;

/** The gateway's close codes after which the app does not come back by itself. */
const UNLINKED = 4401;
const UPDATE_APP = 4426;
/** Another connection with this key took over: a copy of this app's folder on another computer. */
const REPLACED = 4409;

/** The gateway pings every 20 seconds. After this long without one the connection is dead, whatever the network says. */
const SILENCE_MS = 65_000;
const HANDSHAKE_MS = 15_000;
const LONGEST_WAIT_MS = 30_000;
/** So long the gateway has to say goodbye, too. */
const CLOSE_MS = 2_000;
/** What the gateway sends is short: a click, a text, a command. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/**
 * @typedef {"off" | "connecting" | "online" | "waiting" | "unlinked" | "outdated"} LinkState
 * @typedef {(method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>} Handler
 */

/**
 * Emits `state` with the new LinkState, and `lost` when a connection that was open has ended: whatever
 * ran for it ends then, too.
 */
export class Link extends EventEmitter {
  /** @type {WebSocket | null} */ #socket = null;
  /** @type {Map<string, AbortController>} */ #running = new Map();
  /** @type {NodeJS.Timeout | undefined} */ #retry;
  /** @type {NodeJS.Timeout | undefined} */ #silence;
  #attempts = 0;

  /**
   * @param {object} options
   * @param {string} options.address the gateway's origin
   * @param {string} options.key
   * @param {() => { appVersion: string, system?: string, abilities: import("./computer.mjs").Computer["abilities"], stopped: boolean, stoppedAt?: number }} options.introduce
   * @param {Handler} options.handle
   * @param {string[]} [options.ca] certificates to trust, the system's own among them
   * @param {(attempt: number) => number} [options.wait] how long before the next attempt
   * @param {number} [options.silenceMs]
   */
  constructor({ address, key, introduce, handle, ca, wait = defaultWait, silenceMs = SILENCE_MS }) {
    super();
    this.address = address;
    this.key = key;
    this.introduce = introduce;
    this.handle = handle;
    this.ca = ca;
    this.wait = wait;
    this.silenceMs = silenceMs;
    /** @type {LinkState} */
    this.state = "off";
  }

  start() {
    if (this.state === "off") this.#connect();
  }

  /** End the connection and stay off. */
  stop() {
    clearTimeout(this.#retry);
    const socket = this.#socket;
    this.#ended(socket);
    if (socket) {
      socket.close(1000);
      setTimeout(() => socket.terminate(), CLOSE_MS).unref();
    }
    this.#become("off");
  }

  /** Connect now: the computer woke up. What was open when it went to sleep is often dead, and nothing here says so. */
  retryNow() {
    if (this.state !== "waiting" && this.state !== "online") return;
    clearTimeout(this.#retry);
    const socket = this.#socket;
    this.#ended(socket);
    socket?.terminate();
    this.#connect();
  }

  /** Tell the gateway what is allowed here now. */
  sayHello() {
    this.#send({ type: "hello", protocol: PROTOCOL_VERSION, ...this.introduce() });
  }

  sayStopped() {
    this.#send({ type: "stopped" });
  }

  /** Updates that were being installed are through. How it went the gateway asks for itself, also when it was away meanwhile. */
  sayUpdated() {
    this.#send({ type: "updated" });
  }

  #connect() {
    this.#become("connecting");
    /** @type {WebSocket} */
    let socket;
    try {
      socket = new WebSocket(`${this.address.replace(/^http/, "ws")}/ws/computer`, {
        headers: { Authorization: `Bearer ${this.key}` },
        handshakeTimeout: HANDSHAKE_MS,
        maxPayload: MAX_MESSAGE_BYTES,
        ...(this.ca ? { ca: this.ca } : {}),
      });
    } catch {
      // A key that no request can carry opens nothing.
      this.#become("unlinked");
      return;
    }
    this.#socket = socket;
    /** @type {LinkState | undefined} */
    let final;
    socket.on("unexpected-response", (request, response) => {
      // 401: the key is no longer known there. Anything else (a proxy's 502, a gateway that starts) passes.
      if (response.statusCode === 401) final = "unlinked";
      request.destroy();
      socket.terminate();
    });
    socket.on("open", () => {
      this.#attempts = 0;
      this.#heard(socket);
      this.sayHello();
      this.#become("online");
    });
    socket.on("ping", () => { if (this.#socket === socket) this.#heard(socket); });
    socket.on("message", (data, isBinary) => {
      // Given up here, it still delivers until the gateway has closed it as well: nothing of that is done.
      if (this.#socket !== socket) return;
      this.#heard(socket);
      if (!isBinary) this.#receive(socket, String(data));
    });
    socket.on("error", () => { /* the close that follows says what happens next */ });
    socket.on("close", (code) => {
      if (code === UNLINKED) final = "unlinked";
      if (code === UPDATE_APP) final = "outdated";
      if (this.#socket !== socket) return;
      this.#ended(socket);
      if (final) {
        this.#become(final);
        return;
      }
      this.#become("waiting");
      // Two of them would otherwise throw each other out every second.
      if (code === REPLACED) this.#attempts = 5;
      this.#retry = setTimeout(() => this.#connect(), this.wait(this.#attempts++));
    });
  }

  /** @param {WebSocket | null} socket */
  #ended(socket) {
    if (!socket || this.#socket !== socket) return;
    this.#socket = null;
    clearTimeout(this.#silence);
    for (const controller of this.#running.values()) controller.abort();
    this.#running.clear();
    if (this.state === "online") this.emit("lost");
  }

  /** @param {WebSocket} socket */
  #heard(socket) {
    clearTimeout(this.#silence);
    this.#silence = setTimeout(() => socket.terminate(), this.silenceMs);
  }

  /** @param {WebSocket} socket @param {string} raw */
  #receive(socket, raw) {
    /** @type {{ type?: string, id?: unknown, method?: unknown, params?: unknown }} */
    let message;
    try {
      message = JSON.parse(raw) ?? {};
    } catch {
      return;
    }
    const { id } = message;
    if (typeof id !== "string") return;
    if (message.type === "cancel") {
      this.#running.get(id)?.abort();
      return;
    }
    if (message.type !== "request" || !id || this.#running.has(id)) return;
    const controller = new AbortController();
    this.#running.set(id, controller);
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      // Of another connection by now: nobody there waits for it.
      if (this.#running.get(id) !== controller) return;
      this.#running.delete(id);
      if (this.#socket === socket) this.#send({ type: "response", id, ...answer });
    };
    Promise.resolve()
      .then(() => this.handle(String(message.method), /** @type {Record<string, unknown>} */ (message.params ?? {}), controller.signal))
      .then(
        (result) => answer({ ok: true, result }),
        (error) => answer({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
  }

  /** @param {unknown} message */
  #send(message) {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  /** @param {LinkState} state */
  #become(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }
}

/** 1, 2, 4 … seconds, at most half a minute, never two apps in step after the gateway's restart. @param {number} attempt */
function defaultWait(attempt) {
  return Math.min(LONGEST_WAIT_MS, 1_000 * 2 ** Math.min(attempt, 5)) * (0.7 + Math.random() * 0.6);
}
