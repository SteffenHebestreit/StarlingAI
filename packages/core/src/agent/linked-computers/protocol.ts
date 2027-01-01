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

/**
 * What may be done about updates there. `unsupported`: the app does not know this system's.
 * `look`: this copy of the app cannot install them. `ask`: the person confirms it at the computer, with the password on
 * Ubuntu. `unasked`: they allowed it without, and without a card in the chat.
 */
export const UPDATE_MODES = ["unsupported", "off", "look", "ask", "unasked"] as const;
export type UpdateMode = (typeof UPDATE_MODES)[number];

/** What the person at the computer has switched on in the app. Only the app changes it. */
export interface ComputerAbilities {
  /** Show the screen and list the windows. */
  screen: boolean;
  /** Mouse, keyboard and clipboard. */
  input: boolean;
  /** Run commands as the person signed in there. */
  commands: boolean;
  /** Missing: the app is too old to know of updates. */
  updates?: UpdateMode;
}

export const NO_ABILITIES: Readonly<ComputerAbilities> = Object.freeze({ screen: false, input: false, commands: false });

/** The app introduces itself: first message on every connection, and again when a switch changes. */
export interface AppHello {
  type: "hello";
  protocol: number;
  appVersion: string;
  /** What the system there calls itself: "Ubuntu 24.04.3 LTS". An older app does not say. */
  system?: string;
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

/** Updates that were being installed there are through. How it went is asked for (updates.state), also after a break. */
export interface AppUpdated {
  type: "updated";
}

export interface AppResponse {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  /** The app's own words for why not: a switch that is off, a window it does not type into. */
  error?: string;
}

export type AppMessage = AppHello | AppStopped | AppUpdated | AppResponse;

export interface CommandResult {
  /** Missing when the command did not end by itself. */
  exitCode?: number;
  stdout: string;
  stderr: string;
  /** The output was longer; its beginning and end are kept. */
  truncated: boolean;
  timedOut: boolean;
}

/** A package of the system, or on Windows a program. */
export interface SystemPackage {
  name: string;
  /** Windows: by this it is chosen (updates.install), for two programs can have the same name. */
  id?: string;
  /** Missing: it comes new with the others. */
  from?: string;
  to: string;
  /** Missing: the system there does not say. */
  security?: boolean;
  /** Windows: it is there for everybody who uses the computer, so Windows asks the person before it is renewed. */
  forAll?: boolean;
}

/** Whether the system waits for a restart, and the packages that ask for it. */
export interface SystemRestart {
  needed: boolean;
  for: string[];
}

/** What there is to install there now. */
export interface SystemUpdates {
  /** Names exactly this list: another one is not installed under it. */
  plan: string;
  packages: SystemPackage[];
  /** What the system holds back itself. */
  keptBack: string[];
  /** An installation was cut off before. The next one finishes it first, also when there is nothing else to install. */
  unfinished: boolean;
  /** Missing: the system there does not say. */
  downloadBytes?: number;
  tooSmall: { path: string; neededBytes: number; freeBytes: number } | null;
  restart: SystemRestart;
  /** The program that makes a snapshot before every installation there. */
  snapshot: string | null;
  listsAt?: string;
  /** Some of the lists could not be fetched anew. */
  problem?: string;
  /** What Windows has for itself. It installs that in its own settings only, which can be opened there (updates.open). */
  ofWindows?: Array<{ title: string; optional: boolean }>;
}

/** The installation that goes on there, or the one before. */
export interface UpdateRun {
  /** `interrupted`: it was cut off, by a power failure for example. */
  state: "running" | "done" | "failed" | "interrupted";
  plan: string;
  startedAt: string;
  endedAt?: string;
  total: number;
  percent?: number;
  packages?: SystemPackage[];
  /** Which of them are not what they should be now. */
  failed?: string[];
  /** Which of those can have failed because they were open there. On Windows an installer often ends then without a word of it. */
  perhapsOpen?: string[];
  /** Why nothing was installed. `changed`: there was something else to install by the time it began. */
  error?: string;
  /** What the system there said about it. */
  detail?: string;
  restart?: SystemRestart;
}

/** What the gateway asks, and what the app answers with. */
export interface AppRequests {
  "session.start": { params: { sessionId: string }; result: { topology: DisplayTopology } };
  "session.stop": { params: { sessionId: string }; result: Record<string, never> };
  "computer.snapshot": { params: { sessionId: string }; result: ComputerNodeSnapshotResponse };
  "computer.action": { params: { sessionId: string; action: ComputerAction }; result: ComputerNodeActionResponse };
  "computer.windows": { params: { sessionId: string }; result: { windows: WindowInfo[] } };
  "command.run": { params: { command: string; cwd?: string; timeoutMs: number }; result: CommandResult };
  /** Without `found` while updates are being installed there. */
  "updates.check": { params: Record<string, never>; result: { found?: SystemUpdates; last?: UpdateRun } };
  /** Answered once it has begun. Until then the person there confirms it. `password`: why they did not.
   *  `only`: the ids of what is to be installed of the list, on Windows. `startedAt`: that of its UpdateRun. */
  "updates.install": {
    params: { plan: string; only?: string[] };
    result: { started: true; total: number; startedAt: string } | { started: false; changed: true } | { started: false; password: "closed" | "refused" | "late" };
  };
  "updates.state": { params: Record<string, never>; result: { last?: UpdateRun } };
  /** Open the page there on which Windows installs its own updates. */
  "updates.open": { params: Record<string, never>; result: Record<string, never> };
  "computer.restart": { params: Record<string, never>; result: { inSeconds: number } };
}

export type AppMethod = keyof AppRequests;

export type GatewayMessage =
  | { type: "request"; id: string; method: AppMethod; params: AppRequests[AppMethod]["params"] }
  /** The run that asked was stopped, or its time is up: what still runs for the request ends. */
  | { type: "cancel"; id: string };
