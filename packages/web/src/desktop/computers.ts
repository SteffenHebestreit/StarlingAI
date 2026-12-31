/** The computers linked with the desktop app, as GET /api/computers lists them. */
export interface LinkedComputerEntry {
  id: string;
  name: string;
  platform: "windows" | "linux" | "mac";
  createdAt: string;
  lastSeenAt?: string;
  online: boolean;
  /** The app's switches; missing while it is not connected. `updates` is missing where the app is too old to know of them. */
  abilities?: { screen: boolean; input: boolean; commands: boolean; updates?: "unsupported" | "off" | "look" | "ask" | "unasked" };
  /** Its stop key was pressed, and nobody there has allowed the assistant again. */
  stopped?: boolean;
  appVersion?: string;
  /** Which system it runs, such as "Ubuntu 24.04.3 LTS"; missing while it is not connected, and where the app is too old to say it. */
  system?: string;
  inUse: boolean;
  mine: boolean;
  owner?: string;
}

const PLATFORM_NAMES: Readonly<Record<LinkedComputerEntry["platform"], string>> = { windows: "Windows", linux: "Linux", mac: "macOS" };

export const systemOf = (computer: LinkedComputerEntry): string => computer.system ?? PLATFORM_NAMES[computer.platform];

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
    ...(abilities.updates === undefined || abilities.updates === "unsupported" ? []
      : [{ name: abilities.updates === "look" ? "Look for updates" : "Updates", on: abilities.updates !== "off" }]),
  ];
}

/** The computer that was linked since `known` was read: the code that is being shown was used. */
export function newlyLinked(known: ReadonlySet<string>, computers: readonly LinkedComputerEntry[]): LinkedComputerEntry | undefined {
  return computers.find((computer) => computer.mine && !known.has(computer.id));
}
