/**
 * How updates went that somebody had installed on their linked computer (tools/computer-updates.ts), told in the chat
 * they asked for them in.
 *
 * An installation takes minutes. It goes on without this gateway, and the computer may be off when it is through, so
 * nobody waits for it: what was begun is kept with the computer. When its app says that updates are through, or is back
 * after a break, it is asked how they went, and the answer is written into that chat, as what a scheduled task found is
 * (runtime/follow-up.ts).
 *
 * The app knows of one installation only, the last. Several chats can wait all the same: one is busy for a long time, and
 * meanwhile another has something installed. So each keeps when its own began, and what it is to be told.
 */
import { randomUUID } from "node:crypto";
import { logAudit } from "../../audit/logger.js";
import { childLogger } from "../../logger.js";
import type { FollowUpMark } from "../../runtime/follow-up-mark.js";
import { postToConversation, type PostResult } from "../../runtime/follow-up.js";
import { publishNotification } from "../../runtime/notifications.js";
import { withUnseenShown } from "../../tools/shown-text.js";
import { linkedComputerHub } from "./hub.js";
import type { UpdateRun } from "./protocol.js";
import { getLinkedComputer, keepAwaited, type AwaitedUpdate, type LinkedComputer } from "./store.js";

const log = childLogger("agent:linked-computer-updates");

/** How much of what the system there said stands in the chat. */
const DETAIL_CHARS = 700;
const DETAIL_LINES = 8;
/** So many of what failed are named. */
const NAMED = 12;

/** Marked as text: of a block that says nothing of itself the page draws what looks like a drawing. */
const quoted = (text: string): string =>
  `\`\`\`text\n${text.replaceAll("`", "'").split("\n").slice(0, DETAIL_LINES).join("\n").slice(0, DETAIL_CHARS).trimEnd()}\n\`\`\``;

/** A name from that computer is text in the chat, whatever is in it: no link, no picture. */
const asText = (name: string): string =>
  withUnseenShown(name.replace(/\s+/g, " ").trim()).replace(/[\\`*_[\]<>~|&@]|(?<=:)\/|(?<=www)\./gi, "\\$&");
/** The same line for a notice, which shows it as it is written. */
const unescaped = (line: string): string => line.replace(/\\([!-/:-@[-`{-~])/g, "$1");

function listed(names: readonly string[], german: boolean): string {
  const more = names.length - NAMED;
  return names.slice(0, NAMED).map(asText).join(", ") + (more > 0 ? (german ? ` und ${more} weitere` : ` and ${more} more`) : "");
}

/** "3 packages", or on Windows "3 programs". */
export function counted({ platform }: Pick<LinkedComputer, "platform">, n: number, german = false): string {
  const [one, more] = platform === "windows"
    ? (german ? ["Programm", "Programme"] : ["program", "programs"])
    : (german ? ["Paket", "Pakete"] : ["package", "packages"]);
  return `${n} ${n === 1 ? one : more}`;
}

