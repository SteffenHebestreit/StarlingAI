/**
 * What a running chat turn waits for from a person: its approval cards, its ask_user questions, and
 * the notices that a call waits for somebody else's approval. One registry for the process.
 *
 * Each used to be held by the one WebSocket connection the message had come over, and sent to it
 * alone. A turn outlives that connection: the page is reloaded, the network drops, a new version is
 * installed. In session 2cb4f4db the page had reloaded two seconds after the message was sent, so
 * what the run asked a minute later went to a closed socket: nobody saw it, it ran out after five
 * minutes, and the reloaded page went on saying that the work was under way. Now it belongs to the
 * turn:
 *
 * - It goes to every page of the person it waits for, whichever chat the page shows: the one the
 *   message came from may be gone, or its connection dead without the gateway knowing. One that
 *   connects later gets the list (hello-ok).
 * - Somebody else who may answer, an admin, hears of it on the pages that have the chat, and whose it
 *   is (`askedOf`). session.get lists what waits in the chat for either.
 * - Any of those pages answers it, once, and every page it was handed to is told how it ended.
 * - It ends with its answer, at its own deadline, with the run that asked, or with the turn: its end,
 *   a Stop, a message that replaces it. A socket that closes ends nothing.
 *
 * A structured question (agent.user_input_needed) is the broker's: its card, for the pages of its chat,
 * its answer and its end. That it waits is told here, to the same pages as of the others.
 */
import { randomUUID } from "node:crypto";
import { endControlUnlessOwn } from "../agent/linked-computers/control.js";
import { ANY_CHAT, callerMayAnswer, userInputBroker, type UserInputCaller } from "../agent/user-input-broker.js";
import type { UserInputNeededEvent } from "../agent/user-input.js";
import type { ApprovalPendingEvent, ApprovalPendingOutcome } from "../approval/routed.js";
import { ApprovalWithdrawn, cancelPendingApproval } from "../approval/store.js";
import { logAudit } from "../audit/logger.js";
import { getConfig } from "../config/loader.js";
import { WantedDifferently } from "../guardrails/spoken-approval.js";
import { childLogger } from "../logger.js";
import type { Identity } from "../runtime/accounts.js";
import { multiUserAuthActive, ownsRecord, recordHasOwner } from "../runtime/user-scope.js";
import type { ApprovalRequest } from "../tools/registry.js";
import { authorizeRpc } from "./rpc-policy.js";

const log = childLogger("gateway:turn-prompts");

export interface PromptEvent {
  type: string;
  data: Record<string, unknown>;
}

/** The connection an answer came over, and who is behind it. */
export interface PromptResponder {
  connId: string;
  caller: UserInputCaller;
}

export interface PromptTurn {
  /** The chat. */
  sessionId: string;
  /** The connection the message came over. It may answer all its turn asks, as it always could. */
  connId: string;
  /** Whose chat it is. */
  owner?: Identity;
  /** Who sent the message. */
  sender?: Identity;
}

export interface ApprovalAnswer {
  approved: boolean;
  /** Said, not clicked. */
  spoken: boolean;
  /** A no that comes with what is to be different, in a message of its own. */
  differently: boolean;
}

type ApprovalOutcome = "approved" | "denied" | "timeout" | "cancelled";

interface TurnState extends PromptTurn {
  /** Aborted when its chat is stopped or closed for good (stopSession): what it asks from then on is
   *  not asked. */
  closed: AbortController;
}

interface OpenPromptBase {
  turnId: string;
  turn: TurnState;
  /** As it was announced, for a page that loads the chat later. */
  event: PromptEvent;
  /** Its yes is credited to the person who sent the message: nobody else may give it. */
  senderOnly: boolean;
  /** The pages it was handed to, by their connection, and whether as their person's own (isAsked). */
  shownOn: Map<string, boolean>;
  /** End it without an answer: with its turn, or with the run that asked. */
  withdraw: () => void;
}

type OpenPrompt = OpenPromptBase & (
  | { kind: "approval"; toolName: string; bySpeech: boolean; decide: (answer: ApprovalAnswer, by: PromptResponder) => void }
  | { kind: "question"; answer: (text: string, by: PromptResponder) => void }
  | { kind: "card" }
  | { kind: "notice" }
);

