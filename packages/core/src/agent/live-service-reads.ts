/**
 * Reads of a mailbox, a calendar or an address book, and which updates a linked computer has. What they answer is no
 * function of their arguments: another call changes it (a mail moved, an event made, a draft edited, updates installed),
 * and so does the world outside, where a mail arrives. So neither tool loop answers a repeat of one from memory.
 * Answered from there, a search after a move showed the mail where it had been, a calendar lacked the event just made,
 * and a search that had failed with "Try again" was not sent again. A sub-agent that asks over and over and gets the
 * same answer every time is stopped by the loop brake, like one that keeps loading the same page
 * (pageRepeatsSinceWrite in agent/sub-agent.ts).
 *
 * Dependency-free, the whole module: agent/loop-replay.ts takes it, which must not load the sub-agent runner.
 */
export const LIVE_SERVICE_READS: ReadonlySet<string> = new Set([
  "mail_list_mailboxes", "mail_search", "mail_list_unread", "mail_get_draft", "calendar_list_events", "contacts_search",
  "computer_updates_check",
]);

/**
 * What a linked computer says of itself and its updates, what a command printed there, and that it begins to install or to
 * restart, holds for the moment. So it is a finding for the turn alone (THIS_TURN_ONLY in swarm/memory.ts). Among those of the
 * chat the next agent read it as how things are: updates went on beneath the message that they were through, the second
 * restart somebody asked for was taken to be the first one, so there was none, and "how much is free now?" was answered with
 * the figure of the look before, as a new one (2026-12-31). To look once more costs the person nothing, or one yes.
 */
export const HOLDS_FOR_THE_MOMENT: ReadonlySet<string> = new Set([
  "computer_list_nodes", "computer_updates_check", "computer_updates_install", "computer_restart", "computer_run_command",
]);

/**
 * A command on a computer the person linked runs every time as well, for that computer changes without us, and every
 * time the person is asked first. In a measurement of 2026-12-30 an agent that got the same answer each time asked
 * for the same command 20 times in a row, so the brake counts it by its answer too.
 */
const LINKED_COMMAND = "computer_run_command";

/**
 * What a call asks for, as the brake compares two of them. How long to wait is no part of it: in a measurement of 2026-12-31
 * an agent had one command shown for approval 14 times, each time with another time limit and with the same answer.
 */
export function askedFor(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (tool !== LINKED_COMMAND) return args;
  const { timeoutSeconds: _howLong, ...asked } = args;
  return asked;
}

/** The refusal's words for that. Told only of "exact arguments", an agent sends the command once more with another limit. */
export const whateverTheLimit = (tool: string): string => (tool === LINKED_COMMAND ? ", whatever the time limit," : "");

/** Whether the loop brake counts a tool's identical calls by their whole answer: a call no cache may answer. */
export function countedByAnswer(tool: string): boolean {
  return LIVE_SERVICE_READS.has(tool) || tool === LINKED_COMMAND;
}

/**
 * Whether a call of `ranTool`, one that does more than read, makes the next identical call of `counted` a new look.
 * What another command changed shows in the command's own answer; two that take turns and bring nothing new are a loop.
 */
export function newLookAfter(counted: string, ranTool: string): boolean {
  return LIVE_SERVICE_READS.has(counted) || (counted === LINKED_COMMAND && ranTool !== LINKED_COMMAND);
}

/**
 * Calls to the mail service that go out again after one that failed, where a successful one is answered from memory
 * by the sub-agent loop. Their failures are no function of the arguments either: the next call makes the folder a
 * move did not find, a lost connection comes back, and the service itself asks for another try ("Try again", "Look
 * in INBOX before trying again"). Answered from memory, a move into Projects was told "has no mailbox Projects" after
 * Projects had been made, and the mail stayed where it was. The turn loop (agent/runtime.ts) replays successes only.
 *
 * Named one by one, and never a tool whose second run would do a thing twice: a draft being sent, or an event being
 * made, may have gone through although the answer was cut off by the time limit. A mail that was moved or deleted is
 * no longer under its uid, so a second call finds nothing to do. Only on a server without MOVE can each try leave one
 * more copy behind, and its answer warns of that ("Do not move it again"). The two deletes ask a person before every
 * try, and the question for another one says how the last one failed (contextForAnotherTry in agent/sub-agent.ts).
 */
export const RETRIED_SERVICE_CALLS: ReadonlySet<string> = new Set([
  "mail_read", "mail_save_attachment", "mail_move", "mail_delete", "mail_create_mailbox", "mail_delete_mailbox",
]);
