import { createHash, randomUUID } from "node:crypto";
import { ToolTier, callAsksForApproval, getToolTier, isToolAllowed, type ToolApprovalPolicy } from "../guardrails/tool-tiers.js";
import type { LLMToolDef } from "../providers/lmstudio.js";
import type { TurnUserWords } from "../agent/delegation-user-words.js";
import type { CallerNotes } from "../agent/steering-checkpoint.js";
import type { UserInputOutcome, UserInputRequest } from "../agent/user-input.js";
import type { TurnProgressFacts } from "../agent/turn-progress.js";
import { computeQueryEmbedding, computeTextEmbeddings, cosineSimilarity, isEmbeddingAvailable } from "../providers/embeddings.js";
import { withSpan, genAi } from "../observability/tracing.js";
import { runWithRequestContext, currentRequestContext, type TurnSender } from "../runtime/request-context.js";
import { ownsRecord, pairedIdentity, recordHasOwner } from "../runtime/user-scope.js";
import type { Identity } from "../runtime/accounts.js";
import { childLogger } from "../logger.js";
import { isToolDisabled, resolveToolGroup } from "./groups.js";
import { getConfig } from "../config/loader.js";
import { logAudit } from "../audit/logger.js";
import { consentGate } from "../guardrails/consent-check.js";
import { spokenApprovalOf, WANTED_DIFFERENTLY_METADATA, WantedDifferently, type SpokenApproval } from "../guardrails/spoken-approval.js";
import { owningChatSessionId, rootSessionOf } from "../agent/session-ids.js";
import { untilRunStops, whilePersonDecides } from "../agent/user-input-broker.js";
import { enforceAfterToolCall, enforceBeforeToolCall } from "./enforcement-hooks.js";
import { transformInboundToolArguments } from "../providers/llm-boundary.js";
import { policyAdmitsRole } from "../gateway/route-policies.js";
import {
  isRequesterApprovalCallback,
  onlySenderApproves,
  requestRoutedApproval,
  type ApprovalPendingListener,
} from "../approval/routed.js";
import { ApprovalWithdrawn } from "../approval/store.js";

const registryLog = childLogger("tool-registry");

