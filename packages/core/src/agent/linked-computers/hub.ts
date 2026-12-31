/**
 * The open connections of the linked computers: what the gateway asks one, and what it answers.
 *
 * The app on the computer opens the connection (gateway/linked-computer-routes.ts) and keeps it. A
 * computer has one at a time, a new one replaces the one before: after its network failed, the app is
 * back long before the gateway would have noticed that the old connection is dead.
 *
 * Whether a request reached the computer decides what is told about it, so every failure says so
 * (`unreachable`, agent/infra-failure.ts): the computer is off, or it answered and said no.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { childLogger } from "../../logger.js";
import { getLinkedComputer, markComputerSeen, rememberStop, type StopState } from "./store.js";
import {
  LINK_PROTOCOL_VERSION,
  UPDATE_MODES,
  type AppHello,
  type AppMessage,
  type AppMethod,
  type AppRequests,
  type AppResponse,
  type ComputerAbilities,
  type GatewayMessage,
} from "./protocol.js";

const log = childLogger("agent:linked-computer-hub");

/** The part of a WebSocket the hub uses. */
export interface AppSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: "message", listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: "close" | "pong", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

/** Close codes the app acts on: it does not come back by itself after these. */
export const CLOSE_UNLINKED = 4401;
export const CLOSE_UPDATE_APP = 4426;
/** Another connection of the same computer took over. */
export const CLOSE_REPLACED = 4409;
/** It said nothing: a slow line, or a gateway that was busy. The app tries again after this, as after any other. */
export const CLOSE_NO_HELLO = 4408;

const HELLO_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 20_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

interface Pending {
  method: AppMethod;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface Connection {
  id: string;
  computerId: string;
  socket: AppSocket;
  hello: AppHello | null;
  alive: boolean;
  pending: Map<string, Pending>;
  timers: Array<ReturnType<typeof setTimeout>>;
}

export interface LinkedComputerStatus {
  online: boolean;
  abilities?: ComputerAbilities;
  stopped?: boolean;
  appVersion?: string;
  system?: string;
}

const reached = (message: string): Error => Object.assign(new Error(message), { unreachable: false });
const notReached = (message: string): Error => Object.assign(new Error(message), { unreachable: true });
/** A system's name as it may stand in a prompt: nothing but a name. */
const SYSTEM_NAME = /^[\p{L}\p{N}][\p{L}\p{N} .()+/_-]{0,59}$/u;

function parseHello(message: AppHello): AppHello {
  const abilities = (message.abilities ?? {}) as Partial<ComputerAbilities>;
  const updates = UPDATE_MODES.find((mode) => mode === abilities.updates);
  return {
    type: "hello",
    protocol: Number(message.protocol),
    appVersion: String(message.appVersion ?? "").slice(0, 40),
    ...(typeof message.system === "string" && SYSTEM_NAME.test(message.system) ? { system: message.system } : {}),
    // Only a plain true switches something on.
    abilities: { screen: abilities.screen === true, input: abilities.input === true, commands: abilities.commands === true, ...(updates ? { updates } : {}) },
    stopped: message.stopped === true,
    ...(typeof message.stoppedAt === "number" ? { stoppedAt: message.stoppedAt } : {}),
  };
}

/** `online` when a computer is there, `offline` when its connection ended, `stopped` when the person at it pressed Stop,
 *  `updated` when its updates are through; all with the computer's id. */
class LinkedComputerHub extends EventEmitter {
  private readonly _connections = new Map<string, Connection>();

