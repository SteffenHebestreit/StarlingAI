/**
 * Request-scoped execution context (AsyncLocalStorage).
 *
 * Carries the authenticated user that owns the currently-executing tool call
 * across async boundaries WITHOUT threading it through every function signature.
 * Set by every entry point (a request, a turn, a tool call) from the identity it serves; read by
 * downstream clients (e.g. the mail-service HTTP client) to forward identity so shared
 * resources can be access-controlled per user.
 *
 * Undefined store / identity = single-user / auth-disabled mode (no scoping).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { UserInputChannel } from "../agent/user-input.js";
import type { SpokenTurn } from "../agent/spoken-turn.js";
import type { Stage, StageResults } from "../agent/stage.js";
import type { OutcomeRun } from "../agent/outcomes.js";
import type { Identity } from "./accounts.js";
import type { ApprovalPendingListener } from "../approval/routed.js";

export interface RequestContext {
  /**
   * Who owns this work, as one value: the username (or a principal's raw name) together with the
   * account id or the principal kind it belongs to. Always set and replaced whole, never assembled
   * from the fields of two identities: a userId paired with another identity's account would read
   * and write that account's storage (runtime/user-scope.ts segmentFor).
   */
  identity?: Identity;
  /**
   * Workspace visibility zone of the executing agent. "generated" confines file
   * tools to the working zones (generated/ + uploads/); "full" / undefined means
   * the whole workspace (runtime internals, core agents, gateway endpoints).
   */
  workspaceScope?: "full" | "generated";
  /**
   * A PRE-RESOLVED on-disk user-scope segment (already the exact `<base>/users/<segment>`
   * directory name). Set by background sweeps that enumerate existing per-user buckets so
   * userScopedDir targets that bucket VERBATIM instead of re-deriving it from a userId —
   * safeUserSegment is a lossy hash and must never be applied to its own output. Takes
   * precedence over the identity for user-scope path resolution.
   */
  userScopeSegment?: string;
  /**
   * The session this work belongs to — the main turn's session id, or a sub-agent's
   * own `sub:<parent>:<agent>:<ts>` id. Provider rows carry no session of their own
   * (both emitters passed only `{severity}`, so every `provider_model_call` row in the
   * audit store has `session_id` NULL and model calls cannot be joined to the turn or
   * agent that issued them). Set here so the emitters can read it ambiently.
   */
  sessionId?: string;
  /** Which agent is running: "main" for the orchestrator, else the sub-agent's name. */
  agentName?: string;
  /** Coarse origin of the work, for attributing provider rows: see {@link RequestCallSite}. */
  callSite?: RequestCallSite;
  /**
   * The interactive chat this work answers to, set by runTurn for a dashboard turn. It rides the
   * context rather than the ToolContext so every in-process delegation path (there are many, and
   * each builds its own options) hands it down without being touched; a surface with nobody to
   * ask simply never sets it. See agent/user-input-broker.ts.
   */
  userInput?: UserInputChannel;
  /**
   * The authenticated role of the person the work answers to (the JWT `role` claim, as the gateway
   * resolved it). Like `userInput`, it rides the context so every in-process delegation path
   * inherits it without per-call plumbing: a sub-agent's, a workflow step's and a nested turn's
   * tools see the same ToolContext.userRole as the turn that started them. Set by runTurn from the
   * session's role (a queued job's session holds its owner's live role), by AG-UI around its turn
   * and by the surfaces that run agents without a turn (A2A, MCP). Unset where nobody signed in
   * (a channel, a cron or webhook-key run, federation): the role-aware tools treat that as they
   * did before. Read by the role floor for agents that maintain the deployment
   * (agent/full-scope-agent-floor.ts), which reads the role of a run done for an account that
   * carries none from the account.
   */
  callerRole?: string;
  /**
   * The top-level turn this work belongs to, set by runTurn for every turn and inherited by
   * everything it runs; a gateway sets it around runTurn so its own clock and the runtime's name the
   * same turn. Human waits carry it, so a wait a stopped turn left open holds no clock of the next
   * turn on the session. Only interactive chat turns had an id to carry (userInput.turnId): an
   * AG-UI or --auto turn's waits named none and held every later turn (review of round 1, B #7).
   */
  turnId?: string;
  /**
   * The chat.send request id of the turn this work belongs to, set by runTurn from
   * RunTurnOptions.requestId and never inherited by a nested turn. Every history message the turn
   * writes carries it (AgentSession.addMessage), so a transcript entry names its own turn: the web
   * told turns apart by their text, and a second tab re-sending the same words left a message
   * "Queued" under the wrong one. Metadata only; the model never reads it.
   */
  chatRequestId?: string;
  /** The model's id for the tool call executing right now, set by executeTool, so a question the
   *  tool raises can be shown next to that call. */
  toolCallId?: string;
  /**
   * English name of the language the person wrote this turn in ("German"), when it can be told —
   * set by runTurn from the user's message (or, for a message with no language of its own, the
   * previous reply) and inherited by nested turns. Only FIXED text reads it: a status line or a
   * backstop message that no model writes. Model-written replies follow the reply-language rule
   * instead, which also honours a language the user asked for.
   */
  userMessageLanguage?: string;
  /**
   * What the person typed to open this turn (RunTurnOptions.userWords), set by runTurn and never
   * inherited: a nested turn's message is a workflow step the swarm wrote. Unset for a turn no person
   * opened (a /run scene, a scene worker, a workflow step), empty for a picture sent without text.
   * The reply-language line reads it, in the turn's prompt and in a forced synthesis: on a
   * conversation's first turn it names a language from these words only (reply-language.ts).
   */
  userWords?: string;
  /**
   * The person spoke this turn's message and hears the opening of its answer (RunTurnOptions.spoken),
   * set by runTurn and never inherited: what a workflow step or a sub-agent writes is not read aloud.
   * The turn's prompt and a forced synthesis read it (agent/spoken-turn.ts).
   */
  spoken?: SpokenTurn;
  /**
   * The person's interface has a stage beside the answer (RunTurnOptions.stage, agent/stage.ts), set by
   * runTurn and never inherited: only the turn's own assistant puts something there.
   */
  stage?: Stage;
  /**
   * What the tools of a turn with a stage returned, for it to show by reference. Inherited by every run
   * beneath the turn, whose results are noted here as well (tools/registry.ts executeTool).
   */
  stageResults?: StageResults;
  /**
   * The IANA time zone of the person's browser, sent with the message (chat.send `timeZone`). A
   * time of day they name is wall-clock time in it (runtime/user-time.ts). Absent on a channel, a
   * scheduled run and an older client: such a time is then taken as UTC, and said to be.
   */
  userTimeZone?: string;
  /**
   * The in-process sub-agent run doing this work: the task its own outcome records, the account it
   * runs for and how far it has got, for record_lesson. Attached by the run to its own context
   * (attachRequestOutcomeRun) before its first tool call, so a nested run replaces the parent's run
   * it inherits. Its tool calls carry it with the rest of the context, so two runs of one agent
   * started in the same millisecond, whose session ids are equal, each keep their own.
   */
  outcomeRun?: OutcomeRun;
  /**
   * The work is evaluation traffic (a turn on the "eval" channel, or nested in one): set by runTurn
   * and inherited by everything it runs, so a sub-agent of an eval turn keeps out of the learning
   * stores the live swarm reads (the outcome ledger and retrieval credit) like its turn does.
   */
  evalTraffic?: true;
  /**
   * Tells the person behind this turn that a tool call now waits for someone else's approval
   * (ToolContext.onApprovalPending). Set by runTurn from RunTurnOptions and inherited by the runs
   * it starts, so a specialist's routed approval reaches the chat that asked, at any depth.
   */
  onApprovalPending?: ApprovalPendingListener;
  /**
   * The signed-in person who sent the message this work answers, read when asked. Set by runTurn
   * from RunTurnOptions.sender (the chat socket, AG-UI) and inherited by every run the turn starts.
   * It is not always the session's owner: an admin may drive another account's chat, whose turn then
   * answers to that owner (agent/turn-role.ts). An approval policy decides on it (tools/registry.ts).
   * Unset where no signed-in person sent a message (a job, a channel, A2A, MCP).
   */
  sender?: () => TurnSender;
}

