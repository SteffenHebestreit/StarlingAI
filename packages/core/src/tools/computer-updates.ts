/**
 * Updates on a computer somebody linked with the StarlingAI desktop app: what there is to install, its installation, and
 * the restart some of it wants. On Ubuntu these are the packages of the system, and all of them are installed together.
 * On Windows they are the programs winget knows, each for itself; what Windows has for itself it installs in its own
 * settings only, so that page is opened there.
 *
 * What needs administrator rights there is done by programs of the app, which the person at the computer confirms: with
 * their password on Ubuntu, in the question of Windows (packages/desktop/helpers). What is decided here is that they see
 * the exact list first: the computer is asked for it before the card is shown, that list is bound to the call (`shown`),
 * and the computer installs no other one under its name.
 *
 * Only where the person allowed that in the app is it done without the password and without the card (`unasked`). Then
 * the consent check looks whether their own words ask for it, and nobody else may have written into the turn. A restart
 * is approved each time, for it ends whatever somebody works on there.
 */
import { errorText } from "../agent/infra-failure.js";
import { onlyOwnWords } from "../agent/linked-computers/control.js";
import { linkedComputerHub } from "../agent/linked-computers/hub.js";
import type { SystemPackage, SystemUpdates, UpdateRun } from "../agent/linked-computers/protocol.js";
import type { LinkedComputer } from "../agent/linked-computers/store.js";
import { awaitAnswered, counted } from "../agent/linked-computers/updates.js";
import { owningChatSessionId } from "../agent/session-ids.js";
import { whilePersonDecides } from "../agent/user-input-broker.js";
import { logAudit } from "../audit/logger.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { linkedComputerNamed, listedName, noSuchComputer, notThereNow, systemOf } from "./linked-computers.js";
import { registerTool, USER_DECLINED, type ToolContext, type ToolResult } from "./registry.js";

/** The app takes four minutes at most: it fetches the lists first. */
const LOOK_MS = 5 * 60_000;
/** The app waits ten minutes for the person to confirm it. */
const CONFIRMED_MS = 12 * 60_000;
/** So many packages are listed with their versions, of the others the names alone. */
const LISTED = 60;
/** What they confirm there is their second yes. Without it the call ends as after a no to the card, which agent/sub-agent.ts
 *  (isApprovalGateFailure) knows by its words: as a mere error it was called twice more, and then tried on the screen (2026-12-31). */
const NOT_CONFIRMED = {
  closed: "the person there closed the dialog that asks for the password",
  refused: "the system there did not take the password, or its desktop has no dialog that asks for one",
  late: "nobody typed the password there in time, or it was stopped there",
};
const NOT_CONFIRMED_ON_WINDOWS = {
  closed: "the question of Windows there was answered with no, or not in time",
  refused: "Windows there did not allow it",
  late: "nobody answered the question of Windows there in time, or it was stopped there",
};

const COMPUTER = { computer: { type: "string", description: "Name of the linked computer, from computer_list_nodes." } };
const PARAMETERS = { type: "object", properties: COMPUTER, required: ["computer"] };

const updateMode = (computer: LinkedComputer) => linkedComputerHub.status(computer.id).abilities?.updates;
const isWindows = ({ platform }: LinkedComputer): boolean => platform === "windows";

/** The computer a call names, or why nothing can be done about its updates. */
function askedFor(args: Record<string, unknown>, ctx: ToolContext, toInstall = false): { computer: LinkedComputer } | { refused: string } {
  const computer = linkedComputerNamed(args["computer"], ctx);
  if (!computer) return { refused: noSuchComputer(args["computer"], ctx) };
  const gone = notThereNow(computer);
  if (gone) return { refused: gone };
  const app = `The StarlingAI app on '${listedName(computer)}'`;
  // Otherwise it is tried by commands, each of which the user has to approve, and which come to the same end.
  const refused = (why: string) => ({ refused: `${why} Report that instead of trying it by commands: they have no administrator rights there.` });
  switch (updateMode(computer)) {
    case undefined: return refused(`${app} is too old for this. The user has to install the newer one there first.`);
    case "unsupported": return refused(`${app} cannot look for updates of that system yet, install them or restart it. The user does that there, with the system's own program.`);
    case "off": return refused(`Updates are switched off. ${app} has a switch for them, which only the person there can turn on.`);
    case "look": return toInstall ? refused(`${app} can only look for updates, because it was not installed from its .deb package. The user installs them there, with the system's own program.`) : { computer };
    default: return { computer };
  }
}