  /**
   * Take over a connection whose key was checked: it is this computer's until it closes.
   * `received` is how many bytes have come in on it. A large picture on a slow line takes longer than
   * the time between two pings, and the answer to one waits behind it: what still arrives is alive.
   */
  accept(computerId: string, socket: AppSocket, received: () => number = () => 0): void {
    const connection: Connection = { id: randomUUID(), computerId, socket, hello: null, alive: true, pending: new Map(), timers: [] };
    const helloTimer = setTimeout(() => {
      if (!connection.hello) socket.close(CLOSE_NO_HELLO, "The app did not introduce itself");
    }, HELLO_TIMEOUT_MS);
    let bytes = received();
    const pingTimer = setInterval(() => {
      const now = received();
      if (now !== bytes) connection.alive = true;
      bytes = now;
      if (!connection.alive) {
        socket.terminate();
        return;
      }
      connection.alive = false;
      socket.ping();
    }, PING_INTERVAL_MS);
    helloTimer.unref();
    pingTimer.unref();
    connection.timers.push(helloTimer, pingTimer);

    socket.on("pong", () => { connection.alive = true; });
    socket.on("message", (data, isBinary) => {
      connection.alive = true;
      if (!isBinary) this._receive(connection, String(data));
    });
    socket.on("error", (err) => log.debug({ err, computerId }, "Linked computer connection error"));
    socket.on("close", () => this._closed(connection));
  }

  status(computerId: string): LinkedComputerStatus {
    const hello = this._connections.get(computerId)?.hello;
    return hello
      ? { online: true, abilities: { ...hello.abilities }, stopped: hello.stopped, appVersion: hello.appVersion, ...(hello.system ? { system: hello.system } : {}) }
      : { online: false };
  }

  /** Which connection the computer has now: what the app remembered on an earlier one, it has ended. */
  connectionId(computerId: string): string | undefined {
    return this._connections.get(computerId)?.id;
  }

  /**
   * Ask the computer. Rejects when it is not connected, does not answer in time, or says no; a
   * request that was given up is ended there too, so a command does not run on for nobody.
   */
  request<M extends AppMethod>(
    computerId: string,
    method: M,
    params: AppRequests[M]["params"],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AppRequests[M]["result"]> {
    const name = getLinkedComputer(computerId)?.name ?? "The computer";
    const connection = this._connections.get(computerId);
    if (!connection) {
      return Promise.reject(notReached(
        `'${name}' is not connected: it is off or asleep, has no network, or the StarlingAI app on it is closed. Nothing was done there.`,
      ));
    }
    const { signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = options;
    if (signal?.aborted) return Promise.reject(reached("The run was stopped. Nothing was done on the computer."));

    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        connection.pending.delete(id);
      };
      const giveUp = (error: Error): void => {
        if (!connection.pending.has(id)) return;
        settle();
        this._send(connection, { type: "cancel", id });
        reject(error);
      };
      const onAbort = (): void => giveUp(reached(`Stopped, on '${name}' too. What it had done until then stays done.`));
      const timer = setTimeout(() => giveUp(notReached(
        `'${name}' did not answer within ${Math.round(timeoutMs / 1000)} seconds. Whether the step was carried out there is not known.`,
      )), timeoutMs);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      connection.pending.set(id, {
        method,
        resolve: (result) => { settle(); resolve(result as AppRequests[M]["result"]); },
        reject: (error) => { settle(); reject(error); },
      });
      this._send(connection, { type: "request", id, method, params });
    });
  }

  /** End the computer's connection because it is no longer linked. */
  unlink(computerId: string): void {
    this._connections.get(computerId)?.socket.close(CLOSE_UNLINKED, "This computer is no longer linked");
  }

  /** The gateway shuts down: the apps come back when it is up again. */
  shutdown(): void {
    for (const connection of [...this._connections.values()]) connection.socket.close(1012, "The gateway restarts");
  }

  private _send(connection: Connection, message: GatewayMessage): void {
    try {
      connection.socket.send(JSON.stringify(message));
    } catch (err) {
      log.debug({ err, computerId: connection.computerId }, "Could not send to a linked computer");
    }
  }

