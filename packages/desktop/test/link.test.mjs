// @ts-check
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WebSocketServer } from "ws";
import { Link } from "../src/link.mjs";

/** @param {() => boolean} condition @param {string} what */
async function until(condition, what) {
  const end = Date.now() + 4_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("the connection to the gateway", () => {
  /** @type {import("node:http").Server} */ let http;
  /** @type {WebSocketServer} */ let sockets;
  /** @type {import("ws").WebSocket[]} */ let connections;
  /** @type {any[]} */ let heard;
  /** @type {(string | undefined)[]} */ let keys;
  /** @type {number | undefined} */ let refuseWith;
  /** @type {Link} */ let link;
  /** @type {string[]} */ let states;
  /** @type {(method: string, params: any, signal: AbortSignal) => Promise<unknown>} */ let handle;
  let lost = 0;
  let stopped = false;

  beforeEach(async () => {
    connections = []; heard = []; keys = []; states = []; refuseWith = undefined; lost = 0; stopped = false;
    handle = async (method, params) => ({ method, params });
    sockets = new WebSocketServer({ noServer: true });
    http = createServer();
    http.on("upgrade", (request, socket, head) => {
      keys.push(`${request.url} ${request.headers.authorization}`);
      if (refuseWith) return void socket.end(`HTTP/1.1 ${refuseWith} No\r\n\r\n`);
      sockets.handleUpgrade(request, socket, head, (ws) => {
        connections.push(ws);
        ws.on("message", (data) => heard.push(JSON.parse(String(data))));
      });
    });
    await new Promise((resolve) => http.listen(0, "127.0.0.1", () => resolve(undefined)));
    const { port } = /** @type {import("node:net").AddressInfo} */ (http.address());
    link = new Link({
      address: `http://127.0.0.1:${port}`, key: "the-key", wait: () => 30,
      introduce: () => ({ appVersion: "1.0.0", abilities: { screen: true, input: false, commands: false }, stopped }),
      handle: (method, params, signal) => handle(method, params, signal),
    });
    link.on("state", (state) => states.push(state));
    link.on("lost", () => { lost += 1; });
  });

  afterEach(() => {
    link.stop();
    for (const ws of connections) ws.terminate();
    http.close();
  });

  const online = async () => { link.start(); await until(() => heard.length > 0, "the introduction"); };
  /** @param {any} message */
  const say = (message) => connections.at(-1)?.send(JSON.stringify(message));
  const answer = async () => { await until(() => heard.at(-1)?.type === "response", "an answer"); return heard.at(-1); };

  it("shows its key, introduces itself, answers, and says why not", async () => {
    await online();
    assert.deepEqual(keys, ["/ws/computer Bearer the-key"]);
    assert.deepEqual(heard, [{ type: "hello", protocol: 1, appVersion: "1.0.0", abilities: { screen: true, input: false, commands: false }, stopped: false }]);
    say({ type: "request", id: "1", method: "computer.windows", params: { sessionId: "s" } });
    assert.deepEqual(await answer(), { type: "response", id: "1", ok: true, result: { method: "computer.windows", params: { sessionId: "s" } } });
    heard.length = 0;
    handle = async () => { throw new Error("The screen is switched off"); };
    say({ type: "request", id: "2", method: "session.start" });
    assert.deepEqual(await answer(), { type: "response", id: "2", ok: false, error: "The screen is switched off" });
    link.sayStopped();
    stopped = true;
    link.sayHello();
    await until(() => heard.length === 3, "both");
    assert.deepEqual([heard[1], heard[2].stopped], [{ type: "stopped" }, true]);
  });

  it("survives what is no message", async () => {
    await online();
    connections[0].send("{ cut");
    connections[0].send("null");
    connections[0].send(Buffer.from([1, 2, 3]));
    say({ type: "request", method: "computer.windows" });
    say({ type: "something" });
    say({ type: "request", id: "1", method: "x" });
    assert.equal((await answer()).id, "1");
    assert.equal(heard.length, 2);
  });

  it("ends a request the gateway gave up", async () => {
    await online();
    /** @type {AbortSignal | undefined} */ let signal;
    handle = (_method, _params, given) => new Promise((_, reject) => { signal = given; given.addEventListener("abort", () => reject(new Error("Stopped."))); });
    say({ type: "request", id: "1", method: "command.run" });
    await until(() => signal !== undefined, "the request");
    say({ type: "cancel", id: "1" });
    await until(() => signal?.aborted === true, "its end");
  });

  it("comes back after a break, with what ran for the old connection ended", async () => {
    await online();
    /** @type {AbortSignal | undefined} */ let signal;
    handle = (_method, _params, given) => new Promise((_, reject) => { signal = given; given.addEventListener("abort", () => reject(new Error("Stopped."))); });
    say({ type: "request", id: "1", method: "command.run" });
    await until(() => signal !== undefined, "the request");
    heard.length = 0;
    connections[0].terminate();
    await until(() => connections.length === 2 && heard.length > 0, "the second connection");
    assert.equal(signal?.aborted, true);
    assert.equal(lost, 1);
    // The answer belongs to the connection that is gone.
    assert.deepEqual(heard.map((message) => message.type), ["hello"]);
    assert.deepEqual(states, ["connecting", "online", "waiting", "connecting", "online"]);
  });

  it("waits for a gateway that is not there yet, and gives up for a key that is not known", async () => {
    refuseWith = 503;
    link.start();
    await until(() => keys.length >= 3, "more than one attempt");
    refuseWith = 401;
    await until(() => link.state === "unlinked", "the end");
    const attempts = keys.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(keys.length, attempts);
    assert.equal(lost, 0);
  });

  it("stays away after it was removed, or is too old", async () => {
    for (const [code, state] of /** @type {const} */ ([[4401, "unlinked"], [4426, "outdated"]])) {
      heard.length = 0;
      const before = connections.length;
      link.stop();
      await online();
      connections.at(-1)?.close(code);
      await until(() => link.state === state, state);
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(connections.length, before + 1, state);
      link.state = "off";
    }
  });

  it("is off after stop, also while it waits or connects", async () => {
    refuseWith = 503;
    link.start();
    await until(() => link.state === "waiting", "waiting");
    link.stop();
    const attempts = keys.length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(keys.length, attempts);
    refuseWith = undefined;
    link.start();
    link.stop();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(link.state, "off");
    assert.equal(heard.length, 0);
  });
});
