/** A linked computer's app for tests: the hub's side of a socket, and scripted answers on the other. */
import { EventEmitter } from "node:events";
import { linkedComputerHub, type AppSocket } from "../../agent/linked-computers/hub.js";
import type { AppMethod, ComputerAbilities, GatewayMessage } from "../../agent/linked-computers/protocol.js";

export const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9WZ4QAAAAASUVORK5CYII=";

export type Answer = Record<string, unknown> | { error: string } | "silence";

export class TestApp extends EventEmitter implements AppSocket {
  readonly asked: Array<{ method: AppMethod; params: Record<string, unknown> }> = [];
  /** The ids of what was asked, for an answer given later. */
  readonly ids: string[] = [];
  readonly cancelled: string[] = [];
  closedWith: number | undefined;
  /** Bytes that have come in from it. */
  received = 0;
  answers: Partial<Record<AppMethod, (params: Record<string, unknown>) => Answer>> = {};

  constructor(computerId: string, abilities: Partial<ComputerAbilities> = {}, hello: Record<string, unknown> = {}) {
    super();
    linkedComputerHub.accept(computerId, this, () => this.received);
    this.say({ type: "hello", protocol: 1, appVersion: "1.2.3", abilities: { screen: true, input: true, commands: true, ...abilities }, stopped: false, ...hello });
  }

  say(message: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }

  send(data: string): void {
    const message = JSON.parse(data) as GatewayMessage;
    if (message.type === "cancel") {
      this.cancelled.push(message.id);
      return;
    }
    const params = message.params as Record<string, unknown>;
    this.asked.push({ method: message.method, params });
    this.ids.push(message.id);
    const answer = this.answers[message.method]?.(params) ?? usual(message.method);
    if (answer === "silence") return;
    queueMicrotask(() => this.say("error" in answer
      ? { type: "response", id: message.id, ok: false, error: answer["error"] }
      : { type: "response", id: message.id, ok: true, result: answer }));
  }

  close(code?: number): void {
    if (this.closedWith !== undefined) return;
    this.closedWith = code ?? 1005;
    this.emit("close");
  }

  terminate(): void {
    this.close(1006);
  }

  ping(): void {
    this.emit("ping");
  }

  methods(): AppMethod[] {
    return this.asked.map((each) => each.method);
  }
}

function usual(method: AppMethod): Answer {
  switch (method) {
    case "session.start": return { topology: { monitors: [{ id: 0, x: 0, y: 0, width: 1600, height: 900, dpiScale: 1 }], primary: 0 } };
    case "computer.snapshot": return { screenshotHash: "h", timestamp: 1, frameId: "f", dataUrl: PNG_DATA_URL, width: 1600, height: 900 };
    case "computer.action": return { success: true, output: "Done.", durationMs: 1 };
    case "computer.windows": return { windows: [{ title: "Notes", processName: "notes", bounds: { x: 0, y: 0, width: 800, height: 600 }, isFocused: true }] };
    case "command.run": return { exitCode: 0, stdout: "42 GB free\n", stderr: "", truncated: false, timedOut: false };
    default: return {};
  }
}