export interface ToolHandler {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Optional per-tool timeout in ms. When set, tool execution is aborted after this duration. */
  timeoutMs?: number;
  execute: (args: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>;
  /**
   * Checked before the approval prompt: the reason this call cannot work, or nothing. A tool that
   * needs approval on every call would otherwise ask the person to approve a call it then rejects
   * for its arguments, and ask again for the corrected one. A whole result, where the call is answered
   * already and there is nothing to approve: no updates to install, a computer that does not answer.
   */
  refuse?: (args: Record<string, unknown>, context: ToolContext) => string | ToolResult | undefined | Promise<string | ToolResult | undefined>;
  /**
   * What a person deciding this call is shown beside its arguments, read when they are asked: what
   * the arguments only point to. mail_send_draft's one argument is a draft id, and the approval card
   * showed that id, not who the mail goes to or which files go with it. The consent check under
   * --auto reads the same. Its keys stand first and before an argument of the same name, and of the arguments
   * only those the tool has are shown: a model that made one up would otherwise write on the card itself.
   * Nothing, or a throw, leaves the tool's arguments alone. The call itself still runs with its arguments.
   */
  approvalView?: (args: Record<string, unknown>, context: ToolContext) => Promise<Record<string, unknown> | undefined>;
  /**
   * This call is answered by the person who sent the message, on the card in their chat, under --auto too.
   * Nobody else's yes counts: not an approval channel's, whose link anybody may hold, and not an admin's who
   * may answer for the chat. For what reaches somebody's own computer (tools/computer-use.ts).
   * With `approvedAlready` no card is shown for it. One that is shown all the same is still theirs alone.
   */
  personDecides?: (args: Record<string, unknown>, context: ToolContext) => boolean;
  /**
   * A person has already said yes to what this call is a part of, so neither the tool's tier nor
   * `personDecides` asks once more: a click in a session on a linked computer they allowed. What a scene,
   * an effect contract or the consent check asks for is still asked.
   */
  approvedAlready?: (args: Record<string, unknown>, context: ToolContext) => boolean;
  /**
   * What this call would do, when a spoken yes may approve it; undefined for a call that is approved on
   * the screen. Asked only for the tools guardrails/spoken-approval.ts names.
   */
  spokenApproval?: (args: Record<string, unknown>) => SpokenApproval | undefined | Promise<SpokenApproval | undefined>;
  /**
   * E20: Free-form description used only for embedding-based rerank.
   * When unset the reranker falls back to `description`.  Use this to add
   * paraphrases, synonyms, and example tasks that help route
   * semantically-close queries to the right tool even when the user's
   * wording doesn't match the canonical description.
   */
  embeddingDescription?: string;
  /** E20: Qualitative cost hint. "low" tools are preferred when semantic scores tie. */
  costHint?: "low" | "medium" | "high";
  /** E20: Qualitative latency hint. Same tie-break semantics as costHint. */
  latencyHint?: "low" | "medium" | "high";
  /**
   * Capability family for config-driven disabling (`tools.disabledGroups`).
   * Built-ins are mapped centrally in tools/groups.ts and leave this unset;
   * extension tools declare it inline.
   */
  group?: string;
  /**
   * SEC-106 (ADR-005): what this tool does to the world OUTSIDE the workspace.
   * Optional and additive — a tool without an effect block behaves exactly as
   * before. With `guardrails.effectContracts` at `shadow`/`enforce`, external
   * mutations emit effect receipts (terminal or UNKNOWN outcome — a timed-out
   * mutation is never assumed to have not happened), and irreversible or
   * compensatable mutations fall under the approval policy (shadow: recorded;
   * enforce: required). Tiers express PRIVILEGE; this expresses EFFECT.
   */
  effect?: ToolEffect;
}

/** SEC-106: effect contract metadata (ADR-005). */
export interface ToolEffect {
  domain: "local_workspace" | "messaging" | "calendar" | "web_mutation" | "infrastructure" | "payment" | "federation";
  reversibility: "pure" | "idempotent" | "compensatable" | "irreversible";
  dataClassification?: "public" | "internal" | "sensitive";
  supportsDryRun?: boolean;
  /** Normalized destination (host, mailbox, endpoint) computed from the RESOLVED call args. */
  target?: (args: Record<string, unknown>) => string;
}

export interface SwarmTaskAttempt {
  agentName: string;
  status: "running" | "completed" | "partial" | "failed";
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  toolCount?: number;
  iterations?: number;
  toolNames?: string[];
  /** Token usage attributed to this attempt's sub-agent execution. */
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Wall-clock duration for the attempt (finishedAt − startedAt), in ms. */
  durationMs?: number;
  /** Terminal state from the sub-agent runner (e.g. "completed", "max_iterations", "timeout"). */
  terminalState?: string;
  /** True when the attempt exceeded one or more configured per-task soft budgets. */
  budgetExceeded?: boolean;
  /** Human-readable list of which budget(s) tripped (tokens / toolCalls / durationMs). */
  budgetBreaches?: string[];
}

export interface SwarmTaskState {
  id: string;
  title: string;
  status: "pending" | "running" | "completed" | "partial" | "failed" | "blocked";
  dependsOn: string[];
  signature?: string;
  selectedAgent?: string;
  attempts: SwarmTaskAttempt[];
  output?: string;
  error?: string;
  /**
   * How many times this task's completed/partial output has been served back via
   * cross-call signature reuse (instead of re-running it). Bounds a coordinator
   * that keeps re-delegating the same already-gathered research: after the first
   * reuse the delegation pipeline stops replaying the cache and returns a hard
   * "already gathered — author/synthesize now" stop instead (audit 1fd36e04).
   */
  reuseServedCount?: number;
  /**
   * Per-task budget rollup across all attempts.
   * Lazily maintained by the delegation pipeline so observability tools can
   * answer "what did this task cost?" without re-walking attempts each time.
   */
  totals?: {
    attempts: number;
    toolCount: number;
    iterations: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    durationMs: number;
  };
}

export interface SwarmState {
  objective: string;
  startedAt: string;
  updatedAt: string;
  tasks: Record<string, SwarmTaskState>;
}


/**
 * The identity a ToolContext carries: its `identity` when that names the same user as `userId`
 * (or `userId` is unset), else `userId` alone, with no kind. Never mixed from the two.
 */
export function toolContextIdentity(ctx: Pick<ToolContext, "userId" | "identity">): Identity | undefined {
  if (ctx.identity && (ctx.userId === undefined || ctx.identity.userId === ctx.userId)) return ctx.identity;
  return ctx.userId !== undefined ? { userId: ctx.userId } : undefined;
}

/** The identity a tool call with this ToolContext runs as: see pairedIdentity. */
export function toolCallIdentity(ctx: Pick<ToolContext, "userId" | "identity">): Identity | undefined {
  return pairedIdentity(toolContextIdentity(ctx));
}

/** The caller a per-user resource guard (guardrails/resource-access.ts) checks for this call: the
 *  call's identity, whole, when its ToolContext names a user; nobody when it names none, as the
 *  guards always read `ctx.userId`. */
export function resourceGuardIdentity(ctx: Pick<ToolContext, "userId" | "identity">): Identity | undefined {
  return ctx.userId ? toolCallIdentity(ctx) : undefined;
}

/** What executeTool tells an approval callback about the call it asks for (its third argument). */
export interface ApprovalRequest {
  /** The call is a step the scene names in humanInLoopSteps. A person answers it, under --auto too. */
  humanInLoopStep: boolean;
  /** Why a person is asked when the tool alone would not ask: the consent check found no message of theirs that covers the
   *  step. Or why they are asked once more: the last try failed. */
  reason?: string;
  /** What the call would do, when a spoken yes may approve it (guardrails/spoken-approval.ts). */
  spokenApproval?: SpokenApproval;
  /** The yes is credited to the person who sent the message (a tool with an approval policy that admits
   *  them, or ToolHandler.personDecides): it must be theirs, not that of another who may answer for the
   *  chat. Called with the role they give it in, before the callback answers. */
  creditsSender?: (role: string | undefined) => void;
  /** Aborted when the run that asks is stopped: what it asks goes with it. */
  signal?: AbortSignal;
}

/** Callbacks made by autoApprovingCallback: their yes is no person's (guardrails/consent-check.ts). */
const autoApprovingCallbacks = new WeakSet<ApprovalCallback>();

/** Whether `callback` answers approvals itself (--auto) instead of asking a person. */
export function isAutoApprovingCallback(callback: ApprovalCallback | undefined): boolean {
  return callback !== undefined && autoApprovingCallbacks.has(callback);
}

/** Asks whether a tool call may run. A callback that decides by the tool's name alone ignores `request`. */
export type ApprovalCallback = (
  toolName: string,
  args: Record<string, unknown>,
  request?: ApprovalRequest,
) => Promise<boolean>;

/**
 * The approval callback of a run that approves its own tool calls: a chat turn with `--auto`, and
 * the legacy A2A route's `autoApprove`. It answers every approval itself except a humanInLoopSteps
 * step, which is enforced unconditionally. A step is a call executeTool marks as one, or one
 * `humanInLoopSteps` names. It goes to `askPerson`, still marked, and with nobody to ask it is
 * refused. Sub-agents and nested workflow turns inherit the callback, so the steps of the scenes
 * they run are asked for too.
 */
export function autoApprovingCallback(askPerson?: ApprovalCallback, humanInLoopSteps?: readonly string[]): ApprovalCallback {
  const callback: ApprovalCallback = async (toolName, args, request) => {
    if (!request?.humanInLoopStep && !humanInLoopSteps?.includes(toolName)) return true;
    if (!askPerson) {
      throw new Error(`Tool '${toolName}' requires human approval (a humanInLoopSteps step, which auto-approval never answers) but no approval channel is available`);
    }
    return askPerson(toolName, args, {
      humanInLoopStep: true,
      ...(request?.reason ? { reason: request.reason } : {}),
      ...(request?.creditsSender ? { creditsSender: request.creditsSender } : {}),
      ...(request?.signal ? { signal: request.signal } : {}),
    });
  };
  autoApprovingCallbacks.add(callback);
  return callback;
}

export interface ToolContext {
  sessionId: string;
  workspacePath: string;
  /**
   * Authenticated user that owns this turn (the JWT subject / username), if any.
   * Undefined in single-user / token mode (auth disabled). Tools use it to gate
   * access to per-user resources (mail accounts, stored credentials, compute
   * nodes) via guardResourceAccess — undefined means "no multi-user scoping".
   */
  userId?: string;
  /**
   * Who owns this turn, whole: `userId` with the account id or the principal kind it belongs to
   * (runtime/accounts.ts). Per-user storage derives from it (runtime/user-scope.ts segmentFor), so it
   * travels with `userId` and never apart: a context that sets one sets the other from the same
   * source. Absent where only `userId` was threaded; the tool wrap then pairs the name with the
   * ambient identity (toolContextIdentity, pairedIdentity).
   */
  identity?: Identity;
  /**
   * Authenticated role (JWT `role` claim) of the user that owns this turn, when under
   * active multi-user auth. Tools gate mutating actions by role (e.g. operator-only
   * knowledge-base create/manage) consistent with the REST + MCP surfaces. Undefined
   * in auth-off / channel / token mode — treated as "no role gating" (back-compat).
   */
  userRole?: string;
  /**
   * Owning conversation session for knowledge-base scope checks, when this run is
   * an ephemeral KB worker. A sub-agent's `sessionId` is rewritten to a per-run
   * `sub:<parent>:<agent>:<ts>` id, which never matches a session-scoped KB's
   * owning session — so use_knowledge_base threads the ORIGINATING session here
   * and the KB tools' access check prefers it over the derived sessionId. Unset
   * for normal turns (KB access then uses sessionId as usual).
   */
  kbAccessSessionId?: string;
  /**
   * Workspace visibility zone for this execution. "generated" (sub-agent default)
   * confines file tools to the working zones (generated/ + uploads/) via the
   * request context consulted in workspace-path.ts; "full" / undefined exposes
   * the whole workspace (runtime internals, core agents).
   */
  workspaceScope?: "full" | "generated";
  approvalCallback?: ApprovalCallback;
  /** `signal`: aborted when the run that asks is stopped, whose question goes with it. */
  inputCallback?: (question: string, choices?: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<string>;
  /**
   * Put a structured question to the person behind this turn (agent/user-input.ts) and wait for
   * the answer. ALWAYS resolves, never throws: where nobody can be asked (a channel, a scene,
   * federation, --auto) it answers "auto" / "no_channel" at once, so a tool keeps its old behaviour
   * there. Bound at the orchestrator and at every in-process sub-agent; a tool whose registration
   * sets its own timeoutMs must not ask, since that race does not pause for a person.
   */
  requestUserInput?: <T>(request: UserInputRequest<T>) => Promise<UserInputOutcome<T>>;
  onSubAgentProgress?: (event: {
    agentName: string;
    kind: "started" | "thinking" | "tool_start" | "tool_done" | "completed" | "ended" | "reasoning";
    iteration: number;
    toolName?: string;
    toolCallId?: string;
    args?: Record<string, unknown>;
    result?: string;
    metadata?: Record<string, unknown>;
    summary?: string;
    reasoning?: string;
    activity?: "planning" | "composing" | "steering";
    chars?: number;
  }) => void;
  /**
   * Post a progress message to the person (agent/turn-progress.ts): the plan record_plan stored, a
   * plan step that finished. Fire and forget. Set on the orchestrator's turn when progress
   * messages are on; a sub-agent's own context has none.
   */
  reportProgress?: (facts: TurnProgressFacts) => void;
  /**
   * Called when an approval or an ask_user question of this turn, or of a specialist it delegated to,
   * starts to wait for the person; not for a settings card or a run inside a workflow. Set where
   * reportProgress is.
   */
  onPersonAsked?: () => void;
  onComputerAction?: (action: { computerSessionId: string; actionType: string; [key: string]: unknown }) => void;
  onComputerScreenshot?: (screenshot: { computerSessionId: string; dataUrl: string; width: number; height: number; [key: string]: unknown }) => void;
  onComputerSessionState?: (sessionState: { computerSessionId: string; state: string; [key: string]: unknown }) => void;
  /** Name of the currently running agent when invoked from a sub-agent context. */
  currentAgentName?: string;
  /** When set by a scene, only these sub-agent names may be delegated to */
  allowedAgents?: string[];
  /**
   * Tool names the current caller (orchestrator turn or sub-agent) is allowed to
   * use this turn. Set by the dispatch loop. Tools that fan out to other tools —
   * e.g. run_tool_pipeline — must honor this so they cannot reach tools outside
   * the caller's grant. Undefined means "not scoped" (no extra restriction).
   */
  allowedTools?: string[];
  /**
   * Tools the caller could pull into this turn with load_tool — the lean catalog withholds them
   * from the initial grant, so `allowedTools` alone understates the caller's real reach. Set from
   * the turn's EFFECTIVE tool mode, which the runtime narrows per turn, so it never widens a turn
   * the runtime deliberately restricted.
   */
  loadableTools?: string[];
  /**
   * How many times the turn has already called a tool. A tool that dispatches other tools reads
   * this so its own budget continues the turn's rather than starting a second one; the turn loop
   * cannot see the nested calls to count them itself.
   */
  getTurnToolCallCount?: (toolName: string) => number;
  /**
   * The names of every tool call in the model response the current call belongs to, set by the
   * orchestrator's turn loop once per response. A tool that would act on the response's behalf
   * reads it to make sure no sibling call is already doing that work: record_plan folds the plan's
   * execution into its own call (orchestration.planRoundFold) only when it was the response's ONLY
   * call. Undefined (a sub-agent, a direct invocation) means "unknown" and such a tool does not act.
   */
  responseToolCalls?: readonly string[];
  /** The model response this call came in, one object per response: calls of the same response were all
   *  made before the agent could read any of their results (generate_video's tierQuestion). */
  modelResponse?: object;
  /**
   * Set by the orchestrator's turn loop once per response: the tail asked for a plan before acting
   * (the multi-domain plan-first nudge, with no correction pending), and the turn, this response
   * included, has only searched. A routing tool that would tell the model to delegate now names the
   * agent for the plan's delegate steps instead, so its result does not contradict the nudge.
   * Undefined or false (a sub-agent, a direct invocation, any other turn) leaves the pointer as it was.
   */
  planFirstPending?: boolean;
  /**
   * This turn's document excerpts ([DOCUMENT CONTEXT]), for the one delegation the runtime
   * dispatches itself on a turn the user directed to an agent (agent/directive-agent.ts). The turn
   * loop sets it for that call alone and clears it when the call returns; delegate_to_agent hands it
   * to the agent before the call's own context. It travels here and not in the call's arguments,
   * because the arguments are kept (the session history, the audit, the transcript) while the note
   * the excerpts come from is pruned at the next turn, so that a document does not outlive the turn
   * it was attached to.
   */
  delegationDocuments?: string;
  /**
   * Set by the turn loop for the one delegation to the calculator it dispatches itself
   * (agent/calculation-guard.ts): the task quotes the person's request. A tool named in there ("search
   * with web_search for the price, then …") is no instruction to the calculator, so the call is not
   * handed back for it.
   */
  delegationQuotesRequest?: boolean;
  /**
   * The agent the user directed this turn to (`--agent`, RunTurnOptions.directiveAgent), set by the
   * runtime on such a turn only. A delegation naming that agent is served by signature reuse only
   * from that agent's own earlier run (tools/sub-agent.ts): served another agent's result for the
   * same task, the named agent never ran.
   */
  directiveAgent?: string;
  /**
   * Tool names that MUST pause for human approval regardless of tier defaults.
   * Enforced unconditionally — cannot be bypassed by config or tier settings.
   */
  humanInLoopSteps?: string[];
  /** The turn runs with `--auto`: its approvalCallback (autoApprovingCallback) answers every
   *  approval itself except a humanInLoopSteps step, which it passes on to a person. */
  autoApprove?: boolean;
  /** The turn runs with nobody watching (RunTurnOptions.unattended, resolved). A workflow step's
   *  nested turn inherits it. */
  unattended?: boolean;
  /**
   * Told when a call of a tool with an approval policy waits for an approver instead of the
   * requester (approval/routed.ts), so the chat can say so; may return a function told how the wait
   * ended. Unset, executeTool uses the one the request context carries (RunTurnOptions).
   */
  onApprovalPending?: ApprovalPendingListener;
  /**
   * How this call was approved, set by executeTool for the handler of a tool with an approval
   * policy (guardrails/tool-tiers.ts ToolApprovalPolicy), so the tool can record who actually
   * approved it: "requester" when the person who sent the message, whom the policy admits, approved
   * on their own card (`approvedBy` and `approverRole` as they were when they answered, which need
   * not be the session's owner or stored role), "routed" when an approver decided it (`approvalId`
   * names the request). Such a handler receives a shallow copy of the call's context carrying it.
   * Unset for every other call: a tool without a policy runs with its context exactly as before,
   * and one called from inside such a handler with the handler's context gets a copy without it.
   */
  approval?: {
    via: "requester" | "routed";
    approvalId?: string;
    approvedBy?: Identity;
    approverRole?: string;
  };
  /** Override sub-agent maxIterations for delegated tasks this turn. */
  maxIterationsOverride?: number;
  /** Override the per-turn timeout in ms for delegated tasks. 0 disables timeout inheritance. */
  turnTimeoutOverrideMs?: number;
  /**
   * Set ONLY for the terminal auto-build-after-research delegation. An operator Stop means
   * "stop gathering more — build NOW from what we have," not "abort the build too": so this
   * one bounded build delegation is exempt from the operator-stop latch that otherwise blocks
   * new delegations. Never set on the open research/coordination path (that latch still
   * prevents runaway re-delegation after Stop).
   */
  allowDelegationAfterOperatorStop?: boolean;
  /** Shared turn-local swarm state for orchestration and recovery. */
  swarmState?: SwarmState;
  /** Optional live callback whenever swarm state changes during a turn. */
  onSwarmState?: (state: SwarmState) => void;
  /**
   * What the user typed this turn, handed to every specialist the turn delegates to (and to theirs)
   * beside the orchestrator's task. One object for the whole turn: mid-turn messages are pushed
   * into it, so a delegation dispatched after one arrived carries it too. Unset outside a turn.
   */
  turnUserWords?: TurnUserWords;
  /**
   * The up-front judge's verdict that answering this turn needs outside facts
   * (orchestration.upfrontSourceSensitiveClassifier), set by the runtime on the orchestrator's own
   * turn only — never on a workflow step (nested, or a queued scene or job on the scene worker), a
   * directed (`--agent`) turn or a specialist's context.
   * One object per turn, shared by reference with every context spread from the orchestrator's.
   * `outsideEngaged` names the first agent this turn that can reach outside the workspace — one
   * dispatched or redirected to, an ephemeral agent, or a workflow run (`workflow:<name>`); once
   * it is set the research gate's turn trigger stays off.
   */
  turnEvidence?: { required: true; outsideEngaged?: string };
  /**
   * Internal: this delegation is a member of a plan / parallel batch / task graph and is not that
   * batch's evidence gather point, so the research gate's turn trigger does not apply to it.
   */
  _turnGatherExempt?: boolean;
  /**
   * Abort signal from the parent turn — propagated to sub-agent delegations.
   * When aborted, delegation loops exit early and return a cancellation error.
   */
  signal?: AbortSignal;
  /**
   * Aborted to ask the work under this call to wrap up: a delegation's run ends after its current
   * step and hands back what it has, as at its deadline, and tries no further fallback agent. The
   * hard `signal` discards instead. Set per member by the fan-out tools that pause for a steering
   * message (agent/steering-checkpoint.ts), and handed down so a coordinator's own runs wrap up too.
   */
  windDownSignal?: AbortSignal;
  /**
   * The ids of the turn's steering messages this caller has already read: a specialist's run folds
   * them in at each iteration (agent/sub-agent.ts). Unset for the orchestrator, which has read what
   * its runtime drained. A fan-out tool pauses for any other (agent/steering-checkpoint.ts).
   */
  steeringSeenIds?: () => ReadonlySet<string>;
  /**
   * Internal: this call runs as a member of a fan-out that pauses for steering itself, so a fan-out
   * inside it (a direct plan step naming parallel_delegate) does not pause for the same message.
   * A specialist run as such a member sets it for its own tools too: its caller reads the message.
   */
  _steeringCheckpointOwned?: true;
  /**
   * The notes a fan-out's caller sends this piece of it while it runs (the resuming call's `tell`,
   * agent/steering-checkpoint.ts): a delegation's run reads them at each iteration. Set per member,
   * and not handed to the run's own tools: a note is for the piece it was sent to.
   */
  callerNotes?: CallerNotes;
  /**
   * When the current turn began (epoch ms). Lets a tool tell this turn's state from a previous
   * turn's leftovers — the turn-plan slot, for one, outlives the turn that recorded it.
   */
  turnStartedAt?: number;
  /**
   * Per-turn agent invocation counters for loop enforcement.
   * Tracks how many times each agent has been called this turn.
   * Internal — populated automatically on first delegation.
   */
  _turnAgentCounts?: Map<string, number>;
  /**
   * Optional per-agent repeat-cap overrides for deliberate coordinator fan-out.
   * Internal — used by orchestration tools to permit repeated specialists on partitioned work.
   */
  _turnAgentRepeatLimitOverrides?: Record<string, number>;
  /**
   * Optional total delegation budget override for explicit orchestration batches.
   * Internal — keeps planned fan-out from tripping the default turn budget.
   */
  _turnTotalDelegationLimitOverride?: number;
  /**
   * Active reusable workflow execution stack for nested workflow/self-reentry guards.
   * Internal — propagated by run_workflow into nested turns and delegations.
   */
  _workflowExecutionStack?: string[];
  /**
   * When set, this turn is a tool development session.
   * Iteration limits are lifted and the tool-dev-warden provides oversight instead.
   */
  _toolDevSessionId?: string;
  /**
   * Absolute epoch-ms deadline for this turn (Date.now() + the resolved turn timeout, at the
   * moment the turn's abort timer is armed). When set, sub-agent delegation clamps a specialist's
   * timeout to the parent's REMAINING budget (orchestration.clampSubAgentTimeoutToParent) so it is
   * never handed more time than the turn has left. Propagates unchanged through nested delegations.
   * Internal. Undefined when the turn has no timeout (unlimited / max effort).
   */
  _turnDeadlineMs?: number;
  /** The same deadline as it stands NOW, after every credit (a human wait moves it the moment the
   *  wait ends). A delegation reads this; a function, so a spread copy of the context stays live. */
  _liveTurnDeadlineMs?: () => number | undefined;
  /**
   * Per-turn per-path overwrite tracker for the write_file regeneration nudge
   * (orchestration.detectWriteChurnOverwrite). Keyed by workspace-relative path;
   * counts near-identical overwrites so a builder that re-emits a file from the top
   * (instead of appending the remainder after a completion-limit cut-off) gets a soft
   * append nudge. Internal — lazily created by write_file. Stable across a turn's
   * tool calls (same ToolContext), like _turnAgentCounts.
   */
  _turnWriteChurnTracker?: Map<string, { count: number }>;
  /**
   * The turn's delegated runs that the loop brake acted on or the warden stopped
   * (agent/delegation-loop-notes.ts). One array per turn, shared by reference with every nested
   * delegation like _turnAgentCounts, so a loop two levels down reaches the frame, a re-dispatch,
   * the artifact gate and the turn oversight. Internal — created by the runtime, or lazily by the
   * first delegation.
   */
  _turnLoopRuns?: import("../agent/delegation-loop-notes.js").TurnLoopRecord[];
}

export interface ToolResult {
  status?: "success" | "failure" | "needs_info";
  success: boolean;
  output: string;
  error?: string;
  metadata?: Record<string, unknown>;
  /**
   * SEC-106: set by a FAILING tool when the request may have been dispatched
   * and acted on before the failure (timeout mid-flight, connection lost after
   * send). Drives the effect receipt's `unknown` outcome — an unknown-outcome
   * mutation must never be blindly retried. Leave unset when the failure
   * provably happened before dispatch (DNS, connection refused, validation).
   */
  dispatchUncertain?: boolean;
  /**
   * Set by a FAILING tool that turned the request away before doing anything — an invalid request
   * it asks to have reissued, corrected. The runtime does not count such a call against the tool's
   * per-turn allowance, once per tool and turn: under a cap of one the corrected call was itself
   * turned away as over the limit.
   */
  rejectedBeforeEffect?: boolean;
}

const _registry = new Map<string, ToolHandler>();

/**
 * The ONLY tools permitted to carry `requiresSandbox` — the built-ins that
 * genuinely spawn a locked-down `docker run` for the untrusted work, and the
 * calculation service, whose container does nothing else. executeTool
 * fail-closes any other tool that declares requiresSandbox (a plugin/extension
 * that would run in-process while claiming isolation). Kept in lockstep with the
 * requiresSandbox:true entries in guardrails/tool-tiers.ts TOOL_TIER_MAP.
 */
export const SELF_SANDBOXING_TOOLS: ReadonlySet<string> = new Set([
  "shell_exec", "run_script", "run_test_suite",
  "git_commit", "git_checkout", "git_tag", "git_push", "git_clone",
  "tool_dev_start", "tool_dev_test",
  // Runs in the calc-mcp container, in a locked process per call (docker/calc-mcp).
  "mcp__calc__run_calculation",
]);

export function registerTool(handler: ToolHandler): void {
  if (!isToolAllowed(handler.name)) {
    throw new Error(`Cannot register blocked tool: ${handler.name}`);
  }
  // Config-driven disabling (tools.disabledGroups / disabledTools): skip with
  // a log rather than throw — registration happens via side-effect imports at
  // boot, and a disabled family must not abort startup.
  if (isToolDisabled(handler.name, handler.group)) {
    registryLog.info(
      { tool: handler.name, group: resolveToolGroup(handler.name, handler.group) },
      "tool disabled by config — not registered"
    );
    return;
  }
  if (_registrationPolicy) {
    const admitted = _registrationPolicy(handler);
    if (!admitted) return;
    _registry.set(handler.name, admitted);
    return;
  }
  _registry.set(handler.name, handler);
}

/**
 * Decides what a registered tool becomes: itself, a replacement (a stub), or nothing (left out).
 * Only the harness-lab process installs one (harness-lab/tool-policy.ts).
 */
export type ToolRegistrationPolicy = (handler: ToolHandler) => ToolHandler | null;

let _registrationPolicy: ToolRegistrationPolicy | null = null;

/**
 * Apply `policy` to every tool registered now and to every one registered later, so a tool a late
 * import or a sync registers cannot slip past it. Returns a function that removes the policy for
 * later registrations (the tools it already changed stay changed).
 */
export function installToolRegistrationPolicy(policy: ToolRegistrationPolicy): () => void {
  _registrationPolicy = policy;
  for (const [name, handler] of [..._registry]) {
    const admitted = policy(handler);
    if (admitted) _registry.set(name, admitted);
    else _registry.delete(name);
  }
  return () => {
    if (_registrationPolicy === policy) _registrationPolicy = null;
  };
}

export function unregisterTool(name: string): void {
  _registry.delete(name);
}

export function getTool(name: string): ToolHandler | undefined {
  return _registry.get(name);
}

export function getAllTools(): ToolHandler[] {
  return [..._registry.values()];
}

export function getToolsAsLLMDefs(allowedTools?: string[]): LLMToolDef[] {
  let tools = [..._registry.values()];
  if (allowedTools) {
    const allowed = new Set(allowedTools); // O(N+M) instead of O(N×M) per turn
    tools = tools.filter(t => allowed.has(t.name));
  }
  return tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

// ── E20: Task-aware tool rerank ──────────────────────────────────────────
// Embedding cache keyed on `name::description::embeddingDescription` so
// dev-time edits to a tool's wording invalidate the cache automatically.

const _toolEmbeddingCache = new Map<string, Float32Array>();
const _toolEmbeddingInflight = new Map<string, Promise<Float32Array | null>>();
const HINT_WEIGHT: Record<"low" | "medium" | "high", number> = {
  low: 0.02,
  medium: 0,
  high: -0.015,
};

function _toolEmbeddingKey(h: ToolHandler): string {
  return `${h.name}::${h.description}::${h.embeddingDescription ?? ""}`;
}

/**
 * A search text in the tool catalog's language, English (agent/routing-english.ts): the task or
 * query a search runs on, or a tool's own entry before it is embedded. Imported on use — that
 * module sits above this one.
 */
async function inCatalogLanguage(kind: "query" | "entry", text: string, budgetMs?: number): Promise<string> {
  try {
    const english = await import("../agent/routing-english.js");
    return kind === "query" ? (await english.routingEnglish(text, budgetMs)).text : await english.catalogEnglish(text);
  } catch {
    return text;
  }
}

/**
 * How long a sub-agent's tool ranking waits for its task in English. The ranking only orders the
 * tools the agent holds anyway, and it stands between a delegation and the agent's first model
 * call: a long task takes the translation tier over two seconds, and is ranked as written then.
 */
const TOOL_RERANK_ENGLISH_BUDGET_MS = 1_500;

function _toolEmbeddingText(h: ToolHandler): string {
  const paraphrase = h.embeddingDescription ?? "";
  return paraphrase
    ? `Tool: ${h.name}\nDescription: ${h.description}\nAlso: ${paraphrase}`
    : `Tool: ${h.name}\nDescription: ${h.description}`;
}

async function _getToolEmbedding(h: ToolHandler): Promise<Float32Array | null> {
  const key = _toolEmbeddingKey(h);
  const cached = _toolEmbeddingCache.get(key);
  if (cached) return cached;
  const inflight = _toolEmbeddingInflight.get(key);
  if (inflight) return inflight;
  const p = (async () => {
    const vec = await computeQueryEmbedding(await inCatalogLanguage("entry", _toolEmbeddingText(h)));
    if (vec) _toolEmbeddingCache.set(key, vec);
    return vec;
  })();
  _toolEmbeddingInflight.set(key, p);
  try {
    return await p;
  } finally {
    _toolEmbeddingInflight.delete(key);
  }
}

/**
 * E20: Reorder the given tool definitions by semantic relevance to `task`.
 *
 * Non-destructive — tools with unavailable embeddings retain their input
 * order at the tail. Tie-breaks prefer lower `costHint` / `latencyHint`.
 * When embeddings are unavailable the input list is returned unchanged.
 *
 * `report.ranked` is set when the order is the full ranking — the query embedded and every
 * registered tool's embedding was available — so a caller can tell it from a fallback (input order,
 * or failed tools pushed to the tail) and keep only a real ranking (agent/sub-agent-tool-order.ts).
 */
export async function rerankToolsForTask(
  defs: LLMToolDef[],
  task: string,
  minTools = 1,
  report?: { ranked?: boolean },
): Promise<LLMToolDef[]> {
  // Skip the rerank embedding for small toolsets — they fit the model's attention and don't
  // need semantic ordering (B24, orchestration.toolRerankMinTools). minTools=1 preserves the
  // original no-op-for-<=1 behaviour for callers that don't pass a threshold.
  if (!task || defs.length <= minTools || !isEmbeddingAvailable()) return defs;

  // The tools are described in English; a task in another language is ranked against them in
  // English too.
  const queryVec = await computeQueryEmbedding(await inCatalogLanguage("query", task, TOOL_RERANK_ENGLISH_BUDGET_MS));
  if (!queryVec) return defs;

  let embeddingMissing = false;
  const scored = await Promise.all(
    defs.map(async (def, idx) => {
      const handler = _registry.get(def.name);
      if (!handler) return { def, score: -Infinity, idx };
      const vec = await _getToolEmbedding(handler);
      if (!vec) {
        embeddingMissing = true;
        return { def, score: -Infinity, idx };
      }
      const sim = cosineSimilarity(queryVec, vec);
      const costAdj = HINT_WEIGHT[handler.costHint ?? "medium"];
      const latAdj = HINT_WEIGHT[handler.latencyHint ?? "medium"];
      return { def, score: sim + costAdj + latAdj, idx };
    }),
  );

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });
  if (report && !embeddingMissing) report.ranked = true;
  return scored.map(s => s.def);
}

export function _clearToolEmbeddingCacheForTests(): void {
  _toolEmbeddingCache.clear();
  _toolEmbeddingInflight.clear();
}

/**
 * Semantic tool search — returns the top-N most relevant tool handlers for
 * a natural-language task description, using the cached per-tool embeddings
 * that `warmToolEmbeddings` pre-computes.  The shared path so callers
 * (the `search_tools` tool, future tool-routing logic, dashboard surfaces)
 * don't re-implement the same cosine-similarity walk and don't accidentally
 * re-embed the same tool text via the short-TTL query cache.
 *
 * Returns scored results so callers can apply a relevance threshold or
 * surface the score to operators.  Falls back to keyword matching when
 * the embedding provider is unavailable so unit tests + offline operators
 * still get useful output.
 */
export async function searchToolsByEmbedding(
  query: string,
  topN = 8,
  handlers?: ToolHandler[],
): Promise<{ name: string; description: string; score: number; mode: "embedding" | "keyword" | "empty" }[]> {
  const candidates = handlers ?? [..._registry.values()];
  if (candidates.length === 0 || !query.trim()) return [];
  // Searched in the catalog's language, by meaning and by words alike.
  query = await inCatalogLanguage("query", query);

  if (isEmbeddingAvailable()) {
    const queryVec = await computeQueryEmbedding(query);
    if (queryVec) {
      const scored = await Promise.all(
        candidates.map(async (handler) => {
          const vec = await _getToolEmbedding(handler);
          if (!vec) return null;
          const sim = cosineSimilarity(queryVec, vec);
          const costAdj = HINT_WEIGHT[handler.costHint ?? "medium"];
          const latAdj = HINT_WEIGHT[handler.latencyHint ?? "medium"];
          return {
            name: handler.name,
            description: handler.description,
            score: sim + costAdj + latAdj,
            mode: "embedding" as const,
          };
        }),
      );
      const ranked = scored
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, topN);
      if (ranked.length > 0) return ranked;
    }
  }