function failedOn(computer: LinkedComputer, error: unknown): ToolResult {
  const unreachable = (error as { unreachable?: boolean }).unreachable === true;
  return {
    success: false,
    output: "",
    error: errorText(error),
    metadata: { machine: listedName(computer), unreachable },
    ...(unreachable ? { dispatchUncertain: true } : {}),
  };
}

const doneOn = (computer: LinkedComputer, output: string): ToolResult =>
  ({ success: true, output, metadata: { machine: listedName(computer), unreachable: false } });

/** What there is to install there now, or the installation that goes on. */
const look = (computer: LinkedComputer, ctx: ToolContext) =>
  linkedComputerHub.request(computer.id, "updates.check", {}, { timeoutMs: LOOK_MS, ...(ctx.signal ? { signal: ctx.signal } : {}) });

const isEmpty = ({ packages, unfinished, ofWindows = [] }: SystemUpdates): boolean => packages.length === 0 && !unfinished && ofWindows.length === 0;
const forSecurity = (packages: readonly SystemPackage[]): number => packages.filter(({ security }) => security).length;
const size = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`);

/** What is for security stands first. */
function listed(packages: readonly SystemPackage[], german = false): string {
  const say = (en: string, de: string) => (german ? de : en);
  const ordered = [...packages].sort((a, b) => Number(b.security ?? false) - Number(a.security ?? false) || a.name.localeCompare(b.name));
  const others = ordered.slice(LISTED).map(({ name }) => name);
  return [
    ...ordered.slice(0, LISTED).map(({ name, from, to, security }) =>
      `${name} ${from ? `${from} → ${to}` : `${to} (${say("new", "neu")})`}${security ? ` (${say("security", "Sicherheit")})` : ""}`),
    ...(others.length > 0 ? [`${say(`and ${others.length} more`, `und ${others.length} weitere`)}: ${others.join(", ")}`] : []),
  ].join("\n");
}

// ── What the assistant reads ─────────────────────────────────────────────────

const tooLittleRoom = ({ path, neededBytes, freeBytes }: NonNullable<SystemUpdates["tooSmall"]>): string =>
  `There is too little room to install them: ${size(neededBytes)} are needed for ${path}, ${size(freeBytes)} are free.`;

const goesOn = (computer: LinkedComputer, { percent }: UpdateRun): string =>
  `Updates are being installed on '${listedName(computer)}' now${percent ? `, ${percent} % done` : ""}. When they are through, how it went is written by itself into the chat they were asked for in. Do not wait for it.`;

function theLastOne({ state, startedAt, packages, failed, detail }: UpdateRun): string {
  const ended = failed?.length ? `failed for ${failed.join(", ")}` : packages?.length ? "brought all of it to the new version, but the system there reported an error" : "failed";
  const how = state === "done" ? "went well" : state === "interrupted" ? "was cut off half-way" : `${ended}${detail ? `. The system there said:\n${detail}` : ""}`;
  return `The installation before, begun ${startedAt}, ${how}`;
}

/** A program of the Microsoft Store that is open takes its new version only once it is closed, and until then winget lists it as before.
 *  winget has those as the person's own. One for everybody that is on the list once more was set back there by hand. */
function installedBefore(packages: readonly SystemPackage[], last: UpdateRun | undefined): string[] {
  const again = packages.filter(({ id, name, to, forAll }) => id && !forAll && !last?.failed?.includes(name) && last?.packages?.some((each) => each.id === id && each.to === to)).map(({ name }) => name);
  return again.length === 0 ? [] : [`Installed there by the last updates already, and on the list until it is closed there and opened again: ${again.join(", ")}.`];
}

/** Whole, or it is completed by commands, each of which the user has to approve: which system it is, and that no restart is due. */
function whatThereIs(computer: LinkedComputer, found: SystemUpdates, last: UpdateRun | undefined): string {
  const { packages, keptBack, tooSmall, restart, problem, listsAt, ofWindows = [] } = found;
  const name = listedName(computer), system = systemOf(computer), windows = isWindows(computer);
  const call = (what: string) => `computer_updates_install(computer: '${name}', what: ${what})`;
  const install = (what: string) => `None of them is installed yet. When the user wants them, ${call(`['${what}']`)}`;
  const page = "opens the page there on which the user starts them";
  // Both kinds, each under a name of its own, and no call that could be taken as it stands: with the programs first and the call
  // for everything below them, 21 of 24 who looked because the user wanted the Windows updates had the programs renewed as well (2027-01-01).
  const both = packages.length > 0 && ofWindows.length > 0;
  return [
    // At the top: as the last line it was mostly left out of what the agent reported, and 10 of 10 answers offered to install them (2027-01-01).
    updateMode(computer) === "look" && !isEmpty(found) ? `Only the user can install updates on '${name}', at that computer, with the system's own program: the StarlingAI app there was not installed from its .deb package and can only look for them. Say so.` : "",
    both ? `Updates for '${name}' (${system}), of two kinds.` : packages.length > 0 || found.unfinished
      ? `Updates for '${name}' (${system}): ${[
        counted(computer, packages.length),
        ...(windows ? [] : [`${forSecurity(packages)} of them for security`]),
        ...(found.downloadBytes === undefined ? [] : [`${size(found.downloadBytes)} to download`]),
      ].join(", ")}${listsAt ? ` (as of ${listsAt})` : ""}.`
      : `${problem ? "No update was found" : "There is nothing to install"} on '${name}' (${system})${problem ? "" : ofWindows.length > 0 ? " but Windows updates" : ": its system is up to date"}.`,
    ofWindows.length > 0 ? `Windows updates, ${ofWindows.length}, which Windows installs in its own settings only: ${ofWindows.map(titleOf).join("; ")}.` : "",
    both ? `Newer versions of ${counted(computer, packages.length)}:` : "",
    listed(packages),
    ...installedBefore(packages, last),
    found.unfinished ? "An installation was cut off there before. The next one finishes it first." : "",
    keptBack.length > 0 ? `Not among them, because the system there holds them back: ${keptBack.join(", ")}.` : "",
    problem ? `There may be more, for not everything could be looked at: ${problem}` : "",
    restart.needed ? `The computer still has to be restarted for earlier updates${restart.for.length > 0 ? ` (${restart.for.join(", ")})` : ""}.` : "It does not have to be restarted now.",
    last ? theLastOne(last) : "",
    // Whole as it was, two of eight looked again by a command whether it wants a restart (2026-12-31).
    "All of this was read there just now, the restart as well: no command has to look again.",
    isEmpty(found) ? "" : tooSmall ? tooLittleRoom(tooSmall)
      : updateMode(computer) === "look" ? ""
      : !windows ? `${install("everything")} installs them all.`
      : packages.length === 0 ? `${install("Windows")} ${page}.`
      : ofWindows.length === 0 ? `${install("programs")} installs them, or only some of them by their names.`
      : `None of them is installed yet. ${call("…")} is for what of it the user asked for: ['Windows'] for the Windows updates ${page}, ['programs'] or single ones by name installs those of the programs, ['everything'] is for both, with an except for what they do not want.`,
  ].filter(Boolean).join("\n");
}