/** The method an answer comes with; a notice has none. */
const ANSWERED_BY = { approval: "approval.respond", question: "input.respond", card: "userInput.respond" } as const;

function formatWait(timeoutMs: number): string {
  if (timeoutMs % 60_000 === 0) return `${timeoutMs / 60_000} min`;
  return `${Math.round(timeoutMs / 1000)} s`;
}

/** Calls `stop` when the run that asks is stopped: its specialist, its plan step, its mission. The
 *  function it returns takes that back. */
function whenStopped(signal: AbortSignal | undefined, stop: () => void): () => void {
  signal?.addEventListener("abort", stop, { once: true });
  return () => signal?.removeEventListener("abort", stop);
}

class TurnPrompts {
  private readonly turns = new Map<string, TurnState>();
  private readonly open = new Map<string, OpenPrompt>();

  constructor() {
    userInputBroker.onRequest((event) => {
      if (event.type === "agent.user_input_needed") {
        this.announceCard(event.data);
        return;
      }
      const prompt = this.open.get(event.data.inputId);
      if (prompt?.kind !== "card") return;
      this.open.delete(event.data.inputId);
      this.sayEnded(prompt, { type: event.type, data: { ...event.data } });
    });
  }

  /**
   * A turn that may ask. What any other turn asks, one that has ended included, is withdrawn at once.
   * Returns a signal that is aborted when its chat closes under it (stopSession), for what it asks
   * elsewhere: on a scene's approval channel.
   */
  openTurn(turnId: string, turn: PromptTurn): AbortSignal {
    const closed = new AbortController();
    this.turns.set(turnId, { ...turn, closed });
    return closed.signal;
  }

  /** The turn ended, was stopped or replaced, or ran out of time: what it still waits for is withdrawn. */
  closeTurn(turnId: string): void {
    this.turns.delete(turnId);
    this.withdrawWhere((prompt) => prompt.turnId === turnId);
  }

  /**
   * The chat is archived or deleted, or its owner's account has ended, and nobody can open it to answer;
   * or it is stopped the hard way. Its turn asks nothing more, structured questions included. A
   * graceful stop is not this: it withdraws what the stopped run asked (untilRunStops), and the turn
   * that goes on, or builds from what it has, may ask again.
   */
  stopSession(sessionId: string): void {
    userInputBroker.stopRoot(sessionId);
    for (const turn of this.turns.values()) {
      if (turn.sessionId === sessionId) turn.closed.abort();
    }
    this.withdrawWhere((prompt) => prompt.turn.sessionId === sessionId);
  }