/** Who asked reads it, in the language they asked in: German, or else English. Without "du" or "Sie", which only they know. */
export function howItWent(computer: Pick<LinkedComputer, "name" | "platform">, run: UpdateRun, german: boolean): string {
  const { name } = computer;
  const packages = run.packages ?? [];
  const failed = run.failed ?? [];
  const security = packages.filter((each) => each.security).length;
  const restart = !run.restart?.needed ? "" : german
    ? " Der Rechner muss dafür noch neu gestartet werden. Soll ich das machen?"
    : " The computer still has to be restarted for them. Shall I do that?";
  const secure = security === 0 ? "" : german ? `, davon ${security} für die Sicherheit` : `, ${security} of them for security`;
  const installed = german
    ? `Die Updates auf „${name}“ sind eingespielt: ${counted(computer, packages.length, true)}${secure}.`
    : `The updates on '${name}' are installed: ${counted(computer, packages.length)}${secure}.`;
  if (run.state === "done") {
    if (packages.length > 0) return installed + restart;
    return (german ? `Die unterbrochenen Updates auf „${name}“ sind jetzt fertig eingespielt.` : `The updates on '${name}' that had been cut off are finished now.`) + restart;
  }
  if (run.state === "interrupted") {
    return german
      ? `Die Updates auf „${name}“ wurden mittendrin unterbrochen, zum Beispiel weil der Rechner ausging. Beim nächsten Mal wird das zu Ende gebracht. Soll ich es jetzt starten?`
      : `The updates on '${name}' were cut off half-way, because the computer went off for example. The next installation finishes them. Shall I start it now?`;
  }
  if (run.error === "changed") {
    return german
      ? `Auf „${name}“ wurde nichts eingespielt: Bis es losging, gab es andere Updates als die auf der Liste. Soll ich noch einmal nachsehen?`
      : `Nothing was installed on '${name}': by the time it began there were other updates than those on the list. Shall I look again?`;
  }
  const open = run.perhapsOpen ?? [];
  // A restart closes them as well.
  const next = restart || open.length === 0 ? restart : german
    ? ` Vielleicht noch offen: ${listed(open, true)}. Soll ich es noch einmal versuchen, wenn das geschlossen ist?`
    : ` Perhaps still open: ${listed(open, false)}. Shall I try once more when that is closed?`;
  // All of it is there, and something behind it went wrong: a program that the system runs after every installation, for example.
  const outcome = packages.length > 0 && failed.length === 0
    ? `${installed} ${german ? "Das System dort hat dabei aber einen Fehler gemeldet." : "But the system there reported an error with them."}`
    : whatFailed(name, failed, packages.length, german);
  if (!run.detail?.trim()) return outcome + next;
  // The notice shows the first line alone.
  return [outcome, `${german ? "Das System dort sagt dazu:" : "The system there says:"}\n\n${quoted(run.detail)}`, next.trim()].filter(Boolean).join("\n\n");
}

function whatFailed(name: string, failed: readonly string[], all: number, german: boolean): string {
  const names = listed(failed, german), well = all - failed.length;
  if (failed.length === 0) return german ? `Auf „${name}“ ließen sich nicht alle Updates einspielen.` : `Not all updates on '${name}' could be installed.`;
  if (all === 1) return german ? `Auf „${name}“ ließ sich ${names} nicht aktualisieren.` : `On '${name}' ${names} could not be updated.`;
  if (well === 0) return german ? `Auf „${name}“ ließ sich keines der ${all} Updates einspielen: ${names}.` : `None of the ${all} updates on '${name}' could be installed: ${names}.`;
  return german
    ? `Auf „${name}“ ließen sich nicht alle Updates einspielen. ${well} von ${all} ${well === 1 ? "ist" : "sind"} auf dem neuen Stand, nicht aber ${names}.`
    : `Not all updates on '${name}' could be installed. ${well} of ${all} ${well === 1 ? "is" : "are"} up to date, but not ${names}.`;
}

const waitingOn = (computerId: string): AwaitedUpdate[] => getLinkedComputer(computerId)?.awaitedUpdates ?? [];

/** What cannot be written down counts all the same, for as long as this gateway runs. */
function keep(computerId: string, changed: (all: AwaitedUpdate[]) => AwaitedUpdate[]): void {
  try {
    keepAwaited(computerId, changed(waitingOn(computerId)));
  } catch (err) {
    log.warn({ err, computerId }, "Could not write down which chats wait to hear of updates");
  }
}
const note = (computerId: string, id: string, more: Partial<AwaitedUpdate>): void => keep(computerId, (all) => all.map((each) => (each.id === id ? { ...each, ...more } : each)));
const drop = (computerId: string, id: string): void => keep(computerId, (all) => all.filter((each) => each.id !== id));

/** What a computer was asked to install and has not said yet whether that begins. `news`: it spoke of updates meanwhile. */
const asked = new Map<string, { id: string; news: boolean }>();

/**
 * Have a chat wait to hear how the updates went that a computer is asked for now: before its answer, for a short installation is
 * through by then. Undefined while it has not answered an earlier question. What this returns is to be called with when they
 * have begun, with false where they have not, and with nothing where nobody knows.
 */
export function awaitAnswered(computerId: string, awaited: Omit<AwaitedUpdate, "id">): ((began?: string | false) => void) | undefined {
  if (asked.has(computerId)) return undefined;
  const now = { id: randomUUID(), news: false };
  asked.set(computerId, now);
  keep(computerId, (all) => [...all, { id: now.id, ...awaited }]);
  return (began) => {
    if (asked.get(computerId) !== now) return;
    asked.delete(computerId);
    if (began) note(computerId, now.id, { startedAt: began });
    else if (began === false) drop(computerId, now.id);
    if (now.news) void tellOfUpdates(computerId);
  };
}

