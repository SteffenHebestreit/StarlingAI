/**
 * Sub-Agent Runner
 *
 * Executes a named sub-agent from config with its own model, system prompt, and
 * restricted tool set.  Called by the delegate_to_agent tool.
 *
 * Each sub-agent is isolated:
 *  - Fresh conversation history (no access to parent session)
 *  - Its own chat provider instance (potentially a different model/backend)
 *  - A restricted tool list derived from its config
 *  - Audit entries tagged with the parent session ID so tracing works
 */

import { correctWeekdays } from "./weekday-check.js";
import { createBrowserDeciderForRun, type DrivenStep } from "../decisions/browser-step.js";
import { decideWithReadout } from "../decisions/incumbent-readout.js";
import { layaConfigured } from "../decisions/laya-client.js";
import { FINDING_RELEVANT, GOAL_MET, RUN_DRIFTING } from "../decisions/points.js";
import fs from "node:fs";
// Named import: two local `path` bindings already exist in this module, and an
// unqualified `path` default import would shadow-warn against them.
import { resolve as resolvePath } from "node:path";
import { artifactConversationOf, artifactLastWriter, filesWrittenIn, noteArtifactWriter } from "./artifact-writers.js";
import { createHash } from "node:crypto";
import type { LLMMessage, LLMResponse, LLMToolDef, ChatProvider, CompletionCallOptions } from "../providers/lmstudio.js";
import { DeadlineAbort, estimatePromptTokensForRequest } from "../providers/lmstudio.js";
import { wireHeadSignature } from "../providers/prompt-head.js";
import { composeSubAgentMessages, trimSubAgentHistory } from "./sub-agent-history.js";
import { CONTINUE_CUT_ANSWER_INSTRUCTION, continueCutAnswer, cutByOutputCap } from "./answer-continuation.js";
import { createSubAgentHeadRewarm, type SubAgentHeadRewarm } from "./sub-agent-head-rewarm.js";
import { orderSubAgentTools } from "./sub-agent-tool-order.js";
import { bindRequestUserInput, HUMAN_WAIT_RECHECK_MS, trackHumanWaits } from "./user-input-broker.js";
import { isDeclinedByUser } from "./user-input.js";
import { getConfig } from "../config/loader.js";
import { turnSteeringManager } from "./turn-steering.js";
import { CALLER_NOTE_PREFIX, abandonPausedFanOuts, type CallerNotes } from "./steering-checkpoint.js";
import { nextRunStamp, rootSessionOf } from "./session-ids.js";
import { STEERING_PREFIX } from "./turn-boundary.js";
import { declinedTheFile, failedWriteTarget } from "./unwritten-file-claims.js";
import { createConcurrencyGate } from "../runtime/concurrency-gate.js";
import { currentEffortProfile, effectiveOrchestration, effectiveSubAgentTurnSloMs } from "../runtime/effort-context.js";
import { getToolsAsLLMDefs, executeTool, isAutoApprovingCallback, normalizeToolCall, toolCallIdentity, type ApprovalCallback, type ToolContext, type SwarmState, type ToolResult } from "../tools/registry.js";
import { isRequesterApprovalCallback, requesterApprovalCallback } from "../approval/routed.js";
import type { Identity } from "../runtime/accounts.js";
import { getToolTier, isToolAllowed, requiresApproval, requiresSandbox, ToolTier } from "../guardrails/tool-tiers.js";
import { isWantedDifferently } from "../guardrails/spoken-approval.js";
import {
  CALCULATION_NUDGE,
  CALCULATION_TOOL,
  CALCULATOR_AGENT,
  calculationServiceConnected,
  judgeCalculatedDraft,
} from "./calculation-guard.js";
import { calculationRunner, recheckFigures } from "./calculation-recheck.js";
import { calculatedIn, WEB_TABLE_FIRST, withoutLeftOutNote } from "./calculator.js";
import { delegationRanOnlyAgent } from "./directive-agent.js";
import { FigureLedger } from "./figure-ledger.js";
import {
  addFigureKeys,
  addArgumentFigureKeys,
  addArgumentIdentifierKeys,
  addReceivedFigureKeys,
  addReceivedIdentifierKeys,
  countUnbackedIdentifiers,
  argumentTexts,
  countUnobservedFigures,
  maskFiguresByKey,
  maskUnobservedFigures,
  namedFileSpans,
  numericDateForms,
  scriptInvocation,
  verbatimQuotedCodeSpans,
  verbatimQuotedCommandSpans,
  type FigureCheckSpan,
} from "./figure-provenance.js";
import {
  addExecutionRecord,
  capOutcomeForUnbackedFigures,
  createFanOutExecutionRecords,
  executionCountPhrase,
  executionShortfallPhrase,
  noExecutionCompleted,
  unbackedFiguresMasked,
  type DelegatedExecutionRecord,
  type MaskedDelegatedRun,
  withNoFileNote,
} from "./delegated-run-record.js";
import { scanOutput } from "../guardrails/output.js";
import {
  DIRECT_RUN_SHARE_NOTICE,
  readRelayMarker,
  relayableDelegationAnswer,
  RELAY_OFFER,
  RELAY_RESETTING_TOOLS,
  RELAY_UNAVAILABLE_CORRECTION,
  type RelayableDelegation,
} from "./sub-agent-relay.js";
import { neutralizeToolResultFraming } from "../guardrails/input.js";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { createCheckpoint, pauseCheckpoint, completeCheckpoint } from "../swarm/checkpoints.js";
import { withSpan, genAi } from "../observability/tracing.js";
import { runSubAgentInContainer } from "./container-runner.js";
import { agentRunRefusal, runCaller } from "./full-scope-agent-floor.js";
import { addedByPerson, userWordsBlockForRun, type TurnUserWords } from "./delegation-user-words.js";
import { frameUntrustedToolMessages, unframeUntrusted, untrustedFramingEnabled } from "../guardrails/untrusted-content.js";
import { attachedFilesBlock } from "./conversation-attachments.js";
import { looksLikeContainerLevelFailure, looksLikeModelTemplateArtifact, looksLikeProviderErrorEcho, looksLikeHallucinatedTruncationClaim } from "./container-failure.js";
import { WORKER_REGISTERED_TOOL_NAMES, missingContainerTools, formatMissingContainerToolsFailure } from "./container-tool-support.js";
import { agentCfgDomainTools, agentCfgGathersDirectly, agentCfgHasNoUsableTools, isBrowserTabViewToolName, isWebReachingToolName, taskNamesWebAddress } from "../tools/agent-routing.js";
import { reportedPageUrls } from "../tools/browser-page-report.js";
import { appendOutcome, computeAdaptiveSubAgentTimeoutMs, extractTaskKeywords } from "./outcomes.js";
import { recordAccount } from "../runtime/user-scope.js";
import { formatFlowMemoryGuidance } from "./flow-memory.js";
import { acquireSlot, releaseSlot, DEFAULT_CONCURRENCY } from "../swarm/concurrency.js";
import { applyActiveModelPreset, createChatProvider, getChatProviderForTier, providerChainRefusal, resolveProviderEndpoint, tierModelDefaults } from "../providers/index.js";
import { ModelEndpointRefusedError } from "../providers/endpoint-policy.js";
import { hasLlmBoundaryTransformers } from "../providers/llm-boundary.js";
import { loadTurnPlan } from "./turn-plan.js";
import { computerSessionManager } from "./computer-session.js";
import { browserSessionManager } from "./browser-session.js";
import {
  longRunningGenerationManager,
  longRunningActionForTier,
  DEFAULT_SOFT_THRESHOLD_MS,
  DEFAULT_SOFT_THRESHOLD_TOKENS,
} from "./long-running-generation.js";
import { currentEffortTier } from "../runtime/effort-context.js";
import {
  attachRequestSessionId,
  attachRequestOutcomeRun,
  currentIsEvalTraffic,
  currentRequestContext,
  runWithCallAttribution,
  runWithRequestContext,
} from "../runtime/request-context.js";
import {
  callNamesAnAddress,
  classifyCallReplay,
  classifyRunProgress,
  classifyWriteLoop,
  buildProgressJudgePrompt,
  isNovelToolOutcome,
  loopTargetOf,
  parseProgressVerdict,
  ARG_SIG_REPEAT_LIMIT,
  EMPTY_PROGRESS_SAMPLE,
  MIN_SUBSTANTIVE_OUTPUT_CHARS,
  PROGRESS_CHECK_INTERVAL_MS,
  type ProgressSample,
  type SemanticProgressResult,
} from "./progress-verifier.js";
import { formatScopedMemoryGuidance } from "../memory/service.js";
import { formatSkillGuidance } from "../skills/service.js";
import { graphMarkSessionRetrievalsUseful, graphMarkSessionRetrievalsUnhelpful } from "../memory/graph-service.js";
import { isSessionDegraded, registerWardenRunStop } from "./warden.js";
import { checkSiblingWrite } from "./sibling-write-ownership.js";
import { isRunInternalWithdrawalReason } from "./run-blocked-tool-reasons.js";
import { claimAgentMessages, readAllFacts, THIS_TURN_ONLY, type AgentMessageClaim } from "../swarm/memory.js";
import { recordRunFile } from "../swarm/run-writes.js";
import { sanitizeTranscriptContent } from "./sanitize-response.js";
import { failedCallText, truncateToolResult, extractKeyFacts, extractedFindingIsLowValue, readableBrowserAnswer, stripEditorialNotes } from "../tools/result-shaping.js";
import { ARTIFACT_PRODUCING_TOOLS, claimsWrittenFile, inferCompletedRunOutcome, OTHER_MACHINE_WRITING_TOOLS, parseFinalAnswerTag, type DelegationDeliverable } from "../tools/delegation-artifact-classification.js";
import { afterQuestion, callQuestion, fileName, fileQuestion, keepsDraft, picturesHandedOver, toolsNamedIn, type AskedAbout } from "./answer-question.js";
import { isScreenshot } from "./artifact-metadata.js";
import { namesFileWrittenSince } from "./artifact-path-repair.js";
import { coerceJsonArrayArg } from "../tools/json-arg-coercion.js";
import { linkedInsteadOfSsh, namesLinkedComputer } from "../tools/linked-computers.js";
import { clearWebTableSessionState } from "../tools/web-table-budget.js";
import { describeChain, findArithmeticMismatches, type ArithmeticMismatch } from "./arithmetic-check.js";
import { buildDynamicTurnGuidance } from "./intent-classifier.js";
import { looksLikeArtifactCreationRequest } from "./deliverable-intent.js";
import { shareFinding } from "../tools/memory.js";
import { buildCanonicalSourceSensitiveDelegationTask, deriveSourceSensitiveDelegationFocus } from "./source-sensitive-delegation.js";
import { looksLikeDegenerateRepetition, collapseRepeatedMarkdownSections } from "./text-dedup.js";
import {
  ORCHESTRATION_DISCOVERY_TOOL_NAMES,
  getEffectiveToolNames,
  buildTaskModeGuidance,
  isDirectRemoteCliTask,
  buildModelExecutionGuidance,
  isOrchestrationCapableRun,
  buildSubAgentToolInventory,
  buildSubAgentAgentDiscoveryGuidance,
  sanitizeSubAgentTask,
  dropUnaskedComfyUiRouteFromVideoTask,
  isStagedArtifactBuildRun,
  STAGED_BUILD_MIN_ITERATIONS,
  stagedBuildTaskChars,
  ownsResumeEvidence,
  holdsOneShotAssembler,
  buildStagedArtifactBuildGuidance,
  buildStagedBuildResumeGuidance,
  buildStagedBuildFirstStepInstruction,
  buildReadOnlyStreakCorrection,
  buildReadOnlyRepairCorrection,
  buildPageCheckCorrection,
  STAGED_BUILD_READ_ONLY_STREAK_LIMIT,
  buildReasoningBurnCorrection,
  REASONING_BURN_RETRY_LIMIT,
  ANNOUNCEMENT_NUDGE_LIMIT,
  STAGED_BUILD_TASK_CHAR_THRESHOLD,
  STAGED_BUILD_REQUIRED_TOOLS,
  UNFINISHED_STUB_MARKER,
} from "./sub-agent-prompt-guidance.js";
import { answerStaleAfterFileChange, toolOfCacheKey, UNREPORTED_FILE_CHANGE_TOOLS } from "./unreported-file-changes.js";
import { askedFor, countedByAnswer, LIVE_SERVICE_READS, newLookAfter, HOLDS_FOR_THE_MOMENT, RETRIED_SERVICE_CALLS, whateverTheLimit } from "./live-service-reads.js";
import { containedWorkspaceRealPath, generatedZoneRel, resolvePathWithinWorkspace, resolveWorkspaceWritePath } from "../tools/workspace-path.js";
import { buildArtifactTextPreview } from "../tools/artifact-preview.js";
import { checkBuiltPage } from "../tools/page-check.js";
import { mergeAgentModelOverride, applyEffortModelOverlay, applyStreamCapOverlay } from "./sub-agent-model-config.js";
import { resolveSynthesisReserveMs, resolveTurnBudgetMs, resolveTimeRemainingMs, DEADLINE_LIVENESS_RECHECK_MS, STREAM_HEARTBEAT_CHARS, shouldDeferDeadline } from "./sub-agent-turn-budget.js";
import {
  extractInfraFailureSignature,
  liveToolFamily,
  updateInfraFailureStreak,
  buildInfraFamilyBlockedMessage,
  INFRA_FAILURE_BLOCK_THRESHOLD,
  type InfraFailureStreak,
} from "./infra-failure.js";
import {
  PASSTHROUGH_DELEGATION_MIN_BYTES,
  truncateToolAuditText,
  looksLikeInterruptedEvidenceBoilerplate,
  extractUsefulInterruptedToolEvidence,
  buildInterruptedSubAgentOutput,
  resolveInterruptedEvidenceSnippets,
  looksLikeTimeoutLikeError,
  maybePreferWorkflowOutput,
  hasDeliverableArtifact,
  classifyInterruptedOutcome,
  buildArtifactCompletionOutput,
  stripHallucinatedToolTags,
  type SubAgentOutcome,
} from "./sub-agent-interruption.js";
import { PRODUCT, stateDirNames } from "../product/index.js";

// Re-export pure helpers that were extracted from this module so existing
// importers (and tests) of "../agent/sub-agent.js" keep working unchanged.
export {
  mergeAgentModelOverride,
  applyEffortModelOverlay,
  applyStreamCapOverlay,
  resolveAgentStreamCapMs,
  emitsWholeFileArtifacts,
  canWriteWorkspaceFiles,
} from "./sub-agent-model-config.js";
export { getEffectiveToolNames, compactAgentCatalogDescription } from "./sub-agent-prompt-guidance.js";
// Lazy-import clearSearchSessionState to avoid pulling in web.ts at module
// load time, which would re-register web_search/web_fetch and break tests
// that register their own mocks before importing this module.
let _clearSearchSessionState: ((sessionId: string) => void) | undefined;
async function getSearchCleanup(): Promise<(sessionId: string) => void> {
  if (!_clearSearchSessionState) {
    const web = await import("../tools/web.js");
    _clearSearchSessionState = web.clearSearchSessionState;
  }
  return _clearSearchSessionState;
}

const log = childLogger("agent:sub-agent");

const DEFAULT_MAX_ITERATIONS = 5;
// These thresholds are measured in *extracted* finding bytes — the length of
// what extractKeyFacts() distills and stores as a shared fact (≤ 600 chars each).
// This makes the cap measure actual stored knowledge density, not raw dump volume.
// With web_search capped at 14 calls × ~600 chars = ~8,400 chars max from search
// alone, the strip threshold (12,000) acts as an emergency brake for delegation
// chains rather than a normal research stopper.
const SUFFICIENT_EVIDENCE_NUDGE_BYTES = 4_000;    // ~7 extracted findings
const SUFFICIENT_EVIDENCE_TOOL_STRIP_BYTES = 12_000; // ~20 extracted findings
// Oversight (config.orchestration.oversight): max cheap routing-tier "is the goal
// already met?" checks per sub-agent run. Bounded so the oversight only trims the
// long over-fetch tail, never adds an unbounded series of extra model calls.
const OVERSIGHT_MAX_GOAL_CHECKS = 2;
const EVIDENCE_GATHERING_TOOL_NAMES = new Set([
  "delegate_to_agent",
  "parallel_delegate",
  "swarm_delegate",
  "run_task_graph",
  "web_search",
  "web_fetch",
  "browser_navigate",
  // Browser interaction tools require per-call approval; include them so they
  // are stripped when synthesis is forced and cannot hit the approval gate
  // after the agent already has sufficient evidence.
  "browser_click",
  "browser_type",
  "browser_select_option",
  "site_fill_credentials",
]);

/**
 * Cheap routing-tier oversight check: given the turn's acceptance criteria and
 * the evidence a worker agent has gathered SO FAR, is the goal already met well
 * enough to write the final answer now? Returns true ⇒ stop gathering and
 * finalize. Runs on model.tiers.routing (a small fast model), NOT the worker's
 * model, and only at evidence boundaries — so it trims the long over-fetch tail
 * without adding a parallel load on the main model. Any miss (no routing tier,
 * error, ambiguous reply) returns false, so the existing byte/time ladder still
 * applies; the oversight only ever ENDS work earlier, never prolongs it.
 */
/**
 * The semantic progress judge (orchestration.progressVerifierSemantic): is the run still moving
 * toward its objective? "on_track" may be Laya's alone, so the routing-tier call is then not waited
 * for; "drifting", which winds the run down, is always the routing tier's to say. Fail-open: anything
 * but a clear "drifting" is on track.
 */
export async function assessRunProgress(params: {
  objective: string;
  recentActivity: string;
  provider: ChatProvider;
  signal?: AbortSignal;
  sessionId?: string;
}): Promise<SemanticProgressResult> {
  const onTrack: SemanticProgressResult = { verdict: "on_track", reason: "on track" };
  try {
    const outcome = await decideWithReadout<SemanticProgressResult>({
      point: RUN_DRIFTING,
      state: { objective: params.objective.slice(0, 800), activity: params.recentActivity.slice(0, 1_600) },
      languageOf: params.objective,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      incumbent: async (decisionSignal) => {
        const response = await runWithCallAttribution({ callSite: "routing_tier", agentName: "progress_judge" }, () => params.provider.complete(
          buildProgressJudgePrompt({ objective: params.objective, recentActivity: params.recentActivity }),
          [],
          params.signal ? AbortSignal.any([params.signal, decisionSignal]) : decisionSignal,
        ));
        // A reply with no verdict in it is no answer: it defaults to on track, and is not counted.
        return /\{[\s\S]*\}/.test(response.content ?? "") ? parseProgressVerdict(response.content) : undefined;
      },
      toKey: (result) => result.verdict,
      fromKey: (key) => (key === "drifting"
        ? { verdict: "drifting", reason: "judged drifting" }
        : { verdict: "on_track", reason: "on track (decision layer)" }),
      // The verdict's 41 decoded tokens are the readout's biggest saving (E1: 647 of 1,830 ms).
      readout: { provider: params.provider, agentName: "progress_judge" },
    });
    return outcome.value ?? onTrack;
  } catch {
    return onTrack;
  }
}

export async function assessOversightGoalMet(
  acceptanceCriteria: string[],
  evidence: string,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<boolean> {
  if (acceptanceCriteria.length === 0) return false;
  const provider = getChatProviderForTier("routing");
  if (!provider && !layaConfigured()) return false;
  const system =
    "You are a swarm oversight checker. A worker agent is gathering evidence for a task. Given the task's "
    + "acceptance criteria and the evidence it has gathered SO FAR, decide whether the goal is ALREADY met well "
    + "enough to write the final answer now. Bias toward stopping: if the evidence already covers the criteria, the "
    + "worker should STOP gathering more. Reply with EXACTLY one word — DONE if the criteria are already satisfied, "
    + "or CONTINUE if a criterion is clearly not yet covered.";
  const user =
    "Acceptance criteria:\n"
    + acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")
    + "\n\nEvidence gathered so far:\n"
    + (evidence || "(none)").slice(0, 3_000);
  try {
    // Laya reads the criteria and the evidence clipped to its window; decisions/decide.ts says when
    // its answer replaces the routing tier's.
    const outcome = await decideWithReadout<boolean>({
      point: GOAL_MET,
      state: { criteria: acceptanceCriteria.slice(0, 12), evidence: (evidence || "(none)").slice(0, 2_400) },
      languageOf: acceptanceCriteria.join("\n"),
      ...(sessionId ? { sessionId } : {}),
      ...(signal ? { signal } : {}),
      incumbent: async (decisionSignal) => {
        if (!provider) return undefined;
        // Labelled like the other routing-tier verdicts: unlabelled, its provider row read as the
        // worker's own call (review of the thinking-off verdicts, D4).
        const res = await runWithCallAttribution({ callSite: "routing_tier", agentName: "goal_met_oversight" }, () => provider.complete(
          [{ role: "system", content: system }, { role: "user", content: user }],
          [],
          signal ? AbortSignal.any([signal, decisionSignal]) : decisionSignal,
        ));
        return (res.content ?? "").trim().toUpperCase().startsWith("DONE");
      },
      toKey: (done) => (done ? "done" : "continue"),
      fromKey: (key) => key === "done",
      readout: { provider, agentName: "goal_met_oversight" },
    });
    return outcome.value === true;
  } catch {
    return false;
  }
}

// Discovery/meta tools whose output is routing metadata about the SWARM, never
// evidence about the user's subject. Excluded from the useful-evidence snippet
// buffer and the auto-share pipeline (audit 1ac79471: a search_agents catalog
// dump was auto-shared as a "finding" and polluted sibling builders' context).
const ROUTING_METADATA_TOOL_NAMES = new Set([
  "search_agents",
  "list_agents",
  "search_workflows",
  "search_skills",
  "list_skills",
  "get_swarm_state",
  "recall_context",
  "read_shared_facts",
]);

// Fetch tools whose results are checked for productivity (cost-center 3): a 404,
// block, rate-limit, error page, or non-extractable PDF yields no evidence.
const FETCH_PRODUCTIVITY_TOOL_NAMES = new Set(["web_fetch", "url_inspect", "browser_navigate"]);
const NON_PRODUCTIVE_FETCH_STREAK_LIMIT = 4;
const NON_PRODUCTIVE_FETCH_RE = /could not be extracted|document-extraction service is unavailable|page not found|404 not found|\b403 forbidden\b|\b429\b|too many requests|access denied|rate.?limit|no content|empty (?:page|response)/i;

/**
 * A page address as the run's read set holds it: parsed (host case, default port) and without its
 * fragment, which is never sent. Text that is not a URL is kept as it is, minus the fragment.
 */
export function comparablePageUrl(url: string): string {
  const trimmed = url.trim();
  let text = trimmed;
  try {
    text = new URL(trimmed).href;
  } catch {
    // compared as given
  }
  const hash = text.indexOf("#");
  return hash < 0 ? text : text.slice(0, hash);
}

/**
 * The page a browser or fetch result showed a table on (comparablePageUrl form), or null. A browser
 * result is read by its structure: the accessibility snapshot's `table`/`grid` node and the page
 * address the browser reports, which is the page a click led to and where a redirect ended. A fetch
 * result has an HTML or Markdown table, at the URL it was asked for.
 */
export function pageShowingTable(tool: string, args: Record<string, unknown> | undefined, result: string): string | null {
  const browser = tool.startsWith("browser_") || tool.startsWith("mcp__playwright__");
  if (!browser && tool !== "web_fetch") return null;
  const table = browser
    ? /^\s*- (?:table|grid)\b/m.test(result)
    : /<table\b/i.test(result) || /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/m.test(result);
  if (!table) return null;
  const shown = browser ? /Page URL:\s*(\S+)/.exec(result)?.[1] : undefined;
  const url = shown ?? (typeof args?.["url"] === "string" ? args["url"] : undefined);
  return url ? comparablePageUrl(url) : null;
}

/**
 * Whether a web_table call may run after the evidence strip withdrew the gathering tools. web_table
 * is not a gathering tool (it reads no page without a table or a list), so the strip leaves it callable, and
 * a run told "write the final answer now" could fetch ten new pages with it. Computing over pages
 * the run has already read is exactly what it should do at that point: a call is allowed when it
 * computes (aggregates, where or group_by, or reads the open browser tab) and every URL it names is
 * one the run read (`readUrls`, comparablePageUrl form). Anything else is refused as the strip
 * refuses a gathering tool.
 */
export function webTableCallAllowedAfterEvidenceStrip(args: Record<string, unknown> | undefined, readUrls: ReadonlySet<string>): boolean {
  const given = (value: unknown): boolean => {
    if (value === undefined || value === null) return false;
    const coerced = coerceJsonArrayArg(value);
    if (Array.isArray(coerced)) return coerced.length > 0;
    return typeof coerced === "string" ? coerced.trim().length > 0 : true;
  };
  const tab = args?.["source"] === "tab";
  if (!tab && !given(args?.["aggregates"]) && !given(args?.["where"]) && !given(args?.["group_by"])) return false;
  const rawUrls = coerceJsonArrayArg(args?.["url"]);
  const urls = (Array.isArray(rawUrls) ? rawUrls : rawUrls === undefined || rawUrls === null || rawUrls === "" ? [] : [rawUrls])
    .filter((url): url is string => typeof url === "string" && url.trim().length > 0);
  if (tab) return urls.every((url) => readUrls.has(comparablePageUrl(url)));
  return urls.length > 0 && urls.every((url) => readUrls.has(comparablePageUrl(url)));
}

/**
 * Whether a call reads state that can change between two identical calls, so the consecutive-
 * duplicate cache may not answer it: a browser or computer tool, and web_table reading the browser
 * tab (source "tab"), whose page a click between two identical calls can change. That cache is
 * keyed by tool name and survives the click, so a browser_agent paging through a table with the
 * tab source would get page 1's computed lines back as page 2's. web_table over URLs reads the
 * same pages again and is still answered from the cache.
 */
export function readsLiveState(name: string, args: Record<string, unknown> | undefined): boolean {
  return isLiveStateTool(name) || (name === "web_table" && args?.["source"] === "tab");
}

/** True when a fetch result carried no usable content (cost-center 3, audit 5d51862f). */
export function fetchResultIsNonProductive(success: boolean, content: string): boolean {
  if (!success) return true;
  const head = content.slice(0, 600);
  if (NON_PRODUCTIVE_FETCH_RE.test(head)) return true;
  // A "successful" fetch that returned almost nothing is also non-productive.
  return content.trim().length < 80;
}

// Tools whose presence does NOT disqualify single-delegation passthrough:
// discovery, memory lookup, shared-fact reads, light bookkeeping. If the
// coordinator only ran these plus one substantial delegation, the delegation
// body is the work product.
const PASSTHROUGH_TRIVIAL_TOOL_NAMES = new Set([
  "search_agents",
  "search_workflows",
  "list_agents",
  "list_files",
  "workspace_search",
  "datetime_arithmetic",
  "memory_search",
  "memory_store",
  "memory_promote",
  "read_shared_facts",
  "share_finding",
  "get_swarm_state",
  "research_notes_read",
  "research_notes_summary",
]);

const PASSTHROUGH_DELEGATION_TOOL_NAMES = new Set([
  "delegate_to_agent",
  "parallel_delegate",
  "swarm_delegate",
  "run_task_graph",
  "run_workflow",
]);

const DELEGATE_TOOL_RESULT_PREFIX_RE = /^(Delegated result from|Parallel delegation completed|Task graph (?:completed|finished)|Workflow\s+\S+\s+\[)/i;

interface SingleDelegationPassthroughCandidate {
  output: string;
  delegationToolName: string;
  bytes: number;
  /** Inferred from the wrapper prefix; mirrored on the coordinator's outcome. */
  inferredOutcome: "success" | "partial" | "failure";
}

/** Detect whether the agent's tool history is "single substantial delegation
 * plus only trivial discovery/bookkeeping calls". Returns the full delegation
 * body when so, otherwise null. The caller is expected to surface the body
 * verbatim instead of running another synthesis LLM pass. */
function tryExtractSingleDelegationPassthrough(params: {
  history: readonly LLMMessage[];
  bytesByTool: ReadonlyMap<string, number>;
  toolNames: ReadonlyArray<string>;
}): SingleDelegationPassthroughCandidate | null {
  let chosenDelegationTool: string | null = null;
  let chosenDelegationBytes = 0;
  let substantialCount = 0;
  for (const [name, bytes] of params.bytesByTool.entries()) {
    if (!PASSTHROUGH_DELEGATION_TOOL_NAMES.has(name)) continue;
    if (bytes < PASSTHROUGH_DELEGATION_MIN_BYTES) continue;
    substantialCount += 1;
    if (bytes > chosenDelegationBytes) {
      chosenDelegationBytes = bytes;
      chosenDelegationTool = name;
    }
  }
  if (substantialCount !== 1 || !chosenDelegationTool) return null;

  for (const name of params.toolNames) {
    if (name === chosenDelegationTool) continue;
    if (PASSTHROUGH_TRIVIAL_TOOL_NAMES.has(name)) continue;
    // A non-trivial, non-chosen tool means the agent did real aggregation work
    // beyond a single delegation — passthrough would discard that work.
    return null;
  }

  for (let i = params.history.length - 1; i >= 0; i--) {
    const msg = params.history[i]!;
    if (msg.role !== "tool") continue;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content || content.length < PASSTHROUGH_DELEGATION_MIN_BYTES) continue;
    if (!DELEGATE_TOOL_RESULT_PREFIX_RE.test(content)) continue;

    let inferredOutcome: "success" | "partial" | "failure" = "success";
    if (/—\s*TASK FAILED|—\s*FAILED/i.test(content)) inferredOutcome = "failure";
    else if (/—\s*PARTIAL PROGRESS|—\s*PARTIAL/i.test(content)) inferredOutcome = "partial";

    return {
      output: content,
      delegationToolName: chosenDelegationTool,
      bytes: content.length,
      inferredOutcome,
    };
  }
  return null;
}

/** Return the FULL body of the most-recent substantial delegation tool result
 * in `history`, or null. Used by the timeout/interrupt path to surface the
 * actual delegated specialist's answer instead of a 900-char head snippet. */
function extractMostRecentSubstantialDelegationBody(
  history: readonly LLMMessage[],
  minBytes: number = PASSTHROUGH_DELEGATION_MIN_BYTES,
): { content: string; bytes: number } | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    if (msg.role !== "tool") continue;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content || content.length < minBytes) continue;
    if (!DELEGATE_TOOL_RESULT_PREFIX_RE.test(content)) continue;
    return { content, bytes: content.length };
  }
  return null;
}

/** Lever #2 (audit 1fd36e04): the most-recent COMPLETE (TASK COMPLETED — not
 * partial/failed) substantial delegation deliverable in `history`, or null.
 * Unlike tryExtractSingleDelegationPassthrough this does NOT require the
 * delegation to be the agent's ONLY substantial work: a coordinator that
 * gathered research AND THEN delegated the write to an author should relay the
 * author's finished deliverable at a terminal point instead of re-condensing it
 * with a rushed/timed-out final synthesis (audit 1fd36e04: a 17 KB content_writer
 * guide was re-written down to 9.7 KB at the coordinator's timeout). Restricted
 * to complete successes so partial/failed delegations still take the normal
 * partial-evidence path. */
export function tryExtractLatestCompleteDeliverable(
  history: readonly LLMMessage[],
  minBytes: number = PASSTHROUGH_DELEGATION_MIN_BYTES,
): { content: string; bytes: number } | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    if (msg.role !== "tool") continue;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content || content.length < minBytes) continue;
    if (!DELEGATE_TOOL_RESULT_PREFIX_RE.test(content)) continue;
    if (/—\s*TASK FAILED|—\s*FAILED|—\s*PARTIAL PROGRESS|—\s*PARTIAL/i.test(content)) continue;
    return { content, bytes: content.length };
  }
  return null;
}

function chooseConfiguredSubAgent(candidates: readonly string[]): string | undefined {
  const configuredAgents = getConfig().subAgents ?? {};
  return candidates.find((name) => name in configuredAgents);
}

function chooseConfiguredAllowedSubAgent(candidates: readonly string[], allowedAgents?: readonly string[]): string | undefined {
  const allowedSet = Array.isArray(allowedAgents) && allowedAgents.length > 0
    ? new Set(allowedAgents)
    : null;
  const configuredAgents = getConfig().subAgents ?? {};
  return candidates.find((name) => name in configuredAgents && (!allowedSet || allowedSet.has(name)));
}

function defaultSourceSensitiveFallbackAgents(agentName: string | undefined): string[] {
  return ["mission_coordinator", "researcher"]
    .filter((candidate) => candidate !== agentName)
    .filter((candidate) => chooseConfiguredSubAgent([candidate]) === candidate);
}

function buildSourceSensitiveChildTaskTitle(agentName: string | undefined, focus: string | undefined): string {
  const target = agentName?.trim() || "specialist";
  const compactFocus = focus?.replace(/\s+/g, " ").trim();
  const title = compactFocus
    ? `Source-sensitive ${target} task: ${compactFocus}`
    : `Source-sensitive ${target} task`;
  return title.length > 120 ? `${title.slice(0, 117)}...` : title;
}

type SubAgentRequiredResearchFallbackRoute = {
  toolName: "delegate_to_agent";
  label: string;
  args: Record<string, unknown>;
  /**
   * Mutable counter shared across all rewrite sites. Once the rewriter
   * has fired once, further discovery calls from the same agent within
   * the same run get blocked rather than re-rewritten — see
   * `enforceSubAgentRequiredResearchFallbackRouteOnToolCall`.
   *
   * Without this guard the coordinator that originally triggered
   * "no agents matched" loops on (search_agents → rewritten to
   * delegate_to_agent(parent_task) → swarm sees the parent's own
   * running task by signature and returns "Task is already running"),
   * which produces zero progress and burns ~5–10s of LLM time per
   * iteration before the budget runs out.
   */
  applyCount: { value: number };
};

function buildSubAgentRequiredResearchFallbackRoute(params: {
  task: string;
  agentName: string;
  allowedAgents?: readonly string[];
  effectiveToolNames?: readonly string[];
  excludedAgents?: readonly string[];
}): SubAgentRequiredResearchFallbackRoute | null {
  if (!(params.effectiveToolNames ?? []).includes("delegate_to_agent")) return null;

  const excludedAgents = new Set(params.excludedAgents ?? []);
  const preferredAgents = defaultSourceSensitiveFallbackAgents(params.agentName)
    .filter((candidate) => !excludedAgents.has(candidate))
    .filter((candidate) => chooseConfiguredAllowedSubAgent([candidate], params.allowedAgents) === candidate);
  const selectedAgent = preferredAgents[0];
  if (!selectedAgent && Array.isArray(params.allowedAgents) && params.allowedAgents.length > 0) {
    return null;
  }

  const fallbackAgents = preferredAgents.filter((candidate) => candidate !== selectedAgent);
  return {
    toolName: "delegate_to_agent",
    label: selectedAgent ?? "autonomous_routing",
    args: {
      ...(selectedAgent ? { agentName: selectedAgent } : {}),
      ...(fallbackAgents.length > 0 ? { fallbackAgents } : {}),
      task: params.task,
      taskTitle: buildSourceSensitiveChildTaskTitle(selectedAgent, "fallback after agent discovery no-match"),
    },
    applyCount: { value: 0 },
  };
}

function subAgentSearchAgentsReturnedNoMatch(result: ToolResult): boolean {
  const resultCount = typeof result.metadata?.["resultCount"] === "number"
    ? Number(result.metadata["resultCount"])
    : undefined;
  const topResult = typeof result.metadata?.["topResult"] === "string"
    ? String(result.metadata["topResult"]).trim()
    : "";
  if (resultCount === 0 && !topResult) return true;
  return /^No agents matched\b/i.test(result.output.trim());
}

function enforceSubAgentRequiredResearchFallbackRouteOnToolCall(
  toolCall: { name: string; arguments: Record<string, unknown> },
  route: SubAgentRequiredResearchFallbackRoute,
  subSessionId: string,
  agentName: string,
): boolean {
  const discoveryRetryTools = new Set(["search_agents", "list_agents", "search_workflows"]);
  if (!discoveryRetryTools.has(toolCall.name)) return false;

  // Hard cap: only rewrite the FIRST repeated discovery call. On subsequent
  // calls, leave the original tool name intact and let the per-tool cap for
  // search_agents/list_agents/search_workflows surface a structured refusal
  // that the model can act on without burning another LLM round-trip on a
  // guaranteed-no-op delegation.
  if (route.applyCount.value >= 1) {
    logAudit("sub_agent_tool_call", {
      agentName,
      tool: toolCall.name,
      phase: "recovered",
      reason: "required_research_discovery_retry_capped",
      rewriteApplyCount: route.applyCount.value,
    }, { sessionId: subSessionId, severity: "warn" });
    return false;
  }

  const originalTool = toolCall.name;
  toolCall.name = route.toolName;
  toolCall.arguments = { ...route.args };
  route.applyCount.value += 1;
  logAudit("sub_agent_tool_call", {
    agentName,
    tool: originalTool,
    phase: "recovered",
    reason: "required_research_discovery_retry_rewritten",
    rewrittenTo: route.toolName,
    recoveredAgentName: route.label,
  }, { sessionId: subSessionId, severity: "warn" });
  return true;
}

function withDefaultSourceSensitiveFallbackAgents(args: Record<string, unknown>): Record<string, unknown> {
  const agentName = typeof args["agentName"] === "string" ? String(args["agentName"]).trim() : undefined;
  if (!agentName) return args;
  const existingFallbacks = Array.isArray(args["fallbackAgents"])
    ? args["fallbackAgents"].map(String).filter(Boolean)
    : [];
  if (existingFallbacks.length > 0) return args;
  const fallbackAgents = defaultSourceSensitiveFallbackAgents(agentName);
  return fallbackAgents.length > 0 ? { ...args, fallbackAgents } : args;
}

// Built-in default: 2 (safe for single local GPU).
// Configurable at runtime via orchestration.maxParallelSlices in the gateway settings.
const DEFAULT_MAX_SOURCE_SENSITIVE_PARALLEL_SLICES = 2;

// Delegation tools that spawn one or more nested sub-agent turns (so they
// deepen the tree). create_ephemeral_agent only defines an agent — the
// subsequent delegate_to_agent is what actually nests — so it's excluded.
const DELEGATION_TOOL_NAMES = new Set([
  "delegate_to_agent",
  "parallel_delegate",
  "swarm_delegate",
  "run_task_graph",
]);
function isDelegationToolName(name: string): boolean {
  return DELEGATION_TOOL_NAMES.has(name);
}

/** A tool that runs another agent and hands back the record of the code that run executed
 *  (specialistExecutions, agent/delegated-run-record.ts). run_workflow's scenes and jobs run
 *  agents too, and now hand their records back; mission_coordinator and web_task_coordinator
 *  hold it. */
function receivesExecutionRecords(name: string): boolean {
  return isDelegationToolName(name) || name === "create_ephemeral_agent" || name === "run_workflow";
}

// How many `sub:` hops deep this session is. The orchestrator is depth 0; its
// direct sub-agents are depth 1; their sub-agents depth 2; and so on (mirrors
// the `deriveRootSessionId` walker). Used to bound the delegation tree.
function delegationDepthFromSessionId(sessionId: string): number {
  let depth = 0;
  let current = sessionId;
  while (current.startsWith("sub:")) {
    depth += 1;
    current = current.slice("sub:".length);
  }
  return depth;
}

// True once an ancestor has already fanned this task into source-sensitive
// cross-check slices (the task arrives pre-wrapped as "…DELEGATION SLICE i/N").
// Both delegation builders only emit the SLICE label when they fanned out, so a
// single canonical hand-off ("…DELEGATION:" with no SLICE) is not treated as a
// prior fan-out.
function wasAlreadySlicedUpstream(parentTask: string): boolean {
  return parentTask.includes("SOURCE-SENSITIVE DELEGATION SLICE");
}

function enforceSourceSensitivePreEvidenceDelegation(
  toolCall: { name: string; arguments: Record<string, unknown> },
  parentTask: string,
  subSessionId: string,
  agentName: string,
): void {
  // Pre-evidence source-sensitive enforcement rewrites every parallel slice to
  // the SAME canonical parent task, so a SECOND fan-out only produces identical
  // copies. The first layer to fan out (orchestrator or a single coordinator)
  // keeps its configured cross-check slices; if THIS task already arrived sliced
  // from upstream, re-slicing here just compounds the tree 2→4→8 and blows the
  // turn budget — so collapse to a single canonical delegation instead.
  const isNested = wasAlreadySlicedUpstream(parentTask);
  const originalArgs = toolCall.arguments ?? {};
  let nextArgs: Record<string, unknown> | null = null;

  if (toolCall.name === "delegate_to_agent" || toolCall.name === "swarm_delegate" || toolCall.name === "create_ephemeral_agent") {
    const originalTask = typeof originalArgs["task"] === "string" ? String(originalArgs["task"]) : "";
    const focus = deriveSourceSensitiveDelegationFocus(originalTask, parentTask);
    const delegatedAgentName = typeof originalArgs["agentName"] === "string" ? String(originalArgs["agentName"]).trim() : undefined;
    nextArgs = withDefaultSourceSensitiveFallbackAgents({
      ...originalArgs,
      task: buildCanonicalSourceSensitiveDelegationTask(parentTask, undefined, focus),
      taskTitle: buildSourceSensitiveChildTaskTitle(delegatedAgentName, focus),
    });
    delete nextArgs["context"];
  } else if (toolCall.name === "parallel_delegate") {
    const rawTasks = Array.isArray(originalArgs["tasks"])
      ? originalArgs["tasks"].filter((taskSpec): taskSpec is Record<string, unknown> => Boolean(taskSpec) && typeof taskSpec === "object")
      : [];
    if (rawTasks.length > 0) {
      const sliceCap = isNested
        ? 1
        : (effectiveOrchestration().maxParallelSlices ?? DEFAULT_MAX_SOURCE_SENSITIVE_PARALLEL_SLICES);
      const cappedTasks = rawTasks.slice(0, sliceCap);
      if (rawTasks.length > cappedTasks.length) {
        logAudit(
          "sub_agent_tool_call",
          {
            agentName,
            tool: "parallel_delegate",
            phase: "recovered",
            reason: isNested ? "source_sensitive_nested_parallel_collapsed" : "source_sensitive_parallel_slice_cap",
            originalTaskCount: rawTasks.length,
            cappedTaskCount: cappedTasks.length,
          },
          { sessionId: subSessionId, severity: isNested ? "warn" : "info" },
        );
      }
      nextArgs = {
        ...originalArgs,
        tasks: cappedTasks.map((taskSpec, index) => {
          const originalTask = typeof taskSpec["task"] === "string" ? String(taskSpec["task"]) : "";
          const focus = deriveSourceSensitiveDelegationFocus(originalTask, parentTask);
          const nextTask = withDefaultSourceSensitiveFallbackAgents({
            ...taskSpec,
            task: buildCanonicalSourceSensitiveDelegationTask(
              parentTask,
              cappedTasks.length > 1 ? `SLICE ${index + 1}/${cappedTasks.length}` : undefined,
              focus,
            ),
          });
          delete nextTask["context"];
          return nextTask;
        }),
      };
    }
  } else if (toolCall.name === "run_task_graph") {
    const rawNodes = Array.isArray(originalArgs["nodes"])
      ? originalArgs["nodes"].filter((node): node is Record<string, unknown> => Boolean(node) && typeof node === "object")
      : [];
    if (rawNodes.length > 0) {
      nextArgs = {
        ...originalArgs,
        objective: parentTask,
        nodes: rawNodes.map((node, index) => {
          const originalTask = typeof node["task"] === "string" ? String(node["task"]) : "";
          const focus = deriveSourceSensitiveDelegationFocus(originalTask, parentTask);
          const nextNode = withDefaultSourceSensitiveFallbackAgents({
            ...node,
            task: buildCanonicalSourceSensitiveDelegationTask(parentTask, `GRAPH NODE ${index + 1}/${rawNodes.length}`, focus),
          });
          delete nextNode["context"];
          return nextNode;
        }),
      };
    }
  }

  if (!nextArgs || JSON.stringify(nextArgs) === JSON.stringify(originalArgs)) return;
  toolCall.arguments = nextArgs;
  logAudit("sub_agent_tool_call", {
    agentName,
    tool: toolCall.name,
    phase: "recovered",
    reason: "source_sensitive_pre_evidence_parent_task_enforced",
  }, { sessionId: subSessionId, severity: "info" });
}

function deriveRootSessionId(sessionId: string): string {
  return rootSessionOf(sessionId);
}

function hashSharedFindingKey(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Claim the peer messages addressed to this agent for one run (A2A, send_agent_message), and
 * render them for its first user turn. Never throws: a swarm bus or Redis that is down leaves the
 * run without peer messages, as before. Started with the run's other setup lookups.
 */
async function claimPeerMessagesForRun(
  subSessionId: string,
  agentName: string,
  effectiveTurnTimeoutMs: number | undefined,
): Promise<{ claim: AgentMessageClaim | null; context: string }> {
  try {
    // Read from the ROOT session bucket the WRITE side targets: send_agent_message writes via
    // deriveSharedSessionId(ctx.sessionId) (→ root), so draining the per-run CHILD subSessionId
    // here found nothing and peer messages were silently lost. deriveRootSessionId is identical
    // to that write-side derivation, so read and write now hit the same bucket.
    // ADR-003 deferred ack: the claim is held open and acknowledged only when this
    // run records a success/partial outcome — a crashed or failed run leaves the
    // messages pending, so they redeliver instead of being silently lost.
    // Visibility scales with THIS run's budget (2×, capped at 30 min): the claim is
    // held for the whole run, and a static window shorter than the run would let a
    // concurrent same-agent claim re-deliver (duplicate injection) and eventually
    // dead-letter messages a healthy run is still processing.
    const messageVisibilityMs = effectiveTurnTimeoutMs && effectiveTurnTimeoutMs > 0
      ? Math.max(120_000, Math.min(2 * effectiveTurnTimeoutMs, 1_800_000))
      : 1_800_000; // "unbound" agents get the cap
    const claim = await claimAgentMessages(deriveRootSessionId(subSessionId), agentName, { visibilityMs: messageVisibilityMs });
    const pending = claim.messages;
    if (pending.length === 0) return { claim, context: "" };
    logAudit("a2a_messages_delivered", {
      agentName,
      count: pending.length,
      fromAgents: [...new Set(pending.map((m) => m.fromAgent))],
    }, { sessionId: subSessionId, severity: "info", channel: "swarm" });
    return {
      claim,
      context: `\n\n## Pending messages from peer agents\n${pending
        .map((m) => {
          // Sanitize message content to prevent prompt injection from peer agents
          const safeContent = sanitizeTranscriptContent("user", m.content, false);
          return `From ${m.fromAgent} [${m.ts}]: ${safeContent}`;
        })
        .join("\n---\n")}`,
    };
  } catch (err) {
    log.debug({ err, agentName }, "Failed to consume A2A messages — swarm bus or Redis may be unavailable");
    return { claim: null, context: "" };
  }
}

async function formatSharedFactsContext(sessionId: string, maxChars = 2_400): Promise<{ content: string; signature: string }> {
  try {
    const facts = await readAllFacts(deriveRootSessionId(sessionId));
    const entries = Object.entries(facts)
      .filter(([, value]) => value.trim().length > 0)
      .sort(([left], [right]) => left.localeCompare(right));
    const signature = entries.map(([key, value]) => `${key}:${value}`).join("\n");
    if (entries.length === 0) return { content: "", signature };

    const lines: string[] = [];
    let usedChars = 0;
    for (const [key, value] of entries) {
      const line = `- ${key}: ${value.replace(/\s+/g, " ").trim()}`;
      if (usedChars + line.length > maxChars && lines.length > 0) break;
      lines.push(line.length > maxChars ? `${line.slice(0, maxChars - 3)}...` : line);
      usedChars += line.length;
      if (lines.length >= 12) break;
    }

    return {
      content: [
        "## Shared findings snapshot",
        "Use these before calling more tools. Do not duplicate work already captured here; verify any remaining assumptions against evidence before drafting.",
        ...lines,
      ].join("\n"),
      signature,
    };
  } catch (err) {
    log.debug({ err, sessionId }, "Failed to read shared facts snapshot");
    return { content: "", signature: "" };
  }
}

/** How much of the run's context a facts-first synthesis keeps: a whole rest-of-plan block (8 steps, ~2 KB) fits. */
const FACTS_FIRST_CONTEXT_MAX_CHARS = 2_400;

/** Said to a facts-first synthesis only when the run had a context (see buildFactsFirstSynthesisMessages). */
const FACTS_FIRST_OWN_STEP_RULE =
  "If the context gives parts of the work to other steps, answer only your own step: do not do their part, and do not report it as missing. ";

/**
 * Build the facts-first synthesis prompt: the user's TASK plus the CURATED
 * FINDINGS already gathered this run, instead of the ~20K-token raw history the
 * slow 35B chokes on (audit 1dc806bf: researchers gathered 13-16 findings then
 * "produced no final response").
 *
 * `context` is the run's own context, which this prompt replaced along with the history. A plan
 * step's context is the rest of the plan ("do only your STEP"), while its task names the whole turn's
 * objective and acceptance criteria. In session 16e82a27 a researcher kept to its step through every
 * tool round, then its synthesis, shown the objective and the user's "Erstelle dann eine WebApp"
 * without the rest of the plan, wrote the web app itself: 171 s and 8,000 tokens, cut off at the cap,
 * while content_writer's step built the real one. That synthesis, replayed 10 times per prompt, kept
 * to its step 0/10 times without the context, 4/10 with it ahead of the task (as the run's first
 * message has it), 16/20 with it after the findings, right before the closing line, and 10/10 with
 * that and the own-step sentence in the system head, which this builds; the clean answers took
 * about 50 s. The sentence is only said when there is a context, so a run without one gets the
 * prompt it always had. Pure + exported for tests.
 */
export function buildFactsFirstSynthesisMessages(task: string, curatedFindings: string, context?: string): LLMMessage[] {
  const ctx = context?.trim() ?? "";
  const clipped = ctx.length > FACTS_FIRST_CONTEXT_MAX_CHARS
    ? `${ctx.slice(0, FACTS_FIRST_CONTEXT_MAX_CHARS)}\n…(context clipped)`
    : ctx;
  return [
    {
      role: "system",
      content:
        "You are writing the FINAL answer for the task below. You are given CURATED FINDINGS already gathered and verified during this run. "
        + "Write the complete, well-structured final answer NOW from those findings. "
        + (clipped ? FACTS_FIRST_OWN_STEP_RULE : "")
        + "Include every concrete fact, name, number, spec, price, and source URL the findings contain; never invent anything not present, and mark anything the findings did not establish as unverified. "
        // Anti-conflation: a weak model mixes specs across components — e.g. a run
        // that gathered an ANALOG microphone's specs AND a separate chip's I2S
        // interface concluded the microphone was "I2S/digital" (audit: IM73A135V01).
        + "Attribute every spec to the exact component the findings tie it to; never carry a spec from one component over to another. "
        + "Do NOT call any tools. Do NOT mention deadlines or these instructions. Write it in the language the user asked "
        + "for, otherwise in the language of the user's own words quoted with the task, otherwise in the task's language.",
    },
    {
      role: "user",
      content:
        `TASK:\n${task.trim()}\n\n`
        + `CURATED FINDINGS (already gathered + verified this run — your source material):\n${curatedFindings}\n\n`
        + (clipped ? `Context:\n${clipped}\n\n` : "")
        + "Write the complete final answer now.",
    },
  ];
}

// Returns null when the finding is skipped (too short, duplicate, or boilerplate);
// otherwise the heuristic `extracted` text IMMEDIATELY plus a `stored` promise that
// settles to the text actually written to shared facts (or null: nothing relevant,
// or the store failed). The caller counts `extracted.length` toward
// cumulativeUsefulEvidenceBytes provisionally and corrects it when `stored`
// settles, so the evidence cap tracks stored knowledge density rather than raw
// tool output volume — see the split below.
/**
 * LLM distillation pass for the auto-share path. Given the sub-agent's OBJECTIVE
 * ("what we're looking for") and the raw content a tool returned, extract ONLY the
 * objective-relevant facts/figures/dates/prices and their source URLs as a compact
 * bullet list — dropping navigation, login/cookie boilerplate, and anything off-topic.
 * Returns the distilled text, "" when nothing relevant was found, or null on
 * failure/abort (caller then keeps the heuristic extract — never drops evidence).
 * One short model call; gated + bounded by the caller.
 */
/**
 * The distillation call's own clock. It runs inside the researcher's sequential tool loop with
 * the run's deadline deliberately EXCLUDED (that deadline must not abort tool work), so without a
 * bound of its own the only ceiling was the provider's 905 s hard timeout — measured at 193 s for
 * one call on the deployed model with thinking on, and its output is discarded when late anyway.
 * A TOKEN cap is the wrong bound: measured, `max_tokens: 300` returned finish_reason "length" with
 * empty content, which the caller reads as "nothing relevant" and DELETES the finding. A time
 * bound degrades to the heuristic extract instead — evidence is never lost. Generous on purpose:
 * on the (non-thinking) routing tier the call takes about a second.
 *
 * It measures the call, not its place in a queue: the call waits for one of distillGate's slots
 * first, at most this long again.
 */
export const DISTILL_CALL_DEADLINE_MS = 60_000;

/**
 * The distillations in flight in this process (orchestration.distillSharedFactsMaxConcurrent). The
 * model behind them has few slots; eight calls at once on four of them left the second half waiting on
 * the server until their clock ran out (lab 2026-12-17: 35 of 36 calls past the fourth waited there).
 */
const distillGate = createConcurrencyGate(4);

/**
 * Whether the extraction thinks: agents.defaults.model.tierReasoningEffort.distillation set to an effort
 * other than "none" (providers/index.ts tierModelDefaults gives the controls). Measured on Qwen4 at
 * "high": 13.7 s median per call, 31.9 s the slowest of 40, well inside the deadline above.
 */
export function distillationThinks(defaultModel: { tierReasoningEffort?: { distillation?: string } }): boolean {
  const effort = defaultModel.tierReasoningEffort?.distillation;
  return Boolean(effort && effort !== "none");
}

/**
 * Controls for the sub-agent's end-of-run synthesis passes (timeout, soft-deadline, max-iterations).
 *
 * The prompt those passes send is a fresh 2-message facts-first prompt (buildFactsFirstSynthesisMessages)
 * or the history under tool_choice "none" — writing prose from a curated fact list, the one place in
 * the run where deliberation does not pay: the facts were gathered WITH thinking, and the answer is a
 * rendering of them. No synthesis tier is configured, so `?? provider` ran them on the WORKER with its
 * own controls. Audit log 12 Sept 2026, researcher: the facts-first pass wrote 7,677 tokens in 291.2 s
 * for a 7,460-char answer (~1.9K tokens), and 7,045 tokens in 127.9 s for a 5,554-char one; with the
 * three history-bearing synthesis calls of the same shape, 824 s across five calls, ~20 % of it answer.
 *
 * Both fields on purpose: the enable_thinking family withholds the flag when a graded pin vetoes it,
 * and researcher / mission_coordinator carry {enableThinking:false, reasoningEffort:"medium"} — an
 * explicit "none" is the only value that reaches the wire past that pin (resolveThinkingControls).
 * Spread LAST over the worker's config so it has the last word. The QA verdicts in runtime.ts run
 * thinking-off too, through their own per-call controls (qaVerdictCallOptions, which
 * orchestration.qaVerdictReasoning can switch back to deliberating); nothing here touches them.
 */
export const SYNTHESIS_CALL_CONTROLS = { enableThinking: false, reasoningEffort: "none" } as const;

/** Continuation calls for a final answer the output cap cut (agent/answer-continuation.ts); as many as the turn runtime makes. */
export const SUB_AGENT_ANSWER_CONTINUATIONS = 2;

/**
 * The tools whose calls in one response may run side by side: reads over the network that change
 * nothing in the workspace, the session or the run's own records. The tool loop handles a response's
 * calls one by one, each after the last one's result was processed, so a researcher's three searches
 * took the sum of their times, and a page that needed the browser held up the plain fetches after it
 * (session e2b53b6f: 3 searches 2.4 s, 2 fetches 23.5 s, 3 fetches 3.9 s, all in sequence). Their
 * results are still processed in the response's order, by the same loop, with every guard it runs.
 * The browser these tools fall back to is shared and is taken one page at a time
 * (tools/web.ts withSharedBrowserPage).
 */
export const PARALLEL_SAFE_TOOL_NAMES: ReadonlySet<string> = new Set(["web_search", "web_fetch", "url_inspect"]);

/** A call started ahead of the tool loop, and the name and arguments it was started with. */
export interface PrefetchedToolCall {
  name: string;
  argsJson: string;
  result: Promise<ToolResult>;
}

/**
 * Starts the response's parallel-safe calls at once, when there are at least two of them, and
 * returns them by call id. `mayStart` is the run's own say on each call (its tool allow-list and
 * blocks, the security policy, approval); a call it declines runs in the loop as before.
 *
 * The loop still decides each call: it takes the started result only when the call reaches the
 * point of execution with the same name and arguments (prefetchedResultFor). A call the loop answers
 * otherwise (a cache, a cap, a block it raises meanwhile, a rerouted name) leaves its started result
 * unused: a read whose result nobody sees. A rejection is held, never unhandled.
 */
export function prefetchParallelToolCalls(
  calls: ReadonlyArray<{ id?: string; name: string; arguments: Record<string, unknown> }>,
  mayStart: (call: { name: string; arguments: Record<string, unknown> }) => boolean,
  run: (call: { id?: string; name: string; arguments: Record<string, unknown> }) => Promise<ToolResult>,
): Map<string, PrefetchedToolCall> {
  const started = new Map<string, PrefetchedToolCall>();
  const eligible = calls.filter((call) => call.id && PARALLEL_SAFE_TOOL_NAMES.has(call.name) && mayStart(call));
  if (eligible.length < 2) return started;
  for (const call of eligible) {
    const result = run(call);
    result.catch(() => undefined);
    started.set(call.id!, { name: call.name, argsJson: JSON.stringify(call.arguments ?? {}), result });
  }
  return started;
}

/**
 * The started result for this call, when it was started with the name and arguments the loop is
 * about to run it with; undefined otherwise. Either way the entry is taken out of `started`, so what
 * is left after the loop is what it did not use.
 */
export function prefetchedResultFor(
  started: Map<string, PrefetchedToolCall>,
  call: { id?: string; name: string },
  executedArgs: Record<string, unknown>,
): Promise<ToolResult> | undefined {
  if (!call.id) return undefined;
  const entry = started.get(call.id);
  if (!entry) return undefined;
  started.delete(call.id);
  return entry.name === call.name && entry.argsJson === JSON.stringify(executedArgs ?? {}) ? entry.result : undefined;
}

export async function distillFindingForSharedFacts(params: {
  objective: string;
  toolName: string;
  rawEvidence: string;
  provider: ChatProvider;
  signal?: AbortSignal;
  /** Per-call bound; see DISTILL_CALL_DEADLINE_MS. */
  deadlineMs?: number;
  /** See distillGate; unset, the gate keeps the limit it has. */
  maxConcurrent?: number;
  sessionId?: string;
}): Promise<string | null> {
  if (params.maxConcurrent !== undefined) distillGate.setLimit(params.maxConcurrent);
  const waitedOut = AbortSignal.timeout(params.deadlineMs ?? DISTILL_CALL_DEADLINE_MS);
  try {
    return await distillGate.withSlot(
      () => distillFindingNow(params),
      params.signal ? AbortSignal.any([params.signal, waitedOut]) : waitedOut,
    );
  } catch {
    return null;
  }
}

/** The distillation itself, its clock starting here. */
async function distillFindingNow(params: Parameters<typeof distillFindingForSharedFacts>[0]): Promise<string | null> {
  const objective = params.objective.replace(/\s+/g, " ").trim().slice(0, 600);
  const raw = params.rawEvidence.slice(0, 6000);
  const messages: LLMMessage[] = [
    {
      role: "system",
      content:
        "You are an evidence-distillation step in a research pipeline. You are given a research OBJECTIVE "
        + "and RAW CONTENT that a tool returned. Extract ONLY the information in the raw content that is "
        + "relevant to the objective: concrete facts, figures, dates, names, prices, specs, and the source "
        + "URL(s) they came from. Output a compact Markdown bullet list (at most 8 bullets). Preserve exact "
        + "numbers, units, and URLs verbatim. DROP navigation menus, cookie/consent/login banners, site "
        + "chrome, and anything not relevant to the objective. Do NOT add facts that are not in the raw "
        + "content. "
        // Anti-editorializing: a weak model tends to append its own interpretation
        // — e.g. it stored "Manufacturer: Infineon (Note: search results for
        // STMicroelectronics incorrectly attribute this to Infineon)", a confused
        // caveat that is not a fact and pollutes shared facts. Each stored finding
        // must be a clean fact as the source states it, with no commentary.
        + "Copy each value exactly as the source states it. Do NOT add your own notes, caveats, "
        + "corrections, interpretations, or parenthetical commentary, and do NOT try to reconcile or "
        + "explain disagreements between sources — output only the facts themselves, each as a single "
        + "bullet with its value and (where present) its source URL. "
        + "If the raw content contains nothing relevant to the objective, reply with exactly: NONE",
    },
    {
      role: "user",
      content: `OBJECTIVE:\n${objective}\n\nRAW CONTENT (from ${params.toolName}):\n${raw}`,
    },
  ];
  try {
    const deadline = AbortSignal.timeout(params.deadlineMs ?? DISTILL_CALL_DEADLINE_MS);
    const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
    // "Nothing relevant here" is the one answer Laya may give alone: the call is then not waited for.
    // Relevant content still goes to the model, the only one that can extract it (FINDING_RELEVANT.layaMayTake).
    const outcome = await decideWithReadout<string>({
      point: FINDING_RELEVANT,
      // The same 6,000 characters the extraction reads. Laya used to get the first 2,400 and may say
      // "irrelevant" alone, so a fact past character 2,400 could be dropped by an answer that never
      // saw it; the gate's samples, taken on the same short view, could not show it (adoption plan
      // 2026-09-26, C9). FINDING_RELEVANT.maxLen widens Laya's window to hold it.
      state: { objective, source: params.toolName, content: raw },
      languageOf: objective,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      signal,
      incumbent: async (decisionSignal) => {
        // Labelled like the other routing-tier verdicts: unlabelled, its provider row read as the
        // researcher's own call. Not a DECISION_POINT_BY_AGENT entry in the latency report: the
        // distillation runs beside the work and no turn waits for it (E1).
        //
        // Streamed, though nobody reads along: the server notices that a streamed call was given up
        // and frees its slot. A plain one it went on generating, and the next call waited 50 to 74 s
        // behind four such calls instead of about one (measured 2026-12-17, three rounds each).
        const asked = AbortSignal.any([signal, decisionSignal]);
        const response = await runWithCallAttribution({ callSite: "routing_tier", agentName: "finding_distill" }, () =>
          params.provider.completeViaStream
            ? params.provider.completeViaStream(messages, [], asked)
            : params.provider.complete(messages, [], asked));
        // What a cut answer holds is not the extraction, and an empty one does not say "nothing relevant".
        if (response.truncatedBy) throw new Error(`distillation cut short (${response.truncatedBy})`);
        const distilled = (response.content ?? "").trim();
        return !distilled || /^NONE\b/i.test(distilled) ? "" : distilled;
      },
      toKey: (distilled) => (distilled ? "relevant" : "irrelevant"),
      fromKey: () => "",
      // The readout reads the same clipped state Laya does; "relevant" still needs the extraction.
      readout: { provider: params.provider, agentName: "finding_distill", parsedFor: ["relevant"] },
    });
    return outcome.value ?? null;
  } catch {
    return null;
  }
}

/**
 * Split in two on purpose. The synchronous half (length gate, dedup key, heuristic extract,
 * low-value gate) needs no I/O and returns at once; the model-backed distillation and the
 * shared-facts store run in the returned `stored` promise, OFF the tool loop's critical path.
 *
 * Audit log 10 Sept 2026, turn 3: the researcher's 142 s run carried 7 distillation calls
 * interleaved with its own iterations — 6.8, 1.5, 3.8, 1.4, 4.0, 7.4, 4.8, 5.2 s, about 30 s
 * or 21 % of the run — each awaited inline before the NEXT model call could start. Nothing on
 * that path reads the distilled text: it feeds the shared facts (other agents, the synthesis
 * passes) and the sufficiency byte ladder, and the raw tool result is already in this agent's
 * history. So the loop moves on and the run joins the promises where the text is read
 * (joinPendingShares). Never rejects — a distill failure keeps the heuristic extract, a store
 * failure resolves null, exactly the outcomes the inline version had.
 */
function autoShareUsefulFinding(params: {
  sessionId: string;
  agentName: string;
  toolName: string;
  evidence: string;  // raw (structured) tool output — not whitespace-collapsed
  sharedKeys: Set<string>;
  objective: string;
  provider: ChatProvider;
  signal?: AbortSignal;
  distill?: { enabled: boolean; minChars: number; budget: { remaining: number }; maxConcurrent?: number; provider?: ChatProvider };
}): { extracted: string; distilling: boolean; stored: Promise<string | null> } | null {
  // A browser answer as its page's text (readableBrowserAnswer): the yaml tree's markers and the
  // browser's own run notes are not evidence, and its log-file names made every visit of one page
  // a new finding (harness lab 2026-12-14: one page stored up to 8 times in one run).
  const readable = readableBrowserAnswer(params.evidence);
  // Normalize only for length check and dedup key — preserve structure for extraction
  const normalized = readable.replace(/\s+/g, " ").trim();
  if (normalized.length < 180) return null;
  if (params.toolName === "share_finding" || params.toolName === "read_shared_facts") return null;
  if (/^(?:No agents matched|No workflows matched|Tool calls executed:|Iterations completed:)/i.test(normalized)) return null;

  const key = `auto_${params.agentName.replace(/[^a-z0-9_]+/gi, "_").toLowerCase().slice(0, 24)}_${params.toolName.replace(/[^a-z0-9_]+/gi, "_").toLowerCase().slice(0, 24)}_${hashSharedFindingKey(normalized)}${HOLDS_FOR_THE_MOMENT.has(params.toolName) ? THIS_TURN_ONLY : ""}`;
  if (params.sharedKeys.has(key)) return null;
  params.sharedKeys.add(key);

  // Extract key facts from the structured (un-normalized) evidence: strips
  // boilerplate headers and bare URLs, extracts title+snippet per search result.
  // This produces a compact, information-dense summary instead of a head-truncated
  // raw dump that wastes shared-facts space on headers and URL lines.
  const extracted = extractKeyFacts(params.evidence, params.toolName);

  // Quality gate (fast, no model call): only the extracted "good stuff" goes into
  // shared facts. If what survived extraction is still raw PDF/binary bytes, a bare
  // HTTP-probe dump, or navigation/login boilerplate, skip the share — it would
  // pollute the shared findings the final synthesis and evidence backstop read from.
  if (extractedFindingIsLowValue(extracted)) {
    params.sharedKeys.delete(key);
    return null;
  }

  // The budget is charged HERE, synchronously, so two results from the same iteration
  // cannot both pass a `remaining > 0` check before either has decremented it.
  const distill = params.distill;
  const distillThis = Boolean(
    distill?.enabled
    && /^(?:web_search|web_fetch|browser_)/i.test(params.toolName)
    && distill.budget.remaining > 0
    && extracted.length >= distill.minChars,
  );
  if (distillThis) distill!.budget.remaining -= 1;

  const stored = (async (): Promise<string | null> => {
    // Distillation: for a LARGE web-research extract, hand the objective + raw content to
    // a one-shot model pass that keeps only the objective-relevant facts/URLs. Keeps
    // shared findings dense and shrinks the context the final synthesis must read. Bounded
    // per run; on failure/abort, keep the heuristic extract (never drops evidence).
    // Scoped to web-research tools — that is where scraped page chrome / search-result
    // noise comes from. Structured outputs (ssh_exec, DB queries, delegation results, file
    // contents) are returned as-is: distilling them risks dropping precise data.
    let toShare = extracted;
    if (distillThis) {
      const distilled = await distillFindingForSharedFacts({
        objective: params.objective,
        toolName: params.toolName,
        // The page's text, not its yaml tree: the distiller reads the first 6,000 characters, and
        // of a shop page's tree those are the header and the category sidebar, before any product.
        rawEvidence: readable,
        // Distillation is a lightweight extraction — run it on the routing tier
        // (a smaller/faster model) when one is configured, so the per-finding
        // distill cost stays low on a single GPU. Falls back to the agent's own
        // provider when no routing tier is set (no behavior change).
        provider: distill!.provider ?? params.provider,
        maxConcurrent: distill!.maxConcurrent,
        signal: params.signal,
        sessionId: params.sessionId,
      });
      if (distilled === "") {
        // Nothing in this result was relevant to the objective — don't pollute facts.
        params.sharedKeys.delete(key);
        return null;
      }
      if (distilled && !extractedFindingIsLowValue(distilled)) {
        toShare = distilled;
      }
    }

    // Deterministic last line of defense against the distiller editorializing —
    // strip any "(Note: …)" / "Hinweis: …" the model added in its own voice (these
    // are never source facts and on a weak model are often wrong/backwards). If the
    // finding was nothing but a note, it collapses to low-value and is skipped.
    const cleaned = stripEditorialNotes(toShare);
    if (!cleaned || extractedFindingIsLowValue(cleaned)) {
      params.sharedKeys.delete(key);
      return null;
    }

    try {
      await shareFinding(
        params.sessionId,
        key,
        `[${params.agentName}/${params.toolName}] ${cleaned}`,
      );
    } catch (err) {
      log.debug({ err, agentName: params.agentName, tool: params.toolName }, "Failed to auto-share useful tool evidence");
      return null;
    }
    return cleaned;
  })();

  return { extracted, distilling: distillThis, stored };
}

// Per-tool call caps enforced inside sub-agent runs.
// These prevent a single tool from dominating the iteration budget
// (e.g. repeated computer_session_start after a connection failure).
const SUB_AGENT_PER_TOOL_CAPS: Partial<Record<string, number>> = {
  computer_session_start: 4,
  computer_session_stop: 2,
  computer_session_attach: 2,
  computer_list_nodes: 2,
  computer_list_windows: 3,
  computer_focus_window: 3,
  computer_snapshot: 8,
  web_search: 14,
  web_fetch: 16,
  // A web_table call reads up to 10 pages (40 per run, tools/web-table-budget.ts), so 8 calls
  // bound a run at 240 requests counting redirects, under web_fetch's 16 × 21.
  web_table: 8,
  // KB retrieval can honestly loop like web_search; lifecycle calls cannot.
  search_knowledge_base: 12,
  list_knowledge_bases: 4,
  create_knowledge_base: 2,
  manage_knowledge_base: 3,
  use_knowledge_base: 3, // spawns a worker sub-agent — keep it delegate-tight

  search_workflows: 2,
  search_agents: 2,
  list_agents: 2,
  run_workflow: 2,
  computer_click: 6,
  computer_type: 4,
  computer_hotkey: 4,
  delegate_to_agent: 3,
  swarm_delegate: 3,
  create_ephemeral_agent: 1,
  // Path-keyed cap (see PATH_KEYED_WRITE_TOOLS below). For these tools the
  // cap is per `(tool, path)` rather than per `tool`, so a content_writer
  // building a 4-file website doesn't get blocked at the 3rd file. The
  // number here is the soft TOTAL cap as a backstop; session 2d810e7d
  // (2026-05-28) showed an honest 4-file write blocked at file 4 under
  // the old flat cap of 3.
  // Raised from 12 to accommodate incremental large-file builds (write head +
  // many mode:"append" chunks) without tripping the flat per-tool cap; the
  // content-hash loop rule at the call site remains the real loop guard.
  write_file: 24,
  // Raised 12 -> 24 alongside PER_PATH_EDIT_CAP. This one is a TOTAL across every
  // path, so at 12 it bound tighter than the per-path cap the moment a staged build
  // touched more than one file (index.html + app.js + data.json is three skeletons
  // and three fill sequences sharing the same budget).
  edit_file: 24,
  generate_document: 4,
  generate_website: 2,
  generate_presentation: 2,
  generate_docx: 4,
  generate_pptx: 4,
  generate_pdf: 4,
  render_pdf: 4,
  export_workspace_artifact: 4,
  bundle_artifact_zip: 2,
};

// For these tools the cap is enforced per-(tool, path) so writing N
// different files only counts as 1 call against each path. A real loop
// (same path written repeatedly) still trips the cap at PER_PATH_CAP.
const PATH_KEYED_WRITE_TOOLS = new Set<string>([
  "write_file", "edit_file",
  "generate_document", "generate_docx", "generate_pptx", "generate_pdf", "render_pdf",
  "export_workspace_artifact",
]);
// NOTE: the old flat `PER_PATH_WRITE_CAP = 2` is gone. "Same path twice" is not a
// loop — a builder legitimately rewrites one file several times while converging on
// it — and the cap sat absurdly below its own siblings (append 24, edit 24). What IS
// a loop is same path + same BYTES, or an A→B→A→B oscillation, and both are now
// detected by content hash at the call site (classifyWriteLoop in progress-verifier).
// Plain overwrites fall back to PER_PATH_EDIT_CAP as the far-out backstop.
// write_file(mode:"append") to the same path is the incremental-build path (write
// head → append chunks), so one file legitimately takes many appends. Bound it
// generously to still catch a true runaway, but well above a chunked large file.
const PER_PATH_APPEND_CAP = 24;
/**
 * Per-path ceiling for edit_file. An edit-test-edit loop — locate the failure, change
 * the smallest unique span, re-run the test, repeat — touches ONE file many times by
 * design, which is the whole point of editing in place rather than rewriting. The
 * overwrite cap of 2 exists to catch a model rewriting the same file in circles; it
 * is the wrong instrument for surgical edits, and applying it here capped the loop at
 * a single correction. edit_file is also self-limiting in a way write_file is not: it
 * fails when old_string is absent or ambiguous, so a confused agent stops rather than
 * silently churning. Bounded well above a real convergence run, still far below a
 * runaway.
 *
 * Raised 12 -> 24 for staged artifact builds. A staged build is skeleton (one
 * write_file) + ONE edit_file per subsystem + verification-driven corrections, all
 * against the SAME path, so the passes are the deliverable rather than a loop. The
 * widest builder iteration budget in the workspace is 14 (web_coder, backend_coder),
 * which buildStagedBuildFirstStepInstruction turns into 11 fill passes in the run's
 * USER turn (the directive in the system head is a frozen cache key and states no
 * count of its own, so this cap and that instruction are the only two things that
 * bound the passes) — at 12 the cap bit after a single
 * correction, i.e. exactly when the artifact was nearly finished and the work was
 * most expensive to lose. 24 matches the write_file total below and still leaves the
 * ambiguity failure (edit_file rejects an absent or non-unique old_string) as the
 * real brake on a confused agent.
 */
const PER_PATH_EDIT_CAP = 24;
// A FAILED tool call (most often arguments the model can fix by re-emitting them —
// e.g. generate_presentation rejecting a JSON-string `slides` arg) must NOT burn the
// per-tool SUCCESS cap, or a couple of mis-serializations hard-block a build tool
// mid-task (audit 2daf5f54: "slides must be an array" twice → build collapse). Failed
// calls are refunded from the success cap and counted under this separate, bounded
// budget so a genuinely-stuck arg-rejection loop is still capped. Counted in responses,
// and again from zero after a new success (perToolFailureCount): counted call by call,
// four mails for four folders that nobody had made yet used it up in one response, and
// the four corrected calls were refused. Inside one response it is how many calls of a
// tool may fail one after the other before the rest of them is left out (failuresInARow).
const PER_TOOL_FAILURE_CAP = 4;

// Artifact-persistence tools share a CROSS-TOOL thrash guard. The per-tool FAILURE cap (4)
// already lets a single artifact tool recover from a few arg rejections — e.g. a deck builder
// that mis-serializes `slides` 3× then fixes it (audit 2daf5f54), which must NOT be blocked.
// The distinct failure is a coordinator that fundamentally cannot emit a large deliverable and
// thrashes ACROSS the family (audit 5fec8427: generate_document ×2 "content is required" then
// write_file ×3 "path is required" — the slow 35B hits finishReason:"length" emitting the doc
// inline, so the required arg arrives empty; each tool stays under its own cap and only
// max_iterations stops it, ~6 min wasted, zero artifacts). So we trip only when failures span
// >=2 DISTINCT artifact tools AND total >=3 — then block the family with a nudge to deliver the
// content inline (the correct fallback anyway; the synthesis ships it). Single-tool recovery is
// untouched.
const ARTIFACT_PERSIST_TOOLS = new Set<string>([
  "write_file",
  "generate_document",
  "generate_pdf",
  "render_pdf",
  "generate_website",
  "generate_presentation",
  "export_workspace_artifact",
]);

export interface SalvagedTruncatedWrite {
  path: string;
  mode?: "overwrite" | "append" | "create";
  content: string;
}

function safeJsonUnescape(escaped: string): string | null {
  try {
    return JSON.parse(`"${escaped}"`) as string;
  } catch {
    return null;
  }
}

/**
 * Salvage a write_file call whose JSON arguments were CUT OFF by the model's output
 * limit. The slow local model repeatedly tries to emit an ENTIRE large file as one
 * tool-call argument, hits finishReason:"length" mid-string, and the unparseable
 * args execute as {} → "path is required" → zero bytes written and ~2 minutes of
 * generation wasted (audits 5fec8427, c2f76a00, 77944865 — prompt-level "write in
 * chunks" instructions failed twice, so this is the MECHANICAL fix). Extract the
 * complete "path" (and "mode" when present) plus the partial "content" string,
 * strip any trailing half-finished escape sequence, and return executable args so
 * the truncation becomes a PARTIAL WRITE the model can continue with mode:"append".
 * Returns null when no complete path or no meaningful content can be recovered.
 */
export function salvageTruncatedWriteFileArgs(rawArgs: string): SalvagedTruncatedWrite | null {
  const raw = String(rawArgs ?? "");
  if (raw.length < 64) return null;
  const pathMatch = raw.match(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const path = pathMatch?.[1] !== undefined ? safeJsonUnescape(pathMatch[1]) : null;
  if (!path || !path.trim()) return null;
  const modeMatch = raw.match(/"mode"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const rawMode = modeMatch?.[1]?.toLowerCase();
  const mode = rawMode === "overwrite" || rawMode === "append" || rawMode === "create" ? rawMode : undefined;
  const contentMatch = raw.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)/);
  let body = contentMatch?.[1] ?? "";
  // Drop a trailing escape sequence the cut-off left incomplete ("\", "\u12").
  body = body.replace(/\\u[0-9a-fA-F]{0,3}$/, "").replace(/(?<!\\)\\$/, "");
  const content = safeJsonUnescape(body);
  // Below ~200 chars the salvage is not worth a partial file — let the model re-issue.
  if (!content || content.length < 200) return null;
  return { path: path.trim(), ...(mode ? { mode } : {}), content };
}
const ARTIFACT_PERSIST_DISTINCT_TOOLS_TRIP = 2;
const ARTIFACT_PERSIST_TOTAL_FAILURES_TRIP = 3;

const COORDINATOR_SUB_AGENT_PER_TOOL_CAP_OVERRIDES: Partial<Record<string, number>> = {
  delegate_to_agent: 6,
  swarm_delegate: 6,
  // When the I13 cascade-timeout fallback injects web_search / web_fetch into a
  // coordinator that ran out of delegation options, the default cap of 6 is far
  // too low for multi-topic research briefs. Allow coordinators up to 20 direct
  // searches and 25 fetches so they can produce a meaningful synthesis instead of
  // returning a partial answer after hitting the cap mid-task.
  web_search: 20,
  web_fetch: 25,
};

const GATEWAY_BOUND_SERVICE_TOOL_PREFIXES = [
  "mail_",
  "calendar_",
  "contacts_",
  // MCP tools reach their MCP servers through the gateway's host-side MCP
  // registry. The agent-worker container runs with `--network none` and no
  // gateway config, so any mcp__* call (e.g. mcp__code_sandbox__run_js used by
  // `coder`) fails opaquely as "container error: unknown" with zero model
  // progress. Force MCP-using agents in-process. The sandboxing those tools
  // need is provided by the MCP service itself, not the agent-worker container.
  "mcp__",
];

/**
 * Exact tool names that bind an agent to the gateway the same way the prefixes above do,
 * but share no common prefix.
 *
 * These reach a configured EXTERNAL service — the image endpoint, TTS, STT, the vision
 * model — and they resolve it from `multimodal.*` config that the gateway fills at load
 * time (`imageGeneration.baseUrl` comes from SAI_PRIMARY_MODEL_URL via the loader). The
 * agent-worker container receives neither that config nor, under `--network none`, any way
 * to reach the host it names. So the tool fails twice over, and it fails the opaque way:
 * the container exits 1 with empty stdout and the model never gets to say what went wrong.
 *
 * Observed exactly that: `image_creator` was delegated a sunrise image twice, ran 15.6s
 * each time, and returned "exited with code 1. Output:" with nothing after it. Routing had
 * done its job — image_creator at 0.92 — and the turn still ended by telling the user to
 * go use DALL-E.
 *
 * Forcing these in-process is the same remedy MCP tools already got for the same pair of
 * reasons, and it costs no sandboxing that was real: an agent that cannot reach the
 * network was not being sandboxed, it was being prevented from running.
 */
const GATEWAY_BOUND_SERVICE_TOOL_NAMES = new Set<string>([
  "generate_image",
  "generate_video",
  "comfyui_catalog",
  "comfyui_workflow",
  "comfyui_run",
  "model3d_check",
  "model3d_process",
  "model3d_open_in_blender",
  "analyze_image",
  "synthesize_speech",
  "transcribe_audio",
  "list_tts_voices",
]);

/**
 * True when an agent carrying these tools must run IN-PROCESS rather than in a container.
 *
 * Exported so the rule can be gated against the real catalog instead of only being
 * exercised by whichever agent someone happens to delegate to. The failure it prevents is
 * silent from the outside — the container exits 1 with no stdout, so routing looks healthy
 * and the delegation simply dies.
 */
export function requiresInProcessExecution(tools: readonly string[] | undefined): boolean {
  const list = tools ?? [];
  return list.some((t) => ORCHESTRATION_DISCOVERY_TOOL_NAMES.has(t))
    || list.some((t) => GATEWAY_BOUND_SERVICE_TOOL_NAMES.has(t)
      || GATEWAY_BOUND_SERVICE_TOOL_PREFIXES.some((prefix) => t.startsWith(prefix)));
}

/**
 * Does this agent resolve to the containerized dispatch path (the fail-loud pre-flight at the
 * call site below)? This is the single predicate the runtime branch and the shipped-config gate
 * share, so a change to the rule cannot pass the gate while breaking the runtime, or the reverse.
 * It is exactly the condition the dispatch comment describes: an agent is containerized when its
 * tools do not force it in-process AND it either opts in explicitly (`container.enabled`) or runs
 * under the global opt-out model (`agents.defaultContainerized` on and `container.disabled` not
 * set). The 15 specialists that used to resolve here now carry `container.disabled: true` and run
 * in-process (2026-10-09 user decision); the branch and its honest-failure path stay for any
 * future agent that is containerized by default.
 */
export function resolvesToContainerizedDispatch(
  agentCfg: { tools?: readonly string[]; container?: { enabled?: boolean; disabled?: boolean } },
  defaultContainerized: boolean,
): boolean {
  return !requiresInProcessExecution(agentCfg.tools) && (
    agentCfg.container?.enabled === true ||
    (defaultContainerized === true && agentCfg.container?.disabled !== true)
  );
}

// Tools whose output is deterministic enough within a single sub-agent run that
// re-issuing the call with identical arguments is wasted work. The existing
// `lastToolCallSig` map only catches *consecutive* duplicates (A→A); this set
// powers a broader (name, args) cache that also catches A→B→A loops, which
// account for the majority of iteration-budget burn in research and discovery
// runs. Excluded by design: any tool that reflects mutating state (browser
// session, computer session, swarm state, mail send/draft, file writes) or
// queries that may legitimately need a fresh fetch (get_swarm_state, browser_*).
// Exported for the loop replay's copy (agent/loop-replay.ts), which a test holds equal to it.
export const IDEMPOTENT_TOOLS = new Set<string>([
  "read_file",
  "list_files",
  "list_agents",
  "search_agents",
  "search_tools",
  "search_workflows",
  "extract_file_content",
  "spreadsheet_read",
  "list_pdf_form_fields",
  "list_tts_voices",
  "web_search",
  "web_fetch",
  "workspace_search",
  // Read-only over the workspace like read_file, and dropped with it on every write below. Outside the
  // set, run c297c5ea's content_writer re-ran the same few greps nearly 300 times, alternating between them, which
  // the consecutive check misses and the repeat detector only logged.
  "grep_files",
  "glob_files",
]);

// Tools whose every call is new work, so even the consecutive-duplicate cache below never answers
// one: a repeated generate_image is "make another one", and in a chat the person may choose
// different settings for it. The turn loop exempts the same tool (STATE_DEPENDENT_TOOL_NAMES).
// comfyui_run names its workflow by file, and comfyui_workflow changes that file between two
// identical calls: a replay would hand back the picture of the workflow before the change.
// A mailbox or a calendar is another one by the next call.
export const NEVER_REPLAYED_TOOLS = new Set<string>(["generate_image", "generate_video", "comfyui_run", "model3d_process", ...LIVE_SERVICE_READS]);

// Whether the consecutive-duplicate cache may answer the next identical call with what this one got: not
// where every call is new work or reads live state, and not with a failure that another try may cure.
const answerIsReplayed = (name: string, args: Record<string, unknown> | undefined, success: boolean): boolean =>
  !readsLiveState(name, args) && !NEVER_REPLAYED_TOOLS.has(name) && (success || !RETRIED_SERVICE_CALLS.has(name));

// What such another try runs with: a person it asks is told that the last one failed. Word for word the first
// card, the second one looked as if the click had not counted, and a "no" to it ended in "denied by user". A
// callback that answers by itself stays the one it is: the consent check goes by which one it is.
function contextForAnotherTry(context: ToolContext, lastError: string): ToolContext {
  const ask = context.approvalCallback;
  if (!ask || isAutoApprovingCallback(ask)) return context;
  const askAgain: ApprovalCallback = (tool, args, request) => ask(tool, args, {
    humanInLoopStep: false,
    ...request,
    reason: request?.reason ?? `The last try of this call failed ("${lastError}"). Allow another one?`,
  });
  return { ...context, approvalCallback: isRequesterApprovalCallback(ask) ? requesterApprovalCallback(askAgain) : askAgain };
}

// The tools a run publishes a fact to the session's shared memory with (tools/memory.ts), and the
// arguments of theirs that identify the fact and its source instead of stating anything. See the
// figure check at their call site.
const SHARED_FACT_TOOLS = new Set<string>(["share_finding", "share_evidence"]);
// supportingKeys names other facts; share_evidence keeps it only while it is an array.
const SHARED_FACT_IDENTITY_FIELDS = new Set<string>(["key", "sourceUrl", "supportingKeys"]);
// Scores the tools take only as numbers (share_evidence refuses anything else): a rating of the
// finding from 0 to 1, never a figure the run states. "0.85" reads as the figure 85. Only a rating
// is: share_finding stores any number it is given there, and in review "accuracy_score: 8393"
// reached the store unmasked and uncounted (see isSharedFactRating).
const SHARED_FACT_SCORE_FIELDS = new Set<string>(["accuracyScore", "trustworthinessScore", "corroborationScore"]);
const isSharedFactRating = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/**
 * Structural completeness check for a written text artifact, used by the
 * deterministic artifact completion ("done is done"). A run that gets cut by
 * its turn timeout mid-build leaves a half-written file behind; branding that
 * "Deliverable completed" ships a broken app to the user (audit e5b5850b:
 * web_coder wrote the 21KB HTML/CSS skeleton of a quiz platform, the 240s
 * timeout killed it while generating the data/JS chunk, and the run reported
 * the file as a finished deliverable — it ended mid-<script> with no
 * questions, no logic, and no closing tag).
 *
 * Checks are FORMAT-VALIDITY checks, not content heuristics: an .html file
 * must contain a closing </html> tag; a .json file must parse. Returns a short
 * human-readable reason when the file looks truncated, null when it looks
 * complete or cannot be assessed (missing path, unreadable, other formats).
 *
 * The one non-format check is UNFINISHED_STUB_MARKER, and it is not a heuristic
 * either: the staged-build directive puts that exact literal in the artifact itself
 * for every subsystem it has not written yet, so finding one is the artifact stating
 * outright that it is unfinished. This is the check the FORMAT rules structurally
 * cannot make — session a7b8fe3e's index.html closed its </html> perfectly and its
 * entire game was two block comments, so every format rule passed a dead file. Scanned
 * across the staged build's own output formats (scripts and stylesheets, not just the
 * document), because an unfilled subsystem lives wherever the build put it.
 *
 * `workspaceRoot` resolves RELATIVE artifact paths. write_file's metadata sets
 * `path` to the path the MODEL passed (relative, e.g. "generated/app/index.html")
 * and only `outputPath` to the workspace-relative resolved one — so without a root
 * this existsSync missed the file entirely against the gateway's cwd and returned
 * null, i.e. every half-written write_file artifact was silently reported complete.
 * Callers that already hold an absolute path (runtime.ts, turn-corrective.ts) are
 * unaffected: an absolute path that exists is used as-is.
 */
/**
 * Artifact containers that cannot meaningfully be read as text. Everything else is read,
 * because the unfinished-marker check below is a check on the artifact's own words rather
 * than on its syntax, and prose formats carry it exactly as code formats do.
 */
const BINARY_ARTIFACT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|zip|gz|tar|7z|rar|png|jpe?g|gif|webp|avif|bmp|ico|tiff?|svgz|mp[34]|wav|ogg|webm|mov|avi|woff2?|ttf|otf|eot|wasm|exe|dll|so|dylib|bin|db|sqlite3?)$/;

/**
 * Formats where the unfinished marker can only be the sentinel itself: the staged-build
 * directive writes it as a statement that THROWS where it sits, so it is executable code
 * rather than something the file could be discussing. Judged wherever such a file lives.
 */
const CODE_ARTIFACT_RE = /\.(?:html?|json|js|mjs|cjs|jsx|ts|tsx|css)$/;

/**
 * Whether a path sits inside the artifact zone. `generatedZoneRel()` documents that the TOP
 * segment stays `generated` under every layout, which is what makes a segment test correct
 * without knowing about per-user partitioning.
 */
function pathIsInsideArtifactZone(absPath: string): boolean {
  const zone = generatedZoneRel();
  return absPath.split(/[\\/]+/).includes(zone);
}

/**
 * THE ARTIFACT RECORD IS A SNAPSHOT, AND A STAGED BUILD OUTLIVES IT.
 *
 * write_file's metadata carries `size` and `textPreview` taken at write time, and it is the
 * only tool whose metadata `recordArtifacts` can see at all: edit_file returns
 * `{ path, replacements }` with no outputPath, so a fill pass records nothing. In a staged
 * build pass one writes the skeleton and every later pass edits it, so the record keeps
 * describing the skeleton while the file grows underneath it. Session 00b3675d attached a
 * 469-byte stub preview to a finished 16 KB report — the user was shown scaffolding for a
 * document that was complete on disk.
 *
 * Re-reading is cheap and the file is the truth, so the attachment describes the artifact as
 * it now IS rather than as it was first created. Fail-open in every direction: a file since
 * moved, deleted, unreadable, or past the size cap keeps the metadata it already had, which is
 * exactly the previous behaviour. Only `workspace_file` artifacts are touched — a dataUrl or
 * externalUrl artifact has no on-disk state to refresh.
 */
export function refreshWorkspaceArtifactSnapshot(
  artifact: Record<string, unknown>,
  workspacePath: string,
): Record<string, unknown> {
  const copy = { ...artifact };
  if (copy["artifactKind"] !== "workspace_file") return copy;
  try {
    const rel = typeof copy["outputPath"] === "string" ? copy["outputPath"] : "";
    const raw = typeof copy["path"] === "string" ? copy["path"] : "";
    const candidate = [rel, raw]
      .filter(Boolean)
      .map((p) => resolvePath(workspacePath, p))
      // Only a file that stays in its zone of the workspace: the path is what a tool reported, and
      // the file there may be a link a sandbox left, whose target this would preview to the user.
      .find((p) => fs.existsSync(p) && containedWorkspaceRealPath(p, workspacePath) !== null);
    if (!candidate) return copy;
    const stat = fs.statSync(candidate);
    if (!stat.isFile() || stat.size > 5_000_000) return copy;
    const text = fs.readFileSync(candidate, "utf8");
    copy["size"] = text.length;
    const preview = buildArtifactTextPreview(text);
    if (preview) copy["textPreview"] = preview;
  } catch { /* unreadable — keep the write-time snapshot */ }
  return copy;
}

export function artifactFileLooksTruncated(artifact: Record<string, unknown>, workspaceRoot?: string): string | null {
  try {
    const rawPath = typeof artifact["path"] === "string" ? artifact["path"] : "";
    const relPath = typeof artifact["outputPath"] === "string" ? artifact["outputPath"] : "";
    const candidates = [
      rawPath,
      ...(workspaceRoot ? [rawPath ? resolvePath(workspaceRoot, rawPath) : "", relPath ? resolvePath(workspaceRoot, relPath) : ""] : []),
    ].filter(Boolean);
    const absPath = candidates.find((candidate) => fs.existsSync(candidate)) ?? "";
    if (!absPath) return null;
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 5_000_000) return null;
    const name = (typeof artifact["filename"] === "string" && artifact["filename"]
      ? artifact["filename"]
      : absPath).toLowerCase();
    const isHtml = name.endsWith(".html") || name.endsWith(".htm");
    const isJson = name.endsWith(".json");
    // THE MARKER CHECK IS NOT A FORMAT RULE, and it used to sit behind one. The list held
    // html/json/js/ts/css — "formats a staged build actually emits" — which was true while a
    // staged build meant a web build. But isStagedArtifactBuildRun fires on tool capability
    // and task size alone, so it fires just as readily on paper_author, whose entire output
    // is Markdown. Session 00b3675d ran four such builds under generated/; their artifacts
    // were .md, and this returned null for every one — "cannot be assessed", which the
    // callers read as complete. scanForStubMarkers, the OTHER half of the same contract,
    // reads every file it walks whatever its extension, so the resume path could see a
    // marker the completeness verdict structurally could not.
    //
    // Widening it by extension alone would have cost the fail-open contract a prose file
    // deserves: in a script the marker is a statement that throws, but in a document the
    // same token can be the document TALKING about the convention (a plan that says "next
    // up: UNFINISHED_STUB: physics" is not an unfinished artifact). So prose is judged by
    // LOCATION instead — the rule scanForStubMarkers already states for itself, "a marker
    // outside generated/ is prose about the convention, not a build". Inside the artifact
    // zone a marker is the artifact; outside it, it is discussion.
    if (BINARY_ARTIFACT_RE.test(name)) return null;
    const markerIsAlwaysTheSentinel = CODE_ARTIFACT_RE.test(name);
    if (!markerIsAlwaysTheSentinel && !pathIsInsideArtifactZone(absPath)) return null;
    const text = fs.readFileSync(absPath, "utf8");
    // Before any format rule: the artifact naming itself unfinished outranks the
    // artifact merely parsing. A skeleton whose subsystems were never filled is
    // syntactically flawless, so checking this second would never reach it.
    if (text.includes(UNFINISHED_STUB_MARKER)) {
      return `still contains an unfilled ${UNFINISHED_STUB_MARKER} marker — a staged build stopped before that subsystem was written`;
    }
    if (isHtml) {
      // Only judge full documents — an HTML fragment/partial template without
      // an <html> open tag has no required terminator.
      if (/<html[\s>]/i.test(text.slice(0, 2000)) && !/<\/html>/i.test(text.slice(-4000))) {
        return "missing closing </html> tag — the file ends mid-document";
      }
      return null;
    }
    if (isJson) {
      try {
        JSON.parse(text);
      } catch {
        return "not valid JSON (parse failed) — the file appears cut off";
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Describe the workspace files a run actually mutated, for the interrupted/cut-off
 * paths. A staged build that dies mid-way has real work on disk — the skeleton plus
 * however many subsystems landed — and the previous salvage saw NONE of it when the
 * fills went through edit_file (whose metadata carries no outputPath, so the artifact
 * recorder skips it). Reporting the paths, their real on-disk size, and their
 * structural completeness is the difference between handing the parent a resumable
 * build and handing it the 37-character "produced no usable output" string that run
 * f08195d2 shipped after 20,129 tokens of work.
 *
 * Reads the filesystem, so it is only called on the terminal paths, never per
 * iteration. Fails open: an unreadable file is reported by path alone.
 */
/**
 * Files in the workspace that still carry unfilled staged-build markers.
 *
 * This is the RESUME detector. The staged-build classifier reads only task size and tool
 * capability, so it cannot tell "build me X" from "X exists, finish it" — and run 2dc5832c
 * shows what that costs: a finish-it task got the skeleton directive and answered it with a
 * skeleton, destroying six filled subsystems. What distinguishes the two cases is not in the
 * task text at all, it is on disk.
 *
 * SCOPED TO THE ARTIFACT ZONE, and that scope is the whole correctness of this function.
 * The first version walked the entire workspace and run db88fa5b is what it cost: four of the
 * agent systemPrompts in workspace/agents/10-core-agents.jsonc TEACH the staged-build
 * convention and therefore contain the literal token, so the scan reported
 * `mode: "resume", unfilledMarkers: 13` on a brand-new "build me a Tetris game" request and
 * told a fresh build "RESUME AN EXISTING BUILD — DO NOT START OVER … NEVER call write_file".
 * Every run, forever. The token is only EVIDENCE of an unfinished build where builds are
 * written; anywhere else it is documentation about builds, which is the opposite of evidence.
 *
 * Bounded hard (depth, file count, file size) and fails open to "not a resume", because being
 * wrong here costs one redundant skeleton while blocking the scan would cost every resume run.
 */
/** One unfilled marker, located precisely enough to be used as an edit_file old_string. */
export interface StubMarkerSite {
  /** Workspace-relative path, e.g. generated/neon-tetris/index.html */
  file: string;
  /** 1-based line number, as read_file and grep_files report it. */
  line: number;
  /** The marker line verbatim, trimmed — the exact string edit_file must match. */
  text: string;
}

/**
 * WHOSE ARTIFACT IS THIS? `generated/` IS SHARED BY EVERY TURN THE DEPLOYMENT HAS EVER RUN.
 *
 * The workspace path defaults to one global directory (session.ts → config.workspacePath), so
 * "there is an unfinished artifact on disk" is, unscoped, the claim "some turn, ever, left one".
 * That is how a fresh Snake build came to be handed "RESUME AN EXISTING BUILD — DO NOT START
 * OVER" pointed at last week's half-finished Tetris, and how one never-cleaned page could spend
 * a corrective build on every artifact-shaped turn from every user thereafter.
 *
 * `modifiedSinceMs` is the scope: only files written at or after that moment are evidence about
 * the work in hand. Callers pass the start of the run (for a verdict about what THIS run left)
 * or the start of the session (for resume, which is legitimately about an earlier turn — just
 * not an earlier week). Omitted means the old whole-zone behaviour, which is right only for a
 * caller that genuinely means "anything, ever".
 */
export interface ArtifactScanScope {
  modifiedSinceMs?: number;
  /**
   * Whose artifact: consulted for each file inside the time scope, with its absolute path. A
   * resume scan passes ownsResumeEvidence here so one agent's unfinished build is not evidence
   * handed to a run that does not build it (see there).
   */
  acceptPath?: (absPath: string) => boolean;
}

/**
 * When did this conversation start caring about the artifact zone?
 *
 * Resume is legitimately about an EARLIER TURN — "finish the game you started" is the case the
 * whole mechanism exists for — so it cannot be scoped to this run or this turn. It can be
 * scoped to this conversation, which is what separates "the build I asked you for ten minutes
 * ago" from "someone else's abandoned Tetris". The first time a session delegates anything is
 * a good enough origin: every artifact of ITS OWN is written after that moment, and every
 * artifact belonging to a session that finished earlier is not.
 *
 * Bounded and self-evicting: this is a timestamp per live conversation, not a cache.
 */
const sessionArtifactEpochMs = new Map<string, number>();
const MAX_TRACKED_SESSION_EPOCHS = 512;
/**
 * How far back an artifact this conversation never touched can still be resumable.
 *
 * The session epoch alone is too sharp: a gateway restart, or a user who comes back in a new
 * conversation and says "finish the game", would both find their own work out of scope and get
 * a fresh skeleton written over it. The window keeps those working while still discarding the
 * artifact nobody has touched since yesterday — which is the one that was hijacking fresh
 * builds. Whichever cutoff is EARLIER wins, so this only ever widens the session's own scope.
 */
const RESUMABLE_ARTIFACT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export function sessionArtifactEpoch(sessionId: string): number {
  const existing = sessionArtifactEpochMs.get(sessionId);
  if (existing !== undefined) return existing;
  if (sessionArtifactEpochMs.size >= MAX_TRACKED_SESSION_EPOCHS) {
    // Oldest insertion first — Map preserves it, and a session whose epoch is evicted simply
    // falls back to a fresh one, which is the conservative direction (fewer false resumes).
    const oldest = sessionArtifactEpochMs.keys().next();
    if (!oldest.done) sessionArtifactEpochMs.delete(oldest.value);
  }
  const now = Date.now();
  sessionArtifactEpochMs.set(sessionId, now);
  return now;
}

/**
 * How far a file's mtime may sit before the moment it was written after. The kernel stamps it from
 * a coarse clock that lags Date.now() by up to a tick: a file written right after the scope began
 * read as older than the scope, in 1994 of 2000 writes in the gateway image (up to 5.8 ms; 1.6 ms
 * on Windows). That dropped the page of the S8 simulator turn, written within milliseconds of the
 * turn's start, from the scan, and flaked CI on v0.50.0 and v0.50.1.
 */
const MTIME_CLOCK_SLACK_MS = 20;

/** True when this file is inside the caller's scope — unscoped, or written since it began —
 *  and, when the caller asks whose it is, the caller's. */
function withinScanScope(abs: string, scope: ArtifactScanScope | undefined): boolean {
  if (scope?.modifiedSinceMs !== undefined) {
    try {
      if (fs.statSync(abs).mtimeMs < scope.modifiedSinceMs - MTIME_CLOCK_SLACK_MS) return false;
    } catch {
      return false;   // cannot date it, cannot claim it
    }
  }
  return scope?.acceptPath ? scope.acceptPath(abs) : true;
}

export function findUnfilledStubFiles(
  workspaceRoot: string,
  scope?: ArtifactScanScope,
): { files: string[]; count: number; markers: StubMarkerSite[] } {
  // Artifacts only. A marker outside generated/ is prose about the convention, not a build.
  // The zone is the AMBIENT USER'S partition of it, so one account's unfinished build is not
  // evidence about another's — the same reason the mtime scope above exists, one tenant over.
  const zoneRel = generatedZoneRel();
  const artifactRoot = resolvePath(workspaceRoot, zoneRel);
  // The walk below skips links, all but the zone itself: a sandbox can replace generated/ with one.
  if (!fs.existsSync(artifactRoot) || !containedWorkspaceRealPath(artifactRoot, workspaceRoot)) return { files: [], count: 0, markers: [] };
  return scanForStubMarkers(artifactRoot, zoneRel, scope);
}

function scanForStubMarkers(scanRoot: string, relPrefix: string, scope?: ArtifactScanScope): { files: string[]; count: number; markers: StubMarkerSite[] } {
  const SKIP = new Set(["node_modules", ".git", ...stateDirNames(), "dist", "build", ".cache"]);
  const MAX_FILES = 400;
  const MAX_BYTES = 2_000_000;
  const MAX_DEPTH = 6;
  const files: string[] = [];
  // Located, not just counted. The scan already reads every file to count markers, so
  // recording where each one sits costs nothing and saves the agent from rediscovering it:
  // run 6 spent seven of fourteen iterations paging a 446-line file to find one marker the
  // scanner had already walked past.
  const markers: StubMarkerSite[] = [];
  const MAX_MARKERS = 24;
  let count = 0;
  let seen = 0;

  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > MAX_DEPTH || seen >= MAX_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= MAX_FILES) return;
      if (entry.name.startsWith(".") && entry.name !== ".") continue;
      if (SKIP.has(entry.name)) continue;
      const abs = resolvePath(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!withinScanScope(abs, scope)) continue;
      seen++;
      try {
        if (fs.statSync(abs).size > MAX_BYTES) continue;
        const text = fs.readFileSync(abs, "utf-8");
        const hits = text.split(UNFINISHED_STUB_MARKER).length - 1;
        if (hits > 0) {
          count += hits;
          if (files.length < 8) files.push(relPath);
          const lines = text.split("\n");
          for (let i = 0; i < lines.length && markers.length < MAX_MARKERS; i++) {
            const line = lines[i];
            if (line !== undefined && line.includes(UNFINISHED_STUB_MARKER)) {
              markers.push({ file: relPath, line: i + 1, text: line.trim() });
            }
          }
        }
      } catch { /* unreadable/binary — not a resume signal */ }
    }
  };

  try {
    walk(scanRoot, relPrefix, 0);
  } catch { /* fail open */ }
  return { files, count, markers };
}

/**
 * A staged build cannot have succeeded while its own markers are still in the file.
 *
 * Every other outcome signal is derived from how the run ENDED — the loop exited cleanly,
 * the model said it was finished — and none of them consults the artifact. Run 5 reported
 * `outcome: "success"` on a page whose last line was
 * `throw new Error('UNFINISHED_STUB: boot')`: four subsystems unwritten, the model simply
 * believing it was done. A confident wrong verdict is the most expensive kind here, because
 * it propagates: the orchestrator credits the agent, routing feedback boosts it, and the
 * caller is told work happened that did not.
 *
 * The file is the evidence, so ask it. Downgrades only to `partial`, never to failure — real
 * work did land, it is resumable, and the resume path keys off exactly these markers. Only a
 * staged build is judged this way; an agent that never signed up to eliminate markers is not
 * held to it. A scan failure leaves the verdict alone rather than inventing a bad one.
 */
/**
 * Built pages under generated/ that do not work, as their own executed scripts report it.
 *
 * Bounded deliberately: only .html files, only the output zone, and only the first few, so
 * this stays a fast pre-flight rather than a second test suite. It runs at the START of a
 * staged build to decide whether there is repair work waiting, which is the moment a marker
 * count alone gave the wrong answer twice running.
 */
export async function findBrokenBuiltPages(workspaceRoot: string, scope?: ArtifactScanScope): Promise<string[]> {
  return (await findBrokenBuiltPageFiles(workspaceRoot, scope)).map((page) => page.detail);
}

/** A built page that does not work: its workspace-relative path, and its check's verdict naming the fault. */
export interface BrokenBuiltPage {
  file: string;
  detail: string;
  /** The verdict came from a timeout (checkBuiltPage), which can be the machine's load, not the page. */
  timedOut?: true;
}

/**
 * findBrokenBuiltPages with each page's path beside its verdict, for a caller that has to name the
 * file rather than hand the fault on: the turn's completion gate tells the user which file its
 * corrective build repaired.
 */
export async function findBrokenBuiltPageFiles(workspaceRoot: string, scope?: ArtifactScanScope): Promise<BrokenBuiltPage[]> {
  const zoneRel = generatedZoneRel();
  const artifactRoot = resolvePath(workspaceRoot, zoneRel);
  // As findUnfilledStubFiles: the zone itself may be a link a sandbox left.
  if (!fs.existsSync(artifactRoot) || !containedWorkspaceRealPath(artifactRoot, workspaceRoot)) return [];
  const MAX_PAGES = 4;
  const MAX_DEPTH = 4;
  const broken: BrokenBuiltPage[] = [];
  const pages: Array<{ abs: string; relPath: string }> = [];

  // Collect first, execute after: checkBuiltPage now runs each page in a child process, and a
  // directory walk is not the place to await one.
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > MAX_DEPTH || pages.length >= MAX_PAGES) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (pages.length >= MAX_PAGES) return;
      if (entry.name.startsWith(".")) continue;
      const abs = resolvePath(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(abs, relPath, depth + 1); continue; }
      if (!entry.isFile() || !/\.html?$/i.test(entry.name)) continue;
      if (!withinScanScope(abs, scope)) continue;
      pages.push({ abs, relPath });
    }
  };

  try { walk(artifactRoot, zoneRel, 0); } catch { /* fail open */ }
  // TOGETHER, NOT ONE AFTER ANOTHER (finding 2026-10-05). Each check is its own child process, and
  // a staged build's setup runs this before its first model call — up to four pages in series, each
  // a node start plus the page's frames. checkBuiltPage also holds each verdict while the page's
  // bytes are unchanged, so the second and later passes over the same pages cost a stat and a read.
  const verdicts = await Promise.all(pages.map(async (page) => {
    try {
      return await checkBuiltPage(page.abs, page.relPath);
    } catch {
      return { ok: true, detail: "" };   // a harness failure must never invent a defect
    }
  }));
  // In walk order, as before: the first broken page is the one the resume directive names first.
  verdicts.forEach((verdict, index) => {
    if (!verdict.ok) broken.push({ file: pages[index]!.relPath, detail: verdict.detail, ...(verdict.timedOut ? { timedOut: true as const } : {}) });
  });
  return broken;
}

export function stagedBuildHonestOutcome(
  outcome: SubAgentOutcome,
  isStagedBuild: boolean,
  workspacePath: string,
  pageCheck: {
    lastPassed?: boolean;
    mutatedSince?: boolean;
    /**
     * Did an unverified page fail when the runner last executed one? Passed IN rather than
     * scanned here: executing a page now costs a child process, and this is called from the
     * synchronous path every terminal return goes through. `undefined` means "not established"
     * — the silence arm below then abstains rather than guessing.
     */
    unverifiedPageBroken?: boolean;
  } = {},
  scope?: ArtifactScanScope,
): SubAgentOutcome {
  if (outcome !== "success" || !isStagedBuild) return outcome;
  // Filling every marker is necessary for a working page and nowhere near sufficient. Run 8
  // reached zero markers on a page that throws on its first inline script, and its own
  // verify_page run had already said so. A check that FAILED, or one that passed and was
  // then edited past, both leave "it works" unestablished.
  if (pageCheck.lastPassed === false) return "partial";
  if (pageCheck.lastPassed === true && pageCheck.mutatedSince === true) return "partial";
  try {
    if (findUnfilledStubFiles(workspacePath, scope).count > 0) return "partial";
    // A RUN THAT NEVER CHECKED IS NOT A RUN THAT PASSED.
    //
    // The clauses above consult the page verdict only when the agent PRODUCED one, so an
    // agent that simply never calls verify_page escapes the check by saying nothing. The
    // second validation run did exactly that: eight edits, every marker filled, `outcome:
    // success` — on a page that dies with `Cannot read properties of undefined (reading
    // 'toLocaleString')` before it draws a thing.
    //
    // Silence is not evidence. When the run did not check, the check runs here instead; it
    // is the same scan the resume path uses and costs one pass over the output zone.
    if (pageCheck.lastPassed === undefined && pageCheck.unverifiedPageBroken === true) {
      return "partial";
    }
    return outcome;
  } catch {
    return outcome;
  }
}

export function describeMutatedWorkspaceFiles(
  paths: Iterable<string>,
  workspaceRoot: string,
): string[] {
  const lines: string[] = [];
  for (const relPath of paths) {
    if (lines.length >= 6) break;
    let sizeNote = "";
    let truncationNote = "";
    try {
      const abs = resolvePath(workspaceRoot, relPath);
      const stat = fs.existsSync(abs) ? fs.statSync(abs) : null;
      if (!stat?.isFile()) continue;
      sizeNote = ` (${stat.size} bytes on disk)`;
      const reason = artifactFileLooksTruncated({ path: abs, filename: relPath }, workspaceRoot);
      truncationNote = reason ? ` — INCOMPLETE: ${reason}` : "";
    } catch {
      // fall through: name the path even when it cannot be stat'd
    }
    lines.push(`- ${relPath}${sizeNote}${truncationNote}`);
  }
  return lines;
}

/** A step laya-browser took, as the response of the model call it replaces: one tool call, no text, no tokens. */
function drivenStepResponse(step: DrivenStep): LLMResponse {
  return {
    content: null,
    tool_calls: [step.toolCall],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    finishReason: "tool_calls",
  };
}

/** In place of a reply that did not come: the call failed, or there was no time left for it. */
const SAID_NOTHING: LLMResponse = { content: null, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" };

/**
 * Tools that observe or mutate LIVE, changing state — a browser page, a remote desktop, or the
 * Blender open on the user's computer. Their result is never safe to dedup/cache against an
 * earlier identical call, because the state changes between calls: e.g. after
 * site_fill_credentials submits a login, re-navigating to the same URL or re-snapshotting must
 * fetch the NEW post-login page, not replay the stale pre-login form. Caching these makes a
 * successful login look like it failed (and trips the blocked-iteration loop detector). The loop
 * detector still catches genuinely stuck repeats.
 *
 * A bridged MCP tool goes by its own name (mcp__playwright__browser_snapshot). The desktop
 * Blender's tools read a scene that changes under them: image_creator's second window screenshot
 * after an import was answered with the first one's file, taken before the import was drawn.
 */
export function isLiveStateTool(name: string): boolean {
  const own = name.replace(/^mcp__[a-z0-9_]+?__/i, "");
  return own.startsWith("browser_") || own.startsWith("computer_") || name.startsWith("mcp__blender__");
}

/** Whether a call failed because nobody gave its approval: a refusal, not a failure of the work. */
export function isApprovalGateFailure(text: string | undefined): boolean {
  if (!text) return false;
  return /\b(?:approval (?:timed out|expired|failed|was not granted|not granted|was withdrawn|explicitly denied)|execution denied by user|requires human approval|no approval channel)\b/i.test(text);
}

function buildApprovalRetryBlockedMessage(toolName: string, priorFailure: string): string {
  const normalized = priorFailure.replace(/\s+/g, " ").trim();
  return [
    `Tool '${toolName}' is no longer available in this sub-agent run because its human approval gate was not satisfied.`,
    normalized ? `Earlier approval result: ${normalized}` : "Earlier approval result: approval was not granted.",
    "Do not retry this approval-gated tool in the same run. Report the blocker and ask the user to retry when they can approve the prompt.",
  ].join(" ");
}

/** The synthetic tool result for a call the run's call-site block set refuses. The reason
 *  strings are the sub_agent_tool_blocked `reason` values; a tool the run never held gets the
 *  allow-list wording so that row and this text keep agreeing. */
function describeRunBlockedTool(toolName: string, reason: string): string {
  switch (reason) {
    case "evidence_cap_enforced":
      return `Tool '${toolName}' has been disabled — you have gathered enough evidence. Write your final answer now.`;
    // No "approval_gate_unresolved" case: that withdrawal is answered one check earlier by
    // approvalBlockedTools (buildApprovalRetryBlockedMessage, which also quotes the earlier
    // approval result), so nothing ever reaches this switch with that reason. The reason
    // string still exists — it is what the call site's audit row carries.
    case "search_backend_degraded":
      return `Tool '${toolName}' is disabled for the rest of this run: the search backend is degraded. Continue without it.`;
    case "delegation_cascade_failed":
      return `Tool '${toolName}' is disabled for the rest of this run: delegations have cascade-failed. Continue without it.`;
    default:
      // The four cases above are RUN_INTERNAL_WITHDRAWAL_REASONS — the same set warden.ts
      // exempts from its escape counter, imported from one module so the wording here and
      // the warden's classification cannot drift apart. Anything else (today only
      // "not_in_agent_tools") is a tool the run never held: allow-list wording, and the
      // warden does count that row.
      return isRunInternalWithdrawalReason(reason)
        ? `Tool '${toolName}' is disabled for the rest of this run: ${reason}. Continue without it.`
        : `Tool '${toolName}' is not in this agent's allowed tool set.`;
  }
}

function resolveSubAgentToolCap(toolName: string, isCoordinatorAgent: boolean): number | undefined {
  const orchestration = getConfig().orchestration;
  if (isCoordinatorAgent) {
    const cfgOverride = orchestration?.coordinatorToolCaps?.[toolName];
    if (cfgOverride !== undefined) return cfgOverride;
    const builtInOverride = COORDINATOR_SUB_AGENT_PER_TOOL_CAP_OVERRIDES[toolName];
    if (builtInOverride !== undefined) return builtInOverride;
  }
  const cfgOverride = orchestration?.subAgentToolCaps?.[toolName];
  if (cfgOverride !== undefined) return cfgOverride;
  return SUB_AGENT_PER_TOOL_CAPS[toolName];
}

function looksLikeNarratedToolCall(content: string): boolean {
  const preview = content.slice(0, 2000);
  if (!preview.trim()) return false;
  return /<tool_call>|<function=|<parameter=|\[Tool:/i.test(preview);
}

function looksLikeUnsupportedScanClaim(content: string): boolean {
  const preview = content.slice(0, 2000);
  if (!preview.trim()) return false;

  const blockingClaim = /\b(http\s*403|403 forbidden|forbidden|waf|rate limit(?:ing)?|bot detection|access restriction|access restrictions)\b/i.test(preview);
  const attemptedAction = /\b(attempt(?:ing|ed)?|scan(?:ning|ned)?|recon(?:naissance)?|navigat(?:e|ing|ed)|access(?:ing|ed)?|request(?:ing|ed)?)\b/i.test(preview);
  return blockingClaim && attemptedAction;
}

function looksLikeHallucinatedDelegationSummary(content: string): boolean {
  const preview = content.slice(0, 2000);
  if (!preview.trim()) return false;

  if (/let me check the agent outputs directly/i.test(preview)) {
    return true;
  }

  const mentionsAgentCompletion =
    /\b[a-z][a-z0-9_]*_agent\b[\s\S]{0,40}\b(completed|executed|finished)\b/i.test(preview) ||
    /\b(completed|executed|finished)\b[\s\S]{0,40}\b[a-z][a-z0-9_]*_agent\b/i.test(preview);
  if (mentionsAgentCompletion) {
    return true;
  }

  const completionClaim = /\b(task graph completed|all phases were executed|completed phases|engagement has been completed successfully|penetration test complete|pentest complete|test initiated|starting engagement)\b/i.test(preview);
  const referencedAgents = preview.match(/\b[a-z][a-z0-9_]*_agent\b/gi) ?? [];
  return completionClaim && referencedAgents.length >= 2;
}

/**
 * Detect the specific failure mode where a sub-agent's model exhausts its
 * completion budget without ever emitting a callable tool call.
 *
 * Observed live with content_writer + qwen3.6-35b-a3b for HTML SPA artifact
 * tasks: the model attempts to put the entire 30 KB document into a single
 * `write_file(content=...)` argument; the tool-call JSON outgrows the 8192
 * completion-token cap; the provider can't parse the truncated call and
 * returns empty content + empty tool_calls. The sub-agent then exits with
 * `iterations: 0, toolCount: 0, completionTokens >= maxTokens, output:
 * "Sub-agent produced no final response."` — and previously got recorded as
 * "completed/success" because the semantic-outcome heuristic only looked for
 * "not found / unable to / error:" in the empty-ish output.
 *
 * Caller already gates on `toolCount === 0`, so this only fires when no tool
 * ran at all.
 */
export function looksLikeExhaustedBudgetNoTool(output: string, stats: SubAgentExecutionStats): boolean {
  const trimmed = output.trim();
  // Canonical "model returned empty content" marker, or any trivially empty answer.
  const triviallyEmpty = trimmed.length < 60 || trimmed === "Sub-agent produced no final response.";
  if (!triviallyEmpty) return false;
  // Real signal that the model actually tried — a few thousand completion tokens
  // burned but no usable content reached the caller. 1500 is well above any
  // legitimate "the model decided this question had no answer" response, which
  // would normally cost <300 tokens.
  return stats.usage.completionTokens >= 1500;
}

/** What normalizeSubAgentOutput puts in place of a final answer the model left empty. */
const NO_FINAL_RESPONSE = "Sub-agent produced no final response.";

/** Shorter than this once trimmed, a final answer carries no finding: a token, a word, a bare number. */
export const NEAR_EMPTY_ANSWER_CHARS = 16;

/** The answer a run gave: its `<final_answer>` tag's content when it closed with one, else its text, and nothing for the runtime's placeholder. */
function finalAnswerText(output: string): string {
  const text = output.trim();
  return text === NO_FINAL_RESPONSE ? "" : (parseFinalAnswerTag(text)?.data ?? text).trim();
}

/**
 * A run that did nothing and said essentially nothing: it called no tool, left no artifact, and its
 * final answer (a `<final_answer>` tag's content when it closed with one) is empty — "empty" — or
 * shorter than NEAR_EMPTY_ANSWER_CHARS while the task asked it to gather — "near_empty". Undefined
 * for every other run.
 *
 * E2E core-build-site-company-facts (session d20e3c0a, 2026-10-12): browser_agent, handed
 * "Firmenwebsite http://www.nordlicht-werkzeuge.test/ lesen …", answered in two characters with no
 * tool call and 0 iterations. The run reported success, execute_plan counted the step done, and the
 * reply told the user the site had been visited and held no such data.
 *
 * Structural only. An empty answer is never a result, so it fails whatever the run was asked. A
 * short one can be a result — "Ja" to a yes/no question, "17" to a sum — and its length cannot tell
 * the two apart, so a short answer fails only when the task asked for gathering: the run holds a
 * tool that gathers from the web itself (agentCfgGathersDirectly, the reason such an agent is
 * picked), or the task names a web address. A run like that which called nothing read nothing, and
 * a handful of characters is not a finding from a page. A run that called any tool is judged as
 * before, however short its answer.
 */
export function emptyAnswerWithoutWork(
  output: string,
  run: { toolCount: number; artifactCount: number; availableTools: readonly string[] | undefined; task: string },
): "empty" | "near_empty" | undefined {
  if (run.toolCount > 0 || run.artifactCount > 0) return undefined;
  const answer = finalAnswerText(output);
  if (answer.length === 0) return "empty";
  if (answer.length >= NEAR_EMPTY_ANSWER_CHARS) return undefined;
  const askedToGather = agentCfgGathersDirectly({ ...(run.availableTools ? { tools: [...run.availableTools] } : {}) })
    || taskNamesWebAddress(run.task);
  return askedToGather ? "near_empty" : undefined;
}

function rejectSuspiciousNoToolOutput(
  opts: SubAgentRunOptions,
  stats: SubAgentExecutionStats,
  output: string,
  turnTimeoutMs: number | undefined,
  runStartedAt: number,
  /** The tools the agent holds and the artifacts the run left, for emptyAnswerWithoutWork. */
  run: { availableTools: readonly string[] | undefined; artifactCount: number },
): SubAgentRunResult | null {
  if (stats.toolCount > 0) return null;

  const failureStats: SubAgentExecutionStats = {
    ...stats,
    outcome: "failure",
    terminalState: "error",
  };

  let reason: string | null = null;
  if (looksLikeHallucinatedDelegationSummary(output)) {
    reason = "claimed delegated work completed without executing any tool calls";
  } else if (looksLikeNarratedToolCall(output)) {
    reason = "emitted narrated tool-call text without executing any tool calls";
  } else if (looksLikeUnsupportedScanClaim(output)) {
    reason = "reported scan blocking or HTTP findings without executing any tool calls";
  } else if (looksLikeExhaustedBudgetNoTool(output, stats)) {
    // Qwen failure mode: the model tries to inline a large artifact (HTML/JS/CSS)
    // as a single huge write_file argument. The tool-call JSON exceeds the 8192
    // completion-token cap, the provider can't parse the truncated call, and
    // returns empty content + empty tool_calls. Previously this was misclassified
    // as `outcome: "success", terminalState: "completed"` because the
    // semantic-outcome regex didn't match the canonical
    // "Sub-agent produced no final response." string. Now it's a real failure
    // so the orchestrator surfaces it instead of inlining the artifact as a
    // chat code block.
    // Two different failures land here and the difference decides the fix, so do not
    // assert one. Inlining a large artifact leaves a long OUTPUT; burning the budget
    // on reasoning leaves almost none (observed: 97,714 reasoning characters, 32,768
    // completion tokens, zero tools, 36 minutes — the previous wording blamed
    // inlining and would have sent the next reader after the wrong cause).
    // Say what actually happened, and do NOT name a token budget. There is no fixed
    // completion ceiling any more: max_tokens is derived per request as
    // contextWindow - prompt - reserve (providers/lmstudio.ts computeOutputTokenBudget).
    // The old wording ("exhausted completion budget … raise its token budget") survived
    // that change and became false in both halves — measured: 19,806 completion tokens
    // against a derived budget near 113,000, stopped by the reasoning-burn supervisor,
    // not by any ceiling. It sent every reader, and the operator, after a budget that
    // was not the constraint. Neither branch may mention a budget the run never hit.
    reason = output.trim().length > 400
      ? "produced a long answer but called no tool — the model inlined a large artifact instead of using a focused write_file/generate_website call"
      : "reasoned without acting: it generated at length, called no tool, and produced almost no output. Raising the token budget will not help — the budget was not the limit. Give it a smaller, more concrete first step, or one that names the file to write";
  } else {
    // Last, so a run the checks above can name more precisely keeps their reason.
    const nothing = emptyAnswerWithoutWork(output, {
      toolCount: stats.toolCount,
      artifactCount: run.artifactCount,
      availableTools: run.availableTools,
      task: opts.task,
    });
    if (nothing === "empty") {
      reason = "returned no answer and called no tool";
    } else if (nothing === "near_empty") {
      reason = `answered in ${finalAnswerText(output).length} characters without calling any tool, so it gathered nothing for this task`;
    }
  }

  if (!reason) return null;

  const error = `Sub-agent error: '${opts.agentName}' ${reason}.`;

  logAudit(
    "sub_agent_completed",
    {
      agentName: opts.agentName,
      iterations: stats.iterations,
      resultLength: output.length,
      promptChars: stats.promptChars,
      userContentChars: stats.userContentChars,
      toolCount: stats.toolCount,
      usage: stats.usage,
      model: stats.model,
      durationMs: Date.now() - runStartedAt,
      outcome: failureStats.outcome,
      terminalState: failureStats.terminalState,
      suspiciousNoToolOutput: true,
      suspiciousNoToolReason: reason,
    },
    { sessionId: stats.sessionId, severity: "warn" }
  );

  // Shared root, like every other writer and reader of this ledger — see the note at the
  // appendOutcome call in the run's own finalizer. A per-user root splits one deployment ledger
  // into one per account, and the readers only ever look at the shared one.
  // For the account the run is for, like the run's other outcomes (recordOutcome).
  const account = recordAccount(toolCallIdentity(opts));
  appendOutcome(getConfig().workspacePath, {
    ts: new Date().toISOString(),
    agent: opts.agentName,
    task: opts.task.slice(0, 200),
    outcome: "failure",
    iterations: stats.iterations,
    totalTokens: stats.usage.totalTokens,
    durationMs: Date.now() - runStartedAt,
    timeoutMs: turnTimeoutMs,
    error: reason,
    ...(account ? { account } : {}),
  });

  return { output: error, stats: failureStats };
}

function normalizeSubAgentOutput(content: string | null | undefined): string {
  const normalized = typeof content === "string" ? content.trim() : "";
  return normalized.length > 0 ? normalized : NO_FINAL_RESPONSE;
}

export function summarizeToolAuditMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!metadata) return undefined;

  const summary: Record<string, unknown> = {};
  for (const key of [
    "query",
    "rewrittenQuery",
    "resultCount",
    "backend",
    "requestedBackend",
    "attemptedBackends",
    "url",
    "fetchMethod",
    "contentType",
    "contentLength",
    // How many of the page's links web_fetch listed for the model; outputChars alone cannot
    // say whether an agent that guessed a URL had been shown the real one.
    "linkCount",
    "outputPath",
    "filename",
    "previewMode",
    // How a sandbox execution ended, and how much it printed (tools/shell.ts printedChars): the
    // only way to tell a silent run from a productive one in the audit, whose resultPreview of a
    // silent run is the placeholder "(no output)".
    "exitCode",
    "programOutputChars",
    "timedOut",
    // Which tree the git sandbox mounted: "caller" (narrowed to this agent's own workspace root)
    // or "repo" (the whole deployment tree, only for the full-scope maintenance agent). E2E reads
    // it on the sub_agent_tool_call row to prove a delegated git agent never reached the repo.
    "mountScope",
    // web_table's one namespaced key (pages, table, computed values, fetchFailed): flat fields
    // would collide with other tools' keys, and any key not listed here is dropped.
    "webTable",
  ]) {
    if (key in metadata) {
      summary[key] = metadata[key];
    }
  }

  const ranking = metadata["ranking"];
  if (ranking && typeof ranking === "object") {
    const rankingRecord = ranking as Record<string, unknown>;
    const topResults = Array.isArray(rankingRecord["topResults"])
      ? rankingRecord["topResults"]
          .slice(0, 3)
          .map((entry) => {
            if (typeof entry !== "object" || entry === null) {
              return entry;
            }
            const value = entry as Record<string, unknown>;
            return {
              title: typeof value["title"] === "string" ? value["title"] : undefined,
              url: typeof value["url"] === "string" ? value["url"] : undefined,
              score: typeof value["score"] === "number" ? value["score"] : undefined,
            };
          })
      : [];
    if (topResults.length > 0) {
      summary["ranking"] = { topResults };
    }
  }

  if (Array.isArray(metadata["artifacts"])) {
    summary["artifactCount"] = metadata["artifacts"].length;
  }
  if (Array.isArray(metadata["accounts"])) {
    summary["accountCount"] = metadata["accounts"].length;
  }
  if (Array.isArray(metadata["messages"])) {
    summary["messageCount"] = metadata["messages"].length;
  }

  const message = metadata["message"];
  if (message && typeof message === "object") {
    const value = message as Record<string, unknown>;
    const messageSummary: Record<string, unknown> = {};
    for (const key of ["accountId", "mailbox", "uid", "subject", "from", "date"]) {
      if (key in value) {
        messageSummary[key] = value[key];
      }
    }
    if (Object.keys(messageSummary).length > 0) {
      summary["message"] = messageSummary;
    }
  }

  return Object.keys(summary).length > 0 ? summary : undefined;
}

function buildSubAgentToolAuditPayload(params: {
  agentName: string;
  tool: string;
  phase: "start" | "done";
  args?: Record<string, unknown>;
  toolCallId?: string;
  deterministic?: boolean;
  result?: ToolResult;
  errorText?: string;
  resultPreview?: string;
  successOverride?: boolean;
  cachedResult?: boolean;
  skippedReason?: string;
  /** The call ran side by side with the response's other network reads (prefetchParallelToolCalls). */
  ranAlongside?: boolean;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    agentName: params.agentName,
    tool: params.tool,
    phase: params.phase,
  };

  if (params.toolCallId) payload["toolCallId"] = params.toolCallId;
  if (params.deterministic) payload["deterministic"] = true;
  if (params.args && Object.keys(params.args).length > 0) payload["args"] = params.args;
  if (params.cachedResult) payload["cachedResult"] = true;
  if (params.skippedReason) payload["skippedReason"] = params.skippedReason;
  if (params.ranAlongside) payload["ranAlongside"] = true;

  if (params.phase === "done") {
    const success = params.result ? params.result.success : (params.successOverride ?? !params.errorText);
    payload["success"] = success;

    const error = truncateToolAuditText(params.result?.error ?? params.errorText, 220);
    if (error) payload["error"] = error;

    const metadata = params.result?.metadata && typeof params.result.metadata === "object"
      ? summarizeToolAuditMetadata(params.result.metadata)
      : undefined;
    if (metadata) payload["metadata"] = metadata;

    const outputChars = params.result?.output.length;
    if (typeof outputChars === "number") payload["outputChars"] = outputChars;

    const preview = params.resultPreview
      ?? (params.result?.success
        ? truncateToolAuditText(params.result.output)
        : truncateToolAuditText(params.result?.error ?? params.errorText ?? params.result?.output));
    if (preview) payload["resultPreview"] = preview;
  }

  return payload;
}

/** Failed tool calls a run hands back (failuresToHandBack). */
const MAX_RECORDED_TOOL_FAILURES = 6;
/** Distinct pages a run hands back from its views of the open browser tab. */
const MAX_VIEWED_TAB_PAGES = 8;
/** Distinct files a run hands back that its calls saved without making them artifacts. */
const MAX_SAVED_FILES = 16;

/**
 * The first line of a failed call's error, as the orchestrator is shown it. That frame is built
 * from metadata, after the redaction and framing scans have run on the result text, so the line
 * gets both here.
 */
function firstToolErrorLine(result: ToolResult): string {
  const text = result.error?.trim() || result.output.trim();
  // Redact BEFORE cutting: a secret that straddles the cut would keep a prefix too short for any
  // pattern to recognise, and this line travels to the browser and into stored metadata.
  const scan = scanOutput(text, { surface: "tool_output" });
  const redacted = !scan.safe && scan.redacted ? scan.redacted : text;
  const line = (redacted.split(/\r?\n/).find((entry) => entry.trim()) ?? "").trim().slice(0, 240);
  return neutralizeToolResultFraming(line);
}

/**
 * The failed calls a run hands back, in call order: the last one for every file a call meant to write, then the
 * last one of every tool, then the most recent of the rest, which are the ones any recovery followed. Picked by
 * recency alone, a write that failed fell out behind six wrong guesses at a file name, and nobody could tell any
 * more that the answer's "saved" was false (agent/unwritten-file-claims.ts).
 */
function failuresToHandBack(failures: readonly SubAgentToolFailure[]): SubAgentToolFailure[] {
  const newestFirst = [...failures].reverse();
  const lastOfEach = (key: "target" | "tool"): SubAgentToolFailure[] => newestFirst.filter((failure, index) =>
    failure[key] !== undefined && newestFirst.findIndex((other) => other[key] === failure[key]) === index);
  const byWorth = new Set([...lastOfEach("target"), ...lastOfEach("tool"), ...newestFirst]);
  const kept = [...byWorth].slice(0, MAX_RECORDED_TOOL_FAILURES);
  return failures.filter((failure) => kept.includes(failure));
}

/** The well-formed entries of a `specialistToolFailures` value another delegation handed back. */
export function readToolFailures(value: unknown): SubAgentToolFailure[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): SubAgentToolFailure[] => {
    if (!entry || typeof entry !== "object") return [];
    const { agent, tool, error, declinedByUser, target } = entry as Record<string, unknown>;
    if (typeof tool !== "string" || typeof error !== "string") return [];
    return [{
      ...(typeof agent === "string" ? { agent } : {}),
      tool,
      error,
      ...(typeof target === "string" && target ? { target } : {}),
      ...(declinedByUser === true ? { declinedByUser } : {}),
    }];
  });
}


/** Floor for the parent-remaining-budget clamp (orchestration.clampSubAgentTimeoutToParent): even
 * when the parent turn is nearly out of time, give a delegated sub-agent at least this long so it can
 * synthesize a usable partial rather than instantly aborting. The parent's abort signal still caps
 * the true wall-clock, so this cannot exceed the turn's hard deadline. */
const SUB_AGENT_MIN_CLAMP_MS = 30_000;

/** Pure clamp for D3: a sub-agent must never be handed more time than the parent turn has LEFT.
 * Returns `min(resolvedMs, max(floorMs, deadlineMs - nowMs))` — never larger than the resolved
 * timeout (a clamp only reduces), never below the floor (so a nearly-exhausted turn still lets the
 * specialist synthesize a partial). No deadline, or an unbounded (≤0) resolved budget, passes through
 * unchanged. Pure/exported for direct unit testing. */
export function clampSubAgentTimeoutToRemaining(
  resolvedMs: number,
  deadlineMs: number | undefined,
  nowMs: number,
  floorMs: number = SUB_AGENT_MIN_CLAMP_MS,
): number {
  if (typeof deadlineMs !== "number" || resolvedMs <= 0) return resolvedMs;
  return Math.min(resolvedMs, Math.max(floorMs, deadlineMs - nowMs));
}

export interface SubAgentRunOptions {
  agentName: string;
  task: string;
  /** Optional human-readable title for this delegation, set by the caller via
   * delegate_to_agent's `taskTitle` argument or by the discovery-fallback
   * rewriter. The runner uses it to detect "this task was routed via the
   * no-specialist-match fallback path", which short-circuits its own
   * discovery passes (Fix 4) — without this signal, every coordinator that
   * receives a fallback-routed task wastes 2 LLM rounds redoing the same
   * search_agents/search_workflows call the parent already failed on. */
  taskTitle?: string;
  context?: string;
  /** What the delegating call declared this run must hand back (DelegationDeliverable in
   * tools/delegation-artifact-classification.ts). A run declared "answer" is never classified as a
   * staged build; undeclared and "file" are classified by the task and the tools, as before. */
  deliverable?: DelegationDeliverable;
  /** What the user typed this turn. Rendered once into the first message, right after the task,
   * and passed on to this run's own delegations. */
  turnUserWords?: TurnUserWords;
  parentSessionId: string;
  workspacePath: string;
  /** Authenticated user that owns the parent turn — propagated so sub-agents
   * enforce the same per-user resource access (mail, credentials, compute). */
  userId?: string;
  /** The same owner whole: `userId` with its account id or principal kind, set together with it
   *  from one identity. The run's tools and its records derive storage from it; without it the
   *  name is paired with the ambient identity (runtime/user-scope.ts pairedIdentity). */
  identity?: Identity;
  /** The authenticated role of the person the run answers to (ToolContext.userRole). Unset, the
   *  run takes the one its caller's work carries (RequestContext.callerRole), so a path that
   *  threads no role still hands it down; a surface with nobody signed in sets neither. */
  userRole?: string;
  /** Owning conversation session for KB scope checks (ephemeral KB workers only) —
   * propagated onto the sub-agent's ToolContext so its KB access resolves against
   * the originating session rather than its rewritten per-run sub-session id. */
  kbAccessSessionId?: string;
  allowedAgents?: string[];
  signal?: AbortSignal;
  /** Aborted to have the run wrap up after its current step and hand back what it has, as at its
   *  deadline (ToolContext.windDownSignal): a paused fan-out's caller stopped it. */
  windDownSignal?: AbortSignal;
  /** The run is one piece of a fan-out whose caller reads the user's message and decides what it
   *  changes (agent/steering-checkpoint.ts fanOutRunOptions): the run does not read the message,
   *  and neither do the runs it starts. */
  callerDecidesOnSteering?: boolean;
  /** What that caller tells this piece while it runs (the resuming call's `tell`): read at each
   *  iteration, from where the run left off. */
  callerNotes?: CallerNotes;
  approvalCallback?: ToolContext["approvalCallback"];
  onProgress?: (event: SubAgentProgressEvent) => void;
  /** The turn's progress reporter (agent/turn-progress.ts), for the run's own delegations: a coordinator's specialists tell their finishes. */
  reportProgress?: ToolContext["reportProgress"];
  onPersonAsked?: ToolContext["onPersonAsked"];
  humanInLoopSteps?: string[];
  onComputerAction?: (action: { computerSessionId: string; actionType: string; [key: string]: unknown }) => void;
  onComputerScreenshot?: (screenshot: { computerSessionId: string; dataUrl: string; width: number; height: number; [key: string]: unknown }) => void;
  onComputerSessionState?: (sessionState: { computerSessionId: string; state: string; [key: string]: unknown }) => void;
  /** Override the agent's configured maxIterations for this invocation. 0 disables the cap. */
  maxIterationsOverride?: number;
  /** Override the agent's timeout for this invocation in ms. 0 disables the timeout. */
  turnTimeoutOverrideMs?: number;
  /** Shared orchestration state for nested delegated runs. Internal. */
  swarmState?: SwarmState;
  /** Optional live callback whenever nested swarm state changes. Internal. */
  onSwarmState?: (state: SwarmState) => void;
  /** Shared turn-local delegation counters for nested runs. Internal. */
  _turnAgentCounts?: Map<string, number>;
  /** The turn's looped delegated runs (ToolContext._turnLoopRuns), shared with nested runs. Internal. */
  _turnLoopRuns?: import("./delegation-loop-notes.js").TurnLoopRecord[];
  /** Shared per-agent delegation repeat-cap overrides for nested runs. Internal. */
  _turnAgentRepeatLimitOverrides?: Record<string, number>;
  /** Shared total delegation budget override for nested runs. Internal. */
  _turnTotalDelegationLimitOverride?: number;
  /** Active reusable workflow execution stack for nested workflow/self-reentry guards. Internal. */
  _workflowExecutionStack?: string[];
  /** Absolute epoch-ms deadline of the PARENT turn, propagated so this sub-agent can clamp its own
   * timeout to the remaining budget (orchestration.clampSubAgentTimeoutToParent). Internal. */
  _turnDeadlineMs?: number;
  /** Inline config — bypasses config lookup (used by agent_factory for ephemeral agents) */
  inlineConfig?: import("../config/schema.js").SubAgentConfig;
  /**
   * E18: Soft deadline — when Date.now() >= softDeadlineMs the runner injects a
   * wrap-up nudge so the agent calls share_finding and produces a final answer
   * before the hard timeout fires. Set by coordinators to allocate a fraction
   * of their own budget to each delegated specialist.
   */
  softDeadlineMs?: number;
  /**
   * Eval transport only, ignored by the in-process runner: which arm of a
   * pinned-vs-composed comparison this attempt belongs to. "composed" tells the
   * gateway runner to omit the `--agent` override so live routing/bidding picks
   * the agents instead. Absent ⇒ "pinned" ⇒ previous behavior.
   */
  _evalArm?: "pinned" | "composed";
}

export interface SubAgentProgressEvent {
  agentName: string;
  /** A run says "started", and once it is over "completed" or, when it failed, was stopped or ran out
   *  of time, "ended": that one is for whoever counts the runs at work, and no page is told of it. */
  kind: "started" | "thinking" | "tool_start" | "tool_done" | "completed" | "ended" | "reasoning";
  iteration: number;
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: string;
  metadata?: Record<string, unknown>;
  summary?: string;
  /** Chain-of-thought text for kind="reasoning" — the model's thinking for
   * this iteration, surfaced to the UI (behind a debug toggle) and audits. */
  reasoning?: string;
  /** For kind="thinking": what the specialist is doing — planning its next step, composing a
   * long reply (`chars` of it so far), or reading a message the user sent mid-turn. The page
   * words it in the user's language; `summary` stays the English line for the logs. */
  activity?: "planning" | "composing" | "steering";
  chars?: number;
}

export interface SubAgentExecutionStats {
  agentName: string;
  sessionId: string;
  promptChars: number;
  userContentChars: number;
  toolCount: number;
  toolNames: string[];
  iterations: number;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  maxIterations: number;
  model: string;
  capabilities: string[];
  outcome?: SubAgentOutcome;
  terminalState?: "completed" | "max_iterations" | "timeout" | "cancelled" | "error" | "missing_config" | "missing_tools" | "refused";
  containerColdStartMs?: number;
  containerBootstrapMs?: number;
  containerRuntimeMs?: number;
}

/**
 * A tool call that ran inside a delegated run and failed. The delegating tools carry these up as
 * `specialistToolFailures`, and the orchestrator's frame lists them beside the specialist's own
 * account (agent/tool-result-format.ts).
 */
export interface SubAgentToolFailure {
  agent?: string;
  tool: string;
  /** First line of the error, redacted. */
  error: string;
  /** The workspace file the call meant to write (its output_file, or a write tool's path): an
   *  answer that names it as saved names a file that was never written (failedWriteTarget). */
  target?: string;
  /** The call did nothing because the person said no to it (a Skip, a declined approval) or nobody
   *  approved it: listed as that, not as a failure of the work. */
  declinedByUser?: true;
  /** The call came back before it did anything (`heldBack` in the result's metadata): the tool asked
   *  the agent, as generate_video does about its tier, or the person wants it differently (then
   *  `wantedDifferently` as well). Taken off the list when a later call of the tool succeeds:
   *  that call was the answer, and nothing failed. */
  heldBack?: true;
  wantedDifferently?: true;
}

/**
 * The loop brake acted on this run (agents.performance.loopBrake). Structured, so a delegating
 * caller can tell the orchestrator what the run looped on without reading its text: the frame's
 * "PARTIAL PROGRESS" says a looped run and an honestly interrupted one alike, and six sniffers key
 * on those words, so they cannot carry the difference.
 *
 * Set at the FIRST enforcement and never cleared. It says the brake acted, not that the run
 * failed: a run can be refused once, change course and finish. `endedRun` and the run's own
 * stats.outcome / stats.terminalState say how it ended.
 */
export interface SubAgentLoopEnforced {
  /** The tool the run kept calling. */
  tool: string;
  /** Its arguments as sent, compact JSON clipped to LOOP_TARGET_MAX_CHARS: the path, pattern or URL
   *  it was stuck on. Model-chosen text, so it may hold words from the task. */
  target: string;
  /** "refuse": identical (tool, arguments) calls since the run's last successful write, the refused
   *  one included (4 on the first refusal). "busy_stall": how often that (tool, arguments) was
   *  issued during the stalled windows, the most frequent call there. */
  repeats: number;
  /** "refuse": the 4th identical call was withdrawn (classifyCallReplay). "busy_stall": the progress
   *  supervisor wound the run down after STALL_LIMIT busy windows with nothing new (verdict "looping"). */
  via: "refuse" | "busy_stall";
  /** The enforcement ended the run: the busy-stall wind-down always does; a refusal does when the
   *  model kept calling and the blocked-iteration stop fired in an iteration with a refusal in it. */
  endedRun: boolean;
}

/**
 * The warden's emergency stop wound this run down (warden.ts registerWardenRunStop): a tool_storm,
 * or another kill-switch alert that named the run's own session id. Like the supervisor's wind-down
 * it ends the run on its next iteration with what it has, so read it with stats.terminalState
 * ("timeout", or "completed" when the synthesis succeeded).
 */
export interface SubAgentWardenStop {
  /** The alert type, e.g. "tool_storm". */
  alert: string;
}

export interface SubAgentRunResult {
  output: string;
  stats: SubAgentExecutionStats;
  artifacts?: Record<string, unknown>[];
  /** The run's failed tool calls, recovered from or not; at most MAX_RECORDED_TOOL_FAILURES of them
   *  (failuresToHandBack). */
  toolFailures?: SubAgentToolFailure[];
  /** Present only when the loop brake acted on this run; see SubAgentLoopEnforced. */
  loopEnforced?: SubAgentLoopEnforced;
  /** Present only when the warden's emergency stop ended this run; see SubAgentWardenStop. */
  wardenStop?: SubAgentWardenStop;
  /** Present only when the run (or a run it delegated to) executed code or masked unobserved
   *  figures; see DelegatedExecutionRecord. */
  executions?: DelegatedExecutionRecord;
  /** Present only when the run delegated and a run of it masked figures: each such run with its own
   *  name and files (the delegated ones as they came back, and this run when its own account did),
   *  so its delegation can tell the turn which run that was. See MaskedDelegatedRun. */
  maskedRuns?: MaskedDelegatedRun[];
  /** Present only when the run computed aggregates with web_table: the figure keys (figureKey, two
   *  digits or more) of the values it computed, at most 32. A reply that states one of them is not
   *  re-synthesized for coverage (agent/runtime.ts enforceDelegateCoverage). */
  computedAggregateKeys?: string[];
  /** Present only when the run's own views of the open browser tab (a snapshot or screenshot) that
   *  succeeded reported the page they showed: those page URLs, distinct, the first
   *  MAX_VIEWED_TAB_PAGES. tools/sub-agent.ts fails a run of an agent that only reads the tab when
   *  every one is the browser's empty page. */
  viewedTabPages?: string[];
  /** Present only when calls of the run saved files that are no artifacts of their own, reported as
   *  `savedPath` (a mail attachment fetched into the workspace): their workspace paths, distinct, the
   *  first MAX_SAVED_FILES. Files the run wrote all the same: a delegation's verdict counts them
   *  (tools/delegation-artifact-classification.ts DelegationRunSignals.savedFiles). */
  savedFiles?: string[];
  /** Present only when a call of the run, or of a run it delegated to, did something elsewhere that can have made or
   *  changed a file there (OTHER_MACHINE_WRITING_TOOLS; not one that failed or that the person refused). Such a file never
   *  shows here, so its absence proves nothing: the run itself is asked (agent/answer-question.ts), and the turn asks
   *  once more before it builds the file or denies that one was saved (agent/work-elsewhere.ts). */
  workedElsewhere?: true;
  /** QPR-004: the turn's quality scorecard when the transport surfaces one
   *  (gateway-routed eval runs capture the turn_scorecard audit event). */
  qualityScorecard?: import("./turn-scorecard.js").TurnQualityScorecard;
}

/**
 * The first answer of a run the arithmetic check sent back for one corrective iteration
 * (orchestration.subAgentArithmeticCheck "nudge"), or the calculation check did
 * (orchestration.calculationGuard). It is created by runSubAgentWithStats because
 * several exits of the loop never pass through withArtifacts (a suspicious answer, a rescue, the
 * timeout synthesis), so the wrapper is the one point every exit passes. `settled` is set when the
 * corrective answer is a real one; until then any exit returns the held answer instead.
 */
interface ArithmeticHold {
  answer?: SubAgentRunResult;
  settled: boolean;
}

/**
 * Whether a run has said that it completed. Seven of its exits say so, and the others (a model call
 * that failed, a timeout, a Stop, a refusal) said nothing: the run counted as one at work for the rest
 * of the turn, and the chat went on reporting "still on it" while it only waited for the person.
 * The wrapper says "ended" for those, as ArithmeticHold's the one point every exit passes.
 */
interface RunEnding {
  saidCompleted: boolean;
}

/**
 * The held answer in place of an exit the corrective iteration ended in: its output and outcome,
 * with the usage and iteration count the run actually spent. The exit's own completion audit and
 * ledger row stay as written; this row explains the substitution.
 */
function releaseArithmeticHold(hold: ArithmeticHold, exit: SubAgentRunResult | undefined, failure?: unknown): SubAgentRunResult {
  const held = hold.answer!;
  logAudit("guardrail_flagged", {
    type: "sub_agent_arithmetic_hold_returned",
    agentName: held.stats.agentName,
    exitTerminalState: exit?.stats.terminalState ?? "error",
    ...(failure !== undefined ? { error: (failure instanceof Error ? failure.message : String(failure)).slice(0, 200) } : {}),
  }, { sessionId: held.stats.sessionId, severity: "warn" });
  if (!exit) return held;
  return { ...held, stats: { ...held.stats, usage: { ...exit.stats.usage }, iterations: exit.stats.iterations } };
}

/**
 * The arithmetic nudge (pass^k-relevant). With web_table at hand it does not state the sum of the
 * written terms: 604 replacing 609 is still wrong when a term was misread (Südtal is 596), and
 * would then look consistent. Without a computing tool that exact sum is the only exact fact the
 * runtime has, and checking each term comes first.
 */
function arithmeticNudgeText(mismatch: ArithmeticMismatch, webTable: boolean): string {
  const chain = `${describeChain(mismatch)} (${mismatch.terms.length} terms) does not come to ${mismatch.stated}`;
  return webTable
    ? `ARITHMETIC CHECK: in your answer, ${chain}. Take that total from web_table over the page instead of adding it yourself, then give your complete final answer again.`
    : `ARITHMETIC CHECK: in your answer, ${chain}; those terms add up to ${mismatch.computed}. Check each term against your sources, then give your complete final answer again with the corrected figures.`;
}

export async function runSubAgentWithStats(opts: SubAgentRunOptions): Promise<SubAgentRunResult> {
  // Dual-emit native `starlingai.*` attrs AND standard `gen_ai.*` semconv attrs
  // (with the `invoke_agent {name}` span name + token usage) so a GenAI-aware
  // backend renders this as an agent invocation — additive, nothing removed.
  return withSpan(
    genAi.agentSpanName(opts.agentName),
    {
      ...genAi.agentAttributes(opts.agentName),
      "starlingai.agent.name": opts.agentName,
      "starlingai.session.parent": opts.parentSessionId,
      "starlingai.task.preview": opts.task.slice(0, 240),
    },
    async (span) => {
      // Establish this run's own attribution context, inheriting the caller's identity
      // and scope. The sub-session id is attached from inside the run (it is minted
      // there); agentName/callSite are known here.
      const result = await runWithRequestContext(
        {
          // Inherit the caller's identity and scope wholesale — a sweep's pre-resolved
          // userScopeSegment is lossy to re-derive, so listing fields by hand drops it.
          ...(currentRequestContext() ?? {}),
          // A role the caller threads explicitly is the one this run's own delegations inherit.
          ...(opts.userRole ? { callerRole: opts.userRole } : {}),
          agentName: opts.agentName,
          callSite: "sub_agent",
          // This run mints its own session id (attachRequestSessionId, below); inheriting
          // the parent's would attribute every sub-agent call to the parent turn.
          sessionId: undefined,
          // The person hears the turn's answer, not what this run writes for it, and the turn's
          // assistant decides what stands on a stage. What this run's tools return can be shown there.
          spoken: undefined,
          stage: undefined,
        },
        async () => {
          const hold: ArithmeticHold = { settled: false };
          const ending: RunEnding = { saidCompleted: false };
          let exit: SubAgentRunResult | undefined;
          opts.onProgress?.({
            agentName: opts.agentName,
            kind: "started",
            iteration: 0,
            summary: `Started delegated work in ${opts.agentName}.`,
          });
          try {
            exit = await runSubAgentWithStatsInner(opts, hold, ending);
          } catch (err) {
            if (hold.answer && !hold.settled) return releaseArithmeticHold(hold, undefined, err);
            throw err;
          } finally {
            if (!ending.saidCompleted) opts.onProgress?.({ agentName: opts.agentName, kind: "ended", iteration: exit?.stats.iterations ?? 0 });
          }
          return hold.answer && !hold.settled ? releaseArithmeticHold(hold, exit) : exit;
        },
      );
      span.setAttribute("starlingai.agent.iterations", result.stats.iterations);
      span.setAttribute("starlingai.agent.toolCount", result.stats.toolCount);
      if (result.stats.terminalState) {
        span.setAttribute("starlingai.agent.terminalState", result.stats.terminalState);
      }
      span.setAttribute("starlingai.agent.tokens", result.stats.usage.totalTokens);
      span.setAttributes(genAi.usageAttributes(result.stats.usage.promptTokens, result.stats.usage.completionTokens));
      return result;
    },
  );
}

async function runSubAgentWithStatsInner(opts: SubAgentRunOptions, arithmeticHold: ArithmeticHold, ending: RunEnding): Promise<SubAgentRunResult> {
  const config = getConfig();
  const agentCfg = opts.inlineConfig ?? config.subAgents[opts.agentName];
  const runStartedAt = Date.now();

  if (!agentCfg) {
    return {
      output: `Sub-agent '${opts.agentName}' is not defined in config.subAgents`,
      stats: {
        agentName: opts.agentName,
        sessionId: `sub:${opts.parentSessionId}:${opts.agentName}:missing`,
        promptChars: 0,
        userContentChars: opts.task.length + (opts.context?.length ?? 0),
        toolCount: 0,
        toolNames: [],
        iterations: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: DEFAULT_MAX_ITERATIONS,
        model: "",
        capabilities: [],
        outcome: "failure",
        terminalState: "missing_config",
      },
    };
  }

  // An agent that maintains the deployment (workspaceAccess "full") works from the shared root and
  // writes the config zones for every account. A caller whose role ranks below
  // agents.fullScopeMinRole is refused here, the one point every delegation path reaches, before
  // any model call and before anything is written; an extension's authorizeAgentRun hook is asked
  // first (agent/full-scope-agent-floor.ts). The role is the one its caller threads, else the one
  // the run inherited from the work that started it, else, for a run done for an account (a queued
  // job, a scheduled run), the role that account holds now.
  const caller = runCaller({ role: opts.userRole, identity: opts.identity });
  const refusal = await agentRunRefusal({ agentName: opts.agentName, agentConfig: agentCfg, ...caller });
  if (refusal) {
    log.warn({ agentName: opts.agentName, role: refusal.role, deniedBy: refusal.deniedBy }, "Refusing a sub-agent run: the caller may not run this agent");
    logAudit("agent_run_refused", {
      agent: opts.agentName,
      role: refusal.role ?? null,
      deniedBy: refusal.deniedBy,
      ...(agentCfg.workspaceAccess ? { workspaceAccess: agentCfg.workspaceAccess } : {}),
    }, { sessionId: opts.parentSessionId, severity: "warn" });
    return {
      output: refusal.reason,
      stats: {
        agentName: opts.agentName,
        sessionId: `sub:${opts.parentSessionId}:${opts.agentName}:refused`,
        promptChars: 0,
        userContentChars: opts.task.length + (opts.context?.length ?? 0),
        toolCount: 0,
        toolNames: [],
        iterations: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: agentCfg.maxIterations ?? DEFAULT_MAX_ITERATIONS,
        model: "",
        capabilities: agentCfg.capabilities ?? [],
        outcome: "failure",
        terminalState: "refused",
      },
    };
  }

  // An agent with no tool to do its work in this process (agentCfgHasNoUsableTools), such as one
  // whose tools are all bridged from an MCP server that is down. Routing no longer offers it, but a
  // delegation that names it still reached the run below, which keeps only the registered tools
  // without saying so: process_memory_keeper, named while processmem was unreachable, ran with
  // read_shared_facts and share_finding and reported success (E2E 2026-10-08,
  // guards-list-files-on-a-file). It fails here instead, before any model call and without an
  // outcome record, and names the tools it lacks, so the delegation can pick another agent.
  if (agentCfgHasNoUsableTools(agentCfg)) {
    const unusable = agentCfgDomainTools(agentCfg);
    const named = unusable.length > 8 ? `${unusable.slice(0, 8).join(", ")} (+${unusable.length - 8} more)` : unusable.join(", ");
    log.warn({ agentName: opts.agentName, unusable }, "Refusing a sub-agent run: none of the agent's tools is available in this process");
    return {
      output: `Sub-agent '${opts.agentName}' cannot run: none of the tools it works with is available in this process (${named}). It did no work. Give this task to another agent.`,
      stats: {
        agentName: opts.agentName,
        sessionId: `sub:${opts.parentSessionId}:${opts.agentName}:no-tools`,
        promptChars: 0,
        userContentChars: opts.task.length + (opts.context?.length ?? 0),
        toolCount: 0,
        toolNames: [],
        iterations: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: agentCfg.maxIterations ?? DEFAULT_MAX_ITERATIONS,
        model: "",
        capabilities: agentCfg.capabilities ?? [],
        outcome: "failure",
        terminalState: "missing_tools",
      },
    };
  }

  // Coordinator agents (those with run_task_graph / parallel_delegate) orchestrate
  // nested sub-agents whose cumulative runtime can approach the full turn budget.
  // Give them a much higher default floor so adaptive timeouts based on *shorter*
  // prior runs don't prematurely abort in-flight task graphs.
  const COORDINATOR_TOOL_NAMES = ["run_task_graph", "parallel_delegate", "run_workflow"];
  const isCoordinatorAgent = agentCfg.tools?.some((t: string) => COORDINATOR_TOOL_NAMES.includes(t)) ?? false;
  // Leaf timeout default now respects the ACTIVE effort profile (low → 90s, high → 600s, max → ~∞)
  // instead of the flat config value — so a low-effort child is short, not the 600s that let a
  // researcher plan for 10 min under a 120s turn (run e3cf6c22). effectiveSubAgentTurnSloMs falls back
  // to config.agents.performance.subAgentTurnSloMs when no profile field applies (medium = identity).
  const leafDefaultMs = effectiveSubAgentTurnSloMs() || 60_000;
  const coordinatorDefaultMs = Math.round(config.gateway.turnTimeoutMs * 0.85);
  // Per-agent turnTimeoutMs is `number | "unbound" | undefined`. "unbound"
  // disables the turn timeout entirely (no soft/hard deadline, no adaptive
  // budget) for agents whose deliverable legitimately takes a long time — an
  // explicit numeric caller override (turnTimeoutOverrideMs) still wins.
  const agentTurnTimeout = agentCfg.turnTimeoutMs as number | "unbound" | undefined;
  const agentTurnTimeoutMs = typeof agentTurnTimeout === "number" ? agentTurnTimeout : undefined;
  const defaultTimeoutMs = agentTurnTimeoutMs ?? (isCoordinatorAgent ? coordinatorDefaultMs : leafDefaultMs);
  // No adaptive budget when the caller set an override or the agent declared an
  // explicit budget (numeric or "unbound").
  const adaptiveTimeout = opts.turnTimeoutOverrideMs === undefined && agentTurnTimeout === undefined
    ? computeAdaptiveSubAgentTimeoutMs(opts.agentName, opts.workspacePath, defaultTimeoutMs)
    : null;
  // A caller-supplied budget is a CEILING ("do not outlive my turn"), never a GRANT
  // ("you may run this long"), so honour the SMALLER of it and the agent's own declared
  // budget. "unbound" declares no self-limit, so there the caller's ceiling stands alone.
  //
  // THIS IS A POLICY CHOICE, NOT A BUG FIX, and an earlier comment here claimed otherwise:
  // it blamed run f08195d2 on an ephemeral's declared 300_000 being replaced by ~1.5M ms.
  // That was false and is worth recording so it is not re-derived. Neither ephemeral entry
  // point passes turnTimeoutOverrideMs at all — tools/ephemeral-agent-factory.ts puts
  // turnTimeoutMs inside inlineConfig (:403, :798) and calls runSubAgentWithStats with no
  // override — so callerCeilingMs was `undefined` there and the plain `??` chain already
  // resolved 300_000. That run overran because the providers orphaned the abort signal the
  // instant the stream opened, so the deadline was armed and could not reach the transport.
  // That defect is fixed in the providers; this line had nothing to do with it.
  //
  // What it IS: `subAgents.<name>.turnTimeoutMs` was inert on the delegate_to_agent path.
  // gateway/rpc.ts:842 sets turnTimeoutOverrideMs on EVERY turn (the whole gateway turn
  // budget, 1_800_000 by default — not the remaining time), runtime.ts:1399 threads it onto
  // the ToolContext, and tools/sub-agent.ts:1951 forwards it to every delegation. So a
  // documented per-agent knob was silently overwritten on every delegated run: researcher's
  // 600_000 and coder's 900_000 became 1_800_000. Taking the minimum makes the knob mean
  // something. Costs: `--timeout 3600` no longer stretches an agent past its own declaration
  // (use the effort dial or the agent's config, which is where a per-agent budget belongs),
  // and the E18 soft-deadline nudge — derived in a DIFFERENT module — had to move onto the
  // same rule or it would land after a hard deadline that is now often earlier. Both sides
  // now call resolveTurnBudgetMs so they cannot drift again.
  const callerCeilingMs = opts.turnTimeoutOverrideMs;
  const resolvedTurnTimeoutMs = resolveTurnBudgetMs({ callerCeilingMs, agentTurnTimeout })
    ?? adaptiveTimeout?.timeoutMs
    ?? defaultTimeoutMs;
  // D3 (orchestration.clampSubAgentTimeoutToParent, default off): never hand a sub-agent more time
  // than the parent turn has LEFT. A leaf researcher was given 600s under a 120s turn, planned for
  // 10 min, then got guillotined with nothing usable (run e3cf6c22). Clamp to the remaining budget
  // with a small floor so a nearly-exhausted turn still lets the specialist synthesize a partial. An
  // unbounded budget (0) is left alone. A clamp can only REDUCE the timeout.
  const effectiveTurnTimeoutMs = config.orchestration?.clampSubAgentTimeoutToParent === true
    ? clampSubAgentTimeoutToRemaining(resolvedTurnTimeoutMs, opts._turnDeadlineMs, Date.now())
    : resolvedTurnTimeoutMs;
  const turnTimeoutMs = effectiveTurnTimeoutMs && effectiveTurnTimeoutMs > 0 ? effectiveTurnTimeoutMs : undefined;
  const shortcutSafeTask = sanitizeSubAgentTask(agentCfg.tools, opts.task);
  const sanitizedTask = dropUnaskedComfyUiRouteFromVideoTask(agentCfg.tools, shortcutSafeTask, opts.turnUserWords);
  if (sanitizedTask !== shortcutSafeTask) {
    log.info({ agentName: opts.agentName }, "Video task: dropped a ComfyUI route the user did not ask for");
  }
  const userWordsBlock = userWordsBlockForRun(agentCfg.domain, opts.turnUserWords, sanitizedTask, opts.context)
    // The paths of the person's attachments: the task names a picture, the path is only on the
    // message (agent/conversation-attachments.ts). Kept off an A2A bridge, like the words.
    + (agentCfg.domain === "a2a" ? "" : attachedFilesBlock(opts.parentSessionId, `${sanitizedTask}\n${opts.context ?? ""}`));
  const sourceSensitiveTask = buildDynamicTurnGuidance(sanitizedTask)?.sourceSensitive === true;
  // Fix 4: detect when this task was routed via the no-specialist-match
  // discovery fallback. The taskTitle marker is set by both the runtime-side
  // rewriter (after main-assistant search_agents returned no match) and the
  // sub-agent-side rewriter (after a sub-agent's own discovery returned no
  // match). When set, the swarm has already attempted discovery and found
  // nothing — running it again here would waste another LLM round on a
  // guaranteed-no-match call.
  const cameViaDiscoveryFallback = typeof opts.taskTitle === "string"
    && /fallback after agent discovery no-match/i.test(opts.taskTitle);
  // I13: Mutable so the cascade-timeout fallback can inject web_search +
  // web_fetch when all delegations have failed and a coordinator agent
  // would otherwise be left with no working capability.
  let effectiveToolNames = getEffectiveToolNames(opts.agentName, agentCfg.tools, sanitizedTask);
  if (cameViaDiscoveryFallback && effectiveToolNames) {
    const beforeCount = effectiveToolNames.length;
    const discoveryStripSet = new Set(["search_agents", "search_workflows", "list_agents"]);
    effectiveToolNames = effectiveToolNames.filter((name) => !discoveryStripSet.has(name));
    if (effectiveToolNames.length < beforeCount) {
      logAudit(
        "sub_agent_started",
        {
          agentName: opts.agentName,
          stage: "discovery_fallback_strip",
          strippedTools: ["search_agents", "search_workflows", "list_agents"]
            .filter((name) => !effectiveToolNames!.includes(name)),
          taskTitle: opts.taskTitle,
        },
        { sessionId: opts.parentSessionId, severity: "info" },
      );
    }
  }
  const subSessionId = `sub:${opts.parentSessionId}:${opts.agentName}:${nextRunStamp()}`;
  // The run's context was established by runSubAgentWithStats (which cannot know this id
  // yet — it embeds a timestamp minted here). Attach it now so every model call this run
  // makes stamps its provider row with THIS sub-session rather than the parent turn's.
  attachRequestSessionId(subSessionId);

  let turnTimeoutReached = false;
  // The deadline now ABORTS the in-flight completion instead of only latching a
  // boolean. With the output ceiling gone, a token budget can no longer stop a
  // runaway generation — the wall clock is the only real bound, and a latch read
  // between iterations cannot enforce it against a call that never returns.
  //
  // RE-ARMABLE, deliberately. `turnTimeoutReached` is a boolean that the "unbounded"
  // grant clears below; an aborted AbortController can never be un-aborted. A single
  // permanent controller would therefore turn the grant — the dock's "let it finish
  // naturally", and the max-effort tier's silent equivalent — into a death sentence:
  // every later model call would reject instantly on the already-aborted signal and
  // be reported as the very timeout the grant was supposed to suspend (audit
  // 2445da2e, again). The deadline stays fully in force for every run that was NOT
  // granted unbounded — those never touch either escape hatch below.
  let deadlineAc = new AbortController();
  // Signal for the MAIN model call ONLY. Deliberately not used for tool calls nor
  // for the post-deadline synthesis passes (attemptTimeoutSynthesis /
  // attemptPreDeadlineSynthesis, which compose opts.signal with their own grace
  // controller): those must still run AFTER the deadline fires, or the accumulated
  // evidence is destroyed by the very mechanism meant to preserve it.
  // No turnTimeoutMs means no deadline is ever armed (an agent may declare
  // turnTimeoutMs:"unbound" precisely to say so). Composing deadlineAc in anyway would
  // hand every such call a signal that can never fire — inventing an AbortSignal where
  // the contract is "there is no deadline here", and hiding that the run is unbounded
  // from anything that inspects the signal.
  const composeLlmSignal = (): AbortSignal | undefined => {
    if (!turnTimeoutMs) return opts.signal;
    return opts.signal ? AbortSignal.any([opts.signal, deadlineAc.signal]) : deadlineAc.signal;
  };
  let llmSignal = composeLlmSignal();
  const signal = opts.signal;
  // Escape hatch 1 (grant BEFORE the deadline): never fire at all. Aborting here would
  // kill the completion the operator was just promised would finish.
  // In-flight generation state, refreshed per chunk by the streaming hook below. Declared
  // here because the DEADLINE reads it: a timer must be able to see that a model is writing.
  let liveReasoningChars = 0;
  let liveLoopSuspected = false;
  // When the in-flight stream last delivered anything, and whether one is running at all.
  // liveReasoningChars restarts at zero each iteration, so it cannot distinguish a young
  // generation from a dead one; this can.
  let lastStreamProgressAt = 0;
  /** Reasoning chars at the last liveness heartbeat sent to the parent. */
  let lastHeartbeatChars = 0;
  let streamInFlight = false;
  let deadlineExtensions = 0;
  // THE WALL THAT ACTUALLY APPLIES. The soft deadline and the pre-deadline synthesis both
  // computed their trigger from the ORIGINAL turnTimeoutMs, so a run whose hard deadline the
  // liveness probe had already extended twice was still wrapped up on the original schedule.
  // Run 10 was cut at iteration 4, mid-repair, having just been judged on_track twice.
  let effectiveDeadlineAt = turnTimeoutMs ? Date.now() + turnTimeoutMs : undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const onDeadline = (): void => {
    // The run's own grant OR its turn's: the operator answers the dock for one run of a
    // delegation tree, and the grant waives the clock for the whole tree.
    if (longRunningGenerationManager.isUnbounded(subSessionId)) {
      log.info(
        { agentName: opts.agentName, runSessionId: subSessionId, turnTimeoutMs },
        "Turn deadline suppressed — this run or its turn was granted unbounded budget",
      );
      deadlineArmed = false;
      return;
    }
    // A person is answering a question this run (or one it started) asked; the wait's end moves
    // the deadline by the wait's length and re-arms it (humanWaits, below).
    if (humanWaits.isWaiting()) {
      timeoutHandle = setTimeout(onDeadline, HUMAN_WAIT_RECHECK_MS);
      return;
    }
    // THE DEADLINE IS A LIVENESS PROBE, NOT A BUDGET.
    //
    // The fifth timer to end the same productive step. `coder` reasoned 52,116 characters
    // across two iterations composing the fills for its markers and this deadline cut it at
    // 891,072 ms of its 900,000 ms budget, before one edit_file was emitted. A clock cannot
    // see that a model is working — but the stream can, and now says so.
    //
    // No slice limit: tuning a clock was the mistake five times over. A run producing
    // non-circling text is working, and is stopped by the things that can actually see that
    // — the loop detector, the supervisor, maxIterations, inactivity, the ceiling, the
    // operator. What remains here is the one judgement a timer can make honestly: nothing
    // is being produced.
    const msSinceLastProgress = streamInFlight && lastStreamProgressAt > 0
      ? Date.now() - lastStreamProgressAt
      : undefined;
    if (shouldDeferDeadline({
      liveReasoningChars,
      liveLoopSuspected,
      minProducedChars: MIN_SUBSTANTIVE_OUTPUT_CHARS,
      msSinceLastProgress,
      progressWindowMs: DEADLINE_LIVENESS_RECHECK_MS,
    })) {
      deadlineExtensions++;
      effectiveDeadlineAt = Date.now() + DEADLINE_LIVENESS_RECHECK_MS;
      logAudit("progress_verifier_intervened", {
        agentName: opts.agentName,
        runSessionId: subSessionId,
        trigger: "timer",
        verdict: "on_track",
        action: "deadline_extended",
        reason: "the turn deadline fired while the generation was still producing non-circling text",
        liveReasoningChars,
        msSinceLastProgress,
        recheckMs: DEADLINE_LIVENESS_RECHECK_MS,
        recheckCount: deadlineExtensions,
      }, { sessionId: opts.parentSessionId, severity: "info" });
      timeoutHandle = setTimeout(onDeadline, DEADLINE_LIVENESS_RECHECK_MS);
      return;
    }
    turnTimeoutReached = true;
    deadlineArmed = false;
    // Only reachable when a deadline was armed, which requires a positive budget; the
    // fallback keeps the abort well-typed without inventing a second source of truth.
    deadlineAc.abort(new DeadlineAbort(turnTimeoutMs ?? 0));
  };
  if (turnTimeoutMs) timeoutHandle = setTimeout(onDeadline, turnTimeoutMs);
  // A PERSON ANSWERING IS NOT A STALLED RUN. A tool waiting on the person's answer produces
  // nothing, and every clock here reads "nothing" as dead: the deadline latched while the card
  // was open, and the run came back from the answer straight into timeout synthesis instead of
  // doing what the person had just configured. While a wait under this run is open the deadline
  // and the supervisor hold; when it ends, its length moves every wall this run measures — the
  // hard deadline, the pre-deadline synthesis window, the caller's soft deadline — by exactly
  // that much.
  let deadlineArmed = Boolean(turnTimeoutMs);
  let humanWaitCreditMs = 0;
  const humanWaits = trackHumanWaits(subSessionId, (waitedMs) => {
    humanWaitCreditMs += waitedMs;
    if (effectiveDeadlineAt === undefined) return;
    effectiveDeadlineAt += waitedMs;
    if (!deadlineArmed) return;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    timeoutHandle = setTimeout(onDeadline, Math.max(0, effectiveDeadlineAt - Date.now()));
  });
  // Escape hatch 2 (grant AFTER the deadline already fired): swap in a fresh, un-aborted
  // controller so the run can actually call the model again. Nothing re-arms the timer —
  // an unbounded grant suspends the deadline for good, exactly as its comment promises;
  // maxIterations, the provider's own stream cap and the progress verifier stay as bounds.
  const rearmDeadlineForUnboundedGrant = (): void => {
    deadlineAc = new AbortController();
    llmSignal = composeLlmSignal();
  };
  // Progress-supervisor sampling timer (assigned just before the agent loop, cleared
  // in this function's `finally`). Declared out here, next to `timeoutHandle`, purely
  // so the teardown can reach it.
  let supervisorTimer: ReturnType<typeof setInterval> | undefined;
  // The warden's emergency-stop registration for this run (registered beside the supervisor
  // timer, removed in the same `finally`).
  let unregisterWardenStop: (() => void) | undefined;
  // The listener on opts.windDownSignal (registered beside the warden's stop, removed with it).
  let unlistenWindDown: (() => void) | undefined;
  // The re-warm of this run's head (agents.performance.subAgentHeadRewarm): created once the head
  // is built, told of the run's end in the `finally` — every return and every throw passes there.
  let headRewarm: SubAgentHeadRewarm | null = null;

  // Auto-share distillations + stores in flight (see autoShareUsefulFinding). Declared out
  // here, next to the timers, because the run's `finally` is the one point every return AND
  // every throw passes through: a delegated result must not reach the parent before the
  // findings it gathered are in shared facts. joinPendingShares is also called wherever this
  // run itself READS shared facts (oversight check, facts-first synthesis, the outcome rule).
  // Abort semantics are the distill call's own 60 s deadline (DISTILL_CALL_DEADLINE_MS) — no
  // new timeout here.
  // Each takes itself out once it has settled and the run's byte counter holds its stored length.
  const pendingShares = new Set<{ provisionalChars: number; distilling: boolean; settled: Promise<void> }>();
  const joinPendingShares = async (): Promise<void> => {
    await Promise.allSettled([...pendingShares].map((share) => share.settled));
  };

  // Open a checkpoint for this run. The resume side of this system was complete —
  // context rebuilding, gateway routes, dashboard — but NOTHING ever wrote one, so
  // none of it could fire. A run that dies with partial work now leaves a record the
  // operator can resume from instead of vanishing. Best-effort by construction: a
  // checkpoint failure must never take down the work it is describing.
  let checkpointTaskId: string | null = null;
  try {
    // Who the run executes as, the identity its tools act as: the dashboard shows the checkpoint to
    // that account (gateway/checkpoint-routes.ts), also when the session it works in has no record.
    const checkpointOwner = toolCallIdentity(opts);
    checkpointTaskId = createCheckpoint({
      agentName: opts.agentName,
      parentSessionId: opts.parentSessionId,
      task: opts.task,
      ...(checkpointOwner ? { owner: checkpointOwner } : {}),
    }).taskId;
  } catch (err) {
    log.warn({ err, agentName: opts.agentName }, "createCheckpoint failed — continuing without one");
  }

  // Surface a live, take-over-able browser preview for the whole browser_agent
  // run (parity with the computer-use session preview). The session is stopped
  // in the finally below; request_human_assist flips it to "needs help" on a
  // CAPTCHA. Only when a browser-vnc backend is actually reachable.
  let browserSessionId: string | undefined;
  // laya-browser beside an agent holding browser_click (decisions.browser); null while it is off.
  let browserDecider: ReturnType<typeof createBrowserDeciderForRun> = null;
  if (opts.agentName === "browser_agent" && browserSessionManager.isEnabled()) {
    try {
      browserSessionId = browserSessionManager.register({
        agentName: opts.agentName,
        parentSessionId: opts.parentSessionId,
        runSessionId: subSessionId,
      }).id;
    } catch (err) {
      log.warn({ err }, "Failed to register browser session for live preview");
    }
  }
  try {

    logAudit(
      "sub_agent_started",
      {
        agentName: opts.agentName,
        task: sanitizedTask.slice(0, 120),
        // Only the length: the audit log keeps no copy of what the user wrote.
        ...(userWordsBlock ? { userWordsChars: userWordsBlock.length } : {}),
        capabilities: agentCfg.capabilities,
        configuredTools: agentCfg.tools ?? [],
        effectiveTools: effectiveToolNames ?? [],
        tags: agentCfg.tags,
        ...(turnTimeoutMs ? { timeoutMs: turnTimeoutMs } : {}),
        ...(adaptiveTimeout ? {
          adaptiveTimeoutMs: adaptiveTimeout.timeoutMs,
          adaptiveTimeoutBaselineMs: adaptiveTimeout.baselineMs,
          adaptiveTimeoutSamples: adaptiveTimeout.sampleSize,
        } : {}),
      },
      { sessionId: subSessionId, userId: undefined, channel: `sub-agent:${opts.agentName}` }
    );

    // Merge defaults with per-agent overrides, then overlay the active model
    // preset (dashboard Local ⇄ Claude switch) — a preset overrides the model
    // identity for EVERY agent, including ones with their own model override,
    // so capability tests run the whole swarm on the preset model.
    // mergeAgentModelOverride drops undefined override keys so a partial
    // override (e.g. an ephemeral agent passing model:{temperature:0.3} with no
    // primary) cannot blank out the default primary (audit c33e65dd).
    // Scope the preset (agents.defaults.modelPresetScope): a sub-agent that named its own model.primary
    // is "explicit"; its role drives the coordinator_qa scope. mergeAgentModelOverride still merges the
    // override — the scope only decides whether the preset then replaces it.
    const baseModelConfig = applyActiveModelPreset(
      mergeAgentModelOverride(config.agents.defaults.model, agentCfg.model),
      config,
      { hasExplicitModel: Boolean(agentCfg.model?.primary), role: agentCfg.role },
    );
    // Overlay the active effort profile onto the resolved model config so delegated
    // sub-agents (in-host AND containerized — this flows into the container payload as
    // resolvedModelConfig) produce larger, more reasoned outputs at high/max effort.
    // maxTokens only ever RAISES (never shrinks an agent's intentional larger budget).
    const effortRunProfile = currentEffortProfile();
    // Same overlay chain, one more layer: the per-agent total-stream backstop. An agent
    // that emits whole files gets 45 min instead of the flat 20 (a ~30 KB artifact is ~26
    // min of generation at the measured ~16.8 tok/s), and every agent's cap is floored
    // above BOTH its own declared budget and the deadline this run resolved, so
    // DeadlineAbort — which salvages AND resynthesizes — reaches the stream first.
    // Riding on ModelConfig means it reaches the containerized worker too (it travels in
    // the container payload as resolvedModelConfig) with no extra plumbing.
    //
    // `declaredTurnTimeoutMs` is passed separately from `turnTimeoutMs` on purpose: the
    // resolved deadline is `undefined` on a max-effort or "unbound" run, and that is
    // precisely the run where this cap is the only wall clock left, so the agent's own
    // declaration must still be visible to it.
    //
    // NOTE: the synthesis-tier provider below is built from agents.defaults.model, not
    // from this object, so a raised cap does NOT apply to the grace/soft-deadline
    // synthesis passes. That is intended — a grace pass must stay short — but it is
    // silent, and it only holds when a synthesis tier is actually configured (otherwise
    // the fallback is built from THIS object with the synthesis controls swapped in).
    const modelConfig = applyStreamCapOverlay(
      applyEffortModelOverlay(baseModelConfig, effortRunProfile),
      { toolNames: effectiveToolNames, turnTimeoutMs, declaredTurnTimeoutMs: agentTurnTimeoutMs },
    );

    const providerEndpoint = resolveProviderEndpoint(modelConfig, config);

    // ── Dispatch to container runner if configured ───────────────────────────
    // An agent is containerized when EITHER:
    //   a) its own config has container.enabled: true  (explicit opt-in), OR
    //   b) agents.defaultContainerized is true globally AND container.disabled !== true
    //      (opt-out model)
    //
    // EXCEPTION: agents whose tool list contains orchestration/discovery tools
    // or gateway-bound service tools must run in-process.
    //
    // Orchestration/discovery tools (delegate_to_agent, swarm_delegate,
    // parallel_delegate, run_task_graph, run_workflow, search_agents,
    // search_workflows, list_agents) require access to the parent process's
    // tool registry and Docker socket.
    //
    // Mail/calendar/contacts tools call the headless mail-service via gateway
    // config and service discovery. Inside the generic agent-worker container
    // they do not inherit the gateway's runtime config and usually run with
    // `--network none`, which turns simple inbox checks into opaque container
    // failures before the deterministic mail fast path can run. The same
    // `--network none` isolation breaks mcp__* tools (they reach their MCP
    // servers via the gateway's host-side registry), so MCP-using agents are
    // forced in-process too — see GATEWAY_BOUND_SERVICE_TOOL_PREFIXES.
    const isContainerized = resolvesToContainerizedDispatch(
      agentCfg,
      config.agents.defaultContainerized === true,
    );
    if (isContainerized) {
      // STATIC PRE-FLIGHT — the same check the worker makes on itself (agent/container-entrypoint.ts),
      // made here before a container is ever started. The agent-worker process registers only the
      // tools in WORKER_REGISTERED_TOOL_NAMES (today: none, because it imports no tool module), so an
      // agent whose declared tools are not in that set would reach an empty registry in the worker and
      // could only answer in prose. Refuse now, shaping the SAME honest failure the worker would write
      // as the runner's "container error:" string so looksLikeContainerLevelFailure classifies it as a
      // failure below. We do NOT fall back to in-process execution: start() refuses that bargain
      // deliberately (it would erase the isolation the operator enabled defaultContainerized for), so a
      // worker that cannot run the agent's tools must surface as a FAILED delegation the retry/fallback
      // cascade acts on — never a silent downgrade.
      const missingWorkerTools = (agentCfg.tools?.length ?? 0) > 0
        ? missingContainerTools(agentCfg.tools, WORKER_REGISTERED_TOOL_NAMES)
        : [];
      // The worker process loads no extensions, so it cannot judge the model endpoints it is handed: the parent judges
      // the chain here (providers/endpoint-policy.ts), and a refused chain is a failed delegation, like the one above.
      const chainRefusal = providerChainRefusal(modelConfig, providerEndpoint);
      // Nor can the worker apply the LLM-boundary transformers this process applies to every model call (a fork's
      // pseudonymization), or load the extensions a product requires. While either is in play, a containerized run
      // would send the task and its context to the model untransformed: refused, as a failed delegation.
      const workerGap = hasLlmBoundaryTransformers()
        ? "this process passes every model call through registered LLM-boundary transformers, which the agent-worker (it loads no extensions) cannot apply"
        : PRODUCT.requiredExtensions.length > 0
          ? `the product requires the core extensions ${PRODUCT.requiredExtensions.join(", ")} (product.json requiredExtensions), and the agent-worker loads none`
          : null;
      let containerRun;
      if (chainRefusal) {
        containerRun = {
          output: `Sub-agent '${opts.agentName}' container error: ${new ModelEndpointRefusedError(chainRefusal).message}`,
          metrics: { containerRuntimeMs: 0, heartbeatSupported: false },
        };
        log.error({ agentName: opts.agentName, source: chainRefusal.source }, "Refusing containerized dispatch — a model-endpoint policy refused the chain");
      } else if (missingWorkerTools.length > 0) {
        containerRun = {
          output: `Sub-agent '${opts.agentName}' container error: ${formatMissingContainerToolsFailure(opts.agentName, missingWorkerTools, agentCfg.tools!.length)}`,
          metrics: { containerRuntimeMs: 0, heartbeatSupported: false },
        };
        log.error(
          { agentName: opts.agentName, missing: missingWorkerTools.slice(0, 20), declared: agentCfg.tools!.length },
          "Refusing containerized dispatch — the agent-worker registers none of this agent's tools",
        );
      } else if (workerGap) {
        containerRun = {
          output: `Sub-agent '${opts.agentName}' container error: containerized dispatch refused: ${workerGap}. Run this agent in process (container.disabled).`,
          metrics: { containerRuntimeMs: 0, heartbeatSupported: false },
        };
        log.error({ agentName: opts.agentName }, "Refusing containerized dispatch — the agent-worker cannot apply this process's LLM boundary or required extensions");
      } else {
        const maxConcurrent = agentCfg.maxConcurrent ?? DEFAULT_CONCURRENCY;
        await acquireSlot(opts.agentName, maxConcurrent, opts.parentSessionId);
        try {
          const containerReason = agentCfg.container?.enabled ? "explicit" : "defaultContainerized";
          log.info({ agentName: opts.agentName, maxConcurrent, containerReason }, "Dispatching to containerized sub-agent");
          containerRun = await runSubAgentInContainer({ ...opts, signal }, agentCfg, modelConfig, providerEndpoint.baseUrl, providerEndpoint.apiKey);
        } finally {
          releaseSlot(opts.agentName);
        }
      }
      // Detect container-level failures (spawn errors, non-zero exits, container
      // crashes, timeouts) that the runner reports as a failure-prefixed string
      // in containerRun.output rather than throwing. Without this, the metadata
      // would claim outcome=success while the visible output reads "container
      // error: unknown", and the rest of the orchestration pipeline (retry
      // cascade, score-keeping, audit telemetry) would treat the call as
      // successful and never fall back to a different agent.
      //
      // Also demote when the container's output is just LLM template special
      // tokens (e.g. `<|mask_end|>`) — Qwen variants under forced synthesis
      // sometimes emit a stray template token instead of real content, and
      // the runtime previously classified that 12-char garbage as success
      // (audit session cb90e56a, May 2026).
      const containerFailed = looksLikeContainerLevelFailure(containerRun.output)
        || looksLikeModelTemplateArtifact(containerRun.output);
      const stats: SubAgentExecutionStats = {
        agentName: opts.agentName,
        sessionId: subSessionId,
        promptChars: 0,
        userContentChars: opts.task.length + (opts.context?.length ?? 0),
        toolCount: 0,
        toolNames: [],
        iterations: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: agentCfg.maxIterations ?? DEFAULT_MAX_ITERATIONS,
        model: modelConfig.primary ?? "",
        capabilities: agentCfg.capabilities ?? [],
        outcome: containerFailed ? "failure" : "success",
        terminalState: containerFailed ? "error" : "completed",
        containerColdStartMs: containerRun.metrics.containerColdStartMs,
        containerBootstrapMs: containerRun.metrics.containerBootstrapMs,
        containerRuntimeMs: containerRun.metrics.containerRuntimeMs,
      };
      logAudit(
        "sub_agent_completed",
        {
          agentName: opts.agentName,
          resultLength: containerRun.output.length,
          outcome: stats.outcome,
          terminalState: stats.terminalState,
          containerized: true,
          ...containerRun.metrics,
        },
        { sessionId: subSessionId },
      );
      return {
        output: containerRun.output,
        stats,
      };
    }

    const provider = createChatProvider(modelConfig, providerEndpoint);
    // E25: prefer the synthesis-tier provider for the three sub-agent
    // synthesis paths (timeout, pre-deadline soft, max-iterations) — same
    // rationale as runtime.forceSynthesis. Resolved once per run so we don't
    // pay the lookup cost in every synthesis branch.
    // Either way the pass runs thinking-off (SYNTHESIS_CALL_CONTROLS): the tier
    // call carries the override, and with no tier the fallback is the worker's
    // OWN model config and endpoint with only the controls swapped — not `provider`
    // itself, which took the worker's thinking into a prose-only pass (824 s over
    // five calls, ~20 % of it answer).
    const synthProvider = getChatProviderForTier("synthesis", SYNTHESIS_CALL_CONTROLS)
      ?? createChatProvider({ ...modelConfig, ...SYNTHESIS_CALL_CONTROLS }, providerEndpoint);

    // Iteration cap: explicit --iter override wins, then the active effort profile's
    // sub-agent budget (0 = unbounded), then the agent's configured cap, then default.
    // Resolved HERE (before the prompt is assembled) because buildStagedBuildFirstStepInstruction
    // sizes the run's fill-pass budget from it, and that instruction rides in the USER turn.
    // The staged-build DIRECTIVE in the system head does not: it is the frozen cache key and
    // carries no run-derived number at all (sub-agent-prompt-guidance.ts). Consumers: that
    // instruction and the loop below.
    const effortSubAgentIterations = effortRunProfile?.subAgentMaxIterations;
    // `let` for one reason: a step laya-browser takes in the model's place runs as an iteration
    // but costs no model call, so it gives that iteration back (decisions.browser, bounded there).
    let maxIterations = opts.maxIterationsOverride === 0
      ? Number.MAX_SAFE_INTEGER
      : (opts.maxIterationsOverride
          ?? (effortSubAgentIterations === 0 ? Number.MAX_SAFE_INTEGER : effortSubAgentIterations)
          ?? agentCfg.maxIterations ?? DEFAULT_MAX_ITERATIONS);

    // Build system prompt
    const todayDate = new Date();
    const today = todayDate.toLocaleDateString("en-US", {
      weekday: "long", year: "numeric", month: "long", day: "numeric",
    });
    const flowGuidance = formatFlowMemoryGuidance(opts.workspacePath, sanitizedTask, {
      targetAgent: opts.agentName,
      limit: 3,
    });
    // THE RUN'S SETUP LOOKUPS START TOGETHER (finding 2026-10-05). Memory guidance, skill guidance,
    // the tool order and the peer-message claim each wait on their own round-trip — three of them
    // an embedding — and none reads another's result, yet they ran one after
    // another before the run's first model call. They are started here, overlap the staged-build
    // page checks below as well, and are awaited once, where the prompt is assembled.
    const setupLookups = Promise.all([
      formatScopedMemoryGuidance(opts.workspacePath, sanitizedTask, {
        sessionId: opts.parentSessionId,
        targetAgent: opts.agentName,
        scopes: ["session", "workspace", "user", "agent"],
        limit: 4,
        maxChars: Math.min(1_400, Math.round((config.agents.performance?.promptBudgetChars ?? 32_000) * 0.06)),
      }),
      // Procedural memory for specialists: surface relevant learned procedures for
      // this specific delegated task. Relevance-gated (empty when nothing matches)
      // and bounded, mirroring the flow/memory guidance above.
      config.skillLibrary.enabled
        ? formatSkillGuidance(opts.workspacePath, sanitizedTask, {
            maxChars: Math.min(1_200, Math.round((config.agents.performance?.promptBudgetChars ?? 32_000) * 0.06)),
            // Agent-scoped: boost + surface procedures explicitly tagged for this
            // specialist so its own learned skills reliably reach it.
            agent: opts.agentName,
          })
        : Promise.resolve(""),
      // Get available tools for this agent, in the order its runs send them. E20: ranked by
      // semantic relevance — the RANKING KEY note where the order is used, below, says why it is held.
      orderSubAgentTools({
        agentName: opts.agentName,
        rankingKey: agentCfg.description?.trim() || opts.agentName,
        tools: getToolsAsLLMDefs(effectiveToolNames),
        minTools: effectiveOrchestration().toolRerankMinTools ?? 6,
      }),
      claimPeerMessagesForRun(subSessionId, opts.agentName, effectiveTurnTimeoutMs),
      // Not the shared facts: they are read where the first message is composed, after the head
      // re-warm join and the page checks — facts a sibling publishes meanwhile belong in it.
    ]);
    // Awaited below; this only keeps a rejection that lands before then from going unhandled.
    setupLookups.catch(() => {});
    const taskModeGuidance = buildTaskModeGuidance(opts.agentName, sanitizedTask);
    const modelExecutionGuidance = buildModelExecutionGuidance(modelConfig.primary, modelConfig.enableThinking);
    const toolInventoryGuidance = buildSubAgentToolInventory(effectiveToolNames, opts.agentName, {
      calculatorAvailable: calculationServiceConnected() && getConfig().subAgents[CALCULATOR_AGENT] !== undefined,
    });
    const agentDiscoveryGuidance = isOrchestrationCapableRun(effectiveToolNames)
      ? buildSubAgentAgentDiscoveryGuidance(opts.agentName, opts.allowedAgents)
      : "";
    // Fix 4: discovery-fallback notice. When this run was routed via the
    // no-specialist-match fallback, tell the model that discovery already
    // failed in the parent context, so it should skip search_agents /
    // search_workflows / list_agents (which we have also stripped from its
    // tool set) and proceed directly to delegation or its own work tools.
    const discoveryFallbackNotice = cameViaDiscoveryFallback
      ? "[DISCOVERY FALLBACK CONTEXT] This task was routed to you because the parent's "
        + "search_agents / search_workflows lookups returned no specialist match. "
        + "Discovery has already been attempted — do NOT call search_agents, search_workflows, "
        + "or list_agents (these tools are unavailable). Proceed directly with delegate_to_agent "
        + "(use autonomous routing by omitting agentName, or pick from the explicit fallback list "
        + "if one is offered) or with your own evidence-gathering tools (web_search, web_fetch, etc.)."
      : "";
    // E19 graceful-degradation ladder: short velocity-warning nudge injected
    // when the warden has flagged this session with an imminent storm/flood
    // alert. Tells the model to narrow scope and finish quickly instead of
    // fanning out further. Paired with a tool-list cap below.
    const isDegraded = isSessionDegraded(subSessionId);
    const degradedNudge = isDegraded
      ? "VELOCITY WARNING: Your session is approaching a tool-storm / messaging-flood threshold. "
        + "Narrow scope, batch tool calls, and finish quickly. Do not spawn further delegations "
        + "or parallel tool fan-out unless strictly required to complete the task."
      : "";
    // Staged artifact builds. A write-capable specialist handed a whole-artifact SPEC
    // (rather than an instruction) reasons for tens of thousands of characters and never
    // reaches a tool call — the measured f08195d2 failure: 20,129 completion tokens,
    // ~17,250 of them reasoning, zero tool calls, guillotined by the stream cap. The
    // classifier is structural (holds write_file AND edit_file; the task longer than
    // STAGED_BUILD_TASK_CHAR_THRESHOLD, its fenced and quoted input and an execute_plan step's turn
    // context excluded unless the run holds a builder tool: stagedBuildTaskChars) so no topic words
    // decide it, and it is split across two flags: `stagedArtifactBuilds` arms the mechanical
    // half — this audit record and the on-disk salvage reporting on the interrupted paths — while
    // `stagedArtifactBuildDirective` is what actually changes the prompt the model sees.
    // BOTH default ON: run 3959f3ac measured the staged shape working (13 iterations, 5
    // files, reasoning collapsed from 23,876 chars on the plan pass to ~100-1,300 per fill
    // pass) while `directiveInjected: false` proved the directive itself had never reached
    // the model.
    //
    // A run whose delegator declared deliverable "answer" is not a build, whatever its size. An
    // execute_plan step carries the turn's objective and acceptance criteria beside its one-line
    // description (buildStepTask). In the E2E fan-out new-delegation-routing-bounded-fanout (session
    // 62b04e8b, 2026-10-09) three lookup steps reached browser_agent at 594, 603 and 640 chars. The
    // two over the threshold were staged, because browser_agent holds write_file and edit_file, and
    // spent 329 s and 612 s writing files instead of navigating; the 594-char one finished in 92 s.
    // All three had declared "answer", which the delegation gates already read as "no file is asked
    // for" (delegationAsksForFile). An UNDECLARED step was staged the same way (E2E
    // core-build-site-company-facts, session d20e3c0a, 2026-10-12: a 124-char step at 604 chars,
    // answered in two characters), so that context no longer counts toward the size of a run without
    // a builder tool (taskOwnWordChars): a plan step is measured on its own text, as a delegation of
    // the same words would be. A builder is still measured on all of it (stagedBuildTaskChars).
    const stagedBuildFlags = effectiveOrchestration();
    const stagedBuildCandidate = stagedBuildFlags.stagedArtifactBuilds !== false
      && opts.deliverable !== "answer"
      && isStagedArtifactBuildRun(effectiveToolNames, sanitizedTask)
      // Room for the skeleton, a pass per subsystem and the answer (STAGED_BUILD_MIN_ITERATIONS).
      && maxIterations >= STAGED_BUILD_MIN_ITERATIONS;
    // RESUME vs FRESH. The classifier above reads task size and tool capability, which cannot
    // distinguish "build me X" from "X exists, finish it" — and run 2dc5832c is what that costs:
    // a finish-it delegation received the skeleton directive and answered it with a skeleton,
    // destroying six subsystems that thirteen prior iterations had filled. The distinguishing
    // evidence is not in the task text, it is on disk.
    //
    // Scoped to this conversation. `generated/` is shared by every turn the deployment has ever
    // run, so unscoped this evidence says "some turn, ever, left an unfinished build" — which
    // handed a fresh Snake build "RESUME AN EXISTING BUILD — DO NOT START OVER" pointed at last
    // week's Tetris, complete with its marker lines as the edits to make.
    const conversationScope: ArtifactScanScope = {
      modifiedSinceMs: Math.min(
        sessionArtifactEpoch(opts.parentSessionId ?? subSessionId),
        Date.now() - RESUMABLE_ARTIFACT_MAX_AGE_MS,
      ),
    };
    // And scoped to the artifacts THIS run builds (ownsResumeEvidence). Conversation scope alone
    // handed c297c5ea's researcher "FIX THE EXISTING BUILD" about content_writer's deck. Every
    // later reader of `resumeScope` — the marker and page corrections, the honest-outcome check —
    // then judges this run by its own artifacts, not by a sibling's.
    const artifactConversation = artifactConversationOf(subSessionId);
    let evidenceSetAside = false;
    const resumeScope: ArtifactScanScope = {
      ...conversationScope,
      acceptPath: (absPath) => {
        const ours = ownsResumeEvidence({
          agentName: opts.agentName,
          toolNames: effectiveToolNames,
          lastWriter: artifactLastWriter(artifactConversation, absPath),
        });
        if (!ours) evidenceSetAside = true;
        return ours;
      },
    };
    const stagedResume = stagedBuildCandidate
      ? findUnfilledStubFiles(opts.workspacePath, resumeScope)
      : { files: [] as string[], count: 0, markers: [] as StubMarkerSite[] };
    // A BUILD IS NOT DONE BECAUSE THE PLACEHOLDERS ARE GONE.
    //
    // Resume detection asked one question — are there unfilled markers on disk — so a build
    // with none read as finished and there was nothing to hand back. Run 9 left a page whose
    // first script dies on a duplicate declaration; the run before it left one that runs
    // and paints its playfield off the side of its own canvas. Zero markers both times, so
    // the orchestrator saw a completed artifact and stopped, and the user was the first
    // thing in the loop to actually look at it.
    //
    // Executing the built page answers the question the marker count was standing in for.
    // Only consulted when the markers are gone: while they remain there is already work
    // queued, and a half-built page failing is expected rather than informative.
    const brokenPages = stagedBuildCandidate && stagedResume.count === 0
      ? await findBrokenBuiltPages(opts.workspacePath, resumeScope)
      : [];
    const isResumeBuild = stagedResume.count > 0 || brokenPages.length > 0;
    // ANOTHER AGENT'S BUILD IS UNDER WAY, AND THIS RUN IS NOT ITS BUILDER. Neither directive fits:
    // RESUME would hand it someone else's artifact, and FRESH ("SKELETON: one write_file") is how
    // that same researcher came to write the deck's first skeleton at 01:23 — the whole staged
    // build was started by the run that should only have researched it. Such a run is not a
    // staged build at all: no directive, and none of the marker/page corrections below. Checked
    // only when the builder filter actually set a file aside, so a builder pays nothing extra.
    const stagedBuildWithheld = stagedBuildCandidate && !isResumeBuild && evidenceSetAside
      && (findUnfilledStubFiles(opts.workspacePath, conversationScope).count > 0
        || (await findBrokenBuiltPages(opts.workspacePath, conversationScope)).length > 0);
    const isStagedBuild = stagedBuildCandidate && !stagedBuildWithheld;
    // A FRESH build by a run that holds a one-shot assembler (ONE_SHOT_ASSEMBLER_TOOLS) gets no
    // skeleton directive, no first-step line in the user turn, and no skeleton in the burn
    // correction: one generate_* call is its build, and "one write_file" sent content_writer past
    // generate_presentation to a hand-written deck. A resume is unchanged, and so is the rest of the
    // staged-build handling (marker and page corrections, salvage, the honest outcome).
    const assemblerBuild = isStagedBuild && !isResumeBuild && holdsOneShotAssembler(effectiveToolNames);
    const stagedBuildGuidance = isStagedBuild && stagedBuildFlags.stagedArtifactBuildDirective === true && !assemblerBuild
      ? (isResumeBuild
          ? buildStagedBuildResumeGuidance(stagedResume.files, stagedResume.count, stagedResume.markers, brokenPages)
          : buildStagedArtifactBuildGuidance())
      : "";
    if (stagedBuildCandidate) {
      logAudit(
        "sub_agent_staged_build_detected",
        {
          agentName: opts.agentName,
          // The size the classifier compared with the threshold (stagedBuildTaskChars).
          taskChars: stagedBuildTaskChars(effectiveToolNames, sanitizedTask),
          threshold: STAGED_BUILD_TASK_CHAR_THRESHOLD,
          maxIterations,
          directiveInjected: stagedBuildGuidance.length > 0,
          // "withheld": a build of another agent's is under way and this run is not its builder.
          mode: stagedBuildWithheld ? "withheld" : isResumeBuild ? "resume" : "fresh",
          unfilledMarkers: stagedResume.count,
          markerFiles: stagedResume.files.slice(0, 4),
          brokenPages: brokenPages.slice(0, 3),
        },
        { sessionId: subSessionId, severity: "info" },
      );
    }
    // The staged-build directive leads, the agent's own systemPrompt follows. It is
    // GENERIC text and several agent prompts close on a stricter finish contract
    // (backend_coder: serve_app + verify_app + return the live /api/app/<id>/ URL);
    // appended last, the directive's own "FINISH ... report the path" got the final
    // word and told those agents the files on disk were the deliverable.
    // THIS STRING IS A CACHE KEY. Measured on the serving cluster 2026-09-08: llama.cpp
    // reuses KV state for the longest BYTE-identical prefix and holds many prefixes at once
    // (six distinct 4.7k-token prefixes stayed simultaneously warm, 0.41 s each). A prefix
    // that repeats exactly re-prefills in 0.41 s; one that differs ANYWHERE re-prefills in
    // full — 40 s on deepseek-v4-flash. On that template the tool block renders directly after
    // this system message, so a difference here also re-prefilled the tool schemas, which are the
    // bulk of the prompt (infrastructure_agent: 40,717 chars of schema to 2,394 of prompt). The
    // deployed Qwen3.6 template renders the tools AHEAD of it (turn-system-prompt.ts), and on that
    // hybrid model a change anywhere in the head still keeps 0% of the cache (live probe E2).
    //
    // So the head holds only what is a function of the AGENT and the day: its own prompt,
    // its model, its tool inventory, its name/workspace/date. Everything derived from the
    // TASK moves to the tail — flow/skill/memory guidance are RAG retrievals keyed on the
    // task text, so they differ on every run and used to invalidate everything behind them.
    // composeSubAgentMessages already delivers the per-iteration nudges after the history
    // for the same reason; this is the same mechanism, not a new one.
    //
    // stagedBuildGuidance deliberately does NOT move: the comment above explains that it has
    // to lead, and behind the agent's own prompt it would again outrank its finish contract.
    //
    // It is instead made INVARIANT. The FRESH directive used to interpolate its pass budget
    // from maxIterations, which the effort tier changes (14 configured, 200 under tier max),
    // so each tier owned its own cold head. What establishes the cost is the station probe:
    // a byte-identical head restored from host RAM after 8 evictions (16 tokens processed),
    // against a full cold prefill for a head differing by one number. (Two parallel
    // researchers on 2026-09-12 were once cited here as the incident; they cannot isolate it
    // — they ran CONCURRENTLY, and concurrent requests do not share the prefix cache on this
    // backend, so both were cold regardless of the head.) The count now rides in the user
    // turn (below); the fresh directive is a constant string, so a fresh staged build's head
    // is again a function of the agent only.
    // The RESUME directive is still per-run — it names the marker count, files and sites read
    // off disk — and that is by design: the located old_strings are what stopped run 6 paging
    // a 446-line file for seven iterations. Such a run is computed once (stagedResume/brokenPages
    // resolve before the iteration loop), so it still reuses its prefix ACROSS its own
    // iterations and only loses reuse across runs.
    // The task-derived half of what used to live in the system prompt: three RAG retrievals
    // keyed on the task text, plus the routing and warden notices for this run. All five are
    // constant for the run and none of them belong in the frozen head.
    //
    // They ride with the TASK (history[0]), not in a trailing message. Both positions sit
    // behind the head, so either keeps the tool block cached — the difference is RECURRENCE.
    // A trailing message sits after a history that grows every iteration, so it falls outside
    // the reusable prefix and re-prefills on EVERY call: ~1,000 tokens x maxIterations (25 for
    // browser_agent and computer_use_agent) can cost more than the single cold head+tool
    // prefill this whole change buys back. history[0] is inside the per-run prefix, so it is
    // prefilled once; the trimmer pins it (sub-agent-history.ts:219) so it cannot be dropped;
    // and buildStagedBuildFirstStepInstruction already attaches run-constant text there.
    //
    // Gated on the SAME flag the orchestrator uses for the same decision
    // (orchestration.stablePromptPrefix, default on). With the flag off, the blocks go back
    // inside the system prompt, ahead of the tool schemas, as they were.
    const stablePrefix = effectiveOrchestration().stablePromptPrefix ?? true;
    // The setup lookups started above, awaited once.
    const [memoryGuidance, skillGuidance, orderedTools, peerMessages] = await setupLookups;
    // A RUN THE MAIN ASSISTANT DELEGATED DIRECTLY HAS NOBODY TO SHARE WITH. Its answer goes back
    // as the delegation's result, and what it fetches is auto-shared (autoShareUsefulFinding). An
    // agent prompt written for coordinated work ("publish findings early … other agents can build
    // on them") still had it publish its whole answer and then write it again: 36 of 82 direct
    // researcher runs in the lab, 23 s per extra model call. Run-constant, so it rides with the task.
    const directRunNotice = !opts.parentSessionId.startsWith("sub:") && (effectiveToolNames ?? []).includes("share_finding")
      ? DIRECT_RUN_SHARE_NOTICE
      : "";
    const taskDerivedContext = [
      flowGuidance,
      skillGuidance,
      memoryGuidance,
      discoveryFallbackNotice,
      degradedNudge,
      directRunNotice,
    ].filter((entry) => entry.trim().length > 0);
    const legacyPromptSuffix = stablePrefix ? "" : taskDerivedContext.map((entry) => `\n\n${entry}`).join("");
    const runContextBlock = stablePrefix && taskDerivedContext.length > 0
      ? `\n\n${taskDerivedContext.join("\n\n")}`
      : "";

    const systemPrompt = agentCfg.systemPrompt
      ? `${stagedBuildGuidance ? `${stagedBuildGuidance}\n\n` : ""}${agentCfg.systemPrompt}${modelExecutionGuidance ? `\n\n${modelExecutionGuidance}` : ""}${taskModeGuidance ? `\n\n${taskModeGuidance}` : ""}${toolInventoryGuidance ? `\n\n${toolInventoryGuidance}` : ""}${agentDiscoveryGuidance ? `\n\n${agentDiscoveryGuidance}` : ""}\n\nAgent name: ${opts.agentName}\nCurrent workspace: ${opts.workspacePath}\nToday's date: ${today}${legacyPromptSuffix}`
      : `${stagedBuildGuidance ? `${stagedBuildGuidance}\n\n` : ""}You are a specialized AI sub-agent named "${opts.agentName}". Complete the given task and return your result.${toolInventoryGuidance ? `\n\n${toolInventoryGuidance}` : ""}${agentDiscoveryGuidance ? `\n\n${agentDiscoveryGuidance}` : ""}\n\nAgent name: ${opts.agentName}\nCurrent workspace: ${opts.workspacePath}\nToday's date: ${today}${legacyPromptSuffix}`;

    // Get available tools for this agent. E20: rerank by semantic relevance so the model sees
    // the most relevant tools first — useful when the tool list is large and the model's
    // attention budget is finite. Ranked in setupLookups above (orderSubAgentTools).
    let tools = orderedTools;
    // Rerank by semantic relevance only above a toolset-size threshold (B24): a small
    // toolset fits the model's attention, so we skip the embed round-trip. The threshold is
    // configurable (orchestration.toolRerankMinTools, default 6 = the long-standing value).
    //
    // THE RANKING KEY IS THE AGENT, NOT THE TASK. Ranked against the task text, the same
    // agent got a different tool ORDER for every task it was given. Measured directly against
    // the serving cluster — one system prompt, twenty tool schemas, only the ORDER changed:
    //
    //   tools in order A, first sight ....... 46.72 s   4561 tok reprocessed
    //   the same order A again ..............  0.43 s      4 tok   WARM
    //   the SAME tools, rotated ............. 47.17 s   4561 tok   cold
    //   back to order A .....................  0.42 s      4 tok   WARM
    //
    // 4,561 of those tokens ARE the tool block, so it sits inside the cached prefix and a
    // rotation costs a full cold prefill — 109x. Ranking against the agent's own role
    // statement keeps the block byte-identical across all of that agent's runs, and is the
    // better key besides: a specialist's useful tools follow from its job, not from how one
    // task happened to be worded. 45 of the 49 configured agents carry more than
    // toolRerankMinTools tools, so this is very nearly all of them.
    //
    // AND THE RANKING IS HELD (agent/sub-agent-tool-order.ts, finding 2026-10-05). Recomputed per
    // dispatch, a failed or stalled embedding fell back to registration order — the same rotation
    // as above, for an agent whose tools had not changed. The first full ranking per agent and
    // tool set is reused for the process lifetime, and the embedder is not asked again.

    // E19 graceful-degradation ladder: if the warden flagged this session
    // with an imminent storm/flood alert, tighten the tool budget so the
    // model can't fan out further. Kept after rerank so the top-ranked tools
    // are the ones retained.
    if (isDegraded && tools.length > 6) {
      tools = tools.slice(0, 6);
      log.info(
        { agentName: opts.agentName, subSessionId, remainingTools: tools.length },
        "Sub-agent running in degraded mode — tool list capped",
      );
    }

    // THE HEAD THIS RUN SENDS, as hashes (providers/prompt-head.ts). sub_agent_started cannot
    // carry it: it is written before the staged directive, the rerank and the degraded cap above
    // have run, and its effectiveTools is the order BEFORE the rerank — a reorder alone is a full
    // cold prefill. In c297c5ea all 13 first calls were cold and whether content_writer's
    // dispatches 3 and 4 shared a head could only be argued from matching restore points; with
    // this row two dispatches with the same headHash sent the same head bytes, so a cold first
    // call is either a changed head or an evicted one, and the log says which. The system part is
    // hashed trimmed, which is the provider's fold of a single system message, so headHash equals
    // the one on this run's provider_model_call rows (for a template that keeps a system role, and
    // not on gpt-oss, whose rows also hash the `Reasoning:` line the provider puts ahead of it).
    const head = wireHeadSignature([{ role: "system", content: systemPrompt.trim() }], tools);
    // The provider's own estimator (the one its output budget is derived from), not a count:
    // the first call's promptTokens minus its task is the measured figure.
    const headTokensEst = estimatePromptTokensForRequest([{ role: "system", content: systemPrompt }], tools);
    logAudit("sub_agent_head", {
      agentName: opts.agentName,
      headHash: head.headHash,
      toolsHash: head.toolsHash,
      systemHash: head.systemHash,
      systemChars: head.systemChars,
      toolCount: head.toolCount,
      headTokensEst,
      stagedDirective: stagedBuildGuidance ? (isResumeBuild ? "resume" : "fresh") : "none",
    }, { sessionId: subSessionId, severity: "info" });

    // THE HEAD RE-WARM (agents.performance.subAgentHeadRewarm, agent/sub-agent-head-rewarm.ts).
    // Live probe E8: a new dispatch on this head starts cold when the previous run on it grew past
    // ~4x the head (6x cold, 3x warm) — c297c5ea's content_writer re-dispatches paid 9-22 s each —
    // and one head-only request as that run ends makes the next dispatches warm. Here the run
    // joins an in-flight re-warm of its own head before its first model call: probe E6 prices a
    // prewarm still in flight when the real call starts at +5.1 s, and a finished one saves 6.8 s.
    headRewarm = createSubAgentHeadRewarm({
      agentName: opts.agentName,
      // The conversation through workflow nesting too (artifactConversationOf): in c297c5ea content_writer ran inside the
      // sourced_presentation scene and was then delegated again by the main turn, and deriveRootSessionId, which stops at a
      // workflow, gave the two runs two keys, so the second would not have waited for the first one's re-warm.
      rootConversation: artifactConversationOf(subSessionId),
      subSessionId,
      runStartedAt,
      headHash: head.headHash,
      headTokens: headTokensEst,
      tools,
      provider,
      providerId: providerEndpoint.providerId,
      promptCache: modelConfig.promptCache,
    });
    if (headRewarm) await headRewarm.joinInFlight(signal);

    // A "full" agent maintains the deployment itself — it edits the config shards and runs
    // git — so it works from the SHARED root, not from whoever asked it to. This is the one
    // place scope and root are chosen together, which is why the exemption lives here.
    const isFullScopeAgent = agentCfg.workspaceAccess === "full";
    const effectiveWorkspacePath = isFullScopeAgent ? getConfig().workspacePath : opts.workspacePath;
    // The role of the person this run answers to, for role-aware tools (knowledge-base management,
    // schedules, the model switch). Only the orchestrator's context had one, so a delegated call
    // read "no role" and a gate that reads that as "no gating" let a viewer's delegation through.
    const userRole = opts.userRole ?? currentRequestContext()?.callerRole;

    const toolContext: ToolContext = {
      sessionId: subSessionId,
      workspacePath: effectiveWorkspacePath,
      // Workspace zoning: working agents see only generated/ + uploads/ (paths
      // outside re-root into generated/, mirroring the write rooting) so they
      // physically cannot wander into the platform's config zones or burn time
      // reading its docs (audit 0ac7d3fc). Core/self-maintenance agents opt in
      // to the whole workspace via workspaceAccess:"full" in their agent config.
      workspaceScope: isFullScopeAgent ? "full" : "generated",
      userId: opts.userId,
      ...(opts.identity ? { identity: opts.identity } : {}),
      ...(userRole ? { userRole } : {}),
      ...(opts.kbAccessSessionId ? { kbAccessSessionId: opts.kbAccessSessionId } : {}),
      currentAgentName: opts.agentName,
      allowedAgents: opts.allowedAgents,
      allowedTools: effectiveToolNames,
      approvalCallback: opts.approvalCallback,
      // Bound from the request context this run inherited, so it reaches every in-process depth
      // whichever delegation path started the run; container runs never get here and have none.
      requestUserInput: bindRequestUserInput({
        requesterSessionId: subSessionId, sourceAgent: opts.agentName, signal,
        ...(opts.windDownSignal ? { windDownSignal: opts.windDownSignal } : {}),
      }),
      humanInLoopSteps: opts.humanInLoopSteps,
      // The child's own delegations report to the same progress sink as the parent's, so a nested
      // specialist's start, finish and tool calls reach the dashboard instead of stopping one level down.
      onSubAgentProgress: opts.onProgress,
      // So do their finishes, as milestones of the turn's progress messages: a coordinator records
      // no plan, and its specialists coming back is what the person can be told of its work.
      ...(opts.reportProgress ? { reportProgress: opts.reportProgress } : {}),
      ...(opts.onPersonAsked ? { onPersonAsked: opts.onPersonAsked } : {}),
      onComputerAction: opts.onComputerAction,
      onComputerScreenshot: opts.onComputerScreenshot,
      onComputerSessionState: opts.onComputerSessionState,
      swarmState: opts.swarmState,
      onSwarmState: opts.onSwarmState,
      // A coordinator's specialists get the user's words, not the coordinator's paraphrase of
      // its own paraphrase: every hop loses a little, and the constraint usually matters at the
      // leaf that makes the call (generate_image's tier). Same object, so it is never copied.
      turnUserWords: opts.turnUserWords,
      _turnAgentCounts: opts._turnAgentCounts,
      _turnLoopRuns: opts._turnLoopRuns,
      _turnAgentRepeatLimitOverrides: opts._turnAgentRepeatLimitOverrides,
      _turnTotalDelegationLimitOverride: opts._turnTotalDelegationLimitOverride,
      _workflowExecutionStack: opts._workflowExecutionStack,
      // Propagate the parent turn's deadline so this sub-agent's OWN delegations clamp to the same
      // remaining budget (D3). Inherited unchanged — nothing can run past the turn's hard abort.
      _turnDeadlineMs: opts._turnDeadlineMs,
      // Credited as this run's waits end, so a delegation it makes after one clamps to the moved
      // deadline, not the one it was handed (review #14).
      _liveTurnDeadlineMs: () => opts._turnDeadlineMs === undefined ? undefined : opts._turnDeadlineMs + humanWaitCreditMs,
      signal,
      // Handed down, so a coordinator asked to wrap up has its own runs wrap up too.
      ...(opts.windDownSignal ? { windDownSignal: opts.windDownSignal } : {}),
      // The steering this run has folded in: its fan-outs pause only for a message it has not read
      // (agent/steering-checkpoint.ts). Read when a tool runs, once the loop has set it up.
      steeringSeenIds: () => steeringSeen,
      // A piece of a fan-out whose caller reads the user's message: this run does not read it, so
      // its own fan-outs do not pause for it and the runs it starts do not read it either.
      ...(opts.callerDecidesOnSteering ? { _steeringCheckpointOwned: true as const } : {}),
    };

    // ── A2A: drain any pending messages addressed to this agent ────────────────
    // Agents can send messages to peers via send_agent_message. Those messages
    // are queued in swarm/memory.ts and delivered here at the start of the next
    // run — giving the agent a chance to act on them without the orchestrator
    // mediating the content. Claimed with the other setup lookups (claimPeerMessagesForRun).
    const a2aContext = peerMessages.context;
    let a2aMessageClaim: AgentMessageClaim | null = peerMessages.claim;

    // Read HERE, not with the setup lookups: between those and this point the run may wait up to
    // ~8 s on its head's re-warm and on the page checks, and a fact a sibling publishes in that
    // window would otherwise reach this run only after its first tool round, or never (2026-10-05).
    // An in-process / Redis read, so it costs next to nothing on the path.
    const initialSharedFacts = await formatSharedFactsContext(subSessionId);
    let lastSharedFactsSignature = initialSharedFacts.signature;
    const sharedFactsContext = initialSharedFacts.content
      ? `\n\n${initialSharedFacts.content}`
      : "";

    // Build initial message. The user's words sit directly behind the task so the pairing is
    // explicit, and only here: history[0] is never trimmed and is prefilled once per run, whereas
    // the system head is the cache key and a trailing message would be re-read every iteration.
    const baseUserContent = opts.context
      ? `Context:\n${opts.context}${a2aContext}${sharedFactsContext}\n\nTask: ${sanitizedTask}${userWordsBlock}`
      : `${sanitizedTask}${userWordsBlock}${a2aContext}${sharedFactsContext}`;
    // Gated on the SAME condition that injects the system directive, so the two halves
    // cannot disagree: if the directive is off, the user turn is untouched and the run
    // behaves exactly as it did before this existed.
    // Skeleton-first is a FRESH-build instruction only. Appending it to a resume turn is the
    // regression that made run 2dc5832c worse rather than better: it told a model whose artifact
    // already existed to "produce only the skeleton" and to not attempt the specification, which
    // is precisely the write that destroyed the filled subsystems.
    // runContextBlock is reference material, so it precedes the first-step instruction and
    // leaves that directive the last word — the same ordering rule the staged-build comment
    // above records for the system prompt.
    const userContent = stagedBuildGuidance && !isResumeBuild
      ? `${baseUserContent}${runContextBlock}${buildStagedBuildFirstStepInstruction(maxIterations, PER_PATH_EDIT_CAP)}`
      : `${baseUserContent}${runContextBlock}`;

    const history: LLMMessage[] = [{ role: "user", content: userContent }];

    let iterations = 0;
    const sayCompleted = (summary: string): void => {
      ending.saidCompleted = true;
      opts.onProgress?.({ agentName: opts.agentName, kind: "completed", iteration: iterations, summary });
    };
    let toolCount = 0;
    let successfulToolCount = 0;
    // Burns seen in THIS run. Counted here rather than in the provider because the
    // provider has no run identity — it sees one stream at a time and cannot tell a
    // second burn from a first. See REASONING_BURN_RETRY_LIMIT.
    let reasoningBurns = 0;
    // Times this run announced a next step without taking it. Bounded so a model that will
    // only ever narrate cannot spin to the iteration cap being told to act.
    let announcementNudges = 0;
    // Times this run was handed back for ending without the file its delegation declared. One: a
    // run that then says why it cannot make the file ends with that answer.
    const FILE_DELIVERABLE_NUDGE_LIMIT = 1;
    let fileDeliverableNudges = 0;
    // Consecutive iterations in which a staged build called tools but wrote nothing. The
    // announced-without-acting nudge cannot see this shape: the run IS calling tools, so
    // every existing guard reads it as busy and non-circling.
    let readOnlyStreak = 0;
    let readOnlyCorrections = 0;
    // Marker count as of the previous iteration. Seeded from the resume scan so the first
    // iteration of a resumed build is compared against what it inherited.
    let lastMarkerCount = stagedResume.count;
    // undefined until the run checks its own page at least once.
    let lastPageCheckPassed: boolean | undefined;
    let mutatedSincePageCheck = false;
    /**
     * SILENCE IS NOT EVIDENCE, but establishing that costs a child process now.
     *
     * An agent that never calls verify_page used to escape the page gate by saying nothing, so
     * the runner checks on its behalf. Executing a page is no longer an in-process call it can
     * make from anywhere, so the answer is computed at the points that already await — the
     * read-only-streak correction and the run's own wind-down — and read from here by the
     * synchronous outcome path. `undefined` means nobody established it, and the outcome rule
     * abstains rather than guessing.
     */
    let unverifiedPageBroken: boolean | undefined;
    let pageCheckCorrections = 0;
    // Highest reasoning repeat ratio observed during the current generation (0 = all novel).
    // Logged per iteration purely to build the distribution the threshold needs.
    let iterationRepeatRatio = 0;
    // In-flight generation size and loop verdict, refreshed per chunk. These are what let the
    // supervisor tell "composing a large edit" from "stalled": every other counter it reads
    // only moves when a call RETURNS, and a 17-minute composition returns nothing until it is
    // done. Reset at the top of each iteration so the delta a window sees is this generation's.

    // Cumulative reasoning already accounted for by a correction. Subtracted in
    // sampleProgress so the supervisor's absolute budget measures reasoning since the
    // last correction rather than since the run began.
    let reasoningCharsBaseline = 0;
    // I11: Pre-emptive soft-deadline synthesis tracking. We fire the
    // soft-deadline synthesis at most once per sub-agent run.
    let softDeadlineSynthesisAttempted = false;
    /** The longest single model call this run has made, used to size the synthesis reserve
     *  from the deployment's real latency instead of a constant. See the reserve below. */
    let slowestModelCallMs = 0;
    // Long-running generation soft thresholds — the point past which the run
    // is SURFACED (non-blocking) to the operator dock. Static now that the
    // handoff no longer pauses for an operator "continue" grant.
    const lrgWallThresholdMs = DEFAULT_SOFT_THRESHOLD_MS;
    const lrgTokenThreshold = DEFAULT_SOFT_THRESHOLD_TOKENS;
    // The run's OWN time: wall time less what it spent waiting on the person or on work they
    // approved (holdTurnClocks). Session 807684e9: a render the person had configured ran five
    // minutes, and the first iteration after it asked them "keep going?" about those minutes.
    const workingMs = (): number => Date.now() - runStartedAt - humanWaitCreditMs;
    // When the operator answers "stop" (polled via isStopRequested), we set
    // this so the next loop iteration goes straight to attemptTimeoutSynthesis
    // instead of making another LLM call.
    let lrgOperatorStop = false;
    // Set when the progress supervisor (not a deadline, not the operator) wound the run
    // down. Read alongside turnTimeoutReached so the wind-down works on runs that have
    // no turnTimeoutMs at all.
    let supervisorStop = false;
    // Set when the warden's emergency stop named this run (registerWardenRunStop). It winds the
    // run down through the supervisor's latches; this says who asked, for the run's own account.
    let wardenStop: SubAgentWardenStop | undefined;
    // Set when the caller asked this run to wrap up (opts.windDownSignal): the person's message
    // made the rest of its work unwanted. Same latches as the supervisor's; this says who asked.
    let callerStop = false;
    // The effort-tier long-running policy (low→stop / high→continue) is auto-applied
    // ONCE per run; this latches so it doesn't re-audit every subsequent iteration.
    let lrgAutoHandled = false;
    // max-effort silent-unbounded grant state (see progress-verifier.ts).
    let lrgUnboundedGranted = false;            // unbounded budget granted once, silently
    // Progress-supervisor state. Watches EVERY run at EVERY tier — see superviseProgress.
    let lrgLastProgressCheckAt = 0;             // throttle: one progress check per window
    let lrgLastJudgeAt = 0;                     // throttle: one semantic judge call per window
    let lrgConsecutiveStalls = 0;               // no-progress samples in a row
    let lrgConsecutiveBusyStalls = 0;           // of those, busy ones in a row (calls out, nothing new back)
    let lrgLastSample: ProgressSample = EMPTY_PROGRESS_SAMPLE;
    // Cumulative shape counters. reasoningChars was already measured at four sites and
    // consumed at none — it is THE pathology signal and is never counted as progress;
    // outputChars is progress, because a long legitimate emit streams CONTENT.
    let reasoningCharsTotal = 0;
    let outputCharsTotal = 0;
    // "<tool>:<path>" -> content hashes written this run, oldest first. Backs the
    // content-shape loop rule that replaced the blunt per-path overwrite cap.
    const writeHistory = new Map<string, string[]>();
    /**
     * Workspace paths THIS run wrote, normalised through the write resolver so a read spelled
     * differently ("report.md" vs the returned "generated/report.md") still matches. Used to
     * keep a run's own output from re-entering the shared-facts ledger as evidence — see the
     * auto-share guard in the tool loop.
     */
    const pathsWrittenThisRun = new Set<string>();
    const normalizeArtifactPath = (raw: unknown): string | null => {
      if (typeof raw !== "string" || raw.trim().length === 0) return null;
      try {
        return resolveWorkspaceWritePath(raw.trim(), opts.workspacePath).relativePath;
      } catch {
        return raw.trim();   // outside the workspace — compare literally rather than not at all
      }
    };
    // (tool, exact-args) repeat counts across the WHOLE run, for EVERY tool. Detection
    // only — the cached-result short-circuit below stays restricted to IDEMPOTENT_TOOLS,
    // because short-circuiting a deliberate re-poll of mutating state would be wrong.
    const argSigRepeats = new Map<string, number>();
    // Fingerprints of this run's substantive assistant turns. An output identical to one
    // an earlier iteration already produced means the run has lost track and is
    // re-emitting rather than advancing.
    const assistantOutputSigs = new Set<string>();
    const artifacts: Record<string, unknown>[] = [];
    // What the run saw of its browser (artifact-metadata.ts isScreenshot): handed back beside its files, and no answer to
    // whether it made one.
    const screenshots: Record<string, unknown>[] = [];
    const artifactKeys = new Set<string>();
    // Every tool call that ran and failed, in call order, including ones the run later recovered
    // from: the final text rarely mentions those, and a recovery onto a different path is exactly
    // what the orchestrator must not describe as the path the user asked for.
    const toolFailures: SubAgentToolFailure[] = [];
    // The pages this run's own views of the open browser tab reported (SubAgentRunResult.viewedTabPages).
    const viewedTabPages = new Set<string>();
    // THE CODE THIS RUN EXECUTED, AND THE FIGURES IT HAS SEEN (E2E 2026-10-07). All seven of the
    // coder's sandbox runs failed or printed nothing; its answer gave two figures no input of the
    // run contained, and the run reported success. Counted at the call site, uncapped: of toolFailures
    // the run hands back only MAX_RECORDED_TOOL_FAILURES.
    const executionRecord: DelegatedExecutionRecord = { attempted: 0, failed: 0, succeededWithOutput: 0 };
    // The run's OWN executions, without the specialists' records a coordinator adds to the one
    // above. The two nudges that speak of "your code executions" read this one: in review, a
    // coordinator that had only delegated a grep (exit 1, no match) and read two notes was told
    // "None of your 1 code execution has completed with output yet" and lost the instruction to
    // keep everything it had gathered. The outcome cap and the reported record keep the sum.
    const ownExecutionRecord: DelegatedExecutionRecord = { attempted: 0, failed: 0, succeededWithOutput: 0 };
    // EACH RUN THAT MASKED FIGURES, BY NAME. The records a coordinator adds to its own are a sum, and
    // its artifacts hold every file its specialists wrote. In review an orchestrator delegated to a
    // coordinator whose parallel_delegate ran a coder (broken sandbox, figures masked) and a writer
    // that finished generated/report.html; the turn then named both files as the coordinator's,
    // written but not run successfully, and the finished report never as a deliverable. So the runs
    // its delegations name are kept apart (createFanOutExecutionRecords), and so are the files this
    // run recorded itself.
    const delegatedRuns = createFanOutExecutionRecords();
    let delegatedToAnotherAgent = false;
    const ownArtifacts = new Set<Record<string, unknown>>();
    // Only a run that can execute code, or receive the record of a run that did, is checked; a
    // researcher holds neither and pays nothing. A coordinator restates what its specialists
    // returned: in review, build_lead (delegate_to_agent only) answered "8392 … 1255204276" over a
    // coder whose only execution had failed and whose own answer was masked, and its answer and its
    // share went unmasked while the record it had added up said none of the code completed.
    // An agent without an allow-list holds every registered tool, so the wire list stands in.
    const tracksFigures = (effectiveToolNames ?? tools.map((tool) => tool.name))
      .some((name) => requiresSandbox(name) || receivesExecutionRecords(name));
    // THE NARRATED-ACTION-CLAIM CHECK (orchestration.unbackedActionClaims, design §12; default off,
    // shadow is audit-only). The consequential tools the run HELD: those whose tier requires
    // per-call approval and that are not read-only (not IDEMPOTENT_TOOLS). Tier metadata, not a
    // tool-name list. If the run holds none, no narrated-action claim is possible, so the check is
    // off for it whatever the mode. When it IS on, the default figure path stays byte-identical:
    // every added line below is guarded by checksActionClaims, which is false under the "off"
    // default.
    const unbackedActionClaimsMode = config.orchestration.unbackedActionClaims;
    const consequentialToolsHeld = (effectiveToolNames ?? tools.map((tool) => tool.name))
      .filter((name) => getToolTier(name).requiresPerCallApproval && !IDEMPOTENT_TOOLS.has(name));
    const checksActionClaims = unbackedActionClaimsMode !== "off" && consequentialToolsHeld.length > 0;
    // Keys of the action identifiers (commit/tag hashes, http(s) URLs) the run RECEIVED, the same
    // input set as the figures below. Fed at the same absorb points; stays empty unless the check
    // is on. And the consequential tools that actually succeeded at least once this run.
    const receivedIdentifierKeys = new Set<string>();
    const succeededConsequentialTools = new Set<string>();
    // Keys of every figure the run RECEIVED: its system prompt, every user, tool and system
    // message, and its per-iteration nudges. Never its own prose, the files it wrote, what it
    // shared or the commands it sent to the sandbox: those are the claims being checked.
    const observedFigureKeys = new Set<string>();
    if (tracksFigures) {
      addReceivedFigureKeys(observedFigureKeys, systemPrompt);
      // The prompt's "Today's date" in the numeric forms an answer writes it in.
      addReceivedFigureKeys(observedFigureKeys, numericDateForms(todayDate));
    }
    // For a run that holds the calculation service, the same by value (agent/figure-ledger.ts): what the
    // calculation check at the final answer reads, and the forms of a received figure the mask leaves
    // alone. Without the standing prompt, whose examples would explain a small result by accident.
    const ledger = tracksFigures && (effectiveToolNames ?? tools.map((tool) => tool.name)).includes(CALCULATION_TOOL)
      ? new FigureLedger()
      : undefined;
    ledger?.receive(`${numericDateForms(todayDate)}\n${taskDerivedContext.join("\n")}`);
    if (checksActionClaims) addReceivedIdentifierKeys(receivedIdentifierKeys, systemPrompt);
    // A RUN'S OWN CLAIM HANDED BACK TO IT IS STILL ITS OWN CLAIM. Keys of the figures the run put
    // into the arguments of its own calls before any input had contained them: the files it
    // wrote, what it shared, the task it delegated, the commands it ran. In review, a coder whose
    // sandbox was broken wrote its "result" into results.md from its head, read the file back, and
    // the read counted as the figure's source, so its answer went unmasked and the run reported
    // success. A grep over the file, a git diff, the echo of share_finding, the shared-findings
    // refresh, read_shared_facts and a specialist repeating a delegated task's figure hand the
    // claim back the same way. So no tool result or system message adds one of these keys; the
    // user's own messages, the system prompt and the runtime's nudges still do. The same
    // session-00b3675d rule keeps a read-back of the run's own file out of the shared facts (see
    // the auto-share below).
    const ownClaimFigureKeys = new Set<string>();
    // The action-identifier equivalent of ownClaimFigureKeys. A hash or URL the run wrote into a
    // call's arguments before any input contained it (recordOwnClaims) is still its own claim when a
    // tool hands it back: a FAILED git_commit returns "Exit code N: Command failed: … git commit -m
    // <message>", so a URL or hash the model put in its own commit message comes back in the error
    // text and, absorbed verbatim, would back the answer that narrates the commit as done. read_
    // shared_facts handing back the run's own share_finding values does the same. So these keys are
    // skipped when absorbing non-user messages; the user task and the system prompt still count.
    const ownClaimIdentifierKeys = new Set<string>();
    // How far into `history` the set has read. The trim digests, drops and clamps history in place,
    // so the set is filled BEFORE each trim; rebuilt from history when the answer is written, it
    // would miss a figure the run read early and the trim has since removed. The run's own
    // messages add nothing: their prose and their calls are what it claims.
    let absorbedHistoryLength = 0;
    const absorbNewHistory = (): void => {
      if (!tracksFigures && !checksActionClaims) return;
      for (; absorbedHistoryLength < history.length; absorbedHistoryLength++) {
        const message = history[absorbedHistoryLength]!;
        if (message.role === "assistant") continue;
        const content = typeof message.content === "string" ? message.content : "";
        if (tracksFigures) addReceivedFigureKeys(observedFigureKeys, content, message.role === "user" ? undefined : ownClaimFigureKeys);
        ledger?.receive(content, message.role !== "user");
        // An identifier any non-assistant message holds (the task, a git_log tool result, a system
        // message) is one the run RECEIVED, so an answer that states it is backed — unless it is one
        // of the run's OWN claims a tool echoed back (ownClaimIdentifierKeys), which the user's own
        // messages never carry, the same rule as the figure path above.
        if (checksActionClaims) addReceivedIdentifierKeys(receivedIdentifierKeys, content, message.role === "user" ? undefined : ownClaimIdentifierKeys);
      }
    };
    /**
     * The figures a call's arguments introduce. A read (IDEMPOTENT_TOOLS) asks for something and
     * claims nothing: a figure in a path, pattern or query is confirmed by an input that contains
     * it. Read when the call is made, against what the run had received by then.
     *
     * A sandbox call's arguments are claims like any other's. They were read as received, as what
     * the run executed, and in review that laundered the broken-sandbox run's figures twice: a
     * shell_exec `cat > results.md <<'X'` heredoc holding "8393" and "7597648268" exited 0 and
     * printed nothing, and git_commit's message "primes: 8393 Primzahlen, Summe 7597648268" is the
     * model's prose, not a program; either way the answer stating them went out unmasked as a
     * success, while the same text through write_file was masked. A command the run quotes whole
     * keeps its figures (see the quoted-code check below).
     */
    const recordOwnClaims = (toolName: string, args: unknown): void => {
      // A read (IDEMPOTENT_TOOLS) asks for something and claims nothing, for identifiers the same as
      // for figures: a URL in a web_fetch argument is the run choosing what to fetch, confirmed by
      // what the fetch returns, not an action it narrates.
      if (IDEMPOTENT_TOOLS.has(toolName)) return;
      if (tracksFigures) {
        const claimed = new Set<string>();
        addArgumentFigureKeys(claimed, args);
        for (const key of claimed) {
          if (!observedFigureKeys.has(key)) ownClaimFigureKeys.add(key);
        }
      }
      ledger?.claim(args);
      // The same for action identifiers: a hash or URL this call introduces that no input had yet
      // contained is the run's own, so a failed tool that echoes the argument back cannot back it.
      if (checksActionClaims) {
        const claimedIds = new Set<string>();
        addArgumentIdentifierKeys(claimedIds, args);
        for (const key of claimedIds) {
          if (!receivedIdentifierKeys.has(key)) ownClaimIdentifierKeys.add(key);
        }
      }
    };
    // QUOTED CODE IS NOT A CLAIM. In review, the coder of a broken sandbox reported honestly and
    // quoted the script it had written, and "const LIMIT = 200001;" came back "const LIMIT = [not
    // observed];": broken code, and an honest report flagged as one that made figures up. So the
    // check reads past a fenced code block that quotes, verbatim and in whole lines, a file the run
    // wrote and that one of its sandbox calls named, a call that ran. Only such a file: results.md
    // written from the run's head and quoted verbatim would hand the read-back case its figure back.
    // The call is matched by the file's name, before or after the write, so a `cat results.md` lets
    // that quote through too. The texts are the run's own arguments to write_file and edit_file, per
    // file, and never count as received, so a figure its prose states is checked as before.
    const writtenFileText = new Map<string, string>();
    // The arguments of the sandbox calls that ran (their result reports programOutputChars), value
    // by value. Read from the call's JSON, a script named right after a line break of the command
    // (`node \` and `primes.js` on the next line, a shell line continuation) was glued to the
    // escape's "n", never matched, and the honest quote of the script it ran came back masked.
    const ranCallArguments: string[] = [];
    // And their commands, as the model wrote them. A command is a claim of the run like any other
    // argument (recordOwnClaims), and an honest report quotes what it ran: "`ls /usr/bin/ | head
    // -50` gab nichts aus" is not a figure the run made up. So the check also reads past a quote
    // of a WHOLE command that ran, inline or fenced. Only a whole one: a fence repeating the lines
    // of a heredoc the command wrote would hand that file's figures back. A git_* call never
    // reports programOutputChars, so a commit message is never quotable.
    const ranCommands: string[] = [];
    // And the scripts they ran by path (run_script), as path and arguments: such a call has no
    // command, so "`primes.js 200001`" quoting what ran came back with its argument masked, and the
    // honest report was flagged as one that made a figure up. Quotable as they are or behind the
    // program that runs them (verbatimQuotedCommandSpans).
    const ranScriptInvocations: string[] = [];
    const noteWrittenText = (toolName: string, args: Record<string, unknown>, writtenPath: unknown): void => {
      const path = normalizeArtifactPath(args["path"]) ?? normalizeArtifactPath(writtenPath);
      if (!path) return;
      const before = writtenFileText.get(path);
      if (toolName === "write_file") {
        const content = typeof args["content"] === "string" ? args["content"] : "";
        writtenFileText.set(path, String(args["mode"] ?? "").toLowerCase() === "append" ? `${before ?? ""}${content}` : content);
        return;
      }
      // edit_file, applied as the tool applies it; a file the run did not write, or one that changed
      // since, keeps only the new text as the run's own.
      const oldText = typeof args["old_string"] === "string" ? args["old_string"] : "";
      const newText = typeof args["new_string"] === "string" ? args["new_string"] : "";
      writtenFileText.set(path, before !== undefined && oldText && before.includes(oldText)
        ? (args["replace_all"] === true ? before.split(oldText).join(newText) : before.replace(oldText, () => newText))
        : `${before ?? ""}\n${newText}`);
    };
    /** A file one of the run's sandbox calls named, as a path ending in its name or as the name. */
    const ranByTheRun = (path: string): boolean => {
      const name = path.split("/").pop() ?? "";
      const isNameChar = (char: string | undefined): boolean => char !== undefined && /[\w.-]/.test(char);
      return name.length > 0 && ranCallArguments.some((text) => {
        for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
          if (!isNameChar(text[at - 1]) && !isNameChar(text[at + name.length])) return true;
        }
        return false;
      });
    };
    const quotedCodeSpans = (text: string): FigureCheckSpan[] => [
      ...(writtenFileText.size === 0 ? [] : verbatimQuotedCodeSpans(
        text,
        [...writtenFileText].filter(([path]) => ranByTheRun(path)).map(([, content]) => content),
      )),
      ...verbatimQuotedCommandSpans(text, ranCommands, ranScriptInvocations),
    ];
    // The places a text names a file the run wrote, by its path or its base name. The path the run
    // chose stays its claim (recordOwnClaims): the write's own "File written: results-8393.txt"
    // must not vouch for "8393 Primzahlen". Only the name itself is read past.
    const writtenFileNameSpans = (text: string): FigureCheckSpan[] => {
      const paths = [...writtenFileText.keys(), ...mutatedWorkspacePaths, ...pathsWrittenThisRun];
      if (paths.length === 0) return [];
      return namedFileSpans(text, paths.flatMap((path) => [path, path.split("/").pop() ?? ""]));
    };
    // Measured, never acted on: how many figures a run with at least one productive execution
    // stated without an input containing them (the partial-output case the mask does not cover).
    let shadowUnobservedFigures: number | undefined;
    /**
     * The run's own answer with every figure no input of the run contained replaced by "[not
     * observed]" — only while the run executed code and none of it completed with output. Then
     * nothing it ran can have produced a figure, and one its inputs do not contain was made up.
     * A run whose script printed is left alone, and so is a silent run whose answer states none.
     */
    const quarantineUnobservedFigures = (text: string, site: string): string => {
      if (!tracksFigures) return text;
      absorbNewHistory();
      const quoted = [...quotedCodeSpans(text), ...writtenFileNameSpans(text)];
      if (noExecutionCompleted(executionRecord)) {
        const { text: maskedText, masked } = maskUnobservedFigures(text, observedFigureKeys, [...quoted, ...(ledger?.accountedSpans(text) ?? [])]);
        if (masked > 0) {
          executionRecord.unobservedFigures = (executionRecord.unobservedFigures ?? 0) + masked;
          logAudit("guardrail_flagged", {
            type: "sub_agent_unobserved_figures_masked",
            agentName: opts.agentName,
            site,
            masked,
            attempted: executionRecord.attempted,
            failed: executionRecord.failed,
          }, { sessionId: subSessionId, severity: "warn" });
        }
        return maskedText;
      }
      if (executionRecord.attempted > 0) shadowUnobservedFigures = countUnobservedFigures(text, observedFigureKeys, quoted);
      return text;
    };
    /**
     * SHADOW narrated-action-claim check (design §12; audit only, changes nothing). When the run
     * held consequential tools but NONE of them succeeded this run, an action identifier in the
     * answer that no input contained — a commit/tag hash or a URL the run invented — is a narrated
     * action that did not happen ("committed as 3f9c2ab and pushed", no successful git_commit). A
     * read that quotes a hash (git_log) makes that hash a received input, so it is not flagged; a
     * successful consequential call means the premise fails and nothing is checked. Writes one
     * sub_agent_unbacked_action_claim row with counts only; the answer and the outcome are
     * untouched until an "enforce" mode is added (separate, eval-gated).
     */
    const shadowUnbackedActionClaim = (answer: string): void => {
      if (!checksActionClaims) return;
      const succeeded = consequentialToolsHeld.filter((name) => succeededConsequentialTools.has(name));
      if (succeeded.length > 0) return;
      absorbNewHistory();
      const identifiers = countUnbackedIdentifiers(answer, receivedIdentifierKeys);
      if (identifiers === 0) return;
      logAudit("sub_agent_unbacked_action_claim", {
        agentName: opts.agentName,
        mode: unbackedActionClaimsMode,
        identifiers,
        consequentialToolsHeld: consequentialToolsHeld.length,
        consequentialToolsSucceeded: succeeded.length,
      }, { sessionId: subSessionId, severity: "warn" });
    };
    /**
     * WHAT THE RUN WROTE ITSELF, HANDED BACK BY A TOOL, IS NOT EVIDENCE IN THE RUNTIME'S OWN
     * CHANNELS EITHER. The keys of the run's own claims that no input of it contained. In review,
     * with a broken sandbox, the coder wrote "8393" and "7597648268" into results.md from its head
     * and its execution failed. Its answer was masked, but a grep over the file was auto-shared as
     * a fact under a tool-provenance key, which a coordinator then restated unmasked as a success;
     * and when the model answered nothing, the scaffold below carried both figures to the parent as
     * "Recovered evidence snippets", from a read-back or from the write's own text preview.
     * `exceptRanFiles` leaves out the figures of files the run wrote and ran, the code constants
     * the quoted-code check above reads past too (with the same caveat: a `cat` of a file counts).
     */
    const unreceivedOwnClaims = (exceptRanFiles: boolean): Set<string> => {
      absorbNewHistory();
      const ranFileKeys = new Set<string>();
      if (exceptRanFiles) {
        for (const [path, content] of writtenFileText) if (ranByTheRun(path)) addArgumentFigureKeys(ranFileKeys, content);
      }
      return new Set([...ownClaimFigureKeys].filter((key) => !observedFigureKeys.has(key) && !ranFileKeys.has(key)));
    };
    // What the last scaffold built masked: a later one replaces it as the run's account.
    let scaffoldUnobservedFigures = 0;
    /**
     * The interrupted-run scaffold (buildInterruptedSubAgentOutput), with the answer the run had finished
     * before its last steps, if any, and its evidence lines masked
     * for the run's own claims while none of its executions has completed with output, and the
     * masked figures counted in its record, so the parent's frame and the turn's directive say so.
     * The runtime's own lines (files on disk, byte counts) are never touched.
     */
    const buildScaffold = (scaffold: Omit<Parameters<typeof buildInterruptedSubAgentOutput>[0], "pageTextTool" | "answeredBefore">): string => {
      const params = { ...scaffold, pageTextTool: isWebReachingToolName };
      const draft = draftLeftBehind();
      const withDraft = (answer: string) => (answer ? { answeredBefore: draftAsSent(answer) } : {});
      if (!tracksFigures || !noExecutionCompleted(executionRecord)) return buildInterruptedSubAgentOutput({ ...params, ...withDraft(draft) });
      const unreceived = unreceivedOwnClaims(true);
      const checked = maskUnobservedFigures(draft, observedFigureKeys, [...quotedCodeSpans(draft), ...writtenFileNameSpans(draft), ...(ledger?.accountedSpans(draft) ?? [])]);
      let masked = checked.masked;
      const output = buildInterruptedSubAgentOutput({
        ...params,
        ...withDraft(checked.text),
        maskEvidence: (line) => {
          const result = maskFiguresByKey(line, unreceived, writtenFileNameSpans(line));
          masked += result.masked;
          return result.text;
        },
      });
      const total = (executionRecord.unobservedFigures ?? 0) - scaffoldUnobservedFigures + masked;
      scaffoldUnobservedFigures = masked;
      if (total > 0) executionRecord.unobservedFigures = total;
      else delete executionRecord.unobservedFigures;
      if (masked > 0) {
        logAudit("guardrail_flagged", {
          type: "sub_agent_unobserved_figures_masked",
          agentName: opts.agentName,
          site: "interrupted_scaffold",
          masked,
          attempted: executionRecord.attempted,
          failed: executionRecord.failed,
        }, { sessionId: subSessionId, severity: "warn" });
      }
      return output;
    };
    // Workspace-relative paths this run successfully wrote or edited, in call order.
    // Feeds describeMutatedWorkspaceFiles on the interrupted paths so a cut-off staged
    // build hands back what is on disk instead of discarding it.
    const mutatedWorkspacePaths = new Set<string>();
    // The subset saved by calls that report `savedPath` (SubAgentRunResult.savedFiles).
    const savedFiles = new Set<string>();
    // See SubAgentRunResult.workedElsewhere.
    let workedElsewhere = false;
    /** One of those calls ended well, or nobody knows how it ended. */
    let wentThroughThere = false;
    const madeNoFile = (): boolean => artifacts.length === 0 && mutatedWorkspacePaths.size === 0;
    const canMakeFiles = (): boolean => tools.some((tool) => ARTIFACT_PRODUCING_TOOLS.has(tool.name));
    /** The person said no to a call of one of these tools, in this run or below it, or nobody approved it. */
    const wasDeclined = (made: ReadonlySet<string>): boolean => toolFailures.some((failure) => failure.declinedByUser === true && made.has(failure.tool));
    const fileWasDeclined = (): boolean => toolFailures.some(declinedTheFile);
    // A call that can write a file here went through. What a command writes is an artifact only by its ending
    // (tools/sandbox-produced-files.ts): of a .txt nothing is known here.
    let commandMayHaveWritten = false;
    const toolNames: string[] = [];
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    // Track last tool call signature per tool name for consecutive-duplicate detection
    // `paused`: the result was a fan-out paused for the user's message (agent/steering-checkpoint.ts),
    // and repeating the call is how its work is collected, so it is never answered from here.
    const lastToolCallSig = new Map<string, { args: string; result: string; success: boolean; paused?: true }>();
    // The error of each call of RETRIED_SERVICE_CALLS whose last try failed, per (tool, exact args), for the
    // person who is asked about the next one (contextForAnotherTry).
    const failedServiceCalls = new Map<string, string>();
    // Broader (name, args) cache for IDEMPOTENT_TOOLS — catches A→B→A loops the
    // consecutive map misses (the second A overwrites the first A's slot, so
    // the third A sees no `prev` match). Bounded only by per-tool caps and the
    // sub-agent run lifetime; both are tight, so an explicit size cap is unnecessary.
    const idempotentCallCache = new Map<string, { result: string; success: boolean; callCount: number }>();
    // THE LOOP BRAKE (progress-verifier.ts classifyCallReplay; agents.performance.loopBrake).
    // Per (tool, exact args): identical calls issued since the last successful write, and the
    // tool-result messages that carried the answer to the model. Its own map, not argSigRepeats:
    // that one counts over the whole run and feeds the identical_args_repeat log, while this one
    // must forget everything a write makes stale — it is cleared with the two caches above. The
    // messages are kept so the brake can see whether the answer is still verbatim in front of the
    // model (the stale-result digest and the overflow trim rewrite or drop them).
    const loopBrakeEnabled = config.agents.performance.loopBrake !== false;
    const replaysSinceWrite = new Map<string, { calls: number; answers: LLMMessage[] }>();
    // The same brake for a page loaded again by its address (progress-verifier.ts
    // callNamesAnAddress), which no cache answers: per (tool, exact args), identical calls since the
    // last write that brought back the same page text, that text and the raw answer, the messages
    // that carried it, and novelToolOutcomes when it last came back. Cleared with the map above.
    // The reads of a mailbox, a calendar or an address book and the commands on a linked computer
    // (countedByAnswer) are counted here too, by the text of their answer, and forgotten after a call
    // that may have changed it.
    const pageRepeatsSinceWrite = new Map<string, { calls: number; page: string; raw: string; answers: LLMMessage[]; novelAt: number }>();
    let loopEnforced: SubAgentLoopEnforced | undefined;
    // One tail hint on the run's first refusal, delivered with the next iteration's nudges.
    let loopBrakeHint: string | null = null;
    let loopBrakeHinted = false;
    // Results this run has seen (isNovelToolOutcome), and how many executed calls brought a new one.
    const seenToolOutcomes = new Set<string>();
    let novelToolOutcomes = 0;
    // Calls issued since the supervisor last saw progress, per (tool, args): names the loop when
    // the busy-stall rule winds the run down. Emptied on every progress window, so it spans only
    // the stalled stretch.
    const attemptsSinceProgress = new Map<string, { tool: string; argsSig: string; count: number }>();
    // Per-tool call counters — prevents a single tool from dominating iteration budget
    const perToolCallCount = new Map<string, number>();
    // Per-(tool, path) counters for path-keyed write tools. A real loop
    // rewrites the same path; a legitimate multi-file project hits distinct
    // paths. Counting per-path lets us catch the loop without blocking a
    // 4-file website build at file 3.
    const perWritePathCount = new Map<string, number>();
    // Per-tool failure budget, separate from the success cap above. A failed call refunds the
    // success cap and counts here instead; reaching PER_TOOL_FAILURE_CAP blocks the tool so repeated
    // arg-rejection can't loop forever. It counts responses in which the tool failed, not calls: the
    // model wrote all of a response's calls before it saw the first answer. A new success starts it
    // again (toolOutcomesThisResponse). The success the run already had does not: a run that sends
    // one good call between the rejected ones would otherwise go on to its iteration limit.
    const perToolFailureCount = new Map<string, number>();
    // What each successful (tool, exact args) answered last, to tell a new success by. Forgotten with
    // the caches above when files change: a check that passes again after a repair is a new success.
    const successSinceWrite = new Map<string, string>();
    // Cross-tool artifact-persistence thrash guard (see ARTIFACT_PERSIST_TOOLS): tracks which
    // distinct artifact tools have failed and the total failures. Once failures span >=2 tools
    // AND total >=3, further artifact writes are blocked and the agent is told to deliver the
    // content inline instead of re-trying a write it cannot emit.
    const failedArtifactPersistTools = new Set<string>();
    let artifactPersistFailureCount = 0;
    let workflowPassthroughOutput: string | null = null;
    // The last delegation's answer while it can be passed on as it stands (agent/sub-agent-relay.ts):
    // set by every delegate_to_agent call, cleared by a fan-out after it.
    const canRelayDelegation = (effectiveToolNames ?? []).includes("delegate_to_agent");
    let relayableDelegation: RelayableDelegation | null = null;
    let relayCorrected = false;
    // One round to run a calculation the run did in its head (agent/calculation-guard.ts).
    let calculationNudged = false;
    // Observability: per-tool byte totals for context-budget runaway detection
    const bytesByTool = new Map<string, number>();
    // E21: Source-diversity — detect when research plateaus on repeated domains
    const visitedSourceDomains = new Set<string>();
    let consecutiveStaleDomainFetches = 0;
    // The pages this run has read (web_fetch, browser_navigate and web_table, comparablePageUrl
    // form): after the evidence strip, web_table may compute over these and fetch nothing new.
    const readPageUrls = new Set<string>();
    // The pages this run saw a table on (pageShowingTable), for the final-answer nudge below: a
    // table spread over pages is computed with web_table, not counted by eye.
    const tablePagesSeen = new Set<string>();
    // The pages a web_table call read (its urls and finalUrls, comparablePageUrl form).
    const tablePagesComputed = new Set<string>();
    let tableComputeAsked = false;
    let callAsked = false;
    // The question the run was asked about its answer last, until it answers again (agent/answer-question.ts).
    let askedAbout: AskedAbout | null = null;
    // It was asked about a file, and what it said: the file stands elsewhere, or is the picture it took.
    let askedForFile = false;
    let fileStands = false;
    /** The run was asked about an answer it had finished, and nothing has changed since: any end it comes to is that answer. */
    const draftStands = (): boolean => askedAbout !== null && !askedAbout.workedOn && !askedAbout.done();
    /** The run's words as they go out: where it was asked about its answer, that one or its reply. */
    const answerAfterQuestion = ({ content, truncatedBy }: LLMResponse): string | null => {
      if (askedAbout === null) return content;
      const asked: AskedAbout = askedAbout;
      const said = stripHallucinatedToolTags(content ?? "");
      // Half an answer, cut by the deadline or a lost connection, does not replace a whole one.
      const cut = (truncatedBy === "deadline" || truncatedBy === "transport") && !keepsDraft(said, asked.draft);
      // One that is out of date does not come back: "could not be written" went out behind the call that wrote it. What the run
      // did since stands in its history, and an answer is written from that as for any run that ends without one. The question
      // stays open for it: asked once more, the run can give the word as well.
      if (!draftStands() && (cut || said.trim() === "")) return content;
      askedAbout = null;
      const { answer, kept } = afterQuestion(asked, cut ? "" : said);
      if (asked.about === "file") {
        fileStands = kept && workedElsewhere;
        // A picture that was wanted is a file like any other from here on.
        for (const picture of picturesHandedOver(answer, screenshots, kept)) {
          const { screenshot: _mark, ...file } = picture;
          screenshots.splice(screenshots.indexOf(picture), 1);
          artifacts.push(file);
        }
      }
      return answer;
    };
    /**
     * The answer the run had finished before its last steps, when it ends without another one. Every look at a server counts as a
     * step, and with the silence behind one a whole report was thrown away. A person who stops the run asks for nothing more.
     */
    const draftLeftBehind = (): string =>
      // Once the table is computed, the number the run had counted by eye does not come back: the computed one stands in its history.
      // Nor does "could not be done" once something has been.
      (askedAbout === null || opts.signal?.aborted || (askedAbout.about !== "file" && askedAbout.done()) ? "" : finalAnswerText(askedAbout.draft));
    /** What a run that was cut off counts as. An answer it had finished is something to show, also when every command of it failed. */
    const cutOffOutcome = (): SubAgentOutcome => (draftLeftBehind()
      ? "partial"
      : classifyInterruptedOutcome({ successfulToolCount, artifacts, swarmState: toolContext.swarmState }));
    /** That answer as any other goes out: without a secret, and with the fact about its file. */
    const draftAsSent = (draft: string): string => {
      const scan = scanOutput(draft);
      return withFileFact(!scan.safe && scan.redacted ? scan.redacted : draft);
    };
    // The figure keys of the values web_table computed in this run (its counts, sums and averages,
    // never a min or a max, at most 32), handed up as computedAggregateKeys: an aggregate over an
    // 18-row listing is short by construction, and the
    // orchestrator's coverage re-synthesis asked for "all 18 items" and got invented rows (E2E
    // 2026-10-09, session 820e1171: 596 became 740).
    const computedAggregateKeys = new Set<string>();
    // Cost-center 3 (audit 5d51862f): consecutive fetches that returned NO usable content
    // (404 / blocked / non-extractable PDF / error page). These slip past the success-only
    // stale-domain plateau, so the model keeps guessing alternate URLs for the same document
    // until the soft deadline. Bound the streak and nudge it to stop / pivot.
    let nonProductiveFetchStreak = 0;
    let nonProductiveFetchNudged = false;
    // E18: Soft-deadline nudge — fire once when softDeadlineMs is reached
    let softDeadlineInjected = false;
    // E19 wave 2 follow-up: mid-turn graceful-degradation enforcement.
    //   Turn-start `isDegraded` (above) only catches sessions already flagged
    //   when the sub-agent boots. If the warden raises tool_storm_imminent /
    //   agent_message_flood_imminent *while* the loop is mid-flight, the
    //   in-progress iteration would otherwise continue with the full tool
    //   list and no velocity nudge. We re-check per iteration and apply the
    //   same nudge + tool cap once, logging a single transition event.
    let degradedMidTurnApplied = isDegraded;
    // Phase A5: nudge agents to call share_finding after collecting substantive evidence
    let substantiveEvidenceCount = 0;
    let shareFindinCalledThisRun = false;
    // Phase B8: stop heuristic — count share_finding calls to detect "enough evidence collected"
    let shareFindinCallCount = 0;
    // I13: In-loop sufficiency / cascade-failure guard.
    //   • cumulativeTimeoutSignalCount counts "timed out after Nms" markers
    //     observed in delegation tool results across the whole run. When
    //     this hits ≥2, we strip delegation tools and force the agent to
    //     write an honest final answer from whatever fragments exist
    //     instead of dispatching yet another doomed parallel_delegate.
    //   • cumulativeUsefulEvidenceBytes accumulates non-boilerplate bytes
    //     from successful tool results. Once it crosses the sufficiency
    //     threshold, we inject a one-shot nudge telling the agent it has
    //     enough material — answer now unless one specific fact is still
    //     missing. Both flags fire at most once per run.
    let cumulativeTimeoutSignalCount = 0;
    let cumulativeUsefulEvidenceBytes = 0;
    // The same count without the provisional extracts of findings still in flight. It only grows.
    const settledEvidenceBytes = (): number =>
      [...pendingShares].reduce((bytes, share) => bytes - share.provisionalChars, cumulativeUsefulEvidenceBytes);
    let recentEvidenceSnippets: string[] = [];
    let autoSharedFindingCount = 0;
    const autoSharedFindingKeys = new Set<string>();
    let routingTierProviderMemo: ChatProvider | undefined;
    const routingTierProvider = (): ChatProvider => (routingTierProviderMemo ??= (
      getChatProviderForTier("routing")
      ?? createChatProvider({ ...modelConfig, ...tierModelDefaults("routing") }, providerEndpoint)
    ));
    // Distillation budget for the auto-share path: a high SAFETY ceiling, not a
    // compute-saving cap — uncurated raw findings bloat the downstream build/synthesis
    // context far more than the small distill call costs (audit 65f46046), so we curate
    // every eligible web finding. Gated by orchestration.distillSharedFacts.
    const distillSharedFacts = {
      enabled: config.orchestration.distillSharedFacts,
      minChars: config.orchestration.distillSharedFactsMinChars,
      budget: { remaining: config.orchestration.distillSharedFactsMaxPerRun },
      maxConcurrent: config.orchestration.distillSharedFactsMaxConcurrent,
      // ONE routing-tier provider per RUN, not one per call. Both consumers are repeat
      // callers — per-finding distillation here, and the interval-gated progress judge in
      // the loop below — and every construction walks resolveProviderChain and returns a
      // fresh FailoverChatProvider whose circuit state starts closed, so a primary that is
      // down gets re-tried in full by each of them instead of once. (This is the same cost
      // that made the tier ladder's model-preset branch untenable; see providers/index.ts.)
      //
      // Run per-finding distillation on the lightweight routing tier when it's
      // configured (smaller/faster model = lower per-call cost on one GPU).
      // With no tier, the fallback is this agent's model config under the
      // ROUTING tier's controls (thinking off), not `provider` itself.
      // What was actually measured: one distillation call at 193 s (1affc4e,
      // 2026-09-05, see DISTILL_CALL_DEADLINE_MS). By that date tiers.routing was
      // already configured, so that call ran on the ROUTING tier — the same model,
      // but with an off-switch that was believed inert at the time and therefore
      // went out with thinking on. Thinking off the same pass takes about a second.
      // This fallback carries the routing controls so a deployment with NO routing
      // tier configured does not repeat the 193 s.
      //
      // A distillation tier comes first when one is set (agents.defaults.model.tiers.distillation):
      // these calls run beside this agent's own, and on its model they compete with them for the
      // GPU and evict its cached prompt (session e2b53b6f).
      //
      // With a distillation effort set (agents.defaults.model.tierReasoningEffort.distillation) the
      // extraction thinks, on the distillation tier's model or else on the routing tier's: the shared
      // routing provider keeps its thinking-off controls for the progress judge, so this one is its own.
      provider: getChatProviderForTier("distillation")
        ?? (distillationThinks(config.agents.defaults.model)
          ? getChatProviderForTier("routing", tierModelDefaults("distillation"))
            ?? createChatProvider({ ...modelConfig, ...tierModelDefaults("distillation") }, providerEndpoint)
          : routingTierProvider()),
    };
    let cascadeSynthesisForced = false;
    let sufficiencySynthesisNudged = false;
    let sufficiencyToolsStripped = false;
    // Oversight: load the turn's recorded plan acceptance criteria ONCE (from the
    // root orchestrator session — loadTurnPlan strips the sub: hops). The goal-met
    // branch in the loop checks the gathered evidence against them via the cheap
    // routing tier and authoritatively finalizes early once they are satisfied.
    const oversightEnabled = effectiveOrchestration().oversight !== false;
    const oversightCriteria: string[] = oversightEnabled
      ? await loadTurnPlan(subSessionId).then((p) => p?.acceptanceCriteria ?? []).catch(() => [])
      : [];
    let oversightChecksUsed = 0;
    // Evidence-gathering iterations the model has run AFTER the sufficiency
    // nudge told it to answer — past the threshold, the soft nudge escalates
    // to the hard tool strip (see strip condition below).
    let evidenceIterationsSinceNudge = 0;
    const NUDGE_IGNORED_STRIP_ITERATIONS = 3;
    let consecutiveBlockedToolIterations = 0;
    const BLOCKED_TOOL_ITERATION_THRESHOLD = 2;
    // A delegation that "executes" but only reports that the target agent/tool is
    // already exhausted for this turn made NO progress — re-delegating to it is a
    // loop. A coordinator did this for ~20 min (session 44ea5c21) before the
    // per-tool cap finally tripped. Treat such no-progress iterations as blocked
    // so the loop-stop fires after 2 in a row.
    const NO_PROGRESS_DELEGATION_FAILURE_RE = /per-agent delegation cap exhausted|already been delegated to its per-turn maximum|already delegated to its per-turn maximum|has been called \d+ times this run \(limit/i;
    const approvalBlockedTools = new Map<string, string>();
    // Backend-unreachable breaker for live-state tool families (browser_*/computer_*):
    // they are dedup-exempt, so a dead backend (ENOTFOUND browser-vnc, session 8815a45e)
    // was hammered for the whole iteration budget. Two consecutive same-signature
    // infra failures block the family for the rest of the run. See agent/infra-failure.ts.
    const infraFailureStreaks = new Map<string, InfraFailureStreak>();
    const infraBlockedFamilies = new Map<string, string>();
    // The machines a tool could not reach (`unreachable` in its result's metadata: a computer that is
    // switched off), each until a call gets through to it, whatever becomes of that call. By the name
    // the tool gives (`machine`), or else by the tool's own. A run that ends with one left, or with a
    // family whose service is down, did not fail by itself (recordOutcome), also when it went on to
    // another machine: what it was sent to do could not be done.
    const unreached = new Set<string>();
    let requiredResearchFallbackRoute: SubAgentRequiredResearchFallbackRoute | null = null;
    // THE WIRE TOOL LIST IS PART OF THE CACHE KEY, so it is never shrunk mid-run.
    //
    // Every mid-run "strip" used to filter `tools` (evidence cap, approval gate, degraded
    // search backend, delegation cascade) or empty it (final iteration, loop stop, the
    // rescue passes). The tool block renders AHEAD of the history in the chat template, so
    // each of those threw the whole prefix away. Probed on the serving station (18 tool
    // schemas + 7K-token system prompt, cache_prompt on):
    //   tools + tool_choice auto, warm   prompt 9,938  processed     4   0.40 s
    //   tools + tool_choice "none"       prompt 9,938  processed     4   0.41 s
    //   tools + tool_choice required     prompt 9,938  processed     4   0.50 s
    //   NO tools                         prompt 7,027  processed 7,027   7.28 s
    // In the audit log 6 of the 8 tools-stripped calls were cold (41 messages / 12,732
    // tokens / 14.6 s TTFT; 35 messages / 17,628 tokens / 24.7 s).
    //
    // So a tool that is withdrawn stays on the wire and is BLOCKED HERE at the call site
    // instead: name → reason. The reason is what the sub_agent_tool_blocked row carries,
    // so an evidence-cap block is still classified "evidence_cap_enforced" rather than
    // "not_in_agent_tools" (no false-positive warden alert). Checked before and
    // independently of effectiveToolNames, which is undefined for agents without an
    // allow-list.
    const blockedToolReasons = new Map<string, string>();
    // G32: task-class fingerprint for outcome-weighted routing (written into every appendOutcome call)
    const taskKeywords = extractTaskKeywords(sanitizedTask);

    // The account this run is for, on every outcome it writes and every lesson it records: under
    // multi-user auth a reader shows an entry's task and lesson to that account only
    // (memory/service.ts). The identity its tools act as (the run's own, else the request's, never
    // one field from each): an A2A caller's run has no request user of its own, only its options.
    const runAccount = recordAccount(toolCallIdentity(opts));
    /** G32: Thin wrapper that auto-injects taskKeywords + sharedFindingsCount.
     *  Also closes the graph-memory retrieval feedback loop on success/partial
     *  outcomes so retrieved memories that led to a real deliverable get
     *  credited (wasUseful=true + importance boost). */
    const recordOutcome = (
      recordedFields: Parameters<typeof appendOutcome>[1],
    ): void => {
      // The ledger and the memory feedback below get the same verdict as the run's stats: a run that
      // masked figures it could not back did not succeed, whichever of the call sites reports it.
      const fields = { ...recordedFields, outcome: capOutcomeForUnbackedFigures(recordedFields.outcome, executionRecord) };
      // An eval run (an eval turn's context, or an agents:evaluate parent "eval:<uuid>") keeps out of
      // the ledger and the retrieval credit the live swarm reads, as its turn does (LRN-403): the
      // ledger weights routing and timeouts, and a trap case fails on purpose.
      const evalTraffic = currentIsEvalTraffic() || opts.parentSessionId.startsWith("eval:");
      // The outcomes ledger describes the DEPLOYMENT's agents, and every reader resolves it
      // against the shared root (tools/agent-routing.ts, gateway/sub-agent-routes.ts). Writing
      // it against a per-user execution root would split one ledger into one per account, with
      // the readers seeing only whatever the shared root happened to collect.
      if (!evalTraffic) {
        appendOutcome(getConfig().workspacePath, {
          ...fields,
          taskKeywords,
          sharedFindingsCount: shareFindinCallCount,
          ...(runAccount ? { account: runAccount } : {}),
          ...(fields.outcome !== "success" && (unreached.size > 0 || infraFailureStreaks.size > 0) ? { unreachable: true as const } : {}),
        });
      }
      // ADR-003 ack boundary: the run's outcome is durably recorded here. A
      // success/partial outcome means the delivered peer messages were processed
      // by the run — acknowledge them (idempotent). A failure leaves the claim
      // pending so the messages redeliver to the next attempt.
      if ((fields.outcome === "success" || fields.outcome === "partial") && a2aMessageClaim) {
        const claim = a2aMessageClaim;
        a2aMessageClaim = null;
        claim.ack().catch(() => { /* unacked entries redeliver after the visibility timeout */ });
      }
      if (evalTraffic) return;
      if (fields.outcome === "success" || fields.outcome === "partial") {
        // Partial outcomes credit less than full success — still positive,
        // because some of the retrieved memories *did* contribute.
        const boost = fields.outcome === "success" ? 0.05 : 0.02;
        graphMarkSessionRetrievalsUseful(subSessionId, { boost }).catch(() => {});
      } else if (fields.outcome === "failure") {
        // Negative signal: the turn terminated in failure with retrieved
        // memories still pending. Mark them wasUseful=false and nudge
        // importance downward — a stronger signal than slow decay because
        // we know the memories were present and still didn't help.
        graphMarkSessionRetrievalsUnhelpful(subSessionId, { penalty: 0.03 }).catch(() => {});
      }
    };
    // A lesson the run records (record_lesson) is filed under the task its own outcome carries,
    // for the account it runs for. In the run's own context, which its tool calls inherit (none runs
    // before this): two runs of one agent started in the same millisecond share a session id.
    attachRequestOutcomeRun({
      agent: opts.agentName,
      task: opts.task.slice(0, 200),
      account: runAccount,
      progress: () => ({ iterations, totalTokens: usage.totalTokens }),
    });

    // A STAGED BUILD CANNOT SUCCEED WHILE ITS OWN MARKERS ARE STILL IN THE FILE.
    //
    // Every outcome above is derived from how the run ENDED — the loop exited cleanly, the
    // model said it was finished — and none of them consults the artifact. Run 5 reported
    // `outcome: success` on a page whose last line is
    // `throw new Error('UNFINISHED_STUB: boot')`: four subsystems unwritten, and the model
    // simply believed it was done. That is the worst shape a result can take, because a
    // confident wrong answer propagates — the orchestrator credits the agent, the swarm's
    // routing feedback boosts it, and the caller is told work happened that did not.
    //
    // The file is the evidence, so ask it. This downgrades to `partial`, never to failure:
    // real work did land, it is resumable, and the resume path keys off exactly these
    // markers. Only a staged build is judged this way — an agent that never signed up to
    // eliminate markers is not held to it.
    //
    // The same holds for a run that masked figures no tool returned (E2E 2026-10-07): its helper
    // script made inferCompletedRunOutcome say "success" over numbers the model made up. Capped to
    // partial here, where every buildStats call passes.
    const honestOutcome = (outcome: SubAgentOutcome): SubAgentOutcome => capOutcomeForUnbackedFigures(
      stagedBuildHonestOutcome(outcome, isStagedBuild, opts.workspacePath, {
        lastPassed: lastPageCheckPassed,
        mutatedSince: mutatedSincePageCheck,
        unverifiedPageBroken,
      }, resumeScope),
      executionRecord,
    );

    const buildStats = (
      terminalState: SubAgentExecutionStats["terminalState"] = "completed",
      rawOutcome: SubAgentOutcome = terminalState === "completed" ? "success" : "failure",
    ): SubAgentExecutionStats => ((outcome: SubAgentOutcome) => ({
      agentName: opts.agentName,
      sessionId: subSessionId,
      // Measured over the LIVE conversation, not the system prompt alone. It was blind
      // to every message the run appended, so a turn whose prompt had grown to fill the
      // context window reported the same number as its first iteration — useless for
      // the one question this stat now has to answer (how much of the window the INPUT
      // ate, and therefore how little was left for the derived output budget).
      // The task-derived context needs no term of its own: freezing the prefix moved it into
      // history[0], which this sum already walks. An explicit term here would double-count it.
      promptChars: systemPrompt.length + history.reduce(
        (sum, message) => sum
          + (message.content?.length ?? 0)
          + (message.tool_calls ?? []).reduce((n, call) => n + call.function.arguments.length, 0),
        0,
      ),
      userContentChars: userContent.length,
      toolCount,
      toolNames: [...toolNames],
      iterations,
      usage: { ...usage },
      maxIterations,
      model: modelConfig.primary,
      capabilities: agentCfg.capabilities ?? [],
      outcome,
      terminalState,
    }))(honestOutcome(rawOutcome));

    // Every return below passes through here, so it also hands back the failed tool calls, what
    // the loop brake did, and what code the run executed.
    const executionsToReport = (): DelegatedExecutionRecord | undefined =>
      (executionRecord.attempted > 0 || unbackedFiguresMasked(executionRecord) ? { ...executionRecord } : undefined);
    // A run that delegated hands back each run that masked figures (see delegatedRuns): those its
    // delegations named, and itself, with only the files it recorded itself, when figures of its own
    // account were masked beyond its specialists'. A run that delegated nothing is named by its own
    // delegation, with its files, as before.
    const maskedRunsToReport = (): MaskedDelegatedRun[] | undefined => {
      if (!delegatedToAnotherAgent) return undefined;
      const delegated = delegatedRuns.metadata();
      const runs = [...(delegated.maskedRuns ?? [])];
      const ownMasked = (executionRecord.unobservedFigures ?? 0) - (delegated.specialistExecutions?.unobservedFigures ?? 0);
      if (ownMasked > 0) {
        runs.push({
          agentName: opts.agentName,
          executions: { ...ownExecutionRecord, unobservedFigures: ownMasked },
          artifacts: artifacts
            .filter((artifact) => ownArtifacts.has(artifact))
            .map((artifact) => refreshWorkspaceArtifactSnapshot(artifact, opts.workspacePath)),
        });
      }
      return runs.length > 0 ? runs : undefined;
    };
    /**
     * An answer of the run, with the fact that it made no file here where one was asked for and it did not say that the file stands
     * elsewhere: no tool name shows it, so nobody after the run could tell. Asked or not: the last pass, the deadline and a run
     * without a step to spare leave no room for the question. Nor is a run asked whose write the person declined; that it says
     * "saved" all the same is no failure of the delegation, which would send the next specialist to the person with the same
     * request: the truth stands beside it. What the runtime itself says of a run that gave no answer
     * ("Sub-agent 'x' timed out …") stays as it is: with the note under it, it would read as something the run had found.
     * So does an answer that names a file an agent under this one has written: its calls are not on record here. The picture the run
     * took of its browser is no such file: beside it, "the report has been saved as report.md" went out as true.
     */
    const withFileFact = (answer: string): string => {
      const wasToMakeOne = askedForFile || (opts.deliverable === "file" && workedElsewhere && canMakeFiles())
        || ((fileWasDeclined() || wasDeclined(ARTIFACT_PRODUCING_TOOLS)) && (opts.deliverable === "file" || claimsWrittenFile(answer)));
      return wasToMakeOne && !fileStands && madeNoFile() && !commandMayHaveWritten && !answer.startsWith("Sub-agent ")
        && !namesFileWrittenSince(effectiveWorkspacePath, runStartedAt, screenshots.map(fileName), filesWrittenIn(subSessionId, effectiveWorkspacePath))(answer) ? withNoFileNote(answer) : answer;
    };
    const withArtifacts = (result: { output: string; stats: SubAgentExecutionStats }): SubAgentRunResult => {
      const executions = executionsToReport();
      const maskedRuns = maskedRunsToReport();
      const files = [...artifacts, ...screenshots];
      return {
        ...result,
        output: withFileFact(result.output),
        ...(files.length > 0
          ? { artifacts: files.map((artifact) => refreshWorkspaceArtifactSnapshot(artifact, opts.workspacePath)) }
          : {}),
        ...(toolFailures.length > 0 ? { toolFailures: failuresToHandBack(toolFailures) } : {}),
        ...(loopEnforced ? { loopEnforced: { ...loopEnforced } } : {}),
        ...(wardenStop ? { wardenStop: { ...wardenStop } } : {}),
        ...(executions ? { executions } : {}),
        ...(maskedRuns ? { maskedRuns } : {}),
        ...(computedAggregateKeys.size > 0 ? { computedAggregateKeys: [...computedAggregateKeys] } : {}),
        ...(viewedTabPages.size > 0 ? { viewedTabPages: [...viewedTabPages] } : {}),
        ...(savedFiles.size > 0 ? { savedFiles: [...savedFiles] } : {}),
        ...(workedElsewhere ? { workedElsewhere: true as const } : {}),
      };
    };

    // The outcome of a run that ended normally, read from STRUCTURE first — its own
    // `<final_answer status>`, the artifacts and evidence it left (figures the task did not
    // already contain), whether every one of its WORK calls failed — with the five failure phrases
    // only as the tie-breaker (2026-10-05; see inferCompletedRunOutcome). Only this run's own
    // failed calls count: a nested specialist's failures ride along in toolFailures, and the
    // person's declines are not failures.
    const completedRunOutcome = (text: string): SubAgentOutcome => inferCompletedRunOutcome(text, {
      toolCount,
      toolNames,
      failedToolNames: toolFailures
        .filter((failure) => failure.agent === opts.agentName && !failure.declinedByUser)
        .map((failure) => failure.tool),
      artifactCount: artifacts.length,
      task: opts.task,
    });

    const logSubAgentCompletionAudit = (
      stats: SubAgentExecutionStats,
      output: string,
      extra: Record<string, unknown> = {},
      severity: "info" | "warn" | "error" = "info",
    ): void => {
      const executions = executionsToReport();
      logAudit(
        "sub_agent_completed",
        {
          agentName: opts.agentName,
          iterations: stats.iterations,
          resultLength: output.length,
          promptChars: stats.promptChars,
          userContentChars: stats.userContentChars,
          toolCount: stats.toolCount,
          usage: stats.usage,
          model: stats.model,
          durationMs: Date.now() - runStartedAt,
          outcome: stats.outcome,
          terminalState: stats.terminalState,
          bytesByTool: Object.fromEntries(bytesByTool),
          // What the loop brake did, without its target: the arguments are already on the run's
          // sub_agent_tool_call rows, and this row is read far more widely.
          ...(loopEnforced ? {
            loopEnforced: { tool: loopEnforced.tool, via: loopEnforced.via, repeats: loopEnforced.repeats, endedRun: loopEnforced.endedRun },
          } : {}),
          // The warden's stop reached this run. With the warden_alert row's timestamp this measures
          // how long a stopped run took to end (in c297c5ea: never, until this was wired).
          ...(wardenStop ? { wardenStop: { alert: wardenStop.alert } } : {}),
          // What the run executed (only a run that executed code carries it), and on a run with a
          // productive execution, the figures the mask would have caught had none been productive.
          ...(executions ? { executions } : {}),
          ...(shadowUnobservedFigures !== undefined ? { shadowUnobservedFigures } : {}),
          ...extra,
        },
        { sessionId: subSessionId, severity },
      );

      // Close the checkpoint on the same choke point every terminal outcome flows
      // through. A completed run has nothing to resume; anything else keeps what it
      // produced so the work is recoverable rather than lost.
      if (checkpointTaskId) {
        try {
          if (stats.terminalState === "completed") {
            completeCheckpoint(checkpointTaskId);
          } else {
            pauseCheckpoint(checkpointTaskId, {
              progressNote: `Ended as ${stats.terminalState} after ${stats.iterations} iteration(s). Tools used: ${stats.toolNames.join(", ") || "none"}.`,
              conversationSummary: output,
              elapsedMs: Date.now() - runStartedAt,
              iterationsCompleted: stats.iterations,
            });
          }
        } catch (err) {
          log.warn({ err, taskId: checkpointTaskId }, "closing the checkpoint failed — the run result is unaffected");
        }
      }
    };

    /** Single-delegation passthrough — see PASSTHROUGH_DELEGATION_MIN_BYTES.
     * If this agent's only substantive tool work was one large delegation,
     * return that delegation's body as the agent's own result instead of
     * running another LLM synthesis pass on top of an answer that is already
     * the answer. Returns null when the condition does not apply. */
    const tryReturnSingleDelegationPassthrough = (
      reasonTag: string,
    ): SubAgentRunResult | null => {
      if (signal?.aborted) return null;
      let candidate = tryExtractSingleDelegationPassthrough({
        history,
        bytesByTool,
        toolNames: [...toolNames],
      });
      if (!candidate) {
        // Lever #2: relay the most-recent COMPLETE author deliverable even when
        // research delegations also ran, rather than condensing it with a rushed
        // terminal synthesis (audit 1fd36e04). Bounded to these give-up points
        // (timeout / soft-deadline / evidence-strip / max-iterations): it only
        // fires when a finished deliverable is already in hand, so it can never
        // discard live aggregation work.
        const latest = tryExtractLatestCompleteDeliverable(history);
        if (latest) {
          candidate = {
            output: latest.content,
            delegationToolName: "delegate_to_agent",
            bytes: latest.bytes,
            inferredOutcome: "success",
          };
        }
      }
      if (!candidate) return null;

      // A passthrough/relayed deliverable can itself be a degenerate repetition loop
      // from a child agent (audit 9fd16384). Collapse it here so the loop never
      // propagates to the parent's synthesis input or to the user.
      const result = looksLikeDegenerateRepetition(candidate.output)
        ? collapseRepeatedMarkdownSections(candidate.output)
        : candidate.output;
      const stats = buildStats("completed", candidate.inferredOutcome);

      recordOutcome({
        ts: new Date().toISOString(),
        agent: opts.agentName,
        task: opts.task.slice(0, 200),
        outcome: candidate.inferredOutcome,
        iterations,
        totalTokens: usage.totalTokens,
        durationMs: Date.now() - runStartedAt,
        timeoutMs: turnTimeoutMs,
      });
      logAudit(
        "sub_agent_synthesis_forced",
        {
          agentName: opts.agentName,
          reason: "single_delegation_passthrough",
          passthroughTrigger: reasonTag,
          delegationToolName: candidate.delegationToolName,
          delegationBytes: candidate.bytes,
          inferredOutcome: candidate.inferredOutcome,
          iterations,
        },
        { sessionId: subSessionId, severity: "info" },
      );
      logSubAgentCompletionAudit(
        stats,
        result,
        {
          singleDelegationPassthrough: true,
          passthroughTrigger: reasonTag,
          delegationToolName: candidate.delegationToolName,
          delegationBytes: candidate.bytes,
        },
        candidate.inferredOutcome === "failure" ? "warn" : "info",
      );
      log.info(
        {
          agentName: opts.agentName,
          delegationToolName: candidate.delegationToolName,
          delegationBytes: candidate.bytes,
          reasonTag,
          inferredOutcome: candidate.inferredOutcome,
        },
        "Single-delegation passthrough — returning delegated body verbatim",
      );
      sayCompleted(`Returned single-delegation result directly from ${opts.agentName}.`);
      return withArtifacts({ output: result, stats });
    };

    /** Closure shorthand for buildInterruptedSubAgentOutput callers in the
     * run function — pre-fills `primaryDelegationBody` from history so the
     * full delegated specialist's body is surfaced verbatim instead of being
     * lost behind 900-char snippets. Returns null when no substantial body
     * was collected, which lets callers preserve their existing snippet flow. */
    const currentPrimaryDelegationBody = (): { content: string; bytes: number } | null =>
      extractMostRecentSubstantialDelegationBody(history);

    /** On-disk salvage lines for the interrupted paths. Gated by the mechanical
     *  staged-build flag (default ON) so it can be switched off wholesale; empty
     *  when the run mutated nothing, which keeps every existing output identical. */
    const currentMutatedFileLines = (): string[] =>
      (effectiveOrchestration().stagedArtifactBuilds !== false && mutatedWorkspacePaths.size > 0
        ? describeMutatedWorkspaceFiles(mutatedWorkspacePaths, opts.workspacePath)
        : []);

    /** Under tool_choice "none" the server applies no tool grammar, so a tool_call that still
     *  comes back is one the model wrote as text and the parser recognised. Nothing executes
     *  it: the calls are dropped, the row records which, and the content stands as the answer
     *  (an empty one falls into the empty-response rescue like any other). */
    const discardToolCallsUnderToolChoiceNone = (response: LLMResponse): LLMResponse => {
      if (response.tool_calls.length === 0) return response;
      logAudit(
        "guardrail_flagged",
        {
          type: "tool_call_under_tool_choice_none",
          agentName: opts.agentName,
          toolNames: response.tool_calls.map((tc) => tc.name),
        },
        { sessionId: subSessionId, severity: "warn" },
      );
      return { ...response, tool_calls: [] };
    };

    /** One forced-answer completion: the run's CURRENT wire tool list (never []) under
     *  tool_choice "none", with the instruction as the TRAILING system message. Appending it
     *  to the system prompt was the anti-pattern wave D measured on a 24,731-token context:
     *  0.33 s unchanged vs 41.29 s appended vs 0.87 s as a trailing message — and the empty
     *  list re-prefilled the same prompt (the probe numbers at blockedToolReasons). */
    const forcedAnswerMessages = (instruction: string): LLMMessage[] => {
      // The instruction is a system message the run receives, like a per-iteration nudge: a figure
      // it states (the rescue's count of tool calls) is not one the answer made up.
      if (tracksFigures) addReceivedFigureKeys(observedFigureKeys, instruction);
      return composeSubAgentMessages(systemPrompt, history, [instruction]);
    };
    const completeWithoutTools = async (
      via: ChatProvider,
      messages: LLMMessage[],
      sig: AbortSignal | undefined,
      // WHICH list goes on the wire is a property of the PROMPT, so the caller states it.
      // Default = the run's list, which is right for every history-bearing forced-answer
      // pass: those replay this run's own head, so the tool block in front of it is part
      // of the prefix the server already holds (9,938-token prompt: 4 tokens processed /
      // 0.41 s with the list under tool_choice "none" vs 7,027 processed / 7.28 s with it
      // removed). The facts-first passes below pass `[]` instead: their 2-message prompt
      // has a system head that is NOT this run's systemPrompt, so nothing can match the
      // cache and the 18 schemas are ~2,911 tokens of pure cold prefill per call.
      // Deliberately NOT inferred — not from comparing messages[0] to systemPrompt (a
      // string-equality heuristic that breaks the moment the head is composed differently)
      // and not from provider identity (the no-tier synthesis fallback is a fresh object on
      // the same model+endpoint and DOES share the server-side cache).
      wireTools: LLMToolDef[] = tools,
    ): Promise<LLMResponse> => {
      const callOptions: CompletionCallOptions = { toolChoice: "none" };
      const response = via.completeViaStream
        ? await via.completeViaStream(messages, wireTools, sig, callOptions)
        : await via.complete(messages, wireTools, sig, callOptions);
      return discardToolCallsUnderToolChoiceNone(response);
    };

    const rescueSanitizedEmptyResult = async (rawResult: string): Promise<string> => {
      const visibleResult = stripHallucinatedToolTags(rawResult);
      if (visibleResult || toolCount === 0 || signal?.aborted) {
        return visibleResult || rawResult;
      }

      try {
        log.warn(
          { agentName: opts.agentName, iterations, toolCalls: toolCount },
          "Sub-agent final output became empty after stripping hallucinated tool markup — forcing synthesis rescue",
        );
        // synthProvider, not `provider`: this is a prose-from-history forced-answer pass,
        // the same shape as the three synthesis passes, and the worker's own thinking pin
        // buys nothing here (824 s across five such calls, ~20 % of it answer). With a
        // synthesis TIER configured this moves the rescue onto the tier model too — the
        // trade runSynthesisCompletion's construction already accepts.
        const rescueResponse = await runSynthesisCompletion(
          forcedAnswerMessages(
            "Your previous final answer contained only invalid tool-call markup and became empty after sanitization. " +
            "Tool calls are disabled for this reply. Produce your COMPLETE final answer now from the evidence already gathered in the conversation. " +
            "Include the key facts, URLs, and extracts you retrieved.",
          ),
          signal,
        );
        usage.promptTokens += rescueResponse.usage.promptTokens;
        usage.completionTokens += rescueResponse.usage.completionTokens;
        usage.totalTokens += rescueResponse.usage.totalTokens;

        const rescued = stripHallucinatedToolTags(normalizeSubAgentOutput(rescueResponse.content));
        if (rescued) {
          log.info(
            { agentName: opts.agentName, rescuedLength: rescued.length },
            "Sanitized-empty output rescue succeeded",
          );
          return rescued;
        }
      } catch (rescueErr) {
        log.warn({ rescueErr, agentName: opts.agentName }, "Sanitized-empty output rescue failed");
      }

      return "Sub-agent produced no final response.";
    };

    const recoverNoResponseAfterSubstantiveWork = (rawResult: string): { result: string; forcedOutcome: SubAgentOutcome | null } => {
      // Structural signal only: the exact "no final response" sentinel. The
      // English planning-phrase sniff was removed — recovery now hinges on the
      // structural interrupted-outcome classifier (successfulToolCount/artifacts/
      // swarmState), not topic/phrase keyword matching of the narrative.
      const noFinalResponse = rawResult === "Sub-agent produced no final response.";
      if (!noFinalResponse) {
        return { result: rawResult, forcedOutcome: null };
      }

      if (cutOffOutcome() !== "partial") {
        return { result: rawResult, forcedOutcome: null };
      }

      const recovered = buildScaffold({
        agentName: opts.agentName,
        reason: "produced no final response after substantive work.",
        swarmState: opts.swarmState,
        toolNames,
        toolCount,
        iterations,
        artifacts,
        evidenceSnippets: resolveInterruptedEvidenceSnippets({ recentEvidenceSnippets, history, pageTextTool: isWebReachingToolName }),
        primaryDelegationBody: extractMostRecentSubstantialDelegationBody(history),
        mutatedFileLines: currentMutatedFileLines(),
      });
      log.warn(
        { agentName: opts.agentName, toolCount, successfulToolCount, iterations },
        "Sub-agent completed substantive work but produced no usable final narrative — returning partial progress summary",
      );
      return { result: recovered, forcedOutcome: "partial" };
    };

    const recoverHallucinatedTruncationAfterSubstantiveWork = (rawResult: string): { result: string; forcedOutcome: SubAgentOutcome | null } => {
      if (!looksLikeHallucinatedTruncationClaim(rawResult)) {
        return { result: rawResult, forcedOutcome: null };
      }

      // resolveInterruptedEvidenceSnippets already leaves out a model's claim of a cut, and keeps a
      // page's text that only reads like one.
      const usableBufferedSnippets = resolveInterruptedEvidenceSnippets({
        recentEvidenceSnippets,
        history,
        maxSnippets: 6,
        pageTextTool: isWebReachingToolName,
      });
      const usableHistorySnippets = usableBufferedSnippets.length > 0
        ? usableBufferedSnippets
        : resolveInterruptedEvidenceSnippets({ history, maxSnippets: 6, pageTextTool: isWebReachingToolName });

      if (usableHistorySnippets.length === 0) {
        return { result: rawResult, forcedOutcome: null };
      }

      const recovered = buildScaffold({
        agentName: opts.agentName,
        reason: "produced an incomplete synthesis after substantive work.",
        swarmState: toolContext.swarmState,
        toolNames,
        toolCount,
        iterations,
        artifacts,
        evidenceSnippets: usableHistorySnippets,
        primaryDelegationBody: extractMostRecentSubstantialDelegationBody(history),
        mutatedFileLines: currentMutatedFileLines(),
      });
      log.warn(
        { agentName: opts.agentName, resultLength: rawResult.length, recoveredSnippets: usableHistorySnippets.length },
        "Sub-agent claimed collected evidence was truncated — returning recovered tool evidence instead",
      );
      return { result: recovered, forcedOutcome: "partial" };
    };

    // Facts-first synthesis input. The forced-synthesis passes below previously
    // fed the model the FULL raw history (~20K tokens of web_search/web_fetch
    // dumps), which the slow 35B routinely fails to synthesize — it returns "no
    // final response" even with unbounded time (audit 1dc806bf: researchers
    // gathered 13-16 findings, produced nothing, the turn shipped a raw evidence
    // list). The evidence is already in the curated shared facts (extracted,
    // distilled, note-stripped) — a few KB the model CAN digest. Build the
    // synthesis prompt from those when substantial; fall back to history otherwise.
    const SYNTH_FACTS_MIN_CHARS = 400;
    const readCuratedFindingsForSynthesis = async (budgetChars = 12_000): Promise<string> => {
      // Distillations still in flight are exactly the findings this prompt is built from.
      await joinPendingShares();
      try {
        const facts = await readAllFacts(deriveRootSessionId(subSessionId));
        const entries = Object.entries(facts)
          .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
          .sort(([a], [b]) => a.localeCompare(b));
        if (entries.length === 0) return "";
        const lines: string[] = [];
        let used = 0;
        for (const [, value] of entries) {
          const line = `- ${String(value).replace(/\s+/g, " ").trim()}`;
          if (used + line.length > budgetChars && lines.length > 0) break;
          lines.push(line);
          used += line.length;
        }
        return lines.join("\n");
      } catch {
        return "";
      }
    };
    // The user's words ride along: this prompt replaces the run's history, and without them a
    // synthesis of an English paraphrase had nothing to tell it the user wrote in German.
    const buildFactsFirstSynthMessages = (curated: string): LLMMessage[] => {
      // The findings are something the run receives, like the forced-answer instruction: up to
      // 12,000 characters of them, where the snapshot it started with held 12 or 2,400. A
      // teammate's figure that reached it only here was masked as made up (review of E2E
      // 2026-10-07). What the run shared itself is in them too, and stays its own claim.
      if (tracksFigures) addReceivedFigureKeys(observedFigureKeys, curated, ownClaimFigureKeys);
      ledger?.receive(curated, true);
      return buildFactsFirstSynthesisMessages(`${opts.task}${userWordsBlock}`, curated, opts.context);
    };
    /** Run a forced-synthesis completion, preferring the streaming accumulator so
     *  it gets token-progress + the per-chunk inactivity abort (a hung synthesis
     *  is exactly the failure we're guarding against). What it says can be the reply to a question
     *  that is still open (answerAfterQuestion). */
    const runSynthesisCompletion = async (msgs: LLMMessage[], sig?: AbortSignal, wireTools: LLMToolDef[] = tools): Promise<LLMResponse> => {
      const response = await completeWithoutTools(synthProvider, msgs, sig, wireTools);
      return { ...response, content: answerAfterQuestion(response) };
    };
    /** The wire list for a synthesis pass: the run's list when the prompt replays this run's
     *  head (warm prefix), `[]` when it is the facts-first 2-message prompt (nothing to warm —
     *  see completeWithoutTools). */
    const synthesisWireTools = (factsFirst: boolean): LLMToolDef[] => (factsFirst ? [] : tools);

    // "Done is done" (audit 2445da2e): when a BUILD-shaped run has already
    // persisted its deliverable(s), a final-synthesis LLM call adds no
    // information — on a stalled provider it burned the remaining budget and
    // re-branded a finished build as timeout/partial (content_writer wrote the
    // paper + shared the finding at 171s, then died at 270s waiting for the
    // final message). Return a deterministic completion instead. Scoped to
    // artifact-creation tasks: research runs still need the LLM synthesis
    // because their deliverable IS the prose.
    const tryDeterministicArtifactCompletion = (trigger: string): SubAgentRunResult | null => {
      if (artifacts.length === 0) return null;
      if (!looksLikeArtifactCreationRequest(opts.task)) return null;
      const lines = artifacts.map((artifact) => {
        const path = typeof artifact["outputPath"] === "string" && artifact["outputPath"]
          ? String(artifact["outputPath"])
          : (typeof artifact["filename"] === "string" ? String(artifact["filename"]) : "artifact");
        const rawBytes = typeof artifact["bytes"] === "number"
          ? artifact["bytes"]
          : (typeof artifact["size"] === "number" ? artifact["size"] : undefined);
        return `- ${path}${typeof rawBytes === "number" ? ` (${Math.max(1, Math.round(rawBytes / 1024))} KB)` : ""}`;
      });
      // "Done" requires the files to actually be done. A timeout that cut the
      // build mid-chunk leaves a structurally truncated file — report that as
      // PARTIAL with the broken paths named, never as a completed deliverable
      // (audit e5b5850b: half-written quiz app shipped as "Deliverable
      // completed" and the user opened an app with no questions and no JS).
      const truncated = artifacts
        .map((artifact) => ({
          path: typeof artifact["outputPath"] === "string" && artifact["outputPath"]
            ? String(artifact["outputPath"])
            : (typeof artifact["filename"] === "string" ? String(artifact["filename"]) : "artifact"),
          // Workspace root supplied: write_file records the MODEL's relative path, which
          // only resolves against this run's workspace — without it the probe missed every
          // file and a half-written build was branded complete.
          reason: artifactFileLooksTruncated(artifact, opts.workspacePath),
        }))
        .filter((entry): entry is { path: string; reason: string } => Boolean(entry.reason));
      if (truncated.length > 0) {
        const output = [
          "Build INTERRUPTED before completion — file(s) were written but at least one is structurally incomplete:",
          ...lines,
          ...truncated.map((entry) => `INCOMPLETE: ${entry.path} — ${entry.reason}.`),
          "Do NOT present these as finished deliverables. The build must be completed (e.g. append the missing content to the incomplete file) or re-run.",
        ].join("\n");
        const stats = buildStats(trigger === "timeout_synthesis" ? "timeout" : "completed", "partial");
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: "partial",
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
        });
        logSubAgentCompletionAudit(stats, output, {
          deterministicArtifactCompletion: true,
          artifactTruncated: truncated.map((entry) => entry.path),
          trigger,
          artifactCount: artifacts.length,
          timeoutMs: turnTimeoutMs,
        }, "warn");
        sayCompleted(`Interrupted ${opts.agentName} — ${truncated.length} written file(s) look structurally incomplete.`);
        return withArtifacts({ output, stats });
      }
      const output =
        "Deliverable completed. The following file(s) were written this run and are attached as artifacts:\n"
        + lines.join("\n");
      const stats = buildStats("completed", "success");
      recordOutcome({
        ts: new Date().toISOString(),
        agent: opts.agentName,
        task: opts.task.slice(0, 200),
        outcome: "success",
        iterations,
        totalTokens: usage.totalTokens,
        durationMs: Date.now() - runStartedAt,
        timeoutMs: turnTimeoutMs,
      });
      logSubAgentCompletionAudit(stats, output, {
        deterministicArtifactCompletion: true,
        trigger,
        artifactCount: artifacts.length,
        timeoutMs: turnTimeoutMs,
      }, "info");
      sayCompleted(`Completed ${opts.agentName} — deliverables already written; skipped final synthesis.`);
      return withArtifacts({ output, stats });
    };

    const attemptTimeoutSynthesis = async (): Promise<SubAgentRunResult | null> => {
      if (!turnTimeoutMs || toolCount === 0 || !history.some((message) => message.role === "tool") || opts.signal?.aborted) {
        return null;
      }

      // Built deliverables make the synthesis pass redundant — return them.
      const deterministicAtTimeout = tryDeterministicArtifactCompletion("timeout_synthesis");
      if (deterministicAtTimeout) return deterministicAtTimeout;

      // Single-delegation passthrough first. If the only substantive work was
      // one substantial delegation, the synthesis pass is wasted effort — the
      // delegated specialist's body IS the answer. Returning it directly
      // avoids burning the grace window on a synthesis that often produces a
      // truncated head of the same content anyway.
      const passthrough = tryReturnSingleDelegationPassthrough("timeout_synthesis");
      if (passthrough) return passthrough;

      // The grace window has to fit at least one full LLM inference on the
      // slowest provider the runtime is actually used with. The previous
      // 5s cap was tuned for cloud APIs; on a local 35B model where each
      // completion takes 25–60s, the synthesis was aborted before it
      // could produce a single token and the run died with only the
      // interrupted-output scaffold. Scale to 15% of the turn budget,
      // capped at 25s so an 8-minute coordinator does not get an
      // unboundedly large deadline-grace either.
      const graceTimeoutMs = Math.max(5_000, Math.min(25_000, Math.round(turnTimeoutMs * 0.15)));

      // JOIN BEFORE THE CLOCK STARTS. readCuratedFindingsForSynthesis opens with
      // joinPendingShares(), and a distill still in flight is bounded only by its own
      // DISTILL_CALL_DEADLINE_MS (60 s) — measured 1.4-7.4 s per finding. Arming the grace
      // timer first charged that wait to the synthesis window: with turnTimeoutMs 60 s the
      // window is 9 s, so a 7.4 s distill that started just before the deadline left ~1.6 s
      // for the inference this window exists to fit. The join is the same wait either way;
      // it just no longer eats the budget. (The join stays inside
      // readCuratedFindingsForSynthesis for its other callers.)
      await joinPendingShares();

      const graceAbort = new AbortController();
      const graceTimer = setTimeout(() => graceAbort.abort(), graceTimeoutMs);
      const graceSignal = opts.signal
        ? AbortSignal.any([opts.signal, graceAbort.signal])
        : graceAbort.signal;

      try {
        const curatedFindings = await readCuratedFindingsForSynthesis();
        const factsFirst = curatedFindings.length >= SYNTH_FACTS_MIN_CHARS;
        const synthMessages: LLMMessage[] = factsFirst
          ? buildFactsFirstSynthMessages(curatedFindings)
          : forcedAnswerMessages(
            "Your execution time budget has expired. Tool calls are disabled. " +
            "Produce your COMPLETE final answer immediately from the tool results already in the conversation. " +
            "Include the key facts, URLs, and evidence you already retrieved. " +
            "Do NOT mention the timeout unless the prior evidence itself requires it.",
          );
        const synthResponse = await runSynthesisCompletion(synthMessages, graceSignal, synthesisWireTools(factsFirst));
        usage.promptTokens += synthResponse.usage.promptTokens;
        usage.completionTokens += synthResponse.usage.completionTokens;
        usage.totalTokens += synthResponse.usage.totalTokens;

        let result = normalizeSubAgentOutput(synthResponse.content);
        if (result === "Sub-agent produced no final response.") {
          return null;
        }
        if (looksLikeProviderErrorEcho(result)) {
          log.warn(
            { agentName: opts.agentName, preview: result.slice(0, 200) },
            "Grace-deadline synthesis returned a regurgitated provider error — falling through to interrupted-output recovery",
          );
          return null;
        }
        result = await rescueSanitizedEmptyResult(result);
        const recovered = recoverNoResponseAfterSubstantiveWork(result);
        result = recovered.result;
        result = maybePreferWorkflowOutput(result, workflowPassthroughOutput, toolNames);
        const truncationRecovered = recoverHallucinatedTruncationAfterSubstantiveWork(result);
        result = truncationRecovered.result;
        if (result === "Sub-agent produced no final response.") {
          return null;
        }
        // The model's answer only: a recovered scaffold is the runtime's own account of the run,
        // whose evidence lines buildScaffold masked as it built them.
        if (!recovered.forcedOutcome && !truncationRecovered.forcedOutcome) {
          result = quarantineUnobservedFigures(result, "grace_synthesis");
        }

        const outputScan = scanOutput(result);
        if (!outputScan.safe && outputScan.redacted) {
          logAudit(
            "output_redacted",
            { agentName: opts.agentName, types: outputScan.detectedTypes },
            { sessionId: subSessionId, severity: "warn" }
          );
          result = outputScan.redacted;
        }

        const semanticOutcome: SubAgentOutcome = recovered.forcedOutcome
          ?? truncationRecovered.forcedOutcome
          ?? completedRunOutcome(result);
        const stats = buildStats("completed", semanticOutcome);
        const suspicious = rejectSuspiciousNoToolOutput(
          opts,
          stats,
          result,
          turnTimeoutMs,
          runStartedAt,
          { availableTools: agentCfg.tools, artifactCount: artifacts.length },
        );
        if (suspicious) {
          return suspicious;
        }

        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: semanticOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
        });
        logSubAgentCompletionAudit(
          stats,
          result,
          { synthesizedAfterTimeout: true, timeoutMs: turnTimeoutMs, timeoutGraceMs: graceTimeoutMs },
          semanticOutcome === "success" ? "info" : "warn",
        );
        sayCompleted(`Completed delegated work in ${opts.agentName} after timeout-aware synthesis.`);
        return withArtifacts({ output: result, stats });
      } catch (synthErr) {
        log.warn({ synthErr, agentName: opts.agentName }, "Timeout synthesis failed");
        return null;
      } finally {
        clearTimeout(graceTimer);
      }
    };

    // I11: Pre-emptive (soft-deadline) synthesis. Same shape as
    // `attemptTimeoutSynthesis` but runs BEFORE the hard deadline with a
    // real budget so the model has a full inference window to convert its
    // accumulated tool results into a useful answer. Without this, leaf
    // agents on slow local models routinely die with web_search hits and
    // page snapshots in conversation history but no final synthesis,
    // and the coordinator above sees only "Sub-agent timed out" with
    // none of the actually-collected data.
    /** What is left of the run's time is needed for that: its next pass ends it, and no tool call goes out any more. */
    const answerIsDue = (): boolean => {
      if (!turnTimeoutMs || turnTimeoutMs < 60_000 || toolCount === 0 || longRunningGenerationManager.isUnbounded(subSessionId)) return false;
      // Reserve the window before the deadline that is REAL, which is the one the liveness
      // probe has been moving. Measuring against the original budget wraps up a run the
      // supervisor has explicitly judged to be working.
      const wallAt = effectiveDeadlineAt ?? (runStartedAt + turnTimeoutMs);
      return Date.now() >= wallAt - resolveSynthesisReserveMs({ turnTimeoutMs, slowestModelCallMs });
    };
    const attemptPreDeadlineSynthesis = async (budgetMs: number): Promise<SubAgentRunResult | null> => {
      if (toolCount === 0 || !history.some((message) => message.role === "tool") || opts.signal?.aborted) {
        return null;
      }

      // Built deliverables make the reserved synthesis window redundant —
      // return them immediately instead of spending the window on an LLM call.
      const deterministicAtSoftDeadline = tryDeterministicArtifactCompletion("soft_deadline");
      if (deterministicAtSoftDeadline) return deterministicAtSoftDeadline;

      // Single-delegation passthrough — the soft-deadline synthesis would just
      // re-wrap one already-final delegation result. Skip the LLM call when
      // we can return the body directly.
      const passthrough = tryReturnSingleDelegationPassthrough("soft_deadline_synthesis");
      if (passthrough) return passthrough;

      // Join before arming the timer, for the same reason as attemptTimeoutSynthesis: a
      // distill still in flight is bounded only by DISTILL_CALL_DEADLINE_MS and would
      // otherwise be charged to `budgetMs`, the window reserved for the inference itself.
      await joinPendingShares();

      const synthAbort = new AbortController();
      const synthTimer = setTimeout(() => synthAbort.abort(), budgetMs);
      const synthSignal = opts.signal
        ? AbortSignal.any([opts.signal, synthAbort.signal])
        : synthAbort.signal;

      try {
        const curatedFindings = await readCuratedFindingsForSynthesis();
        const factsFirst = curatedFindings.length >= SYNTH_FACTS_MIN_CHARS;
        const synthMessages: LLMMessage[] = factsFirst
          ? buildFactsFirstSynthMessages(curatedFindings)
          // The instruction rides as a TRAILING system message, not appended to the head.
          // This was the last site still composing `systemPrompt + "..."`: on a 24,731-token
          // context that head mutation measured 41.29 s against 0.87 s for the same text as a
          // trailing message (0.33 s unchanged) — and since the call routes through
          // completeWithoutTools the run's tool block sits in front of the mutated head, so
          // the whole prefix was thrown away on the one path that only fires when the run has
          // already run out of time. The wording stays richer than the other forced-answer
          // passes on purpose: the sufficiency strip reaches this branch mid-run, where
          // multi-source coverage and the verbatim clause are what the answer needs.
          : forcedAnswerMessages(
            "[SOFT DEADLINE REACHED — SYNTHESIZE NOW]\n" +
            "You have used most of your execution budget. Stop calling tools. " +
            "Produce your COMPLETE final answer immediately from the tool results already in the conversation history above. " +
            "Include EVERY headline, fact, URL, name, number, source attribution, and snippet you already retrieved — across ALL sources, not just the first one. " +
            "If the evidence covers multiple sources (e.g. several news outlets), your answer MUST visibly cover all of them. " +
            "If your synthesis would exceed roughly 3000 characters, also include the full content verbatim — do not abbreviate, do not collapse list items, do not write '(truncated)'. " +
            "If you genuinely have no usable evidence, say so plainly and list what you tried. " +
            "Do NOT mention the soft deadline. Do NOT call any tools. Write the answer the user actually asked for.",
          );
        const synthResponse = await runSynthesisCompletion(synthMessages, synthSignal, synthesisWireTools(factsFirst));
        usage.promptTokens += synthResponse.usage.promptTokens;
        usage.completionTokens += synthResponse.usage.completionTokens;
        usage.totalTokens += synthResponse.usage.totalTokens;

        // No tool_calls check here: completeWithoutTools sends tool_choice "none" and
        // discards anything the model wrote as text that the parser recognised
        // (discardToolCallsUnderToolChoiceNone), so tool_calls is always empty by the
        // time it returns — the same reasoning as the max-iterations pass below.

        let result = normalizeSubAgentOutput(synthResponse.content);
        if (result === "Sub-agent produced no final response.") {
          return null;
        }
        if (looksLikeProviderErrorEcho(result)) {
          log.warn(
            { agentName: opts.agentName, preview: result.slice(0, 200) },
            "Soft-deadline synthesis returned a regurgitated provider error — falling through to interrupted-output recovery",
          );
          return null;
        }
        result = await rescueSanitizedEmptyResult(result);
        const recovered = recoverNoResponseAfterSubstantiveWork(result);
        result = recovered.result;
        result = maybePreferWorkflowOutput(result, workflowPassthroughOutput, toolNames);
        if (result === "Sub-agent produced no final response.") {
          return null;
        }
        if (!recovered.forcedOutcome) result = quarantineUnobservedFigures(result, "soft_deadline_synthesis");

        const outputScan = scanOutput(result);
        if (!outputScan.safe && outputScan.redacted) {
          logAudit(
            "output_redacted",
            { agentName: opts.agentName, types: outputScan.detectedTypes },
            { sessionId: subSessionId, severity: "warn" }
          );
          result = outputScan.redacted;
        }

        const semanticOutcome: SubAgentOutcome = recovered.forcedOutcome
          ?? completedRunOutcome(result);
        const stats = buildStats("completed", semanticOutcome);
        const suspicious = rejectSuspiciousNoToolOutput(
          opts,
          stats,
          result,
          turnTimeoutMs,
          runStartedAt,
          { availableTools: agentCfg.tools, artifactCount: artifacts.length },
        );
        if (suspicious) {
          return suspicious;
        }

        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: semanticOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
        });
        logSubAgentCompletionAudit(
          stats,
          result,
          { synthesizedAtSoftDeadline: true, softDeadlineBudgetMs: budgetMs, timeoutMs: turnTimeoutMs },
          semanticOutcome === "success" ? "info" : "warn",
        );
        sayCompleted(`Completed delegated work in ${opts.agentName} via pre-deadline synthesis.`);
        return withArtifacts({ output: result, stats });
      } catch (synthErr) {
        log.warn({ synthErr, agentName: opts.agentName }, "Pre-deadline synthesis failed");
        return null;
      } finally {
        clearTimeout(synthTimer);
      }
    };

    const emitSubAgentToolAudit = (params: Parameters<typeof buildSubAgentToolAuditPayload>[0]): void => {
      const payload = buildSubAgentToolAuditPayload(params);
      const isWarn = params.phase === "done" && (payload["success"] === false || typeof payload["skippedReason"] === "string");
      logAudit("sub_agent_tool_call", payload, { sessionId: subSessionId, severity: isWarn ? "warn" : "info" });
    };

    const recordArtifacts = (metadata: unknown, defaults: Record<string, unknown> = {}): void => {
      if (!metadata) {
        return;
      }

      if (Array.isArray(metadata)) {
        for (const entry of metadata) {
          recordArtifacts(entry, defaults);
        }
        return;
      }

      if (typeof metadata !== "object") {
        return;
      }

      const value = metadata as Record<string, unknown>;
      const outputPath = typeof value["outputPath"] === "string" ? value["outputPath"] : "";
      const dataUrl = typeof value["dataUrl"] === "string" ? value["dataUrl"] : "";
      const externalUrl = typeof value["externalUrl"] === "string" ? value["externalUrl"] : "";
      if (outputPath || dataUrl || externalUrl) {
        const artifact = { ...defaults, ...value };
        const key = [
          typeof artifact["outputPath"] === "string" ? artifact["outputPath"] : "",
          typeof artifact["dataUrl"] === "string" ? artifact["dataUrl"] : "",
          typeof artifact["externalUrl"] === "string" ? artifact["externalUrl"] : "",
          typeof artifact["filename"] === "string" ? artifact["filename"] : "",
          typeof artifact["sourceTool"] === "string" ? artifact["sourceTool"] : "",
        ].join("::");
        if (!artifactKeys.has(key)) {
          artifactKeys.add(key);
          (isScreenshot(artifact) ? screenshots : artifacts).push(artifact);
        }
      }

      const nestedArtifacts = value["artifacts"];
      if (Array.isArray(nestedArtifacts)) {
        for (const nestedArtifact of nestedArtifacts) {
          recordArtifacts(nestedArtifact, defaults);
        }
      }
    };

    /** Point-in-time shape reading. Pure counter reads — no allocation of note, no LLM. */
    const sampleProgress = (): ProgressSample => {
      let distinctWriteHashes = 0;
      for (const hashes of writeHistory.values()) distinctWriteHashes += new Set(hashes).size;
      return {
        // New results, not successful calls (see ProgressSample). With the loop brake off, the
        // successful-call count and no busy arm: the supervisor exactly as it was before it.
        productiveToolCalls: loopBrakeEnabled ? novelToolOutcomes : successfulToolCount,
        attemptedToolCalls: toolCount,
        mutatedPaths: mutatedWorkspacePaths.size,
        distinctWriteHashes,
        outputChars: outputCharsTotal,
        // Reasoning SINCE THE LAST CORRECTION, not since the run began.
        //
        // The burn rule below fires on an absolute budget, and this counter is cumulative,
        // so a run that has already burned 45,000 characters sits permanently at or above
        // the budget. Every subsequent sample would re-reach the same verdict on the same
        // evidence and wind the run down — including the corrected run, whose whole point
        // is that it has been told to stop and has not yet had a turn to obey.
        //
        // Rebasing keeps the rule intact rather than weakening it: the supervisor still
        // winds down on a FRESH budget's worth of reasoning with nothing to show, which is
        // the pathology it exists for. It just stops re-punishing the run for the burn the
        // correction already answered.
        reasoningChars: Math.max(0, reasoningCharsTotal - reasoningCharsBaseline),
        liveReasoningChars,
        liveLoopSuspected,
      };
    };

    /**
     * Wind this run down the way an operator `stop` does: latch the two flags the loop
     * already reacts to, so the next iteration goes to attemptTimeoutSynthesis and the
     * evidence collected so far is synthesised and handed back. Never a hard kill.
     *
     * Deliberately does NOT call longRunningGenerationManager.requestStop(). That sets a
     * latch keyed on the ROOT (turn) session, which is right for an operator decision —
     * the operator means the whole turn — and wrong for the supervisor now that it runs
     * for every sub-agent: one pathological leaf would wind down its healthy siblings
     * too. The supervisor is INSIDE the run it is judging and needs no cross-run channel
     * to reach it.
     */
    const windDownForSupervisor = (): void => {
      lrgOperatorStop = true;
      turnTimeoutReached = true;
      // The consumer below is `turnTimeoutReached && turnTimeoutMs`. An agent that
      // declares no turn timeout — increasingly the point, now that supervision replaces
      // the static budgets — would latch the flag and have nobody read it, which is
      // exactly how a fix ships inert. This flag makes the wind-down independent of
      // whether a deadline happens to exist.
      supervisorStop = true;
    };

    /**
     * THE SUPERVISOR — the thing that replaces the static limits.
     *
     * Cheap and pure: a few counter reads and one comparison, no LLM in the hot path.
     * Runs for EVERY sub-agent at EVERY tier, and especially for a run that was granted
     * unbounded budget — a run nobody is timing is the run that most needs watching.
     *
     * Its predecessor could never reach a verdict. It lived inside the `unbounded`
     * branch, below a markUnbounded() call that flipped the very guard the branch sat
     * under, so it executed at most ONCE per run while its stall rule required two
     * consecutive samples. It is now called unconditionally at the top of each iteration
     * AND on a timer, so a run parked inside one very long streaming completion is still
     * visible — the old placement could only sample BETWEEN iterations.
     */
    const superviseProgress = (trigger: "iteration" | "timer"): void => {
      if (lrgOperatorStop) return;
      // No sample while a person is answering: a run parked on them makes no progress by design,
      // and the next sample comes a full interval after the answer.
      if (humanWaits.isWaiting()) {
        lrgLastProgressCheckAt = Date.now();
        return;
      }
      if (Date.now() - lrgLastProgressCheckAt < PROGRESS_CHECK_INTERVAL_MS) return;
      lrgLastProgressCheckAt = Date.now();
      const cur = sampleProgress();
      const decision = classifyRunProgress(lrgLastSample, cur, lrgConsecutiveStalls, lrgConsecutiveBusyStalls, loopBrakeEnabled);
      lrgConsecutiveStalls = decision.consecutiveStalls;
      lrgConsecutiveBusyStalls = decision.consecutiveBusyStalls;
      lrgLastSample = cur;
      // The tally names the loop if the stretch of stalled windows ends in a busy-stall wind-down,
      // so it starts over whenever a window was not a stall.
      if (decision.consecutiveStalls === 0) attemptsSinceProgress.clear();
      if (decision.action === "continue") return;
      if (decision.action === "ask") {
        // AMBIGUOUS — a run that has produced something and gone quiet may be
        // mid-verification. Surface it to the operator dock instead of deciding; the
        // notify path is idempotent per run, so this cannot spam.
        longRunningGenerationManager.notifyLongRunning({
          agentName: opts.agentName,
          runSessionId: subSessionId,
          ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
          reason: `${opts.agentName}: ${decision.reason}`,
          elapsedMs: workingMs(),
          completionTokens: usage.completionTokens,
          iterations,
        });
        return;
      }
      windDownForSupervisor();
      if (decision.verdict === "looping") {
        // The most frequent call of the stalled stretch is what the run was stuck on.
        let top: { tool: string; argsSig: string; count: number } | undefined;
        for (const entry of attemptsSinceProgress.values()) if (!top || entry.count > top.count) top = entry;
        if (top) {
          loopEnforced ??= { tool: top.tool, target: loopTargetOf(top.argsSig), repeats: top.count, via: "busy_stall", endedRun: true };
          // A run first refused and later wound down WAS ended by the brake.
          loopEnforced.endedRun = true;
        }
      }
      logAudit("progress_verifier_intervened", {
        agentName: opts.agentName,
        runSessionId: subSessionId,
        trigger,
        verdict: decision.verdict,
        reason: decision.reason,
        elapsedMs: Date.now() - runStartedAt,
        productiveToolCalls: cur.productiveToolCalls,
        attemptedToolCalls: cur.attemptedToolCalls,
        mutatedPaths: cur.mutatedPaths,
        reasoningChars: cur.reasoningChars,
        outputChars: cur.outputChars,
        iterations,
      }, { sessionId: opts.parentSessionId, severity: "warn" });
    };
    supervisorTimer = setInterval(() => superviseProgress("timer"), PROGRESS_CHECK_INTERVAL_MS);
    supervisorTimer.unref?.();
    // The warden's emergency stop, for THIS run. Its tool_storm counts the calls logged under the
    // run's own session id and names that id, so it is the run, not the turn, that has to hear it
    // (warden.ts registerWardenRunStop: until this was wired the stop reached nothing, and the
    // c297c5ea content_writer runs went on for 2-6 minutes after it). Same wind-down as the
    // supervisor's: the next iteration synthesises what the run has, never a hard kill.
    unregisterWardenStop = registerWardenRunStop(subSessionId, (stop) => {
      wardenStop ??= { alert: stop.alert };
      windDownForSupervisor();
    });
    // The caller's request to wrap up (opts.windDownSignal), the same way: the next iteration
    // synthesises what the run has. Its runs below hear it through the run's tool context.
    if (opts.windDownSignal) {
      const windDownSignal = opts.windDownSignal;
      const onWindDown = (): void => {
        if (lrgOperatorStop) return;
        callerStop = true;
        windDownForSupervisor();
        logAudit("sub_agent_wound_down_by_caller", {
          agentName: opts.agentName,
          runSessionId: subSessionId,
          iteration: iterations,
        }, { sessionId: opts.parentSessionId, severity: "info" });
      };
      if (windDownSignal.aborted) onWindDown();
      else {
        windDownSignal.addEventListener("abort", onWindDown, { once: true });
        unlistenWindDown = () => windDownSignal.removeEventListener("abort", onWindDown);
      }
    }

    // Mid-turn steering for the run doing the work. The orchestrator folds a message in at its own
    // next iteration, which waits for this delegation to return: in session ffe08297 the user's
    // message reached the orchestrator five minutes later and never reached this run. So each
    // iteration reads the turn's steering log and folds in what this run has not seen. What the
    // orchestrator had already taken when the run started is in its prompt (turnUserWords).
    //
    // Not as a piece of a fan-out that pauses for the message (opts.callerDecidesOnSteering): there
    // the caller reads it at once and decides, and a piece that read it too did the work it asked
    // for besides its own (agent/steering-checkpoint.ts). Such a piece reads what its caller tells
    // it instead (opts.callerNotes).
    const steeringRoot = opts.parentSessionId ?? subSessionId;
    const steeringSeen = new Set(turnSteeringManager.turnLogOf(steeringRoot).filter((m) => m.taken).map((m) => m.id));
    let callerNotesRead = 0;
    const foldNewSteeringIntoRun = (): void => {
      if (!(getConfig().orchestration?.midTurnSteering ?? true)) return;
      const fresh = opts.callerDecidesOnSteering
        ? []
        : turnSteeringManager.turnLogOf(steeringRoot).filter((m) => !steeringSeen.has(m.id));
      const fromCaller = opts.callerNotes?.since(callerNotesRead) ?? [];
      if (fresh.length === 0 && fromCaller.length === 0) return;
      for (const message of fresh) steeringSeen.add(message.id);
      callerNotesRead += fromCaller.length;
      const note = [
        fresh.length > 0
          ? `${STEERING_PREFIX} The user sent this while you were working on this task. It is their own `
            + "instruction: apply it to the REST of your work now — adjust course, drop what it makes irrelevant — "
            + "without redoing steps you have finished.\n" + fresh.map((message) => `- ${message.text}`).join("\n")
          : "",
        fromCaller.length > 0
          ? `${CALLER_NOTE_PREFIX} It changes how you do this task: apply it to the rest of your work now, `
            + "without redoing steps you have finished.\n" + fromCaller.map((text) => `- ${text}`).join("\n")
          : "",
      ].filter(Boolean).join("\n\n");
      // Strict chat templates reject two user turns in a row: a run that has not answered yet
      // (or just took a correction) gets the note on its last user message instead.
      const last = history.at(-1);
      if (last?.role === "user" && typeof last.content === "string") last.content = `${last.content}\n\n${note}`;
      else history.push({ role: "user", content: note });
      if (fresh.length > 0) {
        logAudit("sub_agent_steering_injected", {
          agentName: opts.agentName,
          runSessionId: subSessionId,
          count: fresh.length,
          iteration: iterations,
        }, { sessionId: opts.parentSessionId, severity: "info" });
      }
      if (fromCaller.length > 0) {
        logAudit("sub_agent_caller_note_injected", {
          agentName: opts.agentName,
          runSessionId: subSessionId,
          count: fromCaller.length,
          iteration: iterations,
        }, { sessionId: opts.parentSessionId, severity: "info" });
      }
      opts.onProgress?.({
        agentName: opts.agentName,
        kind: "thinking",
        iteration: iterations,
        activity: "steering",
        summary: fresh.length > 0 ? `${opts.agentName} picked up your message` : `${opts.agentName} picked up a change to its task`,
      });
    };

    browserDecider = createBrowserDeciderForRun({
      agentName: opts.agentName,
      sessionId: subSessionId,
      task: sanitizedTask,
      toolNames: effectiveToolNames ?? tools.map((tool) => tool.name),
    });

    while (iterations < maxIterations) {
      // Tools used by THIS iteration alone. `toolNames` accumulates over the whole run, so
      // it cannot answer "did this pass change anything", which is what the read-only streak
      // check below needs.
      const iterationToolNames: string[] = [];
      // SUPERVISION RUNS FIRST AND ALWAYS, before any budget/tier branch below can
      // decide this run is somebody else's problem.
      superviseProgress("iteration");
      foldNewSteeringIntoRun();

      // SEMANTIC direction judge — opt-in (orchestration.progressVerifierSemantic,
      // default off pending live eval), bounded, fail-open. The structural rules above
      // see a run that has stopped DOING; a busy run can still be doing the wrong thing,
      // which structure alone cannot see. Throttled on its own clock so the (default-on)
      // supervisor sampling above never starves it, and vice versa. It was previously
      // nested in the max-effort `unbounded` branch and was unreachable for the same
      // reason the structural check was.
      if (!lrgOperatorStop && getConfig().orchestration?.progressVerifierSemantic
        && Date.now() - lrgLastJudgeAt >= PROGRESS_CHECK_INTERVAL_MS) {
        lrgLastJudgeAt = Date.now();
        try {
          const lastAssistant = [...history].reverse().find(
            (m) => m.role === "assistant" && typeof m.content === "string" && m.content.trim().length > 0,
          );
          const recentActivity = [
            lastAssistant ? `Latest output:\n${String(lastAssistant.content).slice(0, 1200)}` : "",
            toolNames.length ? `Recent tool calls: ${toolNames.slice(-8).join(", ")}` : "",
          ].filter(Boolean).join("\n\n") || "(no assistant output or tool calls yet)";
          // A drifting/on-track verdict; with no routing tier it runs on this agent's
          // model under the routing controls (thinking off), never on `provider`. Shared
          // with the distillation path so an interval-gated judge does not build (and reset
          // the circuit state of) a provider chain on every check.
          const verdict = await assessRunProgress({
            objective: opts.task,
            recentActivity,
            provider: routingTierProvider(),
            ...(signal ? { signal } : {}),
            sessionId: subSessionId,
          });
          if (verdict.verdict === "drifting") {
            windDownForSupervisor();
            logAudit("progress_verifier_intervened", {
              agentName: opts.agentName,
              runSessionId: subSessionId,
              trigger: "semantic_judge",
              verdict: "drifting",
              reason: verdict.reason,
              elapsedMs: Date.now() - runStartedAt,
              iterations,
            }, { sessionId: opts.parentSessionId, severity: "warn" });
          }
        } catch {
          // fail-open: a judge failure must never stop a healthy run.
        }
      }
      // Long-running-generation handoff — NON-BLOCKING. When this run has
      // burned past the soft thresholds (wall time OR completion tokens),
      // SURFACE it to the operator dock (so the operator can stop it or
      // grant unbounded budget) but never PAUSE the agent waiting for a
      // response.
      //
      // The old code `await`ed the operator inline. A paused agent keeps
      // holding BOTH its per-agent and the shared global concurrency slot
      // (swarm/concurrency.ts) while it sits idle, so it stalls every
      // sibling and parent in the swarm; and on no-response the default
      // `stop` truncated productive work. On a single-GPU local model
      // essentially every substantial run crosses the soft threshold, so
      // the pause fired constantly and a single slow agent repeatedly
      // brought the whole turn to a halt — the opposite of the handoff's
      // intent. The operator's decision is now honoured asynchronously:
      // `isStopRequested` (a turn-level latch that any sibling stop also
      // sets) winds this run down on the next iteration, and `isUnbounded`
      // suppresses further surfacing. The hard `turnTimeoutMs` and the
      // soft-deadline synthesis above remain the real safety bounds.
      // Operator granted "unbounded": the dock promises "let it finish
      // naturally", so the hard turn deadline is suspended for this run
      // (audit 2445da2e: the grant only silenced the dock while the run
      // still died at turnTimeoutMs mid-synthesis). maxIterations and
      // provider failures remain the safety bounds; an operator "stop"
      // still wins.
      if (
        !lrgOperatorStop
        && turnTimeoutReached
        && longRunningGenerationManager.isUnbounded(subSessionId)
        && !longRunningGenerationManager.isStopRequested(subSessionId)
      ) {
        turnTimeoutReached = false;
        // Clearing the latch alone is not enough: the deadline also ABORTED the run's
        // model signal, and an aborted controller stays aborted. Without this the run
        // would resume only to have its very next completion reject instantly and be
        // recorded as a timeout — the grant honoured on paper and defeated in fact.
        rearmDeadlineForUnboundedGrant();
        logAudit("long_running_generation_auto_resolved", {
          agentName: opts.agentName,
          runSessionId: subSessionId,
          action: "deadline_suspended_by_unbounded_grant",
          turnTimeoutMs,
          elapsedMs: Date.now() - runStartedAt,
          iterations,
        }, { sessionId: opts.parentSessionId, severity: "info" });
      }
      // A stop outranks a grant. The stop poll used to sit under `!isUnbounded`, so a run
      // the operator had granted ignored a later stop (the cancel button included); with the
      // grant now covering the whole turn, that would have muted the stop for every run in it.
      if (!lrgOperatorStop) {
        if (longRunningGenerationManager.isStopRequested(subSessionId)) {
          // Operator stopped this run (or the whole turn). Mark the run for
          // synthesis on the next iteration — reuses the existing
          // timeout-synthesis path so collected evidence is relayed instead
          // of making another LLM call.
          lrgOperatorStop = true;
          turnTimeoutReached = true;
        } else if (
          !longRunningGenerationManager.isUnbounded(subSessionId)
          && (workingMs() > lrgWallThresholdMs || usage.completionTokens > lrgTokenThreshold)
        ) {
          // Effort-tier policy answers "this run is taking a while — keep going?"
          // automatically so the operator isn't pinged on every crossing:
          //   low  → stop now (wind down + synthesise from what's collected)
          //   high → continue WITHOUT a dock prompt (bounded by the tier's 20-min cap)
          //   max  → grant unbounded budget silently; the verify-progress guard
          //          (structural stall + opt-in semantic judge) watches for a
          //          runaway run instead of the operator
          //   medium / undefined → surface to the operator dock as before
          const lrgAction = longRunningActionForTier(currentEffortTier());
          if (lrgAction === "stop" && !lrgAutoHandled) {
            lrgAutoHandled = true;
            lrgOperatorStop = true;
            turnTimeoutReached = true;
            logAudit("long_running_generation_auto_resolved", {
              agentName: opts.agentName,
              runSessionId: subSessionId,
              tier: "low",
              action: "stop",
              elapsedMs: Date.now() - runStartedAt,
              completionTokens: usage.completionTokens,
            }, { sessionId: opts.parentSessionId, severity: "info" });
          } else if (lrgAction === "continue") {
            if (!lrgAutoHandled) {
              lrgAutoHandled = true;
              logAudit("long_running_generation_auto_resolved", {
                agentName: opts.agentName,
                runSessionId: subSessionId,
                tier: "high",
                action: "continue",
                elapsedMs: Date.now() - runStartedAt,
                completionTokens: usage.completionTokens,
              }, { sessionId: opts.parentSessionId, severity: "info" });
            }
            // No dock prompt and no stop — the run keeps going, bounded by the tier's
            // own turnTimeoutMs (the real cap stays in force via turnTimeoutReached).
          } else if (lrgAction === "unbounded") {
            // max effort: grant unbounded budget ONCE, silently (no operator dock).
            // The run finishes naturally; the verify-progress guard below replaces
            // the operator as the thing that stops a stalled or drifting run.
            if (!lrgUnboundedGranted) {
              lrgUnboundedGranted = true;
              longRunningGenerationManager.markUnbounded(subSessionId);
              logAudit("long_running_generation_auto_resolved", {
                agentName: opts.agentName,
                runSessionId: subSessionId,
                tier: "max",
                action: "unbounded",
                elapsedMs: Date.now() - runStartedAt,
                completionTokens: usage.completionTokens,
              }, { sessionId: opts.parentSessionId, severity: "info" });
            }
            // The progress check that used to live here has moved to the top of the
            // loop (superviseProgress). It was unreachable from this position: the
            // markUnbounded() call just above flips the `!isUnbounded` guard this whole
            // branch sits under, so the check ran at most ONCE per run while its stall
            // rule needed two consecutive samples. It also only watched `max` effort,
            // which is backwards — an unbounded run is the one that most needs a
            // supervisor, but so does every other run now that the static caps are gone.
          } else if (lrgAction === "ask") {
            // Idempotent per run: only the first crossing surfaces a dock entry.
            longRunningGenerationManager.notifyLongRunning({
              agentName: opts.agentName,
              runSessionId: subSessionId,
              ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
              reason: `${opts.agentName} has been generating for ${Math.round(workingMs() / 1000)}s and burned ${usage.completionTokens} completion tokens across ${iterations} iterations; ${toolCount} tool calls so far`,
              elapsedMs: workingMs(),
              completionTokens: usage.completionTokens,
              iterations,
            });
          }
        }
      }

      // I11: Pre-emptive soft-deadline synthesis.
      // The hard `turnTimeoutMs` deadline triggers `attemptTimeoutSynthesis`
      // with only ~5s of grace, which is not enough on a 35B local model
      // where each LLM call takes 10-20s. The leaf agent then dies with
      // useful tool results (web_search hits, navigation snapshots, etc.)
      // sitting in conversation history but no final answer for the
      // coordinator to reuse. Reserve a real synthesis budget BEFORE the
      // hard deadline so the model has one full inference window to turn
      // its accumulated evidence into an answer.
      //
      // Reserved budget = max(20s, min(60s, turnTimeoutMs * 0.25)).
      // For a 180s leaf timeout that's a 45s synthesis window starting at
      // 135s elapsed. For a 900s leaf that's a 60s window starting at
      // 840s. Tool calls are blocked during this window — only synthesis
      // is allowed. We only fire the soft deadline once and only when
      // (a) the hard timeout hasn't already triggered, (b) we have real
      // tool output to synthesize from, and (c) the soft deadline has
      // genuinely been crossed.
      if (
        turnTimeoutMs
        && turnTimeoutMs >= 60_000
        && !turnTimeoutReached
        && !softDeadlineSynthesisAttempted
        && toolCount > 0
        && history.some((message) => message.role === "tool")
        // Unbounded grant suspends the soft deadline too — the operator asked
        // for the run to finish naturally.
        && !longRunningGenerationManager.isUnbounded(subSessionId)
        && !draftStands()
      ) {
        const elapsed = Date.now() - runStartedAt;
        // I11.1: Bumped reservation to 33% (min 30s, max 75s). The previous
        // 25% / 20s window was repeatedly eaten by an in-flight tool call
        // that started just before the soft-deadline check, leaving only
        // a couple of seconds before the hard wall. A larger reservation
        // gives the synthesis pass a real chance to fire even when the
        // last tool round took 30-40s.
        //
        // THAT LAST SENTENCE IS THE BUG, and it is a constant sized for a model this
        // deployment no longer runs. The reserve is a promise — "keep enough time to write
        // the answer" — and 75 s cannot keep it when one call costs more than 75 s.
        //
        // Session 3f15dc63, a "what is the weather tomorrow" turn: researcher had the whole
        // forecast in shared facts at 528 s, entered synthesis with 75 s reserved, and its
        // synthesis call spent 121.8 s in PREFILL ALONE (159.5 s total, 18,140-token prompt on
        // deepseek-v4-flash, which cannot reuse KV state). The reserve expired mid-prefill, the
        // agent hit its hard deadline, returned `partial`, and the parent coordinator then spent
        // a further 283.9 s re-synthesising an answer that already existed. The turn took
        // 20.1 minutes; the answer was ready at 8.8.
        //
        // So size it from what a call ACTUALLY costs here. slowestModelCallMs is this run's own
        // measurement, so a fast deployment keeps the old 75 s behaviour (its calls are far
        // quicker) and a slow one reserves what it needs, with 25% headroom because the
        // synthesis prompt is the largest one the run will send. Bounded at 60% of the budget:
        // past that the reserve would eat the work it exists to summarise, and an agent that
        // cannot fit both research and one synthesis call inside its deadline has a deadline
        // problem, not a reserve problem.
        const reservedSynthesisMs = resolveSynthesisReserveMs({ turnTimeoutMs, slowestModelCallMs });
        if (answerIsDue()) {
          softDeadlineSynthesisAttempted = true;
          logAudit(
            "sub_agent_soft_deadline",
            {
              agentName: opts.agentName,
              elapsedMs: elapsed,
              turnTimeoutMs,
              reservedSynthesisMs,
              iterations,
              toolCount,
            },
            { sessionId: subSessionId, severity: "info" }
          );
          const synthesized = await attemptPreDeadlineSynthesis(reservedSynthesisMs);
          if (synthesized) {
            return synthesized;
          }
          // Synthesis attempt failed — fall through and keep iterating until
          // the hard deadline. The hard-deadline branch below will retry.
        }
      }

      if (turnTimeoutReached && (turnTimeoutMs || supervisorStop) && !draftStands()) {
        const synthesized = await attemptTimeoutSynthesis();
        if (synthesized) {
          return synthesized;
        }
        // The warden's stop rides the supervisor's latches, so it is checked first: the run was not
        // judged stalled, it was stopped for a burst of tool calls (or another kill-switch alert).
        const windDownReason = wardenStop
          ? `was stopped by the warden (${wardenStop.alert})`
          : callerStop
            ? "was asked to wrap up early after the user's message"
          : supervisorStop
            ? "was wound down by the progress supervisor (no forward progress)"
            : `timed out after ${turnTimeoutMs}ms after finishing the current operation`;
        const interruptedOutcome = cutOffOutcome();
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: interruptedOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
          error: wardenStop
            ? `warden stopped the run (${wardenStop.alert})`
            : callerStop
              ? "the caller asked the run to wrap up after the user's message"
            : supervisorStop
              ? "progress supervisor wound the run down after no forward progress"
              : `timeout (${turnTimeoutMs}ms) reached after current operation finished`,
        });
        const output = buildScaffold({
          agentName: opts.agentName,
          reason: windDownReason,
          swarmState: toolContext.swarmState,
          toolNames,
          toolCount,
          iterations,
          artifacts,
          evidenceSnippets: resolveInterruptedEvidenceSnippets({ recentEvidenceSnippets, history, pageTextTool: isWebReachingToolName }),
          primaryDelegationBody: currentPrimaryDelegationBody(),
          mutatedFileLines: currentMutatedFileLines(),
        });
        const stats = buildStats("timeout", interruptedOutcome);
        logSubAgentCompletionAudit(stats, output, { timeoutMs: turnTimeoutMs, stopAfterCurrentOperation: true, operatorStopped: lrgOperatorStop }, lrgOperatorStop ? "info" : "warn");
        return withArtifacts({
          output,
          stats,
        });
      }

      if (signal?.aborted) {
        const interruptedOutcome = cutOffOutcome();
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: interruptedOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
          error: "cancelled",
        });
        const output = buildScaffold({
          agentName: opts.agentName,
          reason: "was cancelled",
          swarmState: toolContext.swarmState,
          toolNames,
          toolCount,
          iterations,
          artifacts,
          evidenceSnippets: resolveInterruptedEvidenceSnippets({ recentEvidenceSnippets, history, pageTextTool: isWebReachingToolName }),
          primaryDelegationBody: currentPrimaryDelegationBody(),
          mutatedFileLines: currentMutatedFileLines(),
        });
        const stats = buildStats("cancelled", interruptedOutcome);
        logSubAgentCompletionAudit(stats, output, { cancelled: true }, "warn");
        return withArtifacts({
          output,
          stats,
        });
      }

      // ── Iteration budget awareness ──────────────────────────────────────
      // When running low on iterations, take increasingly aggressive
      // measures to force the agent to synthesize instead of tool-calling.
      const remaining = maxIterations - iterations;
      const synthesisBufferMs = turnTimeoutMs
        ? Math.max(3_000, Math.min(10_000, Math.round(turnTimeoutMs * 0.15)))
        : undefined;
      // Against the deferred wall, not the static budget — see resolveTimeRemainingMs. With
      // the static one this pinned at 0 for the whole extended lifetime of a deferred run, so
      // the branch below stripped the run's tools on every remaining iteration.
      const timeRemainingMs = resolveTimeRemainingMs({
        turnTimeoutMs,
        runStartedAt,
        effectiveDeadlineAt,
        nowMs: Date.now(),
      });
      const timeBudgetCritical = toolCount > 0
        && synthesisBufferMs !== undefined
        && timeRemainingMs !== undefined
        && timeRemainingMs <= synthesisBufferMs;
      // THE SUB-AGENT'S HEAD IS A CACHE KEY TOO. Wave A (2066738) made the ORCHESTRATOR's
      // leading system run byte-identical across a turn's iterations; this loop, where most of a
      // delegating turn's iterations actually run, kept appending its nudges onto the system
      // message and threw the prefix away every time one appeared or vanished. Measured on a
      // 24,731-token sub-agent context: an unchanged head prefills in 0.33 s, the same request
      // with the BUDGET WARNING appended to the system message 41.29 s, and the identical text
      // moved to a trailing message 0.87 s. Three of the six nudges are one-shot latches, so they
      // break the prefix twice each — once appearing, once gone.
      //
      // So the nudges are collected here and delivered AFTER the history, where the provider
      // relabels a non-leading system message as context in place (foldSystemMessages) and the
      // model reads them as the most recent instruction — which is what a per-iteration nudge is.
      // Only genuinely PER-ITERATION content belongs here. Run-constant context rides with
      // history[0] instead (see runContextBlock): a trailing message is re-prefilled on every
      // call because the history in front of it grows, so putting run-constant text here
      // multiplies its prefill cost by the iteration count.
      const iterationNudges: string[] = [];
      // The wire list is the run's list on EVERY call. "No more tools" is tool_choice "none"
      // for this call, not an empty list: the server renders the same tool block and applies
      // no tool grammar, so the prefix survives (9,938-token prompt: 4 tokens processed /
      // 0.41 s under "none" vs 7,027 processed / 7.28 s with the list removed), as long as the
      // thinking level stays what it was (SYNTHESIS_CALL_CONTROLS below). A tool_call
      // that still comes back is discarded below (discardToolCallsUnderToolChoiceNone).
      const effectiveTools = tools;
      // No run-scoped "tools are off" latch feeds this: the loop-stop below sets nothing and
      // BREAKS in the same block, and every call after the loop (post-loop synthesis, the
      // rescues) reaches tool_choice "none" through completeWithoutTools, not through here.
      let callToolChoice: "auto" | "none" = "auto";

      if (timeBudgetCritical) {
        callToolChoice = "none";
        iterationNudges.push(
          `⚠️ TIME BUDGET CRITICAL: Only about ${timeRemainingMs}ms remain before timeout. ` +
          "TOOL CALLS ARE DISABLED. Produce your COMPLETE final answer NOW from the evidence already gathered. " +
          "Include the key facts, URLs, and extracts you already retrieved.");
        log.info(
          { agentName: opts.agentName, iterations, toolCount, timeRemainingMs, synthesisBufferMs },
          "Time budget nearly exhausted — disabling tool calls to force synthesis",
        );
      } else if (remaining === 1 && toolCount > 0) {
        // HARD: last iteration — tool_choice "none" so the LLM is forced to produce a text
        // answer. This used to empty the tool list as "the only hard guarantee"; it was not one
        // (the model can still write a call as text, and the parser still recognises it), and it
        // cost a full re-prefill on the last iteration — 6 of the 8 tools-stripped calls in the
        // audit log were cold (41 messages / 12,732 tokens / 14.6 s TTFT; 35 messages / 17,628
        // tokens / 24.7 s). The actual guarantee is the same on both paths: the server applies no
        // tool grammar under tool_choice "none", and any tool_call that still comes back is
        // discarded here and never executed.
        callToolChoice = "none";
        // A run whose code never completed with output has gathered no result to "synthesize", and
        // telling it to include ALL facts verbatim is how the coder of E2E 2026-10-07 came to write
        // a table of numbers nothing had computed. In that state the middle of the nudge says what
        // its executions did instead; replaced, not appended, so the tail stays one message. Its
        // own executions only (ownExecutionRecord): a specialist's are not "your code executions".
        const finalIterationBody = noExecutionCompleted(ownExecutionRecord)
          ? `None of your ${executionCountPhrase(ownExecutionRecord)} completed with output (${executionShortfallPhrase(ownExecutionRecord)}), `
            + "so no tool has returned a computed value: report what you ran and what came back, and state no figure that no tool returned. "
          : "You have used all your tool-call iterations. Produce your COMPLETE final answer NOW. " +
            "Synthesize everything you have gathered from previous tool calls — include ALL content, " +
            "URLs, facts, and extracts verbatim. Do NOT summarize away details. ";
        iterationNudges.push(
          "⚠️ FINAL ITERATION — TOOL CALLS ARE DISABLED. " +
          finalIterationBody +
          "Your response is the ONLY output the coordinator will receive from you.");
        log.info(
          { agentName: opts.agentName, iterations, maxIterations, toolCount },
          "Last iteration reached — disabling tool calls to force synthesis",
        );
      } else if (remaining === 2 && toolCount > 0) {
        // Same state, same reason: "you have already gathered substantial content" is false then.
        const budgetWarningBody = noExecutionCompleted(ownExecutionRecord)
          ? `None of your ${executionCountPhrase(ownExecutionRecord)} has completed with output yet (${executionShortfallPhrase(ownExecutionRecord)}). `
            + "Use what remains to get one, or report exactly what failed — state no figure that no tool returned."
          : "You have already gathered substantial content. Stop calling tools UNLESS critical information is still missing. " +
            "Use your next response to produce your complete final answer with all facts, URLs, and evidence you have collected so far.";
        iterationNudges.push(
          `⚠️ BUDGET WARNING: You have only ${remaining} iterations remaining (out of ${maxIterations}). ` +
          budgetWarningBody);
      }

      // E18: Soft deadline — inject a wrap-up nudge once when the caller-supplied
      // deadline expires. Coordinators set this to ~70% of their own budget so
      // specialists begin wrapping up before the hard timeout fires.
      // A caller-set soft deadline is still a clock, and it must answer to the same evidence
      // the hard one does: telling a run that is demonstrably producing to "wrap up within
      // 1-2 iterations" ends it just as effectively as aborting it, and reads as the model's
      // own choice in the transcript. Deferred while the generation is alive and not
      // circling; a quiet or looping run gets the nudge as before.
      const softDeadlineDeferred = shouldDeferDeadline({
        liveReasoningChars,
        liveLoopSuspected,
        minProducedChars: MIN_SUBSTANTIVE_OUTPUT_CHARS,
        msSinceLastProgress: streamInFlight && lastStreamProgressAt > 0
          ? Date.now() - lastStreamProgressAt
          : undefined,
        progressWindowMs: DEADLINE_LIVENESS_RECHECK_MS,
      });
      if (
        opts.softDeadlineMs !== undefined
        && !softDeadlineInjected
        && Date.now() >= opts.softDeadlineMs + humanWaitCreditMs
        && toolCount > 0
        && !softDeadlineDeferred
      ) {
        softDeadlineInjected = true;
        iterationNudges.push(
          "⚠️ SOFT DEADLINE REACHED: Your allocated time budget for this task is expiring. " +
          "Plan to wrap up within the next 1–2 iterations: " +
          "call share_finding with any important evidence you have gathered, " +
          "then produce your complete final answer.");
        log.info(
          { agentName: opts.agentName, iterations, softDeadlineMs: opts.softDeadlineMs },
          "Soft deadline reached — injecting wrap-up nudge",
        );
      }

      // §12: Iteration-budget nudge — fire when many iterations pass without
      // any tool calls, even if the soft-deadline hasn't expired.  Prevents
      // agents that are "thinking aloud" from consuming the entire budget
      // without making progress.
      if (
        !softDeadlineInjected
        && toolCount === 0
        && iterations >= Math.floor(maxIterations * 0.7)
      ) {
        softDeadlineInjected = true; // reuse the flag so this fires only once
        iterationNudges.push(
          "⚠️ ITERATION BUDGET WARNING: You have used many iterations without calling any tools. " +
          "If you need to gather information, call the appropriate tools now. " +
          "If you already have enough context, produce your final answer immediately.");
        log.info(
          { agentName: opts.agentName, iterations, maxIterations, toolCount },
          "§12: Iteration-budget nudge injected (no tool calls at 70% of budget)",
        );
      }

      // E19 wave 2 follow-up: mid-turn degradation flip. If the warden
      // marked this session degraded after the turn already started, apply
      // the velocity nudge + tool cap to *this* iteration so the in-flight
      // loop tightens immediately instead of finishing the current turn at
      // full fan-out.
      if (!degradedMidTurnApplied && isSessionDegraded(subSessionId)) {
        degradedMidTurnApplied = true;
        iterationNudges.push(
          "⚠️ VELOCITY WARNING (mid-turn): The warden flagged this session "
          + "as approaching a tool-storm / messaging-flood threshold while you were "
          + "running. Narrow scope, batch tool calls, and finish quickly. Do not "
          + "spawn further delegations or parallel tool fan-out unless strictly "
          + "required to complete the task.");
        // The list used to be sliced to 6 for THIS iteration only (effectiveTools is rebuilt
        // from `tools` every loop), so it bought one iteration of a shorter list at the price
        // of two prefix breaks — once shrinking, once growing back. The nudge is what narrows
        // the run; the list stays on the wire unchanged.
        log.info(
          {
            agentName: opts.agentName,
            subSessionId,
            iteration: iterations + 1,
            remainingTools: effectiveTools.length,
          },
          "Sub-agent entered degraded mode mid-turn — nudge injected",
        );
      }

      // The loop brake's one hint, on the iteration after its first refusal. In the tail with the
      // other per-iteration nudges, never in the head: a one-shot line in the system prompt would
      // break the prefix twice, once appearing and once gone (composeSubAgentMessages).
      if (loopBrakeHint) {
        iterationNudges.push(loopBrakeHint);
        loopBrakeHint = null;
      }

      // INPUT bound. The completion budget is derived from what the prompt leaves
      // free, so an append-only history would starve it before it overflows the
      // window. Trim BEFORE assembling the request, not after.
      // The nudges still occupy context wherever they sit, so they still count against the input
      // bound — only their POSITION changed.
      const nudgeMessage = iterationNudges.join("\n\n");
      // Read what the run has received BEFORE the trim digests, drops or clamps it (see
      // absorbNewHistory); the nudges count too, since the model reads them as context. The absorb
      // runs for the action-identifier check as well — design §12.2 absorbs identifiers at the same
      // input points as figures — or an agent that checks claims but does not track figures (holds
      // an approval-gated tool, no sandbox tool: a mail/notification/http specialist) would lose a
      // URL or hash a tool result carried the moment the trim digested that result, and flag the
      // answer that cites it as unbacked. The nudges stay figure-only: the runtime's own wrap-up
      // text is context the model reads, never an action identifier it could legitimately cite.
      if (tracksFigures || checksActionClaims) {
        absorbNewHistory();
        if (tracksFigures) addReceivedFigureKeys(observedFigureKeys, nudgeMessage);
      }
      const trimmed = trimSubAgentHistory(history, {
        systemPromptChars: systemPrompt.length + nudgeMessage.length,
        tools: effectiveTools,
        contextWindow: modelConfig.contextWindow,
        pageTextTool: isWebReachingToolName,
      });
      // The trim shortens history in place, so everything left in it has been read. Reset under the
      // same combined condition the pre-trim absorb used: left gated on tracksFigures alone,
      // absorbedHistoryLength would stay past the shrunken length for a claim-checking leaf and the
      // next absorb would skip the messages appended after this trim.
      if (tracksFigures || checksActionClaims) absorbedHistoryLength = history.length;
      // A digest is a KV-prefix break (everything behind the rewritten message re-prefills,
      // 10-16 s cold on the audited runs), so each batch is its own row: the log must show
      // how many breaks a run paid, not just how many messages it dropped. The row carries
      // the TRIGGER and the mass because the two triggers are different events: "batch" is
      // one break per DIGEST_BATCH_MIN_CHARS of stale mass (the design), while "overflow"
      // fires below that threshold and, on a model whose contextWindow the prompt keeps
      // exceeding, fires again every iteration on whatever just went stale — one break per
      // iteration, the pathology the batching removed. Without trigger + digestedStaleChars
      // + contextWindow on the row, a run paying that every iteration and a healthy 40K
      // batch produce indistinguishable log lines.
      if (trimmed.digested > 0) {
        logAudit(
          "sub_agent_history_digested",
          {
            agentName: opts.agentName,
            iteration: iterations + 1,
            digested: trimmed.digested,
            digestedStaleChars: trimmed.digestedStaleChars,
            digestTrigger: trimmed.digestTrigger,
            contextWindow: modelConfig.contextWindow,
            remainingMessages: history.length,
          },
          { sessionId: subSessionId, severity: "info" },
        );
      }
      if (trimmed.dropped > 0) {
        logAudit(
          "sub_agent_history_trimmed",
          {
            agentName: opts.agentName,
            iteration: iterations + 1,
            droppedMessages: trimmed.dropped,
            remainingMessages: history.length,
            contextWindow: modelConfig.contextWindow,
          },
          { sessionId: subSessionId, severity: "info" },
        );
      }

      const messages: LLMMessage[] = composeSubAgentMessages(systemPrompt, history, iterationNudges);

      // laya-browser's own step, when it is sure of one (decisions.browser mode "drive"): it runs as
      // this iteration's tool call and no model call is made. Never while the loop has something to
      // tell or to ask the model, wants its answer rather than another action, or is being stopped.
      const drivenStep: DrivenStep | null = browserDecider
        && callToolChoice === "auto"
        && iterationNudges.length === 0
        && !draftStands()
        && !turnTimeoutReached
        && !lrgOperatorStop
        && !supervisorStop
        && !opts.signal?.aborted
        ? await browserDecider.proposeStep(llmSignal)
        : null;
      // It costs no model call, so it does not use up one of the model's iterations.
      if (drivenStep && maxIterations < Number.MAX_SAFE_INTEGER) maxIterations += 1;

      if (!drivenStep) {
        opts.onProgress?.({
          agentName: opts.agentName,
          kind: "thinking",
          iteration: iterations + 1,
          activity: "planning",
          summary: `Planning the next delegated step in ${opts.agentName}.`,
        });
      }

      let response;
      try {
        // Prefer the streaming accumulator on the long sub-agent calls: it gives
        // the provider-activity monitor live token progress (producing vs stuck
        // on the prompt vs stalled) and inherits stream()'s per-chunk inactivity
        // abort, which the plain non-streaming complete() lacks. Falls back to
        // complete() for any provider/mock that doesn't implement it.
        // Reset per iteration: the ratio describes THIS generation, not the run.
        iterationRepeatRatio = 0;
        liveReasoningChars = 0;
        // A generation that has just STARTED is alive even before its first token — on this
        // model time-to-first-token alone is around a minute.
        //
        // ONLY on the streaming path. The whole justification for recency is that the stream
        // can see the model working; plain complete() reports nothing until it returns, so
        // there "started recently" would mean "alive" for as long as it hung. Where there is
        // no visibility the deadline stays the authority, exactly as before.
        streamInFlight = Boolean(provider.completeViaStream);
        lastStreamProgressAt = Date.now();
        lastHeartbeatChars = 0;
        const modelCallStartedAt = Date.now();
        const callOptions: CompletionCallOptions = {
          toolChoice: callToolChoice,
          // "none" on this loop has exactly three producers — the final iteration, the
          // time-critical nudge and the loop-stop — and all three are the same forced
          // "answer from what you already gathered" shape as the synthesis passes. Nothing
          // is left to deliberate about, so the call runs under SYNTHESIS_CALL_CONTROLS
          // (thinking off, past a graded pin) rather than the worker's own controls, which
          // put 824 s across five prose-only calls with ~20 % of it answer. A tool-using
          // iteration is untouched: no `controls` key at all means "no opinion".
          // Where the level stands in the prompt (Qwen4's first line, gpt-oss), a thinking run
          // has its whole conversation read again for this one call. Whether that or thinking on
          // costs more there has not been measured.
          ...(callToolChoice === "none" ? { controls: SYNTHESIS_CALL_CONTROLS } : {}),
          // Cheap observation so the loop threshold can be fitted from real runs
          // instead of guessed. A number per chunk, never the reasoning text.
          onProgress: (p) => {
            iterationRepeatRatio = p.reasoningRepeatRatio;
            liveReasoningChars = p.reasoningChars;
            liveLoopSuspected = p.reasoningLoopDetected;
            lastStreamProgressAt = Date.now();
            // THE PARENT CANNOT HEAR A CHILD THAT ONLY SPEAKS BETWEEN ITERATIONS.
            //
            // Progress events are emitted once per ITERATION, so a delegate inside one
            // long generation is silent for as long as that generation runs. Validation
            // run 4 spent thirteen minutes composing a single fill, and the orchestrator
            // — whose own deadline defers on exactly this signal — saw nothing at all and
            // concluded, correctly on the evidence it had, that the run was dead.
            //
            // Every layer that defers to liveness needs the heartbeat, not just this one.
            // Sampled rather than per-chunk: a token-rate beat would be thousands of
            // events per generation for a question answered just as well by one every
            // few seconds.
            if (p.reasoningChars - lastHeartbeatChars >= STREAM_HEARTBEAT_CHARS) {
              lastHeartbeatChars = p.reasoningChars;
              opts.onProgress?.({
                agentName: opts.agentName,
                kind: "thinking",
                iteration: iterations + 1,
                activity: "composing",
                chars: p.reasoningChars,
                summary: `${opts.agentName} is composing (${p.reasoningChars.toLocaleString("en-US")} chars).`,
              });
            }
          },
          // The operator's unbounded grant, readable from INSIDE the provider while
          // the stream is still running. A callback, not a boolean: the grant
          // routinely lands mid-generation (that is when the dock asks), and the
          // provider consults it only at the instant its burn guard would fire.
          // Both scopes count (isUnbounded reads the run's own grant and its turn's),
          // the same reader this loop's own escape hatches use.
          isUnbounded: () => longRunningGenerationManager.isUnbounded(subSessionId),
        };
        const callModel = async (): Promise<LLMResponse> => (provider.completeViaStream
          ? provider.completeViaStream(messages, effectiveTools, llmSignal, callOptions)
          : provider.complete(messages, effectiveTools, llmSignal, callOptions));
        response = drivenStep
          ? drivenStepResponse(drivenStep)
          // Asked about an answer it had finished, the run needs no call to end: out of time, or when the call fails, it
          // has said nothing, and that answer goes out below like any other. A person's Stop is not such an end.
          : draftStands() && (turnTimeoutReached || answerIsDue())
            ? SAID_NOTHING
            : await callModel().catch((err: unknown) => {
              if (!draftStands() || opts.signal?.aborted) throw err;
              log.warn({ err, agentName: opts.agentName }, "The call for the reply to a question about the run's answer failed: the answer goes out as it was");
              return SAID_NOTHING;
            });
        // WHAT ONE CALL COSTS HERE, observed rather than assumed. The synthesis reserve
        // below is a deadline promise — "leave enough time to write the answer" — and a
        // promise sized by a constant is only kept on a model as fast as the constant.
        slowestModelCallMs = Math.max(slowestModelCallMs, Date.now() - modelCallStartedAt);
        // The stream is done; from here until the next one starts there is no generation
        // to be alive, so recency must stop voting. Without this a run that finished its
        // last completion would defer its deadline forever on a stale timestamp.
        //
        // THE CHAR COUNT IS THE SAME KIND OF STALENESS. `liveReasoningChars` answers "has
        // THIS generation said a lot yet", and shouldDeferDeadline's first arm returns true
        // on it without consulting recency — so leaving the finished generation's total
        // standing made every later check defer on a run with no generation at all. That
        // suppressed the E18 wrap-up nudge (evaluated at the TOP of the next iteration,
        // before the reset at the stream call below) for the whole rest of the run, and let
        // a run wedged in a non-returning tool call re-arm its hard deadline forever.
        streamInFlight = false;
        liveReasoningChars = 0;
        liveLoopSuspected = false;
      } catch (err) {
        streamInFlight = false;
        liveReasoningChars = 0;
        liveLoopSuspected = false;
        if (opts.signal?.aborted) {
          const interruptedOutcome = cutOffOutcome();
          recordOutcome({
            ts: new Date().toISOString(),
            agent: opts.agentName,
            task: opts.task.slice(0, 200),
            outcome: interruptedOutcome,
            iterations,
            totalTokens: usage.totalTokens,
            durationMs: Date.now() - runStartedAt,
            timeoutMs: turnTimeoutMs,
            error: "cancelled",
          });
          const output = buildScaffold({
            agentName: opts.agentName,
            reason: "was cancelled",
            swarmState: toolContext.swarmState,
            toolNames,
            toolCount,
            iterations,
            artifacts,
            evidenceSnippets: recentEvidenceSnippets,
            primaryDelegationBody: currentPrimaryDelegationBody(),
            mutatedFileLines: currentMutatedFileLines(),
          });
          const stats = buildStats("cancelled", interruptedOutcome);
          logSubAgentCompletionAudit(stats, output, { cancelled: true }, "warn");
          return withArtifacts({
            output,
            stats,
          });
        }
        // The TURN DEADLINE aborted the in-flight completion (not the operator).
        // Take the same route the between-iterations latch takes above so the run
        // still gets its synthesis pass and its evidence relay, instead of being
        // reported as a generic "Sub-agent LLM call failed".
        //
        // Reached only when the provider's salvage found NOTHING to keep (the
        // deadline landed during prefill). When the model had already produced
        // content or a tool call, completeViaStream returns normally with
        // finishReason "length" and the existing latch handles the wind-down.
        //
        // Escape hatch 3 (grant landed WHILE this completion was in flight — the
        // operator answered the dock in the moments after the timer fired): the grant
        // outranks the deadline here too. Re-arm and take another pass instead of
        // reporting a timeout the operator just waived. Bounded: `iterations` still
        // advances and the one-shot timer never re-arms, so this cannot spin.
        if (
          deadlineAc.signal.aborted
          && !opts.signal?.aborted
          && longRunningGenerationManager.isUnbounded(subSessionId)
          && !longRunningGenerationManager.isStopRequested(subSessionId)
        ) {
          turnTimeoutReached = false;
          rearmDeadlineForUnboundedGrant();
          logAudit("long_running_generation_auto_resolved", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            action: "deadline_abort_retried_under_unbounded_grant",
            turnTimeoutMs,
            elapsedMs: Date.now() - runStartedAt,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: "warn" });
          iterations++;
          continue;
        }
        if (deadlineAc.signal.aborted && turnTimeoutMs && !opts.signal?.aborted) {
          const synthesized = await attemptTimeoutSynthesis();
          if (synthesized) return synthesized;
          const interruptedOutcome = cutOffOutcome();
          recordOutcome({
            ts: new Date().toISOString(),
            agent: opts.agentName,
            task: opts.task.slice(0, 200),
            outcome: interruptedOutcome,
            iterations,
            totalTokens: usage.totalTokens,
            durationMs: Date.now() - runStartedAt,
            timeoutMs: turnTimeoutMs,
            error: `timeout (${turnTimeoutMs}ms) aborted the in-flight completion`,
          });
          const output = buildScaffold({
            agentName: opts.agentName,
            reason: `timed out after ${turnTimeoutMs}ms while a completion was still generating`,
            swarmState: toolContext.swarmState,
            toolNames,
            toolCount,
            iterations,
            artifacts,
            evidenceSnippets: resolveInterruptedEvidenceSnippets({ recentEvidenceSnippets, history, pageTextTool: isWebReachingToolName }),
            primaryDelegationBody: currentPrimaryDelegationBody(),
            mutatedFileLines: currentMutatedFileLines(),
          });
          const stats = buildStats("timeout", interruptedOutcome);
          logSubAgentCompletionAudit(
            stats,
            output,
            {
              timeoutMs: turnTimeoutMs,
              abortedInFlightCompletion: true,
              // The branch keys off "the deadline had fired", not off the identity of
              // the caught error — a provider failure that happened to land in the same
              // window is wound down here too. Record what actually threw so the audit
              // is never blind about which of the two it was.
              providerError: err instanceof Error ? err.message : String(err),
            },
            "warn",
          );
          return withArtifacts({ output, stats });
        }
        // A stalled/timed-out FINAL call after the deliverable already exists is
        // not a failed run — return the finished build instead of branding it
        // timeout/partial (audit 2445da2e).
        if (looksLikeTimeoutLikeError(err)) {
          const deterministicAfterStall = tryDeterministicArtifactCompletion("final_call_timeout");
          if (deterministicAfterStall) return deterministicAfterStall;
        }
        const interruptedOutcome = cutOffOutcome();
        if (looksLikeTimeoutLikeError(err) && interruptedOutcome === "partial") {
          log.warn({ err, agentName: opts.agentName }, "Sub-agent LLM call timed out after substantive work — returning partial recovered evidence");
          recordOutcome({
            ts: new Date().toISOString(),
            agent: opts.agentName,
            task: opts.task.slice(0, 200),
            outcome: interruptedOutcome,
            iterations,
            totalTokens: usage.totalTokens,
            durationMs: Date.now() - runStartedAt,
            timeoutMs: turnTimeoutMs,
            error: String(err).slice(0, 200),
          });
          const output = buildScaffold({
            agentName: opts.agentName,
            reason: "timed out while finalizing the answer after substantive work",
            swarmState: toolContext.swarmState,
            toolNames,
            toolCount,
            iterations,
            artifacts,
            evidenceSnippets: resolveInterruptedEvidenceSnippets({ recentEvidenceSnippets, history, pageTextTool: isWebReachingToolName }),
            primaryDelegationBody: currentPrimaryDelegationBody(),
            mutatedFileLines: currentMutatedFileLines(),
          });
          const stats = buildStats("timeout", interruptedOutcome);
          logSubAgentCompletionAudit(stats, output, {
            timeoutDuringFinalSynthesis: true,
            error: String(err).slice(0, 200),
          }, "warn");
          return withArtifacts({ output, stats });
        }
        log.error({ err, agentName: opts.agentName }, "Sub-agent LLM call failed");
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: "failure",
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
          error: String(err).slice(0, 200),
        });
        const output = `Sub-agent error: ${String(err)}`;
        const stats = buildStats("error");
        logSubAgentCompletionAudit(stats, output, { error: String(err).slice(0, 200) }, "warn");
        return withArtifacts({ output, stats });
      }

      usage.promptTokens += response.usage.promptTokens;
      usage.completionTokens += response.usage.completionTokens;
      usage.totalTokens += response.usage.totalTokens;
      // What this call left in the server's cache, for the head re-warm as the run ends. A step
      // laya-browser took in the model's place sent nothing.
      if (!drivenStep) headRewarm?.noteLoopCall(messages, effectiveTools, response.usage.promptTokens);

      // Surface the model's chain-of-thought for this iteration to the UI
      // (behind a debug toggle) and the audit log. This is exactly where the
      // qwen "burned 4096-6144 thinking tokens and stalled" pathology shows
      // up — making it visible is the whole point of capturing reasoning.
      // Feed the supervisor's shape counters. Both were already being measured here and
      // at three sibling sites, and consumed nowhere.
      const responseText = typeof response.content === "string" ? response.content : "";
      outputCharsTotal += responseText.length;
      // LOST TRACK: an assistant turn byte-identical to one an earlier iteration already
      // produced means the run is re-emitting, not advancing — the shape a loop takes when
      // it happens above the tool layer, where the per-tool guards cannot see it. The
      // substantive-output floor keeps short acknowledgements ("Done.", "OK") from tripping
      // it; the healthy reference run's 13 iterations were all distinct.
      if (!lrgOperatorStop && responseText.trim().length >= MIN_SUBSTANTIVE_OUTPUT_CHARS) {
        const outputSig = createHash("sha1").update(responseText.trim()).digest("hex").slice(0, 16);
        if (assistantOutputSigs.has(outputSig)) {
          windDownForSupervisor();
          logAudit("progress_verifier_intervened", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            trigger: "iteration",
            verdict: "looping",
            reason: "assistant output is identical to an earlier iteration — the run is re-emitting, not advancing",
            elapsedMs: Date.now() - runStartedAt,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: "warn" });
        } else {
          assistantOutputSigs.add(outputSig);
        }
      }
      if (response.reasoning && response.reasoning.trim()) {
        const reasoningText = response.reasoning.trim();
        reasoningCharsTotal += reasoningText.length;
        logAudit(
          "sub_agent_reasoning",
          {
            agentName: opts.agentName,
            iteration: iterations + 1,
            reasoningChars: reasoningText.length,
            // Preserve observability without persisting provider reasoning.
            reasoningCaptured: true,
            // The SHAPE of that reasoning as a single number. This is the corpus that
            // turns REASONING_LOOP_REPEAT_RATIO from a conservative guess into a fitted
            // threshold: pair it with this iteration's tool calls and a healthy-vs-stuck
            // distribution falls out of ordinary use, with no reasoning text stored.
            repeatRatio: Number(iterationRepeatRatio.toFixed(3)),
          },
          { sessionId: subSessionId, severity: "info" },
        );
      }

      // THE PROVIDER STOPPED A BURNING GENERATION MID-STREAM.
      //
      // This is the verdict the supervisor above would have reached had it been able to
      // see inside the call — it samples between iterations and on a timer that reads
      // counters only a RETURNED call updates, and the measured failure spent its whole
      // 20.7 minutes inside ONE stream, so the supervisor had nothing to read. The
      // provider now reaches the same conclusion from the deltas as they arrive and
      // salvages the partial; all that is left here is to decide what it MEANS.
      if (response.truncatedBy === "reasoning_burn") {
        reasoningBurns++;
        const burnReasoningChars = response.reasoning?.trim().length ?? 0;
        // CORRECT THE MODEL BEFORE KILLING THE RUN.
        //
        // The first burn used to be fatal, and run dfe964f3 is what that cost: wound down
        // at iteration 1 of 14, thirteen iterations unused, and the swarm re-dispatched the
        // byte-identical task to the next-ranked agent, which began burning the same way.
        // Nobody had told the model anything. A burn is a recoverable mistake — the model
        // tried to compose a whole artifact in its head — and the one thing never tried was
        // saying so and asking for a single small action.
        //
        // Bounded three ways, so this cannot become the spin it is correcting: the counter
        // is per-run and the SECOND burn falls through to the wind-down below; an operator
        // stop or cancellation is honoured first, so this can never resurrect a run a human
        // ended; and the corrective turn consumes an iteration like any other, so the
        // iteration cap still terminates the loop.
        const iterationsRemain = iterations + 1 < maxIterations;
        if (
          reasoningBurns < REASONING_BURN_RETRY_LIMIT
          && iterationsRemain
          && !lrgOperatorStop
          && !supervisorStop
          && !opts.signal?.aborted
          && !longRunningGenerationManager.isStopRequested(subSessionId)
        ) {
          // Alternation matters: this history feeds strict chat templates that reject two
          // consecutive user turns, so the cut-off assistant turn is recorded before the
          // correction. Its content is never empty for the same reason — a burn salvages
          // little or nothing, and an empty assistant turn is rejected by those templates too.
          const salvagedText = typeof response.content === "string" ? response.content.trim() : "";
          history.push({
            role: "assistant",
            content: salvagedText.length > 0
              ? salvagedText
              : "(this turn was cut off while planning — no action was taken)",
          });
          history.push({
            role: "user",
            content: buildReasoningBurnCorrection(burnReasoningChars, isStagedBuild && !assemblerBuild),
          });
          // Answer this burn once. Without the rebase the supervisor re-reads the same
          // 45,000 characters on its very next sample and winds the corrected run down
          // before it can obey — the correction would be live, green and inert.
          reasoningCharsBaseline = reasoningCharsTotal;
          logAudit("progress_verifier_intervened", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            trigger: "mid_stream",
            verdict: "burning",
            action: "corrected",
            reason: "the provider aborted an in-flight generation that was burning reasoning; "
              + "the run was given a corrective turn demanding one concrete tool call",
            elapsedMs: Date.now() - runStartedAt,
            // The supervisor's own counter (new results with the loop brake on), so every row of
            // this event type means the same thing by it.
            productiveToolCalls: sampleProgress().productiveToolCalls,
            mutatedPaths: mutatedWorkspacePaths.size,
            reasoningChars: burnReasoningChars,
            outputChars: outputCharsTotal,
            burnCount: reasoningBurns,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: "warn" });
          iterations++;
          continue;
        }
        // Out of corrections (or the run is already ending). Wind down and take the loop's
        // existing wind-down branch rather than falling through: a burn returns zero tool
        // calls, so the "no tool calls = final answer" path below would report a
        // 45,000-character monologue as the agent's ANSWER. `continue` puts the run through
        // attemptTimeoutSynthesis and the interrupted output builder — the same route a
        // deadline takes. Terminating by construction: the wind-down branch returns before
        // another completion is issued.
        windDownForSupervisor();
        logAudit("progress_verifier_intervened", {
          agentName: opts.agentName,
          runSessionId: subSessionId,
          trigger: "mid_stream",
          verdict: "burning",
          action: "wound_down",
          reason: "the provider aborted an in-flight generation that was burning reasoning "
            + "with no tool call and no answer text",
          elapsedMs: Date.now() - runStartedAt,
          productiveToolCalls: sampleProgress().productiveToolCalls,
          mutatedPaths: mutatedWorkspacePaths.size,
          reasoningChars: reasoningCharsTotal,
          outputChars: outputCharsTotal,
          burnCount: reasoningBurns,
          iterations,
        }, { sessionId: opts.parentSessionId, severity: "warn" });
        iterations++;
        continue;
      }

      // What it was about to do is not done any more, so its finished answer goes out.
      if (turnTimeoutReached && draftStands() && response.tool_calls.length > 0) response = SAID_NOTHING;
      if (turnTimeoutReached && turnTimeoutMs && response.tool_calls.length > 0) {
        const synthesized = await attemptTimeoutSynthesis();
        if (synthesized) {
          return synthesized;
        }
        const interruptedOutcome = cutOffOutcome();
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: interruptedOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
          error: `timeout (${turnTimeoutMs}ms) reached before starting another tool run`,
        });
        const output = buildScaffold({
          agentName: opts.agentName,
          reason: `timed out after ${turnTimeoutMs}ms before starting another tool run`,
          swarmState: toolContext.swarmState,
          toolNames,
          toolCount,
          iterations,
          artifacts,
          evidenceSnippets: resolveInterruptedEvidenceSnippets({ recentEvidenceSnippets, history, pageTextTool: isWebReachingToolName }),
          primaryDelegationBody: currentPrimaryDelegationBody(),
          mutatedFileLines: currentMutatedFileLines(),
        });
        const stats = buildStats("timeout", interruptedOutcome);
        logSubAgentCompletionAudit(stats, output, { timeoutMs: turnTimeoutMs, stopAfterCurrentOperation: true, operatorStopped: lrgOperatorStop }, lrgOperatorStop ? "info" : "warn");
        return withArtifacts({ output, stats });
      }

      // Under tool_choice "none" a tool_call is dropped here, never executed — after the
      // wind-down branch above, which reads one as "the model was still trying to work" and
      // only ever returns. Nothing between the call and this line runs a tool.
      if (callToolChoice === "none") response = discardToolCallsUnderToolChoiceNone(response);

      // No tool calls — final answer
      if (response.tool_calls.length === 0) {
        // AN ANSWER THE OUTPUT CAP CUT IS NOT FINISHED (agent/answer-continuation.ts).
        //
        // On a thinking model the reasoning and the answer share max_tokens, so a long answer
        // can stop mid-word with finishReason "length". The turn runtime continues the main
        // assistant's answer; this run's answer went to the coordinator cut, and a relayed one
        // to the person (a downstream fork, 2026-12-04: a patient history ended "auf W"). Continued
        // here before any check below reads it, at most SUB_AGENT_ANSWER_CONTINUATIONS times,
        // thinking off (the plan is made; only the rest of the text is missing), with the
        // run's own signal so the deadline still holds. A deadline, transport or reasoning-burn
        // cut is marked by the provider and never continued (cutByOutputCap).
        if (cutByOutputCap(response) && !lrgOperatorStop && !supervisorStop && !opts.signal?.aborted) {
          const continued = await continueCutAnswer({
            response,
            messagesFor: (partial) => composeSubAgentMessages(
              systemPrompt,
              [...history, { role: "assistant", content: partial }],
              [CONTINUE_CUT_ANSWER_INSTRUCTION],
            ),
            call: (messages) => completeWithoutTools(synthProvider, messages, llmSignal),
            maxAttempts: SUB_AGENT_ANSWER_CONTINUATIONS,
            stopped: () =>
              turnTimeoutReached
              || lrgOperatorStop
              || supervisorStop
              || Boolean(opts.signal?.aborted)
              || Boolean(llmSignal?.aborted)
              || longRunningGenerationManager.isStopRequested(subSessionId),
          });
          if (continued.calls > 0) {
            usage.promptTokens += continued.usage.promptTokens;
            usage.completionTokens += continued.usage.completionTokens;
            usage.totalTokens += continued.usage.totalTokens;
            response = continued.response;
          }
          logAudit("sub_agent_answer_continued", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            calls: continued.calls,
            end: continued.end,
            answerChars: response.content?.length ?? 0,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: continued.end === "complete" ? "info" : "warn" });
        }

        // THE REPLY TO ONE OF THE THREE QUESTIONS BELOW (agent/answer-question.ts). Read before anything else looks at the
        // answer: the word that keeps a draft would become the draft of the next question.
        if (askedAbout !== null) response = { ...response, content: answerAfterQuestion(response) };
        // A question is worth its call only where the run can still act on it: with a pass left in which it may call a tool (the
        // last one may not, once a tool has run) beside the one for its answer, and with the time for both.
        const canBeAsked = callToolChoice === "auto"
          && iterations + (toolCount > 0 ? 2 : 1) < maxIterations
          && !turnTimeoutReached
          && !answerIsDue()
          && !lrgOperatorStop
          && !supervisorStop
          && !opts.signal?.aborted
          && !longRunningGenerationManager.isStopRequested(subSessionId);

        // AN ANNOUNCEMENT IS NOT A DELIVERABLE WHILE THE ARTIFACT IS STILL UNFINISHED.
        //
        // Run db88fa5b ended here, and it is the clearest failure measured so far. web_coder
        // had used 8 of 14 iterations and 13 tool calls; its ninth turn returned exactly one
        // sentence — "Now I'll fill the styles stub with the full CSS subsystem (board 3D
        // scene, cells, panels, overlays)." — with no tool call. That is a model saying what
        // it is ABOUT to do. The loop read "no tool calls = final answer", ended the run with
        // six iterations unused, and the user was handed a scaffold plus a status report.
        //
        // The empty-response rescue below does not catch it: the response is not empty, it is
        // an intention. The distinguishing evidence is not in the text (that would be a
        // phrase-matching heuristic, and models announce in every language) — it is on disk:
        // markers this build left behind mean the artifact it was asked for is demonstrably
        // unfinished, whatever the turn says. So we do not accept the turn, we hand it back.
        //
        // Bounded exactly like the burn correction: iterations must remain, an operator stop
        // or cancellation wins first, and after ANNOUNCEMENT_NUDGE_LIMIT the run is allowed to
        // end so a model that will not act cannot spin to the iteration cap.
        if (
          isStagedBuild
          && announcementNudges < ANNOUNCEMENT_NUDGE_LIMIT
          && iterations + 1 < maxIterations
          && !lrgOperatorStop
          && !supervisorStop
          && !opts.signal?.aborted
          && !longRunningGenerationManager.isStopRequested(subSessionId)
        ) {
          const remaining = findUnfilledStubFiles(opts.workspacePath, resumeScope);
          if (remaining.count > 0) {
            announcementNudges++;
            const announced = normalizeSubAgentOutput(response.content).trim();
            history.push({
              role: "assistant",
              content: announced.length > 0 ? announced : "(no action taken)",
            });
            history.push({
              role: "user",
              content: [
                `YOU DESCRIBED THE NEXT STEP BUT DID NOT TAKE IT — and the artifact is not finished.`,
                `${remaining.count} ${UNFINISHED_STUB_MARKER} marker(s) are still on disk in: ${remaining.files.slice(0, 4).join(", ")}.`,
                `Saying what you are about to do is not doing it, and this run does not end while those markers remain.`,
                `Your next message must be an edit_file call replacing ONE of those marker lines with that subsystem's complete code — that line as old_string. No preamble, no plan, just the call.`,
                `You have ${maxIterations - iterations - 1} iteration(s) left; several edit_file calls in one turn is the fastest way through.`,
              ].join("\n"),
            });
            logAudit("progress_verifier_intervened", {
              agentName: opts.agentName,
              runSessionId: subSessionId,
              trigger: "iteration",
              verdict: "announced_without_acting",
              action: "corrected",
              reason: "the run returned an intention with no tool call while unfilled markers remained on disk",
              unfilledMarkers: remaining.count,
              markerFiles: remaining.files.slice(0, 4),
              nudgeCount: announcementNudges,
              iterations,
            }, { sessionId: opts.parentSessionId, severity: "warn" });
            iterations++;
            continue;
          }
        }

        // A FILE WAS ASKED FOR AND NONE WAS MADE. The staged-build check above needs stub markers
        // on disk; a single-call deliverable has none. Session b0a37996: image_creator was
        // delegated "put a flower in the person's left hand" with deliverable "file", read the
        // picture, answered "I'll use generate_image with baseImage on the balanced engine …"
        // and stopped — an intention, no call, no file — and the plan counted the step done.
        // The evidence is structural, not the wording: the delegator declared a file, and this
        // run has produced no artifact and written nothing. Handed back once; a run that then
        // says why it cannot make the file ends with that answer.
        //
        // One that worked on another machine may have made it there, and told to make the call it
        // would type the line a second time: it is asked which it is, and so is one that only took a
        // picture of its browser (agent/answer-question.ts). Without such a declaration they are
        // asked when their answer says that a file was made: nobody after them can tell. An agent
        // that holds no tool to make a file here has nothing to add.
        // One whose command may have written what its answer speaks of is not asked without a declaration. Nor is one asked
        // whose file the person did not want, or whose only work on another machine they declined: it would look for a way round
        // their no.
        const asksForFile = opts.deliverable === "file";
        const mayBeElsewhere = workedElsewhere || screenshots.length > 0;
        if (
          fileDeliverableNudges < FILE_DELIVERABLE_NUDGE_LIMIT
          && madeNoFile()
          && !fileWasDeclined() && (workedElsewhere || !wasDeclined(OTHER_MACHINE_WRITING_TOOLS))
          && (asksForFile
            ? canMakeFiles() || !workedElsewhere
            : canMakeFiles() && mayBeElsewhere && !commandMayHaveWritten && claimsWrittenFile(normalizeSubAgentOutput(response.content)))
          && canBeAsked
        ) {
          fileDeliverableNudges++;
          const said: string = normalizeSubAgentOutput(response.content).trim();
          if (mayBeElsewhere) {
            askedForFile = true;
            askedAbout = { draft: said, about: "file", done: () => !madeNoFile() };
          }
          history.push({ role: "assistant", content: said.length > 0 ? said : "(no action taken)" });
          const failedThere = workedElsewhere && !wentThroughThere;
          history.push({ role: "user", content: fileQuestion({
            asksForFile, workedElsewhere, pictures: screenshots.length, commandRan: commandMayHaveWritten, failedThere,
            declined: toolFailures.some((failure) => failure.declinedByUser === true),
          }) });
          logAudit("progress_verifier_intervened", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            trigger: "iteration",
            verdict: "file_deliverable_missing",
            action: "corrected",
            reason: `the run returned text with no tool call, ${asksForFile ? "the delegation declared a file" : "says that a file was made"}, and no file was made`,
            ...(workedElsewhere ? { workedElsewhere: true } : {}),
            ...(screenshots.length > 0 ? { pictures: screenshots.length } : {}),
            nudgeCount: fileDeliverableNudges,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: "warn" });
          iterations++;
          continue;
        }

        // NOTHING WAS CALLED, AND THE ANSWER SAYS WHY OR WHAT WAS DONE. A restart the person had asked for did not come: the agent
        // answered that computer_restart "is not available in this session", which it held, and tried nothing (2026-12-31). What
        // is on somebody's computer, or done there, nobody knows without a call, and a run that names its own tools speaks of
        // what they would do. So it is asked once, whichever tool the task needs, and an answer that needs none goes out as it is.
        // Not one that hands the task back for facts it cannot reach (OUT_OF_REACH_GUIDANCE) and names no tool: asked, the run
        // went looking for a train's departure with 18 commands on that computer, each of them a question to the person.
        if (toolCount === 0 && !callAsked && fileDeliverableNudges === 0 && canBeAsked) {
          const held = tools.map((tool) => tool.name), draft = normalizeSubAgentOutput(response.content).trim();
          const named = toolsNamedIn(draft, held);
          const onTheirComputer = parseFinalAnswerTag(draft)?.status !== "failure" && held.includes("computer_run_command") && namesLinkedComputer(opts.task, toolContext);
          if (named.length > 0 || onTheirComputer) {
            callAsked = true;
            askedAbout = { draft, about: "call", done: () => toolCount > 0 };
            history.push({ role: "assistant", content: draft }, { role: "user", content: callQuestion(named) });
            logAudit("progress_verifier_intervened", {
              agentName: opts.agentName,
              runSessionId: subSessionId,
              trigger: "iteration",
              verdict: "nothing_called",
              action: "corrected",
              reason: `the run answered without a single call, ${named.length > 0 ? "speaking of its own tools" : "on a linked computer"}`,
              iterations,
            }, { sessionId: opts.parentSessionId, severity: "warn" });
            iterations++;
            continue;
          }
        }

        // A TABLE READ ACROSS PAGES IS COMPUTED, NOT COUNTED BY EYE. In the E2E run of 2026-10-22
        // browser_agent read a three-page catalogue, never called web_table, and answered "7
        // Artikel unter 50 €" beside a list of eight; in another run it summed seven of the eight.
        // Its prompt already says to compute such figures with the table tool; nothing in the run
        // held it to that. Whether the answer states a count or a total is in its words, in any
        // language, so the model decides: the run saw a table on two or more pages, has web_table,
        // has not had it read every one of them, and is asked once to compute what its answer
        // states over those rows, or to keep the answer (KEEP), which then stands as it was
        // written. Every one: in the next run it called web_table on its own, for the minimum and
        // the maximum of the open tab, which showed page 3 of 3, and counted the rest by eye.
        if (
          !tableComputeAsked
          && tablePagesSeen.size >= 2
          && [...tablePagesSeen].some((page) => !tablePagesComputed.has(page))
          && tools.some((tool) => tool.name === "web_table")
          && !blockedToolReasons.has("web_table")
          && canBeAsked
        ) {
          const draft = normalizeSubAgentOutput(response.content).trim();
          if (draft.length > 0) {
            tableComputeAsked = true;
            const computed = tablePagesComputed.size;
            askedAbout = { draft, about: "table", done: () => tablePagesComputed.size > computed };
            const pages = [...tablePagesSeen];
            const uncovered = pages.filter((page) => !tablePagesComputed.has(page));
            history.push({ role: "assistant", content: draft });
            history.push({
              role: "user",
              content: [
                `You read a table on ${pages.length} pages (${pages.slice(0, 8).join(", ")}) and `
                  + (uncovered.length === pages.length
                    ? "computed nothing over its rows."
                    : `web_table read only ${pages.length - uncovered.length} of them, not ${uncovered.slice(0, 8).join(", ")}.`),
                "If your answer states a count, a total, an average, a minimum or a maximum over those rows, compute it now with one web_table call: url as the list of all those pages, the column, aggregates, and where for a filter. It reads the pages itself. Then answer with what it returned.",
                "If your answer states none of these, reply with just KEEP.",
              ].join("\n"),
            });
            logAudit("sub_agent_table_compute_nudged", {
              agentName: opts.agentName,
              runSessionId: subSessionId,
              pages: pages.length,
              iterations,
            }, { sessionId: opts.parentSessionId, severity: "info" });
            iterations++;
            continue;
          }
        }

        let result = normalizeSubAgentOutput(response.content);

        // THE LAST DELEGATION'S ANSWER, PASSED ON AS IT STANDS (agent/sub-agent-relay.ts). A
        // coordinator whose one specialist already answered the whole task replies with the
        // marker instead of writing that answer out again; the runtime puts the answer in its
        // place. When there is nothing to pass on (a fan-out, a failure or a partial came last) it
        // is asked once to write the answer itself; a second marker leaves the run without an
        // answer, which the empty-answer rescue below writes from the history.
        const relayRead = canRelayDelegation ? readRelayMarker(result) : { kind: "none" as const, text: result };
        if (relayRead.kind === "relay" && relayableDelegation) {
          logAudit("sub_agent_delegation_relayed", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            relayedAgent: relayableDelegation.agentName,
            answerChars: relayableDelegation.answer.length,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: "info" });
          result = relayableDelegation.answer;
        } else if (relayRead.kind === "relay") {
          if (
            !relayCorrected
            && iterations + 1 < maxIterations
            && !lrgOperatorStop
            && !supervisorStop
            && !opts.signal?.aborted
            && !longRunningGenerationManager.isStopRequested(subSessionId)
          ) {
            relayCorrected = true;
            history.push({ role: "assistant", content: result });
            history.push({ role: "user", content: RELAY_UNAVAILABLE_CORRECTION });
            logAudit("sub_agent_relay_refused", {
              agentName: opts.agentName,
              runSessionId: subSessionId,
              iterations,
            }, { sessionId: opts.parentSessionId, severity: "info" });
            iterations++;
            continue;
          }
          result = relayRead.text.length > 0 ? relayRead.text : NO_FINAL_RESPONSE;
        } else if (relayRead.kind === "own") {
          result = relayRead.text;
        }

        // Recovery: if the agent used tools (gathered real content) but returned
        // an empty final response, force one synthesis pass so the fetched data
        // isn't lost.  This catches a common Qwen pattern where the model emits
        // tool calls on every iteration then returns content: "" on the last.
        const emptyAfterWork = result === "Sub-agent produced no final response." && toolCount > 0;
        if (emptyAfterWork && !signal?.aborted) {
          log.warn(
            { agentName: opts.agentName, iterations, toolCalls: toolCount },
            "Sub-agent returned empty response after tool use — forcing synthesis pass",
          );
          try {
            // synthProvider (see rescueSanitizedEmptyResult): forced answer from history,
            // thinking off — the worker's pin is what produced the empty response.
            const rescueResponse = await runSynthesisCompletion(
              forcedAnswerMessages(
                "You returned an empty response but you have already gathered content from previous tool calls. " +
                "Tool calls are disabled for this reply. " +
                "Produce your COMPLETE final answer now. Include ALL content you retrieved — URLs, facts, and extracts. " +
                "Your response is the ONLY output the coordinator will receive from you.",
              ),
              signal,
            );
            usage.promptTokens += rescueResponse.usage.promptTokens;
            usage.completionTokens += rescueResponse.usage.completionTokens;
            usage.totalTokens += rescueResponse.usage.totalTokens;
            const rescued = normalizeSubAgentOutput(rescueResponse.content);
            if (rescued !== "Sub-agent produced no final response.") {
              result = rescued;
              log.info(
                { agentName: opts.agentName, rescuedLength: result.length },
                "Empty-response synthesis rescue succeeded",
              );
            }
          } catch (rescueErr) {
            log.warn({ rescueErr, agentName: opts.agentName }, "Empty-response synthesis rescue failed");
          }
        }

        result = await rescueSanitizedEmptyResult(result);
        const recovered = recoverNoResponseAfterSubstantiveWork(result);
        result = recovered.result;
        result = maybePreferWorkflowOutput(result, workflowPassthroughOutput, toolNames);
        const truncationRecovered = recoverHallucinatedTruncationAfterSubstantiveWork(result);
        result = truncationRecovered.result;
        // E2E 2026-10-07 ended here: "8.393" and "7.597.648.268" after seven sandbox runs that failed
        // or printed nothing. A recovered scaffold is the runtime's own account, whose evidence lines
        // buildScaffold masked as it built them.
        if (!recovered.forcedOutcome && !truncationRecovered.forcedOutcome) {
          result = quarantineUnobservedFigures(result, "final_answer");
        }

        // A weekday named beside a date is checked against the calendar (agent/weekday-check.ts):
        // a specialist's "Donnerstag, den 13. November" on a Friday reached the user word for word.
        const weekdays = correctWeekdays(result, new Date(), currentRequestContext()?.userTimeZone);
        if (weekdays.corrections.length > 0) {
          result = weekdays.text;
          logAudit(
            "guardrail_flagged",
            { type: "weekday_corrected", agentName: opts.agentName, corrections: weekdays.corrections.slice(0, 5) },
            { sessionId: subSessionId, severity: "info" },
          );
        }

        // Scan for secrets before returning to parent session
        const outputScan = scanOutput(result);
        if (!outputScan.safe && outputScan.redacted) {
          logAudit(
            "output_redacted",
            { agentName: opts.agentName, types: outputScan.detectedTypes },
            { sessionId: subSessionId, severity: "warn" }
          );
          result = outputScan.redacted;
        }

        // SHADOW: flag a commit/tag hash or URL this answer states that no input backed, when the
        // run held consequential tools and none of them succeeded. Audit only.
        shadowUnbackedActionClaim(result);

        const semanticOutcome: SubAgentOutcome = recovered.forcedOutcome
          ?? truncationRecovered.forcedOutcome
          ?? completedRunOutcome(result);
        const stats = buildStats("completed", semanticOutcome);
        const suspicious = rejectSuspiciousNoToolOutput(
          opts,
          stats,
          result,
          turnTimeoutMs,
          runStartedAt,
          { availableTools: agentCfg.tools, artifactCount: artifacts.length },
        );
        if (suspicious) {
          return suspicious;
        }

        // THE ARITHMETIC CHECK (orchestration.subAgentArithmeticCheck, agent/arithmetic-check.ts).
        // E2E 2026-10-09: browser_agent wrote "17 + 9 + … + 73 = **609**", 18 terms that come to 604,
        // and a single delegation's long answer is relayed verbatim, so the check sits here, on the
        // text the run would return: after the mask and the redaction above. "shadow" (the default)
        // writes one audit row and changes nothing. "nudge" sends the run back once, holding this
        // answer, under every guard the row's skipReason names: no second nudge, an "auto" call with
        // room left for the variant, no stop, no figures the provenance mask is checking (the nudge
        // would hand the model's own figures to observedFigureKeys), and a real answer.
        const correctiveAnswer = arithmeticHold.answer !== undefined && !arithmeticHold.settled;
        if (correctiveAnswer) {
          // The answer to the nudge replaces the held one only when it is a real answer. An empty
          // or recovered one ends the run here, and the wrapper returns the held answer instead.
          if (result === "Sub-agent produced no final response." || recovered.forcedOutcome || truncationRecovered.forcedOutcome) {
            return withArtifacts({ output: result, stats });
          }
          arithmeticHold.settled = true;
        }
        const arithmeticMode = getConfig().orchestration?.subAgentArithmeticCheck ?? "shadow";
        const mismatch = arithmeticMode === "off" ? undefined : findArithmeticMismatches(result)[0];
        if (mismatch) {
          const holdsWebTable = (effectiveToolNames ?? tools.map((tool) => tool.name)).includes("web_table");
          const webTableCap = resolveSubAgentToolCap("web_table", isCoordinatorAgent);
          const webTableUsable = holdsWebTable && !blockedToolReasons.has("web_table") && !sufficiencyToolsStripped
            && (webTableCap === undefined || (perToolCallCount.get("web_table") ?? 0) < webTableCap);
          // Variant A needs a tool call and an answer, variant B an answer.
          const variant: "A" | "B" | null = webTableUsable && iterations + 2 < maxIterations ? "A"
            : iterations + 1 < maxIterations ? "B" : null;
          // Today a call goes out under tool_choice "none" only when the time budget is critical
          // (caught the line before) or on the last iteration (variant is null), so the
          // callToolChoice test decides nothing alone; it keeps any later "none" path from nudging.
          const skipReason = arithmeticMode === "shadow" ? "shadow"
            : correctiveAnswer ? "already_nudged"
            : timeBudgetCritical ? "time_critical"
            : callToolChoice !== "auto" || variant === null ? "no_iterations"
            : lrgOperatorStop || supervisorStop || signal?.aborted || longRunningGenerationManager.isStopRequested(subSessionId) ? "stopped"
            : tracksFigures && noExecutionCompleted(executionRecord) ? "figures_unverified"
            : recovered.forcedOutcome || truncationRecovered.forcedOutcome ? "forced_outcome"
            : undefined;
          logAudit("guardrail_flagged", {
            type: "sub_agent_arithmetic_mismatch",
            agentName: opts.agentName,
            mode: arithmeticMode,
            stated: mismatch.stated,
            computed: mismatch.computed,
            terms: mismatch.terms.length,
            excerpt: mismatch.excerpt,
            holdsWebTable,
            nudged: skipReason === undefined,
            ...(skipReason !== undefined ? { skipReason } : {}),
            ...(correctiveAnswer ? { secondMismatch: true } : {}),
          }, { sessionId: subSessionId, severity: "warn" });
          if (skipReason === undefined) {
            arithmeticHold.answer = withArtifacts({ output: result, stats });
            history.push({ role: "assistant", content: result });
            history.push({ role: "user", content: arithmeticNudgeText(mismatch, variant === "A") });
            iterations++;
            continue;
          }
        }

        // THE MODEL DOES NOT CALCULATE (orchestration.calculationGuard, agent/calculation-guard.ts). A
        // run that holds the calculation service answers with figures it received nowhere: sent back
        // once to run them when the judge reads a worked-out one among them, under the guards of the
        // arithmetic nudge above, whose hold it shares: a run that then ends without a real answer
        // returns this one. The calculator is not judged; every figure of its answer has to come from
        // a run. A run whose code never completed is the provenance mask's.
        if (
          getConfig().orchestration?.calculationGuard === true
          && !calculationNudged
          && !correctiveAnswer
          && iterations + 2 < maxIterations
          && callToolChoice === "auto"
          && !timeBudgetCritical
          && !lrgOperatorStop && !supervisorStop && !signal?.aborted && !longRunningGenerationManager.isStopRequested(subSessionId)
          && !recovered.forcedOutcome && !truncationRecovered.forcedOutcome
          && result !== "Sub-agent produced no final response."
          && !noExecutionCompleted(executionRecord)
          && calculationServiceConnected()
          && !blockedToolReasons.has(CALCULATION_TOOL) && !sufficiencyToolsStripped
          && ledger
        ) {
          absorbNewHistory();
          const quoted = [...quotedCodeSpans(result), ...writtenFileNameSpans(result)];
          const figures = ledger.unaccounted(result, quoted);
          const calculated = figures.length > 0 && (opts.agentName === CALCULATOR_AGENT
            || await judgeCalculatedDraft(
              getChatProviderForTier("routing"),
              { request: sanitizedTask, draft: result, figures },
              { sessionId: subSessionId, ...(signal ? { signal } : {}) },
            ).catch(() => undefined) === true);
          // The calculator has run: a figure of its own beside the result is a remark, and one short function
          // works them out (calculation-recheck.ts). A round of its own for one took 35 to 55 s (live, 2026-12-22).
          const recheck = calculated && opts.agentName === CALCULATOR_AGENT && executionRecord.succeededWithOutput > 0
            ? await recheckFigures(
                getChatProviderForTier("routing"),
                calculationRunner(toolContext),
                {
                  // A value may stand only in the person's own words, of this turn or before it. The order's context
                  // is not handed over: it quotes the assistant's last answer.
                  request: [sanitizedTask, ...[opts.turnUserWords?.opening ?? "", ...addedByPerson(opts.turnUserWords)].filter((words) => words && !sanitizedTask.includes(words))].join("\n\n"),
                  ...opts.turnUserWords?.given?.(),
                  answer: result,
                  // Without the failed runs: a failed check names the value it refuted.
                  known: history.flatMap((message) => (message.role === "tool" && typeof message.content === "string" && !/^Error:/i.test(unframeUntrusted(message.content)) ? [message.content] : [])).join("\n\n"),
                  ledger,
                  skip: quoted,
                },
                signal ? { signal } : {},
              ).catch(() => undefined)
            : undefined;
          if (recheck?.left.length === 0) {
            logAudit("guardrail_flagged", {
              type: "figures_beside_calculation",
              agentName: opts.agentName,
              figures: figures.length,
              settled: true,
              confirmed: recheck.confirmed.length,
              assumed: recheck.assumed.length,
            }, { sessionId: subSessionId, severity: "info" });
          } else if (calculated) {
            calculationNudged = true;
            logAudit("guardrail_flagged", {
              type: "sub_agent_calculated_in_head",
              agentName: opts.agentName,
              figures: figures.length,
              executions: executionRecord.attempted,
            }, { sessionId: subSessionId, severity: "info" });
            arithmeticHold.answer = withArtifacts({ output: result, stats });
            history.push({ role: "assistant", content: result });
            const holdsWebTable = (effectiveToolNames ?? tools.map((tool) => tool.name)).includes("web_table");
            history.push({ role: "user", content: holdsWebTable ? `${CALCULATION_NUDGE} ${WEB_TABLE_FIRST}` : CALCULATION_NUDGE });
            iterations++;
            continue;
          }
        }

        history.push({ role: "assistant", content: result });
        browserDecider?.noteFinalAnswer();

        // ONE ORDERING FOR EVERY TERMINAL PATH: findings first, completion row last.
        // The max-iterations path already joins before its completion row; without this the
        // final-answer path logged sub_agent_completed first and the shared_finding_auto rows
        // landed after it, in the run's `finally`. Per-run analysis windows rows UP TO
        // sub_agent_completed (the pattern the perf audits use), so those findings silently
        // vanished from exactly the runs that succeeded. Costs no latency the `finally` would
        // not have paid anyway: the result is already computed here.
        await joinPendingShares();

        logSubAgentCompletionAudit(
          stats,
          result,
          adaptiveTimeout ? {
            adaptiveTimeoutMs: adaptiveTimeout.timeoutMs,
            adaptiveTimeoutBaselineMs: adaptiveTimeout.baselineMs,
            adaptiveTimeoutSamples: adaptiveTimeout.sampleSize,
          } : {},
          semanticOutcome === "success" ? "info" : "warn",
        );

        // Detect likely failure patterns from the output text
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: semanticOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
        });

        log.info({ agentName: opts.agentName, iterations }, "Sub-agent completed");
        sayCompleted(`Completed delegated work in ${opts.agentName}.`);
        return withArtifacts({ output: result, stats });
      }

      // Process tool calls — repair any mangled tool names first
      for (const tc of response.tool_calls) normalizeToolCall(tc);
      // Force-real-research (orchestration.subAgentPreEvidenceResearchForce, default off): the
      // de-lex hardwired the old sourceSensitiveTask gate off, so an evidence-starved research
      // sub-agent could answer from training memory. Re-arm on the STRUCTURAL evidence-starvation
      // signals already here + a CAPABILITY check (the sub-agent actually holds web/research tools),
      // so a write-only renderer is never forced to research and no keyword classification is used.
      const subAgentHasResearchTools = (effectiveToolNames ?? []).some(
        (n) => n === "web_search" || n === "web_fetch" || n === "url_inspect" || n.startsWith("browser_"),
      );
      if (
        getConfig().orchestration?.subAgentPreEvidenceResearchForce === true
        && subAgentHasResearchTools
        && cumulativeUsefulEvidenceBytes < 120
        && substantiveEvidenceCount === 0
        && !shareFindinCalledThisRun
      ) {
        for (const tc of response.tool_calls) {
          enforceSourceSensitivePreEvidenceDelegation(tc, sanitizedTask, subSessionId, opts.agentName);
        }
      }
      if (requiredResearchFallbackRoute) {
        for (const tc of response.tool_calls) {
          enforceSubAgentRequiredResearchFallbackRouteOnToolCall(tc, requiredResearchFallbackRoute, subSessionId, opts.agentName);
        }
      }

      if (response.tool_calls.length > 0 && response.content?.trim()) {
        logAudit(
          "sub_agent_assistant_text_with_tool_calls_suppressed",
          {
            agentName: opts.agentName,
            contentChars: response.content.length,
            toolNames: response.tool_calls.map((toolCall) => toolCall.name),
            finishReason: response.finishReason,
          },
          { sessionId: subSessionId, severity: "warn" },
        );
        response = { ...response, content: null };
      }

      const assistantToolCalls = response.tool_calls.map(tc => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      }));

      history.push({
        role: "assistant",
        content: response.content,
        tool_calls: assistantToolCalls,
      });

      // laya-browser's view of the model's step, taken before the step changes the page.
      if (browserDecider && !drivenStep) await browserDecider.beforeModelActions(response.tool_calls, signal);

      const toolResults: LLMMessage[] = [];
      // Web pages, mail and MCP answers go into the history marked as data (guardrails/untrusted-content.ts);
      // framed here, where every answer of the iteration joins the history, replays included.
      const framesOutsideContent = untrustedFramingEnabled();
      // Which calls announced a start on the progress channel, and which announced an end.
      // See the sweep after the call loop: the two must match.
      const progressStarted = new Set<string>();
      const progressFinished = new Set<string>();
      let decisiveDirectRemoteToolResult: import("../tools/registry.js").ToolResult | null = null;
      let decisiveDirectRemoteToolName: string | null = null;
      let executedToolThisIteration = false;
      // Per tool that ran in this response: true once a call of it was a new success, false while one
      // failed and none was. Taken into perToolFailureCount behind the call loop.
      const toolOutcomesThisResponse = new Map<string, boolean>();
      // Per tool, how many of its calls in this response have failed since the last one that worked.
      const failuresInARow = new Map<string, number>();
      // The loop brake refused a call this iteration (see loopBrakeRefuses): when the blocked-
      // iteration stop fires on such an iteration, the brake is what ended the run.
      let refusedThisIteration = false;
      // Structural delegation-dead-end detection: a COORDINATOR sub-agent whose every
      // delegation this iteration FAILED (e.g. coordinator_recursion_blocked — every
      // candidate is itself a coordinator, so no leaf ran) re-fires varying tasks and
      // churns to the iteration cap. The main-orchestrator warden break (a5e3208) does not
      // reach here, and NO_PROGRESS_DELEGATION_FAILURE_RE only matches the per-agent-cap
      // text, not the recursion-block dead-end. Count these via the result METADATA
      // (delegationSucceeded === false), not an error-string regex, and feed the existing
      // consecutiveBlockedToolIterations break.
      let delegationCallsThisIteration = 0;
      let failedDelegationCallsThisIteration = 0;
      // Tool calls whose truncated write_file args were salvaged this iteration —
      // their success result gets the continue-with-append coaching appended.
      const salvagedTruncatedWriteTails = new Map<string, string>();

      // Delegation depth ceiling: a sub-agent at/over the configured nesting
      // depth must not delegate further — it gathers evidence with its own
      // tools and synthesizes. Bounds the tree so a complex task can't cascade
      // into a runaway fan-out. Computed once per iteration (depth is constant
      // for this run). The orchestrator (depth 0) runs in runtime.ts and is
      // unaffected; this only caps nesting below it.
      const currentDelegationDepth = delegationDepthFromSessionId(subSessionId);
      const maxDelegationDepth = effectiveOrchestration().maxDelegationDepth ?? 3;
      const delegationDepthExceeded = currentDelegationDepth >= maxDelegationDepth;

      // This response's network reads run side by side; the loop below still takes each result in
      // order, through every guard (prefetchParallelToolCalls).
      const prefetchedCalls = signal?.aborted ? new Map<string, PrefetchedToolCall>() : prefetchParallelToolCalls(
        response.tool_calls,
        (call) => !blockedToolReasons.has(call.name)
          && (!effectiveToolNames || effectiveToolNames.includes(call.name))
          && isToolAllowed(call.name)
          && !requiresApproval(call.name),
        (call) => executeTool(call.name, call.arguments, toolContext, { toolCallId: call.id }),
      );

      toolContext.modelResponse = response;
      for (const [toolCallIndex, tc] of response.tool_calls.entries()) {
        if (signal?.aborted) break;
        if (requiredResearchFallbackRoute && enforceSubAgentRequiredResearchFallbackRouteOnToolCall(tc, requiredResearchFallbackRoute, subSessionId, opts.agentName)) {
          const assistantToolCall = assistantToolCalls[toolCallIndex];
          if (assistantToolCall) {
            assistantToolCall.function.name = tc.name;
            assistantToolCall.function.arguments = JSON.stringify(tc.arguments);
          }
        }
        toolCount++;
        {
          // Every issued call, whatever happens to it below: the busy-stall rule's evidence.
          const issuedSig = JSON.stringify(tc.arguments ?? {});
          const issuedKey = `${tc.name}::${issuedSig}`;
          const tally = attemptsSinceProgress.get(issuedKey);
          if (tally) tally.count += 1;
          else attemptsSinceProgress.set(issuedKey, { tool: tc.name, argsSig: issuedSig, count: 1 });
        }

        if (tc.arguments && "_parse_error" in tc.arguments) {
          const rawArgs = String((tc.arguments as Record<string, unknown>)["_raw"] ?? "");
          // Truncated-giant-write salvage (audit 77944865): the model emitted a whole
          // large file as ONE write_file argument and the output limit cut it off.
          // Prompt-level chunking instructions failed twice on the slow local model,
          // so recover mechanically: write the salvaged first part and coach the model
          // to continue with mode:"append" — the truncation becomes forward progress
          // instead of "path is required" + zero bytes.
          // `_parse_error` means the arguments did not PARSE, not that they were
          // TRUNCATED, so the guard has to answer "was this CUT OFF?":
          //   - finishReason "length" / truncatedBy — the provider says so outright.
          //     (Every path that sets truncatedBy today also sets "length"; it is kept
          //     as the direct, self-describing signal rather than an inference.)
          //   - the size heuristic, restored but no longer BARE. With no output ceiling
          //     multi-KB write_file calls are normal, so "large" on its own would fire
          //     on essentially every big write and coach an append onto a complete file.
          //     Requiring the raw JSON to also be visibly UNTERMINATED (a cut stream
          //     stops mid-string; a complete-but-invalid object still closes its brace)
          //     keeps the case the provider flags miss entirely — a truncation that
          //     arrives with finishReason "stop", i.e. the non-streaming complete()
          //     path and Anthropic, which never sets truncatedBy — without the false
          //     positives that motivated dropping it.
          const rawArgsLookCutOff = rawArgs.length > 4_000 && !/\}$/.test(rawArgs.trimEnd());
          const looksTruncatedByOutputLimit =
            response.finishReason === "length"
            || response.truncatedBy !== undefined
            || rawArgsLookCutOff;
          const salvaged = tc.name === "write_file" && looksTruncatedByOutputLimit
            ? salvageTruncatedWriteFileArgs(rawArgs)
            : null;
          if (salvaged) {
            tc.arguments = { path: salvaged.path, ...(salvaged.mode ? { mode: salvaged.mode } : {}), content: salvaged.content };
            salvagedTruncatedWriteTails.set(tc.id, salvaged.content.slice(-120));
            logAudit("sub_agent_tool_call", {
              agentName: opts.agentName,
              tool: tc.name,
              phase: "recovered",
              reason: "truncated_write_args_salvaged",
              toolCallId: tc.id,
              salvagedChars: salvaged.content.length,
              path: salvaged.path,
            }, { sessionId: subSessionId, severity: "warn" });
            // Fall through to normal execution with the salvaged arguments.
          } else {
            const truncatedWriteCoaching = tc.name === "write_file" && looksTruncatedByOutputLimit
              ? " Your write_file arguments were CUT OFF by the output limit — the call was too large to finish, and nothing was written. Do NOT retry the whole file in one call. Re-issue write_file with a SMALL first chunk — {\"path\": \"...\", \"mode\": \"create\", \"content\": <first small part>} with \"path\" as the FIRST property — then continue with {\"mode\": \"append\"} chunks until the file is complete."
              : " Do not retry this call with a large inline payload; answer from existing evidence or use a smaller valid tool call.";
            emitSubAgentToolAudit({
              agentName: opts.agentName,
              tool: tc.name,
              phase: "done",
              args: { _raw: rawArgs.slice(0, 200) },
              toolCallId: tc.id,
              errorText: `Malformed JSON arguments produced for tool '${tc.name}'.${truncatedWriteCoaching}`,
              skippedReason: "invalid_arguments",
            });
            toolResults.push({
              role: "tool",
              content: `Error: Could not parse arguments for tool '${tc.name}'.${truncatedWriteCoaching}`,
              tool_call_id: tc.id,
            });
            continue;
          }
        }
        // Whatever happens to the call below, its arguments are what the model claimed.
        recordOwnClaims(tc.name, tc.arguments);

        const priorApprovalFailure = approvalBlockedTools.get(tc.name);
        if (priorApprovalFailure) {
          const blockedMessage = buildApprovalRetryBlockedMessage(tc.name, priorApprovalFailure);
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: blockedMessage,
            skippedReason: "approval_gate_unresolved",
          });
          logAudit(
            "sub_agent_tool_blocked",
            { agentName: opts.agentName, tool: tc.name, reason: "approval_gate_unresolved" },
            { sessionId: subSessionId, severity: "warn" },
          );
          toolResults.push({
            role: "tool",
            content: blockedMessage,
            tool_call_id: tc.id,
          });
          continue;
        }

        // Backend-unreachable family breaker (see infraFailureStreaks above).
        const tcFamily = liveToolFamily(tc.name);
        const blockedFamilySig = tcFamily ? infraBlockedFamilies.get(tcFamily) : undefined;
        if (tcFamily && blockedFamilySig) {
          const blockedMessage = buildInfraFamilyBlockedMessage(tcFamily, blockedFamilySig);
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: blockedMessage,
            skippedReason: "backend_unreachable",
          });
          logAudit(
            "sub_agent_tool_blocked",
            { agentName: opts.agentName, tool: tc.name, reason: "backend_unreachable", signature: blockedFamilySig },
            { sessionId: subSessionId, severity: "warn" },
          );
          toolResults.push({
            role: "tool",
            content: blockedMessage,
            tool_call_id: tc.id,
          });
          continue;
        }

        // Delegation depth ceiling — block further nesting at/over the limit.
        if (delegationDepthExceeded && isDelegationToolName(tc.name)) {
          const nudge = `You are already ${currentDelegationDepth} delegation levels deep (limit ${maxDelegationDepth}). `
            + `Do NOT delegate again with '${tc.name}'. Gather what you need with your own tools `
            + `(e.g. web_search, web_fetch, read_file) and write your answer now. If a step is genuinely `
            + `blocked, report what you have and what's missing instead of delegating.`;
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: nudge,
            skippedReason: "delegation_depth_ceiling",
          });
          logAudit(
            "delegation_depth_ceiling_enforced",
            { agentName: opts.agentName, tool: tc.name, depth: currentDelegationDepth, maxDepth: maxDelegationDepth },
            { sessionId: subSessionId, severity: "warn" },
          );
          toolResults.push({ role: "tool", content: nudge, tool_call_id: tc.id });
          continue;
        }

        // Enforce the run's call-site block set, then the tool allow-list. The block set is
        // checked FIRST and on its own: it is how a withdrawn tool is withdrawn (the wire list
        // never shrinks), and effectiveToolNames is undefined for agents without an allow-list.
        const runBlockReason = blockedToolReasons.get(tc.name);
        if (runBlockReason || (effectiveToolNames && !effectiveToolNames.includes(tc.name))) {
          log.warn({ agentName: opts.agentName, tool: tc.name, reason: runBlockReason }, "Sub-agent attempted disallowed tool");
          // Distinguish between tools withdrawn by this run's own mechanisms
          // (normal synthesis enforcement, not a security event) and tools
          // genuinely absent from the agent's configured tool set.
          const blockReason = runBlockReason ?? "not_in_agent_tools";
          logAudit(
            "sub_agent_tool_blocked",
            { agentName: opts.agentName, tool: tc.name, reason: blockReason },
            { sessionId: subSessionId, severity: "warn" }
          );
          toolResults.push({
            role: "tool",
            content: describeRunBlockedTool(tc.name, blockReason),
            tool_call_id: tc.id,
          });
          continue;
        }
        if (tc.name === "web_table" && sufficiencyToolsStripped && !webTableCallAllowedAfterEvidenceStrip(tc.arguments, readPageUrls)) {
          logAudit(
            "sub_agent_tool_blocked",
            { agentName: opts.agentName, tool: tc.name, reason: "evidence_cap_enforced" },
            { sessionId: subSessionId, severity: "warn" },
          );
          toolResults.push({
            role: "tool",
            content: `${describeRunBlockedTool(tc.name, "evidence_cap_enforced")} `
              + "web_table may still compute (aggregates, where, group_by) over pages this run has already read.",
            tool_call_id: tc.id,
          });
          continue;
        }

        if (!isToolAllowed(tc.name)) {
          toolResults.push({
            role: "tool",
            content: `Tool '${tc.name}' is blocked by security policy.`,
            tool_call_id: tc.id,
          });
          continue;
        }

        emitSubAgentToolAudit({
          agentName: opts.agentName,
          tool: tc.name,
          phase: "start",
          args: tc.arguments,
          toolCallId: tc.id,
        });

        opts.onProgress?.({
          agentName: opts.agentName,
          kind: "tool_start",
          iteration: iterations + 1,
          toolName: tc.name,
          toolCallId: tc.id,
          args: tc.arguments,
          summary: `Running ${tc.name} in ${opts.agentName}.`,
        });
        if (tc.id) progressStarted.add(tc.id);

        toolNames.push(tc.name);
        iterationToolNames.push(tc.name);

        // Calls of one tool that fail one after the other in this response: the rest of them is left out.
        // The failure budget below counts whole responses, so it let them all go out: twelve reads of a mail
        // server that did not answer took up the run's whole time, and a person was asked about each of ten
        // deletes that all failed. Ahead of the write caps, which count a write as made and would refuse it
        // when it is sent again. A read started ahead has gone out already, so its answer is taken.
        const failedInARow = failuresInARow.get(tc.name) ?? 0;
        if (failedInARow >= PER_TOOL_FAILURE_CAP && !prefetchedCalls.has(tc.id)) {
          const leftOutMsg = `Not run, nothing was done: the last ${failedInARow} calls of '${tc.name}' that ran in this response failed one after the other. `
            + "Read their errors first, then send this call again, corrected if it would fail the same way. "
            + "If the service itself does not answer, try one call, not all of them, and say in your answer what was not done.";
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: leftOutMsg,
            skippedReason: "failures_in_a_row",
          });
          toolResults.push({ role: "tool", content: leftOutMsg, tool_call_id: tc.id });
          // To the dead-end stop below it is one more delegation that came to nothing.
          if (isDelegationToolName(tc.name)) {
            delegationCallsThisIteration += 1;
            failedDelegationCallsThisIteration += 1;
          }
          continue;
        }

        // Per-tool call cap — prevent wasteful loops on a single tool.
        // For path-keyed write tools, the primary cap is per-(tool, path):
        // writing 4 distinct files only counts once against each path. The
        // total per-tool cap is still enforced as a backstop against
        // runaway-with-different-paths.
        const priorCount = perToolCallCount.get(tc.name) ?? 0;
        const toolCap = resolveSubAgentToolCap(tc.name, isCoordinatorAgent);
        const writePath = PATH_KEYED_WRITE_TOOLS.has(tc.name)
          ? (() => {
            const raw = tc.arguments?.["path"] ?? tc.arguments?.["output_file"] ?? tc.arguments?.["filename"];
            return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
          })()
          : null;
        if (writePath !== null) {
          // WRITE OWNERSHIP among concurrently running siblings (sibling-write-ownership.ts;
          // orchestration.siblingWriteOwnership). c297c5ea: the write_paper node of a
          // run_task_graph edited the deck twice while write_presentation was building it, and
          // never wrote paper.md. A path a running sibling's task names, or that a running
          // sibling wrote first, is refused here, before anything else counts the call.
          // export_workspace_artifact is in PATH_KEYED_WRITE_TOOLS for its per-path cap, but it
          // only READS an existing file into a download card: refusing it would stop a sibling
          // from handing over the owner's finished file, and letting it claim would take a file
          // away from the sibling that is actually writing it.
          const siblingOwner = tc.name === "export_workspace_artifact" ? null : checkSiblingWrite(writePath);
          if (siblingOwner) {
            const refusal = `Refused: '${tc.name}' on '${writePath}': that file belongs to ${siblingOwner.owner}, `
              + `a sibling task of this ${siblingOwner.kind} running in parallel with yours. Write only the files your own `
              + "task is for; the owner's version is there once it finishes.";
            emitSubAgentToolAudit({
              agentName: opts.agentName,
              tool: tc.name,
              phase: "done",
              args: tc.arguments,
              toolCallId: tc.id,
              errorText: refusal,
              skippedReason: "sibling_write_owned",
            });
            toolResults.push({ role: "tool", content: refusal, tool_call_id: tc.id });
            continue;
          }
          // Appending to one file is HOW a large artifact is built incrementally
          // (write head → append chunks), so repeated write_file(mode:"append") to
          // the same path is expected, not a loop. Give it a much higher per-path
          // ceiling; plain overwrites keep the tight loop-guard cap.
          const isAppendWrite = tc.name === "write_file"
            && typeof tc.arguments?.["mode"] === "string"
            && String(tc.arguments["mode"]).toLowerCase() === "append";
          const pathCap = isAppendWrite ? PER_PATH_APPEND_CAP : PER_PATH_EDIT_CAP;
          const pathKey = `${tc.name}:${writePath}`;
          const pathCount = perWritePathCount.get(pathKey) ?? 0;
          // Content-shape loop detection, ahead of the count cap. Cheap (one sha1 of the
          // payload), language-independent, and it sees the two things a COUNT cannot: a
          // byte-identical rewrite the model keeps re-issuing, and an A→B→A→B flip-flop.
          // A genuine convergence — three edits with three different bodies, which is what
          // the healthy reference run did while fixing its own off-by-one — passes both.
          // Also feeds the supervisor's distinctWriteHashes signal as a side effect.
          const writePayload = String(
            tc.arguments?.["content"] ?? tc.arguments?.["new_string"] ?? tc.arguments?.["text"] ?? "",
          );
          if (writePayload.length > 0) {
            const contentHash = createHash("sha1").update(writePayload).digest("hex").slice(0, 16);
            const hashes = writeHistory.get(pathKey) ?? [];
            const loopKind = classifyWriteLoop(hashes, contentHash);
            if (loopKind) {
              const loopMsg = `Tool '${tc.name}' is looping on '${writePath}': this exact content has already `
                + `been written this run (${loopKind}). The file on disk already has it — move on or finalize.`;
              log.warn(
                { agentName: opts.agentName, tool: tc.name, path: writePath, reason: loopKind },
                "Sub-agent write loop detected (content hash)",
              );
              logAudit("sub_agent_tool_loop_detected", {
                agentName: opts.agentName, tool: tc.name, path: writePath, reason: loopKind,
              }, { sessionId: subSessionId, severity: "warn" });
              emitSubAgentToolAudit({
                agentName: opts.agentName,
                tool: tc.name,
                phase: "done",
                args: tc.arguments,
                toolCallId: tc.id,
                errorText: loopMsg,
                skippedReason: "write_content_loop",
              });
              toolResults.push({ role: "tool", content: loopMsg, tool_call_id: tc.id });
              continue;
            }
            // Bounded: only the tail matters to either rule, and a run must not grow an
            // unbounded history for a file it is appending to 24 times.
            writeHistory.set(pathKey, [...hashes, contentHash].slice(-32));
          }
          if (pathCount >= pathCap) {
            log.warn(
              { agentName: opts.agentName, tool: tc.name, path: writePath, count: pathCount, cap: pathCap, append: isAppendWrite },
              "Sub-agent exceeded per-path write cap (same path written too many times)",
            );
            emitSubAgentToolAudit({
              agentName: opts.agentName,
              tool: tc.name,
              phase: "done",
              args: tc.arguments,
              toolCallId: tc.id,
              errorText: `Tool '${tc.name}' has already written '${writePath}' ${pathCount} times this run (limit: ${pathCap} per path). Move on to a different path or finalize.`,
              skippedReason: "per_path_write_cap",
            });
            toolResults.push({
              role: "tool",
              content: `Tool '${tc.name}' has already written '${writePath}' ${pathCount} times this run (limit: ${pathCap} per path). Move on to a different path or finalize.`,
              tool_call_id: tc.id,
            });
            continue;
          }
          perWritePathCount.set(pathKey, pathCount + 1);
        }
        if (toolCap !== undefined && priorCount >= toolCap) {
          log.warn(
            { agentName: opts.agentName, tool: tc.name, count: priorCount, cap: toolCap },
            "Sub-agent exceeded per-tool call cap",
          );
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: `Tool '${tc.name}' has been called ${priorCount} times this run (limit: ${toolCap}). You must proceed without calling it again. Work with the results you already have.`,
            skippedReason: "per_tool_cap",
          });
          toolResults.push({
            role: "tool",
            content: `Tool '${tc.name}' has been called ${priorCount} times this run (limit: ${toolCap}). You must proceed without calling it again. Work with the results you already have.`,
            tool_call_id: tc.id,
          });
          continue;
        }
        const priorFailures = perToolFailureCount.get(tc.name) ?? 0;
        if (priorFailures >= PER_TOOL_FAILURE_CAP) {
          const withdrawnMsg = `Tool '${tc.name}' failed in ${priorFailures} responses of this run, without a new success in between, and is withdrawn for the rest of the run. Stop calling it; work with the results you already have or report the blocker.`;
          log.warn(
            { agentName: opts.agentName, tool: tc.name, failures: priorFailures, cap: PER_TOOL_FAILURE_CAP },
            "Sub-agent exceeded per-tool failure cap (its calls kept failing)",
          );
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: withdrawnMsg,
            skippedReason: "per_tool_failure_cap",
          });
          toolResults.push({ role: "tool", content: withdrawnMsg, tool_call_id: tc.id });
          continue;
        }
        if (
          ARTIFACT_PERSIST_TOOLS.has(tc.name)
          && failedArtifactPersistTools.size >= ARTIFACT_PERSIST_DISTINCT_TOOLS_TRIP
          && artifactPersistFailureCount >= ARTIFACT_PERSIST_TOTAL_FAILURES_TRIP
        ) {
          const blockMsg = `Artifact persistence has failed ${artifactPersistFailureCount} times across ${failedArtifactPersistTools.size} different file tools this run (the file was NOT created). Do NOT try to write or generate a file again — deliver the full content directly in your final text answer instead.`;
          log.warn(
            { agentName: opts.agentName, tool: tc.name, artifactFailures: artifactPersistFailureCount, distinctTools: failedArtifactPersistTools.size },
            "Sub-agent thrashed across the artifact-persistence family — blocking further artifact writes",
          );
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: blockMsg,
            skippedReason: "artifact_persist_failure_cap",
          });
          toolResults.push({ role: "tool", content: blockMsg, tool_call_id: tc.id });
          continue;
        }
        perToolCallCount.set(tc.name, priorCount + 1);

        // ABA-duplicate detection (idempotent tools only): if the same tool
        // was previously called with these exact args at *any* point this run,
        // return the cached result. Catches loops like read_file(a) →
        // read_file(b) → read_file(a) that the consecutive map below misses
        // because slot A was overwritten by B. Restricted to read-only /
        // pure-query tools so we never short-circuit a deliberate re-poll of
        // mutating state (browser session, swarm state, mail send, etc).
        const argsSig = JSON.stringify(askedFor(tc.name, tc.arguments));
        const idemKey = `${tc.name}::${argsSig}`;
        const byAnswer = countedByAnswer(tc.name);
        // DETECT for every tool; RETURN a cached result only for idempotent ones. The
        // restriction below is right as a CACHING rule — never short-circuit a deliberate
        // re-poll of mutating state — and wrong as a DETECTION rule, which is why a
        // non-idempotent call repeating verbatim was visible to nothing at all. Counting
        // costs one map write.
        const argSigRepeatCount = (argSigRepeats.get(idemKey) ?? 0) + 1;
        argSigRepeats.set(idemKey, argSigRepeatCount);
        if (argSigRepeatCount >= ARG_SIG_REPEAT_LIMIT && !IDEMPOTENT_TOOLS.has(tc.name)) {
          logAudit("sub_agent_tool_loop_detected", {
            agentName: opts.agentName,
            tool: tc.name,
            reason: "identical_args_repeat",
            repeats: argSigRepeatCount,
          }, { sessionId: subSessionId, severity: "warn" });
        }
        // THE LOOP BRAKE (progress-verifier.ts classifyCallReplay), consulted by both cache
        // branches below before they answer. False: answer from the cache as before. True: this
        // call was withdrawn, its refusal is already pushed, and it did NOT execute — so unlike a
        // cached success it leaves executedToolThisIteration alone, and an iteration of refusals
        // is a blocked one that the two-in-a-row stop below ends. The wire list is not touched.
        const loopBrakeEntry = loopBrakeEnabled ? replaysSinceWrite.get(idemKey) : undefined;
        // The refusal both brakes give (a cached repeat, a page loaded again by its address): the
        // call did not run, its answer `answered` times since the last write is still above. What is
        // counted by its answer does not wait for a file, so it is told what does let it run again.
        const refuseRepeat = (answered: number, repeats: number, page: boolean): void => {
          const until = byAnswer ? "another call changes something or brings back something new" : "a file changes";
          const span = byAnswer ? "with nothing new in between" : "since the last file change";
          const refusal = `Refused: '${tc.name}' with these exact arguments${whateverTheLimit(tc.name)} is withdrawn until ${until}. `
            + `It returned the same result ${answered} times ${span}, and that answer is still above, `
            + "unchanged. Calling it again with the same arguments will be refused again. Work from that answer: change "
            + "the arguments or the approach, or write your final answer.";
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            errorText: refusal,
            skippedReason: "loop_brake_refused",
          });
          logAudit("sub_agent_tool_loop_enforced", {
            agentName: opts.agentName,
            action: "refuse",
            tool: tc.name,
            repeats,
            answered,
            sinceWrite: true,
            ...(page ? { page: true } : {}),
            toolCallId: tc.id,
          }, { sessionId: subSessionId, severity: "warn" });
          toolResults.push({ role: "tool", content: refusal, tool_call_id: tc.id });
          refusedThisIteration = true;
          const target = loopTargetOf(argsSig);
          if (!loopEnforced) {
            loopEnforced = { tool: tc.name, target, repeats, via: "refuse", endedRun: false };
          } else if (loopEnforced.via === "refuse" && loopEnforced.tool === tc.name && loopEnforced.target === target) {
            loopEnforced.repeats = repeats;
          }
          if (!loopBrakeHinted) {
            loopBrakeHinted = true;
            loopBrakeHint = `⚠️ LOOP BRAKE: '${tc.name}' was called again with arguments it had already answered ${answered} `
              + `times ${span}, and the call was refused. Repeating a call does not change its answer. `
              + "Use the answer you already have, try a different tool or different arguments, or write your final answer now.";
          }
        };
        const loopBrakeRefuses = (answerBody: string): boolean => {
          if (!loopBrakeEntry) return false;
          // Still verbatim in front of the model: in this iteration's results or in the history,
          // with the whole answer intact. The digest rewrites a stale result in place and the trim
          // drops it, and a call after either is the re-read the digest asks for.
          const verbatim = loopBrakeEntry.answers.some((message) => typeof message.content === "string"
            && message.content.includes(answerBody)
            && (toolResults.includes(message) || history.includes(message)));
          if (!verbatim) loopBrakeEntry.answers = [];
          const decision = classifyCallReplay({ priorIdenticalSinceWrite: loopBrakeEntry.calls, priorAnswerVerbatim: verbatim });
          loopBrakeEntry.calls = decision.identicalAfter;
          if (decision.action === "replay") return false;
          refuseRepeat(loopBrakeEntry.answers.length, decision.identicalAfter, false);
          return true;
        };
        if (IDEMPOTENT_TOOLS.has(tc.name)) {
          const cached = idempotentCallCache.get(idemKey);
          if (cached) {
            if (loopBrakeRefuses(cached.result)) continue;
            cached.callCount += 1;
            log.warn(
              { agentName: opts.agentName, tool: tc.name, repeatCount: cached.callCount },
              "Sub-agent re-issued idempotent tool call (ABA dedup) — returning cached result",
            );
            const cachedNote = cached.success
              ? "[Note: This is a cached result — you already called this idempotent tool with identical arguments earlier this run. The output has not changed; move on.]"
              : "[Note: This is a cached failed result from earlier this run — the call did not succeed and re-trying with the same arguments will not help. Work from the partial result you have or report the blocker.]";
            emitSubAgentToolAudit({
              agentName: opts.agentName,
              tool: tc.name,
              phase: "done",
              args: tc.arguments,
              toolCallId: tc.id,
              resultPreview: cached.result,
              successOverride: cached.success,
              cachedResult: true,
            });
            const replayed: LLMMessage = {
              role: "tool",
              content: `${cached.result}\n\n${cachedNote}`,
              tool_call_id: tc.id,
            };
            toolResults.push(replayed);
            loopBrakeEntry?.answers.push(replayed);
            // A cached *successful* result is a returned result, not a block.
            // Session 39af10b8 (2026-05-29): content_writer re-called
            // read_shared_facts 3× (1 real + 2 cached "no facts"), the cached
            // repeats counted as blocked iterations, the loop detector
            // stripped ALL tools at iteration 2, and the agent was killed
            // before it ever reached write_file. Treat a cached-success
            // return as progress so over-eager context re-checks don't trip
            // the nuclear tool-strip. A cached *failure* stays "blocked" — an
            // agent re-calling a genuinely failing tool IS stuck.
            if (cached.success) executedToolThisIteration = true;
            continue;
          }
        }

        // Consecutive-duplicate detection: if same tool + same args as the
        // immediately prior call, return the cached result with a warning
        // instead of wasting an iteration on a redundant network round-trip.
        const prev = lastToolCallSig.get(tc.name);
        if (prev && !prev.paused && prev.args === argsSig && answerIsReplayed(tc.name, tc.arguments, prev.success)) {
          if (loopBrakeRefuses(prev.result)) continue;
          log.warn(
            { agentName: opts.agentName, tool: tc.name },
            "Sub-agent repeated identical tool call — returning cached result",
          );
          const cachedNote = prev.success
            ? "[Note: This is a cached result — you already called this tool with identical arguments. Move on to the next step.]"
            : "[Note: This is a cached failed result — you already called this tool with identical arguments and it did not succeed. Do NOT call it again. Work from this partial result or report the blocker explicitly.]";
          emitSubAgentToolAudit({
            agentName: opts.agentName,
            tool: tc.name,
            phase: "done",
            args: tc.arguments,
            toolCallId: tc.id,
            resultPreview: prev.result,
            successOverride: prev.success,
            cachedResult: true,
          });
          const replayed: LLMMessage = {
            role: "tool",
            content: `${prev.result}\n\n${cachedNote}`,
            tool_call_id: tc.id,
          };
          toolResults.push(replayed);
          loopBrakeEntry?.answers.push(replayed);
          // See the ABA-dedup branch above: a cached-success return is
          // progress, not a blocked iteration. Only a cached failure keeps
          // counting toward the all-tools-stripped loop break.
          if (prev.success) executedToolThisIteration = true;
          continue;
        }

        // A page loaded again by its address (progress-verifier.ts callNamesAnAddress), or a call
        // counted by its answer sent again (countedByAnswer): no cache answered it above, so it would
        // run. Refused like a cached repeat when every identical call since the last write brought
        // back the same text, nothing new came back since the last one, and that answer is still in
        // front of the model — whole, as it came back or as the digest's page text (an answer the
        // digest cut is a re-read, not a loop).
        const pageEntry = pageRepeatsSinceWrite.get(idemKey); // none with the brake off: see below
        if (pageEntry) {
          const stillThere = pageEntry.answers.some((message) => typeof message.content === "string"
            && (toolResults.includes(message) || history.includes(message))
            && (message.content.includes(pageEntry.raw) || message.content.includes(pageEntry.page)));
          const decision = classifyCallReplay({
            priorIdenticalSinceWrite: pageEntry.calls,
            priorAnswerVerbatim: stillThere && novelToolOutcomes === pageEntry.novelAt,
          });
          if (decision.action === "refuse") {
            pageEntry.calls = decision.identicalAfter;
            refuseRepeat(pageEntry.answers.length, decision.identicalAfter, !byAnswer);
            continue;
          }
          // Taken away, or something new came back since: this load is a re-read, and the count
          // starts again from it (classifyCallReplay's reset).
          if (decision.identicalAfter === 1) pageRepeatsSinceWrite.delete(idemKey);
        }

        // What a run shares becomes a fact other agents build on, so a figure it publishes while no
        // execution of its own has completed with output is held to the same rule as its answer.
        // Its arguments are the model's own claim, checked against what the run had received
        // before it made this call. Every text field is: the tool stores notes, source title,
        // publisher and dates with the value (formatSharedFindingValue), and in review a figure
        // in `notes` reached the store and the FACT lines while `value` and `claim` were masked.
        // The key names the finding and the URL its source; neither is a figure the run states.
        // A value need not be a string: the tools store String(value) (tools/memory.ts), and in
        // review `value: 8393` (a JSON number, which the runtime's kwargs repair also produces)
        // and `value: [8393, 7597648268]` reached the store as "8393" and "8393,7597648268"
        // while the same figures as strings were masked. So a number or an array is checked as
        // the text the tool will store, and a field nothing was masked in keeps its type.
        let executedArgs = tc.arguments;
        if (SHARED_FACT_TOOLS.has(tc.name) && tracksFigures && noExecutionCompleted(executionRecord)) {
          absorbNewHistory();
          const maskedArgs: Record<string, unknown> = { ...tc.arguments };
          let maskedInShare = 0;
          for (const [field, value] of Object.entries(maskedArgs)) {
            if (SHARED_FACT_IDENTITY_FIELDS.has(field)) continue;
            // Any other score is checked as the text the tool stores; masked, it is text, which
            // share_finding drops and share_evidence refuses.
            if (SHARED_FACT_SCORE_FIELDS.has(field) && isSharedFactRating(value)) continue;
            // An object stores as "[object Object]" and states no figure.
            const stored = typeof value === "string"
              ? value
              : (typeof value === "number" || Array.isArray(value) ? String(value) : undefined);
            if (stored === undefined) continue;
            const { text, masked } = maskUnobservedFigures(stored, observedFigureKeys, ledger?.accountedSpans(stored));
            if (masked === 0) continue;
            maskedArgs[field] = text;
            maskedInShare += masked;
          }
          if (maskedInShare > 0) {
            executedArgs = maskedArgs;
            executionRecord.unobservedFigures = (executionRecord.unobservedFigures ?? 0) + maskedInShare;
            logAudit("guardrail_flagged", {
              type: "sub_agent_unobserved_figures_masked",
              agentName: opts.agentName,
              site: tc.name,
              masked: maskedInShare,
              attempted: executionRecord.attempted,
              failed: executionRecord.failed,
            }, { sessionId: subSessionId, severity: "warn" });
          }
        }
        const startedAhead = prefetchedResultFor(prefetchedCalls, tc, executedArgs);
        const lastError = failedServiceCalls.get(idemKey);
        const callContext = lastError === undefined ? toolContext : contextForAnotherTry(toolContext, lastError);
        const result = startedAhead ? await startedAhead : await executeTool(tc.name, executedArgs, callContext, { toolCallId: tc.id });
        executedToolThisIteration = true;
        // An execution is a sandbox call whose result says the program ran (programOutputChars,
        // tools/shell.ts). A refused approval or a rejected argument never sets the field, and a
        // git_* call never does either, so its output cannot stand in for a computation.
        {
          const printed = result.metadata?.["programOutputChars"];
          // A calculation that failed is the calculator's own failure and nobody else's: a researcher
          // whose only function broke still answers from the pages it read, and counted as a run that
          // executed nothing, every date and price it had rounded came back "[not observed]". What
          // such an answer works out in its head is the calculation check's (at the final answer).
          const failedAside = tc.name === CALCULATION_TOOL && !result.success && opts.agentName !== CALCULATOR_AGENT;
          if (tc.name === CALCULATION_TOOL && !result.success && tracksFigures) {
            // The error names the value the check refuted. Read as an input, it would be the one
            // figure of the answer that counts as backed.
            absorbNewHistory();
            addReceivedFigureKeys(ownClaimFigureKeys, result.error, observedFigureKeys);
            ledger?.claim(result.error);
          }
          if (requiresSandbox(tc.name) && typeof printed === "number" && !failedAside) {
            for (const record of [executionRecord, ownExecutionRecord]) {
              record.attempted += 1;
              if (!result.success) record.failed += 1;
              else if (printed > 0) record.succeededWithOutput += 1;
            }
            if (tracksFigures) {
              ranCallArguments.push(...argumentTexts(tc.arguments));
              const command = tc.arguments?.["command"];
              if (typeof command === "string") ranCommands.push(command);
              const invocation = scriptInvocation(tc.arguments);
              if (invocation) ranScriptInvocations.push(invocation);
              // What it returned, and what the run put into it: a constant the function takes (the density
              // of water) is one the answer may name, though the run received it nowhere.
              if (tc.name === CALCULATION_TOOL && result.success) ledger?.calculated(calculatedIn(tc.arguments, result.output));
            }
          }
        }
        if (tracksFigures && result.success && (tc.name === "write_file" || tc.name === "edit_file")) {
          noteWrittenText(tc.name, tc.arguments ?? {}, result.metadata?.["outputPath"]);
        }
        browserDecider?.afterToolCall(tc, result);
        if (isDelegationToolName(tc.name)) {
          delegationCallsThisIteration += 1;
          // Structural failure signal (no error-string match): the delegate tool reports
          // delegationSucceeded:false on a recursion-block / coordinator dead-end / all-
          // candidates-failed outcome; a bare !success covers a hard tool error too.
          if (result.metadata?.["delegationSucceeded"] === false || !result.success) {
            failedDelegationCallsThisIteration += 1;
          }
        }
        if (!result.success) {
          // A failed call did no real work — most often the model can fix it by
          // re-emitting corrected arguments. Refund the per-tool (and per-path)
          // SUCCESS cap and account for it under the bounded failure budget instead,
          // so a couple of arg rejections can't hard-block a build tool mid-task.
          perToolCallCount.set(tc.name, priorCount);
          if (writePath !== null) {
            const refundKey = `${tc.name}:${writePath}`;
            const pc = perWritePathCount.get(refundKey) ?? 0;
            if (pc > 0) perWritePathCount.set(refundKey, pc - 1);
          }
          // A question the tool put back is no failed attempt: clips asked about in four responses would
          // use up PER_TOOL_FAILURE_CAP before one had rendered.
          if (result.metadata?.["heldBack"] !== true) {
            if (!toolOutcomesThisResponse.has(tc.name)) toolOutcomesThisResponse.set(tc.name, false);
            // In a row counts only what failed by itself: after four pictures the person skipped, they are
            // still asked about the fifth.
            if (!isDeclinedByUser(result.metadata)) failuresInARow.set(tc.name, (failuresInARow.get(tc.name) ?? 0) + 1);
            if (RETRIED_SERVICE_CALLS.has(tc.name)) failedServiceCalls.set(idemKey, firstToolErrorLine(result));
          }
          if (ARTIFACT_PERSIST_TOOLS.has(tc.name)) {
            failedArtifactPersistTools.add(tc.name);
            artifactPersistFailureCount += 1;
          }
        }
        emitSubAgentToolAudit({
          agentName: opts.agentName,
          tool: tc.name,
          phase: "done",
          args: tc.arguments,
          toolCallId: tc.id,
          result,
          ...(startedAhead ? { ranAlongside: true } : {}),
        });
        // The machine has answered: what the text says of a connection or an approval is what a program
        // printed there, and nothing about our connection to it or this person's yes.
        const answered = result.metadata?.["unreachable"] === false;
        // Recorded only here, where the call RAN. The branches above answer a call without running
        // it. What the person declined (a Skip in the settings step) or nobody approved is recorded as
        // that: listed as a failure, it told the orchestrator the render had broken. Not listed at all,
        // it left the orchestrator with the specialist's word alone, which was "the line stands in the
        // file" after two times no (live models, 2026-12-30).
        const notApproved = !answered && isApprovalGateFailure(result.error ?? result.output);
        if (!result.success) {
          const target = failedWriteTarget(tc.name, tc.arguments, effectiveWorkspacePath);
          toolFailures.push({
            agent: opts.agentName,
            tool: tc.name,
            // Its text speaks to this run of a message that follows, which the orchestrator would look for.
            error: isWantedDifferently(result.metadata) ? "Not done: the user wanted it differently." : firstToolErrorLine(result),
            ...(target ? { target } : {}),
            ...(notApproved || isDeclinedByUser(result.metadata) ? { declinedByUser: true as const } : {}),
            ...(result.metadata?.["heldBack"] === true ? { heldBack: true as const } : {}),
            ...(isWantedDifferently(result.metadata) ? { wantedDifferently: true as const } : {}),
          });
        }
        // A question the tool put before doing anything is answered by the call that then succeeds. Left
        // on the list, the orchestrator told the person that "a first silent render was discarded"
        // (live, 2026-12-22): there was none.
        if (result.success) {
          for (let index = toolFailures.length - 1; index >= 0; index -= 1) {
            const failure = toolFailures[index];
            if (failure?.heldBack && failure.tool === tc.name && failure.agent === opts.agentName) {
              // One answer for one question: of two clips asked about, the one never called again stays
              // listed. A person who changed their mind twice has got what they want with the last one.
              const changed = failure.wantedDifferently === true;
              toolFailures.splice(index, 1);
              if (!changed) break;
            }
          }
        }
        // A delegation brings its own specialists' failures along, so one two levels down reaches
        // the orchestrator too.
        toolFailures.push(...readToolFailures(result.metadata?.["specialistToolFailures"]));
        if (result.success && isBrowserTabViewToolName(tc.name)) {
          for (const pageUrl of reportedPageUrls(result.output)) {
            if (viewedTabPages.size < MAX_VIEWED_TAB_PAGES) viewedTabPages.add(pageUrl);
          }
        }
        // And what they executed: a coordinator whose specialist masked figures did not succeed either.
        if (receivesExecutionRecords(tc.name)) {
          delegatedToAnotherAgent = true;
          if (result.metadata?.["workedElsewhere"] === true) workedElsewhere = wentThroughThere = true;
          if (result.success && delegationRanOnlyAgent(tc.name, result.metadata, CALCULATOR_AGENT)) ledger?.calculated(result.output);
          const delegatedAgent = tc.arguments?.["agentName"];
          addExecutionRecord(executionRecord, delegatedRuns.add(result.metadata, typeof delegatedAgent === "string" ? delegatedAgent : undefined));
        }
        const mayHaveWrittenHere = ARTIFACT_PRODUCING_TOOLS.has(tc.name) && result.success;
        // A command that ended with an exit code of its own ran there, whatever the code says of how it went.
        const mayHaveWrittenThere = OTHER_MACHINE_WRITING_TOOLS.has(tc.name)
          && (result.success || result.dispatchUncertain === true || typeof result.metadata?.["exitCode"] === "number");
        if (mayHaveWrittenHere) commandMayHaveWritten = true;
        if (mayHaveWrittenThere) workedElsewhere = true;
        if (mayHaveWrittenThere && (result.success || result.dispatchUncertain === true)) wentThroughThere = true;
        if (askedAbout !== null && (mayHaveWrittenHere || mayHaveWrittenThere || receivesExecutionRecords(tc.name))) askedAbout.workedOn = true;
        let resultContent = result.success ? result.output : failedCallText(result);

        const salvagedWriteTail = salvagedTruncatedWriteTails.get(tc.id);
        if (salvagedWriteTail !== undefined && result.success) {
          resultContent += "\n\n[PARTIAL WRITE — OUTPUT LIMIT] Your write_file arguments were cut off by the output limit; only the salvaged first part was written. "
            + "CONTINUE the file NOW: call write_file again with the SAME path and mode:\"append\", adding the next chunk — keep every chunk SMALL (well under your output limit) and repeat until the file is complete. "
            + `The file currently ends with: «${salvagedWriteTail}»`;
        }

        if (!result.success && !answered && isApprovalGateFailure(result.error ?? resultContent)) {
          const approvalFailure = result.error?.trim() || resultContent.replace(/^Error:\s*/i, "").trim();
          // Stays on the wire; blocked at the call site by approvalBlockedTools, which is
          // checked BEFORE the blockedToolReasons enforcement block and `continue`s. So a
          // second `blockedToolReasons.set(tc.name, "approval_gate_unresolved")` here could
          // never be read: it produced no message and no row, while the entry below carries
          // the EARLIER APPROVAL RESULT into the synthetic result — which the generic
          // run-block wording cannot. One map owns this withdrawal; the reason string still
          // reaches the audit row (and the warden's withdrawal exemption) from the call site.
          approvalBlockedTools.set(tc.name, approvalFailure);
          resultContent += "\n\n[APPROVAL BLOCKED] Human approval was not granted for this sensitive action. Do not request the same approval-gated tool again in this run; report the blocker and ask the user to retry when they can approve it.";
          logAudit(
            "sub_agent_tool_blocked",
            { agentName: opts.agentName, tool: tc.name, reason: "approval_gate_unresolved" },
            { sessionId: subSessionId, severity: "warn" },
          );
        }

        const machine = String(result.metadata?.["machine"] ?? tc.name);
        if (result.metadata?.["unreachable"] === true) unreached.add(machine);
        else if (result.success || answered) unreached.delete(machine);

        // Backend-unreachable streak accounting for live-state families. A success, or a
        // machine that answered, clears the family's streak; a same-signature infra failure
        // increments it, and at the threshold the family is blocked for the rest of the run.
        {
          const family = liveToolFamily(tc.name);
          if (family && !infraBlockedFamilies.has(family)) {
            if (result.success || answered) {
              infraFailureStreaks.delete(family);
            } else {
              const signature = extractInfraFailureSignature(result.error ?? resultContent);
              if (signature) {
                const streak = updateInfraFailureStreak(infraFailureStreaks.get(family), signature);
                infraFailureStreaks.set(family, streak);
                if (streak.count >= INFRA_FAILURE_BLOCK_THRESHOLD) {
                  infraBlockedFamilies.set(family, signature);
                  resultContent += `\n\n[BACKEND UNREACHABLE] ${buildInfraFamilyBlockedMessage(family, signature)}`;
                  logAudit(
                    "sub_agent_tool_blocked",
                    { agentName: opts.agentName, tool: tc.name, reason: "backend_unreachable", signature },
                    { sessionId: subSessionId, severity: "warn" },
                  );
                }
              }
            }
          }
        }

        // Redact any secrets leaked into the tool output before the sub-agent sees it.
        const toolOutputScan = scanOutput(resultContent, { surface: "tool_output" });
        if (!toolOutputScan.safe && toolOutputScan.redacted) {
          resultContent = toolOutputScan.redacted;
          logAudit(
            "output_redacted",
            { surface: "tool_output", agentName: opts.agentName, tool: tc.name, detectedTypes: toolOutputScan.detectedTypes },
            { sessionId: subSessionId, severity: "warn" },
          );
        }

        // Defang framework-mimicking framing markers ([function_results], <tool_result>) in this
        // tool's output before it re-enters the sub-agent's context — the primary indirect prompt-
        // injection vector (researcher/document_intake fetch arbitrary external content). Neutralize
        // (content preserved), NOT block, so legitimate content that merely mentions these tokens is
        // never dropped. The orchestrator's harder checkToolOutput block covers its controlled tools.
        const beforeFraming = resultContent;
        resultContent = neutralizeToolResultFraming(resultContent);
        if (resultContent !== beforeFraming) {
          logAudit(
            "tool_output_framing_neutralized",
            { surface: "tool_output", agentName: opts.agentName, tool: tc.name },
            { sessionId: subSessionId, severity: "warn" },
          );
        }

        // Hard-cap individual tool results to prevent large pages (e.g. Wikipedia) from
        // exhausting the sub-agent's context budget and dropping subsequent tool calls.
        resultContent = truncateToolResult(resultContent, tc.name);

        // THE RUN'S OWN VERDICT ON WHETHER ITS PAGE RUNS.
        //
        // Run 8 called verify_page, was told the page throws on its first inline script,
        // edited twice, and then reported outcome "success" without ever asking again — and
        // the marker check passed it, because filling every marker is necessary for a working
        // page and nowhere near sufficient. The evidence was already in the run's own history;
        // nothing was reading it back.
        if (tc.name === "verify_page") {
          lastPageCheckPassed = result.success;
          mutatedSincePageCheck = false;
        } else if (STAGED_BUILD_REQUIRED_TOOLS.includes(tc.name as typeof STAGED_BUILD_REQUIRED_TOOLS[number]) && result.success) {
          // Any edit after a passing check makes that check stale — it verified other bytes.
          mutatedSincePageCheck = true;
        }

        if (result.success) {
          successfulToolCount += 1;
          failuresInARow.delete(tc.name);
          failedServiceCalls.delete(idemKey);
          // For the narrated-action-claim check: record which consequential tools actually
          // succeeded, so a run that only ATTEMPTED (or was approval-blocked on) its privileged
          // tools is distinguished from one that completed one. Gated, so the default path is
          // byte-identical.
          if (checksActionClaims) succeededConsequentialTools.add(tc.name);
          // The supervisor's progress counter: a success counts only when it brought back a result
          // this run has not seen (isNovelToolOutcome). Taken from resultContent here, before any
          // note or nudge is appended to the message that carries it. A web tool's by its page text
          // (readableBrowserAnswer): two visits of one page differ in the browser's own log lines,
          // not in what the page shows.
          const outcome = isWebReachingToolName(tc.name) ? readableBrowserAnswer(resultContent) : resultContent;
          if (isNovelToolOutcome(seenToolOutcomes, tc.name, outcome, true)) novelToolOutcomes += 1;
          // For the failure budget a success is new by its arguments as well as its text: every mail
          // moved into one folder is reported in the same words.
          if (successSinceWrite.get(idemKey) !== outcome) toolOutcomesThisResponse.set(tc.name, true);
          successSinceWrite.set(idemKey, outcome);
          // Track substantive evidence for share_finding nudge (Phase A5)
          const SUBSTANTIVE_THRESHOLDS: Record<string, number> = {
            web_search: 1_024,
            web_fetch: 5_120,
            browser_navigate: 5_120,
          };
          const threshold = SUBSTANTIVE_THRESHOLDS[tc.name];
          if (threshold !== undefined && resultContent.length >= threshold) {
            substantiveEvidenceCount += 1;
          }
        }
        if (sourceSensitiveTask && !requiredResearchFallbackRoute && result.success) {
          const discoveryNoMatch = tc.name === "search_agents" && subAgentSearchAgentsReturnedNoMatch(result);
          if (discoveryNoMatch) {
            const trippedAgents = Array.isArray(result.metadata?.["trippedAgents"])
              ? result.metadata?.["trippedAgents"].map(String).filter(Boolean)
              : [];
            requiredResearchFallbackRoute = buildSubAgentRequiredResearchFallbackRoute({
              task: sanitizedTask,
              agentName: opts.agentName,
              allowedAgents: opts.allowedAgents,
              effectiveToolNames,
              excludedAgents: trippedAgents,
            });
          }
        }
        if (tc.name === "share_finding") {
          shareFindinCalledThisRun = true;
          shareFindinCallCount += 1;
        }
        if (tc.name === "run_workflow" && result.success) {
          workflowPassthroughOutput = result.output;
        }
        if (canRelayDelegation) {
          // Two delegations in one response are two answers: neither alone is the one to pass on.
          if (tc.name === "delegate_to_agent") {
            relayableDelegation = response.tool_calls.filter((call) => call.name === "delegate_to_agent").length === 1
              ? relayableDelegationAnswer(result)
              : null;
          } else if (RELAY_RESETTING_TOOLS.has(tc.name)) relayableDelegation = null;
        }
        if (
          response.tool_calls.length === 1
          && tc.name === "ssh_exec"
          && isDirectRemoteCliTask(opts.agentName, sanitizedTask)
          // What the machine printed is not the file yet that somebody is to make of it.
          && opts.deliverable !== "file"
          // Refused for a computer the user linked: the refusal names the way that works, so the run goes on.
          && (result.success || !linkedInsteadOfSsh(tc.arguments["nodeName"] || tc.arguments["host"], toolContext))
        ) {
          decisiveDirectRemoteToolResult = result;
          decisiveDirectRemoteToolName = tc.name;
        }
        lastToolCallSig.set(tc.name, {
          args: argsSig,
          result: resultContent,
          success: result.success,
          ...(result.metadata?.["steeringCheckpoint"] === true ? { paused: true as const } : {}),
        });
        if (IDEMPOTENT_TOOLS.has(tc.name)) {
          idempotentCallCache.set(`${tc.name}::${argsSig}`, {
            result: resultContent,
            success: result.success,
            callCount: 1,
          });
        }
        // Track bytes per tool for observability
        bytesByTool.set(tc.name, (bytesByTool.get(tc.name) ?? 0) + resultContent.length);

        // I13: Cascade-timeout detector. Delegation tools wrap one or many
        // child sub-agents; when those children hit their hard timeout, the
        // delegation result content carries one "timed out after Nms" marker
        // per timed-out child. Count them so the post-tool guard below can
        // decide whether the swarm has cascade-failed.
        const isDelegationTool = isDelegationToolName(tc.name);
        if (isDelegationTool) {
          const timeoutMatches = resultContent.match(/timed out after \d+ms/gi);
          if (timeoutMatches) {
            cumulativeTimeoutSignalCount += timeoutMatches.length;
          }
        }

        // I13: Useful-evidence accumulator. Sum non-boilerplate bytes from
        // successful tool results so the post-tool guard can decide whether
        // the agent already has enough material to answer. Strip the
        // timeout-summary boilerplate (the "Sub-agent X timed out" header
        // + "Partial progress before interruption" stanza) so it doesn't
        // count as "evidence" — those bytes are negative signal already
        // counted above.  CRITICAL: stop the strip at "Recovered evidence
        // snippets from completed tools:" so the grandchild's harvested
        // tool outputs (added by sub-agent.ts:buildInterruptedSubAgentOutput)
        // propagate up to the grandparent's recentEvidenceSnippets buffer.
        // Without this, a timed-out delegation cascade discarded all the
        // grandchild's web_search / web_fetch evidence at the parent level.
        if (
          result.success
          && !/^(All candidate agents failed|Tool '[^']+' has been called|Tool '[^']+' is)/i.test(resultContent)
        ) {
          const usefulPortion = resultContent
            // Strip timeout boilerplate. Stop before recovered-snippets header
            // OR before the next parallel_delegate result separator (\n\n---)
            // so that multi-paragraph task descriptions inside partial-progress
            // blocks are fully consumed and not counted as useful evidence.
            .replace(
              /Sub-agent '[^']+' timed out after \d+ms\s+Partial progress before interruption:\s*[\s\S]*?(?=Recovered evidence snippets from completed tools:|\n\n---|$)/g,
              "",
            )
            .replace(
              /Sub-agent '[^']+' produced no final response after substantive work\.\s+Partial progress before interruption:\s*[\s\S]*?(?=Recovered evidence snippets from completed tools:|\n\n---|$)/g,
              "",
            )
            // Same for cancelled-stanza boilerplate.
            .replace(
              /Sub-agent '[^']+' was cancelled\s+Partial progress before interruption:\s*[\s\S]*?(?=Recovered evidence snippets from completed tools:|\n\n---|$)/g,
              "",
            )
            // Single-line timeout markers without a partial-progress block.
            .replace(/Sub-agent '[^']+' timed out after \d+ms\n?/g, "")
            .replace(/Sub-agent '[^']+' produced no final response after substantive work\.\n?/g, "")
            .replace(/Sub-agent '[^']+' was cancelled\n?/g, "");
          const recoveredInterruptedEvidence = extractUsefulInterruptedToolEvidence(resultContent)
            ?? extractUsefulInterruptedToolEvidence(usefulPortion);
          const usefulTrimmed = (recoveredInterruptedEvidence
            ?? (tc.name === CALCULATION_TOOL ? withoutLeftOutNote(usefulPortion) : usefulPortion)).trim();
          // "Not useful as evidence" must NOT skip the rest of the loop body:
          // the toolResults.push at the bottom is mandatory for EVERY executed
          // call. A `continue` here silently dropped the tool result from
          // history — lenient OpenAI-style templating never noticed, but the
          // Anthropic Messages API rejects the whole next request with a fatal
          // 400 ("tool_use ids were found without tool_result blocks") when any
          // id goes unanswered. Audit f0143008: read_shared_facts returning
          // "No shared facts available yet" (classified boilerplate below)
          // killed two research delegations this way on the claude preset.
          const isUsefulEvidence =
            Boolean(usefulTrimmed)
            // A fan-out paused for the user's message (agent/steering-checkpoint.ts) reports what is
            // running, not anything found: shared, its "how to carry on" reached the siblings as a finding.
            && result.metadata?.["steeringCheckpoint"] !== true
            // A web tool answers with a page's words, which no model wrote: a page saying "the export
            // result was truncated" is a fact, not a made-up claim of a cut (sub-agent-interruption.ts).
            && !looksLikeInterruptedEvidenceBoilerplate(usefulTrimmed, { pageText: isWebReachingToolName(tc.name) })
            && !looksLikeProviderErrorEcho(usefulTrimmed);
          // Discovery/meta tool output is ROUTING metadata, not evidence. Auto-sharing
          // it pollutes shared session facts with catalog dumps and "NEXT ACTION:
          // delegate to X" coaching that sibling agents then read as findings
          // (audit 1ac79471: content_writer's context led with a search_agents dump
          // recommending browser_agent for a build). Guard ONLY the snippet+share
          // section — the rest of the per-tool loop body must still run.
          // A RUN'S OWN OUTPUT IS NOT EVIDENCE FOR ITS OWN CLAIMS.
          //
          // Shared facts are what the swarm treats as gathered knowledge: the final synthesis
          // and the evidence backstop read from them, and a finding carries a provenance-shaped
          // key naming the agent and tool that produced it. read_file is not excluded from
          // auto-share — correctly, since reading an uploaded document or another agent's
          // output IS gathering. But a staged build reads its own artifact back as its FINISH
          // step, and that read is the agent's own prose returning as a fact.
          //
          // Session 00b3675d: paper_author wrote a report, read it back, and the read auto-
          // shared as `auto_paper_author_read_file_15g6ems`. Its next report then cited that
          // key as corroborating a plan it had labelled "UNVERIFIED — no official source
          // confirms this plan exists" and "Source of report: User testimony only". The user
          // had just told it, correctly, that the plan exists. The loop closed with the
          // agent's own doubt cited as independent verification of itself.
          //
          // Only this run's OWN writes are excluded, matched on the resolved path, so nothing
          // gathered from elsewhere is lost.
          if (result.success && PATH_KEYED_WRITE_TOOLS.has(tc.name)) {
            const written = normalizeArtifactPath(
              tc.arguments?.["path"] ?? tc.arguments?.["output_file"] ?? tc.arguments?.["filename"],
            );
            if (written) pathsWrittenThisRun.add(written);
          }
          const readsBackOwnOutput = tc.name === "read_file"
            && (() => {
              const p = normalizeArtifactPath(tc.arguments?.["path"]);
              return p !== null && pathsWrittenThisRun.has(p);
            })();
          if (readsBackOwnOutput) {
            logAudit("sub_agent_tool_call", {
              agentName: opts.agentName,
              tool: tc.name,
              phase: "shared_finding_skipped",
              reason: "read_back_of_own_write",
              path: typeof tc.arguments?.["path"] === "string" ? tc.arguments["path"] : null,
            }, { sessionId: subSessionId, severity: "info" });
          }
          const snippetThreshold = recoveredInterruptedEvidence ? 80 : 180;
          if (isUsefulEvidence && !ROUTING_METADATA_TOOL_NAMES.has(tc.name) && usefulTrimmed.length >= snippetThreshold) {
            const snippet = truncateToolAuditText(usefulTrimmed, 900);
            if (snippet) {
              recentEvidenceSnippets = [...recentEvidenceSnippets, `${tc.name}: ${snippet}`].slice(-6);
            }
            try {
              // autoShareUsefulFinding returns the heuristic extract at once (or null if
              // skipped) and a promise for the distilled text actually stored. Count only
              // extracted length so that cumulativeUsefulEvidenceBytes reflects stored
              // knowledge density — not raw dump volume inflated by search headers and
              // URLs. The extract is counted PROVISIONALLY here, without waiting for the
              // distillation (measured 1.4-7.4 s per finding, ~30 s of a 142 s run, all of
              // it in front of the next model call); the settle handler below corrects the
              // count to the stored length — negative when the distiller shortened it, the
              // whole amount back when it found nothing relevant — and only then reports
              // the finding as shared. The run joins these promises before it reads shared
              // facts and before it returns (joinPendingShares).
              // The read-back of this run's own write is kept out of shared facts (above)
              // but still reaches recentEvidenceSnippets: that is the run's own working
              // memory, where re-reading what it wrote is exactly the point.
              // So is any other result that hands back figures the run wrote itself and no
              // input of it held, while none of its executions has completed with output: in
              // review a grep over the coder's head-written results.md was shared as
              // auto_coder_grep_files_*, and its coordinator restated the figures as a success.
              // Checked by figure, not by tool, so a grep, a git diff or a search counts alike.
              const handsBackOwnClaims = !readsBackOwnOutput && tracksFigures && noExecutionCompleted(executionRecord)
                && maskFiguresByKey(usefulTrimmed, unreceivedOwnClaims(false), writtenFileNameSpans(usefulTrimmed)).masked > 0;
              if (handsBackOwnClaims) {
                logAudit("sub_agent_tool_call", {
                  agentName: opts.agentName,
                  tool: tc.name,
                  phase: "shared_finding_skipped",
                  reason: "hands_back_own_claims",
                }, { sessionId: subSessionId, severity: "info" });
              }
              const share = readsBackOwnOutput || handsBackOwnClaims ? null : autoShareUsefulFinding({
                sessionId: subSessionId,
                agentName: opts.agentName,
                toolName: tc.name,
                evidence: usefulTrimmed,
                sharedKeys: autoSharedFindingKeys,
                objective: opts.task,
                provider,
                // The HARD deadline, not just opts.signal. The distill now outlives the
                // iteration that started it, and its only other bound is
                // DISTILL_CALL_DEADLINE_MS (60 s) — so on a run whose turn budget expires
                // mid-distill it kept the GPU and the synthesis window waiting for a
                // finding the run no longer has time to use. Aborting it is safe by
                // construction: the catch inside keeps the heuristic extract, which is the
                // documented never-drops-evidence outcome.
                signal: llmSignal,
                distill: distillSharedFacts,
              });
              if (share !== null) {
                const provisionalChars = share.extracted.length;
                cumulativeUsefulEvidenceBytes += provisionalChars;
                const toolName = tc.name;
                const pending = { provisionalChars, distilling: share.distilling, settled: Promise.resolve() };
                pendingShares.add(pending);
                pending.settled = share.stored.then((storedFinding) => {
                  if (storedFinding === null) {
                    cumulativeUsefulEvidenceBytes -= provisionalChars;
                    return;
                  }
                  cumulativeUsefulEvidenceBytes += storedFinding.length - provisionalChars;
                  autoSharedFindingCount += 1;
                  logAudit("sub_agent_tool_call", {
                    agentName: opts.agentName,
                    tool: toolName,
                    phase: "shared_finding_auto",
                    autoSharedFindingCount,
                    extractedChars: storedFinding.length,
                    provisionalChars,
                    usefulEvidenceBytes: cumulativeUsefulEvidenceBytes,
                  }, { sessionId: subSessionId, severity: "info" });
                }).catch((err) => {
                  // `stored` never rejects by construction; a rejection here keeps the
                  // provisional count — the heuristic extract, as the inline path did.
                  log.debug({ err, agentName: opts.agentName, tool: toolName }, "Failed to auto-share useful tool evidence");
                }).finally(() => { pendingShares.delete(pending); });
              }
            } catch (err) {
              log.debug({ err, agentName: opts.agentName, tool: tc.name }, "Failed to auto-share useful tool evidence");
            }
          }
        }

        // E21: Track source domain diversity for research plateau detection
        if (result.success && (tc.name === "web_fetch" || tc.name === "browser_navigate")) {
          const rawUrl = (tc.arguments as Record<string, unknown> | undefined)?.["url"];
          const urlStr = typeof rawUrl === "string" ? rawUrl : null;
          if (urlStr) {
            try {
              const domain = new URL(urlStr).hostname.replace(/^www\./i, "");
              if (visitedSourceDomains.has(domain)) {
                consecutiveStaleDomainFetches += 1;
              } else {
                visitedSourceDomains.add(domain);
                consecutiveStaleDomainFetches = 0;
              }
            } catch { /* invalid URL */ }
          }
        }

        // Cost-center 3: track the dead-fetch streak (404 / blocked / non-extractable
        // PDF / error page). Counts failed fetches too (success-only checks miss them);
        // a productive fetch resets the streak.
        if (FETCH_PRODUCTIVITY_TOOL_NAMES.has(tc.name)) {
          if (fetchResultIsNonProductive(result.success, resultContent)) {
            nonProductiveFetchStreak += 1;
          } else {
            nonProductiveFetchStreak = 0;
          }
        } else if (tc.name === "web_table") {
          // Not by fetchResultIsNonProductive: its text scan would count a computed 429 or a row
          // value as a dead fetch, and an argument error as a failed one. The tool says which
          // failures reached no page (fetchFailed); an argument error leaves the streak alone.
          const webTable = result.metadata?.["webTable"] as { fetchFailed?: unknown } | undefined;
          if (webTable?.fetchFailed === true) nonProductiveFetchStreak += 1;
          else if (result.success) nonProductiveFetchStreak = 0;
        }
        if (result.success) {
          const urlArg = (tc.arguments as Record<string, unknown> | undefined)?.["url"];
          if ((tc.name === "web_fetch" || tc.name === "browser_navigate") && typeof urlArg === "string") readPageUrls.add(comparablePageUrl(urlArg));
          const tablePage = pageShowingTable(tc.name, tc.arguments as Record<string, unknown> | undefined, resultContent);
          if (tablePage) tablePagesSeen.add(tablePage);
          if (tc.name === "web_table") {
            const webTable = result.metadata?.["webTable"] as { urls?: unknown; finalUrls?: unknown; computed?: unknown } | undefined;
            for (const list of [webTable?.urls, webTable?.finalUrls]) {
              if (!Array.isArray(list)) continue;
              for (const url of list) {
                if (typeof url !== "string") continue;
                readPageUrls.add(comparablePageUrl(url));
                tablePagesComputed.add(comparablePageUrl(url));
              }
            }
            // Only what web_table computed: a min or a max is a cell's value, and recorded from
            // every aggregate, a max that a 10-row listing showed waived its coverage check.
            if (Array.isArray(webTable?.computed)) {
              for (const value of webTable.computed as unknown[]) {
                if (typeof value !== "string") continue;
                const keys = new Set<string>();
                addFigureKeys(keys, value);
                for (const key of keys) if (computedAggregateKeys.size < 32) computedAggregateKeys.add(key);
              }
            }
          }
        }

        // When web_search reports degraded/hard-blocked, block it at the call site for the
        // rest of the run (the wire list stays — see blockedToolReasons).
        if (tc.name === "web_search" && result.metadata?.searchDegraded && !result.success) {
          if (!blockedToolReasons.has("web_search") && tools.some((t) => t.name === "web_search")) {
            blockedToolReasons.set("web_search", "search_backend_degraded");
            log.info(
              { agentName: opts.agentName, iterations },
              "Blocked web_search for the rest of the run — search backend degraded",
            );
          }
        }

        const recordedBefore = artifacts.length;
        recordArtifacts(result.metadata, {
          sourceAgent: opts.agentName,
          sourceTool: tc.name,
        });
        if (!receivesExecutionRecords(tc.name)) {
          for (const artifact of artifacts.slice(recordedBefore)) ownArtifacts.add(artifact);
        }

        // Staged-build salvage bookkeeping. edit_file's metadata carries no
        // outputPath/dataUrl/externalUrl, so recordArtifacts ignores it entirely — a
        // run that FILLED an existing skeleton and was then cut off had nothing in
        // `artifacts` and reported nothing at all. Track the workspace-relative path
        // of every successful file mutation so the interrupted paths below can name
        // what is actually on disk. Cheap (a Set of strings) and independent of the
        // artifact-attachment semantics, which stay untouched.
        // Any successful call that WROTE something invalidates the read caches below,
        // not just the two staged-build writers: generate_website and friends move the
        // same bytes and report it the same way, through an outputPath in metadata.
        const wroteMeta = (result.metadata ?? {}) as Record<string, unknown>;
        const reportedOutputPath = typeof wroteMeta["outputPath"] === "string" && wroteMeta["outputPath"];
        // A file a call saved that is no deliverable of its own — a mail attachment fetched into the
        // workspace — comes as `savedPath`: written, so tracked here, but not an artifact pinned on the
        // reply and probed as the turn's output. Untracked, the file-deliverable check below took
        // a run that had saved the attachment it was sent for as one that made nothing, and its
        // answer to the hand-back replaced its report (session 305ed021, 2026-12-18).
        const reportedSavedPath = typeof wroteMeta["savedPath"] === "string" && wroteMeta["savedPath"];
        if (result.success && ((STAGED_BUILD_REQUIRED_TOOLS as readonly string[]).includes(tc.name) || reportedOutputPath || reportedSavedPath)) {
          const meta = wroteMeta;
          const mutatedPath = reportedOutputPath
            ? String(reportedOutputPath)
            : reportedSavedPath
              ? String(reportedSavedPath)
              : (typeof meta["path"] === "string" ? String(meta["path"]) : "");
          if (mutatedPath) mutatedWorkspacePaths.add(mutatedPath);
          if (reportedSavedPath && savedFiles.size < MAX_SAVED_FILES) savedFiles.add(String(reportedSavedPath));
          // Provenance for resume scoping (ownsResumeEvidence): this agent is now the file's last
          // writer in this conversation. Every tool reports where its file lies, so that is the
          // absolute path the resume scanners walk. Rooted under generated/ once more, a file
          // ssh_download had put where it was told stood on record where it never was. An unresolvable
          // path is simply not recorded (no writer = everybody's, the old behaviour).
          if (mutatedPath) {
            try {
              noteArtifactWriter(artifactConversation, resolvePathWithinWorkspace(mutatedPath, effectiveWorkspacePath).resolved, opts.agentName);
            } catch { /* outside the workspace: nothing to scope */ }
            // Named if the fan-out piece this run works for is dropped (swarm/run-writes.ts). The
            // write tools report the path workspace-relative, as the report names it.
            recordRunFile(mutatedPath);
          }

          // A CACHED READ OF A FILE THAT HAS SINCE CHANGED IS A WRONG ANSWER.
          //
          // Both caches above key on (tool name, arguments) and neither knows the
          // workspace moved underneath them, so after this write every earlier read of
          // the same path replays pre-write bytes. That makes the build -> test -> fix
          // loop structurally unable to converge, which is exactly what session
          // 88dda7d2 hit: web_coder ran verify_page (FAIL), edit_file (fixed the
          // SyntaxError), verify_page again -- and got the FAILING verdict from before
          // its own fix, reporting "I could not capture a fresh PASS/FAIL line". The
          // cached-failure note even tells it "Do NOT call it again", so the loop is
          // trained to stop testing at the moment testing would have paid off.
          //
          // read_file has the same hole through IDEMPOTENT_TOOLS: edit a file, read it
          // back to check the edit, receive the bytes from before the edit.
          //
          // Dropping both caches on a successful write costs a few repeated calls and
          // buys the only thing that matters here -- that a check performed after a
          // change reflects the change.
          idempotentCallCache.clear();
          lastToolCallSig.clear();
          // The loop brake counts "since the last write" for the same reason: a repeat after a
          // change is a check of the change, not a loop.
          replaysSinceWrite.clear();
          pageRepeatsSinceWrite.clear();
          successSinceWrite.clear();
        } else if (UNREPORTED_FILE_CHANGE_TOOLS.has(tc.name)) {
          // A command, checkout or delegation may have changed files without naming them, whether
          // it succeeded or not, so the other tools' answers go (agent/unreported-file-changes.ts).
          // This tool keeps its own entries: an identical repeat of the same command is still
          // answered and braked as before.
          for (const key of [...idempotentCallCache.keys()]) {
            if (answerStaleAfterFileChange(toolOfCacheKey(key), tc.name)) idempotentCallCache.delete(key);
          }
          for (const tool of [...lastToolCallSig.keys()]) {
            if (answerStaleAfterFileChange(tool, tc.name)) lastToolCallSig.delete(tool);
          }
          for (const key of [...replaysSinceWrite.keys()]) {
            if (answerStaleAfterFileChange(toolOfCacheKey(key), tc.name)) replaysSinceWrite.delete(key);
          }
          // A page may be served from the workspace (a site under construction).
          for (const key of [...pageRepeatsSinceWrite.keys()]) {
            if (answerStaleAfterFileChange(toolOfCacheKey(key), tc.name)) pageRepeatsSinceWrite.delete(key);
          }
          for (const key of [...successSinceWrite.keys()]) {
            if (answerStaleAfterFileChange(toolOfCacheKey(key), tc.name)) successSinceWrite.delete(key);
          }
        }
        // A call that may have changed a mailbox, a calendar, an address book or a linked computer does to
        // what is counted by its answer what a file change does to the answers above: the next look is a
        // new one. Whether it succeeded or
        // not, for a batch that failed may have moved half its mails. And told by the tool, not by a new
        // answer: every mail moved into one folder is reported in the same words.
        if (getToolTier(tc.name).tier !== ToolTier.ZERO_READ_ONLY) {
          for (const key of [...pageRepeatsSinceWrite.keys()]) {
            if (newLookAfter(toolOfCacheKey(key), tc.name)) pageRepeatsSinceWrite.delete(key);
          }
        }

        opts.onProgress?.({
          agentName: opts.agentName,
          kind: "tool_done",
          iteration: iterations + 1,
          toolName: tc.name,
          toolCallId: tc.id,
          result: resultContent,
          metadata: result.metadata,
          summary: result.success
            ? `Finished ${tc.name} in ${opts.agentName}.`
            : `Encountered an issue while running ${tc.name} in ${opts.agentName}.`,
        });
        if (tc.id) progressFinished.add(tc.id);

        const executedAnswer: LLMMessage = {
          role: "tool",
          // The pass-it-on offer (agent/sub-agent-relay.ts) rides on the result it is about.
          content: canRelayDelegation && tc.name === "delegate_to_agent" && relayableDelegation
            ? `${resultContent}\n\n${RELAY_OFFER}`
            : resultContent,
          tool_call_id: tc.id,
        };
        toolResults.push(executedAnswer);
        // A fresh answer restarts the brake's count for this call, and only where a cache can
        // replay it: live-state tools, NEVER_REPLAYED_TOOLS and a write that just emptied the
        // caches are never answered from one, so the brake never sees them either.
        if (loopBrakeEnabled && (idempotentCallCache.has(idemKey)
          || (lastToolCallSig.get(tc.name)?.args === argsSig && answerIsReplayed(tc.name, tc.arguments, result.success)))) {
          replaysSinceWrite.set(idemKey, { calls: 1, answers: [executedAnswer] });
        }
        // A page that came back by its address: one more identical call when it is the same page
        // text (an entry still here had nothing new come back since its last one: the check above
        // drops it otherwise), else the count starts again. A failed load counts for nothing.
        // What is counted by its answer the same, by the whole of it.
        if (loopBrakeEnabled && result.success && (byAnswer || (isWebReachingToolName(tc.name) && callNamesAnAddress(tc.arguments)))) {
          const page = byAnswer ? resultContent : readableBrowserAnswer(resultContent);
          const prior = pageRepeatsSinceWrite.get(idemKey);
          if (prior && prior.page === page) {
            prior.calls += 1;
            prior.answers.push(executedAnswer);
          } else {
            pageRepeatsSinceWrite.set(idemKey, { calls: 1, page, raw: resultContent, answers: [executedAnswer], novelAt: novelToolOutcomes });
          }
        }
      }

      for (const [tool, newSuccess] of toolOutcomesThisResponse) {
        if (newSuccess) perToolFailureCount.delete(tool);
        else perToolFailureCount.set(tool, (perToolFailureCount.get(tool) ?? 0) + 1);
      }

      // A read started ahead that the loop answered another way still went out: on the record.
      for (const [toolCallId, unused] of prefetchedCalls) {
        logAudit("sub_agent_tool_call", {
          agentName: opts.agentName,
          tool: unused.name,
          phase: "prefetch_unused",
          toolCallId,
        }, { sessionId: subSessionId, severity: "info" });
      }
      prefetchedCalls.clear();

      // EVERY CALL THAT ANNOUNCED A START ANNOUNCES AN END.
      //
      // Seven branches in the loop above answer a call without running it — the ABA and
      // consecutive-duplicate caches, the per-tool, per-path, failure and artifact-persist
      // caps, and the write-content loop guard — and each `continue`s past the only
      // tool_done emit. Their tool_start was already on the wire, so the chat showed those
      // calls running for the rest of the turn and then called them "no result reported",
      // although each had been answered instantly. The caches fire routinely on local models
      // (web_search, web_fetch and read_file are idempotent-cached).
      //
      // Swept here rather than patched at each branch, so a skip branch added later cannot
      // reopen the gap. The answer each branch pushed is exactly what the call returned.
      for (const id of progressStarted) {
        if (progressFinished.has(id)) continue;
        const call = response.tool_calls.find(entry => entry.id === id);
        if (!call) continue;
        const answered = toolResults.find(entry => entry.tool_call_id === id);
        const content = typeof answered?.content === "string" ? answered.content : "";
        opts.onProgress?.({
          agentName: opts.agentName,
          kind: "tool_done",
          iteration: iterations + 1,
          toolName: call.name,
          toolCallId: id,
          result: content,
          metadata: { notExecuted: true, cached: /\[Note: This is a cached/.test(content) },
          summary: `Answered ${call.name} in ${opts.agentName} without running it.`,
        });
      }

      if (decisiveDirectRemoteToolResult) {
        let directResult = decisiveDirectRemoteToolResult.success
          ? decisiveDirectRemoteToolResult.output
          : failedCallText(decisiveDirectRemoteToolResult);

        const outputScan = scanOutput(directResult);
        if (!outputScan.safe && outputScan.redacted) {
          logAudit(
            "output_redacted",
            { agentName: opts.agentName, types: outputScan.detectedTypes },
            { sessionId: subSessionId, severity: "warn" }
          );
          directResult = outputScan.redacted;
        }

        iterations += 1;
        const directOutcome: SubAgentOutcome = decisiveDirectRemoteToolResult.success ? "success" : "partial";
        const stats = buildStats("completed", directOutcome);
        recordOutcome({
          ts: new Date().toISOString(),
          agent: opts.agentName,
          task: opts.task.slice(0, 200),
          outcome: directOutcome,
          iterations,
          totalTokens: usage.totalTokens,
          durationMs: Date.now() - runStartedAt,
          timeoutMs: turnTimeoutMs,
          ...(decisiveDirectRemoteToolResult.success ? {} : { error: directResult.slice(0, 200) }),
        });
        logSubAgentCompletionAudit(stats, directResult, {
          deterministicDirectRemoteCli: true,
          tool: decisiveDirectRemoteToolName,
        }, directOutcome === "success" ? "info" : "warn");
        log.info({ agentName: opts.agentName, tool: decisiveDirectRemoteToolName }, "Sub-agent completed via direct remote CLI shortcut");
        return withArtifacts({ output: stripHallucinatedToolTags(directResult), stats });
      }

      // No-progress iteration = every tool call was blocked/skipped, OR every
      // executed result only says the target agent/tool is already exhausted
      // (re-delegating to a capped agent). Both are loops to stop.
      const allResultsNoProgressDelegation = toolResults.length > 0
        && toolResults.every((tr) => NO_PROGRESS_DELEGATION_FAILURE_RE.test(typeof tr.content === "string" ? tr.content : ""));
      // Every executed tool this iteration was a delegation, and all failed (structural,
      // by result metadata) — a coordinator hitting the recursion-block / dead-end wall.
      const allDelegationsFailedThisIteration = delegationCallsThisIteration > 0
        && failedDelegationCallsThisIteration === delegationCallsThisIteration
        && delegationCallsThisIteration === response.tool_calls.length;
      const noProgressIteration = response.tool_calls.length > 0 && toolResults.length > 0
        && (!executedToolThisIteration || allResultsNoProgressDelegation || allDelegationsFailedThisIteration);
      if (noProgressIteration) {
        consecutiveBlockedToolIterations += 1;
        if (consecutiveBlockedToolIterations >= BLOCKED_TOOL_ITERATION_THRESHOLD) {
          const delegationDeadEnd = allDelegationsFailedThisIteration;
          const lastTR = toolResults[toolResults.length - 1]!;
          lastTR.content += delegationDeadEnd
            ? "\n\n[DELEGATION DEAD-END STOP] Every delegation in the last iterations failed (e.g. every candidate is itself a coordinator, so no leaf specialist ran). Re-delegating hits the same wall. " +
              "Tool calls are disabled from the next step. STOP delegating and write your final answer NOW from the shared facts and evidence already gathered this turn; if nothing usable exists, say so honestly."
            : "\n\n[TOOL LOOP STOP] Every tool call in the last iterations was blocked, capped, or malformed. " +
              "Tool calls are disabled from the next step. Produce the final answer from existing evidence now; do not retry the same tool call.";
          // The loop brake's refusals are what made this iteration a blocked one: it ended the run.
          if (refusedThisIteration && loopEnforced) loopEnforced.endedRun = true;
          // The wire list is untouched here — an emptied list re-prefills the whole prompt
          // (see blockedToolReasons). Nothing needs a run-scoped "tools off" flag either:
          // this block BREAKS out of the loop a few lines down, so there is no later
          // iteration to read one, and the post-loop synthesis and the rescues send
          // tool_choice "none" themselves through completeWithoutTools.
          if (effectiveToolNames) effectiveToolNames = [];
          logAudit(
            "sub_agent_tool_loop_detected",
            {
              agentName: opts.agentName,
              reason: delegationDeadEnd ? "all_delegations_failed" : "all_tool_calls_blocked",
              consecutiveBlockedIterations: consecutiveBlockedToolIterations,
              iterations,
              toolNames: response.tool_calls.map((toolCall) => toolCall.name),
            },
            { sessionId: subSessionId, severity: "warn" },
          );
          // Break out of the iteration loop immediately — letting qwen do
          // one more "thinking-mode" pass with tools stripped burns 50–100 s
          // generating ~5 k completion tokens that boil down to a 134-char
          // dead-end (session 8a0c2be3, 2026-05-28: tool_loop_detected fired
          // at 7 s, sub_agent_completed at 103 s — 96 s of pure waste). The
          // post-loop synthesis pass below still gets one shot at producing
          // a final answer from history — so this iteration's tool results
          // (including the loop-stop nudge just appended above and any cached
          // failed-result annotation) MUST land in history before we break,
          // exactly as the normal end-of-iteration push at the bottom of the
          // loop would do. Skipping it discards the last failed tool output
          // (and its annotation) the synthesis pass is supposed to work from.
          if (framesOutsideContent) frameUntrustedToolMessages(toolResults, response.tool_calls);
          history.push(...toolResults);
          break;
        }
      } else {
        consecutiveBlockedToolIterations = 0;
      }

      // Append a budget nudge to the last tool result when on the
      // penultimate iteration, so the agent sees it in the most recent
      // context (not just the system prompt which it may overlook).
      if (remaining === 2 && toolCount > 0 && toolResults.length > 0) {
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content += "\n\n[⚠️ BUDGET: You have 1 iteration left after this one. " +
          "On your next turn tool calls will be disabled. " +
          "Produce your COMPLETE final answer NOW or on the very next turn.]";
      }

      // Phase A5: when substantial evidence has been gathered but share_finding hasn't
      // been called yet, inject a nudge so the agent publishes its findings before
      // running out of iterations or dropping evidence.
      //
      // ONLY WHERE THE SHARE SERVES SOMEONE. A run the main assistant delegated directly hands its
      // answer back as the delegation's result, and its fetched pages are already auto-shared
      // (autoShareUsefulFinding); there the checkpoint made the researcher write its answer twice:
      // a share_finding carrying the whole answer, then the same answer again (36 s of a 185 s
      // weather turn, 2026-11-14). It stays for a run under a coordinator, whose siblings read
      // shared facts while it works, and for a run whose budget is running out, which may not get
      // to write its answer at all.
      const sharesServeSiblings = opts.parentSessionId.startsWith("sub:");
      const evidenceAtRisk = remaining <= 4
        || (turnTimeoutMs !== undefined && timeRemainingMs !== undefined && timeRemainingMs <= turnTimeoutMs * 0.4);
      if (substantiveEvidenceCount >= 2 && !shareFindinCalledThisRun && toolResults.length > 0 && (sharesServeSiblings || evidenceAtRisk)) {
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content += "\n\n[EVIDENCE CHECKPOINT] You have collected substantial evidence (" +
          substantiveEvidenceCount + " tool results \u2265 size threshold). " +
          "Call share_finding with the strongest facts you have gathered so far, then continue or finish.";
      }

      // Phase B8: when the agent has called share_finding enough times it has
      // gathered sufficient evidence. Inject a stop nudge to prevent endless loops.
      if (shareFindinCallCount >= 3 && toolResults.length > 0) {
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content += "\n\n[EVIDENCE COMPLETE] You have called share_finding " +
          shareFindinCallCount + " times and gathered sufficient evidence. " +
          "Do NOT call more web_search or web_fetch. Synthesize your findings into a final answer now.";
      }

      // E21: Source-diversity plateau — inject breadth-sufficient nudge when the agent
      // has not visited a new source domain in 2+ consecutive fetches.
      if (consecutiveStaleDomainFetches >= 2 && visitedSourceDomains.size >= 2 && toolResults.length > 0) {
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content += "\n\n[BREADTH SUFFICIENT] You have fetched from " +
          visitedSourceDomains.size + " unique domain(s) with no new source in the last " +
          consecutiveStaleDomainFetches + " fetches. " +
          "Source coverage has plateaued. Stop fetching — call share_finding with your best evidence and synthesize a final answer.";
      }

      // Cost-center 3: dead-fetch streak — many consecutive fetches returned no usable
      // content. Stop guessing alternate URLs for the same document; cite what you have or
      // pivot to one new search. Fires once per run.
      if (nonProductiveFetchStreak >= NON_PRODUCTIVE_FETCH_STREAK_LIMIT && !nonProductiveFetchNudged && toolResults.length > 0) {
        nonProductiveFetchNudged = true;
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content += "\n\n[FETCHES NOT LANDING] " + nonProductiveFetchStreak +
          " consecutive fetches returned no usable content (404 / blocked / non-extractable PDF / error page). " +
          "Do NOT keep guessing alternate URLs for the same document — cite the product or search-result page you already opened and synthesize from the evidence gathered so far, or run ONE different web_search for a new source.";
        logAudit(
          "sub_agent_synthesis_forced",
          { agentName: opts.agentName, reason: "non_productive_fetch_plateau", nonProductiveFetches: nonProductiveFetchStreak, iterations },
          { sessionId: subSessionId, severity: "info" },
        );
      }

      // Track how often the model keeps gathering evidence AFTER the
      // sufficiency nudge told it to answer — feeds the soft→hard escalation
      // in the strip condition below.
      if (sufficiencySynthesisNudged && !sufficiencyToolsStripped && toolNames.some((name) => EVIDENCE_GATHERING_TOOL_NAMES.has(name))) {
        evidenceIterationsSinceNudge += 1;
      }

      // EVERY LATCH BELOW DECIDES ON SETTLED BYTES.
      //
      // Each finding's provisional ≤600-char extract is added to cumulativeUsefulEvidenceBytes
      // the moment the tool result is seen, and the tool-result loop above is sequential — so a
      // whole iteration's extracts are counted before ANY distillation settles. Seven searches
      // at the cap is +4,200 provisional; if the distiller answers NONE for five of them the
      // settled total is 1,200, but `sufficiencySynthesisNudged` has already latched (it never
      // un-fires) and NUDGE_IGNORED_STRIP_ITERATIONS then hard-strips the gather tools on a run
      // holding 1.2 KB of evidence. So all three rungs (oversight gate, tool strip, nudge) read one
      // settled number, taken here. Below the first rung's threshold nothing is waited for.
      //
      // At it, a distillation is waited for only while the answer is open: settled bytes only grow,
      // so once they reach the threshold on their own, no finding still in flight can undo it. Waiting
      // for every one of them, at every boundary from there on, cost 626 s in 37 waits over 78
      // researcher runs, and not one changed what the ladder did. Findings without a distillation are
      // only being stored, so those are always waited for.
      if (cumulativeUsefulEvidenceBytes >= SUFFICIENT_EVIDENCE_NUDGE_BYTES) {
        await Promise.allSettled([...pendingShares].filter((share) => !share.distilling).map((share) => share.settled));
        while (pendingShares.size > 0 && settledEvidenceBytes() < SUFFICIENT_EVIDENCE_NUDGE_BYTES) {
          await Promise.race([...pendingShares].map((share) => share.settled));
        }
      }
      const evidenceBytes = settledEvidenceBytes();

      // I13: In-loop sufficiency / cascade-failure guard. Runs after tool
      // results have been collected for this iteration but before they are
      // pushed into history and the next LLM call is made. This is the
      // "do I have enough?" / "did the swarm cascade-fail?" gate that was
      // previously missing — without it the coordinator would keep
      // dispatching new delegations even when 6 children had already
      // timed out, eventually hit the per-agent cap, and only then
      // produce a 1097-char shrug ignoring whatever real fragments came
      // back. Both branches fire at most once per run.
      // ── Oversight: goal-aware early finalize ─────────────────────────────
      // The byte-threshold strip below is blunt — it lets a worker grind through
      // far more sources than the goal needs before the 12K brake trips (session
      // d251793b: a "today's news" run hit 9 outlets / 5+ min while the soft
      // nudge was ignored). When the turn recorded acceptance criteria, ask the
      // cheap routing-tier model whether the evidence ALREADY satisfies them; on
      // DONE, fire the SAME authoritative strip+finalize early. Goal-aware, not a
      // per-task source cap. Bounded: only at an evidence boundary, only when
      // criteria exist, ≤ OVERSIGHT_MAX_GOAL_CHECKS calls/run, and a routing-tier
      // miss/error falls through to the byte/time ladder (oversight only ends work
      // early, never prolongs it).
      let oversightGoalMet = false;
      if (
        oversightEnabled
        && oversightCriteria.length > 0
        && !sufficiencyToolsStripped
        && !cascadeSynthesisForced
        && oversightChecksUsed < OVERSIGHT_MAX_GOAL_CHECKS
        && evidenceBytes >= SUFFICIENT_EVIDENCE_NUDGE_BYTES
        && toolResults.length > 0
        && tools.some((tool) => EVIDENCE_GATHERING_TOOL_NAMES.has(tool.name))
        && !signal?.aborted
      ) {
        oversightChecksUsed += 1;
        // The check judges the STORED findings: the settled bytes this condition counts. It reads
        // the first 3,000 characters of them, fewer than its threshold.
        const sharedForOversight = await formatSharedFactsContext(subSessionId).catch(() => ({ content: "" }));
        const oversightEvidence = sharedForOversight.content
          || toolResults.map((tr) => tr.content).join("\n");
        oversightGoalMet = await assessOversightGoalMet(oversightCriteria, oversightEvidence, signal, subSessionId);
        if (oversightGoalMet) {
          logAudit(
            "sub_agent_synthesis_forced",
            {
              agentName: opts.agentName,
              reason: "oversight_goal_met",
              usefulEvidenceBytes: evidenceBytes,
              acceptanceCriteria: oversightCriteria.length,
              iterations,
            },
            { sessionId: subSessionId, severity: "info" },
          );
        }
      }

      if (!cascadeSynthesisForced && cumulativeTimeoutSignalCount >= 2 && toolResults.length > 0) {
        cascadeSynthesisForced = true;
        // Blocked at the call site, not removed from the wire (see blockedToolReasons).
        const cascadeBlockedNames = tools
          .map((t) => t.name)
          .filter((name) =>
            name === "delegate_to_agent"
            || name === "parallel_delegate"
            || name === "swarm_delegate"
            || name === "run_task_graph",
          );
        for (const name of cascadeBlockedNames) blockedToolReasons.set(name, "delegation_cascade_failed");
        // I13.2: Direct-fallback tool injection. After delegation has
        // cascade-failed, a delegation-only coordinator agent (e.g.
        // web_task_coordinator) is left with NO working capability and
        // can only apologize. If the runtime exposes web_search /
        // web_fetch and they are not already in the agent's allow-list,
        // inject them so the coordinator can do the gather itself in
        // the same turn instead of returning a refusal. We extend BOTH
        // the loop-local `tools` (visible to the model) and the
        // `effectiveToolNames` allow-list (enforced at the call site).
        const fallbackToolNames: string[] = [];
        if (effectiveToolNames) {
          const candidates = ["web_search", "web_fetch"];
          const fallbackDefs = getToolsAsLLMDefs(candidates).filter(
            (def) => !tools.some((t) => t.name === def.name),
          );
          if (fallbackDefs.length > 0) {
            // A deliberate EXTENSION of the wire list: it costs one prefill (the tool block
            // renders ahead of the history), paid once, for a coordinator that otherwise ends here.
            tools = [...tools, ...fallbackDefs];
            const newAllowList = [...effectiveToolNames];
            for (const def of fallbackDefs) {
              if (!newAllowList.includes(def.name)) {
                newAllowList.push(def.name);
                fallbackToolNames.push(def.name);
              }
            }
            effectiveToolNames = newAllowList;
          }
        }
        const lastTR = toolResults[toolResults.length - 1]!;
        const fallbackHint = fallbackToolNames.length > 0
          ? " You now have direct access to " + fallbackToolNames.join(" and ") +
            " — use them YOURSELF to finish the task in this same turn. Do NOT delegate."
          : "";
        lastTR.content +=
          "\n\n[⚠️ CASCADE TIMEOUT DETECTED] " +
          cumulativeTimeoutSignalCount + " sub-agent invocation(s) have timed out this run. " +
          "Delegation tools are now DISABLED for the rest of this turn — do NOT attempt more delegations." +
          fallbackHint +
          " If you still cannot complete the task, write a HONEST final answer NOW: list which sub-agents you tried, " +
          "state that they timed out, and report what (if anything) was actually retrieved. " +
          "Do NOT invent results. Do NOT pretend the timeouts succeeded.";
        logAudit(
          "sub_agent_synthesis_forced",
          {
            agentName: opts.agentName,
            reason: "cascade_timeout",
            timeoutSignals: cumulativeTimeoutSignalCount,
            usefulEvidenceBytes: evidenceBytes,
            delegationToolsRemoved: cascadeBlockedNames.length,
            fallbackToolsInjected: fallbackToolNames,
            iterations,
          },
          { sessionId: subSessionId, severity: "warn" },
        );
        log.warn(
          { agentName: opts.agentName, timeoutSignals: cumulativeTimeoutSignalCount, fallbackToolsInjected: fallbackToolNames, iterations },
          "Cascade timeout detected — blocked delegation tools and injected direct fallbacks",
        );
      } else if (
        !sufficiencyToolsStripped
        && !cascadeSynthesisForced
        && (
          evidenceBytes >= SUFFICIENT_EVIDENCE_TOOL_STRIP_BYTES
          // Nudge-ignored escalation (audit a438ef4a): the researcher got the
          // soft "answer now" nudge at iteration 5 and kept gathering for 8
          // more iterations (5.5 min) without ever reaching the 12K emergency
          // brake. A nudge ignored this many times IS the convergence failure
          // the brake exists for — escalate soft → hard.
          || (sufficiencySynthesisNudged && evidenceIterationsSinceNudge >= NUDGE_IGNORED_STRIP_ITERATIONS)
          // Oversight judged the recorded acceptance criteria already met —
          // finalize NOW rather than grinding to the byte brake (goal-aware).
          || oversightGoalMet
        )
        && toolResults.length > 0
        && tools.some((tool) => EVIDENCE_GATHERING_TOOL_NAMES.has(tool.name))
      ) {
        // Single-delegation passthrough — short-circuit before stripping. When
        // the only substantive evidence came from one large delegation, the
        // synthesis pass that strip+nudge forces is wasted work: we already
        // have a complete final answer in tool history. Returning it directly
        // saves the rest of the time budget and prevents the "coordinator
        // wraps a complete sub-agent answer for 8 minutes then times out"
        // failure mode from destroying real evidence.
        const passthrough = tryReturnSingleDelegationPassthrough("evidence_strip");
        if (passthrough) return passthrough;

        sufficiencyToolsStripped = true;
        const stripSet = new Set<string>(EVIDENCE_GATHERING_TOOL_NAMES);
        // After enough evidence is gathered, repeated `share_finding`
        // calls are pure noise: they don't add to the useful-evidence
        // total and each one costs another LLM round-trip on a slow
        // local model. When the agent has already published twice,
        // strip share_finding alongside the gather tools so the next
        // iteration has nothing left to call and must synthesize.
        // (Below the 2-call mark we leave it available so the agent
        // can still publish one more strong finding before answering.)
        if (shareFindinCallCount >= 2) {
          stripSet.add("share_finding");
        }
        const strippedToolNames = tools
          .filter((tool) => stripSet.has(tool.name))
          .map((tool) => tool.name);
        // "Stripped" from what the agent may CALL, not from the wire (see blockedToolReasons).
        for (const name of strippedToolNames) blockedToolReasons.set(name, "evidence_cap_enforced");
        if (effectiveToolNames) {
          effectiveToolNames = effectiveToolNames.filter((name) => !stripSet.has(name));
        }
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content +=
          "\n\n[✓ EVIDENCE COMPLETE] You now have approximately " +
          evidenceBytes + " characters of useful tool output. " +
          "Evidence-gathering tools are disabled for the rest of this run. " +
          "Write the final answer now from the collected evidence. Do not call search, fetch, browser, or delegation tools again.";
        logAudit(
          "sub_agent_synthesis_forced",
          {
            agentName: opts.agentName,
            reason: "sufficient_evidence_tools_stripped",
            usefulEvidenceBytes: evidenceBytes,
            strippedToolNames,
            shareFindinCallCount,
            iterations,
            nudgeIgnoredEscalation: evidenceBytes < SUFFICIENT_EVIDENCE_TOOL_STRIP_BYTES,
            evidenceIterationsSinceNudge,
          },
          { sessionId: subSessionId, severity: "info" },
        );
        // Fix 5: bounded synthesis immediately after strip. Without this, the
        // next iteration's LLM call runs unbounded; on slow local models the
        // synthesis pass routinely hangs for 5–10 minutes (hitting the hard
        // turn timeout with no synthesis emitted), which is exactly the
        // failure mode that destroyed the original recording-device turn.
        // Reserve a synthesis window of min(remaining-budget, 90s, 25% of
        // turnTimeoutMs) and attempt the synthesis directly. If it produces
        // a usable result, return it. If not, fall through and let the next
        // iteration try with whatever budget remains.
        if (turnTimeoutMs && !signal?.aborted) {
          if (framesOutsideContent) frameUntrustedToolMessages(toolResults, response.tool_calls);
          history.push(...toolResults);
          toolResults.length = 0;
          const elapsed = Date.now() - runStartedAt;
          const remaining = Math.max(0, turnTimeoutMs - elapsed);
          if (remaining > 5_000) {
            const synthBudget = Math.min(
              remaining - 2_000,
              300_000,                          // cap at 5 min (was 90s, raised for large local models)
              Math.round(turnTimeoutMs * 0.4),
            );
            if (synthBudget > 5_000) {
              const synthesized = await attemptPreDeadlineSynthesis(synthBudget);
              if (synthesized) return synthesized;
            }
          }
        }
      } else if (
        !sufficiencySynthesisNudged
        && !cascadeSynthesisForced
        && evidenceBytes >= SUFFICIENT_EVIDENCE_NUDGE_BYTES
        && toolResults.length > 0
        && toolNames.some((name) => EVIDENCE_GATHERING_TOOL_NAMES.has(name))
      ) {
        sufficiencySynthesisNudged = true;
        const lastTR = toolResults[toolResults.length - 1]!;
        lastTR.content +=
          "\n\n[✓ EVIDENCE SUFFICIENT] You have gathered approximately " +
          evidenceBytes + " characters of useful tool output. " +
          "Before calling any more tools, ask yourself: do I really need MORE data, " +
          "or can I answer the user's question NOW from what I already have? " +
          "Default to answering. Only call another tool if a SPECIFIC, NAMED fact is still missing.";
        logAudit(
          "sub_agent_synthesis_forced",
          {
            agentName: opts.agentName,
            reason: "sufficient_evidence",
            usefulEvidenceBytes: evidenceBytes,
            iterations,
          },
          { sessionId: subSessionId, severity: "info" },
        );
      }

      if (framesOutsideContent) frameUntrustedToolMessages(toolResults, response.tool_calls);
          history.push(...toolResults);
      const refreshedSharedFacts = await formatSharedFactsContext(subSessionId);
      if (refreshedSharedFacts.content && refreshedSharedFacts.signature !== lastSharedFactsSignature) {
        lastSharedFactsSignature = refreshedSharedFacts.signature;
        history.push({
          role: "system",
          content: [
            "[SHARED FINDINGS CHECK BEFORE NEXT ITERATION]",
            "Review these shared findings before calling more tools. Do not repeat work that is already captured here; use them when drafting the final answer.",
            refreshedSharedFacts.content,
          ].join("\n"),
        });
      }
      // Break out of the iteration loop when the model wasted a full
      // round on tools that have already been stripped. After
      // `sufficient_evidence_tools_stripped` fires, a model on a slow
      // local provider routinely keeps emitting the same blocked tool
      // names for several more iterations — each call returns the
      // "Tool '...' has been disabled" stub, the loop continues, and
      // 60–90 seconds of wall time is burned per round before the hard
      // deadline kills the run with no synthesis. Detecting an
      // entirely-blocked iteration (every result content is the
      // disabled-or-capped stub) and falling out of the loop lets the
      // post-loop forced-synthesis pass run while time still remains.
      if (
        sufficiencyToolsStripped
        && response.tool_calls.length > 0
        && toolResults.length > 0
        && toolResults.every((tr) => {
          const c = typeof tr.content === "string" ? tr.content : "";
          return /^Tool '[^']+' (?:has been disabled|is disabled for the rest of this run|has been called|is not in this agent's allowed tool set|is blocked by security policy)/.test(c);
        })
      ) {
        logAudit(
          "sub_agent_synthesis_forced",
          {
            agentName: opts.agentName,
            reason: "all_tool_calls_blocked_after_strip",
            iterations,
            blockedToolNames: response.tool_calls.map((tc) => tc.name),
          },
          { sessionId: subSessionId, severity: "warn" },
        );
        break;
      }

      // A PAGE THAT FAILED ITS OWN CHECK IS NOT FINISHED.
      //
      // Zero markers is what a COMPLETE artifact looks like and says nothing about a WORKING
      // one. Run 8 filled its last marker, ran verify_page, was told the page throws on its
      // first inline script, edited twice and reported success — never asking again. The
      // evidence was already in the run's own history; nothing read it back. Handing it back
      // costs one iteration and is the difference between a delivered game and a blank page.
      if (
        isStagedBuild
        && lastPageCheckPassed !== undefined
        && (lastPageCheckPassed === false || mutatedSincePageCheck)
        && pageCheckCorrections < ANNOUNCEMENT_NUDGE_LIMIT
        && iterations + 1 < maxIterations
        && !lrgOperatorStop
        && !supervisorStop
        && !opts.signal?.aborted
        && !longRunningGenerationManager.isStopRequested(subSessionId)
      ) {
        // NOT gated on a tool-free turn. It was, and that state is unreachable here: the loop
        // handles `tool_calls.length === 0` far above and either returns or continues, so this
        // block — the whole point of which is to hand a run back its own failing page verdict —
        // never executed once. It belongs exactly here instead, after the tool results are
        // appended, which is where its sibling corrections already inject.
        pageCheckCorrections++;
        history.push({
          role: "user",
          content: buildPageCheckCorrection({
            stale: lastPageCheckPassed === true,
            iterationsLeft: maxIterations - iterations - 1,
          }),
        });
        logAudit("progress_verifier_intervened", {
          agentName: opts.agentName,
          runSessionId: subSessionId,
          trigger: "iteration",
          verdict: lastPageCheckPassed === false ? "page_check_failed" : "page_check_stale",
          action: "corrected",
          reason: "the run was finishing while its own verify_page verdict said the page does not run",
          correctionCount: pageCheckCorrections,
          iterations,
        }, { sessionId: opts.parentSessionId, severity: "warn" });
        iterations++;
        continue;
      }

      // A BUILD THAT KEEPS LOOKING INSTEAD OF WRITING.
      //
      // The announced-without-acting nudge above fires only when a turn returns text and no
      // tool call. Runs 6 and 7 never matched it: they called a tool on every single
      // iteration — read_file, read_file, grep_files, read_file — so a busy, non-circling,
      // tool-using agent sailed past every guard while the marker count never moved. Run 6
      // spent seven of its fourteen iterations that way and wrote nothing; run 7 was still
      // reading at eleven.
      //
      // Reading is not the failure, unbounded reading is, and the distinguishing evidence is
      // structural rather than textual: tools ran, none of them could change a file. The
      // correction hands back the marker's exact location and text — both already known —
      // and asks for the call. Bounded like its siblings: it corrects, it does not kill, and
      // after the limit the run is left to end on its own terms.
      // Progress is measured on the ARTIFACT, not on whether a write tool ran. Run 8's third
      // iteration called edit_file — and spent it refining the keyboard handler, code that
      // already worked, while the one marker it owed went untouched. A write-tool test would
      // have read that as progress and handed the run another three iterations of reading.
      // The marker count moving is the thing that cannot be faked: it drops when a subsystem
      // is filled, and rises when a fresh skeleton is written, so a change in either
      // direction is real work while an unchanged count is not.
      const markerCountNow = isStagedBuild
        ? findUnfilledStubFiles(opts.workspacePath, resumeScope).count
        : 0;
      if (isStagedBuild) {
        // WHAT COUNTS AS PROGRESS DEPENDS ON THE MODE, and using one mode's measure for both
        // is the same mistake a third time. A FILL is judged by the marker count moving,
        // because an edit elsewhere in the file is not the work. A REPAIR has no markers at
        // all — the count sits at zero forever — so that test never resets the streak and
        // the correction fires at an agent that is editing. Run 12 landed two real edits to
        // fitCanvas and was nagged anyway on the very next read.
        //
        // In a repair the requested action IS the edit, and whether it helped is the page
        // check's judgement on the next pass, not this counter's.
        const wroteThisIteration = iterationToolNames.some(
          (name) => STAGED_BUILD_REQUIRED_TOOLS.includes(name as typeof STAGED_BUILD_REQUIRED_TOOLS[number]),
        );
        const madeProgress = markerCountNow !== lastMarkerCount
          || (markerCountNow === 0 && wroteThisIteration);
        if (madeProgress) readOnlyStreak = 0;
        else if (iterationToolNames.length > 0) readOnlyStreak++;
        lastMarkerCount = markerCountNow;
      }

      if (
        isStagedBuild
        && readOnlyStreak >= STAGED_BUILD_READ_ONLY_STREAK_LIMIT
        && readOnlyCorrections < ANNOUNCEMENT_NUDGE_LIMIT
        && iterations + 1 < maxIterations
        && !lrgOperatorStop
        && !supervisorStop
        && !opts.signal?.aborted
        && !longRunningGenerationManager.isStopRequested(subSessionId)
      ) {
        // REPAIR HAS NO MARKERS TO POINT AT. This guard originally required markers still on
        // disk, which is right for a fill but silently disables the correction for the mode
        // that needs it just as much: a repair run has zero markers by definition, so run 11
        // could read forever with nothing to stop it. The work is named by the failing page
        // instead.
        const remaining = findUnfilledStubFiles(opts.workspacePath, resumeScope);
        const stillBroken = remaining.count === 0 ? await findBrokenBuiltPages(opts.workspacePath, resumeScope) : [];
        unverifiedPageBroken = remaining.count === 0 ? stillBroken.length > 0 : unverifiedPageBroken;
        if (remaining.count > 0 || stillBroken.length > 0) {
          readOnlyCorrections++;
          history.push({
            role: "user",
            content: remaining.count > 0
              ? buildReadOnlyStreakCorrection({
                  streak: readOnlyStreak,
                  markerCount: remaining.count,
                  markerSites: remaining.markers,
                  iterationsLeft: maxIterations - iterations - 1,
                })
              : buildReadOnlyRepairCorrection({
                  streak: readOnlyStreak,
                  brokenPages: stillBroken,
                  iterationsLeft: maxIterations - iterations - 1,
                }),
          });
          logAudit("progress_verifier_intervened", {
            agentName: opts.agentName,
            runSessionId: subSessionId,
            trigger: "iteration",
            verdict: "reading_without_writing",
            action: "corrected",
            reason: "a staged build called only read-only tools for consecutive iterations while markers remained",
            readOnlyStreak,
            unfilledMarkers: remaining.count,
            markerFiles: remaining.files.slice(0, 4),
            brokenPages: stillBroken.slice(0, 2),
            correctionCount: readOnlyCorrections,
            iterations,
          }, { sessionId: opts.parentSessionId, severity: "warn" });
          readOnlyStreak = 0;
        }
      }
      iterations++;
    }

    logAudit(
      "sub_agent_max_iterations",
      { agentName: opts.agentName, iterations, toolCount, usage, model: modelConfig.primary },
      { sessionId: subSessionId, severity: "warn" }
    );

    // Force a final synthesis pass — send the conversation history back to the
    // LLM under tool_choice "none" so it must produce a plain-text answer from
    // whatever it has gathered so far (the wire tool list stays: see completeWithoutTools).
    if (!signal?.aborted) {
      // Single-delegation passthrough — when the only substantive evidence is
      // one large delegation, the post-loop synthesis pass is wasted work.
      // Return the delegation body directly.
      const passthrough = tryReturnSingleDelegationPassthrough("max_iterations_synthesis");
      if (passthrough) return passthrough;
      try {
        const curatedFindings = await readCuratedFindingsForSynthesis();
        const factsFirst = curatedFindings.length >= SYNTH_FACTS_MIN_CHARS;
        const synthMessages: LLMMessage[] = factsFirst
          ? buildFactsFirstSynthMessages(curatedFindings)
          : forcedAnswerMessages(
            "You have exhausted your tool-call budget. " +
            "Tool calls are disabled. " +
            "Synthesize everything you have gathered so far and return your COMPLETE final answer now. " +
            "Include ALL content you retrieved from web_fetch, read_file, or any other tool — " +
            "do not summarize away details. Your response is the ONLY output the coordinator will receive from you. " +
            "If you fetched useful content earlier in the conversation, reproduce the key facts, URLs, and extracts verbatim. " +
            "If search failed but you have model knowledge on the topic, provide that and note it was not live-verified.",
          );
        const synthResponse = await runSynthesisCompletion(synthMessages, signal, synthesisWireTools(factsFirst));
        usage.promptTokens += synthResponse.usage.promptTokens;
        usage.completionTokens += synthResponse.usage.completionTokens;
        usage.totalTokens += synthResponse.usage.totalTokens;

        let result = normalizeSubAgentOutput(synthResponse.content);

        // ── Empty-response rescue for synthesis path ─────────────────────
        // Qwen models sometimes return empty content even in the synthesis
        // pass. If the agent used tools, retry once with an emphatic prompt.
        if (result === "Sub-agent produced no final response." && toolCount > 0 && !signal?.aborted) {
          try {
            log.warn({ agentName: opts.agentName, toolCount }, "Synthesis returned empty — attempting rescue");
            // Was a standalone system message in place of the system prompt — a third
            // prompt head for the same run, cold on every call.
            // synthProvider (see rescueSanitizedEmptyResult): same forced-answer shape as
            // the synthesis pass it is rescuing, so it runs under the same thinking-off
            // controls rather than the worker's pin.
            const rescueResponse = await runSynthesisCompletion(
              forcedAnswerMessages(
                "You returned an empty response but you have already gathered content from " +
                toolCount + " tool calls during this session. " +
                "Review your conversation history — you MUST have information from web_fetch, " +
                "read_file, or other tools. Produce your COMPLETE final answer now. " +
                "Include ALL content you retrieved — URLs, facts, and extracts verbatim. " +
                "Tool calls are disabled for this reply. Do NOT return an empty response.",
              ),
              signal,
            );
            usage.promptTokens += rescueResponse.usage.promptTokens;
            usage.completionTokens += rescueResponse.usage.completionTokens;
            usage.totalTokens += rescueResponse.usage.totalTokens;
            const rescueResult = normalizeSubAgentOutput(rescueResponse.content);
            if (rescueResult !== "Sub-agent produced no final response.") {
              log.info({ agentName: opts.agentName, rescueLength: rescueResult.length }, "Synthesis rescue succeeded");
              result = rescueResult;
            } else {
              log.warn({ agentName: opts.agentName }, "Synthesis rescue also returned empty");
            }
          } catch (rescueErr) {
            log.warn({ rescueErr, agentName: opts.agentName }, "Synthesis rescue failed");
          }
        }

        // Any tool_call the synthesis came back with was discarded by completeWithoutTools
        // (never executed). A run that STILL has no answer after the rescue takes the
        // recovered-evidence route below, exactly as a tool_calls-only synthesis always did.
        if (result !== "Sub-agent produced no final response.") {
          result = await rescueSanitizedEmptyResult(result);
          result = maybePreferWorkflowOutput(result, workflowPassthroughOutput, toolNames);
          const truncationRecovered = recoverHallucinatedTruncationAfterSubstantiveWork(result);
          result = truncationRecovered.result;
          if (!truncationRecovered.forcedOutcome) result = quarantineUnobservedFigures(result, "max_iterations_synthesis");

          const outputScan = scanOutput(result);
          if (!outputScan.safe && outputScan.redacted) {
            logAudit(
              "output_redacted",
              { agentName: opts.agentName, types: outputScan.detectedTypes },
              { sessionId: subSessionId, severity: "warn" }
            );
            result = outputScan.redacted;
          }
          // Structural signal only: a real deliverable artifact exists. The
          // English failure-phrase sniff was removed — completion hinges on the
          // structural artifact, not topic/phrase keyword matching of the text.
          const completedFromArtifact = hasDeliverableArtifact(artifacts);
          const stats = completedFromArtifact
            ? buildStats("completed", "success")
            : buildStats("max_iterations", "partial");
          const suspicious = rejectSuspiciousNoToolOutput(
            opts,
            stats,
            result,
            turnTimeoutMs,
            runStartedAt,
            { availableTools: agentCfg.tools, artifactCount: artifacts.length },
          );
          if (suspicious) {
            return suspicious;
          }
          recordOutcome({
            ts: new Date().toISOString(),
            agent: opts.agentName,
            task: opts.task.slice(0, 200),
            outcome: completedFromArtifact ? "success" : "partial",
            iterations,
            totalTokens: usage.totalTokens,
            durationMs: Date.now() - runStartedAt,
            timeoutMs: turnTimeoutMs,
          });
          logSubAgentCompletionAudit(
            stats,
            result,
            {
              synthesizedAfterMaxIterations: true,
              completedFromArtifact,
              artifactCount: artifacts.length,
            },
            completedFromArtifact ? "info" : "warn",
          );
          log.info({ agentName: opts.agentName, iterations, completedFromArtifact }, "Sub-agent synthesized after max iterations");
          sayCompleted(`Completed delegated work in ${opts.agentName}.`);
          return withArtifacts({ output: result, stats });
        }
      } catch (synthErr) {
        log.warn({ synthErr, agentName: opts.agentName }, "Synthesis pass after max iterations failed");
      }
    }

    recordOutcome({
      ts: new Date().toISOString(),
      agent: opts.agentName,
      task: opts.task.slice(0, 200),
      outcome: hasDeliverableArtifact(artifacts) ? "success" : "partial",
      iterations,
      totalTokens: usage.totalTokens,
      durationMs: Date.now() - runStartedAt,
      timeoutMs: turnTimeoutMs,
      ...(hasDeliverableArtifact(artifacts) ? {} : { error: `max_iterations (${maxIterations}) reached` }),
    });

    const completedFromArtifact = hasDeliverableArtifact(artifacts);
    // When synthesis-after-max-iterations didn't produce a real text answer
    // (model kept emitting tool calls or threw) we used to return a 112-char
    // boilerplate string and discard ~10 KB of useful evidence the agent had
    // already gathered. Route through buildInterruptedSubAgentOutput so the
    // recovered tool-result snippets propagate up to the parent agent under
    // the "Recovered evidence snippets from completed tools:" header that the
    // runtime knows how to extract.
    const recoveredEvidenceSnippets = resolveInterruptedEvidenceSnippets({
      recentEvidenceSnippets,
      history,
      maxSnippets: 6,
      pageTextTool: isWebReachingToolName,
    });
    const recoveredUsefulEvidence = recoveredEvidenceSnippets.length > 0;
    const maxIterationsOutput = workflowPassthroughOutput
      ? maybePreferWorkflowOutput(workflowPassthroughOutput, workflowPassthroughOutput, toolNames)
      : completedFromArtifact
      ? buildArtifactCompletionOutput({
          agentName: opts.agentName,
          maxIterations,
          artifacts,
        })
      : recoveredEvidenceSnippets.length > 0
      ? buildScaffold({
          agentName: opts.agentName,
          reason: `reached the maximum number of tool-call iterations (${maxIterations}). Partial result may be incomplete.`,
          swarmState: toolContext.swarmState,
          toolNames,
          toolCount,
          iterations,
          artifacts,
          evidenceSnippets: recoveredEvidenceSnippets,
          primaryDelegationBody: extractMostRecentSubstantialDelegationBody(history),
          mutatedFileLines: currentMutatedFileLines(),
        })
      : `Sub-agent '${opts.agentName}' reached the maximum number of tool-call iterations (${maxIterations}) before producing usable topic-related output.`;
    // A run halted by the iteration guardrail that still GATHERED usable
    // information is partial-with-evidence, NOT a failure — being limited by a
    // guardrail mid-research is not the same as failing. "Gathered usable
    // information" means: recovered evidence snippets, a workflow passthrough, or
    // findings the agent published to shared memory (an explicit share_finding, or
    // a quality-passing auto-share — junk auto-shares no longer increment the
    // count). This deliberately does NOT key on raw successfulToolCount: a
    // successful search_workflows that returned "no workflows matched" succeeded
    // as a call but gathered nothing, and stays a failure.
    // autoSharedFindingCount is incremented when a share SETTLES — join before reading it.
    await joinPendingShares();
    const gatheredSharedFindings = shareFindinCallCount > 0 || autoSharedFindingCount > 0;
    // The run is ending without the agent ever having checked its own page. Establish the
    // answer here, where awaiting is free, so the outcome rule below can use it.
    if (isStagedBuild && lastPageCheckPassed === undefined && unverifiedPageBroken === undefined) {
      unverifiedPageBroken = (await findBrokenBuiltPages(opts.workspacePath, resumeScope)).length > 0;
    }
    const maxIterationsStats = completedFromArtifact
      ? buildStats("completed", "success")
      : buildStats(
          "max_iterations",
          recoveredUsefulEvidence || Boolean(workflowPassthroughOutput) || gatheredSharedFindings
            ? "partial"
            : "failure",
        );
    logSubAgentCompletionAudit(maxIterationsStats, maxIterationsOutput, {
      synthesizedAfterMaxIterations: false,
      completedFromArtifact,
      artifactCount: artifacts.length,
    }, completedFromArtifact ? "info" : "warn");

    return withArtifacts({
      output: maxIterationsOutput,
      stats: maxIterationsStats,
    });
  } finally {
    // FIRST, before anything below awaits (joinPendingShares can hold this finally for up to 60 s):
    // the run's last call is done, and E8 sent its head-only request straight after the run, when
    // it processed 13 tokens (cache_n 8,031). Fire-and-forget; a stopped turn sends none.
    headRewarm?.runEnded({ signal: opts.signal });
    if (timeoutHandle) clearTimeout(timeoutHandle);
    humanWaits.dispose();
    if (supervisorTimer) clearInterval(supervisorTimer);
    unregisterWardenStop?.();
    unlistenWindDown?.();
    // Work this run's own fan-outs paused for a steering message and it never collected has nobody
    // left to report to (agent/steering-checkpoint.ts).
    abandonPausedFanOuts(subSessionId);
    browserDecider?.finish();
    // The run's result is already computed; it is handed to the parent only once every
    // finding it gathered is in shared facts (or its distill hit the 60 s deadline).
    await joinPendingShares();

    // Tear down the live browser preview for this run (also unblocks any
    // still-pending human-assist wait with a "stopped" outcome).
    if (browserSessionId) {
      try { browserSessionManager.stop(browserSessionId, "run_ended"); } catch { /* best effort */ }
    }
    // Resolve any pending long-running-generation prompt for this run so
    // the dashboard's pending list doesn't keep showing it after the run
    // has already finished.
    try { longRunningGenerationManager.stop(subSessionId, "run_ended"); } catch { /* best effort */ }

    // Clean up per-session search circuit-breaker state to avoid memory leaks.
    const clearSearch = await getSearchCleanup();
    clearSearch(subSessionId);
    clearWebTableSessionState(subSessionId);

    // Transfer any computer sessions the sub-agent created back to the parent
    // so the orchestrator can reuse them if it falls back to direct tool calls.
    try {
      for (const sessionId of computerSessionManager.returnSubRunLeases(subSessionId, opts.parentSessionId)) {
        log.info(
          { sessionId, from: subSessionId, to: opts.parentSessionId },
          "Transferred computer session lease from sub-agent back to parent",
        );
      }
    } catch (err) {
      log.warn({ err }, "Failed to transfer computer session leases back to parent");
    }
  }
}

export async function runSubAgent(opts: SubAgentRunOptions): Promise<string> {
  const result = await runSubAgentWithStats(opts);
  return result.output;
}