  // Keyword fallback — token-overlap with description + embeddingDescription.
  const q = query.toLowerCase().trim();
  const queryTokens = q.split(/\s+/).filter((t) => t.length > 2);
  const ranked = candidates
    .map((handler) => {
      const text = `${handler.name} ${handler.description} ${handler.embeddingDescription ?? ""}`.toLowerCase();
      let score = 0;
      if (text.includes(q)) score = 1;
      else if (queryTokens.length > 0) {
        const hits = queryTokens.filter((token) => text.includes(token)).length;
        score = hits / queryTokens.length;
      }
      return {
        name: handler.name,
        description: handler.description,
        score,
        mode: "keyword" as const,
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);

  return ranked;
}

/**
 * Pre-warm embeddings for the given tools (or every registered tool when
 * `toolNames` is omitted).  Used at gateway startup after MCP / plugin /
 * dynamic-tool loaders complete so the first `rerankToolsForTask` call in a
 * live turn doesn't pay the full embedding-batch latency.  Called again
 * incrementally whenever a new external surface (MCP server, plugin) brings
 * fresh tools into the registry.
 *
 * Cheap when embeddings are unavailable (returns immediately) and idempotent
 * (anything cached is skipped).  Failures inside individual embedding calls
 * are swallowed — a missing vector just means that tool falls back to input
 * order in the reranker, which is the same behavior we'd see lazily.
 */
export async function warmToolEmbeddings(
  toolNames?: string[],
): Promise<{ warmed: number; skipped: number; durationMs: number }> {
  const startedAt = Date.now();
  if (!isEmbeddingAvailable()) {
    return { warmed: 0, skipped: 0, durationMs: 0 };
  }

  const targets: ToolHandler[] = toolNames
    ? toolNames.map((n) => _registry.get(n)).filter((h): h is ToolHandler => !!h)
    : [..._registry.values()];

  // IN BATCHES, AND NOT PAST A BATCH THE PROVIDER COULD NOT ANSWER. This used to send one request
  // per tool, all at once. On 2026-10-23 the model host's name stopped resolving (each lookup failed
  // after ~4 s): ~250 lookups held the four resolver threads every DNS lookup shares, the gateway's
  // own connections to Redis and processmem timed out behind them, and the gateway never started
  // listening. A batch is one request; a batch that comes back empty ends the warm-up, and tools
  // are embedded on demand when a turn first needs them.
  let warmed = 0;
  let skipped = 0;
  const pending: ToolHandler[] = [];
  for (const handler of targets) {
    if (_toolEmbeddingCache.has(_toolEmbeddingKey(handler))) skipped += 1;
    else pending.push(handler);
  }
  for (let start = 0; start < pending.length; start += TOOL_EMBEDDING_WARM_BATCH) {
    const batch = pending.slice(start, start + TOOL_EMBEDDING_WARM_BATCH);
    const vectors = await computeTextEmbeddings(await Promise.all(batch.map((handler) => inCatalogLanguage("entry", _toolEmbeddingText(handler)))));
    let answered = 0;
    batch.forEach((handler, i) => {
      const vec = vectors[i];
      if (!vec) return;
      _toolEmbeddingCache.set(_toolEmbeddingKey(handler), vec);
      answered += 1;
    });
    warmed += answered;
    if (answered === 0) break;
  }

  return { warmed, skipped, durationMs: Date.now() - startedAt };
}

/** Tools embedded per warm-up request. */
export const TOOL_EMBEDDING_WARM_BATCH = 64;

/**
 * Repair a tool call whose name was mangled by the model.
 * Some models emit `tool_name(arg=val, …)` as the function name instead of
 * using the structured name + arguments fields.  Detect the pattern of a `(`
 * inside the name and split it back apart so downstream validation sees the
 * correct tool name.
 */
export function normalizeToolCall(tc: { name: string; arguments: Record<string, unknown> }): void {
  const parenIdx = tc.name.indexOf("(");
  if (parenIdx < 0) return;

  const realName = tc.name.slice(0, parenIdx).trim();
  if (!realName) return;

  const argsGood = tc.arguments && !("_parse_error" in tc.arguments) && Object.keys(tc.arguments).length > 0;

  if (!argsGood) {
    const tail = tc.name.slice(parenIdx + 1);
    const closeParen = tail.lastIndexOf(")");
    const raw = (closeParen >= 0 ? tail.slice(0, closeParen) : tail).trim();

    if (raw) {
      // Attempt 1: wrap in braces and parse as JSON
      try {
        const parsed = JSON.parse(`{${raw}}`);
        if (typeof parsed === "object" && parsed !== null) {
          tc.arguments = parsed as Record<string, unknown>;
        }
      } catch {
        // Attempt 2: Python-style kwargs  key="val", key=True, key=123
        const obj: Record<string, unknown> = {};
        const re = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(true|false|null|\d+(?:\.\d+)?))/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(raw)) !== null) {
          const key = m[1]!;
          const strVal = m[2] ?? m[3];
          const lit = m[4];
          if (strVal !== undefined) { obj[key] = strVal; }
          else if (lit !== undefined) {
            const lo = lit.toLowerCase();
            if (lo === "true") obj[key] = true;
            else if (lo === "false") obj[key] = false;
            else if (lo === "null") obj[key] = null;
            else obj[key] = Number(lit);
          }
        }
        if (Object.keys(obj).length > 0) tc.arguments = obj;
      }
    }
  }

  tc.name = realName;
}