/** The signed-in person who sent a turn's message, as they are when asked (RequestContext.sender). */
export interface TurnSender {
  identity?: Identity;
  /** The role they hold at that moment; unset when it is not known or they no longer sign in. */
  role?: string;
}

/** Whether the active work is evaluation traffic (see RequestContext.evalTraffic). */
export function currentIsEvalTraffic(): boolean {
  return storage.getStore()?.evalTraffic === true;
}

/**
 * Coarse origin of a model call. Deliberately small and closed: it exists to make
 * `provider_model_call` rows groupable ("which calls were routing judges?"), not to
 * describe the call site precisely.
 */
export type RequestCallSite =
  | "main_turn"
  | "sub_agent"
  | "routing_tier"
  | "synthesis"
  | "qa"
  | "background"
  /** A prompt-cache warm-up: the warm-keeper between turns (agent/cache-warmer.ts), and a
   *  sub-agent's head re-warm after a long run (agent/sub-agent-head-rewarm.ts). On no turn's
   *  critical path; latency:report sets these rows apart. */
  | "cache_warm"
  /** The intent readout's post-turn shadow (agent/intent-shadow.ts): asked after the reply went out
   *  and aborted by the next turn, so it is on no turn's critical path either; latency:report
   *  sets these rows apart like the warm-ups. */
  | "intent_shadow"
  /** An image analysis call (tools/multimodal.ts analyzeImageBytes). */
  | "vision";