  /**
   * Put an approval card to the person and wait for them. Resolves on their yes; rejects with what
   * the model is to read otherwise: declined, wanted differently, run out, or withdrawn with the turn.
   */
  requestApproval(
    turnId: string,
    call: { toolName: string; args: Record<string, unknown>; timeoutMs: number; request?: ApprovalRequest },
  ): Promise<boolean> {
    const { toolName, args, timeoutMs, request } = call;
    const turn = this.askingTurn(turnId);
    if (!turn || request?.signal?.aborted) return Promise.reject(new ApprovalWithdrawn(toolName));

    const approvalId = randomUUID();
    const askedAt = Date.now();
    const audited = { approvalId, toolName, kind: "card" };
    return new Promise<boolean>((resolve, reject) => {
      const end = (outcome: ApprovalOutcome, answer?: ApprovalAnswer, by?: PromptResponder): void => {
        if (!this.open.delete(approvalId)) return;
        clearTimeout(timer);
        forgetRun();
        if (outcome === "timeout") log.warn({ approvalId, toolName, sessionId: turn.sessionId }, "Approval timed out — denying");
        this.sayEnded(prompt, { type: "agent.approval_resolved", data: { requestId: turnId, sessionId: turn.sessionId, approvalId, outcome } });
        logAudit("approval_resolved", {
          ...audited,
          outcome,
          waitedMs: Date.now() - askedAt,
          ...(answer?.spoken ? { spoken: true } : {}),
          ...(answer?.differently ? { differently: true } : {}),
        }, {
          sessionId: turn.sessionId,
          ...(by?.caller.userId ? { userId: by.caller.userId } : {}),
          severity: outcome === "timeout" ? "warn" : "info",
        });
        if (outcome === "approved") resolve(true);
        else if (outcome === "timeout") reject(new Error(`Tool '${toolName}' approval timed out (no response within ${formatWait(timeoutMs)})`));
        else if (outcome === "cancelled") reject(new ApprovalWithdrawn(toolName));
        else reject(answer?.differently ? new WantedDifferently() : new Error("Tool approval explicitly denied by user"));
      };
      const timer = setTimeout(() => end("timeout"), timeoutMs);
      const forgetRun = whenStopped(request?.signal, () => end("cancelled"));
      const prompt: OpenPrompt = {
        kind: "approval",
        turnId,
        turn,
        event: {
          type: "agent.approval_needed",
          // `reason`: why a step the tool alone would not ask about is asked (the consent check), or the
          // same one again (its last try failed).
          // `spokenApproval`: what to read aloud, where a spoken yes may answer.
          data: {
            requestId: turnId, sessionId: turn.sessionId, toolName, args, approvalId, timeoutMs,
            expiresAt: new Date(askedAt + timeoutMs).toISOString(),
            ...(request?.reason ? { reason: request.reason } : {}),
            ...(request?.spokenApproval ? { spokenApproval: request.spokenApproval } : {}),
          },
        },
        senderOnly: request?.creditsSender !== undefined,
        shownOn: new Map(),
        toolName,
        bySpeech: request?.spokenApproval !== undefined,
        decide: (answer, by) => {
          request?.creditsSender?.(by.caller.role);
          end(answer.approved ? "approved" : "denied", answer, by);
        },
        withdraw: () => end("cancelled"),
      };
      this.open.set(approvalId, prompt);
      const pages = this.announce(prompt);
      // No arguments: they can hold anything the call is about, and the audit outlives the question.
      logAudit("approval_requested", { ...audited, timeoutMs, pages }, { sessionId: turn.sessionId, severity: "info" });
    });
  }

