/**
 * WebSocket RPC protocol handler.
 * Protocol: connect → hello-ok → req/res pairs + event streams
 */
import type WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { subAgentHeartbeat, subAgentProgressStatus } from "./sub-agent-progress-status.js";
import {
  archiveSession,
  createSession,
  deleteSession,
  describeMissingSession,
  getAllSessions,
  getSession,
  getSessionRecord,
  getSessionTranscript,
  resolveSession,
  listSessions,
} from "../agent/session.js";
import type { AgentSession, SessionTranscriptAttachment, SessionTranscriptMessage, SessionSummary } from "../agent/session.js";
import { callerIdentity, revalidateAuthenticatedUser, roleRank, singleOperatorRole, type AuthenticatedUser } from "./auth.js";
import { ownsRecord, principalIdentity, recordHasOwner, segmentFor } from "../runtime/user-scope.js";
import type { Identity } from "../runtime/accounts.js";
import { trackAccountConnection, type AccountConnection } from "./account-connections.js";
import { decideRoutePolicyChain, routePolicyChain } from "./route-policies.js";
import {
  callerMayStopComputerSession,
  callerMayUseComputerSession,
  callerMayUseSession,
  computerSessionsVisibleTo,
  visibleSessionsFor,
} from "./session-route-access.js";
import type { AuditEvent } from "../audit/schema.js";
import { runTurn, buildTimeoutDeliveryMessage } from "../agent/runtime.js";
import { extendDeadlineForDelegationWait, resolveDelegationWaitCeilingMs } from "../agent/delegation-budget.js";
import { resolveEffortProfile, resolveEffortTier } from "../runtime/effort-context.js";
import { parseOverrideFlags } from "./override-flags.js";
import { allowedRpcMethods, authorizeRpc } from "./rpc-policy.js";
import { autoApproveMinRole, mayAutoApprove } from "./auto-approve-policy.js";
import { TRUSTED_WORKFLOW_CHANNELS } from "../agent/turn-prepare.js";
import type { EffortTier } from "../config/schema.js";
import { listAllScenes, type SceneSummary } from "../credentials/scenes.js";
import { routeSceneStepsToChannel } from "../approval/index.js";
import { createJob } from "../agent/jobs.js";
import { getJobDefinition, listAllJobs, resolveJobSteps } from "../credentials/jobs.js";
import { subscribeToAudit, logAudit } from "../audit/logger.js";
import { owningChatSessionId } from "../agent/session-ids.js";
import { childLogger } from "../logger.js";
import { getConfig } from "../config/loader.js";
import type { InterventionNotice } from "../agent/interventions.js";
import { computerSessionManager } from "../agent/computer-session.js";
import { notificationForCaller, subscribeToNotifications } from "../runtime/notifications.js";
import { requesterApprovalCallback } from "../approval/routed.js";
import { validTimeZone } from "../runtime/user-time.js";
import { captureComputerSessionSnapshot } from "../agent/computer-adapters/runtime.js";
import { resolveSessionWorkspaceOverride } from "./session-workspace.js";
import { WantedDifferently } from "../guardrails/spoken-approval.js";
import type { ApprovalRequest } from "../tools/registry.js";
import { jobTaskParams, screenWorkflowParams, templateParamNames, workflowParamRefusalMessage } from "../guardrails/workflow-params.js";
import { longRunningGenerationManager } from "../agent/long-running-generation.js";
import { turnSteeringManager, unconsumedSteeringOf, type SteeringMessage } from "../agent/turn-steering.js";
import { HUMAN_WAIT_RECHECK_MS, trackHumanWaits, userInputBroker, type UserInputCaller } from "../agent/user-input-broker.js";
import { clampUserInputTimeoutMs } from "../agent/user-input.js";
import { typedUserWords } from "../agent/delegation-user-words.js";
import { readSpokenTurn } from "../agent/spoken-turn.js";
import { isKnownAgentName } from "../agent/directive-agent.js";
import { catalogAgentRunRefusal } from "../agent/full-scope-agent-floor.js";
import { liveSessionOwnerRole } from "../agent/turn-role.js";
import { currentRequestContext, runWithRequestContext, type TurnSender } from "../runtime/request-context.js";

/**
 * How often the gateway turn watchdog re-checks a turn it has suspended for an operator
 * unbounded grant. Re-arming rather than cancelling means the watchdog comes back if the
 * grant is ever cleared, so a grant cannot silently disarm the turn deadline forever.
 */
const GRANTED_TURN_RECHECK_MS = 60_000;
/** How long a quiet turn may sit before the gateway watchdog stops deferring to it. */
const TURN_LIVENESS_RECHECK_MS = 300_000;
/** Absolute ceiling, so a turn that chatters without finishing cannot defer forever. */
const MAX_GATEWAY_TURN_MS = 86_400_000;

const log = childLogger("gateway:rpc");

/**
 * Every chat turn this process is running, by request id, whichever connection started it — and
 * the newest one of each session. A connection's own maps die with its socket while its turns run
 * on (close() keeps them for recovery), so a reloaded page or a second tab could not stop the turn,
 * could not tell which turn was running, and its next message started a second turn beside the
 * first on one history (review #2, #7, #15, #38).
 */
interface LiveChatTurn {
  requestId: string;
  sessionId: string;
  startedAt: number;
  /** Aborted once the turn is stopped, superseded or timed out; it may still be unwinding. */
  signal: AbortSignal;
  /** Stop it as chat.cancel on its own connection does; false when it was already stopped. */
  abort: () => boolean;
}
const liveChatTurns = new Map<string, LiveChatTurn>();
const liveChatTurnBySession = new Map<string, string>();

/**
 * A client's chat.send request id is taken only in this shape: the web's ids, UUIDs and the like.
 * The id is saved on every history message the turn writes, and with no limit a client could have
 * any string stored again and again (turn-ids review, INFO 3).
 */
const CHAT_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A session.create channel is taken only in this shape: the web's "webchat", the e2e harness's
 * "eval", AG-UI's "webchat:agui" and the like. It is stored on the session and named in its audit
 * records and exports, and it was taken verbatim, any string of any length.
 */
const SESSION_CHANNEL_RE = /^[A-Za-z0-9:_.-]{1,64}$/;

/** A refused RPC call is audited at most once per connection, method and this window. */
const RBAC_DENIED_AUDIT_WINDOW_MS = 60_000;

/**
 * Turns that ended here lately, by request id, so a Stop that arrives just after can say "that turn
 * is over" rather than "no such turn". The web stops a turn it followed after a reload by its session
 * when chat.cancel does not know it; told nothing more than `cancelled: false`, it also did that for
 * a turn that had just finished, and the session route stopped the turn that had replaced it (review
 * of round 1, B #3).
 */
const ENDED_TURN_MEMORY_MS = 10 * 60_000;
const MAX_ENDED_TURNS = 1_000;
const endedChatTurns = new Map<string, { sessionId: string; endedAt: number }>();

function rememberEndedChatTurn(requestId: string, sessionId: string): void {
  const now = Date.now();
  for (const [id, ended] of endedChatTurns) {
    if (now - ended.endedAt <= ENDED_TURN_MEMORY_MS && endedChatTurns.size < MAX_ENDED_TURNS) break;
    endedChatTurns.delete(id);
  }
  endedChatTurns.delete(requestId);
  endedChatTurns.set(requestId, { sessionId, endedAt: now });
}

/** The session of a turn that is running here or ended here lately. */
function knownChatTurnSession(requestId: string): string | undefined {
  const live = liveChatTurns.get(requestId);
  if (live) return live.sessionId;
  const ended = endedChatTurns.get(requestId);
  return ended && Date.now() - ended.endedAt <= ENDED_TURN_MEMORY_MS ? ended.sessionId : undefined;
}

/** The session's running turn; one already stopped and still unwinding does not count. */
function liveChatTurnOf(sessionId: string): LiveChatTurn | undefined {
  const requestId = liveChatTurnBySession.get(sessionId);
  const turn = requestId ? liveChatTurns.get(requestId) : undefined;
  return turn && !turn.signal.aborted ? turn : undefined;
}

export interface SteerReply {
  steered: boolean;
  active: boolean;
  id?: string;
  activeTurnRequestId?: string;
  /** On a refusal: another turn took the session from the one the message was typed into. */
  replaced?: true;
  /** With replaced: that turn's chat.send id, when a chat turn took it. */
  replacedBy?: string;
  error?: string;
}

/**
 * Queue a message sent into a running turn (POST /api/sessions/:sessionId/steer). With the request
 * id of the turn it was typed into, only that turn takes it: a page still showing a turn another
 * tab had replaced steered the replacement, so its message belonged to a turn the page never ran
 * and stayed "Queued" there. The refusal names the running turn the way session.get does, so the
 * page can follow that one instead, and the turn that replaced the typed-into one, if one did: with
 * no turn running, a page could not tell a replaced turn from one that ended, and sent the message
 * on by itself as a new turn (turn-ids review, LOW 2).
 */
export function steerChatTurn(sessionId: string, message: string, clientMessageId?: string, requestId?: string): SteerReply {
  const queued = turnSteeringManager.enqueue(sessionId, message, clientMessageId, requestId);
  if (!queued.otherTurn) return { steered: queued.queued, active: queued.active, ...(queued.id ? { id: queued.id } : {}) };
  const live = liveChatTurnOf(sessionId);
  return {
    steered: false,
    active: queued.active || live !== undefined,
    ...(live ? { activeTurnRequestId: live.requestId } : {}),
    ...(queued.replaced ? { replaced: true as const } : {}),
    ...(queued.replacedBy ? { replacedBy: queued.replacedBy } : {}),
    error: "The turn this was typed into has ended.",
  };
}

/**
 * The text the transcript will show for the part of the turn before a steering cut: the merged
 * assistant entry just ahead of the messages that cut it, or "" when that part wrote none. The
 * client used to take it from its own stream buffer, which holds only an unvalidated iteration-0
 * draft — often empty while the saved part has text, sometimes a draft a guard threw away that no
 * reload shows (review #9). An entry another turn wrote is passed over, as the transcript's own
 * split does: a turn this one replaced, still unwinding, can write just ahead of the cut, and its
 * words showed as this turn's (turn-ids review, LOW 1).
 */
function steeringSegmentText(transcript: readonly SessionTranscriptMessage[], consumedIds: ReadonlySet<string>, requestId: string): string {
  const passOver = (entry: SessionTranscriptMessage): boolean =>
    (entry.midTurn === true && consumedIds.has(entry.steeringId ?? ""))
    || (entry.requestId !== undefined && entry.requestId !== requestId);
  let index = transcript.length - 1;
  while (index >= 0 && passOver(transcript[index]!)) index -= 1;
  const before = transcript[index];
  return before?.role === "assistant" ? before.content : "";
}

function formatApprovalTimeout(timeoutMs: number): string {
  if (timeoutMs % 60_000 === 0) return `${timeoutMs / 60_000} min`;
  return `${Math.round(timeoutMs / 1000)} s`;
}

export type RpcMethod =
  | "chat.send"
  | "chat.cancel"
  | "session.create"
  | "session.end"
  | "session.get"
  | "session.list"
  | "session.archive"
  | "session.delete"
  | "session.reset"
  | "session.rewind"
  | "session.updateSettings"
  | "audit.subscribe"
  | "audit.unsubscribe"
  | "notifications.subscribe"
  | "notifications.unsubscribe"
  | "gateway.status"
  | "scenes.list"
  | "jobs.list"
  | "approval.respond"
  | "input.respond"
  | "userInput.respond"
  | "userInput.hold"
  | "userInput.preview"
  | "computer.list_sessions"
  | "computer.emergency_stop"
  | "computer.heartbeat"
  | "computer.request_screenshot";

