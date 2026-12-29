/**
 * What the gateway and the StarlingAI desktop app say to each other over /ws/computer: JSON, one
 * message per frame. The app opens the connection, so the computer needs no open port and no gateway.
 *
 * The app's copy of these shapes is packages/desktop/src/link.mjs. A change that an older app cannot
 * read raises LINK_PROTOCOL_VERSION: such an app is told to update instead of misreading a request.
 */
import type { ComputerAction, WindowInfo } from "../computer-adapters/base.js";
import type { ComputerNodeActionResponse, ComputerNodeSnapshotResponse } from "../computer-node/protocol.js";
import type { DisplayTopology } from "../computer-session.js";

export const LINK_PROTOCOL_VERSION = 1;

/** What the person at the computer has switched on in the app. Only the app changes it. */
export interface ComputerAbilities {
  /** Show the screen and list the windows. */
  screen: boolean;
  /** Mouse, keyboard and clipboard. */
  input: boolean;
  /** Run commands as the person signed in there. */
  commands: boolean;
}

export const NO_ABILITIES: Readonly<ComputerAbilities> = Object.freeze({ screen: false, input: false, commands: false });

/** The app introduces itself: first message on every connection, and again when a switch changes. */
export interface AppHello {
  type: "hello";
  protocol: number;
  appVersion: string;
  abilities: ComputerAbilities;
  /** Stopped at the computer: the app refuses everything until the person there allows it again. */
  stopped: boolean;
  /** When Stop was last pressed there, by the computer's clock: it can be over again before the gateway hears of it. */
  stoppedAt?: number;
}

/** The person at the computer pressed Stop. */
export interface AppStopped {
  type: "stopped";
}

export interface AppResponse {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  /** The app's own words for why not: a switch that is off, a window it does not type into. */
  error?: string;
}

export type AppMessage = AppHello | AppStopped | AppResponse;

export interface CommandResult {
  /** Missing when the command did not end by itself. */
  exitCode?: number;
  stdout: string;
  stderr: string;
  /** The output was longer; its beginning and end are kept. */
  truncated: boolean;
  timedOut: boolean;
}

/** What the gateway asks, and what the app answers with. */
export interface AppRequests {
  "session.start": { params: { sessionId: string }; result: { topology: DisplayTopology } };
  "session.stop": { params: { sessionId: string }; result: Record<string, never> };
  "computer.snapshot": { params: { sessionId: string }; result: ComputerNodeSnapshotResponse };
  "computer.action": { params: { sessionId: string; action: ComputerAction }; result: ComputerNodeActionResponse };
  "computer.windows": { params: { sessionId: string }; result: { windows: WindowInfo[] } };
  "command.run": { params: { command: string; cwd?: string; timeoutMs: number }; result: CommandResult };
}

export type AppMethod = keyof AppRequests;

export type GatewayMessage =
  | { type: "request"; id: string; method: AppMethod; params: AppRequests[AppMethod]["params"] }
  /** The run that asked was stopped, or its time is up: what still runs for the request ends. */
  | { type: "cancel"; id: string };
