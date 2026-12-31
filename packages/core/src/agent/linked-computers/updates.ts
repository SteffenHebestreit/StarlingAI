/**
 * How updates went that somebody had installed on their linked computer (tools/computer-updates.ts), told in the chat
 * they asked for them in.
 *
 * An installation takes minutes. It goes on without this gateway, and the computer may be off when it is through, so
 * nobody waits for it: what was begun is kept with the computer. When its app says that updates are through, or is back
 * after a break, it is asked how they went, and the answer is written into that chat, as what a scheduled task found is
 * (runtime/follow-up.ts).
 */
import { logAudit } from "../../audit/logger.js";
import { childLogger } from "../../logger.js";
import type { FollowUpMark } from "../../runtime/follow-up-mark.js";
import { postToConversation } from "../../runtime/follow-up.js";
import { publishNotification } from "../../runtime/notifications.js";
import { linkedComputerHub } from "./hub.js";
import type { UpdateRun } from "./protocol.js";
import { awaitUpdate, getLinkedComputer, type AwaitedUpdate, type LinkedComputer } from "./store.js";

const log = childLogger("agent:linked-computer-updates");

/** How much of what the system there said stands in the chat. */
const DETAIL_CHARS = 700;
const DETAIL_LINES = 8;

const quoted = (text: string): string =>
  `\`\`\`\n${text.replaceAll("`", "'").split("\n").slice(0, DETAIL_LINES).join("\n").slice(0, DETAIL_CHARS).trimEnd()}\n\`\`\``;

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
  if (run.state === "done") {
    if (packages.length === 0) {
      return (german ? `Die unterbrochenen Updates auf „${name}“ sind jetzt fertig eingespielt.` : `The updates on '${name}' that had been cut off are finished now.`) + restart;
    }
    const secure = security === 0 ? "" : german ? `, davon ${security} für die Sicherheit` : `, ${security} of them for security`;
    return (german
      ? `Die Updates auf „${name}“ sind eingespielt: ${counted(computer, packages.length, true)}${secure}.`
      : `The updates on '${name}' are installed: ${counted(computer, packages.length)}${secure}.`) + restart;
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
    ? ` Vielleicht noch offen: ${open.join(", ")}. Soll ich es noch einmal versuchen, wenn das geschlossen ist?`
    : ` Perhaps still open: ${open.join(", ")}. Shall I try once more when that is closed?`;
  const outcome = whatFailed(name, failed, packages.length, german);
  if (!run.detail?.trim()) return outcome + next;
  // The notice shows the first line alone.
  return [outcome, `${german ? "Das System dort sagt dazu:" : "The system there says:"}\n\n${quoted(run.detail)}`, next.trim()].filter(Boolean).join("\n\n");
}

function whatFailed(name: string, failed: readonly string[], all: number, german: boolean): string {
  const names = failed.join(", "), well = all - failed.length;
  if (failed.length === 0) return german ? `Auf „${name}“ ließen sich nicht alle Updates einspielen.` : `Not all updates on '${name}' could be installed.`;
  if (all === 1) return german ? `Auf „${name}“ ließ sich ${names} nicht aktualisieren.` : `${names} could not be updated on '${name}'.`;
  if (well === 0) return german ? `Auf „${name}“ ließ sich keines der ${all} Updates einspielen: ${names}.` : `None of the ${all} updates on '${name}' could be installed: ${names}.`;
  return german
    ? `Auf „${name}“ ließen sich nicht alle Updates einspielen. ${well} von ${all} ${well === 1 ? "ist" : "sind"} auf dem neuen Stand, nicht aber ${names}.`
    : `Not all updates on '${name}' could be installed. ${well} of ${all} ${well === 1 ? "is" : "are"} up to date, but not ${names}.`;
}

/** Each computer's questions one after the other: what is heard while one is under way is looked at after it. */
const turns = new Map<string, Promise<void>>();

/** Ask the computer how its updates went, if a chat waits to be told, and tell it once they are through. */
export function tellOfUpdates(computerId: string, post = postToConversation): Promise<void> {
  const turn = (turns.get(computerId) ?? Promise.resolve())
    .then(() => tell(computerId, post))
    // Asked again when the computer is back the next time.
    .catch((err: unknown) => log.warn({ err, computerId }, "How the updates of a linked computer went is not told yet"))
    .finally(() => { if (turns.get(computerId) === turn) turns.delete(computerId); });
  turns.set(computerId, turn);
  return turn;
}

async function tell(computerId: string, post: typeof postToConversation): Promise<void> {
  const awaited = getLinkedComputer(computerId)?.awaitedUpdate;
  if (!awaited) return;
  const { last } = await linkedComputerHub.request(computerId, "updates.state", {});
  const computer = getLinkedComputer(computerId);
  if (!computer) return;
  const run = last && isAwaited(last, awaited) ? last : undefined;
  if (run?.state === "running") return; // the app says when it is through
  if (run) await tellTheChat(computer, awaited, run, post);
  else log.info({ computerId }, "Updates that were asked for never began on the linked computer");
  // Not one that was asked for in the meantime.
  if (getLinkedComputer(computerId)?.awaitedUpdate === awaited) awaitUpdate(computerId, undefined);
}

/** The same list can have been tried before: then it is told by when it began which of the two this is. */
const isAwaited = (run: UpdateRun, awaited: AwaitedUpdate): boolean => run.plan === awaited.plan && run.startedAt !== awaited.before;

async function tellTheChat(computer: LinkedComputer, awaited: AwaitedUpdate, run: UpdateRun, post: typeof postToConversation): Promise<void> {
  const failed = run.state !== "done";
  const content = howItWent(computer, run, awaited.german);
  logAudit("computer_action", {
    computerId: computer.id, action: "updates_ended", state: run.state, packages: run.packages?.length ?? 0, ...(run.failed?.length ? { failed: run.failed } : {}),
  }, { sessionId: awaited.sessionId });
  const mark: FollowUpMark = {
    about: "updates", scheduleId: computer.id, label: computer.name, jobId: `${computer.id}:${run.startedAt}`, run: 1, ...(failed ? { failed: true } : {}),
  };
  const posted = await post({ id: computer.id, sessionId: awaited.sessionId, ...computer.owner }, content, mark);
  publishNotification({
    title: `Updates: ${computer.name}`,
    message: content.split("\n")[0] ?? content,
    level: failed ? "warn" : "success",
    category: "computer_updates",
    ...(posted === "posted" ? { sessionId: awaited.sessionId, targetPath: "/" } : { targetPath: "/computers" }),
    sticky: true,
    owner: computer.owner,
  });
}
