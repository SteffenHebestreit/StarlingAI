/**
 * Reads of a mailbox, a calendar or an address book. What they answer is no function of their arguments: another
 * call changes it (a mail moved, an event made, a draft edited), and so does the world outside, where a mail
 * arrives. So neither tool loop answers a repeat of one from memory. Answered from there, a search after a move
 * showed the mail where it had been, a calendar lacked the event just made, and a search that had failed with
 * "Try again" was not sent again. A sub-agent that asks over and over and gets the same answer every time is stopped
 * by the loop brake, like one that keeps loading the same page (pageRepeatsSinceWrite in agent/sub-agent.ts).
 *
 * Dependency-free, both sets: agent/loop-replay.ts takes them, which must not load the sub-agent runner.
 */
export const LIVE_SERVICE_READS: ReadonlySet<string> = new Set([
  "mail_list_mailboxes", "mail_search", "mail_list_unread", "mail_get_draft", "calendar_list_events", "contacts_search",
]);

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
