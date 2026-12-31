/**
 * Sub-agent tools
 *
 * delegate_to_agent — hand a task off to a named specialist sub-agent
 * list_agents       — enumerate configured sub-agents (so the orchestrator can pick)
 */

import { createHash } from "node:crypto";
import { registerTool, getAllTools, searchToolsByEmbedding, executeTool, toolCallIdentity, type SwarmState, type SwarmTaskAttempt, type SwarmTaskState, type ToolContext, type ToolResult } from "./registry.js";
import { runSubAgent, runSubAgentWithStats, type SubAgentLoopEnforced, type SubAgentToolFailure, type SubAgentWardenStop } from "../agent/sub-agent.js";
import { delegationMilestone } from "../agent/turn-progress.js";
import { STAGE_TOOL } from "../agent/stage.js";
import { shownForTask } from "../agent/delegation-user-words.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { agentNameIsCoordinator } from "../agent/coordinator-agents.js";
import { CALCULATOR_AGENT } from "../agent/calculator.js";
import {
  agentPermitted,
  DEFAULT_MAX_AGENT_CALLS_PER_TURN,
  DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN,
  getPerAgentDelegationLimit,
  getTotalDelegationLimit,
  totalDelegationsThisTurn,
} from "./delegation-limits.js";
import { capOutcomeForUnbackedFigures, createFanOutExecutionRecords, readExecutionRecord, readMaskedRuns, type DelegatedExecutionRecord, type MaskedDelegatedRun } from "../agent/delegated-run-record.js";
import { buildPriorLoopNote } from "../agent/delegation-loop-notes.js";
import { runAsWriteSibling, SiblingWriteGroup } from "../agent/sibling-write-ownership.js";
import { delegationHasUserFile } from "../agent/delegation-file-input.js";
import { collectArtifactRecords, isScreenshot } from "../agent/artifact-metadata.js";
import { ALL_AGENTS_FAILED_LEAD, formatDelegatedOutput } from "../agent/runtime-evidence-dump.js";
import { isBlankBrowserPage } from "./browser-page-report.js";
import { COMPUTER_AGENT, linkedComputersNamed, namesLinkedComputer, namesMachine } from "./linked-computers.js";
// Leaf module shared with agent/sub-agent.ts so the soft deadline and the hard deadline
// are derived from ONE precedence rule; deriving them separately is how they drifted.
import {
  resolveDelegationCeilingMs,
  resolveDelegationDeadlineMs,
  resolveSoftDeadlineOffsetMs,
} from "../agent/sub-agent-turn-budget.js";
// Importing runArchitectFallback also runs ./ephemeral-agent-factory.ts's top-level
// registerTool side effect, so create_ephemeral_agent stays registered when this
// module loads. The factory imports a few shared helpers back from here
// (isWebReachingToolName, looksLikeFailureResult, looksLikeArtifactDeliverableMiss);
// that ESM cycle is safe because every cross-module binding is only dereferenced at
// call time, never during module evaluation (runArchitectFallback is invoked from
// executeDelegationWithFallback below, never at top level).
import { runArchitectFallback } from "./ephemeral-agent-factory.js";
// Agent-routing cluster (semantic routing + capability gates) extracted to
// ./agent-routing.ts. The dependency is one-directional: this module imports from
// agent-routing.ts (and re-exports its public surface for back-compat); agent-routing.ts
// never imports the delegation-execution singletons from here.
import {
  resolveAgentRouting,
  taskRequiresExternalResearch,
  agentIsResearchCapable,
  agentGathersDirectly,
  agentCfgGathers,
  preferResearchCapableCandidates,
  preferFormatProducingCandidates,
  agentCfgIsMetaFactory,
  agentIsMetaFactory,
  pickResearchFallbackAgent,
  agentCfgIsResearchCapable,
  agentCfgReachesOutsideWorkspace,
  agentCfgEngagesTurnSource,
  agentCfgWorksOnlyFromHandedText,
  agentCfgReadsOnlyUploads,
  agentCfgOnlyReadsOpenBrowserTab,
  agentCfgDrivesSharedBrowser,
  evidenceGatherPoint,
  lookupAgentCapabilities,
  taskNamesWebAddress,
  filterCandidatesByExecutionCapability,
  explicitAgentsCoverTaskExecution,
  countRoutingQueryContentTokens,
  shortenOverspecifiedRoutingQuery,
  uniqueNames,
  logRoutingEvaluated,
  SEMANTIC_AGENT_ROUTING_MIN_SCORE,
  type AgentRoutingCandidate,
  type AgentRoutingResolution,
  type FileInPlay,
  type RoutingSelectionReason,
} from "./agent-routing.js";
import {
  looksLikePlanningOnlyResult,
  parseFinalAnswerTag,
  carriesConcreteEvidence,
  everyWorkToolCallFailed,
  ARTIFACT_PRODUCING_TOOLS,
  agentCfgCanFulfillArtifactTask,
  delegationAsksForFile,
  deliverableParameterSchema,
  readDelegationDeliverable,
  type DelegationDeliverable,
  looksLikeInfrastructureFailure,
  looksLikeOnlyFailureStubs,
  partialResultHasSubstantiveEvidence,
  classifyDelegationResult,
  narrativeOnlyReason,
  narrativeOnlyFailureText,
  formatArtifactReferencesForSharedContext,
} from "./delegation-artifact-classification.js";
import {
  bestOfTwoApplies,
  parseSelectorAnswer as parseBestOfTwoSelectorAnswer,
  runBestOfTwo,
  SELECTOR_SYSTEM as BEST_OF_TWO_SELECTOR_SYSTEM,
  selectorUser as bestOfTwoSelectorUser,
} from "../agent/best-of-two.js";
import { resolveRoutingTierProvider } from "../agent/routing-tier-provider.js";
import { checkBuiltPage } from "./page-check.js";
// Re-export the classifiers external modules/tests import via "./sub-agent.js" so the god-file
// extraction stays call-site-transparent (ephemeral-agent-factory, source-sensitive-delegation, tests).
export {
  looksLikeArtifactDeliverableMiss,
  agentCfgCanFulfillArtifactTask,
  looksLikeFailureResult,
  looksLikeInfrastructureFailure,
  looksLikeOnlyFailureStubs,
  partialResultHasSubstantiveEvidence,
  classifyDelegationResult,
  isNarrativeOnlyDeliverableFailure,
  formatArtifactReferencesForSharedContext,
  readDelegationDeliverable,
  type DelegationClassification,
  type DelegationDeliverable,
} from "./delegation-artifact-classification.js";
import { extractInlineHtmlDocument, looksLikeCompleteHtmlDocument } from "../agent/deliverable-intent.js";
import { getConfig } from "../config/loader.js";
import { getSession } from "../agent/session.js";
import { recordAccount } from "../runtime/user-scope.js";
import { getEmbeddingSearchStatus } from "../providers/embeddings.js";
import { applyActiveModelPreset, createChatProvider, getEmbeddingProvider, getChatProviderForTier, tierModelDefaults } from "../providers/index.js";
import type { ChatProvider } from "../providers/lmstudio.js";
import { effectiveOrchestration } from "../runtime/effort-context.js";
import { normalizeDelegationTaskLanguage } from "../agent/delegation-language.js";
import { attemptRestatementRescue } from "../agent/routing-restatement.js";
import { primeRoutingEnglish, routingEnglish } from "../agent/routing-english.js";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { appendOutcome, extractTaskKeywords, type AgentCostProfile } from "../agent/outcomes.js";
import { readPromotedAgents } from "../agent/promoted-agents.js";
import { agentIsAuthoritativeSource } from "../agent/authoritative-source.js";
import { agentsRefusedToCaller } from "../agent/full-scope-agent-floor.js";
import { emitSwarmEvent } from "../swarm/bus.js";
import { announceAgentCapability } from "../swarm/capabilities.js";
import { clearTaskBids, collectTaskBids, DEFAULT_AUTONOMOUS_BID_WINDOW_MS, isAutonomousBiddingStarted } from "../swarm/bidding.js";
import { isTaskLeaseCurrent, publishTaskLeaseResult, releaseTaskLease, startTaskLeaseHeartbeat, tryAcquireTaskLease, waitForTaskLeaseResult } from "../swarm/locks.js";
import { defaultChildReserve, reconcileMissionBudget, reserveMissionBudget, type BudgetDimensions, type BudgetReservation } from "../swarm/mission-budget.js";
import { deriveChildContract, getOrCreateRootContract } from "../swarm/mission-contract.js";
import { appendEvidenceClaim } from "../swarm/evidence-ledger.js";
import { getMissionStore } from "../swarm/mission-store.js";
import { admitToProvider, releaseProviderPermit, renewProviderPermit, type CapacityPermit } from "../swarm/capacity-broker.js";
import { formatSharedContextForPrompt, appendPartialResult, claimAgentMessages, extractFactsFromOutput, writeSharedFact, searchSharedFacts, searchPartialResults, readAllFacts, currentTurnFactKeys, writeTaskGraphDefinition, deleteTaskGraphDefinition, writeTaskGraphNodeStarted, deleteTaskGraphStartedMarkers } from "../swarm/memory.js";
import { turnStartMs } from "./turn-start.js";
import { computeTaskGraphNodeKey, readTaskGraphLedger, recordCompletedTaskGraphNode } from "../swarm/task-graph-ledger.js";
import { deriveSharedSessionId } from "./memory.js";
import { graphPromoteFact } from "../memory/graph-service.js";
import { recordCapabilityGap } from "../agent/self-improve.js";
import { longRunningGenerationManager } from "../agent/long-running-generation.js";

const log = childLogger("tool:sub-agent");
import { isCanonicalResearchSliceTask } from "../agent/source-sensitive-delegation.js";
import { delegationAgentsOf, type NestedToolCall } from "../agent/turn-tool-contribution.js";
import { awaitQuorum } from "../agent/delegation-quorum.js";
import {
  STEERED,
  applyStopAndDrop,
  applyTell,
  fanOutPauseReport,
  fanOutRunOptions,
  holdPausedFanOut,
  markSteeringAnnounced,
  peekPausedFanOut,
  startCheckpointMember,
  takePausedFanOut,
  hasTell,
  tellParameterSchema,
  tellReportLine,
  unreadNoteIds,
  untilSettledOrSteered,
  watchSteering,
  droppedFilesClause,
  type CheckpointMember,
  type FanOutResume,
} from "../agent/steering-checkpoint.js";
import { filesWrittenBy } from "../swarm/run-writes.js";
import { shouldCheckSubAgentDisagreement, checkSubAgentDisagreement } from "../agent/sub-agent-disagreement.js";

// Re-export the agent-routing public surface so existing importers of
// "./sub-agent.js" (gateway, discovery-prefetch, swarm/bidding, tests) keep working
// unchanged after the extraction to ./agent-routing.ts.
export {
  resolveAgentRouting,
  computeHybridRoutingScore,
  isCircuitOpen,
  shortenOverspecifiedRoutingQuery,
  taskRequiresExternalResearch,
  isWebReachingToolName,
  isWebGatheringToolName,
  agentCfgIsResearchCapable,
  agentCfgIsMetaFactory,
  requiredExecutionCapabilities,
  filterCandidatesByExecutionCapability,
  explicitAgentsCoverTaskExecution,
  SEMANTIC_AGENT_ROUTING_MIN_SCORE,
  type AgentRoutingCandidate,
  type AgentRoutingResolution,
} from "./agent-routing.js";

const SERVER_EXECUTION_AGENT_NAMES = new Set(["shell_agent", "ops_triage", "infrastructure_agent"]);

function buildSemanticRoutingMetadata(resolution: AgentRoutingResolution): Record<string, unknown> {
  const status = getEmbeddingSearchStatus();
  const configuredModel = getConfig().agents.defaults.model.embeddingModel;
  const semanticConfigured = Boolean(configuredModel);
  const semanticAvailable = resolution.mode === "hybrid";
  const semanticUnavailableReason = semanticConfigured && !semanticAvailable
    ? status.lastError ?? resolution.semanticUnavailableReason ?? "embedding_index_unavailable"
    : undefined;

  return {
    semanticAvailable,
    semanticConfigured,
    embeddingModel: status.model ?? configuredModel ?? null,
    indexedAgentCount: status.indexedAgentCount,
    totalAgentCount: status.totalAgentCount,
    embeddingRetryScheduled: status.retryScheduled,
    ...(semanticUnavailableReason ? { semanticUnavailableReason } : {}),
    ...(status.lastFailedAgent ? { embeddingLastFailedAgent: status.lastFailedAgent } : {}),
    ...(status.lastFailureAt ? { embeddingLastFailureAt: status.lastFailureAt } : {}),
  };
}

function formatSemanticUnavailableNote(metadata: Record<string, unknown>): string {
  if (metadata["semanticConfigured"] !== true || metadata["semanticAvailable"] === true) return "";
  const reason = typeof metadata["semanticUnavailableReason"] === "string"
    ? metadata["semanticUnavailableReason"]
    : "embedding index unavailable";
  const indexed = typeof metadata["indexedAgentCount"] === "number" ? metadata["indexedAgentCount"] : 0;
  const total = typeof metadata["totalAgentCount"] === "number" ? metadata["totalAgentCount"] : 0;
  return `\n⚠ Semantic agent search is configured but unavailable (${reason}; indexed ${indexed}/${total}). Keyword candidate ranking is disabled for this search.`;
}

function formatCostProfile(profile: AgentCostProfile): string {
  const tokenStr = profile.avgTokens > 0 ? `~${profile.avgTokens.toLocaleString()} tokens/run` : "";
  const iterStr = `~${profile.avgIterations} iter/run`;
  const rateStr = `${Math.round(profile.successRate * 100)}% success`;
  const parts = [rateStr, tokenStr, iterStr].filter(Boolean).join(" | ");
  return `\n  Stats (${profile.runs} runs): ${parts}`;
}

function formatRoutingCandidate(candidate: AgentRoutingCandidate): string {
  const matchLine = candidate.matchedTerms.length > 0
    ? `\n  Matches: ${candidate.matchedTerms.join(", ")}`
    : "";
  const capabilities = candidate.capabilities.length > 0
    ? `\n  Capabilities: ${candidate.capabilities.join(", ")}`
    : "";
  const costNote = candidate.costProfile ? formatCostProfile(candidate.costProfile) : "";
  const scorePct = `${Math.round(candidate.score * 100)}%`;
  return `**${candidate.name}** (${candidate.model})\n  ${candidate.description}\n  Confidence: ${candidate.confidence} (${scorePct} skill match)${capabilities}${matchLine}${costNote}`;
}

/**
 * Whether a routing top match is strong enough to IMPERATIVELY prescribe
 * delegating to it (the "NEXT ACTION: delegate to X NOW" hint). Only HIGH
 * confidence qualifies. A merely-medium top match can be a wrong-but-plausible
 * embedding hit (e.g. image_creator topping "current weather forecast
 * retrieval"), and imperatively pushing it steers weaker models to the wrong
 * specialist — so medium/low top matches fall through to the neutral "review
 * the candidate list" wording instead. Single source for all three hint sites
 * (search_agents, its shortened-retry, and list_agents) to prevent drift.
 */
function isStrongRoutingMatch(candidate: { confidence: string }): boolean {
  return candidate.confidence === "high";
}

/**
 * The pointer a strong match gets, for every site that emits one. On a turn whose tail asks for a
 * plan before acting (ToolContext.planFirstPending) it names the agent for the plan's delegate
 * steps instead of telling the model to delegate now. In session 9991d150 the nudge asked for
 * record_plan, search_agents' result said "Call delegate_to_agent ... NOW", and the next response
 * sent two delegations: the second was dropped and no plan was recorded. Any other turn gets the
 * old line, byte for byte.
 */
function strongMatchPointer(agentName: string, ctx: Pick<ToolContext, "planFirstPending">): string {
  return ctx.planFirstPending === true
    ? `➡ NEXT ACTION: Use agentName="${agentName}" for the delegate steps of your record_plan.`
    : `➡ NEXT ACTION: Call delegate_to_agent(agentName="${agentName}", task="<your task>") NOW.`;
}

// ─── ephemeral-agent / architect factory ──────────────────────────────────────
// The ephemeral-agent cluster (getEphemeralGenerationSettings, requestArchitectSpec,
// normalizeArchitectModel, validateEphemeralToolSelection, maybePromoteEphemeral,
// runArchitectFallback, GRANTABLE_TOOLS, EXECUTION_TOOL_FAMILIES, and the
// create_ephemeral_agent tool) was extracted verbatim to ./ephemeral-agent-factory.ts.
// runArchitectFallback is imported back here for executeDelegationWithFallback. The
// factory module is imported for its side effect so create_ephemeral_agent stays
// registered when this module is loaded (the side-effect import lives with the other
// top-level imports). The shared capability-gate helpers (isWebReachingToolName,
// taskRequiresExternalResearch, …) were extracted verbatim to ./agent-routing.ts and
// are imported back at module top for the delegation-execution path below.

interface DelegationRequest {
  agentName?: string;
  task: string;
  context?: string;
  fallbackAgents?: string[];
  routingQuery?: string;
  skillMatchThreshold?: number;
  taskId?: string;
  taskTitle?: string;
  dependsOn?: string[];
  /**
   * Allow reuse of an EARLIER same-signature task's evidence even though this request carries
   * a taskId. parallel_delegate auto-allocates a fresh `parallel_N` id per slice, so without
   * this its slices never consult cross-call signature reuse and a coordinator re-running the
   * same canonical research in a later round repeats the whole thing (audit d20a9a5e). Graph
   * nodes (caller-pinned ids) leave this off so distinct nodes are never cross-matched.
   */
  allowSignatureReuse?: boolean;
  /**
   * What the dispatching call declared the delegation must hand back (DelegationDeliverable in
   * ./delegation-artifact-classification.ts): the model's `deliverable` argument, or "file" from
   * the runtime's own corrective build and artifact repair. "file" makes a run that wrote nothing
   * a missed deliverable; undeclared or "answer", only a write the run's output claims is judged
   * (looksLikeClaimedWriteMiss). The pre-run gates read it through delegationAsksForFile.
   */
  deliverable?: DelegationDeliverable;
}

interface TaskGraphNodeInput {
  id: string;
  title?: string;
  agentName?: string;
  task: string;
  context?: string;
  dependsOn?: string[];
  fallbackAgents?: string[];
  routingQuery?: string;
  skillMatchThreshold?: number;
  /** Raw model argument; read with readDelegationDeliverable. */
  deliverable?: unknown;
}

export function withDelegationFanoutAllowance(ctx: ToolContext, agentNames: Array<string | undefined>, plannedDelegations: number): ToolContext {
  return raiseDelegationAllowance(ctx, agentNames, plannedDelegations, () => 0);
}

/**
 * The allowance for a batch of a recorded plan's steps (execute_plan): each agent may run once more
 * per step of the batch than it already has this turn. The repeat cap stops a model re-delegating
 * the same work by hand; a plan scheduled its steps up front, and the executor charges every one to
 * delegate_to_agent's own per-turn limit. The fan-out allowance (the batch's own count) left a
 * sequence of three steps on one specialist refused at the third, and a retried step refused once
 * its agent had run twice — the retry the executor itself asks for. The turn's counters are created
 * on the caller's context first, so every batch's copy adds to the same tally.
 */
export function withScheduledDelegationAllowance(ctx: ToolContext, agentNames: Array<string | undefined>, plannedDelegations: number): ToolContext {
  if (!ctx._turnAgentCounts) ctx._turnAgentCounts = new Map();
  if (!ctx._turnLoopRuns) ctx._turnLoopRuns = [];
  const turnCounts = ctx._turnAgentCounts;
  return raiseDelegationAllowance(ctx, agentNames, plannedDelegations, (agentName) => turnCounts.get(agentName) ?? 0);
}

function raiseDelegationAllowance(
  ctx: ToolContext,
  agentNames: Array<string | undefined>,
  plannedDelegations: number,
  alreadyRun: (agentName: string) => number,
): ToolContext {
  const counts = new Map<string, number>();
  for (const agentName of agentNames) {
    const normalized = agentName?.trim();
    if (!normalized) continue;
    counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  }

  const repeatOverrides: Record<string, number> = {
    ...(ctx._turnAgentRepeatLimitOverrides ?? {}),
  };

  let changed = false;
  for (const [agentName, count] of counts.entries()) {
    const needed = alreadyRun(agentName) + count;
    if (needed <= DEFAULT_MAX_AGENT_CALLS_PER_TURN) continue;
    const nextLimit = Math.max(repeatOverrides[agentName] ?? DEFAULT_MAX_AGENT_CALLS_PER_TURN, needed);
    if (repeatOverrides[agentName] !== nextLimit) {
      repeatOverrides[agentName] = nextLimit;
      changed = true;
    }
  }

  const nextTotalLimit = Math.max(
    ctx._turnTotalDelegationLimitOverride ?? DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN,
    totalDelegationsThisTurn(ctx) + Math.max(1, plannedDelegations) + 1,
  );

  if (!changed && nextTotalLimit === (ctx._turnTotalDelegationLimitOverride ?? DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN)) {
    return ctx;
  }

  return {
    ...ctx,
    _turnAgentRepeatLimitOverrides: repeatOverrides,
    _turnTotalDelegationLimitOverride: nextTotalLimit,
  };
}

/**
 * The context one member of a batch (plan step, parallel slice, graph node) is dispatched with.
 * The batch's evidence gather point keeps the caller's context; every other member is exempt from
 * the research gate's turn trigger, so it runs on the agent it names. Only on a turn that carries
 * an evidence requirement — anywhere else the caller's context comes back untouched. The per-turn
 * counters are created on the caller's context before the copy, so the copy shares them rather
 * than starting its own.
 */
export function withTurnGatherRole(ctx: ToolContext, isGatherPoint: boolean): ToolContext {
  if (ctx.turnEvidence?.required !== true || isGatherPoint || ctx._turnGatherExempt === true) return ctx;
  if (!ctx._turnAgentCounts) ctx._turnAgentCounts = new Map();
  if (!ctx._turnLoopRuns) ctx._turnLoopRuns = [];
  return { ...ctx, _turnGatherExempt: true };
}

/**
 * The context a plan step is dispatched with: without the turn's progress reporter, so its
 * delegation, and whatever runs inside it, post no milestone (agent/turn-progress.ts) — the step
 * posts its own message. The per-turn counters are created on the caller's context first, as
 * withTurnGatherRole does, so the copy shares them. A context without a reporter comes back as it is.
 */
export function withoutProgressMilestones(ctx: ToolContext): ToolContext {
  if (!ctx.reportProgress) return ctx;
  if (!ctx._turnAgentCounts) ctx._turnAgentCounts = new Map();
  if (!ctx._turnLoopRuns) ctx._turnLoopRuns = [];
  if (!ctx._turnWriteChurnTracker) ctx._turnWriteChurnTracker = new Map();
  const { reportProgress: _quiet, ...rest } = ctx;
  return rest;
}

/** Index of a batch's evidence gather point among its members' agent names, in the order they run, or -1 (see agent-routing). */
export function batchEvidenceGatherPoint(ctx: ToolContext, agentNames: ReadonlyArray<string | undefined>): number {
  return ctx.turnEvidence?.required === true ? evidenceGatherPoint(agentNames, lookupAgentCapabilities) : -1;
}

/**
 * How far a routed agent that opens pages itself has to lead the next candidate for Step 1 of
 * executeDelegationWithFallback to keep it under skillMatchThreshold; a lone candidate leads by
 * definition, as routing-fusion counts a lone candidate decisive. It is the routing canary's margin
 * over the admission floor (agent/routing-canary.ts), on the same agent-score scale: there a score
 * that clears the floor by less is one description edit away from falling through it, here a lead
 * of less is one edit away from another order. Scores that close are noise: the shortened ranking
 * in core-build-site-company-facts held five agents within 0.007.
 */
const ROUTED_GATHERER_LEAD_MARGIN = 0.05;

/**
 * How far an agent that works on a linked computer the task names has to lead every agent that can research to be sent on a
 * look-up. On the live router it led look-ups on such a computer by 0.03 to 0.12, and searches of the web that only spoke of a
 * laptop or a server mostly by 0.01 or not at all. Where the two overlap the look-up goes first: a search gets this far only
 * where somebody's computer is called "Laptop".
 */
const LINKED_COMPUTER_LEAD_MARGIN = 0.03;

/** Whether the session a delegation belongs to holds shared facts yet. A read that fails counts as none, which keeps the research gate armed. */
async function sessionHoldsSharedFacts(ctx: ToolContext): Promise<boolean> {
  try {
    return Object.keys(await readAllFacts(deriveSharedSessionId(ctx.sessionId))).length > 0;
  } catch {
    return false;
  }
}

/**
 * Whether this session's swarm has run an agent that drives the shared browser
 * (agentCfgDrivesSharedBrowser) to the end without failing: an attempt of this turn, or of a task
 * this turn carried over from the session's previous turn. One still running may not have opened its
 * page yet, and one that failed may never have: a tab reader would read the tab as it was before.
 */
function swarmHasDrivenSharedBrowser(ctx: ToolContext): boolean {
  const config = getConfig();
  const promoted = readPromotedAgents(config.workspacePath);
  return Object.values(ctx.swarmState?.tasks ?? {}).some((task) => (task.attempts ?? []).some((attempt) =>
    (attempt.status === "completed" || attempt.status === "partial")
    && agentCfgDrivesSharedBrowser(config.subAgents[attempt.agentName] ?? promoted[attempt.agentName])));
}

function getEphemeralGenerationSettings() {
  const config = getConfig();
  return config.agents.ephemeralGeneration;
}

function resolveSkillMatchThreshold(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.max(0, Math.min(1, override));
  }
  return getEphemeralGenerationSettings().skillMatchThreshold;
}

function shouldGenerateEphemeralAgent(bestScore: number | undefined, threshold: number): boolean {
  return bestScore === undefined || bestScore < threshold;
}

function shouldPreferCatalogAgent(
  bestScore: number | undefined,
  bestConfidence: "high" | "medium" | "low" | undefined,
  threshold: number,
): boolean {
  // The operator's explicit `skillMatchThreshold` is the contract — even a
  // "high"-confidence keyword match must clear it before we skip the
  // ephemeral spawn.  Previously the fast-path returned true for ANY
  // high-confidence candidate, which let TOOL_KEYWORD_RULES-induced score
  // inflation (an agent with `web_search`/`web_fetch` automatically picks
  // up "news"/"current"/"latest"/"updates" into its keyword pool, pushing
  // its score to the 0.72 high-confidence floor) bypass thresholds > 0.72.
  // Concretely: a stub agent with description "Finds web documentation."
  // and one `web_search` tool was beating an explicit `0.75` threshold
  // for queries like "today top headlines current news", which suppressed
  // legitimate ephemeral-agent spawns.
  void bestConfidence; // retained on the signature for callers that pass it
  return !shouldGenerateEphemeralAgent(bestScore, threshold);
}

function publishSwarmState(ctx: ToolContext): void {
  if (!ctx.swarmState || !ctx.onSwarmState) return;
  ctx.onSwarmState(structuredClone(ctx.swarmState));
}

function ensureSwarmState(ctx: ToolContext, objectiveHint: string): SwarmState {
  if (!ctx.swarmState) {
    const now = new Date().toISOString();
    ctx.swarmState = {
      objective: objectiveHint,
      startedAt: now,
      updatedAt: now,
      tasks: {},
    };
  }

  ctx.swarmState.updatedAt = new Date().toISOString();
  return ctx.swarmState;
}

function getOrCreateSwarmTask(ctx: ToolContext, taskId: string, title: string, dependsOn: string[] = [], signature?: string): SwarmTaskState {
  const swarmState = ensureSwarmState(ctx, title);
  swarmState.tasks[taskId] ??= {
    id: taskId,
    title,
    status: "pending",
    dependsOn: [...dependsOn],
    signature,
    attempts: [],
  };

  const task = swarmState.tasks[taskId]!;
  task.dependsOn = [...dependsOn];
  task.signature = signature ?? task.signature;
  publishSwarmState(ctx);
  return task;
}