/** SEC-106: resolve an effect target defensively — a throwing resolver must
 *  never break the call, and the receipt then simply omits the target. */
function safeEffectTarget(effect: ToolEffect, args: Record<string, unknown>): string | undefined {
  try {
    return effect.target?.(args)?.slice(0, 200);
  } catch {
    return undefined;
  }
}

// ── SEC-106 unknown-outcome retry guard (ADR-005 transition invariant) ───────
// A mutation whose receipt recorded outcome UNKNOWN may have been acted on by
// the destination — re-firing the identical request risks a double mutation
// (double deploy, duplicate mail). Retry of such a call therefore requires a
// verified non-execution, an idempotency key at the destination, or operator
// resolution — never a blind re-send. This in-process ledger tracks unknown
// outcomes per (session, tool, request hash); a later TERMINAL receipt for the
// same request clears the marker (the outcome is then known).
const UNKNOWN_EFFECT_TTL_MS = 10 * 60_000;
const MAX_UNKNOWN_EFFECTS = 500;
const _unknownEffects = new Map<string, number>(); // "session\0tool\0requestHash" → recordedAt

function unknownEffectKey(sessionId: string, tool: string, requestHash: string): string {
  return `${sessionId}\0${tool}\0${requestHash}`;
}

function sweepUnknownEffects(): void {
  const cutoff = Date.now() - UNKNOWN_EFFECT_TTL_MS;
  for (const [key, at] of _unknownEffects) {
    if (at < cutoff) _unknownEffects.delete(key);
  }
  // Bounded belt: evict oldest insertion past the cap.
  while (_unknownEffects.size > MAX_UNKNOWN_EFFECTS) {
    const oldest = _unknownEffects.keys().next().value;
    if (oldest === undefined) break;
    _unknownEffects.delete(oldest);
  }
}