/** Each computer's questions one after the other: what is heard while one is under way is looked at after it. */
const turns = new Map<string, Promise<void>>();

/** Ask the computer how its updates went, if a chat waits to hear of them, and tell each chat whose own are over. */
export async function tellOfUpdates(computerId: string, post = postToConversation): Promise<void> {
  const turn = (turns.get(computerId) ?? Promise.resolve())
    .then(() => hearOutcomes(computerId))
    // Asked again when the computer is back the next time.
    .catch((err: unknown) => log.warn({ err, computerId }, "How the updates of a linked computer went is not known yet"))
    .finally(() => { if (turns.get(computerId) === turn) turns.delete(computerId); });
  turns.set(computerId, turn);
  await turn;
  // None waits for another one's chat.
  await Promise.all(waitingOn(computerId).filter(({ outcome }) => outcome).map(({ id }) => tellTheChat(computerId, id, post)));
}

async function hearOutcomes(computerId: string): Promise<void> {
  const open = asked.get(computerId);
  // While it has not answered, what it has begun could be any of those of which nobody knows when they began. They are looked at then.
  if (open) open.news = true;
  const waiting = waitingOn(computerId).filter((each) => !each.outcome && (each.startedAt !== undefined || !open));
  if (waiting.length === 0) return;
  const { last } = await linkedComputerHub.request(computerId, "updates.state", {});
  const computer = getLinkedComputer(computerId);
  if (!computer) return;
  const its = waiting.find(({ startedAt }) => startedAt !== undefined && startedAt === last?.startedAt)
    ?? waiting.find(({ startedAt, plan, before }) => startedAt === undefined && plan === last?.plan && before !== last.startedAt);
  for (const { id, startedAt } of waiting) {
    if (id === its?.id) continue;
    // One that has begun is over without a word of it when the computer names a later one. Until then it may just not say yet.
    if (startedAt !== undefined && !(last && last.startedAt > startedAt)) continue;
    log.info({ computerId, startedAt }, "Updates of a linked computer never began, or how they went is not known there any more");
    drop(computerId, id);
  }
  if (!its || !last) return;
  if (last.state === "running") return note(computerId, its.id, { startedAt: last.startedAt }); // the app says when it is through
  logAudit("computer_action", {
    computerId, action: "updates_ended", state: last.state, packages: last.packages?.length ?? 0, ...(last.failed?.length ? { failed: last.failed } : {}),
  }, { sessionId: its.sessionId });
  note(computerId, its.id, { startedAt: last.startedAt, outcome: { content: howItWent(computer, last, its.german), failed: last.state !== "done" } });
}

/** What is being written into a chat now, or waits until the chat is free. */
const underWay = new Set<string>();

/** One that is busy for half an hour waits on. Its owner has the notice by then, and gets it once. */
async function tellTheChat(computerId: string, id: string, post: typeof postToConversation): Promise<void> {
  if (underWay.has(id)) return;
  underWay.add(id);
  try {
    for (let posted: PostResult = "busy"; posted === "busy";) {
      const computer = getLinkedComputer(computerId);
      const awaited = computer?.awaitedUpdates?.find((each) => each.id === id);
      if (!computer || !awaited?.outcome) return;
      const { sessionId, startedAt, noticed, outcome: { content, failed } } = awaited;
      const mark: FollowUpMark = {
        about: "updates", scheduleId: computerId, label: computer.name, jobId: `${computerId}:${startedAt}`, run: 1, ...(failed ? { failed: true } : {}),
      };
      posted = await post({ id: computerId, sessionId, ...computer.owner }, content, mark);
      if (!noticed) {
        publishNotification({
          title: `Updates: ${computer.name}`,
          message: unescaped(content.split("\n")[0] ?? content),
          level: failed ? "warn" : "success",
          category: "computer_updates",
          ...(posted === "no_conversation" ? { targetPath: "/computers" } : { sessionId, targetPath: "/" }),
          sticky: true,
          owner: computer.owner,
        });
      }
      if (posted === "busy") note(computerId, id, { noticed: true });
      else drop(computerId, id);
    }
  } catch (err) {
    log.warn({ err, computerId }, "How the updates of a linked computer went is not told yet"); // once more when the computer is back
  } finally {
    underWay.delete(id);
  }
}