function summarizeText(text: string, maxLength = 180): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}...` : compact;
}

function resolveDelegationTaskTitle(args: Record<string, unknown>, task: string): string {
  const explicitTitle = typeof args["taskTitle"] === "string"
    ? String(args["taskTitle"]).replace(/\s+/g, " ").trim()
    : "";
  return explicitTitle ? summarizeText(explicitTitle, 80) : summarizeText(task, 80);
}

/**
 * Read the delegation instruction. Local models sometimes key the brief as `title` or
 * `taskTitle` and dump the full detail into `context`, leaving `task` empty — audit
 * 027c9134: a content_writer delegation hard-failed "task is required" and cost a full
 * round on a max-effort run that was already minutes deep. Fall back to those title
 * fields so the delegation proceeds instead of dead-ending; a genuinely instruction-less
 * call still returns "" and is rejected. Structural coercion, not topic/keyword matching.
 */
export function deriveDelegationTask(args: Record<string, unknown>): string {
  const task = String(args["task"] ?? "").trim();
  if (task) return task;
  const title = typeof args["title"] === "string" ? String(args["title"]).trim() : "";
  if (title) return title;
  return typeof args["taskTitle"] === "string" ? String(args["taskTitle"]).trim() : "";
}

/**
 * Resolve the per-task soft budgets from config.
 * Returns 0 for any disabled limit. Kept inline so config changes are picked up
 * each call without restart.
 */
function getTaskBudgets(): { tokens: number; toolCalls: number; durationMs: number } {
  const budgets = getConfig().agents.budgets;
  return {
    tokens: budgets?.maxTokensPerTask ?? 0,
    toolCalls: budgets?.maxToolCallsPerTask ?? 0,
    durationMs: budgets?.maxDurationMsPerTask ?? 0,
  };
}

/**
 * Finalize a SwarmTaskAttempt with duration, budget breach detection, and
 * task-level totals rollup. Always pair `attempt.startedAt` with this call so
 * `durationMs` is correct. Logs a `task_budget_exceeded` audit when caps trip.
 *
 * Idempotent — safe to call once per attempt at the point where finishedAt is set.
 */
function finalizeAttemptBudget(
  ctx: ToolContext,
  task: SwarmTaskState,
  attempt: SwarmTaskAttempt,
): void {
  if (!attempt.finishedAt) attempt.finishedAt = new Date().toISOString();
  const startedMs = Date.parse(attempt.startedAt);
  const finishedMs = Date.parse(attempt.finishedAt);
  if (Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs) {
    attempt.durationMs = finishedMs - startedMs;
  }

  const budgets = getTaskBudgets();
  const breaches: string[] = [];
  if (budgets.tokens > 0 && (attempt.totalTokens ?? 0) > budgets.tokens) breaches.push("tokens");
  if (budgets.toolCalls > 0 && (attempt.toolCount ?? 0) > budgets.toolCalls) breaches.push("toolCalls");
  if (budgets.durationMs > 0 && (attempt.durationMs ?? 0) > budgets.durationMs) breaches.push("durationMs");
  if (breaches.length > 0) {
    attempt.budgetExceeded = true;
    attempt.budgetBreaches = breaches;
    logAudit(
      "task_budget_exceeded",
      {
        taskId: task.id,
        agentName: attempt.agentName,
        breaches,
        totalTokens: attempt.totalTokens ?? 0,
        toolCount: attempt.toolCount ?? 0,
        durationMs: attempt.durationMs ?? 0,
        limits: budgets,
      },
      { sessionId: ctx.sessionId, severity: "warn" },
    );
  }

  recomputeTaskTotals(task);
}

/** Recompute per-task rollup totals from its attempts. Called by finalizeAttemptBudget. */
function recomputeTaskTotals(task: SwarmTaskState): void {
  let toolCount = 0, iterations = 0, promptTokens = 0, completionTokens = 0, totalTokens = 0, durationMs = 0;
  for (const a of task.attempts) {
    toolCount += a.toolCount ?? 0;
    iterations += a.iterations ?? 0;
    promptTokens += a.promptTokens ?? 0;
    completionTokens += a.completionTokens ?? 0;
    totalTokens += a.totalTokens ?? 0;
    durationMs += a.durationMs ?? 0;
  }
  task.totals = {
    attempts: task.attempts.length,
    toolCount, iterations,
    promptTokens, completionTokens, totalTokens,
    durationMs,
  };
}

// How many times the same already-gathered task may be served back from
// cross-call signature reuse before the pipeline stops replaying the cache and
// returns a hard "already gathered — author/synthesize now" stop. The first
// reuse hands the evidence over; a second identical re-delegation is a loop
// (audit 1fd36e04: a coordinator re-delegated the same research 3× after the
// first, every one served the same cache while burning a slow-model generation,
// and the prompt's own anti-loop rule did not stop it). A non-productive stop
// counts toward the caller's bounded failure budget, so the loop is capped.
const REUSE_SERVE_LIMIT = 1;

/** Routing rounds one delegation may run before it gives up (executeDelegationWithFallback). Each
 *  round excludes the agents tried or passed over so far, so the catalog ends the loop long before
 *  this; the ceiling only backstops a path that queues an agent the exclusions miss. */
const MAX_ROUTING_ROUNDS_PER_DELEGATION = 32;

function buildExhaustedReuseStop(task: SwarmTaskState, attemptedAgents: string[]): ToolResult {
  // The guidance must live in BOTH fields: parallel_delegate surfaces only a failed
  // slice's `error` to the coordinator, while the single-delegation path surfaces
  // `output` — so put the actionable stop in each.
  const message =
    "[ALREADY GATHERED — do not re-delegate] This exact research was already completed and its findings were returned to you earlier in this run; re-delegating it yields no new evidence. STOP re-researching: call read_shared_facts to use the evidence you already have, then delegate the WRITING to an author (content_writer / paper_author) or synthesize the final answer now.";
  return {
    success: false,
    output: message,
    error: message,
    metadata: {
      agentName: task.selectedAgent,
      taskId: task.id,
      attemptedAgents,
      reused: true,
      reuseExhausted: true,
    },
  };
}

function buildTaskSignature(title: string, task: string, dependsOn: string[] = []): string {
  const normalizedTitle = summarizeText(title, 120).toLowerCase();
  const normalizedTask = summarizeText(task, 240).toLowerCase();
  const normalizedDeps = [...dependsOn].sort().join(",");
  return `${normalizedTitle}::${normalizedTask}::${normalizedDeps}`;
}

/**
 * The turn deadline a delegation clamps to, as it stands now. The static _turnDeadlineMs was
 * refreshed only after a tool call returned, so the next step of an execute_plan, a dependent
 * task-graph node, or a delegation a specialist made after a wait in its subtree, ran to the
 * deadline from before the person answered (review #14).
 */
function currentTurnDeadlineMs(ctx: ToolContext): number | undefined {
  return ctx._liveTurnDeadlineMs?.() ?? ctx._turnDeadlineMs;
}

function resolveTaskLeaseTtlMs(ctx: ToolContext, agentTimeoutMs?: number | "unbound"): number {
  const configured = typeof ctx.turnTimeoutOverrideMs === "number" && ctx.turnTimeoutOverrideMs > 0
    ? ctx.turnTimeoutOverrideMs
    : typeof agentTimeoutMs === "number" ? agentTimeoutMs : 30_000;
  const turnDeadlineMs = currentTurnDeadlineMs(ctx);
  const remaining = typeof turnDeadlineMs === "number"
    ? Math.max(0, turnDeadlineMs - Date.now())
    : undefined;
  const bounded = remaining === undefined ? configured : Math.min(configured, remaining);
  return Math.max(5_000, Math.min(bounded, 60_000));
}

/** Whether a task's run was the given agent's: the agent its result is from, or one it attempted. */
function taskRanAgent(task: SwarmTaskState, agentName: string): boolean {
  return task.selectedAgent === agentName || task.attempts.some((attempt) => attempt.agentName === agentName);
}

/**
 * The earlier task this delegation's signature matches. With `requiredAgent` (a delegation naming
 * the agent the user directed the turn to), a task that did not fail matches only when that agent
 * ran it; a failed one still matches, and the retry check then decides whether the named agent is
 * new to it. The first match is not enough there: a later delegation to the agent would miss the
 * agent's own run behind another agent's and start it again, past the reuse limit.
 */
/**
 * The signature of a calculation: its words, what stands beside them, what the steps it depends on
 * returned, and what the other agents have found by now. The values can stand there alone ("the total of
 * the prices the researcher returned"): with new prices the same words were answered with the total of
 * the old ones. For the same reason a result does not outlive its turn, although completed tasks are
 * carried into the next one.
 */
function buildCalculationSignature(request: Pick<DelegationRequest, "task" | "context" | "dependsOn">, ctx: ToolContext): string {
  const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const dependsOn = request.dependsOn ?? [];
  const known = Object.values(ctx.swarmState?.tasks ?? {})
    .filter((task) => (task.status === "completed" || task.status === "partial")
      && (dependsOn.includes(task.id) || !task.signature?.startsWith(`${CALCULATOR_AGENT}::`)))
    .map((task) => [task.id, task.output ?? ""]);
  return `${CALCULATOR_AGENT}::${hash([request.task, request.context ?? "", dependsOn, ctx.swarmState?.startedAt ?? "", known])}`;
}

/** What of the stage a task is about, for its signature; like a calculation's result, one worked out with it does not outlive its turn. */
function shownSignature(request: Pick<DelegationRequest, "task" | "context">, ctx: ToolContext): string {
  const { about } = shownForTask(request.task, request.context, ctx.turnUserWords);
  return about && `::shown:${createHash("sha256").update(`${ctx.swarmState?.startedAt ?? ""}\n${about}`).digest("hex")}`;
}

function findReusableSwarmTask(ctx: ToolContext, signatures: readonly string[], requiredAgent?: string): SwarmTaskState | undefined {
  if (!ctx.swarmState) return undefined;
  const matches = Object.values(ctx.swarmState.tasks).filter((task) => task.signature !== undefined && signatures.includes(task.signature));
  if (requiredAgent === undefined) return matches[0];
  return matches.find((task) => task.status !== "failed" && taskRanAgent(task, requiredAgent))
    ?? matches.find((task) => task.status === "failed");
}

function allocateParallelTaskIds(ctx: ToolContext, count: number): string[] {
  if (count <= 0) return [];

  const existingTasks = ctx.swarmState ? Object.keys(ctx.swarmState.tasks) : [];
  const maxParallelIndex = existingTasks.reduce((maxIndex, taskId) => {
    const match = /^parallel_(\d+)$/.exec(taskId);
    if (!match) return maxIndex;
    const parsed = Number.parseInt(match[1] ?? "0", 10);
    return Number.isFinite(parsed) ? Math.max(maxIndex, parsed) : maxIndex;
  }, 0);

  return Array.from({ length: count }, (_value, index) => `parallel_${maxParallelIndex + index + 1}`);
}

function retryIntroducesNewAgent(
  request: Pick<DelegationRequest, "agentName" | "fallbackAgents">,
  attemptedAgents: string[],
): boolean {
  const retryCandidates = uniqueNames([
    request.agentName ?? "",
    ...(request.fallbackAgents ?? []),
  ]);
  if (retryCandidates.length === 0) {
    return false;
  }

  const attempted = new Set(attemptedAgents.filter(Boolean));
  return retryCandidates.some((candidate) => !attempted.has(candidate));
}

function isResearchLikeDelegation(
  candidate: string,
  task: string,
  routingQuery?: string,
  agentCfg?: { tools?: string[]; capabilities?: string[] },
): boolean {
  const text = `${routingQuery ?? ""}\n${task}`.toLowerCase();
  const tools = agentCfg?.tools ?? [];
  const capabilities = agentCfg?.capabilities ?? [];
  // An agent whose job is to fetch+save images (image_sourcer) is NOT a research
  // delegation, even though it uses web_search to FIND image pages: its deliverable is
  // saved local image files, not reusable research facts. Never short-circuit it on
  // cached session evidence — that would skip the actual fetch_image run (audit cdd731d6).
  if (tools.includes("fetch_image")) return false;
  const researchAgentName = /(research|citation|librarian|evidence|source_verifier)/i.test(candidate);
  const researchTools = tools.includes("web_search") || tools.includes("web_fetch");
  const researchCapabilities = capabilities.some((capability) => /research|documentation|source|fact.?check|citation/i.test(capability));
  const sourceHeavyTask = /\b(research|recherche|recherchiere|find|gather|sammle|look for|source|sources|quelle|quellen|citation|citations|zitierfahig|zitierfaehig|reference|references|docs?|documentation|dokumentation|spec|specification|spezifikation|spezifikationen|official|publisher|publication|validate|validiere|protocol|protocols|protokoll|protokolle)\b/i.test(text);
  return sourceHeavyTask && (researchAgentName || researchTools || researchCapabilities);
}

/**
 * The result of a delegation served from what this turn already gathered. It is EVIDENCE, as a run's
 * answer is — the facts' values and the earlier partial results — without the runtime's narration, the
 * facts' keys and provenance tags, or the match scores. It used to open with "Reused relevant
 * session/task memory for '…'" over a "## Shared facts already gathered" list, and a coverage
 * correction that told the orchestrator to relay a plan's results verbatim put both into the reply
 * (E2E 2026-10-12). The delegate frame says the result was reused (reusedFromSessionMemory).
 */
function formatReusableSessionEvidenceOutput(
  factMatches: Array<{ key: string; value: string; score: number }>,
  partialMatches: Array<{ taskId: string; agentName: string; content: string; score: number }>,
): string {
  const facts = factMatches
    .slice(0, 4)
    .map((match) => `- ${summarizeText(match.value.replace(/^\s*\[[^\]\n]+\]\s*/, ""), 280)}`);
  const partials = partialMatches
    .slice(0, 3)
    .map((match) => summarizeText(match.content, 520));
  return [facts.join("\n"), ...partials].filter(Boolean).join("\n\n");
}

// Minimum merged (semantic|keyword) similarity for a cached fact/partial to be
// reuse-eligible. The old 0.18 bar let noise-level embedding similarity through
// (audit 2f4f5fe6: unrelated news facts scored 0.38–0.43 against a "Fable 5"
// query). The structural subject-token gate below is the real guard; this is a
// modest floor that still admits legitimate cross-lingual reuse.
const REUSE_MIN_SCORE = 0.2;

// Generic research/task boilerplate that must NOT count as subject overlap.
// Without this, words like "online", "informationen", or "quellen" shared
// between an unrelated query and a cached fact would falsely qualify as a
// topical match.
const REUSE_SUBJECT_STOPWORDS = new Set<string>([
  // English
  "the", "and", "for", "you", "with", "about", "into", "what", "why", "how", "who", "when",
  "find", "search", "online", "latest", "current", "recent", "information", "informations",
  "source", "sources", "official", "news", "blog", "blogs", "page", "pages", "site", "sites",
  "large", "language", "model", "models", "data", "details", "task", "use", "cases",
  // German
  "und", "der", "die", "das", "den", "dem", "ein", "eine", "einen", "mit", "von", "fur",
  "nach", "auf", "zum", "zur", "ist", "sind", "war", "gibt", "was", "wie", "wer", "wann", "warum",
  "suche", "suchen", "aktuell", "aktuelle", "aktuellen", "neueste", "neuesten", "information",
  "informationen", "quelle", "quellen", "offiziell", "offizielle", "offiziellen", "seiten",
  "technischen", "technische", "zusammenhang", "klare", "namens",
]);

/** Distinctive subject tokens (len ≥ 3, minus boilerplate) of a piece of text. */
function reuseSubjectTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9äöüß]{3,}/g) ?? [];
  return new Set(tokens.filter((token) => !REUSE_SUBJECT_STOPWORDS.has(token)));
}

/**
 * True when the query and a candidate cached fact/partial share at least one
 * distinctive subject token. This is model-independent and decouples reuse from
 * raw embedding similarity, which can sit at 0.38–0.43 for wholly unrelated text.
 */
function shareReuseSubject(queryTokens: Set<string>, candidateText: string): boolean {
  if (queryTokens.size === 0) return false;
  const candidateTokens = reuseSubjectTokens(candidateText);
  for (const token of queryTokens) {
    if (candidateTokens.has(token)) return true;
  }
  return false;
}

/**
 * Whether `task` tells the agent to call one of its own file-producing tools (ARTIFACT_PRODUCING_TOOLS)
 * by name, as a whole identifier: "render the checked draft with generate_docx". Structural: the tool
 * names the agent holds, no words.
 */
function taskNamesOwnArtifactTool(task: string, tools: readonly string[]): boolean {
  const identifierChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
  return tools.some((tool) => {
    if (!ARTIFACT_PRODUCING_TOOLS.has(tool)) return false;
    for (let at = task.indexOf(tool); at !== -1; at = task.indexOf(tool, at + 1)) {
      if (!identifierChar(task[at - 1]) && !identifierChar(task[at + tool.length])) return true;
    }
    return false;
  });
}

async function findReusableSessionEvidence(
  candidate: string,
  request: DelegationRequest,
  ctx: ToolContext,
  agentCfg?: { tools?: string[]; capabilities?: string[] },
): Promise<{ output: string; factCount: number; partialCount: number } | null> {
  // If the delegation asks for a file (delegationAsksForFile: its declaration,
  // else the verb test) and this agent has artifact-producing tools, do NOT
  // short-circuit on cached research evidence — the cached facts won't satisfy
  // the deliverable. Session 2d810e7d (2026-05-28) reused research findings as
  // a "success" for content_writer asked to build a multi-file website, so the
  // website never got written.
  if (
    delegationAsksForFile(request.task, request.deliverable)
    && (agentCfg?.tools ?? []).some((t) => ARTIFACT_PRODUCING_TOOLS.has(t))
  ) {
    return null;
  }
  // Nor when the task names one of the agent's file-producing tools, whatever the delegation
  // declared: what the turn gathered cannot call generate_docx. A task graph declared its render node
  // an "answer" (it may only report that rendering is blocked), the node asked a writer to render the
  // checked draft with generate_docx, and it was served the writer's earlier draft result in a second:
  // the node read as completed, no file was rendered, and the step reported the render as done.
  if (taskNamesOwnArtifactTool(request.task, agentCfg?.tools ?? [])) {
    return null;
  }
  if (!isResearchLikeDelegation(candidate, request.task, request.routingQuery, agentCfg)) {
    return null;
  }

  const query = (request.routingQuery ?? request.taskTitle ?? summarizeText(request.task, 160)).trim();
  if (!query) {
    return null;
  }

  const config = getConfig();
  const embeddingModel = config.agents.defaults.model.embeddingModel;
  const factMatches = await searchSharedFacts(ctx.sessionId, query, {
    maxResults: 4,
    provider: embeddingModel ? getEmbeddingProvider() : undefined,
    embeddingModel,
  });
  const partialMatches = await searchPartialResults(ctx.sessionId, query, { maxResults: 3 });

  // Two independent guards keep a fresh, unrelated query from being served
  // stale session facts (audit 2f4f5fe6):
  //  1. Mission scope — only facts written THIS turn can short-circuit a
  //     research pass. A brand-new user query has no current-turn facts, so its
  //     researcher actually runs. (enoughEvidence always requires ≥1 fact, so
  //     this also gates the partial path.)
  //  2. Subject-token overlap + a modest score floor — the query must share a
  //     distinctive token with the cached evidence, blocking the noise-level
  //     embedding matches that the old 0.18 score-only bar admitted.
  const currentTurnKeys = currentTurnFactKeys(ctx.sessionId);
  const queryTokens = reuseSubjectTokens(query);
  const relevantFacts = factMatches.filter((match) =>
    match.score >= REUSE_MIN_SCORE
    && currentTurnKeys.has(match.key)
    && shareReuseSubject(queryTokens, `${match.key} ${match.value}`),
  );
  const relevantPartials = partialMatches.filter((match) =>
    match.score >= REUSE_MIN_SCORE
    && shareReuseSubject(queryTokens, match.content),
  );
  const enoughEvidence = relevantFacts.length >= 2 || (relevantFacts.length >= 1 && relevantPartials.length >= 1);

  if (!enoughEvidence) {
    return null;
  }
  // A REPEAT IS SERVED, THE NEXT AGENT RUNS. What this turn gathered stands in for a delegation that
  // would gather it again: the agent asked has already returned a result on this subject (every
  // completed run leaves one, appendPartialResult). An agent that has not is being asked for its own
  // work on that evidence — a ledger, a verification, a summary — and the evidence handed back is
  // its input, not its result. In the E2E run of 2026-10-22 the verified_research_brief scene's step
  // delegated to evidence_analyst, then to source_verifier, each with the researcher's findings in
  // the task; both were served those findings in a second, neither ran, and the step reported a
  // reuse loop and ended with nothing analysed or verified.
  if (!relevantPartials.some((match) => match.agentName === candidate)) {
    return null;
  }

  return {
    output: formatReusableSessionEvidenceOutput(relevantFacts, relevantPartials),
    factCount: relevantFacts.length,
    partialCount: relevantPartials.length,
  };
}

/** Whether a file this task asks for can be meant for another machine: it names a computer the caller linked, or a
 *  configured one. Not the sandbox: its name, "desktop", is an everyday word. Otherwise an agent that writes only there
 *  took reports and pages it cannot make from the agents that can. */
function mayMeanAnotherMachine(task: string, ctx: ToolContext): boolean {
  return namesLinkedComputer(task, ctx)
    || Object.entries(getConfig().computerUse?.nodes ?? {}).some(([name, node]) => !node.sandbox && namesMachine(task, name));
}

function agentCanFulfillArtifactTask(
  agentName: string,
  request: Pick<DelegationRequest, "task" | "deliverable">,
  ctx: ToolContext,
): boolean {
  if (!delegationAsksForFile(request.task, request.deliverable)) return true;
  const config = getConfig();
  const promotedAgents = readPromotedAgents(config.workspacePath);
  const cfg = config.subAgents[agentName] ?? promotedAgents[agentName];
  return agentCfgCanFulfillArtifactTask(request.task, cfg, request.deliverable, mayMeanAnotherMachine(request.task, ctx));
}

/**
 * True when a delegation is a RENDER/ARTIFACT step: it asks for a file
 * (delegationAsksForFile: its declaration, else the verb test) AND the target agent can
 * actually produce it. Such a step consumes already-gathered shared facts; it must NOT be
 * hijacked by the source-sensitive research-incapable redirect, even when the brief carries
 * research wording ("cite the official sources", "use the verified URLs"). Audit 6b382964: a
 * reveal.js write delegation to content_writer was bounced to researcher, which narrated and
 * never wrote the deck.
 */
export function isArtifactRenderTask(
  task: string,
  cfg: { tools?: string[] } | undefined,
  deliverable?: DelegationDeliverable,
): boolean {
  if (!delegationAsksForFile(task, deliverable)) return false;
  return agentCfgCanFulfillArtifactTask(task, cfg, deliverable);
}

function getKnownDelegationAgentNames(workspacePath?: string): Set<string> {
  const config = getConfig();
  const known = new Set(Object.keys(config.subAgents));
  const promotedAgents = readPromotedAgents(workspacePath ?? config.workspacePath);
  for (const name of Object.keys(promotedAgents)) {
    known.add(name);
  }
  return known;
}

function sanitizeDelegationAgentList(agentNames: string[] | undefined, ctx: ToolContext): {
  valid: string[];
  invalid: string[];
  disallowed: string[];
} {
  if (!agentNames?.length) {
    return { valid: [], invalid: [], disallowed: [] };
  }

  const knownAgents = getKnownDelegationAgentNames(ctx.workspacePath);
  const enforceKnownAgents = knownAgents.size > 0;
  const valid: string[] = [];
  const invalid: string[] = [];
  const disallowed: string[] = [];

  for (const agentName of uniqueNames(agentNames)) {
    if (enforceKnownAgents && !knownAgents.has(agentName)) {
      invalid.push(agentName);
      continue;
    }
    if (!agentPermitted(ctx.allowedAgents, agentName)) {
      disallowed.push(agentName);
      continue;
    }
    valid.push(agentName);
  }

  return { valid, invalid, disallowed };
}

function maybeEnrichServerDelegationContext(agentName: string, task: string, context: string | undefined): string | undefined {
  // Structural gate: only the server-execution specialists get SSH-target enrichment.
  // The agent has already been selected, so we no longer keyword-sniff the task text
  // to decide whether this "looks like" server admin — the configured-node alias match
  // below (against real node names/hosts) is what scopes the addition.
  if (!SERVER_EXECUTION_AGENT_NAMES.has(agentName)) {
    return context;
  }

  const combined = `${task}\n${context ?? ""}`.toLowerCase();
  const nodes = (getConfig().computerUse as { nodes?: Record<string, Record<string, unknown>> } | undefined)?.nodes ?? {};

  for (const [nodeName, node] of Object.entries(nodes)) {
    if (node["adapter"] !== "remote_ssh") continue;

    const label = typeof node["label"] === "string" ? node["label"] : "";
    const host = typeof node["host"] === "string" ? node["host"] : "";
    const username = typeof node["username"] === "string" ? node["username"] : "root";
    const port = typeof node["port"] === "number" ? node["port"] : 22;
    const authMethod = typeof node["authMethod"] === "string" ? node["authMethod"] : "";
    const aliases = [nodeName, label, host]
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);

    const matched = aliases.some((alias) => {
      const variants = new Set([
        alias,
        alias.replace(/[_\s]+/g, "-"),
        alias.replace(/[-_]+/g, " "),
      ]);
      return [...variants].some((variant) => combined.includes(variant));
    });

    if (!matched) continue;

    const addition = [
      "Known configured SSH target for this task:",
      `- nodeName: ${nodeName}`,
      `- host: ${host}`,
      `- port: ${port}`,
      `- username: ${username}`,
      authMethod ? `- authMethod: ${authMethod}` : "",
      `Use ssh_exec with nodeName="${nodeName}" so the runtime can reuse the configured target and credentials instead of rediscovering them.`,
      /\b(docker|container|containers)\b/i.test(task)
        ? "This is a direct remote inventory task. Prefer one SSH command such as docker ps or docker ps --format '{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Ports}}' and then stop."
        : "Prefer a direct remote command first and only inspect local config files if that remote call fails and you need to verify the configuration.",
      "Do not spend multiple iterations browsing local runtime or workspace files when the target is already identified above.",
    ].filter(Boolean).join("\n");

    if (context?.includes(`nodeName: ${nodeName}`) || context?.includes(`nodeName="${nodeName}"`)) {
      return context;
    }
    return context ? `${context}\n\n${addition}` : addition;
  }

  return context;
}

function buildDelegationFailureMessage(title: string, detail: string, opts?: { prefix?: string }): string {
  const trimmedDetail = detail.trim();
  const prefix = opts?.prefix ?? `${ALL_AGENTS_FAILED_LEAD}${title}'.`;
  if (!trimmedDetail) {
    return prefix;
  }
  return `${prefix}\n${trimmedDetail}`;
}

async function routeAgentCandidates(
  query: string,
  ctx: ToolContext,
  exclude: string[],
  /** Filled with the router's near misses when no agent was ranked at any confidence. */
  nearMissesOut?: Array<{ name: string; score: number }>,
): Promise<AgentRoutingCandidate[]> {
  const excluded = new Set(exclude);
  if (ctx.currentAgentName) {
    excluded.add(ctx.currentAgentName);
  }
  // Meta/factory agents (agent_factory et al.) are never autonomously routable —
  // they are a deliberate, explicit choice, not something the swarm should elect
  // for ordinary work (audit c33e65dd). Explicit agentName/fallbacks bypass this
  // function entirely, so they stay reachable.
  {
    const routingConfig = getConfig();
    const routingPromoted = readPromotedAgents(routingConfig.workspacePath);
    for (const [name, cfg] of [...Object.entries(routingConfig.subAgents), ...Object.entries(routingPromoted)]) {
      if (agentCfgIsMetaFactory(cfg)) excluded.add(name);
    }
  }
  const routingStartedAt = Date.now();
  const medium = await resolveAgentRouting(query, {
    minConfidence: "medium",
    allowedAgents: ctx.allowedAgents,
    excludeAgents: [...excluded],
  });

  let candidates: AgentRoutingCandidate[] = medium.results;
  // This is THE router in production: every live delegation was model-named, so
  // search_agents (the only surface that logged a row) was never called while this
  // path decided the target on every un-named delegation. Log the medium pass here
  // and the low-confidence retry below, so the fallback is visible as its own row.
  logRoutingEvaluated({
    surface: "delegation",
    query,
    resolution: medium,
    elapsedMs: Date.now() - routingStartedAt,
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    extra: { excludedCount: excluded.size, pass: "medium" },
  });
  if (candidates.length === 0) {
    const lowStartedAt = Date.now();
    const low = await resolveAgentRouting(query, {
      minConfidence: "low",
      allowedAgents: ctx.allowedAgents,
      excludeAgents: [...excluded],
    });
    logRoutingEvaluated({
      surface: "delegation",
      query,
      resolution: low,
      elapsedMs: Date.now() - lowStartedAt,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      extra: { excludedCount: excluded.size, pass: "low", afterEmptyMedium: true },
    });
    candidates = [...low.results, ...low.weakCandidates];

    // Total routing failure — no agent at any confidence. Auto-record for self-improvement.
    if (candidates.length === 0) {
      nearMissesOut?.push(...(low.nearMisses ?? []).filter((miss) => !excluded.has(miss.name)));
      recordCapabilityGap({
        description: `Delegation failed — no agent found for task: "${query.slice(0, 300)}"`,
        exampleInput: query.slice(0, 500),
        sessionId: ctx.sessionId,
      }).catch(() => { /* self-improvement may be disabled */ });
    }
  }

  // Deduplicate by name, exclude already-attempted agents. Order is the pure
  // semantic + structural ranking from resolveAgentRouting — no keyword-driven
  // coordinator preference re-sort.
  const seen = new Set<string>();
  return candidates.filter(c => {
    if (excluded.has(c.name) || seen.has(c.name)) return false;
    seen.add(c.name);
    return true;
  });
}

// ─── Architect fallback ───────────────────────────────────────────────────────
// runArchitectFallback (+ its private helpers maybePromoteEphemeral,
// requestArchitectSpec, normalizeArchitectModel, validateEphemeralToolSelection)
// moved to ./ephemeral-agent-factory.ts. It is imported at module top and called
// below from executeDelegationWithFallback (call-time only).

/**
 * True for agents whose job is to decompose-and-re-delegate (mission_coordinator,
 * web_task_coordinator, …). Mirrors the inline check used during attempt dispatch:
 * the `_coordinator` name suffix or a `coordination` tag in the agent config.
 */
/**
 * One delegation, from delegate_to_agent, a parallel slice or a graph node; and, when it came back
 * from a specialist, a milestone for the turn's progress messages (agent/turn-progress.ts). A plan
 * step's delegation runs on a context without the reporter and tells nothing here.
 */
async function executeDelegationWithFallback(request: DelegationRequest, ctx: ToolContext): Promise<ToolResult> {
  const result = await runDelegationWithFallback(request, ctx);
  if (ctx.reportProgress) {
    const milestone = delegationMilestone(result);
    if (milestone) ctx.reportProgress(milestone);
  }
  return result;
}

