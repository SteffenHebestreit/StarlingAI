import type { Identity } from "../../runtime/accounts.js";
import { linkedComputerIdOf } from "../computer-adapters/linked-computer.js";
import { computerSessionManager } from "../computer-session.js";
import { owningChatSessionId } from "../session-ids.js";
import { turnSteeringManager } from "../turn-steering.js";
import { getLinkedComputer, ownsComputer, type LinkedComputer } from "./store.js";

/**
 * Somebody writes into a chat's running turn: a message sent into it, or the answer to its question. The
 * turn follows it like the words of the person it works for, who said yes to mouse and keyboard on their
 * own computer without it. When it is not theirs (an admin may write there too), that yes ends, and they
 * are asked about each further step. A yes they give later in the turn does not cover it either (onlyOwnWords).
 */
export function endControlUnlessOwn(writer: Identity | undefined, chatSessionId: string): void {
  const chat = owningChatSessionId(chatSessionId);
  turnSteeringManager.noteWriter(chat, writer);
  for (const session of computerSessionManager.listActiveSessions()) {
    const id = linkedComputerIdOf(session.nodeId);
    if (!id || owningChatSessionId(session.leaseOwner) !== chat) continue;
    const computer = getLinkedComputer(id);
    if (!computer || !ownsComputer(writer, computer)) computerSessionManager.revokeLeaseAutoApprove(session.id);
  }
}

/** Whether nobody but the computer's person has written into the turn this run belongs to. */
export function onlyOwnWords(computer: Pick<LinkedComputer, "owner">, sessionId: string): boolean {
  return turnSteeringManager.writersOf(owningChatSessionId(sessionId)).every((writer) => ownsComputer(writer, computer));
}