export function _resetUnknownEffectsForTests(): void {
  _unknownEffects.clear();
}

// The same ledger, for a handler that tells its requests apart better than its arguments can: a
// sign-in (tools/credentials.ts) is the same request on the same page and a new one once the page
// has moved on, and only the handler sees the page. `requestKey` names the request within `tool`
// (it never collides with the argument hashes above, which are 16 hex digits); entries expire with
// the ledger's TTL, and the handler may hold a shorter window when it reads them.

/** Mark `requestKey` of `tool` in this session as having an unknown outcome. */
export function noteUnknownOutcome(sessionId: string, tool: string, requestKey: string): void {
  sweepUnknownEffects();
  _unknownEffects.set(unknownEffectKey(sessionId, tool, requestKey), Date.now());
}

/** When `requestKey` was last marked unknown in this session, or undefined (never, expired or since cleared). */
export function unknownOutcomeRecordedAt(sessionId: string, tool: string, requestKey: string): number | undefined {
  sweepUnknownEffects();
  return _unknownEffects.get(unknownEffectKey(sessionId, tool, requestKey));
}

/** The request's outcome is known now: drop its mark. */
export function clearUnknownOutcome(sessionId: string, tool: string, requestKey: string): void {
  _unknownEffects.delete(unknownEffectKey(sessionId, tool, requestKey));
}

// ── Tool-call authorizers (CoreExtension.authorizeToolCall) ──────────────────
/** A call an authorizer is asked about. `ctx.userRole` is the role the call answers to, resolved
 *  as the call's own role or else the one its work carries (RequestContext.callerRole). */