async function runDelegationWithFallback(request: DelegationRequest, ctx: ToolContext): Promise<ToolResult> {
  const title = request.taskTitle ?? summarizeText(request.task, 80);
  // The signature reads the start of the task alone. That finds the same research again in other words;
  // the same calculation is one with the same values, and those stand anywhere in the task or beside
  // it: "add up the attached invoice" was answered with the total of the invoice before. A task that
  // names nobody has the first signature until it goes to the calculator (the attempt loop below).
  const calculationSignature = buildCalculationSignature(request, ctx);
  // A task that names what stands on the stage goes out with its text (agent/stage.ts Stage.handOn), and
  // that is as much a part of it as its words: "send st1" with a changed draft was answered with the
  // "Sent" of the draft before.
  const signature = request.agentName?.trim() === CALCULATOR_AGENT
    ? calculationSignature
    : buildTaskSignature(title, request.task, request.dependsOn ?? []) + shownSignature(request, ctx);
  const skillMatchThreshold = resolveSkillMatchThreshold(request.skillMatchThreshold);
  const explicitAgentRequested = typeof request.agentName === "string" && request.agentName.trim().length > 0;
  const hasExplicitFallbacks = (request.fallbackAgents?.length ?? 0) > 0;
  const reusableTaskById = request.taskId
    ? ctx.swarmState?.tasks[request.taskId]
    : undefined;
  // Cross-call signature reuse is normally skipped when a taskId is present (graph nodes are
  // caller-pinned — never cross-match a distinct node to another's signature). parallel_delegate
  // sets allowSignatureReuse because its `parallel_N` ids are auto-allocated, so a later round
  // that re-issues the same canonical research reuses the earlier slice's evidence instead of
  // re-running it (audit d20a9a5e: the coordinator researched the same request twice = ~2x turn).
  //
  // A delegation that names its agent is served only that agent's own earlier result. Matched by
  // signature alone, the runtime's own dispatch to the agent the user directed the turn to
  // (`--agent`, the user's request as its task) was served what an ephemeral agent had answered
  // for an undirected delegation of the same words: the named agent never ran, the turn stayed
  // directed, and the next dispatch hit the reuse limit until the turn ended in a delegation
  // failure (integration review, 2026-10-08). The same held for any named agent: in session
  // 5b77edf9 an undirected weather lookup had been run by mail_agent, the coordinator sent the same
  // words to researcher by name, and three milliseconds later it held the mail agent's answer
  // again, as researcher's. Naming another agent is how a caller says the first result was not the
  // one it wanted. A delegation that names no agent still takes whatever ran the task, and the
  // named agent's own earlier result is still served back, so a loop on one agent stays capped.
  const reuseBoundToAgent = request.agentName?.trim() || undefined;
  const reusableTask = (reusableTaskById?.signature === signature || reusableTaskById?.signature === calculationSignature)
    && (reuseBoundToAgent === undefined || reusableTaskById.status === "failed" || taskRanAgent(reusableTaskById, reuseBoundToAgent))
    ? reusableTaskById
    : ((request.taskId && !request.allowSignatureReuse) ? undefined : findReusableSwarmTask(ctx, [signature, calculationSignature], reuseBoundToAgent));
  const reusableTaskAttemptedAgents = reusableTask?.attempts.map((attempt) => attempt.agentName) ?? [];

  if (reusableTask?.status === "completed" && reusableTask.output) {
    reusableTask.reuseServedCount = (reusableTask.reuseServedCount ?? 0) + 1;
    if (reusableTask.reuseServedCount > REUSE_SERVE_LIMIT) {
      return buildExhaustedReuseStop(reusableTask, reusableTaskAttemptedAgents);
    }
    return {
      success: true,
      output: reusableTask.output,
      metadata: {
        agentName: reusableTask.selectedAgent,
        taskId: reusableTask.id,
        attemptedAgents: reusableTaskAttemptedAgents,
        delegationSucceeded: true,
        reused: true,
      },
    };
  }

  if (reusableTask?.status === "partial" && reusableTask.output) {
    reusableTask.reuseServedCount = (reusableTask.reuseServedCount ?? 0) + 1;
    if (reusableTask.reuseServedCount > REUSE_SERVE_LIMIT) {
      return buildExhaustedReuseStop(reusableTask, reusableTaskAttemptedAgents);
    }
    return {
      success: true,
      output: reusableTask.output,
      metadata: {
        agentName: reusableTask.selectedAgent,
        taskId: reusableTask.id,
        attemptedAgents: reusableTaskAttemptedAgents,
        delegationSucceeded: true,
        delegationOutcome: "partial",
        reused: true,
      },
    };
  }

  if (reusableTask?.status === "running") {
    return {
      success: true,
      output: `Task '${title}' is already running via ${reusableTask.selectedAgent ?? reusableTask.attempts[reusableTask.attempts.length - 1]?.agentName ?? "another agent"}.`,
      metadata: {
        agentName: reusableTask.selectedAgent,
        taskId: reusableTask.id,
        attemptedAgents: reusableTaskAttemptedAgents,
        reused: true,
        inFlight: true,
      },
    };
  }

  if (!request.taskId && reusableTask?.status === "failed" && !retryIntroducesNewAgent(request, reusableTaskAttemptedAgents)) {
    return {
      success: false,
      output: "",
      error: `Delegation for task '${title}' already failed earlier in this turn${reusableTaskAttemptedAgents.length > 0 ? ` after trying ${reusableTaskAttemptedAgents.join(", ")}` : ""}. Do not retry the same task verbatim. ${reusableTask.error ?? "Use a different agent or provide a more specific task."}`,
      metadata: {
        agentName: reusableTask.selectedAgent,
        taskId: reusableTask.id,
        attemptedAgents: reusableTaskAttemptedAgents,
        delegationSucceeded: false,
        reused: true,
        priorFailure: true,
      },
    };
  }

  const taskId = request.taskId ?? reusableTask?.id ?? `task_${Object.keys(ensureSwarmState(ctx, request.task).tasks).length + 1}`;
  const taskState = getOrCreateSwarmTask(ctx, taskId, title, request.dependsOn ?? [], signature);
  const attemptedAgents: string[] = [];

  // Operator stopped this turn — do NOT start a fresh delegation. The orchestrator
  // must synthesize from evidence already gathered (shared findings + prior
  // delegated results) instead of spawning a new sub-agent. Audit 5a6db38d: after
  // the operator stopped the researchers, the orchestrator re-delegated to a
  // coordinator that burned another 14 minutes and then shipped a training-data
  // answer. Re-evaluated per call; the latch is cleared at runTurn start, so this
  // only fires within the stopped turn. (A reusable completed/partial task above
  // has already returned its evidence before reaching here.)
  // EXCEPTION: the terminal auto-build-after-research delegation
  // (ctx.allowDelegationAfterOperatorStop) is exempt — an operator Stop means "stop
  // gathering more, build NOW from what we have," so the single bounded build from
  // already-gathered facts must still run (audit 453a263e: Stop blocked the build and the
  // turn shipped a fabricated inline deck instead of building from the verified findings).
  if (!ctx.allowDelegationAfterOperatorStop && longRunningGenerationManager.isStopRequested(ctx.sessionId)) {
    logAudit("delegation_halted_operator_stop", {
      taskTitle: title,
      phase: "new_delegation",
      agentName: request.agentName ?? "auto",
    }, { sessionId: ctx.sessionId, severity: "info" });
    taskState.status = "failed";
    taskState.error = "Operator stopped this turn.";
    publishSwarmState(ctx);
    return {
      success: false,
      output: "",
      error: "Operator stopped this turn — do NOT delegate again. Synthesize a final response now from the evidence already gathered (shared findings and the prior delegated results in this conversation), and clearly mark anything that remains open.",
      metadata: { taskId, attemptedAgents, delegationSucceeded: false, operatorStopped: true },
    };
  }
  // Terminal auto-build is exempt AND the operator had stopped: clear the turn's stop latch
  // so the build sub-agent's own long-running-generation checks don't auto-stop it mid-build.
  // Safe — the auto-build is the turn's final action (nothing else delegates after it), and
  // content_writer has no delegate tools, so this cannot re-open a runaway re-delegation loop.
  if (ctx.allowDelegationAfterOperatorStop && longRunningGenerationManager.isStopRequested(ctx.sessionId)) {
    longRunningGenerationManager.clearStopRequested(ctx.sessionId);
    logAudit("delegation_halted_operator_stop", {
      taskTitle: title,
      phase: "auto_build_stop_latch_cleared",
      agentName: request.agentName ?? "content_writer",
    }, { sessionId: ctx.sessionId, severity: "info" });
  }
  // I12: Track candidates skipped because they had already exhausted their
  // per-agent delegation cap this turn. Without this, when every routed
  // candidate is already maxed out (e.g. researcher already called 2/2
  // times by an earlier parallel_delegate) we silently fall through to
  // "No suitable agent completed the task" which makes the coordinator
  // think it's a routing problem and re-delegate the same work.
  const cappedCandidates: string[] = [];
  // Every candidate passed over WITHOUT an attempt (coordinator recursion, per-agent cap, outside
  // the turn's scope). Re-routing excluded only ATTEMPTED agents, so a skipped top match came back
  // on every round: session ffe08297 (2026-10-06) re-routed "browser automation for web scraping"
  // ~750 times a minute for hours — browser_agent was at its turn cap — and the graph node never
  // started, while the run's unbounded grant kept every deadline off.
  const skippedCandidates = new Set<string>();
  const excludedFromRouting = (): string[] => [...attemptedAgents, ...skippedCandidates];
  let routingRounds = 0;
  // The router's nearest agents when it ranked none at all, from this delegation's first routing
  // round: named in the failure when nothing was tried (see the tail return).
  let unroutedNearMisses: Array<{ name: string; score: number }> = [];
  // The research gate's turn trigger for a ROUTED pick: decided at this delegation's first routing
  // round and kept for the rest (see Step 1 below).
  let routedTurnTriggered: boolean | undefined;
  // The research gate for a ROUTED pick: the task's words, read also as the router reads them, in
  // English. Decided at this delegation's first routing round and kept (see Step 1 below).
  let routedResearchGate: boolean | undefined;
  // Whether the delegation has a file of the user's to read (delegationHasUserFile), asked once and
  // only when a ranking offers an agent that reads nothing else. Asked right after the routing call
  // that offered one, before the turn trigger is read, so the gates below stay synchronous: an await
  // between a decision and its claim lets a sibling slice decide on the same state.
  let hasUserFile: boolean | undefined;
  const settleUserFile = async (ranked: readonly AgentRoutingCandidate[]): Promise<void> => {
    if (hasUserFile !== undefined || !ranked.some((cand) => agentCfgReadsOnlyUploads(lookupAgentCapabilities(cand.name)))) return;
    // A probe that fails cannot say there is no file.
    hasUserFile = await delegationHasUserFile({
      sessionId: ctx.sessionId,
      workspacePath: ctx.workspacePath,
      texts: [request.task, request.context],
    }).catch(() => true);
  };
  // A coordinator must not delegate to another coordinator — that is pure
  // re-decomposition recursion (audit 687a224b: a depth-1 mission_coordinator
  // spawned a depth-2 mission_coordinator and burned ~24 min before the turn cap).
  // Coordinators delegate to leaf specialists; track skips for the failure diagnostic.
  const callerIsCoordinator = Boolean(ctx.currentAgentName && agentNameIsCoordinator(ctx.currentAgentName));
  const skippedCoordinatorCandidates: string[] = [];
  const usesAutonomousBidding = !request.agentName;

  if (usesAutonomousBidding) {
    clearTaskBids(taskId);
  }

  emitSwarmEvent("task_announced", {
    sessionId: ctx.sessionId,
    taskId,
    task: request.task,
    agentName: request.agentName,
    ...(usesAutonomousBidding
      ? {
        data: {
          dispatchMode: "autonomous_bidding",
          routingQuery: request.routingQuery ?? request.task,
          allowedAgents: ctx.allowedAgents ?? [],
          // The caller is no candidate for its own delegation (routeAgentCandidates leaves it out
          // too): its bid took the first place in the queue and was then passed over.
          excludeAgents: uniqueNames([...attemptedAgents, ctx.currentAgentName ?? ""]),
          bidWindowMs: DEFAULT_AUTONOMOUS_BID_WINDOW_MS,
        },
      }
      : {}),
  });

  let candidateQueue = uniqueNames([
    request.agentName ?? "",
    ...(request.fallbackAgents ?? []),
  ]);
  let biddingTried = false;
  let bestAutoMatchScore: number | undefined;
  let bestAutoMatchConfidence: "high" | "medium" | "low" | undefined;
  // The top pick of a routing round whose candidates passed the gates but scored under
  // skillMatchThreshold, so nothing was queued: an ephemeral agent is to take the task. When none can
  // be made, this agent runs instead (see where the queue runs dry below).
  let underThresholdPick: AgentRoutingCandidate | undefined;
  // Step 1's first pick, still under the threshold, where it stood clearly ahead: Step 1b's shorter question hears it first.
  let clearPick: string | undefined;
  let architectTried = false;
  let lastFailureWasInfrastructure = false;
  let bestPartialResult:
    | {
      agentName: string;
      output: string;
      terminalState?: string;
      routingInfo?: RoutingSelectionReason;
      artifacts?: Record<string, unknown>[];
      loopEnforced?: SubAgentLoopEnforced;
      wardenStop?: SubAgentWardenStop;
      executions?: DelegatedExecutionRecord;
      maskedRuns?: MaskedDelegatedRun[];
      computedAggregateKeys?: string[];
    }
    | undefined;
  /** Routing metadata for agents that were auto-selected by resolveAgentRouting. */
  const routingCandidateMap = new Map<string, RoutingSelectionReason>();
  // The failed tool calls of every candidate that ran, the one whose result is returned included.
  // Each return below carries them as specialistToolFailures, which the orchestrator's frame lists
  // beside the specialist's own account of what it did.
  const specialistToolFailures: SubAgentToolFailure[] = [];
  // One of them did something on another machine (SubAgentRunResult.workedElsewhere): done, whichever result is returned.
  let workedElsewhere = false;
  const withRunFacts = (): Record<string, unknown> => ({
    ...(specialistToolFailures.length > 0 ? { specialistToolFailures: [...specialistToolFailures] } : {}),
    ...(workedElsewhere ? { workedElsewhere: true } : {}),
  });

  if (!ctx._turnAgentCounts) ctx._turnAgentCounts = new Map();
  // The turn's looped runs (agent/delegation-loop-notes.ts). The runtime creates it per turn; a
  // caller that did not (a scene, a test) gets one here, shared onward by reference.
  if (!ctx._turnLoopRuns) ctx._turnLoopRuns = [];

  // Research-capability gate for EXPLICIT delegations (the routing/bidding gates
  // only cover undirected picks). If a source-sensitive / "search online" task
  // was explicitly aimed at web-incapable agents (e.g. an orchestrator that saw
  // a generator ranked high in search_agents), redirect to a research-capable
  // agent so a generator never runs a research task. Closes the loop the
  // routing/bidding gates opened. Only redirects when a capable fallback exists.
  //
  // TWO TRIGGERS arm it: the task's own text (taskRequiresExternalResearch, English-only
  // since the de-lex) and, on a turn the up-front judge said needs outside facts, the TURN
  // TRIGGER below, which reads no words and so also catches a step written in German.
  // Everything after the trigger — the render exemption, explicitCoversExecution, the
  // capable filter and the fallback pick — is the same block for both; only the turn trigger
  // restricts the fallback to an agent this turn can still dispatch.
  //
  // EXCEPTION — RENDER/ARTIFACT delegations: writing the deck / creating the file /
  // generating the site from already-gathered shared facts is NOT a gather task, even
  // when the brief is full of source-sensitive wording ("use the verified URLs", "cite
  // official sources"). Bouncing the writer to a researcher that cannot produce the
  // artifact is the failure mode in audit 6b382964 (content_writer → researcher, which
  // narrated and never wrote the reveal.js deck). When the task asks to produce an
  // artifact AND every requested agent is artifact-capable for it, let the writer run.
  //
  // PRECONDITION: a render exemption only holds once research has ACTUALLY produced
  // shared facts. On a source-sensitive task with ZERO shared facts the "render" agent
  // would build the deliverable from nothing — straight from training data, no
  // verification (audit 42339f53: content_writer built a Dresden deck with fabricated
  // facts and fake "sources" because the exemption skipped the redirect on a fresh
  // session). When the task needs research and no facts exist yet, it is a GATHER, not a
  // render — withhold the exemption so the research redirect fires (then the terminal
  // auto-build runs once facts exist).
  const renderCfgConfig = getConfig();
  const renderCfgPromoted = readPromotedAgents(renderCfgConfig.workspacePath);
  // Pure over the (constant-here) task text — compute once and reuse across the render/redirect
  // block instead of re-running the regex classifier three times on the delegation hot path.
  const textRequiresResearch = taskRequiresExternalResearch(request.task);
  // THE TURN TRIGGER — the same redirect, armed by structure instead of by the task's words.
  // The word shape above is English-only, so a plan written in German sailed past it: a step
  // naming web_coder to "die Website … abrufen" ran on web_coder, which cannot read a page, and the
  // turn answered "not available" (E2E 2026-10-07, sessions 2f31f387 / 9ddd881f / f4fdf38e; the
  // English twin dee3be85 was redirected only because its OBJECTIVE said "Find … website"). The
  // signals here are the up-front judge's verdict (an LLM, any language), the named agents' routing
  // taxonomy, and what this turn has engaged so far. It arms only when every condition holds:
  //  - the judge said this turn needs outside facts (ctx.turnEvidence, orchestrator turns only),
  //  - nothing this turn has reached outside the workspace yet (no such agent dispatched or
  //    redirected to, no workflow or ephemeral agent run — ctx.turnEvidence.outsideEngaged), and
  //    this delegation is its plan's / batch's gather point,
  //  - every agent it names works only from the text it is handed (no outside surface, no source of
  //    its own) — a mailbox, desktop, database or remote-infra agent always keeps its step,
  //  - and, read below, the session holds no shared facts yet: once evidence exists a builder is
  //    rendering it, which is the render exemption's own precondition.
  // It redirects at most once per turn, only to an agent this turn may still dispatch, and leaves
  // every other choice the model made exactly as it was.
  const turnTriggerCandidate = ctx.turnEvidence?.required === true
    && !ctx.turnEvidence.outsideEngaged
    && ctx._turnGatherExempt !== true
    && explicitAgentRequested
    && candidateQueue.length > 0
    && candidateQueue.every((name) => agentCfgWorksOnlyFromHandedText(renderCfgConfig.subAgents[name] ?? renderCfgPromoted[name]));
  // THE TAB READER — an agent that only reads the page the shared browser tab shows
  // (agentCfgOnlyReadsOpenBrowserTab). The trigger above stands down once anything this turn has
  // reached outside, the step is exempt, or the session holds facts, and none of that puts a page of
  // this session's in the tab. c172d755 named vision_browser_analyst for both of its site steps: the
  // gather point went to researcher, which reads with web_fetch and leaves the tab where it was, and
  // the second step ran exempt on a page another session had opened. So on a turn the judge flagged,
  // a step does not start on a tab reader until an agent that drives the browser has run for this
  // session (swarmHasDrivenSharedBrowser); a step that runs after one keeps it.
  // Judged by the agent that would run first, not by the whole queue: 71d42257 (E2E 2026-10-10) ran
  // [vision_browser_analyst, browser_agent, researcher, document_intake], a search's top match with
  // its suggested fallbacks, and the tab reader read about:blank five times while the gatherers
  // behind it never ran. When the queue names any other agent, the tab readers go last, held until a
  // browser has been driven, and the other agents keep their order: the step is then theirs, held to
  // the turn trigger above like any step naming them (which counts a tab reader as working from
  // handed text), so a mailbox or upload agent keeps it and a builder renders facts already shared.
  // A queue of tab readers alone is redirected. Before the attempt loop the queue holds only the
  // agents the call named, so a call whose agentName is unknown and whose fallbacks lead with a tab
  // reader is judged the same.
  const queuedCfg = (name: string) => renderCfgConfig.subAgents[name] ?? renderCfgPromoted[name];
  /** The task is about a computer the person linked, and this agent can reach it. */
  const worksOnNamedComputer = (name: string): boolean =>
    (queuedCfg(name)?.tools ?? []).includes("computer_run_command") && namesLinkedComputer(request.task, ctx);
  /** The last score of every agent that can research, as this delegation has ranked them. */
  const researchScores = new Map<string, number>();
  /** Whom a step that reads as research can go to, as ranked: the agents that can research, and one that works on the linked
   *  computer the task names, where it leads them all by LINKED_COMPUTER_LEAD_MARGIN. A computer can be called "Laptop", and "the
   *  best laptop under 1000 euros" then names it too. One that was tried or has had its share of the turn is not ranked any more
   *  and is still led or not: without it, that search went to the person's laptop as soon as the researcher had failed. */
  const fitForResearch = <Ranked extends { score: number }>(ranked: Ranked[], nameOf: (one: Ranked) => string): Ranked[] => {
    const canResearch = ranked.filter((one) => agentIsResearchCapable(nameOf(one)));
    for (const one of canResearch) researchScores.set(nameOf(one), one.score);
    const compared = [...canResearch.map(nameOf), ...attemptedAgents, ...cappedCandidates];
    const best = Math.max(...compared.map((name) => researchScores.get(name) ?? -Infinity));
    return ranked.filter((one) => canResearch.includes(one)
      || (worksOnNamedComputer(nameOf(one)) && one.score - best >= LINKED_COMPUTER_LEAD_MARGIN));
  };
  const tabReaderLeads = ctx.turnEvidence?.required === true
    && candidateQueue.length > 0
    && agentCfgOnlyReadsOpenBrowserTab(queuedCfg(candidateQueue[0]!))
    && !swarmHasDrivenSharedBrowser(ctx);
  const queuedTabReaders = tabReaderLeads ? candidateQueue.filter((name) => agentCfgOnlyReadsOpenBrowserTab(queuedCfg(name))) : [];
  const tabReaderUnserved = tabReaderLeads && queuedTabReaders.length === candidateQueue.length;
  const heldTabReaders = new Set<string>(tabReaderUnserved ? [] : queuedTabReaders);
  if (heldTabReaders.size > 0) {
    const requestedAgents = candidateQueue;
    candidateQueue = [...requestedAgents.filter((name) => !heldTabReaders.has(name)), ...heldTabReaders];
    logAudit("delegation_tab_reader_demoted", {
      taskTitle: title,
      requestedAgents,
      queue: [...candidateQueue],
    }, { sessionId: ctx.sessionId });
  }
  let renderHasGatheredFacts = true;
  if (textRequiresResearch || turnTriggerCandidate) {
    try {
      const facts = await readAllFacts(deriveSharedSessionId(ctx.sessionId));
      renderHasGatheredFacts = Object.keys(facts).length > 0;
    } catch {
      renderHasGatheredFacts = false;
    }
  }
  // Re-read after the await: a sibling of this delegation may have taken the turn's one redirect.
  const turnTriggered = (turnTriggerCandidate && !renderHasGatheredFacts && !ctx.turnEvidence?.outsideEngaged) || tabReaderUnserved;
  const requiresExternalResearch = textRequiresResearch || turnTriggered;
  const researchTrigger = textRequiresResearch ? "task_text" : "turn_evidence";
  // A tab reader renders from the tab, not from the shared facts, so the render exemption is not its.
  const isArtifactRenderDelegation = renderHasGatheredFacts
    && !tabReaderUnserved
    && candidateQueue.length > 0
    && candidateQueue.every((name) =>
      isArtifactRenderTask(request.task, renderCfgConfig.subAgents[name] ?? renderCfgPromoted[name], request.deliverable));
  if (isArtifactRenderDelegation && requiresExternalResearch) {
    logAudit("delegation_render_research_redirect_skipped", {
      taskTitle: title,
      requestedAgents: candidateQueue,
    }, { sessionId: ctx.sessionId });
  }
  // An EXPLICIT delegation to an agent that genuinely covers the task's execution/interaction
  // capability (browser login, shell, sandboxed code) is real execution work — never hijack it to a
  // research agent, even when the task text trips the web-research word shape. Session 8815a45e: an
  // explicit computer_use_agent login ("...auf der Website freelancermap.de anmelden... sicheren
  // Credential-Lookup...") was redirected to `researcher` because "Website" + "Credential-Lookup"
  // matched taskRequiresExternalResearch; the tool-less researcher then returned a first-person
  // refusal that was relayed verbatim to the user. This narrows the redirect (never widens it):
  // the render-agent anti-fabrication case still fires (writers hold no execution capability).
  const explicitCoversExecution = explicitAgentRequested
    && explicitAgentsCoverTaskExecution(
      candidateQueue,
      request.task,
      (name) => renderCfgConfig.subAgents[name] ?? renderCfgPromoted[name],
    );
  // Nor one that names the calculator. It works on the values it is handed and says which are missing;
  // a researcher in its place can look one up and then does the sum in its head. "Find the total price
  // of 3 x 19.99 and 2 x 7.49" reads as research by its words.
  const explicitCalculation = explicitAgentRequested && candidateQueue[0] === CALCULATOR_AGENT;
  // Nor one that names whom the main assistant is told to send to a computer the person linked. What is installed or
  // running there is not on the web: "look up which software is installed on werkstatt" reads as research by its words.
  // The agent for these computers is meant for one of them also where the task only says "the user's own computer".
  const explicitLinkedComputer = worksOnNamedComputer(candidateQueue[0] ?? "")
    || (candidateQueue[0] === COMPUTER_AGENT && linkedComputersNamed(ctx) !== "");
  if (!isArtifactRenderDelegation && !explicitCoversExecution && !explicitCalculation && !explicitLinkedComputer && requiresExternalResearch && candidateQueue.length > 0) {
    // An agent the operator marked as answering from an authoritative source of its own
    // (agent/authoritative-source.ts) is the source for what it is asked: a researcher cannot read a
    // deployment's own documents, and would answer from what the web says about such rules instead.
    const capable = candidateQueue.filter((name) => agentIsResearchCapable(name) || agentIsAuthoritativeSource(name));
    if (capable.length === 0) {
      // The turn trigger never dead-ends: an explicit request does not fall back to routing, so a
      // redirect to an agent the attempt loop would skip — outside this turn's allowedAgents, or at
      // its per-turn cap — would leave the step with nobody. Then the named agent keeps it.
      const fallback = pickResearchFallbackAgent(
        attemptedAgents,
        textRequiresResearch
          ? undefined
          : (name) => (!ctx.allowedAgents || ctx.allowedAgents.includes(name))
            && (ctx._turnAgentCounts?.get(name) ?? 0) < getPerAgentDelegationLimit(ctx, name),
      );
      logAudit("delegation_explicit_redirected_research_incapable", {
        taskTitle: title,
        requestedAgents: candidateQueue,
        redirectedTo: fallback ?? null,
        trigger: researchTrigger,
      }, { sessionId: ctx.sessionId });
      if (fallback) {
        routingCandidateMap.set(fallback, {
          confidence: "medium",
          matchedTerms: ["research", "search-online", "redirected"],
          score: 0.7,
        });
        candidateQueue = [fallback];
      }
    } else if (capable.length < candidateQueue.length) {
      candidateQueue = capable;
    }
    // Leave a trace of WHO ended up carrying a source-sensitive delegation and whether it can
    // reach the web itself. The branch above narrowed silently, and the far more common case —
    // session 00b3675d — never reached it at all: a writer holding `delegate_to_agent` passes
    // `agentIsResearchCapable`, so nothing narrowed, nothing was logged, and four pricing
    // reports were written from model memory with `delegationOutcome: "success"`. This row is
    // the cheap form of the settling measurement (what fraction of source-sensitive delegations
    // land on something that actually gathers): one field instead of a join across sub-session
    // subtrees for `web_search`/`web_fetch` calls.
    logAudit("delegation_research_candidate_selected", {
      taskTitle: title,
      selected: candidateQueue[0] ?? null,
      gathersDirectly: candidateQueue[0] ? agentGathersDirectly(candidateQueue[0]) : null,
      narrowed: capable.length > 0 && capable.length < candidateQueue.length,
      explicitAgentRequested,
      trigger: researchTrigger,
    }, { sessionId: ctx.sessionId });
  }
  // Claimed here, synchronously after the decision, so a sibling resuming from its own fact read
  // sees it (the re-read above): the turn's outside source is now engaged.
  if (ctx.turnEvidence && !ctx.turnEvidence.outsideEngaged && candidateQueue[0]
    && agentCfgEngagesTurnSource(renderCfgConfig.subAgents[candidateQueue[0]] ?? renderCfgPromoted[candidateQueue[0]])) {
    ctx.turnEvidence.outsideEngaged = candidateQueue[0];
  }

  // THE ROUTED-CANDIDATE GATES: what a ranking the router returned passes before its top pick is
  // weighed against the threshold. They are the deliverable the step asks for, the research gate,
  // the turn trigger with its web-address rule, and the execution-capability filter. Step 1 below
  // ranks the full task and Step 1b a shortened query, and both rankings pass through here. Step 1b
  // used to apply only the deliverable check, so on a turn the judge flagged it could recover an
  // agent the full ranking would have lost to the turn trigger. In the E2E case
  // core-build-site-company-facts its ranking for a step naming a web address led with
  // evidence_analyst, which works only from what it is handed, with calendar_agent beside it; the
  // step ran on evidence_analyst, which served a two-day-old file from generated/ as the site's
  // evidence. That delegation came from a nested run with no verdict of its own, which Step 1 now
  // covers by keeping the router's own gatherer (see there); on a flagged turn these gates stop the
  // same ranking. When a gate leaves no candidate and a research fallback may take the step, the
  // fallback is queued and no candidate is returned.
  // `turnTriggered` is the routed turn trigger, decided at the delegation's first routing round.
  // `shortenedQuery` marks Step 1b's ranking: the web-address rule holds it tighter (see there), and
  // every row a gate leaves for it names the query.
  const gateRoutedCandidates = (
    ranked: AgentRoutingCandidate[],
    turnTriggered: boolean,
    shortenedQuery?: string,
  ): AgentRoutingCandidate[] => {
    const auditExtra = shortenedQuery === undefined ? {} : { shortenedQuery };
    // Drop candidates that cannot produce the deliverable the task asks
    // for. See agentCanFulfillArtifactTask for the regression context.
    let routingCandidates = ranked.filter((cand) =>
      agentCanFulfillArtifactTask(cand.name, request, ctx)
    );
    if (routingCandidates.length === 0 && ranked.length > 0) {
      logAudit("delegation_routing_filtered_artifact_incapable", {
        taskTitle: title,
        droppedAgents: ranked.map((c) => c.name),
        ...auditExtra,
      }, { sessionId: ctx.sessionId });
    }
    // AN AGENT THAT READS ONLY UPLOADS IS NOT ROUTED A STEP WITH NO FILE TO READ. The router ranks
    // by what a description shares with the task, and an intake agent's "extract the content" reads
    // like any step that extracts anything. In the E2E run of 2026-10-12 (f08cee40) a workflow step
    // with nothing attached delegated "Fetch and read the website http://… and extract all factual
    // data", routed as "web browsing and website content extraction"; the rerank put the upload
    // reader ahead of researcher, and it listed an empty folder for half a minute before the step
    // went to researcher. A workflow step carries no turn trigger, so the web-address rule below
    // never saw it. When the delegation has no file of the user's to read (delegationHasUserFile,
    // settled after the routing call), such an agent is dropped (agentCfgReadsOnlyUploads, read from
    // the taxonomy's input facet), as long as another candidate is left.
    if (routingCandidates.length > 1) {
      const uploadReaders = routingCandidates.filter((cand) => agentCfgReadsOnlyUploads(lookupAgentCapabilities(cand.name)));
      if (uploadReaders.length > 0 && uploadReaders.length < routingCandidates.length
        && hasUserFile === false) {
        logAudit("delegation_routing_filtered_no_user_file", {
          taskTitle: title,
          droppedAgents: uploadReaders.map((cand) => cand.name),
          ...auditExtra,
        }, { sessionId: ctx.sessionId });
        routingCandidates = routingCandidates.filter((cand) => !uploadReaders.includes(cand));
      }
    }
    // Research-capability gate: a source-sensitive / "search online and
    // validate" task must go to an agent that can actually reach the web (or
    // a coordinator that can). This stops generation specialists like
    // image_creator / chart_designer from being routed a research task and
    // returning narrative-only "Let me search online…" non-answers.
    // (Regression: session 64b90fcc, 2026-05-29.)
    const researchGateArmed = routedResearchGate ?? textRequiresResearch;
    if (researchGateArmed && routingCandidates.length > 0) {
      const researchCapable = fitForResearch(routingCandidates, ({ name }) => name);
      if (researchCapable.length === 0) {
        logAudit("delegation_routing_filtered_research_incapable", {
          taskTitle: title,
          droppedAgents: routingCandidates.map((c) => c.name),
          ...auditExtra,
        }, { sessionId: ctx.sessionId });
        const fallback = pickResearchFallbackAgent(attemptedAgents);
        if (fallback) {
          routingCandidateMap.set(fallback, {
            confidence: "medium",
            matchedTerms: ["research", "search-online", "source-sensitive"],
            score: 0.7,
          });
          candidateQueue.push(fallback);
        }
        routingCandidates = [];
      } else {
        routingCandidates = researchCapable;
      }
    }
    // THE TURN TRIGGER, for a routed pick (decided in Step 1, see there). A candidate that works
    // only from what it is handed (agentCfgWorksOnlyFromHandedText) cannot gather the facts the
    // judge asked for, so it is dropped; when no other candidate was routed, the research fallback
    // takes the step if this turn may still dispatch one, and otherwise the candidates stay (never a
    // dead end). A candidate with a source of its own (the web, a mailbox, a codebase) keeps its rank.
    // Once the trigger stands down, a routed tab reader is still held to the explicit path's tab
    // rule (tabReaderUnserved): on a turn the judge flagged, it is dropped until an agent that
    // drives the browser has run for this session.
    const tabReadersBarred = !turnTriggered && ctx.turnEvidence?.required === true && !swarmHasDrivenSharedBrowser(ctx);
    if ((turnTriggered || tabReadersBarred) && !researchGateArmed && routingCandidates.length > 0) {
      const turnCfg = getConfig();
      const turnPromoted = readPromotedAgents(turnCfg.workspacePath);
      const unfitForTurn = turnTriggered ? agentCfgWorksOnlyFromHandedText : agentCfgOnlyReadsOpenBrowserTab;
      const lookupCfg = (cand: AgentRoutingCandidate) => turnCfg.subAgents[cand.name] ?? turnPromoted[cand.name];
      let gatherable = routingCandidates.filter((cand) => !unfitForTurn(lookupCfg(cand)));
      // What keeps the step when no candidate is left and no fallback this turn may dispatch can
      // take it: the candidates that passed the trigger, or, when none did, all of them (never a
      // dead end). The web-address rule below never hands the step back to an agent the trigger
      // dropped.
      const keptWithoutFallback = gatherable.length > 0 ? gatherable : routingCandidates;
      if (turnTriggered && taskNamesWebAddress(request.task)) {
        if (shortenedQuery === undefined) {
          // A step that names a web address has to be read from outside, so a candidate whose source
          // is the workspace (a codebase, an upload, a data table) is passed over for one that reaches
          // outside, when the router offered one. A routed step names no agent whose source it is
          // about, and the ranking follows the topic: a "Die URL … abrufen und … zusammenzählen" step
          // ranked [vision_browser_analyst, data_analyst, browser_agent] went to data_analyst, which
          // cannot open the page either. Without a web address such a candidate keeps its rank. A
          // candidate with an outside source of its own keeps it too: the full ranking read the whole
          // step, and a mailbox agent it puts first for "die Mail mit dem Link https://…" is the
          // step's agent.
          const reaching = gatherable.filter((cand) => agentCfgReachesOutsideWorkspace(lookupCfg(cand)));
          if (reaching.length > 0) gatherable = reaching;
        } else {
          // Step 1b's ranking is held tighter: only a candidate that can open the page, or delegate
          // to one that can (agentCfgIsResearchCapable), keeps a step that names a web address, and
          // when the shortened route offered none, the research fallback takes the step. A shortened
          // query keeps a handful of rare words, so its ranking says nothing about whether the step
          // is about a source of the candidate's own: in core-build-site-company-facts it put
          // calendar_agent, which reaches only the user's own channels, beside evidence_analyst.
          gatherable = gatherable.filter((cand) => agentCfgIsResearchCapable(lookupCfg(cand)));
        }
      }
      if (gatherable.length < routingCandidates.length) {
        // THE ROUTER'S PICK DROPPED, AND THE NEXT ONE DOES NOT GATHER EITHER. A candidate with a
        // source of its own keeps the step when the router put it first (a mailbox agent for a
        // mailbox step). One left only BEHIND a dropped top pick is the topic's neighbour: when the
        // one that would take the step neither reads the web nor gathers from a source of its own
        // (agentCfgGathers), the research fallback goes first and the neighbours stay behind it. Of
        // 17 routed drops that left candidates in 594 lab runs, the 12 that left researcher first ran
        // it; the other 5 ran the neighbour, wrong every time: computer_use_agent searching a desktop
        // for "welche Modelle hat ComfyUI installiert" (4) and swarm_maintainer for "Finde die
        // aktuellen Claude-Preise" (1). Judged by the next candidate, not by any of them: image_sourcer
        // ranked fifth beside swarm_maintainer second, and swarm_maintainer answered "which open image
        // model is best" from memory.
        const topDropped = !gatherable.includes(routingCandidates[0]!);
        const nextGathers = gatherable.length > 0 && agentCfgGathers(lookupCfg(gatherable[0]!));
        const fallback = gatherable.length > 0 && !(topDropped && !nextGathers) ? undefined : pickResearchFallbackAgent(
          attemptedAgents,
          (name) => (!ctx.allowedAgents || ctx.allowedAgents.includes(name))
            && (ctx._turnAgentCounts?.get(name) ?? 0) < getPerAgentDelegationLimit(ctx, name),
        );
        const kept = gatherable.length > 0 || fallback ? gatherable : keptWithoutFallback;
        logAudit("delegation_routing_filtered_research_incapable", {
          taskTitle: title,
          droppedAgents: routingCandidates.filter((cand) => !kept.includes(cand)).map((cand) => cand.name),
          redirectedTo: fallback ?? null,
          ...(fallback && kept.length > 0 ? { keptBehind: kept.map((cand) => cand.name) } : {}),
          trigger: "turn_evidence",
          ...auditExtra,
        }, { sessionId: ctx.sessionId });
        if (fallback) {
          routingCandidateMap.set(fallback, {
            confidence: "medium",
            matchedTerms: ["research", "turn-evidence", "redirected"],
            score: 0.7,
          });
          candidateQueue.push(fallback);
        }
        routingCandidates = kept;
      }
    }
    // Capability-aware gate: when the task needs a concrete execution tool class
    // (shell/code-exec/browser interaction) and both capable and incapable agents
    // were routed, keep the capable ones so bidding/routing can't elect an agent
    // that lacks the tool the task needs.
    if (routingCandidates.length > 1) {
      const capCfg = getConfig();
      const capPromoted = readPromotedAgents(capCfg.workspacePath);
      const { kept, dropped, capabilities } = filterCandidatesByExecutionCapability(
        routingCandidates.map((c) => c.name),
        request.task,
        (name) => capCfg.subAgents[name] ?? capPromoted[name],
      );
      if (dropped.length > 0) {
        logAudit("delegation_routing_filtered_capability_incapable", {
          taskTitle: title,
          droppedAgents: dropped,
          capabilities,
          ...auditExtra,
        }, { sessionId: ctx.sessionId });
        routingCandidates = routingCandidates.filter((c) => kept.includes(c.name));
      }
    }
    // A request to MAKE a file of a named format (.docx, .pptx, .xlsx, .pdf): the candidates that can
    // write it go first, in the router's order, as search_agents ranks them; nobody is dropped. Read
    // from the full task, not Step 1b's shortened query, which keeps a few rare words and lost the
    // extension. In the Phase 4 lab (2026-12-07) a coordinator delegated "Erstelle ein Word-Dokument
    // (.docx) …" naming no agent: the full ranking led with paper_author at 0.743, under the
    // deployment's 0.75, and Step 1b's query `named "Sicherheitsunterweisung Werkstatt" fictional
    // workshop` gave the step to policy_compliance_reviewer, which holds no .docx writer and handed
    // back a Python script instead of the document.
    if (routingCandidates.length > 1) {
      const formatGate = preferFormatProducingCandidates(routingCandidates, request.task, sessionFilesInPlay(ctx.sessionId));
      if (formatGate.results[0] !== routingCandidates[0]) {
        logAudit("delegation_routing_format_producer_first", {
          taskTitle: title,
          outputFormats: formatGate.formats,
          passedOver: routingCandidates[0]!.name,
          selected: formatGate.results[0]!.name,
          ...auditExtra,
        }, { sessionId: ctx.sessionId });
      }
      routingCandidates = formatGate.results;
    }
    return routingCandidates;
  };

  // Whether the architect may design an ephemeral agent for this task now. Not after an
  // infrastructure-level failure (host unreachable, etc.): an ephemeral agent would face the exact
  // same connectivity problem. And honor the substantive-partial-evidence keystone above: once an
  // attempt left real usable evidence, do NOT escalate to an architect-built ephemeral either. The
  // ephemeral starts cold, scopes itself from whatever shared facts are most recent (audit b5107ae4:
  // it re-researched ONLY the TP4056 charger out of a whole device design), and its result then
  // REPLACES the broader partial evidence. Surface the partial via the tail return instead — the
  // orchestrator synthesizes from it.
  const architectMayRun = (): boolean =>
    !explicitAgentRequested
    && !lastFailureWasInfrastructure
    && !longRunningGenerationManager.isStopRequested(ctx.sessionId)
    && !(bestPartialResult && partialResultHasSubstantiveEvidence(bestPartialResult.output));
  /** The delegation's result from an ephemeral agent's run, or null when a partial result outranks it. */
  const architectOutcome = (architectResult: ToolResult): ToolResult | null => {
    clearTaskBids(taskId);
    if (!architectResult.success && bestPartialResult) return null;
    taskState.status = architectResult.success ? "completed" : "failed";
    taskState.output = architectResult.success ? architectResult.output : undefined;
    taskState.error = architectResult.success ? undefined : architectResult.error;
    ensureSwarmState(ctx, request.task).updatedAt = new Date().toISOString();
    publishSwarmState(ctx);
    const architectFailures = architectResult.metadata?.["specialistToolFailures"];
    if (Array.isArray(architectFailures)) specialistToolFailures.push(...architectFailures);
    return {
      ...architectResult,
      metadata: { ...architectResult.metadata, taskId, attemptedAgents, skillMatchThreshold, bestAutoMatchScore, delegationSucceeded: architectResult.success, ...withRunFacts() },
    };
  };

  while (true) {
    // Abort early if the parent turn was cancelled
    if (ctx.signal?.aborted) {
      taskState.status = "failed";
      taskState.error = "Turn cancelled.";
      publishSwarmState(ctx);
      return {
        success: false,
        output: "",
        error: buildDelegationFailureMessage(
          title,
          taskState.error,
          { prefix: "Turn cancelled — delegation aborted." },
        ),
        metadata: { taskId, attemptedAgents, delegationSucceeded: false },
      };
    }

    // Hard ceiling: if we've already spawned too many agents this turn, stop and tell the LLM to synthesize
    const totalDelegations = totalDelegationsThisTurn(ctx);
    const maxTotalDelegationsPerTurn = getTotalDelegationLimit(ctx);
    if (totalDelegations >= maxTotalDelegationsPerTurn) {
      taskState.status = "failed";
      taskState.error = "Turn delegation budget exceeded.";
      publishSwarmState(ctx);
      return {
        success: false,
        output: "",
        error: `Turn delegation limit (${maxTotalDelegationsPerTurn}) reached. Stop delegating and synthesize your findings into a final response for the user now.`,
        metadata: { taskId, attemptedAgents, delegationSucceeded: false },
      };
    }

    // Operator stopped this turn — do NOT ESCALATE to a fallback / next candidate.
    // The first attempt (started before the stop) is allowed to finish and have
    // its evidence captured below; we just stop spawning additional agents. This
    // is what ends the researcher→mission_coordinator→nested-researcher escalation
    // in audit 5a6db38d, where a stopped researcher's partial was discarded and a
    // coordinator re-decomposed the same slice. Breaking here falls through to the
    // bestPartialResult return so the captured evidence is surfaced.
    // The same when the caller asked this delegation to wrap up (ToolContext.windDownSignal): the
    // person's message made the rest of it unwanted, and a fallback agent would start it over.
    const callerWoundDown = ctx.windDownSignal?.aborted === true;
    if (taskState.attempts.length > 0 && (callerWoundDown || longRunningGenerationManager.isStopRequested(ctx.sessionId))) {
      logAudit("delegation_halted_operator_stop", {
        taskTitle: title,
        phase: "escalation",
        attempts: taskState.attempts.length,
        ...(callerWoundDown ? { by: "caller" } : {}),
      }, { sessionId: ctx.sessionId, severity: "info" });
      break;
    }

    if (candidateQueue.length === 0) {
      // Explicit delegate_to_agent calls stay explicit unless the caller opted
      // into retries with fallbackAgents. Hidden auto-routing after an explicit
      // pick led to wasted coordinator hops and surprising tool churn.
      const allowImplicitFallbackRouting = !explicitAgentRequested || hasExplicitFallbacks;

      if (!allowImplicitFallbackRouting) {
        break;
      }

      // Each round excludes one more agent, so the catalog bounds the rounds; this ceiling is the
      // backstop should any path queue an agent the exclusions miss.
      if (++routingRounds > MAX_ROUTING_ROUNDS_PER_DELEGATION) {
        logAudit("delegation_routing_rounds_exhausted", {
          taskTitle: title,
          rounds: routingRounds - 1,
          attemptedAgents,
          skippedAgents: [...skippedCandidates],
        }, { sessionId: ctx.sessionId, severity: "warn" });
        break;
      }

      // ── Step 1: embedding + keyword routing (fast, outcome-boosted) ──────
      // Run first for all undirected delegations — deterministic, uses
      // accumulated outcome data, and incurs no extra latency.
      if (candidateQueue.length === 0) {
        const nearMisses: Array<{ name: string; score: number }> = [];
        // The research gate below reads the task in English; started beside the routing call, which
        // renders only the routingQuery when the caller gave one.
        if (routedResearchGate === undefined && !textRequiresResearch) primeRoutingEnglish(request.task);
        const allRoutingCandidates = await routeAgentCandidates(request.routingQuery ?? request.task, ctx, excludedFromRouting(), nearMisses);
        if (unroutedNearMisses.length === 0 && allRoutingCandidates.length === 0) unroutedNearMisses = [...nearMisses];
        await settleUserFile(allRoutingCandidates);
        // THE RESEARCH GATE READS THE TASK AS THE ROUTER DOES. Its shape (taskRequiresExternalResearch)
        // matches English only, and a coordinator's own steps carry no turn trigger, so a research step
        // a coordinator wrote in German was routed as if it asked for nothing outside. In session
        // eb4f5863 two such steps went one to prompt_optimizer, which cannot open a page and filled the
        // shared facts with notes about prompts, and one past researcher (0.748, under the 0.75 floor)
        // to an architect-built agent. Asked here, after the routing call and before the gates, so the
        // gates stay synchronous; the rendering is the router's own when it routed on the task.
        if (routedResearchGate === undefined) {
          routedResearchGate = textRequiresResearch
            || taskRequiresExternalResearch((await routingEnglish(request.task)).text);
        }
        // A SCENE'S OWN AGENT BEFORE NO AGENT. Inside a scene the agents a delegation may reach are
        // the few chosen for that work (ctx.allowedAgents), and the router's floor, set for the whole
        // catalog, can leave every one of them under it: in the E2E run of 2026-10-22 a
        // verified_research_brief step asked for the briefing, the router ranked nothing, its near
        // misses were source_verifier at 0.714 and evidence_analyst at 0.700, and the delegation
        // failed with no agent tried. The nearest one that can hand back what the step asks for is
        // kept as the pick the queue falls back to when no ephemeral agent is made. Outside a scene
        // a near miss stays telemetry (agent-routing.ts).
        if (allRoutingCandidates.length === 0 && (ctx.allowedAgents?.length ?? 0) > 0) {
          const nearest = nearMisses.find((miss) => agentCanFulfillArtifactTask(miss.name, request, ctx));
          if (nearest) {
            underThresholdPick ??= {
              name: nearest.name, description: "", model: "", confidence: "low", score: nearest.score,
              matchedTerms: [], capabilities: [], tags: [],
            };
          }
        }
        // THE TURN TRIGGER, for a routed pick. The research gate reads the task's words, which match
        // English only, and the router ranks by topic. On the E2E run of 2026-10-08 a plan step
        // asking in German to fetch a page named an agent the catalog does not have (web_crawler),
        // so it was routed, and the router put vision_browser_analyst, which can read the shared
        // browser tab but not open a page, ahead of browser_agent and researcher (79dd29e0,
        // 3c91cb68). It answered from a page another session had left there. The explicit path's
        // turn trigger never saw the step: a plan leaves a step naming no known agent to routing
        // (evidenceGatherPoint), so the step ran exempt.
        // The router is therefore held to the same rule (gateRoutedCandidates), on the same
        // conditions: the judge said this turn needs outside facts, nothing this turn has reached
        // outside the workspace yet, and the session holds no shared facts. Decided at the first
        // routing round and kept, so a gatherer that fails does not leave the next round free to pick
        // the tab reader.
        if (routedTurnTriggered === undefined) {
          routedTurnTriggered = ctx.turnEvidence?.required === true
            && !ctx.turnEvidence.outsideEngaged
            && !(await sessionHoldsSharedFacts(ctx))
            // Re-read after the await, as the explicit path does: a sibling may have engaged one.
            && !ctx.turnEvidence.outsideEngaged;
        }
        const routingCandidates = gateRoutedCandidates(allRoutingCandidates, routedTurnTriggered);
        if (routingCandidates.length > 0) {
          const topCandidate = routingCandidates[0]!;
          bestAutoMatchScore = topCandidate.score;
          bestAutoMatchConfidence = topCandidate.confidence;
          // Diagnostic: a weak top score that coincides with a DEGRADED embedding endpoint is
          // the signature of "configured embedding model not serving" (audit 9b5196ad: the
          // configured model wasn't loaded → /v1/embeddings errored → every catalog agent
          // scored ~0.25 → architect ephemeral). Surface it in the audit the operator reads so
          // the cause (embeddings) is obvious from the symptom (low score / ephemeral fallback),
          // instead of silently degrading to keyword scoring.
          if (bestAutoMatchScore < skillMatchThreshold) {
            const embStatus = getEmbeddingSearchStatus();
            if (embStatus.configured && (!embStatus.available || embStatus.lastError)) {
              logAudit("delegation_routing_embedding_degraded", {
                taskTitle: title,
                topScore: Number(bestAutoMatchScore.toFixed(3)),
                embeddingModel: embStatus.model,
                embeddingAvailable: embStatus.available,
                indexedAgentCount: embStatus.indexedAgentCount,
                lastError: embStatus.lastError ?? null,
              }, { sessionId: ctx.sessionId, severity: "warn" });
            }
          }
          // A research task whose candidates were already filtered to the agents fit for it
          // (gateRoutedCandidates) must route to the REAL researcher even when the match score is weak — e.g.
          // a domain-specific routing query ("iSAQB CPSA-F curriculum exam format topics") or a
          // DOWN/unloaded embedding model scores every catalog agent ~0.25, which would
          // otherwise fall through to an architect-designed ephemeral that lacks share_finding
          // and loses its facts to the parent (audit 9b5196ad: embeddings unavailable →
          // bestAutoMatchScore 0.25 → ephemeral → starved build). A real research agent is
          // strictly better here than a fabricated one, and so is the agent that reaches the person's computer.
          // The task's words match English only, so the same holds by structure: a step that names
          // a web address, or that the turn trigger holds to outside facts, keeps the router's top
          // pick when that agent opens pages itself (agentGathersDirectly). In the E2E case
          // core-build-site-company-facts web_task_coordinator delegated "Rufe die Website http://…
          // auf und suche …" naming no agent; the router ranked researcher first at 0.7213, under the
          // deployment's 0.75, so nothing was queued, and Step 1b's shortened query, which had lost
          // the address's scheme, ranked five agents within 0.007 of each other and gave the step to
          // evidence_analyst. A top pick that does not open pages itself (a builder, a coordinator) is
          // not kept on this ground, so "build a page linking to https://…" still goes where the
          // threshold sends it.
          // Two limits keep it to the step that has to read the page. A step that asks for a file or a
          // workspace change (delegationAsksForFile: the declared deliverable, else the verb test the
          // routing filter reads) produces something, and the address it names is a source or a
          // target: "make a deck about https://…" with researcher first goes where the threshold
          // sends it. And the gatherer has to lead the ranking by ROUTED_GATHERER_LEAD_MARGIN over
          // the next candidate the gates left, or stand alone in it: a top pick a hair ahead of an
          // agent that owns the step's subject ("add the event at https://… to my calendar",
          // researcher a hair ahead of calendar_agent) is the router being unsure, not the step
          // being a read.
          const runnerUp = routingCandidates[1];
          const gathererLeads = !runnerUp || topCandidate.score - runnerUp.score >= ROUTED_GATHERER_LEAD_MARGIN;
          const researchTaskHasCapableCandidate =
            routedResearchGate === true
            || ((routedTurnTriggered || taskNamesWebAddress(request.task))
              && agentGathersDirectly(topCandidate.name)
              && !delegationAsksForFile(request.task, request.deliverable)
              && gathererLeads);
          const shouldQueueRoutedCandidate = explicitAgentRequested
            || attemptedAgents.length > 0
            || researchTaskHasCapableCandidate
            || shouldPreferCatalogAgent(bestAutoMatchScore, bestAutoMatchConfidence, skillMatchThreshold);
          if (shouldQueueRoutedCandidate) {
            routingCandidateMap.set(topCandidate.name, {
              confidence: topCandidate.confidence,
              matchedTerms: topCandidate.matchedTerms,
              score: topCandidate.score,
            });
            candidateQueue.push(topCandidate.name);
          } else {
            underThresholdPick ??= topCandidate;
            // Only a ranking this clear says anything beside Step 1b's, and a page reader is no more the one for a step
            // that asks for a file there than it is here.
            if (gathererLeads && !(agentGathersDirectly(topCandidate.name) && delegationAsksForFile(request.task, request.deliverable))) clearPick ??= topCandidate.name;
          }
        }
      }

      // ── Step 1b: shortened-query recovery for verbose task-only delegations ──
      // A `swarm_delegate` with only `task` (no routingQuery) routes on the FULL
      // task text. A long/verbose task fragments the embedding so the top catalog
      // match scores below skillMatchThreshold and nothing is queued — then, with
      // ephemeral generation off and no bid arriving, the delegation fails with
      // attemptedAgents:[] (observed: a verbose German weather task routed 0
      // candidates, while the same task with a concise routingQuery matched
      // web_task_coordinator at 0.77). Retry once with a shortened query — the same
      // de-fragmentation the search_agents tool applies — so the concise signal can
      // recover the catalog match. Additive and safe: it fires ONLY when the full
      // route queued nothing and the caller supplied no explicit routingQuery to
      // honor, so it can turn a zero-attempt failure into a match but never regress
      // a working delegation. shortenOverspecifiedRoutingQuery returns null for
      // already-short queries, so short tasks incur no extra routing call.
      // Its ranking passes the same gates as Step 1's (gateRoutedCandidates), judged on the full
      // task: a shortened query keeps only a handful of rare words, so its ranking says less about
      // the step than the full route's, and a gate that leaves nothing queues the research fallback
      // here as it does there. The turn trigger is read again after this routing call, as Step 1
      // reads it after its own: a sibling that engaged the turn's outside source meanwhile has taken
      // the one redirect, and two routed builder slices sent to research leave the build unbuilt.
      // For the same reason the whole task's own first pick, where it stood clearly ahead, is heard first
      // once it clears the floor here too; the gates still have the last word on it. In the live check of
      // 2026-12-30 "write a line in the editor open on 4f32…" gave computer_use_agent alone, at 0.7489,
      // and the shortened query put tool_developer before it.
      if (candidateQueue.length === 0 && !request.routingQuery && !explicitAgentRequested) {
        // Of the task as the router read it: in English (agent/routing-english.ts, answered from
        // what Step 1 asked for). Shortened as written, a German task kept "Ermittle Wetter
        // Deutschland Nachmittag (ca." and was then rendered from that.
        const shortened = shortenOverspecifiedRoutingQuery((await routingEnglish(request.task)).text);
        if (shortened) {
          const engagedBeforeRoute = ctx.turnEvidence?.outsideEngaged;
          const shortRanked = await routeAgentCandidates(shortened, ctx, excludedFromRouting());
          await settleUserFile(shortRanked);
          const clears = (candidate: AgentRoutingCandidate): boolean =>
            shouldPreferCatalogAgent(candidate.score, candidate.confidence, skillMatchThreshold);
          const kept = shortRanked.find((candidate) => candidate.name === clearPick && clears(candidate));
          const shortlisted = gateRoutedCandidates(
            kept ? [kept, ...shortRanked.filter((candidate) => candidate !== kept)] : shortRanked,
            routedTurnTriggered === true && ctx.turnEvidence?.outsideEngaged === engagedBeforeRoute,
            shortened,
          );
          const top = shortlisted[0];
          // Held to Step 1's research rule: on a research step the gates left only agents that are fit
          // for one, and the top one takes the step under the floor too, rather than an
          // architect-built agent (Step 1's researchTaskHasCapableCandidate, see there).
          const researchTop = top !== undefined && routedResearchGate === true;
          if (top && (researchTop || clears(top))) {
            bestAutoMatchScore = top.score;
            bestAutoMatchConfidence = top.confidence;
            routingCandidateMap.set(top.name, {
              confidence: top.confidence,
              matchedTerms: top.matchedTerms,
              score: top.score,
            });
            candidateQueue.push(top.name);
            logAudit("delegation_routing_shortened_recovered", {
              taskTitle: title,
              shortenedQuery: shortened,
              agent: top.name,
              score: Number(top.score.toFixed(3)),
              confidence: top.confidence,
              ...(researchTop ? { researchGate: true } : {}),
            }, { sessionId: ctx.sessionId });
          } else if (top) {
            underThresholdPick ??= top;
          }
        }
      }
      // Claimed here, synchronously after the decision, as the explicit path claims its pick. The
      // dispatch below claims it too, but only after the lease, budget and admission waits: two
      // routed builder slices of one parallel_delegate each decided before either got there, both
      // dropped web_coder, and the build never ran. Step 1b's pick, or the research fallback its
      // gates queued, claims it the same way.
      if (routedTurnTriggered && ctx.turnEvidence && !ctx.turnEvidence.outsideEngaged && candidateQueue[0]) {
        const pickConfig = getConfig();
        const pick = candidateQueue[0];
        if (agentCfgReachesOutsideWorkspace(pickConfig.subAgents[pick] ?? readPromotedAgents(pickConfig.workspacePath)[pick])) {
          ctx.turnEvidence.outsideEngaged = pick;
        }
      }

      // ── Step 2: autonomous bidding (last resort — 125ms window) ─────────
      // Only when semantic + structural routing came up empty. Bidding is the
      // correct fallback for tasks that require a dynamic peer-elected agent
      // not represented in the static catalog. (The keyword-driven coordinator
      // re-injection that used to sit here was removed — routing is purely
      // semantic + structural now.)
      if (candidateQueue.length === 0 && usesAutonomousBidding && isAutonomousBiddingStarted() && !biddingTried) {
        biddingTried = true;
        const offeredBids = await collectTaskBids(taskId, DEFAULT_AUTONOMOUS_BID_WINDOW_MS);
        // A BID STANDS ON ITS OWN SCORE, FOR AN AGENT THIS DELEGATION MAY STILL USE. The queue used
        // to take every bid once the best one cleared skillMatchThreshold. In session 5b77edf9
        // web_task_coordinator's undirected weather lookup drew its own bid at 0.77 and one for
        // mail_agent at 0.17; the first was passed over as the caller, and the mail agent ran the
        // lookup, found no mail about the weather and estimated one. Each bid now has to clear the
        // threshold itself, and one for the caller or for an agent already tried or passed over
        // is not a bid for this delegation.
        const barredBidders = new Set([...excludedFromRouting(), ...(ctx.currentAgentName ? [ctx.currentAgentName] : [])]);
        const rawBids = offeredBids.filter((bid) =>
          !barredBidders.has(bid.agentName) && shouldPreferCatalogAgent(bid.score, bid.confidence, skillMatchThreshold));
        if (rawBids.length < offeredBids.length) {
          logAudit("delegation_bidding_filtered_unqualified", {
            taskTitle: title,
            droppedAgents: offeredBids.filter((bid) => !rawBids.includes(bid)).map((bid) => ({
              agent: bid.agentName,
              score: Number(bid.score.toFixed(3)),
              reason: barredBidders.has(bid.agentName) ? "barred" : "under_threshold",
            })),
            skillMatchThreshold,
          }, { sessionId: ctx.sessionId });
        }
        let bids = rawBids.filter((bid) => agentCanFulfillArtifactTask(bid.agentName, request, ctx));
        if (bids.length === 0 && rawBids.length > 0) {
          logAudit("delegation_bidding_filtered_artifact_incapable", {
            taskTitle: title,
            droppedAgents: rawBids.map((b) => b.agentName),
          }, { sessionId: ctx.sessionId });
        }
        // Same exclusion as semantic routing: a meta/factory agent must not win
        // an autonomous bid for ordinary work (audit c33e65dd).
        {
          const nonMetaBids = bids.filter((bid) => !agentIsMetaFactory(bid.agentName));
          if (nonMetaBids.length !== bids.length) {
            logAudit("delegation_bidding_filtered_meta_factory", {
              taskTitle: title,
              droppedAgents: bids.filter((bid) => agentIsMetaFactory(bid.agentName)).map((b) => b.agentName),
            }, { sessionId: ctx.sessionId });
          }
          bids = nonMetaBids;
        }
        // Same research-capability gate as semantic routing (Step 1): never let
        // bidding hand a source-sensitive task to a web-incapable generator.
        if ((routedResearchGate ?? textRequiresResearch) && bids.length > 0) {
          const researchCapableBids = fitForResearch(bids, ({ agentName }) => agentName);
          if (researchCapableBids.length === 0) {
            logAudit("delegation_bidding_filtered_research_incapable", {
              taskTitle: title,
              droppedAgents: bids.map((b) => b.agentName),
            }, { sessionId: ctx.sessionId });
          }
          bids = researchCapableBids;
        }
        // Same capability-aware gate as semantic routing: don't let a winning bid come
        // from an agent that lacks the execution tool class the task needs.
        if (bids.length > 1) {
          const capCfg = getConfig();
          const capPromoted = readPromotedAgents(capCfg.workspacePath);
          const { kept, dropped, capabilities } = filterCandidatesByExecutionCapability(
            bids.map((b) => b.agentName),
            request.task,
            (name) => capCfg.subAgents[name] ?? capPromoted[name],
          );
          if (dropped.length > 0) {
            logAudit("delegation_bidding_filtered_capability_incapable", {
              taskTitle: title,
              droppedAgents: dropped,
              capabilities,
            }, { sessionId: ctx.sessionId });
            bids = bids.filter((b) => kept.includes(b.agentName));
          }
        }
        bestAutoMatchScore = bids[0]?.score ?? bestAutoMatchScore;
        bestAutoMatchConfidence = bids[0]?.confidence as ("high" | "medium" | "low" | undefined) ?? bestAutoMatchConfidence;
        // Every bid left has cleared the threshold itself (above).
        for (const bid of bids) {
          routingCandidateMap.set(bid.agentName, {
            confidence: bid.confidence,
            matchedTerms: bid.matchedTerms,
            score: bid.score,
          });
        }
        if (bids.length > 0) candidateQueue = uniqueNames(bids.map(bid => bid.agentName));
      }

      // NEVER UNTRIED WHEN ROUTING HAD A PICK. A pick under skillMatchThreshold leaves the task to an
      // ephemeral agent, and when none can be made (generation is off, or the architect returned no
      // spec) the delegation used to fail with no agent tried. In the E2E run of 2026-10-22 an update
      // of a workspace file was routed to content_writer at 0.745 under the deployment's 0.75 (the
      // other four candidates within 0.02 of it), the architect's answer held no JSON, and the turn
      // reported that no agent was available. The architect is asked here, first; the pick runs when
      // it makes nothing.
      //
      // Inside a scene the order turns: the scene's author chose its agents, and the pick is one of
      // them. With the architect working again (2026-10-26), a verified_research_brief step's
      // researcher, a near miss there, was replaced by an ephemeral nordlicht_researcher. The scene's
      // agent runs first; the architect is asked after it, by the fallback at the end of the queue.
      const sceneScoped = (ctx.allowedAgents?.length ?? 0) > 0;
      if (candidateQueue.length === 0 && underThresholdPick && attemptedAgents.length === 0 && !architectTried && (sceneScoped || architectMayRun())) {
        if (!sceneScoped) {
          architectTried = true;
          const architectResult = await runArchitectFallback(request.task, ctx);
          const settled = architectResult ? architectOutcome(architectResult) : null;
          if (settled) return settled;
        }
        logAudit("delegation_routing_under_threshold_run", {
          taskTitle: title,
          agent: underThresholdPick.name,
          score: Number(underThresholdPick.score.toFixed(3)),
          skillMatchThreshold,
        }, { sessionId: ctx.sessionId });
        routingCandidateMap.set(underThresholdPick.name, {
          confidence: underThresholdPick.confidence,
          matchedTerms: underThresholdPick.matchedTerms,
          score: underThresholdPick.score,
        });
        candidateQueue.push(underThresholdPick.name);
      }

      if (candidateQueue.length === 0) break;
    }

    const candidate = candidateQueue.shift()!;
    if (attemptedAgents.includes(candidate) || skippedCandidates.has(candidate)) continue;

    // Coordinator→coordinator block: a coordinator caller skips any coordinator
    // candidate so the hierarchy stays flat (coordinator → leaf specialist), instead
    // of nesting mission_coordinator under mission_coordinator. Skipped before the
    // attempt counter so it isn't recorded as a real attempt.
    if (callerIsCoordinator && agentNameIsCoordinator(candidate)) {
      skippedCandidates.add(candidate);
      if (!skippedCoordinatorCandidates.includes(candidate)) {
        skippedCoordinatorCandidates.push(candidate);
        logAudit("delegation_coordinator_recursion_blocked", {
          taskTitle: title,
          callerAgent: ctx.currentAgentName,
          blockedCandidate: candidate,
        }, { sessionId: ctx.sessionId, severity: "info" });
      }
      continue;
    }

    // Per-agent repeat cap: skip if this agent has already been called its allowed number of times this turn
    const prevCalls = ctx._turnAgentCounts.get(candidate) ?? 0;
    if (prevCalls >= getPerAgentDelegationLimit(ctx, candidate)) {
      // I12: Remember WHO got skipped so the failure path can produce an
      // honest "these agents are already maxed out for this turn"
      // diagnostic instead of pretending nothing matched.
      if (!cappedCandidates.includes(candidate)) {
        cappedCandidates.push(candidate);
      }
      skippedCandidates.add(candidate);
      continue;
    }
    // Skip a candidate this turn's scope forbids BEFORE consuming its per-agent budget or marking
    // it attempted — otherwise a disallowed agent burns per-turn state it never actually ran on
    // (and pollutes the attemptedAgents diagnostic with an agent that was never tried).
    if (!agentPermitted(ctx.allowedAgents, candidate)) {
      skippedCandidates.add(candidate);
      continue;
    }
    // A tab reader moved to the end of the queue (above) is reached only when every agent ahead of
    // it failed, and a completed or partial attempt ends the delegation, so only a sibling of this
    // delegation (a parallel slice, a graph node) can have driven the shared browser by then. It
    // runs if one has; otherwise it would read the tab as it was.
    if (heldTabReaders.has(candidate) && !swarmHasDrivenSharedBrowser(ctx)) {
      skippedCandidates.add(candidate);
      logAudit("delegation_tab_reader_held", { taskTitle: title, agentName: candidate }, { sessionId: ctx.sessionId });
      continue;
    }

    const config = getConfig();
    const promotedAgents = readPromotedAgents(config.workspacePath);
    const agentCfg = config.subAgents[candidate] ?? promotedAgents[candidate];
    // Lease scope uses the SHARED (root) session id so every run and nested
    // delegation of one mission contends on the same key, and the structural
    // signature — not the positional taskId — identifies equivalent work.
    const candidateSignature = candidate === CALCULATOR_AGENT ? calculationSignature : signature;
    taskState.signature = candidateSignature;
    const leaseScope = {
      sessionId: deriveSharedSessionId(ctx.sessionId),
      taskId,
      taskSignature: candidateSignature,
      workspacePath: ctx.workspacePath,
      userId: ctx.userId,
    };
    const acquisition = await tryAcquireTaskLease(leaseScope, resolveTaskLeaseTtlMs(ctx, agentCfg?.turnTimeoutMs));
    if (acquisition.status === "unavailable") {
      // Backend loss is NOT contention: nobody owns the task. Reporting success
      // here would silently lose the task (no worker anywhere executes it).
      logAudit("delegation_lease_backend_unavailable", {
        taskId,
        taskSignature: candidateSignature,
        candidate,
        reason: acquisition.reason,
      }, { sessionId: ctx.sessionId, severity: "warn" });
      return {
        success: false,
        output: "",
        error: `Task lease backend is unavailable (${acquisition.reason}) — delegation was not started. Retry when coordination is restored.`,
        metadata: {
          taskId,
          attemptedAgents,
          leaseBackendUnavailable: true,
          delegationSucceeded: false,
        },
      };
    }
    if (acquisition.status === "contended") {
      // DST-103 result following: the winner publishes a fence-guarded durable
      // result on the lease key — wait for it (bounded by the remaining turn
      // budget, capped) instead of duplicating the work.
      const turnDeadlineMs = currentTurnDeadlineMs(ctx);
      const remainingBudgetMs = typeof turnDeadlineMs === "number" ? turnDeadlineMs - Date.now() : 0;
      const followWaitMs = Math.max(0, Math.min(remainingBudgetMs - 5_000, 30_000));
      const winner = await waitForTaskLeaseResult(leaseScope, { timeoutMs: followWaitMs });
      if (winner) {
        logAudit("delegation_result_reused", {
          taskId,
          taskSignature: candidateSignature,
          candidate,
          reason: "task_lease_result_followed",
          winnerAgent: winner.agentName,
          winnerStatus: winner.status,
          fencingToken: winner.fencingToken,
        }, { sessionId: ctx.sessionId, severity: "info" });
        taskState.status = winner.status === "partial" ? "partial" : "completed";
        taskState.output = winner.output;
        taskState.error = undefined;
        ensureSwarmState(ctx, request.task).updatedAt = new Date().toISOString();
        publishSwarmState(ctx);
        return {
          success: true,
          output: formatDelegatedOutput(winner.agentName, winner.output),
          metadata: {
            taskId,
            attemptedAgents,
            delegationSucceeded: true,
            leaseContended: true,
            followedWinnerResult: true,
            winnerAgent: winner.agentName,
            winnerStatus: winner.status,
            ...(winner.truncated ? { winnerOutputTruncated: true } : {}),
          },
        };
      }
      logAudit("delegation_result_reused", {
        taskId,
        taskSignature: candidateSignature,
        candidate,
        reason: "task_lease_contended",
      }, { sessionId: ctx.sessionId, severity: "info" });
      // success:false so task graphs and parallel slices cannot record this as a
      // completed node — the task is running elsewhere and no result surfaced
      // within the wait budget.
      return {
        success: false,
        output: "",
        error: `Task '${title}' is already claimed by another worker and its result did not arrive within the wait budget. Wait for the owning worker or retry later.`,
        metadata: {
          taskId,
          attemptedAgents,
          inFlight: true,
          leaseContended: true,
          delegationSucceeded: false,
        },
      };
    }
    const lease = acquisition.lease;
    const leaseHeartbeat = startTaskLeaseHeartbeat(lease);
    let leaseReleased = false;
    const releaseLease = async (): Promise<void> => {
      if (leaseReleased) return;
      leaseReleased = true;
      await leaseHeartbeat.stop();
      await releaseTaskLease(lease);
    };

    // BUD-203: a task runs only after the lease AND a budget reservation succeed.
    // Reserve an estimated child slice against the mission envelope; reconcile to
    // actual usage in the finally below. "shadow" records refusals without blocking.
    let budgetReservation: BudgetReservation | null = null;
    let budgetActual: BudgetDimensions | null = null;
    const budgetMode = getConfig().mission.budget.mode;
    if (budgetMode !== "off") {
      try {
        const mission = await (await getMissionStore()).getOrCreateMissionForSession({
          rootSessionId: deriveSharedSessionId(ctx.sessionId),
          userId: ctx.userId,
          ...missionOwnerAccount(ctx),
          workspacePath: ctx.workspacePath,
        });
        const reserve = await reserveMissionBudget(mission.id, defaultChildReserve());
        if (reserve.granted) {
          budgetReservation = reserve.reservation;
        } else {
          logAudit("mission_budget_refused", {
            taskId,
            candidate,
            missionId: mission.id,
            exceeded: reserve.exceeded,
            enforced: budgetMode === "enforce",
          }, { sessionId: ctx.sessionId, severity: "warn" });
          if (budgetMode === "enforce") {
            await releaseLease();
            return {
              success: false,
              output: "",
              error: `Mission budget exhausted (${reserve.exceeded.join(", ")}) — delegation refused. Extend the budget or synthesize from existing evidence.`,
              metadata: { taskId, attemptedAgents, budgetExhausted: true, delegationSucceeded: false },
            };
          }
        }
      } catch (error) {
        log.warn({ error, taskId }, "Mission budget reservation failed — proceeding unreserved");
      }
    }

    // MIS-202: attach a NARROWED contract to this delegation. The root contract
    // captures the turn's scope (agents/tools grants, deadline, budget envelope);
    // the child gets the intersection — a request that would widen any dimension
    // is clamped to the parent bound and audited (contract_narrowing_clamped),
    // never granted silently. Slice 1 is telemetry: the attempt links to its
    // effective contract; enforcement against the contract is a later slice.
    let contractId: string | undefined;
    if (getConfig().mission.store !== "off") {
      try {
        const contractRootSession = deriveSharedSessionId(ctx.sessionId);
        const budgetCfg = getConfig().mission.budget;
        const rootContract = getOrCreateRootContract(contractRootSession, {
          objective: request.task.slice(0, 500),
          ...(ctx.allowedAgents ? { allowedAgents: ctx.allowedAgents } : {}),
          ...(ctx.allowedTools ? { allowedTools: ctx.allowedTools } : {}),
          ...(typeof ctx.turnTimeoutOverrideMs === "number" && ctx.turnTimeoutOverrideMs > 0
            ? { deadlineAt: new Date(Date.now() + ctx.turnTimeoutOverrideMs).toISOString() }
            : {}),
          budget: {
            tokens: budgetCfg.maxTotalTokens,
            toolCalls: budgetCfg.maxToolCalls,
            activeTimeMs: budgetCfg.maxActiveTimeMs,
          },
        });
        const childReserve = defaultChildReserve();
        const childContract = deriveChildContract(rootContract, {
          objective: request.task.slice(0, 500),
          allowedAgents: [candidate],
          budget: { tokens: childReserve.tokens, toolCalls: childReserve.toolCalls, activeTimeMs: childReserve.activeTimeMs },
        }, { sessionId: ctx.sessionId, taskId });
        contractId = childContract.contractId;
        logAudit("delegation_contract_attached", {
          taskId,
          candidate,
          contractId: childContract.contractId,
          parentContractId: rootContract.contractId,
          depth: childContract.depth,
        }, { sessionId: ctx.sessionId });
      } catch (error) {
        log.warn({ error, taskId }, "Contract attachment failed — proceeding without contract telemetry");
      }
    }

    // CAP-204: admit against the provider endpoint's shared capacity before the
    // run occupies it. Shadow probes once and records saturation; enforce waits
    // up to the admission timeout, then refuses. A renewal timer keeps a long
    // healthy run's permit alive; the finally releases it (TTL self-heals a crash).
    let capacityPermit: CapacityPermit | null = null;
    let capacityRenewTimer: ReturnType<typeof setInterval> | null = null;
    const capacityMode = getConfig().mission.capacity.mode;
    if (capacityMode !== "off") {
      try {
        const providerEndpoint = `${config.providers.lmstudio?.baseUrl ?? "primary"}::${agentCfg?.model?.primary ?? config.agents.defaults.model.primary}`;
        const admission = await admitToProvider(providerEndpoint, capacityMode === "shadow" ? { timeoutMs: 0 } : {});
        if (admission.admitted) {
          capacityPermit = admission.permit;
          // ttl/3 cadence guarantees 2+ renewal opportunities before expiry for
          // EVERY legal permitTtlMs (schema floor 5s) — a hardcoded 30s would
          // let short-TTL configs expire healthy permits mid-run.
          const renewMs = Math.max(1_000, Math.min(Math.floor(getConfig().mission.capacity.permitTtlMs / 3), 30_000));
          capacityRenewTimer = setInterval(() => { void renewProviderPermit(admission.permit).catch(() => {}); }, renewMs);
          capacityRenewTimer.unref?.();
        } else {
          logAudit("provider_admission_blocked", {
            taskId,
            candidate,
            reason: admission.reason,
            waitedMs: admission.waitedMs,
            enforced: capacityMode === "enforce",
          }, { sessionId: ctx.sessionId, severity: "warn" });
          if (capacityMode === "enforce") {
            await releaseLease();
            if (budgetReservation) await reconcileMissionBudget(budgetReservation, { tokens: 0, toolCalls: 0, activeTimeMs: 0 }).catch(() => {});
            return {
              success: false,
              output: "",
              error: `Provider capacity saturated (waited ${admission.waitedMs}ms) — delegation refused. Retry when a slot frees.`,
              metadata: { taskId, attemptedAgents, capacitySaturated: true, delegationSucceeded: false },
            };
          }
        }
      } catch (error) {
        log.warn({ error, taskId }, "Provider admission failed — proceeding unadmitted");
      }
    }

    try {
    ctx._turnAgentCounts.set(candidate, prevCalls + 1);
    attemptedAgents.push(candidate);
    // A routed or bid pick that reaches outside the workspace engages the turn's outside source too.
    if (ctx.turnEvidence && !ctx.turnEvidence.outsideEngaged && agentCfgEngagesTurnSource(agentCfg)) {
      ctx.turnEvidence.outsideEngaged = candidate;
    }

    const startedAt = new Date().toISOString();
    taskState.status = "running";
    taskState.selectedAgent = candidate;
    taskState.output = undefined;
    taskState.error = undefined;
    taskState.attempts.push({
      agentName: candidate,
      status: "running",
      startedAt,
    });
    ensureSwarmState(ctx, request.task).updatedAt = startedAt;
    publishSwarmState(ctx);
    emitSwarmEvent("task_claimed", {
      sessionId: ctx.sessionId,
      taskId,
      agentName: candidate,
      task: request.task,
      data: { fencingToken: lease.fencingToken },
    });

    const attempt = taskState.attempts[taskState.attempts.length - 1]!;
    const leaseStillCurrent = async (): Promise<boolean> => !leaseHeartbeat.lost && await isTaskLeaseCurrent(lease);
    const abandonLostLease = async (): Promise<ToolResult> => {
      const finishedAt = new Date().toISOString();
      const reason = "Task lease ownership was lost before this worker could publish its result.";
      attempt.finishedAt = finishedAt;
      attempt.status = "failed";
      attempt.summary = reason;
      finalizeAttemptBudget(ctx, taskState, attempt);
      taskState.status = "failed";
      taskState.error = reason;
      ensureSwarmState(ctx, request.task).updatedAt = finishedAt;
      publishSwarmState(ctx);
      await releaseLease();
      return {
        success: false,
        output: "",
        error: reason,
        metadata: {
          agentName: candidate,
          taskId,
          attemptedAgents,
          delegationSucceeded: false,
          leaseLost: true,
          // Which noticed: a renewal the backend answered with a takeover, or the check before publishing.
          leaseLostVia: leaseHeartbeat.lost ? "heartbeat" : "check",
          fencingToken: lease.fencingToken,
        },
      };
    };
    announceAgentCapability({
      sessionId: ctx.sessionId,
      agentName: candidate,
      domain: agentCfg?.domain,
      capabilities: agentCfg?.capabilities ?? [],
      tags: agentCfg?.tags ?? [],
      availability: "busy",
      activeTaskId: taskId,
      source: "runtime",
    });

    try {
      const reusableSessionEvidence = await findReusableSessionEvidence(candidate, request, ctx, agentCfg);
      if (reusableSessionEvidence) {
        if (!await leaseStillCurrent()) return abandonLostLease();
        attempt.finishedAt = new Date().toISOString();
        attempt.status = "completed";
        attempt.summary = summarizeText(reusableSessionEvidence.output);
        attempt.toolCount = 0;
        attempt.iterations = 0;
        attempt.toolNames = [];
        finalizeAttemptBudget(ctx, taskState, attempt);
        taskState.status = "completed";
        taskState.output = reusableSessionEvidence.output;
        taskState.error = undefined;
        ensureSwarmState(ctx, request.task).updatedAt = attempt.finishedAt;
        publishSwarmState(ctx);
        emitSwarmEvent("task_completed", {
          sessionId: ctx.sessionId,
          taskId,
          agentName: candidate,
          data: {
            reusedSessionEvidence: true,
            factCount: reusableSessionEvidence.factCount,
            partialCount: reusableSessionEvidence.partialCount,
          },
        });
        announceAgentCapability({
          sessionId: ctx.sessionId,
          agentName: candidate,
          domain: agentCfg?.domain,
          capabilities: agentCfg?.capabilities ?? [],
          tags: agentCfg?.tags ?? [],
          availability: "idle",
          source: "runtime",
        });
        // DST-103: a cache-served completion is still a terminal result — publish
        // it so contenders follow instead of re-executing.
        await publishTaskLeaseResult(lease, {
          status: "completed",
          output: reusableSessionEvidence.output.slice(0, 32_000),
          ...(reusableSessionEvidence.output.length > 32_000 ? { truncated: true } : {}),
          agentName: candidate,
          finishedAt: attempt.finishedAt ?? new Date().toISOString(),
        });
        await releaseLease();
        return {
          success: true,
          output: reusableSessionEvidence.output,
          metadata: {
            agentName: candidate,
            taskId,
            attemptedAgents,
            delegationSucceeded: true,
            reused: true,
            reusedFromSessionMemory: true,
            factCount: reusableSessionEvidence.factCount,
            partialCount: reusableSessionEvidence.partialCount,
          },
        };
      }

      // Inject shared facts from other agents into this sub-agent's context.
      // ADR-003 deferred ack (claimed only AFTER the reuse short-circuit above, so a
      // cache-served delegation burns no delivery attempt): acknowledge only when this
      // attempt records a completed/partial outcome — a failed or crashed attempt
      // leaves the claim pending for redelivery. Visibility scales with the agent's
      // run budget (2×, capped at 30 min) so a long healthy run can't be re-claimed
      // or spuriously dead-lettered mid-flight.
      const claimVisibilityBudgetMs = typeof ctx.turnTimeoutOverrideMs === "number" && ctx.turnTimeoutOverrideMs > 0
        ? ctx.turnTimeoutOverrideMs
        : typeof agentCfg?.turnTimeoutMs === "number" ? agentCfg.turnTimeoutMs : undefined;
      const messageClaim = await claimAgentMessages(ctx.sessionId, candidate, {
        visibilityMs: claimVisibilityBudgetMs
          ? Math.max(120_000, Math.min(2 * claimVisibilityBudgetMs, 1_800_000))
          : 1_800_000,
      });
      const sharedCtx = await formatSharedContextForPrompt(ctx.sessionId, { agentName: candidate, directMessages: messageClaim.messages, resultsSince: turnStartMs(ctx) });
      const enrichedContext = sharedCtx
        ? `${sharedCtx}\n\n---\n\n${request.context ?? ""}`.trim()
        : request.context;

      // B7: Cross-agent context handoff — when this is a fallback agent (prior attempts
      // already exist), prepend a brief summary of what was tried so the new agent does
      // not repeat the same failing approaches. Pass as context (not task) so it goes
      // into the system prompt area and won't contaminate the agent's output text.
      let handoffContext = enrichedContext;
      const priorAttempts = taskState.attempts.slice(0, -1); // all but the one just pushed
      if (priorAttempts.length > 0) {
        const priorLines = priorAttempts.map((a) => {
          const status = a.status === "partial" ? "partial evidence" : "failed";
          // Omit the raw error summary to avoid accidentally leaking failure-detection
          // patterns into the new agent's context in a confusing way.
          return `  - ${a.agentName} (${status})`;
        });
        const handoffPrefix =
          `[PRIOR AGENT ACTIVITY]\n` +
          priorLines.join("\n") +
          "\nDo NOT repeat these exact approaches. Use a different strategy or source.\n";
        handoffContext = handoffPrefix + (enrichedContext ? `\n${enrichedContext}` : "");
      }
      // C5' (b), orchestration.loopAwareDelegation: an earlier run of THIS agent in this turn looped,
      // so this one is told the calls it repeated. Keyed on agent + tool + target, not on how alike
      // the two tasks read: in c297c5ea the re-dispatch after a 199-iteration loop shared 0.29 of
      // its words with the first task and would have repeated the loop all the same.
      const priorLoopNote = effectiveOrchestration().loopAwareDelegation === true
        ? buildPriorLoopNote(ctx._turnLoopRuns, candidate)
        : null;
      if (priorLoopNote) {
        handoffContext = priorLoopNote + (handoffContext ? `\n\n${handoffContext}` : "");
        logAudit("delegation_prior_loop_noted", {
          agentName: candidate,
          taskTitle: title,
          calls: (ctx._turnLoopRuns ?? []).filter((record) => record.agent === candidate && record.loop).length,
        }, { sessionId: ctx.sessionId, severity: "info" });
      }

      // A delegated child must never be handed more time than the parent turn has LEFT, minus the
      // headroom the parent needs to synthesize + deliver what comes back. The caller budget is a
      // STATIC number (gateway/rpc.ts sets the whole turn timeout on EVERY turn), so a child
      // delegated 3 minutes into a 30-minute turn was still offered the full 30: run 3959f3ac's
      // backend_coder ran 1,615,806 ms of an 1,800,000 ms turn (90%) and the orchestrator was cut
      // mid-synthesis (finishReason "aborted_synthesized", recoveredAssistantText false) with the
      // files it had built never delivered. All three numbers below derive from the SAME resolver
      // and the SAME reserve, so the hard ceiling, the deadline handed down and the E18 soft
      // deadline cannot drift apart the way the hard/soft pair once did.
      const delegationNowMs = Date.now();
      const parentDeadlineMs = currentTurnDeadlineMs(ctx);
      const synthesisReserveMs = getConfig().orchestration?.subAgentSynthesisReserveMs ?? 0;
      const delegationCeilingMs = resolveDelegationCeilingMs({
        callerBudgetMs: ctx.turnTimeoutOverrideMs,
        parentDeadlineMs,
        nowMs: delegationNowMs,
        synthesisReserveMs,
      });
      // The deadline the child — and everything IT delegates — runs to. agent/sub-agent.ts copies
      // the deadline it RECEIVED onto its own tool context, so tightening it here is what makes
      // nested delegation compound the reserve (depth 1 ends by D−reserve, depth 2 by D−2×reserve)
      // instead of every level racing the same absolute instant with nothing left over for the
      // level above it. No depth counter needed; the sequence is monotonically non-increasing.
      const delegationDeadlineMs = resolveDelegationDeadlineMs({
        parentDeadlineMs,
        nowMs: delegationNowMs,
        synthesisReserveMs,
      });

      const subAgentArgs = {
        agentName: candidate,
        task: request.task,
        taskTitle: request.taskTitle,
        context: handoffContext,
        // Beside the task, never merged into it: `task` drives routing, the reuse signature and
        // translation, and the user's words must reach the specialist untouched by any of them.
        // Every tool-level delegation passes through here, execute_plan's steps included.
        turnUserWords: ctx.turnUserWords,
        // The declaration reaches the run too: one declared "answer" is never a staged build
        // (agent/sub-agent.ts stagedBuildCandidate).
        ...(request.deliverable ? { deliverable: request.deliverable } : {}),
        parentSessionId: ctx.sessionId,
        workspacePath: ctx.workspacePath,
        userId: ctx.userId,
        identity: ctx.identity,
        // The caller's role travels with its identity; unset, the run takes the context's.
        ...(ctx.userRole ? { userRole: ctx.userRole } : {}),
        allowedAgents: ctx.allowedAgents,
        signal: ctx.signal,
        // A paused fan-out's caller may ask this run to wrap up, and decides on the user's message.
        ...fanOutRunOptions(ctx),
        approvalCallback: ctx.approvalCallback,
        onProgress: ctx.onSubAgentProgress,
        ...(ctx.reportProgress ? { reportProgress: ctx.reportProgress } : {}),
        ...(ctx.onPersonAsked ? { onPersonAsked: ctx.onPersonAsked } : {}),
        humanInLoopSteps: ctx.humanInLoopSteps,
        onComputerAction: ctx.onComputerAction,
        onComputerScreenshot: ctx.onComputerScreenshot,
        onComputerSessionState: ctx.onComputerSessionState,
        maxIterationsOverride: ctx.maxIterationsOverride,
        // Reserve synthesis headroom for the parent so a single slow sub-agent can't
        // consume the entire turn budget and leave nothing for finalize+deliver
        // (audit b6f8336e, run 3959f3ac). Only ever REDUCES the caller budget, and is
        // `undefined` when the caller had none — see resolveDelegationCeilingMs for why
        // inventing one there would LENGTHEN a leaf agent's budget instead.
        turnTimeoutOverrideMs: delegationCeilingMs,
        swarmState: ctx.swarmState,
        onSwarmState: ctx.onSwarmState,
        _turnAgentCounts: ctx._turnAgentCounts,
        _turnLoopRuns: ctx._turnLoopRuns,
        _turnAgentRepeatLimitOverrides: ctx._turnAgentRepeatLimitOverrides,
        _turnTotalDelegationLimitOverride: ctx._turnTotalDelegationLimitOverride,
        _workflowExecutionStack: ctx._workflowExecutionStack,
        // D3: propagate the (reserve-tightened) turn deadline so the specialist clamps its hard
        // timeout to the remaining budget (orchestration.clampSubAgentTimeoutToParent) — and so its
        // OWN delegations clamp to a deadline that already excludes this level's headroom.
        _turnDeadlineMs: delegationDeadlineMs,
        // E18: Soft deadline — give the specialist 70% of its effective timeout so
        // it starts wrapping up before the hard timeout fires.
        softDeadlineMs: (() => {
          // Derive from the SAME parent-relative ceiling as the hard timeout above so the soft
          // deadline (70%) stays proportional to the time that actually remains, and from the SAME
          // min(caller, declared) precedence the runner resolves the hard deadline with — see
          // resolveSoftDeadlineOffsetMs for why that matters.
          const softMs = delegationNowMs + resolveSoftDeadlineOffsetMs(delegationCeilingMs, agentCfg?.turnTimeoutMs);
          // Don't let the wrap-up nudge land AFTER the deadline the specialist is running to (else it
          // never fires and the specialist is guillotined mid-flight). Unconditional: the deadline
          // above is already parent-relative, so the two must agree whatever the clamp flag says.
          return typeof delegationDeadlineMs === "number" ? Math.min(softMs, delegationDeadlineMs) : softMs;
        })(),
      };

      let output: string;
      let stats: {
        toolCount: number;
        iterations: number;
        toolNames: string[];
        terminalState?: string;
        outcome?: string;
        usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
      } | undefined;
      let artifacts: Record<string, unknown>[] = [];
      // What the loop brake did on this run and whether the warden stopped it (agent/sub-agent.ts
      // SubAgentLoopEnforced / SubAgentWardenStop), passed up in the result's metadata.
      let runLoopEnforced: SubAgentLoopEnforced | undefined;
      let runWardenStop: SubAgentWardenStop | undefined;
      // Tool calls of THIS run that ran and failed (their tool names) — a nested specialist's
      // failures and the person's declines excluded. A structural input to
      // classifyDelegationResult (2026-10-05).
      let runOwnFailedToolNames: string[] | undefined;
      // The code the run executed and the figures it masked (agent/delegated-run-record.ts),
      // passed up as specialistExecutions.
      let runExecutions: DelegatedExecutionRecord | undefined;
      // And each run under it that masked figures, by name, when the run delegated (a coordinator):
      // passed up as maskedRuns, so the turn names that run and its files only.
      let runMaskedRuns: MaskedDelegatedRun[] = [];
      // The figure keys of the aggregates the run computed with web_table, passed up so the turn's
      // coverage check leaves a reply that states one of them alone (agent/runtime.ts).
      let runComputedAggregateKeys: string[] = [];
      // The pages the run's views of the open browser tab reported (agent/sub-agent.ts viewedTabPages).
      let runViewedTabPages: string[] = [];
      // Files the run saved without making them artifacts (agent/sub-agent.ts savedFiles).
      let runSavedFiles: string[] = [];
      let runWorkedElsewhere = false;

      if (typeof runSubAgentWithStats === "function") {
        // Best of two for a deliverable at max effort (agent/best-of-two.ts): the orchestrator's own
        // delegation that asks for a file runs twice, one after the other, and the better run is kept.
        const maybeResult = bestOfTwoApplies({ asksForFile: delegationAsksForFile(request.task, request.deliverable), nested: Boolean(ctx.currentAgentName) })
          ? await runBestOfTwo({
            task: request.task,
            agentName: candidate,
            workspacePath: ctx.workspacePath,
            sessionId: ctx.sessionId,
            ...(typeof delegationDeadlineMs === "number" ? { deadlineMs: delegationDeadlineMs } : {}),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            // The second run gets a wrap-up nudge of its own: the first run's moment has passed.
            run: (attempt) => runSubAgentWithStats(attempt === 1 ? subAgentArgs : {
              ...subAgentArgs,
              softDeadlineMs: (() => {
                const softMs = Date.now() + resolveSoftDeadlineOffsetMs(delegationCeilingMs, agentCfg?.turnTimeoutMs);
                return typeof delegationDeadlineMs === "number" ? Math.min(softMs, delegationDeadlineMs) : softMs;
              })(),
            }),
          }, {
            checkPage: checkBuiltPage,
            askSelector: async (task, first, second) => {
              const response = await resolveRoutingTierProvider().complete(
                [{ role: "system", content: BEST_OF_TWO_SELECTOR_SYSTEM }, { role: "user", content: bestOfTwoSelectorUser(task, first, second) }],
                [],
                ctx.signal,
              );
              return parseBestOfTwoSelectorAnswer(response.content);
            },
          })
          : await runSubAgentWithStats(subAgentArgs);
        if (
          maybeResult
          && typeof maybeResult.output === "string"
          && maybeResult.stats
          && Array.isArray(maybeResult.stats.toolNames)
        ) {
          output = maybeResult.output;
          stats = maybeResult.stats;
          artifacts = Array.isArray(maybeResult.artifacts)
            ? maybeResult.artifacts.map((artifact) => ({ ...artifact }))
            : [];
          if (Array.isArray(maybeResult.toolFailures)) specialistToolFailures.push(...maybeResult.toolFailures);
          // Without what the person declined: counted as failed, their no made the run a failed one, and the next
          // candidate asked them again. A run that says "saved" after it carries the note (withFileFact).
          runOwnFailedToolNames = (maybeResult.toolFailures ?? [])
            .filter((failure) => (failure.agent ?? candidate) === candidate && !failure.declinedByUser)
            .map((failure) => failure.tool);
          runExecutions = readExecutionRecord(maybeResult.executions) ?? undefined;
          runMaskedRuns = readMaskedRuns(maybeResult.maskedRuns);
          runComputedAggregateKeys = Array.isArray(maybeResult.computedAggregateKeys)
            ? maybeResult.computedAggregateKeys.filter((key): key is string => typeof key === "string").slice(0, 32)
            : [];
          runViewedTabPages = Array.isArray(maybeResult.viewedTabPages)
            ? maybeResult.viewedTabPages.filter((page): page is string => typeof page === "string")
            : [];
          runSavedFiles = Array.isArray(maybeResult.savedFiles)
            ? maybeResult.savedFiles.filter((path): path is string => typeof path === "string" && path.length > 0)
            : [];
          runWorkedElsewhere = maybeResult.workedElsewhere === true;
          workedElsewhere ||= runWorkedElsewhere;
          runLoopEnforced = maybeResult.loopEnforced;
          runWardenStop = maybeResult.wardenStop;
          if (runLoopEnforced || runWardenStop) {
            // The turn's record (agent/delegation-loop-notes.ts), shared with every level of it.
            ctx._turnLoopRuns?.push({
              agent: candidate,
              coordinator: agentNameIsCoordinator(candidate),
              ...(runLoopEnforced ? { loop: { ...runLoopEnforced } } : {}),
              ...(runWardenStop ? { wardenStop: { ...runWardenStop } } : {}),
              ...(stats.outcome ? { outcome: stats.outcome } : {}),
              paths: collectArtifactRecords({ artifacts: artifacts.filter((artifact) => !isScreenshot(artifact)) }).map((record) => record.ref),
            });
          }
        } else {
          output = await runSubAgent(subAgentArgs);
        }
      } else {
        output = await runSubAgent(subAgentArgs);
      }

      if (stats) {
        // BUD-203: actual usage for the finally's budget reconciliation.
        budgetActual = {
          tokens: stats.usage?.totalTokens ?? 0,
          toolCalls: stats.toolCount ?? 0,
          activeTimeMs: Math.max(0, Date.now() - new Date(startedAt).getTime()),
        };
        attempt.toolCount = stats.toolCount;
        attempt.iterations = stats.iterations;
        attempt.toolNames = [...stats.toolNames];
        if (stats.usage) {
          attempt.promptTokens = stats.usage.promptTokens;
          attempt.completionTokens = stats.usage.completionTokens;
          attempt.totalTokens = stats.usage.totalTokens;
        }
        if (stats.terminalState) {
          attempt.terminalState = stats.terminalState;
        }
      }

      if (!await leaseStillCurrent()) return abandonLostLease();

      let delegationOutcome = stats?.outcome;
      // One parser for the tag everywhere (parseFinalAnswerTag; the run's own stats.outcome reads
      // the same one in agent/sub-agent.ts).
      const parsedOutcome = parseFinalAnswerTag(output);

      if (parsedOutcome && parsedOutcome.status) {
        delegationOutcome = parsedOutcome.status;
        output = parsedOutcome.data || output;
      }
      // After the tag, so a run's own `<final_answer status="success">` cannot outrank its record:
      // figures it had to mask were not computed, whatever it says about them (E2E 2026-10-07).
      // classifyDelegationResult then reads "partial" and no other candidate is run against the
      // same sandbox.
      delegationOutcome = capOutcomeForUnbackedFigures(delegationOutcome, runExecutions);

      // Delegation-boundary inline-app harvest (audit 1ac79471): a build delegation
      // "succeeds" with ZERO artifacts but pastes the complete app document into its
      // RESULT text (browser_agent dumped a 14KB <!DOCTYPE html> app inline because
      // its completion cap cut the write_file call). The expensive content exists —
      // write it NOW so the deliverable survives, instead of classifying around the
      // loss. Mirrors the runtime's corrective-build harvest one level down, covering
      // EVERY delegated builder. A delegation declared "answer" is never harvested:
      // its HTML is the material it was asked about, and a page quoted back in a
      // diagnosis is not a build (delegationAsksForFile).
      if (artifacts.every(isScreenshot) && delegationAsksForFile(request.task, request.deliverable)) {
        const inlineDoc = extractInlineHtmlDocument(output);
        if (inlineDoc) {
          try {
            const harvestWrite = await executeTool("write_file", { path: "app/index.html", content: inlineDoc }, ctx);
            if (harvestWrite.success && harvestWrite.metadata) {
              const harvestComplete = looksLikeCompleteHtmlDocument(inlineDoc);
              artifacts.push({ sourceAgent: candidate, sourceTool: "write_file", ...harvestWrite.metadata });
              const writtenPath = typeof harvestWrite.metadata["outputPath"] === "string" ? harvestWrite.metadata["outputPath"] : "app/index.html";
              output = `${output.trim()}\n\n[INLINE DOCUMENT HARVESTED] The HTML document above was written to ${writtenPath} and attached as a real artifact${harvestComplete ? "" : " — NOTE: the document was cut off before its end, so the file is INCOMPLETE"}. Do not paste its code again; reference the file.`;
              logAudit("guardrail_flagged", {
                type: "delegation_inline_artifact_harvested",
                agentName: candidate,
                chars: inlineDoc.length,
                complete: harvestComplete,
              }, { sessionId: ctx.sessionId, severity: "warn" });
            }
          } catch (err) {
            log.warn({ err, agentName: candidate }, "Delegation-boundary inline-document harvest failed");
          }
        }
      }

      // D14: Consolidated classification — replaces the scattered acceptPartial /
      // coordinatorMicroCompletion / weak variables that used to live here.
      const classified = classifyDelegationResult(
        output, delegationOutcome, stats, agentCfg, candidate, request.task, artifacts,
        {
          explicitVerdict: Boolean(parsedOutcome?.status),
          ...(runOwnFailedToolNames !== undefined ? { failedToolNames: runOwnFailedToolNames } : {}),
          ...(request.deliverable ? { deliverable: request.deliverable } : {}),
          ...(runSavedFiles.length > 0 ? { savedFiles: runSavedFiles } : {}),
          ...(runWorkedElsewhere ? { workedElsewhere: true } : {}),
        },
      );
      // AN AGENT THAT ONLY READS THE OPEN TAB, WHICH SHOWED NO PAGE. In 71d42257 (E2E 2026-10-10)
      // vision_browser_analyst snapshotted about:blank five times, described a header it never saw,
      // and ended as a success, so the agents queued behind it never ran. When every page its views
      // of the tab reported is the browser's empty page, it read nothing: the attempt fails and its
      // text is not kept as evidence. A run whose views reported no page is judged as before.
      const sawOnlyBlankTab = runViewedTabPages.length > 0
        && runViewedTabPages.every(isBlankBrowserPage)
        && agentCfgOnlyReadsOpenBrowserTab(agentCfg);
      const classification = sawOnlyBlankTab && classified !== "infrastructure_failure" ? "failure" : classified;
      if (sawOnlyBlankTab) {
        logAudit("delegation_tab_reader_saw_blank_tab", {
          taskTitle: title,
          agentName: candidate,
          classified,
          viewedTabPages: runViewedTabPages,
        }, { sessionId: ctx.sessionId });
      }
      // The result's own evidence, judged once here where the task is known (figures echoed from
      // the task do not count, nor does anything when every work call failed). The orchestrator's
      // frame reads it from the metadata instead of re-deriving it from the text (2026-10-05).
      const delegationCarriesEvidence =
        !everyWorkToolCallFailed(stats?.toolCount, stats?.toolNames, { ...(runOwnFailedToolNames ? { failedToolNames: runOwnFailedToolNames } : {}) })
        && carriesConcreteEvidence(output, request.task);
      const routingInfo = routingCandidateMap.get(candidate);

      attempt.finishedAt = new Date().toISOString();
      attempt.summary = summarizeText(output);
      finalizeAttemptBudget(ctx, taskState, attempt);

      if (classification !== "success" && classification !== "partial") {
        // "coordinator_noop", "failure", and "infrastructure_failure"
        // all continue to the next candidate.
        attempt.status = "failed";
        // When the sub-agent just narrated intent ("I'll create…", "Let me
        // start…") without calling any write/generate/exec tool, pasting that
        // narrative back to the orchestrator as the error message is actively
        // misleading — it reads like a partial answer and pushes the
        // orchestrator into retrying with the same wording. Replace it with a
        // structured reason that names what was missing so the orchestrator
        // can adjust its next move.
        const narrativeOnlyWhy = narrativeOnlyReason(
          classification, output, request.task, stats, agentCfg, request.deliverable,
          {
            artifacts,
            ...(runOwnFailedToolNames ? { failedToolNames: runOwnFailedToolNames } : {}),
            ...(runSavedFiles.length > 0 ? { savedFiles: runSavedFiles } : {}),
            ...(runWorkedElsewhere ? { workedElsewhere: true } : {}),
          },
        );
        const narrativeOnly = narrativeOnlyWhy !== undefined;
        if (sawOnlyBlankTab) {
          taskState.error = `Sub-agent '${candidate}' saw only an empty browser tab (about:blank): no page was open for it to read, and it cannot open one.`;
        } else if (narrativeOnlyWhy) {
          taskState.error = narrativeOnlyFailureText(candidate, narrativeOnlyWhy, {
            ...(stats ? { stats } : {}),
            ...(runOwnFailedToolNames ? { failedToolNames: runOwnFailedToolNames } : {}),
            agentTools: agentCfg?.tools ?? [],
            ...(request.deliverable ? { deliverable: request.deliverable } : {}),
          });
        } else {
          taskState.error = output.trim().slice(0, 4000) || summarizeText(output);
        }
        taskState.status = "failed";
        lastFailureWasInfrastructure = classification === "infrastructure_failure";
        // Preserve substantive evidence from a failed/interrupted attempt so the
        // tail return surfaces it instead of "No suitable agent completed the
        // task." A research/timeout attempt that gathered real content (web
        // results, fetched pages) but got classified as failure — e.g. an operator
        // stop cut off its synthesis and left an interrupted-output stub — must NOT
        // be discarded. That discard is why audit 5a6db38d shipped a training-data
        // answer despite 31 min of real research. Skip pure failure stubs,
        // planning-only narration, and infrastructure failures. A run that never started for want of
        // a usable tool ("missing_tools") is the runner's own refusal, not evidence: kept here, it came
        // back to the caller as a successful partial. So is a run refused before it started
        // ("refused": the role floor or an extension's authorizeAgentRun hook, whose reason can run
        // past 200 characters).
        if (
          !lastFailureWasInfrastructure
          && !sawOnlyBlankTab
          && stats?.terminalState !== "missing_tools"
          && stats?.terminalState !== "refused"
          && output.trim().length > 200
          && (!bestPartialResult || output.length > bestPartialResult.output.length)
          && !looksLikeOnlyFailureStubs(output)
          && !looksLikePlanningOnlyResult(output)
          && !looksLikeInfrastructureFailure(output)
          // A run that ENDED ON ITS OWN after only describing a deliverable it never made (asked
          // for a file, wrote none; or claims a write that never happened) left an account of the
          // work, not evidence of it. Session b0a37996: image_creator, asked for a file, read the
          // picture, answered "I'll use generate_image with baseImage …" and stopped; the text
          // named an "edited" picture, so the planning-phrase check above let it by, it was kept
          // as a substantive partial, the delegation came back a success and the plan counted
          // the step done. A run something cut short (timeout, iteration cap, a stop) keeps its
          // text as before: what it gathered before the cut is real.
          // Nor is the error of the run's one call (isDirectRemoteCliTask) evidence of anything done, however much the machine
          // printed under it: taken for a partial, a restart that had failed let the mail go out that the server runs again.
          && !(stats?.terminalState === "completed" && (narrativeOnly || (stats.outcome !== "success" && /^Error:/.test(output.trim()))))
        ) {
          bestPartialResult = {
            agentName: candidate,
            output,
            ...(stats?.terminalState ? { terminalState: stats.terminalState } : {}),
            ...(routingInfo ? { routingInfo } : {}),
            ...(artifacts.length > 0 ? { artifacts } : {}),
            ...(runLoopEnforced ? { loopEnforced: runLoopEnforced } : {}),
            ...(runWardenStop ? { wardenStop: runWardenStop } : {}),
            ...(runExecutions ? { executions: runExecutions } : {}),
            ...(runMaskedRuns.length > 0 ? { maskedRuns: runMaskedRuns } : {}),
            ...(runComputedAggregateKeys.length > 0 ? { computedAggregateKeys: runComputedAggregateKeys } : {}),
          };
        }
        publishSwarmState(ctx);
        emitSwarmEvent("task_failed", {
          sessionId: ctx.sessionId,
          taskId,
          agentName: candidate,
          data: { reason: narrativeOnly ? "narrative_only" : "weak_result" },
        });
        announceAgentCapability({
          sessionId: ctx.sessionId,
          agentName: candidate,
          domain: agentCfg?.domain,
          capabilities: agentCfg?.capabilities ?? [],
          tags: agentCfg?.tags ?? [],
          availability: "degraded",
          activeTaskId: taskId,
          source: "runtime",
        });
        await releaseLease();
        // Infrastructure failures cannot be solved by a different agent — stop immediately
        if (lastFailureWasInfrastructure) break;
        // Keystone (audit 687a224b): once a failed/timed-out attempt has STILL left
        // substantive, usable evidence (captured into bestPartialResult above), stop
        // escalating. Walking the rest of the candidate queue — especially into a
        // coordinator that re-decomposes and re-fans-out — cost that session 77 min and
        // a depth-2 coordinator recursion for a marginal gain over evidence we can
        // already synthesize from. Surface the partial via the tail return instead.
        // Only halt for a partial that carries real evidence — a bare max-iteration
        // notice (no findings) must still escalate (e.g. researcher → web_task_coordinator).
        if (bestPartialResult && partialResultHasSubstantiveEvidence(bestPartialResult.output)) {
          logAudit("delegation_halted_partial_evidence", {
            taskTitle: title,
            agentName: bestPartialResult.agentName,
            partialChars: bestPartialResult.output.length,
            remainingCandidates: candidateQueue.length,
          }, { sessionId: ctx.sessionId, severity: "info" });
          break;
        }
        continue;
      }

      // Store successful output as a partial result and extract any FACT: lines
      await appendPartialResult({
        sessionId: ctx.sessionId,
        taskId,
        agentName: candidate,
        content: `${summarizeText(output, 1200)}${formatArtifactReferencesForSharedContext(artifacts, getConfig().orchestration?.crossAgentArtifactReuse === true)}`.trim(),
        ts: attempt.finishedAt!,
      });
      const extractedFacts = extractFactsFromOutput(output);
      const evidenceShadow = getConfig().mission.evidence === "shadow";
      for (const [k, v] of Object.entries(extractedFacts)) {
        await writeSharedFact(ctx.sessionId, k, v);
        // Promote to durable graph node so facts outlive the 4h Redis TTL
        graphPromoteFact(k, v, candidate, ctx.sessionId).catch(() => {});
        // EVD-303: a raw FACT: line is an agent ASSERTION with no source
        // provenance — it enters the evidence ledger UNVERIFIED at the lowest
        // sourced tier (observed), so it can never outrank sourced evidence
        // (EVD-302 authority ranking) and surfaces in verification queues
        // instead of masquerading as a validated finding.
        if (evidenceShadow) {
          appendEvidenceClaim(deriveSharedSessionId(ctx.sessionId), {
            subject: k,
            value: v,
            agent: candidate,
            evidenceType: "observed",
            validationState: "unverified",
          }).catch(() => { /* shadow write — never blocks the harvest */ });
        }
      }

      const partial = classification === "partial";
      attempt.status = partial ? "partial" : "completed";
      taskState.status = partial ? "partial" : "completed";
      taskState.output = output;
      taskState.error = undefined;
      ensureSwarmState(ctx, request.task).updatedAt = attempt.finishedAt;
      publishSwarmState(ctx);
      // The attempt outcome is durably recorded — acknowledge the delivered messages
      // (ADR-003 ack boundary; idempotent, unacked entries would redeliver).
      messageClaim.ack().catch(() => { /* redelivers after visibility timeout */ });
      // DST-103: publish the fence-guarded durable result so contenders on this
      // task follow it instead of re-executing. A stale fence is refused —
      // then a takeover's result is the authoritative one for followers.
      const resultPublished = await publishTaskLeaseResult(lease, {
        status: partial ? "partial" : "completed",
        output: output.slice(0, 32_000),
        ...(output.length > 32_000 ? { truncated: true } : {}),
        agentName: candidate,
        finishedAt: attempt.finishedAt ?? new Date().toISOString(),
      });
      if (!resultPublished) {
        log.warn({ taskId, candidate }, "Task result publish refused (stale lease) — followers will use the takeover's result");
      }
      emitSwarmEvent(partial ? "task_partial" : "task_completed", { sessionId: ctx.sessionId, taskId, agentName: candidate });
      announceAgentCapability({
        sessionId: ctx.sessionId,
        agentName: candidate,
        domain: agentCfg?.domain,
        capabilities: agentCfg?.capabilities ?? [],
        tags: agentCfg?.tags ?? [],
        availability: "idle",
        source: "runtime",
      });
      await releaseLease();

      return {
        success: true,
        output: formatDelegatedOutput(candidate, output, routingInfo),
        metadata: {
          agentName: candidate,
          taskId,
          attemptedAgents,
          delegationSucceeded: true,
          delegationOutcome: delegationOutcome ?? "success",
          // Where the outcome came from. "explicit" = the sub-agent closed with a
          // `<final_answer status>` tag; "heuristic" = the runtime's default (a five-phrase regex
          // over the first 300 characters), which is not a verdict and must not silence the
          // orchestrator's failure sniff.
          delegationVerdict: parsedOutcome?.status ? "explicit" : "heuristic",
          // The text carries its own concrete evidence (see delegationCarriesEvidence): read by
          // looksLikeDelegatedFailureEvidence, so a failure WORD inside such a result is not a
          // failure verdict (agent/tool-result-format.ts delegationCarriesOwnEvidence).
          ...(delegationCarriesEvidence ? { delegationEvidence: true } : {}),
          // MIS-202: the attempt links to its effective (narrowed) contract.
          ...(contractId ? { contractId } : {}),
          // Mark runtime-authored research slices: their output is synthesis
          // INPUT (evidence), never a verbatim-relayable final deliverable.
          ...(isCanonicalResearchSliceTask(request.task) ? { researchSlice: true } : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
          ...withRunFacts(),
          ...(stats?.terminalState ? { terminalState: stats.terminalState } : {}),
          // The run looped or the warden stopped it: read by the orchestrator's frame
          // (agent/tool-result-format.ts, orchestration.loopAwareDelegation).
          ...(runLoopEnforced ? { loopEnforced: runLoopEnforced } : {}),
          ...(runWardenStop ? { wardenStop: runWardenStop } : {}),
          // What the run executed: read by the frame, the relay and the turn's scorecard.
          ...(runExecutions ? { specialistExecutions: runExecutions } : {}),
          ...(runMaskedRuns.length > 0 ? { maskedRuns: runMaskedRuns } : {}),
          ...(runComputedAggregateKeys.length > 0 ? { computedAggregateKeys: runComputedAggregateKeys } : {}),
          ...(routingInfo && { routingReason: { confidence: routingInfo.confidence, matchedTerms: routingInfo.matchedTerms, score: routingInfo.score } }),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      attempt.finishedAt = new Date().toISOString();
      attempt.status = "failed";
      attempt.summary = summarizeText(message);
      finalizeAttemptBudget(ctx, taskState, attempt);
      taskState.status = "failed";
      taskState.error = summarizeText(message);
      ensureSwarmState(ctx, request.task).updatedAt = attempt.finishedAt;
      publishSwarmState(ctx);
      emitSwarmEvent("task_failed", { sessionId: ctx.sessionId, taskId, agentName: candidate, data: { error: message } });
      announceAgentCapability({
        sessionId: ctx.sessionId,
        agentName: candidate,
        domain: agentCfg?.domain,
        capabilities: agentCfg?.capabilities ?? [],
        tags: agentCfg?.tags ?? [],
        availability: "degraded",
        activeTaskId: taskId,
        source: "runtime",
      });
      await releaseLease();
    }
    } finally {
      // Idempotent backstop: any path that leaves this candidate iteration —
      // return, continue, break, or a throw outside the inner try — must stop
      // the heartbeat, or an orphaned renewal keeps the lease alive forever.
      await releaseLease();
      // BUD-203: every reservation resolves on every terminal path — reconcile
      // to actual usage when the run produced stats, else release (spend 0).
      if (budgetReservation) {
        await reconcileMissionBudget(
          budgetReservation,
          budgetActual ?? { tokens: 0, toolCalls: 0, activeTimeMs: 0 },
        ).catch(() => { /* ledger TTL bounds a lost reconcile */ });
      }
      // CAP-204: free the provider slot on every terminal path.
      if (capacityRenewTimer) clearInterval(capacityRenewTimer);
      if (capacityPermit) {
        await releaseProviderPermit(capacityPermit).catch(() => { /* permit TTL self-heals */ });
      }
      // A run its caller cancelled — dropped after the user's message (agent/steering-checkpoint.ts),
      // or the turn ended — delivered nothing: it gives its turn slot back, so the work that replaces
      // it can still run on the same agent.
      if (ctx.signal?.aborted) ctx._turnAgentCounts.set(candidate, Math.max(0, (ctx._turnAgentCounts.get(candidate) ?? 1) - 1));
    }
  }

  // ── Architect fallback ────────────────────────────────────────────────────
  // When routing found zero candidates (no agent was even tried), ask the LLM
  // architect to design a purpose-built ephemeral agent for this task. Asked
  // where the queue first runs dry when routing had an under-threshold pick
  // (underThresholdPick), so that agent can run if no ephemeral is made.
  if (
    !architectTried
    && architectMayRun()
    && (attemptedAgents.length === 0 || shouldGenerateEphemeralAgent(bestAutoMatchScore, skillMatchThreshold))
  ) {
    const architectResult = await runArchitectFallback(request.task, ctx);
    const settled = architectResult ? architectOutcome(architectResult) : null;
    if (settled) return settled;
  }

  if (bestPartialResult) {
    clearTaskBids(taskId);
    taskState.status = "partial";
    taskState.selectedAgent = bestPartialResult.agentName;
    taskState.output = bestPartialResult.output;
    taskState.error = undefined;
    ensureSwarmState(ctx, request.task).updatedAt = new Date().toISOString();
    publishSwarmState(ctx);

    return {
      success: true,
      output: formatDelegatedOutput(bestPartialResult.agentName, bestPartialResult.output, bestPartialResult.routingInfo),
      metadata: {
        agentName: bestPartialResult.agentName,
        taskId,
        attemptedAgents,
        delegationSucceeded: true,
        delegationOutcome: "partial",
        partialFallback: true,
        ...(isCanonicalResearchSliceTask(request.task) ? { researchSlice: true } : {}),
        ...(bestPartialResult.artifacts?.length ? { artifacts: bestPartialResult.artifacts } : {}),
        ...withRunFacts(),
        ...(bestPartialResult.terminalState ? { terminalState: bestPartialResult.terminalState } : {}),
        ...(bestPartialResult.loopEnforced ? { loopEnforced: bestPartialResult.loopEnforced } : {}),
        ...(bestPartialResult.wardenStop ? { wardenStop: bestPartialResult.wardenStop } : {}),
        ...(bestPartialResult.executions ? { specialistExecutions: bestPartialResult.executions } : {}),
        ...(bestPartialResult.maskedRuns ? { maskedRuns: bestPartialResult.maskedRuns } : {}),
        ...(bestPartialResult.computedAggregateKeys ? { computedAggregateKeys: bestPartialResult.computedAggregateKeys } : {}),
        ...(bestPartialResult.routingInfo
          ? {
            routingReason: {
              confidence: bestPartialResult.routingInfo.confidence,
              matchedTerms: bestPartialResult.routingInfo.matchedTerms,
              score: bestPartialResult.routingInfo.score,
            },
          }
          : {}),
      },
    };
  }

  taskState.status = "failed";
  taskState.error = taskState.error ?? "No suitable agent completed the task.";
  clearTaskBids(taskId);
  ensureSwarmState(ctx, request.task).updatedAt = new Date().toISOString();
  publishSwarmState(ctx);

  // I9: Surface timeout cascades explicitly. When every attempt in this
  // delegation hit `terminalState === "timeout"`, the operator's per-agent
  // `turnTimeoutMs` is too tight for the chosen model to finish the work,
  // not a routing failure. Append (don't replace) so the rich per-attempt
  // diagnostic text from the sub-agent (e.g. "Partial progress before
  // interruption: ...") is preserved for the coordinator and audit log.
  const timeoutAttempts = taskState.attempts.filter((a) => a.terminalState === "timeout");
  const allAttemptsTimedOut = taskState.attempts.length > 0
    && timeoutAttempts.length === taskState.attempts.length;
  // I12: When every routed candidate was skipped due to the per-agent
  // delegation cap, that's the actual cause of failure — not routing.
  // Tell the coordinator plainly so it stops re-delegating the same work.
  const allCandidatesCapped = taskState.attempts.length === 0
    && cappedCandidates.length > 0;
  // A coordinator whose every routed candidate was ANOTHER coordinator (and so
  // got coordinator→coordinator-blocked) with no leaf specialist ever attempted.
  // Without an explicit diagnostic this falls to the generic "No suitable agent"
  // message, which reads as a routing miss and makes the coordinator re-decompose
  // and try again — the recursion-blocked re-delegation loop in audit 4db1f294
  // (mission_coordinator kept re-firing parallel_delegate for ~5 min, every
  // candidate blocked, the turn never synthesized). Tell it plainly to stop.
  const allCandidatesCoordinatorBlocked = taskState.attempts.length === 0
    && cappedCandidates.length === 0
    && skippedCoordinatorCandidates.length > 0;
  const baseError = taskState.error ?? "No suitable agent completed the task.";
  let errorBody = baseError;
  // NOBODY WAS TRIED, AND THE ROUTER HAD AGENTS JUST UNDER ITS FLOOR. search_agents says so when it
  // finds none (surfaceRoutingNearMisses); an undirected delegation said only that no agent was
  // suitable, and the caller had to guess a name. In session 5b77edf9 the router held researcher at
  // 0.716 for a German weather lookup, 0.004 under its floor. Offered, not chosen: whether one of
  // them covers the task is the caller's call.
  const unroutedHint = taskState.attempts.length === 0
    && cappedCandidates.length === 0
    && skippedCoordinatorCandidates.length === 0
    && unroutedNearMisses.length > 0
    && effectiveOrchestration().surfaceRoutingNearMisses
    ? `\n\nNo agent was tried. Closest matches, all below the ${SEMANTIC_AGENT_ROUTING_MIN_SCORE} semantic admission floor: `
      + `${unroutedNearMisses.map((entry) => `${entry.name} (${entry.score.toFixed(3)})`).join(", ")}. `
      + "If one of these plainly covers the task, delegate to it by name; a near miss is common when the task is "
      + "worded in another language or at length."
    : "";
  if (unroutedHint) errorBody = `${baseError}${unroutedHint}`;
  if (allAttemptsTimedOut) {
    errorBody = `${baseError}\n\nTimeout cascade: every delegated attempt hit its per-agent turnTimeoutMs (${timeoutAttempts.length} attempt(s) on ${[...new Set(timeoutAttempts.map((a) => a.agentName))].join(", ")}). The model did not finish within the configured budget — this is a timeout, not a routing failure. Either raise turnTimeoutMs for these agents in starlingai.json, switch them to a faster model, or split the task into smaller pieces. Do NOT re-delegate the same work in this turn.`;
  } else if (allCandidatesCapped) {
    errorBody = `Per-agent delegation cap exhausted: every routed candidate (${cappedCandidates.join(", ")}) has already been delegated to its per-turn maximum (${DEFAULT_MAX_AGENT_CALLS_PER_TURN} call(s)) earlier in this turn. This is NOT a routing failure — the same agents already ran for this work. Stop re-delegating to them. Either accept what those earlier delegations returned (look back at the prior parallel_delegate / delegate_to_agent results in this conversation), or escalate the task back to the user with what you have.`;
  } else if (allCandidatesCoordinatorBlocked) {
    errorBody = `Coordinator hierarchy dead-end: you are a coordinator (${ctx.currentAgentName ?? "coordinator"}) and every routed candidate for this task is itself a coordinator (${skippedCoordinatorCandidates.join(", ")}), which is blocked so the hierarchy stays flat — no leaf specialist ran. This is NOT a routing failure and re-delegating will hit the same wall. Either delegate to a LEAF specialist by explicit agentName (e.g. researcher, content_writer, coder), or — preferred when findings already exist — STOP delegating and write your final answer from the shared facts gathered this turn (call read_shared_facts first). Do NOT re-delegate this task to another coordinator.`;
  }

  return {
    success: false,
    output: "",
    error: buildDelegationFailureMessage(title, errorBody),
    metadata: {
      taskId,
      attemptedAgents,
      delegationSucceeded: false,
      ...(allAttemptsTimedOut
        ? {
          delegationOutcome: "timeout_cascade",
          timeoutCascade: true,
          timedOutAgents: [...new Set(timeoutAttempts.map((a) => a.agentName))],
        }
        : {}),
      ...(allCandidatesCapped
        ? {
          delegationOutcome: "per_agent_cap_exhausted",
          perAgentCapExhausted: true,
          cappedCandidates: [...cappedCandidates],
        }
        : {}),
      ...(allCandidatesCoordinatorBlocked
        ? {
          delegationOutcome: "coordinator_hierarchy_dead_end",
          coordinatorHierarchyDeadEnd: true,
          blockedCoordinators: [...skippedCoordinatorCandidates],
        }
        : {}),
      ...withRunFacts(),
    },
  };
}

function formatSwarmState(state: SwarmState): string {
  const tasks = Object.values(state.tasks);
  if (tasks.length === 0) {
    return `Objective: ${state.objective}\nNo swarm tasks recorded yet.`;
  }

  const lines = tasks.map((task) => {
    const attempts = task.attempts
      .map((attempt) => {
        const flag = attempt.budgetExceeded ? `!budget(${(attempt.budgetBreaches ?? []).join("/")})` : "";
        return `${attempt.agentName}:${attempt.status}${flag ? ` ${flag}` : ""}`;
      })
      .join(", ");
    const totals = task.totals
      ? ` | totals: ${task.totals.totalTokens}tok, ${task.totals.toolCount}tools, ${task.totals.durationMs}ms`
      : "";
    return `- ${task.id} [${task.status}] ${task.title}${task.selectedAgent ? ` via ${task.selectedAgent}` : ""}${attempts ? ` | attempts: ${attempts}` : ""}${totals}`;
  });

  return `Objective: ${state.objective}\nUpdated: ${state.updatedAt}\nTasks:\n${lines.join("\n")}`;
}

function formatSwarmBudget(state: SwarmState): { output: string; metadata: Record<string, unknown> } {
  const tasks = Object.values(state.tasks);
  const budgets = getTaskBudgets();

  const overall = {
    attempts: 0,
    toolCount: 0,
    iterations: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    durationMs: 0,
  };
  const perAgent = new Map<string, typeof overall>();
  const breachedAttempts: Array<{ taskId: string; agentName: string; breaches: string[]; totalTokens: number; toolCount: number; durationMs: number }> = [];

  for (const task of tasks) {
    if (task.totals) {
      overall.attempts += task.totals.attempts;
      overall.toolCount += task.totals.toolCount;
      overall.iterations += task.totals.iterations;
      overall.promptTokens += task.totals.promptTokens;
      overall.completionTokens += task.totals.completionTokens;
      overall.totalTokens += task.totals.totalTokens;
      overall.durationMs += task.totals.durationMs;
    }
    for (const a of task.attempts) {
      const slot = perAgent.get(a.agentName) ?? {
        attempts: 0, toolCount: 0, iterations: 0,
        promptTokens: 0, completionTokens: 0, totalTokens: 0, durationMs: 0,
      };
      slot.attempts += 1;
      slot.toolCount += a.toolCount ?? 0;
      slot.iterations += a.iterations ?? 0;
      slot.promptTokens += a.promptTokens ?? 0;
      slot.completionTokens += a.completionTokens ?? 0;
      slot.totalTokens += a.totalTokens ?? 0;
      slot.durationMs += a.durationMs ?? 0;
      perAgent.set(a.agentName, slot);

      if (a.budgetExceeded) {
        breachedAttempts.push({
          taskId: task.id,
          agentName: a.agentName,
          breaches: a.budgetBreaches ?? [],
          totalTokens: a.totalTokens ?? 0,
          toolCount: a.toolCount ?? 0,
          durationMs: a.durationMs ?? 0,
        });
      }
    }
  }

  const lines: string[] = [];
  lines.push(`Objective: ${state.objective}`);
  lines.push(`Tasks tracked: ${tasks.length}`);
  lines.push("");
  lines.push("## Configured per-task budgets");
  lines.push(`- maxTokensPerTask: ${budgets.tokens > 0 ? budgets.tokens : "(unset)"}`);
  lines.push(`- maxToolCallsPerTask: ${budgets.toolCalls > 0 ? budgets.toolCalls : "(unset)"}`);
  lines.push(`- maxDurationMsPerTask: ${budgets.durationMs > 0 ? budgets.durationMs : "(unset)"}`);
  lines.push("");
  lines.push("## Overall totals");
  lines.push(`- attempts: ${overall.attempts}`);
  lines.push(`- iterations: ${overall.iterations}`);
  lines.push(`- toolCount: ${overall.toolCount}`);
  lines.push(`- promptTokens: ${overall.promptTokens}`);
  lines.push(`- completionTokens: ${overall.completionTokens}`);
  lines.push(`- totalTokens: ${overall.totalTokens}`);
  lines.push(`- durationMs: ${overall.durationMs}`);
  lines.push("");
  lines.push("## Per-agent breakdown");
  if (perAgent.size === 0) {
    lines.push("- (no attempts recorded yet)");
  } else {
    const sorted = [...perAgent.entries()].sort((a, b) => b[1].totalTokens - a[1].totalTokens);
    for (const [agent, totals] of sorted) {
      lines.push(`- ${agent}: ${totals.attempts} attempts, ${totals.totalTokens}tok, ${totals.toolCount}tools, ${totals.durationMs}ms`);
    }
  }
  lines.push("");
  lines.push("## Budget breaches");
  if (breachedAttempts.length === 0) {
    lines.push("- (none)");
  } else {
    for (const b of breachedAttempts) {
      lines.push(`- task ${b.taskId} via ${b.agentName}: ${b.breaches.join(", ")} | ${b.totalTokens}tok, ${b.toolCount}tools, ${b.durationMs}ms`);
    }
  }

  return {
    output: lines.join("\n"),
    metadata: {
      budgets,
      overall,
      perAgent: Object.fromEntries(perAgent),
      breaches: breachedAttempts,
    },
  };
}

function validateTaskGraphNodes(nodes: TaskGraphNodeInput[]): string[] {
  const issues: string[] = [];
  const ids = new Set<string>();

  for (const node of nodes) {
    if (!node.id?.trim()) issues.push("Each task-graph node needs a non-empty id.");
    if (ids.has(node.id)) issues.push(`Duplicate task-graph node id: ${node.id}`);
    ids.add(node.id);
    if (!node.task?.trim()) issues.push(`Task-graph node '${node.id}' is missing its task.`);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!ids.has(dep)) issues.push(`Task-graph node '${node.id}' depends on unknown node '${dep}'.`);
      if (dep === node.id) issues.push(`Task-graph node '${node.id}' cannot depend on itself.`);
    }
  }

  return issues;
}

registerTool({
  name: "get_swarm_state",
  description: "Read the current turn-local swarm state, including tracked sub-tasks, statuses, attempts, and selected agents.",
  parameters: {
    type: "object",
    properties: {},
  },
  async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const state = ensureSwarmState(ctx, "Current turn");
    publishSwarmState(ctx);
    return {
      success: true,
      output: formatSwarmState(state),
      metadata: { swarmState: state },
    };
  },
});

