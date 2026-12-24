/**
 * What running turns wait for from the person: approval cards, ask_user questions, and the word that
 * a call waits for somebody else's approval.
 *
 * Each kind had one slot on the page, filled by its event alone. Two asked at once overwrote each
 * other, one asked while another chat was on screen was dropped, and after a reload nothing was left:
 * the turn went on waiting for an answer that nobody could give. The gateway keeps them now (core
 * gateway/turn-prompts.ts): it tells every page of the person, whichever chat that shows, and lists
 * them with the session, and with the handshake those of all their chats. So the page holds a list of
 * every chat's, which those lists replace.
 *
 * Of a structured question (the image settings card) this holds only that it waits: its card is in
 * userInputs. Free of Vue and of the store, like that.
 */
import { readSpokenApproval, type SpokenApproval } from "../speech/approvalQuestion";

interface Prompt {
  /** The chat whose turn asks. */
  sessionId: string;
  /** That turn. */
  requestId: string;
  /** When this page learned of it (epoch ms). */
  seenAt: number;
  /** When the gateway stops waiting, by THIS page's clock (epoch ms). */
  deadline?: number;
  /** Set where it is another person's to answer, and this one may do it for them, as an admin: their name, or "". */
  askedOf?: string;
}

export interface PendingApproval extends Prompt {
  kind: "approval";
  approvalId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Why a step that would not normally ask is asked: no message of the person's covers it. */
  reason?: string;
  /** What it would do, when a spoken yes may give it (speech/approvalQuestion.ts). */
  spokenApproval?: SpokenApproval;
}

export interface PendingInputRequest extends Prompt {
  kind: "question";
  inputId: string;
  question: string;
  choices?: string[];
}

/** A call that waits for an approver other than the person: there is nothing to answer here. */
export interface AwaitedApprover extends Prompt {
  kind: "approver";
  approvalId: string;
  toolName: string;
  approverRoles: string[];
}

/** A structured question that waits, for the notice of it: its card is in userInputs, for the chat on screen. */
export interface WaitingCard extends Prompt {
  kind: "card";
  inputId: string;
}

export type TurnPrompt = PendingApproval | PendingInputRequest | AwaitedApprover | WaitingCard;

/** How long the gateway's word that one has run out may still be on its way. */
const EXPIRY_GRACE_MS = 3_000;

export const promptId = (prompt: TurnPrompt): string => ("inputId" in prompt ? prompt.inputId : prompt.approvalId);

const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const record = (value: unknown): Record<string, unknown> =>
  (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/**
 * One from the event that announces it, or null for anything else. An event tells of a prompt as it is
 * put, so its time counts from its arrival. In a list the same event is older: its deadline is the
 * gateway's then, and `listed` has that clock minus this page's (serverClockSkew).
 */
export function readPrompt(event: unknown, seenAt: number, listed?: { clockSkewMs: number }): TurnPrompt | null {
  const { type, data: raw } = record(event);
  const data = record(raw);
  const sessionId = str(data["sessionId"]);
  const requestId = str(data["requestId"]);
  if (!sessionId || !requestId) return null;
  const timeoutMs = data["timeoutMs"];
  const expiresAt = Date.parse(str(data["expiresAt"]) ?? "");
  const deadline = !listed && typeof timeoutMs === "number" && timeoutMs > 0 ? seenAt + timeoutMs : expiresAt - (listed?.clockSkewMs ?? 0);
  const prompt: Prompt = {
    sessionId, requestId, seenAt,
    ...(Number.isFinite(deadline) ? { deadline } : {}),
    ...(typeof data["askedOf"] === "string" ? { askedOf: data["askedOf"] } : {}),
  };
  const approvalId = str(data["approvalId"]);
  const inputId = str(data["inputId"]);
  const toolName = str(data["toolName"]) ?? "";
  if (type === "agent.approval_needed" && approvalId) {
    const reason = str(data["reason"]);
    const spokenApproval = readSpokenApproval(data["spokenApproval"]);
    return { ...prompt, kind: "approval", approvalId, toolName, args: record(data["args"]), ...(reason ? { reason } : {}), ...(spokenApproval ? { spokenApproval } : {}) };
  }
  if (type === "agent.input_needed" && inputId) {
    const choices = data["choices"];
    return { ...prompt, kind: "question", inputId, question: String(data["question"] ?? ""), ...(Array.isArray(choices) ? { choices: choices.map(String) } : {}) };
  }
  if (type === "agent.approval_pending" && approvalId) {
    const roles = data["approverRoles"];
    return { ...prompt, kind: "approver", approvalId, toolName, approverRoles: Array.isArray(roles) ? roles.map(String) : [] };
  }
  return type === "agent.user_input_pending" && inputId ? { ...prompt, kind: "card", inputId } : null;
}

/** Add one that was just put, after those that wait already. */
export function addPrompt(prompts: TurnPrompt[], prompt: TurnPrompt): TurnPrompt[] {
  return prompts.some((known) => promptId(known) === promptId(prompt)) ? prompts : [...prompts, prompt];
}

/**
 * What the gateway lists as waiting in one chat, or without `sessionId` for this person in all of
 * them, in place of what the page had. One it does not list is over, unless it was put after the list
 * was asked for (`askedAt`). One the page has already stays as it is: a card in front of the person
 * does not change under their hands.
 */
export function syncPrompts(prompts: TurnPrompt[], listed: TurnPrompt[], askedAt: number, sessionId?: string): TurnPrompt[] {
  const had = new Map(prompts.map((prompt) => [promptId(prompt), prompt]));
  const inList = new Set(listed.map(promptId));
  // Somebody else's, which an admin may answer for them, is listed with its chat alone.
  const covered = (prompt: TurnPrompt): boolean => (sessionId === undefined ? prompt.askedOf === undefined : prompt.sessionId === sessionId);
  return [
    ...prompts.filter((prompt) => !covered(prompt)),
    ...listed.map((prompt) => had.get(promptId(prompt)) ?? prompt),
    ...prompts.filter((prompt) => covered(prompt) && prompt.seenAt >= askedAt && !inList.has(promptId(prompt))),
  ];
}

/**
 * When the gateway should have stopped waiting for it, by this page's clock. For a page that is not told:
 * its socket is down, or its gateway keeps no list. The clock of one that slept ran on without the
 * gateway's timers, which still wait.
 */
const goneAt = (prompt: TurnPrompt): number => (prompt.deadline ?? Infinity) + EXPIRY_GRACE_MS;

export function withoutExpired(prompts: TurnPrompt[], now: number): TurnPrompt[] {
  return prompts.filter((prompt) => goneAt(prompt) > now);
}

/** When the next one goes that way; Infinity when none does. */
export function nextExpiry(prompts: TurnPrompt[]): number {
  return Math.min(...prompts.map(goneAt));
}
