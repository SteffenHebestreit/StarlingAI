/**
 * Computer adapter for a computer linked with the StarlingAI desktop app: the app does what the
 * gateway asks, over the connection the app opened (agent/linked-computers/hub.ts).
 */
import type { ActionResult, ComputerAction, ComputerAdapter, WindowInfo } from "./base.js";
import type { ComputerSession, ComputerSessionSnapshot, DisplayTopology } from "../computer-session.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, linkedComputerHub } from "../linked-computers/hub.js";
import type { AppMethod, AppRequests } from "../linked-computers/protocol.js";

/** On Linux a text is typed in pieces of a quarter of a second, with a look at the window before each. */
const TYPING_MS_PER_CHARACTER = 40;

/** What stands before a linked computer's id in ComputerSession.nodeId. A configured node's name has no colon. */
const LINKED_NODE_PREFIX = "linked:";

export const linkedNodeId = (computerId: string): string => `${LINKED_NODE_PREFIX}${computerId}`;

/** The linked computer a session runs on, or undefined for a configured machine. */
export function linkedComputerIdOf(nodeId: string | undefined): string | undefined {
  return nodeId?.startsWith(LINKED_NODE_PREFIX) ? nodeId.slice(LINKED_NODE_PREFIX.length) : undefined;
}

export class LinkedComputerAdapter implements ComputerAdapter {
  readonly name = "linked_computer";

  private session: ComputerSession | null = null;
  /** The connection the app knows the session on. */
  private connectionId: string | undefined;
  private topology: DisplayTopology = { monitors: [], primary: 0 };

  constructor(private readonly computerId: string) {}

  async initialize(session: ComputerSession): Promise<void> {
    this.session = session;
    await this.start();
  }

  async captureSnapshot(): Promise<ComputerSessionSnapshot> {
    const snapshot = await this.ask("computer.snapshot", { sessionId: this.sessionId });
    const shown = this.topology.monitors[0];
    // The app shows one display. Another resolution, or another display chosen in the app: the
    // coordinates of the next click are checked against what the picture shows now.
    if (this.session && (shown?.width !== snapshot.width || shown?.height !== snapshot.height)) {
      this.topology = { monitors: [{ id: 0, x: 0, y: 0, width: snapshot.width, height: snapshot.height, dpiScale: 1 }], primary: 0 };
      this.session.displayTopology = this.topology;
    }
    return snapshot;
  }

  async executeAction(action: ComputerAction, signal?: AbortSignal): Promise<ActionResult> {
    const typing = action.type === "type" ? action.text.length * TYPING_MS_PER_CHARACTER : 0;
    return this.ask("computer.action", { sessionId: this.sessionId, action }, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS + typing, ...(signal ? { signal } : {}) });
  }

  async getDisplayTopology(): Promise<DisplayTopology> {
    return this.topology;
  }

  async listWindows(): Promise<WindowInfo[]> {
    return (await this.ask("computer.windows", { sessionId: this.sessionId })).windows;
  }

  async isHealthy(): Promise<boolean> {
    return linkedComputerHub.status(this.computerId).online;
  }

  async cleanup(): Promise<void> {
    // The app ends a session by itself with the connection it was opened on.
    if (this.connectionId === undefined || this.connectionId !== linkedComputerHub.connectionId(this.computerId)) return;
    this.connectionId = undefined;
    await linkedComputerHub.request(this.computerId, "session.stop", { sessionId: this.sessionId });
  }

  private get sessionId(): string {
    return this.session?.id ?? "";
  }

  private async start(): Promise<void> {
    const { topology } = await linkedComputerHub.request(this.computerId, "session.start", { sessionId: this.sessionId });
    this.topology = topology;
    this.connectionId = linkedComputerHub.connectionId(this.computerId);
    // Stopped meanwhile: what has just been opened there would stay open.
    if (this.session?.state === "stopped") {
      await this.cleanup();
      throw new Error("The session was stopped while it was being opened.");
    }
  }

  private async ask<M extends AppMethod>(method: M, params: AppRequests[M]["params"], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AppRequests[M]["result"]> {
    // The app was away for a moment and is back: it forgot the session with its old connection.
    if (this.connectionId !== linkedComputerHub.connectionId(this.computerId)) await this.start();
    return linkedComputerHub.request(this.computerId, method, params, options);
  }
}