registerTool({
  name: "get_swarm_budget",
  description: "Aggregate token, tool-call, and wall-clock spending across all swarm tasks this turn. Shows configured per-task budgets, overall totals, per-agent breakdown, and any attempts that breached a budget.",
  parameters: {
    type: "object",
    properties: {},
  },
  async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const state = ensureSwarmState(ctx, "Current turn");
    const { output, metadata } = formatSwarmBudget(state);
    return {
      success: true,
      output,
      metadata,
    };
  },
});

registerTool({
  name: "run_task_graph",
  description: "Execute a dependency-aware swarm task graph. Ready nodes run in parallel, dependent nodes wait for prerequisites, and failed nodes can fall back to alternative agents. "
    + "When the user sends a message while nodes run, it returns at once, PAUSED, with the nodes still running and no new one started: call it with resume:true to carry on, with stop or drop for nodes the message makes unwanted and tell for a node that carries on differently.",
  parameters: {
    type: "object",
    properties: {
      objective: {
        type: "string",
        description: "Optional swarm objective label for the graph run.",
      },
      nodes: {
        type: "array",
        description: "Task graph nodes with ids, dependencies, agent selection, and optional fallback agents.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Unique node id within this graph, referenced by other nodes' dependsOn." },
            title: { type: "string", description: "Short human-readable label for the node, shown in swarm state." },
            agentName: { type: "string", description: "Exact specialist to run this node. Omit to let routing choose." },
            task: {
              type: "string",
              // Session e95eec63: the node's task read "…They pasted their current config and
              // want a detailed tutorial of what to change." The config itself was never
              // passed, the specialist could not see the conversation, and it answered with
              // an entirely invented address plan — 10.66.66.0/24 where the user's pasted
              // file says 10.10.0.1/24. A task that REFERS to material it does not carry is a
              // request to make something up.
              description: "What the specialist must do, stated in full. The sub-agent CANNOT see the conversation, so never refer to material the user provided ('their config', 'the pasted file', 'the attached log') without putting that material in this node's context.",
            },
            context: {
              type: "string",
              description: "Verbatim material this task depends on — a pasted config, log, code, error output, or prior findings. The sub-agent has no access to the conversation; anything it must reason over has to be here, copied exactly rather than summarized.",
            },
            dependsOn: { type: "array", items: { type: "string" }, description: "Ids of nodes that must finish before this one starts." },
            fallbackAgents: { type: "array", items: { type: "string" }, description: "Configured agent names to try in order if the first choice fails. Never invent names." },
            routingQuery: { type: "string", description: "Short phrase describing the CAPABILITY this node needs, used for routing when agentName is omitted. Describe the skill, not the request." },
            skillMatchThreshold: { type: "number", description: "Minimum routing similarity (0-1) before this node falls back to an ephemeral agent." },
            deliverable: deliverableParameterSchema(),
          },
          required: ["id", "task"],
        },
      },
      resume: { type: "boolean", description: "Carry on with this run's graph that PAUSED for the user's message, instead of starting a new one." },
      stop: { type: "array", items: { type: "string" }, description: "With resume: ids of running nodes to wrap up now, each keeping what it has. A node not started yet is dropped instead." },
      drop: { type: "array", items: { type: "string" }, description: "With resume: ids of nodes the user no longer wants: a running one is cancelled, a finished one's result discarded (files it wrote stay in the workspace), one not started never runs; the nodes depending on them go with them." },
      tell: tellParameterSchema("node"),
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    // A GRAPH THAT PAUSED FOR THE USER'S MESSAGE is carried on, never started over
    // (agent/steering-checkpoint.ts): its nodes are still running. stop, drop or tell without nodes
    // can only mean it.
    const resuming = args["resume"] === true || (!Array.isArray(args["nodes"]) && (Array.isArray(args["stop"]) || Array.isArray(args["drop"]) || hasTell(args)));
    if (resuming) {
      const unit = takePausedFanOut(ctx.sessionId, "run_task_graph");
      if (!unit?.resume) {
        return { success: false, output: "", error: "No run_task_graph call of this run is paused, so there is nothing to resume. Call run_task_graph with nodes to start a graph." };
      }
      return (unit.resume as FanOutResume)(args, ctx);
    }
    const pausedGraph = peekPausedFanOut(ctx.sessionId, "run_task_graph");
    if (pausedGraph) {
      return {
        success: false,
        output: "",
        error: "An earlier run_task_graph call is paused with its nodes still running. Carry it on first with run_task_graph({resume:true}), "
          + "with stop or drop for the nodes the user's message made unwanted or tell for one that carries on differently, then start new work in another call.",
      };
    }
    const rawNodes = Array.isArray(args["nodes"]) ? args["nodes"] as TaskGraphNodeInput[] : [];
    if (rawNodes.length === 0) {
      return { success: false, output: "", error: "nodes array must not be empty" };
    }
    if (rawNodes.length > 8) {
      return { success: false, output: "", error: "Task graphs are limited to 8 nodes per turn" };
    }

    const issues = validateTaskGraphNodes(rawNodes);
    if (issues.length > 0) {
      return { success: false, output: "", error: issues.join(" ") };
    }

    const swarmState = ensureSwarmState(ctx, String(args["objective"] ?? "Swarm task graph"));
    swarmState.objective = String(args["objective"] ?? swarmState.objective);
    publishSwarmState(ctx);

    const delegatedCtx = withDelegationFanoutAllowance(ctx, rawNodes.map((node) => node.agentName), rawNodes.length);
    // Same rule as execute_plan's steps: none when any node can reach outside the workspace, and
    // otherwise at most one node may be redirected — the first node working from handed text that
    // the graph STARTS, picked as its wave starts below. The graph runs by its dependsOn edges, so
    // the node listed first can start last, after a node that ran without the evidence.
    const graphMayGather = batchEvidenceGatherPoint(ctx, rawNodes.map((node) => node.agentName)) >= 0;
    let gatherNodeId: string | undefined;

    const remaining = new Map(rawNodes.map((node) => [node.id, node]));
    const completed = new Set<string>();
    const failed = new Set<string>();
    const blocked = new Set<string>();
    // Accumulate artifacts each node's sub-agent produced so the graph surfaces
    // them as downloads on the parent turn (same propagation gap as
    // parallel_delegate — see that handler). Without this a graph whose final
    // node BUILT a file ships no download and the honesty guards see 0 produced.
    const graphArtifacts: Record<string, unknown>[] = [];
    // And every node's failed tool calls, from failed nodes as well as completed ones.
    const graphToolFailures: unknown[] = [];
    // And the code each node's run executed (see parallel_delegate).
    const graphExecutions = createFanOutExecutionRecords();
    // Who ran each node this run started, from the node's own result: the agent it is from and the
    // agents it attempted, read as a delegation's result is. The swarm state cannot say it: the
    // turn's is seeded with the previous turn's tasks, attempts included, and a node whose id
    // repeats one of them keeps that task's attempts even when it was turned away before any agent
    // ran. A turn directed to an agent read such a node as that agent having run (review of
    // 0bba129, 2026-10-08).
    const nodeRuns: Record<string, Pick<NestedToolCall, "agentName" | "attemptedAgents">> = {};
    const graphId = `graph_${Date.now()}_${Object.keys(swarmState.tasks).length}`;
    // Write ownership among the nodes running at the same time (agent/sibling-write-ownership.ts,
    // orchestration.siblingWriteOwnership). c297c5ea: the write_paper node edited the deck while
    // write_presentation built it. A node that has finished owns nothing, so a dependent node
    // (started only once its prerequisites finished) writes freely.
    const writeGroup = effectiveOrchestration().siblingWriteOwnership !== false && rawNodes.length > 1
      ? new SiblingWriteGroup("run_task_graph", ctx.workspacePath)
      : null;

    for (const node of rawNodes) {
      getOrCreateSwarmTask(ctx, node.id, node.title ?? summarizeText(node.task, 80), node.dependsOn ?? []);
    }

    // Emit graph-level lifecycle event
    emitSwarmEvent("graph_started", {
      sessionId: ctx.sessionId,
      taskId: graphId,
      task: String(args["objective"] ?? "Swarm task graph"),
      data: {
        nodeCount: rawNodes.length,
        nodeIds: rawNodes.map(n => n.id),
      },
    });

    // GRF-206: persist the graph's SHAPE so a crash mid-execution is
    // detectable at next boot (the definition survives; clean completion
    // deletes it below). Keyed to the ROOT session — the same scope the
    // per-node ledger uses, so the restart scanner can cross-reference.
    const graphDefSessionId = deriveSharedSessionId(ctx.sessionId);
    const durableGraphEnabled = getConfig().mission.durableTaskGraph !== "off";
    if (durableGraphEnabled) {
      await writeTaskGraphDefinition(graphDefSessionId, {
        graphId,
        sessionId: graphDefSessionId,
        startedAt: new Date().toISOString(),
        objective: String(args["objective"] ?? ""),
        nodes: rawNodes.map((n) => ({
          id: n.id,
          ...(n.title ? { title: n.title } : {}),
          task: n.task,
          ...(n.dependsOn ? { dependsOn: n.dependsOn } : {}),
          ...(n.agentName ? { agentName: n.agentName } : {}),
        })),
      }).catch(() => { /* definition write is best-effort — never blocks the graph */ });
    }

    // Durable node reuse (orchestration.durableTaskGraph): satisfy nodes a prior run of
    // this session already completed (structural hash match) from the ledger instead of
    // re-executing them. Conservative by construction — only ever SKIPS work that already
    // succeeded; downstream context still flows from the original run's shared facts.
    const durableLedgerEnabled = effectiveOrchestration().durableTaskGraph;
    // Ledger scope matches the lease/budget scope (ROOT session): a coordinator-
    // invoked graph retried from a different sub-session must find its entries.
    const ledgerSessionId = deriveSharedSessionId(ctx.sessionId);
    const durableLedger = durableLedgerEnabled ? await readTaskGraphLedger(ledgerSessionId) : {};
    const nodeLedgerKeys = new Map(rawNodes.map((node) => [node.id, computeTaskGraphNodeKey(node)]));
    const reused = new Set<string>();
    if (durableLedgerEnabled) {
      for (const node of rawNodes) {
        const hit = durableLedger[nodeLedgerKeys.get(node.id)!];
        if (!hit) continue;
        remaining.delete(node.id);
        completed.add(node.id);
        reused.add(node.id);
        const task = getOrCreateSwarmTask(ctx, node.id, node.title ?? summarizeText(node.task, 80), node.dependsOn ?? []);
        task.status = "completed";
        task.output = hit.output;
        for (const artifact of hit.artifacts ?? []) {
          graphArtifacts.push(artifact);
        }
        // Re-hydrate the shared channel for the reused node, exactly as a fresh execution would
        // (appendPartialResult + FACT extraction). Without this, a downstream dependent that is
        // NOT reused (its task text changed) re-executes with the reused node's output missing from
        // its context — the injected partial-results window is only the last few and the original
        // partial can have scrolled out — producing an ungrounded answer while the graph reports
        // success. This makes reuse indistinguishable from re-execution for downstream context.
        await appendPartialResult({
          sessionId: ctx.sessionId,
          taskId: node.id,
          agentName: node.agentName ?? hit.nodeId,
          content: summarizeText(hit.output, 1200),
          // When it re-entered the channel, not when it first ran: the injected window holds this
          // turn's results only (formatSharedContextForPrompt's resultsSince), and a node reused
          // from an earlier run is as much this turn's as one it executes.
          ts: new Date().toISOString(),
        });
        for (const [k, v] of Object.entries(extractFactsFromOutput(hit.output))) {
          await writeSharedFact(ctx.sessionId, k, v);
          graphPromoteFact(k, v, node.agentName ?? hit.nodeId, ctx.sessionId).catch(() => {});
        }
        emitSwarmEvent("graph_node_reused", {
          sessionId: ctx.sessionId,
          taskId: node.id,
          data: { graphId, completedAt: hit.completedAt },
        });
        logAudit("delegation_result_reused", {
          graphId,
          nodeId: node.id,
          source: "task_graph_ledger",
          completedAt: hit.completedAt,
        }, { sessionId: ctx.sessionId, severity: "info" });
      }
      if (reused.size > 0) publishSwarmState(ctx);
    }

    const active = new Map<string, Promise<{ node: TaskGraphNodeInput; result: ToolResult }>>();
    // Each started node as a member that can be paused for, wound down or dropped
    // (agent/steering-checkpoint.ts).
    const members = new Map<string, CheckpointMember<{ node: TaskGraphNodeInput; result: ToolResult }>>();
    // Nodes the user dropped, with why: cancelled if running, discarded if finished, never started
    // if not. Neither completed nor failed nor blocked: what the user asked for.
    const dropped = new Map<string, string>();
    // The files each node this run executed produced, so a node dropped after it finished takes
    // its files out of the graph's result.
    const nodeArtifactsById = new Map<string, Record<string, unknown>[]>();
    // While the call is paused for the user's message no new node starts: the message may make it
    // unwanted. The nodes running go on; resuming releases the rest.
    let holdStarts = false;
    let releaseStarts: (() => void) | undefined;
    let startsReleased: Promise<void> = Promise.resolve();
    const nodeById = new Map(rawNodes.map((node) => [node.id, node]));

    const dropNode = (nodeId: string, why: string): void => {
      if (dropped.has(nodeId)) return;
      dropped.set(nodeId, why);
      remaining.delete(nodeId);
      completed.delete(nodeId);
      failed.delete(nodeId);
      blocked.delete(nodeId);
      members.get(nodeId)?.drop();
      const node = nodeById.get(nodeId);
      const task = getOrCreateSwarmTask(ctx, nodeId, node?.title ?? summarizeText(node?.task ?? nodeId, 80), node?.dependsOn ?? []);
      task.status = "blocked";
      task.error = why;
      publishSwarmState(ctx);
      emitSwarmEvent("graph_node_blocked", {
        sessionId: ctx.sessionId,
        taskId: nodeId,
        data: { graphId, reason: "dropped_by_user" },
      });
      // What builds on a dropped node goes with it: it would build on what was discarded.
      for (const dependent of rawNodes) {
        if ((dependent.dependsOn ?? []).includes(nodeId)) dropNode(dependent.id, `dropped with ${nodeId}, which it depends on`);
      }
    };

    const blockFailedDependents = () => {
      for (const [nodeId, node] of [...remaining.entries()]) {
        if ((node.dependsOn ?? []).some((dep) => failed.has(dep) || blocked.has(dep))) {
          const task = getOrCreateSwarmTask(ctx, nodeId, node.title ?? summarizeText(node.task, 80), node.dependsOn ?? []);
          task.status = "blocked";
          task.error = "Blocked by failed dependency.";
          publishSwarmState(ctx);
          blocked.add(nodeId);
          remaining.delete(nodeId);

          emitSwarmEvent("graph_node_blocked", {
            sessionId: ctx.sessionId,
            taskId: nodeId,
            data: { graphId, reason: "dependency_failed" },
          });
        }
      }
    };

    const startReadyNodes = () => {
      if (holdStarts) return;
      const ready = [...remaining.values()].filter((node) => (node.dependsOn ?? []).every((dep) => completed.has(dep)));
      if (graphMayGather && gatherNodeId === undefined) {
        const index = batchEvidenceGatherPoint(ctx, ready.map((node) => node.agentName));
        if (index >= 0) gatherNodeId = ready[index]!.id;
      }

      for (const node of ready) {
        remaining.delete(node.id);

        emitSwarmEvent("graph_node_ready", {
          sessionId: ctx.sessionId,
          taskId: node.id,
          agentName: node.agentName,
          task: node.task,
          data: {
            graphId,
            dependsOn: node.dependsOn ?? [],
            completedDeps: [...completed],
          },
        });

        // GRF-206: mark the node started BEFORE it runs, so a crash mid-node is
        // distinguishable from a never-started node at resume time.
        if (durableLedgerEnabled) {
          void writeTaskGraphNodeStarted(graphDefSessionId, graphId, node.id).catch(() => { /* best-effort marker */ });
        }

        const ownerLabel = `node '${node.id}'${node.agentName ? ` (${node.agentName})` : ""}`;
        const member = startCheckpointMember(
          node.id,
          `${node.agentName ?? "routed"}: ${node.title ?? summarizeText(node.task, 100)}`,
          withTurnGatherRole(delegatedCtx, node.id === gatherNodeId),
          (memberCtx) => runAsWriteSibling(writeGroup, node.id, ownerLabel, node.task, () => executeDelegationWithFallback({
            agentName: node.agentName,
            task: node.task,
            context: node.context,
            fallbackAgents: node.fallbackAgents,
            routingQuery: node.routingQuery,
            skillMatchThreshold: node.skillMatchThreshold,
            taskId: node.id,
            taskTitle: node.title,
            dependsOn: node.dependsOn,
            deliverable: readDelegationDeliverable(node.deliverable),
          }, memberCtx)).then((result) => ({ node, result })),
        );
        members.set(node.id, member);
        active.set(node.id, member.promise);
      }
    };

    /** The graph from here to its result. Runs on while the call is paused, starting nothing new. */
    const drive = async (): Promise<ToolResult> => {
      while (remaining.size > 0 || active.size > 0) {
        blockFailedDependents();

        if (active.size === 0) {
          startReadyNodes();
        }

        if (active.size === 0) {
          if (remaining.size === 0) {
            break;
          }
          if (holdStarts) {
            await startsReleased;
            continue;
          }

          for (const [nodeId, node] of remaining.entries()) {
            const task = getOrCreateSwarmTask(ctx, nodeId, node.title ?? summarizeText(node.task, 80), node.dependsOn ?? []);
            task.status = "blocked";
            task.error = task.error ?? "Task graph could not make progress; check dependencies for cycles.";
            publishSwarmState(ctx);
            blocked.add(nodeId);

            emitSwarmEvent("graph_node_blocked", {
              sessionId: ctx.sessionId,
              taskId: nodeId,
              data: { graphId, reason: "cycle_detected" },
            });
          }
          remaining.clear();
          break;
        }

        const { node, result } = await Promise.race(active.values());
        active.delete(node.id);
        // Dropped while it ran: whatever it returns is what the user discarded.
        if (dropped.has(node.id)) {
          startReadyNodes();
          continue;
        }
        // Asked to wrap up and came back with nothing usable: what the user asked for, not a failure.
        if (members.get(node.id)?.ending === "stop" && !result.success) {
          dropNode(node.id, "wrapped up at the user's request before it had a usable result");
          startReadyNodes();
          continue;
        }
        nodeRuns[node.id] = delegationAgentsOf(result.metadata);
        const nodeToolFailures = result.metadata?.["specialistToolFailures"];
        if (Array.isArray(nodeToolFailures)) graphToolFailures.push(...nodeToolFailures);
        graphExecutions.add(result.metadata, node.agentName);

        if (result.success) {
          completed.add(node.id);
          const arts = result.metadata?.["artifacts"];
          const nodeArtifacts: Record<string, unknown>[] = [];
          if (Array.isArray(arts)) {
            for (const artifact of arts) {
              if (artifact && typeof artifact === "object") {
                graphArtifacts.push(artifact as Record<string, unknown>);
                nodeArtifacts.push(artifact as Record<string, unknown>);
              }
            }
          }
          nodeArtifactsById.set(node.id, nodeArtifacts);
          // Only GENUINELY terminal completions are ledger-worthy: HSETNX makes the
          // first record permanent, so a partial / in-flight / followed-partial
          // result recorded here would satisfy every future retry with weak output.
          const meta = result.metadata ?? {};
          const genuinelyComplete =
            meta["delegationOutcome"] !== "partial"
            && !meta["partialFallback"]
            && !meta["inFlight"]
            && meta["winnerStatus"] !== "partial";
          if (durableLedgerEnabled && genuinelyComplete) {
            await recordCompletedTaskGraphNode(ledgerSessionId, nodeLedgerKeys.get(node.id)!, {
              nodeId: node.id,
              output: result.output,
              completedAt: new Date().toISOString(),
              ...(nodeArtifacts.length > 0 ? { artifacts: nodeArtifacts } : {}),
            });
          }
        } else {
          failed.add(node.id);
        }

        blockFailedDependents();
        startReadyNodes();
      }

      // Emit graph completion event
      emitSwarmEvent("graph_completed", {
        sessionId: ctx.sessionId,
        taskId: graphId,
        data: {
          completedNodes: [...completed],
          failedNodes: [...failed],
          blockedNodes: [...blocked],
          ...(dropped.size > 0 ? { droppedNodes: [...dropped.keys()] } : {}),
          success: failed.size === 0,
        },
      });

      // GRF-206: the graph reached a TERMINAL state (every node completed,
      // failed, or blocked) — delete the durable definition so the restart
      // scanner owes nothing. A crash before this line leaves the definition
      // behind, which is exactly the resume evidence.
      if (durableGraphEnabled) {
        await deleteTaskGraphDefinition(graphDefSessionId, graphId).catch(() => { /* best-effort */ });
        await deleteTaskGraphStartedMarkers(graphDefSessionId, graphId).catch(() => { /* best-effort */ });
      }

      // A cancelled run marks its own task failed as it unwinds, after dropNode marked it: what the
      // user dropped reads as dropped in the state the coordinator is shown, not as a failure.
      for (const [nodeId, why] of dropped) {
        const task = swarmState.tasks[nodeId];
        if (!task) continue;
        task.status = "blocked";
        task.error = why;
      }
      if (dropped.size > 0) publishSwarmState(ctx);

      const summary = rawNodes.map((node) => {
        const task = swarmState.tasks[node.id];
        const why = dropped.get(node.id);
        if (why) {
          const member = members.get(node.id);
          return `- ${node.id} [dropped: ${why}${droppedFilesClause(member ? filesWrittenBy(member.token) : [])}] ${task?.selectedAgent ?? node.agentName ?? "unassigned"}`;
        }
        const reusedMark = reused.has(node.id) ? " (reused prior completed result)" : "";
        return `- ${node.id} [${task?.status ?? "unknown"}] ${task?.selectedAgent ?? node.agentName ?? "unassigned"}${reusedMark}`;
      }).join("\n");
      // A node dropped after it finished takes its files with it.
      const discardedFiles = new Set([...dropped.keys()].flatMap((nodeId) => nodeArtifactsById.get(nodeId) ?? []));
      const keptArtifacts = graphArtifacts.filter((artifact) => !discardedFiles.has(artifact));

      return {
        success: failed.size === 0,
        output: `Swarm task graph complete.\n${summary}\n\n${formatSwarmState(swarmState)}`,
        metadata: {
          completed: [...completed],
          failed: [...failed],
          blocked: [...blocked],
          ...(dropped.size > 0 ? { dropped: [...dropped.keys()] } : {}),
          ...(reused.size > 0 ? { reused: [...reused] } : {}),
          nodeRuns,
          swarmState,
          ...(keptArtifacts.length > 0 ? { artifacts: keptArtifacts } : {}),
          ...(graphToolFailures.length > 0 ? { specialistToolFailures: graphToolFailures } : {}),
          ...graphExecutions.metadata(),
        },
      };
    };

    const driven = drive();
    driven.catch(() => {});
    const collect = async (callCtx: ToolContext): Promise<ToolResult> => {
      const watch = watchSteering(callCtx);
      let outcome: ToolResult | typeof STEERED;
      try {
        outcome = await untilSettledOrSteered(driven, watch);
      } finally {
        watch?.dispose();
      }
      if (outcome !== STEERED) return outcome;
      if (!holdStarts) {
        holdStarts = true;
        startsReleased = new Promise<void>((release) => { releaseStarts = release; });
      }
      holdPausedFanOut(callCtx.sessionId, {
        tool: "run_task_graph",
        members: new Map([...members].map(([id, member]) => [id, member as CheckpointMember<unknown>])),
        pausedAt: Date.now(),
        resume: resumeGraph,
        // Uncollected at the end of the run or turn: nothing more starts, and the drive ends.
        onAbandon: () => {
          for (const nodeId of [...remaining.keys()]) dropNode(nodeId, "not started: the call was never resumed");
          holdStarts = false;
          releaseStarts?.();
        },
      });
      markSteeringAnnounced(callCtx);
      const notStarted = [...remaining.values()].map((node) => ({
        id: node.id,
        label: `${node.agentName ?? "routed"}: ${node.title ?? summarizeText(node.task, 100)}`,
      }));
      logAudit("steering_checkpoint", {
        tool: "run_task_graph",
        running: [...members.values()].filter((member) => !member.settled).length,
        finished: completed.size + failed.size,
        notStarted: notStarted.length,
      }, { sessionId: callCtx.sessionId, severity: "info" });
      return fanOutPauseReport("run_task_graph", [...members.values()], notStarted);
    };
    const resumeGraph: FanOutResume = async (resumeArgs, callCtx) => {
      const idList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : []);
      const unknown: string[] = [];
      const droppedNow: string[] = [];
      const stoppedNow: string[] = [];
      for (const id of idList(resumeArgs["drop"])) {
        if (!nodeById.has(id)) { unknown.push(id); continue; }
        dropNode(id, "dropped at the user's request; any result it had was discarded");
        droppedNow.push(id);
      }
      for (const id of idList(resumeArgs["stop"])) {
        if (!nodeById.has(id)) { if (!unknown.includes(id)) unknown.push(id); continue; }
        if (dropped.has(id)) continue;
        const member = members.get(id);
        if (member && !member.settled) {
          member.stop();
          stoppedNow.push(id);
        } else if (remaining.has(id)) {
          dropNode(id, "stopped before it started");
          droppedNow.push(id);
        }
      }
      // After stop and drop: a node this call ends is told nothing, and is not reported as missed.
      const tell = applyTell(members.values(), resumeArgs);
      const notTold: string[] = [];
      for (const id of tell.missed) {
        if (stoppedNow.includes(id) || droppedNow.includes(id)) continue;
        if (nodeById.has(id) || id === "*" || id === "all") notTold.push(id);
        else if (!unknown.includes(id)) unknown.push(id);
      }
      logAudit("steering_checkpoint_resumed", { tool: "run_task_graph", stopped: stoppedNow.length, dropped: droppedNow.length, told: tell.told.length }, { sessionId: callCtx.sessionId, severity: "info" });
      holdStarts = false;
      releaseStarts?.();
      const result = await collect(callCtx);
      const notes = [
        tellReportLine(tell.told, notTold, unreadNoteIds(members.values())),
        unknown.length > 0 ? `Ignored — no such node id: ${unknown.join(", ")}.` : "",
      ].filter(Boolean).join(" ");
      return notes ? { ...result, output: `${result.output}\n\n${notes}` } : result;
    };
    return collect(ctx);
  },
});