interface RpcRequest {
  id: string;
  method: RpcMethod;
  params?: Record<string, unknown>;
}

interface RpcResponse {
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: string;
}

interface GatewayEvent {
  type: string;
  data: unknown;
}

interface PendingApproval {
  /** The turn (chat.send requestId) that armed this prompt, so a turn timeout can drain only its own. */
  requestId: string;
  sessionId: string;
  toolName: string;
  /** A spoken yes may give it (guardrails/spoken-approval.ts). */
  bySpeech: boolean;
  resolve: (approved: boolean) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface PendingInputRequest {
  requestId: string;
  resolve: (answer: string) => void;
  timeout: ReturnType<typeof setTimeout>;
}

const TURN_TIMEOUT_SYNTHESIS_GRACE_MS = 65_000;

interface RpcConnectionCloseOptions {
  abortInFlightTurns?: boolean;
}

function normalizeChatAttachmentMetadata(raw: unknown): SessionTranscriptAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;

  const attachments = raw.flatMap((entry): SessionTranscriptAttachment[] => {
    if (!entry || typeof entry !== "object") return [];
    const source = entry as Record<string, unknown>;
    const filename = typeof source["filename"] === "string" ? source["filename"].trim() : "";
    if (!filename) return [];

    const attachment: SessionTranscriptAttachment = { filename };
    if (typeof source["relativePath"] === "string" && source["relativePath"].trim()) attachment.relativePath = source["relativePath"].trim();
    if (typeof source["externalUrl"] === "string" && source["externalUrl"].trim()) attachment.externalUrl = source["externalUrl"].trim();
    if (typeof source["contentType"] === "string" && source["contentType"].trim()) attachment.contentType = source["contentType"].trim();
    if (typeof source["previewMode"] === "string" && source["previewMode"].trim()) {
      attachment.previewMode = source["previewMode"].trim() as SessionTranscriptAttachment["previewMode"];
    }
    if (typeof source["size"] === "number" && Number.isFinite(source["size"])) attachment.size = source["size"];
    if (source["isDirectory"] === true) attachment.isDirectory = true;
    if (typeof source["title"] === "string" && source["title"].trim()) attachment.title = source["title"].trim();
    if (typeof source["sourceTool"] === "string" && source["sourceTool"].trim()) attachment.sourceTool = source["sourceTool"].trim();
    return [attachment];
  });

  return attachments.length > 0 ? attachments : undefined;
}

/**
 * Substitute {{key}} or {{key|default}} placeholders in a task string.
 * Values come from `params`; missing keys fall back to their declared default,
 * or are left as-is if no default is given.
 */
function applyParamTemplate(task: string, params: Record<string, string>): string {
  return task.replace(/\{\{(\w+)(?:\|([^}]*))?\}\}/g, (match, key: string, defaultVal?: string) => {
    if (key in params) return params[key]!;
    if (defaultVal !== undefined) return defaultVal;
    return match;
  });
}


/**
 * Parse `key=value` pairs from a raw string (tail of `/run sceneName k=v k2="v 2"`).
 * Supports double-quoted values for strings containing spaces.
 */
function parseKeyValuePairs(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const m of raw.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S+)/g)) {
    params[m[1]!] = (m[2] ?? "").replace(/^"|"$/g, "").replace(/\\"/g, '"');
  }
  return params;
}

function formatJobListResponse(): string {
  const jobs = listAllJobs();
  if (jobs.length === 0) {
    return "No jobs are configured. Define jobs in Settings or under workspace/jobs/*.jsonc.";
  }

  const lines = jobs.map((job) => {
    const triggerLabels = (job.triggers ?? []).map((trigger) => trigger.type).join(", ") || "manual";
    return `- ${job.name}: ${job.description} (${job.steps.length} step${job.steps.length === 1 ? "" : "s"}; triggers: ${triggerLabels})`;
  });

  return [
    "Configured jobs:",
    "",
    ...lines,
    "",
    "Run one with /job <name> or inspect one with /job help <name>.",
  ].join("\n");
}

function formatJobHelpResponse(jobName?: string): string {
  if (!jobName) {
    return [
      "Job command syntax:",
      "",
      "- /jobs",
      "- /job <name>",
      "- /job <name> key=value other=\"value with spaces\"",
      "- /job help <name>",
      "",
      "Jobs are multi-step workflows that orchestrate one or more scenes.",
    ].join("\n");
  }

  const job = getJobDefinition(jobName);
  if (!job) {
    return `Job not found: ${jobName}`;
  }

  const params = Object.entries(job.params ?? {}).map(([key, def]) =>
    `- ${key}: ${def.description ?? "no description"}${def.default !== undefined ? ` (default: ${def.default})` : ""}`,
  );
  const steps = job.steps.map((step, index) =>
    `- ${index + 1}. ${step.label ?? step.scene}: scene=${step.scene}${step.params ? ` params=${JSON.stringify(step.params)}` : ""}`,
  );
  const triggers = (job.triggers ?? []).map((trigger) =>
    trigger.type === "cron"
      ? `- cron: ${trigger.expression}${trigger.enabled === false ? " (disabled)" : ""}`
      : trigger.type === "channel"
        ? `- channel: ${trigger.channels?.join(", ") ?? "any inbound channel"} ${trigger.mode} ${JSON.stringify(trigger.pattern)}`
        : `- api${trigger.webhookKey ? ": webhook configured" : ""}`,
  );

  return [
    `Job ${job.name}`,
    "",
    job.description,
    "",
    "Params:",
    ...(params.length > 0 ? params : ["- none"]),
    "",
    "Steps:",
    ...steps,
    "",
    "Triggers:",
    ...(triggers.length > 0 ? triggers : ["- manual only"]),
  ].join("\n");
}

/** How a socket closes when its account no longer signs in, as a refused handshake. */
const SIGNED_OUT_CLOSE = { code: 4401, reason: "Unauthorized (account no longer valid)" } as const;
/** How a socket closes when a route policy for `GET /ws` refuses the role its account holds now. */
const ROLE_REFUSED_CLOSE = { code: 4403, reason: "Forbidden for this role" } as const;

export class RpcConnection implements AccountConnection {
  readonly connId: string;
  private ws: WebSocket;
  private activeSessionId: string | null = null;
  private auditUnsubscribe: (() => void) | null = null;
  private notificationsUnsubscribe: (() => void) | null = null;
  private abortControllers = new Map<string, AbortController>();
  private pendingApprovals = new Map<string, PendingApproval>();
  private pendingInputRequests = new Map<string, PendingInputRequest>();
  /** Authenticated user for this connection (JWT subject), set at WS connect.
   *  Sessions are attributed to this so document-RAG user scope + per-user RBAC
   *  match the same identity uploads use. Undefined only if the token had no sub. */
  private readonly connUserId: string | undefined;
  /** Authenticated role; admins may manage any session. Under multi-user auth it is the role the
   *  store holds now, read again before every message and every pushed event. */
  private connRole: string | undefined;
  /**
   * Under multi-user auth, the caller as the store resolved it at the handshake. A socket lives for
   * hours and used to keep the identity and role it opened with: a deleted account kept chatting,
   * and a demoted admin kept every other account's audit stream. It is checked again before every
   * message and every pushed event (revalidateAuthenticatedUser), and a caller that no longer
   * resolves closes the socket with 4401.
   */
  private liveUser: AuthenticatedUser | undefined;
  /**
   * The role the route policies for `GET /ws` last let through: the upgrade checked the role the
   * socket opened with (gateway/raw-policy-gate.ts). A role the store holds now is checked again.
   */
  private policyCheckedRole: string | undefined;
  private revoked = false;
  private untrackAccount: (() => void) | null = null;
  /** When a refusal of each kind was last audited (rbac_denied), so a looping client logs one a minute. */
  private readonly deniedAuditedAt = new Map<string, number>();

  constructor(ws: WebSocket, connUserId?: string, connRole?: string, liveUser?: AuthenticatedUser) {
    this.connId = randomUUID();
    this.ws = ws;
    this.connUserId = connUserId;
    this.connRole = connRole;
    this.liveUser = liveUser;
    this.policyCheckedRole = liveUser?.role;
    // Deleting, retiring or renaming the account closes this socket at once (account-connections).
    if (liveUser?.account) this.untrackAccount = trackAccountConnection(liveUser.account, this);
    this.sendEvent({ type: "hello-ok", data: {
      connId: this.connId,
      version: "0.1.0",
      sessions: this.visibleSessions(),
      // The methods this connection may call, as its role stands now (gateway/rpc-policy.ts): the
      // web offers only those controls. Every call is still checked when it arrives.
      methods: allowedRpcMethods(this.connRole, getConfig().auth?.enabled === true),
    }});
    log.info({ connId: this.connId }, "RPC connection established");
  }

  /**
   * Whether the caller may still use this socket: it still signs in as it did at the handshake (its
   * role taken as the store holds it now), and a role changed since is one the route policies for
   * `GET /ws` let through, as the upgrade checked for the role the socket opened with. Always "ok"
   * without multi-user auth (no live caller to check); "signed-out" once revoked.
   */
  private callerAccess(): "ok" | "signed-out" | "role-refused" {
    if (this.revoked) return "signed-out";
    if (!this.liveUser) return "ok";
    const fresh = revalidateAuthenticatedUser(this.liveUser);
    if (!fresh) return "signed-out";
    this.liveUser = fresh;
    this.connRole = fresh.role;
    if (fresh.role !== this.policyCheckedRole) {
      if (decideRoutePolicyChain(routePolicyChain("GET", "/ws"), () => [fresh]).verdict === "forbidden") return "role-refused";
      this.policyCheckedRole = fresh.role;
    }
    return "ok";
  }

  /** Close the socket for a caller that may no longer use it: 4401 signed out, 4403 role refused. */
  private closeFor(access: "signed-out" | "role-refused"): void {
    if (access === "role-refused") this.revoke("a route policy refuses the account's role on /ws", ROLE_REFUSED_CLOSE);
    else this.revoke("account no longer signs in");
  }

  /** Whether a pushed event may go out: the caller is checked as for a message, and a caller that
   *  may no longer use the socket closes it instead. */
  private pushAllowed(): boolean {
    const access = this.callerAccess();
    if (access === "ok") return true;
    this.closeFor(access);
    return false;
  }

  /**
   * Close the socket because its caller may no longer use it: by default 4401, as a refused
   * handshake when the account no longer signs in; 4403 when a route policy refuses its new role.
   */
  revoke(reason: string, close: { code: number; reason: string } = SIGNED_OUT_CLOSE): void {
    if (this.revoked) return;
    this.revoked = true;
    this.untrackAccount?.();
    this.untrackAccount = null;
    log.info({ connId: this.connId, reason, code: close.code }, "RPC connection revoked: its caller may no longer use it");
    try {
      this.ws.close(close.code, close.reason);
    } catch (err) {
      log.warn({ err, connId: this.connId }, "Could not close a revoked RPC connection");
    }
  }

  /**
   * Who this connection's caller is, whole: under multi-user auth the account (or bootstrap kind)
   * the store resolved, with its name; without it the token's subject alone, as before.
   */
  private connIdentity(): Identity | undefined {
    if (this.liveUser) return callerIdentity(this.liveUser);
    return this.connUserId ? { userId: this.connUserId } : undefined;
  }