const titleOf = ({ title, optional }: { title: string; optional: boolean }): string => `${title}${optional ? " (optional)" : ""}`;

registerTool({
  name: "computer_updates_check",
  description:
    "Look which updates there are for a computer the user linked with the StarlingAI desktop app, of its system and on Windows of its programs, and whether it has to be restarted. "
    + "Installs nothing and needs no approval.",
  embeddingDescription:
    "Are there updates for the user's own PC or laptop? Which packages or programs, how many for security, is the system up to date, does the computer need a restart.",
  parameters: PARAMETERS,
  async execute(args, ctx) {
    const asked = askedFor(args, ctx);
    if ("refused" in asked) return { success: false, output: "", error: asked.refused };
    const { computer } = asked;
    logAudit("computer_action", { computerId: computer.id, action: "check_updates" }, { sessionId: ctx.sessionId });
    try {
      const { found, last } = await look(computer, ctx);
      return doneOn(computer, found ? whatThereIs(computer, found, last) : goesOn(computer, last!));
    } catch (error) {
      return failedOn(computer, error);
    }
  },
});

// ── What the person approves ─────────────────────────────────────────────────

/** Their card is in the language they wrote in: German, or else English. */
const inGerman = (): boolean => currentRequestContext()?.userMessageLanguage === "German";