// ─── list_agents ──────────────────────────────────────────────────────────────
// IMPORTANT: list_agents now requires a query and routes through the same
// semantic + keyword engine as search_agents. It never dumps the full catalog.
// This prevents context bloat when the agent registry is large (56+ agents
// → 70 KB of text → LLM prefill timeout). Use search_agents when you only
// want the top match; use list_agents when you want up to 10 candidates for
// manual selection. Both tools require a query.

registerTool({
  name: "list_agents",
  description: "Search available sub-agents by semantic capability match and return up to 10 candidates — use this when you need to browse several candidates before choosing. Requires a natural-language query describing the task. NEVER dumps the full catalog. Prefer search_agents when you only need the single best match.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Natural-language description of the task or capability you need. Required — the tool does semantic search, not a flat dump.",
      },
    },
    required: ["query"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const raw = String(args["query"] ?? "").trim();
    if (!raw) {
      return {
        success: false,
        output: "",
        error: "query is required. Describe the task or capability you need — list_agents searches semantically, it does not dump the full catalog. Use search_agents for a single best-match lookup.",
      };
    }

    // Route through the same semantic+keyword engine as search_agents but
    // return up to 10 candidates and use "low" as minimum confidence so
    // browse-mode callers see the full competitive set. An agent a run would refuse this caller
    // (the role floor for full-scope agents, an extension hook) is not offered to plan with.
    const excludeAgents = [
      ...(ctx.currentAgentName ? [ctx.currentAgentName] : []),
      ...await agentsRefusedToCaller({ role: ctx.userRole, identity: ctx.identity }),
    ];
    const resolution = await resolveAgentRouting(raw, {
      minConfidence: "low",
      excludeAgents: excludeAgents.length > 0 ? excludeAgents : undefined,
      allowedAgents: ctx.allowedAgents,
      allowKeywordFallback: false,
    });
    const semanticMetadata = buildSemanticRoutingMetadata(resolution);
    const semanticUnavailableNote = formatSemanticUnavailableNote(semanticMetadata);

    const allCandidates = [
      ...resolution.results,
      ...resolution.weakCandidates,
    ].slice(0, 10);

    if (allCandidates.length === 0) {
      const scopeNote = ctx.allowedAgents
        ? ` (this scene restricts delegation to: ${ctx.allowedAgents.join(", ")})`
        : "";
      return {
        success: true,
        output: `No agents matched "${raw}"${scopeNote}.${semanticUnavailableNote} Use create_ephemeral_agent to build a purpose-built specialist for this task.`,
        metadata: {
          query: raw,
          resultCount: 0,
          routingMode: resolution.mode,
          ...semanticMetadata,
        },
      };
    }

    const circuitNote = resolution.trippedAgents.length > 0
      ? `\n\n⚠ Circuit-open agents excluded from results: ${resolution.trippedAgents.join(", ")}`
      : "";

    const topCandidate = allCandidates[0];
    const nextActionLine = topCandidate && isStrongRoutingMatch(topCandidate)
      ? strongMatchPointer(topCandidate.name, ctx)
      : `ℹ Review the candidates below and pick the most relevant, or use create_ephemeral_agent if none fit.`;

    return {
      success: true,
      output: `${nextActionLine}\n\nAgents matching "${raw}" [${resolution.mode} search, ${allCandidates.length} result(s)]:${semanticUnavailableNote}\n\n${allCandidates.map(formatRoutingCandidate).join("\n\n")}${circuitNote}`,
      metadata: {
        query: raw,
        resultCount: allCandidates.length,
        routingMode: resolution.mode,
        topResult: allCandidates[0]?.name ?? null,
        ...semanticMetadata,
      },
    };
  },
});