  /**
   * The person sending this connection's messages, as the store resolves them at this moment
   * (RunTurnOptions.sender): their identity, and their role unless they no longer sign in. Read
   * when a tool asks, not when the message arrived: an approval policy decides on the role they
   * hold when the call is made and when its card is answered, not the one the chat was created
   * with, and an admin driving another account's chat is the one asking, not that account.
   */
  private currentSender(): TurnSender {
    const signedIn = this.callerAccess() === "ok";
    const identity = this.connIdentity();
    return { ...(identity ? { identity } : {}), ...(signedIn && this.connRole ? { role: this.connRole } : {}) };
  }

  /**
   * Screens the parameters a `/job` or `/run` command carries, those the workflow's trusted task
   * text reads (`taskParams`), before they are templated into it (guardrails/workflow-params.ts).
   * On a refusal the turn is answered `blocked` with the reason and true is returned: nothing is
   * queued or run.
   */
  private refusedWorkflowParams(requestId: string, sessionId: string, workflow: string, params: Record<string, string>, taskParams: ReadonlySet<string>): boolean {
    const userId = this.connIdentity()?.userId;
    const screen = screenWorkflowParams(params, {
      source: "rpc",
      workflow,
      taskParams,
      ...(sessionId ? { sessionId } : {}),
      ...(userId ? { userId } : {}),
    });
    if (screen.ok) return false;
    this.sendEvent({ type: "status", data: { status: "blocked", requestId, response: workflowParamRefusalMessage(workflow, screen) } });
    return true;
  }

  /**
   * Admins may access any session. By role RANK of admin, not operator: operator is the role every
   * account gets by default, so an operator exemption exempted everyone, and any user could read,
   * drive, rewind or delete another user's session. The HTTP session routes draw the same line.
   */
  private isSessionAdmin(): boolean {
    return !!this.connRole && roleRank(this.connRole) >= roleRank("admin");
  }

  /**
   * Whether this connection may read/mutate the given session. Enforced so one
   * authenticated user cannot get/delete/archive/reset/rewind/resume another
   * user's (or another connection's) session by id. No-ops for auth-off / no-sub
   * connections (no identity to enforce) and for admins; unknown/unowned
   * sessions fall through to each handler's normal not-found path.
   */
  private canAccessSession(sid: string): boolean {
    if (!this.connUserId || this.isSessionAdmin()) return true;
    const rec = getSessionRecord(sid);
    if (!rec) return true;
    return this.ownsSession(rec);
  }

  /**
   * The same rule for a session already in hand. canAccessSession lets an id this process has no
   * record of through, and resolveSession may then find its record in the durable store (another
   * gateway instance's session, or one this process has not loaded): the owner is checked there,
   * before the session is hydrated or woken up.
   */
  private mayUseResolvedSession(session: AgentSession): boolean {
    return !this.connUserId || this.isSessionAdmin() || this.ownsSession(session);
  }

  /**
   * Whether this connection's caller owns a session, or the session has no owner. By identity under
   * multi-user auth (ownsRecord): the username matched, so an account created again under a deleted
   * one's name listed, opened and drove the old one's chats, and a session a channel sender or a
   * bootstrap token opened under an account's name was that account's. By name with one operator,
   * as before.
   */
  private ownsSession(session: { identity(): Identity | undefined }): boolean {
    const owner = session.identity();
    return !recordHasOwner(owner) || ownsRecord(this.connIdentity(), owner);
  }

  /**
   * Who this connection is to the user-input broker: the same admin line as session access, since
   * answering a question in someone else's running turn puts words in their mouth.
   */
  private userInputCaller(): UserInputCaller {
    const identity = this.connIdentity();
    return {
      ...(this.connUserId ? { userId: this.connUserId } : {}),
      ...(identity ? { identity } : {}),
      isAdmin: this.isSessionAdmin(),
    };
  }

  /**
   * May this connection stop a turn it did not start? The HTTP /stop route's owner-or-admin line
   * (callerMayUseSession) and this connection's own session access, whichever is stricter.
   */
  private mayStopTurnIn(sessionId: string): boolean {
    return this.canAccessSession(sessionId) && callerMayUseSession(this.routeCaller(), sessionId);
  }

  /**
   * This connection's caller in the shape the HTTP access rules take (gateway/session-route-access.ts).
   * Under multi-user auth the caller as the store resolved it (its account or principal kind with
   * its live role, which callerAccess keeps current and which always is a declared one): a name
   * alone would read as an instance credential (callerIdentity). With auth off, the token's subject
   * with its role claim, operator for none or one nobody declares, as before.
   */
  private routeCaller(): AuthenticatedUser | null {
    if (this.liveUser) return { ...this.liveUser };
    return this.connUserId ? { username: this.connUserId, role: singleOperatorRole(this.connRole) } : null;
  }

  /**
   * May this connection see an audit event? The stream carried every user's tool calls, arguments
   * and all, and their session ids, to any authenticated socket, viewers included (review #27).
   * Admins and connections without an identity see everything; anyone else the events of sessions
   * they may access — a specialist's or a workflow's session counting as its chat's — and events
   * with no session that are their own.
   */
  private mayWatchAuditEvent(event: AuditEvent): boolean {
    if (!this.connUserId || this.isSessionAdmin()) return true;
    if (!event.sessionId) {
      // An event with no session names its user by name alone, with no account or principal kind:
      // under multi-user auth, by the rule for such records, it is an admin's (a channel sender's
      // refusal names the sender, who may share an account's name). With one operator, by name.
      if (this.liveUser) return false;
      return event.userId !== undefined && event.userId === this.connUserId;
    }
    const owner = getSessionRecord(owningChatSessionId(event.sessionId));
    return owner !== undefined && this.ownsSession(owner);
  }

  /** Settings as a session shows them: its own choices over the defaults. session.get and
   *  session.updateSettings answer with the same shape, or a reply without the default effort
   *  reset the web's effort chip to "medium" (review #5). */
  private sessionSettingsView(settings: object): Record<string, unknown> {
    return { effort: getConfig().effort?.default ?? "medium", imageSettingsPrompt: "ask", ...settings };
  }

  /** Settle what a turn left waiting on this connection — approvals and ask_user questions — so the
   *  tool parked on one unblocks now and its hold on the clocks ends with the turn. */
  private settleTurnPrompts(requestId: string): void {
    for (const [id, pending] of this.pendingApprovals) {
      if (pending.requestId !== requestId) continue;
      clearTimeout(pending.timeout);
      this.pendingApprovals.delete(id);
      pending.resolve(false);
    }
    for (const [id, pending] of this.pendingInputRequests) {
      if (pending.requestId !== requestId) continue;
      clearTimeout(pending.timeout);
      this.pendingInputRequests.delete(id);
      pending.resolve("");
    }
  }

  /**
   * Audit a refusal for this caller's role (rbac_denied), at most once per `key` and minute on this
   * connection: a client that retries in a loop must not fill the audit log. `key` is a known method
   * (or method and flag), so the map stays small whatever a client sends.
   */
  private auditRbacDenied(key: string, data: Record<string, unknown>): void {
    const now = Date.now();
    const last = this.deniedAuditedAt.get(key);
    if (last !== undefined && now - last < RBAC_DENIED_AUDIT_WINDOW_MS) return;
    this.deniedAuditedAt.set(key, now);
    logAudit("rbac_denied", { surface: "rpc", ...data, role: this.connRole ?? null }, {
      ...(this.connUserId ? { userId: this.connUserId } : {}),
      severity: "warn",
    });
  }

  /** Session list scoped to what this connection may see (own + unowned; all for admins). */
  private visibleSessions(): SessionSummary[] {
    // No subject, nothing to enforce (auth off without a `sub`), as canAccessSession.
    const caller = this.connUserId ? { identity: this.connIdentity(), role: this.connRole } : undefined;
    return visibleSessionsFor(caller, { includeArchived: true }).map((session) => session.toSummary());
  }

  async handleMessage(raw: string): Promise<void> {
    let req: RpcRequest;
    try {
      req = JSON.parse(raw) as RpcRequest;
    } catch {
      this.sendRaw({ type: "error", data: "Invalid JSON" });
      return;
    }

    const { id, method, params } = req;
    log.debug({ connId: this.connId, method, id }, "RPC request");

    const access = this.callerAccess();
    if (access !== "ok") {
      // Answered first, so the caller's pending request fails with a reason; then closed.
      this.sendResponse({ id, ok: false, error: access === "role-refused" ? ROLE_REFUSED_CLOSE.reason : SIGNED_OUT_CLOSE.reason });
      this.closeFor(access);
      return;
    }

    // The method's minimum role (gateway/rpc-policy.ts), checked against the role the store holds
    // now (callerAccess just read it). Nothing of the method runs on a refusal.
    const authorization = authorizeRpc(method, this.connRole, getConfig().auth?.enabled === true);
    if (!authorization.allowed) {
      if (authorization.reason === "unknown_method") {
        // Answered as dispatch's default always answered it; not a decision about the role.
        this.sendResponse({ id, ok: false, error: String(new Error(authorization.error)) });
        return;
      }
      this.auditRbacDenied(method, { method, required: authorization.required, ...(authorization.policy ? { policy: authorization.policy } : {}) });
      this.sendResponse({ id, ok: false, error: authorization.error });
      return;
    }

    try {
      const payload = await this.dispatch(method, params ?? {});
      this.sendResponse({ id, ok: true, payload });
    } catch (err) {
      log.error({ err, method, connId: this.connId }, "RPC error");
      this.sendResponse({ id, ok: false, error: String(err) });
    }
  }