export interface ToolCallAuthorizationRequest {
  name: string;
  args: Record<string, unknown>;
  ctx: ToolContext;
}

/** The reason a call is refused, or nothing to let it through. */
export type ToolCallAuthorizer = (call: ToolCallAuthorizationRequest) => string | undefined | Promise<string | undefined>;

const _toolCallAuthorizers: Array<{ source: string; authorize: ToolCallAuthorizer }> = [];

/**
 * Register a tool-call authorizer (the extension loader does, for each extension's
 * authorizeToolCall, in load order). executeTool asks every one before the tool's own refusal and
 * before any approval prompt, so a call that will be refused never shows an approval card.
 */
export function registerToolCallAuthorizer(source: string, authorize: ToolCallAuthorizer): void {
  _toolCallAuthorizers.push({ source, authorize });
}

/** Test hook: forget every registered tool-call authorizer. */
export function _resetToolCallAuthorizersForTests(): void {
  _toolCallAuthorizers.length = 0;
}

/**
 * The first refusal any authorizer gives, with the authorizer's source; undefined when all let the
 * call through. An authorizer that throws refuses the call (fails closed): it exists to say no.
 */
async function toolCallAuthorizerRefusal(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ source: string; error: string } | undefined> {
  for (const { source, authorize } of _toolCallAuthorizers) {
    let refusal: string | undefined;
    try {
      refusal = await authorize({ name, args, ctx });
    } catch (err) {
      registryLog.error({ err, tool: name, source }, "A tool-call authorizer threw; the call is refused");
      refusal = `Tool '${name}' was refused: its authorization check failed.`;
    }
    if (typeof refusal === "string" && refusal.trim()) return { source, error: refusal };
  }
  return undefined;
}

/**
 * What the model reads after the user said no, behind the "denied by user" that interventions.ts,
 * sub-agent.ts and workflow-catalog.ts recognise a decline by. Without it, of 32 lab runs with a
 * declined switch_model 3 asked again (a second approval card, then the loop brake) and 7 told the
 * user "I cannot switch models"; with it 0 and 0 (2026-11-08).
 */
export const USER_DECLINED = "It was not done. Do not ask for it again in this turn or look for another way to do it: tell the user it was not done.";
/** The same after a no that came with what is to be different: those words are on their way to the turn. */
const USER_WANTS_IT_DIFFERENT = "It was not done. What is to be different they have said in a message that follows this result: do it the way they say there.";
/**
 * And for a run that does not read those words, because its caller does: a piece of a fan-out
 * (agent/steering-checkpoint.ts), and whatever runs inside a workflow, whose session is one of its own.
 */
const USER_TOLD_THE_CALLER = "It was not done. The user wants it different, and whoever gave you this task has their words and may send you a note. Do not ask for it again as it was: without such a note, report that it was not done.";

function formatApprovalWait(timeoutMs: number): string {
  if (timeoutMs % 60_000 === 0) return `${timeoutMs / 60_000} min`;
  return `${Math.round(timeoutMs / 1000)} s`;
}

/** Whether an approval policy admits a role; a role that is not known is admitted by none. */
function policyAdmits(policy: ToolApprovalPolicy, role: string | undefined): role is string {
  return role !== undefined && policyAdmitsRole({ roles: [...policy.approverRoles] }, role);
}

/**
 * Who asks for a call, and as which role. In a turn a signed-in person sent (RequestContext.sender:
 * the chat socket, AG-UI), that person as they are now, not the session's owner: an admin may drive
 * another account's chat, whose turn answers to that owner's role (agent/turn-role.ts).
 * Otherwise the call's own (a job's owner, an A2A or MCP caller): the ToolContext's role, else the
 * request context's.
 */
function callRequester(context: ToolContext): { sender?: TurnSender; identity?: Identity; role?: string } {
  const sender = currentRequestContext()?.sender?.();
  if (sender) return { sender, identity: sender.identity, role: sender.role };
  return { identity: toolCallIdentity(context), role: context.userRole ?? currentRequestContext()?.callerRole };
}

/**
 * Whether the person who sent the message drives a chat of their own (the identity the call acts
 * as): an admin driving another account's chat is not asked on the card, and the call is routed
 * with the admin as the one who asked. A chat that names no owner is anyone's who may drive it, as
 * session access has it.
 */
function sendsInOwnChat(sender: TurnSender, context: ToolContext): boolean {
  const owner = toolCallIdentity(context);
  return !recordHasOwner(owner) || ownsRecord(sender.identity, owner);
}

/**
 * Who approves a call to a tool with an approval policy (guardrails/tool-tiers.ts
 * ToolApprovalPolicy). The requester's own approval card serves only the person who sent the
 * message (callRequester), in a chat of their own, with a role the policy admits now, when no second
 * person is required, and only through a callback that really asks them (approval/routed.ts
 * requesterApprovalCallback): `--auto`, the legacy A2A route's autoApprove, a scene's approval
 * channel or any callback that answers by itself never grants such a call. Every other call is
 * routed to the approvers, with that person as the one who asked, and waits here for one of them.
 *
 * Returns `card` when the requester's card is to be asked (executeTool asks it next, as for any
 * tool, and requesterCardApproval credits the answer), the approval once an approver granted the
 * call, or the refusal.
 */
async function approveUnderPolicy(
  name: string,
  args: Record<string, unknown>,
  context: ToolContext,
  policy: ToolApprovalPolicy,
): Promise<{ card: true } | { approval: NonNullable<ToolContext["approval"]> } | { refused: ToolResult }> {
  const { sender, identity: requester, role: requesterRole } = callRequester(context);
  if (sender && sendsInOwnChat(sender, context) && policyAdmits(policy, requesterRole) && !policy.distinctApprover
    && context.autoApprove !== true && isRequesterApprovalCallback(context.approvalCallback)) {
    return { card: true };
  }

  const config = getConfig();
  const timeoutMs = config.approvals?.routedTimeoutMs ?? config.gateway.approvalTimeoutMs;
  const onPending = context.onApprovalPending ?? currentRequestContext()?.onApprovalPending;
  const routed = await untilRunStops(context, (stopped) => requestRoutedApproval({
    toolName: name,
    args,
    sessionId: context.sessionId,
    ...(requester ? { requester } : {}),
    ...(requesterRole ? { requesterRole } : {}),
    approverRoles: policy.approverRoles,
    distinctApprover: policy.distinctApprover === true,
    timeoutMs,
    signal: stopped,
    ...(onPending ? { onPending } : {}),
  }));
  if (routed.approved && routed.decidedBy) {
    return {
      approval: {
        via: "routed",
        ...(routed.approvalId ? { approvalId: routed.approvalId } : {}),
        ...(routed.decidedBy.identity ? { approvedBy: routed.decidedBy.identity } : {}),
        approverRole: routed.decidedBy.role,
      },
    };
  }
  const approvers = policy.approverRoles.join(" or ");
  if (routed.outcome === "timeout") {
    return { refused: { success: false, output: "", error: `Tool '${name}' approval timed out (no ${approvers} responded within ${formatApprovalWait(timeoutMs)})` } };
  }
  if (routed.outcome === "cancelled") {
    return { refused: { success: false, output: "", error: `Tool '${name}' approval was withdrawn: the run stopped before a ${approvers} decided` } };
  }
  return { refused: { success: false, output: "", error: `Tool '${name}' execution denied by user (a ${approvers} declined it). ${USER_DECLINED}` } };
}

/**
 * How a call the requester approved on their own card was approved, read once they answered: the
 * person who sent the message, in the role they answered with (`givenAs`), which on a page they
 * opened since can be another than the one the message was sent in; else as they are now. Refused when
 * the policy does not admit that role (it changed while the card was open), so a handler never
 * credits a role its approver had lost.
 */
function requesterCardApproval(
  name: string,
  policy: ToolApprovalPolicy,
  givenAs: string | undefined,
): { approval: NonNullable<ToolContext["approval"]> } | { refused: ToolResult } {
  const sender = currentRequestContext()?.sender?.();
  const role = givenAs ?? sender?.role;
  if (!sender || !policyAdmits(policy, role)) {
    return { refused: { success: false, output: "", error: `Tool '${name}' was not run: the person who approved it no longer holds ${policy.approverRoles.join(" or ")}` } };
  }
  return { approval: { via: "requester", ...(sender.identity ? { approvedBy: sender.identity } : {}), approverRole: role } };
}

/**
 * A call as the person deciding it sees it: what the tool's approvalView says, then the tool's other arguments,
 * and none the model made up beside them. Only the arguments when the view gives nothing or fails: the person
 * is still asked, about the call as it stands. A tool without a view is shown with all it was given: another
 * server's tool may read an argument its description does not name.
 */