// ─── agent_catalog ────────────────────────────────────────────────────────────
// Flat capability directory — answers "what agents exist and what can they do".
// Unlike search_agents/list_agents (semantic, query-required, never dump), this
// enumerates the whole catalog. For discovery/answering, NOT for routing.

registerTool({
  name: "agent_catalog",
  description:
    "List ALL configured specialist sub-agents with their capabilities — a flat directory that answers "
    + "\"what agents are available and what can each do\". Read-only and query-free (unlike search_agents / "
    + "list_agents, which require a query and never dump the catalog). Use this to tell the user what the swarm "
    + "can do; do NOT use it to route work (use delegate_to_agent / search_agents for routing). Optional `filter` "
    + "narrows by a case-insensitive substring over name, description, capability, or tag.",
  embeddingDescription:
    "list all available agents and what they can do; full agent catalog or directory; which specialists exist; "
    + "agent capabilities overview; alle Agenten auflisten, welche Agenten gibt es und was koennen sie",
  parameters: {
    type: "object",
    properties: {
      filter: { type: "string", description: "Optional case-insensitive substring to filter agents by name, description, capability, or tag." },
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const config = getConfig();
    const promoted = readPromotedAgents(config.workspacePath);
    const all: Record<string, import("../config/schema.js").SubAgentConfig> = { ...config.subAgents, ...promoted };
    // Underscores, hyphens and spaces separate words alike: an agent is named evidence_analyst and
    // asked for as "evidence analyst". In the E2E run of 2026-10-22 a workflow step looked up the
    // scene's next agents that way, found none, and delegated the step to no agent.
    const words = (text: string) => text.toLowerCase().replace(/[\s_-]+/g, " ").trim();
    const filter = typeof args["filter"] === "string" ? words(args["filter"]) : "";

    const entries = Object.keys(all)
      .filter((name) => name !== ctx.currentAgentName)
      .sort()
      .map((name) => ({ name, cfg: all[name]! }))
      .filter(({ name, cfg }) => {
        if (!filter) return true;
        return words(`${name} ${cfg.description ?? ""} ${(cfg.capabilities ?? []).join(" ")} ${(cfg.tags ?? []).join(" ")}`).includes(filter);
      });

    if (entries.length === 0) {
      return {
        success: true,
        output: filter ? `No agents match "${String(args["filter"])}".` : "No specialist agents are configured.",
        metadata: { count: 0 },
      };
    }

    // Keep the full-catalog dump compact enough to survive the tool-result relay
    // cap (56 agents × a fat block overflows). Show capabilities only for small/
    // filtered result sets; otherwise one tight line per agent (the first
    // sentence of the description) and a hint to filter for detail.
    const detailed = entries.length <= 15;
    const firstSentence = (text: string): string => {
      const clean = (text ?? "").replace(/\s+/g, " ").trim();
      const dot = clean.indexOf(". ");
      return (dot > 0 ? clean.slice(0, dot + 1) : clean).slice(0, detailed ? 220 : 120);
    };
    const lines = entries.map(({ name, cfg }) => {
      const desc = firstSentence(cfg.description ?? "");
      const promotedTag = promoted[name] ? " (promoted)" : "";
      const caps = detailed ? (cfg.capabilities ?? []).slice(0, 8).join(", ") : "";
      return `- **${name}**${promotedTag} — ${desc}${caps ? `\n  capabilities: ${caps}` : ""}`;
    });

    const hint = detailed ? "" : "\n\n(Showing one line each — call agent_catalog with a `filter` to see full capabilities for a subset.)";
    return {
      success: true,
      output: `${entries.length} specialist agent(s)${filter ? ` matching "${String(args["filter"])}"` : ""}:\n\n${lines.join("\n")}${hint}`,
      metadata: { count: entries.length, agents: entries.map((e) => e.name) },
    };
  },
});

// ─── search_agents ────────────────────────────────────────────────────────────
// Semantic discovery over agent capabilities — keeps orchestrator context small
// when the agent registry grows large.

registerTool({
  name: "search_agents",
  description: "Search available sub-agents by semantic capability match. Returns only suitable agents above the confidence threshold — much lighter than list_agents when the registry is large. If no suitable match is returned, stop discovery and delegate autonomously or use create_ephemeral_agent.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Natural-language capability or task description to match semantically against specialist agents",
      },
      minConfidence: {
        type: "string",
        enum: ["high", "medium", "low"],
        description: "Minimum confidence required for results. Default is medium. Use low only when explicitly inspecting weak candidates, not as an automatic no-match retry.",
      },
    },
    required: ["query"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const raw = String(args["query"] ?? "").trim();
    if (!raw) return { success: false, output: "", error: "query is required" };
    const minConfidence = args["minConfidence"] === "low" ? "low" : "medium";
    const currentAgentName = typeof ctx.currentAgentName === "string" && ctx.currentAgentName.trim().length > 0
      ? ctx.currentAgentName.trim()
      : undefined;
    // An agent a run would refuse this caller (the role floor for full-scope agents, an extension
    // hook) is left out of every search below, so the orchestrator does not plan with it.
    const refusedAgents = await agentsRefusedToCaller({ role: ctx.userRole, identity: ctx.identity });
    const refusedExclusion = refusedAgents.length > 0 ? { excludeAgents: refusedAgents } : {};
    // Route WITHOUT excluding the invoking agent so it can still appear in
    // rawResolution — we need that to detect self-exclusion.  The manual
    // filter below removes it before the result is returned to the caller.
    const rawResolution = await resolveAgentRouting(raw, {
      minConfidence,
      allowedAgents: ctx.allowedAgents,
      ...refusedExclusion,
      allowKeywordFallback: false,
    });
    const selfExcluded = currentAgentName
      ? rawResolution.results.some((candidate) => candidate.name === currentAgentName)
        || rawResolution.weakCandidates.some((candidate) => candidate.name === currentAgentName)
      : false;
    const resolution = currentAgentName
      ? {
          ...rawResolution,
          results: rawResolution.results.filter((candidate) => candidate.name !== currentAgentName),
          weakCandidates: rawResolution.weakCandidates.filter((candidate) => candidate.name !== currentAgentName),
        }
      : rawResolution;
    // Topic-over-intent guard: for a research query, a pure generator that merely
    // embeds near the research SUBJECT (image_creator for "research the best image
    // model") must not top the ranking. Prefer a research-capable specialist, and
    // surface the researcher when the whole ranking is research-incapable. Flows
    // through the audit topResult, the NEXT ACTION pointer, and suggestedFallbackAgents.
    resolution.results = preferResearchCapableCandidates(resolution.results, raw);
    // The same guard for a request to MAKE a file of a named format (.docx, .pptx, .xlsx, .pdf):
    // agents that can write it go first, and the imperative NEXT ACTION below points only at one
    // that can (see preferFormatProducingCandidates). A file of that format the user handed over in
    // this session is the input, not the deliverable, and turns this off for that format.
    const formatGate = preferFormatProducingCandidates(resolution.results, raw, sessionFilesInPlay(ctx.sessionId));
    resolution.results = formatGate.results;
    const formatGateMetadata = formatGate.formats.length > 0
      ? { outputFormats: formatGate.formats, topCanProduceOutputFormats: formatGate.topCanProduce }
      : {};
    const semanticMetadata = buildSemanticRoutingMetadata(resolution);
    const semanticUnavailableNote = formatSemanticUnavailableNote(semanticMetadata);

    logAudit("agent_routing_evaluated", {
      query: raw,
      minConfidence,
      mode: resolution.mode,
      ...semanticMetadata,
      resultCount: resolution.results.length,
      weakCount: resolution.weakCandidates.length,
      gated: resolution.gated,
      trippedAgents: resolution.trippedAgents,
      ...(resolution.toollessAgents ? { toollessAgents: resolution.toollessAgents } : {}),
      excludedAgents: resolution.excludedAgents ?? [],
      allLowConfidence: resolution.allLowConfidence,
      topResult: resolution.results[0]?.name ?? null,
      ...formatGateMetadata,
    }, { sessionId: ctx.sessionId, channel: "agent-routing" });

    const circuitNote = resolution.trippedAgents.length > 0
      ? `\n⚠ Circuit breakers open (excluded from routing): ${resolution.trippedAgents.join(", ")}`
      : "";
    const selfExclusionNote = ctx.currentAgentName
      ? `\nℹ Self excluded from routing suggestions: ${ctx.currentAgentName}`
      : "";

    if (resolution.results.length === 0 && resolution.weakCandidates.length === 0) {
      // Auto-retry with a shortened query when the original was over-specified.
      // Common failure shape (audit session 0a93078b, May 2026): a coordinator
      // emits a 9-12 noun query like "hardware engineering circuit design PCB
      // layout component selection MEMS microphone ESP32 audio recording".
      // The embedding fragments across too many concepts and matches nothing,
      // even though `researcher` or `mission_coordinator` would hit on the
      // first 4-5 distinctive terms.  When this happens, retry once with a
      // shortened query before declaring the routing a complete failure.
      // Of the query as the router read it, in English (agent/routing-english.ts).
      const rawInEnglish = (await routingEnglish(raw)).text;
      const shortened = countRoutingQueryContentTokens(rawInEnglish) > 7
        ? shortenOverspecifiedRoutingQuery(rawInEnglish)
        : null;
      if (shortened) {
        const retryResolutionRaw = await resolveAgentRouting(shortened, {
          minConfidence,
          allowedAgents: ctx.allowedAgents,
          ...refusedExclusion,
          allowKeywordFallback: false,
        });
        const retryResolution = currentAgentName
          ? {
              ...retryResolutionRaw,
              results: retryResolutionRaw.results.filter((candidate) => candidate.name !== currentAgentName),
              weakCandidates: retryResolutionRaw.weakCandidates.filter((candidate) => candidate.name !== currentAgentName),
            }
          : retryResolutionRaw;
        if (retryResolution.results.length > 0) {
          const retrySemanticMetadata = buildSemanticRoutingMetadata(retryResolution);
          logAudit("agent_routing_evaluated", {
            query: shortened,
            originalQuery: raw,
            retryAfterEmpty: true,
            minConfidence,
            mode: retryResolution.mode,
            ...retrySemanticMetadata,
            resultCount: retryResolution.results.length,
            weakCount: retryResolution.weakCandidates.length,
            gated: retryResolution.gated,
            topResult: retryResolution.results[0]?.name ?? null,
          }, { sessionId: ctx.sessionId, channel: "agent-routing" });
          const topAgent = retryResolution.results[0]!;
          const nextActionLine = isStrongRoutingMatch(topAgent)
            ? `${strongMatchPointer(topAgent.name, ctx)} Do NOT call search_agents again.`
            : `ℹ Best available match is ${topAgent.name} (${topAgent.confidence} confidence, score ${topAgent.score.toFixed(2)}) — review the candidate list below.`;
          return {
            success: true,
            output: `${nextActionLine}\n\n⚠ Original query "${raw}" matched no agents (over-specified). Auto-retried with shortened query "${shortened}" and found ${retryResolution.results.length} match(es):\n\n${retryResolution.results.map(formatRoutingCandidate).join("\n\n")}${circuitNote}${selfExclusionNote}`,
            metadata: {
              query: raw,
              shortenedQuery: shortened,
              retryAfterEmpty: true,
              minConfidence,
              routingMode: retryResolution.mode,
              ...retrySemanticMetadata,
              resultCount: retryResolution.results.length,
              weakCount: retryResolution.weakCandidates.length,
              topResult: topAgent.name,
              topResultConfidence: topAgent.confidence,
              topResultScore: topAgent.score,
              suggestedFallbackAgents: retryResolution.results.slice(1, 4).map((candidate) => candidate.name),
            },
          };
        }
      }

      // Last resort before declaring failure: route an English restatement of the request.
      //
      // The catalog is English and the embedding is scored against it, so a German request
      // lands a few hundredths under the 0.72 admission floor while meaning the same thing.
      // On 138 live queries this rescued 20 that the raw pass left empty (recall 87 -> 107,
      // 84 -> 97 at the capsule) with zero regressions — and every one of those gains came
      // from a query that had found NOTHING, which is why it sits here and not on the
      // healthy path. The whole thing costs p50 3.5s, which is also why it is not in the
      // turn's 2.5s prompt-assembly race: there it would time out into an empty capsule on
      // exactly the turns it exists to save.
      //
      // Nothing about the failure message below changes when this does not fire.
      // Not for a query the router already searched in English: the restatement would say the same
      // thing a second time, a classifier call later.
      if (effectiveOrchestration().routingRestatementRescue !== false && !resolution.routedQuery) {
        const rescue = await attemptRestatementRescue(raw, {
          resolve: (query) => resolveAgentRouting(query, {
            minConfidence,
            allowedAgents: ctx.allowedAgents,
            ...refusedExclusion,
            allowKeywordFallback: false,
          }),
          // Self-exclusion applies to the restatement too: a coordinator that routed to
          // itself would be handed back the agent the router just refused to offer.
          admitted: (candidate) => candidate.results.some((entry) => entry.name !== currentAgentName),
        });

        if (rescue) {
          const rescued = currentAgentName
            ? { ...rescue.resolution, results: rescue.resolution.results.filter((c) => c.name !== currentAgentName) }
            : rescue.resolution;
          const rescueMetadata = buildSemanticRoutingMetadata(rescued);
          logAudit("agent_routing_evaluated", {
            query: rescue.restatement,
            originalQuery: raw,
            restatementRescue: true,
            minConfidence,
            mode: rescued.mode,
            ...rescueMetadata,
            resultCount: rescued.results.length,
            weakCount: rescued.weakCandidates.length,
            gated: rescued.gated,
            topResult: rescued.results[0]?.name ?? null,
          }, { sessionId: ctx.sessionId, channel: "agent-routing" });

          const topAgent = rescued.results[0]!;
          const nextActionLine = isStrongRoutingMatch(topAgent)
            ? `${strongMatchPointer(topAgent.name, ctx)} Do NOT call search_agents again.`
            : `ℹ Best available match is ${topAgent.name} (${topAgent.confidence} confidence, score ${topAgent.score.toFixed(2)}) — review the candidate list below.`;
          return {
            success: true,
            output: `${nextActionLine}\n\n⚠ Original query "${raw}" matched no agents. Retried as "${rescue.restatement}" and found ${rescued.results.length} match(es):\n\n${rescued.results.map(formatRoutingCandidate).join("\n\n")}${circuitNote}${selfExclusionNote}`,
            metadata: {
              query: raw,
              restatementQuery: rescue.restatement,
              restatementRescue: true,
              minConfidence,
              routingMode: rescued.mode,
              ...rescueMetadata,
              resultCount: rescued.results.length,
              weakCount: rescued.weakCandidates.length,
              topResult: topAgent.name,
              topResultConfidence: topAgent.confidence,
              topResultScore: topAgent.score,
              suggestedFallbackAgents: rescued.results.slice(1, 4).map((candidate) => candidate.name),
            },
          };
        }
      }

      // Complete routing failure — auto-record a capability gap for self-improvement pipeline
      recordCapabilityGap({
        description: `No agent found for routing query: "${raw}"`,
        exampleInput: raw,
        sessionId: ctx.sessionId,
      }).catch(() => { /* self-improvement may be disabled */ });
      const shortenedNote = shortened
        ? ` (also tried shortened query "${shortened}" — also 0 matches)`
        : "";
      // "Nothing matched" and "nothing cleared the bar" are different answers, and only the
      // second one is usually true. The sub-floor scores are discarded before anyone sees
      // them, so this branch invites the model to invent a specialist while the right one
      // sits a few hundredths under the gate — measured: a German request put the correct
      // agent at 0.7115 against a 0.72 floor and produced exactly this message.
      //
      // Nothing is admitted here: these names are offered as information, the scores are
      // stated as below the bar, and the delegation stays the model's own decision.
      //
      // The bar named here is the SEMANTIC ADMISSION FLOOR, not `minConfidence`. Sub-floor
      // semantic scores are zeroed in computeHybridRoutingScore before minConfidence is ever
      // consulted, so 0.72 is the bar that actually applied whatever the caller asked for.
      // Naming the requested level instead would print "below the medium bar" next to a score
      // of 0.71, which is above medium's own 0.45 and reads as nonsense.
      const nearMissNote = effectiveOrchestration().surfaceRoutingNearMisses && resolution.nearMisses.length > 0
        ? `\n\nClosest matches, all below the ${SEMANTIC_AGENT_ROUTING_MIN_SCORE} semantic admission floor: `
          + `${resolution.nearMisses.map((entry) => `${entry.name} (${entry.score.toFixed(3)})`).join(", ")}. `
          + "If one of these plainly covers the request, delegate to it by name; a near miss is "
          + "common when the request is phrased in another language or unusually. Otherwise proceed as above."
        : "";
      return {
        success: true,
        output: `No agents matched "${raw}"${shortenedNote}.${semanticUnavailableNote} Do not call search_agents again for this turn. Delegate without an agentName so autonomous routing can bid on the original task, or use create_ephemeral_agent only if this is a brand-new capability not covered by ANY existing specialist.${circuitNote}${selfExclusionNote}${nearMissNote}`,
        metadata: {
          query: raw,
          minConfidence,
          routingMode: resolution.mode,
          ...semanticMetadata,
          resultCount: 0,
          weakCount: 0,
          topResult: null,
          trippedAgents: resolution.trippedAgents,
          excludedAgents: resolution.excludedAgents ?? [],
          // Recorded whether or not the note was shown, so the flag's effect is measurable
          // from the log rather than only from the model's behaviour.
          nearMisses: resolution.nearMisses,
          ...(shortened ? { shortenedQueryAttempted: shortened } : {}),
        },
      };
    }

    if (resolution.results.length === 0) {
      const topCandidates = resolution.weakCandidates.map((candidate) => `- ${candidate.name} (${candidate.confidence})`).join("\n");
      // Only weak candidates — record gap so the pipeline can design a better specialist
      recordCapabilityGap({
        description: `No agent met minimum confidence for routing query: "${raw}" (only low-confidence candidates)`,
        exampleInput: raw,
        sessionId: ctx.sessionId,
      }).catch(() => { /* self-improvement may be disabled */ });
      return {
        success: true,
        output: `No agents matched "${raw}" with ${minConfidence} confidence or better.${semanticUnavailableNote} Do not call search_agents again for this turn. Delegate without an agentName so autonomous routing can bid on the original task, delegate to a known coordinator, or use create_ephemeral_agent if this is a new capability.${circuitNote}${selfExclusionNote}\n\nTop weak candidates:\n${topCandidates}`,
        metadata: {
          query: raw,
          minConfidence,
          routingMode: resolution.mode,
          ...semanticMetadata,
          resultCount: 0,
          weakCount: resolution.weakCandidates.length,
          topResult: null,
          trippedAgents: resolution.trippedAgents,
          excludedAgents: resolution.excludedAgents ?? [],
        },
      };
    }

    const topAgent = resolution.results[0]!;
    const lowConfidenceWarning = resolution.allLowConfidence
      ? `\n⚠ LOW CONFIDENCE: No specialist found with medium+ confidence for this query. Consider using create_ephemeral_agent for a purpose-built agent, or ask the user to clarify the task before delegating.`
      : "";
    const resultSelfExclusionNote = selfExcluded && currentAgentName
      ? `\nℹ Self excluded from routing suggestions: ${currentAgentName}`
      : "";
    // I10: Only emit the assertive "NEXT ACTION: Call delegate_to_agent(<topAgent>)"
    // pointer when the top match is genuinely strong. Low-confidence top results
    // (or scores < 0.5) routinely surface bad agents — e.g. accessibility_tester
    // for "research news headlines" — and the imperative wording pushed weaker
    // models to delegate to the wrong specialist. For weak top results, present
    // the candidate list neutrally and let the LLM choose, including the option
    // to call list_agents or create_ephemeral_agent. The same holds for a top match
    // that cannot write the file format the query asks to have made: no candidate
    // could, or the reorder above would have put that one first.
    const nextActionLine = isStrongRoutingMatch(topAgent) && formatGate.topCanProduce
      ? `${strongMatchPointer(topAgent.name, ctx)} Do NOT call search_agents again.`
      : `ℹ Best available match is ${topAgent.name} (${topAgent.confidence} confidence, score ${topAgent.score.toFixed(2)}) — review the candidate list below and pick the most relevant agent, or use create_ephemeral_agent if none fit. Do NOT call search_agents again.`;
    return {
      success: true,
      output: `${nextActionLine}\n\nAgents matching "${raw}" [${resolution.mode} search, ${resolution.results.length} result(s)]:${semanticUnavailableNote}\n\n${resolution.results.map(formatRoutingCandidate).join("\n\n")}${lowConfidenceWarning}${circuitNote}${resultSelfExclusionNote}`,
      metadata: {
        query: raw,
        minConfidence,
        routingMode: resolution.mode,
        ...semanticMetadata,
        resultCount: resolution.results.length,
        weakCount: resolution.weakCandidates.length,
        topResult: topAgent.name,
        topResultConfidence: topAgent.confidence,
        topResultScore: topAgent.score,
        suggestedFallbackAgents: resolution.results.slice(1, 4).map((candidate) => candidate.name),
        trippedAgents: resolution.trippedAgents,
        excludedAgents: resolution.excludedAgents ?? [],
        ...formatGateMetadata,
      },
    };
  },
});