function installationCard(computer: LinkedComputer, { found, packages, opensPage }: Shown, unasked: boolean): Record<string, string> {
  const german = inGerman();
  const say = (en: string, de: string): string => (german ? de : en);
  const { unfinished, downloadBytes, snapshot, ofWindows = [] } = found;
  const security = forSecurity(packages), confirmed = packages.filter(({ forAll }) => forAll).length, left = found.packages.length - packages.length;
  const what = [
    ...(unfinished ? [say("An installation that was cut off is finished.", "Eine unterbrochene Installation wird zu Ende gebracht.")] : []),
    ...(packages.length === 0 ? [] : [[
      counted(computer, packages.length, german),
      ...(left === 0 ? [] : left === 1 ? [say("the other one is left as it is", "das übrige bleibt, wie es ist")] : [say(`the other ${left} are left as they are`, `die übrigen ${left} bleiben, wie sie sind`)]),
      ...(isWindows(computer) ? [] : [say(`${security} of them for security`, `davon ${security} für die Sicherheit`)]),
      ...(downloadBytes === undefined ? [] : [say(`${size(downloadBytes)} to download`, `${size(downloadBytes).replace(".", ",")} zum Herunterladen`)]),
    ].join(", ")]),
  ].join(" ");
  const restart = { [say("restart", "Neustart")]: say("Not by itself. The chat says afterwards whether one is needed.", "Nicht von selbst. Ob einer nötig ist, steht hinterher im Chat.") };
  if (!isWindows(computer)) {
    return {
      [say("updates", "Updates")]: what,
      [say("password", "Passwort")]: unasked ? say("Not needed. The app there allows it without.", "Nicht nötig. Das ist in der App dort so erlaubt.") : say("To be typed at the computer afterwards. Nothing begins before that.", "Danach am Rechner einzugeben. Vorher beginnt nichts."),
      ...restart,
      [say("way back", "Rückweg")]: snapshot
        ? say(`A snapshot of the system is made before (${snapshot}).`, `Vorher wird ein Abbild des Systems angelegt (${snapshot}).`)
        : say("No snapshot of the system is made. Only single packages can be set back.", "Ein Abbild des Systems wird nicht angelegt. Zurücksetzen lassen sich nur einzelne Pakete."),
      ...(packages.length > 0 ? { [say("packages", "Pakete")]: listed(packages, german) } : {}),
    };
  }
  return {
    [say("updates", "Updates")]: what,
    [say("confirmation", "Bestätigung")]: confirmed === 0 ? say("Not needed at the computer.", "Am Rechner nicht nötig.")
      : say("At the computer afterwards: Windows asks there whether \"Windows PowerShell\" may make changes. Nothing begins before that.",
        "Danach am Rechner: Windows fragt dort, ob „Windows PowerShell“ Änderungen vornehmen darf. Vorher beginnt nichts."),
    [say("open programs", "Offene Programme")]: say("Best closed before. One that is open can be closed by it, and what is not saved there is lost, or it cannot be updated.",
      "Am besten vorher schließen. Was offen ist, kann dabei geschlossen werden, und nicht Gespeichertes geht verloren, oder es lässt sich nicht aktualisieren."),
    [say("licences", "Lizenzen")]: say("The licence terms of these programs are accepted with it.", "Die Lizenzbedingungen dieser Programme werden damit angenommen."),
    ...restart,
    [say("way back", "Rückweg")]: say("No snapshot is made. A program can only be set back by hand.", "Ein Abbild wird nicht angelegt. Zurücksetzen lässt sich ein Programm nur von Hand."),
    [say("programs", "Programme")]: listed(packages, german),
    ...(opensPage ? {
      [say("Windows itself", "Windows selbst")]: `${say("Its page for updates is opened there. They are started there by hand:", "Dafür wird dort die Seite für Updates geöffnet. Gestartet werden sie dort von Hand:")}\n${ofWindows.map(titleOf).join("\n")}`,
    } : {}),
  };
}