async function approvalShownArgs(handler: ToolHandler, args: Record<string, unknown>, context: ToolContext): Promise<Record<string, unknown>> {
  if (!handler.approvalView) return args;
  const own = Object.keys((handler.parameters["properties"] ?? {}) as object).filter((key) => key in args).map((key) => [key, args[key]] as const);
  let view: Record<string, unknown> | undefined;
  try {
    view = await handler.approvalView(args, context);
  } catch (err) {
    registryLog.warn({ err, tool: handler.name }, "approvalView failed: the person is shown the arguments alone");
  }
  return { ...view, ...Object.fromEntries(own), ...view };
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolContext,
  /** The model's id for this call, made ambient for the handler (currentRequestContext). */
  meta?: { toolCallId?: string },
): Promise<ToolResult> {
  const def = getToolTier(name);

  if (def.tier === ToolTier.FOUR_BLOCKED) {
    return { success: false, output: "", error: `Tool '${name}' is blocked by security policy` };
  }

  const handler = _registry.get(name);
  if (!handler) {
    // Suggest tools that share the same prefix (e.g. "browser") so the LLM can self-correct
    const prefix = name.split("_")[0] ?? "";
    const similar = prefix
      ? [..._registry.keys()].filter(n => n.startsWith(prefix + "_") || n === prefix).sort()
      : [];
    const hint = similar.length > 0 ? ` Similar available tools: ${similar.join(", ")}.` : "";
    return { success: false, output: "", error: `Tool '${name}' is not registered.${hint}` };
  }

  // A model that saw the extensions' LLM-boundary view (a fork's pseudonyms) writes its arguments in that view: back to
  // what the person meant before anything here reads them, so the authorizers, the approval card and the tool all see
  // the same arguments (providers/llm-boundary.ts inboundToolArguments). The arguments as given without such a hook.
  args = transformInboundToolArguments(name, args);

  // The role this call answers to: its own context's, else the one its work carries (a context
  // built without one, inside a turn or a run that has one).
  const userRole = context.userRole ?? currentRequestContext()?.callerRole;

  // Extension authorizers (CoreExtension.authorizeToolCall), before the tool's own refusal and the
  // approval gate: a call that will be refused must not first ask the person to approve it.
  if (_toolCallAuthorizers.length > 0) {
    const refused = await toolCallAuthorizerRefusal(name, args, userRole === context.userRole ? context : { ...context, userRole });
    if (refused) {
      // The arguments stay out of the row: they are what the caller may not act on.
      logAudit("tool_call_refused", {
        tool: name,
        ...(userRole ? { role: userRole } : {}),
        source: refused.source,
      }, { sessionId: context.sessionId, severity: "warn" });
      return { success: false, output: "", error: refused.error };
    }
  }

  // requiresSandbox is a REAL, fail-closed contract — not documentation.
  // These built-ins genuinely dispatch the untrusted work into a locked-down
  // `docker run` (see shell.ts / git.ts / run-test-suite.ts / tool-develop.ts).
  // ANY other tool whose tier declares requiresSandbox — a plugin or extension
  // registering an in-process execute — is making a FALSE isolation claim: it
  // would run with full gateway authority while advertising a sandbox. Refuse
  // it (fail closed) so the flag can never mislead an operator or bypass review.
  if (def.requiresSandbox && !SELF_SANDBOXING_TOOLS.has(name)) {
    return {
      success: false,
      output: "",
      error: `Tool '${name}' declares requiresSandbox but has no sandboxed execution path — refused. A tool that runs in-process must not claim sandbox isolation; route its untrusted work through shell_exec/run_script, or register it at a non-sandbox tier.`,
    };
  }

  if (handler.refuse) {
    const refusal = await handler.refuse(args, context);
    if (refusal) return typeof refusal === "string" ? { success: false, output: "", error: refusal } : refusal;
  }

  // Per-call approval:
  //  1. Tier-level default (requiresPerCallApproval, but for a call that only looks something up), OR
  //  2. Scene-declared humanInLoopSteps — ENFORCED UNCONDITIONALLY, cannot be bypassed (the
  //     callback is told, ApprovalRequest.humanInLoopStep, so a callback that approves by itself,
  //     autoApprovingCallback, asks a person for it), OR
  //  3. SEC-106 effect policy (enforce mode): an irreversible/compensatable external
  //     mutation requires approval even when the TIER alone would not — tiers express
  //     privilege, not effect (a Tier-1 webhook can trigger a deployment). Shadow mode
  //     records where this WOULD have gated (effect_approval_would_block audit) so the
  //     policy can be calibrated on real traffic before it blocks anything.
  const effectContractsMode = getConfig().guardrails.effectContracts;
  const isExternalMutation = handler.effect !== undefined && handler.effect.domain !== "local_workspace";
  const effectDemandsApproval = effectContractsMode !== "off"
    && isExternalMutation
    && (handler.effect!.reversibility === "irreversible" || handler.effect!.reversibility === "compensatable");
  const effectRequestHash = effectContractsMode !== "off" && isExternalMutation
    ? createHash("sha256").update(JSON.stringify(args ?? {})).digest("hex").slice(0, 16)
    : undefined;

  // SEC-106 retry guard: refuse (enforce) or record (shadow) an IDENTICAL
  // re-invocation of a non-idempotent external mutation whose previous outcome
  // is UNKNOWN — it may already have happened. Idempotent/pure effects are safe
  // to retry by definition (the destination absorbs duplicates).
  if (effectRequestHash !== undefined
    && (handler.effect!.reversibility === "irreversible" || handler.effect!.reversibility === "compensatable")) {
    sweepUnknownEffects();
    const priorUnknownAt = _unknownEffects.get(unknownEffectKey(context.sessionId, name, effectRequestHash));
    if (priorUnknownAt !== undefined) {
      logAudit("effect_retry_after_unknown", {
        tool: name,
        requestHash: effectRequestHash,
        priorUnknownAt: new Date(priorUnknownAt).toISOString(),
        enforced: effectContractsMode === "enforce",
      }, { sessionId: context.sessionId, severity: "warn" });
      if (effectContractsMode === "enforce") {
        return {
          success: false,
          output: "",
          error: `Tool '${name}' was already invoked with these exact arguments and its outcome is UNKNOWN (the request may have been dispatched and acted on). Blind retry risks a double mutation. Verify the outcome first, change the request, or escalate to the operator.`,
        };
      }
    }
  }

  const senderDecides = handler.personDecides?.(args, context) ?? false;
  const approvedAlready = handler.approvedAlready?.(args, context) ?? false;
  const sceneRequiresApproval = (context.humanInLoopSteps?.includes(name) ?? false) || (senderDecides && !approvedAlready);
  const tierRequiresApproval = (callAsksForApproval(def, args) && !approvedAlready) || sceneRequiresApproval;
  if (effectDemandsApproval && effectContractsMode === "shadow" && !tierRequiresApproval) {
    const wouldBlockTarget = safeEffectTarget(handler.effect!, args);
    logAudit("effect_approval_would_block", {
      tool: name,
      domain: handler.effect!.domain,
      reversibility: handler.effect!.reversibility,
      ...(wouldBlockTarget !== undefined ? { target: wouldBlockTarget } : {}),
    }, { sessionId: context.sessionId, severity: "warn" });
  }
  const requiresApproval = tierRequiresApproval || (effectDemandsApproval && effectContractsMode === "enforce");

  // DID THE PERSON ASK FOR THIS? (guardrails/consent-check.ts). A step a person approves on its own
  // card needs no second opinion; every other step that acts outside — a browser click that
  // submits, a webhook, an external mutation, a gated tool under --auto — is checked against the
  // person's own words. Shadow mode records the verdict; enforce mode sends an uncovered step to a
  // person, marked as a humanInLoopStep so auto-approval passes it on instead of answering it.
  const personApproves = requiresApproval && (def.approval !== undefined
    || (context.approvalCallback !== undefined && !isAutoApprovingCallback(context.approvalCallback)));
  // The call as the person and the consent check see it (ToolHandler.approvalView).
  let shownArgs = requiresApproval || isExternalMutation ? await approvalShownArgs(handler, args, context) : args;
  const consent = requiresApproval && !def.approval && !context.approvalCallback
    ? { kind: "proceed" as const } // refused below: nobody could be asked anyway
    : await consentGate(name, shownArgs, {
      externalMutation: isExternalMutation,
      requiresApproval,
      personApproves,
      allowedBefore: approvedAlready,
      sessionId: context.sessionId,
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.turnUserWords ? { turnWords: context.turnUserWords } : {}),
    });
  if (consent.kind === "stopped") return { success: false, output: "", error: new ApprovalWithdrawn(name).message };
  const consentAsks = consent.kind === "ask_person";
  // A step that is asked about only now gets the same card.
  if (consentAsks && shownArgs === args) shownArgs = await approvalShownArgs(handler, args, context);

  // What the handler runs with: the call's own context, or for a tool with an approval policy a
  // copy that says how this call was approved (ToolContext.approval). Such a call asks the approval
  // callback below only when the policy leaves it to the requester's own card (`cardPolicy`, whose
  // answer is credited after it); otherwise an approver has decided it already.
  let handlerContext = context;
  let asksApprovalCallback = requiresApproval || consentAsks;
  let cardPolicy: ToolApprovalPolicy | undefined;
  let cardGivenAs: string | undefined;
  let senderAnswered = false;
  if (requiresApproval && def.approval) {
    const gate = await approveUnderPolicy(name, args, context, def.approval);
    if ("refused" in gate) return gate.refused;
    if ("card" in gate) {
      cardPolicy = def.approval;
    } else {
      handlerContext = { ...context, approval: gate.approval };
      asksApprovalCallback = false;
    }
  } else if (context.approval) {
    // A call made from inside such a handler, with its context: that call's approval is not this one's.
    const { approval: _callersApproval, ...ownContext } = context;
    handlerContext = ownContext;
  }

  if (asksApprovalCallback) {
    const { approvalCallback } = context;
    if (approvalCallback) {
      // A step a scene declares, one the consent check asks about, one that reaches somebody else and
      // one with an approval policy are approved on the screen, whatever the tool.
      const automatic = autoApprovingCallbacks.has(approvalCallback);
      const screenOnly = automatic || sceneRequiresApproval || consentAsks || effectDemandsApproval || def.approval !== undefined;
      const spokenApproval = screenOnly ? undefined : await spokenApprovalOf(handler, args);
      let approved: boolean;
      let runStopped = false;
      const ask = async (stopped?: AbortSignal): Promise<boolean> => {
        const yes = await approvalCallback(name, shownArgs, {
          humanInLoopStep: sceneRequiresApproval || consentAsks,
          ...(consent.kind === "ask_person" ? { reason: consent.question } : {}),
          ...(spokenApproval ? { spokenApproval } : {}),
          ...(cardPolicy || senderDecides ? { creditsSender: (role: string | undefined) => { cardGivenAs = role; senderAnswered = true; } } : {}),
          ...(stopped ? { signal: stopped } : {}),
        });
        runStopped = stopped?.aborted === true;
        return yes;
      };
      // One that approves by itself passes these on to the person (autoApprovingCallback).
      const asksPerson = !automatic || sceneRequiresApproval || consentAsks;
      if (asksPerson) context.onPersonAsked?.();
      try {
        // The run's clocks hold meanwhile, as for a question: with them running, a specialist whose
        // approval went unanswered for five minutes read as one that had been generating for five.
        approved = await (asksPerson ? whilePersonDecides(context, ask) : ask(context.signal));
      } catch (err) {
        // The approval callback may reject for three reasons:
        //   1. Timeout (no user response within the window) — message includes "timed out"
        //   2. Explicit user denial — message includes "denied by user"
        //   3. The run was stopped meanwhile — message includes "was withdrawn"
        // Propagate the rejection message directly so interventions.ts can classify it.
        const message = err instanceof Error ? err.message : `Tool '${name}' approval failed`;
        // Neither: the call comes back changed. Like a question the tool puts back, it is no failure.
        if (err instanceof WantedDifferently) {
          const toldTheCaller = context._steeringCheckpointOwned || rootSessionOf(context.sessionId) !== owningChatSessionId(context.sessionId);
          return {
            success: false,
            output: "",
            error: `${message}. ${toldTheCaller ? USER_TOLD_THE_CALLER : USER_WANTS_IT_DIFFERENT}`,
            metadata: { ...WANTED_DIFFERENTLY_METADATA },
          };
        }
        return {
          success: false,
          output: "",
          error: /denied by user/i.test(message) ? `${message}. ${USER_DECLINED}` : message,
        };
      }
      // Whatever the answer: it was for a run that is over. An approval channel says no when its request
      // is withdrawn, which nobody did, and one that does not follow the signal can say yes after the Stop.
      if (runStopped) {
        return { success: false, output: "", error: new ApprovalWithdrawn(name).message };
      }
      if (!approved) {
        return { success: false, output: "", error: `Tool '${name}' execution denied by user. ${USER_DECLINED}` };
      }
      // A yes that no card of theirs has credited came from somebody else, or from nobody.
      if (senderDecides && !senderAnswered) {
        return { success: false, output: "", error: onlySenderApproves(name).message };
      }
    } else {
      // No approval channel available — block the call rather than silently skip the gate
      return {
        success: false,
        output: "",
        error: consent.kind === "ask_person" && !requiresApproval
          ? `Tool '${name}' was not run: no message from the person covers this step, and nobody can be asked here. Tell the person what you would do and let them ask for it.`
          : `Tool '${name}' requires human approval but no approval channel is available`,
      };
    }
  }
  if (cardPolicy) {
    const answered = requesterCardApproval(name, cardPolicy, cardGivenAs);
    if ("refused" in answered) return answered.refused;
    handlerContext = { ...context, approval: answered.approval };
  }

  // Span the tool call so traces show how a turn fanned out across tools.
  // Attributes intentionally exclude args (privacy + payload size); the
  // result is summarized via success / error length only. We dual-emit the
  // native `starlingai.*` attrs AND the standard `gen_ai.*` semconv attrs (with
  // the `execute_tool {name}` span name) so a GenAI-aware backend renders this
  // as a tool call — additive, our own dashboards are unaffected.
  // Enforcement hooks (tools/enforcement-hooks.ts): a capped tool is refused before it runs.
  const capped = enforceBeforeToolCall(name, context);
  if (capped) return capped;
  return withSpan(
    genAi.toolSpanName(name),
    {
      ...genAi.toolAttributes(name),
      "starlingai.tool.name": name,
      "starlingai.tool.tier": def.tier,
      "starlingai.session.id": context.sessionId,
      ...(context.currentAgentName ? { "starlingai.agent.name": context.currentAgentName } : {}),
    },
    async (span) => {
      // Per-tool timeout enforcement.
      //
      // Wrap handler.execute in try/catch so a thrown exception (e.g.
      // run_workflow → resolveStep → getScene returning null → throw)
      // becomes a normal ToolResult failure instead of bubbling out of
      // the executor.  Without this catch the runtime's per-iteration
      // dispatch in agent/runtime.ts would re-throw, the turn would die
      // silently, and the audit pipeline would never log
      // tool_call_failed (audit session 5b7a67ba, May 2026).
      let result: ToolResult;
      const runHandler = async (): Promise<ToolResult> => {
        try {
          // Make the owning user + workspace zone available downstream (mail-service
          // identity forwarding, workspace-path zone enforcement) without threading
          // them through every call signature.
          return await runWithRequestContext(
            {
              // Spread the ambient store FIRST so attribution (sessionId / agentName /
              // callSite) and a sweep's pre-resolved userScopeSegment survive the tool
              // boundary. Rebuilding the context from two fields dropped them, so any
              // model call issued inside a tool handler produced a NULL-session
              // provider row — the exact gap the attribution was added to close.
              ...(currentRequestContext() ?? {}),
              // The identity this call acts as, whole: the ambient one when the ToolContext names
              // nobody or the ambient user (a delegated sub-agent whose ToolContext did not thread
              // it still resolves per-user stores to the owning user; never clobbered to nobody),
              // else the ToolContext's own. Never its name with the ambient account: a
              // `workflow:<x>` run inside alice's turn would read and write alice's storage.
              identity: toolCallIdentity(context),
              // The role this call answers to, so a run the tool starts answers to it too.
              ...(userRole ? { callerRole: userRole } : {}),
              workspaceScope: context.workspaceScope,
              // Always this call's own id (or none): an inherited one would pin a question raised
              // by a nested run's call to the call that started that run.
              toolCallId: meta?.toolCallId,
            },
            () => handler.execute(args, handlerContext),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            success: false,
            output: "",
            error: `Tool '${name}' threw an exception: ${message}`,
          };
        }
      };
      if (handler.timeoutMs && handler.timeoutMs > 0) {
        const timeoutPromise = new Promise<ToolResult>((resolve) => {
          const timer = setTimeout(() => {
            // dispatchUncertain: the handler was already running when the race
            // expired — an external request it made may have been dispatched.
            resolve({ success: false, output: "", error: `Tool '${name}' timed out after ${handler.timeoutMs}ms`, dispatchUncertain: true });
          }, handler.timeoutMs!);
          timer.unref();
        });
        result = await Promise.race([runHandler(), timeoutPromise]);
      } else {
        result = await runHandler();
      }
      // A hint after a recurring error, a write checked at once (tools/enforcement-hooks.ts).
      result = enforceAfterToolCall(name, args, context, result);
      // For an interface with a stage, which can show the result itself (agent/stage.ts).
      if (result.success) {
        try {
          currentRequestContext()?.stageResults?.note(name, result.output, currentRequestContext()?.agentName);
        } catch (err) {
          registryLog.warn({ err, tool: name }, "The result cannot be shown on the stage");
        }
      }
      span.setAttribute("starlingai.tool.success", result.success);
      if (!result.success && result.error) {
        span.setAttribute("starlingai.tool.error", result.error.slice(0, 240));
      }
      // SEC-106 effect receipt: every external-mutation call leaves a replayable
      // record with a TERMINAL OR UNKNOWN outcome. `unknown` is driven by the
      // STRUCTURAL `dispatchUncertain` flag (set by the registry's own timeout
      // race and by tools that classify their transport failures) — never by
      // matching error text, which both misses tool-internal timeouts and
      // false-positives on remote error bodies that mention timeouts. An
      // unknown-outcome mutation may have been acted on and must never be
      // blindly retried.
      if (effectContractsMode !== "off" && handler.effect && effectRequestHash !== undefined) {
        const unknownOutcome = !result.success && result.dispatchUncertain === true;
        const target = safeEffectTarget(handler.effect, args);
        logAudit("effect_receipt", {
          effectId: randomUUID(),
          tool: name,
          domain: handler.effect.domain,
          reversibility: handler.effect.reversibility,
          ...(target !== undefined ? { target } : {}),
          requestHash: effectRequestHash,
          outcome: result.success ? "succeeded" : unknownOutcome ? "unknown" : "failed",
          approvalRequired: requiresApproval,
        }, { sessionId: context.sessionId, severity: unknownOutcome ? "warn" : "info" });
        // Retry-guard bookkeeping: an unknown outcome marks this exact request;
        // a later TERMINAL outcome for the same request clears it (now known).
        const guardKey = unknownEffectKey(context.sessionId, name, effectRequestHash);
        if (unknownOutcome) _unknownEffects.set(guardKey, Date.now());
        else _unknownEffects.delete(guardKey);
      }
      return result;
    },
  );
}
