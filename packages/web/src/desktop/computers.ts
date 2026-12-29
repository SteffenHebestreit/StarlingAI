/** The computers linked with the desktop app, as GET /api/computers lists them. */
export interface LinkedComputerEntry {
  id: string;
  name: string;
  platform: "windows" | "linux" | "mac";
  createdAt: string;
  lastSeenAt?: string;
  online: boolean;
  /** The app's switches; missing while it is not connected. */
  abilities?: { screen: boolean; input: boolean; commands: boolean };
  /** Its stop key was pressed, and nobody there has allowed the assistant again. */
  stopped?: boolean;
  appVersion?: string;
  inUse: boolean;
  mine: boolean;
  owner?: string;
}

export const PLATFORM_NAMES: Readonly<Record<LinkedComputerEntry["platform"], string>> = { windows: "Windows", linux: "Linux", mac: "macOS" };

export type ComputerState = "offline" | "stopped" | "in-use" | "ready";

export function computerState(computer: LinkedComputerEntry): ComputerState {
  if (!computer.online) return "offline";
  if (computer.stopped) return "stopped";
  return computer.inUse ? "in-use" : "ready";
}

export const STATE_NAMES: Readonly<Record<ComputerState, string>> = {
  offline: "Not connected",
  stopped: "Stopped there",
  "in-use": "In use",
  ready: "Connected",
};

/** What the person at the computer has allowed, in the app's order. */
export function abilitiesOf(computer: LinkedComputerEntry): Array<{ name: string; on: boolean }> {
  const { abilities } = computer;
  if (!abilities) return [];
  return [
    { name: "Screen", on: abilities.screen },
    // The app needs the screen for it: it clicks where it sees something.
    { name: "Mouse and keyboard", on: abilities.input && abilities.screen },
    { name: "Commands", on: abilities.commands },
  ];
}

/** The computer that was linked since `known` was read: the code that is being shown was used. */
export function newlyLinked(known: ReadonlySet<string>, computers: readonly LinkedComputerEntry[]): LinkedComputerEntry | undefined {
  return computers.find((computer) => computer.mine && !known.has(computer.id));
}