  private async dispatch(method: RpcMethod, params: Record<string, unknown>): Promise<unknown> {
    const turnTimeoutMs = getConfig().gateway.turnTimeoutMs;

    switch (method) {
      case "gateway.status": {
        const requestId = typeof params["requestId"] === "string" && params["requestId"].trim()
          ? String(params["requestId"])
          : undefined;
        // Any live turn of a session this connection may use, not only one it started: the page
        // that probes after a reconnect is asking about the turn it followed before it.
        const live = requestId ? liveChatTurns.get(requestId) : undefined;
        const activeTurn = requestId !== undefined
          && (this.abortControllers.has(requestId) || (live !== undefined && !live.signal.aborted && this.canAccessSession(live.sessionId)));
        return {
          status: "running",
          // The active sessions this connection may see, as session.list scopes them: every one for
          // an admin (or with no identity to scope by), otherwise its own and those without an
          // owner. The instance-wide count told any caller how busy every other account was.
          sessions: !this.connUserId || this.isSessionAdmin()
            ? listSessions().length
            : getAllSessions().filter((session) => this.ownsSession(session)).length,
          uptime: process.uptime(),
          ...(requestId ? { requestId, activeTurn } : {}),
        };
      }

      case "session.create": {
        // A client names its own channel, but never one reserved for the scene worker's runs: a
        // session opened on "scene" let any caller's chat past the input guardrail, which flagged and
        // did not block prompt injection there. That trust now also needs the scene worker's own task
        // (RunTurnOptions._trustedWorkflowInput), and the channel still marks the session as a scene
        // run in audits, exports and the turn's heuristics.
        const channel = String(params["channel"] ?? "webchat");
        if (!SESSION_CHANNEL_RE.test(channel)) throw new Error("Invalid channel");
        if (TRUSTED_WORKFLOW_CHANNELS.has(channel)) throw new Error(`Invalid channel: ${channel} is reserved for scene and job runs`);

        let workspacePath: string | undefined = undefined;
        // Attribute the session to the authenticated connection user (so the document-RAG user
        // scope + RBAC match the identity uploads use). The server-derived identity wins over any
        // client-supplied userId, and travels whole: the account id with the name.
        const sessionIdentity = this.connIdentity() ?? (params["userId"] ? { userId: String(params["userId"]) } : undefined);
        // In local/dev contexts, we allow setting a workspace path.
        // In a real deployed environment, this should be overridden or constrained by the gateway.
        if (params["workspacePath"]) {
          const requestedPath = String(params["workspacePath"]);
          // SECURITY: Only allow relative paths inside a safe workspace root, never absolute host paths like "/".
          // EVL-401: when gateway.sessionWorkspaceRoot is configured, the relative path resolves
          // under that root (containment enforced) so eval fixtures on a container mount are
          // reachable; unset keeps the legacy raw-relative behavior. Either way it may not name
          // another account's root: the session roots itself under the override at its own
          // account's segment, which is the identity checked here.
          const resolution = resolveSessionWorkspaceOverride(requestedPath, getConfig().gateway?.sessionWorkspaceRoot, {
            ownSegment: segmentFor(sessionIdentity),
            deploymentRoot: getConfig().workspacePath,
          });
          if (!resolution.ok) {
             log.warn({ requestedPath, reason: resolution.reason, connId: this.connId }, "Rejected workspacePath override");
             throw new Error(`Invalid workspacePath: ${resolution.reason}`);
          }
          workspacePath = resolution.path;
        }

        const session = createSession({
          channel,
          ...(sessionIdentity ?? {}),
          ...(this.connRole ? { userRole: this.connRole } : {}),
          workspacePath,
        });
        this.activeSessionId = session.id;
        return { sessionId: session.id };
      }

      case "session.end": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        archiveSession(sid);
        if (this.activeSessionId === sid) this.activeSessionId = null;
        return { ended: true };
      }

      case "session.archive": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        const archived = archiveSession(sid);
        if (this.activeSessionId === sid) this.activeSessionId = null;
        return { archived, sessionId: sid };
      }