/**
 * The files the user handed over in this session: the attachments on its user messages. An
 * assistant message's attachments are what the swarm produced, not an input. A sub-agent's id
 * resolves to its root's. A session this process does not hold reads as no files, which leaves
 * the format ranking on: the guard is not lifted on what cannot be checked.
 */
export function sessionFilesInPlay(sessionId: string): FileInPlay[] {
  const session = getSession(deriveSharedSessionId(sessionId));
  if (!session) return [];
  const files: FileInPlay[] = [];
  for (const message of session.getHistory()) {
    if (message.role !== "user") continue;
    const attachments = message.metadata?.["attachments"];
    if (!Array.isArray(attachments)) continue;
    for (const attachment of attachments) {
      if (!attachment || typeof attachment !== "object") continue;
      const { filename, relativePath, contentType } = attachment as Record<string, unknown>;
      files.push({
        ...(typeof filename === "string" ? { filename } : {}),
        ...(typeof relativePath === "string" ? { relativePath } : {}),
        ...(typeof contentType === "string" ? { contentType } : {}),
      });
    }
  }
  return files;
}

// ─── search_tools ────────────────────────────────────────────────────────────
// Semantic search over the registered tool catalog. Keeps sub-agent context
// small: instead of printing the full tool list (which can exceed 50 KB when
// MCP surfaces are loaded), an agent can discover which tools are available
// for a specific sub-task without blowing up its context window.

registerTool({
  name: "search_tools",
  description: "Search available tools by semantic similarity to a task description. Returns the top-matching tool names and descriptions. Use this to discover which tools are available for a sub-task instead of relying on the static tool list in the system prompt. A tool you cannot call directly is marked: load it with load_tool, or delegate the task to an agent the mark names.",
  embeddingDescription: "find tools, discover capabilities, what tools can do X, which tool handles Y, tool catalog search, tool discovery",
  costHint: "low" as const,
  latencyHint: "low" as const,
  parameters: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description: "Natural-language description of what you want to do. The tool returns the most semantically similar registered tools.",
      },
      topN: {
        type: "number",
        description: "Maximum number of results to return. Defaults to 8.",
      },
    },
    required: ["query"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const query = String(args["query"] ?? "").trim();
    if (!query) {
      return { success: false, output: "", error: "query is required" };
    }
    const topN = Math.min(20, Math.max(1, Number(args["topN"] ?? 8)));

    // The stage's tool shows something only in a turn whose interface has a stage (agent/stage.ts).
    const staged = currentRequestContext()?.stage !== undefined;
    const handlers = getAllTools().filter((handler) => staged || handler.name !== STAGE_TOOL);
    if (handlers.length === 0) {
      return { success: true, output: "No tools are available in this context." };
    }

    // Single shared semantic-search path — uses the long-lived per-tool
    // embedding cache that warmToolEmbeddings populates, with a keyword
    // fallback when the embedding provider is unavailable.  Avoids the
    // earlier double-walk pattern (rerankToolsForTask + per-tool
    // computeQueryEmbedding) which re-embedded each tool's text via the
    // short-TTL query cache instead of the proper tool cache.
    const ranked = await searchToolsByEmbedding(query, topN, handlers);

    if (ranked.length === 0) {
      return {
        success: true,
        output: `No tools matched "${query}". Check that the required tools are in your tool list for this run.`,
        metadata: { query, resultCount: 0 },
      };
    }

    const mode = ranked[0]?.mode ?? "empty";
    // Every match is listed, whoever can call it: create_ephemeral_agent picks its grant from the
    // whole catalog (ephemeral-agent-factory.ts). The mark says what THIS caller can do with it.
    const reach = await toolReachMarks(ranked.map((r) => r.name), query, ctx);
    const lines = ranked.map((r) => `- **${r.name}**${reach.marks.get(r.name) ?? ""}: ${r.description}`);
    return {
      success: true,
      output: `Tools matching "${query}" (${ranked.length} result${ranked.length === 1 ? "" : "s"}, ${mode} mode):\n\n${lines.join("\n")}`,
      metadata: {
        query,
        resultCount: ranked.length,
        mode,
        topResult: ranked[0]?.name ?? null,
        ...(reach.loadable.length > 0 ? { loadableResults: reach.loadable } : {}),
        ...(reach.outOfReach.length > 0 ? { outOfReachResults: reach.outOfReach } : {}),
      },
    };
  },
});

/**
 * What the caller can do with each tool search_tools found, as a mark after its name: none for a
 * tool it holds, "load it with load_tool first" for one its turn can load (ToolContext.loadableTools),
 * and otherwise the agents that hold it. The search ranks the whole registry, and in
 * orchestration_only the orchestrator holds no file tool: handed list_files as a bare name it called
 * list_files, the tool grammar turned each call into list_capability_gaps({}), and the loop brake
 * ended the turn (E2E guards-list-files-on-a-file). A caller with no allowedTools is not scoped and
 * holds every tool, as before. A caller that cannot delegate is told only that the tool is not its own.
 */
async function toolReachMarks(
  toolNames: readonly string[],
  query: string,
  ctx: ToolContext,
): Promise<{ marks: Map<string, string>; loadable: string[]; outOfReach: string[] }> {
  const marks = new Map<string, string>();
  if (!ctx.allowedTools) return { marks, loadable: [], outOfReach: [] };
  const held = new Set(ctx.allowedTools);
  const loadableSet = new Set(ctx.loadableTools ?? []);
  const notHeld = toolNames.filter((name) => !held.has(name));
  const loadable = notHeld.filter((name) => loadableSet.has(name));
  const outOfReach = notHeld.filter((name) => !loadableSet.has(name));
  for (const name of loadable) marks.set(name, " (load it with load_tool first)");
  const holders = outOfReach.length > 0 && held.has("delegate_to_agent")
    ? await rankedToolHolders(outOfReach, query, ctx)
    : new Map<string, string[]>();
  for (const name of outOfReach) {
    const names = holders.get(name) ?? [];
    marks.set(name, names.length > 0
      ? ` (not in your tools; held by ${names.join(", ")} — delegate the task to one of them)`
      : " (not in your tools)");
  }
  return { marks, loadable, outOfReach };
}

/**
 * Per tool, up to three configured agents whose tools include it: those the caller may delegate to,
 * never the caller, and in the order search_agents' engine (resolveAgentRouting) ranks them for the
 * query, the ones it did not rank after them in config order. Agents routing will not offer (an
 * open circuit breaker, no usable tool) are left out. One routing pass serves every tool.
 */
async function rankedToolHolders(toolNames: readonly string[], query: string, ctx: ToolContext): Promise<Map<string, string[]>> {
  const caller = ctx.currentAgentName?.trim();
  const agents = Object.entries(getConfig().subAgents)
    .filter(([name]) => name !== caller && agentPermitted(ctx.allowedAgents, name));
  const holdersOf = new Map(toolNames.map((tool) => [
    tool,
    agents.filter(([, cfg]) => (cfg.tools ?? []).includes(tool)).map(([name]) => name),
  ] as const));
  const allHolders = [...new Set([...holdersOf.values()].flat())];
  if (allHolders.length === 0) return new Map();
  let order = allHolders;
  try {
    const resolution = await resolveAgentRouting(query, { allowedAgents: allHolders, minConfidence: "low", allowKeywordFallback: false });
    const notOffered = new Set([...resolution.trippedAgents, ...(resolution.toollessAgents ?? [])]);
    const ranked = [...resolution.results, ...resolution.weakCandidates].map((candidate) => candidate.name);
    order = [...new Set([...ranked, ...allHolders])].filter((name) => allHolders.includes(name) && !notOffered.has(name));
  } catch (err) {
    // The holders are named all the same, in config order: the mark is for the model, not a routing verdict.
    log.debug({ err }, "search_tools could not rank the agents holding a tool");
  }
  return new Map([...holdersOf].map(([tool, names]) => [tool, order.filter((name) => names.includes(name)).slice(0, 3)]));
}

// ─── load_tool ───────────────────────────────────────────────────────────────
// Companion to search_tools for the lean tool catalog (B37): when
// agents.performance.leanToolCatalog withholds the direct capability tools from
// the opening request, this pulls one back into the CURRENT turn so the model can
// call it on the next iteration.
//
// It cannot widen the turn beyond what the tool mode already permits — the
// loadable set is exactly the direct tools this mode would have offered anyway,
// so a delegate_only/orchestration_only turn can load nothing. The runtime does
// the actual widening when it sees `metadata.loadedTool`; this handler only
// validates and reports, so a stray call can never mutate the tool set on its own.

