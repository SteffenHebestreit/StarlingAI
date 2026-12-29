import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { RemoteBridgeComputerAdapter, createRemoteBridgeTarget } from "../agent/computer-adapters/remote-bridge.js";
import { RdpComputerAdapter } from "../agent/computer-adapters/remote-rdp.js";
import { VncComputerAdapter } from "../agent/computer-adapters/remote-vnc.js";
import { VncClient } from "../agent/computer-adapters/vnc-protocol.js";
import { createRemoteComputerServer } from "../agent/computer-remote/server.js";
import { machineNotReached } from "../agent/infra-failure.js";

/**
 * A computer that is switched off while a session on it is open. A closed VNC connection stayed
 * "connected", so every later call failed with "VNC socket closed", also after the computer was back,
 * and nothing said that it was gone. These run through the remote access service, as in the stack,
 * against a VNC server of a few lines.
 */

const freePort = () => new Promise<number>((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resolve(port));
  });
});
const listen = (server: Server, port: number) => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));

/** A desktop of 2x2 pixels without a password. `silent` keeps the connection and answers no request. */
class Desktop {
  silent = false;
  refuses = false;
  /** Closes the connection at the next request, once. */
  hangsUp = false;
  private readonly sockets = new Set<Socket>();
  private server?: Server;
  constructor(readonly port: number) {}

  async on(): Promise<void> {
    this.server = createServer((socket) => this.serve(socket));
    await listen(this.server, this.port);
  }

  async off(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise((resolve) => server.close(resolve));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => {});
    socket.write("RFB 003.008\n");
    let step = 0;
    socket.on("data", (data) => {
      step += 1;
      if (step === 1) {
        const reason = Buffer.from("Too many security failures");
        socket.write(this.refuses ? Buffer.concat([Buffer.from([0, 0, 0, 0, reason.length]), reason]) : Buffer.from([1, 1]));
      } else if (step === 2) socket.write(Buffer.alloc(4));
      else if (step === 3) socket.write(Buffer.concat([Buffer.from([0, 2, 0, 2]), Buffer.alloc(16), Buffer.from([0, 0, 0, 1]), Buffer.from("d")]));
      else if (this.hangsUp) {
        this.hangsUp = false;
        socket.destroy();
      } else if (!this.silent && data.length >= 10 && data[data.length - 10] === 3) {
        socket.write(Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 2, 0, 2, 0, 0, 0, 0]), Buffer.alloc(16)]));
      }
    });
  }
}