      case "session.delete": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        const deleted = deleteSession(sid);
        // What its turns left unread goes with the chat (review of round 2, B #4).
        turnSteeringManager.dropUnread(sid);
        if (this.activeSessionId === sid) this.activeSessionId = null;
        return { deleted, sessionId: sid };
      }

      case "session.get": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        const limitRaw = params["limit"];
        const beforeMessageId = typeof params["beforeMessageId"] === "string" && params["beforeMessageId"].trim()
          ? String(params["beforeMessageId"])
          : undefined;
        const limit = typeof limitRaw === "number"
          ? limitRaw
          : typeof limitRaw === "string" && limitRaw.trim()
            ? Number.parseInt(limitRaw, 10)
            : undefined;
        const transcript = getSessionTranscript(sid, { limit, beforeMessageId });
        if (!transcript) throw new Error(`Session not found: ${sid}`);
        // Surface per-session effort/time-limit settings so the composer can hydrate
        // its controls; fall back to the configured default tier when unset.
        const settings = getSessionRecord(sid)?.getSettings() ?? {};
        // A reloaded page gets the questions still waiting for it, and from now on the events of
        // new ones and of steering a turn leaves unread: the turn's other events stay bound to the
        // socket that started it.
        const caller = this.userInputCaller();
        const mayAnswer = userInputBroker.canAnswerFor(sid, caller);
        if (mayAnswer) userInputBroker.attachSink(sid, this.connId, (event) => this.sendEvent(event), caller);
        const liveTurn = liveChatTurnOf(sid);
        const unreadSteering = mayAnswer ? turnSteeringManager.unreadOf(sid) : [];
        return {
          ...transcript,
          settings: this.sessionSettingsView(settings),
          // A page reloaded mid-turn, or a second tab, learns the turn is still running — and which
          // turn, and since when — so it can steer or stop that turn. A chat.send it makes anyway
          // supersedes the running turn rather than starting a second one beside it.
          activeTurn: turnSteeringManager.isTurnActive(sid) || liveTurn !== undefined,
          ...(liveTurn ? { activeTurnRequestId: liveTurn.requestId, activeTurnStartedAt: liveTurn.startedAt } : {}),
          openUserInputs: mayAnswer ? userInputBroker.listOpen(sid, caller) : [],
          // Messages a finished turn never read, whose final status went to a socket that was gone.
          // Only the owner's (or an admin's): they are the person's own words.
          ...(unreadSteering.length > 0 ? { unreadSteering } : {}),
          // This clock, when it answered: a question first seen in openUserInputs after a reload
          // carries server deadlines, and the page needs the skew to count them down.
          serverNow: Date.now(),
        };
      }

      case "session.list":
        return this.visibleSessions();

      case "session.updateSettings": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        const session = getSessionRecord(sid);
        if (!session) throw new Error(`Session not found: ${sid}`);
        const patch: { effort?: EffortTier; turnTimeoutSecOverride?: number; imageSettingsPrompt?: "auto" } = {};
        if ("effort" in params) {
          // null / "" / "default" clears the override (reset to the global default).
          const raw = params["effort"];
          patch.effort = raw == null || raw === "" || raw === "default"
            ? undefined
            : resolveEffortTier(raw);
        }
        if ("turnTimeoutSec" in params) {
          const raw = params["turnTimeoutSec"];
          patch.turnTimeoutSecOverride = raw == null || raw === ""
            ? undefined
            : Math.max(0, Math.min(86_400, Number(raw) || 0));
        }
        if ("imageSettingsPrompt" in params) {
          // "ask" is the default, so it is stored as no setting at all, like a cleared effort.
          const raw = params["imageSettingsPrompt"];
          if (raw === "auto") patch.imageSettingsPrompt = "auto";
          else if (raw == null || raw === "" || raw === "ask" || raw === "default") patch.imageSettingsPrompt = undefined;
          else throw new Error('imageSettingsPrompt must be "ask" or "auto"');
        }
        const updated = session.setSettings(patch);
        return { settings: this.sessionSettingsView(updated) };
      }

      case "session.reset": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        getSessionRecord(sid)?.reset();
        // Left in place, the old turns' unread messages came back into the emptied chat with every
        // session.get, as undelivered, with a Resend (review of round 2, B #4).
        turnSteeringManager.dropUnread(sid);
        return { reset: true };
      }

      case "session.rewind": {
        const sid = String(params["sessionId"] ?? this.activeSessionId ?? "");
        if (sid && !this.canAccessSession(sid)) throw new Error(`Session not found: ${sid}`);
        const historyIndex = Number(params["historyIndex"] ?? -1);
        if (!Number.isInteger(historyIndex) || historyIndex < 0) {
          throw new Error("session.rewind requires a non-negative integer historyIndex");
        }
        const session = getSessionRecord(sid);
        if (!session) throw new Error(`Session not found: ${sid}`);
        const lengthBefore = session.getHistory().length;
        session.rewindBeforeIndex(historyIndex);
        // They sat at the end of the history this cut off. An index at or past the end cuts
        // nothing, and must not throw away what the person typed (review of round 3, B #2).
        if (session.getHistory().length !== lengthBefore) turnSteeringManager.dropUnread(sid);
        return { rewound: true, historyIndex };
      }

      case "scenes.list":
        return listAllScenes().map(s => ({ name: s.name, description: s.description, source: s.source }));

      case "jobs.list":
        return listAllJobs().map((job) => ({ name: job.name, description: job.description, source: job.source }));

      case "approval.respond": {
        const approvalId = String(params["approvalId"] ?? "");
        const approved = Boolean(params["approved"]);
        // `spoken`: said, not clicked. `differently`: a no that came with what is to be different,
        // which the client hands to the turn as a message.
        const spoken = params["spoken"] === true;
        const pending = this.pendingApprovals.get(approvalId);
        // Said while it ran out: the page must not tell the person that it is done.
        if (!pending) return spoken ? { ok: false, errors: [{ field: "approvalId", message: "expired" }] } : { ok: true };
        if (spoken) {
          const outcome = !approved ? "denied" : pending.bySpeech ? "approved" : "needs_click";
          logAudit("approval_resolved", { approvalId, toolName: pending.toolName, outcome, spoken }, {
            sessionId: pending.sessionId,
            severity: outcome === "needs_click" ? "warn" : "info",
          });
          if (outcome === "needs_click") return { ok: false, errors: [{ field: "spoken", message: outcome }] };
        }
        clearTimeout(pending.timeout);
        this.pendingApprovals.delete(approvalId);
        this.sendEvent({
          type: "agent.approval_resolved",
          data: { requestId: pending.requestId, approvalId, outcome: approved ? "approved" : "denied" },
        });
        // Use reject when the user explicitly denies so the error message
        // says "denied by user"; use resolve(true) for explicit approval.
        if (approved) pending.resolve(true);
        else pending.reject(params["differently"] === true ? new WantedDifferently() : new Error("Tool approval explicitly denied by user"));
        return { ok: true };
      }

      case "input.respond": {
        const inputId = String(params["inputId"] ?? "");
        const answer = String(params["answer"] ?? "");
        const pendingInput = this.pendingInputRequests.get(inputId);
        // An answer to a question that already timed out used to report ok and vanish, and the
        // person believed they had been heard.
        if (!pendingInput) return { ok: false, errors: [{ field: "inputId", message: "expired" }] };
        clearTimeout(pendingInput.timeout);
        this.pendingInputRequests.delete(inputId);
        pendingInput.resolve(answer);
        return { ok: true };
      }

      // Structured questions from tools at any depth (agent/user-input-broker.ts). Not scoped to
      // this connection: a reloaded page or a second tab of the session owner answers too.
      case "userInput.respond": {
        return userInputBroker.respond(String(params["inputId"] ?? ""), params["answer"], this.userInputCaller());
      }

      case "userInput.hold": {
        const held = userInputBroker.hold(String(params["inputId"] ?? ""), this.userInputCaller());
        if (!held) throw new Error("User input request not found or expired");
        return held;
      }

      case "userInput.preview": {
        const preview = await userInputBroker.preview(
          String(params["inputId"] ?? ""),
          String(params["candidateId"] ?? ""),
          this.userInputCaller(),
        );
        if (!preview) throw new Error("Preview not available");
        return preview;
      }

      case "chat.send": {
        const sessionId = String(params["sessionId"] ?? this.activeSessionId ?? "");
        // Don't let a caller drive a turn on another user's existing session. An id with no
        // session behind it passes here and is refused below, where resolveSession finds nothing:
        // chat.send never creates a session under a client's id (session.create mints the id), so
        // it cannot adopt the id of a run that has no record, as an A2A run's (a2a-in:<user>:<id>).
        // Stays the BARE message: an ownership denial must not describe the session's
        // fate, or the id becomes probeable for existence.
        if (sessionId && !this.canAccessSession(sessionId)) throw new Error(`Session not found: ${sessionId}`);
        let message = String(params["message"] ?? "");
        const displayContent = typeof params["displayContent"] === "string" ? String(params["displayContent"]).trim() : undefined;
        const userAttachments = normalizeChatAttachmentMetadata(params["attachments"]);
        const requestId = String(params["requestId"] ?? randomUUID());
        if (!CHAT_REQUEST_ID_RE.test(requestId)) throw new Error("requestId must be 1 to 64 characters of A-Za-z0-9_-");
        // The client picks the id, and the turn registry, the Stop and the turn's questions are all
        // keyed by it: a second turn under a live id took the entry over, so the first could no
        // longer be stopped from a reloaded page and its own tab's Stop hit the other turn (review
        // of round 1, B #6). Refused before anything is sent under that id.
        if (liveChatTurns.has(requestId)) throw new Error(`requestId ${requestId} is already in use by a running turn`);
        // The browser's time zone: a time of day the person names is theirs (runtime/user-time.ts).
        const userTimeZone = validTimeZone(params["timeZone"]);
        // A message spoken in a conversation whose answers are read aloud (agent/spoken-turn.ts).
        const spoken = readSpokenTurn(params["spoken"], params["heardReply"], sessionId);
        const enableThinkingRaw = params["enableThinking"];
        const enableThinking: boolean | undefined =
          enableThinkingRaw === true || enableThinkingRaw === "true" ? true :
          enableThinkingRaw === false || enableThinkingRaw === "false" ? false :
          undefined;

        // Parse inline override flags (--auto, --iter N, --agent NAME, --effort TIER) before scene handling
        const { clean: cleanMessage, flags: overrideFlags } = parseOverrideFlags(message);
        message = cleanMessage;

        // --auto says yes to the turn's approvals (never to a scene's humanInLoopSteps step, and a
        // tool with an approval policy still goes to its approvers), so it is only as safe as the
        // role behind it (gateway.overrides.autoApproveMinRole). Below the floor the turn does not
        // start: run without the flag it would stop at the approvals its sender asked to skip.
        if (overrideFlags.autoApprove && !mayAutoApprove(this.connRole)) {
          const floor = autoApproveMinRole();
          this.auditRbacDenied("chat.send --auto", { method: "chat.send", flag: "--auto", required: floor });
          this.sendEvent({
            type: "status",
            data: {
              status: "blocked",
              requestId,
              response: floor === "disabled" ? "--auto is disabled on this gateway" : `--auto requires role ${floor}`,
            },
          });
          return { accepted: false, requestId };
        }

        // Resolve the effort tier for this turn: inline --effort flag (one-off) >
        // per-message `effort` param > persisted session setting > configured default.
        const sessionSettings = getSessionRecord(sessionId)?.getSettings() ?? {};
        const effortTier: EffortTier =
          overrideFlags.effort
          ?? resolveEffortTier(params["effort"])
          ?? sessionSettings.effort
          ?? getConfig().effort?.default
          ?? "medium";
        const effortProfile = resolveEffortProfile(effortTier);

        // Effective turn timeout: --timeout flag > per-session time-limit override >
        // the effort profile's timeout (0 = unlimited) > the gateway config default.
        const effectiveTurnTimeoutMs =
          overrideFlags.turnTimeoutSec !== undefined ? overrideFlags.turnTimeoutSec * 1000
          : sessionSettings.turnTimeoutSecOverride !== undefined ? sessionSettings.turnTimeoutSecOverride * 1000
          : effortProfile.turnTimeoutMs !== undefined ? effortProfile.turnTimeoutMs
          : turnTimeoutMs;

        if (!message.trim()) {
          this.sendEvent({
            type: "status",
            data: {
              status: "blocked",
              requestId,
              response: "Please include an instruction in addition to override flags.",
            },
          });
          return { accepted: false, requestId };
        }

        if (/^\/jobs\s*$/i.test(message)) {
          this.sendEvent({ type: "status", data: { status: "accepted", requestId, info: "Listing jobs" } });
          this.sendEvent({
            type: "status",
            data: {
              status: "ok",
              requestId,
              response: formatJobListResponse(),
              toolCallsExecuted: 0,
              guardrailEvents: [],
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            },
          });
          return { accepted: true, requestId };
        }

        const jobHelpMatch = message.match(/^\/job\s+help(?:\s+(\S+))?\s*$/i);
        if (jobHelpMatch) {
          this.sendEvent({ type: "status", data: { status: "accepted", requestId, info: "Showing job help" } });
          this.sendEvent({
            type: "status",
            data: {
              status: "ok",
              requestId,
              response: formatJobHelpResponse(jobHelpMatch[1]),
              toolCallsExecuted: 0,
              guardrailEvents: [],
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            },
          });
          return { accepted: true, requestId };
        }

        // Handle /run <sceneName> [key=value ...] — substitute scene task with params
        let sceneAllowedAgents: string[] | undefined;
        let humanInLoopSteps: string[] | undefined;
        let runScene: SceneSummary | undefined;

        const jobMatch = message.match(/^\/job\s+(\S+)(?:\s+(.*))?$/s);
        if (jobMatch) {
          const jobName = jobMatch[1]!;
          const job = getJobDefinition(jobName);
          if (!job) {
            this.sendEvent({ type: "status", data: { status: "error", requestId, error: `Job not found: ${jobName}` } });
            return { accepted: false, requestId };
          }

          try {
            const params = parseKeyValuePairs(jobMatch[2] ?? "");
            if (this.refusedWorkflowParams(requestId, sessionId, jobName, params, jobTaskParams(job))) return { accepted: false, requestId };
            const steps = resolveJobSteps(job, params);
            const connIdentity = this.connIdentity();
            const queued = await createJob({
              sceneName: jobName,
              definitionType: "job",
              // As the signed-in user, like the REST route: their run, listed, read and cancelled as
              // theirs (gateway/scene-job-access.ts) and acting with their per-user resources. A
              // connection with no user runs it as the job itself.
              ...(connIdentity ?? principalIdentity(`job:${jobName}`, "synthetic")),
              // With their role, which the worker resolves again when the run starts.
              ...(connIdentity && this.connRole ? { requestedByRole: this.connRole } : {}),
              steps,
              turnTimeoutMs: effectiveTurnTimeoutMs,
            });
            this.sendEvent({ type: "status", data: { status: "accepted", requestId, info: `Queued job: ${jobName}` } });
            this.sendEvent({
              type: "status",
              data: {
                status: "ok",
                requestId,
                response: `Queued job ${jobName} as ${queued.id}. Track progress in the Jobs panel.`,
                toolCallsExecuted: 0,
                guardrailEvents: [],
                usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
              },
            });
            return { accepted: true, queued: true, requestId, jobId: queued.id };
          } catch (err) {
            this.sendEvent({ type: "status", data: { status: "error", requestId, error: err instanceof Error ? err.message : String(err) } });
            return { accepted: false, requestId };
          }
        }

        // --agent names an agent this deployment has. The name was taken as typed: a typo, or an
        // agent an evaluation still pins after it was renamed, was forced and dispatched, no agent of
        // that name could be routed to, and an architect-built ephemeral agent answered in its place
        // with nothing said (review of 0b5089e/a3773aa, 2026-10-08).
        if (overrideFlags.forceAgent && !isKnownAgentName(overrideFlags.forceAgent)) {
          this.sendEvent({
            type: "status",
            data: {
              status: "blocked",
              requestId,
              response: `There is no agent named ${JSON.stringify(overrideFlags.forceAgent)} (--agent). Check the name, or send the message without --agent to let the assistant choose.`,
            },
          });
          return { accepted: false, requestId };
        }

        // --agent names an agent this caller may not run: one that maintains the deployment, for a
        // role below agents.fullScopeMinRole, or one an extension hook refuses. The run would be
        // refused with the same words (agent/full-scope-agent-floor.ts); the turn is refused before
        // it starts instead. Asked for the connection's caller with its live role, and, when the
        // session is another account's (an admin driving it), for that owner with the role the
        // owner holds now, which the run answers to (agent/turn-role.ts): either refusing refuses.
        // The connection's own session is asked once, with the live role: the role the session
        // recorded when it opened may be one its owner no longer holds, either way.
        if (overrideFlags.forceAgent) {
          const session = getSessionRecord(sessionId);
          const owner = session?.identity();
          const connIsOwner = getConfig().auth?.enabled === true && ownsRecord(this.connIdentity(), owner);
          const ownerRole = session && !connIsOwner ? await liveSessionOwnerRole(session) : undefined;
          const callers = [
            { role: this.connRole, identity: this.connIdentity() },
            ...(session && !connIsOwner && (ownerRole !== this.connRole || session.userId !== this.connUserId)
              ? [{ role: ownerRole, identity: owner }]
              : []),
          ];
          for (const caller of callers) {
            const refusal = await catalogAgentRunRefusal(overrideFlags.forceAgent, {
              ...(caller.role ? { role: caller.role } : {}),
              ...(caller.identity ? { identity: caller.identity } : {}),
            });
            if (!refusal) continue;
            logAudit("agent_run_refused", {
              agent: overrideFlags.forceAgent,
              role: refusal.role ?? null,
              deniedBy: refusal.deniedBy,
              via: "directive",
            }, { ...(sessionId ? { sessionId } : {}), ...(this.connUserId ? { userId: this.connUserId } : {}), severity: "warn" });
            this.sendEvent({ type: "status", data: { status: "blocked", requestId, response: refusal.reason } });
            return { accepted: false, requestId };
          }
        }

        const runMatch = message.match(/^\/run\s+(\S+)(?:\s+(.*))?$/s);
        if (runMatch) {
          const sceneName = runMatch[1]!;
          const scene = listAllScenes().find(s => s.name === sceneName);
          if (!scene) {
            this.sendEvent({ type: "status", data: { status: "error", requestId, error: `Scene not found: ${sceneName}` } });
            return { accepted: false, requestId };
          }

          // Parse inline key=value params and merge over scene-declared defaults
          const inlineParams = parseKeyValuePairs(runMatch[2] ?? "");
          if (this.refusedWorkflowParams(requestId, sessionId, sceneName, inlineParams, templateParamNames(scene.task))) return { accepted: false, requestId };
          const mergedParams: Record<string, string> = {};
          for (const [key, def] of Object.entries(scene.params ?? {})) {
            if (def.default !== undefined) mergedParams[key] = def.default;
          }
          Object.assign(mergedParams, inlineParams);

          message = applyParamTemplate(scene.task, mergedParams);
          sceneAllowedAgents = scene.allowedAgents;
          humanInLoopSteps = scene.humanInLoopSteps;
          runScene = scene;

          this.sendEvent({ type: "status", data: { status: "accepted", requestId, info: `Running scene: ${sceneName}` } });
        } else {
          const activeFlagsPayload = {
            ...(overrideFlags.autoApprove ? { autoApprove: true } : {}),
            ...(overrideFlags.maxIterationsOverride !== undefined ? { maxIterations: overrideFlags.maxIterationsOverride } : {}),
            ...(overrideFlags.forceAgent ? { agent: overrideFlags.forceAgent } : {}),
            ...(overrideFlags.turnTimeoutSec !== undefined ? { timeout: overrideFlags.turnTimeoutSec } : {}),
            // Surface a non-baseline effort tier (from --effort flag or session setting).
            ...(effortTier !== "medium" ? { effort: effortTier } : {}),
          };
          this.sendEvent({ type: "status", data: { status: "accepted", requestId, ...(Object.keys(activeFlagsPayload).length ? { activeFlags: activeFlagsPayload } : {}) } });
        }

        if (!sessionId) throw new Error("No active session — call session.create first");
        // resumeArchived: a turn the watchdog timed out is PARKED, not ended — the
        // recovered delivery and that turn's partial artifacts are still in its history,
        // so "continue" must land on the same session instead of dead-ending. Explicit
        // ("manual") archives stay unresumable and fall through to the not-found path,
        // which now names WHICH benign cause applies (pruned / deleted / unknown here).
        // The owner is checked again on a record the store hands back: canAccessSession above passed
        // an id with no record in this process. Checked before the session is hydrated or un-parked,
        // and refused with the same bare message, so the reply says nothing about the session.
        let refused = false;
        const session = getSession(sessionId) ?? await resolveSession(sessionId, {
          resumeArchived: true,
          admit: (found) => {
            refused = !this.mayUseResolvedSession(found);
            return !refused;
          },
        });
        if (refused) throw new Error(`Session not found: ${sessionId}`);
        if (!session) throw new Error(`Session not found: ${sessionId} — ${describeMissingSession(sessionId)}`);

        // A turn already running on this session is superseded, whichever connection started it.
        // Only this connection's own turn used to be: after a reload or from a second tab, a send
        // started a second turn beside the first, both writing one history, and the new turn took
        // the old one's steering. The old turn now ends as a supersede and reports its leftovers.
        const superseded = liveChatTurnOf(session.id);
        if (superseded && superseded.requestId !== requestId) superseded.abort();

        const ac = new AbortController();
        const turnStartedAt = Date.now();
        this.abortControllers.set(requestId, ac);
        const liveTurn: LiveChatTurn = {
          requestId,
          sessionId: session.id,
          startedAt: turnStartedAt,
          signal: ac.signal,
          abort: () => {
            if (ac.signal.aborted) return false;
            ac.abort();
            this.abortControllers.delete(requestId);
            // Stop means stop: an open question closes now, not when the aborted turn unwinds, and
            // a tool that asks after this hears "cancelled".
            userInputBroker.closeTurn(requestId, "aborted");
            this.settleTurnPrompts(requestId);
            return true;
          },
        };
        liveChatTurns.set(requestId, liveTurn);
        liveChatTurnBySession.set(session.id, requestId);
        // Steering opens here, not when the runtime is through its start-up awaits: a message
        // sent in that gap found no turn, and the client's fallback send cancelled the turn it
        // was meant for.
        const steeringToken = randomUUID();
        const retiredUnread = turnSteeringManager.armTurn(session.id, steeringToken, requestId);
        const closeSteering = () => turnSteeringManager.closeTurn(session.id, steeringToken).map(({ id, text }) => ({ id, text }));
        // Tools of this turn may ask the person structured questions, at any depth; --auto has
        // nobody to ask. The questions go to this socket and to any tab that loads the session.
        const interactiveTurn = !overrideFlags.autoApprove;
        if (interactiveTurn) {
          userInputBroker.openTurn(requestId, session.id, session.identity());
          userInputBroker.attachSink(session.id, this.connId, (event) => this.sendEvent(event), this.userInputCaller());
        }

        let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
        let timedOut = false;
        let completed = false;
        // Last sign of life from this turn — its own text, its reasoning, or any delegate's
        // progress. The watchdog below consults it instead of deciding on elapsed time alone.
        let lastTurnActivityAt = 0;
        const noteTurnActivity = (): void => { lastTurnActivityAt = Date.now(); };
        // When the watchdog fires next, so a credit below never pulls it EARLIER than a liveness
        // re-check it already scheduled.
        let watchdogFiresAt = 0;
        const armWatchdog = (delayMs: number): void => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          watchdogFiresAt = Date.now() + delayMs;
          timeoutHandle = setTimeout(endTimedOutSession, delayMs);
        };
        // The person answering a question this turn asked is not the turn's time: the watchdog
        // holds while they do, and the deadline moves by the wait's length when they are done.
        // The runtime credits its own deadline the same way and leaves these minutes out of the
        // delegation wait it reports below, so they are counted once. The liveness beat moves
        // with it: left where it was, the first check after a long answer read the whole wait as
        // silence and timed out a turn that was producing right up to its question (review #13).
        const humanWaits = trackHumanWaits(session.id, (waitedMs) => {
          if (lastTurnActivityAt > 0) lastTurnActivityAt = Math.min(Date.now(), lastTurnActivityAt + waitedMs);
          if (gatewayDeadlineMs <= 0 || timedOut || completed) return;
          gatewayDeadlineMs = Math.min(gatewayDeadlineMs + waitedMs, turnStartedAt + MAX_GATEWAY_TURN_MS);
          if (gatewayDeadlineMs > watchdogFiresAt) armWatchdog(gatewayDeadlineMs - Date.now());
        }, { turnId: requestId });

        const cleanupTurn = () => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          humanWaits.dispose();
          // Questions still open when the turn ends have nobody left to act on the answer.
          userInputBroker.closeTurn(requestId, timedOut ? "aborted" : "ended");
          this.abortControllers.delete(requestId);
          if (liveChatTurns.get(requestId) === liveTurn) {
            liveChatTurns.delete(requestId);
            if (liveChatTurnBySession.get(session.id) === requestId) liveChatTurnBySession.delete(session.id);
            rememberEndedChatTurn(requestId, session.id);
          }
        };
        // The turn's final status goes to the socket that started it, with the steering it never
        // read. After a reload that socket is gone, and those messages stayed "Queued" on the page
        // that sent them; the session keeps them for session.get instead (review of round 1, B #5).
        // They also go at once to the session's open pages, in session.get's shape: a stopped turn
        // slow to notice its abort unwinds after the next send has started, which session.get and
        // that send's reply both missed, so they surfaced a whole turn late (review of round 3, B #1).
        const sendFinalStatus = (data: Record<string, unknown>, leftovers: readonly SteeringMessage[] = []): void => {
          const delivered = this.sendEvent({ type: "status", data: leftovers.length > 0 ? { ...data, unconsumedSteering: leftovers } : data });
          if (delivered || leftovers.length === 0) return;
          // Only what was typed into the chat as it is now: a stopped turn slow to unwind pushed what
          // predated a reset, rewind or delete into the emptied chat right after it was dropped
          // (review of round 4, B #2). Decided per message, so what was steered into the turn after
          // the drop is still kept and pushed (round 5, B #1); the delivered status above lists both,
          // to the page that sent them (turn-ids review, R1).
          const kept = turnSteeringManager.keepUnread(session.id, requestId, leftovers);
          if (kept.length === 0) return;
          userInputBroker.emitToOwner(session.id, {
            type: "agent.unread_steering",
            data: { sessionId: session.id, messages: kept.map(({ id, text }) => ({ id, text, requestId })) },
          });
        };

        // --agent flag overrides sceneAllowedAgents (narrows to a single agent)
        const effectiveAllowedAgents = overrideFlags.forceAgent
          ? [overrideFlags.forceAgent]
          : sceneAllowedAgents;

        const endTimedOutSession = () => {
          if (timedOut || completed) return;
          // The operator's unbounded grant suspends this watchdog. It is the timer that
          // actually killed run 3959f3ac: the dock promised "let it finish naturally" at
          // 07:35:24 and this fired at 07:54:36 anyway (turn_timeout_recovered, timeoutMs
          // 1800000), because the grant reached the sub-agent's own deadline and nothing
          // else. A grant honoured by some enclosing bounds and not others is the same bug
          // as a grant honoured by none. Re-arm rather than cancel, so the watchdog resumes
          // if the grant is ever cleared.
          if (longRunningGenerationManager.isTurnUnbounded(sessionId)) {
            log.info(
              { sessionId, requestId },
              "Gateway turn watchdog suspended — this turn holds an operator unbounded grant",
            );
            armWatchdog(GRANTED_TURN_RECHECK_MS);
            return;
          }
          // Held, but never past the absolute ceiling: request_human_assist's wait length came from
          // the model, and this branch re-armed forever where the liveness branch stops (review #29).
          if (humanWaits.isWaiting() && Date.now() - turnStartedAt < MAX_GATEWAY_TURN_MS) {
            log.info({ sessionId, requestId }, "Gateway turn watchdog held — the turn is waiting on the person or on work they approved");
            armWatchdog(HUMAN_WAIT_RECHECK_MS);
            return;
          }
          // THE SAME CLOCK, ON THE OTHER SURFACE.
          //
          // agui.ts got this deferral; this did not, and this is the path the dashboard
          // actually uses — so session e95eec63 was cut at 31 minutes by the one gateway
          // watchdog that still decided on elapsed time alone, having spent 18 of those
          // minutes inside a single orchestrator completion. Fixing one surface and not its
          // twin has been the recurring shape of this whole area: the heartbeat, the
          // delegation-wait clock and the sub-agent event stream each landed on AG-UI first
          // and had to be chased onto RPC afterwards.
          //
          // A turn that produced something within the recheck window is alive and the
          // watchdog re-arms; one that has gone quiet stops deferring on the very next
          // check, and the absolute ceiling still bounds a turn that chatters forever.
          const sinceActivityMs = lastTurnActivityAt > 0 ? Date.now() - lastTurnActivityAt : Infinity;
          if (sinceActivityMs < TURN_LIVENESS_RECHECK_MS && Date.now() - turnStartedAt < MAX_GATEWAY_TURN_MS) {
            log.info(
              { sessionId, requestId, sinceActivityMs },
              "Gateway turn watchdog deferred — the turn is still producing",
            );
            armWatchdog(TURN_LIVENESS_RECHECK_MS);
            return;
          }
          timedOut = true;
          ac.abort();
          cleanupTurn();
          // Settle + clear any approval/input prompts THIS turn armed, so their
          // minutes-long timers and map entries don't leak past archival and the
          // runtime await parked in the tool layer unblocks. Mirrors close()'s
          // resolve(false)/resolve("") sweep; scoped to this requestId so a
          // concurrent turn's prompts on the same connection are untouched.
          this.settleTurnPrompts(requestId);
          // NOTE: activeSessionId is deliberately left pointing at this session. The
          // timeout parks it rather than ending it, so a follow-up with no explicit
          // sessionId ("continue") must still resolve here instead of failing with
          // "No active session"; chat.send un-parks it on arrival.
          // Never dead-end into an empty bubble (audit b6f8336e, 0dc158ad turn 2):
          // the hard timeout aborts the runtime before synthesis, so recover the
          // best-available content from the session and deliver THAT instead of a
          // bare status:error. Persist it before archiving so the transcript isn't
          // empty either. Fully defensive — any failure falls back to the error.
          let delivery: { response: string; recoveredAssistantText: boolean } | null = null;
          try {
            delivery = buildTimeoutDeliveryMessage(session, { effortTier, timeoutMs: effectiveTurnTimeoutMs });
          } catch (err) {
            log.warn({ err, sessionId: session.id }, "Timeout best-available recovery failed");
          }
          if (delivery?.response) {
            // Named here: this timer does not run inside the turn, whose writes are named for it.
            try { session.addMessage({ role: "assistant", content: delivery.response, requestId }); } catch { /* archive anyway */ }
          }
          // "timeout", not the default "manual": this parks the session (dropped from the
          // hot set, consolidated, kept on the long retention) while leaving it resumable,
          // so the follow-up message continues the turn's preserved partial work.
          archiveSession(session.id, "timeout");
          // The runtime is still unwinding and would hand these back to a status nobody sends.
          const unconsumedSteering = closeSteering();
          if (delivery?.response) {
            logAudit("turn_timeout_recovered", {
              requestId,
              recoveredAssistantText: delivery.recoveredAssistantText,
              chars: delivery.response.length,
              timeoutMs: effectiveTurnTimeoutMs,
              effortTier,
            }, { sessionId: session.id, severity: "warn" });
            sendFinalStatus({ status: "ok", requestId, response: delivery.response, finishReason: "timeout" }, unconsumedSteering);
          } else {
            sendFinalStatus({
              status: "error",
              requestId,
              error: `Turn exceeded the timeout window and did not finish synthesis. The session is parked — send another message to continue it.`,
            }, unconsumedSteering);
          }
        };

        // D5: the gateway's hard timeout must stay in lockstep with the runtime's delegation-wait
        // exclusion — else it guillotines a turn whose runtime budget legitimately paused for a child.
        // Track the deadline so onDelegationWaitMs can push it out by the same blocked duration, capped
        // at the same absolute ceiling (+ synthesis grace so the runtime aborts + synthesizes first).
        let gatewayDeadlineMs = 0;
        let gatewayDeadlineCeilingMs = 0;
        // Same correction as agui.ts / runtime.ts: the ceiling is the turn budget PLUS the
        // delegation-wait allowance. With the bare allowance it equalled the deadline at the
        // shipped config, so this surface's D5 extension was a no-op too.
        if (effectiveTurnTimeoutMs > 0) {
          const armedAt = Date.now();
          gatewayDeadlineMs = armedAt + effectiveTurnTimeoutMs + TURN_TIMEOUT_SYNTHESIS_GRACE_MS;
          gatewayDeadlineCeilingMs = resolveDelegationWaitCeilingMs(armedAt, effectiveTurnTimeoutMs, TURN_TIMEOUT_SYNTHESIS_GRACE_MS);
          armWatchdog(effectiveTurnTimeoutMs + TURN_TIMEOUT_SYNTHESIS_GRACE_MS);
        }
        const extendGatewayDeadline = (ms: number): void => {
          if (gatewayDeadlineMs <= 0 || timedOut || completed || ms <= 0) return;
          gatewayDeadlineMs = extendDeadlineForDelegationWait(gatewayDeadlineMs, ms, gatewayDeadlineCeilingMs);
          armWatchdog(Math.max(0, gatewayDeadlineMs - Date.now()));
        };

        if (
          overrideFlags.autoApprove
          || overrideFlags.maxIterationsOverride !== undefined
          || overrideFlags.forceAgent
          || overrideFlags.turnTimeoutSec !== undefined
          || effortTier !== "medium"
        ) {
          const flagSummary = [
            overrideFlags.autoApprove ? "auto-approve" : null,
            overrideFlags.maxIterationsOverride !== undefined ? `iter=${overrideFlags.maxIterationsOverride}` : null,
            overrideFlags.forceAgent ? `agent=${overrideFlags.forceAgent}` : null,
            overrideFlags.turnTimeoutSec !== undefined ? `timeout=${overrideFlags.turnTimeoutSec}s` : null,
            effortTier !== "medium" ? `effort=${effortTier}` : null,
          ].filter(Boolean).join(", ");
          log.info({ requestId, flags: flagSummary }, "Inline overrides active");
        }

        // The turn runs under this request id (RequestContext.turnId), so the watchdog's tracker above
        // and every wait of the run name the same turn — an --auto turn too, which has no question
        // channel to carry one (review of round 1, B #7).
        runWithRequestContext({ ...(currentRequestContext() ?? {}), turnId: requestId, ...(userTimeZone ? { userTimeZone } : {}) }, () => runTurn({
          session,
          userMessage: message,
          userDisplayContent: displayContent,
          // What the person typed. `message` can carry inlined image analysis (the web chat's typed
          // text is displayContent then), and after /run it is the scene's template, which is not
          // the user's words at all. The flags come out of the typed text as they came out of the
          // message, below the attachment line (typedUserWords).
          userWords: runMatch
            ? undefined
            : typedUserWords(message, displayContent, (typed) => parseOverrideFlags(typed).clean),
          // Nor did they speak a scene's template.
          ...(spoken && !runMatch ? { spoken } : {}),
          userAttachments,
          signal: ac.signal,
          allowedAgents: effectiveAllowedAgents,
          ...(overrideFlags.forceAgent ? { directiveAgent: overrideFlags.forceAgent } : {}),
          humanInLoopSteps,
          autoApprove: overrideFlags.autoApprove,
          maxIterationsOverride: overrideFlags.maxIterationsOverride,
          // Effort-aware timeout (flag > session override > profile > config); the runtime
          // and this gateway's archival timer share the same resolved value.
          turnTimeoutOverrideMs: effectiveTurnTimeoutMs,
          enableThinking,
          effortTier,
          // D5: keep the gateway hard-timeout in lockstep with the runtime's delegation-wait exclusion.
          onDelegationWaitMs: extendGatewayDeadline,
          steeringToken,
          // Every history message the turn writes names it, so a reload can tell this turn's
          // entries apart from another tab's with the same words.
          requestId,
          ...(interactiveTurn ? { userInput: { rootSessionId: session.id, turnId: requestId, mode: "interactive" as const } } : {}),
          // Who asks for this turn's tool calls: this connection's caller, read when a tool asks.
          sender: () => this.currentSender(),
          onChunk: (text) => {
            noteTurnActivity();
            this.sendEvent({ type: "agent.chunk", data: { requestId, text } });
          },
          onReasoning: (text) => {
            noteTurnActivity();
            this.sendEvent({ type: "agent.reasoning", data: { requestId, text } });
          },
          onStatus: (status) => {
            this.sendEvent({ type: "status", data: { requestId, status: status.phase, message: status.message, iteration: status.iteration } });
          },
          // A progress message the turn posted (agent/turn-progress.ts), already in the session. The
          // id is the one the transcript gives it, so a page that later reads the transcript keeps
          // one copy.
          onProgressMessage: (message) => {
            this.sendEvent({
              type: "agent.progress",
              data: { requestId, id: `${session.id}:p:${message.id}`, kind: message.kind, text: message.text, timestamp: message.timestamp },
            });
          },
          // The texts ride along so a tab that did not send them can still show them. The runtime
          // never throws away a written draft to fold a message in, hence discardedDraft is false.
          // segmentText is what the transcript keeps for the part before this cut, read from the
          // transcript itself (the messages are already in history), so live and reload agree.
          onSteeringConsumed: ({ messages, iteration, at }) => {
            noteTurnActivity();
            let segmentText = "";
            try {
              segmentText = steeringSegmentText(session.toTranscript(), new Set(messages.map((message) => message.id)), requestId);
            } catch (err) {
              log.warn({ err, sessionId: session.id }, "Steering segment text unavailable");
            }
            this.sendEvent({
              type: "agent.steering_consumed",
              data: { requestId, iteration, at, discardedDraft: false, messages, segmentText },
            });
          },
          onToolCall: (toolCallId, name, args) => {
            this.sendEvent({ type: "agent.tool_start", data: { requestId, toolCallId, name, args } });
          },
          onToolResult: (toolCallId, name, result, metadata) => {
            this.sendEvent({
              type: "agent.tool_done",
              data: {
                requestId,
                toolCallId,
                name,
                result: result.substring(0, 500),
                metadata,
              },
            });
          },
          onSubAgentProgress: (event) => {
            noteTurnActivity();
            if (event.kind === "reasoning" && event.reasoning) {
              this.sendEvent({
                type: "agent.reasoning",
                data: {
                  requestId,
                  text: event.reasoning,
                  sourceAgent: event.agentName,
                  delegated: true,
                },
              });
              return;
            }

            if (event.kind === "tool_start" && event.toolName) {
              this.sendEvent({
                type: "agent.tool_start",
                data: {
                  requestId,
                  toolCallId: event.toolCallId ?? `${event.agentName}:${event.toolName}:${event.iteration}`,
                  name: event.toolName,
                  args: event.args ?? {},
                  sourceAgent: event.agentName,
                  delegated: true,
                },
              });
              return;
            }

            // A specialist's start and finish are status, not tool events: without them the pill
            // froze on the orchestrator's last phase for the minutes a specialist ran tool-less.
            // `lifecycle` lets the page word the line itself; the message is the runtime's English.
            const lifecycle = subAgentProgressStatus(event);
            if (lifecycle) {
              this.sendEvent({
                type: "status",
                data: {
                  requestId, status: lifecycle.phase, message: lifecycle.message, iteration: lifecycle.iteration,
                  sourceAgent: event.agentName, delegated: true, lifecycle: event.kind,
                },
              });
              return;
            }

            const heartbeat = subAgentHeartbeat(event);
            if (heartbeat) {
              this.sendEvent({ type: "agent.heartbeat", data: { requestId, sourceAgent: event.agentName, delegated: true, ...heartbeat } });
              return;
            }

            if (event.kind === "tool_done" && event.toolName) {
              this.sendEvent({
                type: "agent.tool_done",
                data: {
                  requestId,
                  toolCallId: event.toolCallId ?? `${event.agentName}:${event.toolName}:${event.iteration}`,
                  name: event.toolName,
                  result: String(event.result ?? "").substring(0, 500),
                  metadata: event.metadata,
                  sourceAgent: event.agentName,
                  delegated: true,
                },
              });
            }
          },
          onIntervention: (notice: InterventionNotice) => {
            this.sendEvent({ type: "agent.intervention", data: { requestId, notice } });
          },
          onSwarmState: (swarmState) => {
            this.sendEvent({ type: "agent.swarm", data: { requestId, swarmState } });
          },
          onComputerAction: (action: { computerSessionId: string; actionType: string; [k: string]: unknown }) => {
            this.sendEvent({ type: "computer.action", data: { requestId, ...action } });
          },
          onComputerScreenshot: (screenshot: { computerSessionId: string; dataUrl: string; width: number; height: number; [key: string]: unknown }) => {
            this.sendEvent({ type: "computer.screenshot", data: { requestId, ...screenshot } });
          },
          onComputerSessionState: (sessionState: { computerSessionId: string; state: string }) => {
            this.sendEvent({ type: "computer.session_state", data: { requestId, ...sessionState } });
          },
          // The approval card of the person who sent this message: the one callback an approval
          // policy accepts, and only for that person (`sender`) in a chat of their own with a role
          // it admits (approval/routed.ts).
          // A /run of a scene that names an approval channel sends the scene's humanInLoopSteps to
          // that channel, as a REST run of the scene does (agent/scene-worker.ts), instead of to
          // this socket; the socket is told where they went. The channel's request is one the
          // dashboard lists, so any operator can answer it there, as for a REST run (who may answer
          // is not narrowed here). The turn's other approvals come to this socket. Stopping the
          // turn withdraws the channel's request. No durable-decision key: a chat turn does not
          // resume after a restart, and the requestId a key would be built from is the client's.
          // Only the card carries the requester mark, so inside such a /run a tool with an approval
          // policy is routed to its approvers (approval/routed.ts), never to the channel and not to
          // this card.
          approvalCallback: routeSceneStepsToChannel(runScene, requesterApprovalCallback(async (toolName, args, request?: ApprovalRequest) => {
            const approvalId = randomUUID();
            const approvalTimeoutMs = getConfig().gateway.approvalTimeoutMs;
            const expiresAt = new Date(Date.now() + approvalTimeoutMs).toISOString();
            this.sendEvent({
              type: "agent.approval_needed",
              // `reason`: why a step the tool alone would not ask about is asked (the consent check).
              // `spokenApproval`: what to read aloud, where a spoken yes may answer.
              data: {
                requestId, toolName, args, approvalId, timeoutMs: approvalTimeoutMs, expiresAt,
                ...(request?.reason ? { reason: request.reason } : {}),
                ...(request?.spokenApproval ? { spokenApproval: request.spokenApproval } : {}),
              },
            });

            return new Promise<boolean>((resolve, reject) => {
              // Reject if the user does not respond — produces a
              // distinguishable error rather than a silent false ("denied by user")
              // so the approval-timeout intervention can explain what happened.
              const timeout = setTimeout(() => {
                this.pendingApprovals.delete(approvalId);
                // The page's banner and its sticky notice asked on until the turn ended.
                this.sendEvent({ type: "agent.approval_resolved", data: { requestId, approvalId, outcome: "timeout" } });
                log.warn({ approvalId, toolName }, "Approval timed out — denying");
                reject(new Error(`Tool '${toolName}' approval timed out (no response within ${formatApprovalTimeout(approvalTimeoutMs)})`));
              }, approvalTimeoutMs);
              this.pendingApprovals.set(approvalId, { requestId, sessionId, toolName, bySpeech: request?.spokenApproval !== undefined, resolve, reject, timeout });
            });
          }), {
            signal: ac.signal,
            onChannelRequest: (channelName) => {
              this.sendEvent({ type: "status", data: { requestId, status: "guardrail", message: `Approval requested via ${channelName}` } });
            },
          }),
          // A call that waits for someone else's approval (a tool whose approval policy does not
          // admit this caller): said here with no answer button, and cleared when it is decided.
          onApprovalPending: (pending) => {
            this.sendEvent({
              type: "agent.approval_pending",
              data: {
                requestId,
                approvalId: pending.approvalId,
                toolName: pending.toolName,
                approverRoles: pending.approverRoles,
                distinctApprover: pending.distinctApprover,
                expiresAt: pending.expiresAt,
              },
            });
            return (outcome) => {
              this.sendEvent({ type: "agent.approval_resolved", data: { requestId, approvalId: pending.approvalId, outcome } });
            };
          },
          inputCallback: async (question, choices, requestedTimeoutMs) => {
            const inputId = randomUUID();
            // The deadline travels with the question, as it does for approvals, so the card can
            // count down and close itself instead of outliving the wait.
            const timeoutMs = clampUserInputTimeoutMs(requestedTimeoutMs);
            const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
            this.sendEvent({ type: "agent.input_needed", data: { requestId, inputId, question, choices, timeoutMs, expiresAt } });

            return new Promise<string>((resolve) => {
              const timeout = setTimeout(() => {
                this.pendingInputRequests.delete(inputId);
                log.warn({ inputId }, "User input timed out — returning empty string");
                resolve("");
              }, timeoutMs);
              this.pendingInputRequests.set(inputId, { requestId, resolve, timeout });
            });
          },
        })).then(output => {
          if (timedOut || completed) return;
          completed = true;
          cleanupTurn();
          // What was queued after the last drain rides along: the client sends it on as the next turn.
          sendFinalStatus({
            status: output.blocked ? "blocked" : "ok",
            requestId,
            response: output.response,
            toolCallsExecuted: output.toolCallsExecuted,
            guardrailEvents: output.guardrailEvents,
            usage: output.usage,
            swarmState: output.swarmState,
            performance: output.performance,
          }, output.unconsumedSteering ?? []);
        }).catch(err => {
          if (timedOut || completed) return;
          completed = true;
          cleanupTurn();
          // The runtime records what it never drained on the error it throws; a turn that failed
          // before it got going left them in the queue this call armed.
          sendFinalStatus({ status: "error", requestId, error: String(err) }, [...unconsumedSteeringOf(err), ...closeSteering()]);
        });

        // What earlier turns left unread and this start retired goes back to the page that sent it,
        // in session.get's shape. The web stops its own turn with chat.cancel before it sends, and a
        // turn that unwound in between had its leftovers kept for the session and dropped by this
        // start at once, shown to nobody (review of round 2, B #5). Only the owner's (or an
        // admin's), as in session.get.
        const unreadSteering = retiredUnread.length > 0 && userInputBroker.canAnswerFor(session.id, this.userInputCaller())
          ? retiredUnread
          : [];
        return { accepted: true, requestId, ...(unreadSteering.length > 0 ? { unreadSteering } : {}) };
      }

      case "chat.cancel": {
        const requestId = String(params["requestId"] ?? "");
        // Not only this connection's own turns. After a reconnect the page still follows the turn
        // by its request id, but the new socket held no controller for it: Stop aborted nothing,
        // left the open question to run out into a render, and the page said "cancelled" (review
        // #15/#39). A turn another connection started is stopped the same way, for a caller the
        // HTTP /stop route would let stop it. `cancelled` says whether this call stopped a turn.
        // `known` says whether this process runs the turn or ran it lately, for a caller who may stop
        // it: `cancelled: false` alone read the same for a turn that had just ended as for one held
        // by another instance, and a session-wide Stop sent for the first stopped the turn after it
        // (review of round 1, B #3). Only an unknown turn may be stopped some other way.
        const live = liveChatTurns.get(requestId);
        const sessionOf = knownChatTurnSession(requestId);
        const known = sessionOf !== undefined && (this.abortControllers.has(requestId) || this.mayStopTurnIn(sessionOf));
        const cancelled = known && live !== undefined && live.abort();
        return { cancelled, requestId, known };
      }

      case "audit.subscribe": {
        if (this.auditUnsubscribe) this.auditUnsubscribe();
        this.auditUnsubscribe = subscribeToAudit(event => {
          if (!this.pushAllowed()) return;
          if (!this.mayWatchAuditEvent(event)) return;
          this.sendEvent({ type: "audit.event", data: event });
        });
        return { subscribed: true };
      }

      case "audit.unsubscribe":
        this.auditUnsubscribe?.();
        this.auditUnsubscribe = null;
        return { unsubscribed: true };

      case "notifications.subscribe": {
        this.notificationsUnsubscribe?.();
        this.notificationsUnsubscribe = subscribeToNotifications((notification) => {
          if (!this.pushAllowed()) return;
          // A notification with an owner (a scheduled follow-up's result, an account's job) is that
          // person's alone. One for some roles only (a routed approval's approvers) goes to those roles;
          // one with neither goes to operators and above (notificationForCaller).
          const wire = notificationForCaller(notification, this.connIdentity(), {
            seesUnowned: this.connRole !== undefined && roleRank(this.connRole) >= roleRank("operator"),
            role: this.connRole,
          });
          if (wire) this.sendEvent({ type: "notification.event", data: wire });
        });
        return { subscribed: true };
      }

      case "notifications.unsubscribe":
        this.notificationsUnsubscribe?.();
        this.notificationsUnsubscribe = null;
        return { unsubscribed: true };

      // ── Computer-use session RPC ───────────────────────────────────────
      // A session is its lease owner's chat's (callerMayUseComputerSession): only its owner or an
      // admin sees its frames and window text, or keeps it alive. Any operator may stop any session.
      // Below operator rank handleMessage has already refused emergency_stop, heartbeat and
      // request_screenshot (rpc-policy.ts); a role an extension's rpcPolicies opens them to may stop
      // only a session of its own.
      case "computer.list_sessions":
        return { sessions: computerSessionsVisibleTo(this.routeCaller(), computerSessionManager.listSessions()) };

      case "computer.emergency_stop": {
        const caller = this.routeCaller();
        const csId = String(params["computerSessionId"] ?? "");
        if (!callerMayStopComputerSession(caller, computerSessionManager.getSession(csId))) {
          throw new Error("Operator role required for this action");
        }
        const identity = this.connIdentity();
        computerSessionManager.emergencyStop(
          csId,
          { ...(identity ? { identity } : {}), ...(caller ? { role: caller.role } : {}), via: "rpc" },
          String(params["reason"] ?? "rpc:manual_stop"),
        );
        return { ok: true };
      }

      case "computer.heartbeat": {
        const csId = String(params["computerSessionId"] ?? "");
        const session = computerSessionManager.getSession(csId);
        if (!session || !callerMayUseComputerSession(this.routeCaller(), session)) {
          return { ok: false, error: `Session not found: ${csId}` };
        }
        computerSessionManager.heartbeat(csId);
        return { ok: true };
      }

      case "computer.request_screenshot": {
        const csId = String(params["computerSessionId"] ?? "");
        const session = computerSessionManager.getSession(csId);
        if (!session || session.state !== "active" || !callerMayUseComputerSession(this.routeCaller(), session)) {
          return { ok: false, error: `No active session: ${csId}` };
        }
        try {
          const snapshot = await captureComputerSessionSnapshot(csId);
          // The lease can change hands while the frame is taken: send it only if it is still ours.
          const still = computerSessionManager.getSession(csId);
          if (!still || !callerMayUseComputerSession(this.routeCaller(), still)) return { ok: false, error: `No active session: ${csId}` };
          if (snapshot.dataUrl && typeof snapshot.width === "number" && typeof snapshot.height === "number") {
            this.sendEvent({
              type: "computer.screenshot",
              data: {
                computerSessionId: csId,
                dataUrl: snapshot.dataUrl,
                width: snapshot.width,
                height: snapshot.height,
                timestamp: snapshot.timestamp,
                frameId: snapshot.frameId,
                activeWindow: snapshot.activeWindow,
                displayTopology: session.displayTopology,
              },
            });
          }
        } catch (err) {
          log.debug({ csId, err }, "computer.request_screenshot capture failed (non-fatal)");
        }
        return { ok: true };
      }

      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }

  close(options: RpcConnectionCloseOptions = {}): void {
    const shouldAbortInFlightTurns = options.abortInFlightTurns === true;
    this.untrackAccount?.();
    this.untrackAccount = null;
    this.auditUnsubscribe?.();
    this.notificationsUnsubscribe?.();
    for (const [id, controller] of this.abortControllers) {
      if (shouldAbortInFlightTurns) {
        controller.abort();
        log.info({ connId: this.connId, turnId: id }, "Aborted in-flight turn on connection close");
      } else {
        log.info({ connId: this.connId, turnId: id }, "Preserved in-flight turn after connection close to allow session recovery");
      }
    }
    this.abortControllers.clear();
    // Reject any pending approvals so tool calls unblock immediately
    for (const [, pending] of this.pendingApprovals) {
      clearTimeout(pending.timeout);
      pending.resolve(false);
    }
    this.pendingApprovals.clear();
    // Resolve any pending input requests with empty string so they unblock
    for (const [, pending] of this.pendingInputRequests) {
      clearTimeout(pending.timeout);
      pending.resolve("");
    }
    this.pendingInputRequests.clear();
    // Structured questions outlive the socket: they stay open until their own deadline, for a
    // reloaded page or another tab to answer (session.get lists them).
    userInputBroker.detachSink(this.connId);
    log.info({ connId: this.connId }, "RPC connection closed");
  }

  /** True when the event was handed to an open socket. */
  private sendEvent(event: GatewayEvent): boolean {
    return this.sendRaw({ ...event });
  }

  private sendResponse(res: RpcResponse): void {
    this.sendRaw({ type: "rpc.response", ...res });
  }

  private sendRaw(data: unknown): boolean {
    if (this.ws.readyState === 1 /* OPEN */) {
      try {
        this.ws.send(JSON.stringify(data));
        return true;
      } catch (err) {
        log.error({ err }, "Failed to send WS message");
      }
    }
    return false;
  }
}