  private _receive(connection: Connection, raw: string): void {
    let message: AppMessage;
    try {
      message = JSON.parse(raw) as AppMessage;
    } catch {
      return;
    }
    if (message?.type === "hello") this._hello(connection, parseHello(message));
    else if (!connection.hello || this._connections.get(connection.computerId) !== connection) return;
    else if (message?.type === "response") this._answer(connection, message);
    else if (message?.type === "stopped") {
      connection.hello.stopped = true;
      this._noteStop(connection.computerId, { stopped: true });
    } else if (message?.type === "updated") this.emit("updated", connection.computerId);
  }

  private _hello(connection: Connection, hello: AppHello): void {
    if (hello.protocol !== LINK_PROTOCOL_VERSION) {
      connection.socket.close(CLOSE_UPDATE_APP, "The app and the gateway do not speak the same version");
      return;
    }
    // Removed since its key was checked.
    if (!getLinkedComputer(connection.computerId)) {
      connection.socket.close(CLOSE_UNLINKED, "This computer is no longer linked");
      return;
    }
    const first = connection.hello === null;
    connection.hello = hello;
    if (!first) {
      if (this._connections.get(connection.computerId) === connection) this._noteStop(connection.computerId, hello);
      return;
    }
    const before = this._connections.get(connection.computerId);
    this._connections.set(connection.computerId, connection);
    if (before) {
      this._failPending(before);
      before.socket.close(CLOSE_REPLACED, "Connected again");
    }
    this._keep(() => markComputerSeen(connection.computerId));
    log.info({ computerId: connection.computerId, appVersion: hello.appVersion }, "Linked computer connected");
    this.emit("online", connection.computerId);
    this._noteStop(connection.computerId, hello);
  }

  /** Tell once that Stop was pressed, however it was heard: at once, or when the app is back that was offline
   *  then, also when the person has allowed it again since. What was heard last is kept with the computer, so
   *  it holds when it was this gateway that was away. */
  private _noteStop(computerId: string, { stopped, stoppedAt }: StopState): void {
    const before = getLinkedComputer(computerId)?.lastStop;
    // The message of the key press comes without a time: the time that is said next is that of the same stop.
    // Another time is a new stop, an earlier one too: a computer's clock can be set back.
    const timeIsNew = before !== undefined && !(before.stopped && before.stoppedAt === undefined) && stoppedAt !== undefined && stoppedAt !== before.stoppedAt;
    if ((stopped && !before?.stopped) || timeIsNew) this.emit("stopped", computerId);
    this._keep(() => rememberStop(computerId, { stopped, ...(stoppedAt !== undefined ? { stoppedAt } : {}) }));
  }

  /** Write down something about a computer. What cannot be written keeps nobody from using it. */
  private _keep(write: () => void): void {
    try {
      write();
    } catch (err) {
      log.warn({ err }, "Could not write the list of linked computers");
    }
  }

  private _answer(connection: Connection, message: AppResponse): void {
    const pending = connection.pending.get(String(message.id));
    if (!pending) return; // given up meanwhile
    if (message.ok === true) pending.resolve(message.result ?? {});
    else pending.reject(reached(String(message.error || "The app on the computer refused the step.").slice(0, 2_000)));
  }

  private _failPending(connection: Connection): void {
    const name = getLinkedComputer(connection.computerId)?.name ?? "the computer";
    for (const pending of [...connection.pending.values()]) {
      pending.reject(notReached(`The connection to '${name}' ended. Whether the last step was carried out there is not known.`));
    }
  }

  private _closed(connection: Connection): void {
    for (const timer of connection.timers) clearTimeout(timer);
    this._failPending(connection);
    if (this._connections.get(connection.computerId) !== connection) return;
    this._connections.delete(connection.computerId);
    this._keep(() => markComputerSeen(connection.computerId));
    log.info({ computerId: connection.computerId }, "Linked computer disconnected");
    this.emit("offline", connection.computerId);
  }

  resetForTests(): void {
    for (const connection of [...this._connections.values()]) connection.socket.close();
    this._connections.clear();
    this.removeAllListeners();
  }
}

export const linkedComputerHub = new LinkedComputerHub();