  /** Put an ask_user question to the person. Without an answer, "", which the tool words for the model. */
  requestAnswer(
    turnId: string,
    asked: { question: string; choices?: string[]; timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const { question, choices, timeoutMs, signal } = asked;
    const turn = this.askingTurn(turnId);
    if (!turn || signal?.aborted) return Promise.resolve("");

    const inputId = randomUUID();
    const askedAt = Date.now();
    const audited = { inputId, kind: "ask_user" };
    return new Promise<string>((resolve) => {
      const end = (outcome: "answered" | "timeout" | "cancelled", text = "", by?: PromptResponder): void => {
        if (!this.open.delete(inputId)) return;
        clearTimeout(timer);
        forgetRun();
        if (outcome === "timeout") log.warn({ inputId, sessionId: turn.sessionId }, "User input timed out — returning empty string");
        this.sayEnded(prompt, { type: "agent.input_resolved", data: { requestId: turnId, sessionId: turn.sessionId, inputId, outcome } });
        logAudit("user_input_resolved", { ...audited, outcome, waitedMs: Date.now() - askedAt }, {
          sessionId: turn.sessionId,
          ...(by?.caller.userId ? { userId: by.caller.userId } : {}),
          severity: "info",
        });
        resolve(text);
      };
      const timer = setTimeout(() => end("timeout"), timeoutMs);
      const forgetRun = whenStopped(signal, () => end("cancelled"));
      const prompt: OpenPrompt = {
        kind: "question",
        turnId,
        turn,
        event: {
          type: "agent.input_needed",
          // The deadline travels with the question, as it does for approvals, so the card can count
          // down and close itself instead of outliving the wait.
          data: {
            requestId: turnId, sessionId: turn.sessionId, inputId, question, choices, timeoutMs,
            expiresAt: new Date(askedAt + timeoutMs).toISOString(),
          },
        },
        senderOnly: false,
        shownOn: new Map(),
        answer: (text, by) => end("answered", text, by),
        withdraw: () => end("cancelled"),
      };
      this.open.set(inputId, prompt);
      const pages = this.announce(prompt);
      logAudit("user_input_requested", { ...audited, timeoutMs, pages }, { sessionId: turn.sessionId, severity: "info" });
    });
  }

  /**
   * Say that a call waits for somebody else's approval (approval/routed.ts): with nothing to answer,
   * until the returned function is told how that ended. A Stop withdraws the request it stands for.
   */
  announceRouted(turnId: string, pending: ApprovalPendingEvent): (outcome: ApprovalPendingOutcome) => void {
    const { approvalId, toolName, approverRoles, distinctApprover, expiresAt } = pending;
    const withdraw = (): void => { cancelPendingApproval(approvalId); };
    const turn = this.askingTurn(turnId);
    if (!turn) {
      withdraw();
      return () => {};
    }
    const prompt: OpenPrompt = {
      kind: "notice",
      turnId,
      turn,
      event: {
        type: "agent.approval_pending",
        data: {
          requestId: turnId, sessionId: turn.sessionId, approvalId, toolName, approverRoles, distinctApprover,
          timeoutMs: Math.max(0, Date.parse(expiresAt) - Date.now()), expiresAt,
        },
      },
      senderOnly: false,
      shownOn: new Map(),
      withdraw,
    };
    this.open.set(approvalId, prompt);
    this.announce(prompt);
    return (outcome) => {
      if (!this.open.delete(approvalId)) return;
      this.sayEnded(prompt, { type: "agent.approval_resolved", data: { requestId: turnId, sessionId: turn.sessionId, approvalId, outcome } });
    };
  }

  /** Say that a structured question waits, without what its card shows: the pages of its chat have that. */
  private announceCard(needed: UserInputNeededEvent): void {
    const turn = this.askingTurn(needed.requestId);
    if (!turn) return;
    const prompt: OpenPrompt = {
      kind: "card",
      turnId: needed.requestId,
      turn,
      // Read each time it is sent: its deadline moves.
      get event() {
        const { payload: _shownOnTheCard, ...waiting } = needed;
        return { type: "agent.user_input_pending", data: waiting };
      },
      senderOnly: false,
      shownOn: new Map(),
      // The broker ends it, with the run or the turn that asked.
      withdraw: () => {},
    };
    this.open.set(needed.inputId, prompt);
    this.announce(prompt);
  }

  /** A person's answer to an approval card. "expired" as well for one the caller may not answer: the
   *  reply must not confirm that it exists. */
  respondApproval(approvalId: string, answer: ApprovalAnswer, by: PromptResponder): "taken" | "needs_click" | "expired" {
    const prompt = this.openFor(approvalId, by);
    if (prompt?.kind !== "approval") return "expired";
    if (answer.approved && answer.spoken && !prompt.bySpeech) {
      logAudit("approval_resolved", { approvalId, toolName: prompt.toolName, kind: "card", outcome: "needs_click", spoken: true }, {
        sessionId: prompt.turn.sessionId,
        severity: "warn",
      });
      return "needs_click";
    }
    prompt.decide(answer, by);
    return "taken";
  }

  /** A person's answer to an ask_user question; "expired" as for respondApproval. */
  respondAnswer(inputId: string, text: string, by: PromptResponder): "taken" | "expired" {
    const prompt = this.openFor(inputId, by);
    if (prompt?.kind !== "question") return "expired";
    endControlUnlessOwn(by.caller.identity, prompt.turn.sessionId);
    prompt.answer(text, by);
    return "taken";
  }

  /** What the chat waits for from this caller, oldest first, each as the event that announced it. */
  listOpen(sessionId: string, by: PromptResponder): PromptEvent[] {
    return this.openFrom(by).filter((prompt) => prompt.turn.sessionId === sessionId).map((prompt) => this.showTo(prompt, by));
  }

  /** What waits for this person in any chat, and not what they may answer for others. */
  listAsked(by: PromptResponder): PromptEvent[] {
    return this.openFrom(by).filter((prompt) => this.isAsked(prompt, by.connId, by.caller)).map((prompt) => this.showTo(prompt, by));
  }

  private openFrom({ connId, caller }: PromptResponder): OpenPrompt[] {
    return [...this.open.values()].filter((prompt) => this.mayAnswer(prompt, connId, caller));
  }

  private askingTurn(turnId: string): TurnState | undefined {
    const turn = this.turns.get(turnId);
    return turn && !turn.closed.signal.aborted ? turn : undefined;
  }

  private withdrawWhere(match: (prompt: OpenPrompt) => boolean): void {
    for (const prompt of [...this.open.values()].filter(match)) prompt.withdraw();
  }

  /** An open prompt the responder may answer; one they may not is audited like the broker's. */
  private openFor(id: string, by: PromptResponder): OpenPrompt | undefined {
    const prompt = this.open.get(id);
    if (!prompt || this.mayAnswer(prompt, by.connId, by.caller)) return prompt;
    logAudit("rbac_denied", { surface: "turn_prompt", id, ...(by.caller.userId ? { username: by.caller.userId } : {}) }, {
      sessionId: prompt.turn.sessionId,
      ...(by.caller.userId ? { userId: by.caller.userId } : {}),
      severity: "warn",
    });
    return undefined;
  }

  /**
   * The connection the message came over; else who may answer for the chat (callerMayAnswer), and in
   * a chat that names no owner the person who sent the message, or an admin. Not on a page whose role
   * may not send the answer, a viewer's. A yes that is credited to the sender is theirs alone, from
   * any of their pages.
   */
  private mayAnswer({ turn, kind, senderOnly }: OpenPrompt, connId: string, caller: UserInputCaller | undefined): boolean {
    if (connId === turn.connId) return true;
    if (!caller) return false;
    if (kind !== "notice" && !authorizeRpc(ANSWERED_BY[kind], caller.role, getConfig().auth?.enabled === true).allowed) return false;
    if (senderOnly && recordHasOwner(turn.sender)) return ownsRecord(caller.identity, turn.sender);
    return callerMayAnswer(recordHasOwner(turn.owner) ? turn.owner : turn.sender, caller);
  }

  /** Whether it is the caller's own to answer: they sent the message, or it is their chat. If not,
   *  they are an admin who may answer for that person. */
  private isAsked({ turn }: OpenPrompt, connId: string, caller: UserInputCaller | undefined): boolean {
    if (connId === turn.connId) return true;
    const asked = [turn.sender, turn.owner].filter(recordHasOwner);
    // Nobody is named: the one operator's. Among several accounts, nobody's own.
    if (asked.length === 0) return !multiUserAuthActive();
    return asked.some((person) => ownsRecord(caller?.identity, person));
  }

  /** Who waits for the answer: the person who sent the message, where the turn names one. */
  private askedOf({ turn }: OpenPrompt): Identity | undefined {
    return recordHasOwner(turn.sender) ? turn.sender : turn.owner;
  }

  private forSomebodyElse(prompt: OpenPrompt, event: PromptEvent): PromptEvent {
    return { ...event, data: { ...event.data, askedOf: this.askedOf(prompt)?.userId ?? "" } };
  }

  /** Hand the prompt to the caller's page, in a list it asked for. */
  private showTo(prompt: OpenPrompt, { connId, caller }: PromptResponder): PromptEvent {
    const own = this.isAsked(prompt, connId, caller);
    prompt.shownOn.set(connId, own);
    return own ? prompt.event : this.forSomebodyElse(prompt, prompt.event);
  }

  /**
   * To the pages that may answer: all of the person's own (isAsked), and of anybody else's those that
   * have the chat. Returns how many of the person's own took it.
   */
  private announce(prompt: OpenPrompt): number {
    const send = (chat: string, own: boolean, event: PromptEvent): number => userInputBroker.sendTo(chat, event, (connId, caller) => {
      if (this.isAsked(prompt, connId, caller) !== own || !this.mayAnswer(prompt, connId, caller)) return false;
      prompt.shownOn.set(connId, own);
      return true;
    });
    send(prompt.turn.sessionId, false, this.forSomebodyElse(prompt, prompt.event));
    return send(ANY_CHAT, true, prompt.event);
  }

  /** To every page it was handed to, one whose role lets it answer no longer included: it shows it still. */
  private sayEnded(prompt: OpenPrompt, event: PromptEvent): void {
    const { kind, turn, shownOn } = prompt;
    const send = (own: boolean, sent: PromptEvent): number => userInputBroker.sendTo(ANY_CHAT, sent, (connId) =>
      // How a structured question ended, the broker tells the pages of its chat itself.
      shownOn.get(connId) === own && !(kind === "card" && userInputBroker.hasSink(turn.sessionId, connId)));
    send(true, event);
    send(false, this.forSomebodyElse(prompt, event));
  }
}

export const turnPrompts = new TurnPrompts();