/** What the computer answered for a call, by its arguments: the list on the card is the one that is installed. */
interface Shown {
  found: SystemUpdates;
  /** What is to be installed of it. */
  packages: SystemPackage[];
  /** Beside them the page of Windows for its own updates. */
  opensPage: boolean;
}
const shown = new WeakMap<Record<string, unknown>, Shown>();

const namesIn = (value: unknown): string[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).map((each) => String(each).trim()).filter(Boolean);

/** What a call means by a name: the one that is called so, or else those that have it within their name. The person sees them on the card.
 *  A program can be there twice, for the whole computer and for this person. The app chooses by the id, which is the same, so both are meant. */
function meantBy(name: string, packages: readonly SystemPackage[]): SystemPackage[] {
  const named = calledSo(name, packages);
  return packages.filter((each) => named.some((one) => one === each || (one.id !== undefined && one.id === each.id)));
}

function calledSo(name: string, packages: readonly SystemPackage[]): SystemPackage[] {
  const word = name.toLowerCase();
  const called = ({ name: own, id }: SystemPackage) => [own, ...(id ? [id] : [])].map((each) => each.toLowerCase());
  const find = (asked: (each: SystemPackage) => string) => {
    const exactly = packages.filter((each) => called(each).includes(asked(each)));
    return exactly.length > 0 ? exactly : packages.filter((each) => asked(each) !== "" && called(each).some((own) => own.includes(asked(each))));
  };
  const found = find(() => word);
  // "7-Zip 26.07" for "7-Zip 26.05 (x64 edition)": named with the version it is to have, as the answers do that list them (2026-12-31).
  return found.length > 0 ? found : find((each) => beforeVersion(word, each));
}