registerTool({
  name: "load_tool",
  description: "Load an available-but-not-yet-offered tool into the current turn so you can call it on your next step. Use after search_tools marks a tool loadable. Pass the exact tool name.",
  embeddingDescription: "load a tool, enable a tool, activate tool, add tool to this turn, make tool available",
  costHint: "low" as const,
  latencyHint: "low" as const,
  parameters: {
    type: "object" as const,
    properties: {
      name: {
        type: "string",
        description: "Exact name of the tool to load, as reported by search_tools.",
      },
    },
    required: ["name"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const name = String(args["name"] ?? "").trim();
    if (!name) return { success: false, output: "", error: "name is required" };

    // Lazy: default-tools reads the tool registry this module registers into,
    // so a static import would close a cycle.
    const { getLoadableDirectMainToolNames } = await import("../agent/default-tools.js");
    const loadable = getLoadableDirectMainToolNames();
    if (!loadable.includes(name)) {
      // Deliberately does not say whether the tool exists elsewhere — an
      // orchestrator cannot use this to probe past its tool mode.
      return {
        success: false,
        output: "",
        error: `"${name}" is not loadable in this turn. Use search_tools to find a loadable tool name.`,
      };
    }

    return {
      success: true,
      output: `Loaded "${name}". You can call it on your next step.`,
      metadata: { loadedTool: name },
    };
  },
});

/**
 * The provider for the delegation-language normalizer: a translate-and-tag micro-call on the
 * routing tier, issued twice per delegation (once in each of the two delegate tools).
 *
 * The fallback used to be getChatProvider() — the orchestrator's own instance, thinking ON — so
 * with no routing tier configured a "translate this task to English" call reasoned first. And no
 * routing tier is not the exotic case: getChatProviderForTier returns null for EVERY call while
 * a model preset is active (the dashboard Local ⇄ Claude switch), which is the deployment this
 * was measured in. Build instead from the caller's own merged model config with the routing
 * tier's controls laid over it, which is what every other verdict-shaped call site now does.
 *
 * "The caller's own merged config" here is agents.defaults.model with the active preset applied:
 * these tools run in the orchestrator's process on the orchestrator's turn, and the main
 * assistant has no model block of its own (agents.mainAssistant carries toolMode and
 * trustModelRouting only) — agents.defaults.model IS its configuration, the same input
 * getChatProvider() builds the orchestrator from.
 *
 * Exported for testing.
 */
export function delegationLanguageProvider(): ChatProvider {
  const config = getConfig();
  return getChatProviderForTier("routing")
    ?? createChatProvider({
      ...applyActiveModelPreset(config.agents.defaults.model, config),
      ...tierModelDefaults("routing"),
    });
}

/**
 * orchestration.normalizeDelegationToEnglish, for one delegated task: the English task plus an
 * output-language line, judged from the task and the user's own words. Fail-open: the original
 * task on any error.
 */
async function normalizeDelegatedTask(task: string, ctx: ToolContext): Promise<string> {
  const normalized = await normalizeDelegationTaskLanguage({
    task,
    provider: delegationLanguageProvider(),
    signal: ctx.signal,
    ...(ctx.turnUserWords ? { userWords: ctx.turnUserWords } : {}),
  });
  if (!normalized.changed) return task;
  logAudit("delegation_task_normalized_to_english", {
    sourceLanguage: normalized.sourceLanguage,
    outputLanguage: normalized.outputLanguage,
  }, { sessionId: ctx.sessionId, severity: "info" });
  return normalized.task;
}

// ─── delegate_to_agent ────────────────────────────────────────────────────────

/**
 * The tools a delegation's text names by their identifier that `agentName` does not hold and some
 * other configured agent does, by their full names. A bridged tool is named by its own name as
 * well: "pdf_stamp" names mcp__pdf__pdf_stamp. Empty for an agent that is not configured (an
 * ephemeral agent's grant is made for its task) and for words no agent holds as a tool. `ignore`
 * holds the swarm's own tools (delegating, discovery, memory, asking the user): "do not call
 * delegate_to_agent" names no capability another agent would bring to the step.
 */
export function toolsNamedButNotHeld(
  text: string,
  agentName: string,
  agents: Record<string, { tools?: string[] }>,
  ignore: ReadonlySet<string> = new Set(),
): string[] {
  const own = agents[agentName];
  if (!own) return [];
  const held = new Set(own.tools ?? []);
  const catalog = [...new Set(Object.values(agents).flatMap((cfg) => cfg.tools ?? []))].filter((tool) => !ignore.has(tool));
  // snake_case identifiers standing on their own: not inside a file name, a path or a longer word.
  const named = new Set(text.match(/(?<![\w./\\-])[a-z][a-z0-9]*(?:_{1,2}[a-z0-9]+)+(?![\w/\\-]|\.\w)/g) ?? []);
  const missing = new Set<string>();
  for (const name of named) {
    const tools = catalog.filter((tool) => tool === name || tool.endsWith(`__${name}`));
    if (tools.length === 0 || tools.some((tool) => held.has(tool))) continue;
    for (const tool of tools) missing.add(tool);
  }
  return [...missing];
}

/**
 * Hands a delegation back, before anything runs, when its text tells the agent to use tools that
 * agent does not hold and another agent does. In session 2e243cb6 the orchestrator gave mail_agent
 * "put the signature on the PDF with pdf_stamp, then send": mail_agent holds no PDF tool, attached
 * the unsigned original, sent it, and reported the PDF signed. A tool's name reads the same in
 * every language. Nothing ran, so this is no failed delegation: the caller gives the step that
 * needs the tool to an agent that holds it. A tool no reachable agent holds hands nothing back.
 */
async function namedToolsHandBack(agentName: string, text: string, ctx: ToolContext): Promise<ToolResult | null> {
  // Lazy: default-tools reads the tool registry this module registers into.
  const { ALWAYS_AVAILABLE_MAIN_TOOL_NAMES } = await import("../agent/default-tools.js");
  const { ORCHESTRATION_DISCOVERY_TOOL_NAMES } = await import("../agent/sub-agent-prompt-guidance.js");
  const swarmOwn = new Set([...ORCHESTRATION_DISCOVERY_TOOL_NAMES, ...ALWAYS_AVAILABLE_MAIN_TOOL_NAMES]);
  const missing = toolsNamedButNotHeld(text, agentName, getConfig().subAgents, swarmOwn);
  if (missing.length === 0) return null;
  const holders = await rankedToolHolders(missing, text, ctx);
  const reachable = missing.filter((tool) => (holders.get(tool) ?? []).length > 0);
  if (reachable.length === 0) return null;
  const lines = reachable.map((tool) => `${tool} (held by ${holders.get(tool)!.join(", ")})`);
  logAudit("guardrail_flagged", { type: "delegation_names_tools_not_held", agentName, tools: reachable }, { sessionId: ctx.sessionId, severity: "info" });
  return {
    success: false,
    output: "",
    error: `Not delegated, nothing ran: the task tells ${agentName} to use tools it does not hold: ${lines.join("; ")}. `
      + `Give the step that needs them to an agent that holds them, and ${agentName} only what its own tools can do.`,
    rejectedBeforeEffect: true,
    // No agentName: no agent ran, and the frames read one as the agent whose attempt failed.
    metadata: { delegationHandedBack: true, toolsNotHeld: reachable },
  };
}

registerTool({
  name: "delegate_to_agent",
  description: "Delegate a task to a specialized sub-agent. When agentName is omitted the swarm's autonomous bidding system selects the best specialist — prefer this for tasks where the right specialist is not obvious. Provide agentName only when you already know from prior context exactly which specialist to use.",
  parameters: {
    type: "object",
    properties: {
      agentName: {
        type: "string",
        description: "Name of the sub-agent to invoke. OPTIONAL — omit to let the swarm bidding system pick the best specialist automatically.",
      },
      task: {
        type: "string",
        description: "The task or question for the sub-agent to complete",
      },
      context: {
        type: "string",
        description: "Optional background context to provide to the sub-agent (e.g. data gathered so far)",
      },
      fallbackAgents: {
        type: "array",
        items: { type: "string" },
        description: "Optional ordered fallback agents to try automatically if the primary agent fails or returns a weak result.",
      },
      routingQuery: {
        type: "string",
        description: "Optional routing query used to auto-select fallback agents when the primary path fails.",
      },
      skillMatchThreshold: {
        type: "number",
        description: "Optional 0-1 threshold. If the best auto-selected specialist scores below this value, generate an ephemeral agent instead.",
      },
      deliverable: deliverableParameterSchema(),
    },
    required: ["task"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    // agentName is now optional — omitting it triggers undirected swarm bidding
    const requestedAgentName = args["agentName"] ? String(args["agentName"]).trim() : "";
    let task = deriveDelegationTask(args);
    // The task as the caller wrote it, for the tools it names (the English rewrite below may drop one).
    const namingText = task;
    // The excerpts of this turn's attachments, when this call is the runtime's own dispatch on a
    // turn directed to an agent: handed over beside the arguments, which are kept long after the
    // excerpts' own note is pruned (ToolContext.delegationDocuments). They go before the call's own
    // context, where they stood when they were part of it.
    const ownContext = args["context"] ? String(args["context"]) : undefined;
    const context = [ctx.delegationDocuments, ownContext].filter(Boolean).join("\n\n") || undefined;
    // Work internally in English: translate a non-English task to English for routing +
    // the sub-agent's work, carrying an output-language directive so the deliverable still
    // comes back in the language the user wants. Context evidence is left verbatim. Gated, fail-open.
    if (task && effectiveOrchestration().normalizeDelegationToEnglish) {
      task = await normalizeDelegatedTask(task, ctx);
    }
    const explicitFallbackAgents = Array.isArray(args["fallbackAgents"]) ? args["fallbackAgents"].map(String) : undefined;
    const routingQuery = args["routingQuery"] ? String(args["routingQuery"]) : undefined;
    const skillMatchThreshold = typeof args["skillMatchThreshold"] === "number" ? args["skillMatchThreshold"] : undefined;
    const taskTitle = resolveDelegationTaskTitle(args, task);

    if (!task) {
      return { success: false, output: "", error: "task is required" };
    }

    const rawAgentName = requestedAgentName || "";
    const primaryValidation = sanitizeDelegationAgentList(rawAgentName ? [rawAgentName] : undefined, ctx);
    const agentName = primaryValidation.valid[0] ?? "";

    // Enforce per-scene agent scope only when an explicit agent was requested
    if (primaryValidation.disallowed.length > 0) {
      return {
        success: false,
        output: "",
        error: `Agent '${primaryValidation.disallowed[0]}' is not permitted in this scene. Allowed agents: ${ctx.allowedAgents?.join(", ") ?? ""}`,
      };
    }

    if (primaryValidation.invalid.length > 0) {
      // Ignore unknown explicit agent names so the task can still recover via
      // fallback agents or normal routing.
    }

    const rawFallbackAgents = explicitFallbackAgents?.length
      ? explicitFallbackAgents
      : agentName === "swarm_maintainer"
        ? ["coder", "prompt_optimizer"].filter((candidate) => !ctx.allowedAgents || ctx.allowedAgents.includes(candidate))
        : undefined;
    const fallbackValidation = sanitizeDelegationAgentList(rawFallbackAgents, ctx);
    const fallbackAgents = fallbackValidation.valid.length > 0
      ? fallbackValidation.valid
      : undefined;

    if (agentName && !ctx.delegationQuotesRequest) {
      const handBack = await namedToolsHandBack(agentName, [namingText, ownContext ?? ""].join("\n"), ctx);
      if (handBack) return handBack;
    }

    const enrichedContext = agentName
      ? maybeEnrichServerDelegationContext(agentName, task, context)
      : context;

    return executeDelegationWithFallback({
      agentName,
      task,
      context: enrichedContext,
      fallbackAgents,
      routingQuery,
      skillMatchThreshold,
      taskTitle,
      deliverable: readDelegationDeliverable(args["deliverable"]),
    }, ctx);
  },
});

// ─── swarm_delegate ────────────────────────────────────────────────────────────
//
// Undirected delegation only — no agentName parameter. The swarm routing system
// (keyword + embedding + outcome-weighted bidding) always picks the specialist.
// Use this when you do not yet know which agent is best for the task, or when
// you want the swarm to self-select based on current availability and skill scores.
// Prefer delegate_to_agent only when you already know from context which exact
// specialist to invoke.

registerTool({
  name: "swarm_delegate",
  description: "Delegate a task to the swarm without naming a specific agent. The autonomous routing system (embedding match + outcome-weighted bidding) selects the best available specialist. Use this when the ideal specialist is not obvious — the swarm almost always picks better than an LLM guess at this point in the conversation. For tasks where you already know the exact right specialist from prior context, use delegate_to_agent instead.",
  parameters: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description: "The task or question for a specialist to complete. Write this as a clear, self-contained assignment — the routing system uses its full text to pick the agent.",
      },
      context: {
        type: "string",
        description: "Optional background context — prior findings, data already gathered, or constraints the specialist should know.",
      },
      routingQuery: {
        type: "string",
        description: "Optional override query used for routing. Defaults to the task text. Provide this when the task text contains a lot of detail that might obscure the core capability needed.",
      },
      skillMatchThreshold: {
        type: "number",
        description: "Optional 0–1 threshold. If the best-matched specialist scores below this value an ephemeral agent is synthesised instead. Defaults to the swarm's global threshold.",
      },
      deliverable: deliverableParameterSchema(),
    },
    required: ["task"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    let task = deriveDelegationTask(args);
    const context = args["context"] ? String(args["context"]) : undefined;
    // Work internally in English (same as the directed path): translate a non-English task
    // for routing + the sub-agent's work, with an output-language directive. Gated, fail-open.
    if (task && effectiveOrchestration().normalizeDelegationToEnglish) {
      task = await normalizeDelegatedTask(task, ctx);
    }
    const routingQuery = args["routingQuery"] ? String(args["routingQuery"]) : undefined;
    const skillMatchThreshold = typeof args["skillMatchThreshold"] === "number" ? args["skillMatchThreshold"] : undefined;
    const taskTitle = resolveDelegationTaskTitle(args, task);

    if (!task) {
      return { success: false, output: "", error: "task is required" };
    }

    // Undirected — no agentName — the routing system owns the choice.
    return executeDelegationWithFallback({
      task,
      context,
      routingQuery,
      skillMatchThreshold,
      taskTitle,
      deliverable: readDelegationDeliverable(args["deliverable"]),
    }, ctx);
  },
});

// ─── parallel_delegate ────────────────────────────────────────────────────────

/**
 * Normalize a delegation task body so two "slices" carrying the SAME underlying request
 * compare equal. Drops the source-sensitive SLICE markers, the generic per-slice focus
 * line, and the leading WEB-RESEARCH framing the source-sensitive rewrite prepends, then
 * collapses whitespace/case. Used only for redundancy detection — the original task text
 * is what actually runs.
 */
export function normalizeDelegationBodyForDedup(task: string): string {
  return String(task ?? "")
    .replace(/SOURCE-SENSITIVE DELEGATION[^\n:]*:/gi, "")
    .replace(/\bSLICE\s+\d+\s*\/\s*\d+\b/gi, "")
    .replace(/Focus for this slice[^\n]*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Collapse redundant parallel-delegate tasks: when the orchestrator fans out several tasks
 * that share the SAME normalized body+context, running them concurrently is pure waste — on
 * a single GPU it multiplies turn latency N× for one piece of work (audit 49372c7a: a turn
 * fanned out 4 "slices" each carrying the full original request + an identical generic focus,
 * differing only by a "SLICE n/4" marker and the routingQuery; all four redundantly
 * researched everything and the turn took ~17 min). Keeps the FIRST occurrence of each
 * distinct body+context and drops the rest. Only substantial bodies (>=120 normalized chars)
 * are eligible so trivially-short micro-tasks are never merged. Genuine decomposition
 * (distinct bodies) and intentional same-agent partitions with distinct text are untouched —
 * parallel_delegate is for DISTINCT work, so identical bodies are a mis-expression, not a plan.
 */
/** Word-token set of a normalized body, for near-duplicate comparison. */
function delegationBodyTokenSet(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter((token) => token.length > 0));
}

/**
 * Two normalized bodies are NEAR-duplicates when their containment overlap
 * (|A ∩ B| / |smaller set|) is >= 0.9. Containment (not Jaccard) so a copy that merely
 * dropped/added a word or two — the slow 35B paraphrases its own "identical" slices, e.g.
 * "and we can make a sync button" vs "and and make a sync button" (audit d20a9a5e) — still
 * collapses, while genuinely distinct sub-tasks (low overlap) are kept.
 */
function delegationBodiesAreNearDuplicate(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of small) if (large.has(token)) intersection += 1;
  return intersection / small.size >= 0.9;
}

/**
 * Whether two bodies are the same calculation with other values, which can differ in nothing else. One
 * figure makes no calculation: "at least 3 sources" and "at least 5", or "Part 1 of 4" and "Part 2 of 4"
 * before the same request, are one piece of research.
 */
function calculateWithOtherValues(one: string, other: string): boolean {
  const [a, b] = [one, other].map((normalized) => (normalized
    .replace(/^\(?\d{1,2}[.):]\s/, "")
    .replace(/(?<!\p{L})(?:part|slice|task|teil|aufgabe|abschnitt)\s*\d+(?:\s*(?:\/|of|von)\s*\d+)?/gu, "")
    .match(/\p{Nd}+(?:[.,]\p{Nd}+)*/gu) ?? []).sort());
  return a!.length > 1 && b!.length > 1 && a!.join(" ") !== b!.join(" ");
}

export function deduplicateRunnableDelegations<T extends { task: string; context?: string; agentName?: string; routingQuery?: string }>(
  tasks: T[],
): { kept: T[]; removed: number } {
  // Pass 1 — per-lane near-duplicate collapse. Lane = the explicit agent (routingQuery is
  // ignored once agentName is set), else the routingQuery that picks the specialist. Near-
  // identical bodies in the SAME lane are the same agent doing the same work -> collapse.
  // Identical bodies across DIFFERENT agents are preserved here: the source-sensitive cap
  // deliberately fans the canonical task to a RESEARCHER POOL for cross-check coverage.
  const keptTokensByLane = new Map<string, Array<{ tokens: Set<string>; body: string }>>();
  const laneKept: Array<{ spec: T; tokens: Set<string> | null }> = [];
  const calculations = new Set<string>();
  for (const taskSpec of tasks) {
    // Two offers calculated with one sentence differ in their figures alone, a word or two of thirty: the
    // second never ran, and the result did not say so. Only the same calculation is one too many.
    if (taskSpec.agentName?.trim() === CALCULATOR_AGENT) {
      const calculation = JSON.stringify([taskSpec.task.trim(), taskSpec.context?.trim() ?? ""]);
      if (calculations.has(calculation)) continue;
      calculations.add(calculation);
      laneKept.push({ spec: taskSpec, tokens: null });
      continue;
    }
    const body = normalizeDelegationBodyForDedup(taskSpec.task);
    if (body.length < 120) {
      laneKept.push({ spec: taskSpec, tokens: null }); // too short to confidently call redundant — keep
      continue;
    }
    const withContext = `${body} ${normalizeDelegationBodyForDedup(taskSpec.context ?? "")}`;
    const named = Boolean(taskSpec.agentName?.trim());
    const lane = named
      ? `@${taskSpec.agentName!.trim().toLowerCase()}`
      : `~${normalizeDelegationBodyForDedup(taskSpec.routingQuery ?? "")}`;
    const tokens = delegationBodyTokenSet(withContext);
    const laneTokens = keptTokensByLane.get(lane) ?? [];
    // A slice that names nobody may be a calculation too, and is routed to the calculator then.
    if (laneTokens.some((kept) => delegationBodiesAreNearDuplicate(tokens, kept.tokens) && (named || !calculateWithOtherValues(withContext, kept.body)))) {
      continue; // near-duplicate of an already-kept task in this lane
    }
    laneTokens.push({ tokens, body: withContext });
    keptTokensByLane.set(lane, laneTokens);
    laneKept.push({ spec: taskSpec, tokens });
  }
  // Pass 2 — drop COORDINATOR slices whose body near-duplicates a NON-coordinator slice. A
  // coordinator handed the identical canonical research task just re-spawns its own
  // researchers, compounding the tree on a single GPU (audit e2071dce: a researcher + coder +
  // mission_coordinator fan-out of one identical request → coordinators nested more
  // researchers → ~10 min). The researcher pool already covers the work; the coordinator copy
  // is pure redundant nesting. A group that is ALL coordinators is left untouched.
  const nonCoordinatorTokens = laneKept
    .filter((k) => k.tokens && !agentNameIsCoordinator(String(k.spec.agentName ?? "")))
    .map((k) => k.tokens as Set<string>);
  const kept = laneKept
    .filter((k) => {
      if (!k.tokens || !agentNameIsCoordinator(String(k.spec.agentName ?? ""))) return true;
      return !nonCoordinatorTokens.some((nt) => delegationBodiesAreNearDuplicate(k.tokens as Set<string>, nt));
    })
    .map((k) => k.spec);
  return { kept, removed: tasks.length - kept.length };
}

registerTool({
  name: "parallel_delegate",
  description: "Run multiple independent sub-agent tasks in parallel and collect all results. Use when the orchestrator needs outputs from 2–5 independent partitions. Repeating the same agent is allowed when each task is a distinct partition of the work. Returns all results concatenated with separators. "
    + "When the user sends a message while tasks run, it returns at once, PAUSED, with the tasks still running: call it with resume:true to collect them, with stop or drop for tasks the message makes unwanted and tell for a task that carries on differently.",
  parameters: {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            agentName: { type: "string", description: "Name of the sub-agent to invoke" },
            task: { type: "string", description: "Task description for this agent" },
            context: { type: "string", description: "Optional context to pass to this agent" },
            fallbackAgents: { type: "array", items: { type: "string" }, description: "Optional fallback agents for this task" },
            routingQuery: { type: "string", description: "Optional routing query for self-healing fallback selection" },
            skillMatchThreshold: { type: "number", description: "Optional 0-1 threshold for generating an ephemeral agent when no specialist matches strongly enough" },
            deliverable: deliverableParameterSchema(),
          },
          required: ["task"],
        },
        description: "Array of independent tasks to run in parallel (max 5)",
      },
      resume: { type: "boolean", description: "Collect the tasks of this run's call that PAUSED for the user's message, instead of starting new ones." },
      stop: { type: "array", items: { type: "string" }, description: "With resume: ids of running tasks to wrap up now, each keeping what it has." },
      drop: { type: "array", items: { type: "string" }, description: "With resume: ids of tasks the user no longer wants: cancelled, and their results discarded (files they wrote stay in the workspace)." },
      tell: tellParameterSchema("task"),
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    // A CALL THAT PAUSED FOR THE USER'S MESSAGE is collected, never started over
    // (agent/steering-checkpoint.ts): its tasks are still running. stop, drop or tell without tasks
    // can only mean it.
    const resuming = args["resume"] === true || (!Array.isArray(args["tasks"]) && (Array.isArray(args["stop"]) || Array.isArray(args["drop"]) || hasTell(args)));
    if (resuming) {
      const unit = takePausedFanOut(ctx.sessionId, "parallel_delegate");
      if (!unit?.resume) {
        return { success: false, output: "", error: "No parallel_delegate call of this run is paused, so there is nothing to resume. Call parallel_delegate with tasks to start new work." };
      }
      return (unit.resume as FanOutResume)(args, ctx);
    }
    const paused = peekPausedFanOut(ctx.sessionId, "parallel_delegate");
    if (paused) {
      return {
        success: false,
        output: "",
        error: `An earlier parallel_delegate call is paused with its tasks still running (${[...paused.members.values()].map((member) => `${member.id} ${member.label}`).join("; ")}). `
          + "Collect it first with parallel_delegate({resume:true}), with stop or drop for the tasks the user's message made unwanted or tell for one that carries on differently, then delegate new work in another call.",
      };
    }
    const tasks = Array.isArray(args["tasks"])
      ? (args["tasks"] as Array<{ agentName?: string; task: string; context?: string; fallbackAgents?: string[]; routingQuery?: string; skillMatchThreshold?: number; deliverable?: unknown }>)
      : [];

    if (tasks.length === 0) return { success: false, output: "", error: "tasks array must not be empty" };
    if (tasks.length > 5) return { success: false, output: "", error: "Maximum 5 parallel tasks allowed" };

    const normalizedTasks = tasks.map((taskSpec) => {
      const rawAgentName = taskSpec.agentName ? String(taskSpec.agentName).trim() : "";
      const primaryValidation = sanitizeDelegationAgentList(rawAgentName ? [rawAgentName] : undefined, ctx);
      if (primaryValidation.disallowed.length > 0) {
        return {
          error: `Agent '${primaryValidation.disallowed[0]}' is not permitted in this scene. Allowed: ${ctx.allowedAgents?.join(", ") ?? ""}`,
        };
      }
      if (primaryValidation.invalid.length > 0) {
        // Ignore unknown explicit agent names so the task can still recover via
        // fallback agents or normal routing.
      }

      const fallbackValidation = sanitizeDelegationAgentList(taskSpec.fallbackAgents, ctx);
      if (fallbackValidation.disallowed.length > 0) {
        return {
          error: `Agent '${fallbackValidation.disallowed[0]}' is not permitted in this scene. Allowed: ${ctx.allowedAgents?.join(", ") ?? ""}`,
        };
      }

      return {
        ...taskSpec,
        agentName: primaryValidation.valid[0],
        fallbackAgents: fallbackValidation.valid.length > 0 ? fallbackValidation.valid : undefined,
        deliverable: readDelegationDeliverable(taskSpec.deliverable),
      };
    });

    const normalizationError = normalizedTasks.find((taskSpec): taskSpec is { error: string } => "error" in taskSpec);
    if (normalizationError && normalizationError.error) {
      return { success: false, output: "", error: normalizationError.error };
    }

    const runnableTasks: Array<{
      agentName: string | undefined;
      task: string;
      context?: string;
      fallbackAgents: string[] | undefined;
      routingQuery?: string;
      skillMatchThreshold?: number;
      deliverable?: DelegationDeliverable;
    }> = [];
    for (const taskSpec of normalizedTasks) {
      if ("error" in taskSpec) {
        continue;
      }
      runnableTasks.push(taskSpec);
    }

    // Collapse redundant duplicate-body slices before dispatch (audit 49372c7a). Running
    // the SAME research task N× in parallel is pure waste and N×'s the turn on a single GPU.
    const { kept: dispatchTasks, removed: duplicatesRemoved } = deduplicateRunnableDelegations(runnableTasks);
    if (duplicatesRemoved > 0) {
      logAudit(
        "parallel_delegate_deduplicated",
        { requested: runnableTasks.length, dispatched: dispatchTasks.length, removed: duplicatesRemoved },
        { sessionId: ctx.sessionId, severity: "warn" },
      );
      // Smallest-sufficient-swarm feedback: a coordinator whose ENTIRE fan-out collapsed
      // to one task added no decomposition value this run — the request was a single
      // specialist's job reached through an expensive extra coordinator hop (audit
      // ce8e2128: mission_coordinator's only contribution was two IDENTICAL researcher
      // slices, 708s of overhead). Record a "partial" outcome for the coordinator so
      // outcome-weighted routing (computeOutcomeRoutingMultiplier, ±20% over ≥25 samples)
      // gradually prefers the direct specialist for this task class. Learning signal
      // only — no hard rule, and a partial dedup (3→2) still counts as real partitioning.
      if (dispatchTasks.length === 1 && runnableTasks.length > 1 && ctx.currentAgentName) {
        // Shared root — this is the deployment's routing history, not the caller's.
        const collapseAccount = recordAccount();
        appendOutcome(getConfig().workspacePath, {
          ts: new Date().toISOString(),
          agent: ctx.currentAgentName,
          task: (dispatchTasks[0]?.task ?? "").slice(0, 300),
          outcome: "partial",
          iterations: 0,
          totalTokens: 0,
          lesson: "parallel_delegate fan-out collapsed to ONE task (identical slices) — no decomposition value added; this request shape fits a single specialist directly",
          taskKeywords: extractTaskKeywords(dispatchTasks[0]?.task ?? ""),
          // For the account the delegation is for: under multi-user auth its task is shown to them only.
          ...(collapseAccount ? { account: collapseAccount } : {}),
        });
      }
    }

    logAudit(
      "parallel_delegate_started",
      { taskCount: dispatchTasks.length, agents: dispatchTasks.map((taskSpec) => taskSpec.agentName ?? "auto") },
      { sessionId: ctx.sessionId }
    );

    // The swarm state the slices record into, on the caller's context before any copy of it: each
    // slice runs on a copy of its own (startCheckpointMember), and a state first created there was
    // lost to the next call, whose same research then found nothing to reuse.
    ensureSwarmState(ctx, dispatchTasks[0]?.task ?? "parallel delegation");
    const delegatedCtx = withDelegationFanoutAllowance(
      ctx,
      dispatchTasks.map((taskSpec) => taskSpec.agentName),
      dispatchTasks.length,
    );
    const taskIds = allocateParallelTaskIds(delegatedCtx, dispatchTasks.length);
    // Write ownership among the slices, which all run at once (agent/sibling-write-ownership.ts,
    // orchestration.siblingWriteOwnership): a file one slice's task names, or that a running slice
    // wrote first, is refused to the others.
    const writeGroup = effectiveOrchestration().siblingWriteOwnership !== false && dispatchTasks.length > 1
      ? new SiblingWriteGroup("parallel_delegate", ctx.workspacePath)
      : null;

    // On a turn that needs outside facts, at most the first slice that works from handed text may be
    // redirected to gather them, and none when another slice can reach outside itself.
    const gatherSlice = batchEvidenceGatherPoint(ctx, dispatchTasks.map((taskSpec) => taskSpec.agentName));
    const runSlice = (taskSpec: typeof dispatchTasks[number], index: number, ctxOverride: ToolContext) =>
      runAsWriteSibling(
        writeGroup,
        `task_${index + 1}`,
        `task ${index + 1}${taskSpec.agentName ? ` (${taskSpec.agentName})` : ""}`,
        taskSpec.task,
        () => executeDelegationWithFallback({
          ...taskSpec,
          taskId: taskIds[index],
          taskTitle: summarizeText(taskSpec.task, 80),
          // Auto-allocated parallel id — let a later round reuse an earlier same-signature
          // slice's evidence instead of re-researching it.
          allowSignatureReuse: true,
        }, withTurnGatherRole(ctxOverride, index === gatherSlice)),
      );

    /**
     * The call's result from its slices' results, in task order. A slice the user dropped
     * (parallel_delegate `drop`), or asked to wrap up and that came back with nothing, delivered
     * nothing anyone asked for any more: it is named as such, counted neither a success nor a
     * failure, and its files, figures and failed calls are not carried up.
     */
    const orch = effectiveOrchestration();
    const aggregate = async (
      results: ToolResult[],
      endings: ReadonlyArray<"stop" | "drop" | undefined> = [],
      files: ReadonlyArray<readonly string[]> = [],
    ): Promise<ToolResult> => {
      const droppedAt = new Set(results.flatMap((result, index) =>
        endings[index] === "drop" || (endings[index] === "stop" && !result.success) ? [index] : []));
      const formatted = results.map((result, index) => {
        const label = dispatchTasks[index]?.agentName ?? `task_${index + 1}`;
        if (droppedAt.has(index)) {
          const ending = endings[index] === "drop"
            ? "dropped at the user's request; its result was discarded"
            : "wrapped up at the user's request before it had a usable result";
          return `**[${label}]** (${ending}${droppedFilesClause(files[index] ?? [])})`;
        }
        if (result.success) return `**[${label}]**:\n${result.output}`;
        return `**[${label}]** (failed): ${result.error ?? "unknown error"}`;
      });

      const succeeded = results.filter((result, index) => result.success && !droppedAt.has(index)).length;

      // Propagate each sub-task's produced artifacts to the parent turn. Single
      // delegate_to_agent and run_workflow already surface their delegate's
      // artifacts via metadata.artifacts (collectTurnArtifactAttachments recurses
      // into it); parallel_delegate previously dropped them. The cost: a fan-out
      // that actually BUILT a deliverable (e.g. backend_coder writing a full
      // multi-file WebApp) surfaced ZERO downloads on the final message AND every
      // artifact-aware honesty guard (auto-build "already built?", false-completion
      // banner) saw "0 produced" — so the turn shipped a research-only stub with no
      // sign of the built app (audit 411ed14f: iSAQB learn-platform built by
      // backend_coder, never surfaced). Aggregate them here.
      const aggregatedArtifacts: Record<string, unknown>[] = [];
      // Each slice's failed tool calls, failed slices included; every entry names its agent.
      const aggregatedToolFailures: unknown[] = [];
      // And the code each slice's run executed, so the coordinator's own figure check and the turn's
      // read the record a single delegate_to_agent hands back (agent/delegated-run-record.ts).
      const sliceExecutions = createFanOutExecutionRecords();
      for (const [index, result] of results.entries()) {
        if (droppedAt.has(index)) continue;
        sliceExecutions.add(result.metadata, dispatchTasks[index]?.agentName);
        const arts = result.metadata?.["artifacts"];
        if (Array.isArray(arts)) {
          for (const artifact of arts) {
            if (artifact && typeof artifact === "object") {
              aggregatedArtifacts.push(artifact as Record<string, unknown>);
            }
          }
        }
        const sliceToolFailures = result.metadata?.["specialistToolFailures"];
        if (Array.isArray(sliceToolFailures)) aggregatedToolFailures.push(...sliceToolFailures);
      }

      // DISAGREEMENT-AS-SIGNAL (orchestration.subAgentDisagreementVerify, default-off): when
      // ≥2 slices succeeded, a cheap routing-tier check flags contradictory outputs so the
      // orchestrator reconciles them in synthesis instead of silently merging. Fails open.
      let disagreementMarker: string | null = null;
      if (shouldCheckSubAgentDisagreement({ enabled: orch.subAgentDisagreementVerify === true, succeeded })) {
        const successfulOutputs = results
          .map((result, index) => ({ label: dispatchTasks[index]?.agentName ?? `task_${index + 1}`, text: result.output ?? "", success: result.success && !droppedAt.has(index) }))
          .filter((entry) => entry.success && entry.text.trim().length > 0)
          .map(({ label, text }) => ({ label, text }));
        disagreementMarker = await checkSubAgentDisagreement(successfulOutputs, delegatedCtx.signal, ctx.sessionId);
      }

      const baseOutput = formatted.join("\n\n---\n\n");
      return {
        // A call whose every slice the user dropped did what was asked of it.
        success: succeeded > 0 || (results.length > 0 && droppedAt.size === results.length),
        output: disagreementMarker ? `${disagreementMarker}\n\n${baseOutput}` : baseOutput,
        metadata: {
          taskCount: dispatchTasks.length,
          succeeded,
          failed: results.length - succeeded - droppedAt.size,
          ...(droppedAt.size > 0 ? { dropped: droppedAt.size } : {}),
          // ONE CALL, N DELEGATIONS. The turn counts a fan-out as a single delegation, so a plan
          // whose step dispatched three specialists in one call looked one-third done and
          // decidePlanContinuation told the model to redo steps that had already run. Reported the
          // way execute_plan reports its steps, so the turn's own accounting applies to each child
          // (agent/turn-tool-contribution.ts). Each carries the agents its slice's result named: a
          // slice that names no agent is routed, and the architect fallback may answer it with an
          // ephemeral agent, so who ran cannot be read from the turn's grant. A dropped slice
          // delivered nothing, and counts as no delegation.
          nestedCalls: results.map((result, index) => ({
            tool: "delegate_to_agent",
            success: result.success === true && !droppedAt.has(index),
            ...delegationAgentsOf(result.metadata),
          })),
          ...(disagreementMarker ? { subAgentDisagreement: true } : {}),
          ...(aggregatedArtifacts.length > 0 ? { artifacts: aggregatedArtifacts } : {}),
          ...(aggregatedToolFailures.length > 0 ? { specialistToolFailures: aggregatedToolFailures } : {}),
          ...sliceExecutions.metadata(),
          ...(duplicatesRemoved > 0 ? { requestedTaskCount: runnableTasks.length, duplicatesRemoved } : {}),
        },
      };
    };

    // QUORUM EARLY-SYNTHESIS (orchestration.quorumEarlySynthesis, default-off): return as
    // soon as ceil(quorumFraction * N) slices SUCCEED (+ a straggler grace window), aborting
    // the rest, instead of blocking on the slowest; never one that has asked a person. Default-off
    // path is the original Promise.all (wait-for-all), byte-for-byte.
    if (orch.quorumEarlySynthesis === true && dispatchTasks.length > 1) {
      const k = Math.max(1, Math.ceil((orch.quorumFraction ?? 0.6) * dispatchTasks.length));
      const results = await awaitQuorum<ToolResult>(
        dispatchTasks.map((taskSpec, index) => (signal: AbortSignal) =>
          runSlice(taskSpec, index, { ...delegatedCtx, signal })),
        {
          k,
          graceMs: orch.quorumStragglerGraceMs ?? 8000,
          isSuccess: (r) => r.success === true,
          onError: (err) => ({ success: false, output: "", error: String((err as { message?: string })?.message ?? err) }),
          onAbandon: () => ({ success: false, output: "", error: "abandoned: quorum of successful slices reached before this slice completed (partial evidence persisted to shared facts)" }),
          ...(delegatedCtx.signal ? { parentSignal: delegatedCtx.signal } : {}),
        },
      );
      return aggregate(results);
    }

    // Each slice as a member that can be paused for, wound down or dropped
    // (agent/steering-checkpoint.ts): a message from the user returns the call with the slices
    // still running, and the call that resumes it collects them.
    const members = dispatchTasks.map((taskSpec, index) => startCheckpointMember(
      taskIds[index] ?? `task_${index + 1}`,
      `${taskSpec.agentName ?? "routed"}: ${summarizeText(taskSpec.task, 100)}`,
      delegatedCtx,
      (memberCtx) => runSlice(taskSpec, index, memberCtx),
    ));
    const collect = async (callCtx: ToolContext): Promise<ToolResult> => {
      const watch = watchSteering(callCtx);
      let results: ToolResult[] | typeof STEERED;
      try {
        results = await untilSettledOrSteered(Promise.all(members.map((member) => member.promise)), watch);
      } finally {
        watch?.dispose();
      }
      if (results !== STEERED) {
        return aggregate(results, members.map((member) => member.ending), members.map((member) => filesWrittenBy(member.token)));
      }
      holdPausedFanOut(callCtx.sessionId, {
        tool: "parallel_delegate",
        members: new Map(members.map((member) => [member.id, member as CheckpointMember<unknown>])),
        pausedAt: Date.now(),
        resume: resumeParallel,
      });
      markSteeringAnnounced(callCtx);
      logAudit("steering_checkpoint", {
        tool: "parallel_delegate",
        running: members.filter((member) => !member.settled).length,
        finished: members.filter((member) => member.settled).length,
      }, { sessionId: callCtx.sessionId, severity: "info" });
      return fanOutPauseReport("parallel_delegate", members);
    };
    const resumeParallel: FanOutResume = async (resumeArgs, callCtx) => {
      const { stopped, dropped, unknown } = applyStopAndDrop(members, resumeArgs);
      // After stop and drop: a task this call ends is told nothing, and is not reported as missed.
      const tell = applyTell(members, resumeArgs);
      const known = new Set(members.map((member) => member.id));
      const notTold: string[] = [];
      for (const id of tell.missed) {
        if (stopped.includes(id) || dropped.includes(id)) continue;
        if (known.has(id) || id === "*" || id === "all") notTold.push(id);
        else if (!unknown.includes(id)) unknown.push(id);
      }
      logAudit("steering_checkpoint_resumed", { tool: "parallel_delegate", stopped: stopped.length, dropped: dropped.length, told: tell.told.length }, { sessionId: callCtx.sessionId, severity: "info" });
      const result = await collect(callCtx);
      const notes = [
        tellReportLine(tell.told, notTold, unreadNoteIds(members)),
        unknown.length > 0 ? `Ignored — no such task id: ${unknown.join(", ")}.` : "",
      ].filter(Boolean).join(" ");
      return notes ? { ...result, output: `${result.output}\n\n${notes}` } : result;
    };
    return collect(ctx);
  },
});
/** The account id a mission started by this call is stamped with, when its owner is an account. */
function missionOwnerAccount(ctx: ToolContext): { account?: string } {
  const owner = ctx.userId ? toolCallIdentity(ctx) : undefined;
  return owner?.account ? { account: owner.account } : {};
}