const storage = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with the given request context active for its entire async lifetime. */
export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** Convenience: the user that owns the active tool execution, if any. */
export function currentUserId(): string | undefined {
  return storage.getStore()?.identity?.userId;
}

/** The identity that owns the active work, if any. */
export function currentIdentity(): Identity | undefined {
  return storage.getStore()?.identity;
}

/** The authenticated role of the person the active work answers to, if any (RequestContext.callerRole). */
export function currentCallerRole(): string | undefined {
  return storage.getStore()?.callerRole;
}

/** Convenience: the workspace zone of the active tool execution, if any. */
export function currentWorkspaceScope(): "full" | "generated" | undefined {
  return storage.getStore()?.workspaceScope;
}

/** Convenience: a pre-resolved on-disk user-scope segment, if a sweep set one. */
export function currentUserScopeSegment(): string | undefined {
  return storage.getStore()?.userScopeSegment;
}

/**
 * The whole ambient context, for callers that need to EXTEND it rather than read one
 * field. Returns the live store object: treat it as read-only and spread it, never mutate
 * it (the sanctioned mutations are {@link attachRequestSessionId} and
 * {@link attachRequestOutcomeRun}).
 */
export function currentRequestContext(): Readonly<RequestContext> | undefined {
  return storage.getStore();
}

/** The session that owns the active work (main turn or sub-agent run), if any. */
export function currentSessionId(): string | undefined {
  return storage.getStore()?.sessionId;
}

/** The chat.send request id of the turn doing the active work, if a chat started it. */
export function currentChatRequestId(): string | undefined {
  return storage.getStore()?.chatRequestId;
}

/** The agent running the active work ("main" for the orchestrator), if any. */
export function currentAgentName(): string | undefined {
  return storage.getStore()?.agentName;
}

/** The coarse origin of the active work, if any. */
export function currentCallSite(): RequestCallSite | undefined {
  return storage.getStore()?.callSite;
}

/**
 * Attribution for an audit row emitted from ambient context.
 *
 * `sessionId` goes in the row's identity column (so it joins to the turn); the other
 * two are data fields. Returns empty objects when no context is active, so a caller
 * can spread both unconditionally.
 */
export function currentCallAttribution(): {
  opts: { sessionId?: string };
  data: { agentName?: string; callSite?: RequestCallSite };
} {
  const store = storage.getStore();
  return {
    opts: store?.sessionId ? { sessionId: store.sessionId } : {},
    data: {
      ...(store?.agentName ? { agentName: store.agentName } : {}),
      ...(store?.callSite ? { callSite: store.callSite } : {}),
    },
  };
}

/**
 * Attach a session id to the ALREADY-ACTIVE context.
 *
 * A sub-agent's session id is derived inside its run (it embeds a timestamp), after the
 * context that must carry it has been established. The store is a plain object held by
 * AsyncLocalStorage, so mutating it in place is visible to everything running inside the
 * same `runWithRequestContext` — no second wrapper, no re-entry. No-op when no context is
 * active or when an id is already set (a nested run establishes its own store first).
 */
export function attachRequestSessionId(sessionId: string): void {
  const store = storage.getStore();
  if (store && !store.sessionId) store.sessionId = sessionId;
}

/**
 * Attach the running sub-agent run to the ALREADY-ACTIVE context, the run's own (established by
 * runSubAgentWithStats): its counters exist only inside the run. No-op when no context is active.
 */
export function attachRequestOutcomeRun(run: OutcomeRun): void {
  const store = storage.getStore();
  if (store) store.outcomeRun = run;
}

/** The in-process sub-agent run doing the active work, if any. */
export function currentOutcomeRun(): OutcomeRun | undefined {
  return storage.getStore()?.outcomeRun;
}

/**
 * Run `fn` under a child context that inherits the ambient identity and overrides only
 * the attribution fields. Used by call sites that want their provider rows labelled
 * (a routing-tier judge, a synthesis call) without disturbing user/workspace scoping.
 */
export function runWithCallAttribution<T>(
  attribution: { agentName?: string; callSite?: RequestCallSite; sessionId?: string },
  fn: () => T,
): T {
  const store = storage.getStore();
  return storage.run({ ...(store ?? {}), ...attribution }, fn);
}