/** What stands before a version of its own in it. */
function beforeVersion(word: string, { from, to }: SystemPackage): string {
  const at = [from, to].map((version) => (version ? word.indexOf(version.toLowerCase()) : -1)).filter((place) => place > 0);
  return at.length === 0 ? "" : word.slice(0, Math.min(...at)).replace(/[\s(:,→–-]+$/u, "");
}

/** What a call can want beside single programs. It has to say what it wants: as an argument that could be left out it was
 *  left out, and who asked for the updates of Windows had every program renewed with them (10 of 10, 2026-12-31). */
const isWord = (word: string) => (name: string): boolean => name.toLowerCase() === word;
const isEverything = isWord("everything"), isPrograms = isWord("programs"), isWindowsItself = isWord("windows");
const WHAT = "\"everything\", or on Windows also \"Windows\" for the Windows updates, \"programs\" for all programs, or single ones by name";

/** What of the list a call wants, or why it cannot have it. */
function wantedOf(args: Record<string, unknown>, { packages, ofWindows = [] }: SystemUpdates, computer: LinkedComputer): Pick<Shown, "packages" | "opensPage"> | { refused: string } {
  const [what, except] = [namesIn(args["what"]), namesIn(args["except"])];
  const name = listedName(computer), windows = isWindows(computer);
  const all = what.some(isEverything) || what.some(isPrograms);
  const opensPage = ofWindows.length > 0 && (what.some(isEverything) || what.some(isWindowsItself)) && !except.some(isWindowsItself);
  const isName = (each: string) => !isEverything(each) && !isPrograms(each) && !(windows && isWindowsItself(each));
  const [these, others] = [what.filter(isName), except.filter(isName)];
  const unknown = [...these, ...others].filter((each) => meantBy(each, packages).length === 0);
  if (unknown.length > 0) {
    // Asked to install a program that is not there, or to remove one, it had all updates installed (2026-12-31).
    return { refused: `Not among the updates for '${name}'${windows || packages.length === 0 ? "" : `, which are installed together, all ${packages.length} of them`}: ${unknown.join(", ")}. `
      + (windows && packages.length > 0 ? `There are some for ${packages.slice(0, LISTED).map((each) => each.name).join(", ")}. ` : "")
      + "This installs newer versions of what is there already, no new program, and removes none. "
      + (windows ? "A command does that there: winget, with computer_run_command." : "That needs administrator rights, which nothing here has there: report the command for it, for the user to run there.") };
  }
  const among = (names: string[], each: SystemPackage) => names.some((one) => meantBy(one, packages).includes(each));
  const wanted = packages.filter((each) => (all || among(these, each)) && !among(others, each));
  if (!windows && wanted.length < packages.length) {
    return { refused: `The system on '${name}' installs its updates together, not one by one. Nothing was installed. Ask the user whether they want all ${packages.length} of them.` };
  }
  return { packages: wanted, opensPage };
}

/** Allowed in the app without the password, and so without the card as well: to its person, not to whoever else writes into their chat. */
const isAllowed = (args: Record<string, unknown>, ctx: ToolContext): boolean => {
  const computer = linkedComputerNamed(args["computer"], ctx);
  return computer !== undefined && updateMode(computer) === "unasked" && onlyOwnWords(computer, ctx.sessionId);
};

/** What came of it. Without "no message" a third of the answers said that they were being installed now, and without the last
 *  sentence it went on with the mouse there and by commands, six times of ten where the task said that the user had allowed it
 *  (2026-12-31). */
async function openPage(computer: LinkedComputer, ctx: ToolContext): Promise<string> {
  logAudit("computer_action", { computerId: computer.id, action: "open_updates_page" }, { sessionId: ctx.sessionId });
  try {
    await linkedComputerHub.request(computer.id, "updates.open", {}, ctx.signal ? { signal: ctx.signal } : {});
    return "The page of Windows for its own updates is open there now. None of them has begun by that: the user starts them there by hand, also where they have allowed it already, and no message about them comes into the chat. Report that and STOP: no command and no session for it.";
  } catch (error) {
    return `The page of Windows for its own updates could not be opened there (${errorText(error)}). The user finds it in the settings there, under Windows Update.`;
  }
}

registerTool({
  name: "computer_updates_install",
  description:
    "Install updates on a computer the user linked with the StarlingAI desktop app: newer versions of what is there already, all of them or only what the user wants. No new program. "
    + "The user sees the list and approves it, then confirms it at that computer. Returns once the installation has begun; how it went is written into the chat by itself. "
    + "The only way to install updates there, no command does it.",
  embeddingDescription:
    "Install updates on the user's own PC or laptop, update the system, bring the computer up to date, apt upgrade on Ubuntu, winget upgrade and Windows Update on Windows, update a program such as Firefox.",
  parameters: {
    ...PARAMETERS,
    properties: {
      ...COMPUTER,
      what: { type: "array", items: { type: "string" }, description: `What the user wants updated, and no more: ${WHAT}.` },
      except: { type: "array", items: { type: "string" }, description: "What they do not want updated, by name. Only on Windows." },
    },
    required: ["computer", "what"],
  },
  refuse: async (args, ctx) => {
    const asked = askedFor(args, ctx, true);
    if ("refused" in asked) return asked.refused;
    const { computer } = asked;
    if (!currentRequestContext()?.sender) return "Updates of the user's own computer are installed only when they ask for it in a chat of theirs. This run is none. Report that.";
    if (namesIn(args["what"]).length === 0) return `Nothing was installed. Say in \`what\` what the user wants updated: ${WHAT}.`;
    try {
      const { found, last } = await look(computer, ctx);
      if (!found) return goesOn(computer, last!);
      const wanted = wantedOf(args, found, computer);
      if ("refused" in wanted) return wanted.refused;
      if (found.tooSmall) return `Nothing was installed on '${listedName(computer)}'. ${tooLittleRoom(found.tooSmall)}`;
      if (wanted.packages.length === 0 && !found.unfinished && !wanted.opensPage) {
        const what = whatThereIs(computer, found, last);
        return isEmpty(found) ? doneOn(computer, what) : `Nothing of what the user wants is there to install. ${what}`;
      }
      // Nothing is installed by that, so there is nothing to approve either.
      if (wanted.packages.length === 0 && !found.unfinished) return doneOn(computer, await openPage(computer, ctx));
      shown.set(args, { found, ...wanted });
      return undefined;
    } catch (error) {
      return failedOn(computer, error);
    }
  },
  personDecides: () => true,
  approvedAlready: isAllowed,
  approvalView: async (args, ctx) => {
    const computer = linkedComputerNamed(args["computer"], ctx);
    const seen = shown.get(args);
    // The list on the card says what the words of the call came to.
    return computer && seen ? { computer: listedName(computer), what: undefined, except: undefined, ...installationCard(computer, seen, updateMode(computer) === "unasked") } : undefined;
  },
  async execute(args, ctx) {
    const asked = askedFor(args, ctx, true); // the app may have been closed while the person decided
    const approved = shown.get(args);
    if ("refused" in asked) return { success: false, output: "", error: asked.refused };
    if (!approved) return { success: false, output: "", error: "Nobody has seen what there is to install. Call this again." };
    const { computer } = asked;
    const { found: { plan, packages: all }, packages, opensPage } = approved;
    return whilePersonDecides(ctx, async (signal): Promise<ToolResult> => {
      let answered: ReturnType<typeof awaitAnswered>;
      try {
        // Another chat's can have begun while the person decided, and one that is over by now is not this one.
        const { last } = await linkedComputerHub.request(computer.id, "updates.state", {}, { signal });
        if (last?.state === "running") return { success: false, output: "", error: goesOn(computer, last), metadata: { machine: listedName(computer), unreachable: false } };
        answered = awaitAnswered(computer.id, { sessionId: owningChatSessionId(ctx.sessionId), plan, ...(last ? { before: last.startedAt } : {}), german: inGerman() });
        if (!answered) return { success: false, output: "", error: `This has not begun: another installation was asked for on '${listedName(computer)}' just before, and whether it begins is still open there. Report that.` };
        logAudit("computer_action", { computerId: computer.id, action: "install_updates", packages: packages.length, plan }, { sessionId: ctx.sessionId });
        const only = packages.length < all.length ? { only: packages.map(({ id, name }) => id ?? name) } : {};
        const answer = await linkedComputerHub.request(computer.id, "updates.install", { plan, ...only }, { timeoutMs: CONFIRMED_MS, signal });
        answered(answer.started ? answer.startedAt : false);
        if (answer.started) {
          const things = isWindows(computer) ? "programs" : "packages";
          const what = packages.length === 0 ? "the installation that was cut off is being finished" : `${counted(computer, packages.length)} ${packages.length === 1 ? "is" : "are"} being updated`;
          return doneOn(computer, `Begun, not finished: ${what} on '${listedName(computer)}' now, which takes some minutes and goes on by itself. `
            + "When it is through, a message comes into the user's chat by itself: how it went, what failed, whether a restart is needed. "
            + `Report that it has begun and that this message comes. None of the ${things} is updated yet as far as anybody knows, and there is nothing left to do, to check or to wait for.`
            + (approved.found.problem ? ` There may be more, for not everything could be looked at: ${approved.found.problem}` : "")
            + (opensPage ? ` ${await openPage(computer, ctx)}` : ""));
        }
        if ("password" in answer) {
          const why = isWindows(computer) ? NOT_CONFIRMED_ON_WINDOWS : NOT_CONFIRMED;
          // Without `unreachable: false`, by which the words of a result are those of a program there and no answer of the person's.
          return { success: false, output: "", error: `computer_updates_install: approval was not granted, for ${why[answer.password] ?? why.refused}. ${USER_DECLINED}`, metadata: { machine: listedName(computer) } };
        }
        return { success: false, output: "", error: "There is something else to install there by now than what the user approved. Nothing was installed. Call this once more: they are shown the new list." };
      } catch (error) {
        const failed = failedOn(computer, error);
        // Whether it has begun is not known when the connection ended, nor when this run was stopped in that moment.
        answered?.(failed.metadata?.["unreachable"] === true || signal.aborted ? undefined : false);
        return failed;
      }
    });
  },
});

registerTool({
  name: "computer_restart",
  description:
    "Restart a computer the user linked with the StarlingAI desktop app, after updates for example. The user approves every restart. "
    + "It begins a minute later, and nothing can be done on that computer until somebody has signed in there again.",
  embeddingDescription: "Restart or reboot the user's own PC or laptop, for example because updates need it.",
  parameters: PARAMETERS,
  refuse: async (args, ctx) => {
    const asked = askedFor(args, ctx);
    if ("refused" in asked) return asked.refused;
    try {
      const { last } = await linkedComputerHub.request(asked.computer.id, "updates.state", {}, ctx.signal ? { signal: ctx.signal } : {});
      return last?.state === "running" ? `${goesOn(asked.computer, last)} It can be restarted once they are through.` : undefined;
    } catch (error) {
      return failedOn(asked.computer, error);
    }
  },
  personDecides: () => true,
  approvalView: async (args, ctx) => {
    const computer = linkedComputerNamed(args["computer"], ctx);
    if (!computer) return undefined;
    return {
      computer: listedName(computer),
      ...(inGerman() ? {
        Neustart: "Nach einer Minute. Alle Programme dort werden beendet, und was nicht gespeichert ist, geht verloren.",
        Danach: "Wieder benutzbar, sobald sich dort jemand angemeldet hat und die StarlingAI-App läuft.",
      } : {
        restart: "After a minute. All programs there are closed, and what is not saved is lost.",
        afterwards: "It can be used again once somebody has signed in there and the StarlingAI app runs.",
      }),
    };
  },
  async execute(args, ctx) {
    const asked = askedFor(args, ctx);
    if ("refused" in asked) return { success: false, output: "", error: asked.refused };
    const { computer } = asked;
    logAudit("computer_action", { computerId: computer.id, action: "restart" }, { sessionId: ctx.sessionId });
    try {
      const { inSeconds } = await linkedComputerHub.request(computer.id, "computer.restart", {}, ctx.signal ? { signal: ctx.signal } : {});
      return doneOn(computer, `'${listedName(computer)}' restarts in ${inSeconds} seconds. Until then the person there can still stop it. `
        + "It can be used again once somebody has signed in there and the StarlingAI app runs, which starts by itself only where its settings say so.");
    } catch (error) {
      return failedOn(computer, error);
    }
  },
});