describe("a computer that goes off during a session", () => {
  let service: ReturnType<typeof createRemoteComputerServer>;
  let servicePort = 0;
  let desktop: Desktop;

  beforeAll(async () => {
    servicePort = await freePort();
    service = createRemoteComputerServer({ host: "127.0.0.1", port: servicePort });
    await service.start();
  });
  afterAll(() => service.stop());
  beforeEach(async () => {
    desktop = new Desktop(await freePort());
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await desktop.off();
  });

  const bridge = (adapter: "remote_vnc" | "remote_rdp" = "remote_vnc") => new RemoteBridgeComputerAdapter(
    { baseUrl: `http://127.0.0.1:${servicePort}`, timeoutMs: 20_000, label: "Remote access" } as never,
    createRemoteBridgeTarget(adapter, { host: "127.0.0.1", port: desktop.port, reconnectAttempts: 0, reconnectDelayMs: 100 } as never),
  );
  const session = () => ({ id: `s-${Math.random().toString(36).slice(2)}` }) as never;
  /** Whether the call failed because the computer was not reached; the error itself when it did not fail. */
  const notReached = (call: Promise<unknown>) => call.then((answer) => ({ answer }), (error: unknown) => machineNotReached(error));

  it("is said to be out of reach by the next call, and is used again once it is back", async () => {
    await desktop.on();
    const computer = bridge();
    await computer.initialize(session());
    expect(await computer.captureSnapshot()).toMatchObject({ width: 2, height: 2 });

    await desktop.off();
    expect(await notReached(computer.captureSnapshot())).toBe(true);
    expect(await notReached(computer.executeAction({ type: "click", x: 0, y: 0 } as never))).toBe(true);

    await desktop.on();
    expect(await computer.captureSnapshot()).toMatchObject({ width: 2, height: 2 });
    await computer.cleanup();
  });

  it("is looked at again when it closes the connection during a picture and is still there", async () => {
    await desktop.on();
    const computer = bridge();
    await computer.initialize(session());
    desktop.hangsUp = true;
    expect(await computer.captureSnapshot()).toMatchObject({ width: 2, height: 2 });
    expect(desktop.hangsUp).toBe(false);
    await computer.cleanup();
  });

  it("answers and refuses: that is not out of reach", async () => {
    desktop.refuses = true;
    await desktop.on();
    // One attempt: the pause before the second is not what this is about.
    vi.spyOn(VncComputerAdapter.prototype as unknown as { connectWithRetry(): Promise<void> }, "connectWithRetry").mockImplementation(async function (this: unknown) {
      await (this as { client: VncClient }).client.connect({ host: "127.0.0.1", port: desktop.port });
    });
    const failure = await bridge().initialize(session()).catch((error: unknown) => error);
    expect(String(failure)).toContain("Too many security failures");
    expect(machineNotReached(failure)).toBe(false);
  });

  it("took the action and could not do it: that is not out of reach, whatever the words", async () => {
    await desktop.on();
    const computer = bridge();
    await computer.initialize(session());
    vi.spyOn(VncComputerAdapter.prototype, "executeAction").mockResolvedValue({ success: false, error: "Waiting for the window timed out", durationMs: 1 });
    expect(await notReached(computer.executeAction({ type: "click", x: 0, y: 0 } as never))).toBe(false);
    await computer.cleanup();
  });

  it("is noticed when it closes nothing and only falls silent, and not for being idle", async () => {
    await desktop.on();
    const client = new VncClient();
    await client.connect({ host: "127.0.0.1", port: desktop.port, silenceLimitMs: 60 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.isConnected).toBe(true);
    expect(await client.captureFramebuffer()).toMatchObject({ width: 2 });

    desktop.silent = true;
    expect(await notReached(client.captureFramebuffer())).toBe(true);
    await vi.waitFor(() => expect(client.isConnected).toBe(false));
  });

  it("is reported before the caller's 20 seconds are over, however often it may be tried", async () => {
    vi.useFakeTimers();
    const connect = vi.spyOn(VncClient.prototype, "connect").mockImplementation(({ connectTimeoutMs }) => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error("VNC connection timed out")), connectTimeoutMs);
    }));
    const adapter = new VncComputerAdapter({ host: "192.0.2.44", port: 5900, reconnectAttempts: 9, reconnectDelayMs: 100 } as never);
    const outcomes: boolean[] = [];
    for (const call of [() => adapter.initialize(session()), () => adapter.captureSnapshot()]) {
      void notReached(call()).then((result) => outcomes.push(result === true));
      await vi.advanceTimersByTimeAsync(19_000);
    }
    expect(outcomes).toEqual([true, true]);
    expect(connect.mock.calls.length).toBeGreaterThan(2);
  });

  it("RDP: says whether it still answers, and does not sign in again over somebody at the computer", async () => {
    const adapter = new RdpComputerAdapter({ host: "127.0.0.1", port: desktop.port } as never);
    // As after FreeRDP ended: a session, and no process.
    Object.assign(adapter, { session: session(), xfreerdpPid: null });
    expect(await notReached(adapter.captureSnapshot())).toBe(true);
    expect(await notReached(adapter.executeAction({ type: "click", x: 0, y: 0 } as never))).toBe(true);

    await desktop.on();
    const ended = await adapter.captureSnapshot().catch((error: unknown) => error);
    expect(String(ended)).toContain("has ended");
    expect(machineNotReached(ended)).toBe(false);
  });

  it("RDP: a refused login is said when FreeRDP ends, not after the whole wait", async () => {
    const adapter = new RdpComputerAdapter({ host: "127.0.0.1", port: desktop.port } as never);
    Object.assign(adapter, { xfreerdpPid: 1 });
    setTimeout(() => Object.assign(adapter, { xfreerdpPid: null }), 50);
    const failure = await (adapter as unknown as { waitForRdpWindow(ms: number): Promise<void> }).waitForRdpWindow(20_000).catch((error: unknown) => error);
    expect(String(failure)).toContain("refused the login");
    expect(machineNotReached(failure)).toBe(false);
  });
});
